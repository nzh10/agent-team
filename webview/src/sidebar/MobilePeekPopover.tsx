import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";

export default function MobilePeekPopover({
  label,
  onClose,
  sidebarOpen,
  children,
}: {
  label: string;
  onClose: () => void;
  sidebarOpen: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const syncManagedPopover = useManagedPopover(panel, trigger, {
    restoreFocusOnEscape: false,
    onDismiss: onClose,
  });

  useLayoutEffect(() => {
    const el = panel.current;
    if (el && typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {}
    }
    syncManagedPopover(true);
  }, [syncManagedPopover]);

  useEffect(() => {
    if (!sidebarOpen) onClose();
  }, [sidebarOpen, onClose]);

  return createPortal(
    <section
      id={id}
      ref={panel}
      className="activity-popover mobile-peek-sheet"
      aria-label={`Peek ${label}`}
      popover="manual"
      data-popover-surface=""
      onClick={(e) => e.stopPropagation()}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.newState === "closed") {
          syncManagedPopover(false);
          onClose();
        }
      }}
    >
      <header>
        <h2>{label}</h2>
        <button
          type="button"
          aria-label={`Close peek ${label.toLowerCase()}`}
          title="Close"
          onClick={() => {
            panel.current?.hidePopover?.();
            onClose();
          }}
        >
          <Icon name="close" />
        </button>
      </header>
      {children}
    </section>,
    document.body,
  );
}
