import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientStore } from "../src/state/clientStore";
import { clearLocalTailSnapshot, writeLocalTailSnapshot } from "../src/state/localTailSnapshot";
import { ServerClient } from "../src/state/serverClient";
import {
  inactiveTranscriptBytes,
  retainInactiveTranscripts,
} from "../src/state/transcriptRetention";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { message, workspace } from "./helpers/fixtures";

const tail = (count: number, content = "reply") =>
  Array.from({ length: count }, (_, i) => message(`m${i}`, { timestamp: i + 1, content }));

afterEach(() => {
  clearLocalTailSnapshot();
  localStorage.removeItem("activeWsId");
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

describe("local tail snapshot", () => {
  it("trims oldest summarized rows against a UTF-8 byte cap and synchronously seeds only the matching live selection", () => {
    const messages = tail(20, "😀".repeat(2700));
    writeLocalTailSnapshot(workspace("room", { messages }));
    const raw = localStorage.getItem("yaat-tail-snapshot-v1")!;
    expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(100_000);
    localStorage.setItem("activeWsId", "other");
    expect(new ClientStore().getState().workspaces).toEqual([]);
    history.replaceState(null, "", "/?ws=room");
    const store = new ClientStore();
    const state = store.getState();
    expect(state.snapshotReady).toBe(false);
    expect(state.workspaceIds.has("room")).toBe(true);
    const [seed] = state.workspaces;
    expect(seed).toMatchObject({ messagesLoaded: true, messagesEpoch: -1, hasMore: true });
    expect(seed.messages.map((m) => m.id)).toEqual(messages.slice(-9).map((m) => m.id));
    expect(seed.messages.every((m) => m.detail === "summary")).toBe(true);
    history.replaceState(null, "", "/?ws=room&replay");
    expect(new ClientStore().getState().workspaces).toEqual([]);
    store.setConnected(true, 1);
    store.applyFrame(initFrame([workspace("room", { name: "Server shell" })]), 1);
    expect(store.getState().workspaces[0]).toMatchObject({
      name: "Server shell",
      messages: seed.messages,
    });
    const authoritative = message("server", { content: "Replaced" });
    store.applyFrame(messagePage("room", [authoritative]));
    expect(store.getState().workspaces[0]).toMatchObject({
      messages: [authoritative],
      messagesLoaded: true,
      messagesEpoch: 1,
    });
  });
});

it("adds deferred archive roots and Asides without overwriting already loaded or updated workspaces", () => {
  const store = new ClientStore();
  const current = workspace("current", {
    name: "Current",
    messages: tail(2),
    messagesLoaded: true,
  });
  const aside = workspace("aside", {
    aside: {
      parentWorkspaceId: "old",
      anchorMessageId: "m1",
      anchor: { messageId: "m1", author: "Agent", content: "Anchor" },
      advisors: {},
      turnCount: 0,
      latestPreview: "",
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });
  store.applyFrame(initFrame([current], { archiveDeferred: true }), 1);
  store.applyFrame({
    type: "workspace_updated",
    workspace: workspace("updated", { name: "Updated" }),
  });
  store.applyFrame({ type: "workspace_deleted", workspaceId: "deleted" });
  store.applyFrame({
    type: "workspaces_archive",
    workspaces: [
      workspace("current"),
      workspace("updated"),
      workspace("deleted"),
      workspace("old", { archivedAt: 1 }),
    ],
    asides: [aside],
  });
  const { archiveDeferred, workspaces, asides, workspaceIds } = store.getState();
  expect(archiveDeferred).toBe(false);
  expect(workspaceIds).toEqual(new Set(["current", "updated", "old"]));
  expect(workspaces.find((w) => w.id === "current")).toMatchObject(current);
  expect(workspaces.find((w) => w.id === "updated")?.name).toBe("Updated");
  expect(asides).toEqual([aside]);
});

it("keeps a visited suffix within the warm cap without splitting the paging timestamp", () => {
  const messages = tail(40, "x".repeat(4096));
  messages[28].timestamp = messages[27].timestamp;
  const room = workspace("warm", { messages, messagesLoaded: true });
  const budget = 70 * 1024;
  const retained = retainInactiveTranscripts([room], null, [room.id], budget);
  expect(retained[0]).toMatchObject({
    messages: messages.slice(29),
    messagesLoaded: true,
    hasMore: true,
  });
  expect(inactiveTranscriptBytes(retained, null)).toBeLessThanOrEqual(budget);

  const large = workspace("large", {
    messages: tail(12, "x".repeat(33_000)),
    messagesLoaded: true,
  });
  const floor = retainInactiveTranscripts([large], null, [large.id], 192 * 1024);
  expect(floor[0]).toMatchObject({
    messages: large.messages.slice(-4),
    messagesLoaded: true,
    hasMore: true,
  });
});

it("adopts an in-flight preloadTail as the initial transcript load", () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  localStorage.setItem("activeWsId", "active");
  const client = new ServerClient();
  client.start();
  try {
    const socket = FakeSocket.instances.at(-1)!;
    expect(socket.url).toContain("ws=active");
    socket.open();
    socket.receive(
      initFrame([workspace("active"), workspace("target")], { tailPiggybacked: true }),
    );
    expect(client.loadMessages("active")).toBe(true);
    expect(socket.frames("load_messages")).toEqual([]);
    socket.receive(messagePage("active", tail(3)));
    expect(client.refreshPending("active")).toBe(false);
    expect(client.preloadTail("target")).toBe(true);
    expect(client.loadMessages("target")).toBe(true);
    expect(socket.frames("load_messages")).toEqual([
      { type: "load_messages", workspaceId: "target", limit: 15, preload: true },
    ]);
    socket.receive(messagePage("target", tail(4)));
    expect(client.refreshPending("target")).toBe(false);
    expect(client.getState().workspaces.find((w) => w.id === "target")).toMatchObject({
      messagesLoaded: true,
      messagesEpoch: client.getState().connectionEpoch,
    });
  } finally {
    client.stop();
  }
});

it("removes malformed snapshots and clears provisional state on auth failure", () => {
  history.replaceState(null, "", "/?ws=room");
  for (const malformed of [
    { id: "room", name: "Room", createdAt: 1, agents: [], messages: [] }, // missing cwd/project/hostId
    {
      id: "room",
      name: "Room",
      project: "p",
      hostId: "local",
      cwd: "/tmp",
      createdAt: 1,
      agents: [null],
      messages: [],
    },
  ]) {
    localStorage.setItem("yaat-tail-snapshot-v1", JSON.stringify(malformed));
    expect(new ClientStore().getState().workspaces).toEqual([]);
    expect(localStorage.getItem("yaat-tail-snapshot-v1")).toBeNull();
  }

  writeLocalTailSnapshot(workspace("room", { messages: tail(2) }));
  const client = new ServerClient({ mode: "live" });
  expect(client.getState().workspaces).toHaveLength(1);
  client.clearProvisionalSnapshot();
  expect(client.getState().workspaces).toEqual([]);
  expect(localStorage.getItem("yaat-tail-snapshot-v1")).toBeNull();
});

it("invalidates cached and in-flight around preloads when live transcript updates arrive", () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const client = new ServerClient();
  client.start();
  try {
    const socket = FakeSocket.instances.at(-1)!;
    const streaming = message("m1", { status: "streaming", content: "partial" });
    const room = workspace("room", { messagesLoaded: true, messages: [streaming] });
    socket.open();
    socket.receive(initFrame([room], { historyWindow: true }));

    // Case 1: cached preload invalidated when streaming reply finishes
    expect(client.preloadAround("room", "m1")).toBe(true);
    socket.receive({ ...messagePage("room", [streaming]), around: "m1", hasNewer: false });
    socket.receive({
      type: "message_done",
      workspaceId: "room",
      messageId: "m1",
      status: "done",
      content: "final answer",
    });
    expect(client.loadMessagesAround("room", "m1")).toBe(true);
    // Must re-fetch instead of adopting stale preloaded streaming snapshot
    expect(socket.frames("load_messages")).toHaveLength(2);
    expect(client.getState().workspaces[0].messages[0].content).toBe("final answer");

    // Case 2: in-flight preload invalidated by live mutation is dropped even if jumped before it arrives
    expect(client.preloadAround("room", "m2")).toBe(true);
    socket.receive({
      type: "new_message",
      workspaceId: "room",
      message: message("m2", { content: "fresh live" }),
    });
    expect(client.loadMessagesAround("room", "m2")).toBe(true);
    expect(socket.frames("load_messages")).toHaveLength(4);
    socket.receive({
      ...messagePage("room", [message("m2", { content: "stale preload" })]),
      around: "m2",
      hasNewer: false,
    });
    // Stale preload reply must be ignored; live message stays intact until fresh reply arrives
    expect(client.getState().workspaces[0].messages.find((m) => m.id === "m2")?.content).toBe(
      "fresh live",
    );
    socket.receive({
      ...messagePage("room", [message("m2", { content: "fresh refetch" })]),
      around: "m2",
      hasNewer: false,
    });
    expect(client.getState().workspaces[0].messages.find((m) => m.id === "m2")?.content).toBe(
      "fresh refetch",
    );
  } finally {
    client.stop();
  }
});

it("adopts an around preload without moving the current transcript before a jump", () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const client = new ServerClient();
  client.start();
  try {
    const socket = FakeSocket.instances.at(-1)!;
    expect(new URL(socket.url).searchParams.get("tail")).toBe("1");
    const room = workspace("room", { messagesLoaded: true, messages: tail(3) });
    socket.open();
    socket.receive(initFrame([room], { historyWindow: true }));
    const old = message("old", { timestamp: 0 });
    expect(client.preloadAround("room", "old")).toBe(true);
    socket.receive({ ...messagePage("room", [old]), around: "old", hasNewer: true });
    expect(client.getState().workspaces[0].messages).toEqual(room.messages);
    expect(client.loadMessagesAround("room", "old")).toBe(true);
    expect(client.getState().workspaces[0]).toMatchObject({ messages: [old], hasNewer: true });
    expect(client.preloadAround("room", "m1")).toBe(true);
    expect(client.loadMessagesAround("room", "m1")).toBe(true);
    socket.receive({ ...messagePage("room", [room.messages[0]]), around: "m1", hasNewer: true });
    expect(client.getState().workspaces[0].messages).toEqual([room.messages[0]]);
    expect(socket.frames("load_messages")).toEqual([
      { type: "load_messages", workspaceId: "room", around: "old", limit: 25, preload: true },
      { type: "load_messages", workspaceId: "room", around: "m1", limit: 25, preload: true },
    ]);
  } finally {
    client.stop();
  }
});
