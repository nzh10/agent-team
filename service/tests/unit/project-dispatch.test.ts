import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLE_MS, START_SPACING_MS } from "../../src/project/manager";
import { messageWorker } from "./helpers/project-scenarios";
import { deferred } from "./helpers/async";
import { setupWorkerProject } from "./helpers/project-worker";
import { setupProjects, useRecoveryClock } from "./projectHarness";

beforeEach(useRecoveryClock);
afterEach(() => vi.useRealTimers());

const task = { title: "worker", task: "Check the parser" };

it("blocks a pending dialog but accepts a Lead message while the unfinished task shows Your turn", async () => {
  const { worker, lead, call, session, endTurn, frames } = await setupWorkerProject(task);
  const s = session(worker);
  const send = () =>
    call(lead, "manage_session", {
      action: "message",
      session_id: worker.id,
      message: "Check tests too",
    });
  const dialog = {
    workspaceId: worker.id,
    agentId: worker.resolveAgent()!.info.id,
    processGeneration: 1,
    requestId: "confirm-1",
  };
  s.emit("ui_dialog_request", dialog);
  expect(await call(lead, "project_status")).toContain("pending dialog waiting for the user");
  await expect(send()).rejects.toThrow("waiting for the user");
  s.emit("ui_dialog_resolved", dialog);

  const lastUpdate = () =>
    frames.filter((f) => f.type === "workspace_updated" && f.id === worker.id).at(-1);
  s.emit("event", { kind: "text_delta", content: "Parser checked." });
  endTurn(worker);
  expect(lastUpdate()?.awaitsUser).toBe(true);
  const unread = worker.unseen;
  expect(await call(lead, "project_status")).toContain(" — idle — last reply: Parser checked.");
  const delayed = await send();
  expect(delayed).toContain("starts are spaced out");
  expect(delayed).toMatch(/asynchronously.*\[From session .*after your turn ends/);
  expect(worker.hasQueuedInput).toBe(true);
  expect(lastUpdate()).toEqual({
    type: "workspace_updated",
    id: worker.id,
    reviewAssignments: [
      {
        assignmentId: worker.messages.find((m) => m.content === task.task)!.id,
        title: task.task,
        queued: false,
      },
    ],
  });
  expect(worker.getState().attention).toMatchObject({ unread, awaitsUser: false });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(s.sent).toEqual([
    "[From the project lead]\n\nCheck the parser",
    "[From the project lead]\n\nCheck tests too",
  ]);
  s.emit("event", { kind: "text_delta", content: "Tests passed." });
  endTurn(worker);
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(
    lead.messages.filter((m) => m.from?.workspaceId === worker.id).map((m) => m.content),
  ).toEqual([
    'No report on your message "Check tests too" (its turn ended).\n\nIts last reply:\n\nTests passed.',
  ]);
});

it("runs a Lead follow-up queued behind a reporting worker's user turn", async () => {
  const { worker, lead, call, session, endTurn } = await setupWorkerProject(task);
  await worker.sendMessage("Review this with me.");
  const message = messageWorker(call, lead, worker);
  expect(await message("Apply the review findings")).toContain("queued");
  endTurn(worker);
  await vi.advanceTimersByTimeAsync(0);
  expect(session(worker).sent.at(-1)).toBe("Review this with me.");
  endTurn(worker);
  await vi.advanceTimersByTimeAsync(0);
  expect(session(worker).sent.at(-1)).toBe("[From the project lead]\n\nApply the review findings");
  expect(worker.lastDelivered()[0].since).toBe(false);
  session(worker).emit("event", { kind: "text_delta", content: "Applied the findings." });
  endTurn(worker);
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(lead.messages.filter((m) => m.from?.role === "panel").map((m) => m.content)).toEqual([
    'No report on your message "Apply the review findings" (its turn ended).\n\nIts last reply:\n\nApplied the findings.',
  ]);
});

it.each(["user-created", "reporting switched off"])(
  "marks and protects an unreported worker (%s)",
  async (state) => {
    const { worker, lead, call, manager, host, project, endTurn } = await setupWorkerProject(task);
    endTurn(worker);
    const own =
      state === "user-created"
        ? host.createWorkspace("mine", worker.cwd, {
            projectId: project.id,
            role: "worker",
            unreported: true,
          })
        : worker;
    if (own === worker) manager.setReporting(worker.id, false);
    else host.addAgent(own, "A", "gpt-6-astra", "a", "c");

    expect(await call(lead, "project_status")).toContain(
      `- ${own.id} "${own.name}" (the user's own: does not report to you)`,
    );
    for (const [tool, args] of [
      ["manage_session", { action: "message", message: "Check tests too" }],
      ["stop_session", {}],
      ["manage_session", { action: "archive" }],
    ] as const) {
      await expect(call(lead, tool, { session_id: own.id, ...args })).rejects.toThrow(
        "the user's own session",
      );
    }
    expect(own.isArchived).toBe(false);
  },
);

it("reports waiting on background tasks in project_status while a worker's subagent runs", async () => {
  const { worker, lead, call, session, endTurn } = await setupWorkerProject(task);
  const s = session(worker);
  s.emit("event", { kind: "text_delta", content: "Waiting on independent review." });
  endTurn(worker);
  s.emit("runState", "waiting");

  const status = await call(lead, "project_status");
  expect(status).toContain(
    `- ${worker.id} "${worker.name}" in ${worker.cwd} — waiting on background tasks — last reply: Waiting on independent review.`,
  );
  expect(await call(lead, "read_session", { session_id: worker.id })).toContain(
    `— waiting on background tasks ·`,
  );

  s.emit("runState", "idle");
  expect(await call(lead, "project_status")).toContain(
    `- ${worker.id} "${worker.name}" in ${worker.cwd} — idle — last reply: Waiting on independent review.`,
  );
});

it("canonicalizes legacy ACP models in project dispatch, preserves effort precedence, and keeps legacy preset personas", async () => {
  const opus = "antigravity-acp/claude-opus-5-5";
  const opusHigh = "antigravity-acp/claude-opus-5-5-high";
  const flash = "antigravity-acp/gemini-3.8-flash";
  const h = setupProjects();
  h.host.modelOptions = () => [
    { id: opus, backend: "pi", label: "Claude Opus 5.5", effortLevels: ["low", "medium", "high"] },
    {
      id: flash,
      backend: "pi",
      label: "Gemini 3.8 Flash",
      effortLevels: ["low", "medium", "high"],
    },
  ];
  const defaults: { model: string; effort?: string; quota_details_in_context: boolean } = {
    model: opusHigh,
    quota_details_in_context: false,
  };
  h.host.projectDefaults = () => defaults;
  h.host.agentPresets = () => [
    { name: "Perseus", model: opusHigh, avatar: "avatars/Perseus.jpg", color: "#C0C0C0" },
    {
      name: "Careful",
      model: opusHigh,
      effort: "medium",
      avatar: "avatars/Allen.jpg",
      color: "#8AB4F8",
    },
    { name: "Fast", effort: "low", avatar: "avatars/Laffey.jpg", color: "#D8A0D8" },
  ];

  // Lead created from legacy project default stores canonical model and implied high effort.
  const { lead } = h.create("legacy-acp");
  expect(lead.resolveAgent()?.info.model).toBe(opus);
  expect(lead.resolveAgent()?.session.getState().config.effort).toBe("high");

  // project_status displays canonical model/presets without duplicate model+effort text.
  const status = await h.call(lead, "project_status");
  expect(status).toContain(`"Perseus" (${opus}, effort high)`);
  expect(status).toContain(`"Careful" (${opus}, effort medium)`);
  expect(status).not.toContain(opusHigh);

  // 1. Default worker inherits canonical model + implied high and matches legacy preset persona.
  await h.call(lead, "start_session", { cwd: h.root, title: "default", task: "t1" });
  expect(h.workers().at(-1)?.resolveAgent()?.info).toMatchObject({
    name: "Perseus",
    model: opus,
  });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("high");

  // 2. Explicit per-call effort wins over legacy -high suffix.
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "explicit-effort",
    task: "t2",
    model: opusHigh,
    effort: "low",
  });
  expect(h.workers().at(-1)?.resolveAgent()?.info.model).toBe(opus);
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("low");

  // 3. Named preset effort wins over project default and legacy suffix.
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "preset-effort",
    task: "t3",
    preset: "Careful",
  });
  expect(h.workers().at(-1)?.resolveAgent()?.info).toMatchObject({ name: "Careful", model: opus });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("medium");

  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "preset-over-default",
    task: "t4",
    preset: "Fast",
  });
  expect(h.workers().at(-1)?.resolveAgent()?.info).toMatchObject({ name: "Fast", model: opus });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("low");

  // 4. Explicit project default effort wins over legacy projects.model suffix.
  defaults.effort = "low";
  await h.call(lead, "start_session", { cwd: h.root, title: "project-effort", task: "t5" });
  expect(h.workers().at(-1)?.resolveAgent()?.info.model).toBe(opus);
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("low");

  // 5. Explicit legacy -high model request still supplies high when no per-call/preset effort is set.
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "legacy-explicit",
    task: "t6",
    model: opusHigh,
  });
  expect(h.workers().at(-1)?.resolveAgent()?.info).toMatchObject({ name: "Perseus", model: opus });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("high");

  // 6. Explicit canonical IDs retain the matching configured/preset implied effort.
  delete defaults.effort;
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "canonical-project-default",
    task: "t7",
    model: opus,
  });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("high");

  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "canonical-preset-default",
    task: "t8",
    preset: "Perseus",
    model: opus,
  });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("high");
});

