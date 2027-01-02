import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import type { ModelOption } from "../domain/client";
import { Icon } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";
import {
  buildModelSelectCatalog,
  findSelectedModelItem,
  type FamilyIcon,
  type ModelSelectItem,
} from "./modelSelectGroups";
import "./ModelSelect.css";

const SUPPORTS_POPOVER =
  typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";

function FamilyMark({ icon }: { icon: FamilyIcon }) {
  // Set maskImage directly on the element so relative URLs resolve against document.baseURI
  // (e.g. /preview/<hash>/), not the bundled assets/*.css stylesheet path.
  const url = `url("icons/quota/${icon}.svg")`;
  const style: CSSProperties = {
    WebkitMaskImage: url,
    maskImage: url,
  };
  return <span className="ms-family-icon" aria-hidden="true" style={style} />;
}

export function ModelSelect({
  id,
  models,
  value,
  onChange,
  showCodexSetup = false,
  variant = "dialog",
  ariaLabel,
  title,
  emptyLabel = "No models available",
  disabled = false,
}: {
  id?: string;
  models: readonly ModelOption[];
  value: string;
  onChange: (modelId: string) => void;
  showCodexSetup?: boolean;
  variant?: "dialog" | "inline";
  ariaLabel?: string;
  title?: string;
  emptyLabel?: string;
  disabled?: boolean;
}) {
  const generatedId = useId();
  const listId = `${id ?? generatedId}-listbox`;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const typeaheadRef = useRef<{ query: string; timer?: ReturnType<typeof setTimeout> }>({
    query: "",
  });

  const catalog = useMemo(
    () => buildModelSelectCatalog(models, showCodexSetup),
    [models, showCodexSetup],
  );
  const { harnesses, flatItems, showHarness } = catalog;
  const selectedItem = useMemo(() => findSelectedModelItem(flatItems, value), [flatItems, value]);
  const flatIndexById = useMemo(() => {
    const map = new Map<string, number>();
    flatItems.forEach((item, index) => map.set(item.id, index));
    return map;
  }, [flatItems]);

  const isDisabled = disabled || flatItems.length === 0;

  const clearTypeahead = useCallback(() => {
    clearTimeout(typeaheadRef.current.timer);
    typeaheadRef.current.query = "";
  }, []);

  const syncManagedPopover = useManagedPopover(panelRef, triggerRef, {
    restoreFocusOnEscape: true,
    onDismiss: () => {
      clearTypeahead();
      setOpen(false);
    },
  });

  const closePopover = useCallback(() => {
    const panel = panelRef.current;
    clearTypeahead();
    syncManagedPopover(false);
    setOpen(false);
    if (panel && SUPPORTS_POPOVER) {
      try {
        if (panel.matches(":popover-open")) panel.hidePopover();
      } catch {}
    }
  }, [clearTypeahead, syncManagedPopover]);

  const openPopover = useCallback(
    (initialIndex?: number) => {
      if (isDisabled) return;
      const panel = panelRef.current;
      if (!panel) return;
      const selectedIdx = selectedItem ? (flatIndexById.get(selectedItem.id) ?? 0) : 0;
      const clamped =
        initialIndex !== undefined
          ? Math.max(0, Math.min(flatItems.length - 1, initialIndex))
          : selectedIdx;
      setActiveIndex(clamped);
      if (SUPPORTS_POPOVER) {
        try {
          if (!panel.matches(":popover-open")) panel.showPopover();
        } catch {}
        syncManagedPopover(true);
        setOpen(true);
      } else {
        syncManagedPopover(true);
        setOpen(true);
      }
    },
    [flatIndexById, flatItems.length, isDisabled, selectedItem, syncManagedPopover],
  );

  // Close cleanly if the catalog empties out while open.
  useEffect(() => {
    if (open && isDisabled) closePopover();
  }, [closePopover, isDisabled, open]);

  // Keep activeIndex in bounds when the catalog updates live while open.
  useEffect(() => {
    if (!open) return;
    setActiveIndex((prev) => {
      if (flatItems.length === 0) return -1;
      if (prev >= 0 && prev < flatItems.length) return prev;
      return selectedItem ? (flatIndexById.get(selectedItem.id) ?? 0) : 0;
    });
  }, [flatIndexById, flatItems.length, open, selectedItem]);

  useEffect(() => {
    const ref = typeaheadRef.current;
    return () => clearTimeout(ref.timer);
  }, []);

  const positionPopover = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    const rect = trigger.getBoundingClientRect();
    const vv = window.visualViewport;
    const vw = vv?.width ?? window.innerWidth;
    const vh = vv?.height ?? window.innerHeight;
    const vx = vv?.offsetLeft ?? 0;
    const vy = vv?.offsetTop ?? 0;
    if (!vw || !vh) return;
    const margin = 8;
    const gap = 4;
    const vpLeft = vx + margin;
    const vpRight = vx + vw - margin;
    const layoutH = document.documentElement.clientHeight || window.innerHeight;

    const spaceBelow = vy + vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - vy - gap - margin;

    let boundLeft = vpLeft;
    let boundRight = vpRight;
    let maxWidth = Math.max(200, vw - margin * 2);
    let minWidth = Math.min(maxWidth, Math.max(rect.width, 280));

    if (variant === "inline") {
      const hostPanel = trigger.closest<HTMLElement>(".side-panel");
      const panelInset = 6;
      if (hostPanel) {
        const panelRect = hostPanel.getBoundingClientRect();
        const innerLeft = Math.max(vpLeft, panelRect.left + panelInset);
        const innerRight = Math.min(vpRight, panelRect.right - panelInset);
        if (innerRight - innerLeft >= 200) {
          boundLeft = innerLeft;
          boundRight = innerRight;
        }
      }
      const compactCap = vw <= 768 ? 280 : 256;
      maxWidth = Math.min(compactCap, boundRight - boundLeft, vw - margin * 2);
      minWidth = Math.min(maxWidth, Math.max(rect.width, 204));
    }

    // Measure natural content width for inline popovers so short catalogs stay compact.
    let width = minWidth;
    if (variant === "inline") {
      panel.style.width = "max-content";
      panel.style.maxWidth = `${Math.round(maxWidth)}px`;
      const preliminaryHeight = Math.min(400, panel.scrollHeight || 320);
      const preliminaryTop =
        spaceBelow < Math.min(preliminaryHeight, 220) && spaceAbove > spaceBelow;
      const preliminaryMaxH = Math.max(
        120,
        Math.min(420, preliminaryTop ? spaceAbove : spaceBelow),
      );
      const scrollbarAllowance = panel.scrollHeight > preliminaryMaxH ? 10 : 0;
      const naturalWidth = Math.ceil(panel.getBoundingClientRect().width) + scrollbarAllowance;
      width = Math.max(minWidth, Math.min(maxWidth, naturalWidth));
    } else {
      panel.style.maxWidth = "";
      width = Math.min(Math.max(rect.width, 280), maxWidth);
    }

    const left = Math.max(boundLeft, Math.min(rect.left, boundRight - width));
    panel.style.width = `${Math.round(width)}px`;

    const desired = Math.min(400, panel.scrollHeight || 320);
    const placeTop = spaceBelow < Math.min(desired, 220) && spaceAbove > spaceBelow;
    // Top-layer fixed offsets use layout-viewport coordinates while maxHeight stays inside visualViewport.
    panel.dataset.placement = placeTop ? "top" : "bottom";
    panel.style.left = `${Math.round(left)}px`;
    if (placeTop) {
      const maxHeight = Math.max(120, Math.min(420, spaceAbove));
      panel.style.top = "auto";
      panel.style.bottom = `${Math.round(layoutH - rect.top + gap)}px`;
      panel.style.maxHeight = `${Math.round(maxHeight)}px`;
    } else {
      const maxHeight = Math.max(120, Math.min(420, spaceBelow));
      panel.style.top = `${Math.round(rect.bottom + gap)}px`;
      panel.style.bottom = "auto";
      panel.style.maxHeight = `${Math.round(maxHeight)}px`;
    }
  }, [variant]);

  useLayoutEffect(() => {
    if (!open) return;
    positionPopover();
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      positionPopover();
    };
    window.addEventListener("resize", positionPopover);
    document.addEventListener("scroll", onScroll, true);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", positionPopover);
    vv?.addEventListener("scroll", positionPopover);
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== "undefined" && triggerRef.current) {
      observer = new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting) closePopover();
      });
      observer.observe(triggerRef.current);
    }
    return () => {
      window.removeEventListener("resize", positionPopover);
      document.removeEventListener("scroll", onScroll, true);
      vv?.removeEventListener("resize", positionPopover);
      vv?.removeEventListener("scroll", positionPopover);
      observer?.disconnect();
    };
  }, [closePopover, open, positionPopover]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    document.getElementById(`${listId}-opt-${activeIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, listId, open]);

  const pickItem = useCallback(
    (item: ModelSelectItem) => {
      closePopover();
      onChange(item.id);
      if (!item.isCodexSetup) {
        triggerRef.current?.focus({ preventScroll: true });
      }
    },
    [closePopover, onChange],
  );

  const handleTypeahead = useCallback(
    (char: string) => {
      const state = typeaheadRef.current;
      clearTimeout(state.timer);
      state.query += char.toLowerCase();
      state.timer = setTimeout(() => {
        state.query = "";
      }, 600);
      const q = state.query;
      const start =
        q.length === 1 && open && activeIndex >= 0 ? (activeIndex + 1) % flatItems.length : 0;
      const findMatch = (predicate: (item: ModelSelectItem) => boolean) => {
        for (let offset = 0; offset < flatItems.length; offset++) {
          const idx = (start + offset) % flatItems.length;
          if (predicate(flatItems[idx])) return idx;
        }
        return -1;
      };
      let match = findMatch(
        (item) =>
          item.groupedLabel.toLowerCase().startsWith(q) ||
          item.fullLabel.toLowerCase().startsWith(q),
      );
      if (match === -1) {
        match = findMatch((item) => item.searchText.includes(q));
      }
      if (match !== -1) {
        if (!open) openPopover(match);
        else setActiveIndex(match);
      }
    },
    [activeIndex, flatItems, open, openPopover],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || isDisabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openPopover();
      } else {
        setActiveIndex((prev) => (prev + 1) % flatItems.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openPopover(selectedItem ? flatIndexById.get(selectedItem.id) : flatItems.length - 1);
      } else {
        setActiveIndex((prev) => (prev > 0 ? prev - 1 : flatItems.length - 1));
      }
      return;
    }
    if (event.key === "Home") {
      if (!open) return;
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End") {
      if (!open) return;
      event.preventDefault();
      setActiveIndex(flatItems.length - 1);
      return;
    }
    if (event.key === "Enter" || (event.key === " " && (!open || !typeaheadRef.current.query))) {
      event.preventDefault();
      if (!open) {
        openPopover();
      } else if (activeIndex >= 0 && flatItems[activeIndex]) {
        pickItem(flatItems[activeIndex]);
      } else {
        closePopover();
      }
      return;
    }
    if (event.key === "Tab" && open) {
      closePopover();
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      handleTypeahead(event.key);
    }
  };

  const activeOptionId =
    open && activeIndex >= 0 && activeIndex < flatItems.length
      ? `${listId}-opt-${activeIndex}`
      : undefined;

  return (
    <span className={`ms-root ms-root-${variant}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        className={`ms-trigger ms-trigger-${variant}`}
        disabled={isDisabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeOptionId}
        title={title ?? selectedItem?.fullLabel ?? emptyLabel}
        onClick={() => {
          if (open) closePopover();
          else openPopover();
        }}
        onKeyDown={handleKeyDown}
      >
        {selectedItem?.familyIcon && <FamilyMark icon={selectedItem.familyIcon} />}
        <span className={`ms-trigger-label clip${selectedItem ? "" : " is-empty"}`}>
          {selectedItem ? selectedItem.fullLabel : emptyLabel}
        </span>
        {selectedItem?.contextTag && <span className="ms-ctx-tag">{selectedItem.contextTag}</span>}
        <span className="ms-trigger-trail">
          {showHarness && selectedItem && (
            <span className="ms-harness-tag" aria-hidden="true">
              {selectedItem.harnessLabel}
            </span>
          )}
          <Icon name="chevronDown" className="ms-chevron" />
        </span>
      </button>

      <div
        ref={panelRef}
        id={listId}
        popover={SUPPORTS_POPOVER ? "manual" : undefined}
        data-popover-surface=""
        data-variant={variant}
        className="ms-popover"
        role="listbox"
        aria-label={ariaLabel ?? "Models"}
        hidden={!SUPPORTS_POPOVER && !open}
        onToggle={(event) => {
          if (event.target !== event.currentTarget) return;
          event.stopPropagation();
          const visible = event.newState === "open";
          if (!visible) clearTypeahead();
          syncManagedPopover(visible);
          setOpen(visible);
        }}
        onKeyDown={handleKeyDown}
      >
        <div className="ms-grid">
          {harnesses.map((harness) => {
            const harnessHeadId = `${listId}-h-${harness.backend}`;
            const familiesNode = (
              <div className="ms-families">
                {harness.families.map((family) => {
                  const redundantGroup = showHarness && family.label === harness.label;
                  return (
                    <div
                      key={family.key}
                      className="ms-family"
                      role={redundantGroup ? undefined : "group"}
                      aria-label={redundantGroup ? undefined : family.label}
                    >
                      <div className="ms-family-options">
                        {family.items.map((item) => {
                          const flatIdx = flatIndexById.get(item.id) ?? -1;
                          const isSelected = selectedItem?.id === item.id;
                          const isActive = flatIdx === activeIndex;
                          return (
                            <div
                              key={item.id}
                              id={`${listId}-opt-${flatIdx}`}
                              role="option"
                              aria-selected={isSelected}
                              data-active={isActive ? "" : undefined}
                              className={`ms-option${item.isCodexSetup ? " ms-option-unauth" : ""}`}
                              onMouseDown={(event) => event.preventDefault()}
                              onPointerMove={() => {
                                if (activeIndex !== flatIdx) setActiveIndex(flatIdx);
                              }}
                              onClick={() => pickItem(item)}
                            >
                              <span className="ms-option-label clip">{item.groupedLabel}</span>
                              {item.contextTag && (
                                <span className="ms-ctx-tag">{item.contextTag}</span>
                              )}
                              {isSelected && <Icon name="check" className="ms-check" />}
                            </div>
                          );
                        })}
                      </div>
                      <div className="ms-family-tag" aria-hidden="true">
                        {family.icon && <FamilyMark icon={family.icon} />}
                        <span>{family.label}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            );

            if (!showHarness) {
              return (
                <div key={harness.backend} className="ms-harness">
                  {familiesNode}
                </div>
              );
            }

            return (
              <div
                key={harness.backend}
                className="ms-harness"
                role="group"
                aria-labelledby={harnessHeadId}
              >
                <div id={harnessHeadId} className="ms-harness-head">
                  <span className="ms-harness-name">{harness.label}</span>
                  {harness.count > 0 && (
                    <span className="ms-harness-count tnum" aria-hidden="true">
                      {harness.count}
                    </span>
                  )}
                </div>
                {familiesNode}
              </div>
            );
          })}
        </div>
      </div>
    </span>
  );
}
