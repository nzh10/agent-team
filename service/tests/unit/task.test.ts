import { expectNoContext } from "./helpers/workspace-test-frames";
import { deferred } from "./helpers/async";
import { describe, it, expect, vi } from "vitest";
import { Workspace, WorkspaceCallbacks } from "../../src/workspace/workspace";
import { createWorkspace, workspaceRegistry } from "./helpers/workspace-fixture";
import { StreamEvent } from "../../src/session/types";
import { FakeHost } from "./fakes";
import { endSessionTurn } from "./helpers/project-scenarios";

const restoreWorkspace = (state: ReturnType<Workspace["getState"]>, host?: FakeHost) =>
  Workspace.fromState(state, workspaceRegistry(host));

function makeWorkspace(
  model = "gpt-5.6-terra",
  extraCb: Partial<WorkspaceCallbacks> = {},
  agentOptions: Parameters<Workspace["addAgent"]>[4] = {
    backend: model.startsWith("gpt-") ? "codex" : "pi",
  },
) {
  const host = new FakeHost();
  const log: string[] = [];
  const cb: WorkspaceCallbacks = {
    onNewMessage: (_wsId, msg) => log.push(`new ${msg.id} ${msg.status}`),
    onStreamEvent: (_wsId, msg, event) => log.push(`event ${msg.id} ${event.kind}`),
    onMessageDone: (_wsId, msgId, status) => log.push(`done ${msgId} ${status}`),
    onAgentIdle: () => log.push("idle"),
    ...extraCb,
  };
  const { ws, agent: agentInfo, emit } = createWorkspace(host, cb, model, agentOptions);
  const session = host.lastSession!;
  const agentMsgs = () => ws.messages.filter((m) => m.kind === "agent");
  const finishTurn = () => endSessionTurn(session);
  return { ws, emit, log, agentMsgs, agentInfo, session, host, finishTurn };
}

const subagentStart = (taskId: string): StreamEvent => ({
  kind: "subagent_start",
  content: "desc",
  toolUseId: `tool-${taskId}`,
  subagent: { taskId, description: "desc", status: "running", events: [] },
});

const subagentDone = (
  taskId: string,
  status: "completed" | "stopped",
  summary?: string,
): StreamEvent => ({
  kind: "subagent_done",
  content: "",
  subagent: { taskId, description: "", status, summary },
});

const subagentProgress = (taskId: string, innerEvent: StreamEvent): StreamEvent => ({
  kind: "subagent_progress",
  content: "",
  subagent: { taskId, description: "", _innerEvent: innerEvent },
});

describe("unread results", () => {
  it("counts only a conclusion or a failure, without counting output mid-turn or a tool-only result", () => {
    const updates = vi.fn();
    const { ws, emit, host } = makeWorkspace(undefined, { onAttention: updates });
    ws.postSystemMessage("note");
    emit({ kind: "text_delta", content: "I will read the file" });
    emit({ kind: "tool_use", content: "Read /a", toolUseId: "t1" });
    emit({ kind: "tool_result", content: "file output", toolUseId: "t1" });
    expect(ws.getInfo(false).unread).toBe(0);
    emit({ kind: "result", content: "" });
    expect(updates).not.toHaveBeenCalled();

    emit({ kind: "text_delta", content: "Interrupted partial answer" });
    emit({ kind: "result", content: "", interrupted: true });
    expect(updates).not.toHaveBeenCalled();
    emit({ kind: "text_delta", content: "Final answer" });
    expect(updates).not.toHaveBeenCalled();
    emit({ kind: "result", content: "" });
    expect(updates).toHaveBeenLastCalledWith(ws.id, 1, "done");
    emit({ kind: "text_delta", content: "partial" });
    emit({ kind: "error", content: "failed" });
    expect(updates).toHaveBeenLastCalledWith(ws.id, 2, "failed");
    expect(ws.messages.at(-1)).toMatchObject({
      status: "error",
      content: "partial",
      events: [{ kind: "error", content: "failed", contentOffset: 7 }],
    });
    expect(restoreWorkspace(ws.getState(), host).getInfo(false)).toMatchObject({
      unread: 2,
      lastResult: "failed",
    });
  });

  it("does not clear a failure on standalone Pi compaction", async () => {
    const updates = vi.fn();
    const { ws, emit, session } = makeWorkspace(
      "provider/model",
      { onAttention: updates },
      { backend: "pi" },
    );
    emit({ kind: "error", content: "failed" });
    updates.mockClear();
    vi.spyOn(session, "send").mockResolvedValue();
    await ws.sendMessage("/compact");
    expect(updates).not.toHaveBeenCalled();
    expect(ws.getState().attention).toMatchObject({ unread: 1, lastResult: "failed" });
  });

  it("clears a stale failure on dispatch before a fast Codex result arrives", async () => {
    const updates = vi.fn();
    const { ws, emit, session } = makeWorkspace(undefined, { onAttention: updates });
    emit({ kind: "error", content: "failed" });
    updates.mockClear();
    vi.spyOn(session, "send").mockImplementation(() => {
      session.isRunning = true;
      expect(updates).toHaveBeenCalledExactlyOnceWith(ws.id, 1, undefined);
      expect(ws.getInfo(false)).toMatchObject({ unread: 1, lastResult: undefined });
      emit({ kind: "result", content: "" });
      return Promise.resolve();
    });
    await ws.sendMessage("resume");

    expect(updates).toHaveBeenCalledExactlyOnceWith(ws.id, 1, undefined);
  });
});

