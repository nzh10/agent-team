import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { StrictMode, type ReactNode } from "react";
import { act } from "@testing-library/react";
import {
  PROBE_TIMEOUT_MS,
  HEARTBEAT_MS,
  HIDDEN_FLUSH_MS,
  ServerClient,
} from "../src/state/serverClient";
import { RECONNECT_DELAY_MS, WsTransport, resolveWsUrl } from "../src/state/wsTransport";
import {
  AUTO_RELOAD,
  AUTO_RELOAD_TARGET,
  type Message,
  type StreamEvent,
  type Workspace,
} from "../src/domain/client";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import {
  message,
  messageDoneFrame,
  newMessageFrame,
  subagentEvent,
  workspace,
} from "./helpers/fixtures";
import {
  advanceTime,
  latestSocket,
  mountServerHook,
  openSocket,
  receive,
  setVisibility,
  type TestServerHandle,
} from "./helpers/stateTestKit";

const init = initFrame([]);

const W = workspace("w", { project: "p", hostId: "h", cwd: "/", createdAt: 0 });

const snapshot = (workspaces = [W]) => ({ ...init, workspaces });
const openSnapshot = (ws: FakeSocket, workspaces?: Workspace[]) =>
  openSocket(ws, snapshot(workspaces));
const foreground = () => act(() => setVisibility("visible"));
const pong = { type: "pong" };

// A hook connected to a fake server that has sent `init` with workspace "w".
function connected(
  wrapper?: ({ children }: { children: ReactNode }) => ReactNode,
  workspaces: Workspace[] = [W],
) {
  const { sock: ws, result, unmount } = mountServerHook(snapshot(workspaces), wrapper);
  const current = () => result.current.workspaces[0];
  const reply = () => current().messages[0];
  return { result, unmount, ws, current, reply };
}

const workspacePage = (messages: Message[], before: number | null = null, hasMore = false) =>
  messagePage("w", messages, { before, hasMore });

const streamFrame = (event: StreamEvent, messageId = "m1") => ({
  type: "stream_event",
  workspaceId: "w",
  messageId,
  event,
});

const liveMessage = (over: Partial<Message> = {}) =>
  message("m1", { content: "Hello", status: "streaming", events: [], ...over });
const initialLivePage = () => messagePage("w", [liveMessage()]);
const replyDone = (fields: Partial<Message>) =>
  messageDoneFrame("w", "m1", { status: "done", content: "ok", ...fields });

const frame = () => advanceTime(32);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  setVisibility("visible");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("connection liveness", () => {
  it.each([true, false])("heartbeats keep a socket only when answered (pong: %s)", (pong) => {
    const { result, sock } = mountServerHook(init);
    advanceTime(HEARTBEAT_MS);
    expect(sock.frames().filter((f) => f.type === "ping")).toEqual([{ type: "ping" }]);
    if (pong) receive(sock, { type: "pong" });
    advanceTime(PROBE_TIMEOUT_MS);
    expect(sock.readyState).toBe(pong ? FakeSocket.OPEN : FakeSocket.CLOSED);
    if (!pong) act(() => openSocket(latestSocket()));
    expect(result.current.connected).toBe(true);
    expect(FakeSocket.instances).toHaveLength(pong ? 1 : 2);
  });

  it("uses the reconnected snapshot's timers even if no new thinking text arrives", () => {
    const { reply, ws } = connected();
    const page = (over: Partial<Message>) => workspacePage([liveMessage(over)]);
    receive(ws, page({ waitingSince: 1_000 }));
    expect(reply().waitingSince).toBe(1_000);
    act(() => ws.drop());
    foreground();
    const next = latestSocket();
    expect(next).not.toBe(ws);
    act(() => {
      openSnapshot(next);
      next.receive(page({ liveThinkingSince: 3_000 }));
    });
    const timing = () => [reply().liveThinkingSince, reply().waitingSince];
    expect(timing()).toEqual([3_000, undefined]);
    expect(reply().liveThinking).toBeUndefined();
    receive(next, streamFrame({ kind: "text_delta", content: "!", waitingSince: 8_000 }));
    frame();
    expect(timing()).toEqual([undefined, 8_000]);
  });
});

