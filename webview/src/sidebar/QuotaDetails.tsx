import type { ReactNode } from "react";
import type { QuotaRow, QuotaState, QuotaWindow } from "../../../shared/quota";
import { formatShortDateTime, isQuotaStale, remaining, resetLabel, windowLabel } from "../ui/quota";

export interface QuotaDisplayRow {
  row: QuotaRow;
  label: string;
  icon: string | undefined;
  status: string;
  available: boolean;
  key: string;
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

export function QuotaDetails({
  quota,
  rows,
  time,
}: {
  quota: QuotaState;
  rows: QuotaDisplayRow[];
  time: number;
}) {
  if (!rows.length) return <span>No quota data</span>;
  const hasMonthly = quota.rows.some((row) =>
    row.windows.some((w) => windowLabel(w.label) === "Monthly"),
  );
  return (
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
                      <small title={"Updated " + formatShortDateTime(row.observedAt)}>Stale</small>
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
  );
}
