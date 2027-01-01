import { useEffect, useState } from "react";
import type { MemoryCard, MemoryTraceEntry, SessionMemoryTrace } from "../../../shared/memory";
import { useServerClient } from "../state/serverContext";
import {
  createMemoryCard,
  fetchMemoryCardDetail,
  fetchSessionTrace,
  patchMemoryCard,
  setSessionBlock,
} from "./api";
import { recordTelemetry } from "../ui/telemetry";
import { Icon } from "../ui/Icon";
import { Disclosure, ProjectScope, cardHeadline, ErrorBanner, PanelButton } from "./primitives";
import "./SessionMemorySection.css";

interface SessionMemorySectionProps {
  workspaceId: string;
  agentId: string;
  refreshVersion: number | null;
  summaryRevision: number;
  onCardsChanged: () => void;
  onOpenSandbox: () => void;
}

const actionLabels = {
  injected: "Injected",
  skipped: "Skipped",
  revoked: "Revoked",
  updated: "Updated",
};

const actionIcons = {
  injected: "check",
  skipped: "next",
  revoked: "undo",
  updated: "refresh",
} as const;

function CardActions({
  entry,
  traceId,
  blocked,
  onBlock,
  onCardsChanged,
}: {
  entry: MemoryTraceEntry | MemoryCard;
  traceId?: string;
  blocked: boolean;
  onBlock: (id: string, blocked: boolean) => Promise<void>;
  onCardsChanged: () => void;
}) {
  const id = "cardId" in entry ? entry.cardId : entry.id;
  const [editing, setEditing] = useState<MemoryCard | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function perform(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Disclosure
      className="mem-trace-entry"
      onExpand={() => {
        if (traceId)
          recordTelemetry("memory.inspect", "open", { traceId, view: "card", cardId: id });
      }}
      icon={"action" in entry ? actionIcons[entry.action] : "pin"}
      label={
        <>
          <span className="mem-entry-title">
            {"action" in entry && (
              <span className="mem-pill" data-action={entry.action}>
                {actionLabels[entry.action]}
              </span>
            )}
            {cardHeadline(entry)}
            <span className="mem-muted tnum">v{entry.version}</span>
            {"protected" in entry && entry.protected && (
              <span role="img" aria-label="Protected" title="Protected">
                <Icon name="lock" />
              </span>
            )}
          </span>
          {"reason" in entry && <span className="mem-muted">{entry.reason}</span>}
        </>
      }
    >
      <div className="mem-trace-body">
        {editing ? (
          <>
            <label>
              Library card v{editing.version} <ProjectScope card={editing} />
              <textarea
                className="mem-textarea"
                aria-label="Edit library memory"
                value={draft}
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
            <div className="mem-detail-actions">
              <PanelButton
                icon="check"
                disabled={busy || !draft.trim() || editing.content === draft.trim()}
                onClick={() =>
                  void perform(async () => {
                    const updated = await patchMemoryCard(id, {
                      content: draft.trim(),
                      protected: true,
                      expectedVersion: editing.version,
                    });
                    setEditing(null);
                    setNotice(`Saved v${updated.version} and protected`);
                    onCardsChanged();
                  })
                }
              >
                Save edit
              </PanelButton>
              <PanelButton
                icon="close"
                disabled={busy}
                onClick={() => {
                  setEditing(null);
                  setError("");
                }}
              >
                Cancel
              </PanelButton>
            </div>
          </>
        ) : (
          <>
            {"projectScope" in entry && <ProjectScope card={entry} />}
            <p>{entry.content}</p>
            <div className="mem-detail-actions">
              <PanelButton
                icon="pen"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    const current = await fetchMemoryCardDetail(id);
                    setDraft(current.content);
                    setEditing(current);
                  })
                }
              >
                Edit
              </PanelButton>
              <PanelButton
                icon="lock"
                disabled={busy || ("protected" in entry && entry.protected)}
                title="Protect this version from automatic changes"
                onClick={() =>
                  void perform(async () => {
                    const current = "protected" in entry ? entry : await fetchMemoryCardDetail(id);
                    if (current.protected && current.version === entry.version) {
                      setNotice("Already protected");
                      return;
                    }
                    const updated = await patchMemoryCard(id, {
                      protected: true,
                      expectedVersion: entry.version,
                    });
                    setNotice(`Protected v${updated.version}`);
                    onCardsChanged();
                  })
                }
              >
                {"protected" in entry && entry.protected ? "Protected" : "Protect"}
              </PanelButton>
              <PanelButton
                icon="archive"
                disabled={busy}
                title="Supersede this version in the global library"
                onClick={() =>
                  void perform(async () => {
                    await patchMemoryCard(id, {
                      status: "superseded",
                      expectedVersion: entry.version,
                    });
                    setNotice("Superseded in library");
                    onCardsChanged();
                  })
                }
              >
                Mark Superseded
              </PanelButton>
              <PanelButton
                icon={blocked ? "undo" : "rejected"}
                disabled={busy}
                onClick={() => void perform(() => onBlock(id, !blocked))}
              >
                {blocked ? "Unblock" : "Session Block"}
              </PanelButton>
            </div>
          </>
        )}
        {error && <ErrorBanner message={error} />}
        {notice && (
          <span role="status" className="mem-muted">
            {notice}
          </span>
        )}
      </div>
    </Disclosure>
  );
}