it("re-fetches a live body when the resync page downgrades it to a summary", () => {
  const { reply, ws } = connected();
  const thinking = { kind: "thinking", content: "long reasoning" };
  receive(ws, initialLivePage(), streamFrame(thinking));
  frame();
  expect(reply().events).toEqual([thinking]);
  const summary = { ...thinking, content: "", contentLength: 14 };
  receive(ws, workspacePage([liveMessage({ detail: "summary", events: [summary] })]));
  expect(ws.frames().at(-1)).toEqual({
    type: "load_message_details",
    workspaceId: "w",
    messageId: "m1",
  });
  receive(ws, { type: "message_details", workspaceId: "w", messageId: "m1", events: [thinking] });
  expect(reply().detail).toBeUndefined();
  expect(reply().events).toEqual([thinking]);
});

it("finishes a turn with pending stream events, final thinking and context", () => {
  const { reply, ws } = connected();
  const trace = { eventCount: 1, transcriptRevision: 1, lastTool: "Read" };
  const start = subagentEvent("subagent_start", "t", { description: "d" });
  const thinking = { tokens: 1200, durationMs: 45_000 };
  const context = { tokens: 4000, window: 264600 };
  receive(
    ws,
    newMessageFrame("w", liveMessage()),
    streamFrame({ kind: "thinking_delta", content: "weighing it" }),
  );
  frame();
  // No frame between the child updates and message_done.
  receive(
    ws,
    streamFrame({ kind: "text_delta", content: " stale" }),
    streamFrame(start),
    streamFrame(subagentEvent("subagent_enrichment", "t", trace)),
    replyDone({
      thinking,
      effort: "medium",
      context,
      events: [{ ...start, subagent: { ...start.subagent!, ...trace } }],
    }),
  );
  expect([reply().liveThinking, reply().liveThinkingSince]).toEqual([undefined, undefined]);
  expect(reply()).toMatchObject({
    status: "done",
    content: "ok",
    thinking,
    effort: "medium",
    context,
    events: [{ subagent: trace }],
  });
});

describe("snapshot replies after events still waiting for a frame", () => {
  it.each(["workspace_messages", "message_details"])(
    "does not reapply pending events over %s",
    (type) => {
      const { result, ws } = connected();
      receive(ws, initialLivePage());
      const call = { kind: "tool_use", content: "**Read** a", toolUseId: "t1" };
      receive(
        ws,
        streamFrame({ kind: "text_delta", content: " world" }),
        streamFrame(call),
        type === "workspace_messages"
          ? workspacePage([liveMessage({ content: "Hello world", events: [call] })])
          : { type, workspaceId: "w", messageId: "m1", events: [call] },
      );
      frame();
      expect(result.current.workspaces[0].messages[0]).toMatchObject({
        content: "Hello world",
        events: [call],
      });
    },
  );

  it("routes a requested trace page outside message state and drops cancelled or oversize replies", () => {
    const { result, ws } = connected(({ children }) => <StrictMode>{children}</StrictMode>);
    const target = { workspaceId: "w", messageId: "m1", taskId: "T" };
    const onTrace = vi.fn();
    const events = [{ kind: "text", content: "detail" }];
    receive(ws, initialLivePage());
    const message = result.current.workspaces[0].messages[0];
    const sendPage = (events: unknown[]) => {
      const request = ws.frames().at(-1)!;
      ws.receive({
        type: "subagent_trace_page",
        requestId: request.requestId,
        events,
        totalEvents: events.length,
        revision: 1,
      });
    };
    const requestPage = (events: unknown[], cancelBeforeReply = false) =>
      act(() => {
        const cancel = result.current.requestSubagentTrace(target, {}, onTrace);
        if (cancelBeforeReply) cancel();
        sendPage(events);
      });
    requestPage(events, true);
    requestPage([{ ...events[0], content: "🧪".repeat(10_000) }]);
    requestPage(Array(25).fill(events[0]));
    expect(onTrace).not.toHaveBeenCalled();
    requestPage(events);
    expect(onTrace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ events }));
    expect(result.current.workspaces[0].messages[0]).toBe(message);
  });

  it("keeps applying events while the tab is hidden and gets no frames", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    const { result, ws } = connected();
    receive(ws, initialLivePage());
    // Scheduled for a frame, then the tab hides before one comes.
    receive(ws, streamFrame({ kind: "text_delta", content: " a" }));
    act(() => setVisibility("hidden"));
    receive(ws, streamFrame({ kind: "text_delta", content: " b" }));
    advanceTime(HIDDEN_FLUSH_MS);
    expect(result.current.workspaces[0].messages[0].content).toBe("Hello a b");
  });
});

