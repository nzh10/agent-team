// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AsideInfo, CommandInfo, UiDialogRequest, Workspace } from "../src/domain/client";
import { ClientStore, HIDDEN_FLUSH_MS, selectAgentCommands } from "../src/state/clientStore";
import {
  INACTIVE_TRANSCRIPT_BUDGET,
  inactiveTranscriptBytes,
  retainInactiveTranscripts,
} from "../src/state/transcriptRetention";
import { agent, message, streamEvent, workspace } from "./helpers/fixtures";

const owner = { workspaceId: "background", agentId: "a", processGeneration: 1 };
const tool = streamEvent("tool_use", { toolName: "Read", toolUseId: "read" });
const delta = (content: string) => streamEvent("text_delta", { content });
const init = (store: ClientStore, workspaces: Workspace[], pendingDialogs?: UiDialogRequest[]) =>
  store.applyFrame({ type: "init", workspaces, config: { models: [] }, pendingDialogs }, 1);
const transcript = (store: ClientStore, id = "background") =>
  store.getState().workspaces.find((w) => w.id === id)!;

function seed(store: ClientStore) {
  const foreground = workspace("foreground");
  init(store, [
    foreground,
    workspace("background", {
      agents: [agent("a", { lastStreamAt: 1, retryLabel: "Retry" })],
      messages: [message("reply", { status: "streaming", timestamp: 2 })],
      messagesLoaded: true,
    }),
  ]);
  store.setActiveTranscript(foreground.id);
  return foreground;
}

const enqueue = (store: ClientStore, extra: Record<string, unknown> = {}) =>
  store.applyFrame({
    type: "stream_event",
    workspaceId: "background",
    messageId: "reply",
    event: tool,
    ...extra,
  });

const notify = (store: ClientStore, id: string) =>
  store.applyFrame({
    type: "extension_ui",
    event: { ...owner, change: { kind: "notify", id, level: "info", message: id } },
  });

afterEach(() => vi.useRealTimers());

