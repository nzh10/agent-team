import { summarizeHistoryPage } from "../../service/src/workspace/summary";
import type { Message as ServerMessage } from "../../service/src/workspace/types";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, screen, within } from "@testing-library/react";
import * as format from "../src/ui/format";
import * as telemetry from "../src/ui/telemetry";
import { AUTO_RELOAD, type AgentInfo, type Message, type Workspace } from "../src/domain/client";

import { FakeSocket, initFrame, messagePage, searchReply } from "./fakeSocket";
import {
  advanceTime,
  event,
  flushEffects,
  flushLazyFilesPanel,
  selectCode,
} from "./helpers/appTestKit";
import { deferred } from "./helpers/deferred";
import { agent, message, newMessageFrame, workspace } from "./helpers/fixtures";
import { directory, textFile, jsonReply } from "./helpers/fileFixtures";
import {
  latestSocket as currentSocket,
  mountStateApp,
  setVisibility as changeVisibility,
  openSocket as openStateSocket,
  mountServerHook,
  receive,
} from "./helpers/stateTestKit";

const AGENT = agent("a1", { name: "Alice", avatar: "🤖" });
const settled = (i: number) =>
  message(`s${i}`, {
    agentId: "a1",
    content: `done ${i}`,
    timestamp: 1000 + i,
    events: [
      event("tool_use", { content: `**Read** f${i}`, toolUseId: `t${i}`, contentOffset: 0 }),
    ],
  });
const live = message("live", { agentId: "a1", timestamp: 5000, status: "streaming", events: [] });

const session = (id: string, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    name: id === "w1" ? "w" : id,
    project: "p",
    cwd: "/tmp",
    agents: [AGENT],
    ...fields,
  });

type SocketOptions = {
  agents?: AgentInfo[];
  others?: string[];
  sendReceipt?: boolean;
  projectLink?: Workspace["projectLink"];
};

function snapshot({
  agents = [AGENT],
  others = [],
  sendReceipt = false,
  projectLink,
}: SocketOptions = {}) {
  return initFrame(
    ["w1", ...others].map((id) => session(id, { agents, projectLink })),
    { sendReceipt },
  );
}

const openSocket = (sock: FakeSocket, options?: SocketOptions) =>
  act(() => openStateSocket(sock, snapshot(options)));
const mountApp = (options?: SocketOptions) => mountStateApp(snapshot(options)).sock;

function reconnect(sock: FakeSocket) {
  act(() => sock.drop());
  advanceTime(2_000);
  return currentSocket();
}
const olderRequests = (sock: FakeSocket) =>
  sock.frames("load_messages").filter((frame) => frame.before != null);
const newestSend = (sock: FakeSocket) => sock.frames("send_message").at(-1)!;
async function acknowledge(sock: FakeSocket) {
  receive(sock, { type: "send_receipt", requestId: newestSend(sock).requestId });
  await flushEffects();
}

function answerPages(
  sock: FakeSocket,
  respond: (request: Record<string, unknown>) => unknown,
  olderOnly = false,
) {
  const requests = () => (olderOnly ? olderRequests(sock) : sock.frames("load_messages"));
  let answered = 0;
  for (let asks = requests(); answered < asks.length; asks = requests()) {
    if (answered >= 50) throw new Error("the app never stops paging");
    receive(sock, respond(asks[answered++]));
    frame();
  }
}

// App connected to workspace w1 with `messages` as its newest page.
function boot(
  messages: Message[],
  { hasMore = false, ...options }: SocketOptions & { hasMore?: boolean } = {},
) {
  const sock = mountApp(options);
  receive(sock, messagePage("w1", messages, { hasMore }));
  frame();
  return sock;
}

const frame = () => advanceTime(20);

const composer = () => document.querySelector("textarea")!;
const searchInput = () => screen.getByPlaceholderText<HTMLInputElement>("Search messages…");
const typeSearch = (value: string) => fireEvent.change(searchInput(), { target: { value } });
const railButton = (label: string) => document.querySelector(`.side-rail [aria-label="${label}"]`)!;
const openAgents = () => fireEvent.click(railButton("Agents and sessions"));
const workspaceRow = (name: string) =>
  [...document.querySelectorAll(".task-item")].find(
    (el) => el.querySelector(".task-name-text")!.firstChild!.textContent === name,
  )!;
const selectWorkspace = (name: string) => fireEvent.click(workspaceRow(name));
const typeDraft = (value: string) => fireEvent.change(composer(), { target: { value } });
const pressEnter = () => fireEvent.keyDown(composer(), { key: "Enter" });
const enterDraft = (value: string) =>
  flushEffects(() => {
    typeDraft(value);
    pressEnter();
  });
