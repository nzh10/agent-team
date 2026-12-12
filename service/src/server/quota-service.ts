import {
  DEFAULT_GEMINI_POOL_PRIORITY,
  GeminiPoolRouter,
  geminiAgyRow,
  type GeminiPool,
} from "../quota/gemini-pools";
import { backendForModel } from "../config/presets";
import {
  QuotaMonitor,
  quotaRoutes,
  type QuotaReader,
  type QuotaRefreshOptions,
} from "../quota/monitor";
import { oauthAdapters } from "../quota/oauth";
import { QuotaAdapterRegistry } from "../quota/registry";
import {
  NATIVE_CODEX,
  providerId,
  unavailable,
  type QuotaReadOptions,
  type QuotaSnapshot,
} from "../quota/schema";
import { normalizeAcpGroupName, normalizeAcpNamedItems } from "../session/acp/adapter";
import { ACP, ACP_PREPARE_STEP } from "../acp-provider/constants";
import { inspectAcpRuntime } from "../acp-provider/agy";
import type { HostRegistry, LocalHost } from "../session/host";
import { AcpQuotaSource } from "./acp-quota-source";
import { CodexQuotaSource } from "./native-codex-quota";

export interface QuotaReadContext {
  reader: QuotaReader | undefined;
}

export interface ServerQuotaServiceDeps {
  geminiPriority: () => readonly GeminiPool[] | undefined;
  hasCodexQuota: () => boolean;
  hasAcpQuota?: () => boolean;
  dispatchAllowed: () => boolean;
  isClosing: () => boolean;
  hasClients: () => boolean;
  hostRegistry: () => HostRegistry;
  broadcastQuota: (quota: ReturnType<ServerQuotaService["state"]>) => void;
}

const hasAcpModel = (models: readonly { id: string }[]) =>
  models.some((m) => m.id.startsWith(`${ACP}/`));

export class ServerQuotaService {
  private readonly codexQuota: CodexQuotaSource;
  private readonly acpQuota: AcpQuotaSource;
  readonly monitor: QuotaMonitor<QuotaReadContext>;
  readonly geminiPools: GeminiPoolRouter;

  constructor(private readonly deps: ServerQuotaServiceDeps) {
    this.geminiPools = new GeminiPoolRouter({
      priority: () => deps.geminiPriority() ?? DEFAULT_GEMINI_POOL_PRIORITY,
      acpReady: () => inspectAcpRuntime().ready,
      acpRows: () => this.monitor.state().rows,
      changed: () => deps.broadcastQuota(this.state()),
    });
    this.codexQuota = new CodexQuotaSource(deps.hasCodexQuota);
    this.acpQuota = new AcpQuotaSource(deps.hasAcpQuota ?? (() => false));
    this.monitor = new QuotaMonitor(
      (quota) => deps.broadcastQuota(this.state(quota)),
      new QuotaAdapterRegistry<QuotaReadContext>(
        [
          this.codexQuota,
          this.acpQuota,
          ...oauthAdapters().map((a) => ({
            id: a.id,
            isConfigured: ({ reader }: QuotaReadContext) => !!reader?.configured.includes(a.id),
            unconfiguredReason: ({ reader }: QuotaReadContext) =>
              reader ? ("not configured" as const) : ("waiting for Pi session" as const),
            fetchQuota: (
              { reader }: QuotaReadContext,
              _signal: AbortSignal,
              options?: QuotaReadOptions,
            ) => reader!.read(a.id, options),
          })),
        ],
        55_000,
      ),
      deps.dispatchAllowed,
    );
  }

  get inFlight(): boolean {
    return this.monitor.inFlight;
  }

  stop(): void {
    this.monitor.stop();
  }

