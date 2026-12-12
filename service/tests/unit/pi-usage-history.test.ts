import { testDirectory } from "./helpers/temp-directory";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { it, expect } from "vitest";
import { loadUsagePricing } from "../../src/config/config";
import { createPiBranchedSession } from "../../src/session/pi-storage";
import { piUsage } from "../../src/session/usage-observation";
import { queryUsage } from "../usage-fixtures";
import { recordUsage, withLedger } from "../../src/usage/ledger";
import { importPiFile } from "../../src/usage/pi-history";
import { syncPi } from "../../src/usage/sync";

it("joins live and persisted Pi evidence once, resuming after an incomplete line", () => {
  const base = testDirectory("pi-usage-");
  const id = "00000000-0000-4000-9000-111111111111";
  const folder = join(base, "logs", "pi-sessions", "workspace");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `sample_${id}.jsonl`);
  const msg = {
    role: "assistant",
    provider: "example",
    model: "fixture",
    responseId: "ref",
    timestamp: 100,
    usage: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4, cost: { total: 0.01 } },
  };
  const line = (v: unknown) => JSON.stringify(v) + "\n";
  const entry3 = line({
    type: "message",
    id: "entry3",
    message: { ...msg, responseId: "ref-3" },
  });
  writeFileSync(
    path,
    line({ type: "session", version: 3, id }) +
      line({ type: "message", id: "entry", message: msg }) +
      line({ type: "message", id: "entry2", message: { ...msg, responseId: undefined } }) +
      line({ type: "message", id: "acp", message: { ...msg, provider: "antigravity-acp" } }) +
      entry3.slice(0, 20),
  );
  recordUsage(base, piUsage(id, msg)!);
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toHaveLength(2);
  appendFileSync(path, entry3.slice(20));
  expect(syncPi(base)).toBe(0);
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toHaveLength(3);
});

const usageEntry = {
  type: "usage",
  id: "f6a7b8c9",
  parentId: "e5f6a7b8",
  timestamp: "2024-12-03T14:08:00.000Z",
  kind: "cache_warm",
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 50000,
    cacheWrite: 0,
    totalTokens: 50000,
    cost: { input: 0, output: 0, cacheRead: 0.015, cacheWrite: 0, total: 0.015 },
  },
};

it("imports Pi UsageEntry records of any kind once per native entry, even on cursor replay", () => {
  const base = testDirectory("pi-usage-entry-");
  const id = "00000000-0000-4000-9000-111111111111";
  const dir = join(base, "logs", "pi-sessions", "workspace");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `sample_${id}.jsonl`);
  const later = JSON.stringify({
    ...usageEntry,
    id: "f6a7b8c0",
    parentId: usageEntry.id,
    kind: "extension-defined",
  });
  writeFileSync(
    file,
    JSON.stringify({ type: "session", version: 3, id }) +
      "\n" +
      JSON.stringify(usageEntry) +
      "\n" +
      later,
  );

  // An older importer advanced past the first complete UsageEntry without recording it.
  const stat = statSync(file, { bigint: true });
  withLedger(base, (db) =>
    db
      .prepare("INSERT INTO pi_cursor VALUES(?,?,?,0)")
      .run(id, `${stat.dev}:${stat.ino}`, Number(stat.size) - Buffer.byteLength(later)),
  );
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toHaveLength(1); // The trailing entry has no newline yet.
  appendFileSync(file, "\n{broken-json\n");
  expect(syncPi(base)).toBe(1);
  expect(syncPi(base)).toBe(1); // Partial coverage latches after a corrupt complete line.
  expect(queryUsage(base)).toHaveLength(2);
  withLedger(base, (db) => db.prepare("DELETE FROM pi_cursor WHERE session=?").run(id));
  expect(syncPi(base)).toBe(1);

  expect(queryUsage(base)).toEqual(
    [usageEntry.id, "f6a7b8c0"].map((entryId) => ({
      id: JSON.stringify(["entry", id, entryId]),
      source: "pi",
      sessionId: id,
      unit: "inference",
      timestamp: Date.parse(usageEntry.timestamp),
      model: usageEntry.model,
      channel: usageEntry.provider,
      input: 0,
      output: 0,
      cacheRead: 50000,
      cacheWrite: 0,
      price: { kind: "api-equivalent", usd: 0.015 },
    })),
  );
});

