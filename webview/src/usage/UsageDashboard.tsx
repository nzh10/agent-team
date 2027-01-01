import { exitPanel } from "../ui/useExitMotion";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  MEMORY_USAGE_ROLES,
  type MemoryUsageOverviewResponse,
  type UsageOverviewResponse,
  usageVendors,
} from "../../../shared/usage";
import { Icon } from "../ui/Icon";
import { requestBoxCapture, useBoxCaptureAvailable } from "../ui/selectionOverlay";
import { SegmentedControl, type SegmentedOption } from "../ui/SegmentedControl";
import { useDialogKeys } from "../workspace/DialogFrame";
import { UsageMemoryView } from "./UsageMemoryView";
import { UsageOverview, type TrendMode, type WorkspaceRef } from "./UsageOverview";
import "./UsageDashboard.css";
type UsageTab = "chat" | "memory";
type Preset = "24h" | "7d" | "30d" | "90d";
type Range = Preset | { since: number; until: number };
const DAY = 86_400_000;
const TABS: readonly SegmentedOption<UsageTab>[] = [
  { value: "chat", label: "Chat" },
  { value: "memory", label: "Memory" },
];
const RANGES = (["24h", "7d", "30d", "90d", "Custom"] as const).map((v) => ({
  value: v,
  label: v,
}));
type Retained = { data: UsageOverviewResponse; granularity: "hour" | "day"; channelLabel: string };
type RetainedMemory = { data: MemoryUsageOverviewResponse; granularity: "hour" | "day" };
const OVERVIEW_CACHE_LIMIT = 24;
const overviewCache = new Map<string, Retained>();
const memoryCache = new Map<string, RetainedMemory>();
const cacheKey = (range: Range, channels: readonly string[]) =>
  JSON.stringify([range, [...channels].sort()]);
const memoryCacheKey = (range: Range) => JSON.stringify(["memory", range]);
function putCached<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > OVERVIEW_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}
export function clearUsageOverviewCache() {
  overviewCache.clear();
  memoryCache.clear();
}
const COST_KINDS = ["reported", "channel-estimate", "api-equivalent"] as const;
const USAGE_SOURCES = new Set<string>(["acp", "pi", "codex"]);
const MEMORY_ROLES = new Set<string>(MEMORY_USAGE_ROLES);
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const nonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const nonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const costOk = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v));
const validOtherSessions = (v: unknown) =>
  isPlainObject(v) && nonNegInt(v.count) && nonNeg(v.tokens);
const validUnattributed = (v: unknown) =>
  isPlainObject(v) &&
  nonNeg(v.tokens) &&
  nonNegInt(v.calls) &&
  isPlainObject(v.sources) &&
  Object.entries(v.sources).every(
    ([source, entry]) =>
      USAGE_SOURCES.has(source) &&
      isPlainObject(entry) &&
      nonNegInt(entry.calls) &&
      nonNeg(entry.tokens),
  );
