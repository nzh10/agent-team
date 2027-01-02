import type { MemoryCard } from "../../../shared/memory";
import { createContext, useContext, useState, type MouseEventHandler, type ReactNode } from "react";
import { CopyButton } from "../ui/CopyButton";
import { Icon, type IconName } from "../ui/Icon";

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens)) return "0";
  const abs = Math.abs(tokens);
  if (abs >= 1_000_000) return `${(tokens / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2)}M`;
  if (abs >= 1_000) return `${(tokens / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}k`;
  return Math.round(tokens).toLocaleString();
}

export function formatPercentage(part: number, total: number): string | null {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return null;
  const pct = (part / total) * 100;
  return `${pct.toFixed(1)}%`;
}

const categoryLabels: Record<string, string> = {
  preference_taste: "Preference & Taste",
  lesson_antipattern: "Lesson & Guardrail",
  user_profile: "User Profile",
  environment_infra: "Environment & Infra",
  core_rule: "Core Rule",
};
export const memoryCategories = Object.keys(categoryLabels);

export function humanCategoryLabel(category: string): string {
  return (
    categoryLabels[category] ??
    category.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

export const ProjectNamesContext = createContext<ReadonlyMap<string, string>>(new Map());

export function ProjectScope({ card }: { card: MemoryCard }) {
  const projectNames = useContext(ProjectNamesContext);
  const scope = card.projectScope;
  const resolved = scope ? (projectNames.get(scope) ?? scope) : null;
  return (
    <span className="mem-pill" title={scope && resolved !== scope ? scope : undefined}>
      {resolved ? `Project: ${resolved}` : "Global"}
    </span>
  );
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

export function cardDate(card: MemoryCard) {
  const observed = card.asOfRange?.trim() || card.asOf?.trim() || card.sourceSentAt?.trim();
  if (!observed) return { label: "Created", text: new Date(card.createdAt).toLocaleDateString() };
  let text = observed;
  if (/^\d{10,13}$/.test(observed)) {
    text = new Date(Number(observed) * (observed.length === 10 ? 1000 : 1)).toLocaleDateString();
  } else if (ISO_TIMESTAMP_RE.test(observed)) {
    const parsed = Date.parse(observed);
    if (Number.isFinite(parsed)) text = new Date(parsed).toLocaleDateString();
  }
  return { label: "Observed", text };
}

export function cardHeadline(card: { title: string; content: string }): string {
  const explicit = card.title.trim();
  if (explicit) return explicit;
  const firstLine = card.content.trim().split(/\r?\n/, 1)[0] ?? "";
  const clause = firstLine.split(/[。；！？]/, 1)[0]?.trim() || firstLine;
  return clause.length > 48 ? `${clause.slice(0, 48).trimEnd()}…` : clause;
}

export function Disclosure({
  label,
  icon,
  children,
  className,
  defaultOpen = false,
  onExpand,
}: {
  label: ReactNode;
  icon?: IconName;
  children: ReactNode;
  className?: string;
  defaultOpen?: boolean;
  onExpand?: () => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={className}>
      <button
        type="button"
        className="mem-fold"
        aria-expanded={open}
        onClick={() => {
          if (!open) onExpand?.();
          setOpen(!open);
        }}
      >
        {icon && <Icon name={icon} />}
        <span>{label}</span>
        <Icon className="mem-caret" name="chevron" />
      </button>
      <div className="mem-fold-body" inert={!open} aria-hidden={!open}>
        <div>{children}</div>
      </div>
    </div>
  );
}

export interface SectionHeaderProps {
  icon?: IconName;
  title: string;
  subtitle?: ReactNode;
  trailing?: ReactNode;
}

export function SectionHeader({ icon, title, subtitle, trailing }: SectionHeaderProps) {
  return (
    <div className="mem-sec-head">
      <div className="mem-sec-title-group">
        {icon && <Icon name={icon} />}
        <span className="mem-sec-title">{title}</span>
        {subtitle && <span className="mem-sec-sub tnum">{subtitle}</span>}
      </div>
      {trailing && <div className="mem-sec-trailing">{trailing}</div>}
    </div>
  );
}

export interface PanelButtonProps {
  icon?: IconName;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  title?: string;
}

export function PanelButton({
  icon,
  children,
  onClick,
  disabled,
  className,
  "aria-label": ariaLabel,
  title,
}: PanelButtonProps) {
  return (
    <button
      type="button"
      className={className ?? "panel-btn"}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

export function PanelIconButton({
  icon,
  label,
  title = label,
  description,
  onClick,
  disabled,
  danger,
  ariaDisabled,
}: {
  icon: IconName;
  label: string;
  title?: string;
  description?: string;
  onClick: MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  danger?: boolean;
  ariaDisabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`panel-btn icon-btn${danger ? " danger" : ""}`}
      aria-label={label}
      aria-description={description}
      aria-disabled={ariaDisabled}
      title={title}
      disabled={disabled}
      onClick={ariaDisabled ? undefined : onClick}
    >
      <Icon name={icon} />
    </button>
  );
}

export function StatusGlyph({ icon, label }: { icon: IconName; label: string }) {
  return (
    <span className="mem-status-glyph" role="img" aria-label={label} title={label}>
      <Icon name={icon} />
    </span>
  );
}

export function PromptPreview({ text }: { text: string }) {
  return (
    <div className="mem-prompt-result mem-reveal">
      <pre className="mem-prompt-preview">{text}</pre>
      <CopyButton
        label="Copy prompt preview"
        className="panel-btn icon-btn"
        source={text}
        text={() => text}
      />
    </div>
  );
}

export function BrowserNote({
  role,
  children,
}: {
  role?: "alert" | "status";
  children: ReactNode;
}) {
  return (
    <div className="mem-note" role={role}>
      {children}
    </div>
  );
}

export function ErrorBanner({
  message,
  actionLabel,
  onAction,
}: {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="mem-error-banner" role="alert">
      <Icon name="alert" />
      <span className="mem-error-text">{message}</span>
      {actionLabel && onAction && (
        <PanelIconButton icon="refresh" label={actionLabel} onClick={onAction} />
      )}
    </div>
  );
}

export interface MeterSegment {
  value: number;
  color: string;
  label: string;
}

export function TokenMeterBar({ segments }: { segments: readonly MeterSegment[] }) {
  const total = segments.reduce((sum, s) => sum + Math.max(0, s.value), 0);
  return (
    <div className="mem-meter" role="img" aria-label="Token composition">
      {total > 0 ? (
        segments.map((seg) => {
          if (seg.value <= 0) return null;
          const pct = (seg.value / total) * 100;
          return (
            <span
              key={seg.label}
              className="mem-meter-seg"
              style={{ width: `${pct}%`, backgroundColor: seg.color }}
              title={`${seg.label}: ${formatTokenCount(seg.value)}`}
            />
          );
        })
      ) : (
        <span className="mem-meter-empty" />
      )}
    </div>
  );
}

export function Metric({
  label,
  value,
  sub,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
}) {
  return (
    <div className="mem-metric">
      <span className="mem-metric-label">{label}</span>
      <span className="mem-metric-val tnum">{value}</span>
      {sub && <span className="mem-metric-sub tnum">{sub}</span>}
    </div>
  );
}
