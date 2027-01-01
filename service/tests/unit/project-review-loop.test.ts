import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { wireMessage, summarizeMessages } from "../../src/workspace/summary";
import { SETTLE_MS, START_SPACING_MS } from "../../src/project/manager";
import { LIMITS } from "../../src/project/objectives";
import { ReportJournalStore } from "../../src/project/report-journal";
import { endSessionTurn, failSessionTurn } from "./helpers/project-scenarios";
import { setupProjects, useRecoveryClock } from "./projectHarness";

beforeEach(useRecoveryClock);
afterEach(() => vi.useRealTimers());

const objective_id = "math/solver";

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
}

function initGitRepo(dir: string): { baseSha: string } {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "init");
  const baseSha = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-b", "feat/slice");
  return { baseSha };
}

async function setupReviewBoard(withGitRepo = false) {
  const ctx = setupProjects();
  const { project, lead } = ctx.create("demo");
  const wtDir = path.join(project.root!, "wt");
  let baseSha: string | undefined;
  if (withGitRepo) {
    baseSha = initGitRepo(wtDir).baseSha;
  }
  const run = (tool: string, args: Record<string, unknown> = {}) => ctx.call(lead, tool, args);
  await run("write_objective", {
    objective_id,
    title: "Solver optimization",
    goal: "Prove optimality and land clean code",
  });
  await run("write_item", {
    objective_id,
    action: "add",
    tasks: ["Prove bound", "Land code"],
  });
  await run("start_session", {
    title: "max-reviewer",
    cwd: "wt",
    task: "Stand by as reviewer",
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const [reviewer] = ctx.workers();
  ctx.endTurn(reviewer);
  const tasks = () => ctx.objectives()[0].tasks;
  return { ...ctx, project, lead, reviewer, wtDir, baseSha, run, tasks };
}

it("routes report_challenge rounds directly between author and reviewer and auto-accepts on pass", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "xhigh-solver",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Derive proof",
    review_session_id: h.reviewer.id,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  expect(h.session(author).sent.at(-1)).toContain("Host review: report_challenge (max 4 rounds)");

  // Round 1: author finishes -> routed directly to reviewer, Lead stays silent.
  const initialContext = h.objectives()[0].context;
  const finish = h.session(author).projectTool("finish_task").handler;
  const payload = {
    summary: "Proof v1: bound holds for all n",
    progress: "x".repeat(LIMITS.context + 1),
  };
  const r1Ack = await finish(payload, undefined, "r1-finish");
  h.endTurn(author);
  expect(r1Ack).toContain("round 1/4");
  expect(r1Ack).toMatch(/context was not written:.*over the 1000/);
  expect(await finish(payload, undefined, "r1-finish")).toBe(r1Ack);
  expect(h.objectives()[0].context).toBe(initialContext);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.lead.messages.filter((m) => m.from?.role === "worker")).toEqual([]);
  expect(h.manager.reviewView(author).reviewStatus).toEqual({
    state: "active",
    round: 1,
    maxRounds: 4,
    reviewerName: "max-reviewer",
    mode: "report_challenge",
  });
  expect(h.manager.reviewView(author).pendingLeadReview).toBeUndefined();
  expect(await h.run("project_status")).toContain("in review 1/4 by max-reviewer");
  const revPrompt1 = h.session(h.reviewer).sent.at(-1)!;
  expect(revPrompt1).toContain('[From the project lead · review 1/4 of "xhigh-solver"');
  expect(revPrompt1).toContain("Proof v1: bound holds for all n");

  // Reviewer must supply verdict on routed review assignments.
  await expect(h.call(h.reviewer, "finish_task", { summary: "Missing verdict" })).rejects.toThrow(
    /Supply verdict/,
  );

  // Round 1 verdict: rework -> returned directly to author, Lead STILL silent.
  const v1Ack = await h.call(h.reviewer, "finish_task", {
    summary: "Counterexample C1 at n=0",
    verdict: "rework",
  });
  expect(v1Ack).toContain("returned directly to author");
  expect(await finish(payload, undefined, "r1-finish")).toContain("Rework requested");
  h.endTurn(h.reviewer);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.lead.messages.filter((m) => m.from?.role === "worker")).toEqual([]);
  expect(h.tasks()[0].state).toBe("doing");
  const reworkPrompt = h.session(author).sent.at(-1)!;
  expect(reworkPrompt).toContain("[From the project lead · review 1/4 rework]");
  expect(reworkPrompt).toContain("Counterexample C1 at n=0");

  // Author can page internally settled evidence via current_task(report_id).
  const evidenceId = [...author.messages].reverse().find((m) => m.assignment?.evidenceReportId)!
    .assignment!.evidenceReportId!;
  const paged = JSON.parse(await h.call(author, "current_task", { report_id: evidenceId })) as {
    text: string;
  };
  expect(paged.text).toBe("Counterexample C1 at n=0");
  const row = author.messages.find((m) => m.assignment?.evidenceReportId === evidenceId)!;
  for (const wire of [wireMessage(row), ...summarizeMessages([row])]) {
    expect(wire.from?.role).toBe("lead");
    expect(wire.reviewProxy).toMatchObject({
      reportId: evidenceId,
      role: "reviewer",
      workerId: h.reviewer.id,
      round: 1,
    });
    expect(wire.content).not.toContain("Counterexample C1");
  }
  const items = await h.manager.activity(h.project.id, { objective: objective_id });
  expect(items.flatMap((i) => i.links)).toContainEqual(
    expect.objectContaining({
      journalProjectId: h.project.id,
      reportId: evidenceId,
      workspaceId: h.reviewer.id,
    }),
  );
  expect(h.manager.report(h.project.id, evidenceId).text).toBe(paged.text);

  // Round 2: author fixes C1 -> routed back to reviewer (round 2/4), Lead still silent.
  await h.call(author, "finish_task", { summary: "Proof v2: handles n=0" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.lead.messages.filter((m) => m.from?.role === "worker")).toEqual([]);
  expect(h.session(h.reviewer).sent.at(-1)).toContain("review 2/4");
  expect(h.session(h.reviewer).sent.at(-1)).toContain("Proof v2: handles n=0");

  // Round 2 verdict: pass -> auto-accepts on board and wakes Lead once with digest.
  const v2Ack = await h.call(h.reviewer, "finish_task", {
    summary: "Verified against full counterexample suite",
    verdict: "pass",
  });
  expect(v2Ack).toContain("accepted and reported to Lead");
  expect(h.tasks()[0].state).toBe("done");
  expect(h.manager.reviewView(author).reviewStatus).toBeUndefined();
  expect(h.manager.reviewView(author).pendingLeadReview).toBeUndefined();
  const leadReports = h.lead.messages.filter((m) => m.from?.role === "worker");
  expect(leadReports).toHaveLength(1);
  const leadPrompt = h.session(h.lead).sent.at(-1)!;
  expect(leadPrompt).toContain('Review passed (2/4) by "max-reviewer"');
  expect(leadPrompt).toContain("auto-accepted on board (not merged)");
  expect(leadPrompt).toContain("Verified against full counterexample suite");
});

