import type { ModelOption } from "../domain/client";
import { Select, type SelectOption } from "../ui/Select";
import { sameLogicalModel } from "./models";

export function selectableLevels(levels?: string[]): levels is string[] {
  return !!levels?.some((level) => level !== "off");
}

// The effort levels a model takes, and the one it runs at when none is chosen.
export function effortOf(
  models: ModelOption[],
  model: string,
): { levels: string[]; fallback?: string } {
  const opt =
    models.find((m) => m.id === model) ?? models.find((m) => sameLogicalModel(m.id, model));
  return {
    levels: selectableLevels(opt?.effortLevels) ? opt.effortLevels : [],
    fallback: opt?.effort ?? opt?.defaultEffort,
  };
}

export function defaultEffortLabel(fallback?: string) {
  return fallback ? `default (${fallback})` : "default";
}

// Effort levels, "" for the model's default (`fallback`, when known): always
// for a new agent, for a running one only while none is set (set_effort moves
// between levels, not back to none). Nothing when there are no levels.
export function EffortSelect({
  id,
  levels,
  fallback,
  value,
  onChange,
  variant = "field",
  className,
  label,
  fresh = false,
  disabled = false,
}: {
  id?: string;
  levels: string[];
  fallback?: string;
  value: string;
  onChange: (effort: string) => void;
  variant?: "field" | "inline" | "ghost";
  className?: string;
  label: string;
  fresh?: boolean;
  disabled?: boolean;
}) {
  if (levels.length === 0) return null;
  const options: SelectOption[] = [
    ...(fresh || !value ? [{ value: "", label: defaultEffortLabel(fallback) }] : []),
    // A level saved before the model's list lost it still shows as it is.
    ...[...(value && !levels.includes(value) ? [value] : []), ...levels].map((l) => ({
      value: l,
      label: l,
    })),
  ];
  return (
    <Select
      id={id}
      variant={variant}
      className={className}
      disabled={disabled}
      ariaLabel={label}
      title={label}
      value={value}
      options={options}
      onChange={onChange}
    />
  );
}
