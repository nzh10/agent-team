import { existsSync } from "node:fs";
import { yaatLayout, type YaatLayout, openPrivateDatabase } from "./layout";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  cleanSearchText,
  NEEDS_CLEAR_REASONS,
  NEEDS_DISMISS_DIALOG_METHODS,
  NEEDS_DISMISS_REASONS,
  NEEDS_DISMISS_ROLES,
  NEEDS_DISMISS_WORKSPACE_STATES,
  NEEDS_OPEN_SOURCES,
  TELEMETRY_ACTIONS,
  TELEMETRY_BATCH_MAX,
  TELEMETRY_LAYOUTS,
  TELEMETRY_MAX_ACTION_GAP as MAX_ACTION_GAP,
  TELEMETRY_OUTCOMES,
  type NeedsClearReason,
  type NeedsDismissDialogMethod,
  type NeedsDismissReason,
  type NeedsDismissRole,
  type NeedsDismissWorkspaceState,
  type NeedsLifecycleStage,
  type NeedsOpenSource,
  type SearchDetail,
  type TelemetryBatch,
} from "../../../shared/telemetry";

export interface TelemetryConfig {
  enabled: boolean;
  retention_days: number;
}

const DAY = 86_400_000;
const PRUNE_INTERVAL = 3600_000;
// Tolerate ordinary clock skew without letting future-dated rows evade retention.
const MAX_CLOCK_SKEW = 5 * 60_000;
const OPAQUE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const MAX_DURATION_MS = 315_360_000_000;
const durationMs = z.number().int().min(0).max(MAX_DURATION_MS);

const needsCommonFields = {
  workspace_id: z.string().regex(OPAQUE_ID),
  project_id: z.string().regex(OPAQUE_ID).nullable(),
  role: z.enum(NEEDS_DISMISS_ROLES),
  reasons: z
    .array(z.enum(NEEDS_DISMISS_REASONS))
    .min(1)
    .max(NEEDS_DISMISS_REASONS.length)
    .refine((items) => new Set(items).size === items.length),
  workspace_state: z.enum(NEEDS_DISMISS_WORKSPACE_STATES),
  unread: z.number().int().min(0).max(100_000),
  is_active: z.boolean(),
  pending_lead_review: z.boolean(),
  has_terminal_failure: z.boolean(),
  failed_aside_count: z.number().int().min(0).max(1_000),
  missed_count: z.number().int().min(0).max(1_000),
  dialog_methods: z
    .array(z.enum(NEEDS_DISMISS_DIALOG_METHODS))
    .max(NEEDS_DISMISS_DIALOG_METHODS.length)
    .refine((items) => new Set(items).size === items.length),
};

const needsDismissalDetailSchema = z.strictObject({
  ...needsCommonFields,
  idle_ms: durationMs,
});

const needsLifecycleDetailSchema = z.strictObject({
  episode_id: z.string().regex(OPAQUE_ID),
  ...needsCommonFields,
  source: z.enum(NEEDS_OPEN_SOURCES).optional(),
  wait_ms: durationMs.optional(),
  clear_reason: z.enum(NEEDS_CLEAR_REASONS).optional(),
  dwell_ms: durationMs.optional(),
  open_to_clear_ms: durationMs.nullable().optional(),
  was_opened: z.boolean().optional(),
});

const searchText = z.string().transform(cleanSearchText);
const searchResult = z.strictObject({
  kind: z.string().min(1).transform(cleanSearchText),
  title: searchText,
  id: searchText.optional(),
  rank: z.int().positive(),
});
const searchDetail = z.strictObject({
  visit: z.string().regex(/^[a-f0-9]{32}$/),
  mode: z.string().min(1).transform(cleanSearchText),
  query: searchText,
  scope: searchText.optional(),
  origin: searchText.optional(),
  elapsed_ms: z.int().nonnegative(),
  results: z.int().nonnegative().optional(),
  ready_ms: z.int().nonnegative().optional(),
  pending: z.boolean().optional(),
  truncated: z.boolean().optional(),
  top: z.array(searchResult).max(5).optional(),
  preview: searchResult.optional(),
  selected: searchResult.optional(),
  via: z
    .enum([
      "row",
      "keyboard",
      "peek",
      "workspaces",
      "shortcut",
      "preview",
      "copy",
      "quote",
      "usage",
    ])
    .optional(),
});