const windowEvent = (type: string) =>
  act(() => {
    window.dispatchEvent(new Event(type));
  });

const setVisibility = (state: "visible" | "hidden") => act(() => changeVisibility(state));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("routes a cold notification ahead of storage and switches a warm window without losing drafts", () => {
  const prior = location.href;
  const sw = new EventTarget();
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: sw });
  try {
    using record = vi.spyOn(telemetry, "recordTelemetry");
    history.replaceState(null, "", "?ws=w2");
    localStorage.setItem("activeWsId", "w1");
    boot([], { others: ["w2"] });
    expect(localStorage.getItem("activeWsId")).toBe("w2");
    typeDraft("unfinished note");
    const open = (wsId: string) =>
      act(() => {
        sw.dispatchEvent(
          new MessageEvent("message", { data: { type: "yaat.open-workspace", wsId } }),
        );
      });
    open("w1");
    expect(localStorage.getItem("activeWsId")).toBe("w1");
    expect(location.search).toBe("?ws=w1");
    open("w2");
    open("w2");
    expect(composer().value).toBe("unfinished note");
    expect(record.mock.calls).toEqual([["workspace.switch"], ["workspace.switch"]]);
  } finally {
    Reflect.deleteProperty(navigator, "serviceWorker");
    history.replaceState(null, "", prior);
  }
});

describe("render cost of a live transcript", { tags: ["app-detail"] }, () => {
  // MessageItem formats its timestamp once per render.
  it("updates only the live row, without rerendering on composer edits", () => {
    const sock = boot([1, 2, 3, 4, 5].map(settled).concat(live));
    const count = vi.spyOn(format, "formatMessageTime");
    receive(sock, {
      type: "stream_event",
      workspaceId: "w1",
      messageId: "live",
      event: event("text_delta", { content: "new text" }),
    });
    frame();
    expect(count).toHaveBeenCalledOnce();
    expect(document.getElementById("msg-live")!.textContent).toContain("new text");
    count.mockClear();
    typeDraft("fix @Al");
    expect(count).not.toHaveBeenCalled();
  });
});

describe("UI telemetry middleware", { tags: ["app-detail"] }, () => {
  it("delegates the closest allowed click without forwarding private names or recording search focus", () => {
    const record = vi.spyOn(telemetry, "recordTelemetry");
    boot([]);
    const rail = railButton("Changes");
    fireEvent.click(rail.querySelector("svg")!);
    fireEvent.focus(screen.getByPlaceholderText("Search messages…"));
    const target = document.createElement("div");
    target.setAttribute("data-telemetry", "trace.subagent_toggle");
    const cancel = document.createElement("button");
    cancel.setAttribute("data-telemetry", "trace.tool_toggle/secret");
    target.append(cancel);
    document.querySelector(".app")!.append(target);
    fireEvent.click(cancel);
    fireEvent.click(target);
    expect(record.mock.calls).toEqual([["panel.diff"], ["trace.subagent_toggle"]]);
  });

  it("records older-page requests and user dispatch once, without logging hydration", () => {
    const record = vi.spyOn(telemetry, "recordTelemetry");
    const { result, sock } = mountServerHook(snapshot());
    act(() => {
      result.current.refreshQuota(false, ["provider"]);
      result.current.loadMessages("w1");
      result.current.markSeen("w1");
    });
    expect(record).not.toHaveBeenCalled();
    act(() => {
      result.current.loadMessages("w1", 0);
      result.current.refreshQuota(true, ["provider"]);
      result.current.loadMessageDetails("w1", "message-private");
      result.current.archiveWorkspace("w1");
      result.current.unarchiveWorkspace("w1");
      result.current.interrupt("w1", ["private-1", "private-2"]);
    });
    expect(sock.frames("interrupt")).toHaveLength(2);
    expect(record.mock.calls.flat()).toEqual([
      "chat.history_page",
      "quota.refresh",
      "trace.load_details",
      "workspace.archive",
      "workspace.restore",
      "chat.stop",
    ]);
  });
});

