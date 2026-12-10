import { useCallback } from "react";
import { defaultAsideTargetId, type Workspace } from "../domain/client";
import { useAside } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { agentQueues } from "../workspace/agents";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import type { AsideScope, ComposerDraftStore } from "./draftStore";
import { useComposerDraftState } from "./useComposerDraft";

// Resolves the composer's aside scope against the store and the live aside
// record, mirroring the server's default-target routing for predictions.
export function useAsideScope(args: {
  draftStore: ComposerDraftStore;
  workspace: Workspace;
  activeAsideProp?: Workspace;
  onExitAsideScope?: () => void;
  onSelectAsideAgent?: (agentId: string | null) => void;
  onFocusMainComposer?: () => void;
}) {
  const { draftStore, workspace } = args;
  const { asideScope } = useComposerDraftState(draftStore);
  const storeAside = useAside(asideScope?.kind === "live" ? asideScope.asideId : null);
  const resolvedAside = args.activeAsideProp ?? storeAside;
  const isDraftAside =
    !!asideScope && asideScope.kind === "draft" && asideScope.parentWorkspaceId === workspace.id;
  const isLiveAside =
    !!asideScope &&
    asideScope.kind === "live" &&
    !!resolvedAside &&
    asideScope.parentWorkspaceId === workspace.id;
  const inAsideScope = isDraftAside || isLiveAside;
  const asideFrozen = isLiveAside && !!resolvedAside?.aside?.promoted;
  const anchorMessageId = isDraftAside
    ? asideScope.anchorMessageId
    : isLiveAside
      ? resolvedAside?.aside?.anchorMessageId
      : undefined;
  const selectedAsideAgent =
    isLiveAside && asideScope.kind === "live" && asideScope.targetAgentId && resolvedAside
      ? (resolvedAside.agents.find((a) => a.id === asideScope.targetAgentId) ?? null)
      : null;
  const predictedAsideAgentId =
    isLiveAside && resolvedAside
      ? defaultAsideTargetId(resolvedAside.messages, resolvedAside.agents)
      : undefined;
  const handleExitAsideScope = useCallback(() => {
    if (args.onExitAsideScope) args.onExitAsideScope();
    else draftStore.exitAsideScope();
    args.onFocusMainComposer?.();
  }, [args, draftStore]);
  const selectAsideAgent = args.onSelectAsideAgent ?? draftStore.setAsideTargetAgent;
  return {
    asideScope,
    resolvedAside,
    isDraftAside,
    isLiveAside,
    inAsideScope,
    asideFrozen,
    anchorMessageId,
    selectedAsideAgent,
    predictedAsideAgentId,
    handleExitAsideScope,
    selectAsideAgent,
  };
}

export function AsideComposerBar({
  asideScope,
  resolvedAside,
  isDraftAside,
  asideFrozen,
  projectSealed,
  anchorMessageId,
  onJumpToMessage,
  onSelectAsideAgent,
  onTogglePicker,
  onExitAsideScope,
  inviting = false,
}: {
  asideScope: AsideScope;
  resolvedAside?: Workspace;
  isDraftAside: boolean;
  asideFrozen: boolean;
  projectSealed: boolean;
  anchorMessageId?: string;
  inviting?: boolean;
  onJumpToMessage: (msgId: string) => void;
  onSelectAsideAgent: (agentId: string | null) => void;
  onTogglePicker: (open: boolean) => void;
  onExitAsideScope: () => void;
}) {
  return (
    <div className="aside-scope-strip" role="region" aria-label="Aside composer scope">
      <button
        type="button"
        className="aside-scope-jump"
        aria-label="Jump to anchored message"
        title="Jump to anchored message"
        disabled={!anchorMessageId}
        onClick={() => anchorMessageId && onJumpToMessage(anchorMessageId)}
      >
        ↳
      </button>
      <div className="aside-scope-chips">
        {isDraftAside
          ? asideScope.kind === "draft" &&
            asideScope.picks.map((pick) => (
              <button
                key={pick.model}
                type="button"
                className="aside-scope-chip"
                title={`${pick.name} (${shortModel(pick.model)})`}
                onClick={() => onTogglePicker(!asideScope.pickerOpen)}
              >
                <Avatar avatar={pick.avatar} color={pick.color} name={pick.name} size={18} inline />
                <span className="aside-scope-chip-name">{shortModel(pick.model)}</span>
                {pick.contextMode === "fork" && (
                  <span className="aside-scope-chip-context">(fork)</span>
                )}
              </button>
            ))
          : resolvedAside!.agents.map((a) => {
              const isSelected = asideScope.kind === "live" && asideScope.targetAgentId === a.id;
              const isStreaming = agentQueues(a) || (!!a.busy && a.lastStreamAt != null);
              return (
                <button
                  key={a.id}
                  type="button"
                  className={`aside-scope-chip${isSelected ? " active" : ""}`}
                  aria-pressed={isSelected}
                  title={isSelected ? `Clear reply target ${a.name}` : `Reply to ${a.name}`}
                  onClick={() => onSelectAsideAgent(isSelected ? null : a.id)}
                >
                  <AgentAvatar agent={a} size={18} inline />
                  <span className="aside-scope-chip-name">{shortModel(a.model)}</span>
                  {resolvedAside?.aside?.advisors[a.id]?.contextMode === "fork" && (
                    <span className="aside-scope-chip-context">(fork)</span>
                  )}
                  {isStreaming && <span className="aside-scope-dot" aria-hidden="true" />}
                </button>
              );
            })}
        {!asideFrozen && !projectSealed && (
          <button
            type="button"
            className={`aside-scope-add${asideScope.pickerOpen ? " active" : ""}`}
            aria-label="Add or remove models"
            aria-expanded={asideScope.pickerOpen}
            title="Add or remove models"
            disabled={inviting}
            onClick={() => onTogglePicker(!asideScope.pickerOpen)}
          >
            <Icon name="plus" />
          </button>
        )}
      </div>
      <div className="aside-scope-actions">
        <kbd className="aside-scope-esc" aria-hidden="true">
          Esc
        </kbd>
        <button
          type="button"
          className="aside-scope-close"
          aria-label="Exit aside"
          title="Exit aside (Esc)"
          disabled={inviting}
          onClick={onExitAsideScope}
        >
          ✕
        </button>
      </div>
    </div>
  );
}
