import { agentMentions } from "../../../shared/mentions";
import { AgentAvatar } from "../workspace/avatar";
import { clipAsidePreview, type AgentInfo, type Workspace } from "../domain/client";
import type { ComposerDraftStore, ComposerDraftTarget } from "./draftStore";
import { trackRegion } from "./regionCapture";
import { SendAvatar } from "./SendAvatar";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../ui/Icon";
import { promoteSelectionLayers } from "../ui/selectionOverlay";
import type { Intent, PickItem } from "./multiSelect";
import type { ViewportRect } from "./regionTypes";
import { formatElapsed, VoiceErrorBanner } from "./VoiceRecorder";
import type { VoiceRecorderController } from "./useVoiceRecorder";

import ask from "./intents/ask.svg";
import adopt from "./intents/adopt.svg";
import revise from "./intents/revise.svg";
import "./SelectionBar.css";

const icons = {
  ask: { src: ask, label: "Ask" },
  adopt: { src: adopt, label: "Adopt" },
  fix: { src: revise, label: "Revise" },
};
const PEN_INTENTS: readonly Intent[] = ["ask", "adopt", "fix"];

function IntentIcon({ intent }: { intent: Intent }) {
  const { src, label } = icons[intent];
  return <img className="pick-intent-icon" src={src} alt={label} draggable={false} />;
}

function IntentButtons({
  selected,
  onSelect,
}: {
  selected: Intent;
  onSelect: (intent: Intent) => void;
}) {
  return (
    <div className="pick-pens" role="group" aria-label="Highlight intent">
      {PEN_INTENTS.map((intent) => (
        <button
          type="button"
          key={intent}
          className="pick-pen-btn"
          aria-label={icons[intent].label}
          title={icons[intent].label}
          aria-pressed={selected === intent}
          onClick={() => onSelect(intent)}
        >
          <IntentIcon intent={intent} />
        </button>
      ))}
    </div>
  );
}

function Thumbnail({ file, alt }: { file: File; alt: string }) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    ref.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <img ref={ref} className="pick-tray-thumb" alt={`Image crop of ${alt}`} title="Image crop" />
  );
}
const MIN_BOX_PX = 10;

// Keyed per pick so trackRegion attaches once on mount (or when region changes)
// instead of tearing down observers and scroll listeners on every parent render.
export const PageBoxStrip = memo(function PageBoxStrip({
  pick,
  editingKey,
  onEdit,
}: {
  pick: PickItem;
  editingKey?: string;
  onEdit?: (key: string) => void;
}) {
  const { key: pickKey, preview, intent, region } = pick;
  const editing = editingKey === pickKey;
  const stripRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (el && region) return trackRegion(el, region);
  }, [region]);

  const vr = region?.viewportRect;
  if (!vr) return null;
  return (
    <button
      type="button"
      ref={stripRef}
      className="page-box-strip"
      aria-label={`Edit selection: ${preview}`}
      aria-pressed={editing}
      disabled={!onEdit}
      data-pick-key={pickKey}
      data-intent={intent}
      data-editing={editing || undefined}
      data-dimmed={(!!editingKey && !editing) || undefined}
      onClick={() => onEdit?.(pickKey)}
      style={
        region?.scrollAnchor
          ? undefined
          : {
              left: `${vr.left}px`,
              top: `${vr.top}px`,
              width: `${vr.width}px`,
              height: `${vr.height}px`,
            }
      }
    />
  );
});

