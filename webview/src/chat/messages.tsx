import { agentMentions } from "../../../shared/mentions";
import { recipientOf } from "../../../shared/recipients";
import { isUpdateSteps, latestStepsOf, stepsOfEvent } from "../../../shared/steps";
import { useServerSelector } from "../state/serverContext";
import { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_USER,
  originLabel,
  type AgentInfo,
  type Message,
  type MessageOrigin,
  type ReportKind,
} from "../domain/client";
import { MediaPlayer } from "../media/MediaPlayer";
import { playbackKind } from "../media/localMedia";
import { AttachmentChip } from "../ui/AttachmentChip";
import { copySelectionAsMarkdown } from "../ui/clipboard";
import { ImageLightbox, PreviewImage } from "./ImageLightbox";
import { formatFullDateTime, formatMessageTime } from "../ui/format";
import { agentNameColor } from "../workspace/agents";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import { AgentHeading, MessageStatus, ReplyAvatar } from "./AgentMessageHeader";
import { PendingDeliveryStatus, QueuedBadge } from "./QueuedDelivery";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { SessionLinkContext } from "./sessionLinks";
import { timelineBlocks } from "./events";
import { LocalDayContext, parseLocalDayKey } from "./localDay";
import { MdBlock, StreamingMdBlock } from "./markdown";
import type { RawBlock, RawViewRequest } from "../ui/planSource";
import { TranscriptChoiceScope } from "./transcriptChoices";

import { TurnRunningContext } from "./EventItem";
import { ForwardReference, MessageActions, type AsideJumpTarget } from "./MessageActions";
import { StepTimeline } from "./StepTimeline";
import { StepsCard } from "./StepsCard";
import { TurnFooter } from "./TurnStatus";
import { messageSegments } from "./messageSegments";

export { originLabel } from "../domain/client";
export { EventItem } from "./EventItem";
export { chipLabelFor } from "./toolPresentation";
export { MessageBoundary } from "./MessageBoundary";
export { BannerItem } from "./TimelineBanners";
export { SessionLinkContext } from "./sessionLinks";
export { SubAgentItem } from "./TimelineCards";

function MessageImages({ images }: { images: NonNullable<Message["images"]> }) {
  const [active, setActive] = useState<{ name: string; url: string } | null>(null);
  return (
    <div className="msg-images">
      {images.map((img, i) =>
        img.url ? (
          <button
            key={i}
            type="button"
            className="msg-image-btn"
            aria-label={img.name ? undefined : "Preview image"}
            onClick={() => setActive(img)}
          >
            <PreviewImage chip src={img.url} alt={img.name} />
          </button>
        ) : (
          <img key={i} src={img.url} alt={img.name} />
        ),
      )}
      {active && (
        <ImageLightbox
          src={active.url}
          alt={active.name}
          suggestedName={active.name}
          onClose={() => setActive(null)}
        />
      )}
    </div>
  );
}

export function MessageAttachments({ msg }: { msg: Message }) {
  return (
    <>
      {msg.images && msg.images.length > 0 && <MessageImages images={msg.images} />}
      {msg.kind === "user" && !!msg.files?.length && (
        <div className="attachment-chips">
          {msg.files.map(({ name, url }) => {
            const kind = playbackKind(url);
            return kind ? (
              <div className="attachment-media" key={url}>
                <MediaPlayer kind={kind} src={url} name={name} />
                <AttachmentChip name={name} url={url} />
              </div>
            ) : (
              <AttachmentChip key={url} name={name} url={url} />
            );
          })}
        </div>
      )}
    </>
  );
}

function reportKindLabel(kind?: ReportKind): string | undefined {
  if (kind === "final") return "Finished:";
  if (kind === "progress") return "Progress:";
  return undefined;
}

