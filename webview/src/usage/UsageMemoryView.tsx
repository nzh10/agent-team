import { useId, useRef, useState } from "react";
import {
  MEMORY_USAGE_ROLES,
  type MemoryUsageOverview,
  type MemoryUsageRole,
} from "../../../shared/usage";
import { Icon } from "../ui/Icon";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import {
  chartHeight,
  compact,
  computeGroupSize,
  computeXTicks,
  count,
  fmtCachePct,
  fmtCalls,
  formatBucketLabel,
  formatChartInterval,
  formatUsd,
  hourOnly,
  hoverTipLeft,
  roundedTopBarPath,
  share,
  shortDate,
  totalTokens,
  UsageChartTooltip,
  UsageKpis,
  useColumnGlide,
  useContainerWidth,
  useReducedMotion,
} from "./UsageShared";
import "./UsageOverview.css";

const ROLE_META: Record<MemoryUsageRole, { label: string; paint: string }> = {
  extract: { label: "Extract", paint: "var(--usage-family-0)" },
  channel_b: { label: "Channel B", paint: "var(--usage-family-1)" },
  sleep: { label: "Sleep", paint: "var(--usage-family-2)" },
  resolution: { label: "Resolution", paint: "var(--usage-family-3)" },
  embed_index: { label: "Embed index", paint: "var(--usage-family-4)" },
  embed_query: { label: "Embed query", paint: "var(--usage-family-5)" },
};

const isEmbeddingRole = (role: MemoryUsageRole) => role === "embed_index" || role === "embed_query";

type TrendRow = MemoryUsageOverview["trend"][number];

function bucketLlmPrompt(row: TrendRow, embedsAreInputOnly: boolean): number {
  if (!row.roles.some((e) => !isEmbeddingRole(e.role) && e.tokens > 0)) return 0;
  const prompt = row.input + row.cacheRead + row.cacheWrite;
  const hasEmbeds = row.roles.some((e) => isEmbeddingRole(e.role) && e.tokens > 0);
  if (!hasEmbeds) return prompt;
  if (!embedsAreInputOnly) return 0;
  const embedTokens = row.roles
    .filter((e) => isEmbeddingRole(e.role))
    .reduce((sum, e) => sum + e.tokens, 0);
  const llmPrompt = prompt - embedTokens;
  return llmPrompt > 0 && row.cacheRead <= llmPrompt ? llmPrompt : 0;
}

