import type { AssistantMessage } from "@earendil-works/pi-ai";
import { it, expect } from "vitest";
import { leadToolset, type PanelApi } from "../../src/project/tools";
import type { Project } from "../../src/project/store";
import { extractPiToolResultText, formatPiToolUse } from "../../src/session/pi-tool-format";
import { formatPanelTool } from "../../src/session/types";
import { piFrames } from "../snap/pi-wire";

it("treats null as omitted only for known optional builtin arguments", () => {
  const formatted = formatPiToolUse("grep", { pattern: "a", path: null, extra: null });
  expect(formatted).toEqual(formatPiToolUse("grep", { pattern: "a", extra: null }));
  expect(formatted.content).toContain('"extra": null');
  expect(formatPiToolUse("read", { path: "fixture.ts", limit: 0 }).content).toBe(
    "**Read** `fixture.ts` · limit 0",
  );
});

it.each([
  ["openai-read", ""], // Explicit nulls, not omitted keys.
  ["gemini-read", " · offset 1 · limit 120"],
])("formats the actual %s call in one line", (name, suffix) => {
  const [response] = piFrames(`messages/${name}`);
  const { messages } = response.data as { messages: AssistantMessage[] };
  const [call] = messages[0].content;
  if (call.type !== "toolCall") throw Error("Missing recorded Read call");
  expect(formatPiToolUse(call.name, call.arguments)).toEqual({
    toolName: "read",
    toolSource: "builtin",
    content: `**Read** \`fixture.ts\`${suffix}`,
    toolInput: { tool: "Read", file_path: "fixture.ts" },
  });
});

it("shows multiple Edit replacements in order without inventing file line numbers", () => {
  const result = formatPiToolUse("edit", {
    path: "a.ts",
    edits: [{ oldText: "remove", newText: "" }, null, { oldText: "", newText: "insert" }],
  });
  expect(result.content).toBe(
    "**Edit** `a.ts` · 1 invalid replacement\n```diff\n- remove\n\n+ insert\n```",
  );
  expect(result.toolInput).toEqual({ tool: "Edit", file_path: "a.ts" });
});

it("normalizes legacy Edit keys while preserving unknown options", () => {
  const legacy = { file_path: "fixture.ts", old_string: "old", new_string: "new" };
  const result = formatPiToolUse("edit", { ...legacy, replaceAll: true });
  expect(result.toolInput).toEqual({ tool: "Edit", ...legacy });
  expect(result.content).toContain("**Edit** `fixture.ts`\n```diff\n- old\n+ new\n```");
  expect(result.content).toContain('"replaceAll": true');
});

it("omits an explicit null Bash timeout from the command and metadata", () => {
  const result = formatPiToolUse("bash", { command: "npm test", timeout: null });
  expect(result.content).toBe("**Bash**\n```bash\nnpm test\n```");
  expect(result.timeoutSeconds).toBeUndefined();
});

it("normalizes bridge-owned tools and appends arguments absent from the panel first line", () => {
  const result = formatPiToolUse(
    "start_session",
    { title: "Research", cwd: "/tmp/project", task: "Find decoders", priority: 2 },
    new Set(["start_session"]),
  );
  expect(result.toolName).toBe("mcp__panel__start_session");
  expect(result.toolSource).toBe("panel");
  expect(result.content.split("\n")[0]).toBe("**start_session** Research in `/tmp/project`");
  expect(result.content).toContain('"task": "Find decoders"');
  expect(result.content).toContain('"priority": 2');
});

it("formats schedule_message calls cleanly with structured toolInput and no raw JSON or timestamps", () => {
  const runAt = Date.parse("2030-01-01T15:10:00.000Z");
  const owned = new Set(["schedule_message"]);
  const created = formatPiToolUse(
    "schedule_message",
    { action: "create", text: "Check CI\nFix red tests", runAt },
    owned,
  );
  expect(created).toEqual({
    toolName: "mcp__panel__schedule_message",
    toolSource: "panel",
    content: "**schedule_message** Schedule message\n\n> Check CI\n> Fix red tests",
    toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
  });

  const createdForAgent = formatPiToolUse(
    "schedule_message",
    { action: "create", text: "Check CI\nFix red tests", runAt, agent: "  Laffey  " },
    owned,
  );
  expect(createdForAgent).toEqual({
    toolName: "mcp__panel__schedule_message",
    toolSource: "panel",
    content: "**schedule_message** Schedule message for Laffey\n\n> Check CI\n> Fix red tests",
    toolInput: { tool: "schedule_message", scheduleAction: "create", runAt },
  });

  const createdBlankAgent = formatPiToolUse(
    "schedule_message",
    { action: "create", text: "Check CI", runAt, agent: "   " },
    owned,
  );
  expect(createdBlankAgent.content).toBe("**schedule_message** Schedule message\n\n> Check CI");

  const createdMultilineAgent = formatPiToolUse(
    "schedule_message",
    { action: "create", text: "Check CI", runAt, agent: "Code\nReviewer" },
    owned,
  );
  expect(createdMultilineAgent.content).toBe(
    "**schedule_message** Schedule message for Code Reviewer\n\n> Check CI",
  );

  const listWithStrayAgent = formatPiToolUse(
    "schedule_message",
    { action: "list", agent: "Laffey" },
    owned,
  );
  expect(listWithStrayAgent.content).toBe("**schedule_message** List scheduled messages");

  const cases = [
    [{ action: "list" }, "**schedule_message** List scheduled messages", "list"],
    [
      { action: "cancel", id: "550e8400-e29b-41d4-a716-446655440000" },
      "**schedule_message** Cancel scheduled message",
      "cancel",
    ],
    [
      { action: "send_now", id: "550e8400-e29b-41d4-a716-446655440000" },
      "**schedule_message** Send scheduled message now",
      "send_now",
    ],
    [
      { action: "dismiss", id: "550e8400-e29b-41d4-a716-446655440000" },
      "**schedule_message** Dismiss scheduled message",
      "dismiss",
    ],
  ] as const;
  for (const [args, content, scheduleAction] of cases) {
    const out = formatPiToolUse("schedule_message", args, owned);
    expect(out).toEqual({
      toolName: "mcp__panel__schedule_message",
      toolSource: "panel",
      content,
      toolInput: { tool: "schedule_message", scheduleAction },
    });
  }
});

it("omits only panel null placeholders from the displayed arguments", () => {
  const { tools } = leadToolset(
    {} as PanelApi,
    { id: "p", name: "P", root: "/r" } as Project,
    "n",
    [],
  );
  const owned = new Set(tools.map((t) => t.name));
  const show = (name: string, args: Record<string, unknown>) =>
    formatPiToolUse(name, args, owned, tools);
  const issue = { group: "", tags: [] };
  expect(show("write_issues", { issues: [{ ...issue, module: null }] })).toEqual(
    show("write_issues", { issues: [issue] }),
  );
  expect(formatPanelTool("read_note", { slug: null })).toBe("**read_note**");
  expect(show("read_note", { slug: null, extra: null }).content).toContain('"extra": null');
});

it("extracts text and image placeholders from tool results", () => {
  expect(
    extractPiToolResultText([
      { type: "text", text: "first" },
      { type: "image", data: "not-inline" },
      { type: "text", text: "last" },
    ]),
  ).toBe("first\n[image]\nlast");
});