const objective_id = "core/parser";
async function workBoard() {
  const h = setupProjects();
  const { lead, project } = h.create("handoff");
  const run = (name: string, args: Record<string, unknown>, id?: string) =>
    h
      .session(lead)
      .panelTools!.tools.find((t) => t.name === name)!
      .handler(args, undefined, id);
  await run("write_objective", { objective_id, title: "Parser", goal: "Ship" });
  await run("write_item", { action: "add", objective_id, tasks: ["scan", "parse", "test"] });
  const start = (args: Record<string, unknown>, id?: string) =>
    run("start_session", { ...task, cwd: "wt", ...args }, id);
  const manage = (args: Record<string, unknown>, id?: string) =>
    run("manage_session", { session_id: h.workers()[0].id, ...args }, id);
  const tasks = () => h.objectives()[0].tasks;
  const states = () => tasks().map((t) => t.state);
  return { ...h, lead, project, run, start, manage, tasks, states };
}

it("binds three tasks once and isolates partial verdicts from a revision and a reused label", async () => {
  const h = await workBoard();
  const args = { objective_id, task_ids: ["t1", "t2", "t3"] };
  await h.start(args, "launch");
  await h.start(args, "launch");
  expect(h.workers()).toHaveLength(1);
  const [w] = h.workers();
  const input = w.messages.find((m) => m.assignment)!;
  expect(h.tasks().map((t) => t.assignmentId)).toEqual(Array(3).fill(input.id));
  await h.call(w, "finish_task", { summary: "Parser ready" });
  const report_id = h.tasks()[0].reportId!;
  expect(h.session(h.lead).sent[0]).toContain(report_id);
  const accept = { action: "accept", task_ids: ["t1", "t2"] };
  await h.manage(accept, "accept-1");
  expect(h.states()).toEqual(["done", "done", "review"]);
  expect(h.session(w).sent).toHaveLength(1);
  await expect(
    h.manage({ action: "rework", report_id, task_ids: ["t2", "t3"], message: "test fails" }),
  ).rejects.toThrow(/conflicting/);
  const rework = { action: "rework", message: "test fails on empty input" };
  await h.manage(rework, "revise");
  expect(h.states()).toEqual(["done", "done", "doing"]);
  const next = w.messages.find((m) => m.id === h.tasks()[2].assignmentId)!;
  expect(next.assignment).toMatchObject({ reviewedReportId: report_id, taskIds: ["t3"] });
  expect(next.status).toBe("queued");
  h.endTurn(w);
  h.endTurn(h.lead);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session(w).sent.at(-1)).toContain(rework.message);
  await h.call(w, "finish_task", { summary: "Fixed" });
  const second = h.tasks()[2].reportId!;
  expect(second).not.toBe(report_id);
  expect(await h.manage(rework, "revise")).toContain(report_id);
  await expect(h.manage({ action: "accept", report_id })).rejects.toThrow(/stale/);
  expect(h.states()).toEqual(["done", "done", "review"]);
  await h.run("write_item", { action: "update", objective_id, item_id: "t3", remove: true });
  await h.run("write_item", { action: "add", objective_id, tasks: ["replacement"] });
  await h.manage({ action: "message", objective_id, task_id: "t3", message: "replacement" });
  h.endTurn(w);
  await vi.advanceTimersByTimeAsync(0);
  await h.call(w, "finish_task", { summary: "new delivery" });
  await expect(h.manage({ action: "accept", report_id: second })).rejects.toThrow(/stale/);
  expect(h.tasks()[2]).toMatchObject({ text: "replacement", state: "review" });
});

