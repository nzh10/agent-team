import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { type StreamEvent } from "../domain/client";
import { toolNameOf } from "../state/stream";
import { Icon } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";
import type { TimelineBlock, TimelineEvent } from "./events";
import {
  TranscriptChoiceScope,
  useResetTranscriptChoices,
  useTranscriptChoice,
} from "./transcriptChoices";
import { ChatFoldBody, useChatFold } from "./useChatFold";
import { pinTranscriptMotion, trackFoldMotion } from "../viewport/transcriptTailSlack";

import { EventItem, hasVisibleEventBody } from "./EventItem";
import { chipClassFor, chipLabelFor } from "./toolPresentation";
import { TimelineBlockItem, timelineBlockKey } from "./TimelineCards";
import { BottomCollapse } from "./TraceCollapse";

function stepSummary(regular: StreamEvent[]): string {
  const count = (kind: string) => regular.filter((e) => e.kind === kind).length;
  const thinkingCount = count("thinking");
  const toolCount = count("tool_use");
  const errorCount = count("error");
  const resultCount = count("tool_result");
  const parts: string[] = [];
  if (thinkingCount > 0) parts.push(`${thinkingCount} thinking`);
  if (toolCount > 0) parts.push(`${toolCount} tool call${toolCount === 1 ? "" : "s"}`);
  if (resultCount > 0) parts.push(`${resultCount} result${resultCount === 1 ? "" : "s"}`);
  if (errorCount > 0) parts.push(`${errorCount} error${errorCount === 1 ? "" : "s"}`);
  const other = regular.length - thinkingCount - toolCount - resultCount - errorCount;
  if (other > 0) parts.push(`${other} other`);
  if (parts.length === 0) parts.push(`${regular.length} event${regular.length === 1 ? "" : "s"}`);
  return parts.join(", ");
}

// Tool names in order of first use, for the collapsed step header.
function stepTools(regular: StreamEvent[]): string[] {
  const seen: string[] = [];
  for (const e of regular) {
    if (e.kind !== "tool_use") continue;
    const n = toolNameOf(e);
    if (n && !seen.includes(n)) seen.push(n);
  }
  return seen;
}

function isLargeStepBox(events: TimelineEvent[], live?: string): boolean {
  if (events.length >= 12) return true;
  let chars = live?.length ?? 0;
  if (chars >= 24_000) return true;
  for (const ev of events) {
    chars +=
      Math.max(ev.content.length, ev.contentLength ?? 0, ev.bodyLength ?? 0) +
      (ev.workflowScript?.length ?? 0);
    if (chars >= 24_000) return true;
  }
  return false;
}

function StepTools({ tools }: { tools: string[] }) {
  const strip = useRef<HTMLSpanElement>(null);
  const track = useRef<HTMLSpanElement>(null);
  const [fadeStart, setFadeStart] = useState(false);
  const [fadeEnd, setFadeEnd] = useState(false);
  const measure = useCallback(() => {
    // A queued resize can arrive after React clears the ref, before effect cleanup.
    const el = strip.current;
    if (!el) return;
    setFadeStart(el.scrollLeft > 1);
    setFadeEnd(el.scrollWidth - el.clientWidth - el.scrollLeft > 1);
  }, []);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip.current!);
    observer.observe(track.current!);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <span
      className="step-tools"
      ref={strip}
      onScroll={measure}
      tabIndex={fadeStart || fadeEnd ? 0 : undefined}
      data-fade-start={fadeStart || undefined}
      data-fade-end={fadeEnd || undefined}
    >
      <span className="step-tools-track" ref={track}>
        {tools.slice(0, 6).map((t) => (
          <span key={t} className={`event-chip chip-mini ${chipClassFor(t, "tool_use")}`}>
            {chipLabelFor(t)}
          </span>
        ))}
        {tools.length > 6 && <span className="step-tools-more">+{tools.length - 6}</span>}
      </span>
    </span>
  );
}

