import type { ReactNode } from "react";
import { useId, useRef, useState } from "react";
import type { UsageOverview as OverviewData } from "../../../shared/usage";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import {
  chartHeight,
  compact,
  computeGroupSize,
  computeXTicks,
  count,
  fmtCachePct,
  fmtCallCount,
  fmtCalls,
  formatBucketLabel,
  formatChartInterval,
  hourOnly,
  hoverTipLeft,
  roundedTopBarPath,
  share,
  shortDate,
  tokenKeys,
  totalTokens,
  UsageChartTooltip,
  UsageKpis,
  useColumnGlide,
  useContainerWidth,
  useReducedMotion,
} from "./UsageShared";
import "./UsageOverview.css";
type TrendRow = OverviewData["trend"][number];
const tokenSeries = tokenKeys.map((key) => ({
  label:
    key === "input"
      ? "Uncached input"
      : `${key.charAt(0).toUpperCase()}${key.slice(1).replace(/([a-z])([A-Z])/, "$1 $2")}`,
  fill: `usage-fill-${key}`,
  paint: `var(--usage-${key})`,
  tokens: (row: TrendRow) => row[key],
}));
type Series = (typeof tokenSeries)[number] & { model?: string | null };
function modelSeries(rows: TrendRow[], modelColors: ReadonlyMap<string | null, number>): Series[] {
  const totals = new Map<string | null, number>();
  for (const { model, tokens } of rows.flatMap((r) => r.models))
    if (tokens > 0) totals.set(model, (totals.get(model) ?? 0) + tokens);
  const top = Array.from(totals)
    .sort(
      (a, b) =>
        b[1] - a[1] ||
        (modelColors.get(a[0]) ?? Number.MAX_SAFE_INTEGER) -
          (modelColors.get(b[0]) ?? Number.MAX_SAFE_INTEGER),
    )
    .slice(0, 6)
    .map(([model]) => model);
  const topSet = new Set(top);
  const folded = (row: TrendRow) =>
    row.other + row.models.reduce((sum, e) => (topSet.has(e.model) ? sum : sum + e.tokens), 0);
  let fallback = modelColors.size;
  const series: Series[] = top.map((model) => {
    const colorIndex = modelColors.get(model) ?? fallback++;
    return {
      label: model || "Unknown model",
      fill: `usage-overview-family-${colorIndex % 6}`,
      paint: `var(--usage-family-${colorIndex % 6})`,
      model,
      tokens: (row: TrendRow) => row.models.find((e) => e.model === model)?.tokens ?? 0,
    };
  });
  if (rows.some((row) => folded(row) > 0))
    series.push({
      label: "Other",
      fill: "usage-overview-other",
      paint: "var(--text-secondary)",
      tokens: folded,
    });
  return series;
}
export type TrendMode = "types" | "models";
export type WorkspaceRef = {
  id: string;
  name?: string | null;
  archivedAt?: number | null;
  // When set (e.g. an aside room), jumping selects this target workspace instead;
  // `null` keeps the entry visible as existing without making it jumpable.
  targetWorkspaceId?: string | null;
};
function TrendChart({
  data,
  since,
  until,
  granularity,
  ui,
}: {
  data: OverviewData;
  since: number;
  until: number;
  granularity: "day" | "hour";
  ui: {
    mode: TrendMode;
    setMode: (mode: TrendMode) => void;
    label?: string;
    spot: string | null;
    onSpot: (model: string) => void;
    colors: ReadonlyMap<string | null, number>;
  };
}) {
  const { mode, setMode, label: channelLabel, spot: rawSpot, onSpot, colors } = ui;
  const chartId = useId();
  const mobile = useMedia(PHONE);
  const reduced = useReducedMotion();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const step = granularity === "hour" ? 3_600_000 : 86_400_000;
  const first = Math.floor(since / step) * step;
  const bucketCount = Math.ceil((until - first) / step);
  const valid = until > since && (granularity !== "hour" || bucketCount <= 169);
  const measuredW = useContainerWidth(wrapRef, valid);
  // Group sparse UTC buckets before filling display gaps so large empty ranges stay cheap.
  const groupSize = computeGroupSize(granularity, bucketCount, mobile);
  const rawCount = valid ? bucketCount : 0;
  const groups = new Map<number, TrendRow[]>();
  for (const row of data.trend) {
    const index = (Date.parse(row.day) - first) / step;
    if (!(index >= 0 && index < rawCount && Number.isInteger(index))) continue;
    const group = Math.floor(index / groupSize);
    const present = groups.get(group);
    if (present) present.push(row);
    else groups.set(group, [row]);
  }
  const displayRows = Array.from({ length: Math.ceil(rawCount / groupSize) }, (_, gi) => {
    const present = groups.get(gi);
    if (!present) return undefined;
    const models = new Map<string | null, number>();
    for (const { model, tokens } of present.flatMap((r) => r.models))
      models.set(model, (models.get(model) ?? 0) + tokens);
    const out = {
      day: present[0].day,
      models: Array.from(models, ([model, tokens]) => ({ model, tokens })),
    } as TrendRow;
    for (const key of ["input", "cacheRead", "cacheWrite", "output", "prompt", "other"] as const)
      out[key] = present.reduce((sum, row) => sum + row[key], 0);
    return out;
  });
  const presentRows = displayRows.flatMap((r) => (r ? [r] : []));
  const series: Series[] =
    mode === "types"
      ? tokenSeries.filter(
          ({ fill }) =>
            fill !== "usage-fill-cacheWrite" || presentRows.some((r) => r.cacheWrite > 0),
        )
      : modelSeries(presentRows, colors);
  const peak = Math.max(0, ...presentRows.map((r) => totalTokens(r)));
  const spot = rawSpot && series.some(({ model }) => model === rawSpot) ? rawSpot : null;
  // In Token types mode anchor Cache read at the base like the prototype; in Models mode anchor spotlighted model.
  const typeStackOrder = (s: Series) =>
    s.fill === "usage-fill-cacheRead"
      ? 0
      : s.fill === "usage-fill-input"
        ? 1
        : s.fill === "usage-fill-cacheWrite"
          ? 2
          : 3;
  const drawSeries =
    mode === "types"
      ? [...series].sort((a, b) => typeStackOrder(a) - typeStackOrder(b))
      : spot
        ? [...series].sort((a, b) => Number(b.model === spot) - Number(a.model === spot))
        : series;
  const spotSeries = series.find(({ model }) => model === spot);
  const floor =
    [80, 60, 0].find((f) =>
      presentRows.every((r) => r.prompt === 0 || r.cacheRead / r.prompt >= f / 100),
    ) ?? 0;

  // Crisp 1:1 pixel-space SVG geometry (no preserveAspectRatio="none" distortion).
  const W = measuredW > 0 ? measuredW : mobile ? 364 : 1080;
  const H = chartHeight(mobile);
  const padL = mobile ? 40 : 52;
  const padR = mobile ? 34 : 42;
  const padT = 14;
  const padB = 26;
  const plotW = Math.max(120, W - padL - padR);
  const plotH = H - padT - padB;
  const baseY = padT + plotH;

  const ribbon: { points: string; gap: boolean }[] = [];
  const solid: string[] = [];
  const bridges: { x1: number; y1: number; x2: number; y2: number }[] = [];
  const points: { index: number; cx: number; y: number }[] = [];
  let prevSlice: [number, number, number, number] | undefined;
  let prevMeasured: { index: number; center: number; y: number } | undefined;
  const buckets = displayRows.map((row, index) => {
    const start = first + index * groupSize * step;
    const leftFrac = (Math.max(since, start) - since) / (until - since);
    const rightFrac =
      (Math.min(until, start + Math.min(groupSize, rawCount - index * groupSize) * step) - since) /
      (until - since);
    const left = padL + leftFrac * plotW;
    const right = padL + rightFrac * plotW;
    const width = right - left;
    const center = (left + right) / 2;
    const bar = Math.min(mobile ? 24 : 26, Math.max(mobile ? 4 : 6, width * 0.66), width * 0.88);
    const end = Math.min(start + (groupSize - 1) * step, first + (bucketCount - 1) * step);
    const label = formatBucketLabel(start, end, groupSize, granularity);
    const isShortHourly = granularity === "hour" && until - since <= 36 * 3_600_000;
    const xTick = isShortHourly ? hourOnly.format(start) : shortDate.format(start);
    let stacked = 0;
    const parts = row
      ? drawSeries.map((s) => {
          const value = s.tokens(row);
          const yBot = peak ? baseY - (stacked / peak) * plotH : baseY;
          stacked += value;
          const yRawTop = peak ? baseY - (stacked / peak) * plotH : baseY;
          const height = value > 0 && peak > 0 ? Math.max(0.8, yBot - yRawTop) : 0;
          const yTop = height > 0 ? Math.max(padT, yBot - height) : yBot;
          if (value && peak && spot && s.model === spot) {
            if (prevSlice)
              ribbon.push({
                points: `${prevSlice[1].toFixed(1)} ${prevSlice[2].toFixed(1)} ${(center - bar / 2).toFixed(1)} ${yTop.toFixed(1)} ${(center - bar / 2).toFixed(1)} ${yBot.toFixed(1)} ${prevSlice[1].toFixed(1)} ${prevSlice[3].toFixed(1)}`,
                gap: index - prevSlice[0] > 1,
              });
            prevSlice = [index, center + bar / 2, yTop, yBot];
          }
          return { ...s, value, yTop, height, bar };
        })
      : [];
    if (row && row.prompt > 0) {
      const ratio = (row.cacheRead / row.prompt - floor / 100) / (1 - floor / 100);
      const clamped = ratio < 0 ? 0 : ratio > 1 ? 1 : ratio;
      const y = baseY - clamped * plotH;
      points.push({ index, cx: center, y });
      if (prevMeasured) {
        if (index - prevMeasured.index === 1)
          solid.push(
            `${prevMeasured.center.toFixed(1)} ${prevMeasured.y.toFixed(1)} L ${center.toFixed(1)} ${y.toFixed(1)}`,
          );
        else bridges.push({ x1: prevMeasured.center, y1: prevMeasured.y, x2: center, y2: y });
      }
      prevMeasured = { index, center, y };
    }
    return {
      iso: new Date(start).toISOString(),
      row,
      left,
      width,
      center,
      label,
      xTick,
      parts,
    };
  });
  const solidPath = solid.length ? `M ${solid.join(" M ")}` : "";
  const glide = useColumnGlide(buckets, W, reduced);
  const interval = formatChartInterval(groupSize, granularity);
  const subText = `UTC ${interval}${channelLabel ? ` · ${channelLabel}` : ""}`;
  const spotTokens = presentRows.reduce((sum, row) => sum + (spotSeries?.tokens(row) ?? 0), 0);
  const totalPresent = presentRows.reduce((s, r) => s + totalTokens(r), 0);
  const descText = `${new Date(since).toISOString()} to ${new Date(until).toISOString()} (end exclusive). ${bucketCount} UTC ${granularity} buckets. ${peak > 0 ? `Peak ${count.format(peak)} tokens.` : "No dated tokens returned."} Cache read share uses the right axis, ${floor}% to 100%. Gaps have no prompt tokens.`;

  // Non-overlapping X-axis tick labels.
  const xTicks = computeXTicks({
    buckets,
    granularity,
    since,
    until,
    padL,
    padR,
    W,
    plotW,
    mobile,
    reserveRightAxis: true,
  });
  const hovered = hoverIdx !== null && hoverIdx < buckets.length ? buckets[hoverIdx] : null;

  return (
    <figure className="usage-chart">
      <figcaption className="usage-chart-head">
        <div className="usage-chart-title">
          <h3>Token usage over time</h3>
          <span className="usage-chart-sub">{subText}</span>
          {spot && spotSeries && (
            <button
              type="button"
              className="usage-spot-chip"
              title="Clear model filter"
              onClick={() => onSpot(spot)}
            >
              <span className="usage-legend-swatch" style={{ background: spotSeries.paint }} />
              <span className="clip">{`${spot} · ${compact.format(spotTokens)} (${totalPresent > 0 ? ((spotTokens / totalPresent) * 100).toFixed(1) : "0.0"}%)`}</span>
              <Icon name="close" />
            </button>
          )}
        </div>
        <SegmentedControl
          label="Chart mode"
          value={mode}
          options={[
            { value: "types", label: "Token types" },
            { value: "models", label: "Top models" },
          ]}
          onChange={(next) => (setMode(next), next === "types" && spot && onSpot(spot))}
        />
      </figcaption>
      <ul
        className="usage-legend"
        role="list"
        aria-label={`${mode === "types" ? "Token types" : "Top model families"} by UTC ${granularity} legend`}
      >
        {series.map((s) => {
          const active = typeof s.model === "string" && spot === s.model;
          const inner = (
            <>
              <i className={`usage-legend-swatch ${s.fill}`} style={{ background: s.paint }} />
              <span className="clip">{s.label}</span>
              {active && <Icon name="close" />}
            </>
          );
          return (
            <li key={`${s.fill}:${s.label}`}>
              {typeof s.model === "string" ? (
                <button
                  type="button"
                  aria-pressed={active}
                  className={`usage-legend-btn${active ? " active" : ""}${spot && !active ? " dimmed" : ""}`}
                  onClick={() => onSpot(s.model as string)}
                >
                  {inner}
                </button>
              ) : (
                <span className="usage-legend-btn">{inner}</span>
              )}
            </li>
          );
        })}
        {[
          ["usage-share-key", "Cache read share"],
          ["usage-bridge-key", "No-call bridge"],
        ].map(([cls, label]) => (
          <li key={cls}>
            <span className="usage-legend-btn">
              <i className={cls} aria-hidden="true" />
              {label}
            </span>
          </li>
        ))}
      </ul>
      {valid ? (
        <div className="usage-chart-wrap" ref={wrapRef} onMouseLeave={() => setHoverIdx(null)}>
          <div className="usage-plot">
            <svg
              role="img"
              aria-label={`${mode === "types" ? "Token types" : "Top model families"} by UTC ${granularity}`}
              aria-describedby={`${chartId}-desc`}
              width="100%"
              height={H}
              viewBox={`0 0 ${W} ${H}`}
            >
              <desc id={`${chartId}-desc`}>{descText}</desc>
              <g className="usage-grid" aria-hidden="true">
                {[0, 0.5, 1].map((t) => {
                  const y = baseY - plotH * t;
                  return (
                    <line
                      key={t}
                      className="usage-grid-line"
                      x1={padL}
                      y1={y}
                      x2={W - padR}
                      y2={y}
                    />
                  );
                })}
              </g>
              <g className="usage-token-axis" aria-hidden="true">
                {(peak > 0
                  ? [
                      [padT, compact.format(peak)],
                      [padT + plotH / 2, compact.format(peak / 2)],
                      [baseY, "0"],
                    ]
                  : [[baseY, "0"]]
                ).map(([y, lbl]) => (
                  <text
                    key={String(y)}
                    className="usage-axis-label"
                    x={padL - 6}
                    y={Number(y)}
                    dominantBaseline="central"
                    textAnchor="end"
                  >
                    {lbl}
                  </text>
                ))}
              </g>
              <g className="usage-share-axis" aria-hidden="true">
                {[
                  [padT, "100%"],
                  [padT + plotH / 2, `${(100 + floor) / 2}%`],
                  [baseY, `${floor}%`],
                ].map(([y, lbl]) => (
                  <text
                    key={String(lbl)}
                    className="usage-axis-label"
                    x={W - padR + 6}
                    y={Number(y)}
                    dominantBaseline="central"
                    textAnchor="start"
                  >
                    {lbl}
                  </text>
                ))}
              </g>
              {ribbon.map(({ points: pts, gap }, index) => (
                <polygon
                  key={index}
                  className={`usage-spot-trap${gap ? " usage-spot-gap" : ""}`}
                  points={pts}
                  style={{ fill: spotSeries?.paint }}
                />
              ))}
              {buckets.map((bucket, idx) => {
                const offset = glide?.get(bucket.iso);
                const gStyle =
                  offset !== undefined
                    ? { transform: `translateX(${offset}px)`, transition: "none" }
                    : undefined;
                const nonZero = bucket.parts.filter((p) => p.value > 0 && peak > 0);
                const topSeg = nonZero.at(-1);
                const clipId = topSeg ? `${chartId}-bar-${idx}` : undefined;
                const clipD = topSeg
                  ? roundedTopBarPath(
                      bucket.center - topSeg.bar / 2,
                      topSeg.bar,
                      topSeg.yTop,
                      baseY,
                    )
                  : "";
                return (
                  <g key={bucket.iso} className="usage-col" style={gStyle}>
                    <title>{`${bucket.label} UTC — ${bucket.row && totalTokens(bucket.row) > 0 ? bucket.parts.map((p) => `${p.label}: ${count.format(p.value)}`).join(", ") : "No tokens"}; Cache read share: ${share(bucket.row?.cacheRead ?? 0, bucket.row?.prompt ?? 0)}`}</title>
                    <g key={mode} className="usage-col-morph">
                      {clipId && clipD && (
                        <defs>
                          <clipPath id={clipId}>
                            <path d={clipD} />
                          </clipPath>
                        </defs>
                      )}
                      <g clipPath={clipId ? `url(#${clipId})` : undefined}>
                        {nonZero.map((p) => (
                          <rect
                            key={`${p.fill}:${p.label}`}
                            className={p.fill}
                            x={bucket.center - p.bar / 2}
                            y={p.yTop}
                            width={p.bar}
                            height={p.height}
                            style={{ fill: p.paint }}
                            opacity={spot && p.model !== spot ? 0.22 : undefined}
                          />
                        ))}
                      </g>
                    </g>
                    <rect
                      className="usage-bucket-hit"
                      x={bucket.left}
                      y={padT}
                      width={bucket.width}
                      height={plotH}
                      onMouseEnter={() => setHoverIdx(idx)}
                      onMouseLeave={() => setHoverIdx((cur) => (cur === idx ? null : cur))}
                    />
                  </g>
                );
              })}
              {bridges.map((s, index) => (
                <line key={index} className="usage-share-bridge" strokeDasharray="3.5 3" {...s} />
              ))}
              {solidPath && (
                <g className="usage-share-halo" aria-hidden="true">
                  <path d={solidPath} />
                </g>
              )}
              <g className="usage-share-foreground" aria-hidden="true">
                {solidPath && <path d={solidPath} />}
                {points.map((pt) => (
                  <circle
                    key={pt.index}
                    className="usage-share-point"
                    cx={pt.cx}
                    cy={pt.y}
                    r={mobile ? 2 : 3}
                  />
                ))}
              </g>
              <g className="usage-x-axis" aria-hidden="true">
                {xTicks.map((t) => (
                  <text
                    key={t.key}
                    className="usage-axis-label"
                    x={t.x}
                    y={H - 8}
                    textAnchor={t.anchor}
                  >
                    {t.text}
                  </text>
                ))}
              </g>
            </svg>
            {peak === 0 && <span className="usage-chart-empty">No dated tokens returned</span>}
          </div>
          {hovered && (
            <UsageChartTooltip
              left={hoverTipLeft(hovered.center, W)}
              label={hovered.label}
              total={hovered.row ? totalTokens(hovered.row) : 0}
              parts={hovered.parts.map(({ fill, label, value }) => ({
                key: `${fill}:${label}`,
                label,
                value,
              }))}
              cacheShare={share(hovered.row?.cacheRead ?? 0, hovered.row?.prompt ?? 0)}
            />
          )}
        </div>
      ) : (
        <p>Cannot chart this UTC window at the selected granularity.</p>
      )}
    </figure>
  );
}
function formatUnattributedBreakdown(
  unattributed?: OverviewData["unattributed"],
): string | undefined {
  if (!unattributed || unattributed.calls <= 0) return undefined;
  const parts = Object.entries(unattributed.sources)
    .filter((entry): entry is [string, { calls: number; tokens: number }] =>
      Boolean(entry[1] && entry[1].calls > 0),
    )
    .sort(
      (a, b) => b[1].tokens - a[1].tokens || b[1].calls - a[1].calls || a[0].localeCompare(b[0]),
    )
    .map(
      ([source, entry]) =>
        `${source === "pi" ? "𝝿" : source} (${fmtCallCount(entry.calls)}, ${compact.format(entry.tokens)})`,
    );
  const head = `${count.format(unattributed.calls)} unattributed ${unattributed.calls === 1 ? "call" : "calls"}`;
  return parts.length ? `${head} · ${parts.join(", ")}` : head;
}
function Ranking({
  entity,
  rows,
  spotlight,
  onSpot,
  onSelect,
  workspaces,
  otherSessions,
  unattributed,
  modelColors,
  filterControl,
}: {
  entity: "model" | "session";
  rows: OverviewData["ranking" | "sessionRanking"];
  spotlight?: string | null;
  onSpot: (model: string) => void;
  onSelect?: (row: OverviewData["sessionRanking"][number]) => void;
  workspaces?: readonly WorkspaceRef[];
  otherSessions?: OverviewData["otherSessions"];
  unattributed?: OverviewData["unattributed"];
  modelColors?: ReadonlyMap<string | null, number>;
  filterControl?: ReactNode;
}) {
  const isSession = entity === "session";
  const visible = rows.slice(0, 6);
  const maxTokens = Math.max(0, ...visible.map((r) => r.tokens));
  const liveById = workspaces !== undefined ? new Map(workspaces.map((w) => [w.id, w])) : null;
  const unattributedTitle = isSession ? formatUnattributedBreakdown(unattributed) : undefined;
  return (
    <div className="usage-rank-pane">
      <div className={`usage-rank-head${isSession ? " usage-rank-head-session" : ""}`}>
        <h3>Top {isSession ? "sessions" : "models"}</h3>
        {filterControl ||
          (!isSession && visible.some((row) => "model" in row && row.model) && (
            <span>Select a model to highlight it in the chart</span>
          ))}
        {isSession && unattributed && unattributed.calls > 0 && (
          <span
            className="usage-rank-unattributed"
            tabIndex={0}
            title={unattributedTitle}
            aria-label={unattributedTitle}
          >
            <span className="usage-rank-unattributed-dot" aria-hidden="true" />
            {`${compact.format(unattributed.tokens)} unattributed`}
          </span>
        )}
      </div>
      {visible.length > 0 ? (
        <>
          <div className="usage-rank-columns" aria-hidden="true">
            <span>{isSession ? "Workspace" : "Model"}</span>
            <span className="r">Calls</span>
            <span className="r">Cache</span>
            <span className="col-share">Share</span>
            <span className="r">Tokens</span>
          </div>
          <div className="usage-rank-rows" aria-label={`Ranked ${entity} totals`}>
            {visible.map((row, index) => {
              const model = isSession ? null : (row as OverviewData["ranking"][number]).model;
              const session = row as OverviewData["sessionRanking"][number];
              const paint = isSession
                ? "var(--accent-solid)"
                : `var(--usage-family-${(modelColors?.get(model) ?? index) % 6})`;
              const active = !isSession && model !== null && spotlight === model;
              const live = liveById?.get(session.workspaceId);
              const deleted = isSession && (liveById !== null ? !live : !session.workspaceName);
              const targetId =
                live && live.targetWorkspaceId !== undefined
                  ? live.targetWorkspaceId
                  : session.workspaceId;
              const canJump =
                isSession &&
                !deleted &&
                targetId !== null &&
                (liveById === null || liveById.has(targetId));
              const label = isSession
                ? deleted
                  ? "Deleted workspace"
                  : session.workspaceName || live?.name || session.workspaceId
                : model || "Unknown model";
              const title = isSession && deleted ? session.workspaceId : label;
              const showTag = isSession && !deleted && live?.archivedAt != null;
              const showJump = canJump;
              const barPct = maxTokens > 0 ? (row.tokens / maxTokens) * 100 : 0;
              return (
                <button
                  key={isSession ? session.workspaceId : JSON.stringify(model)}
                  className={`usage-rank-row${active ? " active" : ""}`}
                  aria-pressed={!isSession && model !== null ? active : undefined}
                  disabled={isSession ? !canJump : model === null}
                  onClick={() =>
                    isSession
                      ? canJump && targetId && onSelect?.({ ...session, workspaceId: targetId })
                      : model && onSpot(model)
                  }
                >
                  <span className="usage-rank-name">
                    {!isSession && (
                      <span className="usage-rank-dot" style={{ background: paint }} />
                    )}
                    <span className="usage-rank-name-text" title={title}>
                      {label}
                    </span>
                    {active && (
                      <span className="usage-rank-clear" aria-hidden="true">
                        <Icon name="close" />
                      </span>
                    )}
                    {showTag && <span className="usage-rank-tag">archived</span>}
                    {showJump && (
                      <span className="usage-rank-jump" aria-hidden="true">
                        <Icon name="external" />
                      </span>
                    )}
                  </span>
                  <span className="usage-rank-num">{fmtCalls(row.calls)}</span>
                  <span className="usage-rank-num">{fmtCachePct(row.cacheRead, row.prompt)}</span>
                  <span className="meter usage-rank-bar" aria-hidden="true">
                    <span style={{ width: `${barPct}%`, background: paint }} />
                  </span>
                  <span className="usage-rank-tok">{compact.format(row.tokens)}</span>
                </button>
              );
            })}
          </div>
          {isSession && otherSessions && otherSessions.count > 0 && (
            <div className="usage-rank-foot">
              <span>
                {`Other ${otherSessions.count} ${otherSessions.count === 1 ? "workspace" : "workspaces"}`}
              </span>
              <strong>{compact.format(otherSessions.tokens)}</strong>
            </div>
          )}
        </>
      ) : (
        <p>No {entity} totals returned</p>
      )}
    </div>
  );
}
export function UsageOverview({
  data,
  since,
  until,
  granularity,
  channelLabel = "",
  modelFilter,
  mode,
  setMode,
  onSessionSelect,
  workspaces,
}: {
  data: OverviewData;
  since: number;
  until: number;
  granularity: "day" | "hour";
  channelLabel?: string;
  modelFilter?: ReactNode;
  mode: TrendMode;
  setMode: (mode: TrendMode) => void;
  onSessionSelect: (session: OverviewData["sessionRanking"][number]) => void;
  workspaces?: readonly WorkspaceRef[];
}) {
  const [spotlight, setSpotlight] = useState<string | null>(null);
  const prompt = data.input + data.cacheRead + data.cacheWrite;
  const modelColors = new Map<string | null, number>();
  for (const row of data.ranking.slice(0, 6))
    if (!modelColors.has(row.model)) modelColors.set(row.model, modelColors.size);
  const toggleSpotlight = (model: string) => (
    setSpotlight(spotlight === model ? null : model),
    spotlight !== model && setMode("models")
  );
  return (
    <section className="usage-overview tnum" aria-label="Overview">
      <UsageKpis
        calls={data.count}
        totals={data}
        cache={{
          value: share(data.cacheRead, prompt),
          sub: `${compact.format(data.cacheRead)} / ${compact.format(prompt)} prompt tokens`,
          title: `${count.format(data.cacheRead)} / ${count.format(prompt)} prompt tokens`,
        }}
        costs={data.costs}
        unpriced={data.unpriced}
      />
      <TrendChart
        data={data}
        since={since}
        until={until}
        granularity={granularity}
        ui={{
          mode,
          setMode,
          label: channelLabel,
          spot: spotlight,
          onSpot: toggleSpotlight,
          colors: modelColors,
        }}
      />
      <div className="usage-rank-split">
        <Ranking
          entity="model"
          rows={data.ranking}
          spotlight={spotlight}
          onSpot={toggleSpotlight}
          modelColors={modelColors}
          filterControl={modelFilter}
        />
        <Ranking
          entity="session"
          rows={data.sessionRanking}
          onSpot={toggleSpotlight}
          onSelect={onSessionSelect}
          workspaces={workspaces}
          otherSessions={data.otherSessions}
          unattributed={data.unattributed}
        />
      </div>
    </section>
  );
}
