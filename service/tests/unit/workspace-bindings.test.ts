import { testDirectory } from "./helpers/temp-directory";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { recordUsage, withLedger } from "../../src/usage/ledger";
import { syncPi, syncSources } from "../../src/usage/sync";
import { saveIndex } from "../../src/workspace/state";

let base: string;
beforeEach(() => {
  base = testDirectory("yaat-usage-workspace-");
});

function bindings() {
  return withLedger(base, (db) => db.prepare("SELECT * FROM usage_workspace").all());
}

it("links previously imported Pi facts to a managed directory only after native ID verification", () => {
  const imported = randomUUID();
  const mismatch = randomUUID();
  const ambiguous = randomUUID();
  function writePi(folder: string, fileId: string, headerId = fileId) {
    const dir = join(base, "logs", "pi-sessions", folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `sample_${fileId}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id: headerId })}\n{"type":"compaction","id":"compact"}\n`,
    );
  }
  writePi("ws-owner", imported);
  writePi("ws-other", mismatch, randomUUID());
  writePi("ws-owner", ambiguous);
  writePi("ws-other", ambiguous);
  writePi("local", randomUUID());
  expect(syncPi(base)).toBe(1);
  withLedger(base, (db) => db.exec("DELETE FROM usage_workspace"));
  expect(syncPi(base)).toBe(1);
  expect(bindings()).toEqual([{ source: "pi", session: imported, workspace: "ws-owner" }]);
});

it("backfills only exact Codex session IDs from indexed YAAT workspace metadata", () => {
  const thread = randomUUID();
  const unrelated = randomUUID();
  const ambiguous = randomUUID();
  const wrongBackend = randomUUID();
  const folder = join(base, "cache", "workspaces");
  mkdirSync(folder, { recursive: true });
  saveIndex(base, ["ws-owner", "ws-other", "ws-missing"]);
  for (const [id, bindings] of [
    [
      "ws-owner",
      [
        [thread, "codex"],
        [ambiguous, "codex"],
      ],
    ],
    [
      "ws-other",
      [
        [wrongBackend, "pi"],
        [ambiguous, "codex"],
      ],
    ],
    ["ws-not-indexed", [[unrelated, "codex"]]],
  ] as const) {
    const agents = bindings.map(([sessionId, backend]) => ({
      session: { sessionId, config: { backend } },
    }));
    writeFileSync(join(folder, `${id}.json`), JSON.stringify({ id, cwd: "/same-cwd", agents }));
  }
  for (const sessionId of [thread, unrelated, ambiguous, wrongBackend]) {
    recordUsage(base, {
      source: "codex",
      unit: "inference",
      sessionId,
      id: "inf-1",
      timestamp: null,
      model: null,
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
      price: { kind: "unpriced", usd: null },
    });
  }
  expect(syncSources(base)).toBe(0);
  expect(syncSources(base)).toBe(0);
  expect(bindings()).toEqual([{ source: "codex", session: thread, workspace: "ws-owner" }]);
});
