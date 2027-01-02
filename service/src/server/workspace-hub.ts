import { readIndexedStates } from "../workspace/state";
import { genId } from "../storage/id";
import { createScratch, removePrivateDirectory, yaatLayout } from "../storage/layout";
import { existsSync } from "node:fs";
import { inFolders } from "../project/paths";
import { prepareAttach, recoverAttach } from "../project/attach";
import { messageProse } from "../../../shared/reply-workflow";
import * as path from "path";
import {
  clipAsidePreview,
  projectAsideDisplayItems,
  type AsideContextMode,
  type AsideQuoteSource,
} from "../../../shared/aside";
import { asideMentions } from "../../../shared/mentions";
import type { ScheduledMessage } from "../../../shared/schedule";
import type { AgentChoice, InitFrame, WorkspacesArchiveFrame } from "../../../shared/ws-protocol";
import type { AppConfig } from "../config/config";
import {
  MODEL_OPTIONS,
  backendForModel,
  effortLevelsForModel,
  type ModelOption,
} from "../config/presets";
import type { ProjectHost, ProjectManager } from "../project/manager";
import type { PushCues } from "../push/cues";
import type { GitScanner } from "../repo/scanner";
import { gitStatus } from "../repo/git";
import type { HostSessionHandle } from "../session/handle";
import type { HostRegistry } from "../session/host";
import type { CommandInfo, MessageStatus } from "../session/types";
import type { HistoryResidency } from "../workspace/history-residency";
import type { ScheduleStore } from "../workspace/schedule-store";
import type {
  WorkspaceInfo,
  WorkspaceState,
  MessageQuote,
  ProjectLink,
  QuoteSource,
  AgentInfo,
} from "../workspace/types";
import {
  originLabel,
  Workspace,
  type WorkspaceCallbacks,
  type WorkspaceEvent,
} from "../workspace/workspace";
import type { AsideHub } from "./aside-hub";
import { globalCommands, type GlobalFastControl } from "../workspace/commands";
import { DEPLOY_RETRY } from "./deploy-control";
import { piSessionConfig, type ModelCatalog, type ModelDiscoverySnapshot } from "./model-discovery";
import type { ServerQuotaService } from "./quota-service";
import { scheduleAction } from "../workspace/schedule-store";
import type { TranscriptWire } from "./transcript-wire";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WsClientHub } from "./ws-hub";

export interface WorkspaceHubDeps {
  baseDir: string;
  uploadsDir: string;
  registry: WorkspaceRegistry;
  asideHub?: () => AsideHub;
  config: () => AppConfig;
  hostRegistry: HostRegistry;
  residency: HistoryResidency;
  transcript: TranscriptWire;
  schedules: ScheduleStore;
  git: GitScanner<Workspace>;
  catalog: ModelCatalog;
  cues: PushCues;
  wsHub: WsClientHub;
  quotaService: ServerQuotaService;
  globalFast: GlobalFastControl;
  projects: () => ProjectManager;
  dispatchAllowed: () => boolean;
  isClosing: () => boolean;
  isRestored: () => boolean;
  isRecoveryReady: () => boolean;
  observeDeployActivity: () => void;
  track: <T>(work: Promise<T>) => Promise<T>;
  onUserSubmission?: WorkspaceCallbacks["onUserSubmission"];
  onWorkspaceArchived?: (workspaceId: string) => void;
  cancelPiCompression: (workspaceId: string) => Promise<void>;
}

export class WorkspaceHub {
  private readonly commandsByAgent = new Map<string, Map<string, CommandInfo[]>>();
  private readonly staleLeadToolWorkspaces = new Set<string>();

  constructor(private readonly deps: WorkspaceHubDeps) {}

  isProjectSealed(w: Workspace): boolean {
    const subject = this.deps.registry.sealSubject(w);
    return Boolean(w.sealed || subject?.sealed);
  }

  // A workspace as the list shows it: no history.
  listInfo(w: Workspace): WorkspaceInfo {
    const info = w.getInfo(false);
    if (w.aside) return info;
    info.schedules = this.deps.schedules.list(w.id);
    const projects = this.deps.projects();
    const { pendingDecision, needsReview, needsReviewId } = projects.attentionState(w);
    if (pendingDecision || needsReview) info.awaitsUser = true;
    if (pendingDecision) info.pendingDecision = true;
    if (needsReview) info.needsReview = true;
    if (needsReviewId) info.needsReviewId = needsReviewId;
    return Object.assign(info, projects.reviewView(w));
  }