it("cancelSubagent delegates to the owning session's stopTask", async () => {
  const { ws, agentInfo, session } = makeWorkspace();
  await ws.cancelSubagent(agentInfo.id, "task-42");
  expect(session.stoppedTasks).toEqual(["task-42"]);
  expect(() => ws.cancelSubagent("nonexistent", "task-42")).toThrow(/Agent not found/);
});

const tick = () => new Promise((r) => setTimeout(r, 0));

function busyWorkspace() {
  const workspace = makeWorkspace();
  workspace.session.isRunning = true;
  return workspace;
}

describe("message queue", () => {
  it("sends immediately, queues in order, and drains one at a time", async () => {
    const { ws, session, agentInfo, finishTurn } = makeWorkspace();
    for (const text of ["first", "second", "third"]) await ws.sendMessage(text);
    const users = ws.messages.filter((m) => m.kind === "user");
    expect(users.map((m) => m.content)).toEqual(["first", "second", "third"]);
    expect(users.slice(1).map((m) => m.queuedFor)).toEqual([agentInfo.id, agentInfo.id]);
    expect(ws.isIdle).toBe(false);
    for (const [n, status] of [
      [1, ["done", "queued", "queued"]],
      [2, ["done", "done", "queued"]],
      [3, ["done", "done", "done"]],
    ] as const) {
      expect(users.map((m) => m.status)).toEqual(status);
      expect(session.sent).toEqual(["first", "second", "third"].slice(0, n));
      if (n < 3) {
        finishTurn();
        expect(ws.isIdle).toBe(false);
        await tick();
      }
    }
    finishTurn();
    await tick();
    expect(ws.isIdle).toBe(true);
  });

  it.each([false, true])(
    "drains a surviving queued prompt after Stop (async exit: %s)",
    async (asyncExit) => {
      const { ws, session } = busyWorkspace();
      await ws.sendMessage("doomed");
      await ws.sendMessage("survivor");
      const [doomed, survivor] = ws.messages.filter((m) => m.status === "queued");
      expect(ws.cancelQueued(doomed.id)).toBe(true);
      expect(ws.cancelQueued(doomed.id)).toBe(false);
      if (!asyncExit) session.isRunning = false;
      ws.abortAll();
      if (asyncExit) {
        await tick();
        expect(session.sent).toEqual([]);
        session.isRunning = false;
        session.emit("runState", "idle");
      }
      await tick();
      expect(session.sent).toEqual(["survivor"]);
      expect(ws.messages.some((m) => m.id === doomed.id)).toBe(false);
      expect(ws.messages.find((m) => m.id === survivor.id)?.status).toBe("done");
    },
  );
});

