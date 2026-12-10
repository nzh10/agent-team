import { testDirectory } from "./helpers/temp-directory";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";
import type { UsageFilters, UsageObservation, UsageOverview } from "../../../shared/usage";
import { maintainUsageLedger, recordUsage, withLedger } from "../../src/usage/ledger";
import { readUsage, withCompetingWriter, writePricing } from "../usage-fixtures";
import { overview } from "../../src/usage/queries";
import { parseUsageRequest } from "../../src/usage/request";
import { saveIndex, saveWorkspace } from "../../src/workspace/state";

const DAY = 86_400_000;
const since = Date.UTC(2026, 3, 10);
const q: UsageFilters = { since, until: since + 2 * DAY };
const obs: UsageObservation & { channel: string } = {
  id: "response",
  source: "pi",
  sessionId: "session",
  turnId: "turn",
  unit: "inference",
  timestamp: since,
  model: "example",
  channel: "gateway",
  input: 3,
  cacheRead: 96,
  cacheWrite: 1,
  output: 10,
  price: { kind: "unpriced", usd: null },
};
type Bucket = UsageOverview["trend"][number];
const bucket = (
  day: string,
  models: Bucket["models"],
  totals: Partial<Omit<Bucket, "day" | "models">>,
) => ({
  day,
  models,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  prompt: 0,
  other: 0,
  ...totals,
});
let dir: string;
beforeEach(() => {
  dir = testDirectory("yaat-usage-query-");
});

