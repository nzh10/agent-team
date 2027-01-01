import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type {
  NeedsDismissalDetail,
  NeedsLifecycleDetail,
  TelemetryEvent,
} from "../../../shared/telemetry";
import { yaatLayout } from "../../src/storage/layout";
import { telemetryBatchSchema, TelemetryStore } from "../../src/storage/telemetry";

const run = "a".repeat(32);
const event = (ts: number, outcome: TelemetryEvent["outcome"] = "open"): TelemetryEvent => ({
  ts,
  layout: "wide",
  action: "confirm.clear_context",
  outcome,
});

const dismissDetail = (overrides: Partial<NeedsDismissalDetail> = {}): NeedsDismissalDetail => ({
  workspace_id: "ws-1797412285595-9yu90x",
  project_id: "proj-1796015155256-n91t",
  role: "worker",
  reasons: ["Review"],
  workspace_state: "idle",
  unread: 0,
  is_active: false,
  pending_lead_review: false,
  has_terminal_failure: false,
  failed_aside_count: 0,
  missed_count: 0,
  dialog_methods: [],
  idle_ms: 45_000,
  ...overrides,
});

it("keeps exactly-60-second ties together and retains only the latest ten action segments", () => {
  const dir = mkdtempSync(join(tmpdir(), "yaat-telemetry-"));
  const now = Date.now();
  const steps = Array.from({ length: 11 }, (_, i) => event(now - (10 - i) * 121_000));
  const pair = [event(steps[10].ts - 60_000), event(steps[10].ts, "confirm")];
  const store = new TelemetryStore(dir, { enabled: true, retention_days: 30 });
  try {
    store.append({ tab_run_id: run, events: [...steps, ...pair] }, now);
    expect(store.summary(30, now).recentChains).toEqual([
      [pair[0], steps[10], pair[1]],
      ...steps
        .slice(1, 10)
        .reverse()
        .map((step) => [step]),
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

it("keeps palette queries and ranked choices with their events through reopen and pruning", () => {
  const dir = mkdtempSync(join(tmpdir(), "yaat-telemetry-search-"));
  const now = Date.now();
  const ts = now - 2 * 86_400_000;
  const selected = { kind: "session", title: "手机侧栏", id: "ws-a", rank: 2 };
  const search = {
    visit: "b".repeat(32),
    mode: "All",
    query: "侧栏",
    elapsed_ms: 475,
    ready_ms: 163,
    results: 2,
    top: [{ kind: "issue", title: "侧栏布局", rank: 1 }, selected],
    selected,
    via: "peek",
  };
  const choice = { ts, layout: "narrow", action: "search.palette", outcome: "activate", search };
  const parse = (item: unknown) =>
    telemetryBatchSchema.safeParse({ tab_run_id: run, events: [item] });
  expect(parse({ ...choice, action: "panel.board" }).success).toBe(false);
  expect(parse({ ...choice, search: undefined }).success).toBe(false);
  expect(
    parse({ ...choice, search: { ...search, selected: { ...selected, rank: 0 } } }).success,
  ).toBe(false);

  const store = new TelemetryStore(dir, { enabled: true, retention_days: 7 });
  try {
    store.append(telemetryBatchSchema.parse({ tab_run_id: run, events: [choice, event(ts)] }), now);
    store.close();
    expect(store.summary(7).searches).toEqual([]);
    store.configure({ enabled: true, retention_days: 7 });
    expect(store.summary(7).searches).toEqual([
      { ts, layout: "narrow", outcome: "activate", ...search },
    ]);
    store.configure({ enabled: true, retention_days: 1 });
    // A summary JOIN would also hide orphaned detail rows without deleting them.
    using db = new DatabaseSync(yaatLayout(dir).telemetryFile, { readOnly: true });
    expect(db.prepare("SELECT 1 FROM search_events").get()).toBeUndefined();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

it("stores, aggregates, validates, and prunes structured needs.dismiss telemetry", () => {
  const dir = mkdtempSync(join(tmpdir(), "yaat-telemetry-dismiss-"));
  const now = Date.now();
  const detailA = dismissDetail();
  const detailB = dismissDetail({
    workspace_id: "ws-chat-1",
    project_id: null,
    role: "chat",
    reasons: ["Failed", "Missed"],
    workspace_state: "error",
    unread: 2,
    is_active: true,
    has_terminal_failure: true,
    missed_count: 1,
    idle_ms: 1200,
  });

  // Schema rejects free text/spaces in opaque IDs and detail on unrelated actions.
  expect(
    telemetryBatchSchema.safeParse({
      tab_run_id: run,
      events: [
        { ts: now, layout: "wide", action: "needs.dismiss", outcome: "trigger", detail: detailA },
      ],
    }).success,
  ).toBe(true);
  expect(
    telemetryBatchSchema.safeParse({
      tab_run_id: run,
      events: [
        {
          ts: now,
          layout: "wide",
          action: "needs.dismiss",
          outcome: "trigger",
          detail: dismissDetail({ workspace_id: "bad / name with spaces" }),
        },
      ],
    }).success,
  ).toBe(false);
  expect(
    telemetryBatchSchema.safeParse({
      tab_run_id: run,
      events: [
        { ts: now, layout: "wide", action: "chat.send", outcome: "trigger", detail: detailA },
      ],
    }).success,
  ).toBe(false);
  expect(
    telemetryBatchSchema.safeParse({
      tab_run_id: run,
      events: [{ ts: now, layout: "wide", action: "needs.dismiss", outcome: "trigger" }],
    }).success,
  ).toBe(false);

  const store = new TelemetryStore(dir, { enabled: true, retention_days: 7 });
  try {
    store.append(
      {
        tab_run_id: run,
        events: [
          // Expired row should be dropped on append.
          {
            ts: now - 10 * 86_400_000,
            layout: "wide",
            action: "needs.dismiss",
            outcome: "trigger",
            detail: detailA,
          },
          {
            ts: now - 2000,
            layout: "wide",
            action: "needs.dismiss",
            outcome: "trigger",
            detail: detailA,
          },
          {
            ts: now - 1000,
            layout: "wide",
            action: "needs.dismiss",
            outcome: "trigger",
            detail: detailA,
          },
          {
            ts: now,
            layout: "narrow",
            action: "needs.dismiss",
            outcome: "trigger",
            detail: detailB,
          },
        ],
      },
      now,
    );

    const report = store.summary(30, now);
    expect(report.counts).toEqual([
      { layout: "narrow", action: "needs.dismiss", outcome: "trigger", count: 1 },
      { layout: "wide", action: "needs.dismiss", outcome: "trigger", count: 2 },
    ]);
    expect(report.needsDismissals.byPattern).toEqual([
      {
        project_id: "proj-1796015155256-n91t",
        role: "worker",
        reasons: ["Review"],
        is_active: false,
        had_unread: false,
        count: 2,
      },
      {
        project_id: null,
        role: "chat",
        reasons: ["Failed", "Missed"],
        is_active: true,
        had_unread: true,
        count: 1,
      },
    ]);
    expect(report.needsDismissals.recent).toHaveLength(3);
    expect(report.needsDismissals.recent[0]).toMatchObject({
      layout: "narrow",
      workspace_id: "ws-chat-1",
      project_id: null,
      role: "chat",
      reasons: ["Failed", "Missed"],
      unread: 2,
      is_active: true,
      has_terminal_failure: true,
      missed_count: 1,
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

it("validates, persists, aggregates, and prunes Needs you lifecycle telemetry", () => {
  const dir = mkdtempSync(join(tmpdir(), "yaat-telemetry-lifecycle-"));
  const now = Date.now();
  const baseLifecycle = (overrides: Partial<NeedsLifecycleDetail> = {}): NeedsLifecycleDetail => ({
    episode_id: "ep-1a2b3c4d",
    workspace_id: "ws-worker-1",
    project_id: "proj-1",
    role: "worker",
    reasons: ["Ask"],
    workspace_state: "waiting",
    unread: 1,
    is_active: false,
    pending_lead_review: false,
    has_terminal_failure: false,
    failed_aside_count: 0,
    missed_count: 0,
    dialog_methods: ["questions"],
    ...overrides,
  });

  const parse = (item: unknown) =>
    telemetryBatchSchema.safeParse({ tab_run_id: run, events: [item] });

  const enterEvt = {
    ts: now - 10_000,
    layout: "wide" as const,
    action: "needs.enter" as const,
    outcome: "trigger" as const,
    needs: baseLifecycle(),
  };
  const openEvt = {
    ts: now - 7_000,
    layout: "wide" as const,
    action: "needs.open" as const,
    outcome: "open" as const,
    needs: baseLifecycle({ source: "sidebar", wait_ms: 3_000 }),
  };
  const clearAnsweredEvt = {
    ts: now - 2_000,
    layout: "wide" as const,
    action: "needs.clear" as const,
    outcome: "trigger" as const,
    needs: baseLifecycle({
      is_active: true,
      clear_reason: "answered",
      dwell_ms: 8_000,
      open_to_clear_ms: 5_000,
      was_opened: true,
    }),
  };
  const clearDismissedEvt = {
    ts: now - 1_000,
    layout: "narrow" as const,
    action: "needs.clear" as const,
    outcome: "trigger" as const,
    needs: baseLifecycle({
      episode_id: "ep-dismissed-1",
      workspace_id: "ws-chat-2",
      project_id: null,
      role: "chat",
      reasons: ["Failed"],
      workspace_state: "error",
      has_terminal_failure: true,
      dialog_methods: [],
      clear_reason: "dismissed",
      dwell_ms: 4_500,
      open_to_clear_ms: null,
      was_opened: false,
    }),
  };
  expect(parse(enterEvt).success).toBe(true);
  expect(parse(openEvt).success).toBe(true);
  expect(parse(clearAnsweredEvt).success).toBe(true);
  expect(parse(clearDismissedEvt).success).toBe(true);

  expect(parse({ ...enterEvt, needs: baseLifecycle({ episode_id: "bad space" }) }).success).toBe(
    false,
  );
  expect(parse({ ...enterEvt, needs: baseLifecycle({ clear_reason: "viewed" }) }).success).toBe(
    false,
  );
  expect(parse({ ...openEvt, outcome: "trigger" }).success).toBe(false);
  expect(parse({ ...openEvt, needs: baseLifecycle({ source: "sidebar" }) }).success).toBe(false);
  expect(
    parse({
      ...clearAnsweredEvt,
      needs: baseLifecycle({ clear_reason: "bogus" as never, dwell_ms: 1 }),
    }).success,
  ).toBe(false);
  expect(
    parse({ ...clearAnsweredEvt, needs: baseLifecycle({ clear_reason: "viewed" }) }).success,
  ).toBe(false);
  expect(
    parse({
      ts: now,
      layout: "wide",
      action: "chat.send",
      outcome: "trigger",
      needs: baseLifecycle(),
    }).success,
  ).toBe(false);
  expect(parse({ ...enterEvt, detail: dismissDetail() }).success).toBe(false);

  const store = new TelemetryStore(dir, { enabled: true, retention_days: 7 });
  try {
    store.append(
      {
        tab_run_id: run,
        events: [
          { ...enterEvt, ts: now - 10 * 86_400_000 },
          enterEvt,
          openEvt,
          clearAnsweredEvt,
          clearDismissedEvt,
        ],
      },
      now,
    );

    const report = store.summary(30, now);
    expect(report.needsLifecycle.recent).toHaveLength(4);
    expect(report.needsLifecycle.recent[0]).toMatchObject({
      stage: "clear",
      episode_id: "ep-dismissed-1",
      clear_reason: "dismissed",
      dwell_ms: 4_500,
      open_to_clear_ms: null,
      was_opened: false,
    });
    expect(report.needsLifecycle.recent[1]).toMatchObject({
      stage: "clear",
      episode_id: "ep-1a2b3c4d",
      clear_reason: "answered",
      dwell_ms: 8_000,
      open_to_clear_ms: 5_000,
      was_opened: true,
    });
    expect(report.needsLifecycle.byStage).toContainEqual({
      stage: "open",
      role: "worker",
      reasons: ["Ask"],
      clear_reason: null,
      was_opened: null,
      count: 1,
      avg_wait_ms: 3_000,
      avg_dwell_ms: null,
      avg_open_to_clear_ms: null,
    });
    expect(report.needsLifecycle.byStage).toContainEqual({
      stage: "clear",
      role: "worker",
      reasons: ["Ask"],
      clear_reason: "answered",
      was_opened: true,
      count: 1,
      avg_wait_ms: null,
      avg_dwell_ms: 8_000,
      avg_open_to_clear_ms: 5_000,
    });

    store.configure({ enabled: true, retention_days: 0 });
    using db = new DatabaseSync(yaatLayout(dir).telemetryFile, { readOnly: true });
    expect(db.prepare("SELECT 1 FROM needs_lifecycle").get()).toBeUndefined();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

it("links strict memory inspection events and prunes them with the UI event", () => {
  const dir = mkdtempSync(join(tmpdir(), "yaat-telemetry-memory-"));
  const store = new TelemetryStore(dir, { enabled: true, retention_days: 3 });
  const ts = Date.now() - 2 * 86400000;
  const inspect = { ...event(ts), action: "memory.inspect" };
  const traceId = "trace";
  const parse = (item: unknown) =>
    telemetryBatchSchema.safeParse({ tab_run_id: run, events: [item] });
  const memory = { view: "card", traceId, cardId: "偏好/文字" };
  expect(parse({ ...inspect, memory: { view: "card", traceId } }).success).toBe(false);
  expect(parse({ ...inspect, memory: { ...memory, content: "private" } }).success).toBe(false);
  expect(parse({ ...event(ts), memory }).success).toBe(false);
  try {
    store.append(
      telemetryBatchSchema.parse({
        tab_run_id: run,
        events: [
          { ...inspect, memory },
          ...["turn", "popover"].map((view) => ({ ...inspect, memory: { traceId, view } })),
        ],
      }),
      Date.now(),
    );
    const db = new DatabaseSync(yaatLayout(dir).telemetryFile, { readOnly: true });
    try {
      const rows = () =>
        db
          .prepare("SELECT view FROM memory_inspections WHERE trace_id=? ORDER BY event_id")
          .all(traceId);
      expect(rows().map((r) => r.view)).toEqual(["card", "turn", "popover"]);
      store.configure({ enabled: true, retention_days: 1 });
      expect(rows()).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
