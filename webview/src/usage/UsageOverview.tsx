import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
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
  const mobile = useMedia("(max-width: 768px), (max-height: 500px)");
  const reduced = useMedia("(prefers-reduced-motion: reduce)");
  const step = granularity === "hour" ? 3_600_000 : 86_400_000;
  const first = Math.floor(since / step) * step;
  const bucketCount = Math.ceil((until - first) / step);
  const valid = until > since && (granularity !== "hour" || bucketCount <= 169);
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
  const drawSeries = spot
    ? [...series].sort((a, b) => Number(b.model === spot) - Number(a.model === spot))
    : series;
  const spotSeries = series.find(({ model }) => model === spot);
  const floor =
    [80, 60, 0].find((f) =>
      presentRows.every((r) => r.prompt === 0 || r.cacheRead / r.prompt >= f / 100),
    ) ?? 0;
  const ribbon: { points: string; gap: boolean }[] = [],
    solid: string[] = [];
  const bridges: { x1: number; y1: number; x2: number; y2: number }[] = [];
  let prevSlice: [number, number, number, number] | undefined;
  let prevMeasured: { index: number; center: number; y: number } | undefined;
  const buckets = displayRows.map((row, index) => {
    const start = first + index * groupSize * step;
    const left = ((Math.max(since, start) - since) / (until - since)) * 100,
      right =
        ((Math.min(until, start + Math.min(groupSize, rawCount - index * groupSize) * step) -
          since) /
          (until - since)) *
        100;
    const center = (left + right) / 2,
      bar = Math.min((right - left) * 0.82, 12);
    const startLabel = (granularity === "hour" ? shortHour : shortDate).format(start);
    const end = Math.min(start + (groupSize - 1) * step, first + (bucketCount - 1) * step),
      lastLabel = (granularity === "hour" ? shortHour : shortDate).format(end);
    const label =
      groupSize === 1
        ? (row?.day ?? startLabel)
        : [startLabel, lastLabel].filter((v, i, a) => i === 0 || v !== a[0]).join(" – ");
    let stacked = 0;
    const parts = row
      ? drawSeries.map((s) => {
          const value = s.tokens(row);
          const yBot = peak ? (1 - stacked / peak) * 100 : 100;
          stacked += value;
          const yTop = peak ? (1 - stacked / peak) * 100 : 100;
          if (value && peak && spot && s.model === spot) {
            if (prevSlice)
              ribbon.push({
                points: `${prevSlice[1]} ${prevSlice[2]} ${center - bar / 2} ${yTop} ${center - bar / 2} ${yBot} ${prevSlice[1]} ${prevSlice[3]}`,
                gap: index - prevSlice[0] > 1,
              });
            prevSlice = [index, center + bar / 2, yTop, yBot];
          }
          return { ...s, value, yTop, height: peak ? (value / peak) * 100 : 0, bar };
        })
      : [];
    if (row && row.prompt > 0) {
      const yRaw = ((1 - row.cacheRead / row.prompt) / (1 - floor / 100)) * 100,
        y = yRaw < 0 ? 0 : yRaw > 100 ? 100 : yRaw;
      if (prevMeasured) {
        if (index - prevMeasured.index === 1)
          solid.push(`${prevMeasured.center} ${prevMeasured.y} L ${center} ${y}`);
        else bridges.push({ x1: prevMeasured.center, y1: prevMeasured.y, x2: center, y2: y });
      }
      prevMeasured = { index, center, y };
    }
    return {
      iso: new Date(start).toISOString(),
      row,
      left,
      width: right - left,
      center,
      label,
      parts,
    };
  });
  const solidPath = solid.length ? `M ${solid.join(" M ")}` : "";
  const previousCentres = useRef(new Map<string, number>());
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
    if (reduced) {
      setGlide(null);
      previousCentres.current = current;
      return;
    }
    const offsets = new Map<string, number>();
    for (const [iso, center] of current) {
      const prev = previousCentres.current.get(iso);
      if (prev !== undefined && prev !== center) offsets.set(iso, prev - center);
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
  }, [bucketKey, reduced]);
  const subText = `${groupSize === 7 ? "UTC week" : groupSize > 1 && granularity === "hour" ? `UTC ${groupSize}h · hourly` : `UTC ${granularity}`}${channelLabel ? ` · ${channelLabel}` : ""}`;
  const spotTokens = presentRows.reduce((sum, row) => sum + (spotSeries?.tokens(row) ?? 0), 0);
  const descText = `${new Date(since).toISOString()} to ${new Date(until).toISOString()} (end exclusive). ${bucketCount} UTC ${granularity} buckets. ${peak > 0 ? `Peak ${count.format(peak)} tokens.` : "No dated tokens returned."} Cache read share uses the right axis, ${floor}% to 100%. Gaps have no prompt tokens.`;
  return (
    <figure className="usage-chart">
      <figcaption className="usage-chart-head">
        <div className="usage-chart-title">
          <span className="usage-chart-sub">{subText}</span>
          {spot && spotSeries && (
            <button type="button" className="usage-spot-chip" onClick={() => onSpot(spot)}>
              <span className="usage-legend-swatch" style={{ background: spotSeries.paint }} />
              {`${spot} · ${compact.format(spotTokens)} (${presentRows.reduce((s, r) => s + totalTokens(r), 0) > 0 ? ((spotTokens / presentRows.reduce((s, r) => s + totalTokens(r), 0)) * 100).toFixed(1) : "0.0"}%) ×`}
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
        <div className="usage-trend">
          <div className="usage-chart-wrap">
            <div className="usage-plot">
              <svg
                role="img"
                aria-label={`${mode === "types" ? "Token types" : "Top model families"} by UTC ${granularity}`}
                aria-describedby="usage-chart-desc"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
              >
                <desc id="usage-chart-desc">{descText}</desc>
                {buckets.map((bucket) => {
                  const offset = glide?.get(bucket.iso);
                  const gStyle =
                    offset !== undefined
                      ? { transform: `translateX(${offset}px)`, transition: "none" }
                      : undefined;
                  return (
                    <g key={bucket.iso} className="usage-col" style={gStyle}>
                      <title>{`${bucket.label} UTC — ${bucket.row && totalTokens(bucket.row) > 0 ? bucket.parts.map((p) => `${p.label}: ${count.format(p.value)}`).join(", ") : "No tokens"}; Cache read share: ${share(bucket.row?.cacheRead ?? 0, bucket.row?.prompt ?? 0)}`}</title>
                      <g key={mode} className="usage-col-morph">
                        {bucket.parts
                          .filter((p) => p.value > 0 && peak > 0)
                          .map((p) => (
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
                      <rect
                        className="usage-bucket-hit"
                        x={bucket.left}
                        y={0}
                        width={bucket.width}
                        height={100}
                      />
                    </g>
                  );
                })}
                {ribbon.map(({ points, gap }, index) => (
                  <polygon
                    key={index}
                    className={`usage-spot-trap${gap ? " usage-spot-gap" : ""}`}
                    points={points}
                    style={{ fill: spotSeries?.paint }}
                  />
                ))}
                <g className="usage-share-foreground" aria-hidden="true">
                  {solidPath && <path d={solidPath} vectorEffect="non-scaling-stroke" />}
                </g>
                {bridges.map((s, index) => (
                  <line
                    key={index}
                    className="usage-share-bridge"
                    strokeDasharray="3.5 3"
                    vectorEffect="non-scaling-stroke"
                    {...s}
                  />
                ))}
              </svg>
              {peak === 0 && <span className="usage-chart-empty">No dated tokens returned</span>}
            </div>
          </div>
          <div className="usage-axis usage-share-axis" aria-hidden="true">
            {[100, (100 + floor) / 2, floor].map((v) => (
              <span key={v}>{v}%</span>
            ))}
          </div>
        </div>
      ) : (
        <p>Cannot chart this UTC window at the selected granularity.</p>
      )}
    </figure>
  );
}
const fmtCalls = (calls: number) => (calls >= 10_000 ? compact.format(calls) : count.format(calls));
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
  const liveById = workspaces !== undefined ? new Map(workspaces.map((w) => [w.id, w])) : null;
  return (
    <div className="usage-rank-pane">
      <h3>Top {isSession ? "sessions" : "models"}</h3>
      {visible.length > 0 ? (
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
                  {!isSession && <span className="usage-rank-dot" style={{ background: paint }} />}
                  <span className="usage-rank-name-text" title={title}>
                    {label}
                    {active && (
                      <span className="usage-rank-clear" aria-hidden="true">
                        ×
                      </span>
                    )}
                  </span>
                  {showTag && <span className="usage-rank-tag">archived</span>}
                  {showJump && (
                    <span className="usage-rank-jump" aria-hidden="true">
                      ↗
                    </span>
                  )}
                </span>
                <span className="usage-rank-num">{fmtCalls(row.calls)}</span>
                <span className="usage-rank-tok">{compact.format(row.tokens)}</span>
              </button>
            );
          })}
        </div>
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
    const label =
      kind === "reported" ? "Reported" : kind === "channel-estimate" ? "Channel" : "API-equiv";
    return amount === null ? [] : [{ kind, label, amount }];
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
  const sub2 = `${count.format(data.cacheRead)} / ${count.format(prompt)} prompt tokens`;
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
          <div className="usage-kpi-sub">{sub2}</div>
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
            <div className="usage-cost-amt">No priced records in this window</div>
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
