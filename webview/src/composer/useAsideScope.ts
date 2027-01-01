import { useCallback } from "react";
import { defaultAsideTargetId, type Workspace } from "../domain/client";
import { useAside } from "../state/serverContext";
import type { ComposerDraftStore } from "./draftStore";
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
  const { asideScope, target } = useComposerDraftState(draftStore);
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
    else if (target) draftStore.exitAsideScope(target);
    args.onFocusMainComposer?.();
  }, [args, draftStore, target]);
  const selectAsideAgent = (agentId: string | null) => {
    if (args.onSelectAsideAgent) args.onSelectAsideAgent(agentId);
    else if (target) draftStore.setAsideTargetAgent(target, agentId);
  };
  return {
    asideScope,
    resolvedAside,
    isDraftAside,
    isLiveAside,
    inAsideScope,
    anchorMessageId,
    selectedAsideAgent,
    predictedAsideAgentId,
    handleExitAsideScope,
    selectAsideAgent,
  };
}