function BoxCaptureOverlay({
  intent,
  onCapture,
}: {
  intent: Intent;
  onCapture: (box: ViewportRect) => void | Promise<void>;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const [box, setBox] = useState<ViewportRect | null>(null);

  useLayoutEffect(() => {
    promoteSelectionLayers();
  }, []);

  const computeBox = (x1: number, y1: number, x2: number, y2: number): ViewportRect => ({
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  });

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();
    e.preventDefault();
    startRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    setBox({ left: e.clientX, top: e.clientY, width: 0, height: 0 });
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {}
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = startRef.current;
    if (!start || start.id !== e.pointerId) return;
    e.preventDefault();
    setBox(computeBox(start.x, start.y, e.clientX, e.clientY));
  };

  const finish = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    const start = startRef.current;
    if (!start || start.id !== e.pointerId) return;
    startRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {}
    const rect = computeBox(start.x, start.y, e.clientX, e.clientY);
    setBox(null);
    if (!commit || rect.width < MIN_BOX_PX || rect.height < MIN_BOX_PX) {
      return;
    }
    const overlay = overlayRef.current;
    if (overlay) overlay.style.pointerEvents = "none";
    void Promise.resolve(onCapture(rect)).finally(() => {
      if (overlay) overlay.style.pointerEvents = "";
    });
  };

  return createPortal(
    <div
      ref={overlayRef}
      popover="manual"
      className="box-capture-overlay"
      role="application"
      aria-label="Select a page region"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finish(e, true)}
      onPointerCancel={(e) => finish(e, false)}
    >
      {box && box.width >= 2 && box.height >= 2 && (
        <div
          className={`box-live-rect intent-${intent}`}
          style={{
            left: `${box.left}px`,
            top: `${box.top}px`,
            width: `${box.width}px`,
            height: `${box.height}px`,
          }}
        >
          <span className="box-tick box-tick-tl" aria-hidden="true" />
          <span className="box-tick box-tick-tr" aria-hidden="true" />
          <span className="box-tick box-tick-bl" aria-hidden="true" />
          <span className="box-tick box-tick-br" aria-hidden="true" />
        </div>
      )}
    </div>,
    document.body,
  );
}

interface SelectionRouting {
  recipient: AgentInfo | null;
  suggestion?: AgentInfo;
  workspace: Workspace;
  asides: Workspace[];
  draftTarget: ComposerDraftTarget;
  store: ComposerDraftStore;
  disabled: boolean;
}

