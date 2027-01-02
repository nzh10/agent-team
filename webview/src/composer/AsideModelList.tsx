import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  ASIDE_GUEST_LIMIT,
  asidePrimaryModelId,
  countAsideOtherAdvisors,
  isAsideModelCapped,
  isContextClearedMessage,
  isForkableAnchorReply,
  resolveAsidePersona,
  type AgentInfo,
  type AgentPreset,
  type AsideAdvisorLastReply,
  type AsideAdvisorSpec,
  type Message,
  type ModelOption,
  type Workspace,
} from "../domain/client";
import {
  useConnectionStatus,
  usePriorAsideHints,
  useServerClient,
  useServerSelector,
} from "../state/serverContext";
import { exitPopup, useExitMotion } from "../ui/useExitMotion";
import { Icon } from "../ui/Icon";
import { isSelectionOverlayActive, isSelectionOverlayTarget } from "../ui/selectionOverlay";
import { formatMessageTime } from "../ui/format";
import { recordTelemetry } from "../ui/telemetry";
import { Avatar } from "../workspace/avatar";
import { EffortSelect, selectableLevels } from "../workspace/EffortSelect";
import { logicalModelKey, sameLogicalModel, shortModel, usableModels } from "../workspace/models";
import type { AsideScope, DraftAsidePick } from "./draftStore";

interface ModelRowEntry {
  model: ModelOption;
  parentAgent?: AgentInfo;
  mappedPreset?: AgentPreset;
  priorHint?: AsideAdvisorLastReply;
  isParentModel: boolean;
  missingFromCatalog?: boolean;
}