describe("ClientStore", () => {
  it("uses a timer fallback in Node, folds a batch in order, and preserves untouched references", () => {
    expect(typeof document).toBe("undefined");
    expect(typeof requestAnimationFrame).toBe("undefined");
    vi.useFakeTimers();
    const store = new ClientStore();
    const foreground = seed(store);
    const previous = store.getState();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    enqueue(store, { event: delta("a"), agentId: "a", streamAt: 12, retryLabel: "Retry again" });
    enqueue(store, { event: delta("b"), agentId: "a", retryLabel: null });
    expect(store.getState()).toBe(previous);
    expect(vi.getTimerCount()).toBe(1);
    expect(listener).not.toHaveBeenCalled();
    vi.runOnlyPendingTimers();
    const current = store.getState();
    const bg = current.workspaces[1];
    expect(current.workspaces[0]).toBe(foreground);
    expect(current.workspaceIds).toBe(previous.workspaceIds);
    expect(bg).not.toBe(previous.workspaces[1]);
    expect([previous.workspaces[1].messages[0].content, bg.messages[0].content]).toEqual([
      "",
      "ab",
    ]);
    expect([bg.agents[0].lastStreamAt, bg.agents[0].retryLabel]).toEqual([12, undefined]);
    expect(listener).toHaveBeenCalledTimes(1);

    enqueue(store, { messageId: "missing" });
    store.flushStreamEvents();
    store.applyFrame({ type: "workspace_seen", workspaceId: "missing" });
    store.markLoadingOlder("background", 99);
    store.setConnected(false);
    expect(store.getState()).toBe(current);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.setConnected(true, 4);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState().connectionEpoch).toBe(4);
  });

  it("reschedules on visible/hidden transitions and cancels the schedule when flushed explicitly", () => {
    let hidden = false;
    const [cancelFrame, cancelHidden] = [vi.fn(), vi.fn()];
    const scheduler = {
      isHidden: () => hidden,
      scheduleFrame: vi.fn(() => cancelFrame),
      scheduleHidden: vi.fn(() => cancelHidden),
    };
    const store = new ClientStore({ scheduler });
    seed(store);
    enqueue(store);
    enqueue(store);
    expect(scheduler.scheduleFrame).toHaveBeenCalledTimes(1);
    hidden = true;
    enqueue(store);
    enqueue(store);
    expect(cancelFrame).toHaveBeenCalledTimes(1);
    expect(scheduler.scheduleHidden).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      HIDDEN_FLUSH_MS,
    );
    hidden = false;
    enqueue(store);
    expect(cancelHidden).toHaveBeenCalledTimes(1);
    expect(scheduler.scheduleFrame).toHaveBeenCalledTimes(2);
    store.flushStreamEvents();
    expect(cancelFrame).toHaveBeenCalledTimes(2);
    expect(transcript(store).messages[0].events).toHaveLength(5);
  });

  it("keeps workspaceIds across metadata updates and unchanged reconnect init, replacing on create/delete", () => {
    const store = new ClientStore();
    seed(store);
    const ids = store.getState().workspaceIds;
    store.applyFrame({ type: "workspace_seen", workspaceId: "background" });
    expect(store.getState().workspaceIds).toBe(ids);
    const foreground = seed(store);
    expect(store.getState().workspaceIds).toBe(ids);
    store.applyFrame({ type: "workspace_created", workspace: workspace("new") });
    const afterCreate = store.getState().workspaceIds;
    expect(afterCreate).not.toBe(ids);
    expect([...afterCreate]).toEqual(["foreground", "background", "new"]);
    store.applyFrame({ type: "workspace_deleted", workspaceId: "background" });
    expect([...store.getState().workspaceIds]).toEqual(["foreground", "new"]);
    expect(store.getState().workspaceIds).not.toBe(afterCreate);
    expect(store.getState().workspaces[0]).toBe(foreground);
  });

  it("skips inactive transcript eviction when retainInactive is false", () => {
    const store = new ClientStore({ retainInactive: false });
    const huge = workspace("background", {
      messagesLoaded: true,
      messages: [message("old", { timestamp: 1, content: "x".repeat(INACTIVE_TRANSCRIPT_BUDGET) })],
    });
    init(store, [huge]);
    store.setActiveTranscript(null);
    expect(transcript(store)).toBe(huge);
  });

  it("applies agent lastStreamAt and retryLabel on stream events even when the message is not loaded", () => {
    const store = new ClientStore({ retainInactive: false });
    seed(store);
    const frame = {
      messageId: "unloaded",
      event: delta("x"),
      agentId: "a",
      streamAt: 999,
      retryLabel: "Retrying (1/3)",
    };
    enqueue(store, frame);
    store.flushStreamEvents();
    const { lastStreamAt, retryLabel } = transcript(store).agents[0];
    expect([lastStreamAt, retryLabel]).toEqual([999, "Retrying (1/3)"]);
  });

  it("invokes question draft callbacks on init reconciliation and dialog resolution", () => {
    const [onReconcileQuestionDrafts, onClearQuestionDraft] = [vi.fn(), vi.fn()];
    const store = new ClientStore({ onReconcileQuestionDrafts, onClearQuestionDraft });
    const timing = { timeoutMs: 100, createdAt: 0, expiresAt: 100 };
    const dialog: UiDialogRequest = {
      ...owner,
      ...timing,
      requestId: "r",
      method: "input",
      title: "T",
    };
    init(store, [workspace("background")], [dialog]);
    expect(onReconcileQuestionDrafts).toHaveBeenCalledExactlyOnceWith([dialog]);
    store.applyFrame({ type: "ui_dialog_resolved", dialog });
    expect(onClearQuestionDraft).toHaveBeenCalledExactlyOnceWith(dialog);
  });

  it("schedules only the next notice expiry, dismisses by identity, and cancels timers on dispose", () => {
    vi.useFakeTimers();
    const store = new ClientStore({ now: () => Date.now() });
    const listener = vi.fn();
    const notices = () => store.getState().extensionUi.notices;
    store.subscribe(listener);
    notify(store, "first");
    vi.advanceTimersByTime(500);
    notify(store, "second");
    expect(vi.getTimerCount()).toBe(1);
    store.dismissNotice({ ...notices()[0] });
    expect(listener).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(7_500);
    expect([notices().map((n) => n.id), vi.getTimerCount()]).toEqual([["second"], 1]);
    vi.advanceTimersByTime(500);
    expect([notices(), vi.getTimerCount()]).toEqual([[], 0]);
    notify(store, "dismissed");
    store.dismissNotice(notices()[0]);
    expect([notices(), vi.getTimerCount()]).toEqual([[], 0]);

    seed(store);
    enqueue(store);
    notify(store, "active");
    const before = store.getState();
    listener.mockClear();
    expect(vi.getTimerCount()).toBe(2);
    store.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(store.getState()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it("preserves an explicit empty agent command list while falling back to global for absent keys", () => {
    const store = new ClientStore();
    const global: CommandInfo[] = [{ name: "help", description: "", argumentHint: "" }];
    const empty: CommandInfo[] = [];
    seed(store);
    store.applyFrame({ type: "commands_update", commands: global });
    const type = "agent_commands_update";
    store.applyFrame({ type, workspaceId: "background", agentId: "b", commands: empty });
    const pick = (ws: string | null, ag?: string) => selectAgentCommands(store.getState(), ws, ag);
    expect(pick("background", "b")).toBe(empty);
    expect(pick("background", "unknown")).toBe(global);
    expect(pick("unknown", "b")).toBe(global);
    expect(pick(null, "b")).toBe(global);
    expect(pick("background", undefined)).toBe(global);
  });

  it("keeps asides isolated from workspaces, handles atomic workspace_messages bundles, and keeps server-owned aside summaries", () => {
    const store = new ClientStore({ retainInactive: false });
    const asideInfo = (parentWorkspaceId: string, anchorMessageId: string): AsideInfo => ({
      parentWorkspaceId,
      anchorMessageId,
      anchor: { messageId: anchorMessageId, author: "Alice", content: "Anchor" },
      advisors: {
        adv1: { agentId: "adv1", presetName: "Perseus", readOnlyEnforcement: "hard" },
      },
      turnCount: 0,
      latestPreview: "",
      advisoryReadOnly: false,
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    });
    const parent = workspace("parent", { agents: [agent("a1", { name: "Alice" })] });
    const existingAside = workspace("aside-1", {
      agents: [agent("adv1", { name: "Perseus", model: "claude-opus-5-5" })],
      aside: asideInfo("parent", "m1"),
    });
    const leaked = workspace("leaked-aside", { aside: asideInfo("parent", "m2") });

    store.applyFrame({
      type: "init",
      workspaces: [parent, leaked],
      asides: [existingAside],
      config: { models: [] },
    });
    expect(store.getState().workspaces.map((w) => w.id)).toEqual(["parent"]);
    expect(store.getState().asides.map((a) => a.id)).toEqual(["aside-1"]);
    expect([...store.getState().workspaceIds]).toEqual(["parent"]);

    // Fail-closed: workspace_created with aside never enters workspaces.
    store.applyFrame({ type: "workspace_created", workspace: leaked });
    expect(store.getState().workspaces.map((w) => w.id)).toEqual(["parent"]);

    // aside_created initializes messagesLoaded: true so live frames appear immediately.
    const createdAside = workspace("aside-2", {
      agents: [agent("adv1", { name: "Perseus", model: "claude-opus-5-5" })],
      aside: asideInfo("parent", "m3"),
    });
    store.applyFrame({ type: "aside_created", aside: createdAside });
    const added = store.getState().asides.find((a) => a.id === "aside-2")!;
    expect(added.messagesLoaded).toBe(true);
    expect(added.messages).toEqual([]);

    // Atomic workspace_messages commit updates parent and bundled asides in one notification.
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.applyFrame({
      type: "workspace_messages",
      workspaceId: "parent",
      messages: [message("m1", { content: "Parent msg", timestamp: 10 })],
      hasMore: false,
      before: null,
      asides: [
        {
          type: "workspace_messages",
          workspaceId: "aside-1",
          messages: [
            message("u1", { kind: "user", agentId: null, content: "Check this?", timestamp: 20 }),
            message("r1", {
              kind: "agent",
              agentId: "adv1",
              content: "Looks solid",
              timestamp: 21,
              status: "done",
            }),
          ],
          hasMore: false,
          before: null,
        },
      ],
    });
    expect(listener).toHaveBeenCalledTimes(1);
    const parentAfter = store.getState().workspaces[0];
    const aside1After = store.getState().asides.find((a) => a.id === "aside-1")!;
    expect(parentAfter.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(aside1After.messages.map((m) => m.id)).toEqual(["u1", "r1"]);
    // The client never recomputes summaries from loaded messages: the
    // server-owned fixture summary stands until workspace_updated arrives.
    expect(aside1After.aside?.turnCount).toBe(0);
    expect(aside1After.aside?.latestPreview).toBe("");
    const asideReply: AsideInfo["lastReplyByAdvisor"][string] = {
      messageId: "r1",
      agentId: "adv1",
      agentName: "Perseus",
      model: "claude-opus-5-5",
      timestamp: 21,
      preview: "Looks solid",
    };
    store.applyFrame({
      type: "workspace_updated",
      workspace: {
        ...aside1After,
        aside: {
          ...aside1After.aside!,
          turnCount: 2,
          latestPreview: "Looks solid",
          lastReplyByAdvisor: { Perseus: asideReply },
          lastReplyByModel: { "claude-opus-5-5": asideReply },
        },
      },
    });
    const aside1Updated = store.getState().asides.find((a) => a.id === "aside-1")!;
    expect(aside1Updated.aside?.turnCount).toBe(2);
    expect(aside1Updated.aside?.latestPreview).toBe("Looks solid");
    expect(aside1Updated.aside?.lastReplyByAdvisor.Perseus?.messageId).toBe("r1");
    expect(aside1Updated.aside?.lastReplyByModel["claude-opus-5-5"]?.messageId).toBe("r1");

    // Stream events, new_message, message_done, agent_busy/idle route to asides and keep summary live.
    store.applyFrame({
      type: "new_message",
      workspaceId: "aside-2",
      message: message("u2", { kind: "user", agentId: null, content: "Why?", timestamp: 30 }),
    });
    store.applyFrame({
      type: "new_message",
      workspaceId: "aside-2",
      message: message("r2", {
        kind: "agent",
        agentId: "adv1",
        content: "",
        timestamp: 31,
        status: "streaming",
      }),
    });
    store.applyFrame({ type: "agent_busy", workspaceId: "aside-2", agentId: "adv1", streamAt: 32 });
    store.applyFrame({
      type: "stream_event",
      workspaceId: "aside-2",
      messageId: "r2",
      event: delta("Streamed "),
    });
    store.flushStreamEvents();
    expect(store.getState().asides.find((a) => a.id === "aside-2")?.messages[1].content).toBe(
      "Streamed ",
    );
    store.applyFrame({
      type: "message_done",
      workspaceId: "aside-2",
      messageId: "r2",
      status: "done",
      content: "Final aside answer",
    });
    store.applyFrame({ type: "agent_idle", workspaceId: "aside-2", agentId: "adv1" });
    const aside2After = store.getState().asides.find((a) => a.id === "aside-2")!;
    expect(aside2After.agents[0].busy).toBe(false);
    // Not recomputed client-side from streamed messages.
    expect(aside2After.aside?.turnCount).toBe(0);
    const finalReply: AsideInfo["lastReplyByAdvisor"][string] = {
      messageId: "r2",
      agentId: "adv1",
      agentName: "Perseus",
      model: "claude-opus-5-5",
      timestamp: 31,
      preview: "Final aside answer",
    };
    store.applyFrame({
      type: "workspace_updated",
      workspace: {
        ...aside2After,
        aside: {
          ...aside2After.aside!,
          turnCount: 2,
          latestPreview: "Final aside answer",
          lastReplyByAdvisor: { Perseus: finalReply },
          lastReplyByModel: { "claude-opus-5-5": finalReply },
        },
      },
    });
    const aside2Updated = store.getState().asides.find((a) => a.id === "aside-2")!;
    expect(aside2Updated.aside?.turnCount).toBe(2);
    expect(aside2Updated.aside?.latestPreview).toBe("Final aside answer");
    expect(aside2Updated.aside?.lastReplyByAdvisor.Perseus?.preview).toBe("Final aside answer");
    expect(aside2Updated.aside?.lastReplyByModel["claude-opus-5-5"]?.preview).toBe(
      "Final aside answer",
    );

    // Reconnect init preserves loaded aside transcripts.
    store.applyFrame({
      type: "init",
      workspaces: [parent],
      asides: [{ ...createdAside, aside: { ...createdAside.aside!, turnCount: 2 } }],
      config: { models: [] },
    });
    const reconnectedAside2 = store.getState().asides.find((a) => a.id === "aside-2")!;
    expect(reconnectedAside2.messagesLoaded).toBe(true);
    expect(reconnectedAside2.messages.map((m) => m.id)).toEqual(["u2", "r2"]);
    expect(reconnectedAside2.aside?.turnCount).toBe(2);

    // workspace_updated routes to asides; workspace_deleted cleans parent + child asides.
    store.applyFrame({
      type: "workspace_updated",
      workspace: { ...reconnectedAside2, aside: { ...reconnectedAside2.aside!, turnCount: 4 } },
    });
    expect(store.getState().asides.find((a) => a.id === "aside-2")?.aside?.turnCount).toBe(4);
    store.applyFrame({ type: "workspace_deleted", workspaceId: "parent" });
    expect(store.getState().workspaces).toEqual([]);
    expect(store.getState().asides).toEqual([]);
    unsubscribe();
  });

  it("does not overwrite a server aside summary from a partial page or retention trimming", () => {
    const store = new ClientStore();
    const reply = {
      messageId: "r-old",
      agentId: "adv1",
      agentName: "Perseus",
      model: "claude-opus-5-5",
      timestamp: 5,
      preview: "Off-page conclusion",
    };
    const big = "x".repeat(600_000);
    const aside = workspace("aside-1", {
      agents: [agent("adv1", { name: "Perseus", model: "claude-opus-5-5" })],
      messagesLoaded: true,
      hasMore: true,
      messages: [
        message("u-old", { kind: "user", agentId: null, content: big, timestamp: 1 }),
        message("r-old", {
          agentId: "adv1",
          replyTo: "u-old",
          content: "Off-page conclusion",
          timestamp: 5,
        }),
        message("u1", { kind: "user", agentId: null, content: "Turn", timestamp: 20 }),
      ],
      aside: {
        parentWorkspaceId: "w2",
        anchorMessageId: "m1",
        anchor: { messageId: "m1", author: "Alice", content: "Anchor" },
        advisors: {},
        turnCount: 10,
        latestPreview: "Authoritative preview",
        advisoryReadOnly: false,
        lastReplyByAdvisor: { Perseus: reply },
        lastReplyByModel: { "claude-opus-5-5": reply },
      },
    });
    store.applyFrame({
      type: "init",
      workspaces: [workspace("w1"), workspace("w2")],
      asides: [aside],
      config: { models: [] },
    });
    store.setActiveTranscript("w1");
    // A new reply applied to the partial page must not recompute the summary.
    store.applyFrame({
      type: "new_message",
      workspaceId: "aside-1",
      message: message("r1", {
        agentId: "adv1",
        replyTo: "u1",
        content: "Newest on-page reply",
        timestamp: 21,
      }),
    });
    const after = store.getState().asides.find((a) => a.id === "aside-1")!;
    expect(after.aside?.turnCount).toBe(10);
    expect(after.aside?.latestPreview).toBe("Authoritative preview");
    expect(after.aside?.lastReplyByAdvisor.Perseus?.messageId).toBe("r-old");

    // Retention-trimmed inactive aside messages also keep the summary.
    const retained = retainInactiveTranscripts(
      [...store.getState().workspaces, after],
      "w1",
      ["w1"],
      1,
    );
    const trimmed = retained.find((w) => w.id === "aside-1")!;
    expect(trimmed.messages).toEqual([]);
    expect(trimmed.aside?.turnCount).toBe(10);
    expect(trimmed.aside?.lastReplyByAdvisor.Perseus?.preview).toBe("Off-page conclusion");
  });

  it("shares one inactive transcript budget across workspaces and asides", () => {
    const store = new ClientStore();
    const big = "x".repeat(600_000);
    const inactiveWs = workspace("w2", {
      messagesLoaded: true,
      messages: [message("w2-m", { content: big, timestamp: 1 })],
    });
    const inactiveAside = workspace("aside-w2", {
      messagesLoaded: true,
      messages: [message("aside-m", { content: big, timestamp: 1 })],
      aside: {
        parentWorkspaceId: "w2",
        anchorMessageId: "a",
        anchor: { messageId: "a", author: "You", content: "Anchor" },
        advisors: {},
        turnCount: 1,
        latestPreview: "x",
        advisoryReadOnly: false,
        lastReplyByAdvisor: {},
        lastReplyByModel: {},
      },
    });
    store.applyFrame({
      type: "init",
      workspaces: [workspace("w1"), inactiveWs],
      asides: [inactiveAside],
      config: { models: [] },
    });
    store.setActiveTranscript("w1");
    const state = store.getState();
    // Each collection alone fits the 1 MiB budget, but together they exceed
    // it, so the store trims until the combined inactive bytes fit again.
    expect(
      inactiveTranscriptBytes([...state.workspaces, ...state.asides], "w1"),
    ).toBeLessThanOrEqual(INACTIVE_TRANSCRIPT_BUDGET);
    const trimmedCount = [inactiveWs, inactiveAside].filter((original) => {
      const current =
        state.workspaces.find((w) => w.id === original.id) ??
        state.asides.find((a) => a.id === original.id);
      return current !== undefined && current.messages.length === 0;
    }).length;
    expect(trimmedCount).toBeGreaterThanOrEqual(1);
  });

  it("exempts active parent's asides from transcript eviction while budgeting inactive asides", () => {
    const big = "x".repeat(600_000);
    const makeAside = (id: string, parentWorkspaceId: string) =>
      workspace(id, {
        messagesLoaded: true,
        messages: [message(`${id}-m`, { content: big, timestamp: 1 })],
        aside: {
          parentWorkspaceId,
          anchorMessageId: "a",
          anchor: { messageId: "a", author: "You", content: "Anchor" },
          advisors: {},
          turnCount: 1,
          latestPreview: "x",
          advisoryReadOnly: false,
          lastReplyByAdvisor: {},
          lastReplyByModel: {},
        },
      });
    const activeAside = makeAside("active-aside", "w1");
    const inactiveOlderAside = makeAside("inactive-old-aside", "w2");
    const inactiveRecentAside = makeAside("inactive-recent-aside", "w3");
    const allAsides = [activeAside, inactiveOlderAside, inactiveRecentAside];
    expect(inactiveTranscriptBytes(allAsides, "w1")).toBeGreaterThan(INACTIVE_TRANSCRIPT_BUDGET);
    const retained = retainInactiveTranscripts(allAsides, "w1", ["w2", "w3"]);
    expect(retained[0]).toBe(activeAside);
    expect(retained[0].messages).toHaveLength(1);
    expect(retained[1].messages).toEqual([]);
    expect(retained[1].messagesLoaded).toBe(false);
    expect(retained[2]).toBe(inactiveRecentAside);
  });
});
