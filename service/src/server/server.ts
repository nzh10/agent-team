import { spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import { WebSocketServer, type WebSocket } from "ws";
import { startCcpaProxy, type CcpaProxy } from "../acp-proxy/proxy";
import { loadConfig, type AppConfig } from "../config/config";
import { applyRuntimeEnvironment, RuntimeConfigError } from "../config/runtime";
import { ProjectManager } from "../project/manager";
import { PushCues } from "../push/cues";
import { PushStore } from "../push/store";
import type { QuotaMonitor } from "../quota/monitor";
import { GitScanner } from "../repo/scanner";
import { HostRegistry, LocalHost } from "../session/host";
import { isActiveBackend } from "../session/types";
import {
  assertCurrentLayout,
  assertDeploySocketPath,
  ensurePrivateDir,
  initializePrivateStorage,
  yaatLayout,
} from "../storage/layout";
import { TelemetryStore } from "../storage/telemetry";
import { recordUsage } from "../usage/ledger";
import { HistoryResidency } from "../workspace/history-residency";
import { mirrorScheduleRow } from "../workspace/schedule-handoff";
import { ScheduleStore } from "../workspace/schedule-store";
import { Workspace } from "../workspace/workspace";
import { Auth } from "./auth";
import { AsideHub } from "./aside-hub";
import { DeployControl, type DeployTarget } from "./deploy-control";
import { serviceReport } from "./diagnostics";
import { HttpHandler } from "./http";
import { ModelCatalog, type ModelDiscoverySnapshot } from "./model-discovery";
import { ServerQuotaService, type QuotaReadContext } from "./quota-service";
import { RateLimitRetryScheduler } from "./retry-scheduler";
import { SystemMonitor } from "./system";
import { TranscriptWire } from "./transcript-wire";
import { WorkspaceHub } from "./workspace-hub";
import { WorkspaceRegistry } from "./workspace-registry";
import { WsClientHub } from "./ws-hub";
import { WsMessageRouter, fetchRemoteImages, type RemoteImage } from "./ws-router";

export class Server {
  private httpServer: http.Server;
  // The port it listens on, once it does: the one the system chose for 0.
  readonly listening: Promise<number>;
  private wss: WebSocketServer;
  private readonly registry = new WorkspaceRegistry();
  private config: AppConfig;
  private readonly telemetry: TelemetryStore;
  private baseDir: string;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private branchTimer: ReturnType<typeof setInterval> | null = null;
  private archiveTimer: ReturnType<typeof setInterval> | null = null;
  private readonly catalog: ModelCatalog;
  private readonly restoring: Promise<void>;
  private workspaceStateLoaded = false;
  private ccpaProxy?: CcpaProxy;
  private closing = false;
  private closePromise?: Promise<void>;
  private readonly deploy?: DeployControl;
  readonly controlReady: Promise<void>;
  private pendingWork = 0;
  private restored = false;
  private recoveryReady = false;
  private uploadsDir: string;
  private hostRegistry: HostRegistry;
  private auth: Auth;
  private http: HttpHandler;
  private push: PushStore;
  private cues: PushCues;
  private readonly wsHub = new WsClientHub();
  private readonly quotaService: ServerQuotaService;
  private readonly quota: QuotaMonitor<QuotaReadContext>;
  private readonly retries: RateLimitRetryScheduler;
  private readonly workspaceHub: WorkspaceHub;
  private readonly asideHub: AsideHub;
  private readonly wsRouter: WsMessageRouter;
  private system = new SystemMonitor();
  private git: GitScanner<Workspace>;
  private projects: ProjectManager;
  private readonly residency: HistoryResidency;
  private readonly transcript: TranscriptWire;
  private readonly schedules: ScheduleStore;
  private readonly startupPiAcp: NonNullable<AppConfig["pi"]>["acp"];

  constructor(port: number, baseDir: string, webDir: string, deployTarget?: DeployTarget) {
    const layout = yaatLayout(baseDir);
    assertCurrentLayout(baseDir, { installedRepoDir: deployTarget?.installedRepoDir });
    if (deployTarget) assertDeploySocketPath(yaatLayout(deployTarget.baseDir).deploySocketFile);
    this.config = loadConfig(baseDir);
    initializePrivateStorage(layout);
    this.baseDir = baseDir;
    this.uploadsDir = layout.uploadsDir;
    ensurePrivateDir(this.uploadsDir, layout.root);
    this.startupPiAcp = this.config.pi.acp ? { ...this.config.pi.acp } : undefined;
    this.telemetry = new TelemetryStore(baseDir, this.config.telemetry);
    applyRuntimeEnvironment(this.config.server.proxy, this.config.pi.acp?.binary);

    this.push = new PushStore(baseDir);
    this.cues = new PushCues(
      (w) =>
        this.restored &&
        !this.closing &&
        (!w.projectLink || this.projects.get(w.projectLink.projectId)?.archivedAt == null),
      (w, ids) => this.projects.finalReportState(w, ids),
      (notice) => {
        void this.push
          .broadcast(notice)
          .catch(() => console.warn("[push] Notification delivery unavailable"));
      },
    );
    this.schedules = new ScheduleStore(baseDir, {
      onWake: (id) => {
        const workspace = this.registry.root(id);
        if (!workspace || this.closing) return;
        this.wsHub.broadcastUI({
          type: "workspace_updated",
          workspace: this.workspaceHub.listInfo(workspace),
        });
        // Publish the committed state first; never reenter a claim or dispatch synchronously.
        if (this.restored) queueMicrotask(() => this.workspaceHub.wakeDueSchedules(workspace));
      },
    });
    this.residency = new HistoryResidency(baseDir, this.registry, (message) =>
      this.wsHub.broadcastError(message),
    );
    this.transcript = new TranscriptWire(baseDir, this.registry, this.residency);
    this.catalog = new ModelCatalog({
      sessionModels: () =>
        this.registry
          .all()
          .flatMap((w) =>
            this.isProjectSealed(w)
              ? []
              : [...w.agents.values()].flatMap(
                  ({ session }) => session.getAvailableModels?.() ?? [],
                ),
          ),
      modelsChanged: (previous, current) => {
        this.quotaService.geminiPools.setModels(current);
        this.workspaceHub.modelsChanged(previous, current);
      },
      codexQuotaChanged: (wasConfigured, notify) =>
        this.quotaService.onCodexQuotaChanged(wasConfigured, notify),
      authChanged: (codexAuth) => this.wsHub.broadcastUI({ type: "codex_auth_update", codexAuth }),
    });
    this.quotaService = new ServerQuotaService({
      geminiPriority: () => this.config.pi?.gemini_pool_priority,
      hasCodexQuota: () => this.catalog.hasCodexQuota,
      dispatchAllowed: () => this.dispatchAllowed,
      isClosing: () => this.closing,
      hasClients: () => this.wsHub.size > 0,
      hostRegistry: () => this.hostRegistry,
      broadcastQuota: (quota) => this.wsHub.broadcastUI({ type: "quota_snapshot", quota }),
    });
    this.quota = this.quotaService.monitor;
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
    this.retries = new RateLimitRetryScheduler({
      workspace: (id) => this.registry.any(id),
      loadWorkspace: (w) => this.residency.load(w),
      schedulePersist: (wsId) => this.residency.schedule(wsId),
      takeStartSlot: (delay) => this.projects.takeStartSlot(delay),
      onWorkerIdle: (w) => {
        if (!w.aside) this.projects.workerIdle(w);
      },
    });
    this.workspaceHub = new WorkspaceHub({
      baseDir,
      uploadsDir: this.uploadsDir,
      registry: this.registry,
      asideHub: () => this.asideHub,
      config: () => this.config,
      startupPiAcp: this.startupPiAcp,
      hostRegistry: this.hostRegistry,
      residency: this.residency,
      transcript: this.transcript,
      schedules: this.schedules,
      git: this.git,
      catalog: this.catalog,
      cues: this.cues,
      wsHub: this.wsHub,
      quotaService: this.quotaService,
      retries: this.retries,
      projects: () => this.projects,
      dispatchAllowed: () => this.dispatchAllowed,
      isRestored: () => this.restored,
      isRecoveryReady: () => this.recoveryReady,
      observeDeployActivity: () => this.deploy?.observe(true),
      track: (work) => this.track(work),
    });
    this.projects = new ProjectManager(baseDir, this.workspaceHub.projectHost());
    this.asideHub = new AsideHub({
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
      listInfo: (w) => this.workspaceHub.listInfo(w),
      unarchiveWorkspace: (w) => this.workspaceHub.unarchiveWorkspace(w),
      onPromotedAgentAdded: (parent, agent) => this.workspaceHub.finishAgentAdded(parent, agent),
      cancelRetries: (w) => this.retries.cancelWorkspace(w),
      clearRuntimeCaches: (w) => this.workspaceHub.clearRuntimeCaches(w),
    });
    this.wsRouter = new WsMessageRouter({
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
          requests: this.pendingWork + this.wsRouter.pendingSendCount,
          backendCleanup: this.hostRegistry
            .getAll()
            .reduce((n, host) => n + (host.pendingCleanup ?? 0), 0),
          probes: (this.catalog.checkingAuth ? 1 : 0) + (this.quotaService.inFlight ? 1 : 0),
          retries: this.retries.pendingCount,
          shutdown: this.closing ? 1 : 0,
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
      );

    this.http = new HttpHandler(
      this.auth,
      webDir,
      this.uploadsDir,
      baseDir,
      (id) => this.registry.root(id)?.cwd,
      (id) => this.registry.root(id)?.pr?.base,
      (id) => this.projects.paths(id),
      undefined,
      (id) => {
        const project = this.registry.root(id)?.projectLink?.projectId;
        return project && this.projects.paths(project)?.notesDir;
      },
      () =>
        serviceReport(
          baseDir,
          this.config,
          this.modelDiscoverySnapshot(),
          process.env,
          this.ccpaProxy?.health() ?? null,
        ),
      this.telemetry,
      this.push,
      (id) => {
        const info = this.registry.root(id)?.getInfo(false);
        if (!info) return undefined;
        const windows: Record<string, number> = {};
        for (const agent of info.agents) {
          if (agent.context?.window && agent.context.window > 0) {
            windows[agent.id] = agent.context.window;
          }
        }
        return windows;
      },
    );
    this.httpServer = http.createServer((req, res) => this.http.handle(req, res));
    this.wss = new WebSocketServer({
      server: this.httpServer,
      verifyClient: (info: { req: http.IncomingMessage }) => this.auth.isAuthenticated(info.req),
      // History pages and stream events are highly repetitive JSON; deflate
      // cuts them several-fold, which matters most on mobile links.
      perMessageDeflate: { threshold: 1024 },
    });
    this.wss.on("connection", (ws) => this.onConnect(ws));
    this.wsHub.startHeartbeat();
    this.quotaService.checkAcpReadiness();

    this.restoring = this.startRuntime().finally(() => {
      this.restored = true;
    });
    void this.restoring.then(
      () => {
        for (const w of this.registry.roots()) this.workspaceHub.wakeDueSchedules(w);
      },
      () => {},
    );
    // The search index catches up with the history in the background.
    this.residency.searchIndex.changed();
    this.statusTimer = setInterval(() => {
      this.quotaService.checkAcpReadiness();
      this.broadcastSystemStatus();
    }, 3000);
    this.branchTimer = setInterval(() => {
      void this.git.scan();
    }, 3000);
    this.archiveTimer = setInterval(() => this.sweepArchives(), 3600_000);

    const host = process.env.AGENT_TEAM_HOST || "0.0.0.0";
    this.listening = this.restoring.then(
      () =>
        new Promise<number>((resolve) => {
          if (this.closing) {
            resolve(port);
            return;
          }
          this.httpServer.listen(port, host, () => {
            const bound = (this.httpServer.address() as AddressInfo).port;
            console.log(`Agent Team server listening on http://${host}:${bound}`);
            resolve(bound);
          });
        }),
    );
    this.controlReady = this.listening.then(() => this.deploy?.listen());
  }

  private async startRuntime(): Promise<void> {
    const proxy = this.startupPiAcp?.proxy;
    if (proxy?.enabled !== false) {
      this.ccpaProxy = await startCcpaProxy({
        baseDir: this.baseDir,
        upstreamUrl: proxy?.upstream_url,
      });
    }
    if (this.closing) return;
    this.watchConfig();
    const restoring = this.restoreState();
    void this.git.scan();
    this.sweepArchives();
    await restoring;
  }

  private get dispatchAllowed(): boolean {
    return !this.closing && !this.deploy?.sealed;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.pendingWork++;
    return work.finally(() => this.pendingWork--);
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

  private getSystemStatus(): Record<string, unknown> {
    return { type: "system_status", ...this.system.snapshot() };
  }

  private broadcastSystemStatus(): void {
    if (this.wsHub.size === 0) return;
    this.wsHub.broadcastUI(this.getSystemStatus());
  }

  private onConnect(ws: WebSocket): void {
    this.wsHub.attach(ws, (client, msg) => this.wsRouter.handleMessage(client, msg));
    ws.on("close", () => this.transcript.clearSearch(ws));
    this.projects.showAllAwaiting();
    this.wsHub.sendJson(
      ws,
      this.workspaceHub.initPayload(this.http.buildId(), this.telemetry.enabled),
    );
    this.wsHub.sendJson(ws, this.getSystemStatus());
    this.quotaService.refresh({ force: false });
  }

  private isProjectSealed(w: Workspace): boolean {
    return this.workspaceHub.isProjectSealed(w);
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
  // stay pinned to startup). watchFile (polling) survives atomic rename-writes editors do.
  private watchConfig(): void {
    const configPath = yaatLayout(this.baseDir).configFile;
    fs.watchFile(configPath, { interval: 2000 }, () => {
      const previousPresets = this.config.presets;
      const previousLanguage = this.config.user.language;
      const previousScheduleAccess = this.config.workspace.agent_schedule;
      const previousQuotaDetails = this.config.projects.quota_details_in_context;
      const previousTelemetry = this.config.telemetry;
      if (this.closing) return;
      try {
        const next = loadConfig(this.baseDir);
        // Service-level environment is fixed for the lifetime of this process.
        next.server.proxy = this.config.server.proxy;
        if (next.pi) next.pi.acp = this.startupPiAcp ? { ...this.startupPiAcp } : undefined;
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
      const quotaDetailsChanged =
        this.config.projects.quota_details_in_context !== previousQuotaDetails;
      if (presetsChanged || languageChanged || scheduleAccessChanged || quotaDetailsChanged) {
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
      const piConfig = this.workspaceHub.piConfig();
      for (const workspace of this.registry.all()) {
        for (const agent of workspace.agents.values()) agent.session.setPiConfig?.(piConfig);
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

  private async restoreState(): Promise<void> {
    const piConfig = this.workspaceHub.piConfig();
    const states = this.residency.readStates();
    const isolatedRoots = new Set<string>();
    for (const wsState of states) {
      if (
        !wsState.aside &&
        wsState.agents.some((agent) => !isActiveBackend(agent.session.config.backend))
      ) {
        isolatedRoots.add(wsState.id);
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
      if (wsState.aside && isolatedRoots.has(wsState.aside.parentWorkspaceId)) {
        this.residency.preserveUnavailable(wsState.id);
        console.error(
          `[state] ${wsState.id}: parent workspace "${wsState.aside.parentWorkspaceId}" is unsupported; aside not restored`,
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
      this.registry.add(workspace);
      // Turns the stop cut short are written (and searchable) right away.
      if (workspace.hasChanges()) this.residency.flush(workspace.id);
      if (!workspace.aside) this.workspaceHub.applyPanelTools(workspace);
    }
    const orphans = [...this.registry.asides()].filter(
      (w) => !this.registry.hasRoot(w.aside!.parentWorkspaceId),
    );
    for (const orphan of orphans) {
      this.registry.delete(orphan.id);
      this.residency.removeState(orphan.id);
      void orphan.dispose();
      console.log(
        `[aside] removed orphan ${orphan.id} (missing parent ${orphan.aside!.parentWorkspaceId})`,
      );
    }
    if (orphans.length) this.residency.saveIndex();
    for (const aside of this.registry.asides()) this.workspaceHub.applyPanelTools(aside);
    this.workspaceStateLoaded = true;
    for (const w of this.registry.roots()) if (w.isArchived) this.schedules.invalidate(w.id);
    this.residency.settleOnRestore((workspace) => {
      workspace.settleStartingOnRestore();
      workspace.settlePlainDispatchingOnRestore();
      for (const row of workspace.messages) {
        if (row.triggerId) mirrorScheduleRow(this.schedules, workspace.id, row);
      }
    });
    await Promise.all([this.refreshPiCatalog(), this.catalog.recheckAuth(false)]);
    await this.resumeRestoredWork();
  }

  private async resumeRestoredWork(): Promise<void> {
    if (this.closing) return;
    try {
      this.projects.adoptAll();
    } catch (e) {
      console.error("[projects] workspaces from before projects stay on their own", e);
    }
    for (const aside of this.registry.asides()) this.workspaceHub.applyPanelTools(aside);
    for (const project of this.projects.list()) {
      await this.projects.drainInbox(project.id, false);
      if (project.status === "sealed") {
        await this.projects.sealProject(project.id, project.sealedReason ?? undefined);
        this.workspaceHub.removeProjectRuntimeCaches(project.id);
      }
    }
    if (this.closing) return;
    // Messages still queued when the server went down, and retries of turns
    // a rate limit paused; spaced out so a restart does not start many CLI
    // sessions at once.
    for (const workspace of this.registry.all()) {
      if (workspace.isArchived || this.isProjectSealed(workspace)) continue;
      for (const [agentId] of workspace.agents) {
        if (workspace.isRetryPending(agentId)) {
          this.retries.scheduleRetry(
            workspace.id,
            agentId,
            (workspace.retryDeadline(agentId) ?? 0) - Date.now(),
          );
        } else if (
          workspace.messages.some((m) => m.status === "queued" && m.queuedFor === agentId)
        ) {
          setTimeout(() => workspace.dequeueNext(agentId), this.projects.takeStartSlot(1000));
        }
      }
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
    this.closing = true;
    this.schedules.close();
    this.catalog.close();
    this.projects.recovery.close();
    this.telemetry.close();
    this.quota.stop();
    const retiring = this.deploy?.close();
    if (retiring) await retiring;
    if (!this.restored) await this.restoring.catch(() => undefined);
    this.wsHub.stopHeartbeat();
    this.projects.close();
    fs.unwatchFile(yaatLayout(this.baseDir).configFile);
    this.retries.close();
    if (this.statusTimer) clearInterval(this.statusTimer);
    if (this.branchTimer) clearInterval(this.branchTimer);
    await this.git.pending; // git retains its Windows cwd until the scan process exits.
    if (this.archiveTimer) clearInterval(this.archiveTimer);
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
    await Promise.all([
      new Promise<void>((resolve) => this.wss.close(() => resolve())),
      new Promise<void>((resolve) => this.httpServer.close(() => resolve())),
    ]);
    for (const result of hosts)
      if (result.status === "rejected")
        console.error("[close] host shutdown failed", result.reason);
  }
}
