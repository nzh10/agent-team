import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_GEMINI_POOL_PRIORITY, GeminiPoolRouter } from "../../src/quota/gemini-pools";
import { RateLimitRetryScheduler } from "../../src/server/retry-scheduler";
import type { SessionEventMeta } from "../../src/session/handle";
import type {
  PromptEnvelope,
  SendHooks,
  SessionConfig,
  SessionState,
} from "../../src/session/types";
import { Workspace } from "../../src/workspace/workspace";
import { FakeHost, FakeSession } from "./fakes";
import { deferred } from "./helpers/async";
import { createWorkspace, workspaceCallbacks } from "./helpers/workspace-fixture";

const [agy, google] = DEFAULT_GEMINI_POOL_PRIORITY;
const acp = `${agy}/gemini-4-neon`,
  ultra = `${google}/gemini-4-neon`;
const catalog = [acp, ultra].map((id) => ({ id }));
const now = 1_800_000_000_000;
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

class RoutedSession extends FakeSession {
  routedModel?: string;
  setRoutedModel = vi.fn((model: string, effort?: string) => {
    this.routedModel = model;
    this.setModel(model, effort, false);
    return Promise.resolve();
  });
  override send(input: PromptEnvelope, hooks?: SendHooks) {
    const { inputId } = input;
    hooks?.onBeforeWrite?.({
      inputId,
      generation: 0,
      beforeLeafId: null,
      beforeEntryCount: 0,
      startedAt: Date.now(),
    });
    const receipt = super.send(input);
    this.emit("user_message_accepted", { inputId });
    return receipt;
  }
  settle(meta?: SessionEventMeta) {
    this.isRunning = false;
    this.emit(
      "event",
      meta ? { kind: "error", content: "quota refused" } : { kind: "result", content: "done" },
      meta,
    );
  }
  limit(ms: number) {
    this.settle({ limit: { resetsAt: (now + ms) / 1000 } });
  }
}
class Host extends FakeHost {
  override createSession(_id: string, config: SessionConfig) {
    return (this.lastSession = new RoutedSession(config));
  }
  override restoreSession(id: string, state: SessionState) {
    return this.createSession(id, state.config);
  }
}
function harness(model = acp, readOnly = false) {
  vi.useFakeTimers({ now });
  const host = new Host();
  const newPools = (ultraFirst = model.startsWith(google)) => {
    const router = new GeminiPoolRouter({
      priority: () => (ultraFirst ? [google, agy] : DEFAULT_GEMINI_POOL_PRIORITY),
      acpReady: () => true,
      acpRows: () => [],
      changed: () => {},
    });
    router.setModels(catalog);
    return router;
  };
  const retries = new RateLimitRetryScheduler({
    workspace: () => ws,
    loadWorkspace: () => true,
    schedulePersist: () => {},
    takeStartSlot: (ms = 0) => ms,
    onWorkerIdle: () => {},
  });
  const callbacks = {
    ...workspaceCallbacks,
    geminiPools: newPools(),
    onAgentIdle: vi.fn(),
    onRateLimit: retries.handleRateLimit.bind(retries),
    onRouteWake: (id: string, agent: string, ms?: number) =>
      ms === undefined ? retries.cancelRetry(id, agent) : retries.scheduleRetry(id, agent, ms),
  };
  const room = createWorkspace(host, callbacks, model, {
    backend: "pi",
    effort: model === ultra ? "xhigh" : "high",
    readOnly,
  });
  let ws: Workspace = room.ws;
  const id = room.agent.id;
  return {
    get ws() {
      return ws;
    },
    get session() {
      return host.lastSession as RoutedSession;
    },
    get pools() {
      return callbacks.geminiPools;
    },
    id,
    retries,
    idle: callbacks.onAgentIdle,
    restore() {
      const state = structuredClone(ws.getState());
      retries.close();
      callbacks.geminiPools = newPools(false);
      ws = Workspace.fromState(state, room.registry, callbacks);
      retries.scheduleRetry(ws.id, id, ws.retryDeadline(id)! - Date.now());
    },
  };
}
afterEach(() => vi.useRealTimers());