it("aggregates inference only, disjoint counts, and UTC trend buckets", () => {
  for (const fact of [
    obs,
    {
      ...obs,
      id: "next-day",
      timestamp: since + DAY,
      model: null,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    { ...obs, id: "turn", unit: "turn" },
    { ...obs, id: "session", unit: "session" },
    { ...obs, id: "before", timestamp: since - 1 },
    { ...obs, id: "after", timestamp: q.until },
    { ...obs, id: "undated", timestamp: null },
  ] satisfies UsageObservation[])
    recordUsage(dir, fact);
  expect(overview(dir, q)).toEqual({
    count: 2,
    input: 3,
    cacheRead: 96,
    cacheWrite: 1,
    output: 20,
    promptBearing: 1,
    unpriced: 2,
    costs: { reported: null, "channel-estimate": null, "api-equivalent": null },
    availableChannels: ["gateway"],
    sessionRanking: [],
    trend: [
      bucket("2026-04-10", [{ model: "example", tokens: 110 }], {
        input: 3,
        cacheRead: 96,
        cacheWrite: 1,
        output: 10,
        prompt: 100,
      }),
      bucket("2026-04-11", [{ model: null, tokens: 10 }], { output: 10 }),
    ],
    ranking: [
      { model: "example", tokens: 110, calls: 1, cacheRead: 96, prompt: 100 },
      { model: null, tokens: 10, calls: 1, cacheRead: 0, prompt: 0 },
    ],
  });
  expect(() => overview(dir, { ...q, until: q.since })).toThrow(RangeError);
  expect(() => overview(dir, { ...q, until: q.since + 90 * DAY + 1 })).toThrow(RangeError);
});

it("availableChannels includes undated inference facts while dated totals exclude them", () => {
  recordUsage(dir, obs);
  recordUsage(dir, {
    ...obs,
    id: "undated-chan-fact",
    channel: "undated-chan",
    timestamp: null,
    input: 999,
    output: 999,
  });
  const r = overview(dir, q);
  expect(r.availableChannels).toEqual(expect.arrayContaining(["gateway", "undated-chan"]));
  expect(r).toMatchObject({ count: 1, input: 3, cacheRead: 96, output: 10 });
});

it("returns only the top six models without dropping other models from token and cost totals", () => {
  for (let i = 1; i <= 20; i++)
    recordUsage(dir, {
      ...obs,
      id: `m${i}`,
      model: `model-${i}`,
      input: i,
      price:
        i === 1
          ? { kind: "reported", usd: 1 }
          : i === 2
            ? { kind: "channel-estimate", usd: 2 }
            : i === 3
              ? { kind: "api-equivalent", usd: 0.125 }
              : obs.price,
    });
  const r = overview(dir, q);
  expect(r.ranking.map((m) => m.model)).toEqual(
    Array.from({ length: 6 }, (_, i) => `model-${20 - i}`),
  );
  expect(r).toMatchObject({
    count: 20,
    input: 210,
    unpriced: 17,
    costs: { reported: 1, "channel-estimate": 2, "api-equivalent": 0.125 },
  });
});

it("reconciles ranked panel sessions with exact workspace totals, exact channels, and availableChannels", () => {
  const panel = {
    id: "panel",
    name: "Matching archive",
    project: "p",
    hostId: "h",
    cwd: dir,
    agents: [],
    createdAt: since,
    archivedAt: since,
  };
  saveWorkspace(dir, panel);
  saveIndex(dir, [panel.id]);
  const base = { ...obs, source: "codex", model: "example-high" } as const;
  for (const fact of [
    { ...base, workspaceId: "panel" },
    { ...base, id: "second", workspaceId: "panel" },
    { ...base, id: "prefix", sessionId: "session-prefix", workspaceId: "panel-other", output: 75 },
    { ...base, id: "before", workspaceId: "panel", timestamp: since - 1 },
    { ...base, id: "after", workspaceId: "panel", timestamp: q.until },
    { ...base, id: "other-unit", workspaceId: "panel", unit: "turn" },
    { ...base, id: "other-turn", workspaceId: "panel", turnId: "turn-next" },
    { ...base, id: "other-model", workspaceId: "panel", model: "unrelated" },
    { ...base, id: "other-channel", workspaceId: "panel", channel: "gateway-extra" },
    { ...base, id: "other-source", workspaceId: "panel", source: "pi" },
    { ...base, id: "other-session", workspaceId: "panel", sessionId: "foreign" },
  ] satisfies UsageObservation[])
    recordUsage(dir, fact);
  const scope = {
    ...q,
    source: base.source,
    workspace: "panel",
    session: "session",
    turn: base.turnId,
    model: "example",
    channel: base.channel,
  };
  const result = overview(dir, scope);
  expect(result.count).toBe(3);
  expect(result.sessionRanking).toEqual([
    {
      workspaceId: "panel",
      workspaceName: panel.name,
      tokens: 220,
      calls: 2,
      cacheRead: 192,
      prompt: 200,
    },
    { workspaceId: "panel-other", tokens: 175, calls: 1, cacheRead: 96, prompt: 100 },
  ]);
  for (const rank of result.sessionRanking) {
    const exact = overview(dir, { ...scope, workspaceId: rank.workspaceId });
    expect(rank).toMatchObject({
      calls: exact.count,
      tokens: exact.input + exact.cacheRead + exact.cacheWrite + exact.output,
      cacheRead: exact.cacheRead,
      prompt: exact.input + exact.cacheRead + exact.cacheWrite,
    });
  }
  expect(overview(dir, { ...scope, workspaceId: "PANEL" }).count).toBe(0);
  expect(overview(dir, { ...scope, workspace: "unrelated", workspaceId: "panel" }).count).toBe(0);
  recordUsage(dir, { ...base, id: "upper-channel", workspaceId: "panel", channel: "GATEWAY" });
  expect(overview(dir, scope).count).toBe(3);
  expect(overview(dir, { ...scope, channel: "GATEWAY" }).count).toBe(1);
  expect(overview(dir, { ...q, channel: "gate" }).count).toBe(0);
  for (const [channel, n] of [
    ["alpha", 2],
    ["beta", 3],
  ] as const)
    for (let i = 0; i < n; i++)
      recordUsage(dir, { ...obs, id: `${channel}-${i}`, channel, timestamp: since - 1 });
  recordUsage(dir, { ...obs, id: "empty-channel", channel: "", timestamp: since - 1 });
  recordUsage(dir, { ...obs, id: "long-channel", channel: "c".repeat(257), timestamp: since });
  recordUsage(dir, { ...obs, id: "ctrl-channel", channel: "bad\u0007chan", timestamp: since });
  recordUsage(dir, { ...obs, id: "undated-channel", channel: "undatedchan", timestamp: null });
  recordUsage(dir, { ...obs, id: "turn-channel", channel: "turnchan", unit: "turn" });
  const channels = ["gateway", "beta", "alpha", "GATEWAY", "gateway-extra", "undatedchan"];
  expect(overview(dir, scope).availableChannels).toEqual(channels);
  expect(overview(dir, { ...scope, channel: "alpha" }).availableChannels).toEqual(channels);
  for (const ch of channels) {
    const parsed = parseUsageRequest(new URLSearchParams({ channel: ch }));
    expect(parsed.filters.channel).toBe(ch);
  }
  expect(() => overview(dir, { ...scope, channel: "c".repeat(257) })).toThrow(RangeError);
  expect(() => overview(dir, { ...scope, channel: "bad\u0007chan" })).toThrow(RangeError);
  expect(() => overview(dir, { ...scope, channel: "" })).toThrow(RangeError);
});

it("reads only committed facts and prices until collector maintenance replays pending facts and receipts", () => {
  withLedger(dir, () => {});
  writePricing(dir, {
    schedules: [
      {
        channel: obs.channel,
        effective: "2026-04-01",
        input: 1,
        cacheRead: 1,
        cacheWrite: 1,
        output: 1,
      },
    ],
  });
  withCompetingWriter(dir, () => recordUsage(dir, { ...obs, workspaceId: "a" }));
  writePricing(dir, {});
  const scope = { ...q, workspace: "a" };
  expect(overview(dir, scope).count).toBe(0);
  maintainUsageLedger(dir);
  expect(overview(dir, scope).costs).toEqual({
    reported: null,
    "channel-estimate": 0.00011,
    "api-equivalent": null,
  });
  writePricing(dir, {
    receipts: [
      { source: obs.source, sessionId: obs.sessionId, id: obs.id, asOf: "2026-04-11", usd: 0 },
    ],
  });
  expect(overview(dir, scope).costs.reported).toBeNull();
  maintainUsageLedger(dir);
  expect(overview(dir, scope)).toMatchObject({
    count: 1,
    unpriced: 0,
    costs: { reported: 0, "channel-estimate": null },
  });
  writePricing(dir, {});
  expect(overview(dir, scope).costs.reported).toBe(0);
});

it("migrates v0, v1, and v3 JSON ledgers to v4 native columns, spools live writes on v3, and indexes queries", () => {
  for (const legacyVersion of [0, 1] as const) {
    const legacyDir = testDirectory(`yaat-usage-v${legacyVersion}-`);
    const legacyStore = join(legacyDir, "state");
    mkdirSync(legacyStore);
    const old = new DatabaseSync(join(legacyStore, "usage.sqlite"));
    try {
      old.exec(`CREATE TABLE observations (source TEXT, session TEXT, id TEXT, fact TEXT, PRIMARY KEY(source,session,id));
        CREATE TABLE journey (source TEXT, session TEXT, id TEXT, fact TEXT, PRIMARY KEY(source,session,id));
        CREATE TABLE receipts (source TEXT, session TEXT, id TEXT, dated TEXT, usd REAL, PRIMARY KEY(source,session,id));
        PRAGMA user_version=${legacyVersion};`);
      old
        .prepare("INSERT INTO observations VALUES(?,?,?,?)")
        .run(obs.source, obs.sessionId, obs.id, JSON.stringify(obs));
    } finally {
      old.close();
    }
    expect(overview(legacyDir, q)).toMatchObject({ count: 1, cacheRead: 96 });
    expect(
      withLedger(legacyDir, (db) => db.prepare("PRAGMA user_version").get()?.user_version),
    ).toBe(4);
  }

  const v3Store = join(dir, "state");
  mkdirSync(v3Store);
  const v3 = new DatabaseSync(join(v3Store, "usage.sqlite"));
  const minimalFact: UsageObservation = {
    source: "pi",
    sessionId: "s-min",
    unit: "inference",
    id: "min-1",
    timestamp: since,
    model: "example",
    input: 10,
    cacheRead: 20,
    cacheWrite: 0,
    output: 5,
    price: { kind: "unpriced", usd: null },
  };
  const acpFact: UsageObservation = {
    ...obs,
    source: "acp",
    sessionId: "acp-s1",
    piSessionId: "pi-linked-1",
    id: "acp-1",
    channel: "antigravity-acp",
    toolCalls: [{ id: "tc-1", name: "read" }],
  };
  try {
    v3.exec(`
      CREATE TABLE observations (source TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, fact TEXT NOT NULL, PRIMARY KEY (source,session,id));
      ALTER TABLE observations ADD COLUMN timestamp REAL AS (json_extract(fact,'$.timestamp'));
      ALTER TABLE observations ADD COLUMN unit TEXT AS (json_extract(fact,'$.unit'));
      CREATE TABLE acp_cursor (session TEXT PRIMARY KEY, idx INTEGER NOT NULL, partial INTEGER NOT NULL);
      CREATE TABLE acp_cursor_decoder (session TEXT PRIMARY KEY, idx INTEGER NOT NULL, generation INTEGER NOT NULL);
      CREATE TABLE pi_cursor (session TEXT PRIMARY KEY, inode TEXT NOT NULL, offset INTEGER NOT NULL, partial INTEGER NOT NULL);
      CREATE TABLE journey (source TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, fact TEXT NOT NULL, PRIMARY KEY (source,session,id));
      CREATE TABLE receipts (source TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, dated TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (source,session,id));
      CREATE TABLE usage_workspace (source TEXT NOT NULL, session TEXT NOT NULL, workspace TEXT NOT NULL, PRIMARY KEY (source,session,workspace));
      PRAGMA user_version=3;
    `);
    const ins = v3.prepare("INSERT INTO observations(source,session,id,fact) VALUES(?,?,?,?)");
    ins.run(minimalFact.source, minimalFact.sessionId, minimalFact.id, JSON.stringify(minimalFact));
    ins.run(acpFact.source, acpFact.sessionId, acpFact.id, JSON.stringify(acpFact));
    ins.run("pi", "s1", "num-chan", JSON.stringify({ ...obs, id: "num-chan", channel: 42 }));
    ins.run("pi", "s1", "str-42", JSON.stringify({ ...obs, id: "str-42", channel: "42" }));
    ins.run("pi", "s1", "arr-chan", JSON.stringify({ ...obs, id: "arr-chan", channel: ["x"] }));
    ins.run("pi", "s1", "str-arr", JSON.stringify({ ...obs, id: "str-arr", channel: '["x"]' }));
    v3.prepare("INSERT INTO receipts VALUES(?,?,?,?,?)").run(
      "pi",
      "s-min",
      "min-1",
      "2026-04-12",
      0.5,
    );
    v3.prepare("INSERT INTO acp_cursor VALUES(?,?,?)").run("cur-match", 5, 0);
    v3.prepare("INSERT INTO acp_cursor_decoder VALUES(?,?,?)").run("cur-match", 5, 1);
    v3.prepare("INSERT INTO acp_cursor VALUES(?,?,?)").run("cur-mismatch", 7, 0);
    v3.prepare("INSERT INTO acp_cursor_decoder VALUES(?,?,?)").run("cur-mismatch", 6, 1);
  } finally {
    v3.close();
  }

  // Live writes arriving before worker migration must spool to usage-pending/ without upgrading v3.
  const liveFact: UsageObservation = { ...obs, id: "live-during-v3", channel: "live-ch" };
  recordUsage(dir, liveFact);
  {
    using checkV3 = new DatabaseSync(join(v3Store, "usage.sqlite"), { readOnly: true });
    expect(checkV3.prepare("PRAGMA user_version").get()?.user_version).toBe(3);
  }

  const migrated = overview(dir, q);
  expect(migrated.availableChannels).toEqual(["42", '["x"]', "antigravity-acp"]);
  expect(overview(dir, { ...q, channel: "42" }).count).toBe(1);
  expect(overview(dir, { ...q, channel: '["x"]' }).count).toBe(1);
  expect(migrated.costs.reported).toBe(0.5);
  expect(readUsage(dir).some((r) => r.id === "live-during-v3")).toBe(false);

  const rows = readUsage(dir);
  const minRow = rows.find((r) => r.id === "min-1")!;
  expect(minRow).toEqual({
    ...minimalFact,
    price: { kind: "reported", usd: 0.5, asOf: "2026-04-12" },
  });
  expect("channel" in minRow).toBe(false);
  expect("workspaceId" in minRow).toBe(false);
  expect("piSessionId" in minRow).toBe(false);
  expect("piMessageKey" in minRow).toBe(false);
  expect("turnId" in minRow).toBe(false);
  expect("toolCalls" in minRow).toBe(false);

  const acpRow = rows.find((r) => r.id === "acp-1")!;
  expect(acpRow).toEqual(acpFact);
  expect("asOf" in acpRow.price).toBe(false);

  writePricing(dir, {
    schedules: [
      {
        channel: "antigravity-acp",
        effective: "2026-04-01",
        input: 1,
        cacheRead: 1,
        cacheWrite: 1,
        output: 1,
      },
    ],
  });
  maintainUsageLedger(dir);
  maintainUsageLedger(dir);
  expect(readUsage(dir).filter((r) => r.id === "live-during-v3")).toEqual([liveFact]);
  expect(readUsage(dir).find((r) => r.id === "acp-1")?.price).toEqual({
    kind: "channel-estimate",
    usd: 0.00011,
    asOf: "2026-04-01",
  });

  withLedger(dir, (db) => {
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('journey','acp_cursor_decoder')",
        )
        .all(),
    ).toEqual([]);
    expect(
      db.prepare("SELECT session, idx, generation FROM acp_cursor ORDER BY session").all(),
    ).toEqual([
      { session: "cur-match", idx: 5, generation: 1 },
      { session: "cur-mismatch", idx: 7, generation: 0 },
    ]);
    const piPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM observations WHERE pi_session_id = ? AND source = 'acp'",
      )
      .all("pi-linked-1");
    expect(String(piPlan[0].detail)).toContain("USING INDEX observations_pi_session");
    const chPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT channel FROM observations WHERE unit = 'inference' AND channel IS NOT NULL AND channel != '' GROUP BY channel",
      )
      .all();
    expect(String(chPlan[0].detail)).toContain("USING COVERING INDEX observations_unit_channel");
    const unpricedPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT rowid, timestamp, model, channel, input, cache_read, cache_write, output FROM observations WHERE price_kind = 'unpriced' AND timestamp IS NOT NULL AND channel IS NOT NULL",
      )
      .all();
    expect(String(unpricedPlan[0].detail)).toContain("USING INDEX observations_unpriced");
  });
});

