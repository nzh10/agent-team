import { lazy, memo, Suspense, useContext, useMemo } from "react";
import { isOutstandingSubagentStatus, type SubagentStatus } from "../../../shared/subagent-status";
import { latestStepsOf } from "../../../shared/steps";
import { traceBytes, type TraceRow, type TraceWindow } from "../../../shared/subagent-trace";
import { type StreamEvent } from "../domain/client";
import { SUBAGENT_KINDS } from "../domain/streamEvents";
import { formatRunTime, formatTokens } from "../ui/format";
import { Icon, type IconName } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";
import { normalizeSubagentModel, shortModel } from "../workspace/models";
import { timelineBlocks, type TimelineBlock } from "./events";
import { MdBlock } from "./markdown";
import { SubagentTraceContext, useTracePage } from "./subagentTrace";
import { BannerItem, PanelActionItem, ScheduleBannerItem } from "./TimelineBanners";
import {
  TranscriptChoiceScope,
  useResetTranscriptChoices,
  useTranscriptChoice,
} from "./transcriptChoices";
import { ChatFoldBody, useChatFold } from "./useChatFold";

import { EventItem } from "./EventItem";
import { StepsCard } from "./StepsCard";
import { BottomCollapse } from "./TraceCollapse";

const LazyQuestionsCard = lazy(() =>
  import("./QuestionsCard").then((module) => ({ default: module.QuestionsCard })),
);
const SUBAGENT_STATUS_ICONS: Record<SubagentStatus, IconName> = {
  queued: "clock",
  running: "refresh",
  completed: "check",
  failed: "close",
  partial: "partial",
  paused: "pause",
  stopped: "stop",
  rejected: "rejected",
};

type TraceScope = {
  messageId: string;
  rootTaskId: string;
  path: readonly string[];
  revision: number;
};
const ROOT_TRACE_PATH: readonly string[] = [];
const LATEST_TRACE_PAGE: Pick<TraceWindow, "cursor" | "direction"> = {};

export const SubAgentItem = memo(function SubAgentItem({
  ev,
  messageId,
  traceParent,
  onCancel,
}: {
  ev: StreamEvent;
  messageId?: string;
  traceParent?: TraceScope;
  onCancel?: (taskId: string) => void;
}) {
  const [open, setOpen] = useTranscriptChoice<boolean>("subagent", false);
  const reset = useResetTranscriptChoices();
  const fold = useChatFold(open);
  const activate = (edge: "top" | "bottom") => {
    fold.prepare(edge);
    if (open) reset("trace");
    setOpen(!open);
  };
  const sa = ev.subagent;
  const parentPath = traceParent?.path;
  const taskId = sa?.taskId;
  const path = useMemo(
    () => (parentPath && taskId ? [...parentPath, taskId] : ROOT_TRACE_PATH),
    [parentPath, taskId],
  );
  if (!sa) return null;
  const scope: TraceScope = {
    path,
    messageId: traceParent?.messageId ?? messageId ?? "",
    rootTaskId: traceParent?.rootTaskId ?? sa.taskId,
    revision: traceParent?.revision ?? sa.transcriptRevision ?? 0,
  };
  const status = sa.status ?? (ev.kind === "subagent_done" ? "failed" : "stopped");
  const outstanding = isOutstandingSubagentStatus(status);
  const cancellable = outstanding && sa.cancellable !== false;
  // A detached child still carries its handoff duration. Older Pi cards
  // wrote zero into usage when no terminal runtime was measured.
  const ran =
    sa.durationMs ?? (!outstanding && sa.usage?.durationMs ? sa.usage.durationMs : undefined);
  const cue =
    !open && (status === "running" || status === "stopped" || status === "rejected") && sa.summary;
  const role = sa.description || "Subagent";
  const { model: subagentModel, effort: subagentEffort } = normalizeSubagentModel(
    sa.model,
    sa.effort,
  );

  return (
    <div className={`subagent-item subagent-${status}`}>
      <div
        className="subagent-header"
        ref={fold.header}
        {...telemetryTarget("trace.subagent_toggle")}
        onClick={() => activate("top")}
      >
        <button
          type="button"
          className="events-toggle trace-header-toggle"
          ref={fold.toggle}
          aria-expanded={open}
          {...telemetryTarget("trace.subagent_toggle")}
          aria-label={`${open ? "Collapse" : "Expand"} subagent: ${role}`}
          title={`${open ? "Collapse" : "Expand"} subagent: ${role}`}
        >
          <Icon name="chevron" />
        </button>
        <span className="subagent-status-icon" role="img" aria-label={status} title={status}>
          <Icon name={SUBAGENT_STATUS_ICONS[status]} />
        </span>
        <span className="subagent-title">
          <span className="subagent-desc clip" title={role}>
            {role}
          </span>
          {subagentModel && (
            <span className="subagent-model clip" title={subagentModel}>
              {shortModel(subagentModel)}
            </span>
          )}
          {subagentEffort && (
            <span className="subagent-effort clip" title={`Effort: ${subagentEffort}`}>
              {subagentEffort}
            </span>
          )}
        </span>
        {!cancellable && ran != null && (
          <span className="subagent-time" title="How long it ran">
            {formatRunTime(ran)}
          </span>
        )}
        {status === "running" && <span className="streaming-dot" />}
        {cancellable && onCancel && (
          <button
            className="btn-cancel-subagent"
            title="Cancel this subagent"
            onClick={(e) => {
              e.stopPropagation();
              onCancel(sa.taskId);
            }}
          >
            Cancel
          </button>
        )}
      </div>
      {cue && (
        <div className="subagent-details">
          <div className="subagent-summary">{cue}</div>
        </div>
      )}
      {fold.mounted && (
        <ChatFoldBody
          body={fold.body}
          inner={fold.inner}
          open={open}
          className="subagent-details subagent-body"
        >
          <SubagentDetails
            status={status}
            scope={scope}
            active={open}
            onCollapse={() => activate("bottom")}
          />
        </ChatFoldBody>
      )}
    </div>
  );
});

