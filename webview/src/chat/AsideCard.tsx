import { ExcerptSearch } from "./markdown";
import { Icon } from "../ui/Icon";
import { isSelectionOverlayActive, isSelectionOverlayTarget } from "../ui/selectionOverlay";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  projectAsideDisplayItems,
  type AsideDisplayItem,
  type AsideQuoteSource,
  type Message,
  type Workspace,
} from "../domain/client";
import type { RawViewRequest } from "../ui/planSource";
import { useConnectionStatus, useServerClient, useServerSelector } from "../state/serverContext";
import { AsideAvatars, asideBundle } from "./asideSummary";
import { AsideTurnRow, isAdvisorStreaming } from "./AsideTurnRow";
import type { AsideJumpTarget } from "./MessageActions";
import { TranscriptChoiceScope, useTranscriptChoice } from "./transcriptChoices";
import { ChatFoldBody, useChatFold } from "./useChatFold";

export { AsideAvatars, asideBundle } from "./asideSummary";

const FOLD_THRESHOLD = 4;

export interface AsideCardProps {
  aside: Workspace;
  isScoped: boolean;
  expanded: boolean;
  onExpandedChange: (asideId: string, expanded: boolean) => void;
  onEnterScope: (asideId: string, targetAgentId?: string | null) => void;
  onExitScope: () => boolean | void;
  onQuoteSingle: (aside: Workspace, msg: Message) => void;
  onQuoteBundle: (aside: Workspace, sources: AsideQuoteSource[]) => void;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToAside?: (target: AsideJumpTarget) => void;
  onJumpToWorkspaceMessage?: (workspaceId: string, messageId: string) => void;
  onOpenRaw?: (request: RawViewRequest) => void;
  onLoadDetails?: (asideId: string, messageId: string) => void;
  onCancelSubagent?: (asideId: string, agentId: string, taskId: string) => void;
  expandSignalRev?: number;
  highlightAsideMessageId?: string | null;
  searchTarget?: { asideMessageId?: string; query?: string };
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
  expanded,
  onExpandedChange,
  onEnterScope,
  onExitScope,
  onQuoteSingle,
  onQuoteBundle,
  onJumpToMessage,
  onJumpToAside,
  onJumpToWorkspaceMessage,
  onOpenRaw,
  onLoadDetails,
  onCancelSubagent,
  highlightAsideMessageId = null,
  searchTarget,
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
  const [openMenuKey, setOpenMenuKey] = useState<{ id: string; align: "left" | "right" } | null>(
    null,
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const cardFold = useChatFold(expanded);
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
    if (!connected || !snapshotReady || !expanded || aside.loadingOlder) return;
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
    connected,
    connectionEpoch,
    expanded,
    parentMessagesEpoch,
    snapshotReady,
  ]);

  const info = aside.aside;
  const turnCount = info?.turnCount ?? 0;
  const latestPreview = info?.latestPreview ?? "";

  useEffect(() => {
    if (!openMenuKey) return;
    const onPointerDown = (e: PointerEvent) => {
      if (isSelectionOverlayTarget(e.target)) return;
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) {
        setOpenMenuKey(null);
      } else if (!(e.target as Element)?.closest(".aside-advisor-menu-wrap")) {
        setOpenMenuKey(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (isSelectionOverlayActive()) return;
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
    ? "Hide earlier turns"
    : hasMore
      ? turnCount > nonDividerIndices.length
        ? `${Math.max(foldedTurnCount, Math.max(0, turnCount - visibleNonDividerCount))} earlier turns`
        : `${foldedTurnCount}+ earlier turns`
      : `${foldedTurnCount} earlier turns`;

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

  const bundle = asideBundle(aside);
  const toggleLabel = expanded ? "Collapse" : "Expand";
  const streamingAgents = aside.agents.filter((a) => isAdvisorStreaming(a, aside.messages));

  const handleToggleMenu = useCallback((id: string, align: "left" | "right") => {
    setOpenMenuKey((prev) => (prev?.id === id && prev.align === align ? null : { id, align }));
  }, []);
  const handleCloseMenu = useCallback(() => setOpenMenuKey(null), []);

  const renderItem = (item: AsideDisplayItem<Message>) => (
    <ExcerptSearch
      key={item.id}
      value={searchTarget?.asideMessageId === item.id ? searchTarget.query : undefined}
    >
      <AsideTurnRow
        item={item}
        aside={aside}
        parentAgents={parentAgents}
        user={user}
        openMenuKey={openMenuKey}
        onToggleMenu={handleToggleMenu}
        onCloseMenu={handleCloseMenu}
        onQuoteSingle={onQuoteSingle}
        onJumpToMessage={onJumpToMessage}
        onJumpToAside={onJumpToAside}
        onJumpToWorkspaceMessage={onJumpToWorkspaceMessage}
        onOpenRaw={onOpenRaw}
        onLoadDetails={onLoadDetails}
        onCancelSubagent={onCancelSubagent}
        highlighted={
          highlightAsideMessageId != null &&
          ((item.kind === "agent" && item.message.id === highlightAsideMessageId) ||
            (item.kind === "user" && item.primary.id === highlightAsideMessageId))
        }
      />
    </ExcerptSearch>
  );

  return (
    <div
      ref={cardRef}
      className={expanded ? `aside-card${isScoped ? " aside-card-scoped" : ""}` : "aside-collapsed"}
      data-aside-id={aside.id}
      onClick={(e) => {
        if (!expanded || isSelectionOverlayActive() || window.getSelection()?.toString()) return;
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
      <div className="aside-card-header" ref={cardFold.header}>
        <div className="aside-card-title">
          <AsideAvatars agents={aside.agents} />
          <span className="aside-card-label">Aside</span>
          {expanded ? (
            <span
              className="clip aside-capability"
              title="Read-only: advisors can inspect files but cannot edit them."
            >
              · no file edits
            </span>
          ) : (
            <span className="clip aside-collapsed-summary">
              {turnCount > 0 ? `· ${turnCount} ${turnCount === 1 ? "turn" : "turns"}` : ""}
              {latestPreview && `${turnCount > 0 ? " · " : "· "}${latestPreview}`}
            </span>
          )}
        </div>
        <div className="aside-card-actions">
          {expanded && streamingAgents.length > 0 && (
            <button
              type="button"
              className="btn-inline icon-btn aside-stop-btn"
              aria-label="Stop aside"
              title="Stop current Aside turns"
              onClick={(e) => {
                e.stopPropagation();
                client.interrupt(
                  aside.id,
                  streamingAgents.map((agent) => agent.id),
                );
              }}
            >
              <Icon name="stop" />
            </button>
          )}
          {(expanded || bundle.sources.length > 0) && (
            <button
              type="button"
              className="btn-inline icon-btn aside-quote-bundle-btn"
              aria-label={bundle.label}
              title={bundle.label}
              disabled={bundle.sources.length === 0}
              onClick={(e) => {
                e.stopPropagation();
                onQuoteBundle(aside, bundle.sources);
              }}
            >
              <Icon name={bundle.icon} />
            </button>
          )}
          <button
            type="button"
            className={`btn-inline icon-btn ${expanded ? "aside-collapse-btn" : "aside-expand-btn"}`}
            ref={cardFold.toggle}
            aria-expanded={expanded}
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={(e) => {
              e.stopPropagation();
              if (expanded && isScoped && onExitScope() === false) return;
              cardFold.prepare("top", aside.messagesLoaded ? "overflow" : "always");
              onExpandedChange(aside.id, !expanded);
            }}
          >
            <Icon name="chevronDown" className="aside-caret" />
          </button>
        </div>
      </div>

      {cardFold.mounted && (
        <ChatFoldBody
          body={cardFold.body}
          inner={cardFold.inner}
          open={expanded}
          className="aside-card-body"
        >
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
                  <Icon name="chevron" className="aside-caret" />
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
        </ChatFoldBody>
      )}
    </div>
  );
}
