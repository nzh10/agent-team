import * as path from "path";
import { gitHead, repositoryRoot } from "../repo/git";
import type { PanelToolset } from "../session/panel-tools";
import type { Workspace } from "../workspace/workspace";
import { ProjectBoard } from "./board";
import { ProjectCommitLock } from "./commit-lock";
import { ProjectDispatch, START_SPACING_MS } from "./dispatch";
import { projectQueries } from "./history-queries";
import type { ProjectHost, ProjectInfo } from "./host";
import type { ModuleEntry } from "./issues";
import { LeadRecovery } from "./lead-recovery";
import { listNotes, readNote, writeNote } from "./notes";
import type { Stamp } from "./objectives";
import { sameRoot } from "./paths";
import { reportLeadMessageId, type ReportLeadDelivery } from "./report-journal";
import { ProjectReporting, SETTLE_MS, awaitsUser } from "./reporting";
import { scheduleMessageTool, type ScheduleAction, type ScheduleActionArgs } from "./schedule-tool";
import { projectLead, projectMembers } from "./session-view";
import { ProjectStore, type Project } from "./store";
import {
  asideToolset,
  leadToolset,
  standaloneToolset,
  withProjectLocalInstructions,
  workerToolset,
  type PanelApi,
} from "./tools";

export { START_SPACING_MS, SETTLE_MS, awaitsUser };
export type { ProjectHost, ProjectInfo, ScheduleAction, ScheduleActionArgs };

// Model for seeded demo sessions, not a runtime fallback.
export const LEAD_MODEL = "gpt-6.2-sol[1m]";

// Projects: a lead workspace per repository that starts worker sessions
// through the panel tools, keeps the objectives, and talks to other
// projects' leads. Every message between sessions goes through the normal
// send path, shown with its sender (Message.from).
export class ProjectManager {
  private readonly store: ProjectStore;
  private readonly commitLock = new ProjectCommitLock();
  private readonly board: ProjectBoard;
  private readonly dispatch: ProjectDispatch;
  private readonly reporting: ProjectReporting;
  private readonly api: PanelApi;
  readonly recovery: LeadRecovery;

  constructor(
    private readonly baseDir: string,
    private host: ProjectHost,
  ) {
    this.store = new ProjectStore(baseDir);
    this.board = new ProjectBoard({
      store: this.store,
      host: this.host,
      stamp: (pid, sid) => this.stamp(pid, sid),
      onObjectivesChanged: (id) => this.changed(id),
    });
    this.dispatch = new ProjectDispatch({
      baseDir: this.baseDir,
      store: this.store,
      board: this.board,
      host: this.host,
      requireActive: (id) => this.requireActive(id),
      onQueuedMessage: (w) => this.reporting.showAwaiting(w),
      onStopWorker: (w) => {
        this.reporting.dropQueuedFromLead(w);
        this.reporting.markAnswered(w);
      },
    });
    this.reporting = new ProjectReporting({
      store: this.store,
      commitLock: this.commitLock,
      board: this.board,
      startSpacingMs: START_SPACING_MS,
      host: this.host,
      recovery: () => this.recovery,
      requireActive: (id) => this.requireActive(id),
      leadOnline: (project) => this.leadOnline(project),
      stamp: (pid, sid) => this.stamp(pid, sid),
      takeStartSlot: (earliest) => this.dispatch.takeStartSlot(earliest),
      later: (id, ms, fn) => this.dispatch.later(id, ms, fn),
      cancelTimer: (t) => this.dispatch.cancelTimer(t),
      assertDispatchAllowed: () => this.dispatch.assertDispatchAllowed(),
      deliver: (target, text, from, prompt) => this.dispatch.deliver(target, text, from, prompt),
    });
    this.recovery = new LeadRecovery({
      journal: (w) => this.reporting.journal(w.projectLink!.projectId),
      save: (w) => this.host.saveWorkspaceNow(w),
      availability: (w) => {
        const project = w.projectLink && this.store.get(w.projectLink.projectId);
        if (!project || this.host.workspace(w.id) !== w) return "gone";
        if (w.isArchived || project.archivedAt || project.status !== "active") return "unavailable";
        if (this.host.dispatchAllowed?.() === false || this.host.recoveryReady?.() === false)
          return "blocked";
        return "ready";
      },
      slot: (delay) => this.takeStartSlot(delay),
      drain: (w) => this.leadAgentsChanged(w),
      exhausted: (w) => this.host.onRecoveryExhausted?.(w),
      recovered: (w, agentId, reply, originId, reports) => {
        const origin = originId && w.findMessage(originId);
        this.host.onRecoveredReply?.(
          w,
          agentId,
          reply,
          !!origin && origin.kind === "user" && !origin.from,
          [...(originId ? [originId] : []), ...reports.map(reportLeadMessageId)],
        );
      },
    });
    this.api = this.panelApi();
  }