describe("composer", () => {
  it.each(
    ["agent_updated", "init"].flatMap((projection) =>
      ["networkWaiting", "retryPending"].map((reason) => [projection, reason]),
    ),
  )("keeps Stop and Send available from %s while %s", async (projection, reason) => {
    const agent: AgentInfo = {
      ...AGENT,
      busy: false,
      state: "idle",
      networkWaiting: false,
      retryPending: false,
    };
    const waiting = { ...agent, [reason]: true };
    const sock = boot([], {
      agents: [projection === "init" ? waiting : agent],
      projectLink: { projectId: "p1", role: "lead" },
    });
    const update = (agent: AgentInfo) =>
      receive(sock, { type: "agent_updated", workspaceId: "w1", agent });
    const composerStop = () => screen.queryByRole("button", { name: "Stop Alice" });
    if (projection === "agent_updated") {
      expect(composerStop()).toBeNull();
      update(waiting);
    }
    fireEvent.click(composerStop()!);
    openAgents();
    const panelStop = () => screen.queryByRole("button", { name: "Stop" });
    fireEvent.click(panelStop()!);
    expect(sock.frames("interrupt")).toEqual([
      { type: "interrupt", workspaceId: "w1", agentId: agent.id },
      { type: "interrupt", workspaceId: "w1" },
    ]);
    typeDraft("Manual message");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await flushEffects();
    expect(sock.frames("send_message")).toMatchObject([
      { workspaceId: "w1", content: "Manual message" },
    ]);
    update(agent);
    expect(composerStop()).toBeNull();
    expect(panelStop()).toBeNull();
  });

  it("dispatches each validated send once and excludes panel slash commands from send telemetry", async () => {
    const record = vi.spyOn(telemetry, "recordTelemetry");
    const sock = boot([], {
      sendReceipt: true,
      agents: [{ ...AGENT, effortLevels: ["low", "high"] }],
    });
    typeDraft("   ");
    pressEnter();
    typeDraft("first");
    pressEnter();
    pressEnter(); // duplicate while waiting for admission
    expect(sock.frames("send_message")).toMatchObject([{ content: "first" }]);
    await acknowledge(sock);
    typeDraft("second");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await acknowledge(sock);
    const model = { id: "test-model", label: "Test model", backend: "pi" };
    receive(sock, { type: "models_update", models: [model] });
    openAgents();
    for (const [setting, value] of [
      ["reasoning effort", "high"],
      ["model", model.id],
    ]) {
      fireEvent.change(screen.getByRole("combobox", { name: `Alice's ${setting}` }), {
        target: { value },
      });
    }
    expect(sock.frames("send_message")).toMatchObject([
      { content: "first" },
      { content: "second" },
      { content: `/model ${model.id}` },
    ]);
    expect(sock.frames("set_effort")).toMatchObject([
      { workspaceId: "w1", agentId: AGENT.id, effort: "high" },
    ]);
    expect(record.mock.calls).toEqual([["chat.send"], ["chat.send"], ["panel.agents"]]);
  });

  it("keeps a draft on a retryable seal response and clears it only after a receipt", async () => {
    const sock = boot([], { sendReceipt: true });
    const sendBtn = () => document.querySelector<HTMLButtonElement>(".btn-primary-slot")!;
    const expectPending = () => {
      expect(sendBtn().disabled).toBe(true);
      expect(sendBtn().getAttribute("aria-busy")).toBe("true");
    };
    typeDraft("preserve me");
    expect(sendBtn().disabled).toBe(false);
    pressEnter();
    expect(composer().value).toBe("preserve me");
    expectPending();
    receive(sock, {
      type: "error",
      message: "Retry shortly",
      retryable: true,
      requestId: newestSend(sock).requestId,
    });
    await flushEffects();
    expect(composer().value).toBe("preserve me");
    expect(sendBtn().disabled).toBe(false);
    expect(sendBtn().getAttribute("aria-busy")).toBeNull();
    pressEnter();
    expectPending();
    await acknowledge(sock);
    expect(composer().value).toBe("");
    expect(sendBtn().getAttribute("aria-busy")).toBeNull();
  });

  it.each(["w", "w2"])(
    "preserves the current draft in %s when a held send completes",
    async (name) => {
      const sock = boot([], { others: ["w2"] });
      setVisibility("visible");
      await enterDraft("hello");
      if (name === "w2") selectWorkspace(name);
      typeDraft("next draft");
      receive(sock, { type: "pong" });
      await flushEffects();
      expect(sock.frames("send_message")).toMatchObject([{ workspaceId: "w1", content: "hello" }]);
      expect(composer().value).toBe("next draft");
      if (name === "w2") {
        selectWorkspace("w");
        expect(composer().value).toBe("");
      }
    },
  );

  it("sends and clears a draft on deliberate Enter, not on IME confirmation", async () => {
    const sock = boot([settled(1)]);
    const input = composer();
    const sends = () => sock.frames("send_message");
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "继续" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("继续");
    expect(sends()).toEqual([]);
    advanceTime(100);
    fireEvent.keyDown(input, { key: "Enter" });
    await flushEffects();
    expect(input.value).toBe("");
    expect(sends()).toMatchObject([{ content: "继续" }]);
  });
});

