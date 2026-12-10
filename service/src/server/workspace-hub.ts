import * as path from "path";
import {
  clipAsidePreview,
  projectAsideDisplayItems,
  type AsideContextMode,
  type AsideQuoteSource,
} from "../../../shared/aside";
import { shortModel } from "../../../shared/models";
import type { AppConfig } from "../config/config";
import {
  MODEL_OPTIONS,
  backendForModel,
  effortLevelsForModel,
  type Backend,
  type ModelOption,
} from "../config/presets";
import type { ProjectHost, ProjectManager } from "../project/manager";
import type { PushCues } from "../push/cues";
import type { GitScanner } from "../repo/scanner";
import type { HostRegistry } from "../session/host";
import type { CommandInfo, MessageStatus } from "../session/types";
import type { HistoryResidency } from "../workspace/history-residency";
import type { ScheduleStore } from "../workspace/schedule-store";
import type {
  WorkspaceInfo,
  MessageQuote,
  ProjectLink,
  QuoteSource,
  AgentInfo,
} from "../workspace/types";
import { originLabel, Workspace, type WorkspaceCallbacks } from "../workspace/workspace";
import { matchParticipantModelMention, type AsideHub } from "./aside-hub";
import { mergeLocalCommands } from "./commands";
import { DEPLOY_RETRY } from "./deploy-control";
import { piSessionConfig, type ModelCatalog, type ModelDiscoverySnapshot } from "./model-discovery";
import type { ServerQuotaService } from "./quota-service";
import type { RateLimitRetryScheduler } from "./retry-scheduler";
import { scheduleAction } from "./schedule-actions";
import type { TranscriptWire } from "./transcript-wire";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WsClientHub } from "./ws-hub";

export interface WorkspaceHubDeps {
  baseDir: string;
  uploadsDir: string;
  registry: WorkspaceRegistry;
  asideHub?: () => AsideHub;
  config: () => AppConfig;
  startupPiAcp: NonNullable<AppConfig["pi"]>["acp"];
  hostRegistry: HostRegistry;
  residency: HistoryResidency;
  transcript: TranscriptWire;
  schedules: ScheduleStore;
  git: GitScanner<Workspace>;
  catalog: ModelCatalog;
  cues: PushCues;
  wsHub: WsClientHub;
  quotaService: ServerQuotaService;
  retries: RateLimitRetryScheduler;
  projects: () => ProjectManager;
  dispatchAllowed: () => boolean;
  isRestored: () => boolean;
  isRecoveryReady: () => boolean;
  observeDeployActivity: () => void;
  track: <T>(work: Promise<T>) => Promise<T>;
}

export class WorkspaceHub {
  private readonly commandsByAgent = new Map<string, Map<string, CommandInfo[]>>();
  private readonly staleLeadToolWorkspaces = new Set<string>();

  constructor(private readonly deps: WorkspaceHubDeps) {}

  isProjectSealed(w: Workspace): boolean {
    const subject = this.deps.registry.sealSubject(w);
    return (
      !!subject?.projectLink &&
      this.deps.projects().get(subject.projectLink.projectId)?.status === "sealed"
    );
  }

  // A workspace as the list shows it: no history.
  listInfo(w: Workspace): WorkspaceInfo {
    const info = w.getInfo(false);
    if (w.aside) return info;
    info.schedules = this.deps.schedules.list(w.id);
    return this.deps.projects().awaitsUser(w) ? { ...info, awaitsUser: true } : info;
  }

  initPayload(buildId: string, telemetryEnabled: boolean) {
    const config = this.deps.config();
    const { registry } = this.deps;
    const commandsByAgent = Object.fromEntries(
      [...registry.roots()].map((w) => [
        w.id,
        Object.fromEntries(
          (this.isProjectSealed(w) ? [] : [...w.agents.keys()]).map((id) => [
            id,
            this.commandsByAgent.get(w.id)?.get(id) ?? mergeLocalCommands([]),
          ]),
        ),
      ]),
    );
    const commands = mergeLocalCommands([]);
    const allWorkspaces = registry.all();
    return {
      type: "init",
      sendReceipt: true,
      quota: this.deps.quotaService.state(),
      // Identifies the served bundle; a client that reconnects and sees a
      // different id reloads itself (home-screen apps never reload on their own).
      buildId,
      workspaces: [...registry.roots()].map((w) => this.listInfo(w)),
      asides: [...registry.asides()].map((w) => this.listInfo(w)),
      models: this.deps.catalog.models,
      codexAuth: this.deps.catalog.auth,
      commands,
      commandsByAgent,
      extensionUi: allWorkspaces.flatMap((w) => w.getExtensionUi()),
      pendingDialogs: allWorkspaces.flatMap((w) => w.getPendingDialogs()),
      config: {
        presets: config.presets,
        user: config.user,
        models: this.deps.catalog.models,
        codexAuth: this.deps.catalog.auth,
        commands,
        hosts: config.hosts,
        archiveAfterDays: config.workspace.archive_after_days,
        telemetryEnabled,
      },
      hosts: this.deps.hostRegistry.getAllInfo(),
      projects: this.deps.projects().list(),
      issues: this.deps.projects().issueSets(),
    };
  }