  deployBlockers(): Record<string, number> {
    return {
      projectCommits: this.commitLock.pending,
      inboxRecovery: this.reporting.drainingCount,
      projectTimers: this.dispatch.timerCount,
    };
  }

  resumeDispatch(): void {
    this.reporting.resumeDispatch();
  }

  get(id: string): Project | undefined {
    return this.store.get(id);
  }

  // Where its board's paths lead: the repository and the notes.
  paths(id: string): { root: string | null; notesDir: string } | undefined {
    const p = this.store.get(id);
    return p && { root: p.root, notesDir: this.store.notesDir(id) };
  }

  close(): void {
    this.recovery.close();
    this.dispatch.close();
    this.reporting.close();
    this.board.close();
  }

  list(): ProjectInfo[] {
    return this.store.list().map((p) => this.projectInfo(p));
  }

  issueSets(): Record<string, ModuleEntry[]> {
    return this.board.issueSets();
  }

  create(name: string, root: string | null, requestModel?: string, cwd?: string): Project {
    const { model, defaultEffort } = this.dispatch.resolveModel(requestModel);
    const taken = root !== null && this.findByRoot(root);
    if (taken) throw new Error(`${root} is already the project "${taken.name}"`);
    const project = this.store.create(name, root);
    let lead: Workspace | undefined;
    try {
      lead = this.host.createWorkspace(`${name} · lead`, root ?? cwd ?? this.baseDir, {
        projectId: project.id,
        role: "lead",
      });
      project.lead = { hostId: lead.hostId, workspaceId: lead.id };
      this.store.save(project);
      this.board.issues(project.id);
      const preset = this.dispatch.agentPresets()[0];
      const identity = this.host.projectDefaults?.();
      this.host.addAgent(
        lead,
        identity?.lead_name ?? "Lead",
        model,
        identity?.lead_avatar ?? preset.avatar,
        identity?.lead_color ?? preset.color,
        defaultEffort,
      );
    } catch (e) {
      if (lead) this.host.removeWorkspace(lead.id);
      this.removeProject(project.id);
      throw e;
    }
    this.changed(project.id);
    return project;
  }

  private findByRoot(root: string): Project | undefined {
    return this.store.list().find((p) => sameRoot(p.root, root));
  }

  // Every folder is part of a project, the one of its repository (a git
  // worktree's is the checkout it was added to); the first workspace there
  // brings the project and its lead into being, named `name` or after the
  // folder. The lead runs nothing until it is written to.
  ensureFor(cwd: string, name?: string): Project {
    const root = repositoryRoot(cwd);
    const existing = this.findByRoot(root);
    if (existing?.status === "sealed") throw new Error("Project is sealed");
    const project = existing ?? this.create(name?.trim() || path.basename(root) || root, root);
    // Work there again brings an archived project back.
    if (project.archivedAt && project.status === "active") this.setArchived(project.id, false);
    return project;
  }