it("awaits the physical switch before dispatch and keeps a healthy session sticky", async () => {
  const { ws, pools, session } = harness("mock/another-model");
  pools.exhausted(acp, now + 8000);
  await ws.sendMessage(`/model ${acp}`);
  expect(session.getState().config.model).toBe(ultra);
  const gate = deferred<void>();
  const apply = session.setRoutedModel.getMockImplementation()!;
  session.setRoutedModel.mockImplementationOnce(async (...args) => {
    await gate.promise;
    return apply(...args);
  });
  const sending = ws.sendMessage("work");
  expect(session.sent).toEqual([]);
  expect(pools.ultraRow().active).toBeUndefined();
  gate.resolve();
  await sending;
  expect(pools.ultraRow().active).toBe(true);
  session.settle();
  await advance(8000);
  await ws.sendMessage("more");
  expect(session.sent).toEqual(["work", "more"]);
  expect(session.routedModel).toBe(ultra);
  expect(ws.getInfo(false).agents[0].model).toBe(acp);
  expect(ws.messages.filter((m) => m.kind === "agent").map((m) => m.model)).toEqual([
    acp,
    acp,
    acp,
  ]);
});

async function exhaustBoth() {
  const h = harness(ultra);
  await h.ws.sendMessage("work");
  expect(h.session.setRoutedModel).toHaveBeenLastCalledWith(ultra, "xhigh");
  h.session.settle({ limit: { rateLimitType: "ultra_cooldown", resetsAt: (now + 8000) / 1000 } });
  await advance();
  expect(h.pools.ultraRow().windows).toEqual([{ label: "allowance", usedPct: 100 }]);
  expect(h.session.sent).toEqual(["work", "work"]);
  expect(h.session.setRoutedModel).toHaveBeenLastCalledWith(acp, "high");
  h.session.limit(20000);
  h.session.limit(20000); // duplicate terminal notification
  expect(h.retries.pendingCount).toBe(1);
  expect(h.ws.messages.filter((m) => m.content.includes("waiting for Gemini"))).toHaveLength(1);
  expect(h.ws.getState().agents[0].geminiRetry).toEqual({ mode: "resume", physicalModel: ultra });
  return h;
}
it.each(["wake", "stop", "restart"])(
  "handles a persisted dual-exhaustion pause: %s",
  async (scenario) => {
    const h = await exhaustBoth();
    if (scenario === "restart") h.restore();
    if (scenario === "stop") {
      await h.ws.interruptAgent(h.id);
      expect(h.ws.isRetryPending(h.id)).toBe(false);
      expect(h.retries.pendingCount).toBe(0);
    }
    const prior = h.session.sent.length;
    await advance(7999);
    expect(h.session.sent).toHaveLength(prior);
    await advance(1);
    expect(h.session.sent.slice(prior)).toEqual(scenario === "stop" ? [] : ["work"]);
    if (scenario !== "stop") expect(h.session.routedModel).toBe(ultra);
    expect(h.retries.pendingCount).toBe(0);
    expect(h.ws.messages.filter((m) => m.kind === "user")).toHaveLength(1);
  },
);

it.each([false, true])(
  "retains the envelope through catalog rediscovery (Stop: %s)",
  async (stop) => {
    const h = await exhaustBoth();
    h.restore();
    h.pools.setModels([]);
    const gate = deferred<void>();
    Object.assign(h.session, { ensureStarted: () => gate.promise });
    await advance(8000);
    expect(h.ws.getState().agents[0].lastEnvelope?.text).toBe("work");
    if (stop) await h.ws.interruptAgent(h.id);
    h.pools.setModels(catalog);
    h.pools.exhausted(acp, now + 15000);
    h.pools.exhausted(ultra, now + 18000);
    gate.resolve();
    await advance();
    expect(h.session.sent).toEqual([]);
    expect(h.retries.pendingCount).toBe(stop ? 0 : 1);
    await advance(7000);
    expect(h.session.sent).toEqual(stop ? [] : ["work"]);
    if (!stop) expect(h.session.routedModel).toBe(acp);
  },
);