it("keeps a supplement bound until delivery and a later question independent of other doing work", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [w] = h.workers();
  const finish = (summary: string) => h.call(w, "finish_task", { summary });
  await finish("first");
  await h.manage({ action: "accept" });
  await h.manage({ action: "message", objective_id, task_ids: ["t2"], message: "second" });
  await h.manage({ action: "message", message: "also handle comments" });
  h.endTurn(w);
  await vi.advanceTimersByTimeAsync(0);
  h.endTurn(w);
  await vi.advanceTimersByTimeAsync(0);
  expect(w.lastDelivered()[0].input.content).toBe("also handle comments");
  await h.call(w, "report_progress", { text: "grammar unclear" });
  expect(w.lastDelivered()[0].answered).toBe(false);
  await finish("second");
  expect(h.states()).toEqual(["done", "review", "todo"]);
  await h.call(w, "write_item", {
    action: "update",
    objective_id,
    item_id: "t3",
    task_state: "doing",
  });
  await h.manage({ action: "message", message: "what compiler?" });
  h.endTurn(w);
  await vi.advanceTimersByTimeAsync(0);
  await finish("clang");
  expect(w.lastDelivered()[0]).toMatchObject({
    answered: true,
    input: { content: "what compiler?" },
  });
  expect(h.states()).toEqual(["done", "review", "doing"]);
});

it("validates whole selections before dispatch or report, and reviews issues without closing them", async () => {
  const h = await workBoard();
  await h.run("write_issue_group", { module: "parser", title: "Parser" });
  await h.run("write_issues", { issues: [{ id: "bug", module: "parser", text: "empty input" }] });
  await expect(h.start({ task_ids: ["t1"], issue_ids: ["bug"] })).rejects.toThrow(/objective_id/);
  await expect(h.start({ objective_id, task_ids: ["t1", "t9"] })).rejects.toThrow(/t9/);
  await expect(
    h.start({ objective_id, task_ids: ["t1"], issue_ids: ["bug", "missing"] }),
  ).rejects.toThrow(/missing/);
  expect(h.workers()).toHaveLength(0);
  await h.start({ objective_id, task_ids: ["t1", "t2"], issue_ids: ["bug"] });
  const [w] = h.workers();
  const finish = (args: Record<string, unknown>) =>
    h.call(w, "finish_task", { summary: "ready", ...args });
  await expect(finish({ task_ids: ["t1", "t3"] })).rejects.toThrow(/task_ids \(t3\).*t1, t2/);
  await expect(finish({ issue_ids: ["missing"] })).rejects.toThrow(/issue_ids \(missing\).*bug/);
  expect(h.lead.messages.filter((m) => m.reportKind)).toHaveLength(0);
  await finish({ task_ids: ["t1"] });
  expect(h.states()).toEqual(["review", "doing", "todo"]);
  await finish({});
  await expect(h.manage({ action: "accept" })).rejects.toThrow(/report_id/);
  expect(
    await h.manage({ action: "accept", report_id: h.tasks()[1].reportId, issue_ids: ["bug"] }),
  ).toContain("Still pending Lead review: " + objective_id + " t2");
  expect(h.manager.reviewView(w).pendingReviewItems).toContainEqual({
    reportId: h.tasks()[1].reportId,
    taskIds: ["t2"],
    issueIds: [],
  });
  expect(h.states()).toEqual(["review", "review", "todo"]);
  expect(await h.run("list_issues", {})).toContain("empty input");
  await expect(
    h.manage({ action: "accept", report_id: h.tasks()[1].reportId, issue_ids: ["bug"] }),
  ).rejects.toThrow(/conflicting/);
});