export function renderMentionContent(
  content: string,
  agents: AgentInfo[],
  onOpenRaw?: (block: RawBlock, opener: HTMLElement) => void,
) {
  const match = agentMentions(content, agents)[0];
  if (match?.start !== 0) return <MdBlock onOpenRaw={onOpenRaw}>{content}</MdBlock>;
  const rest = content.slice(match.end).trimStart();
  return (
    <>
      <span
        className="mention-pill"
        style={{ background: `color-mix(in srgb, ${match.agent.color} 12%, transparent)` }}
      >
        {content.slice(0, match.end)}
      </span>
      {rest && <MdBlock onOpenRaw={onOpenRaw}>{rest}</MdBlock>}
    </>
  );
}

// The sender of a message another session delivered (the server names it
// the same way in quotes and forwards).
const ORIGIN_GLYPH: Record<MessageOrigin["role"], string> = {
  lead: "◆",
  peer: "◆",
  worker: "◇",
  panel: "▣",
};

// The server leads an agent's notices with its avatar ("avatars/Alice.jpg
// **Alice** joined the team"): an image, not text to show.
function systemAvatar(content: string): [string | null, string] {
  const m = /^(avatars\/[^\s]+\.(?:jpe?g|png|webp|gif)) (.*)$/is.exec(content);
  return m ? [m[1], m[2]] : [null, content];
}

const noComposerDraft = () => false;
const loadReview = () => import("./ReportReader");

// Only legacy rows need to look outside the row for the matching reply.
function LegacyRecipient({
  msg,
  workspaceId,
  agents,
}: {
  msg: Message;
  workspaceId: string;
  agents: AgentInfo[];
}) {
  const id = useServerSelector((s) =>
    recipientOf(msg, s.workspaces.find((w) => w.id === workspaceId)?.messages ?? []),
  );
  const recipient = agents.find((a) => a.id === id);
  return recipient ? <span className="message-time">→ {recipient.name}</span> : null;
}

