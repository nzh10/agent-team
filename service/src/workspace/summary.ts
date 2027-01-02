import { isAskQuestions, isScheduleCreate, panelActionOf } from "../../../shared/panel-actions";
import {
  parseAskQuestionsContent,
  redactSecretQuestionResult,
  type QuestionSummaryItem,
} from "../../../shared/questions";
import { isReplyWorkflowCall } from "../../../shared/reply-workflow";
import { isUpdateSteps, stepsOfEvent } from "../../../shared/steps";
import { isBackgroundToolActivity } from "../../../shared/stream-events";
import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import type { Message } from "./types";
import { canPromoteQueued, type PromotionOptions } from "./delivery-queue";
import { definedFields, type StreamEvent } from "../session/types";

// History pages carry only what the collapsed view needs: kinds, chips,
// counts, banners. Bodies (thinking text, tool output, subagent transcripts)
// are fetched per message when the user expands something. This keeps a
// 50-message page in the tens of KB instead of megabytes.

const FIRST_LINE_MAX = 200;
const BANNER_MAX = 600;
const QUESTIONS_RESULT_MAX = 8192;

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
  if (!e.subagent) return e;
  const sa = e.subagent;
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

export function toWireStreamEvent(e: StreamEvent, message: Message): StreamEvent {
  if (!e.subagent?._innerEvent && e.subagent?.liveText === undefined) return toWireEvent(e);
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
      if (isReplyWorkflowCall(e)) base.replyWorkflow = true;
      // The panel's calls show as lines of their own (a session started, a
      // message sent, a scheduled message created): what was sent and answered, like a banner's text.
      const panel = panelActionOf(e);
      const scheduleCreate = isScheduleCreate(e);
      const askQuestions = isAskQuestions(e);
      const inlineBanner = !!panel || scheduleCreate;
      let questions: QuestionSummaryItem[] = [];
      if (askQuestions) {
        questions = e.toolInput?.questions?.length
          ? e.toolInput.questions
          : parseAskQuestionsContent(e.content);
        if (questions.length > 0) base.toolInput = { tool: "ask_questions", questions };
      } else if (isUpdateSteps(e)) {
        const steps = stepsOfEvent(e);
        if (steps.length > 0) base.toolInput = { tool: "update_steps", steps };
      } else if (e.toolInput?.tool === "schedule_message") {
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
        base.resultLength = e.toolResult.length;
        if (askQuestions) {
          const safeResult = redactSecretQuestionResult(e.toolResult, questions);
          if (safeResult != null) {
            base.toolResult =
              safeResult.length <= QUESTIONS_RESULT_MAX ? safeResult : capped(safeResult);
          }
        } else if (panel || (scheduleCreate && e.toolResultIsError)) {
          base.toolResult = capped(e.toolResult);
        } else if (viewImage && (e.toolResult === "" || e.toolResult === "done")) {
          // A length-only summary cannot tell legacy "done" from real four-character output.
          base.toolResult = e.toolResult;
        }
      } else if (e.liveOutput != null) {
        base.liveOutput = e.liveOutput;
      }
      break;
    }
    case "compact":
    case "notice":
    case "retry":
    case "error": {
      if (e.kind === "compact" && e.phase) base.phase = e.phase;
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

export type WireMessageOptions = PromotionOptions;

/** Strip persistence-only dispatch fields before broadcasting a message over WS. */
export function wireMessage(m: Message, opts?: WireMessageOptions): Message {
  const hasSubagent = m.events?.some((e) => e.subagent) ?? false;
  const hasLegacyAnchor = "piForkAnchor" in m;
  if (
    !hasSubagent &&
    !hasLegacyAnchor &&
    m.workerInput === undefined &&
    m.assignment === undefined &&
    m.reportBatch === undefined &&
    m.pendingSubmission === undefined &&
    m.queuedEnvelope === undefined &&
    m.dispatchAttempt === undefined &&
    m.asideQuote === undefined
  )
    return m;
  return { ...wireFields(m, opts), ...(hasSubagent && { events: m.events?.map(toWireEvent) }) };
}

function wireFields(m: Message, opts?: WireMessageOptions): Message {
  // Strip server-only fields (including legacy persisted piForkAnchor paths).
  const {
    workerInput: _workerInput,
    assignment,
    reportBatch: _reportBatch,
    pendingSubmission: _submission,
    queuedEnvelope: _queued,
    dispatchAttempt: _attempt,
    asideQuote: _asideQuote,
    piForkAnchor: _legacyAnchor,
    ...wire
  } = m as Message & { piForkAnchor?: unknown };
  return {
    ...wire,
    ...(assignment?.reviewProxy && { reviewProxy: assignment.reviewProxy }),
    ...(canPromoteQueued(m, opts) && { canPromote: true }),
  };
}

export function hasOutstandingEvents(events?: readonly StreamEvent[]): boolean {
  if (!events?.length) return false;
  for (const e of events) {
    if (e.kind === "tool_use" && e.toolResult == null && e.resultLength == null) return true;
    if (e.subagent) {
      if (
        isOutstandingSubagentStatus(e.subagent.status) ||
        (e.kind === "subagent_start" && e.subagent.status == null)
      )
        return true;
      if (hasOutstandingEvents(e.subagent.events)) return true;
    }
  }
  return false;
}

export function canSummarizeResidentMessage(
  m: Message & { queuedPrompt?: string },
  pinnedIds?: ReadonlySet<string>,
): boolean {
  if (m.detail === "summary" || !m.events?.length) return false;
  if (m.status !== "done" && m.status !== "error" && m.status !== "outcome_unknown") return false;
  if (m.steering !== undefined || m.queuedPrompt !== undefined) return false;
  if (pinnedIds?.has(m.id)) return false;
  return !hasOutstandingEvents(m.events);
}

export function summarizeResidentMessage(m: Message): Message {
  if (m.detail === "summary" || !m.events?.length) return m;
  return { ...m, events: m.events.map(summarizeEvent), detail: "summary" };
}

function summarizeWireMessage(m: Message, opts?: WireMessageOptions): Message {
  if (!m.events?.length) return wireMessage(m, opts);
  // Resident summaries are already reduced; re-running summarizeEvent would
  // overwrite original bodyLength/resultLength/contentLength with truncated sizes.
  if (m.detail === "summary") return { ...wireFields(m, opts), detail: "summary" };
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

export function summarizeHistoryAfter(
  all: readonly Message[],
  after: number,
  limit: number,
  opts?: WireMessageOptions,
) {
  const newer = all.filter((m) => m.timestamp > after);
  // Replay timestamp ties at the cursor so the client dedupes by ID cleanly.
  const tied = limit === 0 ? [] : all.filter((m) => m.timestamp === after);
  return {
    messages: limit === 0 ? [] : summarizeMessages([...tied, ...newer.slice(0, limit)], opts),
    hasNewer: newer.length > limit,
  };
}

export function summarizeHistoryAround(
  all: readonly Message[],
  aroundId: string,
  limit: number,
  opts?: WireMessageOptions,
) {
  const index = all.findIndex((m) => m.id === aroundId);
  if (index < 0 || limit <= 0) {
    return { messages: [], hasMore: false, hasNewer: false };
  }
  const halfBefore = Math.floor(limit / 2);
  let start = Math.max(0, index - halfBefore);
  const end = Math.min(all.length, start + limit);
  if (end - start < limit) start = Math.max(0, end - limit);
  return {
    messages: summarizeMessages(all.slice(start, end), opts),
    hasMore: start > 0,
    hasNewer: end < all.length,
  };
}
