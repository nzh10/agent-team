import fs, { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { testDirectory } from "./helpers/temp-directory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  queryUsage,
  readUsage,
  usageObservation as obs,
  withCompetingWriter,
  writePricing,
} from "../usage-fixtures";
import { recordUsage, withLedger } from "../../src/usage/ledger";
import { syncSources } from "../../src/usage/sync";
import type { UsageObservation } from "../../../shared/usage";

let dir: string;
beforeEach(() => {
  dir = testDirectory("yaat-usage-");
});
const rate = {
  channel: "gateway",
  effective: "2026-01-01",
  input: 2,
  cacheRead: 0.1,
  cacheWrite: 2,
  output: 10,
};
const estimate = (usd: number, asOf: string) => ({ kind: "channel-estimate", usd, asOf });

describe("durable usage", () => {
  it("preserves live-only observations across a competing writer and reopen", () => {
    withLedger(dir, () => {});
    const fact = { ...obs, source: "codex" as const };
    withCompetingWriter(dir, () => {
      recordUsage(dir, fact);
    });
    expect(queryUsage(dir)).toEqual([fact]);
    expect(queryUsage(dir)).toEqual([fact]);
  });
  it("preserves all tokens despite invalid pricing and deduplicates on reopen", () => {
    writePricing(dir, { schedules: 1 });
    recordUsage(dir, obs);
    expect(readUsage(dir)).toEqual([obs]);
    writePricing(dir, {});
    recordUsage(dir, obs);
    expect(readUsage(dir)).toEqual([obs]);
  });
  it("selects the newest applicable exact family before the newest channel fallback", () => {
    const neon = {
      ...rate,
      model: "Gemini-4-Neon-Max",
      effective: "2026-02-01",
      input: 3,
      cacheRead: 0.15,
      cacheWrite: 0,
      output: 15,
    };
    const newer = { ...neon, effective: "2026-12-01", input: 6, cacheRead: 0.3, output: 30 };
    writePricing(dir, {
      schedules: [neon, rate, newer, { ...rate, effective: "2026-11-01", input: 4 }],
    });
    const counts = {
      input: 1_000_000,
      cacheRead: 2_000_000,
      cacheWrite: 3_000_000,
      output: 4_000_000,
    };
    const cases = [
      [
        "2026-01-31",
        "Gemini-4-Neon-High",
        "gateway",
        { kind: "channel-estimate", usd: 48.2, asOf: "2026-01-01" },
      ],
      [
        "2026-11-30",
        "gEMINI-4-neon-xHIGH",
        "gateway",
        { kind: "channel-estimate", usd: 63.3, asOf: "2026-02-01" },
      ],
      [
        "2026-12-01",
        "gemini-4-neon-low",
        "gateway",
        { kind: "channel-estimate", usd: 126.6, asOf: "2026-12-01" },
      ],
      [
        "2026-12-01",
        "gemini-4-neon-custom-high",
        "gateway",
        { kind: "channel-estimate", usd: 50.2, asOf: "2026-11-01" },
      ],
      [
        "2026-12-01",
        "prefix-gemini-4-neon",
        "gateway",
        { kind: "channel-estimate", usd: 50.2, asOf: "2026-11-01" },
      ],
      [
        "2026-12-01",
        "provider/gemini-4-neon",
        "gateway",
        { kind: "channel-estimate", usd: 50.2, asOf: "2026-11-01" },
      ],
      ["2026-12-01", null, "gateway", { kind: "channel-estimate", usd: 50.2, asOf: "2026-11-01" }],
      [
        "2026-12-01",
        "gemini-4-neon",
        "Gateway",
        { kind: "api-equivalent", usd: 63.3, asOf: "2026-11-18" },
      ],
      [
        "2025-12-31",
        "gemini-4-neon",
        "gateway",
        { kind: "api-equivalent", usd: 63.3, asOf: "2026-11-18" },
      ],
      [null, "gemini-4-neon", "gateway", { kind: "unpriced", usd: null }],
    ] as const;
    for (const [i, [day, model, channel]] of cases.entries())
      recordUsage(dir, {
        ...obs,
        ...counts,
        id: String(i),
        timestamp: day === null ? null : Date.parse(day),
        model,
        channel,
      });
    expect(readUsage(dir).map(({ price }) => price)).toEqual(cases.map(([, , , price]) => price));
  });

  it("sync prices existing unpriced facts in place without overwriting priced facts or mixing units", () => {
    const facts: UsageObservation[] = [
      { ...obs, model: "family-minimal", cacheWrite: 400, workspaceId: "ws" },
      { ...obs, id: "turn", unit: "turn", price: { kind: "reported", usd: 0 } },
      { ...obs, id: "session", unit: "session", price: { kind: "api-equivalent", usd: 3 } },
    ];
    for (const fact of facts) recordUsage(dir, fact);
    const fallback = { ...rate, effective: "2026-04-01", input: 1, output: 8 };
    const schedule = { ...fallback, model: "family" };
    writePricing(dir, { schedules: [schedule] });
    expect(readUsage(dir)).toEqual(facts);
    expect(syncSources(dir)).toBe(0);
    const expected = [
      { ...facts[0], price: estimate(0.0028, schedule.effective) },
      ...facts.slice(1),
    ];
    expect(readUsage(dir)).toEqual(expected);

    writePricing(dir, { schedules: [{ ...schedule, input: 2 }, fallback] });
    expect(syncSources(dir)).toBe(0);
    const catalog = { ...facts[2], id: "new-catalog" };
    recordUsage(dir, catalog);
    expect(readUsage(dir)).toEqual([...expected, catalog]);
  });

  it("freezes a dated channel estimate; an exact receipt replaces it without adding requests", () => {
    writePricing(dir, { schedules: [rate] });
    recordUsage(dir, obs);
    const priced = { ...obs, price: estimate(0.00305, rate.effective) };
    expect(readUsage(dir)).toEqual([priced]);
    writePricing(dir, {});
    recordUsage(dir, obs);
    expect(readUsage(dir)).toEqual([priced]);
    const { source, sessionId, id } = obs;
    const receipt = { source, sessionId, id, asOf: "2026-05-01", usd: 0.007 };
    writePricing(dir, { receipts: [receipt] });
    const reported = { ...obs, price: { kind: "reported", usd: receipt.usd, asOf: receipt.asOf } };
    expect(queryUsage(dir)).toEqual([reported]);
    writePricing(dir, {});
    expect(queryUsage(dir)).toEqual([reported]);
  });
});

