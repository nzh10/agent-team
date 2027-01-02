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
import {
  Disclosure,
  ProjectScope,
  cardHeadline,
  ErrorBanner,
  PanelButton,
  PanelIconButton,
  formatTokenCount,
} from "./primitives";
import "./SessionMemorySection.css";

interface SessionMemorySectionProps {
  workspaceId: string;
  agentId: string;
  liveContextTokens: number | null;
  refreshVersion: number | null;
  summaryRevision: number;
  onCardsChanged: () => void;
  onOpenSandbox: () => void;
}

// Mirror service/src/session/pi-token-estimate.ts so UI estimates align with recall budgeting.
function estimateTextTokens(text: string): number {
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 127) tokens += 0.85;
    else if (code <= 32) tokens += 0.2;
    else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) tokens += 0.34;
    else tokens += 0.65;
  }
  return Math.ceil(tokens);
}

function estimateCardTokens(card: { title: string; content: string; scopeCondition?: string }) {
  const body = [card.title, card.content, card.scopeCondition].filter(Boolean).join("\n");
  return estimateTextTokens(body) + 16;
}

function formatSharePct(pct: number): string {
  if (pct > 0 && pct < 0.1) return "<0.1%";
  if (pct < 10) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}

const EARLIER_PAGE_SIZE = 5;
const TURN_PAGE_SIZE = 6;

function formatTurnTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return d.toLocaleString(
    undefined,
    sameDay ? { timeStyle: "short" } : { dateStyle: "short", timeStyle: "short" },
  );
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

type CardEditDraft = {
  card: MemoryCard;
  text: string;
};