  private isDeferredRoot(w: Workspace, requestedWsId?: string): boolean {
    return w.isArchived && w.id !== requestedWsId;
  }

  private isDeferredAside(w: Workspace, requestedWsId?: string): boolean {
    const parent = this.deps.registry.parentOf(w);
    return w.isArchived || !parent || this.isDeferredRoot(parent, requestedWsId);
  }

  initPayload(buildId: string, telemetryEnabled: boolean, requestedWsId?: string): InitFrame {
    const config = this.deps.config();
    const { registry } = this.deps;
    const commandsByAgent = Object.fromEntries(
      [...registry.roots()]
        .filter((w) => !this.isProjectSealed(w))
        .map((w) => [w.id, Object.fromEntries(this.commandsByAgent.get(w.id) ?? [])]),
    );
    const allWorkspaces = registry.all();
    const admissions: Array<[string, Record<string, boolean>]> = [];
    const workspaces: WorkspaceInfo[] = [];
    const asides: WorkspaceInfo[] = [];
    let archiveDeferred = false;
    for (const w of registry.roots()) {
      if (this.isDeferredRoot(w, requestedWsId)) archiveDeferred = true;
      else workspaces.push(this.listInfo(w));
      if (w.isArchived || this.isProjectSealed(w) || registry.isRelocating(w.id)) continue;
      const receipts = w.getRecentAdmissions();
      if (receipts) admissions.push([w.id, receipts]);
    }
    for (const w of registry.asides()) {
      if (this.isDeferredAside(w, requestedWsId)) archiveDeferred = true;
      else asides.push(this.listInfo(w));
    }
    return {
      type: "init",
      quota: this.deps.quotaService.state(),
      // Identifies the served bundle; a client that reconnects and sees a
      // different id reloads itself (home-screen apps never reload on their own).
      buildId,
      workspaces,
      asides,
      ...(archiveDeferred && { archiveDeferred }),
      models: this.deps.catalog.models,
      codexAuth: this.deps.catalog.auth,
      globalFast: this.deps.globalFast.current(),
      sessionSearch: true,
      deleteArchivedMatches: true,
      historyWindow: true,
      globalCommands,
      commandsByAgent,
      extensionUi: allWorkspaces.flatMap((w) => w.getExtensionUi()),
      pendingDialogs: allWorkspaces.flatMap((w) => w.getPendingDialogs()),
      admittedRequestIds: Object.fromEntries(admissions),
      config: {
        presets: config.presets,
        user: config.user,
        telemetryEnabled,
      },
      hosts: this.deps.hostRegistry.getAllInfo(),
      projects: this.deps.projects().list(),
      issues: this.deps.projects().issueSets(),
    };
  }

  archivedDirectoryPayload(requestedWsId?: string): WorkspacesArchiveFrame | null {
    const { registry } = this.deps;
    const workspaces = [...registry.roots()]
      .filter((w) => this.isDeferredRoot(w, requestedWsId))
      .map((w) => this.listInfo(w));
    const asides = [...registry.asides()]
      .filter((w) => this.isDeferredAside(w, requestedWsId))
      .map((w) => this.listInfo(w));
    return workspaces.length || asides.length
      ? { type: "workspaces_archive", workspaces, asides }
      : null;
  }

