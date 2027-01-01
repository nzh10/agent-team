import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { trimmedHtml } from "../src/dev/debugSnapshot";
import { imageDownloadLink } from "../src/ui/downloadUrl";
import { MessageItem, EventItem, BannerItem, SubAgentItem } from "../src/chat/messages";
import { SubagentTraceContext } from "../src/chat/subagentTrace";
import type { Message, StreamEvent } from "../src/domain/client";
import { readTracePage } from "../../shared/subagent-trace";
import { PiSubagents } from "../../service/src/session/pi-subagents";
import { projectSubagentEvent } from "../../service/src/workspace/stream-projection";
import {
  summarizeEvent,
  summarizeMessages,
  toWireEvent,
  toWireStreamEvent,
  wireMessage,
} from "../../service/src/workspace/summary";
import {
  loadFixture,
  readRecording,
  recordingPath,
  replay,
} from "../../service/tests/snap/harness";
import { captures } from "../../service/tests/snap/pi-captures";
import { nativeTape } from "../../service/tests/snap/native-tools";
import acpNativeChild from "../../service/tests/unit/fixtures/pi-acp-native-child.json";
import { testDirectory } from "../../service/tests/unit/helpers/temp-directory";
import { historyMessage } from "../../service/tests/unit/helpers/history";
import { applyEventsToMessage } from "../src/state/stream";
import { agent as makeAgent, message } from "./helpers/fixtures";
import { advanceTime, event as ev, messageView } from "./helpers/appTestKit";

const agent = makeAgent("a1", { name: "Alice", model: "claude-fable-5-1", avatar: "🤖" });
const viewMessage = messageView([agent]);
const viewEvent = (event: StreamEvent) => <EventItem ev={event} />;
const viewBanner = (kind: string, content: string, level?: StreamEvent["level"]) => (
  <BannerItem ev={ev(kind, level === undefined ? { content } : { level, content })} />
);
const turn = (id: string, fields: Partial<Message> = {}) =>
  message(id, { agentId: "a1", timestamp: 0, ...fields });
const streaming = (id: string, fields: Partial<Message> = {}) =>
  turn(id, { status: "streaming", events: [], ...fields });