function CardActions({
  entry,
  traceId,
  blocked,
  onBlock,
  onCardsChanged,
  quietInjected = false,
  savedDraft,
  onDraftChange,
}: {
  entry: MemoryTraceEntry | MemoryCard;
  traceId?: string;
  blocked: boolean;
  onBlock: (id: string, blocked: boolean) => Promise<void>;
  onCardsChanged: () => void;
  quietInjected?: boolean;
  savedDraft?: CardEditDraft;
  onDraftChange?: (next: CardEditDraft | null) => void;
}) {
  const id = "cardId" in entry ? entry.cardId : entry.id;
  const [localEditing, setLocalEditing] = useState<MemoryCard | null>(null);
  const [localDraft, setLocalDraft] = useState("");
  const editing = onDraftChange ? (savedDraft?.card ?? null) : localEditing;
  const draft = onDraftChange ? (savedDraft?.text ?? "") : localDraft;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  function updateDraft(next: CardEditDraft | null) {
    if (onDraftChange) {
      onDraftChange(next);
    } else {
      setLocalEditing(next?.card ?? null);
      setLocalDraft(next?.text ?? "");
    }
  }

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

  const showAction = "action" in entry && !(quietInjected && entry.action === "injected");

  return (
    <Disclosure
      className="mem-trace-entry"
      onExpand={() => {
        if (traceId)
          recordTelemetry("memory.inspect", "open", { traceId, view: "card", cardId: id });
      }}
      defaultOpen={Boolean(editing)}
      icon={showAction ? actionIcons[entry.action] : undefined}
      label={
        <>
          <span className="mem-entry-title">
            {showAction && (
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
          {"reason" in entry && (!quietInjected || entry.action !== "injected") && (
            <span className="mem-muted">{entry.reason}</span>
          )}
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
                onChange={(event) => updateDraft({ card: editing, text: event.target.value })}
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
                    updateDraft(null);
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
                  updateDraft(null);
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
                    updateDraft({ card: current, text: current.content });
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

export function SessionMemorySection({
  workspaceId,
  agentId,
  liveContextTokens,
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
  const [earlierPage, setEarlierPage] = useState(0);
  const [turnPage, setTurnPage] = useState(0);
  const [editDrafts, setEditDrafts] = useState<Record<string, CardEditDraft>>({});
  const reload = () => setRevision((value) => value + 1);
  function setCardDraft(draftKey: string, next: CardEditDraft | null) {
    setEditDrafts((prev) => {
      if (!next) {
        if (!(draftKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[draftKey];
        return copy;
      }
      return { ...prev, [draftKey]: next };
    });
  }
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
  function renderEntry(
    entry: MemoryCard | MemoryTraceEntry,
    reactKey: string,
    draftKey: string,
    quietInjected = false,
    traceId?: string,
  ) {
    const id = "cardId" in entry ? entry.cardId : entry.id;
    return (
      <CardActions
        key={reactKey}
        entry={entry}
        traceId={traceId}
        blocked={!!trace?.blockedIds.includes(id)}
        onBlock={onBlock}
        onCardsChanged={onCardsChanged}
        quietInjected={quietInjected}
        savedDraft={editDrafts[draftKey]}
        onDraftChange={(next) => setCardDraft(draftKey, next)}
      />
    );
  }

  const overflow = new Set(trace?.coreUsage.overflowIds);
  const activeCore = trace?.core.filter((card) => !overflow.has(card.id)) ?? [];
  const activeCoreIds = new Set(activeCore.map((card) => card.id));
  const blockedIds = new Set(trace?.blockedIds ?? []);

  // Replay recorded turns oldest -> newest to derive currently active injected cards.
  // Stateless backends (Pi) rebuild dynamic memory on each request; only stateful
  // backends (Codex/ACP) carry earlier turns' injections into subsequent prompts.
  const injectedMap = new Map<string, MemoryTraceEntry>();
  let turnsWithChanges = 0;
  for (const turn of [...(trace?.turns ?? [])].reverse()) {
    const changed = turn.entries.some(
      (e) => e.action === "injected" || e.action === "updated" || e.action === "revoked",
    );
    if (changed) turnsWithChanges += 1;
    if (!turn.stateful) injectedMap.clear();
    for (const item of turn.entries) {
      if (item.action === "injected" || item.action === "updated") {
        injectedMap.delete(item.cardId);
        injectedMap.set(item.cardId, item);
      } else if (item.action === "revoked") {
        injectedMap.delete(item.cardId);
      }
    }
  }
  const activeInjected = [...injectedMap.values()]
    .filter((item) => !activeCoreIds.has(item.cardId) && !blockedIds.has(item.cardId))
    .reverse();

  const latestTurn = trace?.turns[0];
  const latestChangedIds = new Set(
    (latestTurn?.entries ?? [])
      .filter((e) => e.action === "injected" || e.action === "updated")
      .map((e) => e.cardId),
  );
  const addedThisTurn = activeInjected.filter((item) => latestChangedIds.has(item.cardId));
  const earlierInjected = activeInjected.filter((item) => !latestChangedIds.has(item.cardId));
  const earlierMaxPage = Math.max(0, Math.ceil(earlierInjected.length / EARLIER_PAGE_SIZE) - 1);
  const safeEarlierPage = Math.min(earlierPage, earlierMaxPage);
  const earlierStart = safeEarlierPage * EARLIER_PAGE_SIZE;
  const visibleEarlier = earlierInjected.slice(earlierStart, earlierStart + EARLIER_PAGE_SIZE);

  const allTurns = trace?.turns ?? [];
  const turnMaxPage = Math.max(0, Math.ceil(allTurns.length / TURN_PAGE_SIZE) - 1);
  const safeTurnPage = Math.min(turnPage, turnMaxPage);
  const turnStart = safeTurnPage * TURN_PAGE_SIZE;
  const visibleTurns = allTurns.slice(turnStart, turnStart + TURN_PAGE_SIZE);

  useEffect(() => {
    setEarlierPage((page) => (page > earlierMaxPage ? earlierMaxPage : page));
  }, [earlierMaxPage]);
  useEffect(() => {
    setTurnPage((page) => (page > turnMaxPage ? turnMaxPage : page));
  }, [turnMaxPage]);

  const totalActiveCount = activeCore.length + activeInjected.length;
  const estMemoryTokens =
    activeCore.reduce((sum, card) => sum + estimateCardTokens(card), 0) +
    activeInjected.reduce((sum, item) => sum + estimateCardTokens(item), 0);
  const latestTurnPrompt =
    latestTurn && (latestTurn.cacheRead != null || latestTurn.input != null)
      ? (latestTurn.cacheRead ?? 0) + (latestTurn.input ?? 0)
      : 0;
  const promptTokens =
    liveContextTokens && liveContextTokens > 0
      ? liveContextTokens
      : latestTurnPrompt > 0
        ? latestTurnPrompt
        : null;
  const sharePct =
    promptTokens && estMemoryTokens > 0
      ? Math.min(100, (estMemoryTokens / promptTokens) * 100)
      : null;
  const shareLevel =
    sharePct == null ? undefined : sharePct >= 25 ? "high" : sharePct >= 10 ? "warn" : "normal";
  const showImpact = Boolean(trace && !trace.unsupported);
  const impactTitle =
    `Estimated from ${activeCore.length} Active Core` +
    (activeInjected.length
      ? ` + ${activeInjected.length} active injected ${activeInjected.length === 1 ? "card" : "cards"}`
      : "") +
    (promptTokens ? ` ÷ ${promptTokens.toLocaleString()} prompt tokens` : "");

  return (
    <section className="mem-section mem-session-trace" aria-label="Session memory">
      <div className="mem-sec-head">
        <button
          type="button"
          className="mem-fold"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon name="memory" />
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
                  {showImpact && (
                    <div className="mem-session-impact tnum" title={impactTitle}>
                      <div className="mem-session-impact-row">
                        <span className="mem-session-impact-count">
                          <strong>{totalActiveCount}</strong>{" "}
                          {totalActiveCount === 1 ? "card" : "cards"} in session
                          {trace.turns.length > 0 && (
                            <span className="mem-muted">
                              {" "}
                              · {turnsWithChanges}/{trace.turns.length} turns
                            </span>
                          )}
                        </span>
                        <span className="mem-session-impact-share">
                          {estMemoryTokens > 0 ? (
                            sharePct != null && promptTokens != null ? (
                              <>
                                <span className="mem-muted">
                                  ~{formatTokenCount(estMemoryTokens)} /{" "}
                                  {formatTokenCount(promptTokens)}
                                </span>
                                <strong data-level={shareLevel}>
                                  {formatSharePct(sharePct)} est.
                                </strong>
                              </>
                            ) : (
                              <span className="mem-muted">
                                ~{formatTokenCount(estMemoryTokens)} tokens est.
                              </span>
                            )
                          ) : (
                            <span className="mem-muted">No memories injected</span>
                          )}
                        </span>
                      </div>
                      {sharePct != null && (
                        <div className="meter mem-session-impact-meter" aria-hidden="true">
                          <span
                            style={{ width: `${Math.max(1.5, sharePct)}%` }}
                            data-level={shareLevel}
                          />
                        </div>
                      )}
                    </div>
                  )}
                  <Disclosure
                    icon="pin"
                    label={
                      <span className="mem-row-label">
                        <span className="mem-row-head">
                          <span>Active Core</span>{" "}
                          <span className="mem-pill tnum">{activeCore.length}</span>
                        </span>{" "}
                        <span className="mem-row-meta tnum">
                          {trace.coreUsage.usedChars} / {trace.coreUsage.budgetChars} chars
                        </span>
                      </span>
                    }
                  >
                    <p className="mem-muted">
                      This session, including framing, before turn limits.
                    </p>
                    {activeCore.length ? (
                      activeCore.map((card) => renderEntry(card, card.id, `core:${card.id}`, true))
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
              {activeInjected.length > 0 && (
                <Disclosure
                  icon="memory"
                  className="mem-injected-group"
                  label={
                    <span className="mem-row-label">
                      <span className="mem-row-head">
                        <span>Injected in session</span>{" "}
                        <span className="mem-pill tnum">{activeInjected.length}</span>
                      </span>{" "}
                      <span className="mem-row-meta tnum">
                        {addedThisTurn.length > 0 && earlierInjected.length > 0
                          ? `+${addedThisTurn.length} this turn · ${earlierInjected.length} earlier`
                          : addedThisTurn.length > 0
                            ? `+${addedThisTurn.length} this turn`
                            : `${earlierInjected.length} earlier`}
                      </span>
                    </span>
                  }
                >
                  {addedThisTurn.length > 0 && (
                    <div className="mem-subgroup">
                      <div className="mem-subgroup-head">
                        <span className="mem-subgroup-label">
                          <span className="mem-dot" data-kind="added" aria-hidden="true" />
                          <span>Added this turn</span>
                        </span>
                        <span className="mem-muted tnum">{addedThisTurn.length}</span>
                      </div>
                      {addedThisTurn.map((item) =>
                        renderEntry(item, item.cardId, `injected:${item.cardId}`, true),
                      )}
                    </div>
                  )}
                  {earlierInjected.length > 0 && (
                    <div className="mem-subgroup">
                      <div className="mem-subgroup-head">
                        <span className="mem-subgroup-label">
                          <span className="mem-dot" data-kind="carried" aria-hidden="true" />
                          <span>Earlier in session</span>
                        </span>
                        <span className="mem-muted tnum">{earlierInjected.length}</span>
                      </div>
                      {visibleEarlier.map((item) =>
                        renderEntry(item, item.cardId, `injected:${item.cardId}`, true),
                      )}
                      {earlierInjected.length > EARLIER_PAGE_SIZE && (
                        <div className="mem-pager mem-inline-pager">
                          <PanelIconButton
                            icon="chevronLeft"
                            label="Previous earlier memories"
                            disabled={safeEarlierPage === 0}
                            onClick={() => setEarlierPage(Math.max(0, safeEarlierPage - 1))}
                          />
                          <span className="mem-muted tnum">
                            {earlierStart + 1}–{earlierStart + visibleEarlier.length} of{" "}
                            {earlierInjected.length}
                          </span>
                          <PanelIconButton
                            icon="chevron"
                            label="Next earlier memories"
                            disabled={safeEarlierPage >= earlierMaxPage}
                            onClick={() =>
                              setEarlierPage(Math.min(earlierMaxPage, safeEarlierPage + 1))
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}
                </Disclosure>
              )}
              {trace.blockedIds.length > 0 && (
                <Disclosure
                  icon="rejected"
                  label={
                    <span className="mem-row-label">
                      <span className="mem-row-head">
                        <span>Blocked in session</span>{" "}
                        <span className="mem-pill tnum">{trace.blockedIds.length}</span>
                      </span>
                    </span>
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
              {trace.turns.length === 0 ? (
                <p className="mem-muted">No turns recorded yet.</p>
              ) : (
                <Disclosure
                  icon="clock"
                  className="mem-trace-history"
                  label={
                    <span className="mem-row-label">
                      <span className="mem-row-head">
                        <span>Turn history</span>{" "}
                        <span className="mem-pill tnum">{trace.turns.length}</span>
                      </span>{" "}
                      <span className="mem-row-meta tnum">
                        {turnsWithChanges > 0
                          ? `${turnsWithChanges} with changes`
                          : "no memory changes"}
                      </span>
                    </span>
                  }
                >
                  {visibleTurns.map((turn, i) => {
                    const globalIndex = turnStart + i;
                    const addedCount = turn.entries.filter(
                      (e) => e.action === "injected" || e.action === "updated",
                    ).length;
                    const revokedCount = turn.entries.filter((e) => e.action === "revoked").length;
                    return (
                      <Disclosure
                        key={turn.id}
                        onExpand={() =>
                          recordTelemetry("memory.inspect", "open", {
                            traceId: turn.id,
                            view: "turn",
                          })
                        }
                        defaultOpen={globalIndex === 0}
                        className="mem-trace-turn"
                        label={
                          <span className="mem-row-label">
                            <span className="mem-row-head">
                              <time
                                className="tnum"
                                title={new Date(turn.createdAt).toLocaleString()}
                              >
                                {formatTurnTime(turn.createdAt)}
                              </time>
                              {globalIndex === 0 && (
                                <>
                                  {" "}
                                  <span className="mem-pill">Latest</span>
                                </>
                              )}
                              {turn.vectorFallback && (
                                <>
                                  {" "}
                                  <span className="mem-pill mem-pill-warn">
                                    <Icon name="alert" /> Text fallback
                                  </span>
                                </>
                              )}
                            </span>
                            <span className="mem-row-meta tnum">
                              {addedCount > 0 && (
                                <span className="mem-pill" data-action="injected">
                                  +{addedCount}
                                </span>
                              )}
                              {revokedCount > 0 && (
                                <span className="mem-pill" data-action="revoked">
                                  -{revokedCount}
                                </span>
                              )}
                              {addedCount === 0 && revokedCount === 0 && "no changes"}
                            </span>
                          </span>
                        }
                      >
                        {turn.stateful && !turn.entries.length && (
                          <p className="mem-muted">No memory changes this turn.</p>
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
                        {(() => {
                          const seen = new Map<string, number>();
                          return turn.entries.map((item) => {
                            const count = seen.get(item.cardId) ?? 0;
                            seen.set(item.cardId, count + 1);
                            const key = `${item.cardId}:${item.action}:${count}`;
                            return renderEntry(item, key, `turn:${turn.id}:${key}`, false, turn.id);
                          });
                        })()}
                      </Disclosure>
                    );
                  })}
                  {allTurns.length > TURN_PAGE_SIZE && (
                    <div className="mem-pager mem-inline-pager">
                      <PanelIconButton
                        icon="chevronLeft"
                        label="Previous turns"
                        disabled={safeTurnPage === 0}
                        onClick={() => setTurnPage(Math.max(0, safeTurnPage - 1))}
                      />
                      <span className="mem-muted tnum">
                        {turnStart + 1}–{turnStart + visibleTurns.length} of {allTurns.length}
                      </span>
                      <PanelIconButton
                        icon="chevron"
                        label="Next turns"
                        disabled={safeTurnPage >= turnMaxPage}
                        onClick={() => setTurnPage(Math.min(turnMaxPage, safeTurnPage + 1))}
                      />
                    </div>
                  )}
                </Disclosure>
              )}
            </>
          )}
          <QuickCorrection onCardsChanged={onCardsChanged} />
        </div>
      </div>
    </section>
  );
}