  wakeDueSchedules(w: Workspace): void {
    if (
      !this.deps.dispatchAllowed() ||
      this.deps.registry.isRelocating(w.id) ||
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

  createChat(choice?: AgentChoice & { title?: string }): Workspace {
    const models = this.deps.catalog.models;
    if (choice) {
      if (!models.some((m) => m.id === choice.model))
        throw new Error(`Model unavailable: ${choice.model}`);
      if (choice.effort && !effortLevelsForModel(choice.model, models)?.includes(choice.effort))
        throw new Error(`${choice.model} has no effort ${choice.effort}`);
    }
    const id = genId("ws");
    let name = choice?.title;
    if (!name) {
      const names = new Set([...this.deps.registry.roots()].map((w) => w.name));
      name = "New chat";
      for (let i = 2; names.has(name); i++) name = `New chat ${i}`;
    }
    const chat = this.makeWorkspace(
      name,
      createScratch(this.deps.baseDir, id),
      "local",
      undefined,
      id,
    );
    try {
      const preset =
        choice ?? this.deps.config().presets.find((p) => models.some((m) => m.id === p.model));
      const model = preset?.model ?? models[0]?.id;
      if (model)
        this.addAgentTo(
          chat,
          preset?.name ?? "Agent",
          model,
          preset?.avatar ?? "A",
          preset?.color ?? "#8AB4F8",
          undefined,
          preset?.effort,
        );
      return chat;
    } catch (error) {
      this.removeWorkspace(chat.id);
      throw error;
    }
  }

  renameChat(workspaceId: string, title: string) {
    const chat = this.deps.registry.root(workspaceId);
    if (!chat || chat.projectLink || chat.isArchived) throw new Error("Chat not found");
    chat.rename(title);
    this.deps.wsHub.broadcastUI({ type: "workspace_updated", workspace: this.listInfo(chat) });
  }

  setDefaultAgent(workspaceId: string, agentId: string): void {
    const { registry, residency, wsHub } = this.deps;
    if (registry.aside(workspaceId)) throw new Error("Operation not supported on aside room");
    const workspace = registry.root(workspaceId);
    if (!workspace) throw new Error("Workspace not found");
    if (this.isProjectSealed(workspace)) throw new Error("Project is sealed");
    if (workspace.isArchived) throw new Error("Workspace is archived");
    if (registry.isRelocating(workspaceId)) throw new Error("Project attachment in progress");
    const agent = workspace.agents.get(agentId);
    if (!agent) throw new Error("Agent not found");
    if (agent.info.isDefault) return;
    if (!residency.load(workspace)) throw new Error("Session history unavailable");

    const previous = workspace.resolveAgent();
    const notice =
      workspace.projectLink?.role === "lead" ? this.primaryLeadNotice(agent.info) : undefined;
    try {
      workspace.setDefaultAgent(agentId, { notice });
    } catch (error) {
      // Metadata is written before the history transaction. Restore it if the latter failed.
      try {
        residency.flush(workspaceId);
      } catch (rollbackError) {
        console.error(
          `[workspace] ${workspaceId}: could not persist primary switch rollback`,
          rollbackError,
        );
        residency.schedule(workspaceId);
      }
      throw error;
    }
    if (previous && previous !== agent)
      wsHub.broadcastAgentUpdated(workspaceId, workspace.agentInfo(previous));
    wsHub.broadcastAgentUpdated(workspaceId, workspace.agentInfo(agent));
    this.applyPanelTools(workspace);
    this.deps.projects().leadAgentsChanged(workspace);
  }

  private primaryLeadNotice(primary: AgentInfo): string {
    return `${primary.avatar} **${primary.name}** is now primary Lead and receives worker reports and project messages.`;
  }

  async promoteChat(workspaceId: string, primaryAgentId?: string): Promise<void> {
    await this.relocate(workspaceId, undefined, primaryAgentId);
  }

  async attachRepo(projectId: string, root: string): Promise<void> {
    const id = this.deps.projects().get(projectId)?.lead?.workspaceId;
    if (!id || this.deps.registry.root(id)?.projectLink?.projectId !== projectId)
      throw new Error("Project lead not found");
    if (!(await gitStatus(root))) throw new Error("Not a git repository");
    await this.relocate(id, root);
  }

  private async relocate(id: string, folder?: string, primaryAgentId?: string) {
    const { registry, baseDir, residency } = this.deps;
    const projects = this.deps.projects();
    const lead = registry.root(id);
    if (!lead) throw new Error("Workspace not found");
    if (this.isProjectSealed(lead)) throw new Error("Project is sealed");
    const project = projects.planAttachment(lead, folder);
    if (primaryAgentId !== undefined && !lead.agents.has(primaryAgentId))
      throw new Error("Agent not found");
    const previousCwd = lead.cwd;
    if (registry.relocating || !this.deps.dispatchAllowed())
      throw new Error("Wait until the session and its Asides are idle");
    if (folder === undefined && lead.agents.size && !residency.load(lead))
      throw new Error("Session history unavailable");
    if (!registry.familyIdle(lead))
      throw new Error("Wait until the session and its Asides are idle");
    const family = [lead, ...registry.childrenOf(id)];
    const ids = new Set(family.map((w) => w.id));
    for (const saved of readIndexedStates(baseDir)) {
      if (saved.aside?.parentWorkspaceId === id && !ids.has(saved.id))
        throw new Error("An Aside is unavailable");
    }
    registry.relocating = new Set([...ids, project.id]);
    try {
      // Abort only requests termination. Wait for afsctool to release the native files.
      await Promise.all(family.map((ws) => this.deps.cancelPiCompression(ws.id)));
      const closed = await Promise.allSettled(family.map((w) => w.closeForAttachment()));
      let next: WorkspaceState[] | undefined;
      const priorDefaults =
        primaryAgentId === undefined
          ? []
          : [...lead.agents.values()].map(({ info }) => [info, info.isDefault] as const);
      try {
        const failure = closed.find((c) => c.status === "rejected");
        if (failure) throw failure.reason;
        if (
          !registry.familyIdle(lead) ||
          !this.deps.dispatchAllowed() ||
          family.some((w) => registry.any(w.id) !== w) ||
          registry.childrenOf(id).length !== family.length - 1
        )
          throw new Error("Session changed during attachment");
        if (folder !== undefined) Object.assign(project, projects.planAttachment(lead, folder));
        for (const ws of family) residency.flush(ws.id);
        if (primaryAgentId !== undefined && !lead.setDefaultAgent(primaryAgentId))
          throw new Error("Agent not found");
        const states = family.map((w) => w.attachmentState(project.name, project.root ?? w.cwd));
        states[0].projectLink = { projectId: project.id, role: "lead" };
        prepareAttach(baseDir, project, states, new Map(family.map((w) => [w.id, w.cwd])));
        recoverAttach(baseDir);
        next = states;
      } finally {
        // Before intent publication a failed validation can reopen the original
        // native sessions. An interrupted commit stays fenced until recovery.
        if (!existsSync(yaatLayout(baseDir).attachIntent)) {
          if (!next) for (const [info, isDefault] of priorDefaults) info.isDefault = isDefault;
          family.forEach((w, i) => w.reopenAfterAttachment(next?.[i] ?? w.getState()));
        }
      }
      // A new shell should start in the attached repo. Keep foreground jobs alive.
      if (lead.cwd !== previousCwd) void this.closeTerminal(lead, true);
      projects.publishAttachment(project, lead);
      for (const w of family)
        this.deps.wsHub.broadcastUI({ type: "workspace_updated", workspace: this.listInfo(w) });
      const primary = folder === undefined ? lead.resolveAgent()?.info : undefined;
      if (primary) {
        lead.postSystemMessage(this.primaryLeadNotice(primary));
        try {
          residency.flush(lead.id);
        } catch (error) {
          console.error(`[workspace] ${lead.id}: could not persist primary Lead notice`, error);
          residency.schedule(lead.id);
        }
      }
    } finally {
      if (!existsSync(yaatLayout(baseDir).attachIntent)) {
        registry.relocating = undefined;
        this.wakeDueSchedules(lead);
      }
    }
  }

  makeWorkspace(
    name: string,
    cwd: string,
    hostId?: string,
    projectLink?: ProjectLink,
    id = genId("ws"),
  ): Workspace {
    const resolvedHostId = hostId || this.deps.hostRegistry.getDefault()?.id || "local";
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
    const cached = this.deps.git.cached(workspace.cwd);
    if (cached) {
      workspace.git = cached.git;
      workspace.pr = cached.pr;
    }
    workspace.projectLink = projectLink;
    this.attachEvents(workspace);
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

  async deleteProject(projectId: string): Promise<void> {
    // Project deletion detaches the workers rather than removing their workspaces.
    // Capture them before their links disappear, but only stop jobs after success.
    const workers = [...this.deps.registry.roots()].filter(
      (w) => w.projectLink?.projectId === projectId && w.projectLink.role === "worker",
    );
    await this.deps.projects().delete(projectId);
    for (const worker of workers) void this.closeTerminal(worker, false);
  }

  // Deleting a project's lead deletes the project; a worker leaves its
  // objectives.
  deleteWorkspace(workspaceId: string): void | Promise<void> {
    const ws = this.deps.registry.root(workspaceId);
    if (!ws) return;
    const link = ws.projectLink;
    if (link?.role === "lead" && this.deps.projects().get(link.projectId)) {
      return this.deleteProject(link.projectId);
    }
    if (ws.sealed) throw new Error("Project is sealed");
    void this.deps.projects().forget(ws);
    this.removeWorkspace(workspaceId);
  }

  removeWorkspace(workspaceId: string): void {
    const ws = this.deps.registry.root(workspaceId);
    if (!ws) return;
    const terminalClosed = this.closeTerminal(ws, false);
    this.deps.asideHub?.().deleteChildrenOf(workspaceId);
    this.deps.schedules.invalidate(workspaceId);
    this.deps.projects().recovery.cancel(ws);
    void this.deps.cancelPiCompression(workspaceId);
    // Dialog resolution during disposal must not settle a deleted worker.
    this.deps.registry.delete(workspaceId);
    void ws.dispose();
    this.deps.residency.cancel(workspaceId);
    this.staleLeadToolWorkspaces.delete(workspaceId);
    this.commandsByAgent.delete(workspaceId);
    this.deps.catalog.refresh();
    this.deps.residency.remove(workspaceId);
    // A promoted Chat can now have a repo as cwd. Only its original scratch is ours.
    const { scratchDir } = yaatLayout(this.deps.baseDir);
    const cleanupScratch = () => {
      const scratch = path.join(scratchDir, workspaceId);
      // Project deletion detaches workers, which can still use the Lead's scratch.
      if (existsSync(scratch)) {
        const inside = inFolders([scratch]);
        if (!this.deps.registry.all().some((w) => inside(w.cwd)))
          removePrivateDirectory(scratch, scratchDir);
      }
    };
    try {
      cleanupScratch();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform === "win32" &&
        terminalClosed &&
        (code === "EPERM" || code === "EBUSY")
      ) {
        void terminalClosed.finally(() => {
          try {
            cleanupScratch();
          } catch (retryError) {
            console.error("[workspace] scratch cleanup", retryError);
          }
        });
      } else {
        console.error("[workspace] scratch cleanup", error);
      }
    }
    try {
      this.deps.wsHub.broadcastUI({ type: "workspace_deleted", workspaceId });
    } catch (error) {
      console.error("[workspace] delete notification", error);
    }
  }

  finishAgentAdded(workspace: Workspace, agent: AgentInfo): void {
    const entry = workspace.agents.get(agent.id);
    this.applyPanelTools(workspace);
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

  sendBlock(workspaceId: string): { message: string; retryable?: true } | undefined {
    if (!this.deps.dispatchAllowed()) return { message: DEPLOY_RETRY, retryable: true };
    const workspace = this.deps.registry.root(workspaceId);
    if (!workspace) return { message: "Workspace not found" };
    if (this.isProjectSealed(workspace)) return { message: "Project is sealed" };
    if (this.deps.registry.isRelocating(workspaceId)) {
      return { message: "Project attachment in progress", retryable: true };
    }
    return undefined;
  }

  getRequestAdmission(workspaceId: string, requestId: string): boolean | undefined {
    if (this.sendBlock(workspaceId)) return undefined;
    return this.deps.registry.root(workspaceId)?.getRequestAdmission(requestId);
  }

  async sendMessage(
    workspaceId: string,
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string; path: string }>,
    quote?: MessageQuote,
    onAccepted?: (conversational?: boolean) => void,
    files?: Array<{ name: string; url: string; path: string }>,
    requestId?: string,
    authored?: { text: string; timeZone: string },
  ): Promise<void> {
    const block = this.sendBlock(workspaceId);
    if (block) throw new Error(block.message);
    const workspace = this.deps.registry.root(workspaceId)!;
    if (!this.unarchiveWorkspace(workspace)) throw new Error("Workspace could not be loaded");
    const resolvedQuote = quote ? this.hydrateAsideQuote(quote, workspace) : undefined;
    const quoteSource =
      !resolvedQuote?.sources?.length &&
      resolvedQuote?.workspaceId &&
      resolvedQuote.workspaceId !== workspaceId
        ? this.quoteSource(resolvedQuote)
        : undefined;
    const hadReview = workspace.projectedAttention.needsReview;
    await workspace.sendMessage(
      content,
      target,
      images,
      resolvedQuote,
      onAccepted,
      quoteSource,
      files,
      requestId,
      authored,
    );
    if (hadReview) this.deps.projects().showAwaiting?.(workspace);
    this.deps.residency.schedule(workspaceId);
  }

  hydrateAsideQuote(quote: MessageQuote, targetWorkspace: Workspace): MessageQuote {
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
      const asked =
        replyToMsg?.kind === "user"
          ? stripLeadingAsideMentions(replyToMsg.content, aside)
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
          content: messageProse(msg),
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
          if (anchorPreview === anchorMsg.content) anchorPreview = messageProse(anchorMsg);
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
            if (
              m.kind === "user" &&
              parent.messages[i + 1]?.kind === "agent" &&
              parent.messages[i + 1].localCommand
            )
              continue;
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

  private closeTerminal(ws: Workspace, idleOnly: boolean): Promise<void> | undefined {
    return this.deps.hostRegistry
      .get(ws.hostId)
      ?.terminals?.remove(ws.id, idleOnly)
      .catch((error) => console.error("[workspace] terminal cleanup failed", error));
  }

  archive(ws: Workspace, by: "user" | "lead" = "user"): void {
    this.deps.asideHub?.().archiveChildrenOf(ws.id);
    this.deps.schedules.invalidate(ws.id);
    const archivedAt = this.deps.residency.archive(ws, by);
    this.deps.projects().archived(ws);
    void this.closeTerminal(ws, true);
    this.deps.wsHub.broadcastUI({ type: "workspace_archived", workspaceId: ws.id, archivedAt });
    this.deps.onWorkspaceArchived?.(ws.id);
  }

  unarchiveWorkspace(ws: Workspace): boolean {
    if (!this.deps.residency.load(ws)) return false;
    if (!ws.isArchived) return true;
    void this.deps.cancelPiCompression(ws.id);
    this.deps.residency.unarchive(ws);
    this.deps.wsHub.broadcastUI({
      type: "workspace_unarchived",
      workspaceId: ws.id,
      ...ws.getSessionPreview(),
    });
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
    const days = this.deps.config().workspace.archive_after_days;
    if (days <= 0) return;
    const cutoff = Date.now() - days * 86400_000;
    const projects = this.deps.projects();
    projects.sweepArchives(days);
    this.deps.residency.sweepArchives(
      days,
      (ws) => this.archive(ws),
      (ws) => {
        if (projects.awaitsUser(ws) || this.deps.schedules.hasPending(ws.id)) return false;
        for (const aside of this.deps.registry.childrenOf(ws.id)) {
          if (aside.hasPendingDialogs || aside.lastActivityAt > cutoff) return false;
        }
        return true;
      },
    );
  }

  piConfig() {
    return piSessionConfig(this.deps.config());
  }

  modelDiscoverySnapshot(): ModelDiscoverySnapshot {
    const liveBackends = this.deps.hostRegistry.getLiveBackends((workspaceId) => {
      const workspace = workspaceId ? this.deps.registry.any(workspaceId) : undefined;
      return Boolean(workspace && !workspace.isArchived && !this.isProjectSealed(workspace));
    });
    return this.deps.catalog.snapshot(this.deps.config(), liveBackends);
  }

  refreshLeadTools(workspace: Workspace): void {
    if (workspace.projectLink?.role !== "lead" || this.isProjectSealed(workspace)) {
      this.staleLeadToolWorkspaces.delete(workspace.id);
      return;
    }
    // Defer catalog/config changes while the Lead is busy. Roster changes apply immediately.
    if (!workspace.isIdle) {
      this.staleLeadToolWorkspaces.add(workspace.id);
      return;
    }
    this.applyPanelTools(workspace);
  }

  applyPanelTools(workspace: Workspace, replacedSession?: HostSessionHandle): void {
    this.deps.projects().applyPanelTools(workspace, replacedSession);
    if (!replacedSession) this.staleLeadToolWorkspaces.delete(workspace.id);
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
    this.deps.cues.flush(workspace);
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
    if (list.length) workspace.set(agentId, list);
    else workspace.delete(agentId);
    this.deps.wsHub.broadcastAgentCommands(wsId, agentId, list);
  }

  projectHost(): ProjectHost {
    return {
      dispatchAllowed: () => this.deps.dispatchAllowed(),
      agentScheduleEnabled: () => this.deps.config().workspace.agent_schedule,
      scheduleAction: (w, action, args) => {
        const result = this.manageSchedule(w, action, args, "agent");
        if (action === "list" && Array.isArray(result)) {
          return JSON.stringify(result.map((entry) => withScheduleAgentName(w, entry)));
        }
        if (action === "create" && result !== true && !Array.isArray(result)) {
          return JSON.stringify(withScheduleAgentName(w, result));
        }
        return JSON.stringify(result);
      },
      recoveryReady: () => this.deps.isRecoveryReady(),
      quotaState: () => this.deps.quotaService.state(),
      indexedWorkspaces: () => readIndexedStates(this.deps.baseDir),
      workspaces: () => this.deps.registry.roots(),
      workspace: (id) => this.deps.registry.root(id),
      asidesOf: (id) =>
        [...this.deps.registry.asides()].filter((w) => w.aside?.parentWorkspaceId === id),
      createWorkspace: (name, cwd, link, hostId, id) =>
        this.makeWorkspace(name, cwd, hostId, link, id),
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
      hasPendingSchedules: (w) => this.deps.schedules.hasPending(w.id),
      archiveWorkspace: (w, by) => {
        if (!this.deps.registry.familyIdle(w)) return false;
        if (!w.isArchived) this.archive(w, by);
        return true;
      },
      restoreWorkspace: (w) => this.unarchiveWorkspace(w),
      loadWorkspace: (w) => this.deps.residency.load(w),
      readFullMessage: (w, messageId) => this.deps.residency.readFullMessage(w, messageId),
      history: this.deps.residency.searchIndex,
      persistWorkspace: (w) => this.deps.residency.schedule(w.id),
      saveWorkspaceNow: (w) => this.deps.residency.flush(w.id),
      cancelWorkspaceTimers: (w) => w.cancelAllRetries(),
      sealWorkspaceChildren: (w) =>
        this.deps.asideHub?.().sealChildrenOf(w.id) ?? Promise.resolve(),
      onWorkersSettling: (w) => this.deps.cues.flush(w),
      onRecoveredReply: (w, agentId, reply, direct, ids) => {
        this.deps.cues.conclusion(w, agentId, reply, direct, ids);
        this.deps.cues.flush(w);
      },
      onRecoveryExhausted: (w) => {
        if (w.leadOutage) this.deps.cues.failure(w, w.leadOutage.agentId);
      },
      workspaceChanged: (w) =>
        this.deps.wsHub.broadcastUI({ type: "workspace_updated", workspace: this.listInfo(w) }),
      broadcast: (msg) => this.deps.wsHub.broadcastUI(msg),
    };
  }

  attachEvents(workspace: Workspace): () => void {
    return workspace.on((event) => this.handleWorkspaceEvent(event));
  }

  private backgroundSettled(w: Workspace): void {
    this.deps.cues.flush(w);
    if (w.projectLink?.role === "worker" && w.settledForReply) this.deps.projects().workerIdle(w);
  }

  private handleWorkspaceEvent(event: WorkspaceEvent): void {
    switch (event.type) {
      case "agent_busy": {
        this.deps.wsHub.broadcastUI({
          type: "agent_busy",
          workspaceId: event.workspaceId,
          agentId: event.agentId,
          streamAt: event.streamAt,
        });
        const ws = this.deps.registry.root(event.workspaceId);
        if (ws) this.deps.projects().showAwaiting(ws, event.clearedFailure);
        else {
          const aside = this.deps.registry.aside(event.workspaceId);
          if (aside) this.touchAsideParent(aside);
        }
        return;
      }
      case "agent_idle": {
        this.deps.wsHub.broadcastUI({
          type: "agent_idle",
          workspaceId: event.workspaceId,
          agentId: event.agentId,
        });
        const ws = this.deps.registry.any(event.workspaceId);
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
        const agent = ws.agents.get(event.agentId);
        const provider =
          agent &&
          this.deps.quotaService.providerForModel(
            agent.session.getState().config.model ?? agent.info.model,
          );
        if (provider && this.deps.wsHub.size > 0)
          this.deps.quotaService.refresh({ force: false, providers: [provider] });
        return;
      }
      case "agent_state": {
        this.deps.wsHub.broadcastUI({
          type: "agent_state",
          workspaceId: event.workspaceId,
          agentId: event.agentId,
          state: event.state,
        });
        const ws = this.deps.registry.root(event.workspaceId);
        if (ws) this.deps.projects().showAwaiting(ws);
        if (ws && event.state === "idle") this.workspaceTurnIdle(ws);
        return;
      }
      case "agent_activity":
        this.deps.wsHub.broadcastUI({
          type: "agent_activity",
          workspaceId: event.workspaceId,
          agentId: event.agentId,
          activity: event.activity,
        });
        return;
      case "commands_update":
        this.agentCommands(event.workspaceId, event.agentId, event.commands);
        return;
      case "session_capabilities": {
        this.deps.catalog.refresh();
        const w = this.deps.registry.any(event.workspaceId);
        const agent = w?.agents.get(event.agentId);
        if (w && agent)
          this.deps.wsHub.broadcastAgentUpdated(event.workspaceId, w.agentInfo(agent));
        return;
      }
      case "extension_ui":
        this.deps.wsHub.broadcastUI({ type: "extension_ui", event: event.event });
        return;
      case "ui_dialog_request": {
        this.deps.observeDeployActivity();
        this.deps.wsHub.broadcastUI({ type: "ui_dialog_request", dialog: event.dialog });
        const w = this.deps.registry.root(event.dialog.workspaceId);
        if (w) {
          this.deps.projects().showAwaiting(w, true);
          this.deps.cues.waiting(w, event.dialog);
        }
        return;
      }
      case "ui_dialog_resolved": {
        this.deps.wsHub.broadcastUI({
          type: "ui_dialog_resolved",
          ...event.dialog,
          reason: event.reason,
        });
        // Disposal clears the agent roster after the final shutdown flush.
        if (this.deps.isClosing()) return;
        const w = this.deps.registry.root(event.dialog.workspaceId);
        if (w) {
          this.deps.projects().showAwaiting(w, true);
          this.backgroundSettled(w);
        }
        return;
      }
      case "background_settled":
        this.backgroundSettled(event.workspace);
        return;
      case "lead_terminal":
        if (event.workspace.aside) return;
        this.deps
          .projects()
          .recovery.terminal(event.workspace, event.agentId, event.reply, event.interrupted);
        if (event.liveTurn)
          this.deps.cues.terminal(event.workspace, event.agentId, event.reply, event.interrupted);
        return;
      case "lead_stop":
        if (!event.workspace.aside) {
          this.deps.projects().recovery.stop(event.workspace, event.agentId);
        }
        return;
    }
  }

  broadcastMessageRemoved(workspaceId: string, messageId: string): void {
    const workspace = this.deps.registry.any(workspaceId);
    this.deps.wsHub.broadcastUI({
      type: "message_removed",
      workspaceId,
      messageId,
      queued: workspace?.hasQueuedInput,
      ...(!workspace?.aside && workspace?.getSessionPreview()),
    });
    if (workspace?.aside) {
      this.deps.wsHub.broadcastUI({
        type: "workspace_updated",
        workspace: this.listInfo(workspace),
      });
    }
  }

  makeCallbacks(id: string): WorkspaceCallbacks {
    const transcriptCallbacks = this.deps.transcript.callbacks((frame) =>
      this.deps.wsHub.broadcastUI(frame),
    );
    return {
      ...transcriptCallbacks,
      onUserSubmission: this.deps.onUserSubmission,
      globalFast: this.deps.globalFast,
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
      takeStartSlot: (delay) => this.deps.projects().takeStartSlot(delay),
      onWorkerIdle: () => {
        const ws = this.deps.registry.root(id);
        if (ws) this.deps.projects().workerIdle(ws);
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
        if (!this.deps.dispatchAllowed() || this.deps.registry.isRelocating(w.id)) return false;
        if (w.aside) return Boolean(this.deps.registry.parentOf(w)) && !this.isProjectSealed(w);
        return !this.isProjectSealed(w);
      },
      onDeployActivity: () => this.deps.observeDeployActivity(),
      trackCleanup: (work) => this.deps.track(work),
      ensureLoaded: (w) => this.deps.residency.load(w),
      loadFullMessage: (w, messageId) => this.deps.residency.readFullMessage(w, messageId),
      onMessageUnpinned: (w) => this.deps.residency.demoteCommitted(w),
      checkAssignmentEvidence: (wsId, msg) =>
        this.deps.projects().checkAssignmentEvidence(wsId, msg),
      prepareAssignment: (wsId, agentId, input) =>
        this.deps.projects().prepareAssignment(wsId, agentId, input),
      onAssignmentSettled: (wsId) => this.deps.projects().assignmentSettled(wsId),
      onReportDeliveryState: (reportId, state, meta) => {
        const w = this.deps.registry.root(id);
        if (w) this.deps.projects().mirrorReportDelivery(w, reportId, state, meta);
      },
      onMessageRemoved: (wsId, messageId) => this.broadcastMessageRemoved(wsId, messageId),
      onAgentUpdated: (wsId, agent, transient) => {
        this.deps.wsHub.broadcastAgentUpdated(wsId, agent);
        if (!transient) this.deps.residency.schedule(wsId);
      },
      modelOptions: () => this.deps.catalog.models,
      piConfig: () => this.piConfig(),
      onSessionReplaced: (workspace, session) => this.applyPanelTools(workspace, session),
    };
  }
}

const ACCEPTED_AFTER_ANCHOR = new Set<MessageStatus>(["done", "streaming"]);

function withScheduleAgentName(
  w: Workspace,
  entry: ScheduledMessage,
): ScheduledMessage & { agentName?: string } {
  const agentName = entry.agentId
    ? w.agents.get(entry.agentId)?.info.name
    : w.resolveAgent()?.info.name;
  return agentName !== undefined ? { ...entry, agentName } : { ...entry };
}
function stripLeadingAsideMentions(raw: string, aside: Workspace): string | undefined {
  const participants = [...aside.agents.values()].map(({ info }) => ({
    ...info,
    presetName: aside.aside?.advisors[info.id]?.presetName,
  }));
  let offset = 0;
  for (const { start, end } of asideMentions(raw, participants)) {
    if (raw.slice(offset, start).trim()) break;
    offset = end + (raw.slice(end).match(/^[.,，。：:;；!?！？]+/)?.[0].length ?? 0);
  }
  return clipAsidePreview(raw.slice(offset), 200) || undefined;
}
