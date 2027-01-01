import {
  MemoryObservations,
  installObservations,
  type VectorCorpus,
  type Feedback,
} from "./observations";
import type { UserSubmission } from "../workspace/types";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type {
  ImportPreviewItem,
  MemoryCard,
  MemoryCardCreate,
  MemoryCardDetail,
  MemoryCardPatch,
  MemoryJobKind,
  MemoryJobStatus,
  MemoryJobSummary,
  MemoryLineageEdge,
  MemoryOrigin,
  MemoryStats,
  MemoryStatus,
  MemoryTrack,
} from "../../../shared/memory";
import { openPrivateDatabase, yaatLayout } from "../storage/layout";
import {
  normalizedMemoryText,
  sameMemoryObservation,
  type MemoryResolution,
} from "./candidate-match";
import { cardContentHash, cardIndexText, renderCardForPrompt } from "./render";

const SCHEMA_VERSION = 1;

export interface ListCardsQuery {
  q?: string;
  track?: "all" | MemoryTrack;
  status?: "all" | MemoryStatus;
  coreOnly?: boolean;
  protectedOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface UpsertImportedCardInput {
  id: string;
  explicitId?: boolean;
  nativeExport?: boolean;
  importRecordKey: string;
  track: MemoryTrack;
  category: string;
  title: string;
  content: string;
  scopeCondition: string;
  durability: string;
  status?: MemoryStatus;
  supersededBy?: string | null;
  alwaysOnCore: boolean;
  protected?: boolean;
  version?: number;
  origin: MemoryOrigin;
  asOf: string | null;
  asOfRange: string | null;
  sourceSentAt: string | null;
  sourceTz: string | null;
  confidence: string | null;
  projectScope: string | null;
  projectGuess?: string | null;
  sourceIds: string[];
  lineageEdges?: Array<{ sourceId: string; relation: string }>;
}

export interface VectorSlab extends VectorCorpus {
  modelId: string;
}

interface MemoryRow {
  id: string;
  track: string;
  category: string;
  title: string;
  content: string;
  scope_condition: string;
  durability: string;
  status: string;
  superseded_by: string | null;
  always_on_core: number;
  protected: number;
  version: number;
  import_record_key: string | null;
  origin: string;
  as_of: string | null;
  as_of_range: string | null;
  source_sent_at: string | null;
  source_tz: string | null;
  confidence: string | null;
  project_scope: string | null;
  scope_unverified: number;
  created_at: number;
  updated_at: number;
  lineage_count?: number;
  has_active_embedding?: number;
}

function isImportedCardUnchanged(existing: MemoryRow, rec: UpsertImportedCardInput): boolean {
  const sourceSentAt = rec.sourceSentAt ?? existing.source_sent_at;
  const sourceTz = rec.sourceTz ?? existing.source_tz;
  const confidence = rec.confidence ?? existing.confidence;
  const projectScope = rec.projectScope ?? existing.project_scope;
  return (
    existing.track === rec.track &&
    existing.category === rec.category &&
    existing.title === rec.title &&
    existing.content === rec.content &&
    existing.scope_condition === rec.scopeCondition &&
    existing.durability === rec.durability &&
    (Number(existing.always_on_core) === 1) === rec.alwaysOnCore &&
    (existing.as_of ?? null) === rec.asOf &&
    (existing.as_of_range ?? null) === rec.asOfRange &&
    existing.source_sent_at === sourceSentAt &&
    existing.source_tz === sourceTz &&
    existing.confidence === confidence &&
    existing.project_scope === projectScope
  );
}

// A native export can acknowledge its unchanged source, never adopt it under
// a generated key or use a matching ID as authority to write (even lineage).
export function matchesNativeExport(
  existing: MemoryRow | undefined,
  rec: UpsertImportedCardInput,
): boolean {
  return (
    !!rec.nativeExport &&
    existing?.import_record_key === null &&
    existing.id === rec.id &&
    rec.importRecordKey === `id:${rec.id}` &&
    existing.origin === rec.origin &&
    existing.version === rec.version &&
    existing.status === rec.status &&
    existing.project_scope === rec.projectScope &&
    isImportedCardUnchanged(existing, rec)
  );
}

function projectBinding(value: string | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || !value.trim())
    throw new RangeError("Expected a project ID or null.");
  return value.trim();
}

export function importedCardAction(
  existing: MemoryRow | undefined,
  rec: UpsertImportedCardInput,
  overwriteProtected: boolean,
): ImportPreviewItem["action"] | "matching_guess" {
  if (!existing) return "create";
  if (matchesNativeExport(existing, rec)) return "unchanged";
  if (existing.protected === 1 && !overwriteProtected) return "protected_skip";
  if (!isImportedCardUnchanged(existing, rec)) return "update";
  // Early imports stored an inferred label in the explicit project column.
  // Equality is a candidate for repair, not authority to make a card global.
  if (
    existing.scope_unverified === 1 &&
    !existing.protected &&
    existing.status === "active" &&
    !rec.projectScope &&
    rec.projectGuess &&
    existing.project_scope === rec.projectGuess
  )
    return "matching_guess";
  return "unchanged";
}

interface JobRow {
  id: string;
  kind: string;
  status: string;
  total: number;
  processed: number;
  failed: number;
  detail_json: string;
  error: string | null;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
}

function rowToCard(row: MemoryRow): MemoryCard {
  return {
    id: String(row.id),
    track: row.track === "fact" ? "fact" : "behavior",
    category: String(row.category),
    title: String(row.title),
    content: String(row.content),
    scopeCondition: String(row.scope_condition),
    durability: String(row.durability),
    status:
      row.status === "archived"
        ? "archived"
        : row.status === "superseded"
          ? "superseded"
          : "active",
    supersededBy: row.superseded_by ? String(row.superseded_by) : null,
    alwaysOnCore: Number(row.always_on_core) === 1,
    protected: Number(row.protected) === 1,
    version: Number(row.version),
    importRecordKey: row.import_record_key ? String(row.import_record_key) : null,
    origin: (String(row.origin) || "manual") as MemoryOrigin,
    asOf: row.as_of ? String(row.as_of) : null,
    asOfRange: row.as_of_range ? String(row.as_of_range) : null,
    sourceSentAt: row.source_sent_at ? String(row.source_sent_at) : null,
    sourceTz: row.source_tz ? String(row.source_tz) : null,
    confidence: row.confidence ? String(row.confidence) : null,
    projectScope: row.project_scope ? String(row.project_scope) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lineageCount: Number(row.lineage_count ?? 0),
    hasActiveEmbedding: Number(row.has_active_embedding ?? 0) === 1,
  };
}

