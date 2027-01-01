import { readFileSync, writeFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectManager } from "../../src/project/manager";
import { workspaceCallbacks } from "./helpers/workspace-fixture";
import { ReportJournalStore } from "../../src/project/report-journal";
import { historyOf, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { piFrames } from "../snap/pi-wire";
import { setupProjects, withTask, failNetwork, useRecoveryClock } from "./projectHarness";
import { startTaskWorker } from "./helpers/project-worker";

const closeRestoredManagers = new Set<() => void>();
afterEach(() => {
  for (const close of closeRestoredManagers) close();
  closeRestoredManagers.clear();
});

async function reportFixture() {
  const f = setupProjects();
  let manager = f.manager;
  let online = true;
  f.host.isLeadOnline = () => online;
  const save = (w: Workspace) => {
    saveWorkspace(f.base, w.getState(), w.takeChanged());
    saveIndex(f.base, [...f.workspaces.keys()]);
    f.host.history.changed();
  };
  f.host.saveWorkspaceNow = save;
  const { lead, project } = f.create("journal");
  await withTask(f.call, lead);
  const original = f.objectives()[0];
  const worker = await startTaskWorker(f, lead, { title: "worker", task: "implement" });
  const projectDir = path.join(f.base, "projects", project.id);
  const inboxFile = path.join(projectDir, "inbox.json");
  const journal = () => new ReportJournalStore().load(projectDir);
  const firstReport = () => journal()[0];
  // Emulate a pre-upgrade compaction: only the Lead receipt still holds text.
  const compactLegacyFirst = () => {
    const snapshot = JSON.parse(readFileSync(inboxFile, "utf8")) as {
      entries: ReturnType<typeof journal>;
    };
    snapshot.entries[0].payload = {};
    snapshot.entries[0].source!.digest = "0".repeat(64);
    writeFileSync(inboxFile, JSON.stringify(snapshot));
  };
  const restart = () => {
    for (const w of f.workspaces.values()) void w.dispose();
    f.workspaces.clear();
    manager.close();
    manager = new ProjectManager(f.base, f.host);
    const callbacks = (id: string): WorkspaceCallbacks => ({
      ...workspaceCallbacks,
      onSaveNow: () => save(f.workspaces.get(id)!),
      canDispatch: (w) => manager.get(w.projectLink!.projectId)?.status === "active",
      onReportDeliveryState: (reportId, state, meta) =>
        manager.mirrorReportDelivery(f.workspaces.get(id)!, reportId, state, meta),
    });
    for (const state of loadAll(f.base)) {
      const w = Workspace.fromState(state, f.registry, callbacks(state.id));
      f.workspaces.set(w.id, w);
      for (const entry of w.agents.values()) entry.session.setPanelTools?.(manager.toolsFor(w));
    }
    const leadAfter = f.workspaces.get(lead.id)!;
    const restoredManager = manager;
    return {
      manager: restoredManager,
      lead: leadAfter,
      drain: (dispatch?: boolean) => restoredManager.drainInbox(project.id, dispatch),
      get session() {
        return f.session(leadAfter);
      },
    };
  };
  const call = (w: Workspace, name: string, args: Record<string, unknown> = {}, id?: string) =>
    f
      .session(w)
      .panelTools!.tools.find((tool) => tool.name === name)!
      .handler(args, undefined, id);
  const stageQueuedReport = async () => {
    const finish = piFrames("panel-tools-roundtrip").find(
      (f) => f.type === "tool_execution_start" && f.toolName === "finish_task",
    )!;
    online = false;
    await call(
      worker,
      "finish_task",
      finish.args as Record<string, unknown>,
      finish.toolCallId as string,
    );
    const next = restart();
    online = true;
    await next.drain(false);
    return next;
  };
  closeRestoredManagers.add(() => manager.close());
  save(lead);
  save(worker);
  return {
    ...f,
    lead,
    worker,
    project,
    original,
    invoke: call,
    stageQueuedReport,
    compactLegacyFirst,
    inboxFile,
    firstReport,
    journal,
    restart,
    save,
  };
}

describe("Report outbox crash boundaries", () => {
  it("does not drain a stale queue row when the durable journal already records an uncertain outcome", async () => {
    const f = await reportFixture();
    await f.stageQueuedReport();
    const report = f.firstReport();
    const journal = new ReportJournalStore();
    journal.load(path.dirname(f.inboxFile));
    journal.updateLeadDelivery(report.reportId, { state: "outcome_unknown" });
    const after = f.restart();
    await after.drain();
    expect(after.session.sent).toHaveLength(0);
    expect(after.lead.findMessage(report.leadMessageId)?.status).toBe("outcome_unknown");
  });
});

it("recovers a saved verdict before its TOML update and keeps the original target on retry", async () => {
  const h = await reportFixture();
  const dir = path.dirname(h.inboxFile);
  const file = path.join(dir, "objectives", "core", "modules.toml");
  await h.invoke(h.worker, "finish_task", { summary: "First" }, "finish-1");
  const before = readFileSync(file);
  const first = h.firstReport();
  const accept = { action: "accept", session_id: h.worker.id };
  await h.invoke(h.lead, "manage_session", accept, "accept-1");
  h.save(h.lead);
  const journal = new ReportJournalStore();
  journal.load(dir);
  const verdict = journal.workActions().find((a) => a.callId === "accept-1")!;
  expect(verdict).toMatchObject({ reportId: first.reportId, taskIds: ["t1"] });
  // Restore the two files at the boundary after saving the verdict.
  writeFileSync(file, before);
  journal.saveAction({ ...verdict, state: "pending" });
  const { lead, drain } = h.restart();
  await drain(false);
  expect(readFileSync(file, "utf8")).toContain('state = "done"');
  const worker = h.workspaces.get(h.worker.id)!;
  expect(worker.messages.find((m) => m.assignment)?.id).toBe(first.assignment?.assignmentId);
  expect(h.session(worker).sent).toHaveLength(0);
  await h.invoke(lead, "write_item", {
    action: "add",
    objective_id: "core/modules",
    tasks: ["Second"],
  });
  await h.invoke(
    lead,
    "manage_session",
    {
      action: "message",
      session_id: worker.id,
      objective_id: "core/modules",
      task_ids: ["t2"],
      message: "Second",
    },
    "assign-2",
  );
  await h.invoke(worker, "finish_task", { summary: "First" }, "finish-1");
  expect(readFileSync(file, "utf8")).toContain('state = "doing"');
  await h.invoke(worker, "finish_task", { summary: "Second" }, "finish-2");
  expect(await h.invoke(lead, "manage_session", accept, "accept-1")).toContain(first.reportId);
  expect(readFileSync(file, "utf8")).toContain('state = "review"');
  expect(lead.messages.filter((m) => m.reportKind).map((m) => m.content)).toEqual([
    "First",
    "Second",
  ]);
});

it("acknowledges a recorded report through a board failure and does not resend it", async () => {
  const h = await reportFixture();
  const file = path.join(path.dirname(h.inboxFile), "objectives", "core", "modules.toml");
  const good = readFileSync(file);
  writeFileSync(file, "invalid = [");
  const finish = () => h.invoke(h.worker, "finish_task", { summary: "Submitted" }, "finish-broken");
  expect(await finish()).toMatch(/recorded.*board.*separately/i);
  expect(h.lead.messages.map((m) => m.content)).toContain("Submitted");
  writeFileSync(file, good);
  await finish();
  expect(h.lead.messages.filter((m) => m.reportKind)).toHaveLength(1);
  expect(h.objectives()[0].tasks[0]).toMatchObject({
    state: "review",
    reportId: h.firstReport().reportId,
  });
});

it("preserves a manual task edit at the assignment crash boundary even with unchanged updated time", async () => {
  const h = await reportFixture();
  const dir = path.dirname(h.inboxFile);
  const file = path.join(dir, "objectives", "core", "modules.toml");
  const journal = new ReportJournalStore();
  journal.load(dir);
  const [start] = journal.workActions();
  const updated = new Date(start.expectedUpdatedAt!).toISOString();
  writeFileSync(
    file,
    `title = "Modules"
goal = "C++20"
updated = ${updated}
[[tasks]]
id = "t1"
text = "Manual"
state = "done"
`,
  );
  journal.saveAction({ ...start, state: "pending", before: h.original.tasks });
  const { drain } = h.restart();
  await drain(false);
  expect(readFileSync(file, "utf8")).toContain('state = "done"');
});

it("retains exact per-report sources across outage compaction, archive, restart and index rebuild", async () => {
  useRecoveryClock();
  try {
    const h = await reportFixture();
    await h.lead.sendMessage("unrelated lead request");
    failNetwork(h.session(h.lead));
    const first = "zebraverify\n\n🦉 First  \n";
    const second = "Second\n\nInspect prior work before repeating any tool action.";
    for (const summary of [first, second]) await h.call(h.worker, "finish_task", { summary });
    h.endTurn(h.worker);
    await vi.advanceTimersByTimeAsync(h.lead.leadOutage!.next - Date.now());
    h.endTurn(h.lead);
    await vi.advanceTimersByTimeAsync(0);
    const reports = h.journal();
    expect(reports.map((r) => r.payload)).toEqual([{ text: first }, { text: second }]);
    expect(reports[0].source).not.toHaveProperty("digest");
    const batch = reports[0].source!.batchMessageId!;
    expect(reports[1].source!.batchMessageId).toBe(batch);
    expect(h.lead.findMessage(batch)?.content).toContain(first);
    expect(h.host.archiveWorkspace(h.worker)).toBe(true);
    h.save(h.worker);
    h.save(h.lead);
    const work = await h.manager.activity(h.project.id, { objective: "core/modules" });
    expect(work.map((e) => e.kind)).toEqual(["report", "dispatch"]);
    expect(work[0].links[0]).toMatchObject({
      messageId: batch,
      workspaceId: h.lead.id,
      state: "delivered",
    });
    const search = () => h.host.history.search({ terms: ["zebraverify"], limit: 5 });
    expect((await search()).hits).toHaveLength(1);
    await h.host.history.close();
    rmSync(h.host.history.file);
    expect((await search()).hits).toHaveLength(1);
    h.compactLegacyFirst();
    const { lead, manager } = h.restart();
    h.store(lead, lead.messages);
    expect(await manager.activity(h.project.id, { objective: "core/modules" })).toEqual(work);
    const inspect = (index: number) =>
      manager
        .toolsFor(lead)
        .tools.find((t) => t.name === "start_session")!
        .handler({
          cwd: "wt",
          title: "Independent",
          task: "Review",
          inspect_report_id: reports[index].reportId,
        });
    for (const [i, summary] of [first, second].entries()) {
      await inspect(i);
      await vi.advanceTimersByTimeAsync(15000);
      const sent = h.session(h.workers().at(-1)!).sent[0];
      expect(sent).toContain(summary);
      expect(sent).not.toContain(i === 0 ? second : first);
      expect(sent).not.toContain("unrelated lead request");
    }
    h.store(
      lead,
      lead.messages.filter((m) => m.id !== batch),
    );
    const missing = await manager.activity(h.project.id, { objective: "core/modules" });
    expect(
      missing.find((e) => e.kind === "report" && e.workerId === h.worker.id)?.links[0],
    ).toMatchObject({ state: "unavailable" });
    await expect(inspect(0)).rejects.toThrow(/unavailable/);
    await inspect(1);
    expect(h.workers()).toHaveLength(4);
  } finally {
    vi.useRealTimers();
  }
});

it("resolves a legacy single report by its unique Lead receipt without a content digest", async () => {
  const h = await reportFixture();
  const staged = await h.stageQueuedReport();
  await staged.drain();
  h.endTurn(staged.lead);
  h.save(staged.lead);
  const saved = structuredClone(staged.lead.findMessage(h.firstReport().leadMessageId));
  historyOf(h.base).forget(staged.lead.id);
  h.compactLegacyFirst();
  const { lead, manager } = h.restart();
  const r = h.firstReport();
  const receipt = lead.findMessage(r.leadMessageId)!;
  expect(lead.messages.filter((m) => m.from?.role === "worker")).toEqual([saved]);
  expect(receipt).toMatchObject({
    kind: "user",
    agentId: null,
    status: "done",
    content: "pi-e2e-worker-report",
    reportKind: "final",
    from: { workspaceId: h.worker.id, name: h.worker.name, role: "worker" },
  });
  const invoke = () =>
    manager
      .toolsFor(lead)
      .tools.find((t) => t.name === "manage_session")!
      .handler({
        action: "rework",
        session_id: h.worker.id,
        report_id: r.reportId,
        message: "Recheck",
      });
  lead.messages.push({ ...receipt });
  await expect(invoke()).rejects.toThrow(/ambiguous/);
  lead.messages.pop();
  expect(h.workspaces.get(h.worker.id)!.hasQueuedInput).toBe(false);
  await invoke();
  expect(
    h.workspaces
      .get(h.worker.id)!
      .messages.filter((m) => m.assignment?.reviewedReportId === r.reportId),
  ).toHaveLength(1);
});

it("recovers the durable batch receipt if interrupted before its journal mirror", async () => {
  useRecoveryClock();
  try {
    const h = await reportFixture();
    await h.lead.sendMessage("trigger");
    failNetwork(h.session(h.lead));
    await h.call(h.worker, "finish_task", { summary: "original batch evidence" });
    const before = readFileSync(h.inboxFile);
    const reportId = h.firstReport().reportId;
    await vi.advanceTimersByTimeAsync(h.lead.leadOutage!.next - Date.now());
    expect(h.lead.messages.find((m) => m.reportBatch)?.status).toBe("done");
    delete h.lead.leadOutage!.batch!.admitted;
    h.save(h.lead);
    writeFileSync(h.inboxFile, before);
    const { manager, lead, session } = h.restart();
    manager.recovery.restore(lead);
    await h.call(lead, "start_session", {
      cwd: "wt",
      title: "Check",
      task: "Check",
      inspect_report_id: reportId,
    });
    expect(h.session(h.workers()[1]).sent[0]).toContain("original batch evidence");
    expect(session.sent).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("restores a later Lead review request and fences it from the earlier report retry", async () => {
  const h = await reportFixture();
  await h.invoke(h.worker, "finish_task", { summary: "ready" }, "first");
  h.endTurn(h.worker);
  // Direct human chat never arms Review.
  await h.worker.sendMessage("One more correction");
  h.session(h.worker).emit("event", {
    kind: "text_delta",
    content: "Revised per your note.",
  });
  h.endTurn(h.worker);
  expect(h.manager.awaitsUser(h.worker)).toBe(false);
  // A Lead follow-up stopping without finish_task arms Review and survives restart.
  h.worker.deliver(
    "Double-check the diff",
    { workspaceId: h.lead.id, name: "lead", role: "lead" },
    "[From the project lead]\n\nDouble-check the diff",
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.session(h.worker).emit("event", {
    kind: "text_delta",
    content: "Please review this revision.",
  });
  h.endTurn(h.worker);
  h.save(h.worker);
  h.save(h.lead);
  const { manager, drain } = h.restart();
  await drain(false);
  const w = h.workspaces.get(h.worker.id)!;
  await h.invoke(w, "finish_task", { summary: "ready" }, "first");
  expect(manager.awaitsUser(w)).toBe(true);
  expect(w.pendingLeadReview).toBe(true);
  await h.call(w, "finish_task", { summary: "Revision confirmed" });
  h.endTurn(w);
  expect(manager.awaitsUser(w)).toBe(false);
});

it("restores a legacy Lead review request from before per-input receipts, never a direct human turn", async () => {
  const h = await reportFixture();
  h.session(h.worker).emit("event", { kind: "text_delta", content: "For your review" });
  h.endTurn(h.worker);
  const leadState = h.worker.getState();
  expect(leadState.attention?.awaitsUser).toBe(true);
  for (const m of leadState.messages!) delete m.workerInput;
  saveWorkspace(h.base, leadState);
  const restoredLead = h.restart();
  restoredLead.manager.showAllAwaiting();
  expect(restoredLead.manager.awaitsUser(h.workspaces.get(h.worker.id)!)).toBe(true);

  // Direct human turn with legacy awaitsUser: true and no workerInput must NOT restore Review.
  const live = h.workspaces.get(h.worker.id)!;
  await live.sendMessage("Revise this directly");
  h.session(live).emit("event", { kind: "text_delta", content: "Updated directly." });
  h.endTurn(live);
  const humanState = live.getState();
  humanState.attention = { ...humanState.attention!, awaitsUser: true };
  for (const m of humanState.messages!) delete m.workerInput;
  saveWorkspace(h.base, humanState);
  const restoredHuman = h.restart();
  restoredHuman.manager.showAllAwaiting();
  expect(restoredHuman.manager.awaitsUser(h.workspaces.get(h.worker.id)!)).toBe(false);
});
