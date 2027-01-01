import { parsePaletteQuery, parseQueryClauses } from "../../../shared/search-query";
import { describe, expect, it, onTestFinished } from "vitest";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { noteHits, repoHitsPage, sidebarHits } from "../../src/server/palette-search";
import { DatabaseSync } from "node:sqlite";
import { ProjectStore } from "../../src/project/store";
import { HistoryDb } from "../../src/workspace/history-db";
import { HistoryIndex, type SearchQuery } from "../../src/workspace/history-index";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { childTrace, historyMessage as msg, setupHistory, userMessage } from "./helpers/history";
import { savedAgent, seededLeadTool, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

describe("Search Index", () => {
  it("returns scoped note, file and source destinations from a real checkout", async () => {
    const base = testDirectory("agent-team-palette-scope-");
    writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
    const root = path.join(base, "core");
    const otherRoot = path.join(base, "other");
    mkdirSync(root, { recursive: true });
    mkdirSync(otherRoot, { recursive: true });
    const store = new ProjectStore(base);
    const core = store.create("Core Library", root);
    core.lead = { workspaceId: "ws-core", hostId: "local" };
    store.save(core);
    const other = store.create("Other", otherRoot);
    other.lead = { workspaceId: "ws-other", hostId: "local" };
    store.save(other);
    const now = Date.now();
    saveWorkspace(base, {
      id: "ws-core",
      name: "Core Library",
      project: "core",
      hostId: "local",
      cwd: root,
      agents: [savedAgent("a-core", "Lead", root)],
      createdAt: now,
      archivedAt: null,
      projectLink: { projectId: core.id, role: "lead" },
      messages: [],
    });
    saveWorkspace(base, {
      id: "ws-other",
      name: "Other",
      project: "other",
      hostId: "local",
      cwd: otherRoot,
      agents: [savedAgent("a-other", "Lead", otherRoot)],
      createdAt: now,
      archivedAt: null,
      projectLink: { projectId: other.id, role: "lead" },
      messages: [],
    });
    saveIndex(base, ["ws-core", "ws-other"]);
    closeHistory(base);
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(path.join(root, "modules.txt"), "@types/node\nmodules\n");
    execFileSync("git", ["add", "modules.txt"], { cwd: root });

    await using running = await startSeededServer(base);
    const manager = running.server["projects"];
    const callCore = seededLeadTool(running.server, "ws-core");
    const callOther = seededLeadTool(running.server, "ws-other");
    await callCore("write_objective", {
      objective_id: "core/modules",
      title: "Modules",
      goal: "C++20",
    });
    await callCore("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["implement"],
    });
    await callOther("write_note", { slug: "other", content: "modules" });
    await callCore("write_note", { slug: "design", content: "modules" });

    const scope = (term: string) => parsePaletteQuery(term, manager.listMetadata());
    const { signal } = new AbortController();
    const files = async (term: string) => (await repoHitsPage(scope(term), signal)).hits;
    // A matching objective is already visible locally. Only the scoped note comes over the wire.
    const notePage = await noteHits(manager, scope('@"Core Library" modules'), signal);
    expect(notePage).toMatchObject({
      hits: [{ kind: "note", targetId: "design", workspaceId: "ws-core" }],
      more: false,
    });
    // Explicit Files search returns repo file + code destinations.
    const repoResults = await files('@"Core Library" modules');
    expect(repoResults.map((h) => h.workspaceId)).toEqual(Array(2).fill("ws-core"));
    expect(repoResults).toMatchObject([
      { kind: "file", path: "modules.txt" },
      { kind: "code", path: "modules.txt", line: 2 },
    ]);
    expect(await files('@"Core Library" modules.txt:7')).toMatchObject([
      { path: "modules.txt", line: 7 },
    ]);
    expect(await files("@types/node")).toMatchObject([
      { kind: "code", path: "modules.txt", line: 1 },
    ]);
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

  it("skips full-table elsewhere scan for short terms and emits a hint in search_history", async () => {
    const base = testDirectory("agent-team-short-hint-");
    writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
    const root = path.join(base, "repo");
    const wt = path.join(root, "wt");
    mkdirSync(wt, { recursive: true });
    const store = new ProjectStore(base);
    const project = store.create("alpha", root);
    project.lead = { workspaceId: "ws-lead", hostId: "local" };
    store.save(project);
    const now = Date.now();
    saveWorkspace(base, {
      id: "ws-lead",
      name: "alpha",
      project: "repo",
      hostId: "local",
      cwd: root,
      agents: [savedAgent("a-lead", "Lead", root)],
      createdAt: now,
      archivedAt: null,
      projectLink: { projectId: project.id, role: "lead" },
      messages: [],
    });
    saveWorkspace(base, {
      id: "ws-w1",
      name: "w",
      project: "repo",
      hostId: "local",
      cwd: wt,
      agents: [savedAgent("a-w1", "Worker", wt)],
      createdAt: now,
      archivedAt: null,
      projectLink: { projectId: project.id, role: "worker" },
      messages: [
        userMessage("u1", "hello world", now),
        msg("m1", "", now + 1, {
          agentId: "a-w1",
          events: [
            {
              kind: "tool_use",
              content: "**Bash** `echo`",
              toolName: "Bash",
              toolUseId: "t1",
              toolResult: "饕餮 only-in-tool-output",
            },
          ],
        }),
      ],
    });
    saveIndex(base, ["ws-lead", "ws-w1"]);
    closeHistory(base);

    await using running = await startSeededServer(base);
    const call = seededLeadTool(running.server, "ws-lead");

    // < 3-char zero-hit query skips scanning tool_output and explains why.
    const shortOut = await call("search_history", { query: "饕餮" });
    expect(shortOut).toContain("(nothing matches in said)");
    expect(shortOut).toContain(
      "(other kinds were not scanned without a 3+ char search term: retry with in)",
    );

    // Explicit `in: ["tool_output"]` still finds the short CJK term directly.
    const directOut = await call("search_history", {
      query: "饕餮",
      in: ["tool_output"],
    });
    expect(directOut).toContain("饕餮 only-in-tool-output");

    // >= 3-char zero-hit query still reports exact elsewhere counts.
    const longOut = await call("search_history", { query: "only-in-tool-output" });
    expect(longOut).toContain("1 tool_output entries: ask with in");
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

    // Non-alnum edges ("pi-sessions", quoted "-Wall", or lone "-Wall") match as Tier 0,
    // while unquoted "-Wall" after a positive term acts as Google exclude.
    const dashRes = await sidebarHits(history, 'pi-sessions "-Wall"', sessions, 10);
    expect(dashRes.map((h) => h.messageId)).toEqual(["m-dash"]);
    const loneDashRes = await sidebarHits(history, "-Wall", sessions, 10);
    expect(loneDashRes.map((h) => h.messageId)).toEqual(["m-dash"]);
    const excludeDashRes = await sidebarHits(history, "pi-sessions -Wall", sessions, 10);
    expect(excludeDashRes).toEqual([]);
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
    // A standalone CJK word remains a tier 0 match.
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
