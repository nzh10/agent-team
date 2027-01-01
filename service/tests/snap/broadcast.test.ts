import { MemoryReplies } from "../../src/memory/reply";
// Replays Codex and Pi fixtures through the real session and workspace,
// captures broadcast frames, and folds them with the client's own functions.
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import type { StreamEvent } from "../../src/session/types";
import { LocalHost, HostRegistry } from "../../src/session/host";
import { Workspace } from "../../src/workspace/workspace";
import { type AgentRuntimeInfo } from "../../src/workspace/types";
import { summarizeMessages, toWireEvent } from "../../src/workspace/summary";
import {
  messageDetailsFrame,
  messageDoneFrame,
  newMessageFrame,
  streamEventFrame,
  workspaceMessagesFrame,
} from "../../src/server/transcript-wire";
import { readTracePage } from "../../../shared/subagent-trace";
import type { ServerWsMessage } from "../../../shared/ws-protocol";
import { nativeTape, summary } from "./native-tools";
import { closeHistory, saveWorkspace, saveIndex, loadAll } from "../../src/workspace/state";
import { PiSession } from "../../src/session/pi";
import { testDirectory } from "../unit/helpers/temp-directory";
import { join } from "node:path";
import { messageSegments } from "../../../webview/src/chat/messageSegments";
import { splitEvents } from "../../../webview/src/chat/events";
import {
  type Backend,
  type Fixture,
  type Recording,
  type ReplayCallbacks,
  readRecording,
  recordingPath,
  replay as replaySnap,
  loadFixture,
} from "./harness";
import { ClientStore, type FlushScheduler } from "../../../webview/src/state/clientStore";
import {
  isContextClearedMessage,
  isForkableAnchorReply,
  isInterruptedMessage,
  type Message as ClientMessage,
} from "../../../webview/src/domain/client";

type Frame = Record<string, unknown> & { type: string; t: number };
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// Reconnect initially receives summaries. Expand each reply as a reader would.
function reconnectFrames(ws: Workspace): Frame[] {
  return [
    workspaceMessagesFrame(ws, undefined, undefined),
    ...ws.messages.filter((m) => m.kind === "agent").map((m) => messageDetailsFrame(ws.id, m)),
  ].map((frame) => ({ ...clone(frame), t: Date.now() }));
}

async function replayBroadcast(backend: Backend, name: string) {
  const rec = readRecording(recordingPath(backend, name));
  return captureBroadcast(backend, rec, await loadFixture(backend, name));
}

async function captureBroadcast(
  backend: Backend,
  rec: Recording,
  fixture: Fixture,
  onQuestion?: (ws: Workspace) => void,
) {
  const frames: Frame[] = [];
  const liveAgents = new Map<string, AgentRuntimeInfo>();
  const at = () => Date.now();
  let heldParity: { live: Frame[]; reopened: Frame[] } | undefined;
  const captured: { id: string; frameCount: number }[] = [];
  const cb: ReplayCallbacks = {
    onUserSubmission: ({ messageId }) =>
      captured.push({ id: messageId, frameCount: frames.length }),
    onDialog(event) {
      frames.push(
        event.type === "ui_dialog_request"
          ? { ...clone(event), t: at() }
          : { type: event.type, ...event.dialog, reason: event.reason, t: at() },
      );
    },
    onAgentUpdated: (_ws, agent) => {
      liveAgents.set(agent.id, clone(agent));
      frames.push({ type: "agent_updated", t: at(), agent: clone(agent) });
    },
    onNewMessage: (ws, message) => frames.push({ ...clone(newMessageFrame(ws, message)), t: at() }),
    onStreamEvent: (...args) => {
      const frame = streamEventFrame(...args);
      frames.push({ ...clone(frame), t: at() });
      if (frame.event.kind === "retry") {
        expect(frame.streamAt).toBeUndefined();
        expect(
          clientFold(frames, "each").msgs.find((m) => m.id === frame.messageId)?.waitingSince,
        ).toBe(args[1].waitingSince);
      }
      if (frame.event.kind === "thinking_delta") {
        const live = clientFold(frames, "each").msgs.find((m) => m.id === frame.messageId);
        const snapshot = summarizeMessages([args[1]])[0];
        expect(snapshot.liveThinking).toBe(live?.liveThinking);
        expect(snapshot.liveThinkingSince).toBe(live?.liveThinkingSince);
      }
      if (frame.event.kind === "compact" && frame.event.phase === "started") {
        const live = clientFold(frames, "each").msgs.find((m) => m.id === frame.messageId);
        const snapshot = summarizeMessages([args[1]])[0];
        expect(liveAgents.get(args[1].agentId!)?.compacting).toBe(true);
        expect(live?.status).toBe("streaming");
        expect(snapshot.status).toBe("streaming");
        expect(live?.waitingSince).toBe(snapshot.waitingSince);
        expect(live?.events?.filter((e) => e.kind === "compact")).toMatchObject(
          (snapshot.events ?? []).filter((e) => e.kind === "compact"),
        );
      }
    },
    onMessageDone: (...args) =>
      frames.push({ ...clone(messageDoneFrame(args, () => undefined)), t: at() }),
  };
  const replayed = await replaySnap(backend, rec, fixture, cb, undefined, undefined, (name, ws) => {
    if (name !== "afterStop" && name !== "questionOpen") return;
    if (name === "questionOpen") onQuestion?.(ws);
    heldParity = { live: clone(frames), reopened: reconnectFrames(ws) };
  });
  return {
    frames,
    captured,
    heldParity,
    workspace: replayed.workspace,
    messages: replayed.messages,
    workspaceState: replayed.workspaceState,
    liveAgents,
  };
}