it.each(["empty", "text", "tool"])("settles a %s turn without a ghost reply", async (kind) => {
  const { emit, ws, agentMsgs } = makeWorkspace();
  await ws.sendMessage("hello");
  if (kind === "text") {
    emit({ kind: "text_delta", content: "wo" });
    emit({ kind: "text_delta", content: "rld" });
  }
  if (kind === "tool") emit({ kind: "tool_use", content: "Read", toolUseId: "read" });
  emit({ kind: "result", content: "" });
  expect(agentMsgs()).toHaveLength(1);
  const [reply] = agentMsgs();
  expect(reply.status).toBe("done");
  if (kind === "empty") expect(reply.content).toContain("without producing");
  if (kind === "text") {
    expect(reply.content).toBe("world");
    emit({ kind: "text_delta", content: "next" });
    expect(agentMsgs().map((m) => m.content)).toEqual(["world", "next"]);
  }
  if (kind === "tool") expect(reply).toMatchObject({ content: "", events: [{ kind: "tool_use" }] });
});

describe("banners, retries and activity", () => {
  it("keeps a single retry event per turn, updated in place", () => {
    const { ws, emit } = makeWorkspace();
    emit({ kind: "text_delta", content: "hi" });
    emit({ kind: "retry", level: "warning", content: "API retry 1/10" });
    emit({ kind: "retry", level: "warning", content: "API retry 2/10" });
    emit({ kind: "notice", level: "notice", content: "fyi" });
    const events = ws.messages.filter((m) => m.kind === "agent")[0].events!;
    expect(events.map((e) => [e.kind, e.content])).toEqual([
      ["retry", "API retry 2/10"],
      ["notice", "fyi"],
    ]);
    expect(events[0].contentOffset).toBe(2);
    emit({ kind: "text_delta", content: "recovered" });
    expect(ws.messages.at(-1)?.events?.map((e) => e.kind)).toEqual(["notice"]);
  });
});

it("restores archived activity from metadata or legacy history", () => {
  const { ws, emit } = makeWorkspace();
  emit({ kind: "text_delta", content: "answer" });
  const lastMessageAt = ws.messages.at(-1)!.timestamp;
  ws.archivedAt = 123;
  const legacy = ws.getState();
  delete legacy.lastActivityAt;
  ws.unloadMessages();
  const current = ws.getState();
  expect(current.messages).toBeUndefined();
  for (const state of [legacy, current]) {
    const restored = restoreWorkspace(state);
    expect(restored.isArchived).toBe(true);
    expect(restored.getInfo(false)).toMatchObject({ archivedAt: 123, lastMessageAt });
  }
});

it("applies /effort to the agent and stamps the following reply", async () => {
  const onAgentUpdated = vi.fn();
  const { ws, session, agentInfo, agentMsgs } = makeWorkspace(
    "gpt-5.6-sol",
    { onAgentUpdated },
    { effort: "high" },
  );
  Object.assign(session, {
    setEffort: (effort: string) => {
      session.getState().config.effort = effort;
    },
  });
  await ws.sendMessage("/effort max");
  expect(onAgentUpdated).toHaveBeenLastCalledWith(
    ws.id,
    expect.objectContaining({ id: agentInfo.id, effort: "max" }),
  );
  await ws.sendMessage("next");
  expect(agentMsgs().at(-1)?.effort).toBe("max");
});

it("distinguishes unknown context from absent fresh and unloaded context", async () => {
  const { ws, emit } = makeWorkspace();
  expectNoContext(ws.getInfo(false).agents[0]);
  await ws.sendMessage("go");
  emit({ kind: "result", content: "", context: null });
  expect(ws.getInfo(false).agents[0].context).toBeNull();
  ws.unloadMessages();
  expectNoContext(ws.getInfo(false).agents[0]);
});

it.each(["gpt-6-astra[1m]", "deepseek-v4-pro"])(
  "only enables /fast for supported models (%s)",
  async (model) => {
    const { ws, session, emit, agentMsgs } = makeWorkspace(model);
    await ws.sendMessage("/fast on");
    if (model === "deepseek-v4-pro") {
      expect(agentMsgs().at(-1)?.content).toContain("does not support fast mode");
      expect(session.sent).toEqual([]);
      return;
    }
    expect(agentMsgs().at(-1)?.content).toContain("Fast mode in this session for ");
    expect(ws.getInfo(false).agents[0].fast).toBe(true);
    await ws.sendMessage("hello");
    emit({ kind: "text_delta", content: "hi" });
    expect(agentMsgs().at(-1)?.fast).toBe(true);
    await ws.sendMessage("/fast off");
    expect(session.getState().config.fast).toBeUndefined();
  },
);

