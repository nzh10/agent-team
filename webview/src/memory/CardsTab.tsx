import { ArchiveDrawer, ArchiveActions } from "./ArchiveDrawer";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type {
  MemoryCard,
  MemoryCardDetail,
  MemoryCardPatch,
  MemoryStatus,
  MemoryTrack,
} from "../../../shared/memory";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";
import { ConfirmDialog } from "../workspace/ConfirmDialog";
import {
  createMemoryCard,
  deleteMemoryCard,
  fetchMemoryCardDetail,
  fetchMemoryCards,
  patchMemoryCard,
  restoreMemoryCard,
} from "./api";
import {
  BrowserNote,
  ErrorBanner,
  PanelButton,
  PanelIconButton,
  cardHeadline,
  cardDate,
  ProjectScope,
  PromptPreview,
  StatusGlyph,
  humanCategoryLabel,
  memoryCategories,
} from "./primitives";
import "./CardsTab.css";

type FilterPreset = "all" | "behavior" | "fact" | "core" | "protected" | "archived";

export interface CardsTabProps {
  refreshVersion: number | null;
  onDataChanged: () => void;
}

type DeleteTarget = Pick<MemoryCard, "id" | "version" | "status"> & {
  headline: string;
  opener: HTMLButtonElement;
  refreshVersion: number;
  removeInactiveRow?: () => void;
};

function ProjectField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="mem-field">
      <span className="mem-field-label">Project ID (blank for global)</span>
      <input className="mem-input" value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