function validOutcome({
  action,
  outcome,
  detail,
  needs,
  search,
  memory,
}: TelemetryBatch["events"][number]): boolean {
  if (action === "memory.inspect")
    return (
      !!memory &&
      !search &&
      !detail &&
      !needs &&
      outcome === "open" &&
      (memory.view === "card") === (memory.cardId !== undefined)
    );
  if (memory !== undefined) return false;
  if (action === "search.palette") {
    if (!search || detail || needs) return false;
    if (outcome === "activate")
      return !!search.selected || search.via === "workspaces" || search.via === "usage";
    return outcome === "open" || outcome === "trigger" || outcome === "cancel";
  }
  if (search !== undefined) return false;
  if (action === "needs.dismiss") return outcome === "trigger" && detail !== undefined && !needs;
  if (detail !== undefined) return false;
  if (action === "needs.enter") {
    return (
      outcome === "trigger" &&
      needs !== undefined &&
      needs.source === undefined &&
      needs.wait_ms === undefined &&
      needs.clear_reason === undefined &&
      needs.dwell_ms === undefined &&
      needs.open_to_clear_ms === undefined &&
      needs.was_opened === undefined
    );
  }
  if (action === "needs.open") {
    return (
      outcome === "open" &&
      needs !== undefined &&
      needs.wait_ms !== undefined &&
      needs.clear_reason === undefined &&
      needs.dwell_ms === undefined &&
      needs.open_to_clear_ms === undefined &&
      needs.was_opened === undefined
    );
  }
  if (action === "needs.clear") {
    return (
      outcome === "trigger" &&
      needs !== undefined &&
      needs.clear_reason !== undefined &&
      needs.dwell_ms !== undefined &&
      needs.source === undefined &&
      needs.wait_ms === undefined
    );
  }
  if (needs !== undefined) return false;
  switch (action) {
    case "search.jump":
      return outcome === "stayed" || outcome === "switched";
    case "usage.open":
      return outcome === "open";
    case "context.step_select":
    case "context.raw_view":
    case "context.load_older":
    case "chat.send_quote_same":
    case "chat.send_quote_cross":
    case "search.start":
    case "usage.records":
    case "workspace.sidebar_switch":
      return outcome === "trigger";
    default:
      if (outcome === "activate")
        return action === "panel.board" || action === "panel.issues" || action === "panel.notes";
      // Do not narrow the four historically accepted outcomes for legacy actions.
      return outcome !== "stayed" && outcome !== "switched";
  }
}

export const telemetryBatchSchema = z.strictObject({
  tab_run_id: z.string().regex(/^[a-f0-9]{32}$/),
  events: z
    .array(
      z
        .strictObject({
          ts: z.number().int().min(0).max(8_640_000_000_000_000),
          layout: z.enum(TELEMETRY_LAYOUTS),
          action: z.enum(TELEMETRY_ACTIONS),
          outcome: z.enum(TELEMETRY_OUTCOMES),
          detail: needsDismissalDetailSchema.optional(),
          needs: needsLifecycleDetailSchema.optional(),
          search: searchDetail.optional(),
          memory: z
            .strictObject({
              traceId: z.string().regex(OPAQUE_ID),
              view: z.enum(["popover", "turn", "card"]),
              cardId: z.string().trim().min(1).transform(cleanSearchText).optional(),
            })
            .optional(),
        })
        .refine(validOutcome),
    )
    .min(1)
    .max(TELEMETRY_BATCH_MAX),
});

export class TelemetryStore {
  private layout: YaatLayout;
  private db?: DatabaseSync;
  private timer?: ReturnType<typeof setInterval>;
  private config: TelemetryConfig = { enabled: false, retention_days: 30 };

