import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { UsageOverview, UsageOverviewResponse } from "../../../shared/usage";
import { hasLegacyUsageSchema, withLedger } from "./ledger";
import { syncSources } from "./sync";
import { overview } from "./queries";
import type { UsageRequest } from "./request";

const bundle = join(__dirname, "usage-worker.js");
type Data = UsageOverview;
export type UsageJob = { baseDir: string; request?: UsageRequest; migrateOnly?: boolean };
export function runUsageJob(job: UsageJob): Data | number {
  if (job.migrateOnly) {
    withLedger(
      job.baseDir,
      (db) => {
        db.exec("PRAGMA wal_checkpoint(PASSIVE)");
      },
      { migrateTimeoutMs: 5000 },
    );
    return 0;
  }
  if (!job.request) return syncSources(job.baseDir);
  return overview(job.baseDir, job.request.filters);
}

// Keep SQLite aggregation and native imports off the session event loop in the built server.
// Tests run TypeScript directly and use the same job implementation without a worker bundle.
function run(job: UsageJob): Promise<Data | number> {
  if (!existsSync(bundle)) return Promise.resolve().then(() => runUsageJob(job));
  return new Promise((resolve, reject) => {
    const worker = new Worker(bundle, { workerData: job });
    worker.once("message", (msg: { result: Data | number } | { invalid: true }) =>
      "invalid" in msg ? reject(new RangeError("Invalid usage query")) : resolve(msg.result),
    );
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Usage worker stopped without a result")));
  });
}

const migrating = new Map<string, Promise<void>>();
function isSqliteBusy(error: unknown): boolean {
  const err = error as { errcode?: number; errstr?: string; message?: string } | null;
  return (
    err?.errcode === 5 ||
    err?.errcode === 6 ||
    /database is locked|SQLITE_BUSY/i.test(String(err?.errstr ?? err?.message ?? ""))
  );
}
async function runInlineMigration(baseDir: string): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      withLedger(
        baseDir,
        (db) => {
          db.exec("PRAGMA wal_checkpoint(PASSIVE)");
        },
        { migrateTimeoutMs: 50 },
      );
      return;
    } catch (error) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}
/** Ensure an existing pre-v4 usage ledger finishes upgrading before read-only context queries open it. */
export function ensureUsageMigrated(baseDir: string): Promise<void> {
  if (!hasLegacyUsageSchema(baseDir)) return Promise.resolve();
  const active = migrating.get(baseDir);
  if (active) return active;
  const work = (
    existsSync(bundle)
      ? run({ baseDir, migrateOnly: true }).then(() => undefined)
      : runInlineMigration(baseDir)
  ).finally(() => migrating.delete(baseDir));
  migrating.set(baseDir, work);
  return work;
}

const collecting = new Map<string, Promise<number>>();
const lastScan = new Map<string, number>();
export function refreshUsage(baseDir: string): Promise<number> {
  const active = collecting.get(baseDir);
  if (active) return active;
  const scan = run({ baseDir })
    .then((result) => {
      if (typeof result !== "number") throw new Error("Invalid source status");
      lastScan.set(baseDir, result);
      return result;
    })
    .catch((err: unknown) => {
      lastScan.set(baseDir, 1);
      throw err;
    })
    .finally(() => collecting.delete(baseDir));
  collecting.set(baseDir, scan);
  return scan;
}

// Bound queued work; simultaneous explicit refreshes share the collector scan.
let tail = Promise.resolve();
let outstanding = 0;
async function queuedRead(job: UsageJob) {
  if (outstanding >= 8) throw new Error("Usage reader busy");
  outstanding++;
  const scan = job.request?.refresh ? refreshUsage(job.baseDir) : undefined;
  const read = Promise.all([tail, scan]).then(() => run(job));
  tail = read.then(
    () => undefined,
    () => undefined,
  );
  try {
    const data = await read;
    if (typeof data === "number") throw new Error("Invalid usage response");
    return data;
  } finally {
    outstanding--;
  }
}

export async function usageView(
  baseDir: string,
  request: UsageRequest,
): Promise<UsageOverviewResponse> {
  const data = await queuedRead({ baseDir, request });
  return {
    ...data,
    since: request.filters.since,
    until: request.filters.until,
    incompleteSources: lastScan.get(baseDir) ?? 0,
    sourcesPending: !lastScan.has(baseDir),
  };
}
