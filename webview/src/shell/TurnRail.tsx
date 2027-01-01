import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { asideTopic } from "../../../shared/aside";
import { agentPreview, replyPreview, userPreview } from "../../../shared/reply-preview";
import { isTurnInput, transcriptTurns } from "../../../shared/turns";
import type { TurnDescriptor } from "../../../shared/ws-protocol";
import { AsideAvatars, asideBundle } from "../chat/asideSummary";
import type { AsideQuoteSource, Message, Workspace } from "../domain/client";
import { useConnectionStatus, useServerClient, useServerSelector } from "../state/serverContext";
import { formatMessageTime } from "../ui/format";
import { Icon } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";
import { rememberReadingPosition } from "../viewport/readingAnchor";
import type { TranscriptReader } from "../viewport/transcriptReader";
import { isAtBottom } from "../viewport/viewportHeal";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import MobileTimeMachine, { TurnScale } from "./MobileTimeMachine";
import "./time-machine.css";

const DESKTOP_MIN_TURNS = 12;
const TRACK_PAD_Y = 24;
const WHEEL_STEP_PX = 28;
const WHEEL_IDLE_MS = 250;
const SCROLL_REVEAL_MS = 1400;
const CARD_DWELL_MS = 90;

export interface DesktopAnchor {
  left: number;
  top: number;
  height: number;
  tall: boolean;
}

export interface RailProps {
  workspace: Workspace;
  asideByAnchor: Map<string, Workspace>;
  column: RefObject<HTMLDivElement | null>;
  lane: RefObject<HTMLDivElement | null>;
  scroller: RefObject<HTMLDivElement | null>;
  pendingJump: boolean;
  startJump: TranscriptReader["startJump"];
  onQuote: (message: Message) => void;
  onQuoteAside: (aside: Workspace, sources: AsideQuoteSource[]) => void;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

export default function TurnRail({
  phone,
  anchor,
  workspace,
  scroller,
  asideByAnchor,
  pendingJump,
  startJump,
  onQuote,
  onQuoteAside,
}: RailProps & { phone: boolean; anchor: DesktopAnchor | null }) {
  const { id, messages, hasMore, hasNewer, messagesEpoch } = workspace;
  const { connected, snapshotReady, connectionEpoch } = useConnectionStatus();
  const client = useServerClient();
  const user = useServerSelector((s) => s.user);
  const needsHistory = Boolean(hasMore || hasNewer);
  const [history, setHistory] = useState<TurnDescriptor[]>();
  useEffect(() => {
    setHistory(undefined);
    if (needsHistory && connected && snapshotReady && messagesEpoch === connectionEpoch)
      return client.listTurns(id, setHistory);
  }, [client, id, needsHistory, connected, snapshotReady, messagesEpoch, connectionEpoch]);

  const { inputs, replies } = useMemo(() => transcriptTurns(messages), [messages]);
  // Loaded rows are a contiguous window. Prefix covers older turns; suffix
  // covers newer turns when viewing a detached historical window (`hasNewer`).
  const firstInputId = inputs[0]?.id;
  const lastInputId = inputs.at(-1)?.id;
  const prefix = useMemo(() => {
    if (!hasMore || !history) return [];
    if (!firstInputId) return history;
    const first = history.findIndex((turn) => turn.inputId === firstInputId);
    return first < 0 ? [] : history.slice(0, first);
  }, [history, hasMore, firstInputId]);
  const suffix = useMemo(() => {
    if (!hasNewer || !history || !lastInputId) return [];
    const last = history.findIndex((turn) => turn.inputId === lastInputId);
    return last < 0 ? [] : history.slice(last + 1);
  }, [history, hasNewer, lastInputId]);
  const historyById = useMemo(() => {
    if (!history) return undefined;
    return new Map(history.map((turn) => [turn.inputId, turn]));
  }, [history]);
  const ids = useMemo(
    () => [
      ...prefix.map((t) => t.inputId),
      ...inputs.map((m) => m.id),
      ...suffix.map((t) => t.inputId),
    ],
    [prefix, inputs, suffix],
  );
  const count = ids.length;
  const historyReady = (!hasMore && !hasNewer) || history !== undefined;
  const historyFraction = prefix.length / Math.max(1, count);
  const loadedSpanFraction = Math.max(1, inputs.length) / Math.max(1, count);

  const [active, setActive] = useState<string>();
  const [scrollState, setScrollState] = useState<{
    fraction: number;
    tail: boolean;
    scrolling: boolean;
  }>({ fraction: 1, tail: true, scrolling: false });
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [pointerIndex, setPointerIndex] = useState<number | null>(null);
  const [cursorLocalY, setCursorLocalY] = useState<number | null>(null);
  const [trackTop, setTrackTop] = useState(0);
  const trackRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const dwellTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const leaveDelay = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scrollTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Piecewise anchor set by wheel/touchpad so subsequent pointer motion continues
  // smoothly from the scrolled turn instead of snapping back to absolute Y.
  const wheelAnchor = useRef<{ y: number; index: number } | null>(null);
  const wheelAccum = useRef(0);
  const lastWheelAt = useRef(0);
  const lastPointerY = useRef<number | null>(null);
  useEffect(
    () => () => {
      clearTimeout(dwellTimer.current);
      clearTimeout(leaveDelay.current);
      clearTimeout(scrollTimer.current);
    },
    [],
  );

  const trackHeight = anchor?.height ?? 0;
  const usableHeight = Math.max(1, trackHeight - TRACK_PAD_Y * 2);
  const showDesktop =
    !phone &&
    anchor !== null &&
    (hasMore || hasNewer ? count >= 4 : anchor.tall && count >= DESKTOP_MIN_TURNS);

  const yForFraction = (fraction: number) => TRACK_PAD_Y + clamp(fraction, 0, 1) * usableHeight;
  const yForIndex = (index: number) => yForFraction(count <= 1 ? 1 : index / (count - 1));

  const hide = () => {
    clearTimeout(dwellTimer.current);
    clearTimeout(leaveDelay.current);
    wheelAnchor.current = null;
    wheelAccum.current = 0;
    lastPointerY.current = null;
    setCursorLocalY(null);
    setPointerIndex(null);
    setHoverIndex(null);
  };

  const syncTrackTop = () => {
    const top = trackRef.current?.getBoundingClientRect().top;
    if (top != null) setTrackTop(top);
  };

  useLayoutEffect(() => {
    if (showDesktop) syncTrackTop();
  }, [showDesktop, anchor]);

  const localYFromClientY = (clientY: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect) return TRACK_PAD_Y;
    return clamp(clientY - rect.top, TRACK_PAD_Y, TRACK_PAD_Y + usableHeight);
  };