  state(quota = this.monitor.state()) {
    const hasNative = quota.rows.some((row) => row.provider === NATIVE_CODEX);
    const nativeActive = quota.rows.some(
      (row) =>
        row.provider === NATIVE_CODEX &&
        (row.availability === "available" ||
          (row.reason !== "not configured" &&
            (row.reason !== undefined || this.codexQuota.isConfigured()))),
    );
    const openaiActive =
      !nativeActive &&
      quota.rows.some(
        (row) =>
          row.provider === "openai-codex" &&
          (row.availability === "available" ||
            row.windows.length > 0 ||
            (row.reason !== undefined &&
              row.reason !== "not configured" &&
              row.reason !== "waiting for Pi session") ||
            Boolean(this.piQuotaReader()?.configured.includes("openai-codex"))),
      );
    const dropCodex = openaiActive ? NATIVE_CODEX : hasNative ? "openai-codex" : undefined;
    const filtered = dropCodex
      ? quota.rows.filter((row) => row.provider !== dropCodex)
      : quota.rows;
    const seenAcp = new Set(filtered.filter((row) => row.provider === ACP).map((row) => row.name));
    // Ultra has no balance endpoint: project catalog availability and settled provider evidence only.
    const rows = filtered
      .filter((row) => row.provider !== "google-ai-ultra")
      .map((row) => {
        if (row.provider !== ACP) return row;
        const name = normalizeAcpGroupName(row.name);
        const normalized =
          name !== row.name && !seenAcp.has(name) ? (seenAcp.add(name), { ...row, name }) : row;
        return (geminiAgyRow(normalized) || !normalized.name) && this.geminiPools.acpActive
          ? { ...normalized, active: true }
          : normalized;
      });
    rows.push(this.geminiPools.ultraRow());
    return { ...quota, rows, acpPrepareStep: ACP_PREPARE_STEP };
  }

  onModelsChanged(
    previous: readonly { id: string; backend?: string }[],
    current: readonly { id: string; backend?: string }[],
  ): void {
    this.geminiPools.setModels(current);
    const wasConfigured = hasAcpModel(previous);
    const nowConfigured = hasAcpModel(current);
    if (!nowConfigured && wasConfigured) {
      this.monitor.accept({ ...unavailable(ACP, Date.now()), reason: "not configured" });
    } else if (nowConfigured && !wasConfigured && this.deps.hasClients()) {
      this.refresh({ providers: [ACP], newlyReadable: [ACP] });
    }
  }

  refresh(options?: QuotaRefreshOptions): void {
    if (!this.deps.isClosing())
      void this.monitor.refresh(() => ({ reader: this.piQuotaReader() }), options);
  }

  providerForModel(model: string): string | undefined {
    if (backendForModel(model) === "codex") return NATIVE_CODEX;
    const parsed = providerId.safeParse(model.split("/", 1)[0]);
    if (!parsed.success) return;
    return this.monitor.state().rows.some((row) => row.provider === parsed.data)
      ? parsed.data
      : undefined;
  }

  onCodexQuotaChanged(wasQuotaConfigured: boolean, notify: boolean): void {
    if (!this.codexQuota.isConfigured()) {
      const at = wasQuotaConfigured ? Date.now() : 0;
      this.monitor.accept({ ...unavailable(NATIVE_CODEX, at), reason: "not configured" });
    } else if (notify || (!wasQuotaConfigured && this.deps.hasClients())) {
      this.refresh({
        providers: [NATIVE_CODEX],
        newlyReadable: wasQuotaConfigured ? [] : [NATIVE_CODEX],
      });
    }
  }

  hostCallbacks(): ConstructorParameters<typeof LocalHost>[2] {
    return {
      pi: (s) => {
        if (s.provider !== ACP || inspectAcpRuntime().ready)
          this.monitor.accept(normalizeAcpSnapshot(s));
      },
      piReaderReady: (providers) => this.refresh({ newlyReadable: providers }),
      codex: (limits) => {
        if (this.codexQuota.isConfigured())
          this.monitor.accept(this.codexQuota.snapshot(limits, Date.now(), true));
      },
    };
  }

  private piQuotaReader(): QuotaReader | undefined {
    const readers = this.deps
      .hostRegistry()
      .getAll()
      .flatMap((host) => host.quotaReader?.() ?? [])
      .sort((a, b) => b.configured.length - a.configured.length);
    if (readers.length <= 1) return readers[0];
    return quotaRoutes(
      readers,
      (r) => r.configured,
      (r, id, o) => r.read(id, o),
    );
  }
}

function normalizeAcpSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
  return snapshot.provider === ACP && snapshot.groups.length
    ? { ...snapshot, groups: normalizeAcpNamedItems(snapshot.groups) }
    : snapshot;
}