function BlockedCard({
  id,
  title,
  onBlock,
}: {
  id: string;
  title: string;
  onBlock: (id: string, blocked: boolean) => Promise<void>;
}) {
  const [error, setError] = useState("");
  return (
    <div className="mem-detail-actions">
      <span>{title}</span>
      <PanelButton
        icon="undo"
        onClick={() => void onBlock(id, false).catch((err) => setError(String(err)))}
      >
        Unblock
      </PanelButton>
      {error && <ErrorBanner message={error} />}
    </div>
  );
}

function QuickCorrection({ onCardsChanged }: { onCardsChanged: () => void }) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  async function save() {
    setBusy(true);
    setError("");
    try {
      await createMemoryCard({ track: "behavior", content: draft.trim(), protected: true });
      setDraft("");
      setSaved(true);
      onCardsChanged();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Disclosure className="mem-trace-correction" label="Quick Correction" icon="pen">
      <div className="mem-trace-body">
        <label>
          Add a protected behavior card to the global library
          <textarea
            className="mem-textarea"
            value={draft}
            disabled={busy}
            onChange={(event) => {
              setDraft(event.target.value);
              setSaved(false);
            }}
          />
        </label>
        <div className="mem-detail-actions">
          <PanelButton icon="check" disabled={busy || !draft.trim()} onClick={() => void save()}>
            Save correction
          </PanelButton>
          {saved && (
            <span role="status" className="mem-muted">
              Added to library
            </span>
          )}
        </div>
        {error && <ErrorBanner message={error} />}
      </div>
    </Disclosure>
  );
}

function metric(value: number | null) {
  return value == null ? "—" : value.toLocaleString();
}

