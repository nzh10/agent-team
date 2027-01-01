import { useRef, useState } from "react";
import {
  MESSAGE_MEMORY_ENTRY_CAP,
  type MemoryFeedbackKind,
  type MessageMemoryEntry,
} from "../../../shared/memory";
import type { Message } from "../domain/client";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { Icon } from "../ui/Icon";
import { recordTelemetry } from "../ui/telemetry";
import "./ReplyContextPopoverBody.css";

type EntryGroupKind = "added" | "updated" | "removed";

const REMOVED_COLLAPSE_THRESHOLD = 3;

function entryDisplay(entry: MessageMemoryEntry): {
  label: string;
  tooltip: string;
  isFallbackId: boolean;
} {
  const title = entry.title.trim();
  if (title) return { label: title, tooltip: title, isFallbackId: false };
  return {
    label: `#${entry.cardId}`,
    tooltip: `Memory card ${entry.cardId}`,
    isFallbackId: true,
  };
}

type FeedbackTarget = { traceId: string; replyId: string };

const feedbackLabels: Record<MemoryFeedbackKind, string> = {
  irrelevant_here: "Not relevant here",
  session_block: "Block in session",
  wrong_content: "Wrong content",
  wrong_scope: "Wrong scope",
  outdated: "Outdated",
  helpful: "Helpful",
};

function FeedbackRow({ entry, target }: { entry: MessageMemoryEntry; target: FeedbackTarget }) {
  const { cardId, version } = entry;
  const traceId = entry.traceId ?? target.traceId;
  const { label, tooltip, isFallbackId } = entryDisplay(entry);
  const toggle = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [more, setMore] = useState(false);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState<MemoryFeedbackKind>();
  const [error, setError] = useState("");

  async function submit(kind: MemoryFeedbackKind) {
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/memory/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ traceId, replyId: target.replyId, cardId, version, kind }),
      });
      const result = (await response.json()) as { ok?: boolean; error?: string } | null;
      if (!response.ok || result?.ok !== true) {
        setError(typeof result?.error === "string" ? result.error : "Could not save feedback.");
        return;
      }
      // Removing a focused action would leave Escape without a return target.
      if (toggle.current?.parentElement?.contains(document.activeElement))
        toggle.current.focus({ preventScroll: true });
      setSaved(kind);
    } catch {
      setError("Could not confirm feedback. Check your connection.");
    } finally {
      setPending(false);
    }
  }

  function action(kind: MemoryFeedbackKind) {
    return (
      <button
        type="button"
        className="btn-inline"
        aria-disabled={pending}
        onClick={() => {
          if (!pending) void submit(kind);
        }}
      >
        {feedbackLabels[kind]}
      </button>
    );
  }

  return (
    <li>
      <button
        type="button"
        ref={toggle}
        className="rc-group-toggle rc-card-toggle"
        title={tooltip}
        aria-label={`Feedback on ${label}`}
        aria-expanded={expanded}
        onClick={() => {
          if (!expanded)
            recordTelemetry("memory.inspect", "open", { traceId, view: "card", cardId });
          setExpanded(!expanded);
        }}
      >
        <span className={`rc-item-title${isFallbackId ? " rc-item-id" : ""}`}>{label}</span>
        {entry.action === "updated" && <span className="rc-item-ver tnum">v{version}</span>}
        {saved && <Icon name="check" />}
        <Icon name="chevron" className="rc-group-caret" />
      </button>
      {expanded && (
        <div className="rc-feedback" role="group" aria-label={`Feedback on ${label}`}>
          {saved ? (
            <span role="status">
              {saved === "session_block"
                ? "Blocked in this session"
                : `Recorded · ${feedbackLabels[saved]}`}
            </span>
          ) : (
            <>
              {action("irrelevant_here")}
              {action("session_block")}
              <button
                className="btn-inline icon-btn"
                type="button"
                title="More feedback"
                aria-label="More feedback"
                aria-expanded={more}
                onClick={() => setMore(!more)}
              >
                <Icon name="pending" />
              </button>
              {more && (
                <div className="rc-feedback-details">
                  {action("wrong_content")}
                  {action("wrong_scope")}
                  {action("outdated")}
                  {action("helpful")}
                </div>
              )}
              {error && <span role="alert">{error}</span>}
            </>
          )}
        </div>
      )}
    </li>
  );
}

