import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { stripInterruptedReplyMarker } from "../../../shared/aside";
import { gitReviewSnapshot, reviewCandidate, type GitReviewSnapshotResult } from "../repo/git";
import type {
  Assignment,
  Message,
  MessageOrigin,
  ReviewBinding,
  WorkspaceInfo,
} from "../workspace/types";
import { isLeadReviewInput, type Workspace } from "../workspace/workspace";
import type { ProjectBoard } from "./board";
import type { ProjectCommitLock } from "./commit-lock";
import type { ProjectHost } from "./host";
import type { LeadRecovery } from "./lead-recovery";
import { LIMITS, checkLength, type Stamp } from "./objectives";
import {
  ReportJournalStore,
  buildReportEnvelope,
  reportLeadMessageId,
  type FrozenReportPlan,
  type ReportJournalEntry,
  type ReportLeadDelivery,
  type ReviewRouteMeta,
} from "./report-journal";
import {
  applyWorkAction,
  describeWork,
  isInspection,
  outstandingAssignments,
  resolveFinish,
  reviewableReports,
} from "./work";
import { oneLine, projectLead, projectMembers } from "./session-view";
import type { Project, ProjectStore } from "./store";
import type { FinishPatch } from "./domain";

// A worker has had nothing to run for this long before the lead is told it
// went idle without reporting: a finished background task starts the turn
// that reads its output a second or two after the task is gone.
export const SETTLE_MS = 15_000;

export interface ProjectReportingDeps {
  store: ProjectStore;
  onWorkChanged(id: string): void;
  commitLock: ProjectCommitLock;
  board: ProjectBoard;
  startSpacingMs: number;
  host: ProjectHost;
  recovery: () => LeadRecovery;
  requireActive(id: string): Project;
  leadOnline(project: Project): boolean;
  stamp(projectId: string, sessionId?: string): Promise<Stamp>;
  takeStartSlot(earliest?: number): number;
  later(
    projectId: string,
    ms: number,
    fn: () => void,
    label?: string,
  ): ReturnType<typeof setTimeout> | undefined;
  cancelTimer(timer: ReturnType<typeof setTimeout>): void;
  assertDispatchAllowed(): void;
  deliver(
    target: Workspace,
    text: string,
    from: MessageOrigin,
    prompt: string,
  ): "sent" | "queued" | "steered";
  dispatchProxyInspect?(projectId: string, authorReport: ReportJournalEntry): { inputId: string };
  dispatchProxyRework?(
    projectId: string,
    authorReport: ReportJournalEntry,
    evidenceReport: ReportJournalEntry,
  ): void;
  applyProxyAccept?(
    projectId: string,
    authorReport: ReportJournalEntry,
    evidenceReport: ReportJournalEntry,
  ): "applied" | "pending" | "skipped";
}

export type WorkerReviewView = Pick<
  WorkspaceInfo,
  "pendingLeadReview" | "reviewStatus" | "reviewAssignments" | "pendingReviewItems"
>;

export class ProjectReporting {
  private readonly reviewViews = new Map<string, WorkerReviewView>();
  private readonly journals = new Map<string, ReportJournalStore>();
  private readonly deferredInboxes = new Set<string>();
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly carrying = new Set<string>();
  private draining = 0;
  private closed = false;

  constructor(private readonly deps: ProjectReportingDeps) {}

  get drainingCount(): number {
    return this.draining;
  }

  close(): void {
    this.closed = true;
    this.settling.clear();
  }

  clearProjectMembers(members: Workspace[]): void {
    for (const w of members) {
      this.settling.delete(w.id);
      this.carrying.delete(w.id);
      if (this.forgetReviews(w)) this.deps.host.workspaceChanged(w);
    }
  }

  resumeDispatch(): void {
    for (const id of this.deferredInboxes) {
      this.deferredInboxes.delete(id);
      if (this.deps.store.get(id))
        void this.drainInbox(id).catch((error) =>
          console.error("[projects] inbox resume failed", error),
        );
    }
  }

  journal(id: string): ReportJournalStore {
    let journal = this.journals.get(id);
    if (!journal) {
      journal = new ReportJournalStore({
        onWorkChanged: () => {
          if (!this.closed && this.deps.store.get(id)) this.deps.onWorkChanged(id);
        },
      });
      journal.load(this.deps.store.projectDir(id));
      journal.compact();
      this.journals.set(id, journal);
    }
    return journal;
  }

  workRevision(id: string) {
    return this.journals.get(id)?.revision ?? 0;
  }

  private leadOf(id: string): Workspace | undefined {
    return projectLead(this.deps.host, this.deps.store.get(id));
  }

  private workers(id: string): Workspace[] {
    return projectMembers(this.deps.host.workspaces(), id).filter(
      (w) => w.projectLink?.role === "worker",
    );
  }

  checkReporting(w: Workspace | undefined): void {
    if (w?.projectLink?.unreported) {
      throw new Error(
        "This session does not report to the lead: the user switched that off. Tell the user here instead.",
      );
    }
  }

  // A worker's turn ended or its agent went idle: the check waits until it
  // has stayed so for SETTLE_MS.
  workerIdle(w: Workspace): void {
    if (
      w.projectLink?.role !== "worker" ||
      this.deps.store.get(w.projectLink.projectId)?.status !== "active"
    )
      return;
    this.showAwaiting(w);
    const lead = this.leadOf(w.projectLink.projectId);
    if (lead) this.deps.host.onWorkersSettling?.(lead);
    this.settleAfter(w, SETTLE_MS);
  }

  reviewView(w: Workspace): WorkerReviewView {
    return this.reviewViews.get(w.id) ?? {};
  }

  forgetReviews(w: Workspace): boolean {
    return this.reviewViews.delete(w.id);
  }

  // Verdict eligibility also covers issue-only reports. Refresh on board
  // and journal changes, outside the high-frequency workspace snapshot path.
  refreshReviews(id: string) {
    const journal = this.journals.get(id);
    if (!journal) return;
    const project = this.deps.store.get(id);
    const lead =
      project?.status === "active" && !project.archivedAt
        ? projectLead(this.deps.host, project)
        : undefined;
    const reviewable = lead ? reviewableReports(this.deps.board, id, journal) : [];
    const held = lead ? journal.list().filter(isHeldAuthorReport) : [];
    for (const w of this.workers(id)) {
      if (!lead || w.projectLink?.unreported || w.aside || w.isArchived) {
        if (this.forgetReviews(w)) this.deps.host.workspaceChanged(w);
        continue;
      }
      const pending = reviewable
        .filter((r) => r.workerId === w.id)
        .map(({ reportId, taskIds, issueIds }) => ({ reportId, taskIds, issueIds }));
      const assignments: NonNullable<WorkspaceInfo["reviewAssignments"]> = [];
      const add = (a: Assignment, review?: ReviewBinding, round?: number, reportId?: string) => {
        const row = w.findMessage(a.assignmentId);
        assignments.push({
          assignmentId: a.assignmentId,
          title: describeWork(a) || oneLine(row?.content ?? w.name, 100),
          queued: !reportId && row?.status !== "done",
          reportId,
          round,
          review: review && {
            sessionId: review.sessionId,
            mode: review.mode,
            maxRounds: review.maxRounds,
          },
        });
      };
      for (const r of held)
        if (r.workerWsId === w.id && r.assignment)
          add(r.assignment, r.reviewRoute.binding, r.reviewRoute.round, r.reportId);
      for (const a of outstandingAssignments(w, lead.id, journal, true))
        add(a, a.review, a.reviewRound);
      const active = assignments.find((a) => a.review);
      const binding = active?.review;
      const reviewStatus: WorkspaceInfo["reviewStatus"] = binding
        ? {
            state: "active",
            round: active?.round ?? 0,
            maxRounds: binding.maxRounds,
            mode: binding.mode,
            reviewerName: this.deps.host.workspace(binding.sessionId)?.name ?? binding.sessionId,
          }
        : undefined;
      const next: WorkerReviewView = {
        ...(pending.length && { pendingLeadReview: true, pendingReviewItems: pending }),
        ...(assignments.length && { reviewAssignments: assignments }),
        ...(reviewStatus && { reviewStatus }),
      };
      if (isDeepStrictEqual(this.reviewView(w), next)) continue;
      if (pending.length || assignments.length) this.reviewViews.set(w.id, next);
      else this.forgetReviews(w);
      this.deps.host.workspaceChanged(w);
    }
  }

