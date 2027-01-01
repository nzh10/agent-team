import { isDeepStrictEqual } from "node:util";
import type {
  EmbedderMode,
  EmbedderRuntimeStatus,
  ImportCommitResponse,
  ImportDryRunResponse,
  ImportRequest,
  MemoryCard,
  MemoryCardCreate,
  MemoryCardDetail,
  MemoryCardPatch,
  MemoryExportQuery,
  MemoryJobSummary,
  MemorySettings,
  MemoryRetrievalSettings,
  MemorySettingsPatch,
  MemoryStats,
  MemoryWsEvent,
  RetrievalSandboxRequest,
  RetrievalSandboxResponse,
} from "../../../shared/memory";
import type { AppConfig } from "../config/config";
import { ChannelBManager, type ChannelBDistiller } from "./channel-b";
import { MemoryEmbedder, type MemoryEmbedderOptions } from "./embedder";
import { MemoryExtractor } from "./extract";
import { commitImport, dryRunImport } from "./importer";
import { cardContentHash, cardIndexText } from "./render";
import { searchMemories } from "./retrieval";
import {
  loadMemorySettings,
  loadStoredMemorySettings,
  resolveExtractTarget,
  saveMemorySettings,
} from "./settings";
import { SessionRecall, type RecallOptions } from "./recall";
import { SleepManager, type SleepSynthesizer } from "./sleep";
import { MemoryStore, type ListCardsQuery } from "./store";

export type MemoryServiceOptions = Omit<MemoryEmbedderOptions, "getStoredDimensions"> &
  RecallOptions & {
    config?: Partial<AppConfig["memory"]>;
    sleepSynthesizer?: SleepSynthesizer;
    channelBDistiller?: ChannelBDistiller;
  };

const DEFAULT_EMBED_BATCH_SIZE = 32;

interface CardSnapshot {
  version: number;
  contentHash: string;
}

export class MemoryService {
  private readonly overrides: Partial<MemoryRetrievalSettings> = {};
  private readonly embedBatchSize: number;
  readonly store: MemoryStore;
  readonly recall: SessionRecall;
  readonly sleep: SleepManager;
  readonly channelB: ChannelBManager;
  private readonly extractor: MemoryExtractor;
  readonly capture: MemoryExtractor["capture"];
  readonly embedder: MemoryEmbedder;
  private readonly onEvent?: (event: MemoryWsEvent) => void;
  private readonly pendingLocal = new Set<string>();
  private localFlush?: NodeJS.Timeout;
  private autoIndexSuspended = false;
  private readonly queuedBackfillEntries = new Map<
    string,
    CardSnapshot & { mode: EmbedderMode; modelId: string; automatic: boolean }
  >();
  private activeEmbedJob: {
    id: string;
    mode: EmbedderMode;
    modelId: string;
    finalizeCancel: () => MemoryJobSummary | null;
    promise: Promise<void>;
  } | null = null;

  constructor(
    readonly baseDir: string,
    options?: MemoryServiceOptions,
  ) {
    const config = options?.config;
    this.embedBatchSize = config?.embed_batch_size ?? DEFAULT_EMBED_BATCH_SIZE;
    if (config?.max_cards !== undefined) this.overrides.maxCards = config.max_cards;
    if (config?.budget_chars !== undefined) this.overrides.budgetChars = config.budget_chars;
    if (config?.min_score !== undefined) {
      this.overrides.minScoreHybrid = config.min_score;
      this.overrides.minScoreFts = config.min_score;
    }
    if (config?.mmr_lambda !== undefined) this.overrides.mmrLambda = config.mmr_lambda;
    if (config?.fact_recency_half_life_days !== undefined)
      this.overrides.factRecencyHalfLifeDays = config.fact_recency_half_life_days;
    this.onEvent = options?.onEvent;
    this.store = new MemoryStore(baseDir, (id) => this.queueLocal(id));
    this.store.interruptRunningJobs();
    const search = {
      retrieval: () => this.retrieval,
      localEmbedder: () => {
        const status = this.embedder.getStatusSync();
        return status.mode === "local-onnx" && status.ready ? this.embedder : null;
      },
    };
    const extractTarget = () => resolveExtractTarget(baseDir);
    const usageSink = options?.usageSink;
    this.extractor = new MemoryExtractor(
      this.store,
      () => this.emit({ kind: "cards_changed", reason: "extract" }),
      extractTarget,
      search,
      usageSink,
    );
    this.capture = this.extractor.capture;
    this.embedder = new MemoryEmbedder(baseDir, {
      workerPath: options?.workerPath,
      getStoredDimensions: (modelId) => this.store.getStoredDimensions(modelId),
      onStatusChange: (status) => {
        options?.onStatusChange?.(status);
        this.emit({ kind: "embedder_status", status });
      },
      usageSink,
    });
    this.recall = new SessionRecall(this, { ...(options ?? {}), usageSink }, extractTarget, search);
    this.sleep = new SleepManager(this.store, {
      baseDir,
      getActiveModelId: () => this.embedder.getActiveModelId(),
      getRetrieval: () => this.retrieval,
      onEvent: (event) => this.emit(event),
      synthesizer: options?.sleepSynthesizer,
      usageSink,
    });
    this.channelB = new ChannelBManager(this.store, {
      baseDir,
      onEvent: (event) => this.emit(event),
      distiller: options?.channelBDistiller,
      search,
      usageSink,
    });
  }

