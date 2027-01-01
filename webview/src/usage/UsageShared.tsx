import type { RefObject } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { RollingText } from "../ui/RollingText";
import { useMedia } from "../ui/useMedia";

export const tokenKeys = ["input", "cacheRead", "cacheWrite", "output"] as const;
type TokenKey = (typeof tokenKeys)[number];
export type TokenCounts = Record<TokenKey, number>;

export const COST_KINDS = ["reported", "channel-estimate", "api-equivalent"] as const;
type CostKind = (typeof COST_KINDS)[number];
type CostBreakdown = Record<CostKind, number | null>;

export const count = new Intl.NumberFormat("en");
export const compact = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2 });

export const totalTokens = (row: TokenCounts) =>
  row.input + row.cacheRead + row.cacheWrite + row.output;

export const share = (numerator: number, denominator: number) =>
  denominator > 0 ? percent.format(numerator / denominator) : "Not available";

export function formatUsd(amount: number): string {
  return amount === 0
    ? "$0"
    : amount >= 1
      ? `$${amount.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : `$${amount.toFixed(3)}`;
}

export const fmtCalls = (calls: number) =>
  calls >= 10_000 ? compact.format(calls) : count.format(calls);

export const fmtCallCount = (calls: number) =>
  `${count.format(calls)} ${calls === 1 ? "call" : "calls"}`;

export const fmtCachePct = (cacheRead: number, prompt: number) =>
  prompt > 0 ? `${((cacheRead / prompt) * 100).toFixed(1)}%` : "—";

const dtf = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
export const shortDate = dtf({ month: "short", day: "numeric" });
const shortHour = dtf({
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
export const hourOnly = dtf({ hour: "2-digit", minute: "2-digit" });

export function formatBucketLabel(
  start: number,
  end: number,
  groupSize: number,
  granularity: "day" | "hour",
): string {
  const fmt = granularity === "hour" ? shortHour : shortDate;
  const startLabel = fmt.format(start);
  if (groupSize === 1) return startLabel;
  const lastLabel = fmt.format(end);
  return [startLabel, lastLabel].filter((v, i, a) => i === 0 || v !== a[0]).join(" – ");
}

export function formatChartInterval(groupSize: number, granularity: "day" | "hour"): string {
  return groupSize === 1
    ? granularity
    : granularity === "hour"
      ? `${groupSize}h · hourly`
      : groupSize === 7
        ? "week"
        : `${groupSize} days`;
}

export function computeGroupSize(
  granularity: "day" | "hour",
  bucketCount: number,
  mobile: boolean,
): number {
  return Math.max(
    granularity === "hour" && bucketCount > 48 ? (mobile ? 6 : 4) : 1,
    granularity === "hour" && mobile && bucketCount > 12 ? 2 : 1,
    granularity === "day" && mobile && bucketCount > 45 ? 7 : 1,
    granularity === "day" ? Math.ceil(bucketCount / 90) : 1,
  );
}

export const chartHeight = (mobile: boolean) => (mobile ? 196 : 218);

export function roundedTopBarPath(x0: number, width: number, yTop: number, baseY: number): string {
  const r = Math.min(2, width / 2, Math.max(0, baseY - yTop));
  const x1 = x0 + width;
  return `M ${x0.toFixed(1)} ${baseY.toFixed(1)} L ${x0.toFixed(1)} ${(yTop + r).toFixed(1)} Q ${x0.toFixed(1)} ${yTop.toFixed(1)} ${(x0 + r).toFixed(1)} ${yTop.toFixed(1)} L ${(x1 - r).toFixed(1)} ${yTop.toFixed(1)} Q ${x1.toFixed(1)} ${yTop.toFixed(1)} ${x1.toFixed(1)} ${(yTop + r).toFixed(1)} L ${x1.toFixed(1)} ${baseY.toFixed(1)} Z`;
}

export const hoverTipLeft = (center: number, containerW: number) =>
  Math.min(Math.max(8, center - 98), Math.max(8, containerW - 208));

export function UsageChartTooltip({
  left,
  label,
  total,
  parts,
  cacheShare,
  emptyLabel = "No tokens",
}: {
  left: number;
  label: string;
  total: number;
  parts: readonly { key: string; label: string; value: number }[];
  cacheShare?: string;
  emptyLabel?: string;
}) {
  return (
    <div className="usage-chart-tip" style={{ left }} aria-hidden="true">
      <div className="usage-tip-head">
        <span>{label} (UTC)</span>
        <span>{total > 0 ? compact.format(total) : emptyLabel}</span>
      </div>
      {total > 0 &&
        parts
          .filter(({ value }) => value > 0)
          .map(({ key, label, value }) => (
            <div className="usage-tip-row" key={key}>
              <span>{label}</span>
              <strong>{compact.format(value)}</strong>
            </div>
          ))}
      {cacheShare !== undefined && (
        <div className="usage-tip-row">
          <span>Cache share</span>
          <strong>{cacheShare}</strong>
        </div>
      )}
    </div>
  );
}

export type XTick = { key: string; x: number; anchor: "start" | "middle" | "end"; text: string };

export function computeXTicks({
  buckets,
  granularity,
  since,
  until,
  padL,
  padR,
  W,
  plotW,
  mobile,
  reserveRightAxis,
}: {
  buckets: readonly { iso: string; center: number; xTick: string }[];
  granularity: "day" | "hour";
  since: number;
  until: number;
  padL: number;
  padR: number;
  W: number;
  plotW: number;
  mobile: boolean;
  reserveRightAxis: boolean;
}): XTick[] {
  const xTicks: XTick[] = [];
  if (buckets.length === 0) return xTicks;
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
    const rightReserve = reserveRightAxis ? W - padR - 46 : W - padR;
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
  return xTicks;
}

export const useReducedMotion = () => useMedia("(prefers-reduced-motion: reduce)");

export function useContainerWidth(ref: RefObject<HTMLDivElement | null>, active: boolean): number {
  const [measuredW, setMeasuredW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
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
  }, [ref, active]);
  return measuredW;
}

export function useColumnGlide(
  buckets: readonly { iso: string; center: number }[],
  width: number,
  reduced: boolean,
): ReadonlyMap<string, number> | null {
  const previousCentres = useRef(new Map<string, number>());
  const previousWidth = useRef(width);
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
    const resized = previousWidth.current !== width;
    previousWidth.current = width;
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
  }, [bucketKey, reduced, width]);
  return glide;
}

export function UsageKpis({
  calls,
  totals,
  cache,
  costs,
  unpriced,
}: {
  calls: number;
  totals: TokenCounts;
  cache: { value: string; sub: string; title?: string };
  costs: CostBreakdown;
  unpriced: number;
}) {
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  const total = totalTokens(totals);
  const priced = COST_KINDS.flatMap((kind) => {
    const amount = costs[kind];
    if (amount === null || (kind === "reported" && amount <= 0)) return [];
    const label =
      kind === "reported" ? "Reported" : kind === "channel-estimate" ? "Channel" : "API-equiv";
    return [{ kind, label, amount }];
  });
  return (
    <div className="usage-kpis">
      <div className="usage-kpi">
        <div className="usage-kpi-label">
          <span>Total tokens</span>
          <span>{fmtCallCount(calls)}</span>
        </div>
        <div className="usage-kpi-val" title={count.format(total)}>
          <RollingText value={compact.format(total)} />
        </div>
        <div className="usage-kpi-sub">{`${compact.format(prompt)} prompt · ${compact.format(totals.output)} output`}</div>
        <div className="meter usage-mini-stack" aria-hidden="true">
          {total > 0 &&
            tokenKeys
              .filter((key) => key !== "cacheWrite" || totals.cacheWrite > 0)
              .map((key) => (
                <span
                  key={key}
                  style={{
                    width: `${(totals[key] / total) * 100}%`,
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
          <RollingText value={cache.value} />
        </div>
        <div className="usage-kpi-sub" title={cache.title}>
          {cache.sub}
        </div>
      </div>
      <div className="usage-kpi">
        <div className="usage-kpi-label">
          <span>Cost by basis</span>
          <span>USD</span>
        </div>
        {priced.length > 0 ? (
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
            {costs.reported === 0 ? "$0" : "No priced records in this window"}
          </div>
        )}
        <div className="usage-kpi-sub">{`${count.format(calls - unpriced)} / ${count.format(calls)} priced`}</div>
      </div>
    </div>
  );
}
