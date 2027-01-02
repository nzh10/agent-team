import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Icon } from "./Icon";
import { useManagedPopover } from "./selectionOverlay";

const SUPPORTS_POPOVER =
  typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SelectProps<T extends string = string> {
  id?: string;
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  variant?: "field" | "inline" | "ghost";
  className?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  title?: string;
  disabled?: boolean;
  autoFocus?: boolean;
}

function nextEnabledIndex<T extends string>(
  options: readonly SelectOption<T>[],
  start: number,
  step: 1 | -1,
): number {
  const len = options.length;
  if (len === 0) return -1;
  for (let offset = 1; offset <= len; offset++) {
    const idx = (((start + step * offset) % len) + len) % len;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

function firstEnabledIndex<T extends string>(options: readonly SelectOption<T>[]): number {
  return options.findIndex((opt) => !opt.disabled);
}

function lastEnabledIndex<T extends string>(options: readonly SelectOption<T>[]): number {
  for (let i = options.length - 1; i >= 0; i--) {
    if (!options[i]?.disabled) return i;
  }
  return -1;
}

// Unified top-layer single-select primitive (Design Z popover surface).
// Replaces native <select> so both trigger and popup share YAAT's mono type,
// frosted surface, keyboard navigation, and nested-popover stacking.
export function Select<T extends string = string>({
  id,
  value,
  options,
  onChange,
  placeholder,
  variant = "field",
  className,
  ariaLabel,
  ariaLabelledBy,
  title,
  disabled = false,
  autoFocus = false,
}: SelectProps<T>) {
  const generatedId = useId();
  const triggerId = id ?? generatedId;
  const listId = `${triggerId}-listbox`;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const typeaheadRef = useRef<{ query: string; timer?: ReturnType<typeof setTimeout> }>({
    query: "",
  });

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === value),
    [options, value],
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const hasEnabledOption = useMemo(() => options.some((opt) => !opt.disabled), [options]);
  const isDisabled = disabled || !hasEnabledOption;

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
      const defaultIdx =
        selectedIndex >= 0 && !options[selectedIndex]?.disabled
          ? selectedIndex
          : firstEnabledIndex(options);
      const targetIdx =
        initialIndex !== undefined && !options[initialIndex]?.disabled ? initialIndex : defaultIdx;
      setActiveIndex(targetIdx);
      if (SUPPORTS_POPOVER) {
        try {
          if (!panel.matches(":popover-open")) panel.showPopover();
        } catch {}
      }
      syncManagedPopover(true);
      setOpen(true);
    },
    [isDisabled, options, selectedIndex, syncManagedPopover],
  );

  useEffect(() => {
    if (open && isDisabled) closePopover();
  }, [closePopover, isDisabled, open]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex((prev) => {
      if (prev >= 0 && prev < options.length && !options[prev]?.disabled) return prev;
      if (selectedIndex >= 0 && !options[selectedIndex]?.disabled) return selectedIndex;
      return firstEnabledIndex(options);
    });
  }, [open, options, selectedIndex]);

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
    const maxWidth = Math.max(120, vw - margin * 2);
    const minWidth = Math.min(maxWidth, Math.max(rect.width, variant === "field" ? 84 : 112));

    const spaceBelow = vy + vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - vy - gap - margin;

    panel.style.width = "max-content";
    panel.style.maxWidth = `${Math.round(maxWidth)}px`;
    const preliminaryHeight = Math.min(320, panel.scrollHeight || 200);
    const preliminaryTop = spaceBelow < Math.min(preliminaryHeight, 180) && spaceAbove > spaceBelow;
    const preliminaryMaxH = Math.max(120, Math.min(320, preliminaryTop ? spaceAbove : spaceBelow));
    const scrollbarAllowance = panel.scrollHeight > preliminaryMaxH ? 10 : 0;
    const naturalWidth = Math.ceil(panel.getBoundingClientRect().width) + scrollbarAllowance;
    const width = Math.max(minWidth, Math.min(maxWidth, naturalWidth));

    const left = Math.max(vpLeft, Math.min(rect.left, vpRight - width));
    panel.style.width = `${Math.round(width)}px`;

    const desired = Math.min(320, panel.scrollHeight || 200);
    const placeTop = spaceBelow < Math.min(desired, 180) && spaceAbove > spaceBelow;
    panel.dataset.placement = placeTop ? "top" : "bottom";
    panel.style.left = `${Math.round(left)}px`;
    if (placeTop) {
      const maxHeight = Math.max(120, Math.min(320, spaceAbove));
      panel.style.top = "auto";
      panel.style.bottom = `${Math.round(layoutH - rect.top + gap)}px`;
      panel.style.maxHeight = `${Math.round(maxHeight)}px`;
    } else {
      const maxHeight = Math.max(120, Math.min(320, spaceBelow));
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

  const pickOption = useCallback(
    (opt: SelectOption<T>) => {
      if (opt.disabled) return;
      closePopover();
      if (opt.value !== value) onChange(opt.value);
      triggerRef.current?.focus({ preventScroll: true });
    },
    [closePopover, onChange, value],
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
        q.length === 1 && open && activeIndex >= 0 ? (activeIndex + 1) % options.length : 0;
      const findMatch = (predicate: (opt: SelectOption<T>) => boolean) => {
        for (let offset = 0; offset < options.length; offset++) {
          const idx = (start + offset) % options.length;
          const opt = options[idx];
          if (opt && !opt.disabled && predicate(opt)) return idx;
        }
        return -1;
      };
      let match = findMatch((opt) => opt.label.toLowerCase().startsWith(q));
      if (match === -1) {
        match = findMatch((opt) => opt.label.toLowerCase().includes(q));
      }
      if (match !== -1) {
        if (!open) openPopover(match);
        else setActiveIndex(match);
      }
    },
    [activeIndex, open, openPopover, options],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || isDisabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openPopover();
      } else {
        const next = nextEnabledIndex(options, activeIndex, 1);
        if (next !== -1) setActiveIndex(next);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openPopover(selectedIndex >= 0 ? selectedIndex : lastEnabledIndex(options));
      } else {
        const prev = nextEnabledIndex(options, activeIndex, -1);
        if (prev !== -1) setActiveIndex(prev);
      }
      return;
    }
    if (event.key === "Home") {
      if (!open) return;
      event.preventDefault();
      const first = firstEnabledIndex(options);
      if (first !== -1) setActiveIndex(first);
      return;
    }
    if (event.key === "End") {
      if (!open) return;
      event.preventDefault();
      const last = lastEnabledIndex(options);
      if (last !== -1) setActiveIndex(last);
      return;
    }
    if (event.key === "Enter" || (event.key === " " && (!open || !typeaheadRef.current.query))) {
      event.preventDefault();
      if (!open) {
        openPopover();
      } else if (activeIndex >= 0 && options[activeIndex] && !options[activeIndex].disabled) {
        pickOption(options[activeIndex]);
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

  const displayLabel = selectedOption?.label ?? placeholder ?? "";
  const isPlaceholder = !selectedOption;
  const activeOptionId =
    open && activeIndex >= 0 && activeIndex < options.length
      ? `${listId}-opt-${activeIndex}`
      : undefined;

  return (
    <span className={`ui-select-root ui-select-root-${variant}${className ? ` ${className}` : ""}`}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="combobox"
        className={`ui-select ui-select-${variant}`}
        disabled={isDisabled}
        autoFocus={autoFocus}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeOptionId}
        title={title ?? displayLabel}
        onClick={() => {
          if (open) closePopover();
          else openPopover();
        }}
        onKeyDown={handleKeyDown}
      >
        <span className={`ui-select-label clip${isPlaceholder ? " is-empty" : ""}`}>
          {displayLabel}
        </span>
        <Icon name="chevronDown" className="ui-select-chevron" />
      </button>

      <div
        ref={panelRef}
        id={listId}
        popover={SUPPORTS_POPOVER ? "manual" : undefined}
        data-popover-surface=""
        className="ui-select-popover"
        role="listbox"
        aria-labelledby={ariaLabelledBy ?? triggerId}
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
        <div className="ui-select-list">
          {options.map((opt, idx) => {
            const isSelected = selectedOption?.value === opt.value;
            const isActive = idx === activeIndex;
            return (
              <div
                key={opt.value}
                id={`${listId}-opt-${idx}`}
                role="option"
                aria-selected={isSelected}
                aria-disabled={opt.disabled || undefined}
                data-active={isActive && !opt.disabled ? "" : undefined}
                className="ui-select-option"
                onMouseDown={(event) => event.preventDefault()}
                onPointerMove={() => {
                  if (!opt.disabled && activeIndex !== idx) setActiveIndex(idx);
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  pickOption(opt);
                }}
              >
                <span className="ui-select-option-label clip">{opt.label}</span>
                {isSelected && <Icon name="check" className="ui-select-check" />}
              </div>
            );
          })}
        </div>
      </div>
    </span>
  );
}