function validateOverview(payload: unknown): UsageOverviewResponse {
  const d = payload as UsageOverviewResponse | null;
  const bad =
    !isPlainObject(d) ||
    typeof d.sourcesPending !== "boolean" ||
    ![d.incompleteSources, d.since, d.until].every(nonNegInt) ||
    ![d.count, d.promptBearing, d.unpriced].every(nonNeg) ||
    ![d.input, d.cacheRead, d.cacheWrite, d.output].every(nonNeg) ||
    d.since >= d.until ||
    ![d.since, d.until].every((ms) => Number.isFinite(new Date(ms).getTime())) ||
    d.availableChannels?.every((c) => typeof c === "string") !== true ||
    [d.trend, d.ranking, d.sessionRanking].some((a) => !Array.isArray(a)) ||
    !validOtherSessions(d.otherSessions) ||
    !validUnattributed(d.unattributed) ||
    COST_KINDS.some((k) => !costOk(d.costs?.[k]));
  if (bad) throw new Error("Usage overview missing");
  return d;
}
function validateMemoryOverview(payload: unknown): MemoryUsageOverviewResponse {
  const d = payload as MemoryUsageOverviewResponse | null;
  const bad =
    !isPlainObject(d) ||
    typeof d.sourcesPending !== "boolean" ||
    ![d.incompleteSources, d.since, d.until].every(nonNegInt) ||
    d.since >= d.until ||
    ![d.since, d.until].every((ms) => Number.isFinite(new Date(ms).getTime())) ||
    !isPlainObject(d.totals) ||
    ![d.totals.calls, d.totals.unpriced].every(nonNegInt) ||
    ![d.totals.input, d.totals.cacheRead, d.totals.cacheWrite, d.totals.output].every(nonNeg) ||
    COST_KINDS.some((k) => !costOk(d.totals.costs?.[k])) ||
    !Array.isArray(d.byRole) ||
    d.byRole.some(
      (row) =>
        !isPlainObject(row) ||
        typeof row.role !== "string" ||
        !MEMORY_ROLES.has(row.role) ||
        (row.model !== null && typeof row.model !== "string") ||
        (row.channel !== null && typeof row.channel !== "string") ||
        ![row.calls, row.unpricedCalls].every(nonNegInt) ||
        ![row.input, row.cacheRead, row.cacheWrite, row.output].every(nonNeg) ||
        !costOk(row.usd),
    ) ||
    !Array.isArray(d.trend) ||
    d.trend.some(
      (bucket) =>
        !isPlainObject(bucket) ||
        typeof bucket.day !== "string" ||
        ![bucket.input, bucket.cacheRead, bucket.cacheWrite, bucket.output].every(nonNeg) ||
        !Array.isArray(bucket.roles) ||
        bucket.roles.some(
          (entry) =>
            !isPlainObject(entry) ||
            typeof entry.role !== "string" ||
            !MEMORY_ROLES.has(entry.role) ||
            !nonNeg(entry.tokens),
        ),
    );
  if (bad) throw new Error("Memory usage overview missing");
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
  const [tab, setTab] = useState<UsageTab>("chat");
  const [mode, setMode] = useState<TrendMode>("types");
  const [st, setSt] = useState({
    range: "30d" as Range,
    vendor: "",
    channels: [] as string[],
    channelLabel: "",
    version: 0,
    refresh: false,
  });
  const [customOpen, setCustomOpen] = useState(false);
  const [fromDate, setFromDate] = useState(NaN);
  const [throughDate, setThroughDate] = useState(NaN);
  // Native date inputs expose UTC midnight; advance Through to make the date inclusive.
  const customUntil = throughDate + DAY;
  const canApply =
    fromDate >= 0 && fromDate <= throughDate && Number.isFinite(new Date(customUntil).getTime());
  const key = cacheKey(st.range, st.channels);
  const memKey = memoryCacheKey(st.range);
  const [shown, setShown] = useState<Retained | null>(() => overviewCache.get(key) ?? null);
  const [shownMemory, setShownMemory] = useState<RetainedMemory | null>(
    () => memoryCache.get(memKey) ?? null,
  );
  const [availableChannels, setAvailableChannels] = useState(
    () => shown?.data.availableChannels ?? [],
  );
  const apply = (patch: Partial<typeof st>) => {
    const nextRange = patch.range ?? st.range;
    const nextChannels = patch.channels ?? st.channels;
    if (!patch.refresh) {
      const cached = overviewCache.get(cacheKey(nextRange, nextChannels));
      if (cached) setShown({ ...cached, channelLabel: patch.channelLabel ?? st.channelLabel });
      const cachedMem = memoryCache.get(memoryCacheKey(nextRange));
      if (cachedMem) setShownMemory(cachedMem);
    }
    setSt((p) => ({ ...p, ...patch, refresh: patch.refresh ?? false, version: p.version + 1 }));
  };
  const selectTab = (next: UsageTab) => {
    if (next === tab) return;
    if (next === "chat") {
      const cached = overviewCache.get(key);
      if (cached) setShown({ ...cached, channelLabel: st.channelLabel });
    } else {
      const cachedMem = memoryCache.get(memKey);
      if (cachedMem) setShownMemory(cachedMem);
    }
    setTab(next);
    setSt((p) => (p.refresh ? { ...p, refresh: false } : p));
  };
  const [keys, setKeys] = useState({ ready: "", failed: "", pending: "" });
  const range = st.range;
  const hourly =
    typeof range === "string"
      ? range === "24h" || range === "7d"
      : range.until - range.since <= 7 * DAY;
  const granularity = hourly ? "hour" : "day";
  const baseParams = new URLSearchParams(
    typeof range === "string"
      ? { range, granularity }
      : { since: String(range.since), until: String(range.until) },
  );
  if (st.refresh) baseParams.set("refresh", "1");
  const chatParams = new URLSearchParams(baseParams);
  if (st.channels.length === 1) chatParams.set("channel", st.channels[0]);
  if (st.channels.length > 1) chatParams.set("channels", [...st.channels].sort().join(","));
  const url =
    tab === "memory" ? `api/usage/memory?${baseParams}` : `api/usage/overview?${chatParams}`;
  useEffect(() => {
    const controller = new AbortController();
    setKeys((k) => ({ ...k, pending: url }));
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (response.status === 401 || response.status === 403) {
          overviewCache.clear();
          memoryCache.clear();
          if (controller.signal.aborted) return;
          setShown(null);
          setShownMemory(null);
          setAvailableChannels([]);
          setKeys((k) => ({ ...k, failed: url, pending: k.pending === url ? "" : k.pending }));
          return;
        }
        if (!response.ok) throw new Error("Usage request failed");
        const raw = (await response.json()) as unknown;
        if (tab === "memory") {
          const payload = validateMemoryOverview(raw);
          if (controller.signal.aborted) return;
          const next: RetainedMemory = { data: payload, granularity };
          putCached(memoryCache, memKey, next);
          setShownMemory(next);
        } else {
          const payload = validateOverview(raw);
          if (controller.signal.aborted) return;
          const next: Retained = { data: payload, granularity, channelLabel: st.channelLabel };
          putCached(overviewCache, key, next);
          setShown(next);
          setAvailableChannels(payload.availableChannels);
        }
        setKeys((k) => ({ ...k, ready: url, failed: k.failed === url ? "" : k.failed }));
      } catch {
        if (controller.signal.aborted) return;
        setKeys((k) => ({ ...k, failed: url }));
      }
      setKeys((k) => (k.pending === url ? { ...k, pending: "" } : k));
    })();
    return () => controller.abort();
  }, [tab, url, key, memKey, granularity, st.channelLabel, st.version]);
  const data = shown?.data ?? null;
  const memoryData = shownMemory?.data ?? null;
  const hasActiveData = tab === "memory" ? Boolean(memoryData) : Boolean(data);
  const fetching = keys.pending === url,
    isFailed = keys.failed === url;
  const refreshing = st.refresh && fetching;
  const loadState =
    hasActiveData &&
    !refreshing &&
    (fetching ? "Updating usage…" : isFailed ? "Update failed; showing previous results" : "");
  const vendors = usageVendors(availableChannels);
  const vendor = vendors.find(({ id }) => id === st.vendor);
  const channelOptions: SegmentedOption<string>[] = [
    { value: "", label: "All", title: "All channels" },
    ...vendors.map(({ id, label }) => ({ value: id, label })),
  ];
  const selectVendor = (id: string) => {
    const next = vendors.find((candidate) => candidate.id === id);
    apply({
      vendor: id,
      channels: next?.channels.map((channel) => channel.id) ?? [],
      channelLabel: next?.label ?? "",
    });
  };
  const subchannels = vendor && vendor.channels.length > 1 && (
    <SegmentedControl
      className="usage-subchannels"
      label={`${vendor.label} channels`}
      values={st.channels}
      options={vendor.channels.map(({ id, label }) => ({ value: id, label }))}
      onChange={(id) => {
        const active = vendor.channels.filter((channel) => st.channels.includes(channel.id));
        const removing = active.some((channel) => channel.id === id);
        const next = vendor.channels.filter((channel) =>
          removing
            ? channel.id !== id && (active.length === 1 || st.channels.includes(channel.id))
            : channel.id === id || st.channels.includes(channel.id),
        );
        apply({
          channels: next.map((channel) => channel.id),
          channelLabel:
            next.length === vendor.channels.length
              ? vendor.label
              : `${vendor.label} · ${next.map((channel) => channel.label).join(" + ")}`,
        });
      }}
    />
  );
  const emptyText =
    fetching || !isFailed ? "Loading usage…" : "Could not load usage. Use Refresh to try again.";
  const canBoxCapture = useBoxCaptureAvailable();
  const activeSource = tab === "memory" ? memoryData : data;
  const partialTitle = `${activeSource?.incompleteSources ?? 0} source(s) unavailable or partially read`;
  return createPortal(
    <div
      ref={exitPanel}
      className="board-overlay"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={page}
        className="board-page usage-page"
        role="dialog"
        aria-modal="true"
        aria-label="Usage"
      >
        <header className="bp-head usage-head">
          <span className="bp-name">Usage</span>
          <SegmentedControl
            className="usage-tab"
            label="Usage view"
            value={tab}
            options={TABS}
            onChange={selectTab}
          />
          <div className="usage-filter-strip">
            <SegmentedControl
              className="usage-range"
              label="Range"
              value={customOpen || typeof range !== "string" ? "Custom" : range}
              options={RANGES}
              onChange={(next) => {
                setCustomOpen(next === "Custom");
                if (next !== "Custom") {
                  setFromDate(NaN);
                  setThroughDate(NaN);
                  apply({ range: next });
                }
              }}
            />
            {tab === "chat" && (
              <SegmentedControl
                className="usage-channel"
                label="Vendor"
                value={st.vendor}
                options={channelOptions}
                onChange={selectVendor}
              />
            )}
          </div>
          {customOpen && (
            <form
              className="usage-custom-range"
              aria-label="Custom UTC dates"
              onSubmit={(e) => {
                e.preventDefault();
                if (canApply) apply({ range: { since: fromDate, until: customUntil } });
              }}
            >
              <label>
                From
                <input
                  type="date"
                  min="1970-01-01"
                  onChange={(e) => setFromDate(e.currentTarget.valueAsNumber)}
                />
              </label>
              <label>
                Through
                <input
                  type="date"
                  min="1970-01-01"
                  onChange={(e) => setThroughDate(e.currentTarget.valueAsNumber)}
                />
              </label>
              <button className="btn-inline btn-quiet" type="submit" disabled={!canApply}>
                Apply
              </button>
            </form>
          )}
          <div className="usage-head-actions">
            <span className="usage-load-state" role="status" aria-live="polite" aria-atomic="true">
              {loadState}
            </span>
            <button
              type="button"
              className="side-panel-btn"
              aria-label="Refresh"
              title="Refresh"
              aria-busy={refreshing}
              onClick={() => apply({ refresh: true })}
            >
              <Icon name="refresh" className={refreshing ? "action-spinning" : undefined} />
            </button>
            {canBoxCapture && (
              <button
                type="button"
                className="side-panel-btn bp-box"
                data-box-capture-trigger=""
                aria-label="Box select"
                title="Select a region to attach to chat"
                onClick={() => requestBoxCapture()}
              >
                <Icon name="box" />
              </button>
            )}
            <button
              type="button"
              className="side-panel-btn bp-close"
              aria-label="Close"
              title="Close"
              data-dialog-focus
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>
        <div className="usage-scroll" aria-busy={fetching || (keys.ready !== url && !isFailed)}>
          {activeSource && (activeSource.sourcesPending || activeSource.incompleteSources > 0) && (
            <div className="usage-status-bar">
              <Icon name="alert" />
              {activeSource.sourcesPending && <span role="status">Scan pending</span>}
              {activeSource.sourcesPending && activeSource.incompleteSources > 0 && (
                <span aria-hidden="true">·</span>
              )}
              {activeSource.incompleteSources > 0 && (
                <span title={partialTitle}>
                  {activeSource.incompleteSources} partial{" "}
                  {activeSource.incompleteSources === 1 ? "source" : "sources"}
                </span>
              )}
            </div>
          )}
          {!hasActiveData && (
            <div className="bp-empty">
              <p role="status">{emptyText}</p>
            </div>
          )}
          {tab === "chat" && data && shown && (
            <UsageOverview
              data={data}
              since={data.since}
              granularity={shown.granularity}
              until={data.until}
              channelLabel={shown.channelLabel || (st.vendor ? "All channels" : "")}
              modelFilter={subchannels}
              mode={mode}
              setMode={setMode}
              workspaces={workspaces}
              onSessionSelect={(row) => onSelectWorkspace?.(row.workspaceId)}
            />
          )}
          {tab === "memory" && memoryData && shownMemory && (
            <UsageMemoryView
              data={memoryData}
              since={memoryData.since}
              until={memoryData.until}
              granularity={shownMemory.granularity}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