  private emit(event: MemoryWsEvent): void {
    this.onEvent?.(event);
  }

  get retrieval(): MemoryRetrievalSettings {
    return loadMemorySettings(this.baseDir, this.overrides).retrieval;
  }

  getSettings(): { settings: MemorySettings; embedder: EmbedderRuntimeStatus } {
    const settings = loadMemorySettings(this.baseDir, this.overrides);
    if (settings.extract.mode === "openai-compatible" && !settings.extract.lastError) {
      settings.extract.lastError = this.extractor.lastError;
      settings.extract.lastErrorAt = this.extractor.lastErrorAt;
    }
    return { settings, embedder: this.embedder.getStatusSync() };
  }

  async getSettingsWithProbe(): Promise<{
    settings: MemorySettings;
    embedder: EmbedderRuntimeStatus;
  }> {
    await this.embedder.checkStatus();
    return this.getSettings();
  }

  async updateSettings(patch: MemorySettingsPatch): Promise<{
    settings: MemorySettings;
    embedder: EmbedderRuntimeStatus;
  }> {
    const prevStored = loadStoredMemorySettings(this.baseDir);
    saveMemorySettings(this.baseDir, patch);
    // Only explicit PATCH fields supersede the startup config until restart.
    for (const key of Object.keys(patch.retrieval ?? {}) as (keyof MemoryRetrievalSettings)[])
      delete this.overrides[key];
    const nextStored = loadStoredMemorySettings(this.baseDir);
    const previous = prevStored.sleep;
    const next = nextStored.sleep;
    // A new online target gets a full cadence before it can run, even if the
    // previous deadline falls during embedder teardown.
    if (
      previous.enabled !== next.enabled ||
      previous.cadenceHours !== next.cadenceHours ||
      previous.synthesizer.mode !== next.synthesizer.mode ||
      (next.synthesizer.mode === "openai-compatible" &&
        (previous.synthesizer.baseUrl !== next.synthesizer.baseUrl ||
          previous.synthesizer.model !== next.synthesizer.model))
    )
      this.sleep.refreshSchedule();
    const engineChanged =
      prevStored.embedderMode !== nextStored.embedderMode ||
      prevStored.localOnnx.modelId !== nextStored.localOnnx.modelId ||
      prevStored.localOnnx.hfBaseUrl !== nextStored.localOnnx.hfBaseUrl ||
      !isDeepStrictEqual(prevStored.openaiCompatible, nextStored.openaiCompatible);
    if (engineChanged) {
      this.autoIndexSuspended = false;
      clearTimeout(this.localFlush);
      this.localFlush = undefined;
      this.pendingLocal.clear();
      this.queuedBackfillEntries.clear();
      const active = this.activeEmbedJob;
      active?.finalizeCancel();
      await this.embedder.unload();
      await active?.promise.catch(() => undefined);
    }
    this.emit({ kind: "cards_changed", reason: "settings" });
    return this.getSettings();
  }

  getStats(): MemoryStats {
    return this.store.getStats(this.embedder.getActiveModelId());
  }

  listCards(query: ListCardsQuery = {}): { cards: MemoryCard[]; total: number } {
    return this.store.listCards(query, this.embedder.getActiveModelId());
  }

  getCardDetail(id: string): MemoryCardDetail | null {
    return this.store.getCardDetail(id, this.embedder.getActiveModelId());
  }

  createCard(input: MemoryCardCreate): MemoryCard {
    const card = this.store.createCard(input, this.embedder.getActiveModelId());
    this.emit({ kind: "cards_changed", reason: "create" });
    return card;
  }