interface LiveSpan {
  messageId: string;
  openedAt: number;
  closedAt: number | null;
  closedBy: string | null;
}

const MANUAL_SCHEDULER: FlushScheduler = {
  isHidden: () => false,
  scheduleFrame: () => () => {},
  scheduleHidden: () => () => {},
};

// Runs captured broadcast frames through the real ClientStore projection
// (stream events wait for a flush; message_done flushes first, then settles).
function clientFold(frames: Frame[], mode: "each" | "hidden") {
  const store = new ClientStore({ retainInactive: false, scheduler: MANUAL_SCHEDULER });
  store.applyFrame({
    type: "workspace_created",
    workspace: {
      id: "ws",
      name: "ws",
      project: "ws",
      hostId: "local",
      cwd: "/",
      createdAt: 0,
      agents: [],
      messages: [],
      messagesLoaded: true,
      hasMore: false,
    },
  });
  const currentMsgs = () => store.getState().workspaces[0].messages;
  const spans: LiveSpan[] = [];
  const open = new Map<string, LiveSpan>();
  const observe = (t: number, by: string) => {
    for (const m of currentMsgs()) {
      const o = open.get(m.id);
      if (m.liveThinking != null && !o) {
        const s = { messageId: m.id, openedAt: t, closedAt: null, closedBy: null };
        open.set(m.id, s);
        spans.push(s);
      } else if (m.liveThinking == null && o) {
        o.closedAt = t;
        o.closedBy = by;
        open.delete(m.id);
      }
    }
  };
  for (const f of frames) {
    if (f.type === "message_done") {
      store.flushStreamEvents();
      observe(f.t, "flush-before-done");
      store.applyFrame({ ...f, workspaceId: "ws" } as unknown as ServerWsMessage);
      observe(f.t, "message_done");
    } else {
      store.applyFrame({ ...f, workspaceId: "ws" } as unknown as ServerWsMessage);
      if (f.type === "stream_event" && mode === "each") {
        store.flushStreamEvents();
        observe(f.t, (f.event as StreamEvent).kind);
      }
    }
  }
  store.flushStreamEvents();
  observe(Infinity, "end");
  const dialogs = store.getState().pendingDialogs;
  store.dispose();
  return { msgs: currentMsgs(), spans, dialogs };
}

function expectLiveNotice(frames: Frame[], reply: ClientMessage, mode: "each" | "hidden") {
  const done = frames.findIndex((f) => f.type === "message_done" && f.messageId === reply.id);
  expect(done).toBeGreaterThan(0);
  const live = clientFold(frames.slice(0, done), mode).msgs.find((m) => m.id === reply.id);
  expect(live?.content).toBe(reply.content);
  expect(live?.events?.filter((e) => e.kind === "notice")).toMatchObject(
    (reply.events ?? []).filter((e) => e.kind === "notice"),
  );
}

const FIXTURES: Array<[Backend, string]> = [
  ["codex", "tools"],
  ["codex", "panel-refresh"],
  ["codex", "session-lifecycle"],
  ["pi", "antigravity-acp-turn"],
  ["pi", "acp-isolation-hold"],
  ["pi", "tools-bash-edit"],
  ["pi", "crash-and-restore"],
  ["pi", "pi-journey-collaboration"],
  ["pi", "pi-journey-abort-and-failures"],
  ["pi", "panel-tools-roundtrip"],
  ["pi", "panel-question-roundtrip"],
];