function TrayFooter({
  recipient,
  suggestion,
  workspace,
  asides,
  draftTarget,
  store,
  disabled,
  first,
  onExit,
}: SelectionRouting & { first?: PickItem; onExit: () => void }) {
  const [menu, setMenu] = useState<"recipient" | "room" | null>(null);
  const { text, note, asideScope } = store.getSnapshot();
  const choose = (agent: AgentInfo) => {
    const matches = agentMentions(`${text}\n\n${note}`, workspace.agents);
    const split = text.length + 2;
    let written = text;
    let spoken = note;
    for (const { start, end } of matches.reverse()) {
      if (start < split) written = written.slice(0, start) + "@" + agent.name + written.slice(end);
      else spoken = spoken.slice(0, start - split) + "@" + agent.name + spoken.slice(end - split);
    }
    if (written !== text) store.replaceComposerText(draftTarget, written);
    if (spoken !== note) store.setNote(draftTarget.key, spoken);
    store.setRecipient(draftTarget, matches.length ? null : agent.id);
    setMenu(null);
  };
  const anchor =
    first &&
    workspace.messages.some((m) => m.id === first.messageId) &&
    (!first.sourceWsId || first.sourceWsId === workspace.id) &&
    !asides.some((a) => a.aside?.anchorMessageId === first.messageId) &&
    !(asideScope?.kind === "draft" && asideScope.anchorMessageId === first.messageId)
      ? first.messageId
      : null;
  return (
    <>
      {menu && (
        <div
          className="pick-choices"
          role="group"
          aria-label={menu === "room" ? "Move draft to" : "Recipient"}
        >
          {menu === "recipient" ? (
            workspace.agents.map((a) => (
              <button
                type="button"
                key={a.id}
                aria-pressed={a.id === recipient?.id}
                onClick={() => choose(a)}
              >
                <AgentAvatar agent={a} size={18} />
                {a.name}
              </button>
            ))
          ) : (
            <>
              <button
                type="button"
                disabled={!asideScope}
                onClick={() => store.moveDraft(draftTarget, { kind: "main" })}
              >
                Main
              </button>
              {asides.map((a) => (
                <button
                  type="button"
                  key={a.id}
                  disabled={asideScope?.kind === "live" && asideScope.asideId === a.id}
                  onClick={() => store.moveDraft(draftTarget, { kind: "live", asideId: a.id })}
                >
                  {a.agents.slice(0, 3).map((agent) => (
                    <AgentAvatar key={agent.id} agent={agent} size={18} />
                  ))}
                  <span className="clip">
                    {clipAsidePreview(a.aside?.anchor.content ?? "", 60) || "Aside"}
                  </span>
                </button>
              ))}
              {anchor && (
                <button
                  type="button"
                  onClick={() =>
                    store.moveDraft(draftTarget, { kind: "draft", anchorMessageId: anchor })
                  }
                >
                  New Aside on this message
                </button>
              )}
            </>
          )}
        </div>
      )}
      <div className="pick-tray-foot">
        {recipient && (
          <button
            type="button"
            className="pick-tray-recipient clip"
            aria-expanded={menu === "recipient"}
            onClick={() => setMenu(menu === "recipient" ? null : "recipient")}
          >
            <span className="clip">To {recipient.name}</span>
            <Icon name="chevronDown" className="pick-tray-caret" />
          </button>
        )}
        {suggestion && (
          <button
            type="button"
            className="recipient-chip ghost"
            aria-label={`Switch to ${suggestion.name}`}
            title={`Switch to ${suggestion.name}`}
            onClick={() => choose(suggestion)}
          >
            <Icon name="arrowLeft" />
            <AgentAvatar agent={suggestion} size={18} inline />
            <span className="clip">{suggestion.name}</span>
          </button>
        )}
        <button
          type="button"
          className="pick-btn-attach"
          disabled={disabled || store.isAsideInviting}
          aria-expanded={menu === "room"}
          onClick={() => setMenu(menu === "room" ? null : "room")}
        >
          <span>Move to</span>
          <Icon name="chevronDown" className="pick-tray-caret" />
        </button>
        <button type="button" className="pick-btn-attach" onClick={onExit}>
          Done
        </button>
      </div>
    </>
  );
}