  wakeDueSchedules(w: Workspace): void {
    if (
      !this.deps.dispatchAllowed() ||
      this.deps.registry.root(w.id) !== w ||
      w.isArchived ||
      this.isProjectSealed(w)
    )
      return;
    const due = this.deps.schedules.list(w.id).filter((s) => s.status === "due_waiting");
    if (!due.length || !this.deps.residency.load(w)) return;
    for (const id of new Set(due.map((s) => s.agentId ?? w.resolveAgent()?.info.id))) {
      if (id) w.dequeueNext(id);
    }
  }

  manageSchedule(
    w: Workspace | undefined,
    action: string,
    args: Parameters<typeof scheduleAction>[3],
    by: "user" | "agent",
  ) {
    if (!w || this.deps.registry.root(w.id) !== w) throw new Error("Workspace not found");
    if (!this.deps.dispatchAllowed()) throw new Error(DEPLOY_RETRY);
    if (this.isProjectSealed(w)) throw new Error("Project is sealed");
    return scheduleAction(this.deps.schedules, w, action, args, by);
  }

  makeWorkspace(name: string, cwd: string, hostId?: string, projectLink?: ProjectLink): Workspace {
    const resolvedHostId = hostId || this.deps.hostRegistry.getDefault()?.id || "local";
    const id = genId("ws");
    const workspace = new Workspace(
      id,
      name,
      path.basename(cwd),
      resolvedHostId,
      cwd,
      this.deps.hostRegistry,
      this.makeCallbacks(id),
      { dataDir: this.deps.baseDir, uploadsDir: this.deps.uploadsDir },
    );

    // Same-folder workspaces share the scanner's cache; seed from it so the
    // header has branch/PR info from the first frame.
    const cached = this.deps.git.cached(cwd);
    if (cached) {
      workspace.git = cached.git;
      workspace.pr = cached.pr;
    }
    workspace.projectLink = projectLink;
    this.deps.registry.add(workspace);
    try {
      this.deps.residency.flush(id);
      this.deps.residency.saveIndex();
    } catch (e) {
      this.deps.registry.delete(id);
      void workspace.dispose();
      throw e;
    }
    this.deps.wsHub.broadcastUI({ type: "workspace_created", workspace: workspace.getInfo() });
    return workspace;
  }

  // Deleting a project's lead deletes the project; a worker leaves its
  // objectives.
  deleteWorkspace(workspaceId: string): void {
    const ws = this.deps.registry.root(workspaceId);
    if (!ws) return;
    const link = ws.projectLink;
    if (link?.role === "lead" && this.deps.projects().get(link.projectId)) {
      this.deps.projects().delete(link.projectId);
      return;
    }
    if (link && this.deps.projects().get(link.projectId)?.status === "sealed")
      throw new Error("Project is sealed");
    void this.deps.projects().forget(ws);
    this.removeWorkspace(workspaceId);
  }

  removeWorkspace(workspaceId: string): void {
    const ws = this.deps.registry.root(workspaceId);
    if (!ws) return;
    this.deps.asideHub?.().deleteChildrenOf(workspaceId);
    this.deps.schedules.invalidate(workspaceId);
    this.deps.projects().recovery.cancel(ws);
    this.deps.retries.cancelWorkspace(ws);
    void ws.dispose();
    this.deps.residency.cancel(workspaceId);
    this.deps.registry.delete(workspaceId);
    this.staleLeadToolWorkspaces.delete(workspaceId);
    this.commandsByAgent.delete(workspaceId);
    this.deps.catalog.refresh();
    this.deps.residency.remove(workspaceId);
    this.deps.wsHub.broadcastUI({ type: "workspace_deleted", workspaceId });
  }

  finishAgentAdded(workspace: Workspace, agent: AgentInfo): void {
    const entry = workspace.agents.get(agent.id);
    entry?.session.setPanelTools?.(this.deps.projects().toolsFor(workspace));
    this.deps.residency.flush(workspace.id);
    // With its runtime state (effort, the levels it takes), as agent_updated sends it.
    this.agentCommands(workspace.id, agent.id, []);
    this.deps.wsHub.broadcastUI({
      type: "agent_added",
      workspaceId: workspace.id,
      agent: entry ? workspace.agentInfo(entry) : agent,
    });
    this.deps.projects().leadAgentsChanged(workspace);
  }