describe("broadcast parity", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps interrupted replies unforkable and context clears identifiable after reconnect", async () => {
    const { frames, workspace, captured } = await replayBroadcast("codex", "steer-interrupt");
    const users = workspace.messages.filter((m) => m.kind === "user");
    const stopped = workspace.messages.find((m) => m.kind === "agent")!;
    // Acknowledging an unread steer must not extract it. Only the subsequent
    // delivery, after the interrupted turn has closed, can release its prose.
    expect(captured.map((v) => v.id)).toEqual(users.map((m) => m.id));
    expect(frames.slice(0, captured[1].frameCount)).toContainEqual(
      expect.objectContaining({ type: "message_done", messageId: stopped.id }),
    );
    expect(workspace.clearContext(stopped.agentId!)).toBe(true);
    const live = clientFold(frames, "each").msgs;
    const reopened = clientFold(reconnectFrames(workspace), "each").msgs;
    expect(reopened).toEqual(live);
    const reply = live.find((m) => m.id === stopped.id)!;
    expect(reply).toMatchObject({ status: "done", interrupted: true });
    expect(isInterruptedMessage(reply)).toBe(true);
    expect(isForkableAnchorReply(reply)).toBe(false);
    const clear = live.at(-1)!;
    expect(clear).toMatchObject({ kind: "system", systemKind: "context_cleared" });
    expect(isContextClearedMessage(clear)).toBe(true);
  });

  it("preserves the reply's completedAt across a late context patch and history reload", async () => {
    const { frames, workspace, workspaceState } = await replayBroadcast("pi", "tools-bash-edit");
    const reply = workspace.messages.find((m) => m.kind === "agent")!;
    const [settled, contextUpdate] = frames.filter(
      (f) => f.type === "message_done" && f.messageId === reply.id,
    );
    expect(settled).toMatchObject({ status: "done", completedAt: settled.t });
    expect(settled.t).toBeGreaterThanOrEqual(reply.timestamp);
    expect(contextUpdate.t).toBeGreaterThan(settled.t);
    expect(contextUpdate).toMatchObject({ completedAt: settled.t, context: { tokens: 1556 } });
    expect(reply.completedAt).toBe(settled.t);
    expect(clientFold(frames, "each").msgs.find((m) => m.id === reply.id)?.completedAt).toBe(
      settled.t,
    );

    const dir = testDirectory("completed-at-history-");
    onTestFinished(() => closeHistory(dir));
    saveWorkspace(dir, { ...workspaceState, messages: workspace.messages });
    saveIndex(dir, [workspaceState.id]);
    closeHistory(dir);
    const [reloaded] = loadAll(dir);
    const registry = new HostRegistry();
    registry.register(new LocalHost("local", "Local"));
    const reopened = Workspace.fromState(reloaded, registry);
    expect(workspaceMessagesFrame(reopened, undefined, undefined).messages).toContainEqual(
      expect.objectContaining({ id: reply.id, detail: "summary", completedAt: settled.t }),
    );
  });

  it("merges streaming and late recall plans across live delivery, reconnect and history.db", async () => {
    const replies = new MemoryReplies();
    const first = { cardId: "one", version: 1, title: "First", action: "injected" as const };
    const second = { ...first, cardId: "L1-0001", title: "在自用工具上坚持 graph-first" };
    const legacy = { cardId: "L1-LEGACY", version: 1, title: "", action: "injected" as const };
    const initial = {
      traceId: "plan1",
      active: 3,
      carried: 0,
      entries: [first, second, legacy],
      fallback: "timeout" as const,
      vectorMs: 1801,
    };
    const name = "panel-question-roundtrip";
    const { frames, workspace, workspaceState } = await captureBroadcast(
      "pi",
      readRecording(recordingPath("pi", name)),
      await loadFixture("pi", name),
      (ws) => {
        const streaming = ws.messages.find((m) => m.kind === "agent" && m.status === "streaming")!;
        ws.recordMemory(
          streaming.agentId!,
          replies.settle(initial, new Set(["one", "L1-0001", "L1-LEGACY"])),
          undefined,
        );
        expect(streaming.memory).toBeUndefined();
        ws.recordMemory(
          streaming.agentId!,
          replies.settle(initial, new Set(["one", "L1-0001", "L1-LEGACY"])),
          ws.agentInput(streaming.agentId!),
        );
      },
    );
    const reply = workspace.messages.filter((m) => m.kind === "agent").at(-1)!;
    expect(reply.status).toBe("done");
    expect(clientFold(frames, "each").msgs.find((m) => m.id === reply.id)?.memory).toEqual(initial);
    const update = { ...first, version: 2, action: "updated" as const };
    workspace.recordMemory(
      reply.agentId!,
      replies.settle(
        {
          traceId: "plan2",
          active: 4,
          entries: [update],
          vectorMs: 2,
        },
        new Set(["one", "L1-0001", "L1-LEGACY", "other"]),
      ),
      workspace.agentInput(reply.agentId!),
    );
    const expected = {
      traceId: "plan2",
      active: 4,
      carried: 1,
      entries: [second, legacy, update],
      vectorMs: 2,
    };
    for (const batch of [frames, reconnectFrames(workspace)]) {
      expect(clientFold(batch, "each").msgs.find((m) => m.id === reply.id)?.memory).toEqual(
        expected,
      );
    }
    const dir = testDirectory("memory-history-");
    onTestFinished(() => closeHistory(dir));
    saveWorkspace(dir, { ...workspaceState, messages: workspace.messages });
    saveIndex(dir, [workspaceState.id]);
    closeHistory(dir);
    const [reloaded] = loadAll(dir);
    expect(summarizeMessages(reloaded.messages!).find((m) => m.id === reply.id)?.memory).toEqual(
      expected,
    );
  });

  it("keeps carried exact across multi-plan turns even when plan 1 injects more than 12 cards", async () => {
    const name = "panel-question-roundtrip";
    const { workspace } = await captureBroadcast(
      "pi",
      readRecording(recordingPath("pi", name)),
      await loadFixture("pi", name),
    );
    const reply = workspace.messages.filter((m) => m.kind === "agent").at(-1)!;
    const replies = new MemoryReplies();
    const owner = workspace.agentInput(reply.agentId!)!;
    const injectedIds = Array.from({ length: 13 }, (_, idx) => `new-${idx + 1}`);
    const activeIds = new Set(["carried-1", "carried-2", ...injectedIds]);
    // Plan 1: 2 carried cards + 13 newly injected cards -> carried = 2, display bounded to 12.
    workspace.recordMemory(
      reply.agentId!,
      replies.settle(
        {
          traceId: "plan-1",
          active: activeIds.size,
          carried: 2,
          entries: injectedIds.map((cardId) => ({
            cardId,
            version: 1,
            title: cardId,
            action: "injected",
          })),
        },
        activeIds,
      ),
      owner,
    );
    expect(reply.memory).toMatchObject({ active: 15, carried: 2 });
    expect(reply.memory?.entries).toHaveLength(12);

    // Plan 2: updates carried-1 in the same reply -> only carried-2 remains unchanged (carried = 1).
    workspace.recordMemory(
      reply.agentId!,
      replies.settle(
        {
          traceId: "plan-2",
          active: activeIds.size,
          carried: 14,
          entries: [{ cardId: "carried-1", version: 2, title: "Carried 1", action: "updated" }],
        },
        activeIds,
      ),
      owner,
    );
    expect(reply.memory).toMatchObject({ active: 15, carried: 1 });
    expect(reply.memory?.entries).toHaveLength(12);
    expect(reply.memory?.entries.at(-1)).toMatchObject({
      cardId: "carried-1",
      action: "updated",
    });
  });

  it("prioritizes active entries and drops superseded entries across capped memory plans", async () => {
    const { workspace } = await replayBroadcast("pi", "panel-question-roundtrip");
    const reply = workspace.messages.filter((m) => m.kind === "agent").at(-1)!;
    const replies = new MemoryReplies();
    const owner = workspace.agentInput(reply.agentId!)!;
    const active = new Set(["card-x", "a-2", "a-3", "a-4", "a-5"]);
    workspace.recordMemory(
      reply.agentId!,
      replies.settle(
        {
          traceId: "plan-1",
          active: active.size,
          carried: 0,
          entries: [...active].map((cardId) => ({
            cardId,
            version: 2,
            title: `Active ${cardId}`,
            action: "updated",
          })),
        },
        active,
      ),
      owner,
    );
    const revokedIds = Array.from({ length: 10 }, (_, idx) => `rev-${idx + 1}`);
    workspace.recordMemory(
      reply.agentId!,
      replies.settle(
        {
          traceId: "plan-2",
          active: active.size,
          carried: 0,
          entries: revokedIds.map((cardId) => ({
            cardId,
            version: 1,
            title: `Revoked ${cardId}`,
            action: "revoked",
          })),
        },
        active,
      ),
      owner,
    );
    expect(reply.memory?.entries).toHaveLength(12);
    expect(
      reply.memory?.entries.filter((e) => e.action === "updated").map((e) => e.cardId),
    ).toEqual([...active]);
    expect(reply.memory?.entries.filter((e) => e.action === "revoked")).toHaveLength(7);

    // Keep updating the other four active cards while revoking card-x.
    const updates = [
      ...Array.from(active).slice(1),
      ...Array.from({ length: 7 }, (_, i) => `u-${i + 1}`),
    ];
    workspace.recordMemory(
      reply.agentId!,
      replies.settle(
        {
          traceId: "plan-3",
          active: updates.length,
          carried: 0,

          entries: [
            ...updates.map((cardId) => ({
              cardId,
              version: 2,
              title: `Updated ${cardId}`,
              action: "updated" as const,
            })),
            { cardId: "card-x", version: 2, title: "Card X", action: "revoked" },
            { cardId: "card-y", version: 1, title: "Card Y", action: "revoked" as const },
          ],
        },
        new Set(updates),
      ),
      owner,
    );
    expect(reply.memory?.entries.find((e) => e.cardId === "card-x")).toBeUndefined();
    expect(reply.memory?.entries.filter((e) => e.action === "updated")).toHaveLength(11);
    expect(reply.memory?.entries.find((e) => e.cardId === "card-y")?.action).toBe("revoked");

    // Inverse direction: card-y is re-injected in plan-4 alongside 12 other active cards
    // so card-y itself is capped out of summary.entries, yet its stale revoked row must vanish.
    const reinjected = Array.from({ length: 12 }, (_, idx) => `n-${idx + 1}`);
    workspace.recordMemory(
      reply.agentId!,
      replies.settle(
        {
          traceId: "plan-4",
          active: 13,
          carried: 0,
          entries: ["card-y", ...reinjected].map((cardId) => ({
            cardId,
            version: 1,
            title: `New ${cardId}`,
            action: "injected" as const,
          })),
        },
        new Set(["card-y", ...reinjected]),
      ),
      owner,
    );
    expect(reply.memory?.entries.find((e) => e.cardId === "card-y")).toBeUndefined();
    expect(reply.memory?.entries.filter((e) => e.action === "revoked")).toHaveLength(0);
  });

  it("keeps native cards and media warnings identical on the wire and in reopened history", async () => {
    const { tape, dir } = await nativeTape();
    const { frames, messages, workspaceState } = await captureBroadcast(
      "pi",
      tape,
      await loadFixture("pi", "antigravity-acp-turn"),
    );
    onTestFinished(() => closeHistory(dir));
    saveWorkspace(dir, { ...workspaceState, messages });
    saveIndex(dir, [workspaceState.id]);
    closeHistory(dir);
    const [reloaded] = loadAll(dir);
    const reply = reloaded.messages!.at(-1)!;
    const live = clientFold(
      frames.slice(
        0,
        frames.findIndex((f) => f.type === "message_done" && f.messageId === reply.id),
      ),
      "each",
    ).msgs.at(-1)!;
    const persisted = clone(reply.events!.map(toWireEvent));
    // waitingSince clocks are live-only until message_done.
    expect(clone(live.events!.map(({ waitingSince: _, ...event }) => event))).toEqual(persisted);
    expect(clone(clientFold(frames, "hidden").msgs.at(-1)!.events)).toEqual(persisted);
    expect(reply.content).toBe("BeforeAfter");
    for (const message of [live, summarizeMessages([reply])[0]]) {
      const { segments } = messageSegments(
        message.content,
        message.events!,
        message.status === "streaming",
      );
      expect(segments.map((s) => s.text).filter(Boolean)).toEqual(["BeforeAfter"]);
    }
    const cards = reply.events!.filter((e) => e.kind === "tool_use");
    expect(cards.map((e) => e.toolName)).toEqual([
      "read",
      "Write",
      "Read",
      "Edit",
      "WebSearch",
      "mcp_panel_run",
    ]);
    for (const card of cards.slice(1))
      expect(card).toMatchObject({
        contentOffset: 6,
        toolUseId: expect.any(String) as unknown,
        durationMs: expect.any(Number) as unknown,
      });
    expect(cards[1].toolInput?.file_path).toBe(join(dir, "notes.txt"));
    expect(cards[2].toolInput?.file_path).toBe(join(dir, "book.pdf"));
    expect(cards[2].toolResult).toContain("2: beta");
    expect(cards[3].toolInput?.file_path).toBe(join(dir, "notes.txt"));
    expect(cards[3].content).toMatch(/alpha.*ALPHA.*gamma.*GAMMA/s);
    expect(cards[4]).toMatchObject({ toolResultIsMarkdown: true, toolResult: summary });
    expect(cards[5].toolResultIsError).toBe(true);
    expect(reply.events!.filter((e) => e.kind === "notice")).toMatchObject([
      { level: "warning", content: expect.stringContaining("/compact") as unknown },
    ]);
    const restored = PiSession.fromState(reloaded.agents[0].session);
    expect(restored.getState().mediaContext).toEqual({ bytes: 20 * 1024 * 1024, files: 2 });
    restored.resetContext();
    expect(restored.getState().mediaContext).toBeUndefined();
  });

  it("closes a pending native read on abort without counting the file", async () => {
    const { tape } = await nativeTape("abort");
    const { messages, workspaceState } = await captureBroadcast(
      "pi",
      tape,
      await loadFixture("pi", "antigravity-acp-turn"),
    );
    expect(messages.at(-1)!.events!.find((e) => e.toolName === "Read")).toMatchObject({
      toolResult: "Interrupted",
      toolResultIsError: true,
    });
    expect(workspaceState.agents[0].session.mediaContext).toEqual({
      bytes: 12 * 1024 * 1024,
      files: 1,
    });
  });

  it("opens the reasoning clock on native item start and closes it even with an empty summary", async () => {
    const rec = readRecording(recordingPath("codex", "tools"));
    const base = Date.parse(rec.header.recordedAt) - rec.entries.at(-1)!.t;
    const boundaries: number[] = [];
    for (const e of rec.entries) {
      if (!("frame" in e)) continue;
      const f = e.frame as {
        method?: string;
        params?: { item?: { type: string; summary: string[]; content: string[] } };
      };
      const item = f.params?.item;
      if (item?.type !== "reasoning") continue;
      boundaries.push(base + e.t);
      if (f.method === "item/completed") {
        item.summary = [];
        item.content = [];
      }
    }
    const clocks: Array<[number, number | undefined, number | undefined, string | undefined]> = [];
    let expectedLive = "";
    const { workspaceState } = await replaySnap("codex", rec, await loadFixture("codex", "tools"), {
      onNewMessage: () => {},
      onMessageDone: () => {},
      onStreamEvent(_id, message, event) {
        if (event.kind !== "thinking_delta") return;
        const row = summarizeMessages([message])[0];
        clocks.push([Date.now(), row.liveThinkingSince, row.waitingSince, row.liveThinking]);
        if (event.durationMs == null) {
          expectedLive += event.content;
          expect(row.liveThinking).toBe(expectedLive);
        } else {
          expect(row.liveThinking).toBeUndefined();
        }
      },
    });
    const [start, end] = boundaries;
    expect(clocks[0]).toEqual([start, start, undefined, ""]);
    expect(clocks.slice(1, -1).map(([, since]) => since)).toEqual([start]);
    expect(clocks.at(-1)).toEqual([end, undefined, end, undefined]);
    expect(JSON.stringify(workspaceState)).not.toContain("liveThinking");
  });

  it("pi publishes tool output as agent progress only", async () => {
    const tape = readRecording(recordingPath("pi", "tools-bash-edit"));
    const output = tape.entries.find(
      (e) => "frame" in e && (e.frame as Record<string, unknown>).type === "tool_execution_update",
    )!;
    const base = Date.parse(tape.header.recordedAt) - tape.entries.at(-1)!.t;
    const at = base + output.t;
    const { frames } = await captureBroadcast(
      "pi",
      tape,
      await loadFixture("pi", "tools-bash-edit"),
    );
    const updates = frames.filter((f) => f.t === at);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      type: "agent_updated",
      agent: { busy: true, lastStreamAt: at },
    });
  });

  it("codex publishes bounded tool_progress alongside agent progress for outputDelta", async () => {
    const tape = readRecording(recordingPath("codex", "steer-late-command"));
    const output = tape.entries.find(
      (e) =>
        "frame" in e &&
        (e.frame as Record<string, unknown>).method === "item/commandExecution/outputDelta",
    )!;
    const base = Date.parse(tape.header.recordedAt) - tape.entries.at(-1)!.t;
    const at = base + output.t;
    const { frames, workspaceState } = await captureBroadcast(
      "codex",
      tape,
      await loadFixture("codex", "steer-late-command"),
    );
    const updates = frames.filter((f) => f.t === at);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({
      type: "stream_event",
      event: { kind: "tool_progress", content: "apricot\n" },
    });
    expect(updates[1]).toMatchObject({
      type: "agent_updated",
      agent: { busy: true, lastStreamAt: at },
    });
    expect(JSON.stringify(workspaceState)).not.toContain("liveOutput");
  });

  it.each([
    ["pi", "pi-journey-collaboration"],
    ["codex", "session-lifecycle"],
  ] as const)("%s/%s announces the reply before clearing dispatch", async (backend, name) => {
    const { frames, messages } = await replayBroadcast(backend, name);
    const input = messages.find((msg) => msg.kind === "user")!;
    const dispatching = frames.findIndex(
      (f) => f.type === "message_done" && f.messageId === input.id && f.status === "dispatching",
    );
    const opened = frames.findIndex(
      (f) =>
        f.type === "new_message" &&
        (f.message as ClientMessage).replyTo === input.id &&
        (f.message as ClientMessage).status === "streaming",
    );
    const cleared = frames.findIndex(
      (f) => f.type === "message_done" && f.messageId === input.id && f.status === "done",
    );
    expect(dispatching).toBeGreaterThanOrEqual(0);
    expect(opened).toBeGreaterThan(dispatching);
    expect(cleared).toBeGreaterThan(opened);
    expect(frames[cleared]).toMatchObject({ queuedFor: null, steering: false });
  });

  it.each([
    ["pi", "pi-journey-collaboration", { window: 100000, estimated: true }],
    ["pi", "tools-bash-edit", { tokens: 1556, window: 272000, estimated: true }],
    ["pi", "antigravity-acp-turn", { tokens: 15444, window: 1000000, estimated: true }],
    ["codex", "session-lifecycle", { window: 258400, estimated: true }],
  ] as const)(
    "%s/%s keeps occupancy through broadcast and workspace reopen",
    async (backend, name, expected) => {
      const { frames, workspaceState, liveAgents } = await replayBroadcast(backend, name);
      const registry = new HostRegistry();
      registry.register(new LocalHost("local", "Local"));
      const reopened = Workspace.fromState(clone(workspaceState), registry).getInfo();
      const storedReply = reopened.messages.filter((m) => m.kind === "agent").at(-1)!;
      expect(storedReply.context).toMatchObject(expected);
      expect(storedReply.context?.tokens).toBeGreaterThan(0);
      expect(liveAgents.get(reopened.agents[0].id)?.context).toEqual(storedReply.context);
      expect(reopened.agents[0].context).toEqual(storedReply.context);
      for (const mode of ["each", "hidden"] as const) {
        const { msgs } = clientFold(frames, mode);
        expect(msgs.find((m) => m.id === storedReply.id)?.context).toEqual(storedReply.context);
      }
    },
  );

  it("keeps detached child status off the still-running launch turn's clock", async () => {
    const name = "pi-journey-collaboration";
    const tape = readRecording(recordingPath("pi", name));
    const entries = tape.entries;
    const busyStart = entries.findIndex(
      (e) => "step" in e && e.step.op === "send" && e.step.text === "journey-step:busy",
    );
    const launch = entries.findIndex(
      (e, i) =>
        i > busyStart &&
        "frame" in e &&
        (e.frame as { type: string; toolName?: string }).type === "tool_execution_end" &&
        (e.frame as { toolName?: string }).toolName === "subagent",
    );
    const { t } = entries.find((e, i) => i > launch && "panel" in e && e.panel.kind === "status")!;
    const { frames } = await captureBroadcast("pi", tape, await loadFixture("pi", name));
    const base = Date.parse(tape.header.recordedAt) - entries.at(-1)!.t;
    const updates = frames.filter((f) => f.type === "agent_updated" && f.t === base + t);
    expect(updates.length).toBeGreaterThan(0);
    for (const update of updates)
      expect(update.agent).toMatchObject({ busy: true, lastStreamAt: base + entries[launch].t });
  });

  for (const [backend, name] of FIXTURES) {
    for (const mode of ["each", "hidden"] as const) {
      it(`${backend}/${name} (${mode} flush): client converges on the whole message, live view closed`, async () => {
        const { frames, heldParity, workspace, messages, workspaceState, liveAgents } =
          await replayBroadcast(backend, name);
        for (const agent of liveAgents.values()) expect(agent.compacting).toBeUndefined();
        // Thinking deltas are relayed, never persisted.
        const deltas = frames.filter(
          (f) => f.type === "stream_event" && (f.event as StreamEvent).kind === "thinking_delta",
        );
        const hasThinking = ![
          "pi-journey-abort-and-failures",
          "tools-bash-edit",
          "crash-and-restore",
          "panel-tools-roundtrip",
          "panel-question-roundtrip",
          "session-lifecycle",
          "panel-refresh",
        ].includes(name); // No reasoning block on these tapes.
        if (hasThinking) expect(deltas.length).toBeGreaterThan(0);
        else expect(deltas).toHaveLength(0);
        for (const m of messages) {
          expect(m.events?.some((e) => e.kind === "thinking_delta") ?? false).toBe(false);
        }
        const { msgs, spans, dialogs } = clientFold(frames, mode);
        if (name === "panel-question-roundtrip") {
          const live = clientFold(heldParity!.live, mode);
          const reopened = clientFold(heldParity!.reopened, mode);
          expect(live.dialogs).toMatchObject([
            {
              method: "questions",
              questions: [
                {
                  id: "q",
                  question: "Choose a plan",
                  isOther: false,
                  multiSelect: false,
                  options: [{ label: "A" }, { label: "B" }],
                },
              ],
            },
          ]);
          expect(reopened.dialogs).toEqual(live.dialogs);
          for (const view of [live, reopened]) {
            const reply = view.msgs.at(-1)!;
            expect(reply.status).toBe("streaming");
            expect(reply.liveThinking).toBeUndefined();
            expect(reply.liveThinkingSince).toBeUndefined();
          }
          expect(dialogs).toEqual([]);
          const settled = clientFold(reconnectFrames(workspace), mode);
          expect(settled.dialogs).toEqual([]);
          expect(clone(settled.msgs)).toEqual(clone(msgs));
        }
        expect(msgs.map((m) => m.id)).toEqual(messages.map((m) => m.id));
        for (const m of msgs) expect(m.liveThinking, `${m.id} liveThinking`).toBeUndefined();
        messages.forEach((sm, i) => {
          const cm = msgs[i];
          expect(cm.status, `status ${i}`).toBe(sm.status);
          expect(cm.content, `content ${i}`).toBe(sm.content);
          expect(cm.queuedFor, `queuedFor ${i}`).toBe(sm.queuedFor);
          expect(cm.steering, `steering ${i}`).toBe(sm.steering);
          expect(cm.pendingDelivery, `pendingDelivery ${i}`).toBe(sm.pendingDelivery);
          expect(cm.replyTo, `replyTo ${i}`).toBe(sm.replyTo);
          expect(cm.thinking, `thinking ${i}`).toEqual(sm.thinking);
          expect(cm.context, `context ${i}`).toEqual(sm.context);
          expect(cm.effort, `effort ${i}`).toEqual(sm.effort);
          expect(clone(cm.events ?? []), `events ${i}`).toEqual(
            clone((sm.events ?? []).map(toWireEvent)),
          );
        });
        if (name === "acp-isolation-hold") {
          expect(heldParity).toBeDefined();
          const heldLive = clientFold(heldParity!.live, mode).msgs;
          const heldReopened = clientFold(heldParity!.reopened, mode).msgs;
          expect(heldLive.some((m) => m.kind === "user" && m.status === "queued")).toBe(true);
          expect(clone(heldReopened)).toEqual(clone(heldLive));

          const reopened = clientFold(reconnectFrames(workspace), mode).msgs;
          expect(clone(reopened)).toEqual(clone(msgs));
        }
        for (const span of spans) expect(span.closedAt, span.messageId).not.toBeNull();
        if (backend === "pi" && hasThinking) {
          expect(
            deltas.some((f) => {
              const event = f.event as StreamEvent;
              return event.content === "" && event.durationMs !== undefined;
            }),
          ).toBe(true);
          if (mode === "each") {
            expect(spans.length).toBeGreaterThan(0);
            expect(spans.every((span) => span.closedBy === "thinking_delta")).toBe(true);
          }
        }
        if (name === "pi-journey-collaboration") {
          const busyReply = summarizeMessages(messages).find(
            (message) =>
              message.kind === "agent" &&
              message.content.includes("Busy launch reply still running"),
          )!;
          expectLiveNotice(frames, busyReply, mode);
        }
        if (name === "pi-journey-abort-and-failures") {
          const reopened = clientFold(reconnectFrames(workspace), mode).msgs;
          expect(clone(reopened)).toEqual(clone(msgs));
          const interruptedReplies = msgs.filter((m) => m.kind === "agent").slice(0, 2);
          for (const reply of interruptedReplies) {
            expect(reply).toMatchObject({ status: "done", interrupted: true });
            expect(isInterruptedMessage(reply)).toBe(true);
            expect(isForkableAnchorReply(reply)).toBe(false);
          }
        }
        if (name.startsWith("pi-journey-")) {
          const done = frames.filter(
            (f) => f.type === "stream_event" && (f.event as StreamEvent).kind === "subagent_done",
          );
          const previews =
            name === "pi-journey-collaboration"
              ? [["hold_fixture"], ["bash", "bash"], ["contact_supervisor"], [], [], [], []]
              : [[], [], [], [], ["hold_fixture"]];
          expect(done).toHaveLength(previews.length);
          const registry = new HostRegistry();
          registry.register(new LocalHost("local", "Local"));
          const reopened = Workspace.fromState(clone(workspaceState), registry).getInfo();
          for (const [child, frame] of done.entries()) {
            const toolNames = previews[child];
            const subagent = (frame.event as StreamEvent).subagent!;
            expect(subagent.eventCount ?? 0).toBe(toolNames.length);
            expect(subagent.events).toBeUndefined();
            const index = messages.findIndex((m) => m.id === frame.messageId);
            const taskId = subagent.taskId;
            const stored = messages[index].events?.find(
              (e) => e.kind === "subagent_done" && e.subagent?.taskId === taskId,
            )?.subagent;
            const page = readTracePage(1, messages[index].events, taskId, { limit: 2 });
            expect(page).toMatchObject({
              events: toolNames.map((toolName) => ({ kind: "tool_use", toolName })),
              result: stored?.summary,
              totalEvents: toolNames.length,
              revision: subagent.transcriptRevision,
              hasMore: false,
              truncated: false,
            });
            if (name === "pi-journey-collaboration") {
              if (child === 2) expect(page.result).toBe("Probe finished.");
              else expect(page.result).toBeTruthy();
            } else if (child < 2) {
              expect(page.result).toContain("Stop");
            } else if (child < 4) {
              expect(page.result).toContain("Acceptance rejected");
            } else {
              expect(page.result).toContain("timed out");
            }
            const restored = reopened.messages.find((m) => m.id === frame.messageId);
            expect(readTracePage(1, restored?.events, taskId, { limit: 2 })).toEqual(page);
            const cards = (events: ClientMessage["events"]) =>
              splitEvents(events ?? []).subagents.map((e) => e.subagent);
            expect(clone(cards(msgs[index].events))).toEqual(
              clone(cards(summarizeMessages([messages[index]])[0].events)),
            );
            const payload = JSON.stringify(frames);
            expect(payload).not.toContain('"_innerEvent"');
            expect(payload).not.toContain('"prompt":');
          }
        }
        // Summary pages keep the stats.
        const summary = summarizeMessages(messages);
        summary.forEach((m, i) => expect(m.thinking).toEqual(messages[i].thinking));
      });
    }
  }
});