  constructor(dataDir: string, config: TelemetryConfig) {
    this.layout = yaatLayout(dataDir);
    this.configure(config);
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  configure(config: TelemetryConfig): void {
    if (!config.enabled) this.close();
    this.config = config;
    if (!this.enabled) return;
    this.maintain();
    this.timer ??= setInterval(() => this.maintain(), PRUNE_INTERVAL).unref();
  }

  private open(create: boolean): DatabaseSync | undefined {
    if (!this.enabled) return;
    if (this.db) return this.db;
    const { root, telemetryFile } = this.layout;
    if (!create && !existsSync(telemetryFile)) return;
    const db = openPrivateDatabase(telemetryFile, undefined, root);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS ui_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          tab_run_id TEXT NOT NULL,
          layout TEXT NOT NULL,
          action TEXT NOT NULL,
          outcome TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ui_events_ts ON ui_events(ts);
        CREATE TABLE IF NOT EXISTS memory_inspections (
          event_id INTEGER PRIMARY KEY REFERENCES ui_events(id) ON DELETE CASCADE,
          trace_id TEXT NOT NULL, view TEXT NOT NULL, card_id TEXT
        );
        CREATE TABLE IF NOT EXISTS search_events (
          event_id INTEGER PRIMARY KEY REFERENCES ui_events(id) ON DELETE CASCADE,
          detail TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS needs_dismissals (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          tab_run_id TEXT NOT NULL,
          layout TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          project_id TEXT,
          role TEXT NOT NULL,
          reasons TEXT NOT NULL,
          workspace_state TEXT NOT NULL,
          unread INTEGER NOT NULL,
          is_active INTEGER NOT NULL,
          pending_lead_review INTEGER NOT NULL,
          has_terminal_failure INTEGER NOT NULL,
          failed_aside_count INTEGER NOT NULL,
          missed_count INTEGER NOT NULL,
          dialog_methods TEXT NOT NULL,
          idle_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS needs_dismissals_ts ON needs_dismissals(ts);
        CREATE TABLE IF NOT EXISTS needs_lifecycle (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          tab_run_id TEXT NOT NULL,
          layout TEXT NOT NULL,
          stage TEXT NOT NULL,
          episode_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          project_id TEXT,
          role TEXT NOT NULL,
          reasons TEXT NOT NULL,
          workspace_state TEXT NOT NULL,
          unread INTEGER NOT NULL,
          is_active INTEGER NOT NULL,
          pending_lead_review INTEGER NOT NULL,
          has_terminal_failure INTEGER NOT NULL,
          failed_aside_count INTEGER NOT NULL,
          missed_count INTEGER NOT NULL,
          dialog_methods TEXT NOT NULL,
          source TEXT,
          wait_ms INTEGER,
          clear_reason TEXT,
          dwell_ms INTEGER,
          open_to_clear_ms INTEGER,
          was_opened INTEGER
        );
        CREATE INDEX IF NOT EXISTS needs_lifecycle_ts ON needs_lifecycle(ts);
      `);
      this.prune(db, Date.now());
      return (this.db = db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private prune(db: DatabaseSync, now: number): void {
    const cutoff = now - this.config.retention_days * DAY;
    db.prepare("DELETE FROM ui_events WHERE ts < ?").run(cutoff);
    db.prepare("DELETE FROM needs_dismissals WHERE ts < ?").run(cutoff);
    db.prepare("DELETE FROM needs_lifecycle WHERE ts < ?").run(cutoff);
  }

  private maintain(): void {
    try {
      const db = this.open(false);
      if (db) this.prune(db, Date.now());
    } catch {
      console.error("[telemetry] Could not prune UI events");
    }
  }

  append(batch: TelemetryBatch, now = Date.now()): void {
    const db = this.open(true);
    if (!db) return;
    const insert = db.prepare(
      "INSERT INTO ui_events (ts, tab_run_id, layout, action, outcome) VALUES (?, ?, ?, ?, ?)",
    );
    const insertMemory = db.prepare("INSERT INTO memory_inspections VALUES (?,?,?,?)");
    const insertSearch = db.prepare("INSERT INTO search_events (event_id, detail) VALUES (?, ?)");
    const insertDismiss = db.prepare(`
      INSERT INTO needs_dismissals (
        ts, tab_run_id, layout, workspace_id, project_id, role, reasons,
        workspace_state, unread, is_active, pending_lead_review,
        has_terminal_failure, failed_aside_count, missed_count,
        dialog_methods, idle_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertLifecycle = db.prepare(`
      INSERT INTO needs_lifecycle (
        ts, tab_run_id, layout, stage, episode_id, workspace_id, project_id, role, reasons,
        workspace_state, unread, is_active, pending_lead_review,
        has_terminal_failure, failed_aside_count, missed_count,
        dialog_methods, source, wait_ms, clear_reason, dwell_ms,
        open_to_clear_ms, was_opened
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec("BEGIN");
    try {
      for (const { ts, layout, action, outcome, detail, needs, search, memory } of batch.events) {
        if (ts >= now - this.config.retention_days * DAY && ts <= now + MAX_CLOCK_SKEW) {
          const row = insert.run(ts, batch.tab_run_id, layout, action, outcome);
          if (memory)
            insertMemory.run(
              row.lastInsertRowid,
              memory.traceId,
              memory.view,
              memory.cardId ?? null,
            );
          if (action === "search.palette" && search)
            insertSearch.run(row.lastInsertRowid, JSON.stringify(search));
          if (action === "needs.dismiss" && detail) {
            insertDismiss.run(
              ts,
              batch.tab_run_id,
              layout,
              detail.workspace_id,
              detail.project_id,
              detail.role,
              JSON.stringify([...detail.reasons].sort()),
              detail.workspace_state,
              detail.unread,
              detail.is_active ? 1 : 0,
              detail.pending_lead_review ? 1 : 0,
              detail.has_terminal_failure ? 1 : 0,
              detail.failed_aside_count,
              detail.missed_count,
              JSON.stringify([...detail.dialog_methods].sort()),
              detail.idle_ms,
            );
          }
          if (
            (action === "needs.enter" || action === "needs.open" || action === "needs.clear") &&
            needs
          ) {
            insertLifecycle.run(
              ts,
              batch.tab_run_id,
              layout,
              action.slice("needs.".length),
              needs.episode_id,
              needs.workspace_id,
              needs.project_id,
              needs.role,
              JSON.stringify([...needs.reasons].sort()),
              needs.workspace_state,
              needs.unread,
              needs.is_active ? 1 : 0,
              needs.pending_lead_review ? 1 : 0,
              needs.has_terminal_failure ? 1 : 0,
              needs.failed_aside_count,
              needs.missed_count,
              JSON.stringify([...needs.dialog_methods].sort()),
              needs.source ?? null,
              needs.wait_ms ?? null,
              needs.clear_reason ?? null,
              needs.dwell_ms ?? null,
              needs.open_to_clear_ms ?? null,
              needs.was_opened === undefined ? null : needs.was_opened ? 1 : 0,
            );
          }
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  summary(days: number, now = Date.now()) {
    const cutoff = now - Math.min(days, this.config.retention_days) * DAY;
    const db = this.open(false);
    if (!db)
      return {
        enabled: this.enabled,
        days,
        counts: [],
        transitions: [],
        triples: [],
        recentChains: [],
        searches: [],
        needsDismissals: { byPattern: [], recent: [] },
        needsLifecycle: { byStage: [], recent: [] },
      };
    const query = (sql: string) => db.prepare(sql).all(cutoff);
    const counts = query(`
      SELECT layout, action, outcome, count(*) AS count FROM ui_events
      WHERE ts >= ? GROUP BY layout, action, outcome ORDER BY layout, action, outcome
    `);
    const transitions = query(`
      WITH steps AS (
        SELECT layout, action, outcome,
          lag(layout) OVER visit AS from_layout, lag(action) OVER visit AS from_action,
          lag(outcome) OVER visit AS from_outcome, ts - lag(ts) OVER visit AS gap
        FROM ui_events WHERE ts >= ? WINDOW visit AS (PARTITION BY tab_run_id ORDER BY ts, id)
      )
      SELECT from_layout, from_action, from_outcome, layout AS to_layout,
        action AS to_action, outcome AS to_outcome,
        CASE WHEN gap < 2000 THEN '<2s' WHEN gap < 10000 THEN '2-10s' ELSE '10-60s' END AS gap_bucket,
        count(*) AS count
      FROM steps WHERE gap BETWEEN 0 AND ${MAX_ACTION_GAP}
      GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY count DESC, 1, 2, 3, 4, 5, 6, 7 LIMIT 30
    `);
    const triples = query(`
      WITH steps AS (
        SELECT action AS a1, outcome AS o1,
          lead(action) OVER visit AS a2, lead(outcome) OVER visit AS o2,
          lead(action, 2) OVER visit AS a3, lead(outcome, 2) OVER visit AS o3,
          lead(ts) OVER visit - ts AS first_gap,
          lead(ts, 2) OVER visit - lead(ts) OVER visit AS second_gap
        FROM ui_events WHERE ts >= ? WINDOW visit AS (PARTITION BY tab_run_id ORDER BY ts, id)
      )
      SELECT a1, o1, a2, o2, a3, o3, count(*) AS count FROM steps
      WHERE first_gap BETWEEN 0 AND ${MAX_ACTION_GAP} AND second_gap BETWEEN 0 AND ${MAX_ACTION_GAP}
      GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY count DESC, 1, 2, 3, 4, 5, 6 LIMIT 15
    `);
    // Recent action segments, not full visits: split on the same gap as transitions.
    // Use a bounded sample, ordered by latest segment end, without exposing tab tokens.
    const recent = query(`
      SELECT tab_run_id, ts, layout, action, outcome FROM ui_events
      WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT 100
    `);
    type Segment = Omit<(typeof recent)[number], "tab_run_id">[];
    const segments: Segment[] = [];
    const currentByTab = new Map<unknown, Segment>();
    for (const { tab_run_id, ...event } of recent) {
      const current = currentByTab.get(tab_run_id);
      if (current && Number(current.at(-1)!.ts) - Number(event.ts) <= MAX_ACTION_GAP) {
        current.push(event);
      } else if (segments.length < 10) {
        const segment = [event];
        segments.push(segment);
        currentByTab.set(tab_run_id, segment);
      } else {
        currentByTab.delete(tab_run_id);
      }
    }
    const searches = query(`
      SELECT ts, layout, outcome, detail FROM ui_events JOIN search_events ON event_id = id
      WHERE ts >= ? ORDER BY ts DESC, id DESC LIMIT 100
    `).map(({ ts, layout, outcome, detail }) => ({
      ts: Number(ts),
      layout: String(layout),
      outcome: String(outcome),
      ...(JSON.parse(String(detail)) as SearchDetail),
    }));
    const dismissalPatterns = query(`
      SELECT project_id, role, reasons, is_active, (unread > 0) AS had_unread, count(*) AS count
      FROM needs_dismissals WHERE ts >= ?
      GROUP BY project_id, role, reasons, is_active, had_unread
      ORDER BY count DESC, project_id, role, reasons
      LIMIT 50
    `).map((row) => ({
      project_id: (row.project_id as string | null) ?? null,
      role: row.role as NeedsDismissRole,
      reasons: JSON.parse(String(row.reasons)) as NeedsDismissReason[],
      is_active: Boolean(row.is_active),
      had_unread: Boolean(row.had_unread),
      count: Number(row.count),
    }));
    const recentDismissals = query(`
      SELECT ts, layout, workspace_id, project_id, role, reasons, workspace_state,
        unread, is_active, pending_lead_review, has_terminal_failure,
        failed_aside_count, missed_count, dialog_methods, idle_ms
      FROM needs_dismissals WHERE ts >= ?
      ORDER BY ts DESC, id DESC LIMIT 50
    `).map((row) => ({
      ts: Number(row.ts),
      layout: String(row.layout),
      workspace_id: String(row.workspace_id),
      project_id: (row.project_id as string | null) ?? null,
      role: row.role as NeedsDismissRole,
      reasons: JSON.parse(String(row.reasons)) as NeedsDismissReason[],
      workspace_state: row.workspace_state as NeedsDismissWorkspaceState,
      unread: Number(row.unread),
      is_active: Boolean(row.is_active),
      pending_lead_review: Boolean(row.pending_lead_review),
      has_terminal_failure: Boolean(row.has_terminal_failure),
      failed_aside_count: Number(row.failed_aside_count),
      missed_count: Number(row.missed_count),
      dialog_methods: JSON.parse(String(row.dialog_methods)) as NeedsDismissDialogMethod[],
      idle_ms: Number(row.idle_ms),
    }));
    const lifecycleByStage = query(`
      SELECT stage, role, reasons, clear_reason, was_opened, count(*) AS count,
        CAST(ROUND(AVG(wait_ms)) AS INTEGER) AS avg_wait_ms,
        CAST(ROUND(AVG(dwell_ms)) AS INTEGER) AS avg_dwell_ms,
        CAST(ROUND(AVG(open_to_clear_ms)) AS INTEGER) AS avg_open_to_clear_ms
      FROM needs_lifecycle WHERE ts >= ?
      GROUP BY stage, role, reasons, clear_reason, was_opened
      ORDER BY count DESC, stage, role, reasons, clear_reason
      LIMIT 50
    `).map((row) => ({
      stage: row.stage as NeedsLifecycleStage,
      role: row.role as NeedsDismissRole,
      reasons: JSON.parse(String(row.reasons)) as NeedsDismissReason[],
      clear_reason: (row.clear_reason as NeedsClearReason | null) ?? null,
      was_opened: row.was_opened === null ? null : Boolean(row.was_opened),
      count: Number(row.count),
      avg_wait_ms: row.avg_wait_ms === null ? null : Number(row.avg_wait_ms),
      avg_dwell_ms: row.avg_dwell_ms === null ? null : Number(row.avg_dwell_ms),
      avg_open_to_clear_ms:
        row.avg_open_to_clear_ms === null ? null : Number(row.avg_open_to_clear_ms),
    }));
    const recentLifecycle = query(`
      SELECT ts, layout, stage, episode_id, workspace_id, project_id, role, reasons,
        workspace_state, unread, is_active, pending_lead_review, has_terminal_failure,
        failed_aside_count, missed_count, dialog_methods, source, wait_ms,
        clear_reason, dwell_ms, open_to_clear_ms, was_opened
      FROM needs_lifecycle WHERE ts >= ?
      ORDER BY ts DESC, id DESC LIMIT 50
    `).map((row) => ({
      ts: Number(row.ts),
      layout: String(row.layout),
      stage: row.stage as NeedsLifecycleStage,
      episode_id: String(row.episode_id),
      workspace_id: String(row.workspace_id),
      project_id: (row.project_id as string | null) ?? null,
      role: row.role as NeedsDismissRole,
      reasons: JSON.parse(String(row.reasons)) as NeedsDismissReason[],
      workspace_state: row.workspace_state as NeedsDismissWorkspaceState,
      unread: Number(row.unread),
      is_active: Boolean(row.is_active),
      pending_lead_review: Boolean(row.pending_lead_review),
      has_terminal_failure: Boolean(row.has_terminal_failure),
      failed_aside_count: Number(row.failed_aside_count),
      missed_count: Number(row.missed_count),
      dialog_methods: JSON.parse(String(row.dialog_methods)) as NeedsDismissDialogMethod[],
      source: (row.source as NeedsOpenSource | null) ?? null,
      wait_ms: row.wait_ms === null ? null : Number(row.wait_ms),
      clear_reason: (row.clear_reason as NeedsClearReason | null) ?? null,
      dwell_ms: row.dwell_ms === null ? null : Number(row.dwell_ms),
      open_to_clear_ms: row.open_to_clear_ms === null ? null : Number(row.open_to_clear_ms),
      was_opened: row.was_opened === null ? null : Boolean(row.was_opened),
    }));
    return {
      enabled: true,
      days,
      counts,
      transitions,
      triples,
      recentChains: segments.map((segment) => segment.reverse()),
      searches,
      needsDismissals: {
        byPattern: dismissalPatterns,
        recent: recentDismissals,
      },
      needsLifecycle: {
        byStage: lifecycleByStage,
        recent: recentLifecycle,
      },
    };
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.db?.close();
    this.db = undefined;
    this.config = { ...this.config, enabled: false };
  }
}