describe("events between turns and late results", () => {
  it.each([
    subagentDone("gone", "stopped"),
    { kind: "tool_result", content: "late", toolUseId: "unknown" },
  ] as const)("drops ownerless $kind between turns", (event) => {
    const { emit, agentMsgs } = makeWorkspace();
    emit(event);
    expect(agentMsgs()).toEqual([]);
  });

  it("gives a card that starts while nothing runs a finished reply its updates still reach", () => {
    const { ws, emit, agentMsgs, session, log } = makeWorkspace();
    ws.deliver("do it", { workspaceId: "ws-lead", name: "lead", role: "lead" }, "do it");
    emit({ kind: "text_delta", content: "ok" });
    emit({ kind: "result", content: "" });
    session.isRunning = false;
    log.length = 0;
    emit(subagentStart("bg-1"));
    const reply = agentMsgs()[1];
    expect(reply.status).toBe("done");
    expect(log).toEqual([
      `new ${reply.id} streaming`,
      `event ${reply.id} subagent_start`,
      `done ${reply.id} done`,
    ]);
    emit(subagentDone("bg-1", "completed", "ok"));
    expect(agentMsgs()).toHaveLength(2);
    expect(ws.lastDelivered()[0].replies.map((m) => m.content)).toEqual(["ok"]);
    expect(reply.events![0].subagent).toMatchObject({ status: "completed", summary: "ok" });
  });

  it("the Stop button finishes a reply left streaming even with no turn to interrupt", async () => {
    const { ws, emit, session, agentInfo, agentMsgs, log } = makeWorkspace();
    const interrupt = vi.fn(() => Promise.resolve(true));
    Object.assign(session, { interrupt, interruptPending: false });
    emit({ kind: "tool_use", content: "Read", toolUseId: "stray-tool" });
    const [stray] = agentMsgs();
    log.length = 0;
    await ws.interruptAgent(agentInfo.id);
    expect(interrupt).not.toHaveBeenCalled();
    expect(log).toEqual([`done ${stray.id} done`, "idle"]);
    expect(stray.status).toBe("done");
    expect(ws.isIdle).toBe(true);

    await ws.sendMessage("go");
    const live = ws.messages.find((m) => m.kind === "agent" && m.id !== stray.id)!;
    await ws.interruptAgent(agentInfo.id);
    expect(interrupt).toHaveBeenCalled();
    // The running turn ends with its result, not here.
    expect(live.status).toBe("streaming");
  });

  it("applies a grandchild's events inside the nested card and drops ownerless carriers", async () => {
    const { ws, emit, agentMsgs } = makeWorkspace();
    await ws.sendMessage("go");
    emit(subagentStart("outer"));
    emit(subagentProgress("outer", subagentStart("inner")));
    emit(
      subagentProgress(
        "outer",
        subagentProgress("inner", { kind: "tool_use", content: "**Read** `/a`", toolUseId: "r1" }),
      ),
    );
    // A carrier for a task nobody started: dropped, no phantom card.
    emit(subagentProgress("ghost", { kind: "thinking", content: "…" }));
    const events = agentMsgs()[0].events!;
    expect(events.map((e) => e.kind)).toEqual(["subagent_start"]);
    const inner = events[0].subagent!.events!;
    expect(inner.map((e) => e.kind)).toEqual(["subagent_start"]);
    expect(inner[0].subagent!.events!.map((e) => e.kind)).toEqual(["tool_use"]);
  });
});

