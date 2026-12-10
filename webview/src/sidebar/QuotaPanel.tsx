import { useEffect, useId, useState } from "react";
import type { QuotaState } from "../../../shared/quota";
import { formatRelative } from "../ui/format";
import { Icon } from "../ui/Icon";
import { SidebarDisclosure } from "./SidebarDisclosure";
import {
  detailWindowLabel,
  formatShortDateTime,
  GOOGLE_AI_ULTRA,
  isQuotaStale,
  quotaRowLabels,
  quotaConstraintTone,
  quotaWaitingHint,
  selectSummaryWindows,
  shortWindowLabel,
} from "./quota";

export function QuotaPanel({
  quota,
  now,
  refresh,
  connected,
}: {
  quota: QuotaState;
  now: number;
  refresh?: (force?: boolean, providers?: readonly string[]) => void;
  connected: boolean;
}) {
  const panelId = useId();
  const [clock, setClock] = useState(now);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (expanded.size === 0) return;
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [expanded.size]);

  // Clamp against `now` so a fresh prop snapshot never appears older than a lagging local tick.
  const displayTime = Math.max(now, clock);
  const labels = quotaRowLabels(quota.rows);

  const toggleRow = (key: string, provider: string) => {
    const opening = !expanded.has(key);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
    if (opening) setClock(Date.now());
    if (opening && connected) refresh?.(false, [provider]);
  };

  return (
    <section className="quota-panel system-status-panel" aria-label="Quota used">
      <header className="quota-header">
        <span className="quota-heading">Quota used</span>
        {quota.rows.length === 0 && <span className="quota-detail-meta">No quota data</span>}
        {refresh && (expanded.size > 0 || quota.rows.length === 0) && (
          <button
            type="button"
            className="quota-refresh"
            disabled={!connected || quota.refreshing}
            onClick={() => refresh(true)}
            aria-label={quota.refreshing ? "Refreshing…" : "Refresh"}
            title={quota.refreshing ? "Refreshing…" : "Refresh quota"}
          >
            <Icon name="refresh" />
          </button>
        )}
      </header>
      {quota.rows.length > 0 && (
        <div className="quota-list">
          {quota.rows.map((row, index) => {
            const key = `${row.provider}/${row.name}`;
            const open = expanded.has(key);
            const detailsId = `${panelId}-row-${index}`;
            const isUnavailable = row.availability !== "available";
            const statusOnly = row.provider === GOOGLE_AI_ULTRA && row.windows.length === 0;
            const waitingHint = isUnavailable && !statusOnly ? quotaWaitingHint(row) : undefined;
            const isError = isUnavailable && !statusOnly && !waitingHint;
            const needsSetup = row.reason === "waiting for ACP setup";
            const isStale = isQuotaStale(row, displayTime);
            const summaryWindows = selectSummaryWindows(row.windows);
            const [first, second] = summaryWindows;
            const highest = second && second.usedPct > first.usedPct ? second : first;
            const statusText = statusOnly
              ? isUnavailable
                ? "Not available"
                : "Ready"
              : needsSetup
                ? "Waiting for explicit ACP setup"
                : waitingHint
                  ? (row.reason ?? waitingHint)
                  : [row.availability, row.reason].filter(Boolean).join(": ");
            const rowLabel = labels[index];

            return (
              <div
                className={`quota-group${open ? " open" : ""}${isError ? " quota-group-error" : ""}`}
                key={key}
              >
                <button
                  type="button"
                  className="quota-row-toggle"
                  aria-current={row.active || undefined}
                  aria-expanded={open}
                  aria-controls={detailsId}
                  onClick={() => toggleRow(key, row.provider)}
                  title={statusOnly || isUnavailable ? `${rowLabel} — ${statusText}` : rowLabel}
                >
                  <span className="quota-caret" aria-hidden="true">
                    ▸
                  </span>{" "}
                  <span className="clip quota-name">{rowLabel}</span>{" "}
                  <span className="quota-summary">
                    {statusOnly && <span className="quota-detail-meta">{statusText}</span>}
                    {waitingHint && <span className="quota-detail-meta">{waitingHint}</span>}
                    {isError && (
                      <span className="quota-status-error" title={statusText}>
                        <span
                          role="img"
                          className="quota-badge quota-badge-error"
                          aria-label={statusText}
                        >
                          !
                        </span>
                        {!row.windows.length && (row.reason ?? row.availability)}
                      </span>
                    )}
                    {summaryWindows.map((w) => {
                      const pct = Math.round(w.usedPct);
                      return (
                        <span
                          className={w === highest ? "quota-metric quota-highest" : "quota-metric"}
                          key={w.label}
                        >
                          <span className="quota-win-label">{shortWindowLabel(w.label)}</span>{" "}
                          <span
                            className={`quota-pct quota-pct-${quotaConstraintTone(w.usedPct, !isUnavailable)}`}
                          >
                            {pct}%
                          </span>
                        </span>
                      );
                    })}
                  </span>
                </button>
                <SidebarDisclosure id={detailsId} className="quota-details" open={open}>
                  <div className="quota-details-content">
                    {isUnavailable && !statusOnly && (
                      <div className={isError ? "quota-detail-status" : "quota-detail-meta"}>
                        {statusText}
                        {needsSetup && quota.acpPrepareStep && (
                          <>
                            {": "}
                            <code>{quota.acpPrepareStep}</code>
                          </>
                        )}
                      </div>
                    )}
                    {row.windows.map((w) => {
                      const pct = Math.round(w.usedPct);
                      return (
                        <div className="quota-detail-window" key={w.label}>
                          <span className="quota-detail-main">
                            <span className="quota-detail-label">
                              {detailWindowLabel(w.label)}:
                            </span>{" "}
                            <span
                              className={`quota-pct quota-pct-${quotaConstraintTone(w.usedPct, !isUnavailable)}`}
                            >
                              {pct}% used
                            </span>
                          </span>
                          {w.resetsAt && (
                            <>
                              {" "}
                              <span className="quota-detail-reset">
                                Resets {formatShortDateTime(w.resetsAt)}
                              </span>
                            </>
                          )}
                        </div>
                      );
                    })}
                    <div className="quota-detail-meta">
                      {statusOnly
                        ? "No usage percentages reported."
                        : row.windows.length > 0 && row.observedAt > 0
                          ? `${isStale ? "Stale, updated" : "Updated"} ${formatRelative(row.observedAt, displayTime)}`
                          : "Not yet observed"}
                    </div>
                  </div>
                </SidebarDisclosure>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