describe("EventItem", () => {
  it("opens Markdown sources on live and reloaded WebSearch cards", async () => {
    const { tape } = await nativeTape();
    const { events, messages } = await replay("pi", tape, captures["antigravity-acp-turn"]);
    const call = events.find((e) => e.toolName === "WebSearch")!;
    const [card] = applyEventsToMessage(
      streaming("search"),
      events.filter((e) => e.toolUseId === call.toolUseId),
    ).events!;
    const saved = messages.at(-1)!.events!.find((e) => e.toolUseId === call.toolUseId)!;
    for (const reload of [false, true]) {
      const view = render(
        reload ? (
          <EventItem
            ev={summarizeEvent(saved)}
            onLoadDetails={() => view.rerender(viewEvent(saved))}
          />
        ) : (
          viewEvent(card)
        ),
      );
      fireEvent.click(view.getByRole("button", { name: /^Result / }));
      expect(view.getByRole("link", { name: "httpwg.org" }).getAttribute("href")).toBe(
        "https://httpwg.org",
      );
      view.unmount();
    }
  });

  it("renders recorded ACP child native file reads as Read/Write tool chips instead of Thinking", async () => {
    const root = fs.realpathSync(testDirectory("acp-child-ui-"));
    const owner = path.join(root, "parent.jsonl");
    const sessionFile = path.join(root, "parent", "run", "run-0", "session.jsonl");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const child = structuredClone(acpNativeChild.child);
    (child[0] as { parentSession: string }).parentSession = owner;
    fs.writeFileSync(sessionFile, child.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

    const asyncDir = path.join(root, "run");
    fs.mkdirSync(asyncDir);
    const status = structuredClone(acpNativeChild.status);
    status.sessionId = owner;
    status.sessionFile = sessionFile;
    status.steps[0].sessionFile = sessionFile;
    fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(status));

    const emitted: Parameters<typeof projectSubagentEvent>[1][] = [];
    const cards = new PiSubagents(
      (e) => emitted.push(e),
      () => {
        throw new Error("Unexpected live child request");
      },
      [{ asyncDir, runId: "run", taskId: "pi:run/step%3A0" }],
      () => owner,
    );
    await cards.recover(owner);

    const msg = historyMessage("reply", "");
    msg.events = [
      {
        kind: "subagent_start",
        content: "",
        subagent: { taskId: "pi:run/step%3A0", description: "scout task", status: "running" },
      },
    ];
    for (const event of emitted) projectSubagentEvent(msg, event);
    const cardEvent = toWireEvent(msg.events[0]);
    const page = readTracePage(1, msg.events, "pi:run/step%3A0", {});

    const view = render(
      <SubagentTraceContext.Provider
        value={{
          workspaceId: "w",
          epoch: 1,
          requestPage: (_target, _window, receive) => {
            receive(page);
            return () => {};
          },
        }}
      >
        <SubAgentItem ev={cardEvent} messageId="reply" />
      </SubagentTraceContext.Provider>,
    );
    expect(view.getByText("gemini helium")).toBeTruthy();
    expect(view.getByText("high")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Expand subagent: scout task" }));

    const chips = [...view.container.querySelectorAll(".subagent-events .event-chip")].map(
      (el) => el.textContent,
    );
    expect(chips.filter((c) => c === "Read")).toHaveLength(6);
    expect(chips.filter((c) => c === "Write")).toHaveLength(1);
    expect(chips.filter((c) => c === "bash")).toHaveLength(8);
    expect(chips.filter((c) => c === "Thinking")).toHaveLength(7);

    const thinkingBodies = [
      ...view.container.querySelectorAll(".subagent-events .event-thinking .event-content"),
    ].map((el) => el.textContent ?? "");
    expect(thinkingBodies.some((t) => /\[(Read|Write)\s/.test(t))).toBe(false);

    const summaryPaths = [
      ...view.container.querySelectorAll(".subagent-events .event-tool_use .event-summary-line"),
    ].map((el) => el.textContent?.trim());
    expect(summaryPaths).toContain("/tmp/shot-3");
    expect(summaryPaths).toContain("/tmp/shot-6");
    expect(summaryPaths).toContain("/tmp/report-1");
    expect(view.container.querySelector(".subagent-usage")?.textContent).toContain("15 tools");
    view.unmount();
  });
});

describe("BannerItem folding", () => {
  it("folds a scheduled prompt until opened", () => {
    const view = render(
      viewBanner("notice", "Wake up in 25m — watch CI\n\n> Check the report.", "schedule"),
    );
    expect(view.getByText("Scheduled")).toBeTruthy();
    expect(view.queryByText("Check the report.")).toBeNull();
    fireEvent.click(view.getByText("more"));
    expect(view.getByText("Check the report.")).toBeTruthy();
    fireEvent.click(view.getByText("less"));
    expect(view.queryByText("Check the report.")).toBeNull();
  });

  it("shows a detached child’s question live and on reload, without exporting the question", async () => {
    const name = "pi-journey-collaboration";
    const tape = readRecording(recordingPath("pi", name));
    let detachedPromptId: string | undefined;
    let live: Message | undefined;
    const { messages } = await replay("pi", tape, await loadFixture("pi", name), {
      onNewMessage(_, msg) {
        if (msg.kind === "user" && msg.content === "journey-step:detached") {
          detachedPromptId = msg.id;
        } else if (msg.kind === "agent" && msg.replyTo === detachedPromptId) {
          live = structuredClone(wireMessage(msg));
        }
      },
      onStreamEvent(_, msg, event) {
        if (live && msg.id === live.id && msg.status === "streaming")
          live = applyEventsToMessage(live, [toWireStreamEvent(event, msg)]);
      },
      onMessageDone() {},
    });
    expect(live).toBeDefined();
    const launch = messages.find((m) => m.id === live!.id)!;
    for (const msg of [live!, ...summarizeMessages([launch])]) {
      const view = render(viewMessage(msg, { onCancelSubagent: vi.fn() }));
      if (msg === live) {
        expect(view.getByRole("img", { name: "running" })).toBeTruthy();
        expect(view.container.textContent).toContain("Detached");
        expect(view.getByTitle("Cancel this subagent")).toBeTruthy();
        expect(view.queryByTitle("How long it ran")).toBeNull();
      }
      expect(view.getByText("Subagent needs a supervisor decision.")).toBeTruthy();
      fireEvent.click(view.getByText("more"));
      expect(view.container.textContent).toContain("Continue probe?");
      expect(trimmedHtml()).not.toContain("Continue probe?");
      view.unmount();
    }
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

describe("message status row", () => {
  const base = turn("m", { content: "done", timestamp: Date.UTC(2026, 0, 1, 10, 30), events: [] });
  const view = (fields: Partial<Message> = {}) => viewMessage({ ...base, ...fields });

  it("keeps the original reply's model visible after a Codex model switch", async () => {
    const tape = readRecording(recordingPath("codex", "session-lifecycle"));
    const fixture = await loadFixture("codex", "session-lifecycle");
    const { workspace } = await replay("codex", tape, fixture);
    const { agents, messages } = workspace.getInfo();
    expect(agents[0].model).toBe("gpt-6-luna");
    const replies = messages.filter((m) => m.kind === "agent");
    const show = messageView(agents);
    const dom = render(show(replies[0]));
    expect(dom.getByText("gpt 6.3 astra [1m]")).toBeTruthy();
    expect(dom.queryByText("gpt 6 luna")).toBeNull();
    dom.rerender(show(replies.at(-1)!));
    expect(dom.getByText("gpt 6 luna")).toBeTruthy();
  });

  it("places agent effort inline on Line 1 and timestamp + context on Line 2 without effort prefix", () => {
    const { container, rerender } = render(
      view({
        effort: "xhigh",
        fast: true,
        context: { tokens: 279000, window: 450000 },
      }),
    );
    const header = container.querySelector(".message-header")!;
    const status = container.querySelector(".message-status")!;
    expect(header.querySelector(".message-effort")?.textContent).toBe("· xhigh");
    expect(header.textContent).not.toContain("effort");
    expect(header.querySelector(".message-time")).toBeNull();
    expect(status.querySelector(".message-time")?.textContent).toBeTruthy();
    expect(status.textContent).toContain("62% / 450k");
    expect(status.textContent).toContain("⚡ fast");
    expect(status.textContent).not.toContain("effort");

    rerender(
      <MessageItem
        msg={{ ...base, effort: "high", model: "" }}
        agents={[makeAgent("a1", { name: "Alice", model: "" })]}
      />,
    );
    expect(container.querySelector(".message-header .message-effort")?.textContent).toBe("high");
  });

  it("places user and lead dispatch identity on Line 1 and timestamp + delivery badges on Line 2", () => {
    const userMsg = message("u1", {
      kind: "user",
      agentId: null,
      content: "Ship it",
      timestamp: base.timestamp,
      status: "queued",
      triggerId: "sched-1",
    });
    const { container, rerender } = render(viewMessage(userMsg));
    const header = container.querySelector(".message-header")!;
    const status = container.querySelector(".message-status")!;
    expect(header.querySelector(".user-author")?.textContent).toBe("You");
    expect(header.querySelector(".message-time")).toBeNull();
    expect(header.querySelector(".queued-badge")).toBeNull();
    expect(header.querySelector(".message-scheduled")).toBeNull();
    expect(status.querySelector(".message-time")?.textContent).toBeTruthy();
    expect(status.querySelector(".queued-badge")).not.toBeNull();
    expect(status.querySelector(".message-scheduled")?.textContent).toContain("Scheduled");

    rerender(
      viewMessage({
        ...userMsg,
        status: "done",
        triggerId: undefined,
        from: { workspaceId: "ws-lead", name: "Lead", role: "lead" },
      }),
    );
    expect(container.querySelector(".message-header .from-author")?.textContent).toBe("Lead");
    expect(container.querySelector(".message-header .message-time")).toBeNull();
    expect(container.querySelector(".message-status .message-time")?.textContent).toBeTruthy();
  });

  it("keeps compact header single-line without duplicating timestamp or streaming dot", () => {
    const { container } = render(
      viewMessage(
        turn("c1", {
          status: "streaming",
          effort: "high",
          context: { tokens: 1000, window: 100000 },
          content: "Continuation",
          timestamp: base.timestamp,
        }),
        { compact: true },
      ),
    );
    expect(container.querySelector(".message-header")).toBeNull();
    expect(container.querySelector(".compact-header .message-time")?.textContent).toBeTruthy();
    expect(container.querySelectorAll(".message-time")).toHaveLength(1);
    expect(container.querySelectorAll(".streaming-dot")).toHaveLength(1);
    expect(container.querySelector(".message-status .message-time")).toBeNull();
    expect(container.querySelector(".message-status")?.textContent).toContain("1% / 100k");
    expect(container.querySelector(".message-status")?.textContent).not.toContain("effort");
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

it("keeps Pi thinking expandable through settlement and shows the reported context estimate", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const tape = readRecording(recordingPath("pi", "pi-journey-collaboration"));
  const { events, workspace } = await replay(
    "pi",
    tape,
    await loadFixture("pi", "pi-journey-collaboration"),
  );
  const { agents, messages } = workspace.getInfo();
  const show = messageView(agents);
  const reply = messages.find((m) => m.kind === "agent")!;
  const [start, first, next, close, final] = events.filter(
    (e) => e.kind === "thinking_delta" || e.kind === "thinking",
  );
  for (const open of [false, true]) {
    let msg = applyEventsToMessage(streaming(reply.id, { agentId: reply.agentId }), [start]);
    const view = render(show(msg));
    const advance = (event: StreamEvent) => {
      msg = applyEventsToMessage(msg, [event]);
      view.rerender(show(msg));
    };
    const box = view.container.querySelector(".step-group")!;
    const header = box.querySelector(".step-header")!;
    expect(view.queryByRole("button", { name: "Expand steps" })).toBeNull();
    expect(view.container.querySelector(".turn-footer .turn-shimmer")?.textContent).toBe(
      "Thinking",
    );
    advance(first);
    expect(view.container.querySelector(".step-group")).toBe(box);
    expect(box.querySelector(".step-header")).toBe(header);
    expect(header.querySelector(".step-thinking-label")?.textContent).toBe("Reasoning");
    const toggle = view.getByRole("button", { name: "Expand steps" });
    if (open) {
      fireEvent.click(toggle);
      expect(view.getByText("Collapse steps")).toBeTruthy();
      expect(box.querySelector(".live-thinking")?.textContent).toBe(first.content);
    }
    advance(next);
    advanceTime(100);
    const draft = first.content + next.content;
    expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
    expect(box.querySelector(".live-thinking")?.textContent).toBe(open ? draft : undefined);
    advance(close);
    expect(view.container.querySelector(".step-group")).toBe(box);
    expect(box.querySelector("button")).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
    expect(box.querySelector(".chip-live, .step-summary")).toBeNull();
    expect(box.querySelector(".live-thinking")?.textContent).toBe(open ? draft : undefined);
    expect(view.container.querySelector(".turn-footer .turn-shimmer")?.textContent).toBe(
      "Thinking",
    );
    advance(final);
    expect(view.container.querySelector(".step-group")).toBe(box);
    expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
    expect(box.querySelector(".step-summary")!.textContent).toBe("1 thinking");
    expect(box.querySelector(".event-content")?.textContent).toBe(open ? final.content : undefined);
    view.unmount();
  }
  const { container, rerender } = render(show(reply));
  expect(container.textContent).toContain("3% / 100k");
  expect(container.querySelector('[title^="Context estimate"]')?.getAttribute("title")).toContain(
    "3,214",
  );
  rerender(show({ ...reply, context: null }));
  expect(container.textContent).toContain("ctx unknown");
  expect(container.textContent).not.toContain("100k");
});

it.each([
  ["shot.png", "Screenshot", "Screenshot.png"],
  ["shot.png", ".capture", ".capture.png"],
  ["shot.png?name=", "Screenshot", "Screenshot.png"],
  ["shot.png", "night.jpg", "night.jpg"],
  ["shot.png?name=original.png", "Screenshot", "original.png"],
])("keeps the download name for %s and %s", (file, suggestion, name) => {
  const link = imageDownloadLink("/uploads/" + file, suggestion)!;
  expect(link.download).toBe(name);
  const url = new URL(link.href, document.baseURI);
  expect(url.pathname).toBe("/uploads/shot.png");
  expect(Object.fromEntries(url.searchParams)).toEqual({ name, download: "1" });
});