  addAgentTo(
    workspace: Workspace,
    name: string,
    model: string,
    avatar: string,
    color: string,
    permissionMode?: string,
    effort?: string,
  ): void {
    const preset = MODEL_OPTIONS.find((m) => m.id === model);
    const backend = backendForModel(model);
    const agent = workspace.addAgent(name, model, avatar, color, {
      backend,
      effort: effort ?? preset?.effort,
      permissionMode,
      ...(backend === "pi" && this.piConfig()),
    });
    this.finishAgentAdded(workspace, agent);
  }

  async sendMessage(
    workspaceId: string,
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string; path: string }>,
    quote?: MessageQuote,
    onAccepted?: () => void,
  ): Promise<void> {
    const workspace = this.deps.registry.root(workspaceId);
    if (!workspace) throw new Error("Workspace not found");
    if (!this.unarchiveWorkspace(workspace)) throw new Error("Workspace could not be loaded");
    const resolvedQuote = quote ? this.hydrateAsideQuote(quote, workspace) : undefined;
    const quoteSource =
      !resolvedQuote?.sources?.length &&
      resolvedQuote?.workspaceId &&
      resolvedQuote.workspaceId !== workspaceId
        ? this.quoteSource(resolvedQuote)
        : undefined;
    await workspace.sendMessage(content, target, images, resolvedQuote, onAccepted, quoteSource);
    this.deps.residency.schedule(workspaceId);
  }

  private hydrateAsideQuote(quote: MessageQuote, targetWorkspace: Workspace): MessageQuote {
    const fallbackAsideId =
      quote.asideId ||
      (quote.workspaceId && this.deps.registry.aside(quote.workspaceId)
        ? quote.workspaceId
        : undefined);
    const rawSources: AsideQuoteSource[] | undefined = quote.sources?.length
      ? quote.sources
      : fallbackAsideId
        ? [
            {
              workspaceId: fallbackAsideId,
              messageId: quote.messageId,
              agentId: quote.agentId ?? "",
              agentName: "",
              content: quote.content,
            },
          ]
        : undefined;
    if (!rawSources?.length) return quote;

    const displayOrderByAside = new Map<string, Map<string, number>>();
    const participantMatcherByAside = new Map<string, { names: string[]; models: string[] }>();
    const getAsideOrder = (aside: Workspace): Map<string, number> => {
      let map = displayOrderByAside.get(aside.id);
      if (!map) {
        map = new Map<string, number>();
        let idx = 0;
        for (const item of projectAsideDisplayItems(aside.messages)) {
          if (item.kind === "agent") {
            map.set(item.message.id, idx++);
          }
        }
        displayOrderByAside.set(aside.id, map);
      }
      return map;
    };
    const getAsideParticipants = (aside: Workspace): { names: string[]; models: string[] } => {
      let info = participantMatcherByAside.get(aside.id);
      if (!info) {
        const names: string[] = [];
        const models: string[] = [];
        for (const entry of aside.agents.values()) {
          names.push(entry.info.name);
          const model = entry.info.model.trim();
          if (model) models.push(model);
          const presetName = aside.aside?.advisors[entry.info.id]?.presetName;
          if (presetName) names.push(presetName);
        }
        const uniqueModels = [...new Set(models)];
        for (const model of uniqueModels) {
          const short = shortModel(model);
          if (matchParticipantModelMention(short, uniqueModels)) names.push(short);
        }
        info = { names, models: uniqueModels };
        participantMatcherByAside.set(aside.id, info);
      }
      return info;
    };

    let primaryAside: Workspace | undefined;
    let bundleAsideId: string | undefined = quote.asideId || undefined;
    const hydrated: Array<{ order: number; origIndex: number; source: AsideQuoteSource }> = [];
    for (const [origIndex, source] of rawSources.entries()) {
      const asideId = source.workspaceId || quote.asideId || fallbackAsideId;
      if (asideId) {
        if (bundleAsideId && asideId !== bundleAsideId) {
          throw new Error("Quoted aside bundle must belong to a single aside");
        }
        bundleAsideId = asideId;
      }
      const aside = asideId ? this.deps.registry.aside(asideId) : undefined;
      const loaded = Boolean(aside?.aside && this.deps.residency.load(aside));
      if (!loaded || !aside?.aside) {
        hydrated.push({
          order: Number.MAX_SAFE_INTEGER,
          origIndex,
          source: {
            workspaceId: asideId ?? source.workspaceId,
            messageId: source.messageId,
            agentId: "",
            agentName: "aside advisor",
            content: source.content,
            unloaded: true as const,
          } satisfies AsideQuoteSource,
        });
        continue;
      }
      const msg = aside.findMessage(source.messageId);
      // When the aside transcript is loaded, require a verified advisor reply;
      // never lend authoritative aside provenance to missing or non-advisor rows.
      if (!msg || msg.kind !== "agent" || !msg.agentId) {
        continue;
      }
      if (!primaryAside) primaryAside = aside;
      const agentId = msg.agentId;
      const agent = aside.agents.get(agentId)?.info;
      const advisorMeta = aside.aside.advisors[agentId];
      const contextMode: AsideContextMode = advisorMeta?.contextMode === "fork" ? "fork" : "fresh";
      const forkedFromAgentId =
        contextMode === "fork" && aside.aside.parentWorkspaceId === targetWorkspace.id
          ? advisorMeta?.forkedFrom?.agentId
          : undefined;
      const replyToMsg = msg.replyTo ? aside.findMessage(msg.replyTo) : undefined;
      const participants = getAsideParticipants(aside);
      const asked =
        replyToMsg?.kind === "user"
          ? stripLeadingAsideMentions(replyToMsg.content, participants.names, participants.models)
          : undefined;
      const order = getAsideOrder(aside).get(msg.id) ?? Number.MAX_SAFE_INTEGER;
      hydrated.push({
        order,
        origIndex,
        source: {
          workspaceId: aside.id,
          messageId: msg.id,
          agentId,
          agentName: agent?.name ?? "aside advisor",
          ...(agent?.model ? { agentModel: agent.model } : {}),
          ...(agent?.avatar !== undefined && { agentAvatar: agent.avatar }),
          ...(agent?.color !== undefined && { agentColor: agent.color }),
          content: msg.content,
          contextMode,
          ...(forkedFromAgentId ? { forkedFromAgentId } : {}),
          ...(asked ? { asked } : {}),
        } satisfies AsideQuoteSource,
      });
    }

    if (!hydrated.length) {
      throw new Error("Quoted aside reply not found");
    }

    hydrated.sort((a, b) => a.order - b.order || a.origIndex - b.origIndex);
    const sources = hydrated.map((h) => h.source);

    let anchorMessageId = quote.anchorMessageId;
    let anchorPreview = quote.anchorPreview;
    let anchorAuthor: string | undefined;
    let anchorStale: boolean | undefined;

    if (primaryAside?.aside) {
      const asideState = primaryAside.aside;
      anchorMessageId = asideState.anchorMessageId;
      anchorPreview = asideState.anchor.content;
      const parent = this.deps.registry.root(asideState.parentWorkspaceId);
      const parentLoaded = Boolean(parent && this.deps.residency.load(parent));
      if (parentLoaded && parent) {
        const anchorIdx = parent.messages.findIndex((m) => m.id === asideState.anchorMessageId);
        const anchorMsg = anchorIdx >= 0 ? parent.messages[anchorIdx] : undefined;
        if (anchorMsg) {
          if (anchorMsg.kind === "agent") {
            anchorAuthor =
              (anchorMsg.agentId && parent.agents.get(anchorMsg.agentId)?.info.name) ||
              asideState.anchor.author;
          } else if (anchorMsg.kind === "user") {
            anchorAuthor = anchorMsg.from ? originLabel(anchorMsg.from) : "User";
          } else {
            anchorAuthor = asideState.anchor.author;
          }
          let stale = false;
          for (let i = anchorIdx + 1; i < parent.messages.length; i++) {
            const m = parent.messages[i];
            if (m.kind === "system" || m.localCommand) continue;
            if (m.kind === "user" && parent.messages[i + 1]?.localCommand) continue;
            if (ACCEPTED_AFTER_ANCHOR.has(m.status)) {
              stale = true;
              break;
            }
          }
          anchorStale = stale;
        } else {
          anchorAuthor = asideState.anchor.author === "You" ? "User" : asideState.anchor.author;
        }
      } else {
        anchorAuthor = asideState.anchor.author === "You" ? "User" : asideState.anchor.author;
      }
    }

    return {
      messageId: sources[0]?.messageId ?? quote.messageId,
      agentId: sources[0]?.agentId || null,
      content: sources[0]?.content ?? quote.content,
      workspaceId: primaryAside?.id ?? fallbackAsideId ?? quote.workspaceId,
      ...(quote.from ? { from: quote.from } : {}),
      sources,
      ...(primaryAside?.id || fallbackAsideId
        ? { asideId: primaryAside?.id ?? fallbackAsideId }
        : {}),
      ...(anchorMessageId !== undefined ? { anchorMessageId } : {}),
      ...(anchorPreview !== undefined ? { anchorPreview } : {}),
      ...(anchorAuthor !== undefined ? { anchorAuthor } : {}),
      ...(anchorStale !== undefined ? { anchorStale } : {}),
    };
  }

  private quoteSource(quote: MessageQuote): QuoteSource | undefined {
    const source = quote.workspaceId && this.deps.registry.any(quote.workspaceId);
    if (!source) return;
    return {
      sessionName: source.name,
      projectName:
        source.projectLink && this.deps.projects().get(source.projectLink.projectId)?.name,
      cwd: source.cwd,
      agent: quote.agentId ? source.agents.get(quote.agentId)?.info : undefined,
    };
  }

  // ---- Archiving -------------------------------------------------------
  // An archived workspace stays in the list but costs nothing: its history
  // is on disk only, its idle CLI child processes are gone, and the branch
  // scanner skips it. Any interaction that needs the history restores it.

  archive(ws: Workspace): void {
    this.deps.asideHub?.().archiveChildrenOf(ws.id);
    this.deps.schedules.invalidate(ws.id);
    const archivedAt = this.deps.residency.archive(ws);
    this.deps.wsHub.broadcastUI({ type: "workspace_archived", workspaceId: ws.id, archivedAt });
  }

  unarchiveWorkspace(ws: Workspace): boolean {
    if (!this.deps.residency.load(ws)) return false;
    if (!ws.isArchived) return true;
    this.deps.residency.unarchive(ws);
    this.deps.wsHub.broadcastUI({ type: "workspace_unarchived", workspaceId: ws.id });
    // Loading history can change both backend switching and occupancy.
    for (const entry of ws.agents.values())
      this.deps.wsHub.broadcastAgentUpdated(ws.id, ws.agentInfo(entry));
    try {
      this.deps.projects().restored(ws);
    } catch (e) {
      console.error(`[projects] ${ws.id} stays outside a project`, e);
    }
    this.deps.projects().showAwaiting(ws);
    return true;
  }

  sweepArchives(): void {
    if (!this.deps.dispatchAllowed()) return;
    this.deps.residency.sweepArchives(this.deps.config().workspace.archive_after_days, (ws) =>
      this.archive(ws),
    );
  }

  piConfig() {
    const { proxy: _proxy, ...acp } = this.deps.startupPiAcp ?? {};
    return {
      ...piSessionConfig(this.deps.config()),
      piAcp: this.deps.startupPiAcp ? acp : undefined,
    };
  }

  modelDiscoverySnapshot(): ModelDiscoverySnapshot {
    const liveBackends = new Set<Backend>();
    for (const workspace of this.deps.registry.all()) {
      if (workspace.isArchived) continue;
      for (const { session } of workspace.agents.values()) {
        const backend = session.getState().config.backend;
        if (backend === "pi" || backend === "codex") liveBackends.add(backend);
      }
    }
    return this.deps.catalog.snapshot(this.deps.config(), liveBackends);
  }

  refreshLeadTools(workspace: Workspace): void {
    if (workspace.projectLink?.role !== "lead" || this.isProjectSealed(workspace)) {
      this.staleLeadToolWorkspaces.delete(workspace.id);
      return;
    }
    // Never mutate panel tools on an active/busy Lead mid-conversation so prompt cache is preserved.
    if (!workspace.isIdle) {
      this.staleLeadToolWorkspaces.add(workspace.id);
      return;
    }
    this.staleLeadToolWorkspaces.delete(workspace.id);
    this.applyPanelTools(workspace);
  }

  applyPanelTools(workspace: Workspace): void {
    const tools = this.deps.projects().toolsFor(workspace);
    for (const agent of workspace.agents.values()) agent.session.setPanelTools?.(tools);
  }

  flushPendingLeadTools(workspace: Workspace): void {
    if (!this.staleLeadToolWorkspaces.has(workspace.id)) return;
    this.refreshLeadTools(workspace);
  }

  modelsChanged(previous: ModelOption[], models: ModelOption[]): void {
    this.deps.wsHub.broadcastUI({ type: "models_update", models });
    for (const workspace of this.deps.registry.all()) {
      for (const agent of workspace.agents.values()) {
        const id = agent.info.model;
        if (
          JSON.stringify(effortLevelsForModel(id, previous)) !==
          JSON.stringify(effortLevelsForModel(id, models))
        )
          this.deps.wsHub.broadcastAgentUpdated(workspace.id, workspace.agentInfo(agent));
      }
      if (!workspace.aside && workspace.projectLink?.role === "lead")
        this.refreshLeadTools(workspace);
    }
  }

  clearRuntimeCaches(workspace: Workspace): void {
    this.deps.schedules.invalidate(workspace.id);
    this.commandsByAgent.delete(workspace.id);
  }

  removeProjectRuntimeCaches(projectId: string): void {
    for (const workspace of this.deps.registry.roots()) {
      if (workspace.projectLink?.projectId !== projectId) continue;
      this.clearRuntimeCaches(workspace);
      for (const child of this.deps.registry.childrenOf(workspace.id))
        this.clearRuntimeCaches(child);
      for (const agentId of workspace.agents.keys())
        this.deps.wsHub.broadcastAgentCommands(workspace.id, agentId, []);
    }
    this.deps.catalog.refresh();
  }

  private touchAsideParent(aside: Workspace): void {
    const parent = this.deps.registry.parentOf(aside);
    if (!parent) return;
    const next = Math.max(parent.lastActivityAt, aside.lastActivityAt, Date.now());
    if (next > parent.lastActivityAt) {
      parent.lastActivityAt = next;
      this.deps.residency.schedule(parent.id);
    }
  }

  private workspaceTurnIdle(workspace: Workspace): void {
    this.deps.projects().workerIdle(workspace);
    this.flushPendingLeadTools(workspace);
  }

  private agentCommands(wsId: string, agentId: string, list: CommandInfo[]): void {
    const current = this.deps.registry.any(wsId);
    if (current?.aside) return;
    let workspace = this.commandsByAgent.get(wsId);
    if (!current?.agents.has(agentId)) {
      workspace?.delete(agentId);
      if (workspace?.size === 0) this.commandsByAgent.delete(wsId);
      if (current) this.deps.wsHub.broadcastAgentCommands(wsId, agentId, []);
      this.deps.catalog.refresh();
      return;
    }
    if (!workspace) this.commandsByAgent.set(wsId, (workspace = new Map<string, CommandInfo[]>()));
    const commands = mergeLocalCommands(list);
    workspace.set(agentId, commands);
    this.deps.wsHub.broadcastAgentCommands(wsId, agentId, commands);
  }

  projectHost(): ProjectHost {
    return {
      dispatchAllowed: () => this.deps.dispatchAllowed(),
      agentScheduleEnabled: () => this.deps.config().workspace.agent_schedule,
      scheduleAction: (w, action, args) =>
        JSON.stringify(this.manageSchedule(w, action, args, "agent")),
      recoveryReady: () => this.deps.isRecoveryReady(),
      quotaState: () => this.deps.quotaService.state(),
      workspaces: () => this.deps.registry.roots(),
      workspace: (id) => this.deps.registry.root(id),
      asidesOf: (id) =>
        [...this.deps.registry.asides()].filter((w) => w.aside?.parentWorkspaceId === id),
      createWorkspace: (name, cwd, link) => this.makeWorkspace(name, cwd, undefined, link),
      addAgent: (w, name, model, avatar, color, effort) =>
        this.addAgentTo(w, name, model, avatar, color, undefined, effort),
      agentPresets: () => this.deps.config().presets,
      userLanguage: () => this.deps.config().user.language,
      projectDefaults: () => ({ ...this.deps.config().projects }),
      modelOptions: () => this.deps.catalog.models,
      modelDiscoveryIssue: () => this.deps.catalog.issue(),
      isLeadOnline: (project) =>
        Boolean(project.lead && this.deps.hostRegistry.get(project.lead.hostId)?.connected),
      removeWorkspace: (id) => this.removeWorkspace(id),
      isFamilyIdle: (w) => this.deps.registry.familyIdle(w),
      archiveWorkspace: (w) => {
        if (!this.deps.registry.familyIdle(w)) return false;
        if (!w.isArchived) this.archive(w);
        return true;
      },
      restoreWorkspace: (w) => this.unarchiveWorkspace(w),
      loadWorkspace: (w) => this.deps.residency.load(w),
      history: this.deps.residency.searchIndex,
      persistWorkspace: (w) => this.deps.residency.schedule(w.id),
      saveWorkspaceNow: (w) => this.deps.residency.flush(w.id),
      cancelWorkspaceTimers: (w) => this.deps.retries.cancelWorkspace(w),
      sealWorkspaceChildren: (w) =>
        this.deps.asideHub?.().sealChildrenOf(w.id) ?? Promise.resolve(),
      onWorkerWaiting: (w) => this.deps.cues.waiting(w),
      onWorkersSettling: (w) => this.deps.cues.flush(w),
      onRecoveredReply: (w, agentId, reply, direct, ids) =>
        this.deps.cues.conclusion(w, agentId, reply, direct, ids),
      onRecoveryExhausted: (w) => {
        if (w.leadOutage) this.deps.cues.failure(w, w.leadOutage.agentId);
      },
      workspaceChanged: (w) =>
        this.deps.wsHub.broadcastUI({ type: "workspace_updated", workspace: this.listInfo(w) }),
      broadcast: (msg) => this.deps.wsHub.broadcastUI(msg),
    };
  }

  makeCallbacks(id: string): WorkspaceCallbacks {
    const transcriptCallbacks = this.deps.transcript.callbacks((frame) =>
      this.deps.wsHub.broadcastUI(frame),
    );
    return {
      ...transcriptCallbacks,
      onMessageDone: (...args) => {
        transcriptCallbacks.onMessageDone(...args);
        const aside = this.deps.registry.aside(args[0]);
        if (aside) {
          this.touchAsideParent(aside);
          this.deps.wsHub.broadcastUI({
            type: "workspace_updated",
            workspace: this.listInfo(aside),
          });
        }
      },
      schedules: this.deps.schedules,
      geminiPools: this.deps.quotaService.geminiPools,
      onRouteWake: (wsId, agentId, delay) => {
        if (delay === undefined) this.deps.retries.cancelRetry(wsId, agentId);
        else this.deps.retries.scheduleRetry(wsId, agentId, delay);
      },

      onAgentBusy: (wsId, agentId, streamAt) => {
        this.deps.wsHub.broadcastUI({
          type: "agent_busy",
          workspaceId: wsId,
          agentId,
          streamAt,
          forkableSessionId: null,
        });
        const ws = this.deps.registry.root(wsId);
        if (ws) this.deps.projects().showAwaiting(ws);
        else {
          const aside = this.deps.registry.aside(wsId);
          if (aside) this.touchAsideParent(aside);
        }
      },
      onAgentIdle: (wsId, agentId, forkableSessionId) => {
        const ws = this.deps.registry.any(wsId);
        // The idle frame itself carries forkability so a connected browser
        // matches a fresh snapshot even if no agent_updated ever follows.
        const idleForkable =
          forkableSessionId !== undefined
            ? forkableSessionId
            : ws?.agents.get(agentId)
              ? (ws.agentInfo(ws.agents.get(agentId)!).forkableSessionId ?? null)
              : null;
        this.deps.wsHub.broadcastUI({
          type: "agent_idle",
          workspaceId: wsId,
          agentId,
          forkableSessionId: idleForkable,
        });
        if (!ws) return;
        if (!ws.aside) {
          // A finished turn is the moment a PR is likely to have appeared or
          // moved; refresh it on the next scan instead of waiting a minute.
          this.deps.git.requestPrRefresh(ws.cwd);
          this.workspaceTurnIdle(ws);
        } else {
          this.touchAsideParent(ws);
          this.deps.wsHub.broadcastUI({
            type: "workspace_updated",
            workspace: this.listInfo(ws),
          });
        }
        const agent = ws.agents.get(agentId);
        const provider =
          agent &&
          this.deps.quotaService.providerForModel(
            agent.session.getState().config.model ?? agent.info.model,
          );
        if (provider && this.deps.wsHub.size > 0)
          this.deps.quotaService.refresh({ force: false, providers: [provider] });
      },
      onAgentState: (wsId, agentId, state) => {
        this.deps.wsHub.broadcastUI({ type: "agent_state", workspaceId: wsId, agentId, state });
        const ws = this.deps.registry.root(wsId);
        if (ws) this.deps.projects().showAwaiting(ws, true);
        if (ws && state === "idle") this.workspaceTurnIdle(ws);
      },
      onLeadTerminal: (w, agentId, reply, interrupted, liveTurn) => {
        if (w.aside) return;
        this.deps.projects().recovery.terminal(w, agentId, reply, interrupted);
        if (liveTurn) this.deps.cues.terminal(w, agentId, reply, interrupted);
      },
      onLeadStop: (w, agentId) => {
        if (!w.aside) this.deps.projects().recovery.stop(w, agentId);
      },
      prepareManualInput: (w, agentId, pair) =>
        w.aside ? undefined : this.deps.projects().recovery.manual(w, agentId, pair),
      onSaveNow: () => this.deps.residency.flush(id),
      onPersist: () => this.deps.residency.schedule(id),
      canDequeue: () => this.deps.isRestored(),
      prepareAsideDispatch: (wsId, msg, envelope) => {
        const aside = this.deps.registry.aside(wsId);
        return aside ? this.deps.asideHub?.().prepareAsideDispatch(aside, msg, envelope) : envelope;
      },
      canDispatch: (w) => {
        if (!this.deps.dispatchAllowed()) return false;
        if (w.aside) return Boolean(this.deps.registry.parentOf(w)) && !this.isProjectSealed(w);
        return !this.isProjectSealed(w);
      },
      onDeployActivity: () => this.deps.observeDeployActivity(),
      trackCleanup: (work) => this.deps.track(work),
      ensureLoaded: (w) => this.deps.residency.load(w),
      onReportDeliveryState: (reportId, state, meta) => {
        const w = this.deps.registry.root(id);
        if (w) this.deps.projects().mirrorReportDelivery(w, reportId, state, meta);
      },
      onExtensionUi: (event) => this.deps.wsHub.broadcastUI({ type: "extension_ui", event }),
      onUiDialogRequest: (dialog) => {
        this.deps.observeDeployActivity();
        this.deps.wsHub.broadcastUI({ type: "ui_dialog_request", dialog });
        const w = this.deps.registry.root(id);
        if (w) this.deps.projects().showAwaiting(w, true);
      },
      onUiDialogResolved: (dialog) => {
        this.deps.wsHub.broadcastUI({ type: "ui_dialog_resolved", ...dialog });
        const w = this.deps.registry.root(id);
        if (w) this.deps.projects().showAwaiting(w);
      },
      onCommandsUpdate: (agentId, commands) => this.agentCommands(id, agentId, commands),
      onSessionCapabilities: (wsId, agentId) => {
        this.deps.catalog.refresh();
        const w = this.deps.registry.any(wsId);
        const agent = w?.agents.get(agentId);
        if (w && agent) this.deps.wsHub.broadcastAgentUpdated(wsId, w.agentInfo(agent));
      },
      onRateLimit: (wsId, agentId, info) => this.deps.retries.handleRateLimit(wsId, agentId, info),
      onMessageRemoved: (wsId, messageId) => {
        const w = this.deps.registry.any(wsId);
        this.deps.wsHub.broadcastMessageRemoved(wsId, messageId, w?.hasQueuedInput);
        if (w?.aside) {
          this.deps.wsHub.broadcastUI({ type: "workspace_updated", workspace: this.listInfo(w) });
        }
      },
      onAgentUpdated: (wsId, agent, transient) => {
        this.deps.wsHub.broadcastAgentUpdated(wsId, agent);
        if (!transient) this.deps.residency.schedule(wsId);
      },
      onAgentActivity: (wsId, agentId, activity) => {
        this.deps.wsHub.broadcastUI({
          type: "agent_activity",
          workspaceId: wsId,
          agentId,
          activity,
        });
      },
      modelOptions: () => this.deps.catalog.models,
      piConfig: () => this.piConfig(),
      onSessionReplaced: (workspace, session) => {
        session.setPanelTools?.(this.deps.projects().toolsFor(workspace));
      },
    };
  }
}

