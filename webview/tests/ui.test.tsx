import { useRef } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, act } from "@testing-library/react";
import { EventItem, BannerItem } from "../src/chat/messages";
import { ChatComposer } from "../src/composer/ChatComposer";
import { useComposerDraftController } from "../src/composer/useComposerDraft";
import type { ComposerDraftStore } from "../src/composer/draftStore";
import { StreamSilence } from "../src/sidebar/StreamSilence";
import {
  ServerProvider,
  useAside,
  usePriorAsideHints,
  useServerClient,
  useWorkspaceAsides,
} from "../src/state/serverContext";
import { workspace, subagentEvent } from "./helpers/fixtures";
import { resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { latestSocket, receive } from "./helpers/stateTestKit";
import { initFrame } from "./fakeSocket";
import { ConfirmDialog } from "../src/workspace/dialogs";
import type { Message, StreamEvent } from "../src/domain/client";
import { summarizeEvent } from "../../service/src/workspace/summary";
import { formatPiToolUse } from "../../service/src/session/pi-tool-format";
import { applyEventsToMessage } from "../src/state/stream";
import { agent as makeAgent, message } from "./helpers/fixtures";
import { advanceTime, event as ev, messageView } from "./helpers/appTestKit";

const agent = makeAgent("a1", { name: "Alice", model: "claude-fable-5-1", avatar: "🤖" });
const viewMessage = messageView([agent]);
const viewEvent = (event: StreamEvent, onLoadDetails?: () => void) => (
  <EventItem ev={event} onLoadDetails={onLoadDetails} />
);
const viewBanner = (kind: string, content: string, level?: StreamEvent["level"]) => (
  <BannerItem ev={ev(kind, level === undefined ? { content } : { level, content })} />
);
const tool = (name: string, args: Parameters<typeof formatPiToolUse>[1]) =>
  ev("tool_use", formatPiToolUse(name, args));
const viewTool = (fields: Partial<StreamEvent>, onLoadDetails?: () => void) =>
  viewEvent(ev("tool_use", fields), onLoadDetails);
const turn = (id: string, fields: Partial<Message> = {}) =>
  message(id, { agentId: "a1", timestamp: 0, ...fields });
const streaming = (id: string, fields: Partial<Message> = {}) =>
  turn(id, { status: "streaming", events: [], ...fields });
const readAtStart = ev("tool_use", { toolName: "Read", content: "**Read** `a`", contentOffset: 0 });

describe("EventItem", () => {
  it("opens a summarized result, then displays the body without reloading full details", () => {
    const load = vi.fn();
    const call = { toolName: "Read", content: "**Read** `a.ts`" };
    const view = render(viewTool({ ...call, resultLength: 12000 }, load));
    fireEvent.click(view.getByText(/^Result \(12k chars\)/));
    expect(load).toHaveBeenCalledOnce();
    expect(view.container.querySelector(".event-result")).toBeNull();
    view.rerender(viewTool({ ...call, toolResult: "file body" }, load));
    expect(view.getByText("file body")).toBeTruthy();
    expect(load).toHaveBeenCalledOnce();
  });

  it.each([
    [tool("bash", { command: "npm test", timeout: 30 }), "npm test", "bash"],
    [tool("edit", { path: "a.ts", edits: [{ oldText: "old", newText: "new" }] }), "+ new", "diff"],
    [tool("write", { path: "notes.md", content: "```sh\necho hello\n```" }), "```sh", ""],
    [tool("grep", { pattern: "needle", path: "src\nlog" }), '"path": "src\\nlog"', "json"],
    [tool("mcp__docs__search", { query: "pi" }), '"query": "pi"', "json"],
  ])("renders $toolName body without treating it as the summary", (event, body, lang) => {
    const { container } = render(viewEvent(event));
    expect(
      container.querySelector(`.event-content pre code${lang ? `.language-${lang}` : ""}`)
        ?.textContent,
    ).toContain(body);
  });

  it.each([undefined, 1200])(
    "renders a structured Bash timeout inline (duration %s)",
    (durationMs) => {
      const { container } = render(
        viewEvent({ ...tool("bash", { command: "npm test", timeout: 10 }), durationMs }),
      );
      expect(container.querySelector(".event-time")?.textContent).toBe(
        durationMs ? "1.2s" : undefined,
      );
      expect(container.querySelector(".event-timeout")?.textContent).toBe(
        durationMs ? " / 10s" : "max 10s",
      );
      expect(container.querySelector(".event-timeout")?.getAttribute("title")).toBe("Timeout: 10s");
      if (durationMs)
        expect(container.querySelector(".event-row")?.textContent).toContain("1.2s / 10s");
      expect(container.querySelector(".event-summary-line")).toBeNull();
    },
  );

  it.each(["10s", "1e+21s"])(
    "moves legacy Bash timeout %s inline without duplicating its heading",
    (timeout) => {
      const { container } = render(
        viewTool({
          toolName: "bash",
          content: `**Bash** timeout ${timeout}\n\`\`\`bash\nnpm test\n\`\`\``,
          durationMs: 1200,
        }),
      );
      expect(container.querySelector(".event-row")?.textContent).toContain(`1.2s / ${timeout}`);
      expect(container.querySelector(".event-summary-line")).toBeNull();
      expect(container.querySelector(".event-content")?.textContent).toBe("npm test\n");
    },
  );

  it("renders a path-only Pi Edit without an empty diff or a separate heading", () => {
    const event = tool("edit", { path: "a.ts", edits: [] });
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-summary-line code")?.textContent).toBe("a.ts");
    expect(container.querySelector(".event-content")).toBeNull();
  });

  it("keeps a Markdown Setext heading even when its text matches the tool chip", () => {
    const event = ev("tool_use", { toolName: "Bash", content: "**Bash**\n===\n\nCommand notes" });
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-content h1")?.textContent).toBe("Bash");
    expect(container.querySelector(".event-content p")?.textContent).toBe("Command notes");
  });

  it("keeps a tool heading above a line that only resembles a backtick fence", () => {
    const event = ev("tool_use", { toolName: "Bash", content: "**Bash**\n```not a `fence`" });
    const { container } = render(viewEvent(event));
    expect(container.querySelector(".event-content strong")?.textContent).toBe("Bash");
    expect(container.querySelector(".event-content pre")).toBeNull();
  });
});

describe("BannerItem folding", () => {
  it("folds a scheduled prompt until opened, and shows a fired wake-up immediately", () => {
    const view = render(
      viewBanner("notice", "Wake up in 25m — watch CI\n\n> Check the report.", "schedule"),
    );
    expect(view.getByText("Scheduled")).toBeTruthy();
    expect(view.queryByText("Check the report.")).toBeNull();
    fireEvent.click(view.getByText("more"));
    expect(view.getByText("Check the report.")).toBeTruthy();
    fireEvent.click(view.getByText("less"));
    expect(view.queryByText("Check the report.")).toBeNull();
    const events = [ev("notice", { content: "Pi carried on", level: "wakeup", contentOffset: 6 })];
    view.rerender(viewMessage(turn("m1", { content: "BeforeAfter", events })));
    expect(view.container.textContent).toMatch(/Before.*Woke up.*Pi carried on.*After/s);
    expect(view.queryByText("more")).toBeNull();
  });
});

it("replaces the retry banner and removes it when the turn recovers or fails", () => {
  const initial = streaming("m1", { events: [ev("retry", { content: "Retrying (1/3)" })] });
  const view = render(viewMessage(initial));
  const updated = applyEventsToMessage(initial, [ev("retry", { content: "Retrying (2/3)" })]);
  view.rerender(viewMessage(updated));
  expect(view.queryByText("Retrying (1/3)")).toBeNull();
  expect(view.getByText("Retrying (2/3)")).toBeTruthy();
  for (const event of [
    ev("retry"),
    ev("text_delta", { content: "Recovered" }),
    ev("error", { content: "Failed" }),
  ]) {
    view.rerender(viewMessage(applyEventsToMessage(updated, [event])));
    expect(view.queryByText(/Retrying/)).toBeNull();
    if (event.content) expect(view.getByText(event.content)).toBeTruthy();
  }
});

it("keeps ACP background tool notifications out of streamed and restored prose", () => {
  // Anonymized projection excerpt, Dec 5, stream rows 5838–5843. Offsets rebased to the excerpt.
  const before = "当前测试/生产";
  const after = "比为 `1:1`。";
  const activity = ev("thinking", {
    content: "\n[Antigravity tool: Running view_file — in_progress]\n",
    durationMs: 65,
    contentOffset: before.length,
  });
  const initial = streaming("m1", { content: before });
  const live = applyEventsToMessage(initial, [activity, ev("text_delta", { content: after })]);
  const view = render(viewMessage(live));
  const paragraphs = () =>
    [...view.container.querySelectorAll(".message-content p")].map((p) => p.textContent);
  expect(paragraphs()).toContain("当前测试/生产比为 1:1。");
  expect(view.container.querySelector(".step-summary")).toBeTruthy();
  view.rerender(
    viewMessage(
      turn("m1", {
        content: before + after,
        events: [summarizeEvent({ ...activity, kind: "thinking" })],
      }),
    ),
  );
  expect(paragraphs()).toContain("当前测试/生产比为 1:1。");
});

it("keeps background activity after its prose when a child finishes on an earlier card", () => {
  const events = [
    { ...subagentEvent("subagent_start", "child"), contentOffset: 1 },
    ev("tool_use", { toolName: "Read", content: "Read", contentOffset: 2 }),
    ev("thinking", {
      content: "[Antigravity tool: Running view_file — in_progress]",
      contentOffset: 3,
    }),
    { ...subagentEvent("subagent_done", "child", { status: "completed" }), contentOffset: 4 },
  ];
  const view = render(viewMessage(turn("m1", { content: "ABCD", events })));
  const tail = view.getByText("CD").closest(".message-content > div");
  expect(tail?.querySelector(".step-summary")?.textContent).toMatch(/thinking/i);
});

describe("streaming turn footer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const msg = (over?: Partial<Message>) => streaming("m1", over);
  const view = (fields: Partial<Message>) => viewMessage(msg(fields));
  const footer = (c: HTMLElement) => c.querySelector(".turn-footer");
  it("keeps the older qualifying parallel call visible until the new one qualifies", () => {
    const first = { ...readAtStart, toolUseId: "read", startedAt: Date.now() - 4000 };
    const second = ev("tool_use", { toolName: "Bash", toolUseId: "bash", startedAt: Date.now() });
    const waitingSince = Date.now() - 90_000;
    const { container, rerender } = render(view({ events: [second], waitingSince }));
    expect(footer(container)).toBeNull();
    rerender(view({ events: [first, second], waitingSince }));
    expect(footer(container)?.textContent).toMatch(/^Read/);
    advanceTime(4_000);
    expect(footer(container)?.textContent).toMatch(/^Bash/);
    rerender(view({ status: "done", waitingSince }));
    expect(footer(container)).toBeNull();
  });

  it("restores both silence cues after compaction ends with its history still visible", () => {
    const since = Date.now() - 130_000;
    const show = (compacting: boolean) => {
      const owner = { ...agent, busy: true, lastStreamAt: since, compacting };
      return (
        <>
          {messageView([owner])(
            msg({
              waitingSince: since,
              events: [ev("compact", { content: "Compacting context (manual)" })],
            }),
          )}
          <StreamSilence workspace={workspace("w", { agents: [owner] })} />
        </>
      );
    };
    const item = render(show(true));
    expect(item.queryByText(/No new events/)).toBeNull();
    expect(item.queryByText("Quiet")).toBeNull();
    item.rerender(show(false));
    expect(item.getByText(/No new events/)).toBeTruthy();
    expect(item.getByText("Quiet")).toBeTruthy();
  });
  it("rechecks a wait deadline if the wall clock moved backward", () => {
    vi.setSystemTime(10_000);
    const clock = vi.spyOn(Date, "now");
    try {
      const { container } = render(view({ waitingSince: 10_000 }));
      clock.mockImplementation(() => new Date().getTime() - 1_000);
      advanceTime(60_000);
      expect(footer(container)).toBeNull();
      advanceTime(1_000);
      expect(footer(container)?.textContent).toBe("No new events for 60s");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("ConfirmDialog", () => {
  const dialog = (props: Partial<React.ComponentProps<typeof ConfirmDialog>>) => (
    <ConfirmDialog title="T" body="B" onConfirm={() => {}} onClose={() => {}} {...props} />
  );

  it("confirms then closes, and cancels without confirming", () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const { getByText } = render(dialog({ confirmLabel: "Do it", onConfirm, onClose }));
    fireEvent.click(getByText("Do it"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(getByText("Cancel"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("leaves focus alone when the parent re-renders with a new onClose", () => {
    // App passes a fresh closure on every render (each stream frame, the
    // 3 s status tick); focus must not jump back to the destructive button.
    const view = (onClose: () => void) =>
      dialog({ confirmLabel: "Delete all", danger: true, onClose });
    const { getByText, rerender } = render(view(() => {}));
    expect(document.activeElement).toBe(getByText("Cancel"));
    getByText("Delete all").focus();
    const onClose = vi.fn();
    rerender(view(onClose));
    expect(document.activeElement).toBe(getByText("Delete all"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("message status row", () => {
  const base = turn("m", { content: "done", timestamp: Date.UTC(2026, 0, 1, 10, 30), events: [] });
  const view = (fields: Partial<Message> = {}) => viewMessage({ ...base, ...fields });

  it("labels a context estimate and clears it on an explicit unknown boundary", () => {
    const { container, rerender } = render(
      view({ context: { tokens: 449, window: 272000, estimated: true } }),
    );
    const chip = container.querySelector(".ctx-chip")!;
    expect(chip.getAttribute("title")).toBe("Context estimate: 449 / 272,000 tokens");
    expect(chip.textContent).toBe("ctx 449 / 272k (0%)");
    expect(chip.textContent).not.toContain("~");
    rerender(view({ context: null }));
    expect(container.querySelector(".ctx-chip")?.textContent).toBe("ctx unknown");
    expect(container.querySelector(".ctx-bar")).toBeNull();
  });

  it("marks turns that ran in fast mode", () => {
    const { container } = render(view({ fast: true }));
    const chip = container.querySelector(".fast-chip")!;
    expect(chip.textContent).toContain("fast");
    expect(container.querySelector(".message-status")!.textContent).not.toContain("effort");
  });
});

it("shows a live branch and its PR, and removes stale git data when absent", async () => {
  const { GitBar } = await import("../src/workspace/GitBar");
  const view = render(
    <GitBar
      git={{ branch: "feat/x", dirty: 3, ahead: 1, behind: 0 }}
      pr={{
        number: 243,
        url: "https://x/pull/243",
        title: "Fix it",
        state: "open",
        draft: false,
        checks: "pending",
      }}
    />,
  );
  expect(view.getByText("feat/x")).toBeTruthy();
  expect(view.container.querySelector(".pr-card")?.textContent).toContain("Fix it");
  view.rerender(<GitBar git={null} pr={null} />);
  expect(view.container.textContent).toBe("");
});

describe("HistoryHint", () => {
  it("distinguishes initial loading, paging in flight, and empty history", async () => {
    const { HistoryHint } = await import("../src/chat/HistoryHint");
    const { container, rerender } = render(
      <HistoryHint hasMore={false} loading={false} loaded={false} count={0} />,
    );
    expect(container.textContent).toContain("Loading conversation");
    rerender(<HistoryHint hasMore loading loaded count={5} />);
    expect(container.textContent).toContain("Loading older messages");
    expect(container.querySelector(".spinner")).toBeTruthy();
    rerender(<HistoryHint hasMore={false} loading={false} loaded count={0} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("live thinking", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const live = (fields?: Partial<Message>) => streaming("m", fields);
  const viewLive = (fields: Partial<Message>) => viewMessage(live(fields));
  const viewAtStart = (liveThinking: string) =>
    viewLive({ liveThinking, liveThinkingSince: 10_000 });
  const thought = (content: string, startedAt = Date.now()) =>
    ev("thinking_delta", { startedAt, content });

  it("turns the same empty thinking box into an expandable trace when text arrives", () => {
    vi.setSystemTime(10_000);
    const { container, rerender, getByRole, queryByRole } = render(viewAtStart(""));
    expect(queryByRole("button", { name: "Expand steps" })).toBeNull();
    const box = container.querySelector(".step-group")!;
    const header = container.querySelector(".step-header")!;

    rerender(viewAtStart("Weighing the options."));
    expect(container.querySelector(".step-group")).toBe(box);
    expect(container.querySelector(".step-header")).toBe(header);
    const toggle = getByRole("button", { name: "Expand steps" });
    fireEvent.click(toggle);
    expect(container.querySelector(".trace-collapse")?.textContent).toBe("▴ Collapse steps");
    expect(container.querySelector(".live-thinking")!.textContent).toContain(
      "Weighing the options.",
    );

    rerender(viewAtStart("Weighing the options. Still thinking."));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".live-thinking")!.textContent).toContain("Still thinking.");
  });

  it.each([false, true])(
    "keeps the first-thinking box across the closing flush (open: %s)",
    (open) => {
      const { container, rerender } = render(viewLive({}));
      let msg = applyEventsToMessage(live(), [thought("Reasoned.")]);
      const advance = (event: StreamEvent) => {
        msg = applyEventsToMessage(msg, [event]);
        rerender(viewMessage(msg));
      };
      rerender(viewMessage(msg));
      const box = container.querySelector(".step-group")!;
      const toggle = box.querySelector("button")!;
      if (open) fireEvent.click(toggle);

      advance(ev("thinking_delta", { durationMs: 6_000, thinkingFollows: true }));
      expect(container.querySelector(".step-group")).toBe(box);
      expect(box.querySelector("button")).toBe(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
      expect(box.querySelector(".chip-live, .step-summary")).toBeNull();
      expect(box.querySelector(".live-thinking")?.textContent).toBe(open ? "Reasoned." : undefined);
      expect(container.querySelector(".turn-footer")).toBeNull();
      advance(ev("thinking", { content: "Reasoned.", durationMs: 6_000 }));
      expect(container.querySelector(".step-group")).toBe(box);
      expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
      expect(box.querySelector(".step-summary")!.textContent).toBe("1 thinking");
      expect(box.querySelector(".event-content")?.textContent).toBe(open ? "Reasoned." : undefined);
    },
  );

  it("drops the open draft when a duration-only close has no persisted thinking", () => {
    const initial = applyEventsToMessage(live(), [thought("Discarded draft.")]);
    const { container, rerender } = render(viewMessage(initial));
    fireEvent.click(container.querySelector(".step-header")!);
    expect(container.querySelector(".live-thinking")?.textContent).toBe("Discarded draft.");
    rerender(
      viewMessage(applyEventsToMessage(initial, [ev("thinking_delta", { durationMs: 1_000 })])),
    );
    expect(container.querySelector(".step-group")).toBeNull();
    expect(container.textContent).not.toContain("Discarded draft.");
  });

  it("keeps the folded box that follows text when its thinking ends", () => {
    const events = [readAtStart];
    const { container, rerender } = render(
      viewLive({ events, content: "Found it.", liveThinking: "Now", liveThinkingSince: 0 }),
    );
    const items = () => [...container.querySelectorAll(".message-content p, .step-group")];
    const before = items();
    expect(before.map((e) => e.tagName)).toEqual(["DIV", "P", "DIV"]);
    expect(before[1].textContent).toBe("Found it.");
    expect(before[2].textContent).toMatch(/^▸Thinking \d+s$/);
    expect(container.querySelector(".turn-footer")).toBeNull();
    rerender(
      viewLive({
        events: [...events, ev("thinking", { content: "Now", contentOffset: 9 })],
        content: "Found it.",
      }),
    );
    expect(items()).toHaveLength(3);
    expect(items()[2]).toBe(before[2]);
    expect(items()[2].textContent).toBe("▸1 thinking");
  });

  it("matches a continuous stream and a timestamp-only reconnect snapshot during live thinking", () => {
    vi.setSystemTime(30_000);
    let streamed = live();
    streamed = applyEventsToMessage(streamed, [
      ev("tool_use", {
        toolName: "Read",
        toolUseId: "t1",
        content: "**Read** `a`",
        contentOffset: 0,
      }),
      ev("tool_result", { toolUseId: "t1", content: "ok" }),
      thought("Weighing options.", 26_000),
    ]);
    const snapshot = live({ events: streamed.events, liveThinkingSince: 26_000 });
    const a = render(viewMessage(streamed));
    const b = render(viewMessage(snapshot));
    const header = (root: HTMLElement) => root.querySelector(".step-header")?.textContent;
    expect(header(a.container)).toContain("Thinking 4s");
    expect(header(b.container)).toBe(header(a.container));
    expect(b.container.querySelector(".turn-footer")).toBeNull();
    b.rerender(viewMessage(applyEventsToMessage(snapshot, [thought("Next check.", 26_000)])));
    a.unmount();
    fireEvent.click(b.getByRole("button", { name: "Expand steps" }));
    expect(b.getByText("Next check.")).toBeTruthy();
  });

  it("renders identical expand caret and live thinking body on continuous stream and fresh snapshot", () => {
    vi.setSystemTime(30_000);
    const acpProgress = "[Antigravity tool: read_file]\nChecking stream projection.";
    const streamed = applyEventsToMessage(live(), [thought(acpProgress, 26_000)]);
    const snapshot = live({
      detail: "summary",
      liveThinking: streamed.liveThinking,
      liveThinkingSince: streamed.liveThinkingSince,
    });
    const continuous = render(viewMessage(streamed));
    const fresh = render(viewMessage(snapshot));
    expect(fresh.container.querySelector(".step-header")?.textContent).toBe(
      continuous.container.querySelector(".step-header")?.textContent,
    );
    const continuousExpand = continuous.container.querySelector(
      'button[aria-label="Expand steps"]',
    );
    const freshExpand = fresh.container.querySelector('button[aria-label="Expand steps"]');
    expect(continuousExpand).not.toBeNull();
    expect(freshExpand).not.toBeNull();
    fireEvent.click(continuousExpand!);
    fireEvent.click(freshExpand!);
    expect(fresh.container.querySelector(".live-thinking")?.textContent).toBe(
      continuous.container.querySelector(".live-thinking")?.textContent,
    );
    expect(fresh.container.querySelector(".live-thinking")?.textContent).toContain(
      "[Antigravity tool: read_file]",
    );
  });
});

describe("Aside composer, selectors, and protocol", () => {
  beforeEach(() => setupProjectApp());
  afterEach(() => resetProjectApp());

  it("wires ServerClient aside methods, bundled downgraded detail requests, and context selectors", async () => {
    const parent = workspace("w1", { agents: [agent] });
    const aside1 = workspace("aside-1", {
      agents: [makeAgent("adv1", { name: "Perseus" })],
      messagesLoaded: true,
      messages: [
        turn("old-1", {
          agentId: "adv1",
          detail: undefined,
          events: [ev("tool_use", { toolName: "Read", content: "**Read** `x`" })],
        }),
      ],
      aside: {
        parentWorkspaceId: "w1",
        anchorMessageId: "m1",
        anchor: { messageId: "m1", author: "Alice", content: "Anchor" },
        advisors: { adv1: { agentId: "adv1", presetName: "Perseus", readOnlyEnforcement: "hard" } },
        turnCount: 1,
        latestPreview: "Earlier",
        advisoryReadOnly: false,
        lastReplyByAdvisor: {
          Perseus: {
            messageId: "old-1",
            agentId: "adv1",
            agentName: "Perseus",
            model: "gpt-5.4",
            timestamp: 100,
            preview: "Earlier",
          },
        },
        lastReplyByModel: {
          "gpt-5.4": {
            messageId: "old-1",
            agentId: "adv1",
            agentName: "Perseus",
            model: "gpt-5.4",
            timestamp: 100,
            preview: "Earlier",
          },
        },
      },
    });
    const aside2 = workspace("aside-2", {
      agents: [makeAgent("adv2", { name: "Perseus" })],
      messagesLoaded: false,
      aside: {
        parentWorkspaceId: "w1",
        anchorMessageId: "m2",
        anchor: { messageId: "m2", author: "Alice", content: "Anchor 2" },
        advisors: { adv2: { agentId: "adv2", presetName: "Perseus", readOnlyEnforcement: "hard" } },
        turnCount: 1,
        latestPreview: "Newer",
        advisoryReadOnly: false,
        lastReplyByAdvisor: {
          Perseus: {
            messageId: "new-1",
            agentId: "adv2",
            agentName: "Perseus",
            model: "gpt-5.4",
            timestamp: 200,
            preview: "Newer",
          },
        },
        lastReplyByModel: {
          "gpt-5.4": {
            messageId: "new-1",
            agentId: "adv2",
            agentName: "Perseus",
            model: "gpt-5.4",
            timestamp: 200,
            preview: "Newer",
          },
        },
      },
    });

    let clientRef!: ReturnType<typeof useServerClient>;
    let asidesRef: ReturnType<typeof useWorkspaceAsides> = [];
    let activeAsideRef: ReturnType<typeof useAside>;
    let hintsRef: ReturnType<typeof usePriorAsideHints> = {};

    function Probe() {
      clientRef = useServerClient();
      asidesRef = useWorkspaceAsides("w1");
      activeAsideRef = useAside("aside-1");
      hintsRef = usePriorAsideHints("w1", "aside-1");
      return null;
    }

    render(
      <ServerProvider>
        <Probe />
      </ServerProvider>,
    );

    const sock = latestSocket();
    act(() => {
      sock.open();
      sock.receive(initFrame([parent], { asides: [aside1, aside2] }));
    });
    expect(asidesRef.map((a) => a.id)).toEqual(["aside-1", "aside-2"]);
    expect(activeAsideRef?.id).toBe("aside-1");
    expect(hintsRef["gpt-5.4"]?.preview).toBe("Newer");

    // Collapse is client-local: the client exposes no aside_set_collapsed op.
    expect("setAsideCollapsed" in clientRef).toBe(false);
    expect(sock.frames("aside_set_collapsed")).toEqual([]);
    expect(sock.frames("load_messages").find((f) => f.workspaceId === "aside-2")).toBeUndefined();

    // Bundled workspace_messages downgraded child message triggers load_message_details on aside-1.
    receive(sock, {
      type: "workspace_messages",
      workspaceId: "w1",
      messages: [],
      hasMore: false,
      before: null,
      asides: [
        {
          type: "workspace_messages",
          workspaceId: "aside-1",
          messages: [turn("old-1", { agentId: "adv1", detail: "summary", events: [] })],
          hasMore: false,
          before: null,
        },
      ],
    });
    expect(sock.frames("load_message_details").at(-1)).toMatchObject({
      workspaceId: "aside-1",
      messageId: "old-1",
    });

    // sendAside, inviteAsideAdvisor, promoteAsideAdvisor resolve via aside_result.
    const invitePromise = clientRef.inviteAsideAdvisor("aside-1", {
      name: "Allen",
      model: "openai-codex/gpt-5.4",
      avatar: "A",
      color: "#8AB4F8",
    });
    const inviteReq = sock.frames("aside_invite").at(-1)!;
    receive(sock, {
      type: "aside_result",
      requestId: inviteReq.requestId,
      ok: true,
      asideId: "aside-1",
      newAgentId: "adv3",
      newAgentName: "Allen",
    });
    await expect(invitePromise).resolves.toMatchObject({ ok: true, newAgentId: "adv3" });

    const promotePromise = clientRef.promoteAsideAdvisor("aside-1", "adv1");
    const promoteReq = sock.frames("aside_promote").at(-1)!;
    receive(sock, {
      type: "aside_result",
      requestId: promoteReq.requestId,
      ok: true,
      asideId: "aside-1",
      newAgentId: "promoted-1",
    });
    await expect(promotePromise).resolves.toMatchObject({ ok: true, newAgentId: "promoted-1" });
  });

  it("renders fused aside scope strip and bundled quote strip inside ChatComposer", async () => {
    const parent = workspace("w1", {
      agents: [makeAgent("p1", { name: "Lead", model: "claude-fable-5-1" })],
    });
    const advisorA = makeAgent("adv1", {
      name: "Perseus",
      model: "antigravity-acp/gemini-3-pro",
      busy: true,
      lastStreamAt: 100,
    });
    const advisorB = makeAgent("adv2", { name: "Allen", model: "openai-codex/gpt-5.4" });
    const aside = workspace("aside-1", {
      agents: [advisorA, advisorB],
      aside: {
        parentWorkspaceId: "w1",
        anchorMessageId: "m1",
        anchor: { messageId: "m1", author: "Lead", content: "Anchor" },
        advisors: {
          adv1: {
            agentId: "adv1",
            presetName: "Perseus",
            readOnlyEnforcement: "advisory",
            contextMode: "fork",
          },
          adv2: { agentId: "adv2", presetName: "Allen", readOnlyEnforcement: "hard" },
        },
        turnCount: 1,
        latestPreview: "Checking",
        advisoryReadOnly: true,
        lastReplyByAdvisor: {},
        lastReplyByModel: {},
      },
    });

    let storeRef!: ComposerDraftStore;

    function ComposerHarness() {
      const client = useServerClient();
      const selectedWsId = useRef<string | null>("w1");
      const dismissRef = useRef<() => void>(() => {});
      const draftStore = useComposerDraftController({
        workspaceId: "w1",
        selectedWsId,
        hasComposer: true,
        sealed: false,
        sendMessage: client.sendMessage,
        sendAside: client.sendAside,
        getAsideAnchorMessageId: (id) =>
          client.getState().asides.find((a) => a.id === id)?.aside?.anchorMessageId,
        cancelQueued: client.cancelQueued,
        showError: client.showError,
        setNotice: () => {},
        dismissSuggestions: () => dismissRef.current(),
      });
      storeRef = draftStore;
      return (
        <ChatComposer
          workspace={parent}
          draftStore={draftStore}
          projectSealed={false}
          showJumpToLatest={false}
          onJumpToLatest={() => {}}
          onJumpToMessage={() => {}}
          onOpenSchedule={() => {}}
          dismissSuggestionsRef={dismissRef}
          toasts={null}
        />
      );
    }

    const view = render(
      <ServerProvider>
        <ComposerHarness />
      </ServerProvider>,
    );
    const sock = latestSocket();
    act(() => {
      sock.open();
      sock.receive(
        initFrame([parent], {
          asides: [aside],
          config: {
            presets: [
              { name: "Shorekeeper", avatar: "avatars/Shorekeeper.jpg", color: "#7DD3FC" },
              { name: "Perseus", avatar: "avatars/Perseus.jpg", color: "#C0C0C0" },
            ],
            models: [
              { id: "antigravity-acp/gemini-3-pro", label: "gemini 3 pro", backend: "pi" },
              { id: "openai-codex/gpt-5.4", label: "gpt 5.4", backend: "codex" },
              { id: "gemini-4-carbon", label: "gemini 4 carbon", backend: "pi" },
            ],
            commands: [],
            hosts: {},
          },
        }),
      );
    });

    // Enter aside scope: fused dock, model chips (no RO badge inside composer), Stop targets aside-1, @mention includes advisors, presets, and models.
    act(() => storeRef.enterAsideScope("w1", "aside-1", "adv1"));
    expect(view.container.querySelector(".composer-dock.fused")).not.toBeNull();
    expect(view.container.querySelector(".aside-scope-ro")).toBeNull();
    expect(view.container.querySelector(".aside-scope-dot")).not.toBeNull();
    expect(view.container.querySelector(".btn-attach")).toBeNull();
    const textarea = view.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    expect(textarea.placeholder).toBe("Reply to Perseus...");

    // StopControl targets aside-1 (not w1) and advisorA.
    fireEvent.click(view.getByRole("button", { name: "Stop Perseus" }));
    expect(sock.frames("interrupt").at(-1)).toMatchObject({
      workspaceId: "aside-1",
      agentId: "adv1",
    });

    // Clicking selected advisor toggles off targetAgentId -> generic placeholder.
    fireEvent.click(view.getByRole("button", { pressed: true }));
    expect(textarea.placeholder).toBe("Ask aside, or @mention an advisor...");

    // @mention popup in aside scope lists ONLY seated participants, with muted (fork) modifier and clean insertion.
    fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
    const mentionItems = [...view.container.querySelectorAll(".mention-item")];
    expect(mentionItems.map((n) => n.querySelector(".mention-name")?.textContent)).toEqual([
      "Perseus",
      "Allen",
    ]);
    expect(mentionItems[0].querySelector(".mention-context")?.textContent).toBe("(fork)");
    expect(mentionItems[1].querySelector(".mention-context")).toBeNull();
    expect(view.container.querySelector(".mention-popup .aside-model-empty-circle")).toBeNull();

    // Unseated model/preset queries return no mention popup rows.
    fireEvent.change(textarea, { target: { value: "@carb", selectionStart: 5 } });
    expect(view.container.querySelectorAll(".mention-item")).toHaveLength(0);

    // Selecting a forked participant inserts clean "@Perseus " (never "(fork)").
    fireEvent.change(textarea, { target: { value: "@Per", selectionStart: 4 } });
    fireEvent.click(view.container.querySelector(".mention-item")!);
    expect(textarea.value).toBe("@Perseus ");

    // [+] opens AsideModelList in live mode; an unjoined model only stages
    // locally until the quiet confirm footer sends the invite.
    fireEvent.click(view.getByRole("button", { name: "Add or remove models" }));
    expect(view.container.querySelector(".aside-model-popup")).not.toBeNull();
    const carbonBtn = view.getByRole("button", { name: /gemini 4 carbon/i }) as HTMLButtonElement;
    expect(carbonBtn.disabled).toBe(false);
    fireEvent.click(carbonBtn);
    expect(sock.frames("aside_invite")).toEqual([]);
    expect(view.container.querySelector(".aside-model-confirm-note")?.textContent).toBe(
      "Can't be removed once added",
    );
    fireEvent.click(view.container.querySelector<HTMLButtonElement>(".aside-model-confirm-add")!);
    const inviteReq = sock.frames("aside_invite").at(-1)!;
    expect(inviteReq).toMatchObject({
      type: "aside_invite",
      asideId: "aside-1",
      advisor: { model: "gemini-4-carbon" },
    });
    // Settle the in-flight invite before testing Escape dismissal (mid-batch
    // Escape is intentionally ignored so failed picks are not lost).
    await act(async () => {
      sock.receive({
        type: "aside_result",
        requestId: inviteReq.requestId,
        ok: true,
        asideId: "aside-1",
        newAgentId: "adv3",
        newAgentName: "Indomitable",
      });
      await Promise.resolve();
    });

    // Escape closes AsideModelList first; second Escape exits aside scope.
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(view.container.querySelector(".aside-model-popup")).toBeNull();
    expect(view.container.querySelector(".aside-scope-strip")).not.toBeNull();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(view.container.querySelector(".aside-scope-strip")).toBeNull();

    // Bundled quote strip renders inside fused dock with removable advisor chips and clipped previews.
    act(() =>
      storeRef.handleAsideBundleQuote({
        parentWorkspaceId: "w1",
        asideId: "aside-1",
        anchorMessageId: "m1",
        anchorPreview: "Anchor",
        sources: [
          {
            workspaceId: "aside-1",
            messageId: "m-a",
            agentId: "adv1",
            agentName: "Perseus",
            content: "Perseus advice",
          },
          {
            workspaceId: "aside-1",
            messageId: "m-b",
            agentId: "adv2",
            agentName: "Allen",
            content: "Allen advice",
          },
        ],
      }),
    );
    expect(view.container.querySelector(".composer-dock.fused .quote-bar-bundle")).not.toBeNull();
    expect(view.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(2);
    expect(view.container.querySelectorAll(".quote-bundle-preview")).toHaveLength(2);

    fireEvent.click(view.getByRole("button", { name: "Remove Perseus from quote" }));
    expect(view.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: "Remove quote" }));
    expect(view.container.querySelector(".quote-bar-bundle")).toBeNull();
  });
});