  // A dialog can change the question flag without changing overall waiting.
  showAwaiting(w: Workspace, refresh = false): void {
    const next = this.attentionState(w);
    const prev = w.projectedAttention;
    if (
      !refresh &&
      next.pendingDecision === prev.pendingDecision &&
      next.needsReview === prev.needsReview &&
      next.needsReviewId === prev.needsReviewId
    )
      return;
    if (
      !prev.pendingDecision &&
      (next.pendingDecision || (next.needsReview && !prev.needsReview && w.unseen === 0))
    )
      w.unseen++;
    w.projectedAttention = {
      pendingDecision: next.pendingDecision,
      needsReview: next.needsReview,
      ...(next.needsReviewId && { needsReviewId: next.needsReviewId }),
    };
    this.deps.host.persistWorkspace(w);
    this.deps.host.workspaceChanged(w);
  }

  // Before a client that connects gets the list: the others are told first
  // what changed unseen (a stop, an archive), so all hold the same.
  showAllAwaiting(): void {
    for (const w of this.deps.host.workspaces()) this.showAwaiting(w);
  }

  attentionState(w: Workspace) {
    const link = w.projectLink;
    const needsReviewId =
      !!link && !this.deps.store.get(link.projectId)?.archivedAt
        ? workerReviewInputId(w)
        : undefined;
    return {
      pendingDecision: w.hasPendingDialogs,
      needsReview: needsReviewId !== undefined,
      ...(needsReviewId && { needsReviewId }),
    };
  }

  awaitsUser(w: Workspace): boolean {
    const { pendingDecision, needsReview } = this.attentionState(w);
    return pendingDecision || needsReview;
  }

  // After a restart: workers that still owe their lead a word (a turn the
  // restart cut off, a notice that was still waiting) are checked again,
  // spaced out like starts so the leads do not all wake at once.
  recheckWorkers(): void {
    let delay = SETTLE_MS;
    for (const w of this.deps.host.workspaces()) {
      const link = w.projectLink;
      if (link?.role !== "worker" || link.unreported || w.isArchived) continue;
      const lead = this.leadOf(link.projectId);
      const messages = w.getMessages();
      const owed = w
        .lastDelivered()
        .some((d) => fromLead(asked(messages, d.input), lead) && !d.answered);
      if (!owed && !w.pendingTurnFailures().length && !supersededSilentReviews(w).length) continue;
      this.settleAfter(w, delay);
      delay += this.deps.startSpacingMs;
    }
  }

  private settleAfter(w: Workspace, ms: number): void {
    const pending = this.settling.get(w.id);
    if (pending) this.deps.cancelTimer(pending);
    const secs = Math.round(ms / 1000);
    const label = `${secs}s worker settle check (waiting to confirm worker report): "${oneLine(w.name, 80) || w.id}"`;
    const t = this.deps.later(
      w.projectLink!.projectId,
      ms,
      () => {
        this.settling.delete(w.id);
        void this.tellIfSilent(w.id).catch((error) => console.error("[projects]", error));
        this.showAwaiting(w);
      },
      label,
    );
    if (t) this.settling.set(w.id, t);
  }

  // A worker that went quiet may owe a report even if another lead input
  // has already replaced the failed turn's input in lastDelivered().
  private async tellIfSilent(workspaceId: string): Promise<void> {
    const w = this.deps.host.workspace(workspaceId);
    const link = w?.projectLink;
    if (!w || link?.role !== "worker" || link.unreported || w.isArchived) return;
    if (!w.messagesLoaded || !w.isQuiet) return;
    const id = link.projectId;
    const stillQuiet = () =>
      !this.closed &&
      this.deps.host.workspace(workspaceId) === w &&
      w.projectLink === link &&
      !w.isArchived &&
      w.messagesLoaded &&
      w.isQuiet;
    if (w.pendingTurnFailures().length) {
      const shouldDrain = await this.deps.commitLock.run(id, () => {
        const project = this.deps.store.get(id);
        if (
          !stillQuiet() ||
          project?.status !== "active" ||
          project.archivedAt ||
          !project.leadWorkspaceId
        )
          return false;
        const messages = w.getMessages();
        const superseded = new Set(
          w
            .lastDelivered()
            .filter(({ since, stopped, answered }) => since || stopped === "user" || answered)
            .map(({ input }) => input.id),
        );
        let committed = false;
        for (const { inputId, replyId } of w.pendingTurnFailures()) {
          const got = w.findMessage(inputId);
          const reply = w.findMessage(replyId);
          const input = got && (got.from?.role === "panel" ? asked(messages, got) : got);
          if (
            !superseded.has(inputId) &&
            input?.from?.role === "lead" &&
            input.from.workspaceId === project.leadWorkspaceId &&
            reply?.status === "error"
          ) {
            this.journal(id).append({
              reportId: randomUUID(),
              callId: `turn-failure:${w.id}:${replyId}`,
              kind: "failure",
              workerWsId: w.id,
              workerName: w.name,
              payload: { text: failedTurnNotice(input, reply) },
              frozenPlan: null,
              boardState: "not_applicable",
              leadDelivery: { state: "pending" },
              createdAt: reply.timestamp,
            });
            w.markAnswered(inputId);
            committed = true;
            if (input.assignment?.reviewRoute) {
              this.releaseFailedCommission(id, input, "reviewer_failed");
            }
          }
          w.clearTurnFailure(replyId);
        }
        this.deps.host.saveWorkspaceNow(w);
        return committed && this.deps.leadOnline(project);
      });
      if (shouldDrain) await this.drainInbox(id);
    }

    const lead = this.leadOf(id);
    if (
      !stillQuiet() ||
      this.deps.store.get(id)?.status !== "active" ||
      this.deps.store.get(id)?.archivedAt ||
      !lead ||
      lead.isArchived
    )
      return;
    const messages = w.getMessages();
    const task = taskOf(messages);
    const silent = supersededSilentReviews(w);
    if (silent.length) {
      const released = await this.deps.commitLock.run(id, () => {
        if (!stillQuiet()) return false;
        let changed = false;
        for (const input of silent) {
          if (fromLead(input, lead) && this.releaseFailedCommission(id, input, "reviewer_silent"))
            changed = true;
        }
        return changed;
      });
      if (released) await this.drainInbox(id);
      if (!stillQuiet()) return;
    }
    for (const { input: got, replies, stopped, answered, since } of w.lastDelivered()) {
      const input = asked(messages, got);
      if (!fromLead(input, lead) || answered) continue;
      if (
        since ||
        stopped === "user" ||
        (input.id === task?.id && !stopped) ||
        (replies.at(-1)?.status === "error" && !stopped)
      ) {
        w.markAnswered(got.id);
        this.deps.host.persistWorkspace(w);
        continue;
      }
      // Carried on once already: someone has to look at what keeps cutting it.
      if (stopped === "restart" && got.from?.role !== "panel") {
        this.carryOn(w, got);
        continue;
      }
      const text = replies.map(replyText).filter(Boolean).pop();
      const how =
        stopped === "restart"
          ? "a server restart cut it off again after it carried on"
          : "its turn ended";
      const body = silentTurnNotice(input, how, text);
      this.deps.deliver(
        lead,
        body,
        { workspaceId: w.id, name: w.name, role: "panel" },
        `${silentNoticeHeader(w.name, w.id)}\n\n${body}`,
      );
      w.markAnswered(got.id);
      this.deps.host.persistWorkspace(w);
      if (input.assignment?.reviewRoute) {
        if (
          await this.deps.commitLock.run(id, () =>
            this.releaseFailedCommission(id, input, "reviewer_silent"),
          )
        )
          await this.drainInbox(id);
      }
    }
  }