export function SessionMemorySection({
  workspaceId,
  agentId,
  refreshVersion,
  summaryRevision,
  onCardsChanged,
  onOpenSandbox,
}: SessionMemorySectionProps) {
  const client = useServerClient();
  const [expanded, setExpanded] = useState(true);
  const [trace, setTrace] = useState<SessionMemoryTrace | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision((value) => value + 1);
  useEffect(
    () =>
      client.subscribeMemoryEvents((event) => {
        if (
          event.kind === "trace_changed" &&
          event.workspaceId === workspaceId &&
          event.agentId === agentId
        )
          reload();
      }),
    [client, workspaceId, agentId],
  );
  useEffect(() => {
    if (!agentId || refreshVersion === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    void fetchSessionTrace(workspaceId, agentId, signal)
      .then((result) => {
        if (!signal.aborted) setTrace(result);
      })
      .catch((err) => {
        if (!signal.aborted) setError(String(err));
      });
    return () => controller.abort();
  }, [workspaceId, agentId, refreshVersion, summaryRevision, revision]);

  async function onBlock(id: string, blocked: boolean) {
    await setSessionBlock(workspaceId, agentId, id, blocked);
    reload();
  }
  function renderEntry(entry: MemoryCard | MemoryTraceEntry, index: number, traceId?: string) {
    const id = "cardId" in entry ? entry.cardId : entry.id;
    return (
      <CardActions
        key={"cardId" in entry ? `${index}:${id}` : id}
        entry={entry}
        traceId={traceId}
        blocked={!!trace?.blockedIds.includes(id)}
        onBlock={onBlock}
        onCardsChanged={onCardsChanged}
      />
    );
  }

  const overflow = new Set(trace?.coreUsage.overflowIds);
  const activeCore = trace?.core.filter((card) => !overflow.has(card.id)) ?? [];
  return (
    <section className="mem-section mem-session-trace" aria-label="Session memory">
      <div className="mem-sec-head">
        <button
          type="button"
          className="mem-fold"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon name="sparkles" />
          <span className="mem-sec-title">Session Memory</span>
          <Icon className="mem-caret" name="chevron" />
        </button>
        <PanelButton icon="search" onClick={onOpenSandbox} className="btn-inline btn-quiet">
          Try Sandbox
        </PanelButton>
      </div>
      <div className="mem-fold-body" inert={!expanded} aria-hidden={!expanded}>
        <div>
          {error && <ErrorBanner message={error} actionLabel="Retry" onAction={reload} />}
          {!agentId ? (
            <p className="mem-muted">No agent selected.</p>
          ) : !trace ? (
            !error && <p className="mem-muted">Loading session memory…</p>
          ) : (
            <>
              {trace.unsupported ? (
                <p className="mem-muted">Recall is unavailable for this agent.</p>
              ) : (
                <>
                  <Disclosure
                    icon="pin"
                    label={
                      <>
                        Active Core <span className="mem-pill tnum">{activeCore.length}</span>
                        <span className="mem-muted tnum">
                          {trace.coreUsage.usedChars} / {trace.coreUsage.budgetChars} chars
                        </span>
                      </>
                    }
                  >
                    <p className="mem-muted">
                      This session, including framing, before turn limits.
                    </p>
                    {activeCore.length ? (
                      activeCore.map((entry, i) => renderEntry(entry, i))
                    ) : (
                      <p className="mem-muted">Pin a card for recall within the Core budget.</p>
                    )}
                  </Disclosure>
                  {overflow.size > 0 && (
                    <p className="mem-warnings" role="alert">
                      Outside the Core budget:{" "}
                      {trace.coreUsage.overflowIds
                        .slice(0, 3)
                        .map((id) => trace.core.find((card) => card.id === id)?.title || id)
                        .join(", ")}
                      {overflow.size > 3 && ` and ${overflow.size - 3} more`}
                    </p>
                  )}
                </>
              )}
              {trace.blockedIds.length > 0 && (
                <Disclosure
                  icon="rejected"
                  label={
                    <>
                      Blocked in session{" "}
                      <span className="mem-pill tnum">{trace.blockedIds.length}</span>
                    </>
                  }
                >
                  {trace.blockedIds.map((id) => (
                    <BlockedCard
                      key={id}
                      id={id}
                      title={trace.blockedTitles[id]}
                      onBlock={onBlock}
                    />
                  ))}
                </Disclosure>
              )}
              {trace.turns.length === 0 && <p className="mem-muted">No turns recorded yet.</p>}
              {trace.turns.map((turn, index) => (
                <Disclosure
                  key={turn.id}
                  onExpand={() =>
                    recordTelemetry("memory.inspect", "open", { traceId: turn.id, view: "turn" })
                  }
                  defaultOpen={index === 0}
                  className="mem-trace-turn"
                  icon="clock"
                  label={
                    <span className="mem-entry-title">
                      {index === 0 ? "Latest turn" : "Turn"}
                      <time className="mem-muted tnum">
                        {new Date(turn.createdAt).toLocaleString(undefined, {
                          dateStyle: "short",
                          timeStyle: "short",
                        })}
                      </time>
                      {turn.vectorFallback && (
                        <span className="mem-pill mem-pill-warn">
                          <Icon name="alert" /> Text fallback
                        </span>
                      )}
                    </span>
                  }
                >
                  {turn.stateful && !turn.entries.length && (
                    <p className="mem-muted">No memory changes this turn.</p>
                  )}
                  {(turn.stablePrefixBytes !== null ||
                    turn.cacheRead !== null ||
                    turn.input !== null) && (
                    <div className="mem-trace-metrics mem-muted tnum">
                      <span>
                        <Icon name="pin" />
                        Stable prefix {metric(turn.stablePrefixBytes)} B
                      </span>
                      <span>
                        <Icon name="refresh" />
                        Cache read {metric(turn.cacheRead)} tokens
                      </span>
                      <span>
                        <Icon name="input" />
                        New input {metric(turn.input)} tokens
                      </span>
                    </div>
                  )}
                  {turn.vectorFallback && (
                    <p className="mem-muted">
                      Text search only — semantic search{" "}
                      {turn.vectorFallback === "timeout" ? "timed out" : "unavailable"}
                      {turn.vectorMs != null && ` (${turn.vectorMs} ms)`}.
                    </p>
                  )}
                  {!turn.vectorFallback && turn.vectorMs != null && (
                    <p className="mem-muted tnum">Semantic lookup: {turn.vectorMs} ms</p>
                  )}
                  {turn.entries.map((entry, i) => renderEntry(entry, i, turn.id))}
                </Disclosure>
              ))}
            </>
          )}
          <QuickCorrection onCardsChanged={onCardsChanged} />
        </div>
      </div>
    </section>
  );
}