it("requires a choice between delivered assignments and reports work removed mid-turn", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [w] = h.workers();
  await h.manage({ action: "message", objective_id, task_id: "t2", message: "more" });
  h.endTurn(w);
  await vi.advanceTimersByTimeAsync(0);
  await expect(h.call(w, "finish_task", { summary: "both?" })).rejects.toThrow(/t1.*t2/);
  await h.run("write_item", { action: "update", objective_id, item_id: "t1", remove: true });
  expect(await h.call(w, "finish_task", { summary: "gone", task_ids: ["t1"] })).toMatch(
    /Skipped.*t1/,
  );
  await h.run("delete_objective", { objective_id });
  expect(await h.call(w, "finish_task", { summary: "also gone" })).toMatch(/Skipped.*t2/);
  expect(h.lead.messages.filter((m) => m.reportKind).map((m) => m.content)).toEqual([
    "gone",
    "also gone",
  ]);
});

it("returns cancelled queued rework to review and never requeues its retry", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [w] = h.workers();
  await h.call(w, "finish_task", { summary: "first" });
  const report_id = h.tasks()[0].reportId;
  const revise = { action: "rework", report_id, message: "missing criterion" };
  await h.manage(revise, "return");
  expect(w.cancelQueued(h.tasks()[0].assignmentId!)).toBe(true);
  await h.manager.drainInbox(h.project.id, false);
  expect(h.tasks()[0]).toMatchObject({ state: "review", reportId: report_id });
  expect(await h.manage(revise, "return")).toContain("cancelled");
  expect(w.hasQueuedInput).toBe(false);
  await h.manage({ action: "accept", report_id });
  expect(h.tasks()[0].state).toBe("done");
});