  // A turn on what the lead sent that a server restart cut off goes on
  // without the lead, in a start slot of its own; what comes of it counts as
  // the answer to that. Not if the user wrote to the worker meanwhile.
  private carryOn(w: Workspace, cut: { id: string }): void {
    if (this.carrying.has(w.id)) return;
    const delay = this.deps.takeStartSlot();
    if (delay === 0) return this.carryOnNow(w, cut);
    this.carrying.add(w.id);
    const t = this.deps.later(
      w.projectLink!.projectId,
      delay,
      () => {
        this.carrying.delete(w.id);
        this.carryOnNow(w, cut);
      },
      `Post-restart resume delay: "${oneLine(w.name, 80) || w.id}"`,
    );
    if (!t) this.carrying.delete(w.id);
  }

  private carryOnNow(w: Workspace, cut: { id: string }): void {
    this.deps.assertDispatchAllowed();
    if (this.deps.host.workspace(w.id) !== w || w.isArchived || !w.isQuiet) return;
    const d = w.lastDelivered().find((x) => x.input.id === cut.id);
    if (!d || d.since || d.answered) return;
    w.markAnswered(cut.id);
    const text = "A server restart cut your turn off. Carry on where you left off.";
    this.deps.deliver(
      w,
      text,
      { workspaceId: w.id, name: w.name, role: "panel" },
      `[From the panel] ${text}`,
    );
  }

  markAnswered(w: Workspace, preserveCommissions = false): void {
    // Lead Stop and loss of reporting rights retire delivered work, including
    // assignments followed by supplemental messages. Keep queued user input.
    for (const m of w.messages) {
      if (
        m.assignment &&
        !m.assignment.stopped &&
        m.status === "done" &&
        !(preserveCommissions && m.assignment.reviewRoute)
      ) {
        m.assignment.stopped = true;
        w.touch([m.id]);
      }
    }
    for (const id of leadInputIds(w)) w.markAnswered(id);
    this.deps.host.persistWorkspace(w);
  }

  // What the lead said that has not run yet (a task still waiting for its
  // start slot, follow-ups queued behind a turn or steered into it unread),
  // and the panel's word to carry on.
  dropQueuedFromLead(w: Workspace, evenSteered = true, preserveCommissions = false): void {
    const queued = w.messages.filter(
      (m) =>
        m.status === "queued" &&
        isLeadInput(m) &&
        !(preserveCommissions && m.assignment?.reviewRoute),
    );
    for (const m of queued) {
      if (w.cancelQueued(m.id, evenSteered ? true : "unclaimed")) {
        this.deps.host.broadcast({
          type: "message_removed",
          workspaceId: w.id,
          messageId: m.id,
          queued: w.hasQueuedInput,
        });
      }
    }
  }

  private removeCommission(route: ReviewRouteMeta) {
    const reviewer = this.deps.host.workspace(route.binding.sessionId);
    if (!reviewer || !route.inspectInputId) return;
    if (reviewer.cancelQueued(route.inspectInputId, "unclaimed")) {
      this.deps.host.broadcast({
        type: "message_removed",
        workspaceId: reviewer.id,
        messageId: route.inspectInputId,
        queued: reviewer.hasQueuedInput,
      });
    }
  }

  private releaseFailedCommission(id: string, input: Message, reason: string) {
    const target = input.assignment?.reviewRoute;
    const report = target && this.journal(id).getByReportId(target.reportId);
    if (!isHeldAuthorReport(report) || report.reviewRoute.inspectInputId !== input.id) return false;
    this.releaseReview(id, report, reason);
    return true;
  }

  private releaseReview(id: string, entry: HeldAuthorReport, reason: string) {
    const route = entry.reviewRoute;
    // Persist the transition before removing the old input. A crash can
    // leave stale work on the reviewer but cannot strand the author.
    this.journal(id).releaseHeldReport(entry.reportId, {
      cancelledReason: reason,
      leadDigest: `Review ended at round ${route.round}/${route.binding.maxRounds} (${reason}). Returned to Lead review.`,
    });
    this.removeCommission(route);
  }

  // Only loss of the session affects every binding naming it. A failed
  // turn, user Stop or an ordinary message says nothing about other work.
  sessionUnavailableLocked(id: string, sessionId: string) {
    for (const member of this.workers(id)) {
      if (!member.messagesLoaded && !this.deps.host.loadWorkspace(member)) continue;
      let touched = false;
      for (const m of member.messages) {
        if (!m.assignment?.review || m.assignment.stopped || m.workerInput?.finished) continue;
        if (member.id !== sessionId && m.assignment.review.sessionId !== sessionId) continue;
        delete m.assignment.review;
        member.touch([m.id]);
        touched = true;
      }
      if (touched) this.deps.host.persistWorkspace(member);
    }
    for (const entry of this.journal(id).list()) {
      if (
        isHeldAuthorReport(entry) &&
        (entry.workerWsId === sessionId || entry.reviewRoute.binding.sessionId === sessionId)
      )
        this.releaseReview(id, entry, "session_unavailable");
    }
    this.refreshReviews(id);
  }

  async sessionUnavailable(id: string, sessionId: string) {
    await this.deps.commitLock.run(id, () => {
      if (this.deps.store.get(id)?.status === "active")
        this.sessionUnavailableLocked(id, sessionId);
    });
    if (this.deps.store.get(id)?.status === "active") await this.drainInbox(id);
  }