it("enforces clean commits, R1 blindness, R2 incremental/range-diff, and SHA digest in code_blind mode", async () => {
  const h = await setupReviewBoard(true);
  await h.run("start_session", {
    title: "slice-author",
    cwd: "wt",
    objective_id,
    task_id: "t2",
    task: "Implement feature",
    review_session_id: h.reviewer.id,
    review_mode: "code_blind",
    max_rounds: 3,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  expect(h.session(author).sent.at(-1)).toContain("skip internal subagent(reviewer) delegation");

  // Dirty tree is rejected before journaling.
  fs.writeFileSync(path.join(h.wtDir, "app.ts"), "export const v = 2;\n");
  await expect(h.call(author, "finish_task", { summary: "uncommitted" })).rejects.toThrow(
    /uncommitted changes/,
  );

  git(h.wtDir, "add", "app.ts");
  await expect(
    h.call(author, "finish_task", { summary: "staged but not committed" }),
  ).rejects.toThrow(/uncommitted changes/);

  // Commit 1: R1 blind omits author narrative and passes base..head diff, not scratch files.
  git(h.wtDir, "commit", "-m", "feat: v2");
  fs.writeFileSync(path.join(h.wtDir, "untracked.txt"), "not part of the candidate");
  const head1 = git(h.wtDir, "rev-parse", "HEAD");
  await h.call(author, "finish_task", { summary: "SECRET_NARRATIVE_MUST_NOT_APPEAR_IN_R1" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const r1Prompt = h.session(h.reviewer).sent.at(-1)!;
  expect(r1Prompt).toContain("Author narrative is omitted for blind review");
  expect(r1Prompt).toContain(`base=${h.baseSha} head=${head1}`);
  expect(r1Prompt).toContain("+export const v = 2;");
  expect(r1Prompt).not.toContain("SECRET_NARRATIVE_MUST_NOT_APPEAR_IN_R1");
  expect(r1Prompt).not.toContain("not part of the candidate");
  const commission = h.reviewer.messages.find((m) => m.assignment?.reviewRoute)!;
  expect(wireMessage(commission).reviewProxy?.reportId).toBeUndefined();
  expect(JSON.stringify(wireMessage(commission))).not.toContain(
    "SECRET_NARRATIVE_MUST_NOT_APPEAR_IN_R1",
  );
  await expect(
    h.call(h.reviewer, "current_task", { report_id: commission.assignment!.inspectReportId }),
  ).rejects.toThrow(/delivered/);
  fs.unlinkSync(path.join(h.wtDir, "untracked.txt"));

  // R1 rework -> R2 fast-forward commit sends incremental diff + author refutation.
  await h.call(h.reviewer, "finish_task", { summary: "F1: export v=3 instead", verdict: "rework" });
  h.endTurn(h.reviewer);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  fs.writeFileSync(path.join(h.wtDir, "app.ts"), "export const v = 3;\n");
  git(h.wtDir, "add", ".");
  git(h.wtDir, "commit", "-m", "fix: v3");
  const head2 = git(h.wtDir, "rev-parse", "HEAD");
  await h.call(author, "finish_task", { summary: "Fixed F1; F2 refuted because invariant holds" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const r2Prompt = h.session(h.reviewer).sent.at(-1)!;
  expect(r2Prompt).toContain("incremental diff");
  expect(r2Prompt).toContain(`diff ${head1}..${head2}`);
  expect(r2Prompt).toContain("+export const v = 3;");
  expect(r2Prompt).toContain("Fixed F1; F2 refuted because invariant holds");

  // R2 rework -> R3 amended/rebased commit sends full diff + range-diff.
  await h.call(h.reviewer, "finish_task", { summary: "F3: also export w", verdict: "rework" });
  h.endTurn(h.reviewer);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  fs.writeFileSync(path.join(h.wtDir, "app.ts"), "export const v = 3;\nexport const w = 4;\n");
  git(h.wtDir, "add", ".");
  git(h.wtDir, "commit", "--amend", "-m", "fix: v3 and w4");
  const head3 = git(h.wtDir, "rev-parse", "HEAD");
  await h.call(author, "finish_task", { summary: "Amended with w=4" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const r3Prompt = h.session(h.reviewer).sent.at(-1)!;
  expect(r3Prompt).toContain("(rebased)");
  expect(r3Prompt).toContain(`diff ${h.baseSha}..${head3}`);
  expect(r3Prompt).toContain("+export const w = 4;");

  // Pass wakes Lead with final reviewed SHA.
  await h.call(h.reviewer, "finish_task", { summary: "Clean", verdict: "pass" });
  expect(h.tasks()[1].state).toBe("done");
  expect(h.session(h.lead).sent.at(-1)).toContain(`Reviewed commit: ${head3}`);
});

it("escalates to Lead without accepting on max_rounds exhaustion or explicit escalate", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "author-a",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Solve t1",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 1,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const authorA = h.workers()[1];
  await h.call(authorA, "finish_task", { summary: "Attempt 1" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.call(h.reviewer, "finish_task", { summary: "Still broken", verdict: "rework" });
  expect(h.tasks()[0].state).toBe("review");
  expect(h.session(h.lead).sent.at(-1)).toContain("Review budget exhausted (1/1)");
  expect(h.manager.reviewView(authorA).pendingLeadReview).toBe(true);

  h.endTurn(h.reviewer);
  h.endTurn(h.lead);
  await h.run("start_session", {
    title: "author-b",
    cwd: "wt",
    objective_id,
    task_id: "t2",
    task: "Solve t2",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 3,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const authorB = h.workers()[2];
  await h.call(authorB, "finish_task", { summary: "Proposal" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.call(h.reviewer, "finish_task", {
    summary: "Needs architectural decision from Lead",
    verdict: "escalate",
  });
  expect(h.tasks()[1].state).toBe("review");
  expect(h.session(h.lead).sent.at(-1)).toContain("Review escalated (1/3)");
});

it("preserves held and pre-R1 assignments across user Stop", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Work",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 3,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "First draft" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.manager.reviewView(author).reviewStatus?.state).toBe("active");

  await author.sendMessage("Actually change the requirement first.");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.manager.reviewView(author).reviewStatus?.state).toBe("active");
  expect(h.lead.messages.filter((m) => m.from?.role === "worker")).toEqual([]);

  author.abortAll("user");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.manager.reviewView(author).reviewStatus?.state).toBe("active");
  expect(h.manager.reviewView(author).pendingLeadReview).toBeUndefined();
  await h.call(h.reviewer, "finish_task", { summary: "Looks good", verdict: "pass" });
  expect(h.tasks()[0].state).toBe("done");

  h.endTurn(author);
  h.endTurn(h.reviewer);
  h.endTurn(h.lead);
  await h.run("manage_session", {
    action: "message",
    session_id: author.id,
    objective_id,
    task_id: "t2",
    message: "Do t2",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  vi.spyOn(h.session(author), "abort").mockImplementationOnce(() =>
    endSessionTurn(h.session(author), { interrupted: true }),
  );
  author.abortAll("user");
  await vi.advanceTimersByTimeAsync(0);
  const beforeRevSent = h.session(h.reviewer).sent.length;
  await h.call(author, "finish_task", { summary: "After stop", task_ids: ["t2"] });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(h.reviewer).sent.length).toBe(beforeRevSent + 1);
  expect(h.lead.messages.some((m) => m.content === "After stop")).toBe(false);
});

it("keeps a held review after rejected Lead operations and releases it only after successful archive", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Work",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "Held candidate" });
  const manage = (args: Record<string, unknown>) =>
    h.run("manage_session", { session_id: author.id, ...args });
  const message = { action: "message", message: "Follow-up" };
  const archive = { action: "archive" };
  const leadReports = () => h.lead.messages.filter((m) => m.from?.role === "worker");
  const rejectWithoutReleasing = async (args: Record<string, unknown>, error: RegExp) => {
    await expect(manage(args)).rejects.toThrow(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.manager.reviewView(author).reviewStatus?.state).toBe("active");
    expect(leadReports()).toEqual([]);
  };

  await rejectWithoutReleasing(archive, /still working/);
  await rejectWithoutReleasing({ ...message, review_session_id: author.id }, /different worker/);
  await rejectWithoutReleasing({ ...message, inspect_report_id: "missing" }, /unavailable/);
  await rejectWithoutReleasing({ action: "accept", report_id: "missing" }, /current report_id/);
  h.host.dispatchAllowed = () => false;
  await rejectWithoutReleasing({ ...message, objective_id }, /Deployment is sealing/);
  h.host.dispatchAllowed = () => true;
  const restore = vi.spyOn(h.host, "restoreWorkspace").mockReturnValue(false);
  await rejectWithoutReleasing(message, /cannot be loaded/);
  await rejectWithoutReleasing({ ...message, objective_id }, /cannot be loaded/);
  restore.mockRestore();

  h.endTurn(author);
  const dialog = {
    workspaceId: author.id,
    agentId: author.resolveAgent()!.info.id,
    processGeneration: 1,
    requestId: "confirm-archive",
    method: "confirm",
    title: "Continue?",
  };
  h.session(author).emit("ui_dialog_request", dialog);
  await rejectWithoutReleasing(message, /waiting for the user in a dialog/);
  await rejectWithoutReleasing({ ...message, objective_id }, /waiting for the user in a dialog/);
  await rejectWithoutReleasing(archive, /waiting for the user in a dialog/);
  h.session(author).emit("ui_dialog_resolved", dialog);

  expect(await manage(archive)).toBe('Archived "author".');
  await vi.advanceTimersByTimeAsync(0);
  expect(author.isArchived).toBe(true);
  expect(leadReports().map((m) => m.content)).toEqual(["Held candidate"]);
  expect(h.session(h.lead).sent.at(-1)).toContain("session_unavailable");
});

it("releases held report to Lead when reviewer turn fails without a verdict and reconciles held reports after restart", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Work",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "Ready for review" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);

  // Reviewer crashes without finish_task -> settle releases held report to Lead.
  failSessionTurn(h.session(h.reviewer), "Provider crash");
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(h.manager.reviewView(author).pendingLeadReview).toBe(true);
  expect(h.lead.messages.some((m) => m.content === "Ready for review")).toBe(true);

  // Verify durable cancellation in inbox.json and reconcile an undispatched
  // held_for_review report across a restart without duplicating inspect delivery.
  const journal = new ReportJournalStore();
  journal.load(path.join(h.base, "projects", h.project.id));
  const heldEntry = journal.list().find((e) => e.workerWsId === author.id);
  expect(heldEntry?.reviewRoute?.cancelledReason).toBe("reviewer_failed");

  // Simulate crash right after held_for_review append (before reviewer dispatch)
  // by making dispatchAllowed return false during finish_task, then restoring.
  h.endTurn(h.reviewer);
  h.endTurn(h.lead);
  await h.run("manage_session", {
    action: "message",
    session_id: author.id,
    objective_id,
    task_id: "t2",
    message: "Do t2",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const revSentBefore = h.session(h.reviewer).sent.length;
  h.host.dispatchAllowed = () => false;
  await h.call(author, "finish_task", { summary: "Crash window report", task_ids: ["t2"] });
  expect(h.session(h.reviewer).sent.length).toBe(revSentBefore);
  h.host.dispatchAllowed = () => true;
  await h.manager.drainInbox(h.project.id);
  await h.manager.drainInbox(h.project.id);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(h.reviewer).sent.length).toBe(revSentBefore + 1);
  expect(h.session(h.reviewer).sent.at(-1)).toContain("Crash window report");
});

it("recovers from a persisted proxy action missing its reviewer input instead of stranding the author", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Work",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  h.host.dispatchAllowed = () => false;
  await h.call(author, "finish_task", { summary: "Stranded candidate" });
  h.endTurn(author);
  // Simulate crash right after journal.saveAction("review-inspect:...") before deliverFromLead.
  const projectDir = path.join(h.base, "projects", h.project.id);
  const disk = new ReportJournalStore();
  disk.load(projectDir);
  const held = disk.list().find((e) => e.workerWsId === author.id)!;
  const liveJournal = (
    h.manager as unknown as { reporting: { journal(id: string): ReportJournalStore } }
  ).reporting.journal(h.project.id);
  liveJournal.saveAction({
    objectiveId: undefined,
    taskIds: [],
    issueIds: [],
    action: "message",
    inspectReportId: held.reportId,
    workerWsId: h.reviewer.id,
    leadWsId: h.lead.id,
    callId: `review-inspect:${held.reportId}`,
    inputId: "missing-reviewer-row",
    state: "pending",
  });
  h.host.dispatchAllowed = () => true;
  await h.manager.drainInbox(h.project.id);
  expect(h.manager.reviewView(author).reviewStatus).toBeUndefined();
  expect(h.manager.reviewView(author).pendingLeadReview).toBe(true);
  expect(h.session(h.lead).sent.at(-1)).toContain("Prior proxy inspect delivery did not persist");
});

it("keeps a rework binding on user input to the reviewer and on author report_progress", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Work",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 3,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "R1 draft" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.call(h.reviewer, "finish_task", { summary: "Fix F1", verdict: "rework" });
  h.endTurn(h.reviewer);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);

  // While author is working on R2, user sends a direct message to the REVIEWER.
  await h.reviewer.sendMessage("Hold on, let's change the review rubric.");
  await vi.advanceTimersByTimeAsync(0);
  h.endTurn(h.reviewer);
  await h.call(author, "finish_task", { summary: "R2 after reviewer input" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(h.reviewer).sent.at(-1)).toContain("R2 after reviewer input");
  expect(h.lead.messages.filter((m) => m.from?.role === "worker")).toEqual([]);
  await h.call(h.reviewer, "finish_task", { summary: "Verified", verdict: "pass" });
  h.endTurn(h.reviewer);
  h.endTurn(h.lead);

  await h.run("manage_session", {
    action: "message",
    session_id: author.id,
    objective_id,
    task_id: "t2",
    message: "Do t2",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.call(author, "report_progress", { text: "Need Lead decision on interface" });
  const revSentBeforeT2 = h.session(h.reviewer).sent.length;
  await h.call(author, "finish_task", { summary: "T2 done", task_ids: ["t2"] });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(h.reviewer).sent.length).toBe(revSentBeforeT2 + 1);
  expect(h.lead.messages.some((m) => m.content === "T2 done")).toBe(false);
});

it("includes the mechanical review digest in Lead outage recovery batches and captures multi-commit local main diffs", async () => {
  const h = await setupReviewBoard(true);
  // Switch wt back to local main (no remote refs) and dispatch code_blind there.
  git(h.wtDir, "checkout", "main");
  await h.run("start_session", {
    title: "main-author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Two commits on local main",
    review_session_id: h.reviewer.id,
    review_mode: "code_blind",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  fs.writeFileSync(path.join(h.wtDir, "a.ts"), "export const firstCommit = 1;\n");
  git(h.wtDir, "add", ".");
  git(h.wtDir, "commit", "-m", "commit 1");
  fs.writeFileSync(path.join(h.wtDir, "b.ts"), "export const secondCommit = 2;\n");
  git(h.wtDir, "add", ".");
  git(h.wtDir, "commit", "-m", "commit 2");
  await h.call(author, "finish_task", { summary: "Two commits landed" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const blindPrompt = h.session(h.reviewer).sent.at(-1)!;
  expect(blindPrompt).toContain("+export const firstCommit = 1;");
  expect(blindPrompt).toContain("+export const secondCommit = 2;");

  // Put Lead into network outage before reviewer passes, then recover via batch.
  await h.lead.sendMessage("check");
  const leadBackend = h.session(h.lead);
  leadBackend.isRunning = false;
  leadBackend.emit("event", { kind: "error", content: "socket hang up", networkFailure: true });
  leadBackend.emit("event", { kind: "result", content: "", isError: true });
  expect(h.lead.leadOutage?.phase).toBe("waiting");

  await h.call(h.reviewer, "finish_task", { summary: "Both commits clean", verdict: "pass" });
  h.endTurn(h.reviewer);
  await vi.advanceTimersByTimeAsync(60_000);
  const recoveryBatch = h.session(h.lead).sent.at(-1)!;
  expect(recoveryBatch).toContain('Review passed (1/2) by "max-reviewer"');
  expect(recoveryBatch).toContain("auto-accepted on board (not merged)");
  expect(recoveryBatch).toContain("Two commits landed");
});

it("preserves free-form reviews when the reviewer stops", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "freeform-author",
    cwd: "wt",
    task: "Unscoped derivation",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "Unscoped proof" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.manager.reviewView(author).reviewStatus?.state).toBe("active");

  vi.spyOn(h.session(h.reviewer), "abort").mockImplementationOnce(() =>
    endSessionTurn(h.session(h.reviewer), { interrupted: true }),
  );
  h.reviewer.abortAll("user");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.manager.reviewView(author).reviewStatus?.state).toBe("active");
  h.session(h.reviewer).emit("event", {
    kind: "compact",
    phase: "completed",
    content: "Context compacted",
    context: null,
  });
  await h.reviewer.sendMessage("Resume the review");
  expect(await h.call(h.reviewer, "current_task")).toContain("Unscoped proof");
  await h.call(h.reviewer, "finish_task", { summary: "Verified after stop", verdict: "pass" });
  expect(h.manager.reviewView(author).reviewStatus).toBeUndefined();
});

it("releases the author report when an already-linked queued reviewer input is cancelled", async () => {
  const h = await setupReviewBoard();
  // Keep reviewer busy so the routed review input stays queued.
  await h.run("manage_session", {
    action: "message",
    session_id: h.reviewer.id,
    message: "Busy with another check",
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.run("start_session", {
    title: "author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Work",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "Queued for busy reviewer" });
  h.endTurn(author);
  const queuedInspect = h.reviewer.messages.find((m) => m.assignment?.reviewRoute)!;
  expect(queuedInspect.status).toBe("queued");
  await h.run("stop_session", { session_id: h.reviewer.id });
  expect(h.manager.reviewView(author).reviewStatus?.round).toBe(1);
  expect(h.reviewer.findMessage(queuedInspect.id)).toBeDefined();

  // User cancels the queued review input directly from the reviewer queue.
  expect(h.reviewer.cancelQueued(queuedInspect.id, true)).toBe(true);
  await h.manager.drainInbox(h.project.id);
  expect(h.manager.reviewView(author).reviewStatus).toBeUndefined();
  expect(h.manager.reviewView(author).pendingLeadReview).toBe(true);
  expect(h.session(h.lead).sent.at(-1)).toContain("was cancelled or unavailable");
});

it("does not emit an auto-accepted pass digest when the board write fails transiently", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Work",
    review_session_id: h.reviewer.id,
    review_mode: "report_challenge",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "Done" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);

  const board = (h.manager as unknown as { board: { saveObjective: (...args: unknown[]) => void } })
    .board;
  const spy = vi.spyOn(board, "saveObjective").mockImplementationOnce(() => {
    throw new Error("EIO board write");
  });
  expect(
    await h.call(h.reviewer, "finish_task", { summary: "Looks good", verdict: "pass" }),
  ).toContain("settlement pending");
  expect(h.tasks()[0].state).toBe("review");
  expect(h.lead.messages.filter((m) => m.from?.role === "worker")).toEqual([]);

  // Next drain retries accept cleanly, marks task done, and wakes Lead once.
  spy.mockRestore();
  await h.manager.drainInbox(h.project.id);
  expect(h.tasks()[0].state).toBe("done");
  expect(h.session(h.lead).sent.at(-1)).toContain("auto-accepted on board (not merged)");
});

it("keeps an empty diff range instead of substituting prior history on a zero-commit code_blind finish", async () => {
  const h = await setupReviewBoard(true);
  git(h.wtDir, "checkout", "main");
  fs.writeFileSync(path.join(h.wtDir, "preexisting.ts"), "export const unrelatedPrior = 99;\n");
  git(h.wtDir, "add", ".");
  git(h.wtDir, "commit", "-m", "pre-existing commit before dispatch");
  const dispatchHead = git(h.wtDir, "rev-parse", "HEAD");

  await h.run("start_session", {
    title: "noop-author",
    cwd: "wt",
    objective_id,
    task_id: "t1",
    task: "Check and commit if needed",
    review_session_id: h.reviewer.id,
    review_mode: "code_blind",
    max_rounds: 2,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "No changes made" });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const prompt = h.session(h.reviewer).sent.at(-1)!;
  expect(prompt).toContain(`base=${dispatchHead} head=${dispatchHead}`);
  expect(prompt).toContain("(no diff in commit range)");
  expect(prompt).not.toContain("unrelatedPrior");
});

it("keeps a shared reviewer bound across unrelated acceptance, messages and a failed commission", async () => {
  const h = await setupReviewBoard();
  const manage = (args: Record<string, unknown>) =>
    h.run("manage_session", { session_id: h.reviewer.id, ...args });
  await manage({ action: "message", message: "Earlier task", objective_id, task_id: "t2" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.call(h.reviewer, "finish_task", { summary: "Earlier work" });
  h.endTurn(h.reviewer);
  const earlier = h.tasks()[1].reportId;
  for (const title of ["First", "Second"]) {
    await h.run("start_session", {
      title,
      cwd: "wt",
      task: title,
      review_session_id: h.reviewer.id,
      ...(title === "First" ? { objective_id, task_id: "t1" } : {}),
    });
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  }
  const [, first, second] = h.workers();
  await manage({ action: "accept", report_id: earlier });
  await manage({ action: "message", message: "Check both when ready" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  h.endTurn(h.reviewer);
  await h.call(first, "finish_task", { summary: "First draft" });
  h.endTurn(first);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(h.reviewer).sent.at(-1)).toContain("First draft");
  failSessionTurn(h.session(h.reviewer), "Provider crash");
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(h.manager.reviewView(first).pendingLeadReview).toBe(true);
  expect(h.manager.reviewView(second).reviewStatus?.round).toBe(0);
  await h.call(second, "finish_task", { summary: "Second draft" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(h.reviewer).sent.at(-1)).toContain("Second draft");
  expect(await h.call(h.reviewer, "finish_task", { verdict: "pass", summary: "OK" })).toContain(
    "accepted",
  );
});

it("edits a queued assignment, releases and rebinds with its original Git range", async () => {
  const h = await setupReviewBoard(true);
  await h.run("start_session", { title: "Author", cwd: "wt", task: "First" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.run("manage_session", {
    action: "message",
    session_id: author.id,
    objective_id,
    task_id: "t2",
    message: "Queued",
  });
  const queued = h.manager.reviewView(author).reviewAssignments!.find((a) => a.queued)!;
  const edit = (action: string, options: Record<string, unknown> = {}) =>
    h.run("manage_session", {
      action,
      session_id: author.id,
      assignment_id: queued.assignmentId,
      ...options,
    });
  await edit("review", { review_session_id: h.reviewer.id });
  expect(h.manager.reviewView(author).reviewStatus).toMatchObject({
    round: 0,
    maxRounds: 4,
    mode: "report_challenge",
  });
  h.session(author).emit("event", {
    kind: "compact",
    phase: "completed",
    content: "Context compacted",
    context: null,
  });
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(author).sent.at(-1)).toContain("Host review: report_challenge");
  await edit("release_review");
  expect(h.manager.reviewView(author).reviewStatus).toBeUndefined();
  fs.writeFileSync(path.join(h.wtDir, "app.ts"), "export const earlier = true;");
  git(h.wtDir, "commit", "-am", "First change");
  await edit("review", { review_session_id: h.reviewer.id, review_mode: "code_blind" });
  expect(h.manager.reviewView(author).reviewStatus?.maxRounds).toBe(2);
  await h.call(author, "finish_task", {
    summary: "hidden summary",
    assignment_id: queued.assignmentId,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const prompt = h.session(h.reviewer).sent.at(-1)!;
  expect(prompt).toContain(`base=${h.baseSha}`);
  expect(prompt).toContain("+export const earlier = true;");
  expect(prompt).not.toContain("hidden summary");
});

it("replaces an active commission, rejects recursive review and isolates late verdicts", async () => {
  const h = await setupReviewBoard(true);
  await h.run("start_session", { title: "Standby", cwd: "wt", task: "Review replacement" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const other = h.workers()[1];
  h.endTurn(other);
  await h.run("start_session", { title: "Author", cwd: "wt", task: "Draft" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[2];
  const assignment_id = h.manager.reviewView(author).reviewAssignments![0].assignmentId;
  const target = { session_id: author.id, assignment_id };
  await h.run("manage_session", { action: "review", ...target, review_session_id: h.reviewer.id });
  await h.call(author, "finish_task", { summary: "Draft narrative" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const old = h.reviewer.messages.find((m) => m.assignment?.reviewRoute)!;
  const report_id = old.assignment!.inspectReportId;
  expect(h.session(h.reviewer).sent.at(-1)).toContain(
    `branch=feat/slice HEAD=${h.baseSha} tracked=clean`,
  );
  await expect(
    h.run("manage_session", {
      action: "review",
      session_id: h.reviewer.id,
      assignment_id: old.id,
      review_session_id: other.id,
    }),
  ).rejects.toThrow(/implementation/);
  await h.run("manage_session", {
    action: "review",
    ...target,
    report_id,
    review_session_id: other.id,
    max_rounds: 3,
    review_mode: "code_blind",
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(other).sent.at(-1)).toContain("review 1/3");
  expect(h.session(other).sent.at(-1)).not.toContain("Draft narrative");
  await expect(
    h.call(h.reviewer, "finish_task", {
      assignment_id: old.id,
      summary: "Late pass",
      verdict: "pass",
    }),
  ).rejects.toThrow(/No active commission/);
  expect(h.manager.reviewView(author).reviewStatus?.reviewerName).toBe("Standby");
  await h.run("manage_session", { action: "release_review", ...target, report_id });
  await expect(
    h.call(other, "finish_task", { summary: "Late rework", verdict: "rework" }),
  ).rejects.toThrow(/No active commission/);
  expect(h.manager.reviewView(author).reviewStatus).toBeUndefined();
  expect(author.messages.some((m) => m.assignment?.evidenceReportId)).toBe(false);
});

it.each(["pass", "rework"])(
  "reports escalation for %s when the submitted scope is no longer eligible",
  async (verdict) => {
    const h = await setupReviewBoard();
    await h.run("start_session", {
      title: "Author",
      cwd: "wt",
      task: "Check",
      objective_id,
      task_id: "t1",
      review_session_id: h.reviewer.id,
    });
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    const author = h.workers()[1];
    await h.call(author, "finish_task", { summary: "Done" });
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    await h.run("write_item", {
      objective_id,
      action: "update",
      item_id: "t1",
      task_state: "todo",
    });
    const ack = await h.call(h.reviewer, "finish_task", { summary: "Findings", verdict });
    expect(ack).toContain("escalated to Lead");
    expect(ack).not.toMatch(/accepted|returned directly/);
    expect(h.tasks()[0].state).toBe("todo");
  },
);

it("rejects missing start ranges and direct bindings on independent inspections", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "Draft",
    task: "Proof",
    cwd: "wt",
    objective_id,
    task_id: "t1",
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await expect(
    h.run("manage_session", {
      action: "review",
      session_id: author.id,
      assignment_id: h.tasks()[0].assignmentId,
      review_session_id: h.reviewer.id,
      review_mode: "code_blind",
    }),
  ).rejects.toThrow(/Original Git range unavailable/);
  await h.call(author, "finish_task", { summary: "Proof" });
  const inspect_report_id = h.tasks()[0].reportId;
  await h.run("manage_session", {
    session_id: h.reviewer.id,
    action: "message",
    message: "Inspect",
    objective_id,
    task_id: "t2",
    inspect_report_id,
  });
  const inspect = h.reviewer.messages.find(
    (m) => m.assignment?.inspectReportId === inspect_report_id,
  )!;
  await expect(
    h.run("manage_session", {
      action: "review",
      session_id: h.reviewer.id,
      assignment_id: inspect.id,
      review_session_id: author.id,
    }),
  ).rejects.toThrow(/implementation/);

  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.call(h.reviewer, "finish_task", { summary: "Inspected" });
  h.endTurn(h.reviewer);
  await h.run("manage_session", {
    action: "rework",
    session_id: h.reviewer.id,
    report_id: h.tasks()[1].reportId,
    message: "Check again",
  });
  const assignment_id = h.tasks()[1].assignmentId;
  await expect(
    h.run("manage_session", {
      action: "review",
      session_id: h.reviewer.id,
      assignment_id,
      review_session_id: author.id,
    }),
  ).rejects.toThrow(/implementation/);
  expect(
    h.manager
      .reviewView(h.reviewer)
      .reviewAssignments?.some((a) => a.assignmentId === assignment_id),
  ).toBe(false);
});

it("releases an earlier silent commission when the next one settles first", async () => {
  const h = await setupReviewBoard();
  for (const task_id of ["t1", "t2"]) {
    await h.run("start_session", {
      title: task_id,
      cwd: "wt",
      task: task_id,
      objective_id,
      task_id,
      review_session_id: h.reviewer.id,
    });
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  }
  const [, first, second] = h.workers();
  await h.call(first, "finish_task", { summary: "A" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.call(second, "finish_task", { summary: "B" });
  const queued = h.reviewer.messages.find(
    (m) => m.status === "queued" && m.assignment?.reviewRoute,
  )!;
  expect(queued).toBeDefined();
  h.session(h.reviewer).emit("event", { kind: "text_delta", content: "Checking A." });
  h.endTurn(h.reviewer);
  await vi.advanceTimersByTimeAsync(0);
  expect(queued.status).toBe("done");
  await h.call(h.reviewer, "finish_task", {
    assignment_id: queued.id,
    summary: "B ready",
    verdict: "pass",
  });
  h.endTurn(h.reviewer);
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(h.tasks()[1].state).toBe("done");
  expect(h.manager.reviewView(first).pendingLeadReview).toBe(true);
});

it("keeps journal reports readable while a project is sealed", async () => {
  const h = await setupReviewBoard();
  await h.run("start_session", {
    title: "Author",
    cwd: "wt",
    task: "Check",
    objective_id,
    task_id: "t1",
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const author = h.workers()[1];
  await h.call(author, "finish_task", { summary: "Submitted text" });
  h.endTurn(author);
  h.endTurn(h.lead);
  const reportId = h.tasks()[0].reportId!;
  expect(h.manager.reviewView(author).pendingLeadReview).toBe(true);
  await h.manager.sealProject(h.project.id, "Complete");
  expect(h.manager.reviewView(author).pendingLeadReview).toBeUndefined();
  expect(h.manager.report(h.project.id, reportId).text).toBe("Submitted text");
});
