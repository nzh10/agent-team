import {
  memo,
  useLayoutEffect,
  useEffectEvent,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { isSelectionOverlayActive } from "../ui/selectionOverlay";
import { readingAnchorElement } from "../viewport/readingAnchor";
import { isAtBottom } from "../viewport/viewportHeal";
import "./mobile-time-machine.css";

interface Props {
  scroller: RefObject<HTMLDivElement | null>;
  ready: boolean;
  historyFraction: number;
  loadedSpanFraction?: number;
  hasNewer?: boolean;
  turns: () => string[];
  readingTurn: () => string | undefined;
  preview: (id: string) => ReactNode;
  go: (id: string, asideId?: string, label?: string) => void;
}

const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

export default function MobileTimeMachine({
  scroller,
  ready,
  historyFraction,
  loadedSpanFraction,
  hasNewer = false,
  turns,
  readingTurn,
  preview,
  go,
}: Props) {
  const grip = useRef<HTMLDivElement>(null);
  // Landing centres the prompt, so the top visible row is often another turn.
  // Pin both the selected id and the finger's place through that reflow.
  const pin = useRef<{ id: string; fraction: number } | undefined>(undefined);
  const [track, setTrack] = useState<{
    height: number;
    y: number;
    mode: "tail" | "scroll" | "idle";
  }>();
  const [selection, setSelection] = useState<{
    ids: string[];
    index: number;
    y: number;
    paused?: boolean;
  }>();
  // The scrollable DOM covers only the loaded slice of the conversation.
  const span = loadedSpanFraction ?? Math.max(0, 1 - historyFraction);
  const progress = useEffectEvent((local: number) => historyFraction + local * span);
  const atLiveTail = useEffectEvent((host: HTMLDivElement) => !hasNewer && isAtBottom(host));
  const snapshot = useEffectEvent(() => {
    const ids = turns();
    const pinned = pin.current && ids.indexOf(pin.current.id);
    if (pinned != null && pinned >= 0) return { ids, index: pinned };
    return {
      ids,
      index:
        scroller.current && atLiveTail(scroller.current)
          ? ids.length - 1
          : Math.max(0, ids.indexOf(readingTurn() ?? "")),
    };
  });
  const jump = useEffectEvent(go);

  useLayoutEffect(() => {
    const host = scroller.current;
    if (!host || !ready) {
      setSelection(undefined);
      return;
    }
    let hide: number | undefined;
    let hold: number | undefined;
    let touchTop: number | undefined;
    let press: { x: number; y: number } | undefined;
    let drag:
      { ids: string[]; index: number; initial: number; top: number; height: number } | undefined;
    // A jump may finish before the browser delivers its scroll event.
    // Re-read the landing position before showing the grip again.
    const position = () => {
      if (press) return;
      const range = host.scrollHeight - host.clientHeight;
      const height = host.clientHeight - 40;
      if (range <= 0 || height < 80) return setTrack(undefined);
      if (pin.current) {
        const row = readingAnchorElement(host, "msg-" + pin.current.id)?.getBoundingClientRect();
        const view = host.getBoundingClientRect();
        if (!row || row.bottom <= view.top || row.top >= view.bottom) pin.current = undefined;
      }
      const tail = !pin.current && atLiveTail(host);
      const mode = tail ? "tail" : hide !== undefined ? "scroll" : "idle";
      const y = pin.current
        ? height * pin.current.fraction
        : 24 + (tail ? 1 : progress(clamp(host.scrollTop / range, 1))) * (height - 48);
      setTrack((last) =>
        last?.mode === mode && last.height === height && last.y === y ? last : { height, y, mode },
      );
    };
    const reset = () => {
      clearTimeout(hide);
      clearTimeout(hold);
      hide = hold = undefined;
      touchTop = undefined;
      press = undefined;
      drag = undefined;
      setSelection(undefined);
      position();
    };
    const scroll = () => {
      // Only real transcript movement during a touch reveals the travelling
      // grip. Nested code scrolls and follow-tail updates cannot keep it alive.
      if (touchTop !== undefined && touchTop !== host.scrollTop) {
        // A small scroll to read around a jump keeps the same handhold
        // while the chosen prompt is still in view.
        if (atLiveTail(host)) pin.current = undefined;
        touchTop = host.scrollTop;
        clearTimeout(hide);
        hide = window.setTimeout(() => {
          hide = undefined;
          position();
        }, 1800);
      }
      position();
    };
    const begin = () => {
      clearTimeout(hold);
      const box = grip.current?.parentElement?.getBoundingClientRect();
      if (!box || !press || isSelectionOverlayActive()) return reset();
      // Freeze the ordering until release, even if the next turn arrives.
      const { ids, index } = snapshot();
      if (ids.length < 4) return reset();
      drag = { ids, index, initial: index, top: box.top, height: box.height };
      setSelection({ ids, index, y: press.y - box.top });
    };
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1 || isSelectionOverlayActive()) return reset();
      const { clientX: x, clientY: y } = e.touches[0];
      if (e.target === grip.current) {
        clearTimeout(hide);
        press = { x, y };
        hold = window.setTimeout(begin, 220);
      } else touchTop = host.scrollTop;
    };
    const outside = (x: number) => press && x < press.x - 60;
    const scrub = (e: TouchEvent) => {
      if (!press) return;
      if (!e.cancelable || e.touches.length !== 1) return reset();
      e.preventDefault();
      const { clientX: x, clientY: y } = e.touches[0];
      // Moving aside uncovers the text. Only lifting there cancels the drag.
      if (outside(x)) {
        clearTimeout(hold);
        setSelection((last) => (last && !last.paused ? { ...last, paused: true } : last));
        return;
      }
      if (!drag) {
        if (Math.abs(y - press.y) < 4) return;
        begin();
        if (!drag) return;
      }
      const { ids, initial, top, height } = drag;
      const dy = y - press.y;
      const room = dy < 0 ? press.y - top : top + height - press.y;
      const count = dy < 0 ? initial : ids.length - 1 - initial;
      const fraction = clamp(Math.abs(dy) / Math.max(1, room), 1);
      drag.index = initial + Math.sign(dy) * Math.round(count * fraction);
      setSelection({ ids, index: drag.index, y: clamp(y - top, height) });
    };
    const end = (e: TouchEvent) => {
      touchTop = undefined;
      if (!press) return;
      e.preventDefault();
      const released = outside(e.changedTouches[0].clientX) ? undefined : drag;
      reset();
      if (!released) return;
      const { height, top, ids, index } = released;
      const y = clamp(e.changedTouches[0].clientY - top, height);
      pin.current = { id: ids[index], fraction: y / height };
      setTrack({ height, y, mode: "idle" });
      jump(ids[index], undefined, `${index + 1} / ${ids.length}`);
    };
    const listeners = new AbortController();
    const passive = { signal: listeners.signal, passive: true };
    host.addEventListener("scroll", scroll, passive);
    host.addEventListener("touchstart", start, passive);
    const observer = new ResizeObserver(position);
    observer.observe(host);
    if (host.firstElementChild) observer.observe(host.firstElementChild);
    position();
    host.addEventListener("touchend", end, { ...passive, passive: false });
    host.addEventListener("touchcancel", reset, passive);
    window.addEventListener("blur", reset, passive);
    window.addEventListener("resize", reset, passive);
    // Only gestures starting on the visible grip belong to the rail.
    // Dragging starts immediately; a stationary press opens the same preview.
    const handle = grip.current;
    handle?.addEventListener("touchmove", scrub, { ...passive, passive: false });
    return () => {
      observer.disconnect();
      listeners.abort();
      clearTimeout(hide);
      clearTimeout(hold);
    };
  }, [scroller, ready]);

  const host = scroller.current;
  if (!host) return null;
  const mode = selection?.paused
    ? "idle"
    : selection
      ? "scrub"
      : ready && track
        ? track.mode
        : "idle";
  const y = selection?.y ?? track?.y ?? 0;
  return createPortal(
    <div className="turn-dock" aria-hidden="true">
      <div
        className="turn-track"
        data-mode={mode}
        style={{ height: track?.height, "--progress": `${y}px` } as CSSProperties}
      >
        <div ref={grip} className="turn-grip" hidden={!track} inert={!ready}>
          <TurnScale
            mode={mode}
            before={selection?.index ?? 0}
            after={selection ? selection.ids.length - selection.index - 1 : 0}
          />
        </div>
        {selection && !selection.paused && (
          <div
            className="turn-preview"
            inert
            style={{
              top: selection.y,
              transform: `translateY(clamp(${-selection.y}px, -50%, calc(${track?.height}px - ${selection.y}px - 100%)))`,
            }}
          >
            <div className="turn-position">
              {selection.index + 1} / {selection.ids.length}
            </div>
            {preview(selection.ids[selection.index])}
          </div>
        )}
      </div>
    </div>,
    host,
  );
}

// The same marks fan out from the thumb. Moving the whole grip during
// scroll should not rebuild the scale, and dragging should never lag a frame.
export const TurnScale = memo(function TurnScale({
  mode,
  before,
  after,
}: {
  mode: "tail" | "scroll" | "idle" | "scrub";
  before: number;
  after: number;
}) {
  const open = mode === "scrub";
  const tail = mode === "tail";
  const showTicks = mode !== "idle";
  return Array.from({ length: 21 }, (_, i) => {
    const offset = i - 10;
    const visible = open
      ? offset >= -before && offset <= after
      : showTicks && Math.abs(offset) <= 1;
    const current = offset === (tail ? 1 : 0);
    const y = offset * 15;
    const near = open ? Math.exp(-((y / 26) ** 2)) : 0;
    return (
      <i
        key={offset}
        style={{
          transform: `translateY(${y}px)`,
          width: (current ? 11 : 6) + 18 * near,
          opacity: visible ? (current ? 0.95 : 0.28 + 0.5 * near) : 0,
        }}
      />
    );
  });
});