const ACCEPTED_AFTER_ANCHOR = new Set<MessageStatus>(["done", "streaming"]);
const ASKED_MENTION_BOUNDARY = /^$|[\s.,，。：:;；!?！？]/;

function stripLeadingAsideMentions(
  raw: string,
  knownNames: readonly string[],
  participantModels: readonly string[],
): string | undefined {
  const sortedNames = [...new Set(knownNames.map((t) => t.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  let rest = raw.trimStart();
  while (rest.startsWith("@")) {
    const afterAt = rest.slice(1);
    const afterAtLower = afterAt.toLowerCase();
    const matchedName = sortedNames.find((token) => {
      const lower = token.toLowerCase();
      return (
        afterAtLower.startsWith(lower) &&
        ASKED_MENTION_BOUNDARY.test(afterAt.slice(token.length, token.length + 1))
      );
    });
    if (matchedName) {
      rest = afterAt
        .slice(matchedName.length)
        .replace(/^[.,，。：:;；!?！？]+/, "")
        .trimStart();
      continue;
    }
    const tokenMatch = rest.match(/^@([^\s]+)/);
    if (tokenMatch) {
      const rawToken = tokenMatch[1];
      const stripped = rawToken.replace(/[.,，。：:;；!?！？]+$/, "");
      if (
        matchParticipantModelMention(rawToken, participantModels) ||
        (stripped && matchParticipantModelMention(stripped, participantModels))
      ) {
        rest = rest.slice(tokenMatch[0].length).trimStart();
        continue;
      }
    }
    break;
  }
  const clipped = clipAsidePreview(rest, 200);
  return clipped || undefined;
}

function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
