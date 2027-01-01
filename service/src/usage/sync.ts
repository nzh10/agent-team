import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { yaatLayout } from "../storage/layout";
import { join } from "node:path";
import { loadUsagePricing, type UsagePricingConfig } from "../config/config";
import {
  discoverAcpUsageSources,
  hasUnrecordedAcpMetadata,
  readAcpUsage,
  readAcpUsageRows,
  type AcpUsageRow,
  type AcpUsageSource,
} from "./acp";
import { reconcileCodexUsage } from "./codex-native";
import { insertObservation, maintainUsageLedger, withLedger } from "./ledger";
import { loadMergedPricingCatalog, type PricingCatalog } from "./pricing-catalog";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { pruneArchivedAcp } from "./acp-prune";
import { importPiFile } from "./pi-history";
import {
  readPiSessionId,
  recordWorkspaceBinding,
  storedCodexWorkspaceBindings,
  verifiesPiSession,
} from "./workspace-bindings";

function entries(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

type ManagedPiSession = { file: string; workspaceId?: string | null; subagent?: boolean };

function managedSessions(baseDir: string): Map<string, ManagedPiSession> {
  const sessions = new Map<string, ManagedPiSession>();
  const root = yaatLayout(baseDir).piSessionsDir;
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return sessions;
  for (const dir of entries(root)) {
    if (!dir.isDirectory()) continue;
    const workspaceId = dir.name === "local" ? null : dir.name;
    const add = (id: string, file: string, subagent = false) => {
      const previous = sessions.get(id);
      // Conflicting managed directories prove no owner. Prefer the primary file over a copy.
      sessions.set(id, {
        ...(subagent && previous?.subagent === false ? previous : { file, subagent }),
        workspaceId:
          previous?.workspaceId === undefined || previous.workspaceId === workspaceId
            ? workspaceId
            : null,
      });
    };
    for (const file of entries(join(root, dir.name))) {
      const path = join(root, dir.name, file.name);
      if (file.isFile()) {
        const id = /_([0-9a-f-]{36})\.jsonl$/i.exec(file.name)?.[1];
        if (!id) continue;
        if (verifiesPiSession(path, id)) add(id, path);
        else if (!sessions.has(id)) sessions.set(id, { file: path });
      } else if (file.isDirectory() && /_[0-9a-f-]{36}$/i.test(file.name)) {
        // Fresh runs use <parent>/<run-id>/run-N/session.jsonl; fork exports do not.
        for (const runId of entries(path)) {
          if (!runId.isDirectory() || runId.name === "forks") continue;
          for (const run of entries(join(path, runId.name))) {
            if (!run.isDirectory() || !/^run-\d+$/.test(run.name)) continue;
            const child = join(path, runId.name, run.name, "session.jsonl");
            const id = readPiSessionId(child, true);
            if (id) add(id, child, true);
          }
        }
      }
    }
  }
  return sessions;
}

// Only bind Codex sessions that already emitted at least one ledger fact so unused workspace
// placeholders do not pollute `usage_workspace` cardinality checks.
function syncCodexWorkspaceBindings(baseDir: string): void {
  const bindings = storedCodexWorkspaceBindings(baseDir);
  if (!bindings.size) return;
  withLedger(baseDir, (db) => {
    const existing = db.prepare(
      "SELECT 1 FROM observations WHERE source='codex' AND session=? LIMIT 1",
    );
    for (const [sessionId, workspaceId] of bindings) {
      if (workspaceId && existing.get(sessionId))
        recordWorkspaceBinding(db, "codex", sessionId, workspaceId);
    }
  });
}

export function syncSources(baseDir: string): number {
  const prices = loadUsagePricing(baseDir);
  const catalog = loadMergedPricingCatalog(baseDir);
  maintainUsageLedger(baseDir, prices, reconcileCodexUsage, catalog);
  syncCodexWorkspaceBindings(baseDir);
  const sessions = managedSessions(baseDir);
  return (
    syncManagedPi(baseDir, sessions, prices, catalog) +
    syncManagedAcp(baseDir, sessions, prices, catalog)
  );
}

export function syncPi(baseDir: string): number {
  return syncManagedPi(
    baseDir,
    managedSessions(baseDir),
    loadUsagePricing(baseDir),
    loadMergedPricingCatalog(baseDir),
  );
}

function syncManagedPi(
  baseDir: string,
  sessions: Map<string, ManagedPiSession>,
  prices: UsagePricingConfig,
  catalog: PricingCatalog,
): number {
  if (!sessions.size) return 0;
  return withLedger(baseDir, (db) => {
    let incomplete = 0;
    for (const [id, { file, workspaceId, subagent }] of sessions) {
      try {
        if (!importPiFile(db, prices, file, id, subagent, catalog)) incomplete++;
        if (workspaceId) recordWorkspaceBinding(db, "pi", id, workspaceId);
      } catch {
        incomplete++;
      }
    }
    return incomplete;
  });
}

export function syncAcp(baseDir: string): number {
  return syncManagedAcp(
    baseDir,
    managedSessions(baseDir),
    loadUsagePricing(baseDir),
    loadMergedPricingCatalog(baseDir),
  );
}

// Earlier cursors can point past valid inferences from an unsupported envelope.
const ACP_PARSER_GENERATION = 1;
const ACP_REPAIR_WINDOW = 32;

function acpObservation(source: AcpUsageSource, row: AcpUsageRow) {
  return {
    source: "acp" as const,
    sessionId: source.acpSessionId,
    piSessionId: source.piSessionId,
    channel: "antigravity-acp",
    unit: "inference" as const,
    id: String(row.idx),
    timestamp: row.timestampMs,
    model: row.modelId,
    input: row.inputTokens,
    cacheRead: row.cacheReadTokens,
    cacheWrite: row.cacheWriteTokens,
    output: row.outputTokens,
    price: { kind: "unpriced" as const, usd: null },
  };
}

/** Re-read recently undated ACP facts within a bounded window behind the cursor. */
function repairLateAcpSteps(
  db: DatabaseSync,
  source: AcpUsageSource,
  afterIdx: number,
  prices: UsagePricingConfig,
  catalog: PricingCatalog,
  readCursor: StatementSync,
  writeCursor: StatementSync,
): boolean {
  const session = source.acpSessionId;
  const ids = Array.from({ length: Math.min(ACP_REPAIR_WINDOW, afterIdx + 1) }, (_, i) =>
    String(afterIdx - i),
  );
  const idxs = db
    .prepare(
      `SELECT id FROM observations
       WHERE session=? AND unit='inference' AND timestamp IS NULL AND source='acp'
         AND id IN (${ids.map(() => "?").join(",")})`,
    )
    .all(session, ...ids)
    .map((row) => Number(row.id));
  if (!idxs.length) return true;
  const page = readAcpUsageRows(source, idxs);
  if (page.status !== "ok") return true;
  const dated = page.rows.filter((row) => row.timestampMs !== null);
  if (!dated.length) return true;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of dated) insertObservation(db, acpObservation(source, row), prices, catalog);
    const current = readCursor.get(session);
    const incomplete = db
      .prepare(
        `SELECT 1 FROM observations
         WHERE source='acp' AND session=?
           AND (timestamp IS NULL OR model IS NULL)
         LIMIT 1`,
      )
      .get(session);
    const hasObs = db.prepare(
      "SELECT 1 FROM observations WHERE source='acp' AND session=? AND id=?",
    );
    const clear =
      current?.generation === ACP_PARSER_GENERATION &&
      Boolean(current.partial) &&
      !incomplete &&
      !hasUnrecordedAcpMetadata(source, Number(current.idx), (idx) =>
        Boolean(hasObs.get(session, String(idx))),
      );
    if (clear) writeCursor.run(session, Number(current.idx), 0, ACP_PARSER_GENERATION);
    db.exec("COMMIT");
    return Boolean(current?.partial) && !clear;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function syncManagedAcp(
  baseDir: string,
  sessions: Map<string, ManagedPiSession>,
  prices: UsagePricingConfig,
  catalog: PricingCatalog,
): number {
  const discovery = discoverAcpUsageSources({
    dataDir: baseDir,
    piSessionIds: sessions.keys(),
  });
  if (discovery.status !== "ok" && discovery.status !== "missing") return 1;
  const sources = discovery.status === "ok" ? discovery.sources : [];
  return withLedger(baseDir, (db) => {
    let incomplete = 0;
    const readCursor = db.prepare(
      "SELECT idx, partial, generation FROM acp_cursor WHERE session=?",
    );
    const writeCursor = db.prepare(
      "INSERT OR REPLACE INTO acp_cursor(session, idx, partial, generation) VALUES (?,?,?,?)",
    );
    for (const source of sources) {
      const session = source.acpSessionId;
      const workspaceId = sessions.get(source.piSessionId)?.workspaceId;
      if (workspaceId) recordWorkspaceBinding(db, "acp", session, workspaceId);
      const cursor = readCursor.get(session);
      let replay = Boolean(cursor && cursor.generation !== ACP_PARSER_GENERATION);
      let partial = !replay && Boolean(cursor?.partial);
      let afterIdx = replay ? -1 : Number(cursor?.idx ?? -1);
      if (!replay && partial && afterIdx >= 0) {
        partial = repairLateAcpSteps(
          db,
          source,
          afterIdx,
          prices,
          catalog,
          readCursor,
          writeCursor,
        );
      }
      // Commit in 16-row pages so large ACP backfills yield the SQLite write lock between pages
      // and advance `acp_cursor` atomically with inserted observations.
      while (true) {
        const page = readAcpUsage(source, { afterIdx, limit: 16 });
        if (page.status !== "ok") {
          partial = true;
          break;
        }
        if (page.nextAfterIdx === afterIdx && !replay) break;
        partial ||=
          page.skippedRows > 0 ||
          page.rows.some((row) => row.timestampMs === null || row.modelId === null);
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const row of page.rows)
            insertObservation(db, acpObservation(source, row), prices, catalog);
          const current = readCursor.get(session);
          const currentDecoder = current?.generation === ACP_PARSER_GENERATION;
          if (!currentDecoder || Number(current.idx) <= page.nextAfterIdx) {
            partial ||= currentDecoder && Boolean(current.partial);
            // Keep the immutable copy boundary with the first cursor commit. Pruning
            // runs after registry eviction, and v4 cursors are replaced on repair.
            if (!current && source.inheritedThrough !== undefined) {
              db.exec(
                "CREATE TABLE IF NOT EXISTS acp_fork (session TEXT PRIMARY KEY, inherited_through INTEGER NOT NULL)",
              );
              db.prepare("INSERT INTO acp_fork VALUES (?, ?)").run(
                session,
                source.inheritedThrough,
              );
            }
            writeCursor.run(session, page.nextAfterIdx, Number(partial), ACP_PARSER_GENERATION);
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        replay = false;
        afterIdx = page.nextAfterIdx;
        if (!page.hasMore) break;
      }
      if (partial) incomplete++;
    }
    pruneArchivedAcp(baseDir, db);
    return incomplete;
  });
}
