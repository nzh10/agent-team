import * as path from "path";
import * as fs from "node:fs";
import { projectArchiveBusy } from "../../../shared/workspace-types";
import { genId } from "../storage/id";
import { createScratch } from "../storage/layout";
import { diskSpelling } from "../storage/path-identity";
import { gitHead, repositoryRoot } from "../repo/git";
import type { HostSessionHandle } from "../session/handle";
import type { PanelToolset } from "../session/panel-tools";
import { isLeadInput } from "../workspace/delivery-queue";
import type { Workspace } from "../workspace/workspace";
import { projectActivity, type WorkTarget } from "./activity";
import { ProjectBoard } from "./board";
import { ProjectCommitLock } from "./commit-lock";
import { ProjectDispatch, START_SPACING_MS } from "./dispatch";
import type { PanelApi, PanelCaller, ReviewEdit } from "./domain";
import { historyReferences } from "./history-references";
import { projectQueries } from "./history-queries";
import type { ProjectHost, ProjectInfo } from "./host";
import type { ModuleEntry } from "./issues";
import { LeadRecovery } from "./lead-recovery";
import { listNotes, readNote, writeNote } from "./notes";
import type { Stamp } from "./objectives";
import { sameRoot } from "./paths";
import { reportLeadMessageId, type ReportLeadDelivery } from "./report-journal";
import { ProjectReporting, SETTLE_MS } from "./reporting";
import { scheduleMessageTool, type ScheduleAction, type ScheduleActionArgs } from "./schedule-tool";
import { projectLead, projectMembers } from "./session-view";
import { ProjectStore, type Project } from "./store";
import {
  asideToolset,
  leadToolset,
  chatToolset,
  forAgent,
  questionOnlyToolset,
  withCollaborationContract,
  withProjectLocalInstructions,
  workerToolset,
} from "./tools";

