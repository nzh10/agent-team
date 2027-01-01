import { readFileSync, readdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { yaatLayout, ensurePrivateDir, openPrivateDatabase } from "../storage/layout";
import { writeAtomicJson } from "../storage/atomic-write";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  MEMORY_USAGE_ROLES,
  type MemoryUsageEvent,
  type MemoryUsageSink,
  type UsageObservation,
  type UsagePrice,
} from "../../../shared/usage";
import { loadUsagePricing, type UsagePricingConfig } from "../config/config";
import { withReadOnlySqliteUnderRoot } from "../storage/regular";
import { channelEstimate } from "./pricing";
import { loadMergedPricingCatalog, type PricingCatalog } from "./pricing-catalog";
import { isValidUsageFilterValue } from "./request";
const prep = (db: DatabaseSync, sql: string) => db.prepare(sql);
const SCHEMA_VERSION = 4;

const OBSERVATIONS_SCHEMA = `(
  source TEXT NOT NULL,
  session TEXT NOT NULL,
  id TEXT NOT NULL,
  unit TEXT NOT NULL,
  timestamp REAL,
  model TEXT,
  channel TEXT,
  input INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output INTEGER NOT NULL,
  price_kind TEXT NOT NULL,
  price_usd REAL,
  price_as_of TEXT,
  workspace_id TEXT,
  pi_session_id TEXT,
  pi_message_key TEXT,
  turn_id TEXT,
  tool_calls TEXT,
  PRIMARY KEY (source, session, id)
)`;

const OBSERVATIONS_INDEXES = `
  CREATE INDEX observations_unit_time ON observations(unit, timestamp, source, session, id);
  CREATE INDEX observations_session_time ON observations(session, unit, timestamp, source, id);
  CREATE INDEX observations_unit_channel ON observations(unit, channel) WHERE channel IS NOT NULL AND channel != '';
  CREATE INDEX observations_pi_session ON observations(pi_session_id, unit, timestamp) WHERE pi_session_id IS NOT NULL;
  CREATE INDEX observations_unpriced ON observations(timestamp, channel) WHERE price_kind = 'unpriced' AND timestamp IS NOT NULL AND channel IS NOT NULL;
`;

export const OBSERVATION_SELECT = `
  observations.source, observations.session, observations.id, observations.unit,
  observations.timestamp, observations.model, observations.channel,
  observations.input, observations.cache_read, observations.cache_write, observations.output,
  observations.price_kind, observations.price_usd, observations.price_as_of,
  observations.workspace_id, observations.pi_session_id, observations.pi_message_key,
  observations.turn_id, observations.tool_calls
`;

export function withLedger<T>(
  baseDir: string,
  work: (db: DatabaseSync) => T,
  opts?: { initTimeoutMs?: number },
): T {
  const { root, usageFile } = yaatLayout(baseDir);
  const db = openPrivateDatabase(usageFile, undefined, root);
  try {
    db.exec("PRAGMA busy_timeout=50");
    if (schemaVersion(db) !== SCHEMA_VERSION) initSchema(db, opts?.initTimeoutMs ?? 5000);
    return work(db);
  } finally {
    db.close();
  }
}
const schemaVersion = (db: DatabaseSync) =>
  Number(db.prepare("PRAGMA user_version").get()?.user_version);
const hasObservationsTable = (db: DatabaseSync) =>
  Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observations'").get(),
  );