it("does not deliver stopped work through a later ordinary follow-up", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [w] = h.workers();
  await h.run("stop_session", { session_id: w.id });
  h.endTurn(w);
  await h.manage({ action: "message", message: "what compiler?" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(w.lastDelivered()[0].input.content).toBe("what compiler?");
  await h.call(w, "finish_task", { summary: "clang" });
  expect(h.tasks()[0].state).toBe("doing");
  await h.manage({ action: "message", objective_id, task_id: "t1", message: "Resume the parser" });
  expect(w.hasQueuedInput).toBe(true);
});

it("rejects rework on a replaced issue even when the label is reused", async () => {
  const h = await workBoard();
  await h.run("write_issue_group", { module: "parser", title: "Parser" });
  const create = (text: string) =>
    h.run("write_issues", { issues: [{ id: "bug", module: "parser", text }] });
  await create("first");
  await h.start({ issue_ids: ["bug"] });
  await h.call(h.workers()[0], "finish_task", { summary: "investigated" });
  await h.run("close_issues", { ids: ["bug"], fixed_by: "obsolete" });
  await create("replacement");
  await expect(h.manage({ action: "rework", message: "recheck" })).rejects.toThrow(/stale/);
});

it("hands a claim to an independent reviewer and returns exact counterevidence only", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [author] = h.workers();
  const claim = "  Handles all inputs.\nCriterion: reject an empty string.\n";
  await h.call(author, "finish_task", { summary: claim });
  const report_id = h.tasks()[0].reportId!;
  h.endTurn(h.lead);
  await author.sendMessage("private author discussion");
  await h.start({ inspect_report_id: report_id, title: "reviewer", task: "Verify independently" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const reviewer = h.workers()[1];
  const inspection = h.session(reviewer).sent[0];
  expect(inspection).toContain(claim);
  expect(inspection).toContain("t1 scan");
  expect(inspection).not.toContain("private author discussion");
  const counter = "Exception at sample 42\n\n  expected rejection.\n";
  await h.call(reviewer, "finish_task", { summary: counter });
  const evidence_report_id = h.lead.messages
    .find((m) => m.content === counter)!
    .id.slice("report-".length);
  await expect(
    h.manage({ action: "rework", report_id, message: "Check", evidence_report_id: "missing" }),
  ).rejects.toThrow(/unavailable/);
  expect(h.tasks()[0].state).toBe("review");
  await h.manage(
    { action: "rework", report_id, evidence_report_id, message: "Fix sample 42" },
    "return-evidence",
  );
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(0);
  h.endTurn(author);
  await vi.advanceTimersByTimeAsync(0);
  const returned = h.session(author).sent.at(-1)!;
  expect(returned).toContain(counter);

  expect(returned).not.toContain(claim);
  expect(returned).not.toContain("Goal: Ship");
  expect(
    JSON.parse(await h.call(author, "current_task", { report_id: evidence_report_id })),
  ).toMatchObject({ text: counter, next_offset: null });
  await h.manage(
    { action: "rework", report_id, evidence_report_id, message: "Fix sample 42" },
    "return-evidence",
  );
  expect(
    author.messages.filter((m) => m.assignment?.evidenceReportId === evidence_report_id),
  ).toHaveLength(1);
});

it("pages only delivered evidence and rechecks project, source and isolated recipient access", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [author] = h.workers();
  const summary = "a".repeat(4095) + "🦉" + "界".repeat(5300) + "tail";
  await h.call(author, "finish_task", { summary });
  const report_id = h.tasks()[0].reportId!;
  const other = h.create("other");
  await expect(
    h.call(other.lead, "start_session", { ...task, cwd: "wt", inspect_report_id: report_id }),
  ).rejects.toThrow(/unavailable/);
  expect(h.workers()).toHaveLength(1);
  await h.start({ isolated: true, inspect_report_id: report_id });
  const target = h.workers()[1];
  const read = h.session(target).panelTools!.tools.find((t) => t.name === "current_task")!;
  await expect(read.handler({ report_id })).rejects.toThrow(/delivered/);
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const prompt = h.session(target).sent[0];
  expect(prompt).toContain("Excerpt");
  expect(prompt).toContain(report_id);
  expect(prompt).not.toMatch(/tail|Goal: Ship/);
  // The Lead's transcript can be cold or unavailable without blocking journal pages.
  const load = h.host.loadWorkspace.bind(h.host);
  h.host.loadWorkspace = (w) => w !== h.lead && load(w);
  let text = "",
    offset: number | null = 0;
  do {
    const page = JSON.parse(await read.handler({ report_id, offset })) as {
      text: string;
      next_offset: number | null;
    };
    expect(page.text).not.toMatch(/[\uD800-\uDFFF]/u);
    text += page.text;
    offset = page.next_offset;
  } while (offset !== null);
  expect(text).toBe(summary);
  h.host.loadWorkspace = load;
  expect(h.manager.toolsFor(target).tools.map((t) => t.name)).not.toContain("read_session");
  await expect(read.handler({ report_id: "other" })).rejects.toThrow(/delivered/);
  const aside = h.host.createWorkspace("Aside", h.root, author.projectLink!);
  aside.aside = {
    parentWorkspaceId: target.id,
    anchorMessageId: "m",
    anchor: { messageId: "m", author: "You", content: "q" },
    advisors: {},
  };
  expect(h.manager.toolsFor(aside).tools.map((t) => t.name)).not.toContain("current_task");
  h.manager.setReporting(author.id, false);
  await expect(read.handler({ report_id })).rejects.toThrow(/unavailable/);
  h.manager.setReporting(target.id, false);
  await expect(read.handler({ report_id })).rejects.toThrow(/access unavailable/);
});

it("keeps linked note versions and changes separate from unchanged background", async () => {
  const h = await workBoard();
  const note = (content: string, expected_version: string | null = null) =>
    h.run("write_note", { slug: "plan", content, expected_version });
  const old = (JSON.parse(await note("first draft")) as { version: string }).version;
  await h.run("write_note", { slug: "unlinked", content: "private note", expected_version: null });
  await h.run("write_objective", { objective_id, notes: "note:plan@" + old });
  await h.run("write_item", { action: "add", objective_id, decisions: ["format?", "pending?"] });
  await h.run("write_item", { action: "update", objective_id, item_id: "d1", outcome: "UTF-8" });
  await h.run("write_issue_group", {
    module: "parser",
    title: "parser",
    objective_ids: [objective_id],
  });
  await h.run("write_issues", { issues: [{ module: "parser", id: "bug", text: "empty stream" }] });
  await h.start({ objective_id, task_id: "t1" });
  const [w] = h.workers();
  const first = h.session(w).sent[0];
  expect(first).toContain("Goal: Ship");
  expect(first).toContain("UTF-8");
  expect(first).toContain("empty stream");
  expect(first).toContain(old);
  expect(first).not.toMatch(/private note|pending\?/);
  await h.call(w, "finish_task", { summary: "claim" });
  const current = (JSON.parse(await note("amended draft", old)) as { version: string }).version;
  await h.run("write_objective", { objective_id, notes: "note:plan@" + current });
  await h.manage({ action: "rework", message: "Adapt" });
  h.endTurn(w);
  await vi.advanceTimersByTimeAsync(0);
  const delta = h.session(w).sent.at(-1)!;
  expect(delta).toContain(current);
  expect(delta).toContain("changed since referenced " + old);
  expect(delta).toContain("amended draft");
  expect(delta).not.toMatch(/UTF-8|Goal: Ship|empty stream|first draft/);
  h.endTurn(w);
  expect(w.clearContext(w.resolveAgent()!.info.id)).toBe(true);
  expect(await h.call(w, "current_task")).toContain("claim");
  await h.manage({ action: "message", objective_id, task_ids: ["t2"], message: "After clear" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(w).sent.at(-1)).toContain("Goal: Ship");
});

it.each(["compact", "outcome_unknown"])(
  "rebuilds queued scope across %s without replay",
  async (boundary) => {
    const h = await workBoard();
    await h.start({ objective_id, task_id: "t1" });
    const [w] = h.workers();
    await h.manage({ action: "message", objective_id, task_id: "t2", message: "next" });
    if (boundary === "compact") {
      h.session(w).emit("event", {
        kind: "compact",
        phase: "completed",
        content: "Context compacted",
        context: null,
      });
    } else {
      w.messages.find((m) => m.id === h.tasks()[0].assignmentId)!.status = "outcome_unknown";
    }
    h.endTurn(w);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.session(w).sent).toHaveLength(2);
    expect(h.session(w).sent[1]).toContain("Goal: Ship");
  },
);

it("never delivers a replacement label to the original isolated assignee", async () => {
  const h = await workBoard();
  await h.start({ isolated: true });
  const [w] = h.workers();
  await h.manage({ action: "message", objective_id, task_id: "t3", message: "verify" });
  await h.run("write_item", { action: "update", objective_id, item_id: "t3", remove: true });
  await h.run("write_item", { action: "add", objective_id, tasks: ["replacement task"] });
  h.endTurn(w);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session(w).sent.join(" ")).not.toContain("replacement task");
  expect(await h.call(w, "current_task")).not.toContain("replacement task");
});

