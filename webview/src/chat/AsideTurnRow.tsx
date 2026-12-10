import { useContext } from "react";
import {
  DEFAULT_USER,
  type AgentInfo,
  type AsideDisplayItem,
  type Message,
  type Workspace,
} from "../domain/client";
import type { RawBlock, RawViewRequest } from "../ui/planSource";
import { copySelectionAsMarkdown, copyText } from "../ui/clipboard";
import { formatFullDateTime, formatMessageTime } from "../ui/format";
import { useServerClient } from "../state/serverContext";
import { agentNameColor, agentQueues } from "../workspace/agents";
import { AgentAvatar, Avatar, isImageAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { MessageStatus } from "./AgentMessageHeader";
import { TurnRunningContext } from "./EventItem";
import { ForwardReference, type AsideJumpTarget } from "./MessageActions";
import { PendingDeliveryStatus, QueuedBadge } from "./QueuedDelivery";
import { StepTimeline } from "./StepTimeline";
import { TurnFooter } from "./TurnStatus";
import { timelineBlocks } from "./events";
import { LocalDayContext, parseLocalDayKey } from "./localDay";
import { CopyButton, MdBlock, StreamingMdBlock } from "./markdown";
import { messageSegments } from "./messageSegments";
import { renderMentionContent } from "./messages";
import { TranscriptChoiceScope } from "./transcriptChoices";

const COPYABLE_STATUSES = new Set(["done", "error", "outcome_unknown"]);

export function isAdvisorStreaming(agent: AgentInfo, messages: readonly Message[]): boolean {
  if (agentQueues(agent) || (agent.busy && agent.lastStreamAt != null)) return true;
  return messages.some(
    (m) => m.kind === "agent" && m.agentId === agent.id && m.status === "streaming",
  );
}

export function AsideTurnRow({
  item,
  aside,
  parentAgents,
  user,
  openMenuKey,
  onToggleMenu,
  onCloseMenu,
  onQuoteSingle,
  onPromoteRequest,
  onJumpToMessage,
  onJumpToAside,
  onJumpToWorkspaceMessage,
  onOpenRaw,
  onLoadDetails,
  onCancelSubagent,
  projectSealed = false,
  highlighted = false,
}: {
  item: AsideDisplayItem<Message>;
  aside: Workspace;
  parentAgents?: AgentInfo[];
  user: typeof DEFAULT_USER;
  openMenuKey: { id: string; align: "left" | "right" } | null;
  onToggleMenu: (id: string, align: "left" | "right") => void;
  onCloseMenu: () => void;
  onQuoteSingle: (aside: Workspace, msg: Message) => void;
  onPromoteRequest: (aside: Workspace, advisor: AgentInfo) => void;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToAside?: (target: AsideJumpTarget) => void;
  onJumpToWorkspaceMessage?: (workspaceId: string, messageId: string) => void;
  onOpenRaw?: (request: RawViewRequest) => void;
  onLoadDetails?: (asideId: string, messageId: string) => void;
  onCancelSubagent?: (asideId: string, agentId: string, taskId: string) => void;
  projectSealed?: boolean;
  highlighted?: boolean;
}) {
  const client = useServerClient();
  const localDayKey = useContext(LocalDayContext);
  const now = localDayKey ? parseLocalDayKey(localDayKey) : Date.now();

  if (item.kind === "divider") {
    const { divider } = item;
    const label =
      divider.kind === "parallel"
        ? `${divider.advisorNames.join(" · ")} · blind parallel`
        : `${divider.advisorNames.join(" · ")} joined · read ${divider.priorCount ?? 0} above`;
    return (
      <div className="aside-divider" role="separator">
        <span>{label}</span>
      </div>
    );
  }

  if (item.kind === "user") {
    const msg = item.primary;
    const time = formatMessageTime(msg.timestamp, now);
    const timeTitle = formatFullDateTime(msg.timestamp);
    // Roll the whole fanout group up into this one row: the primary input
    // being done must not hide a queued, steering, pending, or failed
    // sibling input.
    const rowError = item.inputs.some((input) => input.status === "error");
    return (
      <div
        id={`aside-msg:${msg.id}`}
        tabIndex={-1}
        className={`aside-turn aside-turn-user${highlighted ? " message-highlight" : ""}${rowError ? " message-error" : ""}`}
      >
        <div className="aside-turn-gutter">
          <div className="aside-avatar-user">
            {isImageAvatar(user.avatar) ? <img src={user.avatar} alt={user.name} /> : user.avatar}
          </div>
        </div>
        <div className="aside-turn-body">
          <div className="aside-turn-header">
            <span className="aside-turn-author user-author">{user.name}</span>
            <span className="aside-turn-time" title={timeTitle}>
              {time}
            </span>
            {item.inputs.map((input) => {
              if (input.steering || input.status === "queued") {
                return (
                  <QueuedBadge
                    key={input.id}
                    msg={input}
                    hasDraft={() => false}
                    // Cancel stays in the aside workspace: the parent-keyed
                    // draft restore is for the main transcript queue only.
                    onCancel={(m) => {
                      void client.cancelQueued(aside.id, m.id);
                    }}
                  />
                );
              }
              if (input.pendingDelivery === "starting")
                return <PendingDeliveryStatus key={input.id} label="Starting…" />;
              if (input.pendingDelivery === "sending")
                return <PendingDeliveryStatus key={input.id} label="Sending…" />;
              if (input.status === "outcome_unknown")
                return (
                  <span key={input.id} className="aside-turn-status">
                    Unconfirmed
                  </span>
                );
              if (input.status === "error")
                return (
                  <span key={input.id} className="aside-turn-status aside-turn-error">
                    Error
                  </span>
                );
              return null;
            })}
          </div>
          {msg.forwardRef && (
            <ForwardReference
              forward={msg.forwardRef}
              workspaceId={aside.aside?.parentWorkspaceId}
              agents={parentAgents ? [...aside.agents, ...parentAgents] : aside.agents}
              onJumpToMessage={onJumpToMessage}
              onJumpToAside={onJumpToAside}
              onJumpToWorkspaceMessage={onJumpToWorkspaceMessage}
            />
          )}
          {msg.content && (
            <div className="aside-turn-content message-content" onCopy={copySelectionAsMarkdown}>
              {renderMentionContent(msg.content, aside.agents)}
            </div>
          )}
        </div>
      </div>
    );
  }

  const msg = item.message;
  const advisor = aside.agents.find((a) => a.id === msg.agentId);
  const streaming = msg.status === "streaming";
  const advisorBusy = advisor ? isAdvisorStreaming(advisor, aside.messages) : streaming;
  const body = msg.content ?? "";
  const time = formatMessageTime(msg.timestamp, now);
  const timeTitle = formatFullDateTime(msg.timestamp);
  const events = msg.events ?? [];
  const detailEvents = events.filter(
    (e) => e.kind !== "text" && e.kind !== "text_delta" && e.kind !== "thinking_delta",
  );
  const { segments, tailAt } = messageSegments(body, detailEvents, streaming);
  const liveSince = msg.liveThinkingSince;
  const headerLiveSince = advisor?.activity ? undefined : liveSince;
  const liveBlock = headerLiveSince != null ? (msg.liveThinking ?? "") : msg.closingThinking;
  const tailBlocks = tailAt >= 0 ? timelineBlocks(segments[tailAt].events) : [];
  const modelLabel = advisor && shortModel(msg.model ?? advisor.model);
  const menuOpen = openMenuKey?.id === msg.id ? openMenuKey.align : null;
  const promoted = Boolean(aside.aside?.promoted);

  const openMessageRaw = onOpenRaw
    ? (block: RawBlock, opener: HTMLElement) =>
        onOpenRaw({
          block,
          messageId: msg.id,
          sender: advisor?.name ?? "Advisor",
          time,
          opener,
        })
    : undefined;

  const menuEl = (align: "left" | "right") => (
    <div
      className={`aside-advisor-menu${align === "left" ? " left-aligned" : ""}`}
      role="menu"
      aria-label={`${advisor?.name ?? "Advisor"} actions`}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        role="menuitem"
        className="aside-advisor-menu-item"
        onClick={() => {
          onCloseMenu();
          onQuoteSingle(aside, msg);
        }}
      >
        Quote this reply
      </button>
      <button
        type="button"
        role="menuitem"
        className="aside-advisor-menu-item"
        disabled={!body.trim()}
        onClick={() => {
          onCloseMenu();
          void copyText(body);
        }}
      >
        Copy
      </button>
      {!promoted && !projectSealed && advisor && (
        <>
          <div className="aside-advisor-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="aside-advisor-menu-item promote"
            disabled={advisorBusy}
            title={advisorBusy ? "Wait until this advisor finishes replying" : undefined}
            onClick={() => {
              onCloseMenu();
              onPromoteRequest(aside, advisor);
            }}
          >
            Hand off to {advisor.name}…
          </button>
        </>
      )}
    </div>
  );

  return (
    <TurnRunningContext.Provider value={streaming}>
      <TranscriptChoiceScope id={`aside-msg:${msg.id}`}>
        <div
          id={`aside-msg:${msg.id}`}
          tabIndex={-1}
          className={`aside-turn aside-turn-agent${highlighted ? " message-highlight" : ""}${msg.status === "error" ? " message-error" : ""}`}
        >
          <div className="aside-turn-gutter">
            {advisor ? (
              <AgentAvatar agent={advisor} size={22} />
            ) : (
              <Avatar avatar="?" color="var(--border-strong)" name="Advisor" size={22} />
            )}
          </div>
          <div className="aside-turn-body">
            <div className="aside-turn-header">
              <div className="aside-advisor-menu-wrap">
                <button
                  type="button"
                  className="aside-advisor-trigger"
                  style={advisor ? { color: agentNameColor(advisor.color) } : undefined}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen === "left"}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleMenu(msg.id, "left");
                  }}
                >
                  {advisor?.name ?? "Advisor"}
                </button>
                {menuOpen === "left" && menuEl("left")}
              </div>
              {modelLabel && (
                <span className="aside-turn-model" title={modelLabel}>
                  {modelLabel}
                </span>
              )}
              {advisor?.effort && (
                <span className="aside-turn-effort" title={`Reasoning effort ${advisor.effort}`}>
                  {modelLabel ? `· ${advisor.effort}` : advisor.effort}
                </span>
              )}
              {advisor && aside.aside?.advisors[advisor.id]?.contextMode === "fork" && (
                <span className="aside-turn-context" title="Forked from the anchored reply">
                  (fork)
                </span>
              )}
              <span className="aside-turn-time" title={timeTitle}>
                {time}
              </span>
              {streaming && <span className="streaming-dot" aria-hidden="true" />}
              {streaming && advisor && (
                <button
                  type="button"
                  className="btn-inline aside-stop-btn"
                  aria-label={`Stop ${advisor.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    client.interrupt(aside.id, [advisor.id]);
                  }}
                >
                  Stop
                </button>
              )}
              {!streaming && (
                <div className="aside-turn-actions">
                  {segments.length > 0 && (
                    <button
                      type="button"
                      className="btn-quote"
                      aria-label="Quote this reply"
                      title="Quote this reply"
                      onClick={(e) => {
                        e.stopPropagation();
                        onQuoteSingle(aside, msg);
                      }}
                    >
                      ↩
                    </button>
                  )}
                  {COPYABLE_STATUSES.has(msg.status) && body.trim() && (
                    <CopyButton className="btn-copy-message" label="Copy" text={() => body} />
                  )}
                  <div className="aside-advisor-menu-wrap">
                    <button
                      type="button"
                      className="btn-inline aside-turn-more"
                      aria-label={`More actions for ${advisor?.name ?? "Advisor"}`}
                      aria-haspopup="menu"
                      aria-expanded={menuOpen === "right"}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleMenu(msg.id, "right");
                      }}
                    >
                      ⋯
                    </button>
                    {menuOpen === "right" && menuEl("right")}
                  </div>
                </div>
              )}
            </div>
            <MessageStatus msg={msg} />
            {segments.length > 0 && (
              <div className="aside-turn-content message-content" onCopy={copySelectionAsMarkdown}>
                {segments.map((seg, si) => (
                  <div key={si}>
                    <TranscriptChoiceScope id={`segment:${si}`}>
                      {seg.text &&
                        (streaming ? (
                          <StreamingMdBlock excerpt>{seg.text}</StreamingMdBlock>
                        ) : (
                          <MdBlock onOpenRaw={openMessageRaw}>{seg.text}</MdBlock>
                        ))}
                      {(seg.events.length > 0 || si === tailAt) && (
                        <StepTimeline
                          blocks={si === tailAt ? tailBlocks : timelineBlocks(seg.events)}
                          messageId={msg.id}
                          onCancelSubagent={
                            onCancelSubagent && advisor
                              ? (taskId) => onCancelSubagent(aside.id, advisor.id, taskId)
                              : undefined
                          }
                          onLoadDetails={
                            msg.detail === "summary" && onLoadDetails
                              ? () => onLoadDetails(aside.id, msg.id)
                              : undefined
                          }
                          live={si === tailAt ? liveBlock : undefined}
                          liveSince={si === tailAt ? headerLiveSince : undefined}
                        />
                      )}
                    </TranscriptChoiceScope>
                  </div>
                ))}
              </div>
            )}
            {streaming && (
              <TurnFooter
                compacting={advisor?.compacting}
                msg={msg}
                activity={advisor?.activity}
                detailEvents={detailEvents}
              />
            )}
          </div>
        </div>
      </TranscriptChoiceScope>
    </TurnRunningContext.Provider>
  );
}