describe("interrupting a workspace", () => {
  it.each([false, true])("fully stops when interrupt %s is unavailable", async (hasInterrupt) => {
    const { ws, session, agentMsgs } = makeWorkspace();
    if (hasInterrupt) Object.assign(session, { interrupt: () => Promise.resolve(false) });
    const abort = vi.spyOn(session, "abort");
    await ws.sendMessage("long job");
    expect(agentMsgs()[0].status).toBe("streaming");
    await ws.interruptAll();
    expect(abort).toHaveBeenCalledOnce();
    expect(agentMsgs()[0]).toMatchObject({ status: "done", content: "*\\[interrupted\\]*" });
  });

  it("takes the process down on a second Stop the backend has not answered", async () => {
    const { ws, session, agentInfo } = makeWorkspace();
    const interrupt = vi.fn(() => new Promise<boolean>(() => {}));
    Object.assign(session, { interrupt });
    Object.defineProperty(session, "interruptPending", {
      get: () => interrupt.mock.calls.length > 0,
    });
    const abort = vi.spyOn(session, "abort");
    await ws.sendMessage("stuck");
    void ws.interruptAgent(agentInfo.id);
    expect(abort).not.toHaveBeenCalled();
    await ws.interruptAgent(agentInfo.id);
    expect(abort).toHaveBeenCalled();
    expect(ws.messages.find((m) => m.kind === "agent")).toMatchObject({ status: "done" });
  });

  it("ignores late stats after clear across live, current and legacy state", async () => {
    const { ws, agentInfo, session, host } = makeWorkspace();
    const other = ws.addAgent("B", "gpt-5.6-terra", "B", "#999", { backend: "codex" });
    const otherSession = host.lastSession!;
    await ws.sendMessage("first", agentInfo.id);
    const stats = deferred<{ tokens: number; window: number }>();
    session.emit(
      "event",
      { kind: "result", content: "", context: null },
      { contextPending: stats.promise },
    );
    session.isRunning = false;
    const clearedReply = ws.messages.find((m) => m.kind === "agent" && m.agentId === agentInfo.id)!;

    await ws.sendMessage("second", other.id);
    const otherContext = { tokens: 12_000, window: 200_000 };
    otherSession.emit("event", { kind: "result", content: "", context: otherContext });
    otherSession.isRunning = false;
    expect(ws.clearContext(agentInfo.id)).toBe(true);

    stats.resolve({ tokens: 42_000, window: 200_000 });
    await vi.waitFor(() =>
      expect(clearedReply.context).toEqual({ tokens: 42_000, window: 200_000 }),
    );
    const state = ws.getState();
    const clear = state.messages!.at(-1)!;
    expect(clear).not.toHaveProperty("context");
    const current = restoreWorkspace(state);
    clear.context = null; // legacy clear marker
    const legacy = restoreWorkspace(state);
    for (const view of [ws, current, legacy]) {
      const agents = view.getInfo(false).agents;
      expectNoContext(agents.find((a) => a.id === agentInfo.id)!);
      expect(agents.find((a) => a.id === other.id)?.context).toEqual(otherContext);
    }
    await legacy.sendMessage("/context", agentInfo.id);
    expect(legacy.getMessages().at(-1)?.content).toContain("**Occupancy:** Empty");
  });
});

describe("/model", () => {
  it.each([
    ["gpt-6-astra", "gpt-6.1-terra[1m]", "xhigh", true],
    ["provider/model", "other/model", undefined, undefined],
  ] as const)(
    "switches %s to %s with only supported settings",
    async (source, model, effort, fast) => {
      const { ws, session, agentMsgs } = makeWorkspace(source);
      Object.assign(session.getState().config, { effort: "xhigh", fast: true });
      await ws.sendMessage(`/model ${model}`);
      const next = session.getState().config;
      expect([next.model, next.effort, next.fast]).toEqual([model, effort, fast]);
      expect(ws.getInfo(false).agents[0].model).toBe(model);
      if (!effort) {
        expect(ws.getInfo(false).agents[0].effortLevels).toEqual([]);
        await ws.sendMessage("/effort high");
        expect(next.effort).toBeUndefined();
      }
      await ws.sendMessage("go on");
      expect(agentMsgs().at(-1)?.model).toBe(model);
    },
  );

  it("stays within its backend, and warns about a model the list does not know", async () => {
    const { ws, agentInfo, agentMsgs } = makeWorkspace("gpt-6-astra");
    await ws.sendMessage("/model provider/model");
    expect(agentMsgs().at(-1)?.content).toContain("continues only on a Codex model");
    expect(ws.agents.get(agentInfo.id)!.info.model).toBe("gpt-6-astra");
    await ws.sendMessage("/model gpt-7-unknown");
    expect(ws.agents.get(agentInfo.id)!.info.model).toBe("gpt-7-unknown");
    expect(agentMsgs().at(-1)?.content).toContain("is not in the model list");
  });
});