it("imports fresh subagent usage with lineage, but not copied forks or symlinked runs", () => {
  const base = testDirectory("pi-subagent-usage-");
  const parent = join(
    base,
    "logs/pi-sessions/ws-sample/native_00000000-0000-4000-9000-111111111111",
  );
  const run = join(parent, "child", "run-0");
  const id = "00000000-0000-7000-8000-111111111112";
  const write = (dir: string, sessionId: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "session.jsonl"),
      [
        { type: "session", version: 3, id: sessionId, parentSession: `${parent}.jsonl` },
        {
          type: "message",
          id: "assistant",
          message: {
            role: "assistant",
            timestamp: 100,
            usage: { input: 20, output: 30, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
  };
  write(run, id);
  write(join(parent, "forks", "run-0"), "00000000-0000-7000-8000-111111111113");
  const outside = join(base, "unmanaged");
  write(outside, "00000000-0000-7000-8000-111111111114");
  symlinkSync(outside, join(parent, "child", "run-1"), "junction");
  expect(syncPi(base)).toBe(0);
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toMatchObject([{ source: "pi", sessionId: id, input: 20, output: 30 }]);
  expect(
    withLedger(base, (db) => db.prepare("SELECT workspace FROM usage_workspace").all()),
  ).toEqual([{ workspace: "ws-sample" }]);
});

function branchedParentAndFork(base: string) {
  const parentId = "00000000-0000-4000-9000-111111111111";
  const dir = join(base, "logs/pi-sessions/ws-sample");
  mkdirSync(dir, { recursive: true });
  const parentFile = join(dir, `sample_${parentId}.jsonl`);
  const line = (v: unknown) => JSON.stringify(v) + "\n";
  writeFileSync(
    parentFile,
    line({ type: "session", version: 3, id: parentId, cwd: dir }) +
      line({
        type: "message",
        id: "u1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "question" }] },
      }) +
      line({
        type: "message",
        id: "a1",
        parentId: "u1",
        message: {
          role: "assistant",
          provider: "example",
          model: "fixture",
          responseId: "parent-response",
          timestamp: 100,
          content: [{ type: "text", text: "answer" }],
          usage: { input: 1, output: 2, cacheRead: 4, cacheWrite: 3, cost: { total: 0.01 } },
        },
      }) +
      line({ ...usageEntry, parentId: "a1" }) +
      line({
        type: "compaction",
        id: "c1",
        parentId: usageEntry.id,
        timestamp: "2026-01-01T00:00:00.000Z",
        firstKeptEntryId: "u1",
        summary: "summary",
        tokensBefore: 123,
      }),
  );
  const fork = createPiBranchedSession({
    source: { file: parentFile, id: parentId },
    cwd: dir,
    leafId: "c1",
    targetDir: dir,
  });
  return { parentId, parentFile, fork };
}

it("counts a fork's inherited parent usage once, then its own turn", () => {
  const base = testDirectory("pi-fork-usage-");
  const { parentId, parentFile, fork } = branchedParentAndFork(base);
  expect(JSON.parse(readFileSync(fork.file, "utf8").split("\n")[0])).toMatchObject({
    id: fork.id,
    yaatInheritedEndId: "c1",
  });

  expect(syncPi(base)).toBe(0);
  const parentOnly = queryUsage(base);
  expect(parentOnly).toMatchObject([
    { source: "pi", sessionId: parentId, input: 1, output: 2 },
    { source: "pi", sessionId: parentId, cacheRead: 50000 },
  ]);
  expect(parentOnly.filter((o) => o.sessionId === fork.id)).toEqual([]);

  appendFileSync(
    fork.file,
    JSON.stringify({
      type: "message",
      id: "fork-a1",
      parentId: "c1",
      message: {
        role: "assistant",
        provider: "example",
        model: "fixture",
        responseId: "fork-response",
        timestamp: 200,
        content: [{ type: "text", text: "fork answer" }],
        usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
      },
    }) + "\n",
  );
  expect(syncPi(base)).toBe(0);
  const withForkTurn = queryUsage(base);
  expect(withForkTurn).toHaveLength(3);
  expect(withForkTurn.filter((o) => o.sessionId === fork.id)).toMatchObject([
    { input: 10, output: 20 },
  ]);

  const fresh = testDirectory("pi-fork-usage-fresh-");
  const freshDir = join(fresh, "logs/pi-sessions/ws-sample");
  mkdirSync(freshDir, { recursive: true });
  copyFileSync(parentFile, join(freshDir, basename(parentFile)));
  copyFileSync(fork.file, join(freshDir, basename(fork.file)));
  expect(syncPi(fresh)).toBe(0);
  const replayed = queryUsage(fresh);
  expect(replayed.filter((o) => o.sessionId === parentId)).toHaveLength(2);
  expect(replayed.filter((o) => o.sessionId === fork.id)).toMatchObject([
    { input: 10, output: 20 },
  ]);
});

it("keeps a truncated fork cursor at zero until the inherited boundary is seen", () => {
  const base = testDirectory("pi-fork-truncated-");
  const { fork } = branchedParentAndFork(base);
  const lines = readFileSync(fork.file, "utf8").split("\n");
  const truncated = join(base, "truncated.jsonl");
  // Header plus u1 only: EOF before yaatInheritedEndId (c1).
  writeFileSync(truncated, lines.slice(0, 2).join("\n") + "\n");
  const result = withLedger(base, (db) => {
    const imported = importPiFile(db, loadUsagePricing(base), truncated, fork.id);
    const cursor = db
      .prepare("SELECT offset FROM pi_cursor WHERE session=?")
      .get(fork.id) as unknown as { offset: number } | undefined;
    const observations = db
      .prepare("SELECT COUNT(*) AS total FROM observations WHERE session=?")
      .get(fork.id) as unknown as { total: number };
    return {
      imported,
      offset: Number(cursor?.offset ?? -1),
      observations: Number(observations.total),
    };
  });
  expect(result).toEqual({ imported: false, offset: 0, observations: 0 });

  // Append the remaining inherited entries (a1, usage, and the c1 boundary) and a
  // valid fork assistant turn to the same file (same inode). The byte-0
  // rescan must clear `partial`, consume the whole file, and import only
  // the fork's own observation (inherited usage stays skipped).
  appendFileSync(
    truncated,
    lines.slice(2).filter(Boolean).join("\n") +
      "\n" +
      JSON.stringify({
        type: "message",
        id: "fork-a1",
        parentId: "c1",
        message: {
          role: "assistant",
          provider: "example",
          model: "fixture",
          responseId: "fork-response",
          timestamp: 200,
          content: [{ type: "text", text: "fork answer" }],
          usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
        },
      }) +
      "\n",
  );
  const recovered = withLedger(base, (db) => {
    const imported = importPiFile(db, loadUsagePricing(base), truncated, fork.id);
    const cursor = db
      .prepare("SELECT offset,partial FROM pi_cursor WHERE session=?")
      .get(fork.id) as unknown as { offset: number; partial: number } | undefined;
    const facts = db
      .prepare("SELECT input, output FROM observations WHERE session=?")
      .all(fork.id)
      .map((row) => ({ input: Number(row.input), output: Number(row.output) }));
    return {
      imported,
      offset: Number(cursor?.offset ?? -1),
      partial: Number(cursor?.partial ?? -1),
      fileSize: statSync(truncated).size,
      observations: facts,
    };
  });
  expect(recovered.imported).toBe(true);
  expect(recovered.partial).toBe(0);
  expect(recovered.offset).toBe(recovered.fileSize);
  expect(recovered.observations).toEqual([{ input: 10, output: 20 }]);
});