// Live thinking joins the last box without changing the reader's choice to open it.
const StepBox = memo(function StepBox({
  events,
  live,
  onLoadDetails,
  onExpand,
}: {
  events: TimelineEvent[];
  live?: string;
  onLoadDetails?: () => void;
  onExpand?: () => void;
}) {
  const [toggled, setToggled] = useTranscriptChoice<boolean>("steps", false);
  const reset = useResetTranscriptChoices();
  const footerRef = useRef<HTMLDivElement>(null);
  const landTimerRef = useRef<number | undefined>(undefined);
  const cancelSkipRef = useRef<(() => void) | null>(null);
  const [isMid, setIsMid] = useState(false);
  const hasSettledBody = useMemo(() => events.some(hasVisibleEventBody), [events]);
  const hasBody = hasSettledBody || !!live?.trim();
  const open = hasBody && toggled;
  const close = () => {
    cancelSkipRef.current?.();
    reset("step:");
    setToggled(false);
  };
  const largeStepBox = isLargeStepBox(events, live);
  const fold = useChatFold(open, undefined, largeStepBox);
  const tools = useMemo(() => stepTools(events), [events]);
  const summary = useMemo(() => stepSummary(events), [events]);
  const settledItems = useMemo(
    () =>
      fold.mounted
        ? events.map((ev, i) => (
            <TranscriptChoiceScope key={i} id={`step:${i}`}>
              <EventItem ev={ev} onLoadDetails={onLoadDetails} />
            </TranscriptChoiceScope>
          ))
        : null,
    [fold.mounted, events, onLoadDetails],
  );
  useEffect(
    () => () => {
      cancelSkipRef.current?.();
      window.clearTimeout(landTimerRef.current);
    },
    [],
  );
  useEffect(() => {
    if (!open) {
      setIsMid(false);
      return;
    }
    const head = fold.header.current;
    const footer = footerRef.current;
    const body = fold.body.current;
    const host = head?.closest<HTMLElement>(".messages");
    if (!head || !footer || !body || !host) {
      setIsMid(false);
      return;
    }
    const TOP_INSET = 6;
    const BOTTOM_INSET = 24;
    let frame = 0;
    const measure = () => {
      const hr = head.getBoundingClientRect();
      const fr = footer.getBoundingClientRect();
      const sr = host.getBoundingClientRect();
      setIsMid(hr.bottom <= sr.top + TOP_INSET && fr.top >= sr.bottom - BOTTOM_INSET);
    };
    const schedule = () => {
      if (frame) return;
      if (typeof requestAnimationFrame !== "function") return measure();
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    measure();
    host.addEventListener("scroll", schedule, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(schedule);
      ro.observe(host);
      // Inner tool folds move the footer without resizing it.
      ro.observe(body);
    }
    return () => {
      if (frame > 0 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      host.removeEventListener("scroll", schedule);
      ro?.disconnect();
    };
  }, [open, fold.header, fold.body]);
  const pending = events.length === 0 && !hasBody;
  const showSkip = open && isMid;
  const toggle = () => {
    fold.prepare("top");
    if (open) close();
    else {
      (onExpand ?? onLoadDetails)?.();
      setToggled(true);
    }
  };
  const skipToEnd = (event: MouseEvent<HTMLButtonElement>) => {
    const footer = footerRef.current;
    const host = footer?.closest<HTMLElement>(".messages");
    if (!footer || !host) return;
    cancelSkipRef.current?.();
    const group = footer.closest<HTMLElement>(".step-group");
    const keyboard = event.detail === 0;
    const isReduced = () =>
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    // Land BottomCollapse cleanly at the bottom of the reading viewport—above
    // the composer, .messages's 20px bottom fade mask, and any floating
    // .jump-latest pill—rather than hoisting it to the top.
    const LANDING_BOTTOM_MARGIN = 56;
    const computeTargetTop = () => {
      const hostRect = host.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      const maxScroll = Math.max(0, host.scrollHeight - host.clientHeight);
      const rawTarget =
        host.scrollTop + (footerRect.bottom - hostRect.bottom) + LANDING_BOTTOM_MARGIN;
      return Math.max(0, Math.min(rawTarget, maxScroll));
    };
    const triggerLanding = () => {
      if (isReduced()) return;
      footer.classList.remove("landed");
      void footer.offsetWidth;
      footer.classList.add("landed");
      window.clearTimeout(landTimerRef.current);
      landTimerRef.current = window.setTimeout(() => {
        footerRef.current?.classList.remove("landed");
      }, 750);
    };
    const releaseSkipping = (anchorFooter: boolean) => {
      const before = anchorFooter ? footer.getBoundingClientRect().top : 0;
      if (group) delete group.dataset.skipping;
      delete host.dataset.skipping;
      if (anchorFooter) {
        const delta = footer.getBoundingClientRect().top - before;
        if (Math.abs(delta) >= 0.5) host.scrollTop = Math.max(0, host.scrollTop + delta);
      }
    };

    let frame = 0;
    let settled = false;
    const input = new AbortController();
    let untrack = () => {};
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      if (frame > 0 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      frame = 0;
      input.abort();
      if (cancelSkipRef.current === cancel) cancelSkipRef.current = null;
      if (completed) {
        host.scrollTop = computeTargetTop();
        releaseSkipping(true);
        pinTranscriptMotion(host);
        untrack();
        triggerLanding();
      } else {
        releaseSkipping(false);
        untrack();
      }
    };
    const cancel = () => finish(false);
    cancelSkipRef.current = cancel;
    // Track before revealing content-visibility: auto rows so TranscriptReader's
    // ResizeObserver does not restore the pre-skip anchor and fight the scroll.
    untrack = trackFoldMotion(host, cancel);
    if (group) group.dataset.skipping = "";
    host.dataset.skipping = "";

    // Transfer keyboard ownership once on activation so arrival never steals
    // focus back if the user moved into the composer mid-glide.
    if (keyboard) {
      footer.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    }

    let startTop = host.scrollTop;
    const initialTarget = computeTargetTop();
    const distance = initialTarget - startTop;
    if (distance <= 0.5 || isReduced() || typeof window.requestAnimationFrame !== "function") {
      finish(true);
      return;
    }

    const duration = Math.round(Math.min(440, Math.max(220, 180 + Math.sqrt(distance) * 3)));
    let startTime: number | null = null;
    let expectedTop = startTop;
    const easeOutQuart = (t: number) => 1 - (1 - t) ** 4;
    const step = (now: number) => {
      if (settled) return;
      const ts = Number.isFinite(now) && now > 0 ? now : performance.now();
      if (startTime === null) startTime = Math.max(0, ts - 16);
      const shift = host.scrollTop - expectedTop;
      if (Math.abs(shift) >= 0.5) startTop += shift;
      const t = Math.min(1, (ts - startTime) / duration);
      const targetTop = computeTargetTop();
      if (t >= 1 || Math.abs(targetTop - host.scrollTop) < 0.5) {
        finish(true);
        return;
      }
      const nextTop = startTop + (targetTop - startTop) * easeOutQuart(t);
      host.scrollTop = nextTop;
      expectedTop = host.scrollTop;
      frame = window.requestAnimationFrame(step);
    };
    const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    preference?.addEventListener(
      "change",
      () => {
        if (preference.matches) finish(true);
      },
      { signal: input.signal },
    );
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"] as const) {
      host.addEventListener(type, cancel, {
        capture: true,
        passive: true,
        signal: input.signal,
      });
    }
    frame = window.requestAnimationFrame(step);
  };
  // The persisted event takes the same slot, preserving state inside its Markdown body.
  const items =
    settledItems && live != null
      ? [
          ...settledItems,
          <TranscriptChoiceScope key={events.length} id={`step:${events.length}`}>
            <EventItem ev={{ kind: "thinking", content: live }} liveThinking />
          </TranscriptChoiceScope>,
        ]
      : settledItems;
  return (
    <div className={`step-group${open ? " open" : ""}${pending ? " step-group-pending" : ""}`}>
      {hasBody ? (
        <button
          type="button"
          className="events-toggle trace-header-toggle"
          ref={fold.toggle}
          aria-expanded={open}
          {...telemetryTarget("trace.step_toggle")}
          aria-label={open ? "Collapse steps" : "Expand steps"}
          title={open ? "Collapse steps" : "Expand steps"}
          onClick={toggle}
        >
          <Icon name="chevron" />
        </button>
      ) : (
        <span className="trace-header-placeholder" aria-hidden="true" />
      )}
      <div
        className={`step-header${hasBody ? "" : " step-header-static"}`}
        ref={fold.header}
        {...telemetryTarget(hasBody ? "trace.step_toggle" : undefined)}
        onClick={hasBody ? toggle : undefined}
      >
        {events.length > 0 ? (
          <span className="step-summary">{summary}</span>
        ) : hasBody ? (
          <span className="step-thinking-label">Reasoning</span>
        ) : null}
        {!open && tools.length > 0 && <StepTools tools={tools} />}
      </div>
      {fold.mounted && (
        <>
          <div className="step-rail-col" aria-hidden={!showSkip}>
            {showSkip && (
              <button
                type="button"
                className="step-rail-skip"
                aria-label="Jump to end of steps"
                title="Jump to end of steps"
                onClick={skipToEnd}
              >
                <Icon name="arrowDownToLine" />
              </button>
            )}
          </div>
          <ChatFoldBody body={fold.body} inner={fold.inner} open={open} className="events-list">
            {items}
            <BottomCollapse
              footerRef={footerRef}
              onClick={() => {
                fold.prepare("bottom");
                close();
              }}
              label="Collapse steps"
              action="trace.step_toggle"
            />
          </ChatFoldBody>
        </>
      )}
    </div>
  );
});

// A segment's events in timeline order: each subagent card and banner is a
// boundary, so the step boxes between them count only what happened there.
type StepTimelineProps = {
  blocks: TimelineBlock[];
  messageId?: string;
  onCancelSubagent?: (taskId: string) => void;
  onLoadDetails?: () => void;
  onExpand?: () => void;
  // The empty string reserves the same box before the first thinking text arrives.
  live?: string;
};

const EMPTY_STEPS = { kind: "steps", events: [] } satisfies TimelineBlock;

export const StepTimeline = memo(function StepTimeline({
  blocks,
  messageId,
  onCancelSubagent,
  onLoadDetails,
  onExpand,
  live,
}: StepTimelineProps) {
  if (live != null && blocks.at(-1)?.kind !== "steps") {
    blocks = [...blocks, EMPTY_STEPS];
  }
  return (
    <>
      {blocks.map((block, i) => {
        if (block.kind === "steps") {
          return (
            <TranscriptChoiceScope key={`s${i}`} id={`steps:${i}`}>
              <StepBox
                events={block.events}
                live={i === blocks.length - 1 ? live : undefined}
                onLoadDetails={onLoadDetails}
                onExpand={onExpand}
              />
            </TranscriptChoiceScope>
          );
        }
        return (
          <TranscriptChoiceScope key={timelineBlockKey(block, i)} id={timelineBlockKey(block, i)}>
            <TimelineBlockItem
              block={block}
              messageId={messageId}
              onCancelSubagent={onCancelSubagent}
              onLoadDetails={onExpand ?? onLoadDetails}
            />
          </TranscriptChoiceScope>
        );
      })}
    </>
  );
});
