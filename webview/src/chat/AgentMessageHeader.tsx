import { useId, useRef, useState, type ReactNode } from "react";
import type { AgentInfo, Message } from "../domain/client";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { recordTelemetry } from "../ui/telemetry";
import { formatTokens } from "../ui/format";
import { Icon } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { AgentAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { agentNameColor } from "../workspace/agents";

const loadReplyContextBody = () =>
  import("./ReplyContextPopoverBody").then((module) => ({
    default: module.ReplyContextPopoverBody,
  }));

export function ReplyAvatar({ agent }: { agent?: AgentInfo }) {
  return agent ? <AgentAvatar agent={agent} size={32} /> : <div className="avatar-user">?</div>;
}

export function AgentHeading({
  agent,
  model,
  effort,
  starting,
}: {
  agent?: AgentInfo;
  model?: string;
  effort?: string;
  starting?: boolean;
}) {
  const modelLabel = agent && shortModel(model ?? agent.model);
  return (
    <>
      {(agent || starting) && (
        <span
          className="message-author"
          title={agent?.name}
          style={agent ? { color: agentNameColor(agent.color) } : undefined}
        >
          {agent?.name ?? "Agent"}
        </span>
      )}
      {(modelLabel || effort) && (
        <span className="message-model-meta">
          {modelLabel && (
            <span className="message-model" title={modelLabel}>
              {modelLabel}
            </span>
          )}
          {effort && (
            <span className="message-effort" title={`Reasoning effort: ${effort}`}>
              {modelLabel ? `· ${effort}` : effort}
            </span>
          )}
        </span>
      )}
    </>
  );
}

function ReplyContextPopover({
  usage,
  title,
  chip,
  replyId,
  context,
  memory,
  onOpenContext,
}: Pick<Message, "context" | "memory"> & {
  usage: string;
  title: string;
  replyId?: string;
  chip: ReactNode;
  onOpenContext: () => void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const sync = useManagedPopover(panel, trigger, { restoreFocusOnEscape: true });
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="status-chip ctx-chip"
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        popoverTarget={id}
      >
        {chip}
      </button>
      <div
        id={id}
        ref={panel}
        className="reply-context-popover"
        popover="manual"
        data-popover-surface=""
        role="dialog"
        aria-label="Reply context and memory"
        tabIndex={-1}
        onBeforeToggle={(e) => {
          const opening = e.newState === "open";
          if (opening && memory)
            recordTelemetry("memory.inspect", "open", { traceId: memory.traceId, view: "popover" });
          sync(opening);
          setOpen(opening);
        }}
        onToggle={(e) => {
          if (e.newState === "open") e.currentTarget.focus({ preventScroll: true });
        }}
      >
        {open && (
          <LazyOverlay
            loader={loadReplyContextBody}
            properties={{
              replyId,
              usage,
              context,
              memory,
              onOpenMemory: () => {
                panel.current?.hidePopover();
                onOpenContext();
              },
            }}
            loading={
              <p className="rc-status" role="status">
                Loading…
              </p>
            }
            error={(retry) => (
              <div className="rc-status">
                <p role="alert">Could not load reply context.</p>
                <button type="button" className="btn-inline" onClick={retry}>
                  Retry
                </button>
              </div>
            )}
          />
        )}
      </div>
    </>
  );
}

// Fast mode, timestamp and context occupancy line under an agent message
// header. Thinking time and tokens show on the blocks in the steps.
export function MessageStatus({
  msg: { id, fast, context: ctx, memory },
  time,
  timeTitle,
  starting,
  streaming,
  onOpenContext,
}: {
  onOpenContext?: () => void;
  msg: Pick<Message, "fast" | "context" | "memory"> & { id?: string };
  time?: string;
  timeTitle?: string;
  starting?: boolean;
  streaming?: boolean;
}) {
  const hasTime = Boolean(starting || time);
  const pct = contextPercent(ctx);
  const showMemory = memory && (memory.active > 0 || memory.fallback);
  const showChip = ctx === null || pct != null || showMemory;
  if (!hasTime && !fast && !showChip) return null;
  const usage =
    ctx && pct != null
      ? `${ctx.tokens.toLocaleString()} / ${ctx.window.toLocaleString()} tokens (${ctx.estimated ? "estimated" : "exact"})`
      : "Unknown";
  const title = [
    `Context${ctx?.estimated ? " estimate" : ""}: ${usage}`,
    showMemory && `Active memories: ${memory.active}`,
    memory?.fallback && "text search only",
  ]
    .filter(Boolean)
    .join(", ");
  const chip = (
    <>
      {ctx && pct != null ? (
        <>
          <ContextRing percent={pct} />
          <span>
            <strong>{pct}%</strong> / {formatTokens(ctx.window)}
          </span>
        </>
      ) : (
        ctx === null && <span>ctx unknown</span>
      )}
      {showMemory && (
        <span className={`ctx-chip-memory${memory.fallback ? " reply-memory-fallback" : ""}`}>
          <Icon name="memory" />
          {memory.active > 0 && <span>{memory.active}</span>}
        </span>
      )}
    </>
  );
  return (
    <div className="message-status">
      {fast && (
        <span className="status-chip fast-chip" title="Fast mode">
          ⚡ fast
        </span>
      )}
      {hasTime && (
        <>
          {(starting || streaming) && <span className="streaming-dot" aria-hidden="true" />}
          <span className="message-time" title={timeTitle} role={starting ? "status" : undefined}>
            {starting ? "Starting…" : time}
          </span>
        </>
      )}
      {showChip &&
        (onOpenContext ? (
          <ReplyContextPopover
            replyId={id}
            title={title}
            usage={usage}
            chip={chip}
            context={ctx}
            memory={memory}
            onOpenContext={onOpenContext}
          />
        ) : (
          <span className="status-chip ctx-chip" title={title}>
            {chip}
          </span>
        ))}
    </div>
  );
}