  const indexFromClientY = (clientY: number) => {
    if (count <= 1) return 0;
    const localY = localYFromClientY(clientY);
    const pinned = wheelAnchor.current;
    if (!pinned) {
      const fraction = clamp((localY - TRACK_PAD_Y) / usableHeight, 0, 1);
      return Math.round(fraction * (count - 1));
    }
    const dy = localY - pinned.y;
    if (dy === 0) return pinned.index;
    const room = dy < 0 ? pinned.y - TRACK_PAD_Y : TRACK_PAD_Y + usableHeight - pinned.y;
    const span = dy < 0 ? pinned.index : count - 1 - pinned.index;
    if (room <= 0 || span <= 0) return pinned.index;
    const fraction = clamp(Math.abs(dy) / room, 0, 1);
    return clamp(pinned.index + Math.sign(dy) * Math.round(span * fraction), 0, count - 1);
  };

  const showIndex = (index: number, dwell = false) => {
    if (count === 0) return;
    const clamped = clamp(index, 0, count - 1);
    clearTimeout(leaveDelay.current);
    syncTrackTop();
    setPointerIndex(clamped);
    clearTimeout(dwellTimer.current);
    if (!dwell || hoverIndex === null) {
      setHoverIndex(clamped);
      return;
    }
    if (clamped === hoverIndex) return;
    dwellTimer.current = setTimeout(() => {
      if (!trackRef.current?.isConnected) return;
      syncTrackTop();
      setHoverIndex(clamp(clamped, 0, count - 1));
    }, CARD_DWELL_MS);
  };

  const readingTurn = () => {
    const host = scroller.current;
    if (!host) return;
    if (host.scrollHeight - host.clientHeight - host.scrollTop < 2) {
      return inputs.at(-1)?.id ?? prefix.at(-1)?.inputId;
    }
    const position = rememberReadingPosition(host, false);
    if (position.following || !position.id) return;
    const rowId = position.id.slice(4);
    const first = messages.findIndex((m) => m.id === rowId);
    for (let i = first; i >= 0; i--) {
      const m = messages[i];
      if (m.replyTo || isTurnInput(m, messages[i + 1])) {
        return m.replyTo ?? m.id;
      }
    }
    return prefix.at(-1)?.inputId ?? firstInputId;
  };