describe("Codex native usage reconciliation", () => {
  const tid = (n: string) => `01a20000-0000-7000-8000-0000000000${n}`;
  const [T1, T2, T3, T4, T5, PARENT] = ["01", "02", "03", "04", "05", "ff"].map(tid);
  const rel = (id: string) => `sessions/2026/12/15/rollout-2026-12-15T00-00-00-${id}.jsonl`;
  const meta = (id: string) => ({
    type: "session_meta",
    payload: { id, model_provider: "openai" },
  });
  const tc = (model: string, turn_id?: string) => ({
    type: "turn_context",
    payload: turn_id ? { turn_id, model } : { model },
  });
  let codexHome: string;

  beforeEach(() => {
    codexHome = testDirectory("yaat-codex-home-");
    vi.stubEnv("CODEX_HOME", codexHome);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const writeRollout = (root: string, id: string, rows: unknown[], trail = "\n") => {
    const file = join(root, rel(id));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + trail);
  };
  const writeStateDb = (
    root: string,
    rows: Array<Record<string, string | null | undefined>>,
    schema = "CREATE TABLE threads(id TEXT, rollout_path TEXT, model TEXT, model_provider TEXT)",
  ) => {
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    try {
      db.exec(schema);
      const cols = db
        .prepare("PRAGMA table_info(threads)")
        .all()
        .map((c) => String(c.name));
      const stmt = db.prepare(
        `INSERT INTO threads(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
      );
      for (const row of rows) stmt.run(...cols.map((c) => row[c] ?? null));
    } finally {
      db.close();
    }
  };
  const dbRow = (id: string, model: string, rollout_path = join(codexHome, rel(id))) => ({
    id,
    rollout_path,
    model,
    model_provider: "openai",
  });
  const seed = (
    id: string,
    sessionId: string,
    turnId: string,
    model: string | null,
    channel?: string,
  ) =>
    recordUsage(dir, {
      ...obs,
      source: "codex",
      id,
      sessionId,
      turnId,
      model,
      channel,
      timestamp: Date.parse("2026-06-01T00:00:00Z"),
      input: 1_000_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 500_000,
    });

  it("reconciles per-turn, forked, single-model, and deleted-rollout rows before pricing", () => {
    writeRollout(codexHome, T1, [
      meta(T1),
      tc("gpt-6.3-astra", "turn-a"),
      tc("gpt-6-luna", "turn-b"),
    ]);
    writeRollout(codexHome, T2, [
      meta(T2),
      meta(PARENT),
      tc("gpt-6.3-astra", "parent-turn"),
      tc("gpt-6-luna", "child-turn"),
    ]);
    writeRollout(codexHome, T3, [meta(T3), tc("gpt-6.2-astra")]);
    writeStateDb(codexHome, [
      dbRow(T1, "gpt-6-luna"),
      dbRow(T2, "gpt-6-luna"),
      dbRow(T3, "gpt-6.2-astra"),
      dbRow(T4, "gpt-6.2-sol"),
    ]);
    // Seed before pricing so every row starts unpriced and proves repair runs before priceUnpriced.
    seed("t1-a", T1, "turn-a", null);
    seed("t1-b", T1, "turn-b", null, "openai");
    seed("t1-x", T1, "turn-unknown", null);
    seed("t1-keep", T1, "turn-b", "custom-model");
    seed("t2-child", T2, "child-turn", null);
    seed("t2-other", T2, "other-turn", null);
    seed("t3-single", T3, "turn-any", null);
    seed("t4-db", T4, "turn-gone", null);
    seed("t5-none", T5, "turn-none", null);

    const base = { channel: "openai", effective: "2026-01-01", cacheRead: 0, cacheWrite: 0 };
    writePricing(dir, {
      schedules: [
        { ...base, input: 1, output: 1 },
        { ...base, model: "gpt-6-luna", input: 10, output: 20 },
      ],
    });
    expect(syncSources(dir)).toBe(0);
    const byId = new Map(readUsage(dir).map((r) => [r.id, r]));
    const row = (id: string) => {
      const r = byId.get(id)!;
      return [r.model, r.channel ?? null, r.price.usd];
    };
    expect(row("t1-a")).toEqual(["gpt-6.3-astra", "openai", 1.5]);
    expect(row("t1-b")).toEqual(["gpt-6-luna", "openai", 20]);
    expect(row("t1-x")).toEqual([null, "openai", 1.5]);
    expect(row("t1-keep")).toEqual(["custom-model", "openai", 1.5]);
    expect(row("t2-child")).toEqual(["gpt-6-luna", "openai", 20]);
    expect(row("t2-other")).toEqual([null, "openai", 1.5]);
    expect(row("t3-single")).toEqual(["gpt-6.2-astra", "openai", 1.5]);
    expect(row("t4-db")).toEqual(["gpt-6.2-sol", "openai", 1.5]);
    expect(row("t5-none")).toEqual([null, null, null]);
  });

  it("fails closed on foreign meta, bad paths, duplicate rows, minimal schema, and partial tails", () => {
    writeRollout(codexHome, T1, [meta(PARENT), tc("gpt-6.3-astra", "t1")]);
    writeRollout(codexHome, T5, [meta(T5), tc("gpt-6.2-astra"), tc("gpt-6-luna")], "");
    writeStateDb(codexHome, [
      dbRow(T1, "gpt-6.3-astra"),
      dbRow(T2, "gpt-6.3-astra", `${codexHome}/sessions/../${rel(T2)}`),
      dbRow(T3, "gpt-6.3-astra"),
      dbRow(T3, "gpt-6-luna"),
      dbRow(T5, "gpt-6.2-astra"),
    ]);
    for (const id of [T1, T2, T3]) seed(`obs-${id}`, id, "t1", null);
    seed("obs-partial", T5, "turn-unmatched", null);
    expect(syncSources(dir)).toBe(0);
    for (const row of readUsage(dir)) expect(row.model).toBeNull();
    expect(readUsage(dir).find((r) => r.id === "obs-partial")?.channel).toBe("openai");

    const minimalHome = testDirectory("yaat-codex-min-");
    vi.stubEnv("CODEX_HOME", minimalHome);
    writeStateDb(minimalHome, [{ id: T4 }], "CREATE TABLE threads(id TEXT)");
    seed("obs-min", T4, "t1", null);
    expect(syncSources(dir)).toBe(0);
    expect(readUsage(dir).find((r) => r.id === "obs-min")?.model).toBeNull();
  });

  it("performs zero Codex host I/O when no incomplete Codex rows exist", () => {
    writeStateDb(codexHome, [dbRow(T1, "gpt-6.3-astra")]);
    seed("complete", T1, "t1", "gpt-6.3-astra", "openai");
    const spies = [
      vi.spyOn(fs, "openSync"),
      vi.spyOn(fs, "lstatSync"),
      vi.spyOn(fs, "statSync"),
      vi.spyOn(fs, "existsSync"),
      vi.spyOn(fs, "readdirSync"),
      vi.spyOn(fs, "realpathSync"),
      vi.spyOn(fs.realpathSync, "native"),
    ];
    expect(syncSources(dir)).toBe(0);
    expect(
      spies
        .flatMap((s) => s.mock.calls.map(([p]) => String(p)))
        .filter((p) => p.startsWith(codexHome)),
    ).toEqual([]);
  });
});
