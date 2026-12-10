import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { UsageOverview as OverviewData } from "../../../shared/usage";
import { SegmentedControl } from "../ui/SegmentedControl";
import "./UsageOverview.css";
export const count = new Intl.NumberFormat("en");
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2 });
export const share = (numerator: number, denominator: number) =>
  denominator > 0 ? percent.format(numerator / denominator) : "Not available";
export function formatUsd(amount: number): string {
  return amount === 0
    ? "$0"
    : amount >= 1
      ? `$${amount.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : `$${amount.toFixed(3)}`;
}
const tokenKeys = ["input", "cacheRead", "cacheWrite", "output"] as const;
type TokenKey = (typeof tokenKeys)[number];
type TrendRow = OverviewData["trend"][number];
const totalTokens = (row: Pick<OverviewData, TokenKey>) =>
  tokenKeys.reduce((sum, key) => sum + row[key], 0);
const dtf = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
const shortDate = dtf({ month: "short", day: "numeric" });
const shortHour = dtf({ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const hourOnly = dtf({ hour: "2-digit", minute: "2-digit" });
function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = typeof window !== "undefined" ? window.matchMedia?.(query) : undefined;
      mq?.addEventListener?.("change", cb);
      return () => mq?.removeEventListener?.("change", cb);
    },
    () => typeof window !== "undefined" && window.matchMedia?.(query).matches === true,
    () => false,
  );
}
// Copy-safe rolling digits: one real text node at rest; aria-hidden reel overlay on change (320ms, skipped if reduced).
function RollingText({ value }: { value: string }) {
  const reduced = useMedia("(prefers-reduced-motion: reduce)");
  const [prev, setPrev] = useState(value);
  useLayoutEffect(() => {
    if (prev === value) return;
    const t = setTimeout(() => setPrev(value), 320);
    return () => clearTimeout(t);
  }, [value, prev]);
  const digits = !reduced && prev !== value ? rollDigits(value) : null;
  return (
    <span className={`usage-roll${digits ? " rolling" : ""}`}>
      <span className="usage-roll-text">{value}</span>
      {digits && (
        <span className="usage-roll-overlay" aria-hidden="true">
          {digits}
        </span>
      )}
    </span>
  );
}
function rollDigits(to: string) {
  return Array.from({ length: to.length }, (_, i) => {
    const ch = to[i];
    if (!/\d/.test(ch)) return <span key={i}>{ch === " " ? "\u00a0" : ch}</span>;
    const n = Number(ch),
      seq = [(n + 7) % 10, (n + 8) % 10, (n + 9) % 10, n];
    return (
      <span className="usage-roll-col" key={i}>
        <span className="usage-roll-stack" style={{ animationDelay: `${Math.min(70, i * 16)}ms` }}>
          {seq.map((digit, s) => (
            <span key={s}>{digit}</span>
          ))}
        </span>
      </span>
    );
  });
}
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
  const mobile = useMedia("(max-width: 768px), (max-height: 500px)");
  const reduced = useMedia("(prefers-reduced-motion: reduce)");
  const wrapRef = useRef<HTMLDivElement>(null);
  const [measuredW, setMeasuredW] = useState(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const step = granularity === "hour" ? 3_600_000 : 86_400_000;
  const first = Math.floor(since / step) * step;
  const bucketCount = Math.ceil((until - first) / step);
  const valid = until > since && (granularity !== "hour" || bucketCount <= 169);
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.clientWidth);
      if (w > 0) setMeasuredW((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [valid]);
  const byStart = new Map(data.trend.map((row) => [Date.parse(row.day), row]));
  // Densify hourly detail into readable display bars; raw window validation above stays hourly.
  const groupSize = Math.max(
    granularity === "hour" && bucketCount > 48 ? (mobile ? 6 : 4) : 1,
    granularity === "hour" && mobile && bucketCount > 12 ? 2 : 1,
    granularity === "day" && mobile && bucketCount > 45 ? 7 : 1,
  );
  const rawCount = valid ? bucketCount : 0;
  const displayRows = Array.from({ length: Math.ceil(rawCount / groupSize) }, (_, gi) => {
    const present = Array.from({ length: groupSize }, (_, j) =>
      byStart.get(first + (gi * groupSize + j) * step),
    ).filter((r): r is TrendRow => r !== undefined);
    if (!present.length) return undefined;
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
  const H = mobile ? 196 : 218;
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
    const startLabel = (granularity === "hour" ? shortHour : shortDate).format(start);
    const end = Math.min(start + (groupSize - 1) * step, first + (bucketCount - 1) * step);
    const lastLabel = (granularity === "hour" ? shortHour : shortDate).format(end);
    const label =
      groupSize === 1
        ? (row?.day ?? startLabel)
        : [startLabel, lastLabel].filter((v, i, a) => i === 0 || v !== a[0]).join(" – ");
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
  const previousCentres = useRef(new Map<string, number>());
  const previousWidth = useRef(W);
  const [glide, setGlide] = useState<ReadonlyMap<string, number> | null>(null);
  const bucketKey = buckets.map((b) => `${b.iso}@${b.center}`).join(",");
  useLayoutEffect(() => {
    const current = new Map(
      bucketKey
        .split(",")
        .filter(Boolean)
        .map((entry) => {
          const at = entry.lastIndexOf("@");
          return [entry.slice(0, at), Number(entry.slice(at + 1))] as [string, number];
        }),
    );
    const resized = previousWidth.current !== W;
    previousWidth.current = W;
    if (reduced || resized) {
      setGlide(null);
      previousCentres.current = current;
      return;
    }
    const offsets = new Map<string, number>();
    for (const [iso, center] of current) {
      const prev = previousCentres.current.get(iso);
      if (prev !== undefined && Math.abs(prev - center) > 0.1) offsets.set(iso, prev - center);
    }
    previousCentres.current = current;
    if (!offsets.size) {
      setGlide(null);
      return;
    }
    setGlide(offsets);
    let frame2 = 0;
    const frame1 = requestAnimationFrame(
      () => (frame2 = requestAnimationFrame(() => setGlide(null))),
    );
    return () => (cancelAnimationFrame(frame1), cancelAnimationFrame(frame2));
  }, [bucketKey, reduced, W]);
  const subText = `${groupSize === 7 ? "UTC week" : groupSize > 1 && granularity === "hour" ? `UTC ${groupSize}h · hourly` : `UTC ${granularity}`}${channelLabel ? ` · ${channelLabel}` : ""}`;
  const spotTokens = presentRows.reduce((sum, row) => sum + (spotSeries?.tokens(row) ?? 0), 0);
  const totalPresent = presentRows.reduce((s, r) => s + totalTokens(r), 0);
  const descText = `${new Date(since).toISOString()} to ${new Date(until).toISOString()} (end exclusive). ${bucketCount} UTC ${granularity} buckets. ${peak > 0 ? `Peak ${count.format(peak)} tokens.` : "No dated tokens returned."} Cache read share uses the right axis, ${floor}% to 100%. Gaps have no prompt tokens.`;

  // Non-overlapping X-axis tick labels.
  const xTicks: { key: string; x: number; anchor: "start" | "middle" | "end"; text: string }[] = [];
  if (buckets.length > 0) {
    const isMultiDayHourly = granularity === "hour" && until - since > 36 * 3_600_000;
    if (isMultiDayHourly) {
      // Snap multi-day hourly labels to UTC midnight boundaries independent of bucket start hour.
      const dayStep = 86_400_000;
      const firstMid = Math.ceil(since / dayStep) * dayStep;
      let lastRight = -Infinity;
      for (let t = firstMid; t <= until; t += dayStep) {
        const frac = (t - since) / (until - since);
        const x = padL + frac * plotW;
        const text = shortDate.format(t);
        const estW = text.length * 6.2;
        const anchor: "start" | "middle" | "end" =
          x - estW / 2 < padL ? "start" : x + estW / 2 > W - padR ? "end" : "middle";
        const clampedX = anchor === "start" ? padL : anchor === "end" ? W - padR : x;
        const leftEdge =
          anchor === "start" ? clampedX : anchor === "end" ? clampedX - estW : clampedX - estW / 2;
        if (leftEdge < lastRight + 10) continue;
        lastRight = leftEdge + estW;
        xTicks.push({ key: `mid-${t}`, x: clampedX, anchor, text });
      }
    }
    if (xTicks.length === 0) {
      const midIdx = Math.floor(buckets.length / 2);
      const lastIdx = buckets.length - 1;
      let lastRight = -Infinity;
      const rightReserve = W - padR - 46;
      buckets.forEach((b, i) => {
        const want =
          i === 0 ||
          i === lastIdx ||
          i === midIdx ||
          (!mobile && buckets.length <= 24 && i % 4 === 0);
        if (!want) return;
        const anchor: "start" | "middle" | "end" =
          i === 0 ? "start" : i === lastIdx ? "end" : "middle";
        const x = i === 0 ? padL : i === lastIdx ? W - padR : b.center;
        const estW = b.xTick.length * 6.2;
        const leftEdge = anchor === "start" ? x : anchor === "end" ? x - estW : x - estW / 2;
        const rightEdge = leftEdge + estW;
        if (i !== lastIdx && i !== 0 && (leftEdge < lastRight + 8 || rightEdge > rightReserve))
          return;
        if (i === lastIdx && leftEdge < lastRight + 6 && xTicks.length > 1) xTicks.pop();
        lastRight = rightEdge;
        xTicks.push({ key: b.iso, x, anchor, text: b.xTick });
      });
    }
  }
  const hovered = hoverIdx !== null && hoverIdx < buckets.length ? buckets[hoverIdx] : null;
  const hoverTotal = hovered?.row ? totalTokens(hovered.row) : 0;
  const hoverLeft = hovered ? Math.min(Math.max(8, hovered.center - 98), Math.max(8, W - 208)) : 0;

  return (
    <figure className="usage-chart">
      <figcaption className="usage-chart-head">
        <div className="usage-chart-title">
          <h3>Token usage over time</h3>
          <span className="usage-chart-sub">{subText}</span>
          {spot && spotSeries && (
            <button type="button" className="usage-spot-chip" onClick={() => onSpot(spot)}>
              <span className="usage-legend-swatch" style={{ background: spotSeries.paint }} />
              {`${spot} · ${compact.format(spotTokens)} (${totalPresent > 0 ? ((spotTokens / totalPresent) * 100).toFixed(1) : "0.0"}%) ×`}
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
              {s.label}
              {active ? " ×" : ""}
            </>
          );
          return (
            <li key={`${s.fill}:${s.label}`}>
              {typeof s.model === "string" ? (
                <button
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
              aria-describedby="usage-chart-desc"
              width="100%"
              height={H}
              viewBox={`0 0 ${W} ${H}`}
            >
              <desc id="usage-chart-desc">{descText}</desc>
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
                let clipD = "";
                if (topSeg) {
                  const r = Math.min(2, topSeg.bar / 2, Math.max(0, baseY - topSeg.yTop));
                  const x0 = bucket.center - topSeg.bar / 2;
                  const x1 = x0 + topSeg.bar;
                  const y0 = topSeg.yTop;
                  clipD = `M ${x0.toFixed(1)} ${baseY.toFixed(1)} L ${x0.toFixed(1)} ${(y0 + r).toFixed(1)} Q ${x0.toFixed(1)} ${y0.toFixed(1)} ${(x0 + r).toFixed(1)} ${y0.toFixed(1)} L ${(x1 - r).toFixed(1)} ${y0.toFixed(1)} Q ${x1.toFixed(1)} ${y0.toFixed(1)} ${x1.toFixed(1)} ${(y0 + r).toFixed(1)} L ${x1.toFixed(1)} ${baseY.toFixed(1)} Z`;
                }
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
            <div className="usage-chart-tip" style={{ left: hoverLeft }} aria-hidden="true">
              <div className="usage-tip-head">
                <span>{hovered.label} (UTC)</span>
                <span>{hoverTotal > 0 ? compact.format(hoverTotal) : "No tokens"}</span>
              </div>
              {hovered.row &&
                hoverTotal > 0 &&
                hovered.parts
                  .filter((p) => p.value > 0)
                  .map((p) => (
                    <div className="usage-tip-row" key={`${p.fill}:${p.label}`}>
                      <span>{p.label}</span>
                      <strong>{compact.format(p.value)}</strong>
                    </div>
                  ))}
              <div className="usage-tip-row">
                <span>Cache share</span>
                <strong>{share(hovered.row?.cacheRead ?? 0, hovered.row?.prompt ?? 0)}</strong>
              </div>
            </div>
          )}
        </div>
      ) : (
        <p>Cannot chart this UTC window at the selected granularity.</p>
      )}
    </figure>
  );
}
const fmtCalls = (calls: number) => (calls >= 10_000 ? compact.format(calls) : count.format(calls));
const fmtCachePct = (cacheRead: number, prompt: number) =>
  prompt > 0 ? `${((cacheRead / prompt) * 100).toFixed(1)}%` : "—";
function Ranking({
  entity,
  rows,
  spotlight,
  onSpot,
  onSelect,
  workspaces,
  remainder,
  modelColors,
}: {
  entity: "model" | "session";
  rows: OverviewData["ranking" | "sessionRanking"];
  spotlight?: string | null;
  onSpot: (model: string) => void;
  onSelect?: (row: OverviewData["sessionRanking"][number]) => void;
  workspaces?: readonly WorkspaceRef[];
  remainder?: number;
  modelColors?: ReadonlyMap<string | null, number>;
}) {
  const isSession = entity === "session";
  const visible = rows.slice(0, 6);
  const maxTokens = Math.max(0, ...visible.map((r) => r.tokens));
  const liveById = workspaces !== undefined ? new Map(workspaces.map((w) => [w.id, w])) : null;
  return (
    <div className="usage-rank-pane">
      <div className="usage-rank-head">
        <h3>Top {isSession ? "sessions" : "models"}</h3>
        <span>
          {isSession ? "Click to open workspace" : "Click row to spotlight at stack base"}
        </span>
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
                        ×
                      </span>
                    )}
                    {showTag && <span className="usage-rank-tag">archived</span>}
                    {showJump && (
                      <span className="usage-rank-jump" aria-hidden="true">
                        ↗
                      </span>
                    )}
                  </span>
                  <span className="usage-rank-num">{fmtCalls(row.calls)}</span>
                  <span className="usage-rank-num">{fmtCachePct(row.cacheRead, row.prompt)}</span>
                  <span className="usage-rank-bar" aria-hidden="true">
                    <span
                      className="usage-rank-bar-fill"
                      style={{ width: `${barPct}%`, background: paint }}
                    />
                  </span>
                  <span className="usage-rank-tok">{compact.format(row.tokens)}</span>
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <p>No {entity} totals returned</p>
      )}
      {isSession && remainder !== undefined && (
        <div className="usage-rank-foot">
          <span>
            {remainder > 0
              ? "Unattributed / unranked sessions"
              : "All tokens attributed to listed workspaces"}
          </span>
          <strong>{remainder > 0 ? compact.format(remainder) : "0"}</strong>
        </div>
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
  mode: TrendMode;
  setMode: (mode: TrendMode) => void;
  onSessionSelect: (session: OverviewData["sessionRanking"][number]) => void;
  workspaces?: readonly WorkspaceRef[];
}) {
  const [spotlight, setSpotlight] = useState<string | null>(null);
  const prompt = data.input + data.cacheRead + data.cacheWrite;
  const total = totalTokens(data);
  const priced = (["reported", "channel-estimate", "api-equivalent"] as const).flatMap((kind) => {
    const amount = data.costs[kind];
    if (amount === null || (kind === "reported" && amount <= 0)) return [];
    const label =
      kind === "reported" ? "Reported" : kind === "channel-estimate" ? "Channel" : "API-equiv";
    return [{ kind, label, amount }];
  });
  const rankedTokens = data.sessionRanking.reduce((sum, row) => sum + row.tokens, 0);
  const remainder = Math.max(0, total - rankedTokens);
  const modelColors = new Map<string | null, number>();
  for (const row of data.ranking.slice(0, 6))
    if (!modelColors.has(row.model)) modelColors.set(row.model, modelColors.size);
  const toggleSpotlight = (model: string) => (
    setSpotlight(spotlight === model ? null : model),
    spotlight !== model && setMode("models")
  );
  const sub1 = `${compact.format(prompt)} prompt · ${compact.format(data.output)} output`;
  const sub2 = `${compact.format(data.cacheRead)} / ${compact.format(prompt)} prompt tokens`;
  const sub2Exact = `${count.format(data.cacheRead)} / ${count.format(prompt)} prompt tokens`;
  const sub3 = `${count.format(data.count - data.unpriced)} / ${count.format(data.count)} priced`;
  return (
    <section className="usage-overview" aria-label="Overview">
      <div className="usage-kpis">
        <div className="usage-kpi">
          <div className="usage-kpi-label">
            <span>Total tokens</span>
            <span>{count.format(data.count)} calls</span>
          </div>
          <div className="usage-kpi-val" title={count.format(total)}>
            <RollingText value={compact.format(total)} />
          </div>
          <div className="usage-kpi-sub">{sub1}</div>
          <div className="usage-mini-stack" aria-hidden="true">
            {total > 0 &&
              tokenKeys
                .filter((key) => key !== "cacheWrite" || data.cacheWrite > 0)
                .map((key) => (
                  <span
                    key={key}
                    style={{
                      width: `${(data[key] / total) * 100}%`,
                      background: `var(--usage-${key})`,
                    }}
                  />
                ))}
          </div>
        </div>
        <div className="usage-kpi">
          <div className="usage-kpi-label">
            <span>Weighted cache read</span>
          </div>
          <div className="usage-kpi-val">
            <RollingText value={share(data.cacheRead, prompt)} />
          </div>
          <div className="usage-kpi-sub" title={sub2Exact}>
            {sub2}
          </div>
        </div>
        <div className="usage-kpi">
          <div className="usage-kpi-label">
            <span>Cost by basis</span>
            <span>USD</span>
          </div>
          {priced.length ? (
            <div className="usage-cost-rows">
              {priced.map(({ kind, label, amount }) => (
                <div className="usage-cost-row" key={kind}>
                  <span>{label}</span>
                  <strong>
                    <RollingText value={formatUsd(amount)} />
                  </strong>
                </div>
              ))}
            </div>
          ) : (
            <div className="usage-cost-amt">
              {data.costs.reported === 0 ? "$0" : "No priced records in this window"}
            </div>
          )}
          <div className="usage-kpi-sub">{sub3}</div>
        </div>
      </div>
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
        />
        <Ranking
          entity="session"
          rows={data.sessionRanking}
          onSpot={toggleSpotlight}
          onSelect={onSessionSelect}
          workspaces={workspaces}
          remainder={remainder}
        />
      </div>
    </section>
  );
}