export { START_SPACING_MS, SETTLE_MS };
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
      captureWriter: (id, sid) => this.captureWriter(id, sid),
      recallWork: (w, brief, exclude) => this.dispatch.context.recall(w, brief, exclude),
      onObjectivesChanged: (id) => this.changed(id),
      onIssuesChanged: (id) => this.reporting.refreshReviews(id),
    });
    this.dispatch = new ProjectDispatch({
      baseDir: this.baseDir,
      store: this.store,
      board: this.board,
      host: this.host,
      requireActive: (id) => this.requireActive(id),
      journal: (id) => this.reporting.journal(id),
      onQueuedMessage: (w) => this.reporting.showAwaiting(w),
      onStopWorker: (w) => {
        // Proxy commissions belong to the submitting authors. Lead Stop
        // retires the Lead's own work and leaves those bindings intact.
        this.reporting.dropQueuedFromLead(w, true, true);
        this.reporting.markAnswered(w, true);
        this.reporting.refreshReviews(w.projectLink!.projectId);
      },
      onSessionUnavailable: (id, sid) => this.sessionUnavailable(id, sid),
    });
    this.reporting = new ProjectReporting({
      onWorkChanged: (id) => {
        try {
          this.host.broadcast({
            type: "project_updated",
            project: this.projectInfo(this.store.require(id)),
          });
        } catch (error) {
          console.error("[projects] work notification failed", error);
        }
      },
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
      later: (id, ms, fn, label) => this.dispatch.later(id, ms, fn, label),
      cancelTimer: (t) => this.dispatch.cancelTimer(t),
      assertDispatchAllowed: () => this.dispatch.assertDispatchAllowed(),
      deliver: (target, text, from, prompt) => this.dispatch.deliver(target, text, from, prompt),
      dispatchProxyInspect: (projectId, authorReport) =>
        this.dispatch.dispatchProxyInspect(projectId, authorReport),
      dispatchProxyRework: (projectId, authorReport, evidenceReport) =>
        this.dispatch.dispatchProxyRework(projectId, authorReport, evidenceReport),
      applyProxyAccept: (projectId, authorReport, evidenceReport) =>
        this.dispatch.applyProxyAccept(projectId, authorReport, evidenceReport),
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

  deployBlockerDetails(): Record<string, string[]> {
    const projectTimers = this.dispatch.timerDetails();
    return {
      ...(projectTimers.length ? { projectTimers } : {}),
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

  listMetadata(): Project[] {
    return this.store.list();
  }

  list(): ProjectInfo[] {
    return this.listMetadata().map((p) => this.projectInfo(p));
  }

  activity(id: string, target: WorkTarget) {
    this.store.require(id);
    return projectActivity(
      id,
      target,
      this.reporting.journal(id),
      this.store,
      this.board,
      this.host,
    );
  }

  issueSets(): Record<string, ModuleEntry[]> {
    return this.board.issueSets();
  }

  create(name: string, root: string | null, requestModel?: string): Project {
    return this.createProject(name, root, this.dispatch.resolveModel(requestModel));
  }

  private createProject(
    name: string,
    root: string | null,
    selection?: { model: string; defaultEffort?: string; impliedEffort?: string },
  ) {
    const taken = root !== null && this.findByRoot(root);
    if (taken) throw new Error(`${root} is already the project "${taken.name}"`);
    const project = this.store.create(name, root);
    let lead: Workspace | undefined;
    let info: ProjectInfo;
    try {
      const id = genId("ws");
      lead = this.host.createWorkspace(
        `${name} · lead`,
        root ?? createScratch(this.baseDir, id),
        {
          projectId: project.id,
          role: "lead",
        },
        undefined,
        id,
      );
      project.lead = { hostId: lead.hostId, workspaceId: lead.id };
      this.store.save(project);
      this.board.issues(project.id);
      if (selection) {
        const { model, defaultEffort, impliedEffort } = selection;
        const preset = this.dispatch.agentPresets()[0] ?? this.dispatch.agentPresets(true)[0];
        const identity = this.host.projectDefaults?.();
        this.host.addAgent(
          lead,
          identity?.lead_name ?? "Lead",
          model,
          identity?.lead_avatar ?? preset?.avatar ?? "L",
          identity?.lead_color ?? preset?.color ?? "#8AB4F8",
          impliedEffort ?? defaultEffort,
        );
      }
      info = this.projectInfo(project);
    } catch (e) {
      try {
        if (lead) this.host.removeWorkspace(lead.id);
      } finally {
        this.removeProject(project.id);
      }
      throw e;
    }
    try {
      this.host.broadcast({ type: "project_updated", project: info });
    } catch (error) {
      console.error("[projects] create notification", error);
    }
    return project;
  }

  createSession(name: string, cwd: string, hostId?: string, projectName?: string): Workspace {
    const project = this.ensureFor(cwd, projectName);
    return this.host.createWorkspace(
      name,
      cwd,
      { projectId: project.id, role: "worker", unreported: true },
      hostId,
    );
  }

  planAttachment(lead: Workspace, folder?: string): Project {
    const link = lead.projectLink;
    if (lead.isArchived || lead.aside) throw new Error("Choose a live session");
    if (folder === undefined) {
      if (link) throw new Error("Already in a project");
      return {
        ...this.store.draft(lead.name, null),
        lead: { hostId: lead.hostId, workspaceId: lead.id },
        leadWorkspaceId: lead.id,
      };
    }
    if (link?.role !== "lead") throw new Error("Project lead required");
    const project = this.requireActive(link.projectId);
    if (project.root !== null || project.archivedAt || project.lead?.workspaceId !== lead.id)
      throw new Error("Choose an active project without a repository");
    const root = diskSpelling(repositoryRoot(folder));
    if (!fs.existsSync(path.join(root, ".git"))) throw new Error("Not a git repository");
    const taken = this.findByRoot(root);
    if (taken)
      throw new Error(
        `${root} already belongs to ${taken.name}${taken.archivedAt ? " (archived)" : ""}`,
      );
    return { ...project, root };
  }

  publishAttachment(project: Project, lead: Workspace) {
    this.store.publish(project);
    this.board.issues(project.id);
    this.refreshPanelTools(lead);
    this.host.broadcast({ type: "project_updated", project: this.projectInfo(project) });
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
    // A manual session still needs its project when no automatic lead is allowed.
    const title = name?.trim() || path.basename(root) || root;
    const project =
      existing ??
      (this.dispatch.modelCatalog().allExcluded
        ? this.createProject(title, root)
        : this.create(title, root));
    // Work there again brings an archived project back.
    if (project.archivedAt && project.status === "active") this.setArchived(project.id, false);
    return project;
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
      throw new Error(projectArchiveBusy(busy));
    }
    const now = Date.now();
    project.archivedAt = archived ? now : null;
    if (!archived) project.restoredAt = now;
    this.store.save(project);
    const lead = this.leadOf(id);
    if (archived && lead) this.recovery.stop(lead);
    if (archived) for (const w of live) this.host.archiveWorkspace(w);
    else if (lead) {
      if (lead.isArchived) this.host.restoreWorkspace(lead);
      if (!lead.isArchived && lead.lastActivityAt < now) {
        lead.lastActivityAt = now;
        this.host.saveWorkspaceNow(lead);
      }
    }
    this.changed(id);
    for (const w of this.members(id)) this.reporting.showAwaiting(w);
  }

  // Shelves active projects whose entire membership (lead, workers, and aside
  // children) has been idle past `days`, without deleting any data.
  sweepArchives(days: number): void {
    if (days <= 0) return;
    const cutoff = Date.now() - days * 86400_000;
    for (const project of this.store.list()) {
      if (project.status !== "active" || project.archivedAt) continue;
      let latestActivity = Math.max(project.createdAt, project.restoredAt ?? 0);
      if (latestActivity > cutoff) continue;
      const members = this.members(project.id);
      const lead = this.leadOf(project.id);
      if (lead && !members.includes(lead)) members.push(lead);
      let blocked = false;
      for (const w of members) {
        if (w.lastActivityAt > latestActivity) latestActivity = w.lastActivityAt;
        if (this.host.asidesOf) {
          for (const aside of this.host.asidesOf(w.id)) {
            if (aside.lastActivityAt > latestActivity) latestActivity = aside.lastActivityAt;
            if (!aside.isArchived && (!aside.isIdle || aside.hasPendingDialogs)) {
              blocked = true;
              break;
            }
          }
        }
        if (blocked || latestActivity > cutoff) {
          blocked = true;
          break;
        }
        if (w.isArchived) continue;
        const familyIdle = this.host.isFamilyIdle ? this.host.isFamilyIdle(w) : w.isIdle;
        if (!familyIdle) {
          blocked = true;
          break;
        }
        if (w.projectLink?.role === "lead" && w.leadOutage && w.leadOutage.phase !== "held") {
          blocked = true;
          break;
        }
        if (this.awaitsUser(w) || this.host.hasPendingSchedules?.(w)) {
          blocked = true;
          break;
        }
      }
      if (blocked || latestActivity > cutoff) continue;
      try {
        this.setArchived(project.id, true);
      } catch (error) {
        console.error(`[projects] auto-archive ${project.id} failed`, error);
      }
    }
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

  archived(w: Workspace): void {
    // Publish the cleared reviews and any cleared user cue in one snapshot.
    if (this.reporting.forgetReviews(w)) this.reporting.showAwaiting(w, true);
  }

  restored(w: Workspace): void {
    const project = w.projectLink && this.store.get(w.projectLink.projectId);
    if (project?.status !== "active") return;
    if (project.archivedAt) this.setArchived(project.id, false);
    else if (w.projectLink?.role === "worker") this.reporting.refreshReviews(project.id);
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

  private checkedMembers(id: string) {
    this.store.require(id);
    const members = this.members(id);
    const lead = this.leadOf(id);
    if (
      !lead ||
      members.filter((w) => w.projectLink?.role === "lead").length !== 1 ||
      !members.includes(lead)
    )
      throw new Error("Cannot determine the project lead");
    if (this.host.indexedWorkspaces) {
      const remaining = new Set(members);
      for (const saved of this.host.indexedWorkspaces()) {
        const live = this.host.workspace(saved.id);
        const link = saved.projectLink;
        if (link?.projectId !== id && live?.projectLink?.projectId !== id) continue;
        if (
          !live ||
          !remaining.delete(live) ||
          saved.hostId !== live.hostId ||
          link?.projectId !== id ||
          link.role !== live.projectLink?.role ||
          !!link.unreported !== !!live.projectLink.unreported ||
          !!link.isolated !== !!live.projectLink.isolated
        )
          throw new Error("Project membership differs from disk");
      }
      if (remaining.size) throw new Error("Project member missing from index");
    }
    return { lead, workers: members.filter((w) => w !== lead) };
  }

  private requireHistory(w: Workspace): void {
    if (!w.messagesLoaded && !this.host.loadWorkspace(w))
      throw new Error(`Cannot load history of "${w.name}"`);
  }

  private changeLinks(workers: Workspace[], reports?: boolean): void {
    for (const w of workers) this.requireHistory(w);
    const previous = new Map<Workspace, NonNullable<Workspace["projectLink"]>>();
    try {
      for (const w of workers) {
        const link = w.projectLink!;
        previous.set(w, link);
        const { unreported: _, ...rest } = link;
        w.projectLink =
          reports === undefined ? undefined : reports ? rest : { ...rest, unreported: true };
        this.host.saveWorkspaceNow(w);
      }
    } catch (error) {
      const failures = [error];
      for (const [w, link] of previous) {
        w.projectLink = link;
        try {
          this.host.saveWorkspaceNow(w);
        } catch (rollback) {
          failures.push(rollback);
          this.host.persistWorkspace(w);
        }
      }
      if (failures.length > 1)
        throw new AggregateError(failures, "Project membership rollback incomplete");
      throw error;
    }
    // No cancellation or externally visible tool change until every link is durable.
    for (const w of workers) {
      if (!reports) {
        this.reporting.forgetReviews(w);
        if (w.projectLink) this.sessionUnavailable(w.projectLink.projectId, w.id);
        this.clearLeadWork(w, reports === undefined);
      }
      this.refreshPanelTools(w);
      this.host.workspaceChanged(w);
    }
  }

  private clearLeadWork(w: Workspace, evenSteered: boolean): void {
    if (!w.pendingTurnFailures().length && !w.messages.some((m) => isLeadInput(m.from))) return;
    this.reporting.dropQueuedFromLead(w, evenSteered);
    w.dropLeadRetries();
    this.reporting.markAnswered(w);
  }

  reconcileHistory(w: Workspace): void {
    if (w.aside || !w.messagesLoaded) return;
    const link = w.projectLink;
    if (link && (link.role !== "worker" || this.store.get(link.projectId)?.status === "sealed"))
      return;
    if (!link || link.unreported || this.store.isDeleted(link.projectId))
      this.clearLeadWork(w, true);
  }

  delete(id: string): void | Promise<void> {
    // A sealed project may still be releasing handles. Never reopen a worker
    // while that teardown can still detach its listeners.
    if (this.store.require(id).status === "sealed") {
      return this.commitLock.run(id, async () => {
        const { lead, workers } = this.checkedMembers(id);
        await this.reopenMembers(workers, () => this.changeLinks(workers));
        this.deleteLead(id, lead, workers);
      });
    }
    const { lead, workers } = this.checkedMembers(id);
    this.changeLinks(workers);
    this.deleteLead(id, lead, workers);
  }

  private deleteLead(id: string, lead: Workspace, workers: Workspace[]): void {
    this.recovery.cancel(lead);
    this.host.removeWorkspace(lead.id);
    try {
      this.dispatch.cancelProjectTimers(id);
      this.reporting.clearProjectMembers([...workers, lead]);
    } finally {
      this.removeProject(id);
    }
    this.host.broadcast({ type: "project_deleted", projectId: id });
  }

  private removeProject(id: string): void {
    try {
      this.board.removeProject(id);
    } finally {
      this.store.remove(id);
    }
  }

  // A worker session is being deleted: the objectives stop pointing at it,
  // and what it was doing goes back to todo. Never fails the delete itself.
  async forget(workspace: Workspace): Promise<void> {
    this.reporting.forgetReviews(workspace);
    const id = workspace.projectLink?.projectId;
    if (!id || this.store.get(id)?.status !== "active") return;
    await this.commitLock
      .run(id, () => {
        const project = this.store.get(id);
        if (project?.status === "active" && this.leadOnline(project)) {
          this.reporting.sessionUnavailableLocked(id, workspace.id);
          this.board.forgetSession(id, workspace.id);
        }
      })
      .catch((error) => console.error("[projects] forget", error));
  }

  async sealProject(id: string, reason?: string): Promise<void> {
    await this.commitLock.run(id, async () => {
      const project = this.store.require(id);
      const members = this.members(id);
      for (const w of members) {
        if (project.status === "active") this.requireHistory(w);
        else this.host.loadWorkspace(w);
      }
      if (project.status === "active")
        this.store.save({
          ...project,
          status: "sealed",
          sealedAt: Date.now(),
          sealedReason: reason ?? null,
        });
      // Mark members sealed synchronously before async child/session teardown so
      // WorkspaceHub.isProjectSealed() reflects the persisted project seal immediately.
      for (const w of members) w.sealed = true;
      this.dispatch.cancelProjectTimers(id);
      this.reporting.clearProjectMembers(members);
      for (const w of members) {
        this.host.cancelWorkspaceTimers?.(w);
        await this.host.sealWorkspaceChildren?.(w);
        if (w.projectLink?.role === "lead") this.recovery.stop(w);
      }
      await Promise.all(members.map((w) => w.seal()));
      this.changed(id);
    });
  }

  async unsealProject(id: string): Promise<void> {
    const reopened = await this.commitLock.run(id, async () => {
      const project = this.store.require(id);
      if (project.status === "active") return;
      const { lead, workers } = this.checkedMembers(id);
      const members = [lead, ...workers];
      await this.reopenMembers(members, () =>
        this.store.save({ ...project, status: "active", sealedAt: null, sealedReason: null }),
      );
      for (const w of members) {
        this.refreshPanelTools(w);
        this.host.workspaceChanged(w);
      }
      this.changed(id);
      return true;
    });
    // Inbox reconciliation takes the same project lock.
    if (reopened) await this.drainInbox(id);
  }

  private async reopenMembers(members: Workspace[], commit: () => void): Promise<void> {
    const children = members.flatMap((w) => [...(this.host.asidesOf?.(w.id) ?? [])]);
    const rooms = [...members, ...children].filter((w) => w.sealed);
    for (const w of rooms) this.requireHistory(w);
    // Persist rooms first: on a crash the still-sealed project drives startup repair.
    try {
      for (const w of rooms) {
        w.unseal();
        this.host.saveWorkspaceNow(w);
      }
      commit();
    } catch (error) {
      // Keep the lock until every handle is released, even if the same disk
      // failure also prevents saving the rollback. Report the original error.
      await Promise.allSettled(rooms.map((w) => w.seal()));
      throw error;
    }
    for (const child of children) this.host.workspaceChanged(child);
  }

  // The user switches whether a worker session reports to the lead. One
  // that stops loses what the lead had queued for it.
  setReporting(workspaceId: string, reports: boolean): void {
    const w = this.host.workspace(workspaceId);
    const link = w?.projectLink;
    if (!w || link?.role !== "worker")
      throw new Error("Only a project's sessions report to its lead");
    this.requireActive(link.projectId);
    const { workers } = this.checkedMembers(link.projectId);
    if (!workers.includes(w)) throw new Error("Session no longer belongs to this project");
    if (!reports === (link.unreported === true)) return;
    this.changeLinks([w], reports);
    if (!reports) {
      w.clearNeedsReview();
      void this.forget(w);
    }
    this.changed(link.projectId);
  }

  toolsFor(workspace: Workspace, agentId?: string): PanelToolset {
    const set = withCollaborationContract(this.workspaceToolset(workspace, agentId));
    const parentId = workspace.aside?.parentWorkspaceId ?? workspace.id;
    const projectId = (workspace.aside ? this.host.workspace(parentId) : workspace)?.projectLink
      ?.projectId;
    const grants = (name: string) => set.tools.some((t) => t.name === name && t.access === "read");
    if (grants("current_task") || grants("read_entry")) {
      set.continuity = async (agentId, keys, task, excludeInput) => {
        const parent = this.host.workspace(parentId);
        const link = parent?.projectLink;
        if (
          !parent ||
          link?.projectId !== projectId ||
          (projectId && this.store.get(projectId)?.status !== "active") ||
          !workspace.agents.has(agentId)
        )
          return { activeWork: "", references: {} };
        const references =
          grants("read_entry") && !link?.isolated
            ? historyReferences(this.host, workspace, agentId, keys)
            : {};
        const activeWork =
          task && !workspace.aside && grants("current_task")
            ? await this.board.currentTask(workspace.id, undefined, true, excludeInput)
            : "";
        return { activeWork, references };
      };
    }
    const target = agentId ?? workspace.resolveAgent()?.info.id;
    const memory = target && this.host.memoryFor?.(workspace, target);
    if (memory) {
      set.memory = memory.memory;
      set.tools.push(...memory.tools);
    }
    return forAgent(set, workspace, target);
  }

  private workspaceToolset(workspace: Workspace, agentId?: string): PanelToolset {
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
      return asideToolset(
        this.api,
        parent && !parent.aside && !link ? { workspaceId: parentId } : undefined,
        undefined,
        language,
      );
    }
    const set = this.roleToolset(workspace, agentId);
    if (this.host.scheduleAction && this.host.agentScheduleEnabled?.()) {
      set.tools.push(
        scheduleMessageTool((action, args) => {
          if (!this.host.scheduleAction || !this.host.agentScheduleEnabled?.())
            throw new Error("Agent scheduling is disabled");
          if (this.host.dispatchAllowed?.() === false)
            throw new Error("Scheduling is unavailable during service handoff");
          if (this.host.workspace(workspace.id) !== workspace || workspace.isArchived)
            throw new Error("This workspace no longer accepts schedule actions");
          if (action !== "create") {
            return this.host.scheduleAction(workspace, action, {
              ...(args.id !== undefined && { id: args.id }),
            });
          }
          const resolvedAgentId = resolveScheduleAgentId(workspace, args.agent, agentId);
          return this.host.scheduleAction(workspace, action, {
            text: args.text,
            runAt: args.runAt,
            ...(resolvedAgentId !== undefined && { agentId: resolvedAgentId }),
          });
        }),
      );
    }
    const link = workspace.projectLink;
    if (!link || link.isolated || !this.store.get(link.projectId)) return set;
    return withProjectLocalInstructions(set, () => this.store.localInstructions(link.projectId));
  }

  private roleToolset(workspace: Workspace, agentId?: string): PanelToolset {
    const link = workspace.projectLink;
    const project = link && this.store.get(link.projectId);
    const language = this.host.userLanguage?.();
    if (!link) {
      const name = workspace.agents.size === 1 ? workspace.resolveAgent()?.info.name : undefined;
      return chatToolset(this.api, workspace.id, name, language);
    }
    if (!project) return questionOnlyToolset(language);
    const notes = this.store.notesDir(project.id);
    if (link.role !== "lead") {
      return workerToolset(
        this.panelApi(workspace, agentId),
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

  applyPanelTools(w: Workspace, replacedSession?: HostSessionHandle): void {
    for (const { info, session } of w.agents.values()) {
      if (!replacedSession || session === replacedSession)
        session.setPanelTools?.(this.toolsFor(w, info.id));
    }
  }

  private refreshPanelTools(w: Workspace): void {
    this.applyPanelTools(w);
    if (!w.aside && this.host.asidesOf) {
      for (const aside of this.host.asidesOf(w.id)) this.applyPanelTools(aside);
    }
  }

  workerIdle(w: Workspace): void {
    this.reporting.workerIdle(w);
  }

  private sessionUnavailable(id: string, sid: string) {
    void this.reporting
      .sessionUnavailable(id, sid)
      .catch((error) => console.error("[projects] review release", error));
  }

  editReview(id: string, sid: string, args: ReviewEdit) {
    this.requireActive(id);
    const check = this.captureWriter(id);
    return this.reporting.editReview(id, sid, args.assignmentId, args.reportId, () => {
      check();
      return this.dispatch.resolveReviewBinding(id, sid, args);
    });
  }

  report(id: string, reportId: string) {
    const { report, text } = this.dispatch.context.resolve(id, reportId, "owner");
    return { workerId: report.workerWsId, workerName: report.workerName, text };
  }

  showAwaiting(w: Workspace, live = false): void {
    this.reporting.showAwaiting(w, live);
  }

  showAllAwaiting(): void {
    this.reporting.showAllAwaiting();
  }

  reviewView(w: Workspace) {
    return this.reporting.reviewView(w);
  }

  attentionState(w: Workspace) {
    return this.reporting.attentionState(w);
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

  checkAssignmentEvidence(wsId: string, input: import("../workspace/types").Message) {
    const w = this.host.workspace(wsId);
    const a = input.assignment;
    const link = w?.projectLink;
    if (
      !a ||
      !w ||
      w.aside ||
      link?.role !== "worker" ||
      link.unreported ||
      a.stopped ||
      input.from?.role !== "lead" ||
      input.from.workspaceId !== this.leadOf(link.projectId)?.id
    )
      throw new Error("Assignment unavailable");
    for (const ref of [a.inspectReportId, a.evidenceReportId, a.reviewedReportId])
      if (ref) this.dispatch.context.resolve(link.projectId, ref);
  }

  prepareAssignment(wsId: string, agentId: string, input: import("../workspace/types").Message) {
    const w = this.host.workspace(wsId);
    if (
      !w ||
      !w.projectLink ||
      !input.assignment ||
      input.from?.role !== "lead" ||
      input.assignment.assignmentId !== input.id ||
      input.from.workspaceId !== this.leadOf(w.projectLink.projectId)?.id
    )
      throw new Error("Assignment source unavailable");
    return this.dispatch.context.prompt(w, agentId, input.assignment, input.content);
  }

  assignmentSettled(wsId: string): void {
    const worker = this.host.workspace(wsId);
    const id = worker?.projectLink?.projectId;
    if (!id || !worker) return;
    void this.commitLock
      .run(id, () => {
        const project = this.store.get(id);
        if (project?.status === "active" && this.leadOnline(project)) {
          this.reporting.reconcileWork(id, worker.id);
          this.reporting.refreshReviews(id);
          const hasHeldForWorker = this.reporting
            .journal(id)
            .list()
            .some(
              (r) =>
                r.leadDelivery.state === "held_for_review" &&
                r.reviewRoute?.role === "author" &&
                r.reviewRoute.binding.sessionId === worker.id,
            );
          if (hasHeldForWorker) {
            queueMicrotask(() => {
              if (this.store.get(id)?.status === "active")
                void this.reporting
                  .drainInbox(id)
                  .catch((error) => console.error("[projects] review reconcile", error));
            });
          }
        }
      })
      .catch((error) => console.error("[projects] assignment settlement", error));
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

  private captureWriter(id: string, sid?: string) {
    const worker = sid === undefined ? undefined : this.host.workspace(sid);
    const link = worker?.projectLink;
    const lead = this.leadOf(id);
    return () => {
      const project = this.requireActive(id);
      if (!lead || lead !== this.leadOf(id) || !this.leadOnline(project))
        throw new Error("Project lead is offline; its board and notes are read-only");
      if (
        sid !== undefined &&
        (!worker ||
          worker !== this.host.workspace(sid) ||
          !link ||
          worker.projectLink !== link ||
          link.role !== "worker" ||
          link.projectId !== id ||
          link.unreported)
      )
        throw new Error("This session no longer reports to this project");
    };
  }

  private changed(id: string): void {
    const project = this.store.get(id);
    if (!project) return;
    this.reporting.refreshReviews(id);
    this.host.broadcast({
      type: "project_updated",
      project: this.projectInfo(project),
    });
  }

  private projectInfo(project: Project): ProjectInfo {
    return {
      ...project,
      workRevision: this.reporting.workRevision(project.id),
      objectives: this.board.board(project.id).list(),
    };
  }

  private requireActive(id: string): Project {
    const project = this.store.require(id);
    if (project.status === "sealed") throw new Error(`Project "${project.name}" is sealed`);
    return project;
  }

  private leadOnline(project: Project): boolean {
    return !!projectLead(this.host, project) && this.host.isLeadOnline?.(project) !== false;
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

  private boardReadProject(
    caller: PanelCaller,
    project?: string,
    restrictToProject?: boolean,
  ): string {
    const projectId = typeof caller === "string" ? caller : undefined;
    const target = this.store.resolveProject(projectId, project);
    if (restrictToProject && target.id !== projectId)
      throw new Error("Aside board and issue tools are restricted to the current project");
    return target.id;
  }

  private panelApi(worker?: Workspace, agentId?: string): PanelApi {
    const boardMutation =
      <A extends unknown[], T>(mutate: (id: string, ...args: A) => T | Promise<T>) =>
      (id: string, ...args: A): Promise<T> => {
        const check = this.captureWriter(id, worker?.id);
        return this.commitLock.run(id, () => {
          if (worker && worker !== this.host.workspace(worker.id))
            throw new Error("This session no longer reports to this project");
          check();
          return mutate(id, ...args);
        });
      };
    return {
      ...projectQueries({
        reviewView: (w) => this.reviewView(w),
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
      editReview: (id, sid, args) => this.editReview(id, sid, args),
      startSession: boardMutation((id, args, callId) => {
        const result = this.dispatch.startSession(id, args, callId);
        this.reporting.refreshReviews(id);
        return result;
      }),
      manageWork: boardMutation((id, sid, args, callId) => {
        const result = this.dispatch.manageWork(id, sid, args, callId);
        this.reporting.refreshReviews(id);
        return result;
      }),
      messageSession: (pid, sid, text) => this.dispatch.messageSession(pid, sid, text),
      stopSession: (pid, sid) => this.dispatch.stopSession(pid, sid),
      archiveSession: (pid, sid) => this.dispatch.archiveSession(pid, sid),
      listObjectives: (id, filter, project, restrictToProject) =>
        this.board.listObjectives(this.boardReadProject(id, project, restrictToProject), filter),
      readObjective: (id, objectiveId, project, restrictToProject) =>
        this.board.readObjective(
          this.boardReadProject(id, project, restrictToProject),
          objectiveId,
        ),
      readReport: (wsId, reportId, offset) => {
        if (!worker || wsId !== worker.id) throw new Error("Report access unavailable");
        return this.dispatch.context.page(worker, reportId, offset);
      },
      currentTask: (wsId, oid) => this.board.currentTask(wsId, oid),
      writeObjective: boardMutation((id, patch, sid) => this.board.writeObjective(id, patch, sid)),
      addItems: boardMutation((id, oid, tasks, decisions) =>
        this.board.addItems(id, oid, tasks, decisions),
      ),
      updateItem: boardMutation((id, oid, itemId, patch, sid) =>
        this.board.updateItem(id, oid, itemId, patch, sid),
      ),
      deleteObjective: boardMutation((id, oid) => this.board.deleteObjective(id, oid)),
      listIssues: (id, filter, project, restrictToProject) =>
        this.board.listIssues(this.boardReadProject(id, project, restrictToProject), filter),
      readIssue: (id, target, project, restrictToProject) =>
        this.board.readIssue(this.boardReadProject(id, project, restrictToProject), target),
      writeIssues: boardMutation((pid, patches, sid) => this.board.writeIssues(pid, patches, sid)),
      writeIssueGroup: boardMutation((id, patch) => this.board.writeIssueGroup(id, patch)),
      closeIssues: boardMutation((id, ids, fixedBy) => this.board.closeIssues(id, ids, fixedBy)),
      messageProject: (pid, tid, text) => this.dispatch.messageProject(pid, tid, text),
      listNotes: (id) => listNotes(this.notesDir(id)),
      readNote: (id, slug) => readNote(this.notesDir(id), slug),
      writeNote: boardMutation((id, slug, content, expected) =>
        writeNote(this.notesDir(id), slug, content, expected),
      ),
      workerReport: (wsId, text, final, finish, callId) =>
        this.reporting.workerReport(wsId, text, final, finish, callId, agentId),
      checkReporting: (wsId) => this.reporting.checkReporting(this.host.workspace(wsId)),
    };
  }
}

function resolveScheduleAgentId(
  workspace: Workspace,
  requested: string | undefined,
  callerAgentId: string | undefined,
): string | undefined {
  if (requested === undefined) {
    return callerAgentId !== undefined && workspace.agents.has(callerAgentId)
      ? callerAgentId
      : undefined;
  }
  const target = requested.trim();
  if (workspace.agents.has(target)) return target;
  const matches = [...workspace.agents.values()].filter((entry) => entry.info.name === target);
  if (matches.length === 0) throw new Error(`Schedule target agent not found: ${target}`);
  if (matches.length > 1) {
    const ids = matches.map((entry) => entry.info.id).join(", ");
    throw new Error(
      `Multiple agents named "${target}" in this session; specify an agent ID instead (${ids})`,
    );
  }
  return matches[0].info.id;
}