describe("sending", () => {
  const sentMessages = () =>
    FakeSocket.instances.flatMap((s) => s.frames()).filter((f) => f.type === "send_message");

  it.each(["disconnect", "timeout"])(
    "never silently retries an unconfirmed send after %s",
    async (event) => {
      const { result, ws } = connected();
      let sent!: ReturnType<typeof result.current.sendMessage>;
      await act(async () => {
        ws.receive({ ...init, sendReceipt: true });
        sent = result.current.sendMessage("w", "send once");
        if (event === "disconnect") ws.drop();
        else {
          for (let i = 0; i < Math.ceil(120_000 / HEARTBEAT_MS); i++) {
            vi.advanceTimersByTime(HEARTBEAT_MS);
            ws.receive(pong);
          }
        }
        await sent;
      });
      expect(await sent).toBe("unknown");
      expect(result.current.lastError).toMatch(/unconfirmed.*check/i);
      expect(result.current.lastError).not.toMatch(/failed|retry/i);
      expect(sentMessages()).toHaveLength(1);
    },
  );

  it("clears the steering projection on retarget and the queue target on settlement", () => {
    const { reply, ws } = connected();
    const queued = message("queued", {
      kind: "user",
      status: "queued",
      queuedFor: "original",
      steering: true,
    });
    receive(ws, workspacePage([queued]));
    for (const [status, queuedFor] of [
      ["queued", "successor"],
      ["done", null],
    ] as const) {
      const update = { content: queued.content, status, queuedFor, steering: false };
      receive(ws, messageDoneFrame("w", queued.id, update));
      expect(reply()).toMatchObject({
        status,
        queuedFor: queuedFor ?? undefined,
        steering: undefined,
      });
    }
  });

  it.each(["pong", "timeout"])(
    "holds a send until the foreground probe gets %s",
    async (outcome) => {
      const { result, ws } = connected();
      foreground();
      expect(ws.frames().at(-1)).toEqual({ type: "ping" });
      let sent!: ReturnType<typeof result.current.sendMessage>;
      act(() => void (sent = result.current.sendMessage("w", "hi")));
      expect(sentMessages()).toEqual([]);
      await act(async () => {
        if (outcome === "pong") ws.receive(pong);
        else vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
        await sent;
      });
      if (outcome === "pong") {
        expect(await sent).toBe("unknown"); // This server does not advertise receipts.
        expect(sentMessages()).toMatchObject([{ content: "hi" }]);
      } else {
        expect(await sent).toBe("not_sent");
        expect(ws.readyState).toBe(FakeSocket.CLOSED);
        expect(sentMessages()).toEqual([]);
      }
    },
  );
});

