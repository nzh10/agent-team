import { type AgentInfo, type AsideJumpTarget, type Message } from "../domain/client";

export type { AsideJumpTarget } from "../domain/client";
import { Icon } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";
import { Avatar } from "../workspace/avatar";
import { CopyButton } from "./markdown";

export function MessageActions({
  msg,
  body,
  canQuote,
  canAside = false,
  pending,
  streaming,
  onQuote,
  onAside,
}: {
  msg: Message;
  body: string;
  canQuote: boolean;
  canAside?: boolean;
  pending: boolean;
  streaming: boolean;
  onQuote?: (msg: Message) => void;
  onAside?: (msg: Message, anchorRect?: DOMRect) => void;
}) {
  const quoteButton =
    canQuote && onQuote ? (
      <button
        type="button"
        className="btn-quote"
        {...telemetryTarget("chat.quote")}
        aria-label="Quote this message"
        title="Quote this message"
        onClick={() => onQuote(msg)}
      >
        ↩
      </button>
    ) : null;
  const copyBody =
    (msg.status === "done" || msg.status === "error" || msg.status === "outcome_unknown") &&
    body.trim();
  const asideButton =
    canAside && onAside ? (
      <button
        type="button"
        className="btn-aside"
        aria-label="Ask aside"
        title="Ask aside"
        onClick={(e) => onAside(msg, e.currentTarget.getBoundingClientRect())}
      >
        <Icon name="aside" />
      </button>
    ) : null;
  // Keep the timestamp and the delivery label in place until the copy action mounts.
  const reserveCopy = pending && body.trim();
  return !streaming && (quoteButton || copyBody || reserveCopy || asideButton) ? (
    <div className="message-actions">
      {quoteButton}
      {copyBody && (
        <CopyButton className="btn-copy-message" label="Copy message" text={() => body} />
      )}
      {asideButton}
    </div>
  ) : null;
}

export function ForwardReference({
  forward,
  workspaceId,
  agents,
  onJumpToWorkspaceMessage,
  onJumpToMessage,
  onJumpToAside,
}: {
  forward: NonNullable<Message["forwardRef"]>;
  workspaceId?: string;
  agents: AgentInfo[];
  onJumpToWorkspaceMessage?: (workspaceId: string, messageId: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToAside?: (target: AsideJumpTarget) => void;
}) {
  const sourceId = forward?.workspaceId;
  const crossSession = Boolean(sourceId && sourceId !== workspaceId);
  const asideId = forward.asideId;
  const sources = forward.sources?.length ? forward.sources : null;
  // The quoted reply keeps its own id: `forward.messageId` is the reply
  // (or, on older frames, the anchor with the reply only in `sources[0]`).
  // Never overwrite it with the anchor id; the anchor travels separately
  // as the parent fallback landing row.
  const asideMessageId = asideId
    ? forward.messageId && forward.messageId !== forward.anchorMessageId
      ? forward.messageId
      : sources?.[0]?.messageId
    : undefined;
  const targetMessageId = forward.anchorMessageId ?? asideMessageId ?? forward.messageId;
  const canJumpAside = Boolean(
    asideId &&
    (asideMessageId || targetMessageId) &&
    (onJumpToAside || (!crossSession && onJumpToMessage)),
  );
  const canJumpStandard = Boolean(
    !asideId && forward?.messageId && (crossSession ? onJumpToWorkspaceMessage : onJumpToMessage),
  );
  const jump = canJumpAside || canJumpStandard;
  const ForwardRef = jump ? "button" : "div";

  const sourcesLabel = sources
    ? sources
        .map((s) => (s.contextMode === "fork" ? `${s.agentName} (fork)` : s.agentName))
        .join(", ")
    : "";
  const ariaAuthor = sources ? `Aside: ${sourcesLabel}` : forward.fromAgent;
  const singleSourcePrefix =
    sources?.length === 1 && sources[0].agentName ? `${sources[0].agentName}: ` : "";
  const previewText =
    singleSourcePrefix && forward.preview.startsWith(singleSourcePrefix)
      ? forward.preview.slice(singleSourcePrefix.length)
      : forward.preview;

  const handleClick = () => {
    if (asideId && (asideMessageId || targetMessageId)) {
      if (onJumpToAside) {
        // The shell resolves the root session from the aside record;
        // `sourceId` here is the aside workspace, never the root.
        onJumpToAside({
          rootWorkspaceId: "",
          messageId: targetMessageId,
          asideId,
          ...(asideMessageId && { asideMessageId }),
        });
      } else if (!crossSession) {
        onJumpToMessage?.(targetMessageId);
      }
      return;
    }
    if (!forward.messageId) return;
    if (crossSession && sourceId) onJumpToWorkspaceMessage?.(sourceId, forward.messageId);
    else onJumpToMessage?.(forward.messageId);
  };

  return (
    <ForwardRef
      className="forward-ref"
      {...(jump && {
        type: "button" as const,
        title: asideId ? "Jump to quoted aside reply" : "Jump to quoted message",
        ...telemetryTarget("chat.quote_jump"),
        "aria-label": `Jump to quoted message from ${ariaAuthor}: ${previewText}`,
        onClick: handleClick,
      })}
    >
      <span className="forward-ref-icon">↩</span>
      {sources && <span className="forward-ref-kind">Aside</span>}
      <span className="forward-ref-agent">
        {sources ? (
          <>
            <span className="forward-ref-avatars">
              {sources.slice(0, 4).map((s) => (
                <Avatar
                  key={s.messageId}
                  avatar={s.agentAvatar ?? s.agentName.slice(0, 1)}
                  color={agents.find((a) => a.name === s.agentName)?.color ?? "transparent"}
                  name={s.agentName}
                  size={16}
                  inline
                />
              ))}
            </span>
            <span className="forward-ref-names">
              {sources.map((s, i) => (
                <span key={s.messageId} className="forward-ref-source">
                  {i > 0 && ", "}
                  {s.agentName}
                  {s.contextMode === "fork" && (
                    <>
                      {" "}
                      <span className="forward-ref-mod">(fork)</span>
                    </>
                  )}
                </span>
              ))}
            </span>
          </>
        ) : (
          <>
            <Avatar
              avatar={forward.fromAvatar}
              color={
                (!crossSession && agents.find((a) => a.name === forward.fromAgent)?.color) ||
                "transparent"
              }
              name={forward.fromAgent}
              size={16}
            />
            {forward.fromAgent}
          </>
        )}
      </span>
      <span className="clip forward-ref-preview">{previewText}</span>
    </ForwardRef>
  );
}