function MemoryTrendChart({
  data,
  since,
  until,
  granularity,
  spotlight,
  onSpot,
}: {
  data: MemoryUsageOverview;
  since: number;
  until: number;
  granularity: "day" | "hour";
  spotlight: MemoryUsageRole | null;
  onSpot: (role: MemoryUsageRole) => void;
}) {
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

  const embedsAreInputOnly = !data.byRole.some(
    (r) => isEmbeddingRole(r.role) && (r.cacheRead > 0 || r.cacheWrite > 0 || r.output > 0),
  );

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
    const roles = new Map<MemoryUsageRole, number>();
    for (const entry of present.flatMap((r) => r.roles))
      roles.set(entry.role, (roles.get(entry.role) ?? 0) + entry.tokens);
    return {
      day: present[0].day,
      input: present.reduce((sum, row) => sum + row.input, 0),
      cacheRead: present.reduce((sum, row) => sum + row.cacheRead, 0),
      cacheWrite: present.reduce((sum, row) => sum + row.cacheWrite, 0),
      output: present.reduce((sum, row) => sum + row.output, 0),
      roles: MEMORY_USAGE_ROLES.flatMap((role) => {
        const tokens = roles.get(role) ?? 0;
        return tokens > 0 ? [{ role, tokens }] : [];
      }),
    };
  });
  const presentRows = displayRows.flatMap((r) => (r ? [r] : []));
  const activeRoles = MEMORY_USAGE_ROLES.filter(
    (role) =>
      presentRows.some((r) => r.roles.some((e) => e.role === role && e.tokens > 0)) ||
      data.byRole.some((r) => r.role === role),
  );
  const spot = spotlight && activeRoles.includes(spotlight) ? spotlight : null;
  const drawRoles = spot
    ? [...activeRoles].sort((a, b) => Number(b === spot) - Number(a === spot))
    : activeRoles;
  const peak = Math.max(0, ...presentRows.map((r) => totalTokens(r)));

  const W = measuredW > 0 ? measuredW : mobile ? 364 : 1080;
  const H = chartHeight(mobile);
  const padL = mobile ? 40 : 52;
  const padR = 16;
  const padT = 14;
  const padB = 26;
  const plotW = Math.max(120, W - padL - padR);
  const plotH = H - padT - padB;
  const baseY = padT + plotH;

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
      ? drawRoles.map((role) => {
          const value = row.roles.find((e) => e.role === role)?.tokens ?? 0;
          const yBot = peak ? baseY - (stacked / peak) * plotH : baseY;
          stacked += value;
          const yRawTop = peak ? baseY - (stacked / peak) * plotH : baseY;
          const height = value > 0 && peak > 0 ? Math.max(0.8, yBot - yRawTop) : 0;
          const yTop = height > 0 ? Math.max(padT, yBot - height) : yBot;
          return {
            role,
            label: ROLE_META[role].label,
            paint: ROLE_META[role].paint,
            value,
            yTop,
            height,
            bar,
          };
        })
      : [];
    const llmPrompt = row ? bucketLlmPrompt(row, embedsAreInputOnly) : 0;
    return {
      iso: new Date(start).toISOString(),
      row,
      left,
      width,
      center,
      label,
      xTick,
      parts,
      llmPrompt,
    };
  });

  const glide = useColumnGlide(buckets, W, reduced);
  const interval = formatChartInterval(groupSize, granularity);
  const totalPresent = presentRows.reduce((s, r) => s + totalTokens(r), 0);
  const spotTokens = spot
    ? presentRows.reduce(
        (sum, row) => sum + (row.roles.find((e) => e.role === spot)?.tokens ?? 0),
        0,
      )
    : 0;
  const descText = `${new Date(since).toISOString()} to ${new Date(until).toISOString()} (end exclusive). ${bucketCount} UTC ${granularity} buckets. ${peak > 0 ? `Peak ${count.format(peak)} memory tokens.` : "No dated memory tokens returned."}`;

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
    reserveRightAxis: false,
  });

  const hovered = hoverIdx !== null && hoverIdx < buckets.length ? buckets[hoverIdx] : null;

  return (
    <figure className="usage-chart">
      <figcaption className="usage-chart-head">
        <div className="usage-chart-title">
          <h3>Memory tokens over time</h3>
          <span className="usage-chart-sub">{`UTC ${interval}`}</span>
          {spot && (
            <button
              type="button"
              className="usage-spot-chip"
              title="Clear role filter"
              onClick={() => onSpot(spot)}
            >
              <span className="usage-legend-swatch" style={{ background: ROLE_META[spot].paint }} />
              <span className="clip">{`${ROLE_META[spot].label} · ${compact.format(spotTokens)} (${totalPresent > 0 ? ((spotTokens / totalPresent) * 100).toFixed(1) : "0.0"}%)`}</span>
              <Icon name="close" />
            </button>
          )}
        </div>
      </figcaption>
      <ul
        className="usage-legend"
        role="list"
        aria-label={`Memory roles by UTC ${granularity} legend`}
      >
        {activeRoles.map((role) => {
          const active = spot === role;
          const meta = ROLE_META[role];
          return (
            <li key={role}>
              <button
                type="button"
                aria-pressed={active}
                className={`usage-legend-btn${active ? " active" : ""}${spot && !active ? " dimmed" : ""}`}
                onClick={() => onSpot(role)}
              >
                <i className="usage-legend-swatch" style={{ background: meta.paint }} />
                <span className="clip">{meta.label}</span>
                {active && <Icon name="close" />}
              </button>
            </li>
          );
        })}
      </ul>
      {valid ? (
        <div className="usage-chart-wrap" ref={wrapRef} onMouseLeave={() => setHoverIdx(null)}>
          <div className="usage-plot">
            <svg
              role="img"
              aria-label={`Memory tokens by role per UTC ${granularity}`}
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
                const cacheSuffix =
                  bucket.row && bucket.llmPrompt > 0
                    ? `; Cache read share: ${share(bucket.row.cacheRead, bucket.llmPrompt)}`
                    : "";
                const bucketSummary = `${bucket.label} UTC — ${nonZero.length > 0 ? nonZero.map((p) => `${p.label}: ${count.format(p.value)}`).join(", ") : "No tokens"}${cacheSuffix}`;
                return (
                  <g key={bucket.iso} className="usage-col" style={gStyle}>
                    <title>{bucketSummary}</title>
                    <g className="usage-col-morph">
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
                            key={p.role}
                            x={bucket.center - p.bar / 2}
                            y={p.yTop}
                            width={p.bar}
                            height={p.height}
                            style={{ fill: p.paint }}
                            opacity={spot && p.role !== spot ? 0.22 : undefined}
                          />
                        ))}
                      </g>
                    </g>
                    <rect
                      className="usage-bucket-hit"
                      tabIndex={0}
                      aria-label={bucketSummary}
                      x={bucket.left}
                      y={padT}
                      width={bucket.width}
                      height={plotH}
                      onMouseEnter={() => setHoverIdx(idx)}
                      onMouseLeave={() => setHoverIdx((cur) => (cur === idx ? null : cur))}
                      onFocus={() => setHoverIdx(idx)}
                      onBlur={() => setHoverIdx((cur) => (cur === idx ? null : cur))}
                    />
                  </g>
                );
              })}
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
              parts={hovered.parts.map(({ role, label, value }) => ({ key: role, label, value }))}
              cacheShare={
                hovered.row && hovered.llmPrompt > 0
                  ? share(hovered.row.cacheRead, hovered.llmPrompt)
                  : undefined
              }
            />
          )}
        </div>
      ) : (
        <p>Cannot chart this UTC window at the selected granularity.</p>
      )}
    </figure>
  );
}