  patchCard(id: string, patch: MemoryCardPatch): MemoryCard | null {
    const card = this.store.patchCard(id, patch, this.embedder.getActiveModelId());
    if (card) {
      this.queuedBackfillEntries.delete(id);
      if (card.status === "active" && !card.hasActiveEmbedding) this.queueLocal(id);
      this.emit({ kind: "cards_changed", reason: "patch" });
    }
    return card;
  }

  deleteCard(id: string, hard = false): boolean {
    const ok = this.store.deleteCard(id, hard);
    if (ok) {
      this.queuedBackfillEntries.delete(id);
      this.emit({ kind: "cards_changed", reason: hard ? "delete" : "archive" });
    }
    return ok;
  }

  restoreCard(id: string): MemoryCard | null {
    const card = this.store.restoreCard(id, this.embedder.getActiveModelId());
    if (card) {
      if (!card.hasActiveEmbedding) this.queueLocal(id);
      this.emit({ kind: "cards_changed", reason: "restore" });
    }
    return card;
  }

  exportCardsJsonl(filter: MemoryExportQuery = {}): string {
    return this.store.exportCardsJsonl(filter);
  }

  dryRunImport(req: ImportRequest): ImportDryRunResponse {
    return dryRunImport(this.store, req);
  }

  commitImport(req: ImportRequest): ImportCommitResponse {
    const embedStatus = this.embedder.getStatusSync();
    const { affectedIds, ...result } = commitImport(this.store, req);
    for (const id of affectedIds) this.pendingLocal.delete(id);
    const trigger = req.options?.triggerEmbeddingBackfill;
    const shouldBackfill =
      embedStatus.mode === "openai-compatible"
        ? trigger === true
        : embedStatus.mode === "local-onnx" && trigger !== false;
    if (!shouldBackfill) {
      for (const id of affectedIds) this.queuedBackfillEntries.delete(id);
    }
    if (shouldBackfill && embedStatus.ready && affectedIds.length > 0) {
      const backfill = this.startEmbeddingJob("backfill", { cardIds: affectedIds });
      if (backfill) {
        result.backfillJobId = backfill.id;
      }
    }
    this.emit({ kind: "cards_changed", reason: "import" });
    return result;
  }

  async searchSandbox(req: RetrievalSandboxRequest): Promise<RetrievalSandboxResponse> {
    return searchMemories(this.store, this.embedder, this.retrieval, req, {
      usageContext: { role: "embed_query", scope: "sandbox" },
    });
  }

  async downloadLocalModel(): Promise<EmbedderRuntimeStatus> {
    return this.embedder.downloadLocalModel();
  }

  async unloadEmbedder(): Promise<EmbedderRuntimeStatus> {
    await this.embedder.unload();
    return this.embedder.getStatusSync();
  }

  listJobs(limit = 20): MemoryJobSummary[] {
    return this.store.listJobs(limit);
  }

  getJob(id: string): MemoryJobSummary | null {
    return this.store.getJob(id);
  }

  // Index writers share the synchronous FTS path. Delay until after commit,
  // collapse repeated edits, and snapshot only the final active versions. Channel A
  // imports own their separate consent path and never enqueue through this hook.
  private queueLocal(id: string) {
    this.pendingLocal.add(id);
    this.localFlush ??= setTimeout(() => this.flushLocal(), 40);
  }

  private flushLocal() {
    clearTimeout(this.localFlush);
    this.localFlush = undefined;
    if (!this.pendingLocal.size) return;
    const cardIds = [...this.pendingLocal];
    this.pendingLocal.clear();
    if (this.autoIndexSuspended) return;
    try {
      const status = this.embedder.getStatusSync();
      if (status.ready && status.activeModelId) {
        this.startEmbeddingJob("backfill", {
          cardIds,
          automatic: true,
          expectedMode: status.mode,
          expectedModelId: status.activeModelId,
        });
      }
    } catch {
      // The write is already committed. Leave the cards pending for manual backfill.
      console.warn("[memory] Could not schedule automatic embedding backfill");
    }
  }

