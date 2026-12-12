import { lstatSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { yaatLayout } from "../storage/layout";
import { readBounded } from "../storage/regular";
import { readWorkspaceMetadata } from "../workspace/state";

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const retentionMs = 30 * 86400_000;

// Discovery filters conflicting bindings; for deletion every reference is a veto.
function registered(file: string): Set<string> | undefined {
  try {
    const rows: unknown = JSON.parse(
      readBounded(file, 2 * 1024 * 1024, "Oversized registry").bytes.toString(),
    );
    if (!Array.isArray(rows)) return;
    const result = new Set<string>();
    for (const row of rows as unknown[]) {
      if (!row || typeof row !== "object" || !("acpSessionId" in row)) return;
      const id = row.acpSessionId;
      if (typeof id !== "string" || !uuid.test(id) || id.length !== 36) return;
      result.add(id.toLowerCase());
    }
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set<string>();
    return;
  }
}

export function pruneArchivedAcp(baseDir: string, ledger: DatabaseSync): void {
  // SQLite's Windows VFS opens DB handles without FILE_SHARE_DELETE. Releasing
  // the verification lock to delete would allow new usage to be written.
  if (process.platform === "win32") return;
  const layout = yaatLayout(baseDir);
  const cutoff = Date.now() - retentionMs;
  const archived = new Set<string>();
  for (const ws of readWorkspaceMetadata(baseDir)) {
    if (typeof ws.archivedAt === "number" && ws.archivedAt > 0 && ws.archivedAt < cutoff)
      archived.add(ws.id);
  }
  if (!archived.size) return;
  const dir = layout.acpConversationsDir;
  try {
    if (
      ![
        layout.root,
        layout.stateDir,
        layout.piHomeDir,
        layout.acpProfileDir,
        layout.acpGeminiDir,
        dirname(dir),
        dir,
      ].every((p) => lstatSync(p).isDirectory())
    )
      return;
  } catch {
    return;
  }
  const bindings = registered(layout.acpSessionRegistry);
  if (!bindings) return;
  const candidates = ledger.prepare(`
    SELECT c.session, c.idx, min(w.workspace) AS owner FROM acp_cursor c
    JOIN usage_workspace w ON w.session=c.session COLLATE NOCASE AND w.source='acp'
    WHERE c.partial=0 GROUP BY c.session HAVING count(*)=1`);
  const fork = ledger
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acp_fork'")
    .get()
    ? ledger.prepare("SELECT inherited_through FROM acp_fork WHERE session=?")
    : undefined;
  const fact = ledger.prepare(
    `SELECT 1 FROM observations WHERE source='acp' AND session=? AND id=?
      AND timestamp IS NOT NULL AND model IS NOT NULL`,
  );
  for (const { session, idx, owner } of candidates.all()) {
    if (
      typeof session !== "string" ||
      session.length !== 36 ||
      !uuid.test(session) ||
      typeof owner !== "string" ||
      !archived.has(owner) ||
      bindings.has(session.toLowerCase())
    )
      continue;
    try {
      const stem = join(dir, session);
      const files = [".db", ".db-wal", ".db-shm", ".meta"].map((s) => stem + s);
      const stats = files.map((f) => lstatSync(f, { throwIfNoEntry: false }));
      if (
        !stats[0] ||
        stats.some((s) => s && (!s.isFile() || s.nlink !== 1 || s.mtimeMs >= cutoff)) ||
        lstatSync(stem + ".db-journal", { throwIfNoEntry: false })
      )
        continue;
      const inherited = fork?.get(session)?.inherited_through ?? -1;
      if (
        typeof idx !== "number" ||
        typeof inherited !== "number" ||
        !Number.isSafeInteger(inherited) ||
        inherited < -1 ||
        inherited > idx
      )
        continue;
      const complete = (db: DatabaseSync) => {
        if (db.prepare("SELECT max(idx) AS tail FROM gen_metadata").get()?.tail !== idx)
          return false;
        for (const row of db.prepare("SELECT idx FROM gen_metadata").iterate()) {
          if (typeof row.idx !== "number" || !Number.isSafeInteger(row.idx) || row.idx < 0)
            return false;
          if (row.idx > inherited && !fact.get(session, String(row.idx))) return false;
        }
        return true;
      };
      {
        // A write-capable WAL connection can checkpoint on close even after a veto.
        using reader = new DatabaseSync(files[0], { readOnly: true });
        if (!complete(reader)) continue;
      }
      // Keep the exclusive lock through unlink. Filesystems that deny deleting an
      // open DB defer it to offline maintenance instead of reopening a writer race.
      using db = new DatabaseSync(pathToFileURL(files[0]).href + "?mode=rw");
      db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      if (!complete(db)) continue;
      // Recheck ownership after verification, which may scan many inference rows.
      if (
        registered(layout.acpSessionRegistry)?.has(session.toLowerCase()) !== false ||
        !Array.from(readWorkspaceMetadata(baseDir)).some(
          (ws) =>
            ws.id === owner &&
            typeof ws.archivedAt === "number" &&
            ws.archivedAt > 0 &&
            ws.archivedAt < cutoff,
        )
      )
        continue;
      const current = lstatSync(files[0]);
      if (current.ino !== stats[0].ino || current.dev !== stats[0].dev) continue;
      // Switch a verified WAL to rollback mode under exclusive locking. SQLite
      // retires its own WAL/SHM and leaves a complete DB if any later removal fails.
      db.exec("COMMIT");
      if (db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") continue;
      for (const [i, file] of files.entries()) {
        if (!i) continue;
        const now = lstatSync(file, { throwIfNoEntry: false });
        if (!now) continue;
        const prior = stats[i];
        if (!prior || !now.isFile() || now.dev !== prior.dev || now.ino !== prior.ino)
          throw Error("Conversation sidecar changed");
        unlinkSync(file);
      }
      unlinkSync(files[0]);
    } catch {
      // Missing files, SQLite locks and Windows sharing violations defer maintenance.
    }
  }
}
