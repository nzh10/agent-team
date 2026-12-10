import { readFileSync, readdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { yaatLayout, ensurePrivateDir, openPrivateDatabase } from "../storage/layout";
import { writeAtomicJson } from "../storage/atomic-write";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { UsageObservation, UsagePrice } from "../../../shared/usage";
import { loadUsagePricing, type UsagePricingConfig } from "../config/config";
import { withReadOnlySqliteUnderRoot } from "../storage/regular";
import { channelEstimate } from "./pricing";
const prep = (db: DatabaseSync, sql: string) => db.prepare(sql);
export function withLedger<T>(baseDir: string, work: (db: DatabaseSync) => T): T {
  const { root, usageFile } = yaatLayout(baseDir);
  const db = openPrivateDatabase(usageFile, undefined, root);
  try {
    db.exec("PRAGMA busy_timeout=50");
    if (schemaVersion(db) < 3) migrate(db);
    return work(db);
  } finally {
    db.close();
  }
}
const schemaVersion = (db: DatabaseSync) =>
  Number(db.prepare("PRAGMA user_version").get()?.user_version);
function migrate(db: DatabaseSync): void {
  if (schemaVersion(db) === 0) db.exec("PRAGMA journal_mode=WAL");
  db.exec("BEGIN IMMEDIATE");
  // Recheck under the write lock: both the service and import worker can open a fresh ledger.
  const version = schemaVersion(db);
  if (version === 0)
    db.exec(`CREATE TABLE IF NOT EXISTS observations (source TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, fact TEXT NOT NULL, PRIMARY KEY (source,session,id));
    CREATE TABLE IF NOT EXISTS acp_cursor (session TEXT PRIMARY KEY, idx INTEGER NOT NULL, partial INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pi_cursor (session TEXT PRIMARY KEY, inode TEXT NOT NULL, offset INTEGER NOT NULL, partial INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS journey (source TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, fact TEXT NOT NULL, PRIMARY KEY (source,session,id));
    CREATE TABLE IF NOT EXISTS receipts (source TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, dated TEXT NOT NULL, usd REAL NOT NULL, PRIMARY KEY (source,session,id));`);
  if (version < 2)
    db.exec(`ALTER TABLE observations ADD COLUMN timestamp REAL AS (json_extract(fact,'$.timestamp'));
    ALTER TABLE observations ADD COLUMN unit TEXT AS (json_extract(fact,'$.unit'));
    ALTER TABLE journey ADD COLUMN timestamp REAL AS (json_extract(fact,'$.timestamp'));
    CREATE INDEX observations_unit_time ON observations(unit,timestamp,source,session,id);
    CREATE INDEX journey_time ON journey(timestamp,source,session,id);
    CREATE INDEX observations_session_time ON observations(session,unit,timestamp,source,id);
    CREATE INDEX journey_session_time ON journey(session,timestamp,source,id);
    CREATE TABLE IF NOT EXISTS usage_workspace (source TEXT NOT NULL, session TEXT NOT NULL, workspace TEXT NOT NULL, PRIMARY KEY (source,session,workspace));
    CREATE INDEX IF NOT EXISTS usage_workspace_workspace ON usage_workspace(workspace,source,session);`);
  if (version < 3)
    // Keep the legacy cursor table shape writable by the previous release after rollback.
    db.exec(
      `CREATE TABLE acp_cursor_decoder (session TEXT PRIMARY KEY, idx INTEGER NOT NULL, generation INTEGER NOT NULL); PRAGMA user_version=3;`,
    );
  db.exec("COMMIT");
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
    const prior = db
      .prepare("SELECT fact FROM observations WHERE source='acp' AND session=? AND id=?")
      .get(obs.sessionId, obs.id);
    if (prior) {
      const old = JSON.parse(String(prior.fact)) as UsageObservation;
      const timestamp = old.timestamp ?? obs.timestamp;
      const model = old.model ?? obs.model;
      if (timestamp !== old.timestamp || model !== old.model) {
        const repaired = { ...old, timestamp, model };
        const price = channelEstimate(repaired, prices) ?? repaired.price;
        prep(db, "UPDATE observations SET fact=? WHERE source='acp' AND session=? AND id=?").run(
          JSON.stringify({ ...repaired, price }),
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
  const ins = prep(db, "INSERT OR IGNORE INTO observations VALUES(?,?,?,?)");
  ins.run(fact.source, fact.sessionId, fact.id, JSON.stringify(fact));
}
function storeLive(baseDir: string, fact: UsageObservation) {
  try {
    withLedger(baseDir, (db) => insertLive(db, fact));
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
  db.function("usage_channel_estimate", { deterministic: true }, (fact) => {
    const price = channelEstimate(JSON.parse(String(fact)) as UsageObservation, prices);
    return price ? JSON.stringify(price) : null;
  });
  db.exec(`WITH estimates AS MATERIALIZED (
      SELECT rowid, usage_channel_estimate(fact) AS price FROM observations
      WHERE timestamp IS NOT NULL AND json_extract(fact,'$.channel') IS NOT NULL AND json_extract(fact,'$.price.kind')='unpriced'
    ) UPDATE observations SET fact=json_set(fact,'$.price',json(estimates.price))
    FROM estimates WHERE observations.rowid=estimates.rowid AND estimates.price IS NOT NULL`);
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
type ObsRow = { fact: SQLOutputValue; dated: SQLOutputValue; usd: SQLOutputValue };
export function observationFromRow(row: ObsRow): UsageObservation {
  const obs = JSON.parse(String(row.fact)) as UsageObservation;
  // The estimate stays in the ledger, but the payable amount is only the matched receipt.
  const price: UsagePrice =
    row.dated === null
      ? obs.price
      : { kind: "reported", usd: Number(row.usd), asOf: String(row.dated) };
  return { ...obs, price };
}
