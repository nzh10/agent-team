import { useEffect, useState, type ReactNode } from "react";
import type { QuotaRow, QuotaState, QuotaWindow } from "../../../shared/quota";
import { Icon } from "../ui/Icon";
import { SidebarPopover } from "./SidebarPopover";
import {
  windowLabel,
  formatShortDateTime,
  GOOGLE_AI_ULTRA,
  isQuotaStale,
  quotaRowLabels,
  remaining,
  resetLabel,
} from "../ui/quota";
import "./QuotaPanel.css";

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

function WindowValue({
  window: w,
  now,
  badge,
}: {
  window: QuotaWindow;
  now: number;
  badge?: ReactNode;
}) {
  const left = remaining(w.usedPct);
  return (
    <span className="quota-value">
      <b data-tone={left.tone}>{left.text}%</b>
      {w.resetsAt && (
        <time dateTime={new Date(w.resetsAt).toISOString()} title={formatShortDateTime(w.resetsAt)}>
          {resetLabel(windowLabel(w.label), w.resetsAt, now)}
        </time>
      )}
      {badge}
    </span>
  );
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
  const hasMonthly = quota.rows.some((row) =>
    row.windows.some((w) => windowLabel(w.label) === "Monthly"),
  );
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
      {!rows.length ? (
        <span>No quota data</span>
      ) : (
        <table className="quota-details" aria-label="Remaining quota and reset times">
          <thead>
            <tr>
              <th aria-label="Provider" />
              <th scope="col">5H</th>
              <th scope="col">{hasMonthly ? "Period" : "7D"}</th>
            </tr>
          </thead>
          {rows.map(({ row, key, label, icon, status, available }) => {
            const five = row.windows.find((w) => windowLabel(w.label) === "5H");
            const period =
              row.windows.find((w) => windowLabel(w.label) === "7D") ??
              row.windows.find((w) => windowLabel(w.label) === "Monthly");
            const extra = row.windows.filter((w) => w !== five && w !== period);
            const stale = isQuotaStale(row, time);
            const lines = [];
            if (five || period)
              lines.push(
                <>
                  <td>{five ? <WindowValue window={five} now={time} /> : "—"}</td>
                  <td>
                    {period ? (
                      <WindowValue
                        window={period}
                        now={time}
                        badge={
                          windowLabel(period.label) === "Monthly" ? (
                            <abbr className="quota-period" title="Monthly">
                              1M
                            </abbr>
                          ) : hasMonthly ? (
                            <span className="quota-period">7D</span>
                          ) : undefined
                        }
                      />
                    ) : (
                      "—"
                    )}
                  </td>
                </>,
              );
            for (const w of extra)
              lines.push(
                <td colSpan={2}>
                  {windowLabel(w.label)} <WindowValue window={w} now={time} />
                </td>,
              );
            if (!available || !row.windows.length)
              lines.push(
                <td colSpan={2}>
                  {status}
                  {row.reason === "waiting for provider setup" && quota.setupCommand && (
                    <>
                      {" "}
                      · <code>{quota.setupCommand}</code>
                    </>
                  )}
                </td>,
              );
            return (
              <tbody key={key}>
                {lines.map((cells, i) => (
                  <tr key={i}>
                    {i === 0 && (
                      <th
                        scope="rowgroup"
                        rowSpan={lines.length}
                        title={label}
                        aria-current={row.active || undefined}
                      >
                        {icon ? (
                          <img
                            className="quota-logo"
                            alt={label}
                            src={`icons/quota/${icon}.svg`}
                            draggable={false}
                          />
                        ) : (
                          label
                        )}
                        {stale && (
                          <small title={"Updated " + formatShortDateTime(row.observedAt)}>
                            Stale
                          </small>
                        )}
                      </th>
                    )}
                    {cells}
                  </tr>
                ))}
              </tbody>
            );
          })}
        </table>
      )}
    </SidebarPopover>
  );
}
