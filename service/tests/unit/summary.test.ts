import { describe, it, expect } from "vitest";
import { summarizeEvent, summarizeMessages } from "../../src/workspace/summary";
import { StreamEvent } from "../../src/session/types";
import { Message } from "../../src/workspace/types";
import { userMessage } from "./helpers/history";

const ev = (kind: string, over: Partial<StreamEvent> = {}): StreamEvent =>
  ({ kind, content: "", ...over }) as StreamEvent;

const tool = (
  toolName: string,
  content: string,
  toolResult: string,
  extra: Partial<StreamEvent> = {},
) => summarizeEvent(ev("tool_use", { toolName, content, toolResult, ...extra }));

describe("summarizeEvent", () => {
  it("keeps legacy thinking with an absent body readable", () => {
    const legacy = JSON.parse('{"kind":"thinking","durationMs":5}') as StreamEvent;
    expect(summarizeEvent(legacy)).toEqual({ ...legacy, content: "", contentLength: 0 });
  });
  it("keeps only the first line of a tool call and records the sizes", () => {
    const s = tool("Bash", "**Bash**\n```bash\nnpm test\n```", "x".repeat(5000), {
      toolUseId: "t1",
      contentOffset: 12,
      toolResultIsMarkdown: true,
      durationMs: 1234,
      timeoutSeconds: 10,
    });
    expect(s).toEqual({
      kind: "tool_use",
      content: "**Bash**",
      toolName: "Bash",
      toolUseId: "t1",
      contentOffset: 12,
      toolResultIsMarkdown: true,
      durationMs: 1234,
      timeoutSeconds: 10,
      bodyLength: 29,
      resultLength: 5000,
    });
  });

  it("preserves update_steps checklist items across summary truncation from fenced JSON or toolInput", () => {
    const steps = [
      { status: "done" as const, title: "Inspect layout" },
      { status: "in_progress" as const, title: "Apply fix" },
      { status: "pending" as const, title: "Run checks" },
    ];
    const content = `**update_steps**\n\`\`\`json\n${JSON.stringify({ steps }, null, 2)}\n\`\`\``;
    const fromContent = tool("update_steps", content, "Completed", {
      toolUseId: "call_1",
      durationMs: 87,
    });
    expect(fromContent.content).toBe("**update_steps**");
    expect(fromContent.toolInput).toEqual({ tool: "update_steps", steps });
    expect(fromContent.bodyLength).toBe(content.length);

    const fromToolInput = summarizeEvent(
      ev("tool_use", {
        toolName: "update_steps",
        content: "**update_steps**",
        toolInput: { tool: "update_steps", steps },
      }),
    );
    expect(fromToolInput.toolInput).toEqual({ tool: "update_steps", steps });
  });

  it("distinguishes ViewImage placeholders from real four-character results", () => {
    const image = (result: string, file = "/tmp/one.png") =>
      tool("ViewImage", `**ViewImage** \`${file}\``, result);
    for (const toolResult of ["", "done"]) {
      expect(image(toolResult)).toMatchObject({ toolResult, resultLength: toolResult.length });
    }
    const real = image("real");
    expect(real.resultLength).toBe(4);
    expect(real).not.toHaveProperty("toolResult");
    const multiline = image("", "artifacts/one.png\nfinal.png");
    expect(multiline.content.endsWith("…")).toBe(true);
  });

  it("keeps what a panel call sent and got back, as a banner's text, and whether it failed", () => {
    const content = "**manage_session** `ws-9`\n\n> please rebase";
    const message = (content: string, result: string, extra?: Partial<StreamEvent>) =>
      tool("mcp__panel__manage_session", content, result, extra);
    expect(
      message(content, "No session ws-9 in this project", { toolResultIsError: true }),
    ).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__manage_session",
      content,
      bodyLength: content.length,
      toolResult: "No session ws-9 in this project",
      resultLength: 31,
      toolResultIsError: true,
    });
    const long = message("x".repeat(700), "y".repeat(900));
    expect([
      long.content.length,
      long.bodyLength,
      long.toolResult!.length,
      long.resultLength,
    ]).toEqual([600, 700, 600, 900]);
    // The panel's reads stay in the steps: their first line, as any tool.
    expect(
      tool("mcp__panel__read_session", "**read_session** `ws-1`\nmore", "y".repeat(900)),
    ).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__read_session",
      content: "**read_session** `ws-1`",
      bodyLength: "**read_session** `ws-1`\nmore".length,
      resultLength: 900,
    });
  });

  it("summarizes both pending structured and answered fenced ask_questions checklists", () => {
    const toolName = "mcp__panel__ask_questions";
    const heading = "**ask_questions**";
    const checks = {
      id: "checks",
      question: "Which checks should run?",
      options: [{ label: "Lint" }, { label: "Tests" }],
      multiSelect: true,
    };
    const token = { id: "token", question: "What is the token?", options: [], isSecret: true };
    const toolInput: StreamEvent["toolInput"] = {
      tool: "ask_questions",
      questions: [checks, token],
    };
    const pending = summarizeEvent(ev("tool_use", { toolName, content: heading, toolInput }));
    expect(pending.toolInput).toEqual(toolInput);
    expect(pending).not.toHaveProperty("toolResult");
    expect(pending).not.toHaveProperty("resultLength");

    const content = [
      heading,
      "```json",
      JSON.stringify({
        questions: [
          {
            ...checks,
            options: [
              { label: "Lint", description: "Check style" },
              { label: "Tests", description: "Check behavior" },
            ],
          },
          token,
        ],
      }),
      "```",
    ].join("\n");
    const toolResult = JSON.stringify({
      status: "answered",
      answers: [
        { id: "checks", selected: ["Lint", "Tests"] },
        { id: "token", selected: ["Prod"], other: "plain-secret-value" },
      ],
    });
    const redactedResult = JSON.stringify({
      status: "answered",
      answers: [
        { id: "checks", selected: ["Lint", "Tests"] },
        { id: "token", selected: [], other: "••••••••" },
      ],
    });

    const summarized = tool(toolName, content, toolResult);
    expect(summarized).toEqual({
      kind: "tool_use",
      toolName,
      toolInput,
      content: heading,
      bodyLength: content.length,
      toolResult: redactedResult,
      resultLength: toolResult.length,
    });
    expect(summarized.toolResult).not.toContain("plain-secret-value");
    expect(summarized.toolResult).not.toContain("Prod");

    // Unparseable result on a secret question is omitted from summary pages.
    const unparseableSecret = tool(toolName, content, "raw plain-secret-value");
    expect(unparseableSecret).not.toHaveProperty("toolResult");
    expect(unparseableSecret.resultLength).toBe("raw plain-secret-value".length);

    // Trimmed execution IDs and unmatched answers still redact when any secret question is present.
    const paddedContent = [
      heading,
      "```json",
      JSON.stringify({
        questions: [
          { id: " checks ", question: "Keep?", options: [{ label: "Yes" }] },
          { id: " token ", question: "Token?", options: [], isSecret: true },
        ],
      }),
      "```",
    ].join("\n");
    const paddedResult = JSON.stringify({
      status: "answered",
      answers: [
        { id: "checks", selected: ["Yes"] },
        { id: "token", selected: [], other: "trimmed-secret" },
        { id: "orphan", selected: [], other: "unmatched-secret" },
      ],
    });
    const paddedSummarized = tool(toolName, paddedContent, paddedResult);
    expect(paddedSummarized.toolResult).toBe(
      JSON.stringify({
        status: "answered",
        answers: [
          { id: "checks", selected: ["Yes"] },
          { id: "token", selected: [], other: "••••••••" },
          { id: "orphan", selected: [], other: "••••••••" },
        ],
      }),
    );
    expect(paddedSummarized.toolResult).not.toContain("trimmed-secret");
    expect(paddedSummarized.toolResult).not.toContain("unmatched-secret");
  });

  it("preserves cancelled and timed_out ask_questions results", () => {
    for (const status of ["cancelled", "timed_out"]) {
      const toolResult = JSON.stringify({ status, message: "No answer obtained." });
      expect(tool("mcp__panel__ask_questions", "**ask_questions**", toolResult)).toMatchObject({
        toolResult,
        resultLength: toolResult.length,
      });
    }
  });

  it("preserves ask_questions results up to 8192 characters and caps larger results", () => {
    const result = (lastAnswer: string) =>
      JSON.stringify({
        status: "answered",
        answers: Array.from({ length: 16 }, (_, i) => ({
          id: `q${i}`,
          selected: [],
          other: i === 15 ? lastAnswer : "x".repeat(450),
        })),
      });
    const remaining = 8192 - result("").length;
    const atLimit = result("x".repeat(remaining));
    const oversized = result("x".repeat(remaining + 1));
    expect(tool("mcp__panel__ask_questions", "**ask_questions**", atLimit)).toMatchObject({
      toolResult: atLimit,
      resultLength: 8192,
    });
    expect(tool("mcp__panel__ask_questions", "**ask_questions**", oversized)).toMatchObject({
      toolResult: oversized.slice(0, 599) + "…",
      resultLength: 8193,
    });
  });

  it("preserves schedule_message toolInput and caps create banners while keeping other actions as steps", () => {
    const runAt = Date.parse("2030-01-01T15:10:00.000Z");
    const createContent = "**schedule_message** Schedule message\n\n> Check the build";
    const jsonResult = JSON.stringify({ id: "s1", status: "scheduled", trigger: { runAt } });
    const created = tool("mcp__panel__schedule_message", createContent, jsonResult, {
      toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
    });
    expect(created).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__schedule_message",
      toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
      content: createContent,
      bodyLength: createContent.length,
      resultLength: jsonResult.length,
    });
    expect(created).not.toHaveProperty("toolResult");

    const failed = tool("mcp__panel__schedule_message", createContent, "Schedule time is in past", {
      toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
      toolResultIsError: true,
    });
    expect(failed).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__schedule_message",
      toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
      content: createContent,
      bodyLength: createContent.length,
      toolResult: "Schedule time is in past",
      resultLength: "Schedule time is in past".length,
      toolResultIsError: true,
    });

    const listed = tool(
      "mcp__panel__schedule_message",
      "**schedule_message** List scheduled messages\nextra",
      "[]",
      { toolInput: { tool: "schedule_message", scheduleAction: "list" } },
    );
    expect(listed).toEqual({
      kind: "tool_use",
      toolName: "mcp__panel__schedule_message",
      toolInput: { tool: "schedule_message", scheduleAction: "list" },
      content: "**schedule_message** List scheduled messages",
      bodyLength: "**schedule_message** List scheduled messages\nextra".length,
      resultLength: 2,
    });
  });

  it("marks a cut text by a length longer than it, even one character over the cap", () => {
    for (const n of [600, 601, 700]) {
      const text = "e".repeat(n);
      const banner = summarizeEvent(ev("error", { content: text }));
      const call = summarizeEvent(
        ev("tool_use", { toolName: "mcp__panel__finish_task", content: text, toolResult: text }),
      );
      const cut = n > 600;
      expect((banner.contentLength ?? n) > banner.content.length, `banner ${n}`).toBe(cut);
      expect(call.bodyLength! > call.content.length, `call ${n}`).toBe(cut);
      expect(call.resultLength! > call.toolResult!.length, `result ${n}`).toBe(cut);
    }
  });

  it("drops thinking/text/result bodies but keeps their length", () => {
    expect(summarizeEvent(ev("thinking", { content: "long thoughts" }))).toEqual({
      kind: "thinking",
      content: "",
      contentLength: 13,
    });
    expect(summarizeEvent(ev("tool_result", { content: "out", isMarkdown: true }))).toMatchObject({
      contentLength: 3,
      isMarkdown: true,
    });
  });

  it("keeps banners (they are the visible part) with a cap", () => {
    expect(summarizeEvent(ev("notice", { level: "warning", content: "watch out" }))).toEqual({
      kind: "notice",
      content: "watch out",
      level: "warning",
    });
    const cut = summarizeEvent(ev("error", { content: "e".repeat(700) }));
    expect([cut.content.length, cut.contentLength]).toEqual([600, 700]);
  });

  it("reduces subagents to their header and counts", () => {
    const s = summarizeEvent(
      ev("subagent_start", {
        contentOffset: 3,
        subagent: {
          taskId: "t",
          description: "search",
          model: "provider/resolved",
          effort: "high",
          ...{ thinking: "raw", worktree: true, currentTool: "private" },
          agentType: "Explore",
          status: "completed",
          prompt: "look everywhere",
          summary: "found it",
          usage: { totalTokens: 10, toolUses: 2, durationMs: 5 },
          durationMs: 6,
          events: [ev("tool_use"), ev("tool_result")],
        },
      }),
    );
    expect(s.subagent).toEqual({
      taskId: "t",
      description: "search",
      model: "provider/resolved",
      effort: "high",
      agentType: "Explore",
      status: "completed",
      usage: { totalTokens: 10, toolUses: 2, durationMs: 5 },
      durationMs: 6,
      eventCount: 2,
      summary: "found it",
    });
    expect(s.contentOffset).toBe(3);
  });
});

