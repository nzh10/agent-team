// Version 5 attributes every nested history entry to its child task, so
// deep-search hits from concurrent siblings cannot be confused.
import { describe, expect, it, onTestFinished } from "vitest";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";
import { HistoryDb } from "../../src/workspace/history-db";
import { entriesOf, HistoryIndex } from "../../src/workspace/history-index";
import { formatPiToolUse } from "../../src/session/pi-tool-format";
import type { StreamEvent } from "../../src/session/types";
import { childTrace, historyMessage as msg, setupHistory } from "./helpers/history";
import { testDirectory } from "./helpers/temp-directory";
import type { MessageStatus } from "../../src/session/types";

describe("history index version 5", () => {
  it("rebuilds an existing v4 index and restores its entries from history", () => {
    const base = testDirectory("agent-team-history-v4-");
    const source = new HistoryDb(path.join(base, "history.db"));
    onTestFinished(() => source.close());
    source.save("s", [msg("m", "version-five-source-marker")], "all");
    const indexFile = path.join(base, "history-index.db");
    {
      using v4 = new DatabaseSync(indexFile);
      v4.exec(`
      pragma journal_mode = wal;
      create table docs (session text, message text, hash text, primary key (session, message));
      create table entries (id integer primary key autoincrement, session text, message text,
        ts integer, kind text, role text, tool text, depth integer, lines integer, call integer,
        duration_ms integer, text text);
      create virtual table entries_fts using fts5
        (text, content = '', contentless_delete = 1, tokenize = 'trigram');
      insert into docs values ('stale', 'stale', 'stale');
      insert into entries (session, message, ts, kind, depth, lines, text)
        values ('stale', 'stale', 1, 'said', 0, 1, 'stale-v4-only-marker');
      insert into entries_fts (rowid, text) values (1, 'stale-v4-only-marker');
      pragma user_version = 4;
    `);
    }

    const index = new HistoryIndex(indexFile, source.file);
    onTestFinished(() => index.close());
    expect(index.sync(1000)).toBe(true);
    const hits = (word: string) =>
      index.search({ terms: [word], limit: 5 }).hits.map((hit) => hit.message);
    expect(hits("version-five-source-marker")).toEqual(["m"]);
    expect(hits("stale-v4-only-marker")).toEqual([]);

    using check = new DatabaseSync(indexFile, { readOnly: true });
    expect(check.prepare("pragma user_version").get()).toEqual({ user_version: 6 });
    expect(
      (check.prepare("pragma table_info(entries)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    ).toContain("subagent_task_id");
    expect(
      (
        check
          .prepare(
            "select name from sqlite_schema where name in ('said', 'said_fts') order by name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    ).toEqual(["said", "said_fts"]);
  });

  it("attributes text, thought, calls, outputs, errors, and nested subagents to their child", () => {
    const tool = (id: string, toolResult?: string): StreamEvent => ({
      kind: "tool_use",
      content: "**Bash** `pwd`",
      toolName: "bash",
      toolUseId: id,
      toolResult,
    });
    const events: StreamEvent[] = [
      { kind: "thinking", content: "top thought" },
      tool("top", "/tmp"),
      childTrace("outer", "outer child", [
        { kind: "text", content: "child text" },
        { kind: "thinking", content: "child thought" },
        tool("inline", "child inline output"),
        tool("late"),
        { kind: "tool_result", content: "child late output", toolUseId: "late" },
        { kind: "error", content: "child error" },
        childTrace("inner", "inner child", [{ kind: "text", content: "inner text" }]),
      ]),
      { kind: "error", content: "top error" },
    ];

    const entries = entriesOf(msg("m", "top text", 1, { events }));
    expect(entries.map((entry) => [entry.kind, entry.depth, entry.subagentTaskId])).toEqual([
      ["said", 0, null],
      ["thinking", 0, null],
      ["tool_call", 0, null],
      ["tool_output", 0, null],
      ["subagent", 0, "outer"],
      ["said", 1, "outer"],
      ["thinking", 1, "outer"],
      ["tool_call", 1, "outer"],
      ["tool_output", 1, "outer"],
      ["tool_call", 1, "outer"],
      ["tool_output", 1, "outer"],
      ["error", 1, "outer"],
      ["subagent", 1, "inner"],
      ["said", 2, "inner"],
      ["error", 0, null],
    ]);
  });

  it("indexes a child's summary as said text without duplicating a legacy trace answer", () => {
    const summary = "The final answer";
    for (const events of [[], [{ kind: "text", content: summary }]] as StreamEvent[][]) {
      const card = childTrace("child", "Child", events);
      card.subagent!.summary = summary;
      const answers = entriesOf(msg("m", "", 1, { events: [card] })).filter(
        (entry) => entry.kind === "said",
      );
      expect(answers).toEqual([
        {
          kind: "said",
          role: "subagent",
          tool: null,
          depth: 1,
          subagentTaskId: "child",
          text: summary,
        },
      ]);
    }
  });

  it("distinguishes sibling A from B for deep parameter and output markers", async () => {
    const { history, save } = setupHistory();
    const paramToken = "history-param-marker-q7v9";
    const outputToken = "history-output-marker-z4k8";
    const sibling = (id: string, note: string, toolResult: string) =>
      childTrace(id, id, [
        { kind: "text", content: `shared-child-search-marker from ${id}` },
        {
          kind: "tool_use",
          ...formatPiToolUse("read", { path: "/tmp/shared.ts", note }),
          toolUseId: id,
          toolResult,
        },
      ]);
    save("s", [
      msg("dual", "parent entry", 1, {
        events: [
          sibling("call-1:0", paramToken, outputToken),
          sibling("call-1:1", "other input", "other output"),
        ],
      }),
    ]);

    for (const [token, kind] of [
      [paramToken, "tool_call"],
      [outputToken, "tool_output"],
    ] as const) {
      const result = await history.search({ terms: [token], depth: "subagents", limit: 20 });
      expect(result.hits).toHaveLength(1);
      expect(result.hits[0]).toMatchObject({
        kind,
        depth: 1,
        subagentTaskId: "call-1:0",
      });
      const line = result.hits[0].lines.find((line) => line.text.includes(token));
      expect(line?.n).toBeGreaterThan(kind === "tool_call" ? 1 : 0);
      const readEntry = await history.read(result.hits[0].entry, 1, 100);
      expect(readEntry).toMatchObject({
        kind,
        depth: 1,
        subagentTaskId: "call-1:0",
      });
    }

    const filtered = await history.search({
      terms: ["shared-child-search-marker"],
      depth: "subagents",
      subagentTaskId: "call-1:0",
      limit: 20,
    });
    expect(filtered.hits).toHaveLength(1);
    expect(filtered.hits[0].lines[0].text).toContain("from call-1:0");
  });

  it("indexes terminal failures but still skips messages awaiting an outcome", async () => {
    const { history, save } = setupHistory();
    const pending: MessageStatus[] = ["streaming", "queued", "dispatching"];
    const statuses: MessageStatus[] = [...pending, "outcome_unknown", "error"];
    save(
      "s",
      statuses.map((status, i) =>
        msg(status, `terminal-status-marker ${status}`, i + 1, { status }),
      ),
    );

    const result = await history.search({ terms: ["terminal-status-marker"], limit: 20 });
    expect(result.hits.map((hit) => hit.message)).toEqual(["error", "outcome_unknown"]);
  });
});