  startEmbeddingJob(
    mode: "backfill" | "rebuild",
    options?: {
      cardIds?: readonly string[];
      automatic?: boolean;
      expectedSnapshots?: ReadonlyMap<string, CardSnapshot>;
      expectedMode?: EmbedderMode;
      expectedModelId?: string | null;
    },
  ): MemoryJobSummary | null {
    const status = this.embedder.getStatusSync();
    const { activeModelId } = status;
    if (
      (options?.expectedMode !== undefined && options.expectedMode !== status.mode) ||
      (options?.expectedModelId !== undefined && options.expectedModelId !== activeModelId)
    ) {
      throw new RangeError(
        "Embedding target changed on the server; refresh settings and try again.",
      );
    }
    if (!activeModelId) {
      throw new RangeError("Embedding engine is set to offline text search only.");
    }
    if (!status.ready) {
      throw new RangeError(status.fallbackReason ?? "Embedding engine is not ready.");
    }

    if (!options?.cardIds) this.pendingLocal.clear();
    const snapshots = options?.expectedSnapshots;
    const automatic = options?.automatic ?? false;

    // One row per card. Replace it only after the new batch is validated;
    // all readers already join on the selected model ID.
    const candidates = this.store.getActiveCardsForEmbedding(activeModelId, mode, options?.cardIds);
    const workItems = candidates
      .map((c) => ({
        ...c,
        hash: cardContentHash(c),
        text: cardIndexText(c),
      }))
      .filter((c) => {
        const snap = snapshots?.get(c.id);
        if (snapshots && (snap?.version !== c.version || snap.contentHash !== c.hash)) return false;
        return mode === "rebuild" || c.existingHash !== c.hash;
      });

    if (mode === "backfill" && options?.cardIds) {
      if (!workItems.length) return null;
      if (
        this.activeEmbedJob?.mode === status.mode &&
        this.activeEmbedJob.modelId === activeModelId
      ) {
        const running = this.store.getJob(this.activeEmbedJob.id);
        if (running?.status === "running") {
          for (const { id, version, hash } of workItems) {
            const previous = this.queuedBackfillEntries.get(id);
            this.queuedBackfillEntries.set(id, {
              version,
              contentHash: hash,
              mode: status.mode,
              modelId: activeModelId,
              automatic:
                automatic && !(previous?.version === version && previous.automatic === false),
            });
          }
          return running;
        }
      }
    }

    this.queuedBackfillEntries.clear();
    this.activeEmbedJob?.finalizeCancel();
    const job = this.store.createJob(
      mode === "rebuild" ? "embed_rebuild" : "embed_backfill",
      workItems.length,
      { modelId: activeModelId, mode },
    );
    const abort = new AbortController();
    let processed = 0;
    let skipped = 0;
    let failed = 0;
    let finalized = false;
    let failure: string | null = null;
    let nonRetryableFailure = false;
    let receivedVectors = false;
    const report = (status: "running" | "completed" | "cancelled" | "failed") => {
      // A request rejection leaves cards pending without making every edit retry it.
      if (automatic && status === "failed" && nonRetryableFailure) this.autoIndexSuspended = true;
      if (!automatic && mode === "backfill" && status === "completed" && receivedVectors)
        this.autoIndexSuspended = false;
      const updated = this.store.updateJob(job.id, {
        status,
        processed,
        failed,
        ...(status === "failed" && { error: failure ?? "Embedding batch failed" }),
        ...(skipped && { detail: { modelId: activeModelId, mode, skipped } }),
      })!;
      finalized = status !== "running";
      this.emit({ kind: "job_progress", job: updated });
      if (status !== "running") this.emit({ kind: "cards_changed", reason: "embeddings_updated" });
      return updated;
    };
    if (!workItems.length) {
      this.emit({ kind: "job_progress", job });
      return report("completed");
    }
    const finalizeCancel = () => {
      if (finalized) return this.store.getJob(job.id);
      abort.abort();
      return report("cancelled");
    };
    const runBatch = async (chunk: typeof workItems): Promise<number | undefined> => {
      if (finalized) return;
      if (this.embedder.getActiveModelId() !== activeModelId) {
        finalizeCancel();
        return;
      }
      const batch = chunk.filter((item) => {
        const current = this.store.getCard(item.id);
        return (
          current?.status === "active" &&
          current.version === item.version &&
          cardContentHash(current) === item.hash
        );
      });
      skipped += chunk.length - batch.length;
      processed += chunk.length - batch.length;
      if (!batch.length) {
        report("running");
        return;
      }
      const embedded = await this.embedder.embedTexts(
        batch.map((item) => item.text),
        {
          isQuery: false,
          signal: abort.signal,
          usageContext: { role: "embed_index", scope: job.id, turnId: job.id },
        },
      );
      if (finalized) return;
      const rejection = embedded && "error" in embedded ? embedded : null;
      if (!embedded || "error" in embedded || embedded.modelId !== activeModelId) {
        failure = rejection?.error ?? this.embedder.getFallbackReason();
        const code = rejection?.status;
        if (code !== 400 && code !== 413 && code !== 422) {
          nonRetryableFailure ||= code === 401 || code === 403 || code === 404;
          failed += batch.length;
          report("failed");
          return;
        }
        if (batch.length > 1) {
          if (code !== 413 && !receivedVectors) {
            // An invalid model can also return 400/422. Before fanning out,
            // try opposite ends of the batch and keep any successful vectors.
            const first = await runBatch([batch[0]]);
            let end = batch.length;
            if (first === 400 || first === 422) {
              const last = await runBatch([batch[--end]]);
              if (first === last && !finalized) {
                report("failed");
                return;
              }
            }
            if (end > 1) await runBatch(batch.slice(1, end));
          } else {
            const mid = Math.floor(batch.length / 2);
            await runBatch(batch.slice(0, mid));
            await runBatch(batch.slice(mid));
          }
          return;
        }
        nonRetryableFailure ||= code === 400 || code === 422;
        failed++;
      } else {
        receivedVectors = true;
        this.store.upsertEmbeddingsBatch(
          batch.map((item, idx) => ({
            memoryId: item.id,
            modelId: activeModelId,
            dimensions: embedded.dimensions,
            vector: embedded.vectors[idx],
            contentHash: item.hash,
          })),
        );
      }
      processed += batch.length;
      report("running");
      return rejection?.status ?? undefined;
    };
    const promise = Promise.resolve().then(async () => {
      try {
        for (let i = 0; i < workItems.length && !finalized; i += this.embedBatchSize) {
          await runBatch(workItems.slice(i, i + this.embedBatchSize));
        }
        if (!finalized) report(failed ? "failed" : "completed");
      } catch {
        if (finalized) return;
        failure = "Could not finish embedding batch.";
        report("failed");
      } finally {
        if (this.activeEmbedJob?.id === job.id) {
          this.activeEmbedJob = null;
          const finalStatus = this.store.getJob(job.id)?.status;
          if (finalStatus === "cancelled") {
            this.queuedBackfillEntries.clear();
          } else if (this.autoIndexSuspended) {
            for (const [id, entry] of this.queuedBackfillEntries) {
              if (entry.automatic) this.queuedBackfillEntries.delete(id);
            }
          }
          if (this.queuedBackfillEntries.size > 0) {
            const target = this.embedder.getStatusSync();
            const expectedSnapshots = new Map<string, CardSnapshot>();
            let automatic = true;
            for (const [id, entry] of this.queuedBackfillEntries) {
              if (entry.mode !== target.mode || entry.modelId !== target.activeModelId) continue;
              expectedSnapshots.set(id, entry);
              automatic &&= entry.automatic;
            }
            this.queuedBackfillEntries.clear();
            if (expectedSnapshots.size) {
              this.startEmbeddingJob("backfill", {
                cardIds: [...expectedSnapshots.keys()],
                expectedSnapshots,
                automatic,
              });
            }
          }
        }
      }
    });

    this.activeEmbedJob = {
      id: job.id,
      mode: status.mode,
      modelId: activeModelId,
      finalizeCancel,
      promise,
    };
    this.emit({ kind: "job_progress", job });
    return job;
  }

