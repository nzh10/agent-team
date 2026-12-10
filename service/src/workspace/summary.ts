import { isBackgroundToolActivity } from "../../../shared/stream-events";
import type { Message } from "./types";
import { canPromoteQueued } from "./delivery-queue";
import { definedFields, type StreamEvent } from "../session/types";
import { isScheduleCreate, panelActionOf } from "../../../shared/panel-actions";

// History pages carry only what the collapsed view needs: kinds, chips,
// counts, banners. Bodies (thinking text, tool output, subagent transcripts)
// are fetched per message when the user expands something. This keeps a
// 50-message page in the tens of KB instead of megabytes.

const FIRST_LINE_MAX = 200;
const BANNER_MAX = 600;

// Cut to BANNER_MAX with the ellipsis inside it, so a cut text is always
// shorter than its recorded length.
function capped(s: string): string {
  return s.length > BANNER_MAX ? s.slice(0, BANNER_MAX - 1) + "…" : s;
}

function firstLine(s: string): string {
  const line = s.split("\n")[0] ?? "";
  return line.length > FIRST_LINE_MAX ? line.slice(0, FIRST_LINE_MAX) + "…" : line;
}

function shortSummary(text: string): string {
  return firstLine(text.slice(0, FIRST_LINE_MAX + 1));
}

export function toWireEvent(e: StreamEvent): StreamEvent {
  // The Pi fork anchor is server-side proof, never sent raw to clients.
  const wire = e.piForkAnchor ? withoutForkAnchor(e) : e;
  if (!wire.subagent) return wire;
  const sa = wire.subagent;
  return {
    kind: e.kind,
    content: "",
    toolUseId: e.toolUseId,
    contentOffset: e.contentOffset,
    waitingSince: e.waitingSince,
    subagent: definedFields({
      taskId: sa.taskId,
      description: shortSummary(sa.description ?? ""),
      summary: sa.summary != null ? shortSummary(sa.summary) : undefined,
      lastTool: sa.lastTool != null ? shortSummary(sa.lastTool) : undefined,
      status: sa.status ?? undefined,
      agentType: sa.agentType ? shortSummary(sa.agentType) : undefined,
      taskType: sa.taskType ? shortSummary(sa.taskType) : undefined,
      model: sa.model ? shortSummary(sa.model) : undefined,
      effort: sa.effort ? shortSummary(sa.effort) : undefined,
      durationMs: sa.durationMs ?? undefined,
      usage: sa.usage ?? undefined,
      cancellable: sa.cancellable ?? undefined,
      transcriptRevision: sa.transcriptRevision ?? undefined,
      eventCount:
        sa.events != null || sa.eventCount != null
          ? (sa.events?.length ?? sa.eventCount)
          : undefined,
    }),
  };
}

function withoutForkAnchor(e: StreamEvent): StreamEvent {
  const { piForkAnchor: _anchor, ...rest } = e;
  return rest;
}

export function toWireStreamEvent(e: StreamEvent, message: Message): StreamEvent {
  if (!e.subagent?._innerEvent) return toWireEvent(e);
  const owner = message.events?.find(
    (start) => start.kind === "subagent_start" && start.subagent?.taskId === e.subagent?.taskId,
  )?.subagent;
  return toWireEvent({
    kind: "subagent_enrichment",
    content: "",
    subagent: {
      taskId: e.subagent.taskId,
      description: "",
      lastTool: owner?.lastTool,
      eventCount: owner?.events?.length ?? owner?.eventCount,
      transcriptRevision: owner?.transcriptRevision,
    },
  });
}