function eventFromTraceRow(row: TraceRow): StreamEvent {
  const hiddenChild = !row.child && SUBAGENT_KINDS.has(row.kind);
  return {
    kind: row.kind === "omitted" || hiddenChild ? "notice" : row.kind,
    content: row.kind === "omitted" ? "Step shortened to fit this page." : row.content,
    toolName: row.toolName,
    toolUseId: row.toolUseId,
    toolResult: row.toolResult,
    liveOutput: row.liveOutput,
    isMarkdown: row.isMarkdown,
    toolResultIsMarkdown: row.toolResultIsMarkdown,
    ...(row.failed && (row.kind === "tool_use" ? { toolResultIsError: true } : { isError: true })),
    durationMs: row.durationMs,
    timeoutSeconds: row.timeoutSeconds,
    subagent: row.child,
  };
}

function SubagentDetails({
  status,
  scope,
  active,
  onCollapse,
}: {
  status: SubagentStatus;
  scope: TraceScope;
  active: boolean;
  onCollapse: () => void;
}) {
  const connection = useContext(SubagentTraceContext);
  const workspaceId = connection?.workspaceId;
  const { messageId, rootTaskId, path, revision } = scope;
  const target = useMemo(
    () => (workspaceId && messageId ? { workspaceId, messageId, taskId: rootTaskId } : null),
    [workspaceId, messageId, rootTaskId],
  );
  const [cursor, setCursor] = useTranscriptChoice<Pick<TraceWindow, "cursor" | "direction">>(
    "trace-page",
    LATEST_TRACE_PAGE,
  );
  const window = useMemo(() => ({ ...cursor, ...(path.length ? { path } : {}) }), [cursor, path]);
  const { page, isNavigating, timedOut } = useTracePage(
    active ? connection : null,
    target,
    window,
    revision,
  );
  const projection = useMemo(() => {
    const events = page?.events.map(eventFromTraceRow) ?? [];
    return { blocks: timelineBlocks(events), indexes: new Map(events.map((ev, i) => [ev, i])) };
  }, [page]);
  const loading = !target
    ? "Details unavailable."
    : connection?.epoch == null
      ? "Offline. Waiting to reconnect…"
      : timedOut
        ? "Request timed out."
        : !page || (isNavigating && page.unavailable)
          ? "Loading…"
          : page.unavailable
            ? "Details unavailable."
            : null;
  const usage = page?.usage;
  const paging = isNavigating && !loading ? (cursor.direction ?? "latest") : null;
  const latestSteps = useMemo(() => (page ? latestStepsOf(page.events) : null), [page]);

  return (
    <>
      {loading && (
        <div className="subagent-loading" role="status">
          {loading}
          {(timedOut || (!isNavigating && page?.unavailable)) && connection?.epoch != null && (
            <button
              type="button"
              className="btn-inline"
              {...telemetryTarget("trace.subagent_page")}
              onClick={() => setCursor({ ...cursor })}
            >
              Retry
            </button>
          )}
        </div>
      )}
      {page && !page.unavailable && (
        <div
          className="subagent-trace-page"
          data-trace-entries={page.events.length}
          data-trace-bytes={traceBytes(page)}
        >
          {page.prompt && (
            <div className="subagent-prompt">
              <MdBlock>{page.prompt}</MdBlock>
            </div>
          )}
          {page.totalEvents > page.events.length && (
            <nav className="subagent-pagination" aria-label="Subagent steps">
              <span>
                {page.events.length ? `${page.start + 1}–${page.end} of ` : ""}
                {page.totalEvents} steps
              </span>
              {(
                [
                  {
                    label: "Earlier",
                    icon: "previous",
                    direction: "before",
                    disabled: !page.start || isNavigating,
                    next: { direction: "before", cursor: page.start },
                  },
                  {
                    label: "Newer",
                    icon: "next",
                    direction: "after",
                    disabled: page.end >= page.totalEvents || isNavigating,
                    next: { direction: "after", cursor: page.end },
                  },
                  {
                    label: "Latest",
                    icon: "last",
                    direction: "latest",
                    disabled: cursor.cursor == null,
                    next: LATEST_TRACE_PAGE,
                  },
                ] as const
              ).map(({ label, icon, direction, disabled, next }) => (
                <button
                  key={direction}
                  type="button"
                  className="btn-inline icon-btn"
                  aria-label={label}
                  title={label}
                  aria-busy={paging === direction || undefined}
                  {...telemetryTarget("trace.subagent_page")}
                  disabled={disabled || connection?.epoch == null}
                  onClick={() => setCursor(next)}
                >
                  {paging === direction ? (
                    <Icon name="refresh" className="action-spinning" />
                  ) : (
                    <Icon name={icon} />
                  )}
                </button>
              ))}
            </nav>
          )}
          {page.truncated && (
            <div className="subagent-loading">Some detail was shortened to fit this page.</div>
          )}
          {!page.totalEvents && !page.prompt && !page.result && !page.liveText && (
            <div className="subagent-loading">
              {status === "queued"
                ? "Starting…"
                : status === "running"
                  ? "Working…"
                  : "No steps recorded."}
            </div>
          )}
          {projection.blocks.length > 0 && (
            <div className="subagent-events">
              {projection.blocks.flatMap((block, i) =>
                block.kind === "steps"
                  ? block.events.map((ev) => {
                      const key = `trace:${page.start + projection.indexes.get(ev)!}`;
                      return (
                        <TranscriptChoiceScope key={key} id={key}>
                          <EventItem ev={ev} />
                        </TranscriptChoiceScope>
                      );
                    })
                  : [
                      <TranscriptChoiceScope
                        key={`trace:${page.start}:${timelineBlockKey(block, i)}`}
                        id={`trace:${page.start}:${timelineBlockKey(block, i)}`}
                      >
                        <TimelineBlockItem block={block} traceParent={scope} />
                      </TranscriptChoiceScope>,
                    ],
              )}
            </div>
          )}
          {latestSteps && (
            <TranscriptChoiceScope id="trace:steps-checklist">
              <StepsCard steps={latestSteps} streaming={status === "running"} />
            </TranscriptChoiceScope>
          )}
          {page.liveText && !page.result && (
            <div className="subagent-summary">
              <MdBlock>{page.liveText}</MdBlock>
            </div>
          )}
          {page.result && (
            <div className="subagent-summary">
              <MdBlock diagramSlot="result">{page.result}</MdBlock>
            </div>
          )}
          {usage && (
            <div className="subagent-usage">
              {usage.totalTokens != null && `${formatTokens(usage.totalTokens)} tokens, `}
              {usage.toolUses} tools
            </div>
          )}
        </div>
      )}
      <BottomCollapse
        onClick={onCollapse}
        label="Collapse subagent"
        action="trace.subagent_toggle"
      />
    </>
  );
}

