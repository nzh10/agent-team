import { describe, it, expect } from "vitest";
import { historyMessage as msg, setupHistory as setup } from "./helpers/history";
import { sidebarHits, sidebarHitsPage } from "../../src/server/palette-search";
import { HistoryService } from "../../src/workspace/history-service";
import type { SearchQuery } from "../../src/workspace/history-index";

describe("what a word or a pattern matches", () => {
  const find = async (history: HistoryService, q: Omit<SearchQuery, "limit">) =>
    (await history.search({ limit: 20, ...q })).hits.map((h) => h.message);

  function withText() {
    const s = setup();
    s.save("w", [
      msg("upper", "Ab cd\nTemplateResolver failed", 1),
      msg("lower", "ab cd\ntemplateresolver ok", 2),
      msg("quote", 'she said "hi" to std::vector<int> with -Wall (c++) a*b NEAR OR', 3),
      msg("de", "Überprüfung der Straße", 4),
    ]);
    return s;
  }

  it("matches short words, literal FTS syntax and Unicode in the requested case", async () => {
    const { history } = withText();
    for (const [terms, ids, caseSensitive] of [
      [["AB"], ["lower", "upper"]],
      [["Ab"], ["upper"], true],
      [
        ["ab", "TEMPLATERESOLVER"],
        ["lower", "upper"],
      ],
      [["ab", "templateresolver"], ["lower"], true],
      ...["ÜBERPRÜFUNG", "STRAßE", "üb"].map((term) => [[term], ["de"]] as const),
      ...['"hi"', "std::vector<int>", "-Wall", "(c++)", "a*b", "NEAR", "OR"].map(
        (term) => [[term], ["quote"]] as const,
      ),
    ] as const)
      expect(await find(history, { terms: [...terms], caseSensitive }), terms.join(" ")).toEqual(
        ids,
      );
  });

  it("an output by its call's text, letters beyond ASCII in any case", async () => {
    const { history, save } = setup();
    save("w", [
      msg("run", "", 1, {
        events: [
          {
            kind: "tool_use",
            toolName: "Bash",
            content: "**Bash**\n```bash\ncat Überblick.md\n```",
            toolResult: "inhalt der datei",
          },
        ],
      }),
    ]);
    expect(await find(history, { terms: ["inhalt"], call: "überBLICK" })).toEqual(["run"]);
    expect(await find(history, { terms: ["inhalt"], call: "Übersicht" })).toEqual([]);
  });

  it("ranks a CJK phrase above newer cross-word matches and centers its best occurrence", async () => {
    const { history, save } = setup();
    save("w", [
      msg("word", "对角", 1),
      msg("phrase", "对角色的说明\n计算对角线", 2),
      msg("role", "对角色的说明", 3),
      msg("badge", "对角标进行设置", 4),
    ]);
    const sessions = [{ id: "w", name: "alpha" }];
    const first = await sidebarHitsPage(history, "对角", sessions, 2, { palette: true });
    expect(first.hits.map((h) => h.messageId)).toEqual(["phrase", "word"]);
    expect(first.hits[0].snippet).toBe("计算对角线");
    expect(first.more).toBe(true);
    const second = await sidebarHitsPage(history, "对角", sessions, 2, {
      palette: true,
      offset: 2,
    });
    expect(second.hits.map((h) => h.messageId)).toEqual(["badge", "role"]);
    expect(second.more).toBe(false);
  });

  it("falls back to bigrams only for unmatched unquoted CJK prose, favoring co-occurrence", async () => {
    const { history, save } = setup();
    save("w", [
      msg("both", "矩阵的对角线", 1),
      msg("partial", "对角线", 2),
      msg("cross", "对角色", 3),
      msg("single", "矩阵", 4),
    ]);
    save("other", [msg("exact", "对角阵", 5)]);
    const sessions = [
      { id: "w", name: "alpha" },
      { id: "other", name: "beta" },
    ];
    const search = async (query: string) =>
      (
        await sidebarHits(history, query, sessions, 10, {
          palette: true,
          session: { workspaceId: "w" },
        })
      ).map((h) => h.messageId);
    expect(await search("对角阵")).toEqual(["both", "partial", "cross"]);
    expect(await search("对角阵 -矩阵")).toEqual(["partial", "cross"]);
    expect(await search('"对角阵"')).toEqual([]);
    expect(await search("对角阵 AND 对角")).toEqual([]);
    expect(await find(history, { terms: ["对角阵"], sessions: ["w"] })).toEqual([]);
    expect(
      (await sidebarHits(history, "对角阵", sessions, 10, { palette: true })).map(
        (h) => h.messageId,
      ),
    ).toEqual(["exact"]);
    expect(
      (await sidebarHitsPage(history, "对角阵", sessions, 1, { palette: true, offset: 1 })).hits,
    ).toEqual([]);
  });

  it("keeps short scoped terms in prose, but finds equivalent formulae at original offsets", async () => {
    const { history, save } = setup();
    save("w", [
      msg("math", `${"∑".repeat(80)} ∇f`, Date.now(), {
        events: [{ kind: "tool_use", content: "Bash", toolResult: "xy ∇f ∑" }],
      }),
      msg("tex", "xy \\nabla f", Date.now() + 1),
    ]);
    const search = (query: string) =>
      sidebarHits(history, query, [{ id: "w", name: "alpha" }], 20, {
        palette: true,
        projectScoped: true,
      });
    expect((await search("alpha xy")).map((h) => h.messageId)).toEqual(["tex"]);
    expect((await search("\\sum")).map((h) => h.snippet)).toContain("xy ∇f ∑");
    for (const q of ["∇", "\\nabla"]) {
      const hits = await search(q);
      expect(hits.map((h) => h.snippet)).toEqual([
        "xy \\nabla f",
        expect.stringContaining("∇f"),
        "xy ∇f ∑",
      ]);
    }
  });
});