export function SelectionBar({
  picks,
  activeIntent,
  onSelectIntent,
  boxArmed,
  typing,
  onToggleBox,
  onCaptureBox,
  editingPick,
  onCancelEdit,
  adjustEdge,
  onSetAdjustEdge,
  liveExcerpt,
  canUndo,
  onUndo,
  trayOpen,
  onToggleTray,
  onRecolor,
  onRemove,
  onMove,
  onExpand,
  onEditPagePick,
  onJump,
  onClear,
  onExit,
  onType,
  onSendNow,
  pendingBox,
  canSend,
  targetBusy,
  voice,
  annotationNote,
  onClearNote,
  ...routing
}: SelectionRouting & {
  picks: PickItem[];
  activeIntent: Intent;
  onSelectIntent: (intent: Intent) => void;
  boxArmed: boolean;
  typing: boolean;
  onToggleBox: () => void;
  onCaptureBox: (box: ViewportRect) => void | Promise<void>;
  editingPick: PickItem | null;
  onCancelEdit: () => void;
  adjustEdge: "start" | "end" | null;
  onSetAdjustEdge: (edge: "start" | "end" | null) => void;
  liveExcerpt: string | null;
  canUndo: boolean;
  onUndo: () => void;
  trayOpen: boolean;
  onToggleTray: () => void;
  onRecolor: (key: string, intent: Intent) => void;
  onRemove: (key: string) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onExpand: (pick: PickItem, scope: "block" | "message") => void;
  onEditPagePick: (key: string) => void;
  onJump: (pick: PickItem) => void;
  onClear: () => void;
  onExit: () => void;
  onType: () => void;
  onSendNow: () => void;
  pendingBox: boolean;
  canSend: boolean;
  targetBusy?: boolean;
  voice: VoiceRecorderController;

  annotationNote?: string;
  onClearNote?: () => void;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const { store } = routing;
  const slot = useCallback(
    () =>
      store.textareaRef.current?.closest(".input-area")?.querySelector<HTMLElement>(".pick-slot"),
    [store],
  );
  const clampOffset = useCallback(
    (x: number, y: number) => {
      const base = slot()?.getBoundingClientRect();
      const shell = shellRef.current;
      if (!base || !shell) return { x, y };
      const vv = window.visualViewport;
      const width = Math.max(
        ...Array.from(shell.children, (el) => el.getBoundingClientRect().width),
      );
      const left = base.left + (base.width - width) / 2;
      const top = base.bottom - 11 - shell.offsetHeight;
      const minX = (vv?.offsetLeft ?? 0) + 8 - left;
      const maxX = (vv?.offsetLeft ?? 0) + (vv?.width || innerWidth) - 8 - left - width;
      const header = document.querySelector(".chat-header")?.getBoundingClientRect();
      const minY = (header?.bottom ?? vv?.offsetTop ?? 0) + 8 - top;
      return {
        x: Math.round(Math.max(Math.min(0, minX), Math.min(Math.max(0, maxX), x))),
        y: Math.round(Math.min(0, Math.max(minY, y))),
      };
    },
    [slot],
  );

  useLayoutEffect(() => {
    const anchor = slot();
    const shell = shellRef.current;
    if (!anchor || !shell) return;
    // Follow the actual composer through keyboard resizing. Only animate
    // the gap to it, never a second estimate of the keyboard's movement.
    const nativeAnchor =
      window.CSS?.supports?.("width: anchor-size(width)") && CSS.supports("bottom: anchor(bottom)");
    const measure = () => {
      if (!nativeAnchor) {
        const rect = anchor.getBoundingClientRect();
        shell.style.bottom = window.innerHeight - rect.bottom + "px";
        shell.style.left = rect.left + rect.width / 2 + "px";
        shell.style.width = rect.width + "px";
      }
      if (typing) return;
      setDragOffset((prev) => {
        if (!prev.x && !prev.y) return prev;
        const next = clampOffset(prev.x, prev.y);
        return next.x === prev.x && next.y === prev.y ? prev : next;
      });
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(anchor);
    ro?.observe(shell);
    if (anchor.parentElement) ro?.observe(anchor.parentElement);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("scroll", measure);
    };
  }, [clampOffset, slot, typing]);
  const dragRef = useRef<{
    id: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const onGripDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: dragOffset.x,
      origY: dragOffset.y,
    };
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {}
  };

  const onGripMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    e.preventDefault();
    setDragOffset(
      clampOffset(drag.origX + (e.clientX - drag.startX), drag.origY + (e.clientY - drag.startY)),
    );
  };

  const onGripUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {}
  };

  const count = picks.length;
  const note = annotationNote?.trim() ?? "";
  const isRecording = voice.phase === "recording";
  const isTranscribing = voice.phase === "transcribing" || voice.requesting;
  const bare = !isRecording && !isTranscribing && !note && !store.getSnapshot().text.trim();
  const canReview = count > 0 || !!note || isRecording || isTranscribing;
  const trayVisible = trayOpen && canReview;
  const boxLabel = boxArmed ? "Switch to text highlighting" : "Select a page region";
  const cancelLabel = voice.requesting
    ? "Cancel microphone request"
    : isRecording
      ? "Cancel recording"
      : "Cancel transcription";
  const micLabel = isRecording
    ? "Stop and transcribe"
    : isTranscribing
      ? cancelLabel
      : "Record a voice note";
  const sendLabel = isRecording
    ? targetBusy
      ? "Transcribe and queue"
      : "Transcribe and send"
    : targetBusy
      ? "Queue selections"
      : "Send selections";
  const sendEnabled =
    !routing.disabled && !pendingBox && !isTranscribing && (canSend || isRecording);

  const handleSendClick = () => {
    if (isRecording) {
      voice.finish("send");
      return;
    }
    onSendNow();
  };

  const pageRegions = picks.filter((p) => p.region?.viewportRect);

  useLayoutEffect(() => {
    promoteSelectionLayers();
  }, [boxArmed, typing, pageRegions.length]);

  return createPortal(
    <>
      {pageRegions.length > 0 && (
        <div
          popover={typing ? undefined : "manual"}
          className={`page-box-layer${typing ? " is-typing" : ""}`}
          aria-hidden={boxArmed || typing || undefined}
        >
          {pageRegions.map((p) => (
            <PageBoxStrip
              key={p.key}
              pick={p}
              editingKey={editingPick?.key}
              onEdit={boxArmed || typing ? undefined : onEditPagePick}
            />
          ))}
        </div>
      )}

      {boxArmed && <BoxCaptureOverlay intent={activeIntent} onCapture={onCaptureBox} />}

      <div
        ref={shellRef}
        popover={typing ? undefined : "manual"}
        data-ui-busy=""
        className={`pick-shell${typing ? " is-typing" : ""}`}
        role="region"
        aria-label="Selection toolbar"
        onPointerDown={(e) => e.stopPropagation()}
        style={
          typing
            ? undefined
            : {
                transform: `translate3d(${dragOffset.x}px, ${dragOffset.y - 11}px, 0)`,
              }
        }
      >
        <VoiceErrorBanner voice={voice} />
        {trayVisible && (
          <div className="pick-tray" role="region" aria-label="Selections">
            <div className="pick-tray-head">
              <button
                type="button"
                className="pick-tray-btn"
                onClick={onToggleBox}
                aria-label={boxLabel}
                title={boxLabel}
              >
                <Icon name={boxArmed ? "pen" : "box"} />
              </button>
              {canUndo && (
                <button
                  type="button"
                  className="pick-tray-btn"
                  onClick={onUndo}
                  aria-label="Undo last change"
                  title="Undo last change"
                >
                  <Icon name="undo" />
                </button>
              )}
              {count > 0 && (
                <button
                  type="button"
                  className="pick-tray-btn pick-tray-btn-remove"
                  aria-label="Clear all selections"
                  title="Clear all selections"
                  onClick={onClear}
                >
                  <Icon name="trash" />
                </button>
              )}
              <button
                type="button"
                className="pick-tray-btn"
                onClick={onToggleTray}
                aria-label="Collapse selections"
                title="Collapse selections"
              >
                <Icon name="chevronDown" />
              </button>
            </div>
            {count > 0 && (
              <div className="pick-tray-list">
                {picks.map((pick, i) => {
                  const intent = pick.intent;
                  const next = PEN_INTENTS[(PEN_INTENTS.indexOf(intent) + 1) % PEN_INTENTS.length];
                  return (
                    <div key={pick.key} className="pick-tray-item">
                      <button
                        type="button"
                        className="pick-intent-pill"
                        title={`Change to ${icons[next].label}`}
                        aria-label={`${i + 1}. ${icons[intent].label}, change to ${icons[next].label}`}
                        onClick={() => onRecolor(pick.key, next)}
                      >
                        <span className="pick-intent-num">{i + 1}</span>
                        <IntentIcon intent={intent} />
                      </button>
                      {pick.region?.file && (
                        <Thumbnail file={pick.region.file} alt={pick.preview} />
                      )}
                      <button
                        type="button"
                        className="pick-tray-body"
                        onClick={() => onJump(pick)}
                        title={
                          pick.previewId
                            ? "Go to highlighted text"
                            : pick.messageId === "__page__"
                              ? "Go to region and edit selection"
                              : "Go to message and edit selection"
                        }
                      >
                        <span className="pick-tray-preview">{pick.preview}</span>
                        <span className="pick-tray-meta">
                          From {pick.author}
                          {pick.region?.dump && (
                            <span className="pick-tray-capture-tag">
                              {pick.region.file ? " (incl. layout)" : " (layout)"}
                            </span>
                          )}
                        </span>
                      </button>
                      <div className="pick-tray-actions">
                        {pick.kind === "text" && pick.blockPath && (
                          <button
                            type="button"
                            className="pick-tray-text-btn"
                            title="Select the whole block"
                            onClick={() => onExpand(pick, "block")}
                          >
                            Block
                          </button>
                        )}
                        {!pick.previewId &&
                          pick.kind !== "message" &&
                          pick.messageId !== "__page__" && (
                            <button
                              type="button"
                              className="pick-tray-text-btn"
                              title="Select the whole message"
                              onClick={() => onExpand(pick, "message")}
                            >
                              Message
                            </button>
                          )}
                        <button
                          type="button"
                          className="pick-tray-btn"
                          title="Move up"
                          aria-label={`Move selection ${i + 1} up`}
                          disabled={i === 0}
                          onClick={() => onMove(i, -1)}
                        >
                          <Icon name="chevronUp" />
                        </button>
                        <button
                          type="button"
                          className="pick-tray-btn"
                          title="Move down"
                          aria-label={`Move selection ${i + 1} down`}
                          disabled={i === count - 1}
                          onClick={() => onMove(i, 1)}
                        >
                          <Icon name="chevronDown" />
                        </button>
                        <button
                          type="button"
                          className="pick-tray-btn pick-tray-btn-remove"
                          title="Remove selection"
                          aria-label={`Remove selection ${i + 1}`}
                          onClick={() => onRemove(pick.key)}
                        >
                          <Icon name="close" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {(note || isRecording || isTranscribing) && (
              <div className="pick-tray-voice">
                <Icon name="mic" />
                <span className="pick-tray-voice-text">
                  {isRecording
                    ? formatElapsed(voice.elapsedSec)
                    : voice.requesting
                      ? "Waiting for microphone…"
                      : isTranscribing
                        ? "Transcribing…"
                        : note}
                </span>
                {isRecording || isTranscribing ? (
                  <button
                    type="button"
                    className="pick-tray-btn pick-tray-btn-remove"
                    onClick={voice.cancel}
                    title={cancelLabel}
                    aria-label={cancelLabel}
                  >
                    <Icon name="close" />
                  </button>
                ) : (
                  onClearNote && (
                    <button
                      type="button"
                      className="pick-tray-btn pick-tray-btn-remove"
                      aria-label="Remove voice note"
                      title="Remove voice note"
                      onClick={onClearNote}
                    >
                      <Icon name="close" />
                    </button>
                  )
                )}
              </div>
            )}
            <TrayFooter
              {...routing}
              disabled={routing.disabled || pendingBox}
              first={picks[0]}
              onExit={onExit}
            />
          </div>
        )}

        <div
          data-bare={bare || undefined}
          className={`pick-bar${editingPick ? " is-editing" : ""}${liveExcerpt ? " is-painting" : ""}${boxArmed ? " is-box-armed" : ""}`}
        >
          <button
            type="button"
            className="pick-dock-grip"
            aria-label="Move toolbar"
            disabled={typing}
            title={typing ? undefined : "Drag to move"}
            onPointerDown={onGripDown}
            onPointerMove={onGripMove}
            onPointerUp={onGripUp}
            onPointerCancel={onGripUp}
          >
            <span className="pick-grip-dots" aria-hidden="true" />
          </button>

          {liveExcerpt ? (
            <>
              <button
                type="button"
                className="pick-dock-icon"
                aria-label="Exit selection mode"
                title="Exit selection mode"
                onClick={onExit}
              >
                <Icon name="close" />
              </button>
              <div className="pick-live-preview" aria-live="polite">
                <span className="pick-live-text">{liveExcerpt}</span>
                <span className={`pick-live-caret intent-${activeIntent}`} aria-hidden="true" />
              </div>
              <IntentIcon intent={activeIntent} />
              <button
                type="button"
                className="pick-btn-send"
                disabled={!sendEnabled}
                aria-label={sendLabel}
                title={sendLabel}
                onClick={handleSendClick}
              >
                <Icon name={targetBusy ? "queue" : "up"} />
                <SendAvatar agent={routing.recipient} />
              </button>
            </>
          ) : editingPick ? (
            adjustEdge ? (
              <>
                <button
                  type="button"
                  className="pick-dock-icon"
                  aria-label="Back to editing"
                  title="Back to editing"
                  onClick={() => onSetAdjustEdge(null)}
                >
                  <Icon name="chevronLeft" />
                </button>
                <div className="pick-pens">
                  <button
                    type="button"
                    className={`pick-adjust-btn${adjustEdge === "start" ? " is-active" : ""}`}
                    aria-pressed={adjustEdge === "start"}
                    title="Tap text to set the start"
                    onClick={() => onSetAdjustEdge("start")}
                  >
                    Start
                  </button>
                  <button
                    type="button"
                    className={`pick-adjust-btn${adjustEdge === "end" ? " is-active" : ""}`}
                    aria-pressed={adjustEdge === "end"}
                    title="Tap text to set the end"
                    onClick={() => onSetAdjustEdge("end")}
                  >
                    End
                  </button>
                </div>
                <button
                  type="button"
                  className="pick-dock-done"
                  aria-label="Finish adjusting"
                  title="Finish adjusting"
                  onClick={() => onSetAdjustEdge(null)}
                >
                  <Icon name="check" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="pick-dock-icon"
                  aria-label="Back to highlighting"
                  title="Back to highlighting"
                  onClick={onCancelEdit}
                >
                  <Icon name="chevronLeft" />
                </button>
                <IntentButtons
                  selected={editingPick.intent}
                  onSelect={(intent) => onRecolor(editingPick.key, intent)}
                />
                {editingPick.anchor && (
                  <button
                    type="button"
                    className="pick-dock-text"
                    onClick={() => onSetAdjustEdge("end")}
                  >
                    Adjust
                  </button>
                )}
                <button
                  type="button"
                  className="pick-dock-icon pick-dock-danger"
                  aria-label="Remove selection"
                  title="Remove selection"
                  onClick={() => onRemove(editingPick.key)}
                >
                  <Icon name="close" />
                </button>
                <button
                  type="button"
                  className="pick-dock-done"
                  aria-label="Finish editing"
                  title="Finish editing"
                  onClick={onCancelEdit}
                >
                  <Icon name="check" />
                </button>
              </>
            )
          ) : (
            <>
              <button
                type="button"
                className="pick-dock-icon"
                aria-label={boxArmed ? "Exit box selection" : "Exit selection mode"}
                title={boxArmed ? "Exit box selection (Esc)" : "Exit selection mode (Esc)"}
                onClick={boxArmed ? onToggleBox : onExit}
              >
                <Icon name="close" />
              </button>
              <IntentButtons selected={activeIntent} onSelect={onSelectIntent} />
              <button
                type="button"
                className={`pick-dock-icon pick-dock-box${boxArmed ? " is-active" : ""}`}
                aria-pressed={boxArmed}
                aria-label="Box selection"
                title={`${boxLabel} (B)`}
                onClick={onToggleBox}
              >
                <Icon name="box" />
              </button>
              <button
                type="button"
                className={`pick-count-btn${count > 0 || note.length > 0 ? " has-picks" : ""}`}
                aria-expanded={trayVisible}
                aria-label={`Review selections (${count})`}
                title={trayVisible ? "Collapse selections" : "Review selections"}
                disabled={!canReview}
                onClick={onToggleTray}
              >
                <span className="pick-count-num">{count}</span>
                <Icon
                  name={trayVisible ? "chevronDown" : "chevronUp"}
                  className="pick-count-caret"
                />
              </button>
              <button
                type="button"
                className="pick-dock-icon pick-dock-keyboard"
                aria-pressed={typing}
                aria-label="Type a note"
                title="Type a note"
                disabled={routing.disabled || isRecording || isTranscribing}
                onClick={onType}
              >
                <Icon name="keyboard" />
              </button>
              <button
                type="button"
                className={`pick-dock-mic${isRecording ? " is-recording" : ""}${isTranscribing ? " is-transcribing" : ""}${note ? " has-note" : ""}`}
                onClick={() => {
                  if (isRecording) voice.finish("draft");
                  else if (isTranscribing) voice.cancel();
                  else voice.start();
                }}
                disabled={routing.disabled && !isRecording && !isTranscribing}
                aria-label={micLabel}
                title={micLabel}
              >
                {isRecording ? (
                  <>
                    <span className="voice-dot" aria-hidden="true" />
                    <span className="pick-mic-timer">{formatElapsed(voice.elapsedSec)}</span>
                  </>
                ) : isTranscribing ? (
                  <span className="spinner" aria-hidden="true" />
                ) : (
                  <Icon name="mic" />
                )}
              </button>
              <button
                type="button"
                className="pick-btn-send"
                disabled={!sendEnabled}
                aria-label={sendLabel}
                title={sendLabel}
                onClick={handleSendClick}
              >
                <Icon name={targetBusy ? "queue" : "up"} />
                <SendAvatar agent={routing.recipient} />
              </button>
            </>
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}

export function AttachedPicksBar({
  picks,
  note,
  onRemove,
  onClear,
  onPickMore,
}: {
  picks: PickItem[];
  note: string;
  onRemove: (key: string) => void;
  onClear: () => void;
  onPickMore: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="attached-picks-bar" role="region" aria-label="Draft selections">
      <div className="attached-picks-row">
        <button
          type="button"
          className="attached-picks-summary"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="attached-picks-nibs" aria-hidden="true">
            {picks.slice(0, 6).map((p) => (
              <span key={p.key} className={`attached-nib intent-${p.intent ?? "ask"}`} />
            ))}
          </span>
          <span className="attached-picks-title">
            {picks.length
              ? `${picks.length} ${picks.length === 1 ? "selection" : "selections"}`
              : ""}
            {note && (picks.length ? " · Voice note" : "Voice note")}
          </span>
          <Icon name={expanded ? "chevronDown" : "chevron"} className="attached-picks-chevron" />
        </button>
        <div className="attached-picks-head-actions">
          <button
            type="button"
            className="attached-picks-action"
            onClick={onPickMore}
            title="Edit selections"
            aria-label="Edit selections"
          >
            <Icon name="pen" />
          </button>
          <button
            type="button"
            className="attached-picks-action"
            onClick={onClear}
            title="Remove all selections from draft"
            aria-label="Remove all selections from draft"
          >
            <Icon name="trash" />
          </button>
        </div>
      </div>
      {expanded && (
        <div className="attached-picks-list">
          {note && <div className="attached-pick-text">{note}</div>}
          {picks.map((pick, i) => (
            <div key={pick.key} className="attached-pick-chip">
              <span className={`attached-chip-dot intent-${pick.intent ?? "ask"}`} />
              <span className="attached-pick-text" title={`${pick.author}: ${pick.preview}`}>
                {pick.preview}
              </span>
              <button
                type="button"
                className="attached-pick-remove"
                title="Remove selection"
                aria-label={`Remove selection ${i + 1}`}
                onClick={() => onRemove(pick.key)}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
