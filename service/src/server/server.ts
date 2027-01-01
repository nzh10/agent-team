import { writeDailyWorkspaceBackup } from "../storage/workspace-backup";
import type { ServerWsMessage } from "../../../shared/ws-protocol";
import type { GlobalFastState } from "../../../shared/workspace-types";
import { once } from "node:events";
import { spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import { WebSocket, WebSocketServer } from "ws";
import { startCcpaProxy, type CcpaProxy } from "../acp-proxy/proxy";
import { DEFAULT_PREVIEW_PORT, loadConfig, type AppConfig } from "../config/config";
import { applyRuntimeEnvironment, RuntimeConfigError } from "../config/runtime";
import { ProjectManager } from "../project/manager";
import { recoverAttach } from "../project/attach";
import { PushCues } from "../push/cues";
import { PushStore } from "../push/store";
import type { QuotaMonitor } from "../quota/monitor";
import type { OAuthQuotaContext } from "../quota/oauth";
import { GitScanner } from "../repo/scanner";
import { BackendLifecycleCoordinator } from "../session/backend-lifecycle";
import { HostRegistry, LocalHost } from "../session/host";
import { isActiveBackend } from "../session/types";
import { ApfsPiSessionCompressor } from "../storage/apfs-compress";
import {
  assertDeploySocketPath,
  ensurePrivateDir,
  initializePrivateStorage,
  yaatLayout,
} from "../storage/layout";
import { RunGate } from "../storage/run-gate";
import { TelemetryStore } from "../storage/telemetry";
import { providerCapabilities } from "../session/acp/capabilities";
import { MemoryService } from "../memory/service";
import { createMemoryUsageSink, recordUsage } from "../usage/ledger";
import { HistoryResidency } from "../workspace/history-residency";
import { mirrorScheduleRow } from "../workspace/schedule-handoff";
import { ScheduleStore } from "../workspace/schedule-store";
import { Workspace } from "../workspace/workspace";
import { isDeepStrictEqual } from "node:util";
import { BrowserBridgeController } from "./browser-bridge";
import { Auth, isLoopbackHost } from "./auth";
import { AsideHub } from "./aside-hub";
import { DeployControl, type DeployTarget } from "./deploy-control";
import { serviceReport } from "./diagnostics";
import {
  appendMemorySample,
  collectMemoryDiagnostics,
  toMemorySample,
  type MemorySampleReason,
} from "./memory-diagnostics";
import { HttpHandler } from "./http";
import { Previews } from "./http/previews";
import { json } from "./http/response";
import { PreviewServer } from "./preview-server";
import { TerminalRegistry } from "./terminal-registry";
import { VoiceRoutes } from "./http/voice";
import { ModelCatalog, type ModelDiscoverySnapshot } from "./model-discovery";
import { ServerQuotaService } from "./quota-service";
import { SystemMonitor } from "./system";
import { TranscriptWire } from "./transcript-wire";
import { SidebarPreferences } from "./ui-prefs";
import { WorkspaceHub } from "./workspace-hub";
import { WorkspaceRegistry } from "./workspace-registry";
import { WsClientHub } from "./ws-hub";
import { WsMessageRouter, fetchRemoteImages, type RemoteImage } from "./ws-router";

// A killed Pi child cannot unlink its marker. Don't reserve an ephemeral port
// after it has been recycled for a development server.
function liveMcpListener(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  try {
    const pid = Number(fs.readFileSync(file, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH" && code !== "ENOENT";
  }
}

export class Server {
  private readonly browserBridge: BrowserBridgeController;
  private httpServer: http.Server;
  // The port it listens on, once it does: the one the system chose for 0.
  readonly listening: Promise<number>;
  private wss: WebSocketServer;
  private readonly terminalSockets = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  private readonly preview: PreviewServer;
  private readonly registry = new WorkspaceRegistry();
  private config: AppConfig;
  private readonly telemetry: TelemetryStore;
  private readonly memory?: MemoryService;
  private baseDir: string;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private branchTimer: ReturnType<typeof setInterval> | null = null;
  private archiveTimer: ReturnType<typeof setInterval> | null = null;
  private memorySamplePending: Promise<void> = Promise.resolve();
  private readonly catalog: ModelCatalog;
  private workspaceStateLoaded = false;
  private ccpaProxy?: CcpaProxy;
  private readonly runGate = new RunGate();
  private closePromise?: Promise<void>;
  private readonly deploy?: DeployControl;
  readonly controlReady: Promise<void>;
  private restored = false;
  private recoveryReady = false;
  private uploadsDir: string;
  private hostRegistry: HostRegistry;
  private auth: Auth;
  private readonly listenHost: string;
  private http: HttpHandler;
  private push: PushStore;
  private cues: PushCues;
  private readonly wsHub = new WsClientHub();
  private readonly quotaService: ServerQuotaService;
  private readonly quota: QuotaMonitor<OAuthQuotaContext>;
  private readonly apfsCompressor: ApfsPiSessionCompressor;
  private readonly backendLifecycle: BackendLifecycleCoordinator;
  private readonly workspaceHub: WorkspaceHub;
  private readonly asideHub: AsideHub;
  private readonly wsRouter: WsMessageRouter;
  private readonly uiPrefs: SidebarPreferences;
  private system = new SystemMonitor();
  private globalFast: GlobalFastState | null = null;
  private git: GitScanner<Workspace>;
  private projects: ProjectManager;
  private readonly residency: HistoryResidency;
  private readonly transcript: TranscriptWire;
  private readonly schedules: ScheduleStore;

  constructor(
    port: number,
    baseDir: string,
    webDir: string,
    deployTarget?: DeployTarget,
    repoDir = deployTarget?.installedRepoDir,
  ) {
    const layout = yaatLayout(baseDir);
    if (deployTarget) assertDeploySocketPath(yaatLayout(deployTarget.baseDir).deploySocketFile);
    this.config = loadConfig(baseDir);
    const host =
      process.env.AGENT_TEAM_HOST?.trim() || (this.config.auth ? "0.0.0.0" : "127.0.0.1");
    if (!this.config.auth && !isLoopbackHost(host)) {
      throw new Error(
        `Refusing to listen on non-loopback host ${host} without [auth] configured in config.toml. Configure [auth] or set AGENT_TEAM_HOST=127.0.0.1.`,
      );
    }
    this.listenHost = host;
    this.browserBridge = new BrowserBridgeController(this.config.browser, repoDir);
    initializePrivateStorage(layout, this.config.memory.enabled);
    recoverAttach(baseDir);
    this.baseDir = baseDir;
    this.uploadsDir = layout.uploadsDir;
    ensurePrivateDir(this.uploadsDir, layout.root);
    ensurePrivateDir(layout.runDir, layout.root);
    this.telemetry = new TelemetryStore(baseDir, this.config.telemetry);
    if (this.config.memory.enabled)
      this.memory = new MemoryService(baseDir, {
        config: this.config.memory,
        sessionState: (workspaceId, agentId) => this.registry.any(workspaceId)?.agents.get(agentId),
        persistSession: (workspaceId) => this.residency.schedule(workspaceId),
        onTurnSettled: (workspaceId, agentId, settle, owner) =>
          this.registry.any(workspaceId)?.recordMemory(agentId, settle, owner),
        onEvent: (event) => this.wsHub.broadcastUI({ type: "memory_event", event }),
        usageSink: createMemoryUsageSink(baseDir),
      });
    applyRuntimeEnvironment(this.config.server.proxy);
    process.env.YAAT_ACP_PERMISSIONS = this.config.pi.acp?.permissions ?? "yolo";
    if (this.config.pi.acp?.exclude_builtin_skills !== undefined) {
      process.env.YAAT_ACP_EXCLUDE_BUILTIN_SKILLS = JSON.stringify(
        this.config.pi.acp.exclude_builtin_skills,
      );
    } else {
      delete process.env.YAAT_ACP_EXCLUDE_BUILTIN_SKILLS;
    }

    this.push = new PushStore(baseDir);
    this.cues = new PushCues(
      (w) =>
        this.restored &&
        !this.runGate.isClosed &&
        (!w.projectLink || this.projects.get(w.projectLink.projectId)?.archivedAt == null),
      (w, ids) => this.projects.finalReportState(w, ids),
      (notice) => {
        const w = notice.wsId && this.registry.any(notice.wsId);
        if (w) {
          if (notice.trigger === "failed") this.residency.schedule(w.id);
          this.wsHub.broadcastUI({
            type: "workspace_updated",
            workspace: this.workspaceHub.listInfo(w),
            attentionTitle: notice.title,
          });
        }
        void this.push
          .broadcast(notice)
          .catch(() => console.warn("[push] Notification delivery unavailable"));
      },
      (id) => this.projects.get(id)?.name,
    );
    this.schedules = new ScheduleStore(baseDir, {
      onWake: (id) => {
        const workspace = this.registry.root(id);
        if (!workspace || this.runGate.isClosed) return;
        this.wsHub.broadcastUI({
          type: "workspace_updated",
          workspace: this.workspaceHub.listInfo(workspace),
        });
        // Publish the committed state first; never reenter a claim or dispatch synchronously.
        if (this.restored) queueMicrotask(() => this.workspaceHub.wakeDueSchedules(workspace));
      },
    });
    this.residency = new HistoryResidency(
      baseDir,
      this.registry,
      (message) => this.wsHub.broadcastError(message),
      (w) => {
        if (!this.workspaceStateLoaded || this.isProjectSealed(w)) return;
        this.projects.reconcileHistory(w);
        if (this.recoveryReady) w.resumeQueue();
      },
    );
    this.transcript = new TranscriptWire(
      this.registry,
      this.residency,
      () => this.projects,
      this.memory?.store,
    );
    this.uiPrefs = new SidebarPreferences(layout);
    this.catalog = new ModelCatalog({
      sessionModels: () =>
        this.hostRegistry.getAvailableModels((workspaceId) => {
          const w = workspaceId ? this.registry.any(workspaceId) : undefined;
          return Boolean(w && !this.isProjectSealed(w));
        }),
      geminiPriority: () => this.config.pi?.gemini_pool_priority,
      modelsChanged: (previous, current) => {
        this.quotaService.onModelsChanged(previous, current);
        this.workspaceHub.modelsChanged(previous, current);
      },
      codexQuotaChanged: (wasConfigured, notify) =>
        this.quotaService.onCodexQuotaChanged(wasConfigured, notify),
      authChanged: (codexAuth) => this.wsHub.broadcastUI({ type: "codex_auth_update", codexAuth }),
    });
    this.quotaService = new ServerQuotaService({
      geminiPriority: () => this.config.pi?.gemini_pool_priority,
      hasCodexQuota: () => this.catalog.hasCodexQuota,
      hasAcpQuota: () => this.catalog.models.some((m) => m.id.startsWith("antigravity-acp/")),
      dispatchAllowed: () => this.dispatchAllowed,
      isClosing: () => this.runGate.isClosed,
      hasClients: () => this.wsHub.size > 0,
      piHomeDir: layout.piHomeDir,
      broadcastQuota: (quota) => {
        this.wsHub.broadcastUI({ type: "quota_snapshot", quota });
        // A sparse quota sample may have omitted the nearer window. Never extend a deadline.
        if (this.globalFast?.source === "reset") {
          const until = this.quotaService.nextCodexReset();
          if (until && until < this.globalFast.until) {
            this.globalFast = { source: "reset", until };
            this.broadcastSystemStatus();
          }
        }
      },
    });
    this.quota = this.quotaService.monitor;
    this.apfsCompressor = new ApfsPiSessionCompressor(baseDir);
    this.backendLifecycle = new BackendLifecycleCoordinator({
      idleRetireSeconds: this.config.workspace.idle_retire_seconds,
      maxLiveBackends: this.config.workspace.max_live_backends,
    });
    this.hostRegistry = this.initHosts();
    this.auth = new Auth(() => this.config.auth);
    this.git = new GitScanner(
      () => [...this.registry.roots()].filter((w) => !w.isArchived),
      (w) =>
        this.wsHub.broadcastUI({
          type: "workspace_git_update",
          workspaceId: w.id,
          git: w.git,
          pr: w.pr,
        }),
    );
    this.workspaceHub = new WorkspaceHub({
      onUserSubmission: this.memory?.capture,
      baseDir,
      uploadsDir: this.uploadsDir,
      registry: this.registry,
      asideHub: () => this.asideHub,
      config: () => this.config,
      hostRegistry: this.hostRegistry,
      globalFast: {
        current: () => this.currentGlobalFast(),
        nextReset: () => this.quotaService.nextCodexReset(),
        set: (state) => {
          this.globalFast = state;
          this.broadcastSystemStatus({ fastCommand: true });
        },
      },
      residency: this.residency,
      transcript: this.transcript,
      schedules: this.schedules,
      git: this.git,
      catalog: this.catalog,
      cues: this.cues,
      wsHub: this.wsHub,
      quotaService: this.quotaService,
      projects: () => this.projects,
      dispatchAllowed: () => this.dispatchAllowed,
      isClosing: () => this.runGate.isClosed,
      isRestored: () => this.restored,
      isRecoveryReady: () => this.recoveryReady,
      observeDeployActivity: () => this.deploy?.observe(true),
      track: (work) => this.track(work),
      onWorkspaceArchived: (id) => {
        if (this.runGate.allowed) this.apfsCompressor.compress(id);
      },
      cancelPiCompression: (id) => this.apfsCompressor.cancel(id),
    });
    const supportsRecall = (workspace: Workspace, agentId: string) =>
      !workspace.aside && !workspace.projectLink?.isolated && workspace.agents.has(agentId);
    const projectHost = this.workspaceHub.projectHost();
    const memory = this.memory;
    if (memory)
      projectHost.memoryFor = (workspace, agentId) =>
        supportsRecall(workspace, agentId)
          ? memory.recall.tools(
              workspace.id,
              agentId,
              workspace.projectLink?.projectId,
              () =>
                supportsRecall(workspace, agentId) && !workspace.isArchived && this.dispatchAllowed,
              () => workspace.memoryQuery(agentId),
            )
          : undefined;
    this.projects = new ProjectManager(baseDir, projectHost);
    this.asideHub = new AsideHub({
      hydrateAsideQuote: (quote, target) => this.workspaceHub.hydrateAsideQuote(quote, target),
      baseDir,
      uploadsDir: this.uploadsDir,
      registry: this.registry,
      config: () => this.config,
      piConfig: () => this.workspaceHub.piConfig(),
      models: () => this.catalog.models,
      hostRegistry: this.hostRegistry,
      residency: this.residency,
      wsHub: this.wsHub,
      isProjectSealed: (w) => this.isProjectSealed(w),
      toolsFor: (w) => this.projects.toolsFor(w),
      makeCallbacks: (id) => this.workspaceHub.makeCallbacks(id),
      attachEvents: (w) => this.workspaceHub.attachEvents(w),
      listInfo: (w) => this.workspaceHub.listInfo(w),
      unarchiveWorkspace: (w) => this.workspaceHub.unarchiveWorkspace(w),
      cancelRetries: (w) => w.cancelAllRetries(),
      clearRuntimeCaches: (w) => this.workspaceHub.clearRuntimeCaches(w),
    });
    this.wsRouter = new WsMessageRouter({
      uiPrefs: this.uiPrefs,
      uploadsDir: this.uploadsDir,
      registry: this.registry,
      asideHub: this.asideHub,
      wsHub: this.wsHub,
      workspaceHub: this.workspaceHub,
      transcript: this.transcript,
      residency: this.residency,
      schedules: this.schedules,
      projects: this.projects,
      catalog: this.catalog,
      quotaService: this.quotaService,
      dispatchAllowed: () => this.dispatchAllowed,
      track: (work) => this.track(work),
      fetchRemoteImages: (images) => this.fetchRemoteImages(images),
      restartServer: () => this.restartServer(),
    });
    if (deployTarget)
      this.deploy = new DeployControl(
        deployTarget,
        () => ({
          ...this.projects.deployBlockers(),
          bootstrap: this.restored ? 0 : 1,
          workspaces: this.registry.all().filter((w) => w.deployBusy).length,
          requests: this.runGate.pending + this.wsRouter.pendingSendCount,
          backendCleanup: this.hostRegistry
            .getAll()
            .reduce((n, host) => n + (host.pendingCleanup ?? 0), 0),
          probes: (this.catalog.checkingAuth ? 1 : 0) + (this.quotaService.inFlight ? 1 : 0),
          retries: this.registry.all().reduce((n, w) => n + w.pendingRetryCount, 0),
          shutdown: this.runGate.isClosed ? 1 : 0,
        }),
        async (signal) => {
          const results = await Promise.allSettled(
            this.registry.all().map((w) => w.retireIdleProcesses(signal)),
          );
          if (results.some((result) => result.status === "rejected"))
            throw new Error("Backend retirement failed");
        },
        () => {
          if (!this.dispatchAllowed) return;
          this.projects.resumeDispatch();
          for (const w of this.registry.all())
            if (!w.isArchived) for (const id of w.agents.keys()) w.dequeueNext(id);
        },
        undefined,
        () =>
          this.registry
            .all()
            .flatMap((w) => {
              const reason = w.deployBusyReason;
              if (!reason) return [];
              const title = w.name
                ? w.name.length > 80
                  ? `${w.name.slice(0, 77)}...`
                  : w.name
                : undefined;
              return [{ id: w.id, ...(title ? { title } : {}), reason }];
            })
            .slice(0, 20),
        () => {
          const details: Record<string, string[]> = { ...this.projects.deployBlockerDetails() };
          const probes = [
            ...(this.catalog.checkingAuth ? ["Auth check in progress"] : []),
            ...(this.quotaService.inFlight ? ["Quota refresh in progress"] : []),
          ];
          if (probes.length) details.probes = probes;
          return details;
        },
        (top) => this.collectMemory(top),
        this.runGate,
      );

    this.http = new HttpHandler({
      auth: this.auth,
      webDir,
      uploadsDir: this.uploadsDir,
      baseDir,
      cwdOf: (id) => this.registry.root(id)?.cwd,
      prBaseOf: (id) => this.registry.root(id)?.pr?.base,
      projectOf: (id) => this.projects.paths(id),
      projects: this.projects,
      notesOf: (id) => {
        const project = this.registry.root(id)?.projectLink?.projectId;
        return project && this.projects.paths(project)?.notesDir;
      },
      diagnostics: () =>
        serviceReport(
          baseDir,
          this.config,
          this.modelDiscoverySnapshot(),
          process.env,
          this.ccpaProxy?.health() ?? null,
          process.platform,
          this.browserBridge.diagnosticsSummary(),
        ),
      memoryDiagnostics: (top) => this.collectMemory(top),
      browserBridge: this.browserBridge,
      telemetry: this.telemetry,
      push: this.push,
      memory: {
        baseDir,
        memory: this.memory,
        workspaceSummaryOf: (id) => {
          const ws = this.registry.any(id);
          if (!ws) return null;
          const state = ws.getState();
          const info = ws.getInfo(false);
          const ctxByAgent = new Map(info.agents.map((a) => [a.id, a.context]));
          return {
            id: state.id,
            name: state.name,
            archived: ws.isArchived,
            defaultAgentId: state.agents[0]?.id,
            projectScope: ws.projectLink?.projectId,
            agents: state.agents.map((agentState) => ({
              state: agentState,
              liveContext: ctxByAgent.get(agentState.id),
              recallSupported: supportsRecall(ws, agentState.id),
              stateful:
                agentState.session.config.backend === "codex" ||
                providerCapabilities(agentState.session.config.model?.split("/")[0]).stateful,
            })),
          };
        },
      },
      previews: new Previews(repoDir),
      workspacesOf: () =>
        Array.from(this.registry.roots(), (w) => ({
          id: w.id,
          cwd: w.cwd,
          hostId: w.hostId,
          archived: w.isArchived,
        })),
      voice: new VoiceRoutes(
        baseDir,
        (id) => this.registry.any(id),
        (ws) => ({
          name: ws.projectLink && this.projects.get(ws.projectLink.projectId)?.name,
          presets: this.config.presets.map((preset) => preset.name),
          projects: this.projects.list().map((project) => project.name),
          ...this.config.voice,
        }),
      ),
    });
    this.preview = new PreviewServer({
      host,
      port: this.config.preview?.port ?? DEFAULT_PREVIEW_PORT,
      previewOrigin: this.config.preview?.preview_origin,
      internalPort: (candidate) => {
        const main = this.httpServer.address() as AddressInfo | null;
        const bridge = this.browserBridge.diagnosticsSummary();
        return (
          candidate === main?.port ||
          candidate === bridge.configuredPort ||
          candidate === bridge.port ||
          (this.ccpaProxy !== undefined &&
            candidate === Number(new URL(this.ccpaProxy.url).port)) ||
          this.hostRegistry.getAll().some((local) => candidate === local.panelPort) ||
          liveMcpListener(layout.mcpListenerPrefix + candidate)
        );
      },
    });
    this.httpServer = http.createServer((req, res) => {
      res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
      if (req.method !== "POST" || req.url !== "/api/preview") return this.http.handle(req, res);
      if (this.runGate.isClosed || !this.http.authorizeSocket(req))
        return json(res, 403, { error: "Preview not authorized" });
      void this.preview
        .open(req, res)
        .catch(() => json(res, 500, { error: "Preview unavailable" }));
    });
    this.wss = new WebSocketServer({
      noServer: true,
      // History pages and stream events are highly repetitive JSON; deflate
      // cuts them several-fold, which matters most on mobile links.
      perMessageDeflate: { threshold: 1024 },
    });
    this.httpServer.on("upgrade", (req, socket, head) => {
      const reject = (status: string) =>
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      if (this.runGate.isClosed || !this.http.authorizeSocket(req))
        return reject("401 Unauthorized");
      const route = req.url?.split("?", 1)[0];
      if (route === "/" || route === "/ws") {
        const params = new URL(req.url!, "http://localhost").searchParams;
        const requestedWsId = params.get("ws") ?? undefined;
        const preloadTail = requestedWsId !== undefined || params.get("tail") === "1";
        return this.wss.handleUpgrade(req, socket, head, (ws) =>
          this.onConnect(ws, requestedWsId, preloadTail),
        );
      }
      if (route !== "/ws/terminal") return reject("404 Not Found");
      const id = new URL(req.url!, "http://localhost").searchParams.get("wsId");
      const workspace = id && this.registry.root(id);
      const host = workspace && this.hostRegistry.get(workspace.hostId);
      if (!workspace || workspace.isArchived || !host || !host.connected || !host.terminals)
        return reject("404 Not Found");
      const terminals = host.terminals;
      this.terminalSockets.handleUpgrade(req, socket, head, (ws) =>
        terminals.attach(ws, workspace.id, workspace.cwd),
      );
    });
    this.wsHub.startHeartbeat();

    // Give the UI first claim on a shared port. Otherwise make the bridge
    // available before recovering queued work.
    const sharedPort = this.config.browser?.port === port;
    const restoring = this.startRuntime(sharedPort).finally(() => {
      this.restored = true;
    });
    void restoring.then(
      () => {
        for (const w of this.registry.roots()) this.workspaceHub.wakeDueSchedules(w);
      },
      () => {},
    );
    // The search index catches up with the history in the background.
    this.residency.searchIndex.changed();
    this.statusTimer = setInterval(() => {
      this.quotaService.geminiPools.expire(Date.now());
      this.broadcastSystemStatus();
    }, 3000);
    this.branchTimer = setInterval(() => {
      void this.git.scan();
    }, 3000);
    this.archiveTimer = setInterval(() => {
      if (!this.recoveryReady || this.runGate.isClosed) return;
      this.backup();
      this.sweepArchives();
      this.recordMemorySample("hourly");
    }, 3600_000);

    this.listening = restoring.then(async () => {
      if (this.runGate.isClosed) return port;
      this.httpServer.listen(port, this.listenHost);
      await once(this.httpServer, "listening");
      const bound = (this.httpServer.address() as AddressInfo).port;
      if (sharedPort && !this.runGate.isClosed) await this.startBridge();
      console.log(`Yet another Agent Team server listening on http://${this.listenHost}:${bound}`);
      return bound;
    });
    this.controlReady = this.listening.then(() => this.deploy?.listen());
  }

  private async startBridge(): Promise<void> {
    await this.browserBridge.start();
  }

  private async startRuntime(sharedPort: boolean): Promise<void> {
    const proxy = this.config.pi.acp?.proxy;
    if (proxy?.enabled !== false) {
      this.ccpaProxy = await startCcpaProxy({
        baseDir: this.baseDir,
        upstreamUrl: proxy?.upstream_url,
      });
    }
    if (this.runGate.isClosed) return;
    if (!sharedPort) await this.startBridge();
    if (this.runGate.isClosed) return;
    this.watchConfig();
    const restoring = this.restoreState();
    void this.git.scan();
    await restoring;

    if (!this.runGate.isClosed) {
      this.sweepArchives();
      this.recordMemorySample("startup");
    }
  }

  private get dispatchAllowed(): boolean {
    return this.runGate.allowed;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    return this.runGate.track(work);
  }

  private initHosts(): HostRegistry {
    const registry = new HostRegistry();
    for (const [id, cfg] of Object.entries(this.config.hosts)) {
      registry.register(
        new LocalHost(
          id,
          cfg.label,
          this.quotaService.hostCallbacks(),
          {
            recordUsage: (observation) => recordUsage(this.baseDir, observation),
          },
          () => this.ccpaProxy,
          this.backendLifecycle,
          () => ({
            ...this.browserBridge.sessionEnv(),
            YAAT_MCP_LISTENER_PREFIX: yaatLayout(this.baseDir).mcpListenerPrefix,
          }),
          new TerminalRegistry(),
        ),
      );
    }
    console.log(
      `Hosts: ${registry
        .getAll()
        .map((h) => `${h.id} (${h.type})`)
        .join(", ")}`,
    );
    return registry;
  }

  // Check at use, not on a timer: queued turns may cross the deadline while opening a thread.
  private currentGlobalFast(): GlobalFastState | null {
    if (this.globalFast && Date.now() >= this.globalFast.until) this.globalFast = null;
    return this.globalFast;
  }

  private getSystemStatus(): Extract<ServerWsMessage, { type: "system_status" }> {
    return {
      type: "system_status",
      ...this.system.snapshot(),
      globalFast: this.currentGlobalFast(),
    };
  }

  private broadcastSystemStatus(command?: { fastCommand: true }): void {
    if (this.wsHub.size === 0) return;
    this.wsHub.broadcastUI({ ...this.getSystemStatus(), ...command });
  }

  private onConnect(ws: WebSocket, requestedWsId: string | undefined, preloadTail: boolean): void {
    this.wsHub.attach(ws, (client, msg) => this.wsRouter.handleMessage(client, msg));
    ws.on("close", () => this.transcript.clearSearch(ws));
    this.projects.showAllAwaiting();
    const init = this.workspaceHub.initPayload(
      this.http.buildId(),
      this.telemetry.enabled,
      requestedWsId,
    );
    let tail: ServerWsMessage | undefined;
    if (preloadTail) {
      let target = requestedWsId === undefined ? undefined : this.registry.root(requestedWsId);
      if (!target) {
        // Match the workspace list's lastMessageAt (projected from lastActivityAt).
        for (const w of this.registry.roots()) {
          if (w.isArchived || this.isProjectSealed(w)) continue;
          if (!target || w.lastActivityAt > target.lastActivityAt) target = w;
        }
      }
      if (target) {
        tail = this.transcript.reply(
          { type: "load_messages", workspaceId: target.id, limit: 15, preload: true },
          target,
        );
      }
    }
    this.wsHub.sendJson(ws, {
      ...init,
      ...(tail && { tailPiggybacked: true }),
      uiPrefs: this.uiPrefs.snapshot,
    });
    if (tail) this.wsHub.sendJson(ws, tail);
    this.wsHub.sendJson(ws, this.getSystemStatus());
    if (init.archiveDeferred) {
      setImmediate(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const archive = this.workspaceHub.archivedDirectoryPayload(requestedWsId) ?? {
          type: "workspaces_archive",
          workspaces: [],
          asides: [],
        };
        this.wsHub.sendJson(ws, archive);
      });
    }
    this.quotaService.refresh({ force: false });
  }

  private isProjectSealed(w: Workspace): boolean {
    return this.workspaceHub.isProjectSealed(w);
  }

  private collectMemory(top?: number) {
    return collectMemoryDiagnostics(
      {
        registry: this.registry,
        residency: this.residency,
        wsHub: this.wsHub,
        baseDir: this.baseDir,
      },
      top,
    );
  }

  private recordMemorySample(reason: MemorySampleReason): void {
    const run = async () => {
      if (this.runGate.isClosed) return;
      const report = await this.collectMemory(5);
      if (this.runGate.isClosed) return;
      appendMemorySample(this.baseDir, toMemorySample(report, reason));
    };
    this.memorySamplePending = this.memorySamplePending
      .then(run)
      .catch((error: unknown) => console.error(`[memory-diag] ${reason} sample failed:`, error));
  }

  private sweepArchives(): void {
    this.workspaceHub.sweepArchives();
  }

  private fetchRemoteImages(images: RemoteImage[]): Promise<void> {
    return fetchRemoteImages(this.config.server.remote_uploads_url, images);
  }

  modelDiscoverySnapshot(): ModelDiscoverySnapshot {
    return this.workspaceHub.modelDiscoverySnapshot();
  }

  private refreshPiCatalog(): Promise<void> {
    return this.catalog.refreshPi(this.config, this.baseDir, this.hostRegistry.getDefault());
  }

  // Hot-reload config.toml ([runtime], [server.proxy], [hosts.*], and [pi.acp]
  // stay pinned to startup; [auth] removal is ignored on non-loopback binds).
  // watchFile (polling) survives atomic rename-writes editors do.
  private watchConfig(): void {
    const configPath = yaatLayout(this.baseDir).configFile;
    fs.watchFile(configPath, { interval: 2000 }, () => {
      const previousPresets = this.config.presets;
      const previousLanguage = this.config.user.language;
      const previousScheduleAccess = this.config.workspace.agent_schedule;
      const previousProjects = this.config.projects;
      const previousTelemetry = this.config.telemetry;
      const previousGeminiPriority = this.config.pi.gemini_pool_priority;
      if (this.runGate.isClosed) return;
      try {
        const next = loadConfig(this.baseDir);
        // Service-level environment is fixed for the lifetime of this process.
        next.memory = this.config.memory;
        next.browser = this.config.browser;
        next.preview = this.config.preview;
        next.server.proxy = this.config.server.proxy;
        next.pi.acp = this.config.pi.acp;
        if (!next.auth && this.config.auth && !isLoopbackHost(this.listenHost)) {
          next.auth = this.config.auth;
          const warning = `Ignoring removal of [auth] in config.toml while bound to non-loopback host ${this.listenHost}; keeping existing authentication active.`;
          console.warn(`[config] ${warning}`);
          this.wsHub.broadcastError(warning);
        }
        this.config = next;
      } catch (error) {
        return this.wsHub.broadcastError(
          error instanceof RuntimeConfigError
            ? `config.toml reload failed; previous settings are still in use. ${error.message}`
            : "config.toml reload failed; previous settings are still in use. Run --doctor to inspect the file.",
        );
      }
      const presets = this.config.presets;
      const languageChanged = this.config.user.language !== previousLanguage;
      const presetsChanged =
        presets.length !== previousPresets.length ||
        presets.some(
          (preset, i) =>
            preset.name !== previousPresets[i].name ||
            preset.model !== previousPresets[i].model ||
            preset.effort !== previousPresets[i].effort ||
            preset.when_to_use !== previousPresets[i].when_to_use,
        );
      const scheduleAccessChanged = this.config.workspace.agent_schedule !== previousScheduleAccess;
      const projectsChanged = !isDeepStrictEqual(previousProjects, this.config.projects);
      if (presetsChanged || languageChanged || scheduleAccessChanged || projectsChanged) {
        for (const workspace of this.registry.roots()) {
          if (workspace.projectLink?.role === "lead") this.workspaceHub.refreshLeadTools(workspace);
          else if (languageChanged || scheduleAccessChanged)
            this.workspaceHub.applyPanelTools(workspace);
        }
      }
      this.wsHub.broadcastUI({ type: "identities_update", user: this.config.user, presets });
      const telemetry = this.config.telemetry;
      if (
        telemetry.enabled !== previousTelemetry.enabled ||
        telemetry.retention_days !== previousTelemetry.retention_days
      ) {
        this.telemetry.configure(telemetry);
        this.wsHub.broadcastUI({
          type: "telemetry_config",
          telemetryEnabled: this.telemetry.enabled,
        });
      }
      this.backendLifecycle.configure({
        idleRetireSeconds: this.config.workspace.idle_retire_seconds,
        maxLiveBackends: this.config.workspace.max_live_backends,
      });
      const piConfig = this.workspaceHub.piConfig();
      this.hostRegistry.setPiConfig(piConfig);
      if (!isDeepStrictEqual(previousGeminiPriority, this.config.pi.gemini_pool_priority)) {
        this.catalog.refresh();
      }
      if (this.dispatchAllowed) void this.track(this.refreshPiCatalog());
      console.log("[config] reloaded config.toml");
    });
  }

  private async restartServer(): Promise<void> {
    const command =
      this.config.server.restart_command ??
      (process.platform === "darwin"
        ? undefined
        : ["systemctl", "--user", "restart", "agent-team-server"]);
    if (!command?.length)
      return this.wsHub.broadcastError(
        "Server restart is disabled: set server.restart_command in config.toml",
      );

    console.log("[restart] Persisting all state before restart...");
    this.residency.flushAll();
    this.wsHub.broadcastError("Server is restarting...");
    await this.close();
    const child = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore" });
    child.unref();
    console.log("[restart] Restart command launched after server shutdown...");
    setTimeout(() => process.exit(0), 500);
  }

  private backup(): void {
    try {
      writeDailyWorkspaceBackup(yaatLayout(this.baseDir));
    } catch (error) {
      console.error("[state] daily snapshot failed", error);
    }
  }

  private async restoreState(): Promise<void> {
    const piConfig = this.workspaceHub.piConfig();
    const states = this.residency.readStates();
    this.backup();
    const availableRoots = new Set<string>();
    for (const wsState of states) {
      if (
        !wsState.aside &&
        wsState.agents.every((agent) => isActiveBackend(agent.session.config.backend))
      ) {
        availableRoots.add(wsState.id);
      }
    }
    for (const wsState of states) {
      const unsupported = wsState.agents.find(
        (agent) => !isActiveBackend(agent.session.config.backend),
      );
      if (unsupported) {
        const backend = unsupported.session.config.backend ?? "unknown";
        this.residency.preserveUnavailable(wsState.id);
        console.error(
          `[state] ${wsState.id}: backend "${backend}" is unsupported; workspace not restored`,
        );
        continue;
      }
      if (wsState.aside && !availableRoots.has(wsState.aside.parentWorkspaceId)) {
        this.residency.preserveUnavailable(wsState.id);
        console.error(
          `[state] ${wsState.id}: parent workspace "${wsState.aside.parentWorkspaceId}" is unavailable; Aside not restored`,
        );
        continue;
      }
      for (const agent of wsState.agents) {
        if (agent.session.config.backend === "pi") Object.assign(agent.session.config, piConfig);
      }
      const workspace = Workspace.fromState(
        wsState,
        this.hostRegistry,
        this.workspaceHub.makeCallbacks(wsState.id),
        { dataDir: this.baseDir, uploadsDir: this.uploadsDir },
      );
      this.workspaceHub.attachEvents(workspace);
      this.registry.add(workspace);
      // Turns the stop cut short are written (and searchable) right away.
      if (workspace.hasChanges()) this.residency.flush(workspace.id);
      if (!workspace.aside && !workspace.sealed) this.workspaceHub.applyPanelTools(workspace);
    }
    for (const aside of this.registry.asides()) {
      if (!this.isProjectSealed(aside)) this.workspaceHub.applyPanelTools(aside);
    }
    await Promise.all(
      this.registry
        .all()
        .filter((w) => w.sealed)
        .map((w) => w.releaseSealedSessions()),
    );
    this.workspaceStateLoaded = true;
    for (const w of this.registry.roots())
      if (w.isArchived || w.sealed) this.schedules.invalidate(w.id);
    this.residency.settleOnRestore((workspace) => {
      workspace.settleStartingOnRestore();
      workspace.settlePlainDispatchingOnRestore();
      this.projects.reconcileHistory(workspace);
      for (const row of workspace.messages) {
        if (row.triggerId) mirrorScheduleRow(this.schedules, workspace.id, row);
      }
    });
    await Promise.all([this.refreshPiCatalog(), this.catalog.recheckAuth(false)]);
    await this.resumeRestoredWork();
  }

  private async resumeRestoredWork(): Promise<void> {
    if (this.runGate.isClosed) return;
    for (const project of this.projects.list()) {
      if (project.status === "sealed") {
        const members = [...this.registry.roots()].filter(
          (w) => w.projectLink?.projectId === project.id,
        );
        const alreadySealed = members.every(
          (w) => w.sealed && this.registry.childrenOf(w.id).every((child) => child.sealed),
        );
        if (!alreadySealed) {
          await this.projects.sealProject(project.id, project.sealedReason ?? undefined);
          this.workspaceHub.removeProjectRuntimeCaches(project.id);
        }
      } else await this.projects.drainInbox(project.id, false);
    }
    if (this.runGate.isClosed) return;
    // Messages still queued when the server went down, and retries of turns
    // a rate limit paused; spaced out so a restart does not start many CLI
    // sessions at once.
    for (const workspace of this.registry.all()) {
      if (workspace.isArchived || this.isProjectSealed(workspace)) continue;
      for (const [agentId] of workspace.agents) {
        if (workspace.hasPendingWake(agentId)) {
          workspace.scheduleRetry(agentId, (workspace.retryDeadline(agentId) ?? 0) - Date.now());
        }
      }
      workspace.resumeQueue();
    }

    this.projects.archiveShelved();
    this.projects.recheckWorkers();
    this.recoveryReady = true;
    for (const w of this.registry.roots()) {
      this.projects.recovery.restore(w);
    }
    const archived = [...this.registry.roots()].filter((w) => w.isArchived).length;
    console.log(`Restored ${this.registry.rootCount} workspace(s), ${archived} archived`);
  }

  close(): Promise<void> {
    return (this.closePromise ??= this.closeOnce());
  }

  private async closeOnce(): Promise<void> {
    this.runGate.close();
    this.backendLifecycle.close();
    await this.apfsCompressor.close();
    this.schedules.close();
    this.catalog.close();
    this.projects.recovery.close();
    this.telemetry.close();
    await this.memory?.close();
    this.quotaService.stop();
    const retiring = this.deploy?.close();
    if (retiring) await retiring;
    await this.listening.catch(() => undefined);
    await Promise.all([this.browserBridge.close(), this.preview.close()]);
    this.wsHub.stopHeartbeat();
    this.projects.close();
    fs.unwatchFile(yaatLayout(this.baseDir).configFile);
    for (const ws of this.registry.all()) ws.cancelAllRetries();
    if (this.statusTimer) clearInterval(this.statusTimer);
    if (this.branchTimer) clearInterval(this.branchTimer);
    await this.git.pending; // git retains its Windows cwd until the scan process exits.
    if (this.archiveTimer) clearInterval(this.archiveTimer);
    await this.memorySamplePending;
    const allWorkspaces = this.registry.all();
    for (const ws of allWorkspaces) {
      try {
        ws.abortAll("restart");
      } catch (e) {
        console.error(`[close] ${ws.id}:`, e);
      }
    }
    // A failed startup must not replace the on-disk index with an empty one.
    if (this.workspaceStateLoaded) this.residency.flushAll();
    await Promise.allSettled(allWorkspaces.map((ws) => ws.dispose()));
    const hosts = await Promise.allSettled(
      this.hostRegistry.getAll().map((host) => Promise.resolve(host.close?.())),
    );
    await this.ccpaProxy
      ?.close()
      .catch((error: unknown) => console.error("[close] ACP proxy shutdown failed", error));
    await this.residency.close();
    this.wsHub.terminateAll();
    for (const socket of this.terminalSockets.clients) socket.terminate();
    await Promise.all([
      new Promise<void>((resolve) => this.terminalSockets.close(() => resolve())),
      new Promise<void>((resolve) => this.wss.close(() => resolve())),
      new Promise<void>((resolve) => this.httpServer.close(() => resolve())),
    ]);
    for (const result of hosts)
      if (result.status === "rejected")
        console.error("[close] host shutdown failed", result.reason);
  }
}