  // Every workspace is a session of its folder's project: those from before
  // projects join theirs (made for them if need be) as archived or live
  // sessions, as they are. A project made only for archived ones starts
  // archived itself.
  adoptAll(): void {
    for (const project of this.store.list()) {
      const lead = this.leadOf(project.id);
      if (lead && project.lead?.hostId !== lead.hostId) {
        // v1 named a workspace but did not record its host.
        this.store.save({ ...project, lead: { hostId: lead.hostId, workspaceId: lead.id } });
      }
    }
    const byRoot = new Map<string, Workspace[]>();
    const roots = new Map<string, string>();
    for (const w of this.host.workspaces()) {
      if (w.projectLink) continue;
      let root = roots.get(w.cwd);
      if (root === undefined) roots.set(w.cwd, (root = repositoryRoot(w.cwd)));
      const list = byRoot.get(root) ?? [];
      list.push(w);
      byRoot.set(root, list);
    }
    for (const [root, list] of byRoot) {
      const existing = this.findByRoot(root);
      if (existing?.status === "sealed") continue;
      let project = existing;
      if (!project) {
        project = this.create(path.basename(root) || root, root);
        if (list.every((w) => w.isArchived)) this.setArchived(project.id, true);
      }
      for (const w of list) this.adoptWorker(w, project.id);
      this.changed(project.id);
    }
  }

  // A project is archived with its sessions, none of which may be busy, and
  // comes back with its lead; its workers stay archived until opened.
  setArchived(id: string, archived: boolean): void {
    const project = this.requireActive(id);
    const live = this.members(id).filter((w) => !w.isArchived);
    const busy = live.filter(
      (w) => !(this.host.isFamilyIdle ? this.host.isFamilyIdle(w) : w.isIdle),
    );
    if (archived && busy.length) {
      throw new Error(`Still busy: ${busy.map((w) => `"${w.name}"`).join(", ")}; stop them first`);
    }
    project.archivedAt = archived ? Date.now() : null;
    this.store.save(project);
    const lead = this.leadOf(id);
    if (archived && lead) this.recovery.stop(lead);
    if (archived) for (const w of live) this.host.archiveWorkspace(w);
    else if (lead?.isArchived) this.host.restoreWorkspace(lead);
    this.changed(id);
    for (const w of this.members(id)) this.reporting.showAwaiting(w);
  }

  // At startup: an archived project keeps none of its idle sessions live.
  archiveShelved(): void {
    for (const project of this.store.list()) {
      if (!project.archivedAt) continue;
      for (const w of this.members(project.id)) {
        if (!w.isArchived) this.host.archiveWorkspace(w);
      }
    }
  }

  // An unarchived session: one of an archived project brings the project
  // back; a workspace from before projects joins its folder's.
  restored(w: Workspace): void {
    if (w.projectLink) {
      const id = w.projectLink.projectId;
      const project = this.store.get(id);
      if (project?.status === "active" && project.archivedAt) this.setArchived(id, false);
      return;
    }
    this.adoptWorker(w, this.ensureFor(w.cwd).id);
    this.host.workspaceChanged(w);
  }

  private adoptWorker(w: Workspace, projectId: string): void {
    w.projectLink = { projectId, role: "worker", unreported: true };
    this.refreshPanelTools(w);
    this.host.saveWorkspaceNow(w);
  }

  rename(id: string, name: string): void {
    const project = this.requireActive(id);
    const trimmed = name.trim();
    if (!trimmed) throw new Error("A project needs a name");
    project.name = trimmed;
    this.store.save(project);
    const lead = this.leadOf(id);
    if (lead) {
      lead.name = `${trimmed} · lead`;
      this.host.saveWorkspaceNow(lead);
      this.host.workspaceChanged(lead);
    }
    // The tools' instructions carry the name.
    for (const w of this.members(id)) this.refreshPanelTools(w);
    this.changed(id);
  }