function rowToJob(row: JobRow): MemoryJobSummary {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(String(row.detail_json || "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      detail = parsed as Record<string, unknown>;
    }
  } catch {
    detail = {};
  }
  return {
    id: String(row.id),
    kind: String(row.kind) as MemoryJobKind,
    status: String(row.status) as MemoryJobStatus,
    total: Number(row.total),
    processed: Number(row.processed),
    failed: Number(row.failed),
    detail,
    error: row.error ? String(row.error) : null,
    startedAt: Number(row.started_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at !== null ? Number(row.finished_at) : null,
  };
}

export class MemoryConflictError extends Error {
  constructor(
    message: string,
    readonly currentVersion: number,
  ) {
    super(message);
  }
}

export class MemoryStateConflictError extends Error {}

export class MemoryStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly observations: MemoryObservations;
  private vectorCache: { modelId: string; generation: number; slab: VectorSlab } | null = null;
  private embeddingGeneration = 0;

  constructor(
    readonly baseDir: string,
    private readonly onIndexChange?: (id: string) => void,
  ) {
    const layout = yaatLayout(baseDir);
    this.dbPath = layout.memoryFile;
    this.db = openPrivateDatabase(layout.memoryFile, undefined, layout.root);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.initSchema();
    this.observations = new MemoryObservations(this.db);
  }

  private initSchema(): void {
    const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version);
    // This additive column must remain readable by the previous server on
    // rollback. Recheck its presence under the write lock before altering.
    const hasScopeMarker = () =>
      this.db
        .prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name='scope_unverified'")
        .get();

    if (version !== 0 && version !== SCHEMA_VERSION) {
      throw new Error(
        `Unsupported memory.db schema version ${version} (expected ${SCHEMA_VERSION})`,
      );
    }
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const recheck = Number(this.db.prepare("PRAGMA user_version").get()?.user_version);
      if (recheck === 0) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS memories (
            id TEXT PRIMARY KEY,
            track TEXT NOT NULL CHECK(track IN ('fact', 'behavior')),
            category TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL,
            scope_condition TEXT NOT NULL DEFAULT '',
            durability TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived', 'superseded')),
            superseded_by TEXT,
            always_on_core INTEGER NOT NULL DEFAULT 0 CHECK(always_on_core IN (0, 1)),
            protected INTEGER NOT NULL DEFAULT 0 CHECK(protected IN (0, 1)),
            version INTEGER NOT NULL DEFAULT 1,
            import_record_key TEXT UNIQUE,
            origin TEXT NOT NULL DEFAULT 'manual',
            as_of TEXT,
            as_of_range TEXT,
            source_sent_at TEXT,
            source_tz TEXT,
            confidence TEXT,
            project_scope TEXT,
            scope_unverified INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_memories_status_track ON memories(status, track);
          CREATE INDEX IF NOT EXISTS idx_memories_core ON memories(always_on_core, status) WHERE always_on_core = 1;

          CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
            memory_id UNINDEXED,
            search_text,
            tokenize = 'trigram'
          );

          CREATE TABLE IF NOT EXISTS memory_embeddings (
            memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
            model_id TEXT NOT NULL,
            dimensions INTEGER NOT NULL,
            vector BLOB NOT NULL,
            content_hash TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model ON memory_embeddings(model_id);

          CREATE TABLE IF NOT EXISTS memory_lineage (
            memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
            source_id TEXT NOT NULL,
            relation TEXT NOT NULL DEFAULT 'derived_from',
            created_at INTEGER NOT NULL,
            PRIMARY KEY (memory_id, source_id, relation)
          );

          CREATE INDEX IF NOT EXISTS idx_memory_lineage_source ON memory_lineage(source_id);

          CREATE TABLE IF NOT EXISTS memory_jobs (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            total INTEGER NOT NULL DEFAULT 0,
            processed INTEGER NOT NULL DEFAULT 0,
            failed INTEGER NOT NULL DEFAULT 0,
            detail_json TEXT NOT NULL DEFAULT '{}',
            error TEXT,
            started_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            finished_at INTEGER
          );

          CREATE TABLE IF NOT EXISTS memory_watermarks (
            scope_key TEXT PRIMARY KEY,
            cursor TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );

          PRAGMA user_version = ${SCHEMA_VERSION};
        `);
      } else if (recheck !== SCHEMA_VERSION) {
        throw new Error(
          `Unsupported memory.db schema version ${recheck} (expected ${SCHEMA_VERSION})`,
        );
      } else if (!hasScopeMarker()) {
        // The original importer did not distinguish project_guess from
        // project_scope. Mark only pre-existing import bindings as ambiguous.
        this.db.exec(`
          ALTER TABLE memories ADD COLUMN scope_unverified INTEGER NOT NULL DEFAULT 0;
          UPDATE memories SET scope_unverified=1
            WHERE project_scope IS NOT NULL AND import_record_key IS NOT NULL;
        `);
      }
      installObservations(this.db);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.vectorCache = null;
    this.db.close();
  }

  syncCardFts(id: string, title: string, content: string, scopeCondition: string): void {
    this.syncFtsRow(id, title, content, scopeCondition);
  }

  invalidateVectorCache(): void {
    this.embeddingGeneration++;
  }

  private syncFtsRow(id: string, title: string, content: string, scopeCondition: string): void {
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
    const searchText = cardIndexText({ title, content, scopeCondition });
    this.db
      .prepare("INSERT INTO memories_fts(memory_id, search_text) VALUES(?, ?)")
      .run(id, searchText);
    this.onIndexChange?.(id);
  }

  private selectCardSql(activeModelId: string | null): { sql: string; prefixArgs: string[] } {
    const embJoin = activeModelId
      ? `LEFT JOIN memory_embeddings AS e ON e.memory_id = m.id AND e.model_id = ?`
      : `LEFT JOIN memory_embeddings AS e ON 1 = 0`;
    return {
      sql: `
        SELECT
          m.*,
          (SELECT COUNT(*) FROM memory_lineage AS l WHERE l.memory_id = m.id) AS lineage_count,
          CASE WHEN e.memory_id IS NOT NULL THEN 1 ELSE 0 END AS has_active_embedding
        FROM memories AS m
        ${embJoin}
      `,
      prefixArgs: activeModelId ? [activeModelId] : [],
    };
  }

  // Palette uses literal clauses on the existing card index. No embedding,
  // lineage, prompt rendering or session recall work on each keystroke.
  searchActive(
    clauses: string[][],
    excludes: string[],
    projects: string[] | undefined,
    limit: number,
    offset: number,
  ) {
    const where = ["m.status = 'active'"];
    const args: (string | number)[] = [];
    const long = clauses.map((c) => c.filter((t) => [...t].length >= 3));
    if (long.every((c) => c.length)) {
      where.push("f.search_text MATCH ?");
      args.push(
        long
          .map((c) => c.map((t) => '"' + t.replaceAll('"', '""') + '"').join(" AND "))
          .join(" OR "),
      );
    }
    if (long.some((c, i) => c.length !== clauses[i].length)) {
      where.push(`EXISTS (SELECT 1 FROM json_each(?) AS clause WHERE NOT EXISTS
        (SELECT 1 FROM json_each(clause.value) AS t WHERE instr(lower(f.search_text),lower(t.value)) = 0))`);
      args.push(JSON.stringify(clauses));
    }
    if (excludes.length) {
      where.push(
        "NOT EXISTS (SELECT 1 FROM json_each(?) AS t WHERE instr(lower(f.search_text),lower(t.value)) > 0)",
      );
      args.push(JSON.stringify(excludes));
    }
    if (projects) {
      where.push(
        "(m.project_scope IS NULL OR m.project_scope IN (SELECT value FROM json_each(?)))",
      );
      args.push(JSON.stringify(projects));
    }
    return this.db
      .prepare(
        `SELECT m.id,m.title,m.content,m.track,m.scope_condition AS scopeCondition,m.durability,m.version,m.updated_at AS updatedAt,m.project_scope AS projectScope
      FROM memories_fts f JOIN memories m ON m.id=f.memory_id
      WHERE ${where.join(" AND ")} ORDER BY m.updated_at DESC,m.id LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as unknown as Pick<
      MemoryCard,
      | "id"
      | "title"
      | "content"
      | "track"
      | "scopeCondition"
      | "durability"
      | "version"
      | "updatedAt"
      | "projectScope"
    >[];
  }

  listCards(
    query: ListCardsQuery = {},
    activeModelId: string | null = null,
  ): { cards: MemoryCard[]; total: number } {
    const where: string[] = [];
    const filterArgs: (string | number)[] = [];

    if (query.track && query.track !== "all") {
      where.push("m.track = ?");
      filterArgs.push(query.track);
    }
    if (query.status && query.status !== "all") {
      where.push("m.status = ?");
      filterArgs.push(query.status);
    }
    if (query.coreOnly) {
      where.push("m.always_on_core = 1");
    }
    if (query.protectedOnly) {
      where.push("m.protected = 1");
    }
    const terms = query.q?.trim().toLowerCase().split(/\s+/u);
    if (terms?.[0]) {
      where.push(`NOT EXISTS (SELECT 1 FROM json_each(?) AS term WHERE
        instr(lower(m.id), term.value) = 0 AND instr(lower(m.title), term.value) = 0 AND
        instr(lower(m.content), term.value) = 0 AND instr(lower(m.scope_condition), term.value) = 0 AND
        instr(lower(m.category), term.value) = 0)`);
      filterArgs.push(JSON.stringify(terms));
    }

    const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM memories AS m ${whereClause}`)
      .get(...filterArgs);
    const total = Number(totalRow?.cnt ?? 0);

    const limit = Math.max(1, Math.min(200, query.limit ?? 50));
    const offset = Math.max(0, query.offset ?? 0);
    const { sql, prefixArgs } = this.selectCardSql(activeModelId);
    const rows = this.db
      .prepare(
        `${sql} ${whereClause} ORDER BY m.always_on_core DESC, m.updated_at DESC, m.id ASC LIMIT ? OFFSET ?`,
      )
      .all(...prefixArgs, ...filterArgs, limit, offset) as unknown as MemoryRow[];

    return { cards: rows.map(rowToCard), total };
  }

  listAllCards(
    filter: { status?: "all" | MemoryStatus; track?: "all" | MemoryTrack } = {},
    activeModelId: string | null = null,
  ): MemoryCard[] {
    const where: string[] = [];
    const filterArgs: string[] = [];
    if (filter.track && filter.track !== "all") {
      where.push("m.track = ?");
      filterArgs.push(filter.track);
    }
    if (filter.status && filter.status !== "all") {
      where.push("m.status = ?");
      filterArgs.push(filter.status);
    }
    const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const { sql, prefixArgs } = this.selectCardSql(activeModelId);
    const rows = this.db
      .prepare(`${sql} ${whereClause} ORDER BY m.created_at ASC, m.id ASC`)
      .all(...prefixArgs, ...filterArgs) as unknown as MemoryRow[];
    return rows.map(rowToCard);
  }

  /** Export cards with lineage as Channel-A-compatible JSONL for lossless round-trips. */
  exportCardsJsonl(
    filter: { status?: "all" | MemoryStatus; track?: "all" | MemoryTrack } = {},
  ): string {
    const cards = this.listAllCards(filter, null);
    if (cards.length === 0) return "";
    const lineageRows = this.db
      .prepare(
        "SELECT memory_id, source_id, relation FROM memory_lineage ORDER BY memory_id ASC, source_id ASC, relation ASC",
      )
      .all() as Array<{ memory_id: string; source_id: string; relation: string }>;
    const lineageMap = new Map<string, Array<{ source_id: string; relation: string }>>();
    for (const row of lineageRows) {
      const mid = String(row.memory_id);
      const entry = { source_id: String(row.source_id), relation: String(row.relation) };
      const list = lineageMap.get(mid);
      if (list) list.push(entry);
      else lineageMap.set(mid, [entry]);
    }
    return (
      cards
        .map((c) => {
          const edges = lineageMap.get(c.id) ?? [];
          return JSON.stringify({
            id: c.id,
            track: c.track,
            category: c.category,
            title: c.title,
            content: c.content,
            scope_condition: c.scopeCondition,
            durability: c.durability,
            status: c.status,
            superseded_by: c.supersededBy,
            always_on_core: c.alwaysOnCore,
            protected: c.protected,
            version: c.version,
            import_record_key: c.importRecordKey,
            origin: c.origin,
            as_of: c.asOf,
            as_of_range: c.asOfRange,
            source_sent_at: c.sourceSentAt,
            source_tz: c.sourceTz,
            confidence: c.confidence,
            project_scope: c.projectScope,
            source_ids: [...new Set(edges.map((e) => e.source_id))],
            lineage_edges: edges,
          });
        })
        .join("\n") + "\n"
    );
  }

  /** Restore a card and preserve it from automatic consolidation, independently of Core. */
  restoreCard(id: string, activeModelId: string | null = null): MemoryCard | null {
    return this.patchCard(id, { status: "active", supersededBy: null }, activeModelId);
  }

  getCard(id: string, activeModelId: string | null = null): MemoryCard | null {
    const { sql, prefixArgs } = this.selectCardSql(activeModelId);
    const row = this.db.prepare(`${sql} WHERE m.id = ?`).get(...prefixArgs, id) as
      MemoryRow | undefined;
    return row ? rowToCard(row) : null;
  }

  getCardDetail(id: string, activeModelId: string | null = null): MemoryCardDetail | null {
    const card = this.getCard(id, activeModelId);
    if (!card) return null;

    const edgeRows = this.db
      .prepare(
        "SELECT memory_id, source_id, relation, created_at FROM memory_lineage WHERE memory_id = ? ORDER BY source_id ASC",
      )
      .all(id) as Array<{
      memory_id: string;
      source_id: string;
      relation: string;
      created_at: number;
    }>;

    const siblingStmt = this.db.prepare(
      "SELECT DISTINCT memory_id FROM memory_lineage WHERE source_id = ? AND memory_id != ? ORDER BY memory_id ASC LIMIT 12",
    );

    const lineage: MemoryLineageEdge[] = edgeRows.map((edge) => {
      const shared = siblingStmt
        .all(edge.source_id, id)
        .map((r) => String((r as { memory_id: string }).memory_id));
      return {
        memoryId: String(edge.memory_id),
        sourceId: String(edge.source_id),
        relation: String(edge.relation),
        createdAt: Number(edge.created_at),
        sharedWithIds: shared,
      };
    });

    return {
      ...card,
      lineage,
      promptPreview: renderCardForPrompt(card),
    };
  }

  createCard(input: MemoryCardCreate, activeModelId: string | null = null): MemoryCard {
    this.db.exec("BEGIN IMMEDIATE");
    let id: string;
    try {
      id = this.insertCard(input, "manual");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getCard(id, activeModelId)!;
  }

  private insertCard(input: MemoryCardCreate, origin: "manual" | "extracted"): string {
    const content = input.content.trim();
    if (!content) throw new RangeError("Card content is required");
    const now = Date.now();
    const id = input.id?.trim() || `mem-${randomUUID().slice(0, 12)}`;
    const title = (input.title ?? "").trim();
    const scopeCondition = (input.scopeCondition ?? "").trim();
    const category =
      input.category?.trim() || (input.track === "fact" ? "user_profile" : "preference_taste");
    const durability =
      (input.durability ?? "").trim() || (input.track === "fact" ? "stable" : "permanent");
    const alwaysOnCore = input.alwaysOnCore ? 1 : 0;
    const isProtected = input.protected !== false ? 1 : 0;

    this.db
      .prepare(
        `INSERT INTO memories (
            id, track, category, title, content, scope_condition, durability,
            status, superseded_by, always_on_core, protected, version,
            import_record_key, origin, as_of, as_of_range, source_sent_at, source_tz,
            confidence, project_scope, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        input.track,
        category,
        title,
        content,
        scopeCondition,
        durability,
        alwaysOnCore,
        isProtected,
        origin,
        input.asOf ?? null,
        input.asOfRange ?? null,
        input.sourceSentAt ?? null,
        input.sourceTz ?? null,
        projectBinding(input.projectScope),
        now,
        now,
      );
    this.syncFtsRow(id, title, content, scopeCondition);
    return id;
  }

  exactMemoryMatch(
    draft: MemoryCardCreate,
    preserveInactive: boolean,
    blocked = new Set<string>(),
  ) {
    const content = normalizedMemoryText(draft.content);
    const scope = normalizedMemoryText(draft.scopeCondition ?? "");
    // Avoid normalizing the entire library for verbatim saves. Use the same
    // eligibility and observation checks for the normalized fallback.
    for (const literal of [true, false]) {
      const rows = this.db
        .prepare(
          `SELECT id, content FROM memories WHERE track=? AND
        (project_scope IS NULL OR project_scope IS ?) AND (? OR status='active')
        AND content ${literal ? "=" : "!="} ?
        ORDER BY status='active' DESC, project_scope IS NOT NULL DESC, id`,
        )
        .iterate(draft.track, draft.projectScope ?? null, Number(preserveInactive), draft.content);
      for (const row of rows) {
        const id = String(row.id);
        if (blocked.has(id) || (!literal && normalizedMemoryText(String(row.content)) !== content))
          continue;
        const existing = this.getCard(id)!;
        // A legacy label alone does not make a plain save a new memory.
        if (
          (draft.scopeCondition === undefined ||
            scope === normalizedMemoryText(existing.scopeCondition)) &&
          sameMemoryObservation(draft, existing)
        )
          return existing;
      }
    }
    return null;
  }

  // Each writer calls this again immediately before applying the decision, in
  // its transaction if it owns one. Model-selected IDs are never write authority.
  checkMemoryResolution(resolution: MemoryResolution): MemoryResolution {
    const unchanged = (ref: { id: string; version: number }) => {
      const card = this.getCard(ref.id);
      return card?.version === ref.version ? card : null;
    };
    switch (resolution.kind) {
      case "add":
      case "addition": {
        // Session blocks restrict recall, not library identity. Never create a
        // second, unblocked copy of a blocked card through an explicit save.
        const existing = this.exactMemoryMatch(resolution.card, resolution.preserveInactive);
        if (existing) return { kind: "duplicate", existing };
        if (resolution.related && !unchanged(resolution.related))
          return { kind: "skip", stale: true };
        return resolution;
      }
      case "duplicate":
        return unchanged(resolution.existing) ? resolution : { kind: "skip", stale: true };
      case "replace":
      case "archive": {
        const card = unchanged(resolution.existing);
        return card?.status === "active" && !card.protected && !card.alwaysOnCore
          ? resolution
          : { kind: "skip" };
      }
      default:
        return resolution;
    }
  }

  // Commit the cursor and all accepted operations together; never resurrect
  // an inactive card or hard-delete on authority of a background extraction.
  commitExtraction(
    source: UserSubmission,
    resolutions: readonly MemoryResolution[],
    feedback?: Feedback,
  ): boolean {
    const key = `extract:${source.workspaceId}`;
    let changed = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.getWatermark(key) !== source.messageId) {
        const decisions = resolutions.map((resolution) => this.checkMemoryResolution(resolution));
        const targetCounts = new Map<string, number>();
        for (const decision of decisions)
          if (decision.kind === "replace" || decision.kind === "archive")
            targetCounts.set(
              decision.existing.id,
              (targetCounts.get(decision.existing.id) ?? 0) + 1,
            );
        const edge = this.db.prepare(
          "INSERT OR IGNORE INTO memory_lineage(memory_id, source_id, relation, created_at) VALUES(?, ?, ?, ?)",
        );
        const sourceId = `${source.workspaceId}/${source.messageId}`;
        const now = Date.now();
        for (const planned of decisions) {
          const decision = this.checkMemoryResolution(planned);
          if (decision.kind === "skip") continue;
          if (decision.kind === "duplicate") {
            // Only delivered user submissions enter Extract. Do not count the
            // originating session, repeated turns, or an inactive observation.
            const { id, version } = decision.existing;
            if (!targetCounts.has(id))
              this.db
                .prepare(
                  `INSERT OR IGNORE INTO memory_confirmations
            SELECT id,version,?,?,?,? FROM memories WHERE id=? AND version=? AND status='active'
            AND NOT EXISTS (SELECT 1 FROM memory_lineage WHERE memory_id=? AND relation='derived_from' AND instr(source_id,?)=1)`,
                )
                .run(
                  source.workspaceId,
                  source.projectId ?? null,
                  source.messageId,
                  source.timestamp,
                  id,
                  version,
                  id,
                  source.workspaceId + "/",
                );
            continue;
          }
          if (decision.kind === "replace" || decision.kind === "archive") {
            const previous = this.getCard(decision.existing.id)!;
            if (
              targetCounts.get(previous.id) !== 1 ||
              previous.projectScope !== projectBinding(source.projectId)
            )
              continue;
            let replacement: string | null = null;
            if (decision.kind === "replace") {
              const draft = decision.card;
              if (projectBinding(draft.projectScope) !== previous.projectScope) continue;
              const same = this.exactMemoryMatch(draft, true);
              if (
                same &&
                (same.status !== "active" ||
                  same.id === previous.id ||
                  same.projectScope !== previous.projectScope ||
                  same.scopeCondition !== draft.scopeCondition ||
                  targetCounts.has(same.id))
              )
                continue;
              replacement = same?.id ?? this.insertCard(draft, "extracted");
              edge.run(replacement, previous.id, "supersedes", now);
              edge.run(replacement, sourceId, "derived_from", now);
            } else {
              edge.run(previous.id, sourceId, "archived_by", now);
            }
            this.db
              .prepare(
                `UPDATE memories SET status=?, superseded_by=?, version=version+1, updated_at=? WHERE id=?`,
              )
              .run(replacement ? "superseded" : "archived", replacement, now, previous.id);
            changed = true;
          } else {
            if (projectBinding(decision.card.projectScope) !== projectBinding(source.projectId))
              continue;
            const id = this.insertCard(decision.card, "extracted");
            edge.run(id, sourceId, "derived_from", now);
            changed = true;
          }
        }
        if (feedback) this.observations.feedback(feedback);
        this.setWatermark(key, source.messageId);
      }
      this.db.exec("COMMIT");
      if (changed) this.embeddingGeneration++;
      return changed;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  patchCard(
    id: string,
    patch: MemoryCardPatch,
    activeModelId: string | null = null,
  ): MemoryCard | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getCard(id, activeModelId);
      if (!existing) {
        this.db.exec("ROLLBACK");
        return null;
      }
      if (patch.expectedVersion !== undefined && existing.version !== patch.expectedVersion) {
        throw new MemoryConflictError(
          `Card "${id}" was updated elsewhere (expected version ${patch.expectedVersion}, current version ${existing.version}).`,
          existing.version,
        );
      }

      const nextTrack = patch.track ?? existing.track;
      const nextCategory = patch.category !== undefined ? patch.category.trim() : existing.category;
      const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
      const nextContent = patch.content !== undefined ? patch.content.trim() : existing.content;
      if (!nextContent) throw new RangeError("Card content cannot be empty");
      const nextScope =
        patch.scopeCondition !== undefined ? patch.scopeCondition.trim() : existing.scopeCondition;
      const nextDurability =
        patch.durability !== undefined ? patch.durability.trim() : existing.durability;
      const nextStatus = patch.status ?? existing.status;
      const nextProject =
        patch.projectScope === undefined
          ? existing.projectScope
          : projectBinding(patch.projectScope);
      const nextSupersededBy =
        nextStatus === "active"
          ? null
          : patch.supersededBy !== undefined
            ? patch.supersededBy
            : existing.supersededBy;
      const nextAsOf = patch.asOf !== undefined ? patch.asOf : existing.asOf;
      const nextAsOfRange = patch.asOfRange !== undefined ? patch.asOfRange : existing.asOfRange;

      const substantiveEdit =
        nextTrack !== existing.track ||
        nextCategory !== existing.category ||
        nextTitle !== existing.title ||
        nextContent !== existing.content ||
        nextScope !== existing.scopeCondition ||
        nextDurability !== existing.durability;

      // Separate always_on_core from protected:
      // Inline substantive edits auto-set protected=1 without pinning to always_on_core!
      const nextAlwaysOnCore =
        patch.alwaysOnCore !== undefined ? patch.alwaysOnCore : existing.alwaysOnCore;
      const nextProtected =
        patch.protected !== undefined
          ? patch.protected
          : substantiveEdit ||
              nextProject !== existing.projectScope ||
              (existing.status !== "active" && nextStatus === "active")
            ? true
            : existing.protected;
      const nextVersion = existing.version + 1;
      const now = Date.now();

      this.db
        .prepare(
          `UPDATE memories SET
            track = ?, category = ?, title = ?, content = ?, scope_condition = ?,
            durability = ?, status = ?, superseded_by = ?, always_on_core = ?,
            protected = ?, version = ?, as_of = ?, as_of_range = ?, updated_at = ?,
            project_scope = ?, scope_unverified = CASE WHEN ? THEN 0 ELSE scope_unverified END
          WHERE id = ?`,
        )
        .run(
          nextTrack,
          nextCategory,
          nextTitle,
          nextContent,
          nextScope,
          nextDurability,
          nextStatus,
          nextSupersededBy,
          nextAlwaysOnCore ? 1 : 0,
          nextProtected ? 1 : 0,
          nextVersion,
          nextAsOf,
          nextAsOfRange,
          now,
          nextProject,
          Number(patch.projectScope !== undefined),
          id,
        );
      if (substantiveEdit) {
        this.syncFtsRow(id, nextTitle, nextContent, nextScope);
        this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(id);
      }
      if (substantiveEdit || nextStatus !== existing.status) this.embeddingGeneration++;
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return this.getCard(id, activeModelId);
  }

  deleteCard(id: string, hard = false): boolean {
    if (!hard) {
      const updated = this.patchCard(id, { status: "archived" });
      return updated !== null;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
      const res = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      this.embeddingGeneration++;
      this.db.exec("COMMIT");
      return Number(res.changes) > 0;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  existingCardsForImport(keys: readonly string[], ids: readonly string[]) {
    const byKey = new Map<string, MemoryRow>();
    const byId = new Map<string, MemoryRow>();
    for (let i = 0; i < Math.max(keys.length, ids.length); i += 400) {
      const keyChunk = keys.slice(i, i + 400);
      const idChunk = ids.slice(i, i + 400);
      const rows = this.db
        .prepare(
          `SELECT * FROM memories
        WHERE import_record_key IN (${keyChunk.map(() => "?").join(",")})
        OR id IN (${idChunk.map(() => "?").join(",")})`,
        )
        .all(...keyChunk, ...idChunk) as unknown as MemoryRow[];
      for (const row of rows) {
        if (row.import_record_key !== null) byKey.set(row.import_record_key, row);
        byId.set(row.id, row);
      }
    }
    return { byKey, byId };
  }

  commitImportedBatch(
    records: readonly UpsertImportedCardInput[],
    options: { overwriteProtected?: boolean; reconcileProjectGuesses?: boolean } = {},
  ): {
    affectedIds: string[];
    created: number;
    updated: number;
    unchanged: number;
    protectedSkipped: number;
    lineageEdgesRecorded: number;
  } {
    const now = Date.now();
    const affectedIds: string[] = [];
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let protectedSkipped = 0;
    let lineageEdgesRecorded = 0;

    const selectCard = `SELECT id, import_record_key, origin, status, track, category, title, content, scope_condition,
      durability, always_on_core, protected, version, as_of, as_of_range, source_sent_at, source_tz,
      confidence, project_scope, scope_unverified FROM memories`;
    const findByKey = this.db.prepare(`${selectCard} WHERE import_record_key = ?`);
    const findById = this.db.prepare(`${selectCard} WHERE id = ?`);
    const insertMem = this.db.prepare(`
      INSERT INTO memories (
        id, track, category, title, content, scope_condition, durability,
        status, superseded_by, always_on_core, protected, version,
        import_record_key, origin, as_of, as_of_range, source_sent_at, source_tz,
        confidence, project_scope, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // Scope is not indexed text. Preserve embeddings and the date used
    // for fact recency when correcting only a mistaken scope.
    const clearGuess = this.db.prepare(
      "UPDATE memories SET project_scope=NULL, scope_unverified=0, version=version+1 WHERE id=?",
    );
    const confirmScope = this.db.prepare("UPDATE memories SET scope_unverified=0 WHERE id=?");
    const updateMem = this.db.prepare(`
      UPDATE memories SET
        track = ?, category = ?, title = ?, content = ?, scope_condition = ?,
        durability = ?, always_on_core = ?, version = ?, import_record_key = ?,
        as_of = ?, as_of_range = ?, source_sent_at = COALESCE(?, source_sent_at),
        source_tz = COALESCE(?, source_tz), confidence = COALESCE(?, confidence),
        project_scope = COALESCE(?, project_scope), updated_at = ?
      WHERE id = ?
    `);
    const deleteFts = this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?");
    const insertFts = this.db.prepare(
      "INSERT INTO memories_fts(memory_id, search_text) VALUES(?, ?)",
    );
    const deleteEmb = this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?");
    const insertLineage = this.db.prepare(
      "INSERT OR IGNORE INTO memory_lineage(memory_id, source_id, relation, created_at) VALUES(?, ?, ?, ?)",
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const rec of records) {
        const byKey = findByKey.get(rec.importRecordKey) as MemoryRow | undefined;
        const byId = findById.get(rec.id) as MemoryRow | undefined;
        if (!byKey && matchesNativeExport(byId, rec)) {
          unchanged++;
          continue;
        }
        if (
          (byKey && byId && byKey.id !== byId.id) ||
          (byKey && rec.explicitId && byKey.id !== rec.id) ||
          (!byKey && byId && byId.import_record_key !== rec.importRecordKey)
        ) {
          throw new RangeError(`Conflicting identity mapping for id "${rec.id}"`);
        }
        const existing = byKey ?? byId;
        const targetId = existing?.id ?? rec.id;
        const action = importedCardAction(existing, rec, options.overwriteProtected === true);
        if (!existing) {
          const initialStatus = rec.status ?? "active";
          const initialSupersededBy = rec.supersededBy ?? null;
          const initialProtected = rec.protected ? 1 : 0;
          const initialVersion =
            typeof rec.version === "number" && Number.isInteger(rec.version) && rec.version >= 1
              ? rec.version
              : 1;
          insertMem.run(
            rec.id,
            rec.track,
            rec.category,
            rec.title,
            rec.content,
            rec.scopeCondition,
            rec.durability,
            initialStatus,
            initialSupersededBy,
            rec.alwaysOnCore ? 1 : 0,
            initialProtected,
            initialVersion,
            rec.importRecordKey,
            rec.origin,
            rec.asOf,
            rec.asOfRange,
            rec.sourceSentAt,
            rec.sourceTz,
            rec.confidence,
            rec.projectScope,
            now,
            now,
          );
          insertFts.run(
            rec.id,
            cardIndexText({
              title: rec.title,
              content: rec.content,
              scopeCondition: rec.scopeCondition,
            }),
          );
          created++;
          if (initialStatus === "active") affectedIds.push(targetId);
        } else if (action === "protected_skip") {
          protectedSkipped++;
        } else if (action === "matching_guess" && options.reconcileProjectGuesses === true) {
          clearGuess.run(targetId);
          updated++;
        } else if (action === "unchanged" || action === "matching_guess") {
          unchanged++;
        } else {
          updateMem.run(
            rec.track,
            rec.category,
            rec.title,
            rec.content,
            rec.scopeCondition,
            rec.durability,
            rec.alwaysOnCore ? 1 : 0,
            Number(existing.version) + 1,
            rec.importRecordKey,
            rec.asOf,
            rec.asOfRange,
            rec.sourceSentAt,
            rec.sourceTz,
            rec.confidence,
            rec.projectScope,
            now,
            targetId,
          );
          deleteFts.run(targetId);
          insertFts.run(
            targetId,
            cardIndexText({
              title: rec.title,
              content: rec.content,
              scopeCondition: rec.scopeCondition,
            }),
          );
          deleteEmb.run(targetId);
          this.embeddingGeneration++;
          updated++;
          affectedIds.push(targetId);
        }

        // Even a same-value explicit reassertion resolves provenance without
        // changing the card version. A later archive cannot unbind it.
        if (existing?.scope_unverified && rec.projectScope && action !== "protected_skip")
          confirmScope.run(targetId);

        const edges =
          rec.lineageEdges && rec.lineageEdges.length > 0
            ? rec.lineageEdges
            : rec.sourceIds.map((sourceId) => ({ sourceId, relation: "derived_from" }));
        for (const edge of edges) {
          const clean = edge.sourceId.trim();
          const relation = edge.relation.trim() || "derived_from";
          if (!clean) continue;
          const res = insertLineage.run(targetId, clean, relation, now);
          if (Number(res.changes) > 0) lineageEdgesRecorded++;
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { affectedIds, created, updated, unchanged, protectedSkipped, lineageEdgesRecorded };
  }

  getStats(activeModelId: string | null = null): MemoryStats {
    const counts = this.db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
          SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archived,
          SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END) AS superseded,
          SUM(CASE WHEN status = 'active' AND track = 'fact' THEN 1 ELSE 0 END) AS active_fact,
          SUM(CASE WHEN status = 'active' AND track = 'behavior' THEN 1 ELSE 0 END) AS active_behavior,
          SUM(CASE WHEN status = 'active' AND always_on_core = 1 THEN 1 ELSE 0 END) AS core_cards,
          SUM(CASE WHEN status = 'active' AND protected = 1 THEN 1 ELSE 0 END) AS protected_cards
        FROM memories`,
      )
      .get() as Record<string, SQLOutputValue>;

    const lin = this.db
      .prepare("SELECT COUNT(*) AS edges, COUNT(DISTINCT source_id) AS sources FROM memory_lineage")
      .get() as Record<string, SQLOutputValue>;

    let embeddedForActiveModel = 0;
    let staleEmbeddingsOtherModels = 0;
    if (activeModelId) {
      const emb = this.db
        .prepare(
          `SELECT
            SUM(CASE WHEN e.model_id = ? THEN 1 ELSE 0 END) AS matching,
            SUM(CASE WHEN e.model_id != ? THEN 1 ELSE 0 END) AS other
          FROM memory_embeddings AS e
          INNER JOIN memories AS m ON m.id = e.memory_id AND m.status = 'active'`,
        )
        .get(activeModelId, activeModelId) as Record<string, SQLOutputValue>;
      embeddedForActiveModel = Number(emb?.matching ?? 0);
      staleEmbeddingsOtherModels = Number(emb?.other ?? 0);
    } else {
      const emb = this.db
        .prepare(
          "SELECT COUNT(*) AS total FROM memory_embeddings AS e INNER JOIN memories AS m ON m.id = e.memory_id AND m.status = 'active'",
        )
        .get() as Record<string, SQLOutputValue>;
      staleEmbeddingsOtherModels = Number(emb?.total ?? 0);
    }

    return {
      totalCards: Number(counts?.total ?? 0),
      activeCards: Number(counts?.active ?? 0),
      archivedCards: Number(counts?.archived ?? 0),
      supersededCards: Number(counts?.superseded ?? 0),
      activeByTrack: {
        fact: Number(counts?.active_fact ?? 0),
        behavior: Number(counts?.active_behavior ?? 0),
      },
      coreCards: Number(counts?.core_cards ?? 0),
      protectedCards: Number(counts?.protected_cards ?? 0),
      lineageEdges: Number(lin?.edges ?? 0),
      distinctLineageSources: Number(lin?.sources ?? 0),
      activeModelId,
      embeddedForActiveModel,
      pendingEmbeddings: activeModelId ? Number(counts?.active ?? 0) - embeddedForActiveModel : 0,
      staleEmbeddingsOtherModels,
    };
  }

  getActiveCardsForEmbedding(
    modelId: string,
    mode: "backfill" | "rebuild",
    cardIds?: readonly string[],
  ): Array<{
    id: string;
    version: number;
    track: MemoryTrack;
    title: string;
    content: string;
    scopeCondition: string;
    existingHash: string | null;
  }> {
    const ids = cardIds && [...new Set(cardIds)];
    const rows: Array<
      Pick<MemoryRow, "id" | "version" | "track" | "title" | "content" | "scope_condition"> & {
        content_hash: string | null;
      }
    > = [];
    for (let i = 0; i < (ids?.length ?? 1); i += 400) {
      const chunk = ids?.slice(i, i + 400);
      const filter = chunk ? `AND m.id IN (${chunk.map(() => "?").join(",")})` : "";
      const batch = this.db
        .prepare(
          `SELECT m.id, m.version, m.track, m.title, m.content, m.scope_condition, e.content_hash
         FROM memories AS m
         LEFT JOIN memory_embeddings AS e ON e.memory_id = m.id AND e.model_id = ?
         WHERE m.status = 'active' ${filter}
         ORDER BY m.id ASC`,
        )
        .all(modelId, ...(chunk ?? [])) as typeof rows;
      for (const row of batch) rows.push(row);
    }
    return rows.map((r) => ({
      id: String(r.id),
      version: Number(r.version),
      track: r.track === "fact" ? "fact" : "behavior",
      title: String(r.title),
      content: String(r.content),
      scopeCondition: String(r.scope_condition),
      existingHash: mode === "backfill" && r.content_hash ? String(r.content_hash) : null,
    }));
  }

  getStoredDimensions(modelId: string): number | null {
    // Archived cards can be restored with their original vectors.
    const row = this.db
      .prepare("SELECT dimensions FROM memory_embeddings WHERE model_id = ? LIMIT 1")
      .get(modelId);
    return row ? Number(row.dimensions) : null;
  }

  upsertEmbeddingsBatch(
    rows: ReadonlyArray<{
      memoryId: string;
      modelId: string;
      dimensions: number;
      vector: Float32Array;
      contentHash: string;
    }>,
  ): void {
    if (!rows.length) return;
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO memory_embeddings(memory_id, model_id, dimensions, vector, content_hash, updated_at)
      VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET
        model_id = excluded.model_id,
        dimensions = excluded.dimensions,
        vector = excluded.vector,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at
    `);
    const findCard = this.db.prepare(
      "SELECT track, title, content, scope_condition AS scopeCondition, status FROM memories WHERE id = ?",
    );
    let wrote = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) {
        // Inference ran outside this transaction; the card may have changed in flight.
        const card = findCard.get(r.memoryId) as
          Pick<MemoryCard, "track" | "title" | "content" | "scopeCondition" | "status"> | undefined;
        if (card?.status !== "active" || cardContentHash(card) !== r.contentHash) continue;
        const bytes = new Uint8Array(r.vector.buffer, r.vector.byteOffset, r.vector.byteLength);
        stmt.run(r.memoryId, r.modelId, r.dimensions, bytes, r.contentHash, now);
        wrote = true;
      }
      this.db.exec("COMMIT");
      if (wrote) this.embeddingGeneration++;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Load all active-card embeddings matching the exact active `modelId` into a contiguous slab.
   * Never mixes vectors from different model IDs.
   */
  getVectorSlab(modelId: string): VectorSlab | null {
    if (
      this.vectorCache &&
      this.vectorCache.modelId === modelId &&
      this.vectorCache.generation === this.embeddingGeneration
    ) {
      return this.vectorCache.slab;
    }

    const rows = this.db
      .prepare(
        `SELECT e.memory_id, e.dimensions, e.vector
         FROM memory_embeddings AS e
         INNER JOIN memories AS m ON m.id = e.memory_id AND m.status = 'active'
         WHERE e.model_id = ?`,
      )
      .all(modelId) as Array<{
      memory_id: string;
      dimensions: number;
      vector: Uint8Array;
    }>;

    if (!rows.length) {
      this.vectorCache = null;
      return null;
    }

    const dimensions = Number(rows[0].dimensions);
    const expectedBytes = dimensions * 4;
    const validRows = rows.filter(
      (r) => Number(r.dimensions) === dimensions && r.vector.byteLength === expectedBytes,
    );
    if (!validRows.length) return null;

    const vectors = new Float32Array(validRows.length * dimensions);
    const ids: string[] = [];
    const indexById = new Map<string, number>();

    for (let i = 0; i < validRows.length; i++) {
      const r = validRows[i];
      const id = String(r.memory_id);
      ids.push(id);
      indexById.set(id, i);
      const copy = new Float32Array(dimensions);
      new Uint8Array(copy.buffer).set(
        new Uint8Array(r.vector.buffer, r.vector.byteOffset, expectedBytes),
      );
      vectors.set(copy, i * dimensions);
    }

    const slab: VectorSlab = { modelId, dimensions, ids, vectors, indexById };
    this.vectorCache = { modelId, generation: this.embeddingGeneration, slab };
    return slab;
  }

  getCardsMap(
    ids: readonly string[],
    activeModelId: string | null = null,
  ): Map<string, MemoryCard> {
    const out = new Map<string, MemoryCard>();
    if (!ids.length) return out;
    const { sql, prefixArgs } = this.selectCardSql(activeModelId);
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`${sql} WHERE m.id IN (${placeholders})`)
        .all(...prefixArgs, ...chunk) as unknown as MemoryRow[];
      for (const r of rows) {
        const card = rowToCard(r);
        out.set(card.id, card);
      }
    }
    return out;
  }

  interruptRunningJobs(): void {
    // No controller survived the server. Never replay a paid operation; an
    // explicitly paused Channel B job still owns its resumable checkpoint.
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE memory_jobs SET status='interrupted', updated_at=?, finished_at=?,
      error='Interrupted by server restart',
      detail_json=CASE WHEN kind='sleep' THEN json_set(detail_json,'$.stage','interrupted') ELSE detail_json END
      WHERE status='running'`,
      )
      .run(now, now);
  }

  createJob(
    kind: MemoryJobKind,
    total: number,
    detail: Record<string, unknown> = {},
  ): MemoryJobSummary {
    const id = `job-${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO memory_jobs(id, kind, status, total, processed, failed, detail_json, error, started_at, updated_at, finished_at)
         VALUES(?, ?, 'running', ?, 0, 0, ?, NULL, ?, ?, NULL)`,
      )
      .run(id, kind, total, JSON.stringify(detail), now, now);
    return this.getJob(id)!;
  }

  updateJob(
    id: string,
    patch: {
      status?: MemoryJobStatus;
      total?: number;
      processed?: number;
      failed?: number;
      detail?: Record<string, unknown>;
      error?: string | null;
      finishedAt?: number | null;
    },
  ): MemoryJobSummary | null {
    const existing = this.getJob(id);
    if (!existing) return null;
    const now = Date.now();
    const status = patch.status ?? existing.status;
    const finishedAt =
      patch.finishedAt !== undefined
        ? patch.finishedAt
        : status === "completed" ||
            status === "cancelled" ||
            status === "failed" ||
            status === "interrupted"
          ? now
          : existing.finishedAt;
    this.db
      .prepare(
        `UPDATE memory_jobs SET
          status = ?, total = ?, processed = ?, failed = ?,
          detail_json = ?, error = ?, updated_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        patch.total ?? existing.total,
        patch.processed ?? existing.processed,
        patch.failed ?? existing.failed,
        JSON.stringify(patch.detail ?? existing.detail),
        patch.error !== undefined ? patch.error : existing.error,
        now,
        finishedAt,
        id,
      );
    return this.getJob(id);
  }

  getJob(id: string): MemoryJobSummary | null {
    const row = this.db.prepare("SELECT * FROM memory_jobs WHERE id = ?").get(id) as
      JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  listJobs(limit = 20): MemoryJobSummary[] {
    const rows = this.db
      // Reconnect must recover live controls even after many short imports.
      .prepare(
        `SELECT * FROM memory_jobs
        ORDER BY status IN ('running','paused','pending') DESC, started_at DESC, rowid DESC LIMIT ?`,
      )
      .all(Math.max(1, Math.min(100, limit))) as unknown as JobRow[];
    return rows.map(rowToJob);
  }

  listJobsByKind(kind: MemoryJobKind, limit = 20): MemoryJobSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_jobs WHERE kind = ? ORDER BY started_at DESC LIMIT ?")
      .all(kind, Math.max(1, Math.min(100, limit))) as unknown as JobRow[];
    return rows.map(rowToJob);
  }

  getWatermark(scopeKey: string): string | null {
    const row = this.db
      .prepare("SELECT cursor FROM memory_watermarks WHERE scope_key = ?")
      .get(scopeKey) as { cursor: string } | undefined;
    return row ? String(row.cursor) : null;
  }

  setWatermark(scopeKey: string, cursor: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_watermarks(scope_key, cursor, updated_at) VALUES(?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
      )
      .run(scopeKey, cursor, Date.now());
  }

  deleteWatermark(scopeKey: string): void {
    this.db.prepare("DELETE FROM memory_watermarks WHERE scope_key = ?").run(scopeKey);
  }

  listWatermarksByPrefix(
    prefix: string,
  ): Array<{ scopeKey: string; cursor: string; updatedAt: number }> {
    const rows = this.db
      .prepare(
        "SELECT scope_key, cursor, updated_at FROM memory_watermarks WHERE scope_key LIKE ? ESCAPE '\\' ORDER BY updated_at DESC",
      )
      .all(`${prefix.replace(/[\\%_]/g, "\\$&")}%`) as Array<{
      scope_key: string;
      cursor: string;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      scopeKey: String(r.scope_key),
      cursor: String(r.cursor),
      updatedAt: Number(r.updated_at),
    }));
  }
}