  const syncScroll = useEffectEvent((fromScroll: boolean) => {
    const host = scroller.current;
    if (!host) return;
    setActive(readingTurn());
    const range = host.scrollHeight - host.clientHeight;
    const tail = !hasNewer && (range <= 0 || isAtBottom(host));
    const local = range > 0 ? clamp(host.scrollTop / range, 0, 1) : 1;
    const fraction = tail ? 1 : historyFraction + local * loadedSpanFraction;
    if (fromScroll) {
      clearTimeout(scrollTimer.current);
      scrollTimer.current = setTimeout(() => {
        setScrollState((prev) => (prev.scrolling ? { ...prev, scrolling: false } : prev));
      }, SCROLL_REVEAL_MS);
    }
    setScrollState((prev) => {
      const scrolling = fromScroll ? !tail : prev.scrolling && !tail;
      return prev.tail === tail &&
        prev.scrolling === scrolling &&
        Math.abs(prev.fraction - fraction) < 0.002
        ? prev
        : { fraction, tail, scrolling };
    });
  });

  useLayoutEffect(() => {
    const host = scroller.current;
    if (!showDesktop || !host) return;
    syncScroll(false);
    const onScroll = () => syncScroll(true);
    host.addEventListener("scroll", onScroll, { passive: true });
    return () => host.removeEventListener("scroll", onScroll);
  }, [showDesktop, scroller, firstInputId, count, historyFraction]);

  // Keep preview scrolled to top when switching turns without remounting the card.
  const clampedHoverIndex =
    hoverIndex !== null && count > 0 ? clamp(hoverIndex, 0, count - 1) : null;
  const hoverId = clampedHoverIndex !== null ? ids[clampedHoverIndex] : undefined;
  useLayoutEffect(() => {
    if (previewRef.current) previewRef.current.scrollTop = 0;
  }, [hoverId]);

  // Wheel over the track fine-steps turns without moving the transcript.
  const handleWheel = useEffectEvent((e: WheelEvent) => {
    if (!showDesktop) return;
    e.preventDefault();
    clearTimeout(dwellTimer.current);
    clearTimeout(leaveDelay.current);
    const now = Date.now();
    const raw = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 240 : e.deltaY;
    if (!raw) return;
    if (
      now - lastWheelAt.current > WHEEL_IDLE_MS ||
      Math.sign(raw) !== Math.sign(wheelAccum.current)
    )
      wheelAccum.current = 0;
    lastWheelAt.current = now;

    let steps = 0;
    if (wheelAccum.current === 0 && Math.abs(raw) >= 60 && Math.abs(raw) <= 160) {
      steps = Math.sign(raw);
    } else {
      wheelAccum.current += raw;
      steps = Math.trunc(wheelAccum.current / WHEEL_STEP_PX);
      wheelAccum.current -= steps * WHEEL_STEP_PX;
      steps = clamp(steps, -5, 5);
    }
    if (!steps) return;
    const localY = localYFromClientY(e.clientY);
    const base = clampedHoverIndex ?? indexFromClientY(e.clientY);
    const next = clamp(base + steps, 0, count - 1);
    wheelAnchor.current = { y: localY, index: next };
    setCursorLocalY(localY);
    showIndex(next);
  });

  useEffect(() => {
    const el = trackRef.current;
    if (!showDesktop || !el) return;
    const listener = (e: WheelEvent) => handleWheel(e);
    el.addEventListener("wheel", listener, { passive: false });
    return () => el.removeEventListener("wheel", listener);
  }, [showDesktop]);