  // Deletes the project with its lead and its memory (objectives, notes).
  // Its worker sessions stay, as plain workspaces.
  delete(id: string): void {
    this.requireActive(id);
    for (const w of this.members(id)) {
      if (w.projectLink?.role === "lead") {
        this.recovery.cancel(w);
        this.host.removeWorkspace(w.id);
        continue;
      }
      w.projectLink = undefined;
      this.refreshPanelTools(w);
      this.reporting.dropQueuedFromLead(w);
      this.host.saveWorkspaceNow(w);
      this.host.workspaceChanged(w);
    }
    this.removeProject(id);
    this.host.broadcast({ type: "project_deleted", projectId: id });
  }

  private removeProject(id: string): void {
    this.board.removeProject(id);
    this.store.remove(id);
  }

  // A worker session is being deleted: the objectives stop pointing at it,
  // and what it was doing goes back to todo. Never fails the delete itself.
  async forget(workspace: Workspace): Promise<void> {
    const id = workspace.projectLink?.projectId;
    if (!id || this.store.get(id)?.status !== "active") return;
    await this.commitLock
      .run(id, () => {
        const project = this.store.get(id);
        if (project?.status === "active" && this.leadOnline(project))
          this.board.forgetSession(id, workspace.id);
      })
      .catch((error) => console.error("[projects] forget", error));
  }

  async sealProject(id: string, reason?: string): Promise<void> {
    await this.commitLock.run(id, async () => {
      const project = this.store.require(id);
      if (project.status === "active")
        this.store.save({
          ...project,
          status: "sealed",
          sealedAt: Date.now(),
          sealedReason: reason ?? null,
        });
      this.dispatch.cancelProjectTimers(id);
      const members = this.members(id);
      this.reporting.clearProjectMembers(members);
      for (const w of members) {
        this.host.cancelWorkspaceTimers?.(w);
        this.host.loadWorkspace(w);
        await this.host.sealWorkspaceChildren?.(w);
        if (w.projectLink?.role === "lead") this.recovery.stop(w);
      }
      await Promise.all(members.map((w) => w.seal()));
      this.changed(id);
    });
  }

  // The user switches whether a worker session reports to the lead. One
  // that stops loses what the lead had queued for it.
  setReporting(workspaceId: string, reports: boolean): void {
    const w = this.host.workspace(workspaceId);
    const link = w?.projectLink;
    if (!w || link?.role !== "worker")
      throw new Error("Only a project's sessions report to its lead");
    this.requireActive(link.projectId);
    if (!reports === (link.unreported === true)) return;
    const { unreported: _, ...rest } = link;
    w.projectLink = reports ? rest : { ...rest, unreported: true };
    // What a running turn already took stays: the switch stops nothing.
    // The board no longer says it works on the lead's tasks.
    if (!reports) {
      this.reporting.dropQueuedFromLead(w, false);
      w.dropLeadRetries();
      this.reporting.markAnswered(w);
      void this.forget(w);
    }
    this.refreshPanelTools(w);
    this.host.saveWorkspaceNow(w);
    this.host.workspaceChanged(w);
    this.changed(link.projectId);
  }

  toolsFor(workspace: Workspace): PanelToolset {
    if (workspace.aside) {
      const language = this.host.userLanguage?.();
      const parentId = workspace.aside.parentWorkspaceId;
      const parent = this.host.workspace(parentId);
      const link = parent?.projectLink;
      if (link && !link.isolated) {
        const project = this.store.get(link.projectId);
        if (project?.status === "active") {
          const checkAccess = () => {
            const currentLink = this.host.workspace(parentId)?.projectLink;
            if (
              !currentLink ||
              currentLink.isolated ||
              currentLink.projectId !== project.id ||
              this.store.get(project.id)?.status !== "active"
            ) {
              throw new Error("Project read access is no longer available for this aside");
            }
          };
          return asideToolset(
            this.api,
            project,
            this.store.notesDir(project.id),
            language,
            checkAccess,
          );
        }
      }
      return asideToolset(this.api, undefined, undefined, language);
    }
    const set = this.roleToolset(workspace);
    if (this.host.scheduleAction && this.host.agentScheduleEnabled?.()) {
      set.tools.push(
        scheduleMessageTool((action, args) => {
          if (!this.host.scheduleAction || !this.host.agentScheduleEnabled?.())
            throw new Error("Agent scheduling is disabled");
          if (this.host.dispatchAllowed?.() === false)
            throw new Error("Scheduling is unavailable during service handoff");
          if (this.host.workspace(workspace.id) !== workspace || workspace.isArchived)
            throw new Error("This workspace no longer accepts schedule actions");
          return this.host.scheduleAction(workspace, action, args);
        }),
      );
    }
    const link = workspace.projectLink;
    if (!link || link.isolated || !this.store.get(link.projectId)) return set;
    return withProjectLocalInstructions(set, () => this.store.localInstructions(link.projectId));
  }