export const MessageItem = memo(function MessageItem({
  user = DEFAULT_USER,
  msg,
  agents,
  reportAuthor,
  compact,
  highlight,
  asideAnchored,
  hasReply,
  onStartingRow,
  onQuote,
  onAside,
  workspaceId,
  onJumpToMessage,
  onJumpToWorkspaceMessage,
  onJumpToAside,
  onCancelSubagent,
  onCancelQueued,
  onSteerQueued,
  steerPending,
  composerHasDraft = noComposerDraft,
  onLoadDetails,
  onOpenWorkspace,
  onOpenRaw,
  onOpenContext,
}: {
  msg: Message;
  agents: AgentInfo[];
  reportAuthor?: AgentInfo;
  user?: typeof DEFAULT_USER;
  compact?: boolean;
  highlight?: boolean;
  asideAnchored?: boolean;
  hasReply?: boolean;
  onStartingRow?: (row: HTMLDivElement | null) => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onOpenContext?: (agentId?: string) => void;
  onOpenRaw?: (request: RawViewRequest) => void;
  onQuote?: (msg: Message) => void;
  onAside?: (msg: Message, anchorRect?: DOMRect) => void;
  workspaceId?: string;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToWorkspaceMessage?: (workspaceId: string, messageId: string) => void;
  onJumpToAside?: (target: AsideJumpTarget) => void;
  onCancelSubagent?: (agentId: string, taskId: string) => void;
  onCancelQueued?: (message: Message) => void;
  onSteerQueued?: (workspaceId: string, messageId: string, expectedTurnId: string) => void;
  steerPending?: boolean;
  composerHasDraft?: () => boolean;
  onLoadDetails?: (messageId: string) => void;
}) {
  const handleExpand = useMemo(
    () => (onLoadDetails ? () => onLoadDetails(msg.id) : undefined),
    [onLoadDetails, msg.id],
  );
  // Only wired while the message is a summary; once details arrive the
  // prop becomes undefined and the items render their bodies directly.
  const handleLoadDetails = msg.detail === "summary" ? handleExpand : undefined;
  const outerLinks = useContext(SessionLinkContext);
  const localDayKey = useContext(LocalDayContext);
  const sessionLinks = useMemo(
    () => ({ ...outerLinks, ...(onOpenWorkspace && { open: onOpenWorkspace }) }),
    [outerLinks, onOpenWorkspace],
  );
  const agentId = msg.agentId;
  const handleCancelSubagent = useMemo(
    () =>
      onCancelSubagent && agentId
        ? (taskId: string) => onCancelSubagent(agentId, taskId)
        : undefined,
    [agentId, onCancelSubagent],
  );

  const isUser = msg.kind === "user";
  const starting = isUser && msg.status === "starting";
  const sending = isUser && msg.status === "dispatching";
  const pending = (starting || sending) && !hasReply && !msg.steering;
  const showStarting = pending && msg.pendingDelivery === "starting";
  const showSending = pending && msg.pendingDelivery === "sending";
  const queued = isUser && msg.status === "queued";
  const target =
    showStarting || (queued && msg.canPromote === true)
      ? agents.find((a) => a.id === msg.queuedFor)
      : undefined;
  const steerTurnId = queued && target?.steerTurnId;
  const from = isUser ? msg.from : undefined;
  const showRecipient = isUser && !from && agents.length > 1;
  const to = showRecipient ? recipientOf(msg, []) : undefined;
  const recipient = to && agents.find((a) => a.id === to);
  const agent = !isUser ? agents.find((a) => a.id === msg.agentId) : undefined;
  const proxy = isUser ? msg.reviewProxy : undefined;
  const sender = proxy
    ? `${proxy.role === "reviewer" ? "Reviewer" : "Author"} · ${proxy.workerName}`
    : isUser
      ? from
        ? originLabel(from)
        : user.name
      : (agent?.name ?? "Agent");
  const time = formatMessageTime(
    msg.timestamp,
    localDayKey ? parseLocalDayKey(localDayKey) : Date.now(),
  );
  const openMessageRaw = useMemo(
    () =>
      onOpenRaw
        ? (block: RawBlock, opener: HTMLElement) =>
            onOpenRaw({ block, messageId: msg.id, sender, time, opener })
        : undefined,
    [onOpenRaw, msg.id, sender, time],
  );

  const streaming = msg.status === "streaming";
  const detailEvents = useMemo(
    () =>
      (msg.events ?? []).filter(
        (e) => e.kind !== "text" && e.kind !== "text_delta" && e.kind !== "thinking_delta",
      ),
    [msg.events],
  );
  const body = msg.content ?? "";
  const { segments, tailAt, prose } = useMemo(
    () =>
      isUser
        ? { segments: [], tailAt: -1, prose: body }
        : messageSegments(body, detailEvents, streaming),
    [isUser, body, detailEvents, streaming],
  );
  const segmentBlocks = useMemo(
    () => segments.map((seg) => timelineBlocks(seg.events)),
    [segments],
  );
  const latestSteps = useMemo(
    () => (isUser ? null : latestStepsOf(detailEvents)),
    [isUser, detailEvents],
  );
  // Old servers summarize update_steps without toolInput.steps; hydrate once so
  // both active streams and history snapshots still render the live checklist.
  const needsStepsDetails = useMemo(() => {
    if (isUser || !handleLoadDetails) return false;
    for (let i = detailEvents.length - 1; i >= 0; i--) {
      const ev = detailEvents[i];
      if (!isUpdateSteps(ev)) continue;
      return stepsOfEvent(ev).length === 0 && (ev.bodyLength ?? 0) > (ev.content ?? "").length;
    }
    return false;
  }, [isUser, handleLoadDetails, detailEvents]);
  const requestedStepsDetails = useRef(false);
  useEffect(() => {
    if (!needsStepsDetails) {
      requestedStepsDetails.current = false;
      return;
    }
    if (handleLoadDetails && !requestedStepsDetails.current) {
      requestedStepsDetails.current = true;
      handleLoadDetails();
    }
  }, [needsStepsDetails, handleLoadDetails]);

  if (msg.kind === "system") {
    // Older transcripts stored a generated second row for the same uncertain input.
    if (
      /^⚠ Delivery outcome unknown for message [^\s]+\. Verify it before retrying; it will not be resent automatically\.$/.test(
        msg.content,
      )
    )
      return null;
    const [avatar, text] = systemAvatar(msg.content);
    return (
      <div id={`msg-${msg.id}`} className="system-message" tabIndex={-1}>
        {avatar && <img className="system-avatar" src={avatar} alt="" />}
        <div className="system-message-body">
          <MdBlock>{text}</MdBlock>
        </div>
      </div>
    );
  }

  const deliveryClass =
    msg.status === "queued"
      ? " message-queued"
      : msg.status === "outcome_unknown"
        ? " message-outcome-unknown"
        : msg.status === "error"
          ? " message-error"
          : "";
  const reportLabel = from?.role === "worker" ? reportKindLabel(msg.reportKind) : undefined;
  const liveBlock = msg.liveThinkingSince != null ? (msg.liveThinking ?? "") : msg.closingThinking;

  const timeTitle = formatFullDateTime(msg.timestamp);

  const settled =
    msg.status === "done" || msg.status === "error" || msg.status === "outcome_unknown";
  const actions = (
    <MessageActions
      msg={msg}
      body={prose}
      canQuote={isUser ? settled && !msg.localCommand && !!body.trim() : segments.length > 0}
      canAside={settled && !pending}
      pending={starting || sending}
      streaming={streaming}
      onQuote={onQuote}
      onAside={onAside}
    />
  );

  return (
    <SessionLinkContext.Provider value={sessionLinks}>
      <TurnRunningContext.Provider value={streaming}>
        <div
          id={`msg-${msg.id}`}
          tabIndex={-1}
          className={`message${isUser ? " message-user" : " message-agent"}${compact ? " message-compact" : ""}${highlight ? " message-highlight" : ""}${asideAnchored ? " message-aside-anchored" : ""}${deliveryClass}`}
        >
          <div className="message-gutter">
            {compact ? null : from ? (
              <div className="avatar-from">{ORIGIN_GLYPH[proxy ? "worker" : from.role]}</div>
            ) : isUser ? (
              <Avatar avatar={user.avatar} name={user.name} color="var(--accent-solid)" size={32} />
            ) : (
              <ReplyAvatar agent={agent} />
            )}
          </div>
          <div className="message-meta">
            {!compact && (
              <div className="message-header">
                {isUser ? (
                  from && onOpenWorkspace && !proxy ? (
                    <button
                      className="message-author from-author"
                      title="Open that session"
                      onClick={() => onOpenWorkspace(from.workspaceId)}
                    >
                      {sender}
                    </button>
                  ) : from ? (
                    <span className="message-author from-author" title={sender}>
                      {sender}
                    </span>
                  ) : (
                    <span className="message-author user-author" title={user.name}>
                      {user.name}
                    </span>
                  )
                ) : (
                  <AgentHeading agent={agent} model={msg.model} effort={msg.effort} />
                )}
                {actions}
              </div>
            )}
            {compact && (
              <div className="compact-header">
                <span className="message-time" title={timeTitle}>
                  {time}
                </span>
                {streaming && <span className="streaming-dot" aria-hidden="true" />}
                {actions}
              </div>
            )}
            {!compact && isUser && (
              <div className="message-status">
                <span className="message-time" title={timeTitle}>
                  {time}
                </span>
                {recipient ? (
                  <span className="message-time">→ {recipient.name}</span>
                ) : showRecipient && !to && hasReply && workspaceId ? (
                  <LegacyRecipient msg={msg} workspaceId={workspaceId} agents={agents} />
                ) : null}
                {proxy && (
                  <span className="message-time">
                    {proxy.mode === "report_challenge" ? "Acceptance" : "Code Blind"} ·{" "}
                    {proxy.round}/{proxy.maxRounds}
                  </span>
                )}
                {reportLabel && (
                  <span className="worker-report-prefix">
                    {reportAuthor && (
                      <>
                        <span className="worker-report-avatar">
                          <AgentAvatar agent={reportAuthor} size={16} inline />
                        </span>
                        <span
                          className="worker-report-agent"
                          style={{ color: agentNameColor(reportAuthor.color) }}
                        >
                          {reportAuthor.name}
                        </span>{" "}
                      </>
                    )}
                    {reportLabel}
                  </span>
                )}
                {(queued || (sending && msg.steering)) && (
                  <QueuedBadge
                    msg={msg}
                    hasDraft={composerHasDraft}
                    onCancel={onCancelQueued}
                    onSteer={
                      workspaceId && steerTurnId && onSteerQueued
                        ? () => onSteerQueued(workspaceId, msg.id, steerTurnId)
                        : undefined
                    }
                    steerPending={steerPending}
                  />
                )}
                {msg.triggerId && (
                  <span className="message-scheduled">
                    <span className="message-scheduled-icon" aria-hidden="true">
                      ⏰
                    </span>
                    <span>Scheduled</span>
                  </span>
                )}
                {!queued && !msg.steering && (
                  <span className="delivery-inline-slot">
                    {msg.status === "outcome_unknown" && (
                      <span className="delivery-inline">Unconfirmed</span>
                    )}
                    {showSending && <PendingDeliveryStatus label="Sending…" />}
                  </span>
                )}
              </div>
            )}
            {!isUser && (
              <MessageStatus
                msg={msg}
                time={compact ? undefined : time}
                timeTitle={compact ? undefined : timeTitle}
                streaming={compact ? false : streaming}
                onOpenContext={onOpenContext && (() => onOpenContext(msg.agentId ?? undefined))}
              />
            )}
          </div>
          <div className="message-body">
            {msg.status === "outcome_unknown" && (
              <div className="delivery-outcome-unknown" role="status">
                {from?.role === "worker"
                  ? "The agent may have received this report. It will not be sent again automatically."
                  : "The agent may still process this message. Check for a reply before sending it again."}
              </div>
            )}

            {msg.forwardRef && (
              <ForwardReference
                forward={msg.forwardRef}
                workspaceId={workspaceId}
                agents={agents}
                onJumpToWorkspaceMessage={onJumpToWorkspaceMessage}
                onJumpToMessage={onJumpToMessage}
                onJumpToAside={onJumpToAside}
              />
            )}

            <MessageAttachments msg={msg} />

            {proxy && (
              <LazyOverlay
                loader={loadReview}
                properties={{ proxy, failed: msg.status === "error" }}
                loading={body}
                error={(retry) => (
                  <button type="button" className="btn-inline" onClick={retry}>
                    Retry review
                  </button>
                )}
              />
            )}
            {isUser
              ? !proxy &&
                body && (
                  <div className="message-content" onCopy={copySelectionAsMarkdown}>
                    {renderMentionContent(body, agents, openMessageRaw)}
                  </div>
                )
              : segments.length > 0 && (
                  <div className="message-content" onCopy={copySelectionAsMarkdown}>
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
                              blocks={segmentBlocks[si]}
                              messageId={msg.id}
                              onCancelSubagent={handleCancelSubagent}
                              onExpand={handleExpand}
                              onLoadDetails={handleLoadDetails}
                              live={si === tailAt ? liveBlock : undefined}
                            />
                          )}
                        </TranscriptChoiceScope>
                      </div>
                    ))}
                  </div>
                )}
            {!isUser && latestSteps && (
              <TranscriptChoiceScope id="steps-checklist">
                <StepsCard steps={latestSteps} streaming={streaming} />
              </TranscriptChoiceScope>
            )}
            {!isUser && (streaming || settled) && (
              <TurnFooter
                compacting={agent?.compacting}
                msg={msg}
                streaming={streaming}
                activity={agent?.activity}
                detailEvents={detailEvents}
              />
            )}
          </div>
        </div>
        {showStarting && (
          <div className="message message-agent message-starting" ref={onStartingRow}>
            <div className="message-gutter">
              <ReplyAvatar agent={target} />
            </div>
            <div className="message-meta">
              <div className="message-header">
                <AgentHeading
                  agent={target}
                  effort={target?.effort ?? target?.effectiveEffort}
                  starting
                />
              </div>
              <MessageStatus msg={{ fast: target?.fast }} starting />
            </div>
          </div>
        )}
      </TurnRunningContext.Provider>
    </SessionLinkContext.Provider>
  );
});
