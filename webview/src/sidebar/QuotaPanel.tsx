import { lazy, Suspense, useEffect, useState } from "react";
import type { QuotaRow, QuotaState } from "../../../shared/quota";
import { Icon } from "../ui/Icon";
import { SidebarPopover } from "./SidebarPopover";
import { GOOGLE_AI_ULTRA, quotaRowLabels, remaining } from "../ui/quota";
import "./QuotaPanel.css";

const LazyQuotaDetails = lazy(() =>
  import("./QuotaDetails").then((m) => ({ default: m.QuotaDetails })),
);

function quotaIcon(row: QuotaRow) {
  switch (row.provider) {
    case "native-codex":
    case "openai-codex":
      return "codex";
    case "kimi-coding":
      return "kimi";
    case GOOGLE_AI_ULTRA:
      return "google";
    case "antigravity-acp":
      if (/gemini/i.test(row.name)) return "gemini";
      if (/claude/i.test(row.name)) return "claude";
  }
}

const ARC = "M6.44 31.9A19 19 0 1 1 37.56 31.9";

export function QuotaPanel({
  quota,
  now,
  refresh,
  connected,
  sidebarOpen,
}: {
  quota: QuotaState;
  now: number;
  refresh?: (force?: boolean) => void;
  connected: boolean;
  sidebarOpen: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [clock, setClock] = useState(now);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setClock(Date.now()), 60000);
    return () => clearInterval(timer);
  }, [open]);
  const time = Math.max(now, clock);
  const refreshing = connected && quota.refreshing;
  const labels = quotaRowLabels(quota.rows);
  const rows = quota.rows.map((row, i) => {
    const available = row.availability === "available";
    const statusOnly = row.provider === GOOGLE_AI_ULTRA && !row.windows.length;
    const status = statusOnly
      ? available
        ? "Ready"
        : "Not available"
      : row.reason === "waiting for provider setup"
        ? "Waiting for provider setup"
        : (row.reason ?? (available ? "No usage reported" : row.availability));
    const gauge = row.windows.length
      ? remaining(Math.max(...row.windows.map((w) => w.usedPct)))
      : null;
    return {
      row,
      label: labels[i],
      icon: quotaIcon(row),
      status,
      gauge,
      available,
      key: row.provider + "/" + row.name,
    };
  });
  return (
    <SidebarPopover
      label="Quota"
      sidebarOpen={sidebarOpen}
      className="quota-popover tnum"
      triggerClass="quota-panel system-status-panel tnum"
      onOpenChange={(visible) => {
        setOpen(visible);
        if (visible) {
          setClock(Date.now());
          if (connected) refresh?.(false);
        }
      }}
      triggerContent={
        rows.length ? (
          <>
            {rows.map(({ row, key, label, status, gauge, available, icon }) => (
              <span
                key={key}
                className="quota-gauge"
                title={label + " · " + (gauge ? gauge.text + "% left" : status)}
                aria-current={row.active || undefined}
                data-tone={available ? (gauge?.tone ?? "healthy") : "unknown"}
              >
                <span className="quota-dial">
                  <svg viewBox="0 0 44 36" aria-hidden="true">
                    <path d={ARC} strokeDasharray={gauge ? undefined : "0.5 5"} />
                    {gauge && gauge.pct > 0 && (
                      <path
                        d={ARC}
                        pathLength="100"
                        strokeDasharray={gauge.pct + " 100"}
                        stroke="currentColor"
                      />
                    )}
                  </svg>
                  {icon ? (
                    <img
                      className="quota-logo"
                      alt={label}
                      src={`icons/quota/${icon}.svg`}
                      draggable={false}
                    />
                  ) : (
                    <span className="clip">{label.split(":")[0]}</span>
                  )}
                </span>
                {gauge ? (
                  <strong>{gauge.text}</strong>
                ) : (
                  <span className="quota-dot" role="img" aria-label={status} />
                )}
              </span>
            ))}
          </>
        ) : (
          <span>Quota · No data</span>
        )
      }
      headerAction={
        refresh && (
          <button
            type="button"
            disabled={!connected || quota.refreshing}
            onClick={() => refresh(true)}
            aria-busy={refreshing}
            aria-label={refreshing ? "Refreshing…" : "Refresh quota"}
            title="Refresh quota"
          >
            <Icon name="refresh" className={refreshing ? "action-spinning" : undefined} />
          </button>
        )
      }
    >
      {(visible) =>
        visible && (
          <Suspense fallback={null}>
            <LazyQuotaDetails quota={quota} rows={rows} time={time} />
          </Suspense>
        )
      }
    </SidebarPopover>
  );
}