function searchAndOpen(sock: FakeSocket, id: string, timestamp: number) {
  typeSearch("needle");
  receive(sock, searchReply("needle", session("w1"), { id, timestamp, content: "needle" }));
  fireEvent.click(document.querySelector(".search-result-item")!);
  frame();
}

describe("search jumps", () => {
  const page = (ids: number[]): Message[] =>
    ids.map((i) => ({ ...settled(i), id: `m${i}`, timestamp: i }));

  it("is dropped when the reader leaves the workspace before it lands", () => {
    const sock = boot(page([100, 101]), { hasMore: true, others: ["w2"] });
    searchAndOpen(sock, "m10", 10);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    selectWorkspace("w2");
    receive(sock, messagePage("w1", page([50, 51]), { before: 100, hasMore: true }));
    frame();
    const olderAsks = () => olderRequests(sock).length;
    const asked = olderAsks();
    selectWorkspace("w");
    frame();
    expect(olderAsks()).toBe(asked);
  });

  it("keeps results open across jumps, hides them when cleared, and defers search during IME", () => {
    const rows = page([1, 2]);
    using record = vi.spyOn(telemetry, "recordTelemetry");
    const sock = boot(rows, { others: ["w2"] });
    const input = searchInput();
    fireEvent.compositionStart(input);
    typeSearch("sou");
    advanceTime(200);
    expect(sock.frames("search")).toEqual([]);
    typeSearch("搜索");
    fireEvent.compositionEnd(input);
    advanceTime(80);
    expect(sock.frames("search")).toEqual([{ type: "search", query: "搜索" }]);
    expect(record.mock.calls).toEqual([["search.start"]]);
    const reply = searchReply("搜索", session("w1"), ...rows);
    receive(sock, reply);
    for (const { id, content } of rows) {
      fireEvent.click(screen.getByText(content, { selector: ".search-result-snippet" }));
      frame();
      expect(input.value).toBe("搜索");
      expect(document.querySelectorAll(".search-result-item")).toHaveLength(2);
      expect(document.querySelector(".message-highlight")?.id).toBe(`msg-${id}`);
    }
    fireEvent.focus(input);
    typeSearch("edited");
    advanceTime(80);
    expect(sock.frames("search").at(-1)?.query).toBe("edited");
    receive(sock, searchReply("edited", session("w2"), rows[0]));
    fireEvent.click(screen.getByText(rows[0].content, { selector: ".search-result-snippet" }));
    expect(localStorage.getItem("activeWsId")).toBe("w2");
    typeSearch("   ");
    expect(sock.frames("search").at(-1)).toEqual({ type: "search", query: "" });
    receive(sock, reply); // A result already in flight cannot reopen search.
    expect(document.querySelector(".search-results")).toBeNull();
    selectWorkspace("w2");
    selectWorkspace("w");
    typeSearch("new episode");
    advanceTime(80);
    expect(record.mock.calls).toEqual([
      ["search.start"],
      ["search.jump", "stayed"],
      ["search.jump", "stayed"],
      ["search.jump", "switched"],
      ["workspace.sidebar_switch"],
      ["search.start"],
    ]);
  });

  it("gives up after a bounded number of pages", () => {
    const sock = boot(page([10_000]), { hasMore: true });
    searchAndOpen(sock, "ancient", 1);
    answerPages(
      sock,
      ({ before }) => {
        const ts = before as number;
        return messagePage("w1", page([ts - 2, ts - 1]), { before: ts, hasMore: true });
      },
      true,
    );
    expect(olderRequests(sock)).toHaveLength(10);
    expect(document.querySelector(".info-toast")!.textContent).toMatch(/no longer/);
  });
});

