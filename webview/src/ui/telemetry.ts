import {
  TELEMETRY_BATCH_MAX,
  TELEMETRY_BODY_MAX,
  type MemoryInspectionDetail,
  type NeedsDismissalDetail,
  type NeedsLifecycleDetail,
  type SearchDetail,
  type TelemetryAction,
  type TelemetryBatch,
  type TelemetryEvent,
  type TelemetryOutcome,
} from "../../../shared/telemetry";

import { PHONE } from "./viewportFacts";

const URL = "api/telemetry";
const FLUSH_SIZE = 20;
const CONTENT_TYPE = "application/json";
let enabled = false;
let tabRunId: string | undefined;
let lastTimestamp = 0;
let pending: TelemetryEvent[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let sending = false;

export function configureTelemetry(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  if (next) {
    document.addEventListener("visibilitychange", visibilityChanged);
    window.addEventListener("pagehide", pageHidden);
  } else {
    document.removeEventListener("visibilitychange", visibilityChanged);
    window.removeEventListener("pagehide", pageHidden);
    clearTimer();
    pending = [];
  }
}

export function telemetryId() {
  if (!enabled) return;
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function recordTelemetry(
  action: TelemetryAction,
  outcome: TelemetryOutcome = "trigger",
  detail?: NeedsDismissalDetail | NeedsLifecycleDetail | SearchDetail | MemoryInspectionDetail,
): void {
  if (!enabled || pending.length >= TELEMETRY_BATCH_MAX) return;
  try {
    tabRunId ??= telemetryId();
    // Distinct timestamps keep the visit ordered even if the final beacon
    // arrives before an outstanding POST, or the wall clock is adjusted.
    lastTimestamp = Math.max(lastTimestamp + 1, Date.now());
    pending.push({
      ts: lastTimestamp,
      layout: matchMedia(PHONE).matches ? "narrow" : "wide",
      action,
      outcome,
      ...(detail &&
        ("traceId" in detail
          ? { memory: detail }
          : "visit" in detail
            ? { search: detail }
            : "episode_id" in detail
              ? { needs: detail }
              : { detail })),
    });
    if (pending.length >= FLUSH_SIZE) void flush();
    else if (timer === undefined)
      timer = setTimeout(() => {
        clearTimer();
        void flush();
      }, 5000);
  } catch {
    // Telemetry must not interfere with UI actions.
  }
}

function clearTimer(): void {
  clearTimeout(timer);
  timer = undefined;
}

async function flush(final = false): Promise<void> {
  if (!enabled || !tabRunId || !pending.length || (sending && !final)) return;
  clearTimer();
  const batch: TelemetryBatch = { tab_run_id: tabRunId, events: pending };
  pending = [];
  if (!final) sending = true;
  try {
    // Older servers reject unknown actions for the entire batch.
    const regular = batch.events.filter((e) => !e.memory && !e.search && !e.needs);
    const searches = batch.events.filter((e) => e.search);
    const needs = batch.events.filter((e) => e.needs);
    await Promise.all(
      [regular, searches, needs, batch.events.filter((e) => e.memory)].map((events) =>
        sendBatch(batch.tab_run_id, events, final),
      ),
    );
  } catch {
    // Best effort: don't retry ambiguous writes or surface network failures.
  } finally {
    if (!final) {
      sending = false;
      if (
        pending.length &&
        (document.hidden || pending.length >= FLUSH_SIZE || timer === undefined)
      )
        void flush();
    }
  }
}

async function sendBatch(
  tab_run_id: string,
  events: TelemetryEvent[],
  final: boolean,
): Promise<void> {
  if (!events.length) return;
  const body = JSON.stringify({ tab_run_id, events });
  // Size is in UTF-8 bytes; a few searches can exceed the HTTP limit before
  // reaching the event-count limit. Keep adjacent events deliverable.
  if (new Blob([body]).size > TELEMETRY_BODY_MAX) {
    if (events.length === 1) {
      const [event] = events;
      if (!event.search || event.search.truncated) return;
      // Keep the original choice and rank even when a paste alone
      // exceeds the request limit. Clip only after measuring the full event.
      const { query, selected, ...rest } = event.search;
      const search = {
        ...rest,
        truncated: true,
        query: query.slice(0, 4096),
        top: undefined,
        origin: undefined,
        scope: undefined,
        preview: undefined,
        selected: selected && {
          kind: selected.kind,
          rank: selected.rank,
          title: selected.title.slice(0, 512),
        },
      };
      return sendBatch(tab_run_id, [{ ...event, search }], final);
    }
    const mid = events.length >> 1;
    await Promise.all([
      sendBatch(tab_run_id, events.slice(0, mid), final),
      sendBatch(tab_run_id, events.slice(mid), final),
    ]);
    return;
  }
  // A hidden or frozen page cannot rely on the earlier POST completing
  // before it is suspended, so send this batch without waiting.
  if (final) {
    try {
      if (navigator.sendBeacon?.(URL, new Blob([body], { type: CONTENT_TYPE }))) return;
    } catch {
      // Fall back to a keepalive POST if the browser rejects the beacon.
    }
  }
  await fetch(URL, {
    method: "POST",
    headers: { "Content-Type": CONTENT_TYPE },
    redirect: "error",
    referrerPolicy: "no-referrer",
    keepalive: true,
    body,
  });
}

function visibilityChanged(): void {
  if (document.hidden) void flush(true);
}

function pageHidden(): void {
  void flush(true);
}