describe("summarizeMessages", () => {
  it("marks summarised messages and leaves event-less ones untouched", () => {
    const plain = userMessage("m", "hi", 0);
    expect(summarizeMessages([plain])[0]).toBe(plain);
    const rich: Message = { ...plain, kind: "agent", events: [ev("thinking", { content: "x" })] };
    const out = summarizeMessages([rich])[0];
    expect(out.detail).toBe("summary");
    expect(out.events![0].content).toBe("");
    expect(rich.events![0].content).toBe("x");
  });

  it("is idempotent on resident summary messages without clobbering original lengths", () => {
    const body = "**Bash**\n```bash\necho hi\n```";
    const rich: Message = {
      ...userMessage("m", "hi", 0),
      kind: "agent",
      events: [
        ev("tool_use", {
          toolName: "Bash",
          toolUseId: "t1",
          content: body,
          toolResult: "r".repeat(2500),
        }),
        ev("thinking", { content: "t".repeat(900) }),
        ev("error", { content: "e".repeat(750) }),
      ],
    };
    const once = summarizeMessages([rich])[0];
    const twice = summarizeMessages([once])[0];
    expect(twice).toEqual(once);
    expect(twice.events![0]).toMatchObject({ bodyLength: body.length, resultLength: 2500 });
    expect(twice.events![1]).toMatchObject({ contentLength: 900 });
    expect(twice.events![2]).toMatchObject({ contentLength: 750 });
  });
});