  cancelJob(jobId: string): MemoryJobSummary | null {
    if (this.activeEmbedJob?.id === jobId) {
      this.queuedBackfillEntries.clear();
      return this.activeEmbedJob.finalizeCancel();
    }
    const existing = this.store.getJob(jobId);
    if (!existing) return null;
    if (existing.kind === "sleep") {
      return this.sleep.cancelRun(jobId);
    }
    if (existing.kind === "channel_b") {
      return this.channelB.cancelJob(jobId);
    }
    if (existing.status === "running" || existing.status === "pending") {
      const updated = this.store.updateJob(jobId, { status: "cancelled" });
      if (updated) this.emit({ kind: "job_progress", job: updated });
      return updated;
    }
    return existing;
  }

  async waitForActiveEmbedJob(): Promise<void> {
    do {
      this.flushLocal();
      await this.activeEmbedJob?.promise;
    } while (this.activeEmbedJob || this.pendingLocal.size);
  }

  async close(): Promise<void> {
    await this.sleep.close();
    await this.channelB.close();
    await this.extractor.close();
    clearTimeout(this.localFlush);
    this.pendingLocal.clear();
    this.queuedBackfillEntries.clear();
    if (this.activeEmbedJob) {
      this.activeEmbedJob.finalizeCancel();
      await this.activeEmbedJob.promise.catch(() => undefined);
    }
    await this.embedder.close();
    this.store.close();
  }
}