export function CardsTab({ refreshVersion, onDataChanged }: CardsTabProps) {
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FilterPreset>("all");
  const [{ cards, total }, setList] = useState<{ cards: MemoryCard[]; total: number }>({
    cards: [],
    total: 0,
  });
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(refreshVersion !== null);
  const searchInput = useRef<HTMLInputElement>(null);
  const archiveToggle = useRef<HTMLButtonElement>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const deleteInFlight = useRef(false);
  const deleteCheck = useRef<AbortController | null>(null);
  const canDelete = refreshVersion !== null;
  useLayoutEffect(() => {
    if (!canDelete) setDeleteTarget(null);
    return () => deleteCheck.current?.abort();
  }, [canDelete]);
  const [deleting, setDeleting] = useState(false);
  const [deleteFeedback, setDeleteFeedback] = useState<string>();
  const [deleteError, setDeleteError] = useState<{
    id: string;
    message: string;
    inactiveRow: boolean;
  }>();
  const [error, setError] = useState<string | null>(null);

  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const actionErrorRow = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    actionErrorRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [actionError]);
  const selectedRow = useRef<HTMLButtonElement>(null);
  // Opening the inspector reflows a wide grid into one column.
  useLayoutEffect(() => {
    selectedRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId]);
  const selectedIdRef = useRef<string | null>(null);
  const detailRequestSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      detailAbortRef.current?.abort();
      selectedIdRef.current = null;
    },
    [],
  );
  const [detail, setDetail] = useState<MemoryCardDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const editingRef = useRef(editing);
  const savingRef = useRef(saving);
  const detailVersionRef = useRef(detail?.version ?? null);
  useEffect(() => {
    editingRef.current = editing;
    savingRef.current = saving;
    detailVersionRef.current = detail?.version ?? null;
  }, [editing, saving, detail]);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [showPromptPreview, setShowPromptPreview] = useState(false);

  const fieldId = useId();
  // Edit form fields
  const [draftTitle, setDraftTitle] = useState("");
  const [draftTrack, setDraftTrack] = useState<MemoryTrack>("behavior");
  const [draftCategory, setDraftCategory] = useState("preference_taste");
  const [draftContent, setDraftContent] = useState("");
  const [draftScope, setDraftScope] = useState("");
  const [draftProject, setDraftProject] = useState("");
  const [draftCore, setDraftCore] = useState(false);
  const [draftProtected, setDraftProtected] = useState(true);

  const [protectedTouched, setProtectedTouched] = useState(false);
  const changes: MemoryCardPatch = {};
  if (detail) {
    if (draftTitle.trim() !== detail.title) changes.title = draftTitle.trim();
    if (draftTrack !== detail.track) changes.track = draftTrack;
    if (draftCategory.trim() !== detail.category) changes.category = draftCategory.trim();
    if (draftContent.trim() !== detail.content) changes.content = draftContent.trim();
    if ((draftProject.trim() || null) !== detail.projectScope)
      changes.projectScope = draftProject.trim() || null;
    if (draftScope.trim() !== detail.scopeCondition) changes.scopeCondition = draftScope.trim();
  }
  const hasSubstantiveChanges = Object.keys(changes).length > 0;
  const effectiveDraftProtected = protectedTouched
    ? draftProtected
    : hasSubstantiveChanges || draftProtected;

  // New card inline creator
  const [creating, setCreating] = useState(false);
  const [newTrack, setNewTrack] = useState<MemoryTrack>("behavior");
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newScope, setNewScope] = useState("");
  const [newProject, setNewProject] = useState("");
  const [newCore, setNewCore] = useState(false);

  const pageSize = 10;

  const loadList = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const status: "all" | MemoryStatus = filter === "archived" ? "archived" : "active";
        const track: "all" | MemoryTrack =
          filter === "behavior" || filter === "fact" ? filter : "all";
        const res = await fetchMemoryCards(
          {
            q: query,
            track,
            status,
            coreOnly: filter === "core",
            protectedOnly: filter === "protected",
            limit: pageSize,
            offset,
          },
          signal,
        );
        if (signal?.aborted) return;
        // Archiving or restoring the last result can remove the current page.
        if (offset > 0 && offset >= res.total) {
          setOffset(Math.max(0, Math.ceil(res.total / pageSize) - 1) * pageSize);
          return;
        }
        setList(res);
      } catch (err) {
        if (!signal?.aborted && (err as Error).name !== "AbortError") {
          setError(err instanceof Error ? err.message : "Could not load memories.");
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [query, filter, offset],
  );

  useEffect(() => {
    if (refreshVersion === null) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        void loadList(controller.signal);
      },
      query ? 150 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [loadList, refreshVersion, query]);

  function resetDraftFromCard(card: MemoryCardDetail) {
    setDraftTitle(card.title);
    setDraftTrack(card.track);
    setDraftCategory(card.category);
    setDraftContent(card.content);
    setDraftScope(card.scopeCondition);
    setDraftProject(card.projectScope ?? "");
    setDraftCore(card.alwaysOnCore);
    setDraftProtected(card.protected);
    setProtectedTouched(false);
    setEditError(null);
    setStaleNotice(null);
  }

  function invalidateDetailRequest() {
    detailAbortRef.current?.abort();
    detailRequestSeqRef.current++;
    setDetailLoading(false);
  }

  async function selectCard(id: string | null, edit = false) {
    invalidateDetailRequest();
    selectedIdRef.current = id;
    setSelectedId(id);
    setDetail(null);
    detailVersionRef.current = null;
    editingRef.current = edit;
    setEditing(edit);
    setStaleNotice(null);
    setEditError(null);
    setProtectedTouched(false);
    setDeleteError((failure) => (failure?.inactiveRow ? failure : undefined));
    setShowPromptPreview(false);
    if (!id) return;
    setCreating(false);
    setDetailLoading(true);
    await loadDetail(id, false);
  }

  async function loadDetail(id: string, background: boolean) {
    detailAbortRef.current?.abort();
    const reqSeq = detailRequestSeqRef.current;
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const stale = () =>
      controller.signal.aborted ||
      reqSeq !== detailRequestSeqRef.current ||
      selectedIdRef.current !== id;
    try {
      const full = await fetchMemoryCardDetail(id, controller.signal);
      if (stale()) return;
      if (background && editingRef.current && detailVersionRef.current !== null) {
        if (full.version !== detailVersionRef.current) {
          setStaleNotice(
            "This card was updated elsewhere. Reload the latest version before saving.",
          );
        }
        return;
      }
      setDetail(full);
      resetDraftFromCard(full);
    } catch (err) {
      if (stale() || (background && detailVersionRef.current !== null)) return;
      setEditing(false);
      setEditError(err instanceof Error ? err.message : "Could not load card details.");
    } finally {
      if (!stale()) setDetailLoading(false);
    }
  }

  useEffect(() => {
    const id = selectedIdRef.current;
    if (refreshVersion === null || !id || savingRef.current) return;
    void loadDetail(id, true);
  }, [refreshVersion]);

  async function patchCard(targetId: string, patch: MemoryCardPatch | "restore") {
    if (deleteInFlight.current) return;
    if (selectedIdRef.current === targetId) {
      invalidateDetailRequest();
      setStaleNotice(null);
      setEditError(null);
    }
    setActionError(null);
    setSaving(true);
    try {
      if (patch === "restore") await restoreMemoryCard(targetId);
      else await patchMemoryCard(targetId, patch);
      if (selectedIdRef.current === targetId) await selectCard(targetId);
      onDataChanged();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not save changes.";
      if (selectedIdRef.current === targetId) setEditError(message);
      else setActionError({ id: targetId, message });
    } finally {
      setSaving(false);
    }
  }

  function requestDelete(
    card: MemoryCard,
    opener: HTMLButtonElement,
    removeInactiveRow?: () => void,
  ) {
    if (refreshVersion === null || savingRef.current || deleteInFlight.current) return;
    opener.focus();
    setDeleteFeedback(undefined);
    setDeleteError(undefined);
    setDeleteTarget({
      id: card.id,
      version: card.version,
      status: card.status,
      headline: cardHeadline(card),
      opener,
      refreshVersion,
      removeInactiveRow,
    });
  }

  const deleteBlocked = !deleteTarget
    ? undefined
    : refreshVersion === null
      ? "Memory is disconnected. Reopen this confirmation after reconnecting."
      : deleteTarget.refreshVersion !== refreshVersion || !deleteTarget.opener.isConnected
        ? "The library changed. Close this confirmation and review the card again."
        : undefined;

  async function confirmDelete(target: DeleteTarget) {
    if (deleteBlocked || deleteInFlight.current || savingRef.current) return;
    deleteInFlight.current = true;
    const controller = new AbortController();
    deleteCheck.current = controller;
    setDeleting(true);
    setDeleteFeedback(`Deleting “${target.headline}”…`);
    try {
      // DELETE has no version precondition. Re-read the exact card before sending it.
      const latest = await fetchMemoryCardDetail(target.id, controller.signal);
      if (controller.signal.aborted) throw new Error("Memory disconnected before deletion.");
      if (latest.version !== target.version || latest.status !== target.status) {
        onDataChanged();
        throw new Error("The card changed. Review the latest version before deleting it.");
      }
      deleteCheck.current = null;
      await deleteMemoryCard(target.id, true);
      const focused = document.activeElement;
      if (focused === target.opener || focused === document.body) {
        (target.removeInactiveRow ? archiveToggle : searchInput).current?.focus();
      }
      if (selectedIdRef.current === target.id) void selectCard(null);
      setList((list) => {
        const remaining = list.cards.filter(({ id }) => id !== target.id);
        return remaining.length === list.cards.length
          ? list
          : { cards: remaining, total: list.total - 1 };
      });
      target.removeInactiveRow?.();
      setDeleteFeedback(`Deleted “${target.headline}” permanently.`);
      onDataChanged();
    } catch (error) {
      const reason = controller.signal.aborted
        ? "Memory disconnected before deletion."
        : error instanceof Error
          ? error.message
          : String(error);
      setDeleteFeedback(undefined);
      setDeleteError({
        id: target.id,
        message: `Could not delete “${target.headline}”: ${reason}`,
        inactiveRow: Boolean(target.removeInactiveRow),
      });
    } finally {
      deleteCheck.current = null;
      deleteInFlight.current = false;
      setDeleting(false);
    }
  }

  const exitEdit = (card: MemoryCardDetail) => {
    const needsRefresh = Boolean(staleNotice);
    resetDraftFromCard(card);
    setEditing(false);
    editingRef.current = false;
    if (needsRefresh) void loadDetail(card.id, true);
  };

  const handleSaveEdit = () => {
    if (!detail) return;
    const patch = { ...changes };
    if (draftCore !== detail.alwaysOnCore) patch.alwaysOnCore = draftCore;
    if (protectedTouched) patch.protected = draftProtected;
    if (!Object.keys(patch).length) {
      exitEdit(detail);
      return;
    }
    return patchCard(detail.id, { ...patch, expectedVersion: detail.version });
  };

  const handleToggleArchive = (card: MemoryCard) =>
    patchCard(
      card.id,
      card.status !== "active"
        ? "restore"
        : {
            status: "archived",
            expectedVersion: card.version,
          },
    );

  const handleCreate = async () => {
    if (!newContent.trim()) return;
    const seq = detailRequestSeqRef.current;
    setSaving(true);
    setEditError(null);
    try {
      const created = await createMemoryCard({
        track: newTrack,
        title: newTitle.trim(),
        content: newContent.trim(),
        scopeCondition: newScope.trim(),
        projectScope: newProject.trim() || null,
        alwaysOnCore: newCore,
        protected: true,
      });
      setCreating(false);
      setNewTitle("");
      setNewContent("");
      setNewScope("");
      setNewProject("");
      setNewCore(false);
      if (seq === detailRequestSeqRef.current) await selectCard(created.id);
      onDataChanged();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : "Could not create memory card.");
    } finally {
      setSaving(false);
    }
  };

  const filters: ReadonlyArray<{ id: FilterPreset; label: string }> = [
    { id: "all", label: "Active" },
    { id: "behavior", label: "Behavior" },
    { id: "fact", label: "Fact" },
    { id: "core", label: "Core" },
    { id: "protected", label: "Protected" },
    { id: "archived", label: "Archived" },
  ];

  const detailNotice = editError ?? staleNotice;
  const renderDetailPane = (card: MemoryCardDetail, date = cardDate(card)) => (
    <div className="mem-detail-pane mem-reveal" key={card.id}>
      <div className="mem-detail-head">
        <div className="mem-detail-badges">
          <span className="mem-pill">
            <Icon name={card.track === "fact" ? "diamond" : "sliders"} />
            {card.track === "fact" ? "Fact" : "Behavior"}
          </span>
          <span className="mem-pill mem-category">
            <Icon name="outline" />
            {humanCategoryLabel(card.category)}
          </span>
          <ProjectScope card={card} />
          {card.alwaysOnCore && (
            <span className="mem-pill">
              <StatusGlyph icon="pin" label="Core" />
            </span>
          )}
          {card.protected && (
            <span className="mem-pill">
              <StatusGlyph icon="lock" label="Protected" />
            </span>
          )}
          {card.status !== "active" && (
            <span className="mem-pill mem-pill-warn">
              <Icon name="archive" />
              {card.status}
            </span>
          )}
        </div>
        <div className="mem-detail-actions">
          {!editing ? (
            <PanelIconButton
              icon="pen"
              label="Edit"
              disabled={saving || deleting}
              onClick={() => {
                resetDraftFromCard(card);
                setEditing(true);
              }}
            />
          ) : (
            <>
              <PanelButton icon="close" onClick={() => exitEdit(card)} disabled={saving}>
                Cancel
              </PanelButton>
              <button
                type="button"
                className="btn-primary mem-btn-sm"
                disabled={saving || !draftContent.trim()}
                onClick={() => void handleSaveEdit()}
              >
                <Icon name="check" />
                {saving ? "Saving…" : "Save"}
              </button>
            </>
          )}
          <PanelIconButton
            icon={card.status !== "active" ? "undo" : "archive"}
            label={card.status !== "active" ? "Restore" : "Archive"}
            onClick={() => void handleToggleArchive(card)}
            disabled={saving || deleting}
          />
          {!editing && (
            <PanelIconButton
              icon="trash"
              label="Delete permanently"
              danger
              ariaDisabled={saving || deleting || refreshVersion === null}
              onClick={(event) => requestDelete(card, event.currentTarget)}
            />
          )}
        </div>
      </div>

      {card.supersededBy && (
        <p className="mem-footnote">
          Restore protects this card and keeps the replacement active. Undo a whole run in Sleep.
        </p>
      )}
      {deleteError?.id === card.id && !deleteError.inactiveRow && (
        <ErrorBanner message={deleteError.message} />
      )}
      {detailNotice && (
        <ErrorBanner
          message={detailNotice}
          actionLabel="Reload latest"
          onAction={() => void selectCard(card.id)}
        />
      )}

      {editing ? (
        <div className="mem-form">
          <label className="mem-field">
            <span className="mem-field-label">Title</span>
            <input
              type="text"
              className="mem-input"
              autoFocus
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              placeholder="Short human-readable summary"
            />
          </label>
          <div className="mem-form-row">
            <div className="mem-field">
              <label className="mem-field-label" htmlFor={`${fieldId}-edit-track`}>
                Track
              </label>
              <Select
                id={`${fieldId}-edit-track`}
                value={draftTrack}
                options={[
                  { value: "behavior" as const, label: "Behavior" },
                  { value: "fact" as const, label: "Fact" },
                ]}
                onChange={setDraftTrack}
              />
            </div>
            <div className="mem-field">
              <label className="mem-field-label" htmlFor={`${fieldId}-edit-category`}>
                Category
              </label>
              <Select
                id={`${fieldId}-edit-category`}
                value={draftCategory}
                options={[
                  ...memoryCategories.map((category) => ({
                    value: category,
                    label: humanCategoryLabel(category),
                  })),
                  ...(!memoryCategories.includes(draftCategory)
                    ? [{ value: draftCategory, label: humanCategoryLabel(draftCategory) }]
                    : []),
                ]}
                onChange={setDraftCategory}
              />
            </div>
          </div>
          <label className="mem-field">
            <span className="mem-field-label">Memory content</span>
            <textarea
              className="mem-textarea"
              rows={5}
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
            />
          </label>
          <label className="mem-field">
            <span className="mem-field-label">Applicability boundary</span>
            <textarea
              className="mem-textarea"
              rows={2}
              value={draftScope}
              onChange={(e) => setDraftScope(e.target.value)}
              placeholder="When should this apply or be skipped?"
            />
          </label>
          <ProjectField value={draftProject} onChange={setDraftProject} />
          <div className="mem-check-group">
            <label className="mem-check">
              <input
                type="checkbox"
                checked={draftCore}
                onChange={(e) => setDraftCore(e.target.checked)}
              />
              <span>Always-on Core</span>
            </label>
            <label className="mem-check">
              <input
                type="checkbox"
                checked={effectiveDraftProtected}
                onChange={(e) => {
                  setProtectedTouched(true);
                  setDraftProtected(e.target.checked);
                }}
              />
              <span>Protected (shield from automatic consolidation overwrites)</span>
            </label>
          </div>
        </div>
      ) : (
        <div className="mem-detail-body">
          {card.title && <h4 className="mem-detail-title">{card.title}</h4>}
          <p className="mem-detail-content">{card.content}</p>
          {card.scopeCondition && (
            <div className="mem-detail-block">
              <span className="mem-field-label">Applicability</span>
              <p className="mem-detail-scope">{card.scopeCondition}</p>
            </div>
          )}
          <div className="mem-detail-facts tnum">
            <span>Version {card.version}</span>
            <span>
              {date.label} {date.text}
            </span>
            <span>{card.hasActiveEmbedding ? "Vector indexed" : "Text indexed"}</span>
          </div>

          <div className="mem-detail-block">
            <button
              type="button"
              className="btn-quiet mem-disclosure"
              aria-expanded={showPromptPreview}
              onClick={() => setShowPromptPreview((v) => !v)}
            >
              <Icon name="chevron" />
              <span>Model prompt preview ({card.promptPreview.length} chars)</span>
            </button>
            {showPromptPreview && <PromptPreview text={card.promptPreview} />}
          </div>

          <div className="mem-detail-block">
            <span className="mem-field-label">
              Provenance lineage ({card.lineage.length}{" "}
              {card.lineage.length === 1 ? "source" : "sources"})
            </span>
            {card.lineage.length === 0 ? (
              <p className="mem-muted">No recorded source lineage for this card.</p>
            ) : (
              <ul className="mem-lineage-list">
                {card.lineage.map((edge) => (
                  <li key={`${edge.sourceId}:${edge.relation}`} className="mem-lineage-row">
                    <span className="mem-lineage-src tnum">{edge.sourceId}</span>
                    {edge.sharedWithIds.length > 0 && (
                      <span className="mem-lineage-shared">
                        <span className="mem-muted">Shared with</span>
                        {edge.sharedWithIds.slice(0, 4).map((peerId) => (
                          <button
                            key={peerId}
                            type="button"
                            className="btn-quiet mem-lineage-link"
                            onClick={() => void selectCard(peerId)}
                          >
                            {peerId}
                          </button>
                        ))}
                        {edge.sharedWithIds.length > 4 && (
                          <span className="mem-muted">+{edge.sharedWithIds.length - 4} more</span>
                        )}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );

  const selectedInVisibleList = selectedId !== null && cards.some((card) => card.id === selectedId);
  const selectedDetail =
    detail && detail.id === selectedId ? (
      renderDetailPane(detail)
    ) : !detailLoading && editError ? (
      <ErrorBanner message={editError} />
    ) : (
      <BrowserNote role="status">Loading details…</BrowserNote>
    );

  return (
    <div className="mem-tab-cards mem-reveal">
      <div className="mem-cards-toolbar">
        <div className="mem-search-box">
          <Icon name="search" className="mem-search-icon" />
          <input
            type="search"
            ref={searchInput}
            className="ui-input-bare"
            aria-label="Search memories"
            placeholder="Search…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setOffset(0);
            }}
          />
          <span className="mem-count-label tnum">{total.toLocaleString()}</span>
        </div>
        <Select
          variant="inline"
          className="mem-card-filter"
          ariaLabel="Filter memory cards"
          value={filter}
          options={filters.map((item) => ({ value: item.id, label: item.label }))}
          onChange={(next) => {
            setFilter(next);
            setOffset(0);
          }}
        />
        <button
          type="button"
          className="panel-btn mem-new-btn"
          aria-label="New card"
          title="New card"
          disabled={deleting}
          aria-pressed={creating}
          onClick={() => {
            setCreating((v) => !v);
            void selectCard(null);
          }}
        >
          <Icon name="plus" />
          <span>New</span>
        </button>
        <ArchiveActions
          toggleRef={archiveToggle}
          open={archiveOpen}
          onToggle={() => setArchiveOpen(!archiveOpen)}
        />
      </div>
      {deleteTarget && (
        <ConfirmDialog
          title="Delete memory card permanently?"
          body={`“${deleteTarget.headline}” will be removed from the Global Memory Library for all sessions. This deletes the card, not its source messages or other cards, and cannot be undone.`}
          confirmLabel="Delete permanently"
          danger
          disabledReason={deleteBlocked}
          onConfirm={() => void confirmDelete(deleteTarget)}
          onClose={() => setDeleteTarget(null)}
        />
      )}
      {deleteFeedback && <BrowserNote role="status">{deleteFeedback}</BrowserNote>}
      {archiveOpen && (
        <ArchiveDrawer
          onRestored={onDataChanged}
          refreshVersion={refreshVersion}
          mutationPending={saving || deleting}
          onRequestDelete={requestDelete}
          deleteError={deleteError?.inactiveRow ? deleteError : undefined}
        />
      )}

      {creating && (
        <div className="mem-surface">
          <div className="mem-form-row">
            <div className="mem-field">
              <label className="mem-field-label" htmlFor={`${fieldId}-new-track`}>
                Track
              </label>
              <Select
                id={`${fieldId}-new-track`}
                value={newTrack}
                options={[
                  { value: "behavior" as const, label: "Behavior" },
                  { value: "fact" as const, label: "Fact" },
                ]}
                onChange={setNewTrack}
              />
            </div>
            <label className="mem-field">
              <span className="mem-field-label">Title (optional)</span>
              <input
                type="text"
                className="mem-input"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Short summary"
              />
            </label>
          </div>
          <label className="mem-field">
            <span className="mem-field-label">Content</span>
            <textarea
              className="mem-textarea"
              rows={3}
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              placeholder="Write the rule, preference, or durable fact…"
            />
          </label>
          <label className="mem-field">
            <span className="mem-field-label">Applicability boundary (optional)</span>
            <input
              type="text"
              className="mem-input"
              value={newScope}
              onChange={(e) => setNewScope(e.target.value)}
              placeholder="When does this apply?"
            />
          </label>
          <ProjectField value={newProject} onChange={setNewProject} />
          {editError && <ErrorBanner message={editError} />}
          <div className="mem-create-footer">
            <label className="mem-check">
              <input
                type="checkbox"
                checked={newCore}
                onChange={(e) => setNewCore(e.target.checked)}
              />
              <span>Pin to Always-on Core</span>
            </label>
            <div className="mem-detail-actions">
              <PanelButton icon="close" onClick={() => setCreating(false)} disabled={saving}>
                Cancel
              </PanelButton>
              <button
                type="button"
                className="btn-primary mem-btn-sm"
                disabled={saving || !newContent.trim()}
                onClick={() => void handleCreate()}
              >
                <Icon name="plus" />
                {saving ? "Creating…" : "Create"}
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <ErrorBanner message={error} actionLabel="Retry" onAction={() => void loadList()} />
      )}

      <div className={`mem-cards-split${selectedId ? " has-selection" : ""}`}>
        <div className="mem-cards-list">
          {selectedId !== null && !selectedInVisibleList && (
            <div className="mem-card-inline-detail mem-card-detached-detail mem-surface">
              <div className="mem-detail-head">
                <span className="mem-muted">Viewing linked card</span>
                <PanelIconButton icon="close" label="Close" onClick={() => void selectCard(null)} />
              </div>
              {selectedDetail}
            </div>
          )}
          {loading && cards.length === 0 ? (
            <BrowserNote role="status">Loading memories…</BrowserNote>
          ) : cards.length === 0 ? (
            <BrowserNote>
              {query || filter !== "all"
                ? "No matches. Try another search or filter."
                : "No memories yet. Add a card or import your memories."}
            </BrowserNote>
          ) : (
            cards.map((card) => {
              const isSelected = selectedId === card.id;
              const headline = cardHeadline(card);
              const archiveLabel = card.status !== "active" ? "Restore" : "Archive";
              const date = cardDate(card);
              return (
                <div
                  key={card.id}
                  ref={actionError?.id === card.id ? actionErrorRow : null}
                  className={`mem-card-wrap mem-surface${isSelected ? " selected" : ""}`}
                >
                  <button
                    type="button"
                    ref={isSelected ? selectedRow : null}
                    className="mem-card-row"
                    aria-label={isSelected ? headline : undefined}
                    aria-expanded={isSelected}
                    onClick={() => void selectCard(isSelected ? null : card.id)}
                  >
                    <span className="mem-card-head">
                      <span className="mem-card-title">{headline}</span>
                      <Icon name="chevron" className="mem-caret" />
                    </span>
                    {card.title.trim() && <span className="mem-card-snippet">{card.content}</span>}
                    <span className="mem-card-row-meta">
                      <span className="mem-card-track-label">
                        {card.track === "fact" ? "Fact" : "Behavior"}
                      </span>
                      {card.projectScope && <ProjectScope card={card} />}
                      {card.alwaysOnCore && (
                        <span className="mem-meta-tag">
                          <StatusGlyph icon="pin" label="Core" />
                        </span>
                      )}
                      {card.protected && (
                        <span className="mem-meta-tag">
                          <StatusGlyph icon="lock" label="Protected" />
                        </span>
                      )}
                      {card.status === "archived" && <span className="mem-meta-tag">Archived</span>}
                      {card.lineageCount > 0 && (
                        <span className="mem-card-meta-text tnum">
                          {card.lineageCount} {card.lineageCount === 1 ? "source" : "sources"}
                        </span>
                      )}
                      <span className="mem-card-date tnum" title={date.label}>
                        {date.text}
                      </span>
                    </span>
                  </button>
                  {!isSelected && (
                    <div className="mem-card-actions">
                      <button
                        type="button"
                        className="btn-inline icon-btn"
                        aria-label="Edit card"
                        aria-description={headline}
                        title={`Edit ${headline}`}
                        disabled={saving || deleting || editing || creating}
                        onClick={() => void selectCard(card.id, true)}
                      >
                        <Icon name="pen" />
                      </button>
                      <button
                        type="button"
                        className="btn-inline icon-btn"
                        aria-label="Core card"
                        aria-description={headline}
                        aria-pressed={card.alwaysOnCore}
                        title={
                          card.alwaysOnCore ? "Remove from Always-on Core" : "Pin to Always-on Core"
                        }
                        disabled={saving || deleting || editing || creating}
                        onClick={() =>
                          void patchCard(card.id, {
                            alwaysOnCore: !card.alwaysOnCore,
                            expectedVersion: card.version,
                          })
                        }
                      >
                        <Icon name="pin" />
                      </button>
                      <button
                        type="button"
                        className="btn-inline icon-btn"
                        aria-label="Protect card"
                        aria-description={headline}
                        aria-pressed={card.protected}
                        title={card.protected ? "Unprotect card" : "Protect card"}
                        disabled={saving || deleting || editing || creating}
                        onClick={() =>
                          void patchCard(card.id, {
                            protected: !card.protected,
                            expectedVersion: card.version,
                          })
                        }
                      >
                        <Icon name="lock" />
                      </button>
                      <button
                        type="button"
                        className="btn-inline icon-btn"
                        aria-label={`${archiveLabel} card`}
                        aria-description={headline}
                        title={`${archiveLabel} ${headline}`}
                        disabled={saving || deleting || editing || creating}
                        onClick={() => void handleToggleArchive(card)}
                      >
                        <Icon name={card.status !== "active" ? "undo" : "archive"} />
                      </button>
                    </div>
                  )}
                  {actionError?.id === card.id && (
                    <ErrorBanner
                      message={actionError.message}
                      actionLabel="Reload list"
                      onAction={() => {
                        setActionError(null);
                        onDataChanged();
                      }}
                    />
                  )}
                  {/* Inline expansion for docked/mobile widths */}
                  {isSelected && <div className="mem-card-inline-detail">{selectedDetail}</div>}
                </div>
              );
            })
          )}

          {total > pageSize && (
            <div className="mem-pager">
              <PanelIconButton
                icon="chevronLeft"
                label="Previous"
                disabled={offset === 0 || loading || deleting}
                onClick={() => setOffset((o) => Math.max(0, o - pageSize))}
              />
              <span className="mem-muted tnum">
                {offset + 1}–{Math.min(total, offset + cards.length)} of {total.toLocaleString()}
              </span>
              <PanelIconButton
                icon="chevron"
                label="Next"
                disabled={offset + pageSize >= total || loading || deleting}
                onClick={() => setOffset((o) => o + pageSize)}
              />
            </div>
          )}
        </div>

        {selectedId && (
          <div className="mem-cards-inspector mem-surface">
            {!selectedInVisibleList && (
              <PanelIconButton icon="close" label="Close" onClick={() => void selectCard(null)} />
            )}
            {selectedDetail}
          </div>
        )}
      </div>
    </div>
  );
}
