import { useEffect, useState } from "react";
import { type Message, type StreamEvent } from "../domain/client";
import { toolNameOf } from "../state/stream";
import { formatDuration, formatFullDateTime } from "../ui/format";
import { hasOutstandingSubagents } from "./events";
import { chipLabelFor, isRunningTool } from "./toolPresentation";

function elapsedSeconds(now: number, since: number): number {
  return Math.max(0, Math.floor((now - since) / 1000));
}

function nextSecondAt(now: number, since: number): number {
  return since + (elapsedSeconds(now, since) + 1) * 1000;
}

// Schedule against the phase's start, not the previous phase's tick cadence.
function useRenderAt(at: number) {
  const [ticks, tick] = useState(0);
  // Re-arm even at the same deadline if the wall clock moved backward.
  useEffect(() => {
    if (!Number.isFinite(at)) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(0, at - Date.now()));
    return () => clearTimeout(timer);
  }, [at, ticks]);
}

export function useElapsed(since: number | undefined): number {
  const now = Date.now();
  useRenderAt(since == null ? Infinity : nextSecondAt(now, since));
  return since == null ? 0 : elapsedSeconds(now, since);
}

const ELAPSED_SHOWN_AFTER_S = 30;
const WAIT_SHOWN_AFTER_S = 60;

// A tool call still running or a subagent still working: the turn is not
// waiting on the model.
function workInFlight(events: StreamEvent[]): boolean {
  return events.some(isRunningTool) || hasOutstandingSubagents(events);
}

// True once the model has started emitting answer text after the latest step
// event, so we don't show a misleading "Thinking" beneath actively streaming prose.
function hasTrailingText(msg: Message, events: readonly StreamEvent[]): boolean {
  const len = msg.content.trimEnd().length;
  if (len === 0) return false;
  let maxOffset = 0;
  for (const e of events) {
    if (e.contentOffset != null && e.contentOffset > maxOffset) {
      maxOffset = e.contentOffset;
    }
  }
  return len > maxOffset;
}

function turnDurationOf(msg: Message): { durationMs: number; doneAt?: number } | undefined {
  if (msg.completedAt != null && msg.timestamp > 0) {
    return {
      durationMs: Math.max(0, msg.completedAt - msg.timestamp),
      doneAt: msg.completedAt,
    };
  }

  let latestEnd: number | undefined;
  let summedDurationMs = 0;
  for (const e of msg.events ?? []) {
    if (e.startedAt != null) {
      const end = e.startedAt + (e.durationMs ?? 0);
      if (Number.isFinite(end) && end > msg.timestamp && (latestEnd == null || end > latestEnd)) {
        latestEnd = end;
      }
    }
    if (e.durationMs != null && Number.isFinite(e.durationMs) && e.durationMs > 0) {
      summedDurationMs += e.durationMs;
    }
  }
  if (latestEnd != null && msg.timestamp > 0) {
    return { durationMs: latestEnd - msg.timestamp, doneAt: latestEnd };
  }
  if (summedDurationMs > 0) {
    return {
      durationMs: summedDurationMs,
      ...(msg.timestamp > 0 && { doneAt: msg.timestamp + summedDurationMs }),
    };
  }
  return undefined;
}

export function TurnFooter({
  msg,
  streaming,
  activity,
  detailEvents,
  compacting,
}: {
  msg: Message;
  streaming: boolean;
  activity?: string | null;
  detailEvents: StreamEvent[];
  compacting?: boolean;
}) {
  const now = Date.now();
  let label = "";
  let since: number | undefined;
  let waitElapsed: number | undefined;
  let tickAt = Infinity;
  if (streaming) {
    const retryPending = detailEvents.at(-1)?.kind === "retry";
    const canWaitAlert =
      !compacting && msg.waitingSince != null && !workInFlight(detailEvents) && !retryPending;
    label = activity ?? "";
    if (!label) {
      if (msg.liveThinkingSince != null) {
        label = "Thinking";
        since = msg.liveThinkingSince;
      } else {
        for (let i = detailEvents.length - 1; i >= 0; i--) {
          const call = detailEvents[i];
          if (!isRunningTool(call)) continue;
          label = chipLabelFor(toolNameOf(call) ?? "tool");
          since = call.startedAt;
          break;
        }
      }
    }
    // Escalate silent gaps >= 60s to the plain stall notice; otherwise bridge
    // inter-step gaps (e.g. tool result sent back, awaiting next model token)
    // seamlessly as shimmering "Thinking" so the footer never blinks or jumps.
    if (!label && canWaitAlert && elapsedSeconds(now, msg.waitingSince!) >= WAIT_SHOWN_AFTER_S) {
      waitElapsed = elapsedSeconds(now, msg.waitingSince!);
      tickAt = nextSecondAt(now, msg.waitingSince!);
    } else if (!label && !compacting && !retryPending && !hasTrailingText(msg, detailEvents)) {
      label = "Thinking";
      since =
        msg.waitingSince ??
        (detailEvents.length === 0 && msg.timestamp > 0 ? msg.timestamp : undefined);
    }

    if (since != null) {
      const elapsed = elapsedSeconds(now, since);
      if (elapsed >= ELAPSED_SHOWN_AFTER_S) {
        label += ` ${formatDuration(elapsed * 1000)}`;
        tickAt = nextSecondAt(now, since);
      } else {
        tickAt = since + ELAPSED_SHOWN_AFTER_S * 1000;
      }
    } else if (!label && waitElapsed == null && canWaitAlert) {
      tickAt = msg.waitingSince! + WAIT_SHOWN_AFTER_S * 1000;
    }
  }
  useRenderAt(tickAt);

  if (!streaming) {
    if (msg.status !== "done" && msg.status !== "error" && msg.status !== "outcome_unknown") {
      return null;
    }
    const timing = turnDurationOf(msg);
    if (!timing) return null;
    const secs = Math.max(1, Math.round(timing.durationMs / 1000));
    const title =
      msg.timestamp > 0 && timing.doneAt != null
        ? `${formatFullDateTime(msg.timestamp)} → ${formatFullDateTime(timing.doneAt)}`
        : undefined;
    return (
      <div className="turn-footer turn-footer-done">
        <span className="turn-finished-time" title={title}>
          {`Worked for ${formatDuration(secs * 1000)}`}
        </span>
      </div>
    );
  }

  if (!label && waitElapsed == null) return null;
  return (
    <div className="turn-footer">
      {label ? (
        <span className="turn-activity">
          <span className="turn-shimmer">{label}</span>
        </span>
      ) : (
        `No new events for ${waitElapsed}s`
      )}
    </div>
  );
}
