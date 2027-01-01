import { fireEvent, render } from "@testing-library/react";
import { expect, it } from "vitest";
import { MessageItem, SubAgentItem } from "../src/chat/messages";
import { auditChatRedundancy } from "../src/dev/auditChatRedundancy";
import { collectSnapshot } from "../src/dev/debugSnapshot";
import { message, subagentEvent } from "./helpers/fixtures";

const edit = {
  kind: "tool_use",
  toolName: "Edit",
  content: "**Edit** `src/file.ts`\n\n```diff\n-old\n+new\n```",
};

it("uses one live thinking marker and detects duplicated live markers and tool labels in exports", () => {
  const msg = message("audit", {
    status: "streaming",
    events: [edit],
    liveThinking: "Working it out.",
    liveThinkingSince: Date.now(),
  });
  const { container } = render(
    <div className="messages">
      <MessageItem msg={msg} agents={[]} />
    </div>,
  );
  const shimmer = container.querySelectorAll(".turn-footer .turn-shimmer");
  expect(shimmer).toHaveLength(1);
  expect(shimmer[0].textContent).toBe("Thinking");
  expect(container.querySelectorAll(".step-header .chip-live")).toHaveLength(0);
  expect(auditChatRedundancy(container)).toEqual([]);
  fireEvent.click(container.querySelector(".step-group > .trace-header-toggle")!);
  const body = container.querySelector(".event-tool_use .event-content")!;
  expect(body.textContent).toContain("+new");
  expect(body.textContent).not.toContain("src/file.ts");
  expect(container.querySelector(".live-thinking")?.textContent).toContain("Working it out.");
  expect(container.querySelector(".live-thinking > .event-row")).toBeNull();
  expect(auditChatRedundancy(container)).toEqual([]);

  container
    .querySelector(".step-header")!
    .insertAdjacentHTML("beforeend", '<span class="chip-live">Thinking</span>');
  body.insertAdjacentHTML("afterbegin", "<p><strong>Edit</strong> <code>src/file.ts</code></p>");
  const findings = auditChatRedundancy(container);
  expect(findings.map((finding) => finding.rule)).toEqual(["live-thinking", "tool-summary"]);
  const { html } = collectSnapshot();
  expect(html).not.toContain("src/file.ts");
  expect(auditChatRedundancy(html)).toEqual(findings);
  expect(auditChatRedundancy(container)).toEqual(findings);
});

it("flags multiple activity labels in an Aside turn footer", () => {
  const html = `<div class="aside-turn aside-turn-agent" id="aside-msg:reply"><div class="aside-turn-body">
    <div class="turn-footer"><span class="turn-activity">Thinking</span><span class="turn-activity">bash</span></div>
  </div></div>`;
  expect(auditChatRedundancy(html)).toMatchObject([
    { rule: "live-thinking", messageId: "aside-msg:reply" },
  ]);
});

it("uses the resumed subagent run's duration rather than the cumulative duration", () => {
  const ev = subagentEvent("subagent_done", "child", {
    status: "completed",
    durationMs: 4_000,
    eventCount: 1,
    usage: { totalTokens: 4_000, toolUses: 2, durationMs: 18_000 },
  });
  const { container } = render(<SubAgentItem ev={ev} />);
  expect(
    [...container.querySelectorAll(".subagent-header .subagent-time")].map((el) => el.textContent),
  ).toEqual(["4s"]);
});

it("diagnoses historic duplicates in legacy HTML, without scanning message prose", () => {
  const html = `<div class="message message-agent" id="msg-capture"><div class="message-body">
    <div class="message-content">
      <p>Result Result (511 chars). Thinking Thinking. Read Read.</p>
      <div class="event-tool_result"><div class="event-row"><span class="event-chip">Result</span><button class="btn-diff">Result (511 chars)</button></div></div>
      <div class="event-tool_use"><div class="event-row"><span class="event-chip">Bash</span></div><div class="event-content"><p><strong>Bash</strong></p><div class="code-block"><pre>echo ok</pre></div></div></div>
      <div class="subagent-item"><div class="subagent-header"><span class="subagent-time">4s</span></div><div class="subagent-header"><span class="subagent-time">18s</span></div></div>
    </div>
  </div></div>`;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const findings = auditChatRedundancy(html);
  expect(findings).toEqual(auditChatRedundancy(doc));
  expect(findings.map((f) => f.rule)).toEqual([
    "result-label",
    "tool-summary",
    "subagent-duration",
  ]);
  expect(findings.every((f) => f.messageId === "msg-capture")).toBe(true);
  expect(auditChatRedundancy(doc.querySelector("p")!)).toEqual([]);
});