// Model the server: a page includes up to `limit` older messages plus every tie at `before`.
describe("search jumps against the server's paging", () => {
  const historyMessage = (i: number, timestamp: number) =>
    message(`m${i}`, { agentId: "a1", content: `needle ${i}`, timestamp });

  const answerAll = (sock: FakeSocket, all: Message[]) =>
    answerPages(sock, (request) => {
      const before = Number(request.before ?? Infinity);
      return {
        type: "workspace_messages",
        workspaceId: "w1",
        before: request.before ?? null,
        ...summarizeHistoryPage(all as ServerMessage[], before, Number(request.limit ?? 50)),
      };
    });

  function startHistory(all: Message[]) {
    const sock = mountApp();
    answerAll(sock, all);
    return sock;
  }

  function expectHistory(all: Message[], hit: Message) {
    expect(document.querySelector(`#msg-${hit.id}.message-highlight`)).not.toBeNull();
    expect(document.querySelectorAll("[data-transcript-row]").length).toBeLessThanOrEqual(45);
    expect(document.querySelector(".messages-content")?.getAttribute("data-loaded-messages")).toBe(
      String(all.length),
    );
  }

  function checkEveryRow(sock: FakeSocket, all: Message[]) {
    for (let index = 0; index < all.length;) {
      searchAndOpen(sock, all[index].id, all[index].timestamp);
      const mounted = [...document.querySelectorAll("[data-transcript-row]")].map((row) =>
        row.getAttribute("data-transcript-row"),
      );
      const start = all.findIndex((m) => "msg-" + m.id === mounted[0]);
      expect(mounted).toContain("msg-" + all[index].id);
      expect(mounted).toEqual(all.slice(start, start + mounted.length).map((m) => "msg-" + m.id));
      index = start + mounted.length;
    }
  }

  it(
    "reaches an old hit through tie groups split across pages, with no gap or duplicate",
    { tags: ["history-stress"], timeout: 30_000 },
    () => {
      // Three messages per millisecond: page edges fall inside groups.
      const all = Array.from({ length: 1000 }, (_, i) =>
        historyMessage(i, 1000 + Math.floor(i / 3)),
      );
      const sock = startHistory(all);
      searchAndOpen(sock, all[5].id, all[5].timestamp);
      answerAll(sock, all);
      expectHistory(all, all[5]);
      checkEveryRow(sock, all);
      expect(FakeSocket.instances).toEqual([sock]);
    },
  );

  it("keeps the history in order when an older page is answered after a resync", () => {
    // Loaded m100..m149; the jump's older-page request goes out, then the
    // socket drops before the reply and 100 more messages are written.
    let all = Array.from({ length: 150 }, (_, i) => historyMessage(i, 1000 + i));
    const first = startHistory(all);
    searchAndOpen(first, all[10].id, all[10].timestamp);
    expect(first.frames()).toContainEqual(
      expect.objectContaining({ type: "load_messages", before: 1100 }),
    );
    advanceTime(80);
    expect(first.frames("search")).toHaveLength(1);
    using record = vi.spyOn(telemetry, "recordTelemetry");
    const next = reconnect(first);
    all = [...all, ...Array.from({ length: 100 }, (_, i) => historyMessage(150 + i, 1150 + i))];
    all[249] = {
      ...all[249],
      kind: "user",
      forwardRef: { messageId: "m3", fromAgent: "Agent", fromAvatar: "A", preview: "Early reply" },
    };
    openSocket(next);
    frame();
    // The newest page, then the jump's now stale older page.
    expect(next.frames("load_messages").map((f) => f.before ?? null)).toEqual([null, 1100]);
    answerAll(next, all);
    advanceTime(80);
    expect(searchInput().value).toBe("needle");
    expect(next.frames("search")).toEqual([{ type: "search", query: "needle" }]);
    expectHistory(all, all[10]);
    expect(FakeSocket.instances).toEqual([first, next]);

    const jumpLatest = () => {
      const latest = document.querySelector<HTMLButtonElement>(".jump-latest")!;
      latest.focus();
      fireEvent.click(latest);
      expect(document.getElementById("msg-m249")).not.toBeNull();
      expect(document.getElementById("msg-m3")).toBeNull();
    };
    jumpLatest();
    // The quoted row is loaded but unmounted. Mount and focus it without paging.
    const before = next.frames().length;
    expect(record.mock.calls.flat()).not.toContain("search.start");
    record.mockClear();
    fireEvent.click(document.querySelector("#msg-m249 .forward-ref")!);
    expect(record.mock.calls).toEqual([["chat.quote_jump"]]);
    expectHistory(all, all[3]);
    expect(document.activeElement?.id).toBe("msg-m3");
    expect(next.frames()).toHaveLength(before);
    jumpLatest();
    checkEveryRow(next, all);
  });
});