it("floors epoch ms to UTC hours across midnight and merges effort variants before selecting the top six", () => {
  const hour = 3_600_000;
  const inputOnly = { ...obs, cacheRead: 0, cacheWrite: 0, output: 0 };
  const models = [
    "family-minimal",
    "family-LOW",
    "family-medium",
    "family-HIGH",
    "family-xhigh",
    "family-max",
    "family",
  ];
  for (const [i, model] of models.entries()) {
    recordUsage(dir, {
      ...inputOnly,
      model,
      id: model,
      timestamp: since + (i === 0 ? DAY - 1 : DAY),
      input: 2,
    });
  }
  for (const [i, model] of ["family-highspeed", "v1", "v2", "v3", null, "v4", "v5"].entries()) {
    recordUsage(dir, {
      ...inputOnly,
      model,
      id: `extra${i}`,
      timestamp: since + DAY + hour - 1,
      input: 10 - i,
    });
  }
  const result = overview(dir, { ...q, granularity: "hour" });
  expect(result.ranking).toEqual([
    { model: "family", tokens: 14, calls: 7, cacheRead: 0, prompt: 14 },
    { model: "family-highspeed", tokens: 10, calls: 1, cacheRead: 0, prompt: 10 },
    { model: "v1", tokens: 9, calls: 1, cacheRead: 0, prompt: 9 },
    { model: "v2", tokens: 8, calls: 1, cacheRead: 0, prompt: 8 },
    { model: "v3", tokens: 7, calls: 1, cacheRead: 0, prompt: 7 },
    { model: null, tokens: 6, calls: 1, cacheRead: 0, prompt: 6 },
  ]);
  expect(result.trend).toEqual([
    bucket("2026-04-10T23:00:00Z", [{ model: "family", tokens: 2 }], { prompt: 2, input: 2 }),
    bucket(
      "2026-04-11T00:00:00Z",
      [
        { model: null, tokens: 6 },
        { model: "family", tokens: 12 },
        { model: "family-highspeed", tokens: 10 },
        { model: "v1", tokens: 9 },
        { model: "v2", tokens: 8 },
        { model: "v3", tokens: 7 },
      ],
      { prompt: 61, input: 61, other: 9 },
    ),
  ]);
  recordUsage(dir, { ...obs, id: "previous-epoch", timestamp: -1 });
  expect(overview(dir, { since: -hour, until: 1, granularity: "hour" }).trend[0]?.day).toBe(
    "1969-12-31T23:00:00Z",
  );
  // UTF-8 byte order (SQLite BINARY): U+FF21 ('Ａ', 0xEF) sorts before U+20000 ('𠀀', 0xF0).
  const uniDir = testDirectory("yaat-usage-utf8-");
  for (const [i, model] of ["a1", "a2", "a3", "a4", "a5"].entries()) {
    recordUsage(uniDir, { ...inputOnly, id: `u${i}`, model, input: 100 });
  }
  recordUsage(uniDir, { ...inputOnly, id: "u-supp", model: "𠀀", input: 50 });
  recordUsage(uniDir, { ...inputOnly, id: "u-bmp", model: "Ａ", input: 50 });
  const uni = overview(uniDir, q);
  expect(uni.ranking.map((r) => r.model)).toEqual(["a1", "a2", "a3", "a4", "a5", "Ａ"]);
  expect(uni.trend[0]?.models.map((m) => m.model)).toEqual(["a1", "a2", "a3", "a4", "a5", "Ａ"]);
  expect(uni.trend[0]?.other).toBe(50);
});