it.each([false, true])(
  "uses a queued input or continuation instead of repeating completed work (queued: %s)",
  async (queued) => {
    const { ws, session } = harness();
    await ws.sendMessage("work");
    session.emit("event", { kind: "text_delta", content: "Partial work" });
    if (queued) await ws.sendMessage("user followup");
    session.limit(8000);
    await advance();
    expect(session.sent.slice(1)).toEqual([
      expect.stringContaining(queued ? "user followup" : "Carry on where you left off"),
    ]);
    expect(session.routedModel).toBe(ultra);
  },
);

it("holds new inputs in FIFO order through double exhaustion", async () => {
  const { ws, pools, session } = harness();
  pools.exhausted(acp, now + 8000);
  pools.exhausted(ultra, now + 6000);
  await ws.sendMessage("work");
  await ws.sendMessage("more");
  expect(ws.messages.filter((m) => m.status === "queued")).toHaveLength(2);
  await advance(6000);
  expect(session.sent).toEqual(["work"]);
  expect(session.routedModel).toBe(ultra);
});

it("does not send or highlight a rejected switch", async () => {
  const { ws, session, pools, id } = harness();
  await ws.sendMessage("work");
  session.setRoutedModel.mockRejectedValueOnce(new Error("model switch rejected"));
  session.limit(8000);
  await advance();
  expect(session.sent).toEqual(["work"]);
  expect(pools.ultraRow().active).toBeUndefined();
  expect(ws.isRetryPending(id)).toBe(false);
  expect(ws.messages.at(-1)?.events?.some((e) => e.content.includes("model switch rejected"))).toBe(
    true,
  );
});

it("does not relax hard read-only restrictions on quota exhaustion", async () => {
  const { ws, session } = harness(ultra, true);
  await ws.sendMessage("work");
  session.limit(8000);
  await advance(7999);
  expect(session.sent).toEqual(["work"]);
  await advance(1);
  expect(session.sent).toEqual(["work", "work"]);
  expect(session.routedModel).toBe(ultra);
});

it.each(["ensureStarted", "setRoutedModel", "Stop"] as const)(
  "invalidates an opening route on user intervention: %s",
  async (method) => {
    const { ws, pools, session, id, idle } = harness();
    const gate = deferred<void>();
    if (method === "setRoutedModel")
      session.setRoutedModel.mockImplementationOnce(() => gate.promise);
    else {
      pools.setModels([]);
      Object.assign(session, { ensureStarted: () => gate.promise });
    }
    const sending = ws.sendMessage("work");
    if (method === "Stop") await ws.interruptAgent(id);
    else await ws.sendMessage(`/model ${ultra}`);
    pools.setModels(catalog);
    pools.exhausted(ultra, now + 7000);
    pools.exhausted(acp, now + 9000);
    gate.resolve();
    await sending;
    expect(session.sent).toEqual([]);
    if (method !== "Stop") {
      expect(idle).toHaveBeenCalledWith(ws.id, id, null);
      expect(ws.agents.get(id)?.live.lastStreamAt).toBeUndefined();
      expect(ws.retryDeadline(id)).toBe(now + 7000);
    }
    await advance(7000);
    if (method === "Stop") {
      expect(session.sent).toEqual([]);
      await ws.sendMessage("next");
    }
    expect(session.sent).toEqual([method === "Stop" ? "next" : "work"]);
    expect(session.routedModel).toBe(ultra);
  },
);

it("records a plan denial on an Ultra-only model without retrying", async () => {
  const { ws, pools, session, retries } = harness(`${google}/gemini-3.5-flash-lite`);
  await ws.sendMessage("work");
  session.settle({ rateLimit: { rateLimitType: "ultra_unavailable", turnFinal: true } });
  await advance();
  expect(pools.ultraRow().availability).toBe("unavailable");
  expect(session.sent).toEqual(["work"]);
  expect(retries.pendingCount).toBe(0);
});