it.each(["live", "snapshot", "missing", "gone"])("jumps from a sent quote (%s)", async (mode) => {
  const ref = { workspaceId: "w2", messageId: "m", fromAgent: "B", fromAvatar: "B", preview: "x" };
  const sent = message("s", { kind: "user", agentId: null, timestamp: 2, forwardRef: ref });
  const row = message("m", { content: "x" });
  const known = mode !== "missing";
  const found = known && mode !== "gone";
  const sock = boot(mode === "live" ? [row] : [row, sent], { others: known ? ["w2"] : [] });
  if (mode === "live") receive(sock, newMessageFrame("w1", sent));
  const card = document.querySelector("#msg-s .forward-ref")!;
  expect(card.tagName).toBe(known ? "BUTTON" : "DIV");
  using record = vi.spyOn(telemetry, "recordTelemetry");
  fireEvent.click(card);
  expect(sock.frames("load_messages").at(-1)?.workspaceId).toBe(known ? "w2" : "w1");
  await flushEffects(() => {
    if (known) receive(sock, messagePage("w2", found ? [row] : []));
  });
  expect(record.mock.calls).toEqual(known ? [["chat.quote_jump"]] : []);
  expect(!!document.querySelector("#msg-m.message-highlight")).toBe(found);
  if (mode === "gone")
    expect(screen.getByText("That message is no longer in the history.")).toBeTruthy();
});

const attention = (workspaceId: string, unread = 1, lastResult = "done") => ({
  type: "workspace_attention",
  workspaceId,
  unread,
  lastResult,
});

it("reopens a session evicted by its late detail reply", () => {
  const large = "界".repeat(Math.ceil(1_048_576 / 3));
  const message: Message = {
    ...settled(0),
    timestamp: 0,
    detail: "summary",
    events: [{ kind: "thinking", content: "", contentLength: large.length }],
  };
  const newest = messagePage("w1", [message], { before: null, hasMore: true });
  const detail = {
    type: "message_details",
    workspaceId: "w1",
    messageId: message.id,
    events: [{ kind: "thinking", content: large }],
  };
  const sock = boot([message], { hasMore: true, others: ["w2"] });
  const openStep = () => {
    fireEvent.click(document.querySelector(".step-header")!);
    expect(sock.frames().at(-1)).toEqual({
      type: "load_message_details",
      workspaceId: "w1",
      messageId: message.id,
    });
  };
  openStep();
  fireEvent.scroll(document.querySelector(".messages")!, { target: { scrollTop: 10 } });
  expect(sock.frames().at(-1)).toMatchObject({
    type: "load_messages",
    workspaceId: "w1",
    before: 0,
  });
  selectWorkspace("w2");
  receive(sock, attention("w1", 2));
  const retained = () =>
    Number(
      document.querySelector(".messages-content")!.getAttribute("data-inactive-transcript-bytes"),
    );
  expect(retained()).toBeGreaterThan(0);
  receive(sock, detail);
  expect(retained()).toBe(0);
  const older = messagePage("w1", [{ ...settled(-1), timestamp: -1 }, message], {
    before: 0,
    hasMore: false,
  });
  for (const reply of [older, detail, older, detail]) {
    receive(sock, reply);
    expect(retained()).toBe(0);
  }

  selectWorkspace("w");
  expect(sock.frames().at(-1)).toEqual({ type: "load_messages", workspaceId: "w1", limit: 50 });
  expect(document.getElementById(`msg-${message.id}`)).toBeNull();
  receive(sock, newest);
  expect(document.getElementById(`msg-${message.id}`)).not.toBeNull();
  openStep();
  receive(sock, detail);
  expect(document.querySelector(".event-thinking")?.textContent).toContain(large);
  expect(FakeSocket.instances).toEqual([sock]);
});

const diagnostics = { issues: [] };

const clickToLoad = (target: Element) => flushLazyFilesPanel(() => fireEvent.click(target));