it("matches literal substrings in model, session and workspace without guessing workspaces", () => {
  const active = {
    id: "ws-active",
    name: "Café %_ Active",
    project: "p",
    hostId: "h",
    cwd: dir,
    agents: [],
    createdAt: since,
  };
  const archived = { ...active, id: "ws-old", name: "Prior %_ Work", archivedAt: since };
  saveWorkspace(dir, active);
  saveWorkspace(dir, archived);
  saveIndex(dir, [active.id, archived.id]);
  const first = {
    ...obs,
    model: "Prefix%_Model",
    channel: "EDGE_%West",
    sessionId: "native-SESSION",
    piSessionId: "Parent-ABC",
    workspaceId: archived.id,
  };
  const next = {
    ...first,
    id: "different",
    model: "PrefixXXModel",
    sessionId: "another",
    workspaceId: active.id,
  };
  const own = { ...first, id: "own" };
  recordUsage(dir, first);
  recordUsage(dir, own);
  recordUsage(dir, next);
  const scope = {
    ...q,
    model: "%_mOD",
    channel: "EDGE_%West",
    session: "ve-sess",
    workspace: "OR %_ WO",
  };
  expect(overview(dir, scope).count).toBe(2);
  expect(overview(dir, { ...scope, channel: "e_%w" }).count).toBe(0);
  expect(overview(dir, { ...scope, channel: "edge_%west" }).count).toBe(0);
  expect(overview(dir, { ...q, workspace: "CAFÉ %_" }).count).toBe(1);
  expect(overview(dir, { ...q, workspace: "WS-OL" }).count).toBe(2);
  expect(overview(dir, { ...scope, workspace: "%_no" }).count).toBe(0);
  expect(overview(dir, { ...scope, turn: "TURN" }).count).toBe(0);
  expect(overview(dir, { ...scope, turn: "ur" }).count).toBe(0);
  expect(overview(dir, { ...scope, turn: "turn" }).count).toBe(2);
});