function unsupportedSchemaError(version: number): Error {
  return new Error(
    `Unsupported usage ledger schema version ${version} (expected ${SCHEMA_VERSION})`,
  );
}
function initSchema(db: DatabaseSync, initTimeoutMs: number): void {
  if (initTimeoutMs > 50) db.exec(`PRAGMA busy_timeout=${initTimeoutMs}`);
  try {
    const initialVersion = schemaVersion(db);
    if (initialVersion !== 0 || hasObservationsTable(db)) {
      if (initialVersion === SCHEMA_VERSION) return;
      throw unsupportedSchemaError(initialVersion);
    }
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("BEGIN IMMEDIATE");
    try {
      // Recheck under the write lock: both the service and import worker can open a fresh ledger.
      const version = schemaVersion(db);
      if (version === 0 && !hasObservationsTable(db)) {
        db.exec(`
          CREATE TABLE IF NOT EXISTS observations ${OBSERVATIONS_SCHEMA};
          CREATE TABLE IF NOT EXISTS acp_cursor (session TEXT PRIMARY KEY, idx INTEGER NOT NULL, partial INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE IF NOT EXISTS pi_cursor (session TEXT PRIMARY KEY, inode TEXT NOT NULL, offset INTEGER NOT NULL, partial INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS receipts (source TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, dated TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (source,session,id));
          CREATE TABLE IF NOT EXISTS usage_workspace (source TEXT NOT NULL, session TEXT NOT NULL, workspace TEXT NOT NULL, PRIMARY KEY (source,session,workspace));
          CREATE INDEX IF NOT EXISTS usage_workspace_workspace ON usage_workspace(workspace,source,session);
          ${OBSERVATIONS_INDEXES}
          PRAGMA user_version=${SCHEMA_VERSION};
        `);
      } else if (version !== SCHEMA_VERSION) {
        throw unsupportedSchemaError(version);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    if (initTimeoutMs > 50) db.exec("PRAGMA busy_timeout=50");
  }
}
export function insertObservation(
  db: DatabaseSync,
  obs: UsageObservation,
  prices: UsagePricingConfig,
  catalog?: PricingCatalog,
): void {
  const { input, cacheRead, cacheWrite, output } = obs;
  const valid = [input, cacheRead, cacheWrite, output].every(
    (n) => Number.isSafeInteger(n) && n >= 0,
  );
  if (!valid) return;
  if (obs.source === "acp") {
    const prior = prep(
      db,
      `SELECT ${OBSERVATION_SELECT} FROM observations WHERE source='acp' AND session=? AND id=?`,
    ).get(obs.sessionId, obs.id) as ObservationRow | undefined;
    if (prior) {
      const old = observationFromRow(prior);
      const timestamp = old.timestamp ?? obs.timestamp;
      const model = old.model ?? obs.model;
      if (timestamp !== old.timestamp || model !== old.model) {
        const repaired = { ...old, timestamp, model };
        const price = channelEstimate(repaired, prices, catalog) ?? repaired.price;
        prep(
          db,
          `UPDATE observations
           SET timestamp=?, model=?, price_kind=?, price_usd=?, price_as_of=?
           WHERE source='acp' AND session=? AND id=?`,
        ).run(
          timestamp,
          model,
          price.kind,
          price.usd ?? null,
          price.asOf ?? null,
          obs.sessionId,
          obs.id,
        );
      }
      return;
    }
  }
  const price = channelEstimate(obs, prices, catalog);
  insertLive(db, price ? { ...obs, price } : obs);
}
export function recordUsage(baseDir: string, obs: UsageObservation): void {
  try {
    const price = channelEstimate(
      obs,
      () => loadUsagePricing(baseDir),
      () => loadMergedPricingCatalog(baseDir),
    );
    if (price) obs = { ...obs, price };
  } catch {}
  storeLive(baseDir, obs);
}

const MEMORY_USAGE_ROLE_SET = new Set<string>(MEMORY_USAGE_ROLES);

export function normalizeMemoryChannel(baseUrl: string): string | undefined {
  const trimmed = baseUrl.trim();
  if (!trimmed) return undefined;
  try {
    const host = new URL(trimmed).hostname.toLowerCase().replace(/\.+$/, "");
    return host && isValidUsageFilterValue(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

function nonNegSafeInt(value: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.trunc(value);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

/** Record one Memory provider API call into usage.sqlite v4 without throwing or blocking. */
export function recordMemoryUsage(baseDir: string, event: MemoryUsageEvent): void {
  try {
    if (!MEMORY_USAGE_ROLE_SET.has(event.role)) return;
    const input = nonNegSafeInt(event.input);
    const cacheRead = nonNegSafeInt(event.cacheRead);
    const cacheWrite = nonNegSafeInt(event.cacheWrite);
    const output = nonNegSafeInt(event.output);
    if (input === null || cacheRead === null || cacheWrite === null || output === null) return;

    const rawScope = event.scope?.trim() ?? "";
    const rawWorkspaceId = event.workspaceId?.trim() || undefined;
    // Never attach workspaceId unless session scope is explicitly bound to that workspace
    // (`<workspaceId>` or `<workspaceId>:<agentId>`): insertLive inserts into
    // usage_workspace(source, session, workspace) and would pin global or job sessions.
    const scope = rawScope || "global";
    const workspaceId =
      rawWorkspaceId && (scope === rawWorkspaceId || scope.startsWith(`${rawWorkspaceId}:`))
        ? rawWorkspaceId
        : undefined;
    const channel = normalizeMemoryChannel(event.baseUrl);
    const model = event.model?.trim() || null;
    const timestamp =
      event.timestamp !== undefined && Number.isFinite(event.timestamp)
        ? Math.trunc(event.timestamp)
        : Date.now();
    const turnId = event.turnId?.trim() || undefined;

    recordUsage(baseDir, {
      id: randomUUID(),
      source: "memory",
      unit: "memory",
      sessionId: `${event.role}:${scope}`,
      timestamp,
      model,
      ...(channel ? { channel } : {}),
      input,
      cacheRead,
      cacheWrite,
      output,
      ...(workspaceId ? { workspaceId } : {}),
      ...(turnId ? { turnId } : {}),
      price: { kind: "unpriced", usd: null },
    });
  } catch {
    // Memory usage recording is best-effort and must never disrupt memory operations.
  }
}

export function createMemoryUsageSink(baseDir: string): MemoryUsageSink {
  return (event) => recordMemoryUsage(baseDir, event);
}
function insertLive(db: DatabaseSync, fact: UsageObservation) {
  if (fact.workspaceId !== undefined)
    prep(db, "INSERT OR IGNORE INTO usage_workspace(source,session,workspace) VALUES(?,?,?)").run(
      fact.source,
      fact.sessionId,
      fact.workspaceId,
    );
  prep(
    db,
    `INSERT OR IGNORE INTO observations(
      source, session, id, unit, timestamp, model, channel,
      input, cache_read, cache_write, output,
      price_kind, price_usd, price_as_of,
      workspace_id, pi_session_id, pi_message_key, turn_id, tool_calls
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    fact.source,
    fact.sessionId,
    fact.id,
    fact.unit,
    fact.timestamp ?? null,
    fact.model ?? null,
    typeof fact.channel === "string" ? fact.channel : null,
    fact.input,
    fact.cacheRead,
    fact.cacheWrite,
    fact.output,
    fact.price.kind,
    fact.price.usd ?? null,
    fact.price.asOf ?? null,
    fact.workspaceId ?? null,
    fact.piSessionId ?? null,
    fact.piMessageKey ?? null,
    fact.turnId ?? null,
    fact.toolCalls !== undefined ? JSON.stringify(fact.toolCalls) : null,
  );
}
function storeLive(baseDir: string, fact: UsageObservation) {
  try {
    // Keep live writes non-blocking: spool to pending files if the ledger is locked or unavailable.
    withLedger(baseDir, (db) => insertLive(db, fact), { initTimeoutMs: 50 });
  } catch {
    try {
      const { root, usagePendingDir } = yaatLayout(baseDir);
      ensurePrivateDir(usagePendingDir, root);
      writeAtomicJson(join(usagePendingDir, `${randomUUID()}.json`), fact);
    } catch {
      console.warn("[usage] Could not persist native fact or its recovery record");
    }
  }
}
function recover(baseDir: string, db: DatabaseSync) {
  const dir = yaatLayout(baseDir).usagePendingDir;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
    const file = join(dir, name);
    const fact = JSON.parse(readFileSync(file, "utf8")) as UsageObservation;
    if (!("kind" in fact)) insertLive(db, fact);
    // INSERT OR IGNORE also makes a crash between commit and unlink replay-safe.
    unlinkSync(file);
  }
}
function priceUnpriced(
  db: DatabaseSync,
  prices: UsagePricingConfig,
  catalog?: PricingCatalog,
): void {
  const hasCatalog = Boolean(catalog && Object.keys(catalog.models).length > 0);
  if (!prices.schedules.length && !hasCatalog) return;
  // Include channel IS NULL rows so model-only user schedules and catalog rates backfill them too.
  const rows = db
    .prepare(
      `SELECT rowid, timestamp, model, channel, input, cache_read, cache_write, output
       FROM observations
       WHERE price_kind = 'unpriced' AND timestamp IS NOT NULL`,
    )
    .all();
  if (!rows.length) return;
  const updates: [string, number | null, string | null, number | bigint][] = [];
  for (const row of rows) {
    const price = channelEstimate(
      {
        timestamp: Number(row.timestamp),
        model: row.model === null ? null : String(row.model),
        channel: row.channel === null ? undefined : String(row.channel),
        input: Number(row.input),
        cacheRead: Number(row.cache_read),
        cacheWrite: Number(row.cache_write),
        output: Number(row.output),
        price: { kind: "unpriced", usd: null },
      },
      prices,
      catalog,
    );
    if (price)
      updates.push([
        price.kind,
        price.usd ?? null,
        price.asOf ?? null,
        row.rowid as number | bigint,
      ]);
  }
  if (!updates.length) return;
  const update = db.prepare(
    "UPDATE observations SET price_kind=?, price_usd=?, price_as_of=? WHERE rowid=?",
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [kind, usd, asOf, rowid] of updates) update.run(kind, usd, asOf, rowid);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
export function maintainUsageLedger(
  baseDir: string,
  prices = loadUsagePricing(baseDir),
  beforePrice?: (db: DatabaseSync) => void,
  catalog = loadMergedPricingCatalog(baseDir),
): void {
  withLedger(baseDir, (db) => {
    recover(baseDir, db);
    beforePrice?.(db);
    priceUnpriced(db, prices, catalog);
    if (!prices.receipts.length) return;
    const reconcile = db.prepare(`INSERT INTO receipts VALUES(?,?,?,?,?)
      ON CONFLICT(source,session,id) DO UPDATE SET dated=excluded.dated,usd=excluded.usd
      WHERE dated < excluded.dated OR (dated = excluded.dated AND usd <> excluded.usd)`);
    db.exec("BEGIN IMMEDIATE");
    for (const receipt of prices.receipts)
      reconcile.run(receipt.source, receipt.sessionId, receipt.id, receipt.asOf, receipt.usd);
    db.exec("COMMIT");
  });
}
export function withUsageSnapshot<T>(baseDir: string, work: (db: DatabaseSync) => T): T {
  return withLedger(baseDir, (db) => {
    db.exec("BEGIN");
    const result = work(db);
    db.exec("COMMIT");
    return result;
  });
}
type ReadOnlyOpts = { maxSnapshotCopyBytes?: number };
export function readOnlyUsageSnapshot<T>(
  baseDir: string,
  work: (db: DatabaseSync) => T,
  opts?: ReadOnlyOpts,
): { status: "ok"; value: T } | { status: "missing" } | { status: "failed" } {
  const layout = yaatLayout(baseDir);
  let sourceOpened = false;
  try {
    const value = withReadOnlySqliteUnderRoot(layout.root, layout.usageFile, work, {
      ...opts,
      onSourceOpened: () => void (sourceOpened = true),
    });
    return { status: "ok", value };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (!sourceOpened && code === "ENOENT") return { status: "missing" };
    return { status: "failed" };
  }
}
export function withReadOnlyUsageSnapshot<T>(
  baseDir: string,
  work: (db: DatabaseSync) => T,
  opts?: ReadOnlyOpts,
): T | null {
  const result = readOnlyUsageSnapshot(baseDir, work, opts);
  return result.status === "ok" ? result.value : null;
}
export type ObservationRow = {
  source: SQLOutputValue;
  session: SQLOutputValue;
  id: SQLOutputValue;
  unit: SQLOutputValue;
  timestamp: SQLOutputValue;
  model: SQLOutputValue;
  channel: SQLOutputValue;
  input: SQLOutputValue;
  cache_read: SQLOutputValue;
  cache_write: SQLOutputValue;
  output: SQLOutputValue;
  price_kind: SQLOutputValue;
  price_usd: SQLOutputValue;
  price_as_of: SQLOutputValue;
  workspace_id: SQLOutputValue;
  pi_session_id: SQLOutputValue;
  pi_message_key: SQLOutputValue;
  turn_id: SQLOutputValue;
  tool_calls: SQLOutputValue;
  dated?: SQLOutputValue;
  usd?: SQLOutputValue;
};
export function observationFromRow(row: ObservationRow): UsageObservation {
  // The estimate stays in the ledger, but the payable amount is only the matched receipt.
  const price: UsagePrice =
    row.dated !== undefined && row.dated !== null
      ? { kind: "reported", usd: Number(row.usd), asOf: String(row.dated) }
      : {
          kind: String(row.price_kind) as UsagePrice["kind"],
          usd: row.price_usd === null ? null : Number(row.price_usd),
          ...(row.price_as_of !== null ? { asOf: String(row.price_as_of) } : {}),
        };
  return {
    id: String(row.id),
    source: String(row.source) as UsageObservation["source"],
    unit: String(row.unit) as UsageObservation["unit"],
    sessionId: String(row.session),
    timestamp: row.timestamp === null ? null : Number(row.timestamp),
    model: row.model === null ? null : String(row.model),
    input: Number(row.input),
    cacheRead: Number(row.cache_read),
    cacheWrite: Number(row.cache_write),
    output: Number(row.output),
    ...(row.workspace_id !== null ? { workspaceId: String(row.workspace_id) } : {}),
    ...(row.pi_session_id !== null ? { piSessionId: String(row.pi_session_id) } : {}),
    ...(row.pi_message_key !== null ? { piMessageKey: String(row.pi_message_key) } : {}),
    ...(row.channel !== null ? { channel: String(row.channel) } : {}),
    ...(row.turn_id !== null ? { turnId: String(row.turn_id) } : {}),
    ...(row.tool_calls !== null
      ? { toolCalls: JSON.parse(String(row.tool_calls)) as UsageObservation["toolCalls"] }
      : {}),
    price,
  };
}
