import { rankAll, type Row } from "../src/palette/rows";
import { expect, test } from "vitest";
import { scoreLocalQuery } from "../src/ui/localSearch";
import { parseSearchQuery } from "../../shared/search-query";
function local(query: string, fields: string[]) {
  return scoreLocalQuery(parseSearchQuery(query), fields);
}

const cases: [string, string[], boolean][] = [
  ["voice。", ["Laffey: iOS Voice, Single-Row Mic & Top-Priority Box"], true],
  ["web shell", ["W4: Isolated Web Preview & Persistent WebShell (Item 3)"], true],
  ["webshell", ["W4: Isolated Web Preview & Persistent WebShell (Item 3)"], true],
  [
    "rin store",
    ["Build RinStore v1 (macOS SwiftUI + Android Compose M3 personal App Store)"],
    true,
  ],
  [
    "·Raincast",
    ["Build RinCast v1 (macOS GUI + AI CLI ↔ PowerShell 7 C# Windows LAN agent)"],
    true,
  ],
  ["qq bot", ["qq-bot"], true],
  ["batch img", ["batch-img-process"], true],
  ["source stage", ["Fix source_stage Semantics & Labels"], true],
  [
    "12-27-11",
    ["Perseus: Research historical voice-input ASR errors for fuzzy search (12-27#11)"],
    true,
  ],
  [
    "12-02-5",
    ["Track 2: Portrait Ref-Crop, Telemetry Export & Providers Abstraction (12-02#5)"],
    true,
  ],
  ["shorekeeper voice", ["Shorekeeper: #4 Pick/Box & #5 Multi-Vendor Voice"], true],
  ["yaat frontend", ["frontend improvement", "yaat"], true],
  ["shopkeeper tags", ["Build Tags Management Page (Shorekeeper)"], true],
  [
    "shore keeper durability",
    ["Shorekeeper · Durability Floor, Voice-First Base, File Upload & Mobile Pick/Zoom"],
    true,
  ],
  ["Lafe ios voice", ["Laffey: iOS Voice, Single-Row Mic & Top-Priority Box"], true],
  ["Luffy verify ci", ["Laffey: Pre-Merge Linux + Windows verify-ci (5dccf551)"], true],
  ["alam benchmark", ["Allen 2: Alma Benchmark & ROI Audit of All Open/Later Items"], true],
  ["at hook attach", ["W3: Focus Sidebar, Ad-hoc/Attach & Unified Cmd+K (Item 8)"], true],
  ["add hook cmd k", ["W3: Focus Sidebar, Ad-hoc/Attach & Unified Cmd+K (Item 8)"], true],
  ["YAAAT lead", ["yaat · lead"], true],
  ["yacht lead", ["yaat · lead"], true],
  ["swar，roi", ["Allen 1: Swarm ROI Audit of Bloat Candidates & 3 Edge Items"], true],
  ["a site composer", ["Shorekeeper · Fix Aside composer bar layout & touch ergonomics"], true],
  [
    "dinov2 clip",
    ["Fix discovery DINOv2 variant collapse (ABTT-calibrated, pHash-independent)"],
    true,
  ],
  ["固安电视。", ["固安 TCL 电视 ADB / 系统操作"], true],
  ["主机纵深家固", ["安全专题：Tailscale 隔舱化与主机纵深加固"], true],
  ["数据湖试图", ["Laffey · Interactive Data Lake Web Visualizer (数据湖视图)"], true],
  [
    "pixel",
    [
      "Build complete 4-tier verified image sourcing pipeline (Pixiv App API + SearchAPI Lens + Serper)",
    ],
    false,
  ],
  ["TOS", ["RinTools"], false],
  ["to", ["Shorekeeper · UI v2.5 refinement & transcript polish"], false],
  [
    "拉个黑链一点电话都没加",
    ["Allen · Helium swarm for budget, prompt order and old outputs (①③⑤)"],
    false,
  ],
  ["贺望兰", ["strelizia-guan-governance", "strelizia"], false],
];
test.each(cases)("dictated query %s against %j", (query, fields, expected) => {
  expect(local(query, fields) !== null).toBe(expected);
});

test("exact, prefix, compound, separated and approximate matches rank in order", () => {
  const scores = ["yaat", "yaat · lead", "yaat-model-reorg", "build YAAT", "YAAAT"].map((t) =>
    local("yaat", [t]),
  );
  expect(scores).not.toContain(null);
  for (let i = 1; i < scores.length; i++) expect(scores[i - 1]).toBeGreaterThan(scores[i]!);
  expect(local("yaat", ["yaat-model-reorg"])).toBeGreaterThan(local("yaat", ["yacht"])!);
  expect(local("web shell", ["Build WebShell"])).toBeGreaterThan(
    local("web shell", ["Web preview and shell"])!,
  );
  expect(local("pixiv", cases[27][1])).not.toBeNull();
  expect(local("pixiv", ["Pixel"])).toBeNull();
});
test("punctuation alone does not show all results", () => {
  for (const query of ["。", "..."]) expect(local(query, ["Anything"])).toBeNull();
});

test("quoted hits beat approximate alternatives, and clause length gives no bonus", () => {
  const quoted = '"exact phrase" OR yaat';
  expect(local(quoted, ["An exact phrase"])).toBeGreaterThan(local(quoted, ["YAAAT"])!);
  const alternatives = "yaat OR web shell";
  expect(local(alternatives, ["yaat"])).toBeGreaterThan(
    local(alternatives, ["Web preview and shell"])!,
  );
});

test("normalizes dictation and keeps body terms literal across fields", () => {
  const fields = ["Build WebShell"];
  const score = (q: string) =>
    scoreLocalQuery(parseSearchQuery(q), fields, ["agent's log from yesterday"]);
  expect(score("web AND “agent’s log”。，？！")).not.toBeNull();
  expect(score("web ＂agent’s log＂ -yesterday.")).toBeNull();
  expect(score("web yesterdya")).toBeNull();
});

test("All promotes recent direct replies over board noise without losing other projects or exact IDs", () => {
  const now = 1800000000000;
  const reply = (key: string, projectId: string, timestamp = now): Row => ({
    group: "Messages",
    key,
    hit: {
      workspaceId: key,
      workspaceName: key,
      kind: "said",
      messageId: key,
      projectId,
      timestamp,
      snippet: "token",
    },
  });
  const board = (kind: "objective" | "issue", score: number): Row => ({
    group: "Board",
    key: kind + score,
    projectName: "Older project",
    projectId: "old",
    target: { kind, id: "work" },
    text: "token",
    score,
  });
  const rows = [
    board("issue", 950),
    board("objective", 900),
    reply("old", "old", now - 60 * 86400000),
    reply("other", "old"),
    reply("here", "active"),
    board("issue", 3000),
  ];
  rankAll(rows, "active", now);
  expect(rows.map((r) => r.key)).toEqual([
    "issue3000",
    "here",
    "other",
    "old",
    "issue950",
    "objective900",
  ]);
});
