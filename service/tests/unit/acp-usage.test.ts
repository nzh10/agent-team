import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  utimesSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { testDirectory } from "./helpers/temp-directory";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { yaatLayout } from "../../src/storage/layout";
import { recordUsage, withLedger } from "../../src/usage/ledger";
import { pruneArchivedAcp } from "../../src/usage/acp-prune";
import { syncAcp, syncSources } from "../../src/usage/sync";
import { saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { WorkspaceState } from "../../src/workspace/types";
import { queryUsage, usageAgent, usageObservation, usageWorkspace } from "../usage-fixtures";
import { overview } from "../../src/usage/queries";
import * as acpReader from "../../src/usage/acp";

const { discoverAcpUsageSources, readAcpUsage, readAcpUsageRows } = acpReader;
type AcpUsageRow = acpReader.AcpUsageRow;

const piId = "00000000-0000-0000-0000-000000000001";
const otherPi = "00000000-0000-7000-8000-000000000002";
const acpId = "26e2c834-0000-0000-0000-000000000001";
const otherAcp = "be7d71fc-0000-0000-0000-000000000002";
const model = "gemini-4-neon-high";
const sensitive = "private-transcript-placeholder";

function varint(value: number | bigint): Buffer {
  const bytes = [];
  let remaining = BigInt(value);
  do {
    bytes.push(Number(remaining & 0x7fn) | (remaining > 127n ? 128 : 0));
    remaining >>= 7n;
  } while (remaining);
  return Buffer.from(bytes);
}

function scalar(field: number, value: number | bigint): Buffer {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function nested(field: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
}

// Reconstructed from diagnostic fields only; no native database or transcript is copied.
function metadata(seconds: number, nanos: number, ...usage: Buffer[]): Buffer {
  return nested(
    1,
    nested(1, Buffer.from(sensitive)),
    nested(4, ...usage),
    nested(9, nested(4, scalar(1, seconds), scalar(2, nanos))),
    nested(21, Buffer.from(model)),
  );
}

// agy 1.5.25 stores the inference step first, followed by related tool steps.
function agyMetadata(label?: string, base = "gemini-4-neon", timing?: Buffer): Buffer {
  return Buffer.concat([
    nested(
      1,
      nested(4, scalar(2, 120), scalar(3, 45), scalar(5, 300)),
      nested(19, Buffer.from(base)),
      ...(label === undefined ? [] : [nested(21, Buffer.from(label))]),
      ...(timing ? [timing] : []),
    ),
    nested(2, varint(130), varint(131)),
  ]);
}

function addSteps(path: string, ...timing: Buffer[]): void {
  using db = new DatabaseSync(path);
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)");
  const insert = db.prepare("INSERT INTO steps VALUES (?,?)");
  insert.run(130, Buffer.concat(timing));
  insert.run(131, nested(7, scalar(1, 90)));
}

let home: string;
let registry: string;
let conversations: string;

beforeEach(() => {
  home = testDirectory("acp-usage-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("AGENT_TEAM_BASE_DIR", join(home, ".yaat"));
  const layout = yaatLayout(join(home, ".yaat"));
  registry = layout.acpSessionRegistry;
  conversations = layout.acpConversationsDir;
  mkdirSync(layout.acpProfileDir, { recursive: true });
  mkdirSync(conversations, { recursive: true });
  writeRegistry([
    { piSessionId: piId, acpSessionId: acpId, acpModelId: "stale-model", cwd: sensitive },
    { piSessionId: otherPi, acpSessionId: otherAcp },
  ]);
});

afterEach(() => vi.unstubAllEnvs());

function writeRegistry(entries: unknown): void {
  writeFileSync(registry, JSON.stringify(entries));
}

function source(id = piId) {
  const discovery = discoverAcpUsageSources({ piSessionIds: [id] });
  if (discovery.status !== "ok" || discovery.sources.length !== 1)
    throw new Error("Missing source");
  return discovery.sources[0];
}

function createDb(id: string, rows: Array<[number, Buffer, number?]>): string {
  const path = join(conversations, `${id}.db`);
  using db = new DatabaseSync(path);
  db.exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
           CREATE TABLE transcript (text TEXT); INSERT INTO transcript VALUES ('${sensitive}');`);
  const insert = db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)");
  db.exec("BEGIN");
  try {
    for (const [idx, blob, size = blob.length] of rows) insert.run(idx, blob, size);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return path;
}

describe("discoverAcpUsageSources", () => {
  it("exposes only allowlisted Pi bindings, not registry content or unbound databases", () => {
    writeFileSync(join(conversations, "unbound.db"), sensitive);
    expect(discoverAcpUsageSources({ piSessionIds: [piId, "unbound"] })).toEqual({
      status: "ok",
      sources: [{ piSessionId: piId, acpSessionId: acpId }],
    });
    expect(readAcpUsage({ ...source() })).toEqual({ status: "invalid-source" });
  });

  it("rejects invalid and conflicting usage bindings", () => {
    const binding = (piSessionId: string, acpSessionId: string) => ({ piSessionId, acpSessionId });
    const own = binding(piId, acpId);
    for (const entries of [
      [binding(piId, "../../secret")],
      [binding("invalid", acpId)],
      [own, binding(piId, otherAcp), own],
      [own, binding(otherPi, acpId.toUpperCase())],
    ]) {
      writeRegistry(entries);
      const ids = entries.map((row) => row.piSessionId);
      expect(discoverAcpUsageSources({ piSessionIds: ids })).toEqual({ status: "ok", sources: [] });
    }
  });

  it("rejects invalid or oversized registries and reports missing files", () => {
    const discover = () => discoverAcpUsageSources({ piSessionIds: [piId] });
    for (const invalid of [sensitive, Buffer.alloc(2 * 1024 * 1024 + 1)]) {
      writeFileSync(registry, invalid);
      expect(discover()).toEqual({ status: "invalid-registry" });
    }
    rmSync(registry);
    expect(discover()).toEqual({ status: "missing" });
  });
});

describe("readAcpUsage", () => {
  function page(
    nextAfterIdx: number,
    rows: Partial<AcpUsageRow>[],
    { skippedRows = 0, hasMore = false } = {},
  ) {
    return { status: "ok", rows, nextAfterIdx, hasMore, skippedRows };
  }
  function counters(
    idx: number,
    timestampMs: number,
    tokens: Partial<Omit<AcpUsageRow, "idx" | "modelId" | "timestampMs">>,
  ) {
    return {
      idx,
      modelId: model,
      timestampMs,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      ...tokens,
    };
  }
  it("does not read bound databases through the retired profile gemini junction", () => {
    createDb(acpId, [[1, metadata(42, 0, scalar(2, 5))]]);
    const layout = yaatLayout(join(home, ".yaat"));
    const hostGemini = join(home, ".pi", "agent", "antigravity-acp-provider", "gemini");
    mkdirSync(dirname(hostGemini), { recursive: true });
    renameSync(layout.acpGeminiDir, hostGemini);
    symlinkSync(hostGemini, join(layout.acpProfileDir, "gemini"), "junction");
    expect(readAcpUsage(source())).toEqual({ status: "missing" });
  });

  it("decodes raw ACP counters and queries priced usage once per bound session without exposing text", () => {
    const base = join(home, ".yaat");
    const sessions = join(base, "logs/pi-sessions/ws-sample");
    const parent = join(sessions, `sample_${piId}.jsonl`);
    const run = join(sessions, `sample_${piId}`, "child-run", "run-0");
    mkdirSync(run, { recursive: true });
    for (const [pi, acp, idx, input, output, cache] of [
      [piId, acpId, 1, 75065, 323, 0],
      [otherPi, otherAcp, 70, 23325, 207, 143166],
    ] as const) {
      const child = pi === otherPi;
      writeFileSync(
        child ? join(run, "session.jsonl") : parent,
        [
          { type: "session", version: 3, id: pi, parentSession: child ? parent : undefined },
          {
            type: "message",
            id: "assistant",
            message: {
              role: "assistant",
              api: "antigravity-acp",
              model,
              timestamp: 1795578754153,
              usage: { input, output, cacheRead: cache, cacheWrite: 0 },
            },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      const blob = metadata(
        1795578754,
        153589659,
        scalar(2, input),
        scalar(3, output),
        scalar(5, cache),
        scalar(9, 99),
        scalar(10, 99),
      );
      const file = createDb(acp, [[idx, blob]]);
      const before = readFileSync(file);
      expect(readAcpUsage(source(pi), { afterIdx: idx - 1 })).toEqual(
        page(idx, [
          counters(idx, 1795578754153, {
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cache,
          }),
        ]),
      );
      expect(readFileSync(file)).toEqual(before);
    }
    expect(syncSources(base)).toBe(0);
    const rows = queryUsage(base);
    expect(rows.map((row) => row.source)).toEqual(["acp", "acp"]);
    expect(rows.map((r) => r.price)).toEqual([
      { kind: "api-equivalent", usd: 0.0945549, asOf: "2026-11-18" },
      { kind: "api-equivalent", usd: 0.23004, asOf: "2026-11-18" },
    ]);
    const bindings = withLedger(base, (db) =>
      db
        .prepare(
          "SELECT session, workspace FROM usage_workspace WHERE source='acp' ORDER BY session",
        )
        .all(),
    );
    expect(bindings).toEqual(
      [acpId, otherAcp].map((session) => ({ session, workspace: "ws-sample" })),
    );
    expect(JSON.stringify(rows)).not.toContain(sensitive);
    expect(syncAcp(base)).toBe(0);
    expect(queryUsage(base)).toEqual(rows);
  });

  it("counts a native fork's copied prefix only on the parent, including backfills and repairs", () => {
    const base = join(home, ".yaat");
    const sessions = join(base, "logs/pi-sessions/ws-fork");
    mkdirSync(sessions, { recursive: true });
    for (const id of [piId, otherPi])
      writeFileSync(
        join(sessions, `sample_${id}.jsonl`),
        JSON.stringify({ type: "session", version: 3, id }) + "\n",
      );
    writeRegistry([
      { piSessionId: piId, acpSessionId: acpId },
      { piSessionId: otherPi, acpSessionId: otherAcp, inheritedThrough: 0 },
    ]);
    const copied = metadata(42, 0, scalar(2, 100));
    createDb(acpId, [[0, copied]]);
    const childFile = createDb(otherAcp, [
      [0, copied],
      [1, metadata(43, 0, scalar(2, 20))],
    ]);
    const fork = source(otherPi);
    const rows = [counters(1, 43000, { inputTokens: 20 })];
    expect(readAcpUsage(fork)).toEqual(page(1, rows));
    expect(readAcpUsageRows(fork, [0, 1])).toEqual({ status: "ok", rows });
    expect(acpReader.hasUnrecordedAcpMetadata(fork, 1, (idx) => idx === 1)).toBe(false);
    expect(syncAcp(base)).toBe(0);
    expect(syncAcp(base)).toBe(0);
    expect(queryUsage(base)).toHaveLength(2);
    // Archived forks remain prunable even after registry eviction.
    writeRegistry([]);
    const old = new Date(Date.now() - 40 * 86400_000);
    saveIndex(base, ["ws-fork"]);
    saveWorkspace(base, usageWorkspace("ws-fork", +old));
    utimesSync(childFile, old, old);
    expect(syncAcp(base)).toBe(0);
    expect(existsSync(childFile)).toBe(process.platform === "win32");
    expect(queryUsage(base)).toHaveLength(2);
  });

  it("pages from idx zero, advancing over malformed, mismatched, or oversized rows", () => {
    createDb(acpId, [
      [8, Buffer.alloc(4 * 1024 * 1024 + 1)],
      [0, metadata(1, 0, scalar(4, 27))],
      [2, Buffer.from([10, 4, 2])],
      [3, metadata(1, 0, scalar(3, 1n << 53n))],
      [5, metadata(1, 0), 1],
      [10, nested(1, nested(4, scalar(2, 4)))],
    ]);
    const binding = source();
    expect(readAcpUsage(binding, { limit: 5 })).toEqual(
      page(8, [counters(0, 1000, { cacheWriteTokens: 27 })], { skippedRows: 4, hasMore: true }),
    );
    expect(readAcpUsage(binding, { afterIdx: 8, limit: 1 })).toMatchObject(
      page(10, [{ idx: 10, inputTokens: 4, timestampMs: null, modelId: null }]),
    );
    expect(readAcpUsage(binding, { afterIdx: 10 })).toEqual(page(10, []));
  });

  it("decodes agy acp rows written with size = 0 while still enforcing the blob size cap", () => {
    createDb(acpId, [
      [0, metadata(2, 0, scalar(2, 120), scalar(3, 45), scalar(5, 300)), 0],
      [1, Buffer.alloc(4 * 1024 * 1024 + 1), 0],
      [2, metadata(3, 0, scalar(2, 10)), 1],
    ]);
    expect(readAcpUsage(source())).toEqual(
      page(2, [counters(0, 2000, { inputTokens: 120, outputTokens: 45, cacheReadTokens: 300 })], {
        skippedRows: 2,
      }),
    );
  });

  it.each([
    ["Gemini 4 Neon (High)", "gemini-4-neon", "gemini-4-neon-high"],
    ["Gemini 4 Neon (Medium)", "gemini-4-neon", "gemini-4-neon-medium"],
    ["Gemini 4 Hydrogen (High)", "gemini-4-hydrogen", "gemini-4-hydrogen-high"],
    ["Gemini 4 Carbon (High)", "gemini-4-carbon", "gemini-4-carbon-high"],
    ["Gemini 3.8 Flash (Medium)", "gemini-3.8-flash", "gemini-3.8-flash-medium"],
    ["Unrecognized (High)", "gemini-4-neon", "gemini-4-neon"],
    [undefined, "gemini-4-neon", "gemini-4-neon"],
  ])("decodes agy label %s and inference completion from packed steps", (label, base, modelId) => {
    const path = createDb(acpId, [
      [0, agyMetadata(label, base), 0],
      [1, agyMetadata(label, base, nested(9, nested(4, scalar(1, 10)))), 0],
    ]);
    addSteps(
      path,
      nested(1, scalar(1, 20)),
      nested(6, scalar(1, 25)),
      nested(7, scalar(1, 30), scalar(2, 456_789_123)),
      nested(8, scalar(1, 40)),
    );
    expect(readAcpUsage(source())).toEqual(
      page(
        1,
        [30_456, 10_000].map((time, idx) => ({
          ...counters(idx, time, { inputTokens: 120, outputTokens: 45, cacheReadTokens: 300 }),
          modelId,
        })),
      ),
    );
  });

  it("reports redacted errors without opening missing, symlinked, or invalid databases", () => {
    const binding = source();
    expect(readAcpUsage(binding, { limit: 101 })).toEqual({ status: "invalid-query" });
    expect(readAcpUsage(binding, { afterIdx: NaN })).toEqual({ status: "invalid-query" });
    expect(readAcpUsage(binding)).toEqual({ status: "missing" });
    const target = createDb(otherAcp, []);
    const path = join(conversations, `${acpId}.db`);
    symlinkSync(target, path);
    expect(readAcpUsage(binding)).toEqual({ status: "unavailable" });
    rmSync(path);
    writeFileSync(path, sensitive);
    expect(readAcpUsage(binding)).toEqual({ status: "unavailable" });
  });

  it("reads targeted gen_metadata indices and validates inputs", () => {
    const path = createDb(acpId, [
      [0, agyMetadata("Gemini 4 Neon (High)"), 0],
      [2, Buffer.from([10, 9]), 0],
      [5, agyMetadata("Gemini 4 Neon (High)"), 0],
    ]);
    addSteps(path, nested(7, scalar(1, 30)));
    const binding = source();
    expect(readAcpUsageRows({ ...binding }, [0])).toEqual({ status: "invalid-source" });
    expect(readAcpUsageRows(binding, [])).toEqual({ status: "invalid-query" });
    expect(readAcpUsageRows(binding, [-1])).toEqual({ status: "invalid-query" });
    expect(readAcpUsageRows(binding, [NaN])).toEqual({ status: "invalid-query" });
    expect(
      readAcpUsageRows(
        binding,
        Array.from({ length: 101 }, (_, i) => i),
      ),
    ).toEqual({ status: "invalid-query" });
    expect(readAcpUsageRows(binding, [5, 2, 5, 9])).toEqual({
      status: "ok",
      rows: [counters(5, 30_000, { inputTokens: 120, outputTokens: 45, cacheReadTokens: 300 })],
    });
  });
});

describe("ACP parser generation replay", () => {
  const prepare = (idx: number, partial = 0) => {
    const base = join(home, ".yaat");
    const sessions = join(base, "logs/pi-sessions/ws-sample");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `sample_${piId}.jsonl`),
      JSON.stringify({ type: "session", version: 3, id: piId }) + "\n",
    );
    withLedger(base, (db) => {
      db.prepare("INSERT INTO acp_cursor(session, idx, partial, generation) VALUES (?,?,?,0)").run(
        acpId,
        idx,
        partial,
      );
    });
    return base;
  };

  const cursor = (base: string) =>
    withLedger(base, (db) => db.prepare("SELECT idx, partial, generation FROM acp_cursor").get());

  it("backfills missing facts and repairs undated facts across pages while preserving complete facts", () => {
    const base = prepare(19, 1);
    const blob = agyMetadata("Gemini 4 Neon (High)");
    const path = createDb(
      acpId,
      Array.from({ length: 20 }, (_, idx) => [idx, blob, 0]),
    );
    addSteps(path, nested(7, scalar(1, 30)));
    const old = {
      ...usageObservation,
      source: "acp",
      sessionId: acpId,
      id: "0",
      timestamp: null,
    } as const;
    const complete = { ...old, id: "1", timestamp: 15000, model };
    recordUsage(base, old);
    recordUsage(base, complete);

    expect(syncAcp(base)).toBe(0);
    expect(cursor(base)).toEqual({ idx: 19, partial: 0, generation: 1 });
    const rows = queryUsage(base);
    expect(rows).toHaveLength(20);
    expect(rows.find(({ id }) => id === "1")).toMatchObject({
      ...complete,
      price: { kind: "api-equivalent", usd: 0.004575, asOf: "2026-11-18" },
    });
    for (const row of rows.filter(({ id }) => id !== "1"))
      expect(row).toMatchObject({ timestamp: 30000, model });
    expect(syncAcp(base)).toBe(0);
    expect(queryUsage(base)).toEqual(rows);
  });

  it("repairs each recovered field independently during parser-generation replay", () => {
    const base = prepare(1);
    const blob = agyMetadata("Gemini 4 Neon (High)");
    const path = createDb(acpId, [
      [0, blob, 0],
      [1, agyMetadata(undefined, "invalid model"), 0],
    ]);
    addSteps(path, nested(7, scalar(1, 30)));
    const old = {
      ...usageObservation,
      source: "acp",
      sessionId: acpId,
      id: "1",
      timestamp: null,
      model,
    } as const;
    recordUsage(base, old);
    expect(syncAcp(base)).toBe(1);
    expect(cursor(base)).toEqual({ idx: 1, partial: 1, generation: 1 });
    expect(queryUsage(base).find(({ id }) => id === "1")).toMatchObject({
      ...old,
      timestamp: 30000,
      price: { kind: "api-equivalent", usd: 0.004575, asOf: "2026-11-18" },
    });
  });

  it.each([false, true])(
    "does not replay an empty or malformed source again (malformed=%s)",
    (malformed) => {
      const base = prepare(4);
      const path = createDb(acpId, malformed ? [[4, Buffer.from([10, 9])]] : []);
      expect(syncAcp(base)).toBe(Number(malformed));
      expect(cursor(base)).toEqual({
        idx: malformed ? 4 : -1,
        partial: Number(malformed),
        generation: 1,
      });
      // An empty incremental read needs no cursor write on later syncs.
      withLedger(base, (db) =>
        db.exec(`
      CREATE TRIGGER guard_cursor BEFORE UPDATE ON acp_cursor
      BEGIN SELECT RAISE(ABORT, 'Unexpected cursor rewrite'); END;
    `),
      );
      expect(syncAcp(base)).toBe(Number(malformed));
      expect(queryUsage(base)).toEqual([]);
      expect(existsSync(path)).toBe(true);
    },
  );
});

describe("archived ACP pruning after ingestion", () => {
  type SeedOpts = {
    ws?: string;
    pi?: string;
    acp?: string;
    ageDays?: number;
    archivedAt?: number | null;
    lastActive?: number;
    extraReg?: Record<string, unknown>[];
    extraWs?: WorkspaceState[];
  };
  function seedPrune(o: SeedOpts = {}) {
    const base = join(home, ".yaat"),
      layout = yaatLayout(base),
      ws = o.ws ?? "ws-sample",
      pi = o.pi ?? piId,
      acp = o.acp ?? acpId,
      old = new Date(Date.now() - (o.ageDays ?? 8) * 86400_000),
      archivedAt = "archivedAt" in o ? o.archivedAt : +old;
    mkdirSync(join(base, "logs/pi-sessions", ws), { recursive: true });
    writeFileSync(
      join(base, "logs/pi-sessions", ws, `sample_${pi}.jsonl`),
      JSON.stringify({ type: "session", version: 3, id: pi }) + "\n",
    );
    rmSync(join(conversations, `${acp}.db`), { force: true });
    const file = createDb(acp, [
      [0, metadata(41, 0, scalar(2, 4))],
      [1, metadata(42, 0, scalar(2, 5))],
    ]);
    const meta = file.slice(0, -3) + ".meta";
    writeFileSync(meta, "");
    for (const f of [file, meta]) utimesSync(f, old, old);
    writeRegistry([
      { piSessionId: pi, acpSessionId: acp, acpModelId: model, lastActive: o.lastActive ?? +old },
      ...(o.extraReg ?? []),
    ]);
    const extraWs = o.extraWs ?? [];
    saveIndex(base, [ws, ...extraWs.map((w) => w.id)]);
    saveWorkspace(base, usageWorkspace(ws, archivedAt ?? null));
    for (const w of extraWs) saveWorkspace(base, w);
    return { base, layout, file, meta, old, brainDir: join(layout.acpBrainDir, acp) };
  }

  it("unbinds >7d archived sessions, deletes DB and brain dir, and preserves active/orphan data", () => {
    const active = { piSessionId: otherPi, acpSessionId: otherAcp, lastActive: Date.now() };
    const { base, layout, file, meta, brainDir } = seedPrune({ ageDays: 8, extraReg: [active] });
    const otherDb = createDb(otherAcp, [[0, metadata(50, 0, scalar(2, 9))]]);
    const otherBrain = join(layout.acpBrainDir, otherAcp);
    const orphanId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const orphanDb = createDb(orphanId, [[0, metadata(10, 0, scalar(2, 1))]]);
    const orphanBrain = join(layout.acpBrainDir, orphanId);
    const outside = join(home, "outside-target");
    for (const d of [otherBrain, orphanBrain, outside, join(brainDir, "ro-sub")])
      mkdirSync(d, { recursive: true });
    writeFileSync(join(outside, "keep.txt"), "safe");
    writeFileSync(join(brainDir, "ro-sub/f.md"), "ro");
    const ancient = new Date(Date.now() - 40 * 86400_000);
    utimesSync(orphanDb, ancient, ancient);
    if (process.platform !== "win32") {
      symlinkSync(outside, join(brainDir, "escape"));
      chmodSync(join(brainDir, "ro-sub/f.md"), 0o444);
      chmodSync(join(brainDir, "ro-sub"), 0o555);
    }
    expect(syncAcp(base)).toBe(0);
    const pruned = process.platform !== "win32";
    for (const p of [file, meta, brainDir]) expect(existsSync(p)).toBe(!pruned);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("safe");
    for (const p of [otherDb, otherBrain, orphanDb, orphanBrain]) expect(existsSync(p)).toBe(true);
    expect(queryUsage(base)).toHaveLength(2);
    expect(JSON.parse(readFileSync(registry, "utf8"))).toEqual(
      pruned ? [active] : expect.any(Array),
    );
  });

  it("preserves <7d archives, active workspaces, recent/missing lastActive, cross-workspace refs, and missing usage", () => {
    const keep = (s: ReturnType<typeof seedPrune>) => {
      expect(syncAcp(s.base)).toBe(0);
      expect(existsSync(s.file) && existsSync(s.brainDir)).toBe(true);
      expect(JSON.parse(readFileSync(registry, "utf8"))).toHaveLength(1);
    };
    const young = seedPrune({ ageDays: 5 });
    mkdirSync(young.brainDir, { recursive: true });
    keep(young);
    keep(seedPrune({ archivedAt: null, ageDays: 10 }));
    const recent = seedPrune({ ageDays: 10, lastActive: Date.now() - 2 * 86400_000 });
    keep(recent);
    writeRegistry([{ piSessionId: piId, acpSessionId: acpId }]);
    keep(recent);
    const active = usageAgent(otherPi, "pi");
    active.retiredSessions = [
      {
        id: "retired",
        backend: "pi",
        model,
        sessionId: null,
        sessionFile: null,
        acpSessionIds: [acpId],
        clearedAt: Date.now(),
        lastPromptTokens: null,
      },
    ];
    const ref = seedPrune({
      ageDays: 10,
      extraWs: [usageWorkspace("ws-active", null, [active])],
    });
    keep(ref);
    saveWorkspace(ref.base, usageWorkspace("ws-active", null));
    withLedger(ref.base, (db) =>
      db.prepare("INSERT OR IGNORE INTO usage_workspace VALUES('pi',?,'ws-active')").run(piId),
    );
    keep(ref);
    withLedger(ref.base, (db) => {
      db.prepare("DELETE FROM usage_workspace WHERE source='pi' AND workspace='ws-active'").run();
      db.prepare("DELETE FROM observations WHERE source='acp' AND session=? AND id='0'").run(acpId);
    });
    keep(ref);
  });

  it("fails closed on corrupt/symlinked sessions.json, rejects symlinked brain dirs, and tolerates missing brain dir", () => {
    const { base, layout, file, brainDir, old } = seedPrune({
      ageDays: 10,
      lastActive: Date.now(),
    });
    mkdirSync(brainDir, { recursive: true });
    expect(syncAcp(base)).toBe(0);
    writeFileSync(registry, "{bad-json");
    withLedger(base, (db) => pruneArchivedAcp(base, db));
    expect(existsSync(file) && existsSync(brainDir)).toBe(true);
    expect(readFileSync(registry, "utf8")).toBe("{bad-json");

    if (process.platform !== "win32") {
      const body = JSON.stringify([{ piSessionId: piId, acpSessionId: acpId, lastActive: +old }]);
      const extReg = join(home, "ext-sessions.json");
      writeFileSync(extReg, body);
      rmSync(registry);
      symlinkSync(extReg, registry);
      withLedger(base, (db) => pruneArchivedAcp(base, db));
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(extReg, "utf8")).toBe(body);

      const extBrain = join(home, "ext-brain");
      mkdirSync(extBrain, { recursive: true });
      writeFileSync(join(extBrain, "secret.txt"), "keep");
      rmSync(brainDir, { recursive: true, force: true });
      symlinkSync(extBrain, brainDir);
      rmSync(registry);
      writeFileSync(registry, body);
      expect(syncAcp(base)).toBe(0);
      expect(existsSync(file)).toBe(false);
      expect(lstatSync(brainDir).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(extBrain, "secret.txt"), "utf8")).toBe("keep");
    }

    rmSync(layout.acpBrainDir, { recursive: true, force: true });
    const noBrain = seedPrune({ ws: "ws-second", pi: otherPi, acp: otherAcp, ageDays: 10 });
    expect(syncAcp(noBrain.base)).toBe(0);
    expect(existsSync(noBrain.file)).toBe(process.platform === "win32");
  });

  it("requires an old archive, complete cursor, unlocked DB and stale or absent registry binding", () => {
    const base = join(home, ".yaat"),
      ws = "ws-sample";
    const sessions = join(base, "logs/pi-sessions", ws);
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `sample_${piId}.jsonl`),
      JSON.stringify({ type: "session", version: 3, id: piId }) + "\n",
    );
    const file = createDb(acpId, [[1, metadata(42, 0, scalar(2, 5))]]);
    const meta = file.slice(0, -3) + ".meta";
    writeFileSync(meta, "");
    const old = new Date(Date.now() - 40 * 86400_000);
    for (const f of [file, meta]) utimesSync(f, old, old);
    saveIndex(base, [ws]);
    const archive = (archivedAt: number | null) =>
      saveWorkspace(base, usageWorkspace(ws, archivedAt));
    archive(+old);
    expect(syncAcp(base)).toBe(0);
    expect(existsSync(file)).toBe(true);
    writeRegistry([]);
    archive(null);
    syncAcp(base);
    expect(existsSync(file)).toBe(true);
    archive(+old);
    for (const [partial, idx] of [
      [1, 1],
      [0, 0],
    ]) {
      withLedger(base, (db) =>
        db.prepare("UPDATE acp_cursor SET partial=?, idx=?").run(partial, idx),
      );
      syncAcp(base);
      expect(existsSync(file)).toBe(true);
    }
    withLedger(base, (db) => db.exec("UPDATE acp_cursor SET idx=1"));
    const locked = new DatabaseSync(file);
    locked.exec("BEGIN IMMEDIATE");
    try {
      syncAcp(base);
      expect(existsSync(file)).toBe(true);
    } finally {
      locked.close();
    }
    const other = createDb(otherAcp, []);
    const nonUuid = join(conversations, "unknown.db");
    writeFileSync(nonUuid, "");
    if (process.platform !== "win32") {
      symlinkSync(other, file + "-wal");
      syncAcp(base);
      expect(existsSync(file)).toBe(true);
      rmSync(file + "-wal");
    }
    // Copy a quiescent, committed WAL before its last connection checkpoints it.
    const staged = join(home, "staged.db");
    copyFileSync(file, staged);
    {
      using writer = new DatabaseSync(staged);
      writer.exec(
        "PRAGMA journal_mode=WAL; INSERT INTO gen_metadata SELECT 2,data,size FROM gen_metadata WHERE idx=1",
      );
      for (const suffix of ["", "-wal", "-shm"]) {
        copyFileSync(staged + suffix, file + suffix);
        utimesSync(file + suffix, old, old);
      }
    }
    const wal = readFileSync(file + "-wal");
    syncAcp(base);
    expect(readFileSync(file + "-wal")).toEqual(wal);
    writeRegistry([{ piSessionId: piId, acpSessionId: acpId }]);
    expect(syncAcp(base)).toBe(0);
    writeRegistry([]);
    rmSync(registry);
    for (const f of [file, file + "-wal", file + "-shm"])
      if (existsSync(f)) utimesSync(f, old, old);
    const { acpGeminiDir } = yaatLayout(base);
    const externalAcpHome = join(home, "external-acp-home");
    renameSync(acpGeminiDir, externalAcpHome);
    symlinkSync(externalAcpHome, acpGeminiDir, "junction");
    syncAcp(base);
    expect(existsSync(file)).toBe(true);
    rmSync(acpGeminiDir);
    renameSync(externalAcpHome, acpGeminiDir);
    syncAcp(base);
    for (const f of [file, meta, file + "-wal", file + "-shm"])
      expect(existsSync(f)).toBe(process.platform === "win32");
    expect(existsSync(other)).toBe(true);
    expect(existsSync(nonUuid)).toBe(true);
    expect(syncAcp(base)).toBe(0);
  });
});

describe("late-step repair for split commits", () => {
  const setupManaged = () => {
    const base = join(home, ".yaat");
    const sessions = join(base, "logs/pi-sessions/ws-sample");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `sample_${piId}.jsonl`),
      JSON.stringify({ type: "session", version: 3, id: piId }) + "\n",
    );
    return base;
  };

  const cursor = (base: string) =>
    withLedger(base, (db) => db.prepare("SELECT idx, partial, generation FROM acp_cursor").get());

  const metaStep = (step: number) =>
    Buffer.concat([
      nested(
        1,
        nested(4, scalar(2, 120), scalar(3, 45), scalar(5, 300)),
        nested(19, Buffer.from("gemini-4-neon")),
        nested(21, Buffer.from("Gemini 4 Neon (High)")),
      ),
      nested(2, varint(step)),
    ]);

  const insertStep = (path: string, idx: number, seconds: number, nanos = 0) => {
    using db = new DatabaseSync(path);
    db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB)");
    db.prepare("INSERT INTO steps VALUES (?,?)").run(
      idx,
      nested(7, scalar(1, seconds), ...(nanos ? [scalar(2, nanos)] : [])),
    );
  };

  it("backfills timestamp and clears partial once late step commits", () => {
    const base = setupManaged();
    const path = createDb(acpId, [[0, metaStep(130), 0]]);

    expect(syncAcp(base)).toBe(1);
    expect(cursor(base)).toEqual({ idx: 0, partial: 1, generation: 1 });
    expect(overview(base, { since: 0, until: 100_000, granularity: "hour" }).count).toBe(0);

    insertStep(path, 130, 30, 456_789_123);
    expect(syncAcp(base)).toBe(0);
    expect(cursor(base)).toEqual({ idx: 0, partial: 0, generation: 1 });
    expect(queryUsage(base)).toMatchObject([{ id: "0", timestamp: 30_456, model }]);
    expect(overview(base, { since: 0, until: 100_000, granularity: "hour" }).count).toBe(1);

    withLedger(base, (db) =>
      db.exec(
        "CREATE TRIGGER guard_cursor BEFORE UPDATE ON acp_cursor BEGIN SELECT RAISE(ABORT, 'Unexpected cursor rewrite'); END;",
      ),
    );
    expect(syncAcp(base)).toBe(0);
  });

  it("advances past undated rows, repairs earlier tail rows, and keeps partial when an earlier row was skipped", () => {
    const base = setupManaged();
    const path = createDb(acpId, [
      [0, Buffer.from([10, 9]), 0],
      [1, metaStep(130), 0],
      ...Array.from({ length: 19 }, (_, i): [number, Buffer, number] => [i + 2, metaStep(140), 0]),
    ]);
    insertStep(path, 140, 50);

    expect(syncAcp(base)).toBe(1);
    expect(cursor(base)).toEqual({ idx: 20, partial: 1, generation: 1 });

    insertStep(path, 130, 30);
    expect(syncAcp(base)).toBe(1);
    expect(cursor(base)).toEqual({ idx: 20, partial: 1, generation: 1 });
    const rows = queryUsage(base);
    expect(rows).toHaveLength(20);
    expect(rows.find(({ id }) => id === "1")).toMatchObject({ timestamp: 30_000, model });

    expect(syncAcp(base)).toBe(1);
  });

  it("bounds tail lookup via covering index as orphan rows accumulate and ignores non-numeric live IDs", () => {
    const base = setupManaged();
    const path = createDb(acpId, [
      ...Array.from({ length: 500 }, (_, idx): [number, Buffer, number] => [idx, metaStep(999), 0]),
      ...Array.from({ length: 31 }, (_, i): [number, Buffer, number] => [
        500 + i,
        metaStep(140),
        0,
      ]),
      [531, metaStep(130), 0],
    ]);
    insertStep(path, 140, 50);
    recordUsage(base, {
      ...usageObservation,
      source: "acp",
      sessionId: acpId,
      id: "ccpa-live-1",
      timestamp: null,
      model,
    });

    expect(syncAcp(base)).toBe(1);
    expect(cursor(base)).toEqual({ idx: 531, partial: 1, generation: 1 });
    withLedger(base, (db) => {
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id FROM observations
           WHERE session=? AND unit='inference' AND timestamp IS NULL AND source='acp'
             AND id IN (${Array.from({ length: 32 }, () => "?").join(",")})`,
        )
        .all(acpId, ...Array.from({ length: 32 }, (_, i) => String(531 - i)));
      expect(String(plan[0].detail)).toContain(
        "USING COVERING INDEX observations_session_time (session=? AND unit=? AND timestamp=? AND source=? AND id=?)",
      );
    });

    insertStep(path, 130, 30);
    expect(syncAcp(base)).toBe(1);
    expect(queryUsage(base).find(({ id }) => id === "531")).toMatchObject({
      timestamp: 30_000,
      model,
    });

    expect(syncAcp(base)).toBe(1);
  });
});