type TimelineCard = Exclude<TimelineBlock, { kind: "steps" }>;

export function timelineBlockKey(block: TimelineCard, index: number): string {
  return block.kind === "subagent" ? `task-${block.ev.subagent!.taskId}` : `${block.kind}-${index}`;
}

export function TimelineBlockItem({
  block,
  messageId,
  traceParent,
  onCancelSubagent,
  onLoadDetails,
}: {
  messageId?: string;
  traceParent?: TraceScope;
  onCancelSubagent?: (taskId: string) => void;
  onLoadDetails?: () => void;
  block: TimelineCard;
}) {
  switch (block.kind) {
    case "banner":
      return <BannerItem ev={block.ev} onLoadDetails={onLoadDetails} />;
    case "action":
      return <PanelActionItem ev={block.ev} action={block.action} onLoadDetails={onLoadDetails} />;
    case "schedule":
      return <ScheduleBannerItem ev={block.ev} onLoadDetails={onLoadDetails} />;
    case "questions":
      return (
        <Suspense fallback={null}>
          <LazyQuestionsCard ev={block.ev} onLoadDetails={onLoadDetails} />
        </Suspense>
      );
    case "subagent":
      return (
        <SubAgentItem
          ev={block.ev}
          messageId={messageId}
          traceParent={traceParent}
          onCancel={onCancelSubagent}
        />
      );
  }
}
