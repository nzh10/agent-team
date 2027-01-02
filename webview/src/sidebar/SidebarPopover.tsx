import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";
import { telemetryTarget } from "../ui/telemetryEvents";
import "./SidebarPopover.css";

export function useSidebarPopover(open: boolean, visible: boolean) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const syncManagedPopover = useManagedPopover(panel, trigger, { restoreFocusOnEscape: true });
  // Keep the top-layer popover attached to its trigger through keyboard collapse and resize.
  useEffect(() => {
    if (!open || !trigger.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) panel.current?.hidePopover?.();
    });
    observer.observe(trigger.current);
    const closeForDialog = () => {
      if (document.activeElement?.closest('[aria-modal="true"]')) panel.current?.hidePopover();
    };
    // The browser queues toggle. A dialog may have taken focus before this effect ran.
    closeForDialog();
    document.addEventListener("focusin", closeForDialog);
    return () => {
      document.removeEventListener("focusin", closeForDialog);
      observer.disconnect();
    };
  }, [open]);
  useEffect(() => {
    if (!visible) panel.current?.hidePopover?.();
  }, [visible]);

  return { trigger, panel, syncManagedPopover };
}

export function SidebarPopover({
  label,
  heading,
  icon,
  triggerContent,
  onOpenChange,
  headerAction,
  sidebarOpen,
  triggerClass,
  telemetry,
  className,
  hint,
  hoverPreview,
  children,
}: {
  label: string;
  heading?: string | null;
  icon?: IconName;
  triggerContent?: ReactNode;
  headerAction?: ReactNode;
  onOpenChange?: (open: boolean) => void;
  sidebarOpen: boolean;
  triggerClass?: string;
  telemetry?: Parameters<typeof telemetryTarget>[0];
  className: string;
  hint?: string;
  hoverPreview?: boolean;
  children: ReactNode | ((open: boolean) => ReactNode);
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { trigger, panel, syncManagedPopover } = useSidebarPopover(open, sidebarOpen);
  const previewing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  // Leave enough time to cross the gap between the trigger and the preview.
  const leavePreview = () => {
    clearTimeout(timer.current);
    if (previewing.current) timer.current = setTimeout(() => panel.current?.hidePopover(), 250);
  };
  return (
    <>
      <button
        type="button"
        ref={trigger}
        title={hoverPreview ? "" : label}
        onPointerEnter={
          hoverPreview
            ? (e) => {
                if (e.pointerType !== "mouse") return;
                clearTimeout(timer.current);
                if (open) return;
                timer.current = setTimeout(() => {
                  if (
                    !trigger.current?.matches(":hover") ||
                    document.querySelector(':popover-open, [aria-modal="true"]') ||
                    !panel.current
                  )
                    return;
                  panel.current.showPopover();
                  previewing.current = true;
                }, 220);
              }
            : undefined
        }
        onPointerLeave={hoverPreview ? leavePreview : undefined}
        onClick={
          hoverPreview
            ? (e) => {
                clearTimeout(timer.current);
                // The first click pins an existing hover preview instead of toggling it off.
                if (previewing.current) e.preventDefault();
                previewing.current = false;
              }
            : undefined
        }
        {...telemetryTarget(telemetry)}
        className={triggerClass}
        aria-label={label}
        aria-description={hint}
        aria-expanded={open}
        popoverTarget={id}
      >
        {icon ? <Icon name={icon} /> : triggerContent}
      </button>
      {createPortal(
        <section
          id={id}
          className={className}
          ref={panel}
          popover="manual"
          data-popover-surface=""
          aria-label={label}
          onPointerEnter={hoverPreview ? () => clearTimeout(timer.current) : undefined}
          onPointerLeave={hoverPreview ? leavePreview : undefined}
          onPointerDown={
            hoverPreview
              ? () => {
                  // Keep a hover preview open while interacting with native selects.
                  clearTimeout(timer.current);
                  previewing.current = false;
                }
              : undefined
          }
          onToggle={(event) => {
            if (event.target !== event.currentTarget) return;
            const visible = event.newState === "open";
            if (!visible) {
              clearTimeout(timer.current);
              previewing.current = false;
            }
            syncManagedPopover(visible);
            setOpen(visible);
            onOpenChange?.(visible);
          }}
        >
          {heading !== null && (open || typeof children !== "function") && (
            <header>
              <h2 title={hint}>{heading ?? label}</h2>
              {headerAction}
              <button
                type="button"
                aria-label={`Close ${label.toLowerCase()}`}
                title={`Close ${label.toLowerCase()}`}
                popoverTarget={id}
                popoverTargetAction="hide"
              >
                <Icon name="close" />
              </button>
            </header>
          )}
          {typeof children === "function" ? children(open) : children}
        </section>,
        document.body,
      )}
    </>
  );
}
