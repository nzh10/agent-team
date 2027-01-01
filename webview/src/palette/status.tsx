import { useState, useEffect } from "react";
import type { UsageOverviewResponse } from "../../../shared/usage";
import { indexIssues } from "../../../shared/board";
import { useServerSelector } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { workspaceStatus } from "../workspace/agents";
import {
  quotaIcon,
  quotaRowLabels,
  remaining,
  windowLabel,
  formatShortDateTime,
  isQuotaStale,
  GOOGLE_AI_ULTRA,
} from "../ui/quota";

export function MobileStatus({ open }: { open: () => void }) {
  const rows = useServerSelector((s) => s.quota?.rows);
  const available = rows?.filter(
    (r) => r.availability === "available" && r.windows.length && !isQuotaStale(r, Date.now()),
  );
  const row = available?.find((r) => r.active) ?? available?.[0];
  const window = row?.windows.reduce((a, b) => (a.usedPct > b.usedPct ? a : b));
  const icon = row ? quotaIcon(row) : undefined;
  const left = window ? remaining(window.usedPct) : null;
  const win = window ? windowLabel(window.label) : null;
  const summary =
    row && left && win ? `${quotaRowLabels([row])[0]} · ${win} ${left.text}% left` : "Usage";

  return (
    <button
      type="button"
      className="btn-inline btn-quiet palette-status"
      aria-label="Open Usage"
      title={summary}
      onClick={open}
    >
      {icon ? (
        <img
          className="quota-logo palette-status-logo"
          alt=""
          src={`icons/quota/${icon}.svg`}
          draggable={false}
        />
      ) : (
        <Icon name="usage" />
      )}
      {left && win ? (
        <span className="palette-status-meta tnum">
          <span>{win}</span>
          <span aria-hidden="true">·</span>
          <strong className="palette-status-pct" data-tone={left.tone}>
            {left.text}%
          </strong>
          <span>left</span>
        </span>
      ) : (
        <span>Usage</span>
      )}
    </button>
  );
}

export function ProjectSummary({ ids }: { ids: string[] }) {
  const workspaces = useServerSelector((s) => s.workspaces);
  const issues = useServerSelector((s) => s.issues);
  const projects = useServerSelector((s) => s.projects);
  return (
    <div className="palette-summary">
      {projects
        .filter((p) => ids.includes(p.id))
        .map((p) => {
          const workers = workspaces.filter(
            (w) =>
              w.projectLink?.projectId === p.id &&
              w.projectLink.role === "worker" &&
              !w.archivedAt &&
              workspaceStatus(w) !== "idle",
          );
          const tasks = p.objectives.flatMap((o) =>
            "error" in o || o.archived || o.status !== "active"
              ? []
              : o.tasks.filter((t) => t.state !== "done" && t.state !== "dropped"),
          );
          const open = [...indexIssues(issues[p.id] ?? []).values()].filter(
            (i) => i.issue.state !== "accepted",
          );
          return (
            <div key={p.id}>
              <strong>{p.name}</strong> · {workers.length} active workers · {tasks.length} pending
              tasks · {open.length} open issues
            </div>
          );
        })}
    </div>
  );
}

function usageText(u: UsageOverviewResponse) {
  const tokens = u.input + u.output + u.cacheRead + u.cacheWrite;
  return [
    "Today · " + tokens.toLocaleString() + " tokens · " + u.count.toLocaleString() + " calls",
    ...Object.entries(u.costs).flatMap(([basis, cost]) =>
      cost == null ? [] : [basis + " $" + cost.toFixed(2)],
    ),
    u.unpriced && u.unpriced + " unpriced",
    (u.sourcesPending || u.incompleteSources > 0) && "Partial data",
  ]
    .filter(Boolean)
    .join("\n");
}

export function useStatusText(kind: "quota" | "usage" | undefined) {
  const quota = useServerSelector((s) => (kind === "quota" ? s.quota : null));
  const [usage, setUsage] = useState<string>();
  useEffect(() => {
    if (kind !== "usage") return;
    const controller = new AbortController();
    const since = new Date().setHours(0, 0, 0, 0);
    const until = Date.now() + 1;
    void fetch(`api/usage/overview?since=${since}&until=${until}`, { signal: controller.signal })
      .then(async (r) =>
        r.ok ? usageText((await r.json()) as UsageOverviewResponse) : "Usage unavailable",
      )
      .then(setUsage, () => {
        if (!controller.signal.aborted) setUsage("Usage unavailable");
      });
    return () => controller.abort();
  }, [kind]);
  if (kind === "usage") return usage ?? "Loading today’s usage…";
  if (kind !== "quota") return;
  if (!quota?.rows.length) return "No quota reported";
  const labels = quotaRowLabels(quota.rows);
  return quota.rows
    .map((row, i) => {
      const status =
        row.availability !== "available"
          ? (row.reason ?? row.availability)
          : row.windows.length
            ? row.windows
                .map(
                  (w) =>
                    windowLabel(w.label) +
                    " · " +
                    remaining(w.usedPct).text +
                    "% left" +
                    (w.resetsAt ? " · resets " + formatShortDateTime(w.resetsAt) : ""),
                )
                .join("\n")
            : row.provider === GOOGLE_AI_ULTRA
              ? "Ready"
              : "No usage reported";
      return labels[i] + (isQuotaStale(row, Date.now()) ? " · stale" : "") + "\n" + status;
    })
    .join("\n\n");
}

export function InlineStatus({ kind }: { kind: "quota" | "usage" }) {
  return <div className="palette-summary">{useStatusText(kind)}</div>;
}