export function UsageMemoryView({
  data,
  since,
  until,
  granularity,
}: {
  data: MemoryUsageOverview;
  since: number;
  until: number;
  granularity: "day" | "hour";
}) {
  const [spotlight, setSpotlight] = useState<MemoryUsageRole | null>(null);
  const { totals, byRole } = data;

  const llmRows = byRole.filter((row) => !isEmbeddingRole(row.role));
  const llmCacheRead = llmRows.reduce((sum, row) => sum + row.cacheRead, 0);
  const llmPrompt = llmRows.reduce(
    (sum, row) => sum + row.input + row.cacheRead + row.cacheWrite,
    0,
  );
  const cache =
    llmRows.length === 0
      ? { value: "—", sub: "No LLM calls" }
      : {
          value: llmPrompt > 0 ? share(llmCacheRead, llmPrompt) : "—",
          sub: `${compact.format(llmCacheRead)} / ${compact.format(llmPrompt)} LLM prompt tokens`,
          title: `${count.format(llmCacheRead)} / ${count.format(llmPrompt)} LLM prompt tokens`,
        };

  const maxTokens = Math.max(0, ...byRole.map((row) => totalTokens(row)));
  const toggleSpotlight = (role: MemoryUsageRole) =>
    setSpotlight((prev) => (prev === role ? null : role));

  return (
    <section className="usage-overview usage-memory tnum" aria-label="Memory usage">
      <UsageKpis
        calls={totals.calls}
        totals={totals}
        cache={cache}
        costs={totals.costs}
        unpriced={totals.unpriced}
      />

      <MemoryTrendChart
        data={data}
        since={since}
        until={until}
        granularity={granularity}
        spotlight={spotlight}
        onSpot={toggleSpotlight}
      />

      <div className="usage-rank-pane usage-memory-pane">
        <div className="usage-rank-head">
          <h3>Role &amp; model</h3>
          {byRole.length > 0 && <span>Select a role to highlight it in the chart</span>}
        </div>
        {byRole.length > 0 ? (
          <>
            <div className="usage-mem-columns" aria-hidden="true">
              <span>Role</span>
              <span>Model</span>
              <span className="r">Calls</span>
              <span className="r col-cache">Cache</span>
              <span className="col-share">Share</span>
              <span className="r">Tokens</span>
              <span className="r">Cost</span>
            </div>
            <div className="usage-rank-rows" aria-label="Memory usage by role and model">
              {byRole.map((row) => {
                const meta = ROLE_META[row.role];
                const isEmbed = isEmbeddingRole(row.role);
                const rowPrompt = row.input + row.cacheRead + row.cacheWrite;
                const rowTotal = totalTokens(row);
                const barPct = maxTokens > 0 ? (rowTotal / maxTokens) * 100 : 0;
                const active = spotlight === row.role;
                const modelLabel = row.model ?? "Unknown model";
                const partialCostTitle =
                  row.usd !== null && row.unpricedCalls > 0
                    ? `${count.format(row.calls - row.unpricedCalls)} / ${count.format(row.calls)} calls priced`
                    : undefined;
                return (
                  <button
                    key={`${row.role}:${row.model ?? ""}:${row.channel ?? ""}`}
                    type="button"
                    className={`usage-mem-row${active ? " active" : ""}`}
                    aria-pressed={active}
                    onClick={() => toggleSpotlight(row.role)}
                  >
                    <span className="usage-rank-name">
                      <span className="usage-rank-dot" style={{ background: meta.paint }} />
                      <span className="usage-rank-name-text">{meta.label}</span>
                    </span>
                    <span className="usage-mem-model">
                      <span className="usage-rank-name-text" title={modelLabel}>
                        {modelLabel}
                      </span>
                      {row.channel && (
                        <span className="usage-mem-channel" title={row.channel}>
                          {row.channel}
                        </span>
                      )}
                    </span>
                    <span className="usage-rank-num">{fmtCalls(row.calls)}</span>
                    <span
                      className={`usage-rank-num col-cache${isEmbed ? " usage-mem-muted" : ""}`}
                      title={isEmbed ? "Not applicable to embeddings" : undefined}
                    >
                      {isEmbed ? "—" : fmtCachePct(row.cacheRead, rowPrompt)}
                    </span>
                    <span className="meter usage-rank-bar" aria-hidden="true">
                      <span style={{ width: `${barPct}%`, background: meta.paint }} />
                    </span>
                    <span className="usage-rank-tok" title={count.format(rowTotal)}>
                      {compact.format(rowTotal)}
                    </span>
                    <span
                      className={`usage-rank-num usage-mem-cost${row.usd === null ? " usage-mem-unpriced" : ""}`}
                      title={partialCostTitle}
                    >
                      {row.usd !== null ? formatUsd(row.usd) : "unpriced"}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <p>No role totals returned</p>
        )}
      </div>
    </section>
  );
}
