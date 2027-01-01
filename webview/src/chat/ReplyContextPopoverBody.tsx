import { useState } from "react";
import { MESSAGE_MEMORY_ENTRY_CAP, type MessageMemoryEntry } from "../../../shared/memory";
import type { Message } from "../domain/client";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { Icon } from "../ui/Icon";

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

function EntryList({
  entries,
  showVersion = false,
}: {
  entries: readonly MessageMemoryEntry[];
  showVersion?: boolean;
}) {
  return (
    <ul className="rc-list">
      {entries.map((entry) => {
        const { label, tooltip, isFallbackId } = entryDisplay(entry);
        return (
          <li key={entry.cardId} className="rc-item">
            <span className={`rc-item-title${isFallbackId ? " rc-item-id" : ""}`} title={tooltip}>
              {label}
            </span>
            {showVersion && <span className="rc-item-ver tnum">v{entry.version}</span>}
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
  showVersion = false,
}: {
  kind: EntryGroupKind;
  heading: string;
  entries: readonly MessageMemoryEntry[];
  showVersion?: boolean;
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
      <EntryList entries={entries} showVersion={showVersion} />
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
  usage,
  context,
  memory,
  onOpenMemory,
}: Pick<Message, "context" | "memory"> & {
  usage: string;
  onOpenMemory: () => void;
}) {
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
      <section className="rc-context" aria-label="Context usage">
        <div className="rc-context-head">
          <div className="rc-context-summary tnum">
            {pct != null && <ContextRing percent={pct} />}
            {context && pct != null ? (
              <>
                <span className="rc-context-tokens">
                  {context.tokens.toLocaleString()} / {context.window.toLocaleString()} tokens
                </span>
                {context.estimated && <span className="rc-context-kind">est.</span>}
              </>
            ) : (
              <span className="rc-context-tokens">Context: {usage}</span>
            )}
          </div>
          {pct != null && (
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
      </section>

      {memory && (
        <section className="rc-memory">
          <div className="rc-memory-head">
            <h3 className="rc-memory-title">
              <Icon name="memory" />
              <span>Memory</span>
            </h3>
            <span className="rc-memory-total tnum" data-empty={memory.active === 0 || undefined}>
              {memory.active} active
            </span>
          </div>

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

            <EntryGroup kind="added" heading="Added this turn" entries={added} />
            <EntryGroup kind="updated" heading="Updated this turn" entries={updated} showVersion />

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