  const go = (msgId: string, asideId?: string, label?: string) => {
    hide();
    startJump(id, msgId, false, { asideId, turn: label ? { label } : {} });
  };
  const quote = (msgId: string, loaded?: Message) => {
    hide();
    if (loaded) {
      onQuote(loaded);
      return;
    }
    startJump(id, msgId, false, { turn: { quote: onQuote } });
  };
  const preview = (turnId: string) => {
    const input = inputs.find((m) => m.id === turnId);
    const remote = historyById?.get(turnId);
    const reply = replies.get(turnId);
    const replyId = reply?.id ?? remote?.replyId;
    const agent = workspace.agents.find((a) => a.id === (reply?.agentId ?? remote?.agentId));
    const sender = input?.from?.name ?? remote?.senderName;
    const turnIdx = ids.indexOf(turnId);
    const label = historyReady && turnIdx >= 0 ? `${turnIdx + 1} / ${count}` : undefined;
    if (!input && !remote) return null;
    return (
      <>
        <TurnExcerpt
          author={
            sender ? (
              <b className="clip">{sender}</b>
            ) : (
              <Avatar
                avatar={user.avatar}
                name={user.name}
                size={18}
                color="var(--accent)"
                inline
              />
            )
          }
          timestamp={input?.timestamp ?? remote?.timestamp}
          text={input ? userPreview(input) : remote?.userPreview}
          onJump={() => go(turnId, undefined, label)}
          quoteLabel="Quote prompt"
          onQuote={() => quote(turnId, input)}
        />
        {replyId && (
          <TurnExcerpt
            reply
            author={
              <>
                {agent && <AgentAvatar agent={agent} size={18} inline />}
                <b className="clip">{agent?.name ?? "Agent"}</b>
              </>
            }
            timestamp={reply?.timestamp ?? remote?.replyTimestamp}
            text={reply ? agentPreview(reply) : remote?.agentPreview}
            onJump={() => go(replyId, undefined, label)}
            quoteLabel="Quote reply"
            onQuote={reply?.status === "streaming" ? undefined : () => quote(replyId, reply)}
          />
        )}
        {[turnId, replyId].map((anchorId) => {
          if (!anchorId) return null;
          const thread = asideByAnchor.get(anchorId);
          if (!thread?.aside) return null;
          const bundle = asideBundle(thread);
          const { topicPreview, latestPreview, turnCount } = thread.aside;
          const topic =
            topicPreview || (!thread.hasMore && asideTopic(thread.messages)) || latestPreview;
          return (
            <TurnExcerpt
              key={thread.id}
              author={
                <>
                  <AsideAvatars agents={thread.agents} />
                  <b>Aside</b>
                  {turnCount > 0 && (
                    <span className="clip turn-count">
                      {turnCount} {turnCount === 1 ? "turn" : "turns"}
                    </span>
                  )}
                </>
              }
              timestamp={thread.lastMessageAt}
              text={topic ? replyPreview(topic, topic) : "Open aside"}
              onJump={() => go(anchorId, thread.id, label)}
              quoteIcon={bundle.icon}
              quoteLabel={bundle.sources.length ? bundle.label : undefined}
              onQuote={() => {
                hide();
                onQuoteAside(thread, bundle.sources);
              }}
            />
          );
        })}
      </>
    );
  };

  const turnIds = () => ids;
  if (phone && (count >= 4 || hasMore || hasNewer))
    return (
      <MobileTimeMachine
        scroller={scroller}
        ready={!pendingJump && count >= 4 && historyReady}
        historyFraction={historyFraction}
        loadedSpanFraction={loadedSpanFraction}
        hasNewer={!!hasNewer}
        turns={turnIds}
        readingTurn={readingTurn}
        preview={preview}
        go={go}
      />
    );
  if (!showDesktop || !anchor) return null;

  const activeIndex = active ? ids.indexOf(active) : -1;
  const resolvedActiveIndex = activeIndex >= 0 ? activeIndex : count - 1;
  const readingY = yForFraction(scrollState.fraction);
  const visualIndex =
    pointerIndex !== null && count > 0 ? clamp(pointerIndex, 0, count - 1) : clampedHoverIndex;
  const progressY = visualIndex !== null ? yForIndex(visualIndex) : readingY;
  const visualY = visualIndex !== null ? (cursorLocalY ?? yForIndex(visualIndex)) : null;
  const hoverY = clampedHoverIndex !== null ? (cursorLocalY ?? yForIndex(clampedHoverIndex)) : null;
  const mode: "tail" | "scroll" | "idle" | "scrub" =
    visualIndex !== null
      ? "scrub"
      : scrollState.tail
        ? "tail"
        : scrollState.scrolling
          ? "scroll"
          : "idle";
  const gripY = visualY ?? readingY;
  const hoverCenter = hoverY !== null ? trackTop + hoverY : 0;
  const card = hoverId ? preview(hoverId) : null;
  const isCurrentHover = hoverId !== undefined && hoverId === active;

  const handleTrackPointer = (clientY: number, movementX = 0, isMove = false) => {
    // Ignore Chromium's synthetic zero-delta hit-test pointermove over a stationary
    // cursor so keyboard navigation on the rail is never yanked back.
    if (isMove && lastPointerY.current === clientY && movementX === 0) return;
    lastPointerY.current = clientY;
    const localY = localYFromClientY(clientY);
    if (wheelAnchor.current) setCursorLocalY(localY);
    // Protect leftward movement reaching into the preview card (Alma PM-201).
    showIndex(indexFromClientY(clientY), movementX <= -2);
  };