  private roleToolset(workspace: Workspace): PanelToolset {
    const link = workspace.projectLink;
    const project = link && this.store.get(link.projectId);
    const language = this.host.userLanguage?.();
    if (!link || !project) return standaloneToolset(language);
    const notes = this.store.notesDir(project.id);
    if (link.role !== "lead") {
      return workerToolset(
        this.api,
        workspace.id,
        project,
        notes,
        link.isolated === true,
        link.unreported === true,
        language,
      );
    }
    const { models, defaultModel, options } = this.dispatch.modelCatalog();
    // The default is listed first in the tool's instructions and schema.
    const ordered = defaultModel
      ? [defaultModel, ...models.filter((m) => m !== defaultModel)]
      : models;
    return leadToolset(
      this.api,
      project,
      notes,
      ordered,
      this.dispatch.agentPresets(),
      language,
      options,
      this.host.projectDefaults?.().quota_details_in_context === true,
    );
  }

  private refreshPanelTools(w: Workspace): void {
    const tools = this.toolsFor(w);
    for (const a of w.agents.values()) a.session.setPanelTools?.(tools);
    if (!w.aside && this.host.asidesOf) {
      for (const aside of this.host.asidesOf(w.id)) this.refreshPanelTools(aside);
    }
  }

  workerIdle(w: Workspace): void {
    this.reporting.workerIdle(w);
  }

  showAwaiting(w: Workspace, live = false): void {
    this.reporting.showAwaiting(w, live);
  }

  showAllAwaiting(): void {
    this.reporting.showAllAwaiting();
  }

  awaitsUser(w: Workspace): boolean {
    return this.reporting.awaitsUser(w);
  }

  recheckWorkers(): void {
    this.reporting.recheckWorkers();
  }

  takeStartSlot(earliest = 0): number {
    return this.dispatch.takeStartSlot(earliest);
  }

  mirrorReportDelivery(
    workspace: Workspace,
    reportId: string,
    state: ReportLeadDelivery["state"],
    meta?: Omit<ReportLeadDelivery, "state">,
  ): void {
    this.reporting.mirrorReportDelivery(workspace, reportId, state, meta);
  }

  finalReportState(w: Workspace, ids: string[]): "none" | "busy" | "ready" {
    return this.reporting.finalReportState(w, ids);
  }

  leadAgentsChanged(workspace: Workspace): void {
    this.reporting.leadAgentsChanged(workspace);
  }

  drainInbox(id: string, dispatch = true): Promise<void> {
    return this.reporting.drainInbox(id, dispatch);
  }

  // When a text is written, and the commit of its writer's folder: a
  // worker's, or the repository for the lead.
  private async stamp(projectId: string, sessionId?: string): Promise<Stamp> {
    const root = this.store.require(projectId).root;
    const commit =
      root && (await gitHead((sessionId && this.host.workspace(sessionId)?.cwd) || root));
    return { at: Date.now(), ...(commit && { commit }) };
  }

  private changed(id: string): void {
    const project = this.store.get(id);
    if (!project) return;
    this.host.broadcast({
      type: "project_updated",
      project: this.projectInfo(project),
    });
  }

  private projectInfo(project: Project): ProjectInfo {
    return { ...project, objectives: this.board.board(project.id).list() };
  }

