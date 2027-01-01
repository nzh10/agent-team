import { useEffect, useLayoutEffect, useRef } from "react";
import {
  cleanSearchText,
  type SearchDetail,
  type SearchResultDetail,
} from "../../../shared/telemetry";
import { recordTelemetry, telemetryId } from "../ui/telemetry";

type Input = {
  openedAt: number;
  mode: string;
  query: string;
  scope?: string;
  origin?: string;
  pending: boolean;
  composing: boolean;
  count: number;
  previewRank?: number;
  previewKey?: string;
  result: (index: number) => SearchResultDetail;
};

export function useSearchTelemetry(input: Input) {
  const { query, mode, scope, pending, composing, count, previewRank } = input;
  const previewElement = useRef<HTMLDivElement>(null);
  const started = useRef<number | undefined>(input.openedAt);
  const visit = useRef<{
    id: string;
    start: number;
    changed: number;
    ready?: number;
    last?: Input;
    closed?: boolean;
    viewedAt?: number;
    copied?: boolean;
  }>(undefined);

  function report(
    outcome: "open" | "trigger" | "cancel" | "activate",
    via?: SearchDetail["via"],
    index?: number,
  ) {
    const state = visit.current;
    const latest = state?.last;
    if (!state || !latest || state.closed) return;
    const { mode, query, scope, origin, pending, count, result, previewRank } = latest;
    recordTelemetry("search.palette", outcome, {
      visit: state.id,
      mode,
      query: cleanSearchText(query),
      scope: scope && cleanSearchText(scope),
      origin: origin && cleanSearchText(origin),
      elapsed_ms: Math.round(performance.now() - state.start),
      ready_ms: state.ready,
      // During a remote search only the fresh local prefix is eligible.
      ...(pending ? { pending: true } : { results: count }),
      top: Array.from({ length: Math.min(5, count) }, (_, i) => result(i)),
      preview: previewRank ? result(previewRank - 1) : undefined,
      selected: index === undefined ? undefined : result(index),
      via,
    });
  }

  useLayoutEffect(() => {
    const now = performance.now();
    if (!visit.current) {
      const id = telemetryId();
      if (!id) return;
      visit.current = { id, start: input.openedAt, changed: now };
    }
    const state = visit.current;
    const previous = state.last;
    if (
      !previous ||
      previous.mode !== mode ||
      previous.query !== query ||
      previous.scope !== scope
    ) {
      state.changed = started.current ?? now;
      started.current = undefined;
      state.ready = undefined;
      state.copied = false;
      state.viewedAt = undefined;
    }
    if (!pending && !composing) state.ready ??= Math.round(now - state.changed);
    // Duplicate message hits suppress the Peek button. Capture the committed
    // DOM before unmount so dismissals cannot count a hidden preview.
    state.last =
      previewRank && !previewElement.current?.querySelector("button")
        ? { ...input, previewRank: undefined }
        : input;
    if (!state.last.previewRank) state.viewedAt = undefined;
    else if (previous?.previewKey !== input.previewKey || !state.viewedAt) state.viewedAt = now;
    if (!previous) report("open");
  });

  useEffect(() => {
    if (composing || !visit.current) return;
    // Capture paused searches, including slow requests, zero results and changes of Peek.
    // Immediate choices and dismissals also capture the final input.
    const timer = setTimeout(() => report("trigger"), 250);
    return () => clearTimeout(timer);
  }, [mode, query, scope, pending, composing, count, previewRank]);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Escape, outside taps and the close button all unmount the dialog.
      // Ignore StrictMode's synchronous effect replay.
      queueMicrotask(() => {
        if (mounted.current) return;
        const state = visit.current;
        const read = state?.viewedAt !== undefined && performance.now() - state.viewedAt >= 1500;
        report("cancel", state?.copied ? "copy" : read ? "preview" : undefined);
      });
    };
  }, []);

  function trackChoice(via: SearchDetail["via"], index?: number, closes = true) {
    if (via === "copy" && visit.current) visit.current.copied = true;
    report("activate", via, index);
    if (closes && visit.current) visit.current.closed = true;
  }

  return {
    trackChoice,
    previewElement,
    beginQuery: () => {
      started.current = performance.now();
    },
  };
}
