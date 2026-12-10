import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  isAcceptedAsideReply,
  projectAsideDisplayItems,
  type AgentInfo,
  type AsideDisplayItem,
  type AsideQuoteSource,
  type Message,
  type Workspace,
} from "../domain/client";
import type { RawViewRequest } from "../ui/planSource";
import { useConnectionStatus, useServerClient, useServerSelector } from "../state/serverContext";
import { AgentAvatar } from "../workspace/avatar";
import { AsideTurnRow, isAdvisorStreaming } from "./AsideTurnRow";
import type { AsideJumpTarget } from "./MessageActions";
import { TranscriptChoiceScope, useTranscriptChoice } from "./transcriptChoices";
import { ChatFoldBody, useChatFold } from "./useChatFold";

const FOLD_THRESHOLD = 4;

function collectBundleSources(aside: Workspace): AsideQuoteSource[] {
  const latestByAgent = new Map<string, Message>();
  for (const m of aside.messages) {
    if (m.agentId && isAcceptedAsideReply(m)) {
      latestByAgent.set(m.agentId, m);
    }
  }
  const lastReplies = Object.values(aside.aside?.lastReplyByAdvisor ?? {});
  const contextModeFor = (agentId: string) => aside.aside?.advisors[agentId]?.contextMode;
  const sources: AsideQuoteSource[] = [];
  const seenAgentIds = new Set<string>();
  for (const agent of aside.agents) {
    const contextMode = contextModeFor(agent.id);
    const msg = latestByAgent.get(agent.id);
    if (msg) {
      seenAgentIds.add(agent.id);
      sources.push({
        workspaceId: aside.id,
        messageId: msg.id,
        agentId: agent.id,
        agentName: agent.name,
        agentAvatar: agent.avatar,
        agentColor: agent.color,
        content: msg.content,
        ...(contextMode ? { contextMode } : {}),
      });
      continue;
    }
    const reply = lastReplies.find((r) => r.agentId === agent.id);
    if (reply?.preview) {
      seenAgentIds.add(agent.id);
      seenAgentIds.add(reply.agentId);
      sources.push({
        workspaceId: aside.id,
        messageId: reply.messageId,
        agentId: reply.agentId,
        agentName: agent.name,
        agentAvatar: agent.avatar,
        agentColor: agent.color,
        content: reply.preview,
        ...(contextMode ? { contextMode } : {}),
      });
    }
  }
  for (const reply of lastReplies) {
    if (!reply.preview || seenAgentIds.has(reply.agentId)) continue;
    seenAgentIds.add(reply.agentId);
    const contextMode = contextModeFor(reply.agentId);
    sources.push({
      workspaceId: aside.id,
      messageId: reply.messageId,
      agentId: reply.agentId,
      agentName: reply.agentName,
      ...(reply.agentAvatar && { agentAvatar: reply.agentAvatar }),
      ...(reply.agentColor && { agentColor: reply.agentColor }),
      content: reply.preview,
      ...(contextMode ? { contextMode } : {}),
    });
  }
  return sources;
}

function AsideAvatars({ agents }: { agents: readonly AgentInfo[] }) {
  return (
    <span className="aside-avatars">
      {agents.slice(0, 4).map((a) => (
        <AgentAvatar key={a.id} agent={a} size={20} inline />
      ))}
    </span>
  );
}

export interface AsideCardProps {
  aside: Workspace;
  isScoped: boolean;
  onEnterScope: (asideId: string, targetAgentId?: string | null) => void;
  onExitScope: () => boolean | void;
  onQuoteSingle: (aside: Workspace, msg: Message) => void;
  onQuoteBundle: (aside: Workspace, sources: AsideQuoteSource[]) => void;
  onPromoteRequest: (aside: Workspace, advisor: AgentInfo) => void;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToAside?: (target: AsideJumpTarget) => void;
  onJumpToWorkspaceMessage?: (workspaceId: string, messageId: string) => void;
  onOpenRaw?: (request: RawViewRequest) => void;
  onLoadDetails?: (asideId: string, messageId: string) => void;
  onCancelSubagent?: (asideId: string, agentId: string, taskId: string) => void;
  projectSealed?: boolean;
  expandSignalRev?: number;
  highlightAsideMessageId?: string | null;
}

export const AsideCard = memo(function AsideCard(props: AsideCardProps) {
  return (
    <TranscriptChoiceScope id={`aside:${props.aside.id}`}>
      <AsideCardBody {...props} />
    </TranscriptChoiceScope>
  );
});