  private requireActive(id: string): Project {
    const project = this.store.require(id);
    if (project.status === "sealed") throw new Error(`Project "${project.name}" is sealed`);
    return project;
  }

  private leadOnline(project: Project): boolean {
    return !!projectLead(this.host, project) && this.host.isLeadOnline?.(project) !== false;
  }

  private boardMutation<A extends unknown[], T>(
    mutate: (id: string, ...args: A) => T | Promise<T>,
  ) {
    return (id: string, ...args: A): Promise<T> =>
      this.commitLock.run(id, async () => {
        const project = this.requireActive(id);
        if (!this.leadOnline(project))
          throw new Error("Project lead is offline; its board and notes are read-only");
        return await mutate(id, ...args);
      });
  }

  private members(id: string): Workspace[] {
    return projectMembers(this.host.workspaces(), id);
  }

  private leadOf(id: string): Workspace | undefined {
    return projectLead(this.host, this.store.get(id));
  }

  private notesDir(id: string): string {
    this.store.require(id);
    return this.store.notesDir(id);
  }

  private panelApi(): PanelApi {
    return {
      ...projectQueries({
        baseDir: this.baseDir,
        store: this.store,
        quotaDetailsInContext: () =>
          this.host.projectDefaults?.().quota_details_in_context === true,
        host: this.host,
        objectives: {
          files: (id) => this.board.board(id),
          sessionWork: (id) => this.board.sessionWork(id),
          listObjectives: (id, filter) => this.board.listObjectives(id, filter),
        },
        issuesFor: (id) => this.board.issues(id),
      }),
      startSession: this.boardMutation((id, args) => this.dispatch.startSession(id, args)),
      messageSession: (pid, sid, text) => this.dispatch.messageSession(pid, sid, text),
      stopSession: (pid, sid) => this.dispatch.stopSession(pid, sid),
      archiveSession: (pid, sid) => this.dispatch.archiveSession(pid, sid),
      listObjectives: (id, filter) => {
        this.store.require(id);
        return this.board.listObjectives(id, filter);
      },
      readObjective: (id, objectiveId) => {
        this.store.require(id);
        return this.board.readObjective(id, objectiveId);
      },
      currentTask: (wsId, oid) => this.board.currentTask(wsId, oid),
      writeObjective: this.boardMutation((id, patch, sid) =>
        this.board.writeObjective(id, patch, sid),
      ),
      addItems: this.boardMutation((id, oid, tasks, decisions) =>
        this.board.addItems(id, oid, tasks, decisions),
      ),
      updateItem: this.boardMutation((id, oid, itemId, patch, sid) =>
        this.board.updateItem(id, oid, itemId, patch, sid),
      ),
      deleteObjective: this.boardMutation((id, oid) => this.board.deleteObjective(id, oid)),
      listIssues: (pid, filter) => this.board.listIssues(pid, filter),
      readIssue: (pid, target) => this.board.readIssue(pid, target),
      writeIssues: this.boardMutation((pid, patches, sid) =>
        this.board.writeIssues(pid, patches, sid),
      ),
      writeIssueGroup: this.boardMutation((id, patch) => this.board.writeIssueGroup(id, patch)),
      closeIssues: this.boardMutation((id, ids, fixedBy) =>
        this.board.closeIssues(id, ids, fixedBy),
      ),
      messageProject: (pid, tid, text) => this.dispatch.messageProject(pid, tid, text),
      listNotes: (id) => listNotes(this.notesDir(id)),
      readNote: (id, slug) => readNote(this.notesDir(id), slug),
      writeNote: this.boardMutation((id, slug, content, expected) =>
        writeNote(this.notesDir(id), slug, content, expected),
      ),
      workerReport: (wsId, text, final, finish, callId) =>
        this.reporting.workerReport(wsId, text, final, finish, callId),
      checkReporting: (wsId) => this.reporting.checkReporting(this.host.workspace(wsId)),
    };
  }
}
