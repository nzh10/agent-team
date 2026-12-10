import { useCallback, useLayoutEffect, useRef, useState } from "react";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  title?: string;
}

/** Reuses `.bp-views` with a compositor-only sliding `.bp-thumb` indicator. */
export function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (next: T) => void;
  className?: string;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ left: number; width: number; animate: boolean } | null>(
    null,
  );
  const hasMeasured = useRef(false);

  const measure = useCallback((animate: boolean) => {
    const group = groupRef.current;
    const active = group?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    if (!group || !active || active.offsetWidth === 0) {
      setThumb(null);
      return;
    }
    const left = active.offsetLeft;
    const width = active.offsetWidth;
    setThumb((prev) =>
      prev && prev.left === left && prev.width === width ? prev : { left, width, animate },
    );
    hasMeasured.current = true;
  }, []);

  useLayoutEffect(() => {
    measure(hasMeasured.current);
  }, [value, options, measure]);

  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(group);
    return () => ro.disconnect();
  }, [measure]);

  return (
    <div
      ref={groupRef}
      className={`bp-views${thumb ? " has-thumb" : ""}${className ? ` ${className}` : ""}`}
      role="group"
      aria-label={label}
    >
      {thumb && (
        <span
          className="bp-thumb"
          aria-hidden="true"
          style={{
            width: `${thumb.width}px`,
            transform: `translateX(${thumb.left}px)`,
            ...(thumb.animate ? {} : { transition: "none" }),
          }}
        />
      )}
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          title={opt.title}
          aria-pressed={value === opt.value}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