  async editReview(
    id: string,
    sid: string,
    assignmentId: string,
    reportId: string | undefined,
    resolve: () => ReviewBinding | undefined,
  ) {
    const binding = resolve();
    const journal = this.journal(id);
    const before = reportId ? journal.getByReportId(reportId) : undefined;
    let git = before?.reviewRoute?.git;
    if (binding?.mode === "code_blind" && isHeldAuthorReport(before) && !git) {
      const candidate = before.reviewRoute.candidate;
      if (!candidate) throw new Error("Submitted Git candidate unavailable for Code Blind");
      const snapshot = await gitReviewSnapshot(candidate, undefined, before.assignment?.startSha);
      if (!snapshot.ok) throw new Error(snapshot.error);
      git = snapshot;
    }
    await this.deps.commitLock.run(id, () => {
      this.deps.assertDispatchAllowed();
      this.deps.requireActive(id);
      resolve();
      const worker = this.deps.host.workspace(sid);
      const lead = this.leadOf(id);
      if (
        !worker ||
        worker.aside ||
        worker.projectLink?.projectId !== id ||
        worker.projectLink.role !== "worker" ||
        worker.projectLink.unreported ||
        worker.isArchived ||
        !lead ||
        !this.deps.host.loadWorkspace(worker)
      )
        throw new Error("Worker unavailable");
      const input = worker.findMessage(assignmentId);
      if (!input?.assignment || isInspection(input.assignment, journal))
        throw new Error("Select an implementation assignment");
      if (reportId !== undefined) {
        const entry = journal.getByReportId(reportId);
        if (
          !isHeldAuthorReport(entry) ||
          entry.workerWsId !== sid ||
          entry.assignment?.assignmentId !== assignmentId ||
          entry.reviewRoute !== before?.reviewRoute
        )
          throw new Error("Review changed or closed");
        if (
          journal
            .list()
            .some(
              (r) =>
                r.reviewRoute?.targetReportId === reportId &&
                r.leadDelivery.state === "held_for_review",
            )
        )
          throw new Error("Verdict settlement pending");
        const route = entry.reviewRoute;
        if (binding) {
          if (binding.maxRounds < route.round)
            throw new Error("max_rounds is below the current round");
          if (
            route.binding.sessionId === binding.sessionId &&
            route.binding.mode === binding.mode &&
            route.binding.maxRounds === binding.maxRounds
          )
            return;
          journal.updateReviewRoute(reportId, {
            binding,
            inspectInputId: undefined,
            commissionId: randomUUID(),
            git: binding.mode === "code_blind" ? git : undefined,
          });
          this.removeCommission(route);
        } else this.releaseReview(id, entry, "released");
      } else {
        const assignment = input.assignment;
        if (
          !outstandingAssignments(worker, lead.id, journal, true).some(
            (a) => a.assignmentId === assignmentId,
          )
        )
          throw new Error("Assignment closed or submitted. Select a held report_id.");
        if (binding?.mode === "code_blind" && !assignment.startSha && !assignment.review?.baseSha)
          throw new Error("Original Git range unavailable at assignment start");
        if (binding && binding.maxRounds <= (assignment.reviewRound ?? 0))
          throw new Error("max_rounds must include the next round");
        const previous = assignment.review;
        assignment.startSha ??= previous?.baseSha;
        assignment.review = binding;
        worker.touch([input.id]);
        try {
          this.deps.host.saveWorkspaceNow(worker);
        } catch (error) {
          assignment.review = previous;
          worker.touch([input.id]);
          throw error;
        }
      }
      this.refreshReviews(id);
    });
    if (reportId) {
      await this.drainInbox(id);
      if (binding && !isHeldAuthorReport(journal.getByReportId(reportId)))
        return "Review was not routed. Report released to Lead.";
    }
    return binding
      ? `Review bound to ${binding.sessionId} (${binding.mode}, max ${binding.maxRounds} rounds).`
      : "Review released.";
  }

  mirrorReportDelivery(
    workspace: Workspace,
    reportId: string,
    state: ReportLeadDelivery["state"],
    meta?: Omit<ReportLeadDelivery, "state">,
  ): void {
    const id = workspace.projectLink?.projectId;
    if (!id) return;
    if (this.deps.recovery().receipt(workspace, reportId, state, meta?.errorMessage)) return;
    const row =
      state === "enqueued" ? workspace.findMessage(reportLeadMessageId(reportId)) : undefined;
    this.journal(id).updateLeadDelivery(reportId, { ...meta, state }, row);
  }