export function summarizeEvent(e: StreamEvent): StreamEvent {
  const base: StreamEvent = { kind: e.kind, content: "" };
  if (isBackgroundToolActivity(e)) base.backgroundToolActivity = true;
  if (e.toolName) base.toolName = e.toolName;
  if (e.level) base.level = e.level;
  if (e.toolUseId) base.toolUseId = e.toolUseId;
  if (e.contentOffset != null) base.contentOffset = e.contentOffset;
  if (e.step != null) base.step = e.step;
  if (e.isMarkdown) base.isMarkdown = true;
  if (e.toolResultIsMarkdown) base.toolResultIsMarkdown = true;
  if (e.toolResultIsError) base.toolResultIsError = true;
  if (e.durationMs != null) base.durationMs = e.durationMs;
  if (e.timeoutSeconds != null) base.timeoutSeconds = e.timeoutSeconds;
  if (e.startedAt != null) base.startedAt = e.startedAt;
  if (e.tokens != null) base.tokens = e.tokens;

  switch (e.kind) {
    case "tool_use": {
      const body = e.content ?? "";
      // The panel's calls show as lines of their own (a session started, a
      // message sent, a scheduled message created): what was sent and answered, like a banner's text.
      const panel = panelActionOf(e);
      const scheduleCreate = isScheduleCreate(e);
      const inlineBanner = !!panel || scheduleCreate;
      if (e.toolInput?.tool === "schedule_message") {
        base.toolInput = definedFields({
          tool: e.toolInput.tool,
          scheduleAction: e.toolInput.scheduleAction,
          runAt: e.toolInput.runAt,
        });
      }
      const viewImage =
        !inlineBanner &&
        (e.toolName === "ViewImage" || (!e.toolName && body.startsWith("**ViewImage**")));
      base.content = inlineBanner ? capped(body) : firstLine(body);
      // A multiline filename is cut even when its first line is short.
      if (viewImage && body.includes("\n") && !base.content.endsWith("…")) base.content += "…";
      base.bodyLength = body.length;
      if (e.toolResult != null) {
        // A length-only summary cannot tell legacy "done" from real
        // four-character output. Keep just the placeholders the row hides.
        if (panel || (scheduleCreate && e.toolResultIsError))
          base.toolResult = capped(e.toolResult);
        base.resultLength = e.toolResult.length;
        if (viewImage && (e.toolResult === "" || e.toolResult === "done"))
          base.toolResult = e.toolResult;
      }
      break;
    }
    case "compact":
    case "notice":
    case "retry":
    case "error": {
      const text = e.content ?? "";
      base.content = capped(text);
      if (text.length > BANNER_MAX) base.contentLength = text.length;
      break;
    }
    case "subagent_start":
    case "subagent_progress":
    case "subagent_done":
      base.subagent = toWireEvent(e).subagent;
      break;
    default:
      // thinking, text, tool_result and anything else: body on demand.
      base.contentLength = (e.content ?? "").length;
      break;
  }
  return base;
}

export type WireMessageOptions = { unreported?: boolean };

/** Strip persistence-only dispatch fields before broadcasting a message over WS. */
export function wireMessage(m: Message, opts?: WireMessageOptions): Message {
  const hasSubagent = m.events?.some((e) => e.subagent) ?? false;
  if (
    !hasSubagent &&
    m.queuedEnvelope === undefined &&
    m.dispatchAttempt === undefined &&
    m.piForkAnchor === undefined
  )
    return m;
  return { ...wireFields(m, opts), ...(hasSubagent && { events: m.events?.map(toWireEvent) }) };
}

export function toWireMessage(m: Message): Message {
  return wireMessage(m);
}

function wireFields(m: Message, opts?: WireMessageOptions): Message {
  const { queuedEnvelope: _queued, dispatchAttempt: _attempt, piForkAnchor, ...wire } = m;
  const forkableSessionId =
    m.kind === "agent" && m.status === "done" && !m.localCommand && piForkAnchor?.sessionId
      ? piForkAnchor.sessionId
      : undefined;
  return {
    ...wire,
    ...(forkableSessionId !== undefined && { forkableSessionId }),
    ...(canPromoteQueued(m, opts) && { canPromote: true }),
  };
}

export function summarizeMessage(m: Message): Message {
  return summarizeWireMessage(m);
}

function summarizeWireMessage(m: Message, opts?: WireMessageOptions): Message {
  if (!m.events?.length) return wireMessage(m, opts);
  return { ...wireFields(m, opts), events: m.events.map(summarizeEvent), detail: "summary" };
}

export function summarizeMessages(messages: Message[], opts?: WireMessageOptions): Message[] {
  return messages.map((m) => summarizeWireMessage(m, opts));
}

export function summarizeHistoryPage(
  all: readonly Message[],
  before: number,
  limit: number,
  opts?: WireMessageOptions,
) {
  const older = before === Infinity ? all : all.filter((m) => m.timestamp < before);
  // A timestamp-only cursor cannot say which neighbors the browser has.
  // Send every tie after the strict page; the browser drops existing IDs.
  const tied = before === Infinity || limit === 0 ? [] : all.filter((m) => m.timestamp === before);
  return {
    messages: limit === 0 ? [] : summarizeMessages([...older.slice(-limit), ...tied], opts),
    hasMore: older.length > limit,
  };
}