it("preserves the reported task criterion even after its text changes", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  await h.call(h.workers()[0], "finish_task", { summary: "done" });
  await h.run("write_item", {
    action: "update",
    objective_id,
    item_id: "t1",
    text: "changed criterion",
  });
  await h.start({});
  const reviewer = h.workers()[1];
  await h.manage({
    action: "message",
    session_id: reviewer.id,
    message: "Inspect",
    inspect_report_id: h.tasks()[0].reportId,
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  h.endTurn(reviewer);
  await vi.advanceTimersByTimeAsync(0);
  const prompt = h.session(reviewer).sent.at(-1);
  expect(prompt).toContain("t1 scan");
  expect(prompt).not.toContain("changed criterion");
});

it("inspects the reported issue even without an objective or new task", async () => {
  const h = await workBoard();
  await h.run("write_issue_group", { module: "parser", title: "parser" });
  await h.run("write_issues", { issues: [{ module: "parser", id: "bug", text: "empty stream" }] });
  await h.start({ issue_ids: ["bug"] });
  await h.call(h.workers()[0], "finish_task", { summary: "fixed" });
  const id = h.lead.messages.find((m) => m.reportKind === "final")!.id.slice("report-".length);
  await h.start({ inspect_report_id: id });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(h.workers()[1]).sent[0]).toMatch(/bug.*empty stream/);
});

it("rechecks a queued inspection grant on an existing session before sending", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [author] = h.workers();
  await h.call(author, "finish_task", { summary: "evidence" });
  await h.start({ isolated: true });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const reviewer = h.workers()[1];
  const inspect = {
    action: "message",
    session_id: reviewer.id,
    message: "Inspect",
    inspect_report_id: h.tasks()[0].reportId,
  };
  await h.manage(inspect);
  h.manager.setReporting(author.id, false);
  h.endTurn(reviewer);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.session(reviewer).sent).toHaveLength(1);
  expect(reviewer.messages.find((m) => m.content === "Inspect")?.status).toBe("error");
  await expect(h.manage(inspect)).rejects.toThrow(/unavailable/);
});