  async workerReport(
    workspaceId: string,
    text: string,
    final: boolean,
    finish: FinishPatch = {},
    callId: string = randomUUID(),
    agentId?: string,
  ): Promise<string> {
    const w = this.deps.host.workspace(workspaceId);
    const id = w?.projectLink?.role === "worker" ? w.projectLink.projectId : undefined;
    if (!w || !id) throw new Error("This session has no project lead");
    const link = w.projectLink;
    const lead = this.leadOf(id);
    const owner = this.deps.requireActive(id).lead;
    // Freeze the input boundary before gitHead or a queued writer can yield
    // to a later user turn. Retries reuse the journal's original selection.
    const actor = agentId ?? w.resolveAgent()?.info.id;
    const inputs = final
      ? w.messages
          .filter((m) => m.workerInput && m.status === "done")
          .sort((a, b) => a.workerInput!.order - b.workerInput!.order)
      : [];
    const current = [...inputs].reverse().find((m) => m.workerInput?.agentId === actor);
    const receivedAt = Date.now();
    const stamp = final && finish.context ? await this.deps.stamp(id, w.id) : undefined;
    // Capture outside the project lock. Recheck assignment identity when
    // committing so a concurrent edit cannot attach another job's range.
    let gitSnapshot: GitReviewSnapshotResult | undefined;
    let candidate: ReviewRouteMeta["candidate"];
    let capturedId: string | undefined;
    if (final && owner) {
      const journal = this.journal(id);
      const matches = outstandingAssignments(w, owner.workspaceId, journal).filter(
        (a) =>
          a.review &&
          (finish.assignmentId === undefined || finish.assignmentId === a.assignmentId) &&
          (finish.objectiveId === undefined || finish.objectiveId === a.objectiveId) &&
          finish.taskIds?.every((t) => a.taskIds.includes(t)) !== false &&
          finish.issueIds?.every((t) => a.issueIds.includes(t)) !== false,
      );
      if (matches.length === 1) {
        const [a] = matches;
        capturedId = a.assignmentId;
        candidate = await reviewCandidate(w.cwd);
        if (a.review?.mode === "code_blind") {
          const prev = reviewChain(journal, a).at(-1)?.reviewRoute?.git;
          gitSnapshot = await gitReviewSnapshot(
            candidate,
            prev?.headSha,
            prev?.baseSha ?? a.startSha ?? a.review.baseSha,
          );
        }
      }
    }
    const {
      ack,
      online,
      reportId: committedReportId,
    } = await this.deps.commitLock.run(id, () => {
      const project = this.deps.requireActive(id);
      this.checkReporting(w);
      if (
        this.deps.host.workspace(workspaceId) !== w ||
        w.projectLink !== link ||
        link?.role !== "worker" ||
        link.projectId !== id ||
        !owner ||
        project.lead?.workspaceId !== owner.workspaceId ||
        project.lead.hostId !== owner.hostId ||
        this.leadOf(id) !== lead
      )
        throw new Error("This session no longer reports to this project");
      const journal = this.journal(id);
      const online = this.deps.leadOnline(project);
      const waiting = online && !this.leadOf(id)?.resolveAgent();
      const saved = waiting
        ? "Report saved and awaiting a Lead agent."
        : "Report saved for the offline lead.";
      const sent = final ? "Reported to the lead." : "Sent to the lead.";
      const duplicate = journal.findByCallId(callId);
      if (duplicate) {
        if (duplicate.workerWsId !== w.id || duplicate.kind !== (final ? "final" : "progress"))
          throw new Error("Call ID already used for another report");
        const pending = duplicate.leadDelivery.state === "pending" && (!online || waiting);
        return {
          ack: pending ? saved : sent,
          online,
          reportId: duplicate.reportId,
        };
      }
      const reportId = randomUUID();
      const currentScope = current?.workerInput && w.findMessage(current.workerInput.scopeId);
      // Never default a late, unqualified verdict to a different live job.
      const commission = (finish.assignmentId ? w.findMessage(finish.assignmentId) : currentScope)
        ?.assignment;
      if (finish.verdict && commission?.reviewRoute) {
        const target = journal.getByReportId(commission.reviewRoute.reportId);
        if (
          !isHeldAuthorReport(target) ||
          target.reviewRoute.inspectInputId !== commission.assignmentId
        )
          throw new Error("No active commission for this verdict");
      }
      const delivery = final
        ? resolveFinish(
            w,
            owner.workspaceId,
            journal,
            finish,
            inputs.at(-1)?.workerInput?.order ?? 0,
            currentScope?.from?.role === "lead" && !currentScope.assignment,
            currentScope?.id,
          )
        : undefined;
      const assignment = delivery?.assignment;
      if (
        finish.verdict !== undefined &&
        !assignment?.reviewRoute &&
        !assignment?.inspectReportId
      ) {
        throw new Error("verdict is only valid when finishing a review/inspect assignment");
      }
      let reviewRoute: ReportJournalEntry["reviewRoute"];
      let initialDelivery: ReportLeadDelivery["state"] = "pending";
      if (final && assignment?.reviewRoute) {
        if (!finish.verdict) {
          throw new Error(
            'Supply verdict ("pass", "rework", or "escalate") when finishing a routed review',
          );
        }
        const target = journal.getByReportId(assignment.reviewRoute.reportId);
        if (
          !isHeldAuthorReport(target) ||
          target.reviewRoute.inspectInputId !== assignment.assignmentId ||
          target.reviewRoute.binding.sessionId !== w.id
        )
          throw new Error("No active commission for this verdict");
        initialDelivery = "held_for_review";
        reviewRoute = {
          role: "reviewer",
          binding: target.reviewRoute.binding,
          round: assignment.reviewRoute.round,
          targetReportId: target.reportId,
          verdict: finish.verdict,
        };
      } else if (final && assignment?.review) {
        if (capturedId !== assignment.assignmentId)
          throw new Error("Review binding changed during submission. Retry finish_task.");
        if (assignment.review.mode === "code_blind") {
          if (!gitSnapshot) {
            throw new Error(
              "Could not capture Git snapshot for code_blind review; retry finish_task.",
            );
          }
          if (!gitSnapshot.ok) throw new Error(gitSnapshot.error);
        }
        const round = reviewChain(journal, assignment).length + 1;
        initialDelivery = "held_for_review";
        reviewRoute = {
          role: "author",
          binding: assignment.review,
          round,
          candidate,
          ...(assignment.review.mode === "code_blind" &&
            gitSnapshot?.ok && {
              git: {
                cwd: gitSnapshot.cwd,
                baseSha: gitSnapshot.baseSha,
                headSha: gitSnapshot.headSha,
                ...(gitSnapshot.previousHeadSha && {
                  previousHeadSha: gitSnapshot.previousHeadSha,
                }),
                ...(gitSnapshot.rebased && { rebased: true }),
                ...(gitSnapshot.diffStat && { diffStat: gitSnapshot.diffStat }),
                ...(gitSnapshot.diffExcerpt && { diffExcerpt: gitSnapshot.diffExcerpt }),
              },
            }),
        };
      }
      const scope = assignment?.assignmentId ?? current?.workerInput?.scopeId;
      // A direct release can resume an older assignment after a different
      // one was settled. Include that release without annexing another job.
      const resumed =
        assignment &&
        currentScope?.workerInput &&
        !currentScope.from &&
        currentScope.workerInput.order >
          (w.findMessage(assignment.assignmentId)?.workerInput?.order ?? 0);
      const span = inputs.filter(
        (m) =>
          m.workerInput?.scopeId === scope ||
          (resumed && m.workerInput?.scopeId === currentScope.id),
      );
      const corrections = span.filter(
        (m) => !m.from && !m.triggerId && !m.localCommand && !m.aside,
      );
      const userContext =
        corrections.length && (assignment || span[0]?.assignment)
          ? userReferences(w, corrections)
          : undefined;
      let frozenPlan: FrozenReportPlan | null = null;
      let unwritten = "";
      if (final) {
        if (finish.objectiveId !== undefined && !assignment)
          this.deps.board.requireObjective(id, finish.objectiveId);
        let contextWrite: FrozenReportPlan["contextWrite"] = null;
        if (finish.context && !w.projectLink?.isolated) {
          try {
            if (assignment && !assignment.objectiveId)
              throw new Error("assignment has no objective");
            const target = this.deps.board.contextTarget(
              id,
              w.id,
              assignment?.objectiveId ?? finish.objectiveId,
            );
            if (
              (assignment?.objectiveId && assignment.objectiveInstanceId !== target.instanceId) ||
              (assignment?.taskIds.length &&
                !target.tasks.some(
                  (t) =>
                    assignment.taskIds.includes(t.id) &&
                    t.assignmentId === assignment.assignmentId &&
                    t.session === w.id &&
                    t.state === "doing",
                ))
            ) {
              throw new Error("assignment no longer matches the objective");
            }
            if (finish.context !== target.context) {
              checkLength("The context", finish.context, LIMITS.context);
              contextWrite = {
                objectiveId: target.id,
                objectiveInstanceId: target.instanceId,
                expectedPrevUpdatedAt: target.updatedAt,
                context: finish.context,
                stamp: { at: receivedAt, commit: stamp?.commit },
              };
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            unwritten = ` The context was not written: ${reason.replace(/\.$/, "")}.`;
          }
        }
        const covered = span.filter(
          (m) => m.workerInput!.order <= (current?.workerInput?.order ?? 0) || m.id === scope,
        );
        frozenPlan = {
          answeredInputIds: covered.filter(isLeadInput).map((m) => m.id),
          finishedInputIds: covered.map((m) => m.id),
          ...(delivery?.complete === false && { partial: true }),
          contextWrite,
          taskTransitions:
            assignment?.taskIds.map((taskId) => ({
              objectiveId: assignment.objectiveId!,
              taskId,
              expectedSession: w.id,
              assignmentId: assignment.assignmentId,
              reportId,
            })) ?? [],
        };
      }
      journal.append({
        reportId,
        assignment,
        reviewRoute,
        source: final ? { projectId: id, leadWsId: owner.workspaceId } : undefined,
        callId,
        kind: final ? "final" : "progress",
        workerWsId: w.id,
        workerName: w.name,
        userInputIds: userContext ? corrections.map((m) => m.id) : undefined,
        payload: { text, ...finish, ...(unwritten && { context: undefined }), userContext },
        frozenPlan,
        boardWarning: unwritten || undefined,
        boardState: final ? "pending" : "not_applicable",
        leadDelivery: { state: initialDelivery },
        createdAt: receivedAt,
      });
      if (frozenPlan) {
        w.markFinished(frozenPlan.finishedInputIds ?? [], frozenPlan.partial);
        this.showAwaiting(w);
        try {
          this.deps.host.saveWorkspaceNow(w);
        } catch (error) {
          // The journal already owns the submission and can restore these markers.
          console.error(`[projects] ${id}: report recorded, worker save pending`, error);
        }
      }
      return { ack: online && !waiting ? sent : saved, online, reportId };
    });
    if (online)
      await this.drainInbox(id).catch((error) =>
        console.error(`[projects] ${id}: report saved; drain failed`, error),
      );
    const entry = this.journal(id).getByReportId(committedReportId)!;
    const pending =
      online && entry.boardState === "pending"
        ? " Report recorded, board update pending. Correct the board separately, do not resubmit."
        : "";
    const routeAck = reviewRouteAck(entry, this.deps.host);
    return (routeAck ?? ack) + (entry.boardWarning ?? "") + pending;
  }

  private applyFrozenReport(
    id: string,
    workerId: string,
    plan: FrozenReportPlan,
    receivedAt: number,
  ): string[] {
    const worker = this.deps.host.workspace(workerId);
    if (worker) {
      for (const inputId of plan.answeredInputIds) worker.markAnswered(inputId);
      if (plan.finishedInputIds?.length) worker.markFinished(plan.finishedInputIds, plan.partial);
      this.showAwaiting(worker);
      this.deps.host.saveWorkspaceNow(worker);
    }
    return this.deps.board.applyFrozenReportPlan(id, plan, receivedAt);
  }

  // A reply to a progress report or an older final in a batch is not the Lead's wrap-up.
  finalReportState(w: Workspace, ids: string[]): "none" | "busy" | "ready" {
    const id = w.projectLink!.projectId;
    const reports = this.journal(id).list();
    // A direct reply has no report identity, but it must wait for the same inbox.
    if (ids.length) {
      const latest = reports.filter((row) => row.kind === "final").at(-1);
      if (!latest || !ids.includes(latest.leadMessageId)) return "none";
    }
    // A journal append precedes materialization in the workspace queue.
    if (
      reports.some(
        (row) =>
          row.leadDelivery.state === "pending" || row.leadDelivery.state === "held_for_review",
      )
    )
      return "busy";
    return this.workers(id).every(
      (worker) => worker.isArchived || worker.projectLink?.unreported || worker.settledForReply,
    )
      ? "ready"
      : "busy";
  }

  leadAgentsChanged(workspace: Workspace): void {
    const link = workspace.projectLink;
    if (link?.role !== "lead" || !this.deps.store.get(link.projectId)) return;
    void this.drainInbox(link.projectId).catch((error) =>
      console.error(`[projects] ${link.projectId}: report drain failed`, error),
    );
  }

  async drainInbox(id: string, dispatch = true): Promise<void> {
    if (this.deps.host.dispatchAllowed?.() === false) {
      this.deferredInboxes.add(id);
      return;
    }
    this.deferredInboxes.delete(id);
    this.draining++;
    try {
      await this.drainInboxNow(id, dispatch);
    } finally {
      this.draining--;
    }
  }

  reconcileWork(id: string, workerId?: string): void {
    const lead = this.leadOf(id);
    const journal = this.journal(id);
    for (const action of journal.workActions()) {
      if (
        (action.state !== "pending" && action.state !== "waiting") ||
        action.leadWsId !== lead?.id ||
        (workerId && action.workerWsId !== workerId)
      )
        continue;
      const worker = this.deps.host.workspace(action.workerWsId);
      const link = worker?.projectLink;
      if (
        !worker ||
        link?.projectId !== id ||
        link.role !== "worker" ||
        link.unreported ||
        (action.inputId && !this.deps.host.loadWorkspace(worker))
      )
        continue;
      try {
        applyWorkAction(this.deps.board, journal, id, worker, action);
      } catch (error) {
        console.error(`[projects] ${id}: pending work action`, error);
      }
    }
  }

  private reconcileReviewRoutes(id: string): void {
    const journal = this.journal(id);
    // Pass 1: settle reviewer verdict reports before dispatching new inspect rounds.
    for (const entry of journal.list()) {
      const route = entry.reviewRoute;
      if (entry.leadDelivery.state !== "held_for_review" || route?.role !== "reviewer") continue;
      const authorReport = route.targetReportId
        ? journal.getByReportId(route.targetReportId)
        : undefined;
      if (
        !isHeldAuthorReport(authorReport) ||
        entry.assignment?.assignmentId !== authorReport.reviewRoute.inspectInputId ||
        authorReport.reviewRoute.binding.sessionId !== entry.workerWsId
      ) {
        journal.releaseHeldReport(entry.reportId, { leadDigest: CLOSED_REVIEW_DIGEST });
        continue;
      }
      const releaseWithDigest = (outcome: ReviewOutcome, note?: string) => {
        journal.completeReviewRound(entry.reportId, authorReport.reportId, {
          kind: "release",
          accepted: outcome === "pass",
          leadDigest: buildLeadDigest(outcome, journal, authorReport, entry, note),
        });
      };
      const verdict = route.verdict ?? "escalate";
      const {
        round,
        binding: { maxRounds },
      } = authorReport.reviewRoute;
      if (verdict === "pass") {
        try {
          if (!this.deps.applyProxyAccept) throw new Error("Board acceptance unavailable");
          const accepted = this.deps.applyProxyAccept(id, authorReport, entry);
          // A transient board error leaves both reports held for retry on the next drain.
          if (accepted === "pending") continue;
          if (accepted === "skipped") {
            releaseWithDigest(
              "escalate",
              "Review passed, but board auto-accept was skipped (task state changed); inspect and accept manually.",
            );
          } else {
            releaseWithDigest("pass");
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          releaseWithDigest("escalate", `Auto-accept failed: ${msg}`);
        }
      } else if (verdict === "rework" && round < maxRounds) {
        try {
          if (!this.deps.dispatchProxyRework) throw new Error("Proxy rework unavailable");
          this.deps.dispatchProxyRework(id, authorReport, entry);
          journal.completeReviewRound(entry.reportId, authorReport.reportId, { kind: "settle" });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          releaseWithDigest("escalate", `Could not route rework to author: ${msg}`);
        }
      } else {
        releaseWithDigest(verdict === "rework" ? "budget_exhausted" : "escalate");
      }
    }
    // Pass 2: dispatch newly held author reports and verify already-linked
    // reviewer inputs still exist so cancelled/dropped queued inputs never strand work.
    for (const entry of journal.list()) {
      if (!isHeldAuthorReport(entry)) continue;
      const route = entry.reviewRoute;
      if (route.inspectInputId) {
        const reviewer = this.deps.host.workspace(route.binding.sessionId);
        const link = reviewer?.projectLink;
        const loaded = reviewer ? this.deps.host.loadWorkspace(reviewer) : false;
        const row = loaded ? reviewer!.findMessage(route.inspectInputId) : undefined;
        if (
          !reviewer ||
          link?.projectId !== id ||
          link.role !== "worker" ||
          link.unreported ||
          (loaded && (!row || row.status === "error" || row.assignment?.stopped))
        ) {
          journal.releaseHeldReport(entry.reportId, {
            cancelledReason: "reviewer_unavailable",
            leadDigest: `Host review fallback: queued or linked review input on "${reviewer?.name ?? route.binding.sessionId}" was cancelled or unavailable. Delivering report to Lead.`,
          });
        }
        continue;
      }
      try {
        if (!this.deps.dispatchProxyInspect) throw new Error("Proxy inspect unavailable");
        const { inputId } = this.deps.dispatchProxyInspect(id, entry);
        journal.updateReviewRoute(entry.reportId, { inspectInputId: inputId });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        journal.releaseHeldReport(entry.reportId, {
          cancelledReason: "reviewer_unavailable",
          leadDigest: `Host review fallback: could not route to reviewer (${route.binding.sessionId}): ${msg}. Delivering report to Lead.`,
        });
      }
    }
  }

  private async drainInboxNow(id: string, dispatch: boolean): Promise<void> {
    const recoveries: Promise<void>[] = [];
    let lead: Workspace | undefined;
    await this.deps.commitLock.run(id, () => {
      const project = this.deps.store.require(id);
      const online = this.deps.leadOnline(project);
      const active = project.status === "active";
      lead = this.leadOf(id);
      const journal = this.journal(id);
      const entries = journal.list();
      if (active && online) {
        this.reconcileWork(id);
        for (const report of entries) {
          if (report.kind !== "final" || report.boardState !== "pending" || !report.frozenPlan)
            continue;
          const worker = this.deps.host.workspace(report.workerWsId);
          const link = worker?.projectLink;
          if (!worker || link?.projectId !== id || link.role !== "worker" || link.unreported) {
            journal.updateBoardState(
              report.reportId,
              "applied",
              `${report.boardWarning ?? ""} Board update skipped: worker no longer reports here.`,
            );
            continue;
          }
          try {
            const skipped = this.applyFrozenReport(
              id,
              report.workerWsId,
              report.frozenPlan,
              report.createdAt,
            );
            journal.updateBoardState(
              report.reportId,
              "applied",
              skipped.length
                ? `${report.boardWarning ?? ""} Report recorded. Skipped board updates: ${skipped.join(", ")}. Correct the board separately.`
                : report.boardWarning,
            );
          } catch (error) {
            console.error(`[projects] ${id}: report recorded, board update pending`, error);
          }
        }
        this.reconcileReviewRoutes(id);
      }
      this.refreshReviews(id);
      if (!entries.length || !lead || lead.leadOutage || !this.deps.host.loadWorkspace(lead))
        return;
      const target = lead;
      // Flush any dirty Lead history before reconciling in-memory rows against inbox.json.
      this.deps.host.saveWorkspaceNow(target);
      const deliveries = journal.planDeliveries((messageId) => target.findMessage(messageId));
      for (const { report, row: msg, action } of deliveries) {
        if (typeof action === "object" && msg) {
          target.resolveQueuedReport(msg, action.finish, report.leadDelivery.errorMessage);
        } else if (action === "probe" && msg) {
          // A probe holds the agent queue, not the project lock. Its result re-enters the lock.
          recoveries.push(
            target.recoverDispatchingReport(
              msg,
              (settle) => this.deps.commitLock.run(id, settle),
              active && online,
            ),
          );
        } else if (active && online && action === "enqueue") {
          const agent = target.resolveAgent();
          if (!agent || (target.isArchived && !this.deps.host.restoreWorkspace(target))) continue;
          const failure = report.kind === "failure";
          const content = report.payload.text ?? "";
          const body = failure
            ? content
            : `${report.kind === "final" ? "Finished" : "Progress"}:\n\n${content}`;
          const header = failure
            ? silentNoticeHeader(report.workerName, report.workerWsId)
            : `[From session "${report.workerName}" (${report.workerWsId})]`;
          const scope = report.source
            ? `\nReport ${report.reportId}${report.assignment ? ": " + describeWork(report.assignment) : ""}`
            : "";
          target.ensureReportQueued(
            report.leadMessageId,
            agent.info.id,
            buildReportEnvelope(
              report,
              [header + scope, report.reviewRoute?.leadDigest, report.payload.userContext, body]
                .filter(Boolean)
                .join("\n\n"),
            ),
            {
              workspaceId: report.workerWsId,
              name: report.workerName,
              role: failure ? "panel" : "worker",
            },
            content,
            report.kind,
          );
          journal.updateLeadDelivery(report.reportId, { state: "enqueued" });
        }
      }
    });
    await Promise.all(recoveries);
    const target = lead;
    if (
      dispatch &&
      target &&
      this.deps.store.get(id)?.status === "active" &&
      this.deps.leadOnline(this.deps.store.require(id)) &&
      !target.isArchived &&
      !target.leadOutage &&
      target.messagesLoaded
    ) {
      for (const agentId of target.agents.keys()) target.dequeueNext(agentId);
    }
    if (target) this.deps.host.onWorkersSettling?.(target);
  }
}

// Keep the earliest constraint as well as the closing sign-off. Stable
// worker message IDs let the Lead inspect the surrounding conversation.
function userReferences(w: Workspace, inputs: Message[]) {
  const shown =
    inputs.length <= 8
      ? inputs
      : Array.from({ length: 8 }, (_, i) => inputs[Math.round((i * (inputs.length - 1)) / 7)]);
  return [
    `Direct user messages to worker ${w.id} (${shown.length} of ${inputs.length}).`,
    ...shown.map(
      (m) =>
        `User → ${m.workerInput!.agentId} · ${m.id} ${JSON.stringify(oneLine(m.content, 180))}`,
    ),
  ].join("\n");
}

// Reporting-worker `Review` projection invariant:
// Blocking dialogs stay pinned until resolved; non-blocking cues auto-clear on
// view/takeover; normal stops never interrupt.
//
// Evaluate ONLY the latest completed worker input (highest `workerInput.order`),
// never `w.messages.some(...)` scanning historical turns. Previously, scanning
// all history plus flagging direct human turns caused ~99% of sticky review
// flags and >90% of manual `Needs you` dismissals because stale flags survived
// follow-up turns indefinitely. Re-checking `isLeadReviewInput` here also
// suppresses any pre-existing direct-turn `needsReview` flags persisted on disk.
function workerReviewInputId(w: Workspace): string | undefined {
  const link = w.projectLink;
  if (
    link?.role !== "worker" ||
    link.unreported ||
    w.isArchived ||
    !w.messagesLoaded ||
    !w.isQuiet
  ) {
    return undefined;
  }
  let latest: Message | undefined;
  for (const m of w.messages) {
    if (!m.workerInput || m.status !== "done") continue;
    if (!latest || m.workerInput.order >= latest.workerInput!.order) latest = m;
  }
  return latest?.workerInput?.needsReview &&
    !latest.workerInput.finished &&
    isLeadReviewInput(w, latest)
    ? latest.id
    : undefined;
}

function isLeadInput(m: Message): boolean {
  return m.from?.role === "lead" || m.from?.role === "panel";
}

function leadInputIds(w: Workspace): string[] {
  return w
    .lastDelivered()
    .filter(({ input }) => isLeadInput(input))
    .map(({ input }) => input.id);
}

// Another assignment may take over turns.delivered before the quiet
// check. silentCommission (or legacy needsReview) is recorded only for a
// completed, unstopped review-routed turn. A follow-up in that same scope can
// still resume it.
function supersededSilentReviews(w: Workspace) {
  const inputs = w.messages.filter((m) => m.workerInput);
  return inputs.filter((m) => {
    const delivery = m.workerInput!;
    if (
      !m.assignment?.reviewRoute ||
      (!delivery.silentCommission && !delivery.needsReview) ||
      delivery.finished
    )
      return false;
    const later = inputs.filter(
      (n) => n.workerInput!.agentId === delivery.agentId && n.workerInput!.order > delivery.order,
    );
    return later.some((n) => n.assignment) && !later.some((n) => n.workerInput!.scopeId === m.id);
  });
}

// The task a worker was started with: its first message, from the lead (a
// session the user started has none).
function taskOf(messages: Message[]): Message | undefined {
  const first = messages.find((m) => m.kind !== "system");
  return first?.from?.role === "lead" ? first : undefined;
}

// What a message to a worker answers to. The panel's word to carry on stands
// for the message whose turn it carries on (the last one from another
// session: what the user typed meanwhile was a command the panel answered,
// or for another agent); the lead's word right after a failed turn (a retry)
// stands for that turn's input. A new Lead message after Stop starts fresh.
function asked(messages: Message[], input: Message): Message {
  if (input.assignment?.reviewRoute) return input;
  let m = input;
  let i = messages.indexOf(input);
  while (i > 0) {
    let j = i - 1;
    if (m.from?.role === "panel") {
      while (j >= 0 && !(messages[j].kind === "user" && messages[j].from)) j--;
    } else if (m.from?.role === "lead") {
      while (j >= 0 && messages[j].kind !== "user") j--;
      const last = messages
        .slice(j + 1, i)
        .filter((x) => x.kind === "agent")
        .at(-1);
      if (last?.status !== "error" || !messages[j]?.from) break;
    } else {
      break;
    }
    if (j < 0) break;
    m = messages[j];
    i = j;
  }
  return m;
}

// A message the project's current lead sent (not one from before the project
// was deleted and the worker adopted again).
function fromLead(m: { from?: MessageOrigin }, lead: Workspace | undefined): boolean {
  return m.from?.role === "lead" && !!lead && m.from.workspaceId === lead.id;
}

function silentNoticeHeader(name: string, id: string): string {
  return `[From the panel, about session "${name}" (${id}). Act on it if there is something to do; no reply to the session is needed.]`;
}

function replyText(reply: Message): string {
  return stripInterruptedReplyMarker(reply.content);
}

function lastReplyContext(text?: string): string {
  return text ? `Its last reply:\n\n${text.length > 1500 ? `…${text.slice(-1500)}` : text}` : "";
}

function silentTurnNotice(input: Message, how: string, text?: string): string {
  return [
    `No report on your message "${oneLine(input.content, 80)}" (${how}).`,
    lastReplyContext(text),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function failedTurnNotice(input: Message, reply: Message): string {
  const error = reply.events
    ?.filter((e) => e.kind === "error")
    .at(-1)
    ?.content.trim();
  const tool = reply.events?.filter((e) => e.kind === "tool_use" && e.toolName).at(-1);
  const toolResult = tool?.toolResult?.trim();
  const toolContext = tool?.toolName
    ? `Last tool: ${oneLine(tool.toolName, 80)}${tool.toolResultIsError ? " (reported an error)" : ""}${toolResult ? ` — ${oneLine(toolResult, 500)}` : tool.toolResult === undefined ? " (outcome unknown)" : " (returned)"}`
    : "";
  return [
    `Worker turn failed on your message "${oneLine(input.content, 80)}".`,
    error ? `Error: ${oneLine(error, 500)}` : "",
    lastReplyContext(replyText(reply)),
    toolContext,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const CLOSED_REVIEW_DIGEST =
  "Review loop was already cancelled or closed; delivering reviewer report to Lead.";
type ReviewOutcome = "pass" | "escalate" | "budget_exhausted";
type HeldAuthorReport = ReportJournalEntry & { reviewRoute: ReviewRouteMeta & { role: "author" } };

function isHeldAuthorReport(entry: ReportJournalEntry | undefined): entry is HeldAuthorReport {
  return (
    entry?.leadDelivery.state === "held_for_review" &&
    entry.reviewRoute?.role === "author" &&
    !entry.reviewRoute.cancelledReason
  );
}

function reviewChain(
  journal: ReportJournalStore,
  assignment?: Pick<Assignment, "reviewedReportId">,
): ReportJournalEntry[] {
  const chain: ReportJournalEntry[] = [];
  const seen = new Set<string>();
  let ref = assignment?.reviewedReportId;
  while (ref && !seen.has(ref)) {
    seen.add(ref);
    const prev = journal.getByReportId(ref);
    if (!prev || prev.reviewRoute?.role !== "author") break;
    chain.push(prev);
    ref = prev.assignment?.reviewedReportId;
  }
  return chain.reverse();
}

function buildLeadDigest(
  outcome: ReviewOutcome,
  journal: ReportJournalStore,
  authorReport: HeldAuthorReport,
  evidenceReport: ReportJournalEntry,
  note?: string,
): string {
  const { round, binding, git } = authorReport.reviewRoute;
  const header =
    outcome === "pass"
      ? `Review passed (${round}/${binding.maxRounds}) by "${evidenceReport.workerName}" (${evidenceReport.workerWsId}) — auto-accepted on board (not merged).`
      : outcome === "budget_exhausted"
        ? `Review budget exhausted (${round}/${binding.maxRounds}) by "${evidenceReport.workerName}" (${evidenceReport.workerWsId}) — requires Lead decision.`
        : `Review escalated (${round}/${binding.maxRounds}) by "${evidenceReport.workerName}" (${evidenceReport.workerWsId}) — requires Lead decision.`;
  const lines = [header];
  if (note) lines.push(note);
  if (git) {
    lines.push(
      `Reviewed commit: ${git.headSha} (base ${git.baseSha}, cwd ${git.cwd}). Verify the branch tip still matches before integrating.`,
    );
  }
  const prior = reviewChain(journal, authorReport.assignment);
  const trail = [...prior, authorReport].map((r) => `R${r.reviewRoute!.round}:${r.reportId}`);
  lines.push(
    `Evidence report: ${evidenceReport.reportId}${trail.length > 1 ? ` (rounds: ${trail.join(" → ")})` : ""}`,
  );
  const verdictText = evidenceReport.payload.text?.trim();
  if (verdictText) {
    const excerpt = verdictText.length <= 1200 ? verdictText : `${verdictText.slice(0, 1200)} …`;
    lines.push(`Reviewer verdict (${evidenceReport.reviewRoute?.verdict ?? outcome}):\n${excerpt}`);
  }
  return lines.join("\n");
}

function reviewRouteAck(entry: ReportJournalEntry, host: ProjectHost): string | undefined {
  const route = entry.reviewRoute;
  if (!route) return undefined;
  if (route.role === "author") {
    if (entry.leadDelivery.state === "held_for_review") {
      const name = host.workspace(route.binding.sessionId)?.name ?? route.binding.sessionId;
      return `Submitted for host review (round ${route.round}/${route.binding.maxRounds} by "${name}").`;
    }
    if (route.resolvedInternally)
      return `Rework requested in round ${route.round}/${route.binding.maxRounds}.`;
    if (route.cancelledReason === "reviewer_unavailable") {
      return `Reported to the lead (review fallback: reviewer ${route.binding.sessionId} unavailable).`;
    }
    return undefined;
  }
  const verdict = `Recorded review verdict: ${route.verdict} (round ${route.round}/${route.binding.maxRounds})`;
  switch (route.settlement) {
    case "accepted":
      return verdict + "; accepted and reported to Lead.";
    case "returned":
      return verdict + "; returned directly to author.";
    case "escalated":
      return verdict + "; escalated to Lead.";
    default:
      return (
        verdict +
        (entry.leadDelivery.state === "held_for_review"
          ? "; settlement pending."
          : "; no active commission.")
      );
  }
}