function EntryList({
  entries,
  target,
}: {
  entries: readonly MessageMemoryEntry[];
  target?: FeedbackTarget;
}) {
  return (
    <ul className="rc-list">
      {entries.map((entry) => {
        if (target)
          return (
            <FeedbackRow
              key={`${entry.traceId ?? target.traceId}:${entry.cardId}:${entry.version}`}
              target={target}
              entry={entry}
            />
          );
        const { label, tooltip, isFallbackId } = entryDisplay(entry);
        return (
          <li key={entry.cardId} className="rc-item">
            <span className={`rc-item-title${isFallbackId ? " rc-item-id" : ""}`} title={tooltip}>
              {label}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function EntryGroup({
  kind,
  heading,
  entries,
  target,
}: {
  kind: EntryGroupKind;
  heading: string;
  entries: readonly MessageMemoryEntry[];
  target?: FeedbackTarget;
}) {
  if (entries.length === 0) return null;
  return (
    <div className={`rc-group${kind === "removed" ? " rc-group-removed" : ""}`}>
      <div className="rc-group-head">
        <span className="rc-group-label">
          <span className="rc-dot" data-kind={kind} aria-hidden="true" />
          <span>{heading}</span>
        </span>
        <span className="rc-group-count tnum">{entries.length}</span>
      </div>
      <EntryList entries={entries} target={target} />
    </div>
  );
}

function RemovedGroup({ entries }: { entries: readonly MessageMemoryEntry[] }) {
  const [expanded, setExpanded] = useState(false);
  if (entries.length === 0) return null;
  if (entries.length <= REMOVED_COLLAPSE_THRESHOLD) {
    return <EntryGroup kind="removed" heading="Removed this turn" entries={entries} />;
  }
  return (
    <div className="rc-group rc-group-removed">
      <button
        type="button"
        className="rc-group-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
      >
        <span className="rc-group-label">
          <span className="rc-dot" data-kind="removed" aria-hidden="true" />
          <span>Removed this turn</span>
        </span>
        <span className="rc-group-meta">
          <span className="rc-group-count tnum">{entries.length}</span>
          <Icon name="chevron" className="rc-group-caret" />
        </span>
      </button>
      {expanded && <EntryList entries={entries} />}
    </div>
  );
}

export function ReplyContextPopoverBody({
  replyId,
  usage,
  context,
  memory,
  onOpenMemory,
}: Pick<Message, "context" | "memory"> & {
  replyId?: string;
  usage: string;
  onOpenMemory: () => void;
}) {
  const target = replyId && memory ? { traceId: memory.traceId, replyId } : undefined;
  const pct = contextPercent(context);
  const level = pct != null ? (pct >= 90 ? "high" : pct >= 70 ? "warn" : "normal") : undefined;

  const added = memory?.entries.filter((entry) => entry.action === "injected") ?? [];
  const updated = memory?.entries.filter((entry) => entry.action === "updated") ?? [];
  const removed = memory?.entries.filter((entry) => entry.action === "revoked") ?? [];
  const activeThisTurn = added.length + updated.length;
  const carried =
    memory?.carried !== undefined
      ? memory.carried
      : Math.max(0, (memory?.active ?? 0) - activeThisTurn);
  const hiddenActive =
    memory && memory.carried !== undefined
      ? Math.max(0, memory.active - carried - activeThisTurn)
      : 0;
  const atEntryCap = Boolean(memory && memory.entries.length >= MESSAGE_MEMORY_ENTRY_CAP);
  const legacyTruncated = Boolean(memory && memory.carried === undefined && atEntryCap);
  const showCapNotice = atEntryCap && (hiddenActive === 0 || removed.length > 0);

  return (
    <>
      <section
        className={`rc-context${memory ? " rc-context-split" : ""}`}
        aria-label="Context usage"
      >
        <div className="rc-context-col">
          <div className="rc-context-head">
            <div
              className="rc-context-summary tnum"
              title={context && pct != null ? `${usage} (${pct}%)` : undefined}
            >
              {pct != null && <ContextRing percent={pct} />}
              {context && pct != null ? (
                <>
                  <span className="rc-context-tokens">{context.tokens.toLocaleString()}</span>
                  {context.estimated && <span className="rc-context-kind">est.</span>}
                </>
              ) : (
                <span className="rc-context-tokens">Context: {usage}</span>
              )}
            </div>
            {!memory && pct != null && (
              <strong className="rc-context-pct tnum" data-level={level}>
                {pct}%
              </strong>
            )}
          </div>
          {pct != null && (
            <div className="meter rc-context-meter" aria-hidden="true">
              <span style={{ width: `${pct}%` }} data-level={level} />
            </div>
          )}
        </div>
        {memory && (
          <div className="rc-memory-inline">
            <Icon name="memory" />
            <span className="rc-memory-name">Memory</span>
            <span className="rc-memory-total tnum" data-empty={memory.active === 0 || undefined}>
              {memory.active} active
            </span>
          </div>
        )}
      </section>

      {memory && (
        <section className="rc-memory" aria-label="Memory">
          <div className="rc-memory-body">
            {memory.fallback && (
              <p className="rc-fallback" role="status">
                <Icon name="alert" />
                <span>
                  <strong>Text search only</strong> — semantic search{" "}
                  {memory.fallback === "timeout" ? "timed out" : "unavailable"}
                  {memory.vectorMs != null && ` (${memory.vectorMs}\u00A0ms)`}.
                </span>
              </p>
            )}

            <EntryGroup kind="added" heading="Added this turn" entries={added} target={target} />
            <EntryGroup
              kind="updated"
              heading="Updated this turn"
              entries={updated}
              target={target}
            />

            {hiddenActive > 0 && activeThisTurn > 0 && (
              <p className="rc-note tnum">+{hiddenActive} more applied this turn</p>
            )}
            {hiddenActive > 0 && activeThisTurn === 0 && (
              <div className="rc-carried">
                <span className="rc-group-label">
                  <span className="rc-dot" data-kind="added" aria-hidden="true" />
                  <span>Applied this turn</span>
                </span>
                <span className="rc-carried-count tnum">
                  {hiddenActive} {hiddenActive === 1 ? "card" : "cards"}
                </span>
              </div>
            )}

            {carried > 0 && (
              <div className="rc-carried-block">
                <div className="rc-carried">
                  <span className="rc-group-label">
                    <span className="rc-dot" data-kind="carried" aria-hidden="true" />
                    <span>Carried from earlier</span>
                  </span>
                  <span className="rc-carried-count tnum">
                    {legacyTruncated && "up to "}
                    {carried} {carried === 1 ? "card" : "cards"}
                  </span>
                </div>
                {memory.entries.length === 0 && (
                  <p className="rc-note">No memory changes this turn.</p>
                )}
              </div>
            )}

            <RemovedGroup entries={removed} />

            {showCapNotice && <p className="rc-note rc-note-flush">Showing up to 12 changes</p>}

            {memory.entries.length === 0 && carried === 0 && !memory.fallback && (
              <p className="rc-note rc-note-flush">No memories applied to this reply.</p>
            )}
          </div>
        </section>
      )}

      <div className="rc-footer">
        <button type="button" className="rc-open-memory" onClick={onOpenMemory}>
          <span className="rc-open-memory-label">
            <Icon name="memory" />
            <span>Open Memory</span>
          </span>
          <Icon name="chevron" className="rc-open-memory-chevron" />
        </button>
      </div>
    </>
  );
}
