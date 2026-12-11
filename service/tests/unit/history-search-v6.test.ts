import { describe, expect, it, onTestFinished } from "vitest";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HistoryDb } from "../../src/workspace/history-db";
import {
  HistoryIndex,
  parseQueryClauses,
  type SearchQuery,
} from "../../src/workspace/history-index";
import { sidebarHits } from "../../src/workspace/history-service";
import { historyIndexFile, historyOf } from "../../src/workspace/state";
import { childTrace, historyMessage as msg, setupHistory } from "./helpers/history";
import { setupProjects } from "./projectHarness";
import { testDirectory } from "./helpers/temp-directory";

describe("Search Index v6", () => {
  it("rebuilds v5 to v6 with dedicated said/said_fts parity and intact entries/entries_fts", () => {
    const base = testDirectory("agent-team-history-v6-");
    const source = new HistoryDb(path.join(base, "history.db"));
    onTestFinished(() => source.close());
    source.save(
      "s1",
      [
        msg("m1", "MIT公理设计方案", 100, {
          events: [
            {
              kind: "tool_use",
              content: "**Bash** `ls`",
              toolName: "Bash",
              toolResult: "MIT output",
            },
            childTrace("sa1", "child desc", [{ kind: "text", content: "subagent said text" }], {
              status: "completed",
            }),
          ],
        }),
      ],
      "all",
    );
    const indexFile = path.join(base, "history-index.db");
    {
      using v5 = new DatabaseSync(indexFile);
      v5.exec(`
        pragma journal_mode = wal;
        create table docs (session text, message text, hash text, primary key (session, message));
        create table entries (id integer primary key autoincrement, session text, message text,
          ts integer, kind text, role text, tool text, depth integer, subagent_task_id text,
          lines integer, call integer, duration_ms integer, text text);
        create virtual table entries_fts using fts5
          (text, content = '', contentless_delete = 1, tokenize = 'trigram');
        insert into docs values ('stale', 'stale', 'stale');
        insert into entries (session, message, ts, kind, depth, lines, text)
          values ('stale', 'stale', 1, 'said', 0, 1, 'stale-v5-marker');
        insert into entries_fts (rowid, text) values (1, 'stale-v5-marker');
        pragma user_version = 5;
      `);
    }

    const index = new HistoryIndex(indexFile, source.file);
    onTestFinished(() => index.close());
    expect(index.sync(2000)).toBe(true);

    using db = new DatabaseSync(indexFile, { readOnly: true });
    expect(db.prepare("pragma user_version").get()).toEqual({ user_version: 6 });
    const entrySaid = db
      .prepare(
        "select id, session, message, ts, role, depth, subagent_task_id, lines, text from entries where kind = 'said' order by id",
      )
      .all();
    const saidRows = db
      .prepare(
        "select id, session, message, ts, role, depth, subagent_task_id, lines, text from said order by id",
      )
      .all();
    expect(saidRows).toEqual(entrySaid);
    expect(saidRows).toHaveLength(2); // main said + subagent said
    const ftsMatch = db
      .prepare("select rowid from said_fts where said_fts match '\"subagent\"'")
      .all();
    expect(ftsMatch).toHaveLength(1);
    const entriesFtsMatch = db
      .prepare("select rowid from entries_fts where entries_fts match '\"MIT\"'")
      .all();
    expect(entriesFtsMatch.length).toBeGreaterThanOrEqual(2);
    expect(index.search({ terms: ["stale-v5-marker"], limit: 5 }).hits).toEqual([]);
  });

  it("stops write amplification while async subagents are running, then indexes full trace on completion", () => {
    const base = testDirectory("agent-team-subagent-churn-");
    const source = new HistoryDb(path.join(base, "history.db"));
    onTestFinished(() => source.close());
    const index = new HistoryIndex(path.join(base, "history-index.db"), source.file);
    onTestFinished(() => index.close());

    const buildMsg = (status: "running" | "queued" | "completed", steps: number) =>
      msg("m-async", "Parent final reply about MIT", 1000, {
        status: "done",
        events: [
          childTrace(
            "t1",
            "async worker",
            Array.from({ length: steps }, (_, i) => ({
              kind: "tool_use" as const,
              content: `**Bash** \`step ${i}\``,
              toolName: "Bash",
              toolResult: `step-output-${i}`,
            })),
            { status, ...(status === "completed" && { summary: "final-subagent-answer" }) },
          ),
        ],
      });

    // Initial index of done message while subagent is running: parent reply becomes searchable once.
    source.save("s1", [buildMsg("running", 1)], "all");
    index.markDirty("s1");
    expect(index.sync(2000)).toBe(true);
    expect(
      index.search({ terms: ["Parent"], kinds: ["said"], depth: "main", limit: 5 }).hits,
    ).toHaveLength(1);

    const db = (index as unknown as { db: DatabaseSync }).db;
    const maxIdBefore = (db.prepare("select max(id) as m from entries").get() as { m: number }).m;
    expect(maxIdBefore).toBeGreaterThan(0);

    // 10 repeated progress saves while subagent is running/queued must not churn entries or rowids.
    for (let step = 2; step <= 11; step++) {
      const status = step === 6 ? "queued" : "running";
      source.save("s1", [buildMsg(status, step)], "all");
      index.markDirty("s1");
      expect(index.sync(2000)).toBe(true);
    }
    const maxIdDuring = (db.prepare("select max(id) as m from entries").get() as { m: number }).m;
    expect(maxIdDuring).toBe(maxIdBefore);
    expect(index.pending).toBe(0);

    // Once subagent settles to completed, the full trace is indexed once cleanly.
    source.save("s1", [buildMsg("completed", 12)], "all");
    index.markDirty("s1");
    expect(index.sync(2000)).toBe(true);
    expect(
      index.search({ terms: ["final-subagent-answer"], kinds: ["said"], limit: 5 }).hits,
    ).toHaveLength(1);
    expect(
      index.search({ terms: ["step-output-11"], kinds: ["tool_output"], limit: 5 }).hits,
    ).toHaveLength(1);
  });

  it("syncs dirty sessions incrementally and orders cold rebuild newest-first", () => {
    const base = testDirectory("agent-team-incremental-");
    const source = new HistoryDb(path.join(base, "history.db"));
    onTestFinished(() => source.close());
    source.save("s-old", [msg("m-old", "chronology-marker oldest", 100)], "all");
    source.save("s-mid", [msg("m-mid", "chronology-marker middle", 200)], "all");
    source.save("s-new", [msg("m-new", "chronology-marker newest", 300)], "all");

    const index = new HistoryIndex(path.join(base, "history-index.db"), source.file);
    onTestFinished(() => index.close());
    // Cold open syncs all messages newest-first so m-new gets the lowest rowid.
    expect(index.sync(2000)).toBe(true);
    const db = (index as unknown as { db: DatabaseSync }).db;
    const order = (
      db.prepare("select message from said order by id asc").all() as Array<{ message: string }>
    ).map((r) => r.message);
    expect(order).toEqual(["m-new", "m-mid", "m-old"]);

    // Incremental update scoped to s-mid updates s-mid without touching s-old or s-new.
    source.save("s-mid", [msg("m-mid", "chronology-marker middle edited", 200)], "all");
    index.markDirty("s-mid");
    expect(index.sync(2000)).toBe(true);
    expect(
      index.search({ terms: ["edited"], kinds: ["said"], limit: 5 }).hits.map((h) => h.message),
    ).toEqual(["m-mid"]);

    // Full session removal via markDirty(sessionId) clears both entries and said.
    source.delete("s-mid");
    index.markDirty("s-mid");
    expect(index.sync(2000)).toBe(true);
    expect(index.search({ terms: ["middle"], kinds: ["said"], limit: 5 }).hits).toEqual([]);
    expect(db.prepare("select count(*) as n from said where session = 's-mid'").get()).toEqual({
      n: 0,
    });
  });

  it("skips full-table elsewhere scan for short terms and emits a hint in search_history", async () => {
    const { create, call, saveAll, workers, session } = setupProjects();
    const { lead } = create("alpha");
    await call(lead, "start_session", { title: "w", cwd: "wt", task: "hello world" });
    const [w] = workers();
    session(w).emit("event", {
      kind: "tool_use",
      content: "**Bash** `echo`",
      toolName: "Bash",
      toolUseId: "t1",
      toolResult: "饕餮 only-in-tool-output",
    });
    session(w).isRunning = false;
    session(w).emit("event", { kind: "result", content: "" });
    saveAll();

    // < 3-char zero-hit query skips scanning tool_output and explains why.
    const shortOut = await call(lead, "search_history", { query: "饕餮" });
    expect(shortOut).toContain("(nothing matches in said)");
    expect(shortOut).toContain(
      "(other kinds were not scanned without a 3+ char search term: retry with in)",
    );

    // Explicit `in: ["tool_output"]` still finds the short CJK term directly.
    const directOut = await call(lead, "search_history", {
      query: "饕餮",
      in: ["tool_output"],
    });
    expect(directOut).toContain("饕餮 only-in-tool-output");

    // >= 3-char zero-hit query still reports exact elsewhere counts.
    const longOut = await call(lead, "search_history", { query: "only-in-tool-output" });
    expect(longOut).toContain("1 tool_output entries: ask with in");
  });

  it("preserves lossless Unicode case-folding while avoiding fold() UDF on CJK and plain ASCII", async () => {
    const { history, save, base } = setupHistory();
    save("w", [
      msg("m-cjk", "MIT公理设计 2026", 1),
      msg("m-kelvin", "temperature K and aK", 2),
      msg("m-dotted", "bİ and İn", 3),
      msg("m-both", "Kİ combo", 4),
      msg("m-de", "Überprüfung der Straße", 5),
    ]);
    const find = async (term: string) =>
      (await history.search({ terms: [term], kinds: ["said"], limit: 10 })).hits.map(
        (h) => h.message,
      );

    expect(await find("公理")).toEqual(["m-cjk"]);
    expect(await find("2026")).toEqual(["m-cjk"]);
    expect(await find("k")).toEqual(["m-both", "m-kelvin"]);
    expect(await find("ak")).toEqual(["m-kelvin"]);
    expect(await find("bi")).toEqual(["m-dotted"]);
    expect(await find("in")).toEqual([]); // 'İn'.toLowerCase() === 'i\u0307n' does not contain 'in'
    expect(await find("ki")).toEqual(["m-both"]);
    expect(await find("\u0307")).toEqual(["m-both", "m-dotted"]);
    expect(await find("üb")).toEqual(["m-de"]);

    // Verify fold() UDF is never invoked for CJK or non-k/i ASCII queries.
    const idx = new HistoryIndex(historyIndexFile(base), historyOf(base).file);
    onTestFinished(() => idx.close());
    const rawDb = (idx as unknown as { db: DatabaseSync }).db;
    let foldCalls = 0;
    rawDb.function("fold", { deterministic: true }, (v) => {
      foldCalls++;
      return v == null ? null : String(v).toLowerCase();
    });
    expect(idx.search({ terms: ["公理"], kinds: ["said"], limit: 10 }).hits).toHaveLength(1);
    expect(idx.search({ terms: ["ab"], kinds: ["said"], limit: 10 }).hits).toEqual([]);
    expect(foldCalls).toBe(0);
  });

  it("ranks human sidebar search by Smart-Case word boundaries, fixes searchNamed & snippets", async () => {
    const { history, save } = setupHistory();
    const sessions = [
      { id: "s-title", name: "fix commit bug" },
      { id: "s-mit", name: "MIT-notes" },
      { id: "s-other", name: "general" },
    ];
    save("s-title", [
      msg("m-commit", "git commit and uncommitted changes", 900),
      msg("m-limit", "retiredSessionsLimit and permits and Omit and emitted", 800),
      msg(
        "m-mixed",
        "Line 1: ran git commit yesterday.\nLine 2: other.\nLine 3: 讨论 MIT 公理设计方案。",
        100,
      ),
    ]);
    save("s-mit", [
      msg("m-cjk-edge", "MIT公理设计", 200),
      msg("m-underscore", "see MIT_LICENSE for details", 150),
      msg("m-lower", "under the mit license", 500),
      msg("m-same-line", "earlier git commit and much later MIT 协议条款", 120),
    ]);
    save("s-other", [
      msg("m-parens", "（MIT 协议）", 180),
      msg("m-sidebar-cap", "Open Sidebar.tsx now", 100),
      msg("m-sidebar-sub", "custom mysidebarhelper utility", 900),
      msg("m-dash", "check pi-sessions and g++ -Wall flags", 300),
    ]);

    // Uppercase "MIT": Tier 0 (exact boundary) > Tier 1 (ci boundary) > Tier 2 (substring).
    const mitHits = await sidebarHits(history, "MIT", sessions, 20);
    expect(mitHits.map((h) => h.messageId)).toEqual([
      "m-cjk-edge", // Tier 0, ts 200
      "m-parens", // Tier 0, ts 180
      "m-underscore", // Tier 0, ts 150
      "m-same-line", // Tier 0, ts 120
      "m-mixed", // Tier 0, ts 100
      "m-lower", // Tier 1, ts 500
      "m-commit", // Tier 2, ts 900
      "m-limit", // Tier 2, ts 800
    ]);

    // Snippet picks best-tier line (Line 3) over earlier substring line (Line 1).
    const mixedHit = mitHits.find((h) => h.messageId === "m-mixed")!;
    expect(mixedHit.snippet).toContain("MIT 公理设计");
    expect(mixedHit.snippet).not.toContain("git commit");

    // Same-line snippet centers on Tier 0 "MIT" rather than earlier Tier 2 "commit".
    const sameLineHit = mitHits.find((h) => h.messageId === "m-same-line")!;
    expect(sameLineHit.snippet).toContain("MIT 协议条款");

    // Title "fix commit bug" must NOT strip "MIT" in multi-term query "MIT 公理".
    save("s-title", [
      msg("m-only-gongli", "只是公理讨论", 999),
      msg("m-commit-gongli", "git commit 公理", 950),
      msg("m-mit-gongli", "MIT 公理", 100),
    ]);
    const multiHits = await sidebarHits(history, "MIT 公理", sessions, 20);
    expect(multiHits.map((h) => h.messageId)).not.toContain("m-only-gongli");
    expect(multiHits[0].messageId).toBe("m-cjk-edge"); // s-mit stripped "MIT" at boundary, matched "公理" Tier 0, ts 200
    expect(multiHits[1].messageId).toBe("m-mit-gongli"); // Tier 0, ts 100
    expect(multiHits.at(-1)?.messageId).toBe("m-commit-gongli"); // Tier 2, ts 950

    // Lowercase "sidebar": does NOT demote "Sidebar.tsx" (Tier 0 > substring Tier 2).
    const sidebarRes = await sidebarHits(history, "sidebar", sessions, 10);
    expect(sidebarRes.map((h) => h.messageId)).toEqual(["m-sidebar-cap", "m-sidebar-sub"]);

    // Non-alnum edges ("pi-sessions", "-Wall") match as Tier 0.
    const dashRes = await sidebarHits(history, "pi-sessions -Wall", sessions, 10);
    expect(dashRes.map((h) => h.messageId)).toEqual(["m-dash"]);
  });

  it("keeps model search_history strictly newest-first and supports safe uppercase OR", async () => {
    expect(parseQueryClauses("A B OR C D")).toEqual([
      ["A", "B"],
      ["C", "D"],
    ]);
    expect(parseQueryClauses('"a OR b"')).toEqual([["a OR b"]]);
    expect(parseQueryClauses('"OR"')).toEqual([["OR"]]);
    expect(parseQueryClauses("a or b")).toEqual([["a", "or", "b"]]);
    expect(parseQueryClauses("OR")).toEqual([["OR"]]);
    expect(parseQueryClauses("OR foo")).toEqual([["OR", "foo"]]);
    expect(parseQueryClauses("foo OR")).toEqual([["foo", "OR"]]);
    expect(parseQueryClauses("foo OR OR")).toEqual([["foo", "OR", "OR"]]);
    expect(parseQueryClauses('foo OR "OR"')).toEqual([["foo"], ["OR"]]);

    const { create, call, saveAll, workers, session } = setupProjects();
    const { lead } = create("proj");
    await call(lead, "start_session", { title: "w", cwd: "wt", task: "seed" });
    const [w] = workers();
    w.setMessages([
      msg("m1", "MIT exact older", 100),
      msg("m2", "git commit newer", 200),
      msg("m3", "纯公理设计", 300),
      msg("m4", "alpha and y only", 400),
      msg("m5", "alpha and x match", 500),
      msg("m6", "gamma and y match", 600),
      msg("m7", "cur-events alert", 700),
      msg("m8", "n9e monitor", 800),
      msg("m9", "literal OR token here", 900),
      msg("m10", "lowercase or token here", 1000),
    ]);
    saveAll();

    // Model search_history MUST stay strictly ts DESC (m2 before m1 despite "commit" vs "MIT").
    const mitModel = await call(lead, "search_history", { query: "MIT" });
    const m2Pos = mitModel.indexOf("message m2");
    const m1Pos = mitModel.indexOf("message m1");
    expect(m2Pos).toBeGreaterThan(-1);
    expect(m1Pos).toBeGreaterThan(m2Pos);

    // Mixed < 3-char OR branch ("MIT OR 公理") must NOT drop "公理"-only hit m3.
    const shortOr = await call(lead, "search_history", { query: "MIT OR 公理" });
    expect(shortOr).toContain("message m3");
    expect(shortOr).toContain("message m2");
    expect(shortOr).toContain("message m1");

    // Multi-term OR with short terms ("alpha x OR gamma y") must NOT cross-match m4 ("alpha and y").
    const dnfOr = await call(lead, "search_history", { query: "alpha x OR gamma y" });
    expect(dnfOr).toContain("message m6");
    expect(dnfOr).toContain("message m5");
    expect(dnfOr).not.toContain("message m4");

    // All >= 3-char OR uses FTS5 OR cleanly.
    const ftsOr = await call(lead, "search_history", {
      query: "cur-events OR his-events OR n9e",
    });
    expect(ftsOr).toContain("message m8");
    expect(ftsOr).toContain("message m7");
    expect(ftsOr).not.toContain("message m6");

    // Quoted "OR", standalone OR, and lowercase or remain literal terms.
    expect(await call(lead, "search_history", { query: '"OR"' })).toContain("message m9");
    expect(await call(lead, "search_history", { query: "OR" })).toContain("message m9");
    expect(await call(lead, "search_history", { query: "lowercase or" })).toContain("message m10");

    // Keep unused session import satisfied.
    expect(session(w)).toBeTruthy();
  });

  it("supports paginated relevance ranking cleanly in searchNamed", async () => {
    const { history, save } = setupHistory();
    const sessions = [
      { id: "s1", name: "alpha" },
      { id: "s2", name: "beta" },
    ];
    save("s1", [msg("a-sub", "commit one", 500), msg("a-exact", "MIT one", 100)]);
    save("s2", [msg("b-ci", "mit two", 400), msg("b-exact", "MIT two", 200)]);
    const q: Omit<SearchQuery, "sessions" | "limit" | "offset"> = {
      terms: ["MIT"],
      kinds: ["said"],
      depth: "main",
      rank: "relevance",
    };
    const all = await history.searchNamed({ ...q, limit: 10 }, sessions);
    const ids = all.hits.map((h) => h.message);
    expect(ids).toEqual(["b-exact", "a-exact", "b-ci", "a-sub"]);
    const paged: string[] = [];
    for (let offset = 0; offset < ids.length; offset += 2) {
      const page = await history.searchNamed({ ...q, limit: 2, offset }, sessions);
      paged.push(...page.hits.map((h) => h.message));
      expect(page.more).toBe(offset + 2 < ids.length);
    }
    expect(paged).toEqual(ids);
  });

  it("preserves Unicode FTS parity across OR branches, winning-branch snippets, folded offsets, and bounded ranking", async () => {
    const { history, save } = setupHistory();
    const sessions = [
      { id: "s1", name: "Ktopic" },
      { id: "s2", name: "other" },
    ];
    save("s1", [
      msg("m-sigma", "ςςς x", 100),
      msg("m-alpha-beta", `alpha${" ".repeat(100)}beta`, 200),
      msg("m-kelvin-edge", "Ktopic note", 300),
      msg("m-kelvin-sub", "xtopic note", 900),
      msg("m-dotted-clip", `${"İ".repeat(260)} mit target`, 400),
    ]);
    save("s2", [
      msg("m-gongli", "公理", 500),
      msg("m-t0-1", "MIT one", 601),
      msg("m-t0-2", "MIT two", 602),
      msg("m-t0-3", "MIT three", 603),
      msg("m-t2-newest", "commit newest", 999),
    ]);

    // P1 #1: Adding an OR branch never drops Greek sigma FTS hits.
    const findModel = async (query: string) => {
      const clauses = parseQueryClauses(query);
      const res = await history.search({
        terms: clauses.length === 1 ? clauses[0] : [],
        ...(clauses.length > 1 && { clauses }),
        kinds: ["said"],
        limit: 10,
      });
      return res.hits.map((h) => h.message);
    };
    expect(await findModel("σσσ x")).toEqual(["m-sigma"]);
    expect(await findModel("σσσ x OR alpha y")).toEqual(["m-sigma"]);
    expect(await findModel("σσσ OR 公理")).toEqual(["m-gongli", "m-sigma"]);

    // P1 #2: Sidebar snippet for OR centers on the branch that actually matched ("beta"), not "alpha".
    const orHits = await sidebarHits(history, "alpha x OR beta", sessions, 10);
    expect(orHits.map((h) => h.messageId)).toEqual(["m-alpha-beta"]);
    expect(orHits[0].snippet).toContain("beta");

    // P2 #4: Non-ASCII Kelvin 'K' is not an ASCII alnum neighbor (Tier 0 + title stripping),
    // and length-expanding 'İ' prefix maps offsets back to original string for clipping.
    const topicHits = await sidebarHits(
      history,
      "topic",
      [
        { id: "s2", name: "other" },
        { id: "s1", name: "general" },
      ],
      10,
    );
    expect(topicHits.map((h) => h.messageId)).toEqual(["m-kelvin-edge", "m-kelvin-sub"]);
    const strippedByKelvinTitle = await sidebarHits(history, "topic note", sessions, 10);
    expect(strippedByKelvinTitle.map((h) => h.messageId)).toContain("m-kelvin-edge");
    const dottedHits = await sidebarHits(history, "MIT", sessions, 10);
    const dotted = dottedHits.find((h) => h.messageId === "m-dotted-clip")!;
    expect(dotted.snippet).toContain("mit target");

    // P2 #5: Bounded Tier 0 early-exit returns exact top limit + more flag without sorting all rows.
    const bounded = await history.search({
      terms: ["MIT"],
      kinds: ["said"],
      depth: "main",
      rank: "relevance",
      limit: 2,
      offset: 0,
    });
    expect(bounded.hits.map((h) => h.message)).toEqual(["m-t0-3", "m-t0-2"]);
    expect(bounded.more).toBe(true);
    // Pure CJK ranked search retains SQL LIMIT path while assigning tier 0.
    const cjkRanked = await history.search({
      terms: ["公理"],
      kinds: ["said"],
      depth: "main",
      rank: "relevance",
      limit: 5,
    });
    expect(cjkRanked.hits.map((h) => [h.message, h.tier])).toEqual([["m-gongli", 0]]);
  });
});