describe("files panel", { tags: ["app-detail"] }, () => {
  const fetchMock = vi.fn((url: string) => {
    const path = new URLSearchParams(url.split("?")[1]).get("path")!;
    return jsonReply(
      path === "."
        ? directory("/tmp", [{ name: "b.ts", dir: false, size: 3 }])
        : textFile(`/tmp/${path}`, "hi\n"),
    );
  });
  beforeEach(() => vi.stubGlobal("fetch", fetchMock));

  const panel = () => document.querySelector('aside[aria-label="Files"]');
  const lastFetch = () => fetchMock.mock.calls.at(-1)![0];

  it.each(["C:\\captures\\one `image`#L3.png", "artifacts/one`two.png"])(
    "opens a ViewImage filename literally: %s",
    async (path) => {
      const record = vi.spyOn(telemetry, "recordTelemetry");
      const image = event("tool_use", {
        toolName: "ViewImage",
        toolUseId: "image-1",
        content: `**ViewImage** \`${path}\``,
        toolResult: "",
        contentOffset: 0,
      });
      boot([{ ...settled(1), content: "", events: [image] }]);
      fireEvent.click(document.querySelector(".step-header")!);
      const filename = screen.getByRole("button", { name: path });
      expect(screen.queryByRole("button", { name: /open file/i })).toBeNull();
      await clickToLoad(filename);
      expect(lastFetch()).toBe(`api/file?ws=w1&path=${encodeURIComponent(path)}&literal=1`);
      expect(panel()!.querySelector(".fp-btn[href]")?.getAttribute("href")).toContain("&literal=1");
      expect(record.mock.calls).toEqual([["trace.step_toggle"], ["chat.file_link"]]);
    },
  );

  it("quotes selected lines with the path and returns focus to the composer", async () => {
    boot([{ ...settled(1), content: "Changed `src/a.ts:3`." }]);
    const input = composer();
    fireEvent.input(input, { target: { value: "context first" } });
    await clickToLoad(document.querySelector(".message-content .file-ref")!);
    fireEvent.click(panel()!.querySelector(".side-panel-max")!);
    selectCode(panel()!);
    using record = vi.spyOn(telemetry, "recordTelemetry");
    fireEvent.click(panel()!.querySelector(".fp-ask")!);
    expect(record.mock.calls).toEqual([["files.ask"]]);
    expect(input.value).toBe("context first\n\n`src/a.ts:1`\n```typescript\nhi\n```\n");
    expect(document.activeElement).toBe(input);
    expect(panel()!.classList.contains("maximized")).toBe(false);
  });
});

describe("read state shared by every device", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  const attentionBadge = () => workspaceRow("w2").querySelector(".session-attention");
  const bootPair = () => boot([settled(1)], { others: ["w2"] });
  const seenElsewhere = (sock: FakeSocket) =>
    receive(sock, { type: "workspace_seen", workspaceId: "w2" });
  const marks = (sock: FakeSocket) => sock.frames("mark_seen").map((frame) => frame.workspaceId);
  it.each(["hidden", "blurred", "idle"] as const)(
    "suppresses automatic reads until the reader returns (%s)",
    (state) => {
      bootPair();
      const focus = vi.spyOn(document, "hasFocus");
      if (state === "hidden") setVisibility("hidden");
      if (state === "blurred") {
        focus.mockReturnValue(false);
        windowEvent("blur");
      }
      if (state === "idle") advanceTime(5 * 60_000);
      const sock = currentSocket();
      if (sock.readyState !== FakeSocket.OPEN) openSocket(sock);
      receive(sock, attention("w1"));
      expect(marks(sock)).toEqual([]);
      focus.mockReturnValue(true);
      if (state === "hidden") setVisibility("visible");
      else windowEvent(state === "blurred" ? "focus" : "pointerdown");
      expect(marks(sock)).toEqual(["w1"]);
    },
  );

  it.each(["device", "reconnect", "failure"])(
    "reconciles authoritative worker attention via %s",
    (source) => {
      const sock = bootPair();
      const badge = () => attentionBadge()?.textContent ?? null;
      if (source === "device") {
        receive(sock, newMessageFrame("w2", { ...settled(9), status: "streaming" }));
        expect(attentionBadge()).toBeNull();
      }
      const failed = source === "failure";
      receive(sock, attention("w2", source === "device" ? 2 : 1, failed ? "failed" : "done"));
      expect(badge()).toBe(failed ? "Failed" : source === "device" ? "2" : "1");
      if (source === "reconnect") openSocket(reconnect(sock), { others: ["w2"] });
      else seenElsewhere(sock);
      if (failed) {
        expect(badge()).toBe("Failed");
        receive(sock, attention("w2"));
        expect(badge()).toBe("1");
      } else expect(attentionBadge()).toBeNull();
    },
  );

  it("marks again after a reconnect when a mark went into a dead socket", () => {
    const sock = boot([settled(1)]);
    setVisibility("hidden");
    receive(sock, attention("w1"));
    sock.close();
    setVisibility("visible");
    const next = reconnect(sock);
    act(() => openStateSocket(next, initFrame([session("w1", { unread: 1 })])));
    expect(marks(next)).toContain("w1");
  });

  it("reads nothing after reloading itself for a new build until someone touches the page", () => {
    sessionStorage.setItem(AUTO_RELOAD, "1");
    const sock = boot([settled(1)]);
    receive(sock, attention("w1"));
    expect(marks(sock)).toEqual([]);
    windowEvent("keydown");
    expect(marks(sock)).toEqual(["w1"]);
  });
});

