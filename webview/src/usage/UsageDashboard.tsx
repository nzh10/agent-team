import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { UsageOverviewResponse } from "../../../shared/usage";
import { Icon } from "../ui/Icon";
import { SegmentedControl, type SegmentedOption } from "../ui/SegmentedControl";
import { useDialogKeys } from "../workspace/DialogFrame";
import { UsageOverview, type TrendMode, type WorkspaceRef } from "./UsageOverview";
import "./UsageDashboard.css";
type Range = "24h" | "7d" | "30d" | "90d";
const RANGES = (["24h", "7d", "30d", "90d"] as const).map((v) => ({ value: v, label: v }));
const channelLabels = new Map<string, string>([
  ["openai-codex", "Codex"],
  ["antigravity-acp", "Antigravity"],
  ["kimi-coding", "Kimi"],
]);
const compactChannel = (channel: string) => channelLabels.get(channel) ?? channel;
type Retained = { data: UsageOverviewResponse; granularity: "hour" | "day"; channel: string };
const OVERVIEW_CACHE_LIMIT = 24;
const overviewCache = new Map<string, Retained>();
const cacheKey = (range: Range, channel: string) => `${range}|${channel}`;
function putCachedOverview(key: string, value: Retained) {
  overviewCache.delete(key);
  overviewCache.set(key, value);
  if (overviewCache.size > OVERVIEW_CACHE_LIMIT) {
    const oldest = overviewCache.keys().next().value;
    if (oldest !== undefined) overviewCache.delete(oldest);
  }
}
export function clearUsageOverviewCache() {
  overviewCache.clear();
}
const COST_KINDS = ["reported", "channel-estimate", "api-equivalent"] as const;
function validateOverview(payload: unknown): UsageOverviewResponse {
  const d = payload as UsageOverviewResponse | null;
  const nonNeg = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const costOk = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v));
  const bad =
    !(d && typeof d === "object" && !Array.isArray(d)) ||
    typeof d.sourcesPending !== "boolean" ||
    ![d.incompleteSources, d.since, d.until].every((v) => Number.isSafeInteger(v) && v >= 0) ||
    ![d.count, d.promptBearing, d.unpriced].every(nonNeg) ||
    ![d.input, d.cacheRead, d.cacheWrite, d.output].every(nonNeg) ||
    d.since >= d.until ||
    d.until - d.since > 90 * 86_400_000 ||
    ![d.since, d.until].every((ms) => Number.isFinite(new Date(ms).getTime())) ||
    d.availableChannels?.every((c) => typeof c === "string") !== true ||
    [d.trend, d.ranking, d.sessionRanking].some((a) => !Array.isArray(a)) ||
    COST_KINDS.some((k) => !costOk(d.costs?.[k]));
  if (bad) throw new Error("Usage overview missing");
  return d;
}
type DashboardProps = {
  onClose: () => void;
  onSelectWorkspace?: (id: string) => void;
  workspaces?: readonly WorkspaceRef[];
};
export function UsageDashboard({ onClose, onSelectWorkspace, workspaces }: DashboardProps) {
  const page = useRef<HTMLDivElement>(null);
  useDialogKeys(page, { onEscape: onClose });
  const [mode, setMode] = useState<TrendMode>("types");
  const [st, setSt] = useState({ range: "30d" as Range, channel: "", version: 0, refresh: false });
  const key = cacheKey(st.range, st.channel);
  const [shown, setShown] = useState<Retained | null>(() => overviewCache.get(key) ?? null);
  const apply = (patch: Partial<typeof st>) => {
    const nextRange = patch.range ?? st.range;
    const nextChannel = patch.channel ?? st.channel;
    if (!patch.refresh) {
      const cached = overviewCache.get(cacheKey(nextRange, nextChannel));
      if (cached) setShown(cached);
    }
    setSt((p) => ({ ...p, ...patch, refresh: patch.refresh ?? false, version: p.version + 1 }));
  };
  const [keys, setKeys] = useState({ ready: "", failed: "", pending: "" });
  const granularity = st.range === "24h" || st.range === "7d" ? "hour" : "day";
  const url = `api/usage/overview?range=${st.range}&granularity=${granularity}${st.channel ? `&channel=${encodeURIComponent(st.channel)}` : ""}${st.refresh ? "&refresh=1" : ""}`;
  useEffect(() => {
    const controller = new AbortController();
    setKeys((k) => ({ ...k, pending: url }));
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (response.status === 401 || response.status === 403) {
          overviewCache.clear();
          if (controller.signal.aborted) return;
          setShown(null);
          setKeys((k) => ({ ...k, failed: url, pending: k.pending === url ? "" : k.pending }));
          return;
        }
        if (!response.ok) throw new Error("Usage request failed");
        const payload = validateOverview(await response.json());
        if (controller.signal.aborted) return;
        const next: Retained = { data: payload, granularity, channel: st.channel };
        putCachedOverview(key, next);
        setShown(next);
        setKeys((k) => ({ ...k, ready: url, failed: k.failed === url ? "" : k.failed }));
      } catch {
        if (controller.signal.aborted) return;
        setKeys((k) => ({ ...k, failed: url }));
      }
      setKeys((k) => (k.pending === url ? { ...k, pending: "" } : k));
    })();
    return () => controller.abort();
  }, [url, key, granularity, st.channel, st.version]);
  const data = shown?.data ?? null;
  const fetching = keys.pending === url,
    isFailed = keys.failed === url;
  const loadState =
    [
      data && fetching && "Updating usage…",
      data && isFailed && "Update failed; showing previous results",
    ].find(Boolean) ?? "";
  const channels = shown?.data.availableChannels ?? [];
  const channelOptions: SegmentedOption<string>[] = [
    { value: "", label: "All", title: "All channels" },
    ...channels.map((id) => ({ value: id, label: compactChannel(id), title: id })),
  ];
  const emptyText =
    fetching || !isFailed ? "Loading usage…" : "Could not load usage. Use Refresh to try again.";
  const partialTitle = `${data?.incompleteSources ?? 0} source(s) unavailable or partially read`;
  const scanChip = (
    <span className="bp-chip warn" role="status">
      Scan pending
    </span>
  );
  return createPortal(
    <div className="board-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={page}
        className="board-page usage-page"
        role="dialog"
        aria-modal="true"
        aria-label="Usage"
      >
        <header className="bp-head usage-head">
          <span className="bp-name">Usage</span>
          {data && (data.sourcesPending || data.incompleteSources > 0) && (
            <span className="bp-statuses">
              {data.sourcesPending && scanChip}
              {data.incompleteSources > 0 && (
                <span className="bp-chip warn" title={partialTitle}>
                  {data.incompleteSources} partial
                </span>
              )}
            </span>
          )}
          <SegmentedControl
            className="usage-range"
            label="Range"
            value={st.range}
            options={RANGES}
            onChange={(next) => apply({ range: next })}
          />
          <SegmentedControl
            className="usage-channel"
            label="Channel"
            value={st.channel}
            options={channelOptions}
            onChange={(next) => apply({ channel: next })}
          />
          <div className="usage-head-actions">
            <span className="usage-load-state" role="status" aria-live="polite" aria-atomic="true">
              {loadState}
            </span>
            <button type="button" className="panel-btn" onClick={() => apply({ refresh: true })}>
              Refresh
            </button>
            <button
              className="side-panel-btn bp-close"
              aria-label="Close"
              data-dialog-focus
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>
        <div className="usage-scroll" aria-busy={fetching || (keys.ready !== url && !isFailed)}>
          {!data && (
            <div className="bp-empty">
              <p role="status">{emptyText}</p>
            </div>
          )}
          {data && shown && (
            <UsageOverview
              data={data}
              since={data.since}
              granularity={shown.granularity}
              until={data.until}
              channelLabel={compactChannel(shown.channel) || (st.channel ? "All channels" : "")}
              mode={mode}
              setMode={setMode}
              workspaces={workspaces}
              onSessionSelect={(row) => onSelectWorkspace?.(row.workspaceId)}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
