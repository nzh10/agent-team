import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { Icon } from "../ui/Icon";
import { isSelectionOverlayActive, isSelectionOverlayTarget } from "../ui/selectionOverlay";
import { exitPopup } from "../ui/useExitMotion";
import "./PenTools.css";

const HOLD_MS = 350;
const SLOP = 10;

interface Press {
  id: number;
  x: number;
  y: number;
  timer: number;
  opened: boolean;
  moved: boolean;
  armed?: HTMLButtonElement | null;
}

export function PenTools({
  active,
  count,
  disabled,
  onPick,
  onAttach,
  onSchedule,
}: {
  active: boolean;
  count: number;
  disabled: boolean;
  onPick: () => void;
  onAttach?: () => HTMLInputElement | null;
  onSchedule?: () => void;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const attach = useRef<HTMLButtonElement>(null);
  const touch = useRef<"tracking" | "attach" | null>(null);
  const [picker, setPicker] = useState<HTMLInputElement | "blocked" | null>(null);
  const press = useRef<Press | null>(null);
  const suppressClick = useRef(false);
  const [open, setOpen] = useState(false);
  const popupRef = useCallback((node: HTMLDivElement | null) => {
    panel.current = node;
    return exitPopup(node);
  }, []);
  const close = useCallback(() => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
    touch.current = null;
    setPicker(null);
    setOpen(false);
  }, []);
  useLayoutEffect(() => {
    if (!picker || picker === "blocked") return;
    const controller = new AbortController();
    for (const event of ["change", "cancel"]) {
      picker.addEventListener(event, close, { signal: controller.signal });
    }
    return () => controller.abort();
  }, [picker, close]);
  useEffect(() => {
    if (disabled) close();
    const trigger = button.current!;
    // Even with touch-action: none, Chromium can start a fling after a swipe
    // and consume the next tap to stop it. Leave taps within the slop alone.
    const preventFling = (event: TouchEvent) => {
      const gesture = press.current;
      if (event.cancelable && (gesture?.opened || gesture?.moved)) event.preventDefault();
    };
    trigger.addEventListener("touchmove", preventFling, { passive: false });
    window.addEventListener("blur", close);
    return () => {
      trigger.removeEventListener("touchmove", preventFling);
      window.removeEventListener("blur", close);
      if (press.current) clearTimeout(press.current.timer);
    };
  }, [close, disabled]);
  useLayoutEffect(() => {
    if (!open) return;
    const popup = panel.current!;
    const trigger = button.current!;
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      popup.style.left =
        Math.max(8, Math.min(rect.left - 5, window.innerWidth - popup.offsetWidth - 8)) + "px";
      const picking = Boolean(trigger.closest(".input-area[data-picking]"));
      const shell = picking ? document.querySelector<HTMLElement>(".pick-shell") : null;
      const shellTop = shell?.getBoundingClientRect().top;
      const top = shellTop != null && shellTop > 0 ? Math.min(rect.top, shellTop) : rect.top;
      popup.style.bottom = window.innerHeight - top + 10 + "px";
    };
    const outside = (event: Event) => {
      const target = event.target;
      if (isSelectionOverlayTarget(target)) return;
      if (target instanceof Node && !popup.contains(target) && !trigger.contains(target)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        if (isSelectionOverlayActive()) return;
        event.preventDefault();
        event.stopPropagation();
        close();
        trigger.focus({ preventScroll: true });
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const items = Array.from(popup.querySelectorAll<HTMLButtonElement>("button:enabled"));
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "ArrowDown" ? index + 1 : index < 0 ? -1 : index - 1;
        items[(next + items.length) % items.length]?.focus();
      }
    };
    position();
    if (!press.current)
      popup.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
    const controller = new AbortController();
    const { signal } = controller;
    document.addEventListener("pointerdown", outside, { capture: true, signal });
    document.addEventListener("focusin", outside, { signal });
    window.addEventListener("keydown", key, { capture: true, signal });
    window.addEventListener("resize", position, { signal });
    window.visualViewport?.addEventListener("resize", position, { signal });
    window.visualViewport?.addEventListener("scroll", position, { signal });
    return () => controller.abort();
  }, [open, close]);

  function reveal() {
    const gesture = press.current;
    if (!gesture) return;
    clearTimeout(gesture.timer);
    gesture.opened = true;
    // Mount and position the popup before hit testing even a single-move swipe.
    flushSync(() => setOpen(true));
  }
  function hit(e: PointerEvent) {
    const item = document.elementFromPoint(e.clientX, e.clientY)?.closest("button:enabled");
    return item instanceof HTMLButtonElement && panel.current?.contains(item) ? item : null;
  }
  function down(e: PointerEvent<HTMLButtonElement>) {
    if (disabled || e.button !== 0 || !e.isPrimary || e.ctrlKey) return;
    suppressClick.current = true;
    if (open) {
      close();
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    press.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      timer: window.setTimeout(reveal, HOLD_MS),
      opened: false,
      moved: false,
    };
  }
  function track(e: PointerEvent<HTMLButtonElement>) {
    const g = press.current;
    if (g?.id !== e.pointerId) return;
    if (!g.opened) {
      const dx = Math.abs(e.clientX - g.x);
      const up = g.y - e.clientY;
      // A direct swipe toward the middle of the menu can be more lateral
      // than vertical, especially from the left edge of the pen.
      if (up > SLOP && (up > dx || e.clientY < e.currentTarget.getBoundingClientRect().top)) {
        reveal();
      } else if (Math.hypot(dx, up) > SLOP) {
        clearTimeout(g.timer);
        g.moved = true;
      }
    }
    return g;
  }
  function move(e: PointerEvent<HTMLButtonElement>) {
    const g = track(e);
    if (!g?.opened) return;
    const item = hit(e);
    if (g.armed === item) return;
    g.armed?.removeAttribute("data-armed");
    item?.setAttribute("data-armed", "");
    g.armed = item;
  }
  function release(e: PointerEvent<HTMLButtonElement>) {
    const g = track(e);
    if (!g) return;
    clearTimeout(g.timer);
    press.current = null;
    // Capture sends the synthesized click back to the pen even after a drag.
    if (!g.opened) {
      suppressClick.current = g.moved;
      return;
    }
    g.armed?.removeAttribute("data-armed");
    const item = hit(e);
    if (item && item === attach.current) {
      // Use the original touchend for the native picker, without synthesizing
      // a menu click or moving focus while the finger is still down.
      if (e.pointerType === "touch" && touch.current === "tracking") touch.current = "attach";
      else chooseFiles(e.pointerType === "touch");
      return;
    }
    if (item && onSchedule) {
      choose(onSchedule);
      return;
    }
    // The gap from pen to menu is part of the opening gesture.
    const pen = e.currentTarget.getBoundingClientRect();
    const menu = panel.current?.getBoundingClientRect();
    const { clientX: x, clientY: y } = e;
    if (
      (menu && x >= menu.left && x <= menu.right && y >= menu.top && y <= menu.bottom) ||
      (x >= pen.left - SLOP &&
        x <= pen.right + SLOP &&
        y >= (menu?.bottom ?? pen.top) &&
        y <= pen.bottom + SLOP)
    ) {
      e.currentTarget.focus({ preventScroll: true });
    } else close();
  }
  function chooseFiles(fromTouchSlide: boolean) {
    if (!onAttach) return;
    if (navigator.userActivation?.isActive === false) {
      setPicker("blocked");
      return;
    }
    const input = onAttach();
    // A mobile browser may silently ignore a picker request after a drag.
    // Keep a direct tap available until the native picker reports an outcome.
    if (fromTouchSlide && input) setPicker(input);
    else close();
  }
  function choose(action: () => void) {
    close();
    button.current?.focus({ preventScroll: true });
    action();
  }
  return (
    <>
      <button
        type="button"
        ref={button}
        className="composer-tool btn-pick-toggle"
        aria-label="Selection mode"
        title="Select · Hold or swipe up for tools"
        aria-description="Hold, swipe up or press Arrow Up for more tools"
        aria-pressed={active}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled}
        onTouchStart={() => {
          touch.current = "tracking";
        }}
        onTouchCancel={close}
        onTouchEnd={() => {
          const selected = touch.current === "attach";
          touch.current = null;
          if (selected) chooseFiles(true);
        }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={release}
        onPointerCancel={close}
        onLostPointerCapture={(e) => {
          if (press.current?.id === e.pointerId) close();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!disabled && !press.current && !open) setOpen(true);
        }}
        onMouseDown={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        onClick={(e) => {
          if (e.detail && suppressClick.current) return;
          if (open) close();
          else onPick();
        }}
      >
        <Icon name="pen" />
        {count > 0 && <span className="pick-toggle-badge">{count}</span>}
      </button>
      {open &&
        createPortal(
          <div
            ref={popupRef}
            className="pen-tools-popup"
            data-ui-busy=""
            id={id}
            role="group"
            aria-label="Composer tools"
          >
            {onSchedule && (
              <button type="button" onClick={() => choose(onSchedule)}>
                <Icon name="clock" /> Schedule a message
              </button>
            )}
            <button
              ref={attach}
              type="button"
              disabled={!onAttach}
              onClick={() => chooseFiles(false)}
            >
              <Icon name="attach" />{" "}
              <span aria-live="polite">{picker ? "Tap to attach files" : "Attach files"}</span>
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
