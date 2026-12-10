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
import { ACP, ACP_PREPARE_STEP, inspectAcpRuntime } from "../session/acp/auth";
import type { HostRegistry, LocalHost } from "../session/host";
import { CodexQuotaSource } from "./native-codex-quota";

export interface QuotaReadContext {
  reader: QuotaReader | undefined;
  acpReady: boolean;
}

export interface ServerQuotaServiceDeps {
  geminiPriority: () => readonly GeminiPool[] | undefined;
  hasCodexQuota: () => boolean;
  dispatchAllowed: () => boolean;
  isClosing: () => boolean;
  hasClients: () => boolean;
  hostRegistry: () => HostRegistry;
  broadcastQuota: (quota: ReturnType<ServerQuotaService["state"]>) => void;
}

export class ServerQuotaService {
  private readonly codexQuota: CodexQuotaSource;
  readonly monitor: QuotaMonitor<QuotaReadContext>;
  private acpQuotaReady?: boolean;
  readonly geminiPools: GeminiPoolRouter;

  constructor(private readonly deps: ServerQuotaServiceDeps) {
    this.geminiPools = new GeminiPoolRouter({
      priority: () => deps.geminiPriority() ?? DEFAULT_GEMINI_POOL_PRIORITY,
      acpReady: () => inspectAcpRuntime().ready,
      acpRows: () => this.monitor.state().rows,
      changed: () => deps.broadcastQuota(this.state()),
    });
    this.codexQuota = new CodexQuotaSource(deps.hasCodexQuota);
    this.monitor = new QuotaMonitor(
      (quota) => deps.broadcastQuota(this.state(quota)),
      new QuotaAdapterRegistry<QuotaReadContext>(
        [
          this.codexQuota,
          ...[ACP, ...oauthAdapters().map((a) => a.id)].map((id) => ({
            id,
            isConfigured: ({ reader, acpReady }: QuotaReadContext) =>
              (id !== ACP || acpReady) && !!reader?.configured.includes(id),
            unconfiguredReason: ({ reader, acpReady }: QuotaReadContext) =>
              id === ACP && !acpReady && reader?.configured.includes(ACP)
                ? ("waiting for ACP setup" as const)
                : reader
                  ? ("not configured" as const)
                  : ("waiting for Pi session" as const),
            fetchQuota: async (
              { reader }: QuotaReadContext,
              _signal: AbortSignal,
              options?: QuotaReadOptions,
            ) =>
              id === ACP && !inspectAcpRuntime().ready
                ? { ...unavailable(id), reason: "waiting for ACP setup" as const }
                : normalizeAcpSnapshot(await reader!.read(id, options)),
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
        if ((geminiAgyRow(row) || !row.name) && this.geminiPools.acpActive)
          return { ...row, active: true };
        const name = normalizeAcpGroupName(row.name);
        if (name === row.name || seenAcp.has(name)) return row;
        seenAcp.add(name);
        return { ...row, name };
      });
    rows.push(this.geminiPools.ultraRow());
    return { ...quota, rows, acpPrepareStep: ACP_PREPARE_STEP };
  }

  checkAcpReadiness(): void {
    if (this.deps.isClosing()) return;
    this.geminiPools.expire(Date.now());
    const ready = inspectAcpRuntime().ready;
    if (ready === this.acpQuotaReady) return;
    this.acpQuotaReady = ready;
    this.refresh({ providers: [ACP], newlyReadable: ready ? [ACP] : [] });
  }

  refresh(options?: QuotaRefreshOptions): void {
    if (!this.deps.isClosing())
      void this.monitor.refresh(
        () => ({ reader: this.piQuotaReader(), acpReady: inspectAcpRuntime().ready }),
        options,
      );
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