export function AsideModelList({
  scope,
  parentWorkspace,
  activeAside,
  anchorMessage,
  onToggleDraftPick,
  onUpdateDraftPick,
  onSelectAsideAgent,
  onInvitingChange,
  projectSealed = false,
  onClose,
}: {
  scope: AsideScope;
  parentWorkspace: Workspace;
  activeAside?: Workspace;
  anchorMessage?: Message;
  onToggleDraftPick: (pick: DraftAsidePick) => void;
  onUpdateDraftPick: (model: string, patch: Partial<DraftAsidePick>) => void;
  onSelectAsideAgent?: (agentId: string | null) => void;
  onInvitingChange?: (inviting: boolean) => void;
  projectSealed?: boolean;
  onClose: (reason?: "escape" | "outside") => void;
}) {
  const client = useServerClient();
  const { connected } = useConnectionStatus();
  const presets = useServerSelector((s) => s.presets);
  const models = useServerSelector((s) => s.models);
  const codexAuth = useServerSelector((s) => s.codexAuth);
  const excludeAsideId = scope.kind === "live" ? scope.asideId : undefined;
  const priorHintsByModel = usePriorAsideHints(parentWorkspace.id, excludeAsideId);

  const popupRef = useRef<HTMLDivElement>(null);
  useExitMotion(popupRef, exitPopup);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showFade, setShowFade] = useState(false);
  // Live aside invites are staged locally and only sent from the confirm
  // footer, so a click on a row (or Escape/outside) can change nothing.
  const [stagedLivePicks, setStagedLivePicks] = useState<DraftAsidePick[]>([]);
  const [inviting, setInviting] = useState(false);
  const mountedRef = useRef(true);
  const activeAsideIdRef = useRef<string | undefined>(undefined);
  activeAsideIdRef.current = activeAside?.id;

  const anchorMessageId =
    scope.kind === "draft" ? scope.anchorMessageId : activeAside?.aside?.anchorMessageId;
  const resolvedAnchorMessage =
    anchorMessage ??
    (anchorMessageId ? parentWorkspace.messages.find((m) => m.id === anchorMessageId) : undefined);
  const anchorAgentId =
    (resolvedAnchorMessage?.kind === "agent"
      ? resolvedAnchorMessage.agentId
      : activeAside?.aside?.anchor.agentId) ?? undefined;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Keep the add toggle locked while a confirmed batch is in flight;
  // unmounting the picker must release the lock even though the batch runs on.
  useEffect(() => {
    onInvitingChange?.(inviting);
    return () => onInvitingChange?.(false);
  }, [inviting, onInvitingChange]);

  useEffect(() => {
    setStagedLivePicks([]);
  }, [activeAside?.id]);

  // A staged model that joins the aside from another source (e.g. a second
  // tab) is already live: drop it so it is not invited or counted twice.
  useEffect(() => {
    if (inviting) return;
    const joinedModels = new Set((activeAside?.agents ?? []).map((a) => logicalModelKey(a.model)));
    if (joinedModels.size === 0) return;
    setStagedLivePicks((prev) => {
      const next = prev.filter((p) => !joinedModels.has(logicalModelKey(p.model)));
      return next.length === prev.length ? prev : next;
    });
  }, [activeAside?.agents, inviting]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (inviting) return;
      if (isSelectionOverlayTarget(e.target)) return;
      const target = e.target as Element | null;
      if (popupRef.current?.contains(target)) return;
      if (target?.closest(".aside-scope-add")) return;
      onClose("outside");
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isSelectionOverlayActive()) return;
      e.preventDefault();
      e.stopPropagation();
      // Mid-batch the picker stays open (Escape must not exit the aside scope)
      // so staged failure/retry state survives until the invite settles.
      if (inviting) return;
      onClose("escape");
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose, inviting]);

  const { presetRows, otherRows } = useMemo(() => {
    const usable = usableModels(models, codexAuth);
    const parentAgentByModel = new Map<string, AgentInfo>();
    const parentNamesByModel = new Map<string, Set<string>>();
    for (const a of parentWorkspace.agents) {
      if (!a.model) continue;
      // The anchored reply's author owns its model row when several parent
      // agents share that model, so their fork toggle attaches to the author.
      const modelKey = logicalModelKey(a.model);
      if (!parentAgentByModel.has(modelKey) || a.id === anchorAgentId) {
        parentAgentByModel.set(modelKey, a);
      }
      const key = a.name.trim().toLowerCase();
      if (key) {
        const set = parentNamesByModel.get(key) ?? new Set<string>();
        set.add(modelKey);
        parentNamesByModel.set(key, set);
      }
    }
    const catalog: ModelOption[] =
      usable.length > 0
        ? usable
        : presets
            .filter((p): p is AgentPreset & { model: string } => Boolean(p.model))
            .map((p) => ({
              id: p.model,
              label: shortModel(p.model),
              backend: "pi" as const,
              ...(p.effort ? { defaultEffort: p.effort } : {}),
            }));

    const modelById = new Map(catalog.map((m) => [m.id, m]));
    // One row per logical model; retain a concrete catalog ID for the request.
    const byKey = new Map<string, ModelOption>();
    for (const opt of catalog) {
      const key = logicalModelKey(opt.id);
      if (!byKey.has(key) || priorHintsByModel[key]?.model === opt.id) byKey.set(key, opt);
    }
    const seenModels = new Set<string>();
    const mapped: ModelRowEntry[] = [];

    for (const p of presets) {
      if (!p.model) continue;
      const key = logicalModelKey(p.model);
      if (seenModels.has(key)) continue;
      const parentAgent = parentAgentByModel.get(key);
      const opt = modelById.get(parentAgent?.model ?? p.model) ?? byKey.get(key);
      if (!opt) continue;
      const nameKey = p.name.trim().toLowerCase();
      const nameClaimedElsewhere =
        !parentAgent &&
        !!nameKey &&
        (parentNamesByModel.get(nameKey)?.size ?? 0) > 0 &&
        !parentNamesByModel.get(nameKey)?.has(key);
      if (nameClaimedElsewhere) continue;
      seenModels.add(key);
      mapped.push({
        model: opt,
        parentAgent,
        mappedPreset: p,
        priorHint: priorHintsByModel[key],
        isParentModel: Boolean(parentAgent),
      });
    }

    for (const [modelId, parentAgent] of parentAgentByModel) {
      if (seenModels.has(modelId)) continue;
      const opt = modelById.get(parentAgent.model) ?? byKey.get(modelId);
      if (!opt) continue;
      seenModels.add(modelId);
      mapped.push({
        model: opt,
        parentAgent,
        priorHint: priorHintsByModel[modelId],
        isParentModel: true,
      });
    }

    // Keep selected rows and their author identity when the model leaves the catalog.
    const activePicks = scope.kind === "draft" ? scope.picks : stagedLivePicks;
    for (const pick of activePicks) {
      const key = logicalModelKey(pick.model);
      if (seenModels.has(key) || byKey.has(key)) continue;
      seenModels.add(key);
      const parentAgent = parentAgentByModel.get(key);
      mapped.push({
        model: { id: pick.model, label: shortModel(pick.model), backend: "pi" as const },
        parentAgent,
        isParentModel: Boolean(parentAgent),
        missingFromCatalog: true,
      });
    }

    const unmappedPrior: ModelRowEntry[] = [];
    const unmappedRest: ModelRowEntry[] = [];
    for (const [key, opt] of byKey) {
      if (seenModels.has(key)) continue;
      const hint = priorHintsByModel[key];
      const entry: ModelRowEntry = { model: opt, priorHint: hint, isParentModel: false };
      if (hint) unmappedPrior.push(entry);
      else unmappedRest.push(entry);
    }
    unmappedPrior.sort((a, b) => (b.priorHint?.timestamp ?? 0) - (a.priorHint?.timestamp ?? 0));

    return {
      presetRows: mapped,
      otherRows: [...unmappedPrior, ...unmappedRest],
    };
  }, [
    models,
    codexAuth,
    presets,
    parentWorkspace.agents,
    priorHintsByModel,
    anchorAgentId,
    scope,
    stagedLivePicks,
  ]);

  const allRowsCount = presetRows.length + otherRows.length;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateFade = () => {
      setShowFade(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
    };
    updateFade();
    el.addEventListener("scroll", updateFade, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(updateFade);
      ro.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", updateFade);
      ro?.disconnect();
    };
  }, [allRowsCount]);

  const { usedNames, currentModels } = useMemo(() => {
    const set = new Set<string>();
    const modelsList: string[] = [];
    if (scope.kind === "draft") {
      for (const p of scope.picks) {
        set.add(p.name.trim().toLowerCase());
        modelsList.push(p.model);
      }
    } else if (activeAside) {
      const joinedModels = new Set(activeAside.agents.map((a) => logicalModelKey(a.model)));
      for (const a of activeAside.agents) {
        set.add(a.name.trim().toLowerCase());
        const presetName = activeAside.aside?.advisors[a.id]?.presetName;
        if (presetName) set.add(presetName.trim().toLowerCase());
        modelsList.push(a.model);
      }
      // Staged picks claim their advisor slot; models already joined
      // are counted via activeAside.agents, never twice.
      for (const p of stagedLivePicks) {
        if (joinedModels.has(logicalModelKey(p.model))) continue;
        set.add(p.name.trim().toLowerCase());
        modelsList.push(p.model);
      }
    }
    return { usedNames: set, currentModels: modelsList };
  }, [scope, activeAside, stagedLivePicks]);

  const primaryModelId = asidePrimaryModelId(parentWorkspace.agents, anchorAgentId);
  const { otherCount } = countAsideOtherAdvisors(currentModels, primaryModelId);
  const advisorLimitReached = otherCount >= ASIDE_GUEST_LIMIT;

  // Persona + default effort resolution shared by draft picks and invites.
  const buildPick = (entry: ModelRowEntry): DraftAsidePick | undefined => {
    const resolution = resolveAsidePersona({
      modelId: entry.model.id,
      effortLevels: entry.model.effortLevels,
      parentAgents: parentWorkspace.agents,
      preferredParentAgentId: anchorAgentId ?? undefined,
      presets,
      usedNames,
      priorHint: entry.priorHint,
      currentModels,
    });
    if (resolution.kind === "exhausted") return undefined;
    const levels = selectableLevels(entry.model.effortLevels) ? entry.model.effortLevels : [];
    const defaultEff =
      resolution.persona.defaultEffort ??
      entry.mappedPreset?.effort ??
      entry.model.effort ??
      entry.model.defaultEffort;
    const effort = defaultEff && levels.includes(defaultEff) ? defaultEff : undefined;
    return {
      model: entry.model.id,
      name: resolution.persona.name,
      avatar: resolution.persona.avatar,
      color: resolution.persona.color,
      ...(effort ? { effort } : {}),
      carryForward: true,
    };
  };

  const updateActivePick = (model: string, patch: Partial<DraftAsidePick>): void => {
    if (scope.kind === "draft") {
      onUpdateDraftPick(model, patch);
    } else {
      setStagedLivePicks((prev) =>
        prev.map((p) => (sameLogicalModel(p.model, model) ? { ...p, ...patch } : p)),
      );
    }
  };

  const handleRowClick = (entry: ModelRowEntry) => {
    const { model } = entry;
    if (inviting) return;
    if (scope.kind === "draft") {
      const existing = scope.picks.find((p) => sameLogicalModel(p.model, model.id));
      if (existing) {
        onToggleDraftPick(existing);
        return;
      }
      const pick = buildPick(entry);
      if (pick) onToggleDraftPick(pick);
      return;
    }

    if (!activeAside) return;
    if (activeAside.agents.some((a) => sameLogicalModel(a.model, model.id))) return;

    // Live rows only stage locally; nothing is invited until the confirm
    // footer is clicked (invited advisors cannot be removed from an aside).
    const staged = stagedLivePicks.find((p) => sameLogicalModel(p.model, model.id));
    if (staged) {
      setStagedLivePicks((prev) => prev.filter((p) => !sameLogicalModel(p.model, model.id)));
      return;
    }
    const pick = buildPick(entry);
    if (pick) setStagedLivePicks((prev) => [...prev, pick]);
  };

  const handleConfirmStaged = async (): Promise<void> => {
    if (!activeAside || inviting || stagedLivePicks.length === 0) return;
    const targetAsideId = activeAside.id;
    const batch = [...stagedLivePicks];
    setInviting(true);
    const succeeded = new Set<string>();
    let lastNewAgentId: string | undefined;
    try {
      for (const pick of batch) {
        const spec: AsideAdvisorSpec = {
          name: pick.name,
          model: pick.model,
          avatar: pick.avatar,
          color: pick.color,
          ...(pick.effort ? { effort: pick.effort } : {}),
          ...(pick.contextMode ? { contextMode: pick.contextMode } : {}),
          carryForward: pick.contextMode === "fork" ? false : pick.carryForward,
        };
        const res = await client.inviteAsideAdvisor(targetAsideId, spec);
        // A confirmed batch runs to completion even if the picker unmounts;
        // only React state updates are guarded by mountedRef.
        if (!res.ok) {
          client.showError(res.error ?? "Failed to invite advisor.");
          continue;
        }
        succeeded.add(logicalModelKey(pick.model));
        if (res.newAgentId) lastNewAgentId = res.newAgentId;
      }
    } finally {
      if (mountedRef.current) setInviting(false);
    }
    if (succeeded.size > 0) {
      if (mountedRef.current) {
        setStagedLivePicks((prev) => prev.filter((p) => !succeeded.has(logicalModelKey(p.model))));
      }
      if (mountedRef.current && activeAsideIdRef.current === targetAsideId && lastNewAgentId) {
        onSelectAsideAgent?.(lastNewAgentId);
      }
    }
  };

  const handleCancelStaged = (): void => {
    if (inviting) return;
    setStagedLivePicks([]);
  };

  const renderRow = (entry: ModelRowEntry) => {
    const { model, parentAgent, mappedPreset, priorHint, isParentModel } = entry;
    const modelShort = shortModel(model.id);
    const activePick = (scope.kind === "draft" ? scope.picks : stagedLivePicks).find((p) =>
      sameLogicalModel(p.model, model.id),
    );
    const joinedAgent =
      scope.kind === "live" && activeAside
        ? activeAside.agents.find((a) => sameLogicalModel(a.model, model.id))
        : undefined;
    const isSelected = Boolean(activePick || joinedAgent);
    const isAdvisorCapped =
      !isSelected && isAsideModelCapped({ modelId: model.id, currentModels, primaryModelId });
    const isDisabled = Boolean(joinedAgent) || inviting || isAdvisorCapped;
    const anchorIdx = resolvedAnchorMessage
      ? parentWorkspace.messages.findIndex((m) => m.id === resolvedAnchorMessage.id)
      : -1;
    const clearedAfterAnchor =
      anchorIdx >= 0 &&
      Boolean(anchorAgentId) &&
      parentWorkspace.messages
        .slice(anchorIdx + 1)
        .some((m) => m.agentId === anchorAgentId && isContextClearedMessage(m));
    const isAnchorAuthor =
      entry.parentAgent?.id === anchorAgentId && entry.parentAgent?.backend === "pi";
    const forkUnavailableReason = !isAnchorAuthor
      ? "Fork is no longer available for this message"
      : entry.missingFromCatalog
        ? "The author's model is unavailable"
        : parentWorkspace.archivedAt
          ? "Fork requires an active parent workspace"
          : clearedAfterAnchor
            ? "The author's context was cleared after this reply"
            : !resolvedAnchorMessage || !isForkableAnchorReply(resolvedAnchorMessage)
              ? "Fork requires a completed, uninterrupted reply"
              : undefined;
    const canFork = !forkUnavailableReason;
    const isFork = activePick?.contextMode === "fork";
    // A fork picked while it was available must stay visible (never silently
    // downgraded to fresh) if the thread moves on before Send/Add.
    const isForkStale = isFork && !canFork;
    const unavailableLabel = isForkStale
      ? `${forkUnavailableReason} — click to switch to fresh`
      : forkUnavailableReason;
    const joinedFork =
      Boolean(joinedAgent) && activeAside?.aside?.advisors[joinedAgent!.id]?.contextMode === "fork";

    const personaName =
      activePick?.name ?? joinedAgent?.name ?? parentAgent?.name ?? mappedPreset?.name;
    const personaAvatar =
      activePick?.avatar ?? joinedAgent?.avatar ?? parentAgent?.avatar ?? mappedPreset?.avatar;
    const personaColor =
      activePick?.color ??
      joinedAgent?.color ??
      parentAgent?.color ??
      mappedPreset?.color ??
      "#8AB4F8";

    const levels = selectableLevels(model.effortLevels) ? model.effortLevels : [];
    const fallbackEffort = mappedPreset?.effort ?? model.effort ?? model.defaultEffort ?? "";
    const activeEffort = activePick?.effort ?? fallbackEffort;
    const showContinue =
      Boolean(activePick) && Boolean(priorHint) && Boolean(activePick?.carryForward) && !isFork;

    const toggleContextMode = (e: ReactMouseEvent): void => {
      e.stopPropagation();
      if (inviting || !activePick) return;
      updateActivePick(model.id, { contextMode: isFork ? "fresh" : "fork" });
    };

    return (
      <div
        key={logicalModelKey(model.id)}
        className={`aside-model-row${isSelected ? " selected" : ""}${joinedAgent ? " joined" : ""}${isAdvisorCapped ? " advisor-capped" : ""}`}
      >
        <div className="aside-model-row-top">
          <div
            className="aside-model-main"
            title={isAdvisorCapped ? `Guest limit reached (${ASIDE_GUEST_LIMIT} max)` : undefined}
            onClick={(e) => {
              if (!isDisabled && !(e.target as Element).closest(".aside-model-ctx-toggle"))
                handleRowClick(entry);
            }}
          >
            <button
              type="button"
              className="aside-model-btn"
              aria-pressed={isSelected}
              disabled={isDisabled}
            >
              {personaAvatar && personaName ? (
                <Avatar
                  avatar={personaAvatar}
                  color={personaColor}
                  name={personaName}
                  size={20}
                  inline
                />
              ) : (
                <span className="aside-model-empty-circle" aria-hidden="true" />
              )}
              <span className="clip aside-model-name">{modelShort}</span>
              {personaName && <span className="clip aside-model-persona">{personaName}</span>}
              {!isSelected && isParentModel && (
                <span className="aside-model-fresh-tag">(fresh)</span>
              )}
              {joinedFork && (
                <span className="aside-model-fresh-tag aside-model-fork-tag">(fork)</span>
              )}
            </button>
            {Boolean(activePick) && !joinedAgent && (isAnchorAuthor || isFork) && (
              <button
                type="button"
                className={`aside-model-ctx-toggle${isFork ? " is-fork" : ""}${isForkStale ? " is-fork-stale" : ""}`}
                disabled={inviting || (!canFork && !isFork)}
                aria-pressed={isFork}
                aria-label={
                  unavailableLabel ??
                  (isFork
                    ? "Fork context active. Switch to fresh context"
                    : "Fresh context. Switch to fork context")
                }
                title={
                  unavailableLabel ??
                  (isFork
                    ? "Forked from the anchored reply — switch to fresh context"
                    : "Fresh context — switch to fork from the anchored reply")
                }
                onClick={toggleContextMode}
              >
                <span className="aside-model-ctx-label">{isFork ? "fork" : "fresh"}</span>
                <span className="aside-model-ctx-caret" aria-hidden="true">
                  <Icon name="chevron" />
                </span>
              </button>
            )}
          </div>
          {isSelected && (
            <div className="aside-model-right">
              {levels.length > 0 && (activePick || joinedAgent) && (
                <span
                  className="aside-model-effort-wrap"
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <EffortSelect
                    variant="ghost"
                    className="aside-model-effort"
                    levels={levels}
                    fallback={model.defaultEffort ?? model.effort}
                    value={activePick ? activeEffort : (joinedAgent!.effort ?? "")}
                    disabled={
                      inviting ||
                      (activePick
                        ? undefined
                        : projectSealed || activeAside?.archivedAt != null || !connected)
                    }
                    label={`Reasoning effort for ${modelShort}`}
                    onChange={(effort) => {
                      if (activePick) {
                        recordTelemetry("aside.effort_override");
                        updateActivePick(model.id, { effort: effort || undefined });
                      } else if (effort) {
                        client.setEffort(activeAside!.id, joinedAgent!.id, effort);
                      }
                    }}
                  />
                </span>
              )}
              <span className="aside-model-check" aria-hidden="true">
                <Icon name="check" />
              </span>
            </div>
          )}
        </div>
        {showContinue && priorHint && (
          <div className="aside-model-sub">
            <span className="aside-model-continues">
              ↳ continues {formatMessageTime(priorHint.timestamp)}
            </span>
            <button
              type="button"
              className="aside-model-carry-dismiss"
              disabled={inviting}
              aria-label="Start fresh instead of continuing"
              title="Start fresh instead of continuing"
              onClick={(e) => {
                e.stopPropagation();
                if (inviting || !activePick) return;
                updateActivePick(model.id, { carryForward: false });
              }}
            >
              <Icon name="close" />
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={popupRef}
      className="mention-popup aside-model-popup"
      role="region"
      aria-label="Select aside models"
    >
      <div className="aside-model-scroll-wrap">
        <div ref={scrollRef} className="aside-model-scroll">
          {allRowsCount === 0 ? (
            <div className="aside-model-empty">No models available</div>
          ) : (
            <>
              {presetRows.map(renderRow)}
              {presetRows.length > 0 && otherRows.length > 0 && (
                <div className="aside-model-sep" role="separator" />
              )}
              {otherRows.map(renderRow)}
            </>
          )}
        </div>
        {showFade && <div className="aside-model-fade" aria-hidden="true" />}
      </div>
      {advisorLimitReached && (
        <div className="aside-model-limit" role="status">
          Guest limit reached
        </div>
      )}
      {scope.kind === "live" && stagedLivePicks.length > 0 && (
        <div className="aside-model-confirm">
          <span
            className="aside-model-confirm-note"
            title="Invited advisors cannot be removed from this aside."
          >
            Can&apos;t be removed once added
          </span>
          <div className="aside-model-confirm-actions">
            <button
              type="button"
              className="btn-inline aside-model-confirm-cancel"
              disabled={inviting}
              onClick={handleCancelStaged}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-inline aside-model-confirm-add"
              aria-busy={inviting || undefined}
              aria-live="polite"
              disabled={inviting || !connected || projectSealed}
              onClick={() => void handleConfirmStaged()}
            >
              {inviting
                ? "Adding…"
                : stagedLivePicks.length >= 2
                  ? `Add ${stagedLivePicks.length}`
                  : `Add ${stagedLivePicks[0].name}`}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
