import { exitPanel, suppressMotionUntilPointerEnd, useExitMotion } from "../ui/useExitMotion";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  PanelPenContext,
  requestBoxCapture,
  useBoxCaptureAvailable,
  useOnSelectionTyping,
} from "../ui/selectionOverlay";
import { Icon } from "../ui/Icon";
import {
  MIN_CHAT_WIDTH,
  MIN_DOCKED_CHAT,
  PANEL_MIN_WIDTH,
  PanelSpinner,
  panelWidth,
} from "./sidePanelShared";

export { PanelSpinner, panelWidth };

function availableWidth(panel: HTMLElement) {
  const gap = parseFloat(getComputedStyle(panel).right) || 0;
  return panel.parentElement!.clientWidth - 2 * gap;
}

export function SidePanel({
  title,
  subtitle,
  kind = "list",
  pinned = false,
  maximized,
  width,
  onPin,
  onMaximize,
  onClose,
  onWidth,
  flush,
  actions,
  inert,
  focusKey,
  children,
}: {
  title: string;
  // The current scope, shown below the title.
  subtitle?: string;
  kind?: "list" | "wide";
  pinned?: boolean;
  maximized: boolean;
  // Null: the automatic width.
  width: number | null;
  onPin?: () => void;
  onMaximize: () => void;
  onClose: () => void;
  onWidth: (width: number | null) => void;
  // The content fills the panel and scrolls itself.
  flush?: boolean;
  actions?: ReactNode;
  inert?: boolean;
  focusKey?: string;
  children: ReactNode;
}) {
  const drag = useRef<{
    pointerId: number;
    x: number;
    w: number;
    max: number;
    release: () => void;
  } | null>(null);
  const endResize = useCallback((pointerId?: number) => {
    const active = drag.current;
    if (!active) return;
    if (pointerId !== undefined && active.pointerId !== pointerId) return;
    drag.current = null;
    active.release();
  }, []);
  useEffect(() => {
    if (maximized) endResize();
  }, [maximized, endResize]);
  useEffect(() => () => endResize(), [endResize]);
  const self = useRef<HTMLElement>(null);
  const canPick = useBoxCaptureAvailable();
  useOnSelectionTyping(maximized ? onMaximize : undefined);
  const [pen, setPen] = useState(false);
  const inertRef = useRef(inert);
  inertRef.current = inert;
  const setResizeY = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.style.setProperty(
      "--resize-y",
      `${e.clientY - e.currentTarget.getBoundingClientRect().top}px`,
    );
  };
  useExitMotion(self, exitPanel);
  const [canDock, setCanDock] = useState(true);
  // The shell already accounts for the rail, sidebar and safe areas.
  useLayoutEffect(() => {
    if (!onPin || typeof ResizeObserver === "undefined") return;
    const panel = self.current!;
    const measure = () => setCanDock(availableWidth(panel) >= PANEL_MIN_WIDTH + MIN_DOCKED_CHAT);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel.parentElement!);
    return () => observer.disconnect();
  }, [onPin]);
  const docked = pinned && canDock;
  const pinLabel = canDock ? "Pin beside the chat" : "Too narrow to pin beside the chat";
  // Focus moves in on open and shared-shell tab switches so Escape closes the active panel.
  // Read `inert` via ref so closing RawTextPanel keeps its explicit focus restoration.
  useEffect(() => {
    if (!inertRef.current) self.current?.focus({ preventScroll: true });
  }, [focusKey]);
  return (
    <>
      {!inert && (
        <div ref={exitPanel} className="sheet-scrim" aria-hidden="true" onClick={onClose} />
      )}
      <aside
        ref={self}
        tabIndex={-1}
        className={`side-panel ${docked ? "docked" : "floating"}${maximized ? " maximized" : ""}`}
        data-kind={kind}
        data-constrained={onPin && !canDock ? true : undefined}
        data-companion={onPin ? true : undefined}
        style={{ "--own-width": panelWidth(kind, width) } as CSSProperties}
        aria-label={title}
        inert={inert || undefined}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing) onClose();
        }}
      >
        {!maximized && (
          <div
            className="side-panel-resize"
            title="Drag to resize; double-click for automatic width"
            onDoubleClick={() => onWidth(null)}
            onPointerEnter={setResizeY}
            onPointerDown={(e) => {
              if (e.button !== 0 || drag.current) return;
              setResizeY(e);
              e.currentTarget.setPointerCapture?.(e.pointerId);
              const panel = self.current!;
              const rect = panel.getBoundingClientRect();
              const entry = {
                pointerId: e.pointerId,
                x: e.clientX,
                w: rect.width,
                max: Math.max(PANEL_MIN_WIDTH, availableWidth(panel) - MIN_CHAT_WIDTH),
                release: () => {},
              };
              entry.release = suppressMotionUntilPointerEnd(e.currentTarget, e.pointerId, () => {
                if (drag.current === entry) drag.current = null;
              });
              drag.current = entry;
            }}
            onPointerMove={(e) => {
              setResizeY(e);
              const active = drag.current;
              if (!active || active.pointerId !== e.pointerId) return;
              if (!(e.buttons & 1)) {
                endResize(e.pointerId);
                return;
              }
              const next = active.w + active.x - e.clientX;
              onWidth(Math.round(Math.min(active.max, Math.max(PANEL_MIN_WIDTH, next))));
            }}
            onPointerUp={(e) => endResize(e.pointerId)}
            onPointerCancel={(e) => endResize(e.pointerId)}
            onLostPointerCapture={(e) => endResize(e.pointerId)}
          />
        )}
        <header className="side-panel-head">
          <div className="side-panel-titles">
            <span className="side-panel-title">{title}</span>
            {subtitle && (
              <span className="side-panel-sub" title={subtitle}>
                {subtitle}
              </span>
            )}
          </div>
          {canPick && (
            <button
              type="button"
              className="side-panel-btn"
              data-box-capture-trigger=""
              aria-label={pen ? "Highlight text" : "Box select"}
              title={
                pen ? "Highlight text or select a region" : "Select a region to attach to chat"
              }
              onClick={() => requestBoxCapture(pen ? "pen" : "box")}
            >
              <Icon name={pen ? "pen" : "box"} />
            </button>
          )}
          {actions}
          <button
            className="side-panel-btn side-panel-max"
            aria-pressed={maximized}
            aria-label={maximized ? "Back beside the chat" : "Maximise over the chat"}
            title={maximized ? "Back beside the chat" : "Maximise over the chat"}
            onClick={onMaximize}
          >
            <Icon name={maximized ? "restore" : "maximize"} />
          </button>
          {!maximized && onPin && (
            <button
              className="side-panel-btn side-panel-pin"
              aria-pressed={docked}
              disabled={!canDock}
              aria-label={pinLabel}
              title={docked ? "Unpin and float over the chat" : pinLabel}
              onClick={onPin}
            >
              <Icon name="pin" />
            </button>
          )}
          <button
            className="side-panel-btn side-panel-close"
            aria-label={`Close ${title}`}
            title={`Close ${title}`}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className={`side-panel-body${flush ? " flush" : ""}`}>
          <PanelPenContext value={setPen}>{children}</PanelPenContext>
        </div>
      </aside>
    </>
  );
}
