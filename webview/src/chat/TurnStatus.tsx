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
// Hold each phase label briefly so sub-second tool calls trigger a calm phase
// change instead of flashing between Thinking and a tool name in ~40ms.
const MIN_PHASE_DWELL_MS = 1200;

function shortToolName(rawName: string): string {
  const label = chipLabelFor(rawName);
  const slash = label.lastIndexOf("/");
  return slash >= 0 ? label.slice(slash + 1) : label;
}

function isSubagentTool(rawName: string): boolean {
  return /^(?:pi_)?subagent$|^invoke_subagent$|^swarm$|^agent$|^task$/i.test(
    shortToolName(rawName),
  );
}

// Restrained phase verbs shown with shimmer while a step is under 30s.
function phaseLabelForTool(rawName: string | null): string {
  if (!rawName) return "Working";
  const name = shortToolName(rawName);
  if (isSubagentTool(rawName)) return "Delegating";
  if (
    /^(?:pi_)?(?:read|grep|rg|find|ls|glob|search|list|query|inspect|view|fetch|web_search|web_fetch|current_task|project_status)(?:$|_)/i.test(
      name,
    )
  ) {
    return "Exploring";
  }
  if (
    /^(?:pi_)?(?:edit|multi_edit|write|patch|apply_patch|delete|remove|close)(?:$|_)/i.test(name)
  ) {
    return "Editing";
  }
  if (/^(?:pi_)?(?:bash|shell|exec|terminal|command|run)(?:$|_)/i.test(name)) {
    return "Running";
  }
  return "Working";
}

// Plain-text label shown once a single step runs for >= 30s (e.g. "Subagent 30s").
function longRunningToolLabel(rawName: string | null): string {
  if (!rawName) return "Tool";
  if (isSubagentTool(rawName)) return "Subagent";
  const short = shortToolName(rawName);
  if (/^(?:pi_)?bash$/i.test(short)) return "Bash";
  const label = chipLabelFor(rawName);
  return /^[a-z][a-z0-9_-]*$/.test(label) ? label[0].toUpperCase() + label.slice(1) : label;
}

function runningSubagentStartedAt(events: readonly StreamEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.kind === "subagent_start" && ev.startedAt != null && hasOutstandingSubagents([ev])) {
      return ev.startedAt;
    }
  }
  return undefined;
}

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
  const [phaseState, setPhaseState] = useState<{ label: string | null; since: number }>({
    label: null,
    since: now,
  });

  // Explicit backend activity (e.g. "Compacting…") always takes precedence.
  let shimmerLabel = "";
  let plainLabel = "";
  let desiredPhase: string | null = null;
  let tickAt = Infinity;

  if (streaming) {
    const retryPending = detailEvents.at(-1)?.kind === "retry";
    const canWaitAlert =
      !compacting && msg.waitingSince != null && !workInFlight(detailEvents) && !retryPending;

    if (activity) {
      shimmerLabel = activity;
    } else {
      let stepPhase: string | null = null;
      let stepLongName: string | null = null;
      let since: number | undefined;

      if (msg.liveThinkingSince != null) {
        stepPhase = "Thinking";
        stepLongName = "Thinking";
        since = msg.liveThinkingSince;
      } else {
        for (let i = detailEvents.length - 1; i >= 0; i--) {
          const call = detailEvents[i];
          if (!isRunningTool(call)) continue;
          const rawName = toolNameOf(call);
          stepPhase = phaseLabelForTool(rawName);
          stepLongName = longRunningToolLabel(rawName);
          since = call.startedAt;
          break;
        }
        if (!stepPhase) {
          const subagentSince = runningSubagentStartedAt(detailEvents);
          if (subagentSince != null) {
            stepPhase = "Delegating";
            stepLongName = "Subagent";
            since = subagentSince;
          }
        }
      }

      // Escalate silent gaps >= 60s to the plain stall notice; otherwise bridge
      // inter-step gaps (e.g. tool result sent back, awaiting next model token)
      // seamlessly as "Thinking" so the footer never blinks or jumps.
      if (
        !stepPhase &&
        canWaitAlert &&
        elapsedSeconds(now, msg.waitingSince!) >= WAIT_SHOWN_AFTER_S
      ) {
        plainLabel = `No new events for ${elapsedSeconds(now, msg.waitingSince!)}s`;
        tickAt = nextSecondAt(now, msg.waitingSince!);
      } else if (
        !stepPhase &&
        !compacting &&
        !retryPending &&
        !hasTrailingText(msg, detailEvents)
      ) {
        stepPhase = "Thinking";
        stepLongName = "Thinking";
        since =
          msg.waitingSince ??
          (detailEvents.length === 0 && msg.timestamp > 0 ? msg.timestamp : undefined);
      }

      if (stepPhase && since != null) {
        const elapsed = elapsedSeconds(now, since);
        if (elapsed >= ELAPSED_SHOWN_AFTER_S) {
          plainLabel = `${stepLongName ?? stepPhase} ${formatDuration(elapsed * 1000)}`;
          tickAt = nextSecondAt(now, since);
        } else {
          desiredPhase = stepPhase;
          tickAt = since + ELAPSED_SHOWN_AFTER_S * 1000;
        }
      } else if (stepPhase) {
        desiredPhase = stepPhase;
      } else if (!plainLabel && canWaitAlert) {
        tickAt = msg.waitingSince! + WAIT_SHOWN_AFTER_S * 1000;
      }
    }
  }

  // Stabilize normal (< 30s) phase words with minimum dwell. Immediate transitions
  // (explicit activity, >= 30s plain text, >= 60s stall, trailing prose, settled)
  // bypass dwell and reset the phase anchor cleanly.
  let activePhase = desiredPhase;
  if (!streaming || shimmerLabel || plainLabel || desiredPhase == null) {
    activePhase = null;
    if (phaseState.label !== null) {
      setPhaseState({ label: null, since: now });
    }
  } else if (phaseState.label === null) {
    activePhase = desiredPhase;
    setPhaseState({ label: desiredPhase, since: now });
  } else if (phaseState.label !== desiredPhase) {
    const dwellEnd = phaseState.since + MIN_PHASE_DWELL_MS;
    if (now >= dwellEnd || now < phaseState.since) {
      activePhase = desiredPhase;
      setPhaseState({ label: desiredPhase, since: now });
    } else {
      activePhase = phaseState.label;
      tickAt = Math.min(tickAt, dwellEnd);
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

  const displayShimmer = shimmerLabel || activePhase || "";
  if (!displayShimmer && !plainLabel) return null;
  return (
    <div className="turn-footer">
      {displayShimmer ? (
        <span className="turn-activity">
          <span key={displayShimmer} className="turn-shimmer">
            {displayShimmer}
          </span>
        </span>
      ) : (
        <span className="turn-elapsed">{plainLabel}</span>
      )}
    </div>
  );
}