function AsideCardBody({
  aside,
  isScoped,
  onEnterScope,
  onExitScope,
  onQuoteSingle,
  onQuoteBundle,
  onPromoteRequest,
  onJumpToMessage,
  onJumpToAside,
  onJumpToWorkspaceMessage,
  onOpenRaw,
  onLoadDetails,
  onCancelSubagent,
  projectSealed = false,
  highlightAsideMessageId = null,
}: AsideCardProps) {
  const client = useServerClient();
  const { connected, snapshotReady, connectionEpoch } = useConnectionStatus();
  const user = useServerSelector((s) => s.user);
  const parentMessagesEpoch = useServerSelector(
    (s) => s.workspaces.find((w) => w.id === aside.aside?.parentWorkspaceId)?.messagesEpoch,
  );
  const parentAgents = useServerSelector(
    (s) => s.workspaces.find((w) => w.id === aside.aside?.parentWorkspaceId)?.agents,
  );
  const [foldOpen, setFoldOpen] = useTranscriptChoice<boolean>("foldOpen", false);
  const [collapsed, setCollapsed] = useTranscriptChoice<boolean>(
    "collapsed",
    Boolean(aside.aside?.promoted) || aside.archivedAt != null,
  );
  const [openMenuKey, setOpenMenuKey] = useState<{ id: string; align: "left" | "right" } | null>(
    null,
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const fold = useChatFold(foldOpen);

  // An openly rendered card must never sit blank waiting for history nobody
  // requested (e.g. it opened via a fresh snapshot with unloaded messages).
  // This effect owns initial loading: ServerClient.loadMessages dedupes
  // in-flight first pages, so re-running it after an archive unload or a
  // reconnect safely re-requests instead of leaving the card blank. Cached
  // history preserved across a reconnect keeps its older messagesEpoch, so
  // an open card at an older retained anchor refetches once per epoch while
  // the cached messages stay rendered for reading continuity. A cached card
  // waits for its parent workspace's unpaged refresh first: that reply
  // bundles newest-page asides, so firing sooner would duplicate it. An
  // unloaded card loads immediately, without waiting for the parent.
  useEffect(() => {
    if (!connected || !snapshotReady || collapsed || aside.loadingOlder) return;
    if (!aside.messagesLoaded) {
      client.loadMessages(aside.id);
    } else if (aside.messagesEpoch !== connectionEpoch && parentMessagesEpoch === connectionEpoch) {
      client.loadMessages(aside.id);
    }
  }, [
    aside.id,
    aside.loadingOlder,
    aside.messagesLoaded,
    aside.messagesEpoch,
    client,
    collapsed,
    connected,
    connectionEpoch,
    parentMessagesEpoch,
    snapshotReady,
  ]);

  const info = aside.aside;
  const promoted = info?.promoted;
  const expandAside = useCallback(() => {
    setCollapsed(false);
  }, [setCollapsed]);
  const advisoryReadOnly = Boolean(info?.advisoryReadOnly);
  const turnCount = info?.turnCount ?? 0;
  const latestPreview = info?.latestPreview ?? "";

  useEffect(() => {
    if (!openMenuKey) return;
    const onPointerDown = (e: PointerEvent) => {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) {
        setOpenMenuKey(null);
      } else if (!(e.target as Element)?.closest(".aside-advisor-menu-wrap")) {
        setOpenMenuKey(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpenMenuKey(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openMenuKey]);

  const displayItems = projectAsideDisplayItems(aside.messages);

  const nonDividerIndices: number[] = [];
  for (let idx = 0; idx < displayItems.length; idx++) {
    if (displayItems[idx].kind !== "divider") nonDividerIndices.push(idx);
  }
  const hasFold = nonDividerIndices.length > FOLD_THRESHOLD;
  const cutoffIdx = hasFold ? nonDividerIndices[nonDividerIndices.length - FOLD_THRESHOLD] : 0;
  const olderItems = hasFold ? displayItems.slice(0, cutoffIdx) : [];
  const visibleItems = hasFold ? displayItems.slice(cutoffIdx) : displayItems;
  const visibleNonDividerCount = Math.min(nonDividerIndices.length, FOLD_THRESHOLD);
  const foldedTurnCount = hasFold ? nonDividerIndices.length - FOLD_THRESHOLD : 0;
  const hasMore = Boolean(aside.hasMore);
  const loadingOlder = Boolean(aside.loadingOlder);
  const foldLabel = foldOpen
    ? "▾ Hide earlier turns"
    : hasMore
      ? turnCount > nonDividerIndices.length
        ? `▸ ${Math.max(foldedTurnCount, Math.max(0, turnCount - visibleNonDividerCount))} earlier turns`
        : `▸ ${foldedTurnCount}+ earlier turns`
      : `▸ ${foldedTurnCount} earlier turns`;

  const loadOlderButton = hasMore ? (
    <button
      type="button"
      className="btn-inline aside-load-older-btn"
      disabled={loadingOlder}
      onClick={(e) => {
        e.stopPropagation();
        client.loadMessages(aside.id, aside.messages[0]?.timestamp, 200);
      }}
    >
      {loadingOlder ? "Loading…" : "Load earlier turns"}
    </button>
  ) : null;

  const bundleSources = collectBundleSources(aside);
  const streamingAgents = aside.agents.filter((a) => isAdvisorStreaming(a, aside.messages));

  const handleToggleMenu = useCallback((id: string, align: "left" | "right") => {
    setOpenMenuKey((prev) => (prev?.id === id && prev.align === align ? null : { id, align }));
  }, []);
  const handleCloseMenu = useCallback(() => setOpenMenuKey(null), []);

  if (collapsed) {
    return (
      <div className="aside-collapsed" data-aside-id={aside.id}>
        <AsideAvatars agents={aside.agents} />
        <span className="clip aside-collapsed-summary">
          <span className="aside-collapsed-title">Aside</span> · {turnCount}{" "}
          {turnCount === 1 ? "turn" : "turns"}
          {promoted
            ? ` · Handed off to ${promoted.agentName}`
            : latestPreview
              ? ` · ${latestPreview}`
              : ""}
        </span>
        <div className="aside-collapsed-actions">
          {bundleSources.length > 0 && (
            <button
              type="button"
              className="btn-inline aside-quote-bundle-btn"
              title="Quote aside conclusions into main composer"
              onClick={(e) => {
                e.stopPropagation();
                onQuoteBundle(aside, bundleSources);
              }}
            >
              {bundleSources.length >= 2 ? "Quote all" : "Quote"}
            </button>
          )}
          <button type="button" className="btn-inline aside-expand-btn" onClick={expandAside}>
            Expand
          </button>
        </div>
      </div>
    );
  }

  const roTooltip = advisoryReadOnly
    ? "Advisory read-only: selected model lacks hard tool allowlist; instructed not to modify files or run mutating commands."
    : "Read-only: restricted to read, grep, find, and ls tools.";

  const renderItem = (item: AsideDisplayItem<Message>) => (
    <AsideTurnRow
      key={item.id}
      item={item}
      aside={aside}
      parentAgents={parentAgents}
      user={user}
      openMenuKey={openMenuKey}
      onToggleMenu={handleToggleMenu}
      onCloseMenu={handleCloseMenu}
      onQuoteSingle={onQuoteSingle}
      onPromoteRequest={onPromoteRequest}
      onJumpToMessage={onJumpToMessage}
      onJumpToAside={onJumpToAside}
      onJumpToWorkspaceMessage={onJumpToWorkspaceMessage}
      onOpenRaw={onOpenRaw}
      onLoadDetails={onLoadDetails}
      onCancelSubagent={onCancelSubagent}
      projectSealed={projectSealed}
      highlighted={
        highlightAsideMessageId != null &&
        ((item.kind === "agent" && item.message.id === highlightAsideMessageId) ||
          (item.kind === "user" && item.primary.id === highlightAsideMessageId))
      }
    />
  );

  return (
    <div
      ref={cardRef}
      className={`aside-card${isScoped ? " aside-card-scoped" : ""}`}
      data-aside-id={aside.id}
      onClick={(e) => {
        if (promoted) return;
        if (window.getSelection()?.toString()) return;
        const target = e.target as Element | null;
        if (
          target?.closest(
            "button, a, input, textarea, select, summary, [role='menu'], [role='menuitem'], .step-header, .copy-btn",
          )
        ) {
          return;
        }
        onEnterScope(aside.id);
      }}
    >
      <div className="aside-card-header">
        <div className="aside-card-title">
          <AsideAvatars agents={aside.agents} />
          <span className="aside-card-label">Aside</span>
          {promoted ? (
            <span className="aside-capability">· Handed off to {promoted.agentName}</span>
          ) : (
            <span
              className={`aside-capability${advisoryReadOnly ? " advisory" : ""}`}
              title={roTooltip}
            >
              · no file edits
            </span>
          )}
        </div>
        <div className="aside-card-actions">
          <button
            type="button"
            className="btn-inline aside-quote-bundle-btn"
            disabled={bundleSources.length === 0}
            title="Quote aside conclusions into main composer"
            onClick={(e) => {
              e.stopPropagation();
              onQuoteBundle(aside, bundleSources);
            }}
          >
            {bundleSources.length >= 2 ? "Quote all" : "Quote"}
          </button>
          {streamingAgents.length > 0 && (
            <button
              type="button"
              className="btn-inline aside-stop-btn"
              aria-label="Stop aside"
              onClick={(e) => {
                e.stopPropagation();
                client.interrupt(aside.id);
              }}
            >
              Stop
            </button>
          )}
          <button
            type="button"
            className="btn-inline aside-collapse-btn"
            onClick={(e) => {
              e.stopPropagation();
              if (isScoped && onExitScope() === false) return;
              setCollapsed(true);
            }}
          >
            Collapse
          </button>
        </div>
      </div>

      <div className="aside-card-body">
        {!hasFold && loadOlderButton}
        {foldedTurnCount > 0 && (
          <div className="aside-fold-wrap">
            <div className="aside-fold-head" ref={fold.header}>
              <button
                type="button"
                className="aside-fold-toggle"
                ref={fold.toggle}
                aria-expanded={foldOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  fold.prepare("top");
                  setFoldOpen((prev) => !prev);
                }}
              >
                <span>{foldLabel}</span>
              </button>
            </div>
            {fold.mounted && (
              <ChatFoldBody
                body={fold.body}
                inner={fold.inner}
                open={foldOpen}
                className="aside-fold-list"
              >
                {loadOlderButton}
                {olderItems.map(renderItem)}
              </ChatFoldBody>
            )}
          </div>
        )}
        {visibleItems.map(renderItem)}
      </div>
    </div>
  );
}