describe("connection attempts", () => {
  it.each([true, false])(
    "replaces an unresponsive socket, then a hanging replacement (opens: %s)",
    (opens) => {
      const { ws } = connected();
      foreground();
      expect(ws.frames().at(-1)).toEqual({ type: "ping" });
      advanceTime(PROBE_TIMEOUT_MS);
      expect(ws.readyState).toBe(FakeSocket.CLOSED);
      const attempt = latestSocket();
      expect(attempt).not.toBe(ws);
      expect(attempt.readyState).toBe(FakeSocket.CONNECTING);
      // Late events from the detached socket cannot settle the replacement probe or reconnect.
      act(() => {
        ws.receive(pong);
        ws.onclose?.();
      });
      if (opens) act(() => openSnapshot(attempt));
      advanceTime(PROBE_TIMEOUT_MS);
      expect(attempt.readyState).toBe(opens ? FakeSocket.OPEN : FakeSocket.CLOSED);
      expect(latestSocket() === attempt).toBe(opens);
      expect(FakeSocket.instances).toHaveLength(opens ? 2 : 3);
    },
  );

  it("invokes onVisible before probing (only when visible) and stops/restarts cleanly with monotonic epoch", async () => {
    const [onOpen, onClose, onVisible] = [vi.fn(), vi.fn(), vi.fn()];
    const t = new WsTransport({ onOpen, onClose, onFrame: vi.fn(), onVisible });
    const open = () => (t.start(), latestSocket().open(), latestSocket());
    const fireVisible = (ev: "visible" | "pageshow" | "online") =>
      ev === "visible" ? setVisibility("visible") : window.dispatchEvent(new Event(ev));
    try {
      const first = open();
      expect(first.url).toBe(resolveWsUrl());
      setVisibility("hidden");
      vi.advanceTimersByTime(HEARTBEAT_MS);
      expect([onVisible.mock.calls.length, first.frames()]).toEqual([0, []]);
      const refresh = { type: "refresh_quota", force: false };
      onVisible.mockImplementation(() => t.send(refresh));
      for (const ev of ["visible", "pageshow", "online"] as const) {
        fireVisible(ev);
        expect(first.frames().slice(-2)).toEqual([refresh, { type: "ping" }]);
        first.receive(pong);
      }
      t.probe();
      const waiters = [t.waitForProbe(), t.waitForProbe()];
      t.stop();
      await Promise.all(waiters);
      first.onclose?.();
      for (const ev of ["visible", "pageshow", "online"] as const) fireVisible(ev);
      expect([first.readyState, vi.getTimerCount(), onClose.mock.calls.length]).toEqual([
        FakeSocket.CLOSED,
        0,
        0,
      ]);
      expect(onVisible).toHaveBeenCalledTimes(3);
      open().drop();
      t.stop();
      vi.advanceTimersByTime(RECONNECT_DELAY_MS);
      expect(FakeSocket.instances).toHaveLength(2);
      open();
      expect([onOpen.mock.calls, t.getEpoch()]).toEqual([[[1], [2], [3]], 3]);
    } finally {
      t.stop();
    }
  });

  it("does not reconnect after unmounting", () => {
    const { ws, unmount } = connected();
    unmount();
    // The browser reports the close asynchronously.
    act(() => ws.onclose?.());
    advanceTime(10_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe("history pages", () => {
  const settled = (timestamp: number, patch: Partial<Message> = {}) =>
    message(`m${timestamp}`, { timestamp, ...patch });
  const ids = (r: { current: TestServerHandle }) =>
    r.current.workspaces[0].messages.map((m) => m.id);

  it("does not take an older page as the history of an archived workspace", () => {
    const { result, ws } = connected();
    receive(ws, workspacePage([settled(51), settled(52)], null, true));
    act(() => void result.current.loadMessages("w", 51));
    receive(ws, { type: "workspace_archived", workspaceId: "w", archivedAt: 5 });
    receive(ws, workspacePage([settled(50), settled(51)], 51));
    expect(result.current.workspaces[0]).toMatchObject({ messagesLoaded: false, messages: [] });
  });

  const other = { ...W, id: "other", name: "other" };
  const large = "界".repeat(Math.ceil(1_048_576 / 3));
  const queued = settled(2, { kind: "user", status: "queued", steering: true, queuedFor: "a" });

  it("flushes a detached event on switch, keeping its owner until the queue and child settle", () => {
    const { result, ws, current } = connected(undefined, [W, other]);
    const select = result.current.setActiveTranscript;
    const prefix = settled(0, { content: large });
    const owner = settled(1, { content: large });
    const child = (kind: string, status: "running" | "completed") =>
      subagentEvent(kind, "child", { description: "detached task", status });
    const started = child("subagent_start", "running");
    act(() => {
      select("w");
      ws.receive(workspacePage([prefix, owner, queued], null, true));
    });
    act(() => {
      result.current.loadMessages("w", 0);
    });
    // Switch before the scheduled stream frame is applied.
    act(() => {
      ws.receive(streamFrame(started, owner.id));
      select(other.id);
    });
    expect(current()).toMatchObject({
      messagesLoaded: true,
      hasMore: true,
      loadingOlder: false,
      messages: [{ id: owner.id, events: [started] }, queued],
    });
    receive(ws, workspacePage([settled(-1), prefix], 0));
    expect(ids(result)).toEqual([owner.id, queued.id]);
    act(() => {
      select("w");
      result.current.loadMessages("w", 1);
    });
    receive(ws, workspacePage([settled(-1), prefix, owner], 1));
    expect(ids(result)).toEqual(["m-1", prefix.id, owner.id, queued.id]);
    expect(current().messages[2].events).toEqual([started]);
    act(() => {
      select(other.id);
      ws.receive(
        messageDoneFrame("w", queued.id, {
          status: "done",
          content: queued.content,
          queuedFor: null,
          steering: false,
          queued: false,
        }),
      );
      ws.receive(streamFrame(child("subagent_done", "completed"), owner.id));
    });
    frame();
    expect(current()).toMatchObject({ messages: [], messagesLoaded: false, queued: false });
  });

  it("keeps an overlapping live tail after eviction and reconciles queue state on reconnect", () => {
    const { result, ws, current } = connected(undefined, [W, other]);
    const select = result.current.setActiveTranscript;
    const tied = settled(2, { id: "earlier-tie" });
    const streaming = settled(3, { status: "streaming", content: "live" });
    act(() => {
      select("w");
      ws.receive(workspacePage([settled(0, { content: large })]));
    });
    act(() => select(other.id));
    expect(current().messagesLoaded).toBe(false);
    act(() => {
      for (const message of [tied, queued, streaming]) {
        ws.receive(newMessageFrame("w", message, { queued: true }));
      }
    });
    act(() => {
      select("w");
      result.current.loadMessages("w", undefined, 1);
      ws.receive(workspacePage([streaming], null, true));
    });
    expect(current()).toMatchObject({
      messagesLoaded: true,
      hasMore: true,
      messages: [tied, queued, streaming],
    });
    act(() => {
      ws.drop();
      vi.advanceTimersByTime(2_000);
    });
    const next = latestSocket();
    const done = { ...streaming, status: "done" as const, content: "finished while disconnected" };
    act(() => {
      openSnapshot(next, [{ ...W, queued: false, unread: 3 }, other]);
      result.current.loadMessages("w");
      next.receive(workspacePage([tied, done]));
    });
    expect(current()).toMatchObject({
      messages: [tied, done],
      messagesLoaded: true,
      queued: false,
      unread: 3,
    });
  });
});

describe("initial history loads and live aside metadata", () => {
  it("retires an initial load only on a first-page reply, and retries after an un-correlated error", () => {
    const { result, ws } = connected();
    const loads = () => ws.frames("load_messages").filter((f) => f.workspaceId === "w");
    act(() => {
      result.current.loadMessages("w");
      result.current.loadMessages("w");
    });
    expect(loads()).toHaveLength(1);
    // A paged (older) reply does not retire the pending first page.
    receive(ws, workspacePage([message("m-old", { timestamp: 1 })], 50, true));
    act(() => {
      result.current.loadMessages("w");
    });
    expect(loads()).toHaveLength(1);
    // An un-correlated server error un-poisons the retry on the same socket.
    receive(ws, { type: "error", message: "history unreadable" });
    act(() => {
      result.current.loadMessages("w");
    });
    expect(loads()).toHaveLength(2);
    // The first-page reply retires it again.
    receive(ws, workspacePage([message("m1", { content: "Hello" })]));
    act(() => {
      result.current.loadMessages("w");
    });
    expect(loads()).toHaveLength(3);
  });

  it("clears a pending initial load when the workspace is deleted", () => {
    const { result, ws } = connected();
    act(() => {
      result.current.loadMessages("w");
    });
    expect(ws.frames("load_messages")).toHaveLength(1);
    receive(ws, { type: "workspace_deleted", workspaceId: "w" });
    act(() => {
      result.current.loadMessages("w");
    });
    expect(ws.frames("load_messages")).toHaveLength(2);
  });

  it("merges rebuilt aside metadata from message_done updates", () => {
    const { result, ws } = connected();
    receive(
      ws,
      workspacePage([
        message("u1", {
          kind: "user",
          agentId: null,
          content: "hi",
          status: "queued",
          queuedFor: "a1",
          aside: { fanout: "f1", index: 0, included: [] },
        }),
      ]),
    );
    receive(ws, {
      type: "message_done",
      workspaceId: "w",
      messageId: "u1",
      status: "starting",
      content: "hi",
      queuedFor: "a1",
      aside: { fanout: "f1", index: 0, included: ["r1"] },
    });
    expect(result.current.workspaces[0].messages[0].aside?.included).toEqual(["r1"]);
  });
});

describe("buildId auto-reload", () => {
  const originalLocation = window.location;
  let reloadMock: ReturnType<typeof vi.fn>;

  function setBuildMeta(buildId: string | null) {
    document.querySelector('meta[name="yaat-build"]')?.remove();
    if (buildId !== null) {
      const meta = document.createElement("meta");
      meta.setAttribute("name", "yaat-build");
      meta.setAttribute("content", buildId);
      document.head.appendChild(meta);
    }
  }

  beforeEach(() => {
    sessionStorage.clear();
    setBuildMeta(null);
    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, reload: reloadMock },
    });
  });

  afterEach(() => {
    setBuildMeta(null);
    sessionStorage.clear();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  });

  it("reloads immediately on cold start when HTML buildId differs from first init buildId", () => {
    setBuildMeta("build-old");
    const client = new ServerClient({ mode: "live" });
    client.handleServerMessage({ ...initFrame([W]), buildId: "build-new" });

    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBe("build-new");
    expect(client.getState().workspaces).toEqual([]);
  });

  it("prevents an infinite reload loop when stale HTML persists after reloading for the same target, and resets once matched", () => {
    setBuildMeta("build-old");
    sessionStorage.setItem(AUTO_RELOAD_TARGET, "build-new");

    const staleClient = new ServerClient({ mode: "live" });
    staleClient.handleServerMessage({ ...initFrame([W]), buildId: "build-new" });

    expect(reloadMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBeNull();
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBe("build-new");
    expect(staleClient.getState().workspaces).toEqual([W]);

    // A later deploy to a newer build still triggers a single reload attempt.
    staleClient.handleServerMessage({ ...initFrame([W]), buildId: "build-newer" });
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBe("build-newer");

    // Rolling back to the already-loaded HTML buildId does not reload and clears the loop guard.
    reloadMock.mockClear();
    sessionStorage.removeItem(AUTO_RELOAD);
    sessionStorage.setItem(AUTO_RELOAD_TARGET, "build-new");
    const rollbackClient = new ServerClient({ mode: "live" });
    rollbackClient.handleServerMessage({ ...initFrame([W]), buildId: "build-new" });
    rollbackClient.handleServerMessage({ ...initFrame([W]), buildId: "build-old" });
    expect(reloadMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBeNull();

    // Once the served HTML matches the server buildId, the loop guard clears.
    reloadMock.mockClear();
    sessionStorage.removeItem(AUTO_RELOAD);
    sessionStorage.setItem(AUTO_RELOAD_TARGET, "build-newer");
    setBuildMeta("build-newer");
    const freshClient = new ServerClient({ mode: "live" });
    freshClient.handleServerMessage({ ...initFrame([W]), buildId: "build-newer" });

    expect(reloadMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBeNull();
    expect(freshClient.getState().workspaces).toEqual([W]);
  });

  it("avoids an unguarded reload loop when sessionStorage throws on stale HTML", () => {
    setBuildMeta("build-old");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });
    try {
      const client = new ServerClient({ mode: "live" });
      client.handleServerMessage({ ...initFrame([W]), buildId: "build-new" });

      expect(reloadMock).not.toHaveBeenCalled();
      expect(client.getState().workspaces).toEqual([W]);
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("does not reload on first connect when HTML buildId matches or is absent, and still reloads on subsequent mismatch", () => {
    for (const initialMeta of ["build-1", null, ""]) {
      reloadMock.mockClear();
      sessionStorage.clear();
      setBuildMeta(initialMeta);

      const client = new ServerClient({ mode: "live" });
      client.handleServerMessage({ ...initFrame([W]), buildId: "build-1" });
      expect(reloadMock).not.toHaveBeenCalled();
      expect(client.getState().workspaces).toEqual([W]);

      client.handleServerMessage({ ...initFrame([W]), buildId: "build-2" });
      expect(reloadMock).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");
      expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBe("build-2");
    }
  });
});