  return (
    <nav
      className="time-machine"
      aria-label="Time machine"
      data-mode={mode}
      style={
        {
          left: anchor.left,
          top: anchor.top,
          height: anchor.height,
          "--progress": `${progressY}px`,
          "--grip-y": `${gripY}px`,
        } as CSSProperties
      }
      onPointerEnter={() => clearTimeout(leaveDelay.current)}
      onPointerLeave={() => {
        clearTimeout(dwellTimer.current);
        clearTimeout(leaveDelay.current);
        leaveDelay.current = setTimeout(hide, 140);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) hide();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") hide();
      }}
    >
      <div
        className="turn-ticks"
        ref={trackRef}
        role="slider"
        aria-label="Time machine"
        aria-orientation="vertical"
        aria-valuemin={1}
        aria-valuemax={count}
        aria-valuenow={(clampedHoverIndex ?? resolvedActiveIndex) + 1}
        aria-valuetext={
          historyReady
            ? `Turn ${(clampedHoverIndex ?? resolvedActiveIndex) + 1} of ${count}`
            : undefined
        }
        tabIndex={0}
        onPointerEnter={(e) => handleTrackPointer(e.clientY)}
        onPointerMove={(e) => handleTrackPointer(e.clientY, e.movementX, true)}
        onFocus={() => {
          wheelAnchor.current = null;
          setCursorLocalY(null);
          showIndex(clampedHoverIndex ?? resolvedActiveIndex);
        }}
        onClick={(e) => {
          const targetIdx = clamp(clampedHoverIndex ?? indexFromClientY(e.clientY), 0, count - 1);
          const targetId = ids[targetIdx];
          if (targetId)
            go(targetId, undefined, historyReady ? `${targetIdx + 1} / ${count}` : undefined);
        }}
        onKeyDown={(e) => {
          const current = clampedHoverIndex ?? resolvedActiveIndex;
          let next: number | null = null;
          if (e.key === "ArrowUp") next = current - 1;
          else if (e.key === "ArrowDown") next = current + 1;
          else if (e.key === "PageUp") next = current - 10;
          else if (e.key === "PageDown") next = current + 10;
          else if (e.key === "Home") next = 0;
          else if (e.key === "End") next = count - 1;
          else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            const targetId = ids[current];
            if (targetId)
              go(targetId, undefined, historyReady ? `${current + 1} / ${count}` : undefined);
            return;
          }
          if (next !== null) {
            e.preventDefault();
            wheelAnchor.current = null;
            setCursorLocalY(null);
            showIndex(next);
          }
        }}
      >
        {mode === "scrub" && !isCurrentHover && (
          <i className="turn-reading-dot" style={{ top: `${readingY}px` }} aria-hidden="true" />
        )}
        <div className="turn-desktop-grip" aria-hidden="true">
          <TurnScale
            mode={mode}
            before={visualIndex ?? resolvedActiveIndex}
            after={count - (visualIndex ?? resolvedActiveIndex) - 1}
          />
        </div>
      </div>
      {clampedHoverIndex !== null && hoverY !== null && card && (
        <div
          className="turn-preview-wrap"
          onPointerEnter={() => {
            clearTimeout(dwellTimer.current);
            clearTimeout(leaveDelay.current);
            setPointerIndex(clampedHoverIndex);
          }}
          style={{
            top: hoverY,
            transform: `translateY(clamp(${8 - hoverCenter}px, -50%, calc(100dvh - ${hoverCenter + 8}px - 100%)))`,
          }}
        >
          <div ref={previewRef} className="turn-preview">
            <div className="turn-position">
              <span className="tnum">
                {historyReady ? `${clampedHoverIndex + 1} / ${count}` : "…"}
              </span>
              {isCurrentHover && <span className="turn-current-tag">Current</span>}
            </div>
            {card}
          </div>
        </div>
      )}
    </nav>
  );
}

function TurnExcerpt({
  author,
  timestamp,
  text,
  reply,
  quoteIcon = "quote",
  onJump,
  quoteLabel,
  onQuote,
}: {
  author: ReactNode;
  timestamp?: number;
  text?: string;
  reply?: boolean;
  quoteIcon?: "quote" | "quoteAll";
  onJump: () => void;
  quoteLabel?: string;
  onQuote?: () => void;
}) {
  return (
    <div className="turn-excerpt">
      <button type="button" className="turn-jump" onClick={onJump}>
        <span className="turn-byline">
          {author}
          {timestamp != null && <time>{formatMessageTime(timestamp)}</time>}
        </span>
        {text && <span className={reply ? "turn-copy turn-reply" : "turn-copy"}>{text}</span>}
      </button>
      {quoteLabel && (
        <button
          type="button"
          className="btn-inline icon-btn"
          aria-label={quoteLabel}
          title={quoteLabel}
          disabled={!onQuote}
          onClick={onQuote}
          {...telemetryTarget("chat.quote")}
        >
          <Icon name={quoteIcon} />
        </button>
      )}
    </div>
  );
}
