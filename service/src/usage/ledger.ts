import { readFileSync, readSync, readdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { yaatLayout, ensurePrivateDir, openPrivateDatabase } from "../storage/layout";
import { writeAtomicJson } from "../storage/atomic-write";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { UsageObservation, UsagePrice } from "../../../shared/usage";
import { loadUsagePricing, type UsagePricingConfig } from "../config/config";
import { readRegularUnderRoot, withReadOnlySqliteUnderRoot } from "../storage/regular";
import { channelEstimate } from "./pricing";
const prep = (db: DatabaseSync, sql: string) => db.prepare(sql);
const SCHEMA_VERSION = 4;
const SQLITE_MAGIC = "SQLite format 3\0";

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

export function hasLegacyUsageSchema(baseDir: string): boolean {
  try {
    const { root, usageFile } = yaatLayout(baseDir);
    return readRegularUnderRoot(root, usageFile, (fd) => {
      const header = Buffer.alloc(100);
      const n = readSync(fd, header, 0, 100, 0);
      if (n < 100 || header.toString("ascii", 0, 16) !== SQLITE_MAGIC) return false;
      return header.readUInt32BE(60) < SCHEMA_VERSION;
    });
  } catch {
    return false;
  }
}

export function withLedger<T>(
  baseDir: string,
  work: (db: DatabaseSync) => T,
  opts?: { migrateTimeoutMs?: number; allowLegacyUpgrade?: boolean },
): T {
  const { root, usageFile } = yaatLayout(baseDir);
  const db = openPrivateDatabase(usageFile, undefined, root);
  try {
    db.exec("PRAGMA busy_timeout=50");
    if (schemaVersion(db) < SCHEMA_VERSION)
      migrate(db, opts?.migrateTimeoutMs ?? 5000, opts?.allowLegacyUpgrade ?? true);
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
function migrate(db: DatabaseSync, migrateTimeoutMs: number, allowLegacyUpgrade: boolean): void {
  if (!allowLegacyUpgrade && (schemaVersion(db) > 0 || hasObservationsTable(db))) {
    throw new Error("Deferred legacy usage migration");
  }
  if (migrateTimeoutMs > 50) db.exec(`PRAGMA busy_timeout=${migrateTimeoutMs}`);
  let rebuiltLegacy = false;
  try {
    if (schemaVersion(db) === 0) db.exec("PRAGMA journal_mode=WAL");
    db.exec("BEGIN IMMEDIATE");
    try {
      // Recheck under the write lock: both the service and import worker can open a fresh ledger.
      const version = schemaVersion(db);
      const fresh = version === 0 && !hasObservationsTable(db);
      if (fresh) {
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
      } else if (version < SCHEMA_VERSION) {
        if (!allowLegacyUpgrade) throw new Error("Deferred legacy usage migration");
        rebuiltLegacy = true;
        db.exec(`
          CREATE TABLE IF NOT EXISTS acp_cursor (session TEXT PRIMARY KEY, idx INTEGER NOT NULL, partial INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE IF NOT EXISTS pi_cursor (session TEXT PRIMARY KEY, inode TEXT NOT NULL, offset INTEGER NOT NULL, partial INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS receipts (source TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, dated TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (source,session,id));
          CREATE TABLE IF NOT EXISTS usage_workspace (source TEXT NOT NULL, session TEXT NOT NULL, workspace TEXT NOT NULL, PRIMARY KEY (source,session,workspace));
          CREATE INDEX IF NOT EXISTS usage_workspace_workspace ON usage_workspace(workspace,source,session);
        `);
        const cursorCols = db.prepare("PRAGMA table_info(acp_cursor)").all();
        if (!cursorCols.some((c) => c.name === "generation")) {
          db.exec("ALTER TABLE acp_cursor ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;");
        }
        const hasDecoder = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acp_cursor_decoder'")
          .get();
        if (hasDecoder) {
          db.exec(`
            UPDATE acp_cursor
            SET generation = COALESCE(
              (SELECT d.generation FROM acp_cursor_decoder d
               WHERE d.session = acp_cursor.session AND d.idx = acp_cursor.idx),
              0
            );
            DROP TABLE acp_cursor_decoder;
          `);
        }
        db.exec(`
          DROP TABLE IF EXISTS journey;
          CREATE TABLE observations_v4 ${OBSERVATIONS_SCHEMA};
          WITH src AS MATERIALIZED (
            SELECT rowid, source, session, id, CASE WHEN json_valid(fact) THEN jsonb(fact) END AS f
            FROM observations
            WHERE source IS NOT NULL AND session IS NOT NULL AND id IS NOT NULL
          )
          INSERT INTO observations_v4 (
            source, session, id, unit, timestamp, model, channel,
            input, cache_read, cache_write, output,
            price_kind, price_usd, price_as_of,
            workspace_id, pi_session_id, pi_message_key, turn_id, tool_calls
          )
          SELECT
            source,
            session,
            id,
            CASE WHEN json_type(f,'$.unit')='text' THEN json_extract(f,'$.unit') ELSE '' END,
            CASE WHEN json_type(f,'$.timestamp') IN ('integer','real') THEN json_extract(f,'$.timestamp') END,
            CASE WHEN json_type(f,'$.model')='text' THEN json_extract(f,'$.model') END,
            CASE WHEN json_type(f,'$.channel')='text' THEN json_extract(f,'$.channel') END,
            CASE WHEN json_type(f,'$.input')='integer' THEN json_extract(f,'$.input') ELSE 0 END,
            CASE WHEN json_type(f,'$.cacheRead')='integer' THEN json_extract(f,'$.cacheRead') ELSE 0 END,
            CASE WHEN json_type(f,'$.cacheWrite')='integer' THEN json_extract(f,'$.cacheWrite') ELSE 0 END,
            CASE WHEN json_type(f,'$.output')='integer' THEN json_extract(f,'$.output') ELSE 0 END,
            CASE WHEN json_type(f,'$.price.kind')='text' THEN json_extract(f,'$.price.kind') ELSE 'unpriced' END,
            CASE WHEN json_type(f,'$.price.usd') IN ('integer','real') THEN json_extract(f,'$.price.usd') END,
            CASE WHEN json_type(f,'$.price.asOf')='text' THEN json_extract(f,'$.price.asOf') END,
            CASE WHEN json_type(f,'$.workspaceId')='text' THEN json_extract(f,'$.workspaceId') END,
            CASE WHEN json_type(f,'$.piSessionId')='text' THEN json_extract(f,'$.piSessionId') END,
            CASE WHEN json_type(f,'$.piMessageKey')='text' THEN json_extract(f,'$.piMessageKey') END,
            CASE WHEN json_type(f,'$.turnId')='text' THEN json_extract(f,'$.turnId') END,
            CASE WHEN json_type(f,'$.toolCalls')='array' THEN json_extract(f,'$.toolCalls') END
          FROM src
          ORDER BY rowid;
          DROP TABLE observations;
          ALTER TABLE observations_v4 RENAME TO observations;
          ${OBSERVATIONS_INDEXES}
          PRAGMA user_version=${SCHEMA_VERSION};
        `);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    if (migrateTimeoutMs > 50) db.exec("PRAGMA busy_timeout=50");
  }
  if (rebuiltLegacy) {
    // Reclaim freed v3 JSON blob pages when uncontended; skip cleanly if a reader holds a lock.
    try {
      db.exec("VACUUM");
    } catch {}
  }
}
export function insertObservation(
  db: DatabaseSync,
  obs: UsageObservation,
  prices: UsagePricingConfig,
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
        const price = channelEstimate(repaired, prices) ?? repaired.price;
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
  const price = channelEstimate(obs, prices);
  insertLive(db, price ? { ...obs, price } : obs);
}
export function recordUsage(baseDir: string, obs: UsageObservation): void {
  try {
    const price = channelEstimate(obs, () => loadUsagePricing(baseDir));
    if (price) obs = { ...obs, price };
  } catch {}
  storeLive(baseDir, obs);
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
    // Keep live writes non-blocking: spool to pending files if an existing legacy DB needs upgrade.
    withLedger(baseDir, (db) => insertLive(db, fact), {
      migrateTimeoutMs: 50,
      allowLegacyUpgrade: false,
    });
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
function priceUnpriced(db: DatabaseSync, prices: UsagePricingConfig): void {
  if (!prices.schedules.length) return;
  const rows = db
    .prepare(
      `SELECT rowid, timestamp, model, channel, input, cache_read, cache_write, output
       FROM observations
       WHERE price_kind = 'unpriced' AND timestamp IS NOT NULL AND channel IS NOT NULL`,
    )
    .all();
  if (!rows.length) return;
  const updates: [string, number | null, string | null, number | bigint][] = [];
  for (const row of rows) {
    const price = channelEstimate(
      {
        timestamp: Number(row.timestamp),
        model: row.model === null ? null : String(row.model),
        channel: String(row.channel),
        input: Number(row.input),
        cacheRead: Number(row.cache_read),
        cacheWrite: Number(row.cache_write),
        output: Number(row.output),
        price: { kind: "unpriced", usd: null },
      },
      prices,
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
export function maintainUsageLedger(baseDir: string, prices = loadUsagePricing(baseDir)): void {
  withLedger(baseDir, (db) => {
    recover(baseDir, db);
    priceUnpriced(db, prices);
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