describe("debug strip", { tags: ["app-detail"] }, () => {
  const shortcut = { code: "KeyS", altKey: true, shiftKey: true };

  it.each(["saved", "failed"])(
    "shares a %s snapshot across shortcut and sidebar, then uploads again",
    async (outcome) => {
      const pending = deferred<Response>();
      const upload = vi
        .fn(() => jsonReply({ path: "retry.json" }))
        .mockReturnValueOnce(pending.promise);
      vi.stubGlobal("fetch", (url: string) =>
        url === "debug/snapshot" ? upload() : jsonReply(diagnostics),
      );
      boot([]);
      await flushEffects();
      fireEvent.click(screen.getByRole("button", { name: "Debug tools" }));
      const strip = within(screen.getByRole("group", { name: "Debug tools" }));
      const capture = strip.getByRole<HTMLButtonElement>("button", {
        name: "Capture debug snapshot",
      });
      const pressShortcut = () => fireEvent.keyDown(document, shortcut);
      const feedback = () => [
        document.querySelector(".info-toast")?.textContent,
        strip.getByRole("status").textContent,
      ];
      await act(async () => {
        pressShortcut();
        fireEvent.click(capture);
        await import("../src/dev/debugSnapshot");
      });
      await flushEffects();
      expect(upload).toHaveBeenCalledOnce();
      expect(capture.disabled).toBe(true);
      expect(feedback()).toEqual(["Saving debug snapshot…", "Saving snapshot…"]);

      const failed = outcome === "failed";
      await flushEffects(() =>
        pending.resolve(
          failed ? new Response(null, { status: 500 }) : Response.json({ path: "first.json" }),
        ),
      );
      expect(feedback()).toEqual(
        failed
          ? ["Snapshot failed: snapshot upload failed: 500", "Snapshot failed"]
          : ["Snapshot saved: first.json", "Snapshot saved"],
      );
      expect(capture.disabled).toBe(false);

      await flushEffects(() => {
        fireEvent.click(capture);
        pressShortcut();
      });
      expect(upload).toHaveBeenCalledTimes(2);
      expect(feedback()).toEqual(["Snapshot saved: retry.json", "Snapshot saved"]);
    },
  );

  it("captures with Alt+Shift+S without opening the strip or moving focus", async () => {
    const fetchMock = vi.fn((url: string) =>
      jsonReply(url === "debug/snapshot" ? { path: "/tmp/shortcut-snapshot.json" } : diagnostics),
    );
    vi.stubGlobal("fetch", fetchMock);
    boot([settled(1)]);
    await flushEffects();
    composer().focus();
    fireEvent.keyDown(document, { ...shortcut, ctrlKey: true });
    fireEvent.keyDown(document, shortcut);
    fireEvent.keyDown(document, { ...shortcut, repeat: true });
    expect(screen.queryByRole("group", { name: "Debug tools" })).toBeNull();
    expect(document.querySelector(".sidebar-debug-strip")?.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(composer());
    await act(() => import("../src/dev/debugSnapshot"));
    await flushEffects();
    expect(fetchMock.mock.calls.filter(([url]) => url === "debug/snapshot")).toHaveLength(1);
    expect(document.querySelector(".info-toast")!.textContent).toContain("Snapshot saved:");
  });
});

it.each(["compressed", "original", "failed"])("uploads the image body (%s)", async (mode) => {
  const sock = boot([]);
  using record = vi.spyOn(telemetry, "recordTelemetry");
  const file = new File(["original"], "屏幕截图.webp", { type: "image/webp" });
  const compressed = new Blob(["compressed"], { type: "image/png" });
  const saved = { name: file.name, url: "uploads/1-abc.png" };
  const failed = mode === "failed";
  const response = failed ? new Response(null, { status: 415 }) : Response.json(saved);
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  if (failed) vi.spyOn(console, "error").mockImplementation(() => {});
  class LoadedImage {
    width = 4;
    height = 4;
    onload?: () => void;
    set src(_url: string) {
      this.onload?.();
    }
  }
  vi.stubGlobal("Image", LoadedImage);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:upload-test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) =>
    callback(mode === "compressed" ? compressed : null),
  );
  const body = mode === "compressed" ? compressed : file;
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  await enterDraft("with image");
  if (failed) {
    expect(sock.frames("send_message")).toEqual([]);
    expect(record).not.toHaveBeenCalled();
    expect(composer().value).toBe("with image");
  } else expect(newestSend(sock)).toMatchObject({ images: [saved] });
  const headers = { "Content-Type": body.type, "X-Filename": encodeURIComponent(file.name) };
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
    "upload",
    expect.objectContaining({ body, headers }),
  );
});