it("sends bounded attributed references from the delivered assignment through short sign-off", async () => {
  const h = await workBoard();
  await h.start({ isolated: true });
  const [w] = h.workers();
  h.endTurn(w);
  await w.sendMessage("pre-assignment discussion");
  await h.call(w, "finish_task", { summary: "prior work settled" });
  h.endTurn(w);
  h.endTurn(h.lead);
  await h.manage({
    action: "message",
    message: "Check the parser",
    objective_id,
    task_ids: ["t1", "t2"],
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  h.endTurn(w);
  expect(h.manager.awaitsUser(w)).toBe(true);
  const correction = "Do not modify the grammar. " + "x".repeat(3500);
  await w.sendMessage(correction);
  h.session(w).emit("event", { kind: "text_delta", content: "Ready for your review." });
  h.endTurn(w);
  const origin = w.messages.find((m) => m.content === correction)!;
  expect(h.manager.awaitsUser(w)).toBe(false);
  await h.call(w, "report_progress", { text: "Need a decision." });
  expect(h.manager.awaitsUser(w)).toBe(false);
  h.endTurn(h.lead);
  await w.sendMessage("ok");
  await h.call(w, "finish_task", { summary: "first", task_ids: ["t1"] });
  h.endTurn(w);
  const prompt = h.session(h.lead).sent.at(-1)!;
  expect(prompt).toContain("Do not modify the grammar.");
  expect(prompt).toContain('"ok"');
  expect(prompt).toContain(w.id);
  expect(prompt).toContain(w.resolveAgent()!.info.id);
  expect(prompt).toContain(origin.id);
  expect(prompt).not.toMatch(/pre-assignment discussion|x{181}/);
  expect(origin.from).toBeUndefined();
  expect(await h.run("read_session", { session_id: w.id, around: origin.id })).toContain(
    "Do not modify the grammar.",
  );
  expect(h.manager.awaitsUser(w)).toBe(false);
  expect(h.manager.reviewView(w).pendingLeadReview).toBe(true);
  await h.call(w, "finish_task", { summary: "rest" });
  expect(h.manager.awaitsUser(w)).toBe(false);
  expect(h.manager.reviewView(w).pendingLeadReview).toBe(true);
  await h.manage({ action: "accept", report_id: h.tasks()[0].reportId });
  expect(h.manager.reviewView(w).pendingLeadReview).toBe(true);
  await h.manage({ action: "accept", report_id: h.tasks()[1].reportId });
  expect(h.manager.reviewView(w).pendingLeadReview).toBeUndefined();
});

it("clears prior Review when a new Lead assignment takes over and reports cleanly", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [w] = h.workers();
  h.endTurn(w);
  expect(h.manager.awaitsUser(w)).toBe(true);
  await w.sendMessage("Please revise the first task");
  h.session(w).emit("event", { kind: "text_delta", content: "First change ready" });
  h.endTurn(w);
  expect(h.manager.awaitsUser(w)).toBe(false);
  await h.manage({ action: "message", objective_id, task_id: "t2", message: "Second task" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.call(w, "finish_task", { summary: "second only", task_ids: ["t2"] });
  h.endTurn(w);
  expect(h.session(h.lead).sent[0]).not.toContain("Please revise");
  expect(h.manager.awaitsUser(w)).toBe(false);
  h.endTurn(h.lead);
  expect(await h.manage({ action: "archive" })).toContain("Archived");
  expect(w.isArchived).toBe(true);
});

it.each(["user release", "unbound Lead question"])(
  "keeps a suspended assignment separate on %s",
  async (action) => {
    const h = await workBoard();
    await h.start({ objective_id, task_id: "t1" });
    const [w] = h.workers();
    h.endTurn(w);
    await w.sendMessage("keep ABI");
    h.endTurn(w);
    await h.manage({ action: "message", objective_id, task_id: "t2", message: "Second" });
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    await h.call(w, "finish_task", { summary: "second", task_ids: ["t2"] });
    h.endTurn(w);
    h.endTurn(h.lead);
    if (action === "user release") {
      await w.sendMessage("t1 approved, report back");
      await h.call(w, "finish_task", { summary: "first", task_ids: ["t1"] });
      h.endTurn(w);
      expect(h.session(h.lead).sent.at(-1)).toContain("t1 approved");
      expect(h.manager.awaitsUser(w)).toBe(false);
    } else {
      await h.manage({ action: "message", message: "What compiler?" });
      await vi.advanceTimersByTimeAsync(START_SPACING_MS);
      await h.call(w, "finish_task", { summary: "clang" });
      h.endTurn(w);
      expect(h.tasks()[0].state).toBe("doing");
      expect(h.manager.awaitsUser(w)).toBe(false);
    }
  },
);

it("keeps the initial task awaiting user review after a clean restart continuation", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [w] = h.workers();
  h.session(w).emit("event", { kind: "text_delta", content: "First pass" });
  w.abortAll("restart");
  const back = h.restart(w);
  h.manager.recheckWorkers();
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(h.session(back).sent.at(-1)).toContain("Carry on");
  h.session(back).emit("event", { kind: "text_delta", content: "Ready for review" });
  h.endTurn(back);
  expect(h.manager.awaitsUser(back)).toBe(true);
});

it("drops the Lead review cue when project deletion releases a worker", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [w] = h.workers();
  await h.call(w, "finish_task", { summary: "done" });
  expect(h.manager.reviewView(w).pendingLeadReview).toBe(true);
  await h.manager.delete(h.project.id);
  expect(h.manager.reviewView(w).pendingLeadReview).toBeUndefined();
});

it("resolves issue handoffs and fences evidence by membership and issue instance", async () => {
  const h = await workBoard();
  await h.run("write_issue_group", { module: "parser", title: "Parser" });
  await h.run("write_issues", { issues: [{ module: "parser", id: "bug", text: "empty stream" }] });
  await h.start({ objective_id, task_id: "t1", issue_ids: ["bug"] });
  const [author] = h.workers();
  await h.call(author, "finish_task", { summary: "original" });
  h.endTurn(author);
  h.endTurn(h.lead);
  const report_id = h.tasks()[0].reportId!;
  await h.start({ inspect_report_id: report_id, task: "Verify" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const reviewer = h.workers()[1];
  await h.call(reviewer, "finish_task", { summary: "counterexample" });
  const receipt = h.lead.messages.find((m) => m.content === "counterexample")!;
  h.endTurn(reviewer);
  h.endTurn(h.lead);
  await h.manage({
    action: "rework",
    report_id,
    message: "Fix",
    evidence_report_id: receipt.id.slice(7),
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  h.saveAll();
  const activity = () => h.manager.activity(h.project.id, { issue: "bug" });
  const work = await activity();
  expect(work.map((e) => e.kind)).toEqual(["rework", "report", "inspect", "report", "dispatch"]);
  expect(work[0].links).toMatchObject([
    { kind: "dispatch", workspaceId: author.id, messageId: h.tasks()[0].assignmentId },
    { kind: "reviewed", workspaceId: h.lead.id, messageId: "report-" + report_id },
    { kind: "evidence", workspaceId: h.lead.id, messageId: receipt.id },
  ]);
  h.manager.setReporting(reviewer.id, false);
  expect((await activity())[0].links[2]).toMatchObject({ state: "unavailable" });
  await h.run("close_issues", { ids: ["bug"], fixed_by: "replaced" });
  await h.run("write_issues", { issues: [{ module: "parser", id: "bug", text: "other" }] });
  expect(await activity()).toEqual([]);
});

it("revalidates cited evidence at the cold write boundary", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [author] = h.workers();
  await h.call(author, "finish_task", { summary: "revocable evidence" });
  await h.start({ inspect_report_id: h.tasks()[0].reportId });
  const reviewer = h.workers()[1];
  const backend = h.session(reviewer);
  const gate = deferred();
  const opening = deferred();
  const send = backend.send.bind(backend);
  Object.assign(backend, {
    async send(input: string, hooks: import("../../src/session/types").SendHooks) {
      opening.resolve();
      await gate.promise;
      hooks.onBeforeWrite?.({
        inputId: reviewer.messages.find((m) => m.assignment)!.id,
        generation: 1,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      await send(input);
    },
  });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await opening.promise;
  h.manager.setReporting(author.id, false);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(backend.sent).toEqual([]);
  expect(reviewer.messages.find((m) => m.assignment)?.status).toBe("error");
});

it("releases dropped queued rework on removal of the last agent", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [worker] = h.workers();
  await h.call(worker, "finish_task", { summary: "first" });
  const report_id = h.tasks()[0].reportId;
  await h.manage({ action: "rework", report_id, message: "retry" });
  expect(worker.removeAgent(worker.resolveAgent()!.info.id)).toEqual([h.tasks()[0].assignmentId]);
  await h.manage({ action: "accept", report_id });
  expect(h.tasks()[0].state).toBe("done");
});

it("does not attribute an old verdict to a recreated objective", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  await h.call(h.workers()[0], "finish_task", { summary: "first" });
  await h.manage({ action: "accept" });
  h.saveAll();
  const timeline = () => h.manager.activity(h.project.id, { objective: objective_id });
  expect((await timeline())[0].kind).toBe("accept");
  await h.run("delete_objective", { objective_id });
  await h.run("write_objective", { objective_id, title: "Replacement", goal: "Do other work" });
  await h.run("write_item", { objective_id, action: "add", tasks: ["different"] });
  expect(await timeline()).toEqual([]);
  expect(await h.manager.activity(h.project.id, "summary")).toEqual([]);
});

it("resumes explicitly stopped tasks in an evicted archive without a prior read", async () => {
  const h = await workBoard();
  await h.start({ objective_id, task_id: "t1" });
  const [worker] = h.workers();
  await h.run("stop_session", { session_id: worker.id });
  h.endTurn(worker);
  await h.manage({ action: "archive" });
  h.store(worker, worker.messages);
  await h.manage({ action: "message", objective_id, task_id: "t1", message: "resume" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(h.session(worker).sent.at(-1)).toContain("resume");
});

it("explains strict issue_ids, unscoped Lead assignment_id, and multi-assignment finish_task errors", async () => {
  const h = await workBoard();
  await h.run("write_issue_group", { module: "parser", title: "Parser" });
  await h.run("write_issues", {
    issues: [
      { id: "linked-1", module: "parser", text: "linked issue", objective_ids: [objective_id] },
    ],
  });
  await h.start({ objective_id, task_ids: ["t1", "t2"] });
  const [scoped] = h.workers();
  const scopedId = scoped.messages.find((m) => m.assignment)?.id;
  await expect(
    h.call(scoped, "finish_task", {
      objective_id,
      task_ids: ["t1", "t2"],
      issue_ids: ["linked-1"],
      summary: "done",
    }),
  ).rejects.toThrow(/not independently assigned.*omit issue_ids/i);
  await expect(
    h.call(scoped, "finish_task", { assignment_id: "missing-id", summary: "done" }),
  ).rejects.toThrow(/Unknown or already settled assignment_id "missing-id"/);
  await h.call(scoped, "finish_task", { summary: "done" });
  // Settled scoped assignment_id must not downgrade into an unscoped report.
  await expect(
    h.call(scoped, "finish_task", { assignment_id: scopedId, summary: "duplicate" }),
  ).rejects.toThrow(/No outstanding scoped assignment is delivered.*Omit assignment_id/);

  // Multiple outstanding assignments: combining tasks across assignments explains one-at-a-time.
  await h.start({ title: "Multi", objective_id, task_id: "t3" });
  const multi = h.workers()[1];
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await h.run("write_item", { action: "add", objective_id, tasks: ["fourth"] });
  await h.manage({
    action: "message",
    session_id: multi.id,
    objective_id,
    task_id: "t4",
    message: "also t4",
  });
  h.endTurn(multi);
  await vi.advanceTimersByTimeAsync(0);
  await expect(
    h.call(multi, "finish_task", { task_ids: ["t3", "t4"], summary: "both" }),
  ).rejects.toThrow(/No single outstanding assignment covers that selection/);

  // Unscoped free-form start and unscoped Lead message accept their own Lead input ID as assignment_id.
  await h.start({ title: "Freeform" });
  const free = h.workers()[2];
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  const freeStartId = free.messages.find((m) => m.from?.role === "lead")!.id;
  await expect(
    h.call(free, "finish_task", {
      assignment_id: freeStartId,
      task_ids: ["t1"],
      summary: "wrong filter",
    }),
  ).rejects.toThrow(/No outstanding scoped assignment is delivered/);
  expect(
    await h.call(free, "finish_task", { assignment_id: freeStartId, summary: "triage complete" }),
  ).toBe("Reported to the lead.");

  await h.manage({ action: "message", session_id: free.id, message: "follow-up check" });
  h.endTurn(free);
  await vi.advanceTimersByTimeAsync(0);
  const followUpId = free.messages.filter((m) => m.from?.role === "lead").at(-1)!.id;
  // Stale finished unscoped Lead ID must not silently finish a newer follow-up request.
  await expect(
    h.call(free, "finish_task", { assignment_id: freeStartId, summary: "stale A" }),
  ).rejects.toThrow(/No outstanding scoped assignment is delivered/);
  expect(free.findMessage(followUpId)?.workerInput?.finished).toBeUndefined();
  expect(
    await h.call(free, "finish_task", {
      assignment_id: followUpId,
      objective_id,
      progress: "Freeform progress note",
      summary: "follow-up complete",
    }),
  ).toBe("Reported to the lead.");

  // An unscoped supplement inside a scoped assignment must not downgrade that scoped assignment.
  await h.manage({ action: "message", session_id: multi.id, message: "clarification" });
  h.endTurn(multi);
  await vi.advanceTimersByTimeAsync(0);
  const supplementId = multi.messages.filter((m) => m.from?.role === "lead").at(-1)!.id;
  await expect(
    h.call(multi, "finish_task", { assignment_id: supplementId, summary: "bypass" }),
  ).rejects.toThrow(/Unknown or already settled assignment_id/);
});
