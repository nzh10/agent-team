import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { UsageOverview } from "../src/usage/UsageOverview";
import { overview } from "./usageFixtures";

type Props = Parameters<typeof UsageOverview>[0];
type TrendRow = (typeof overview)["trend"][number];
type RankRow = (typeof overview)["ranking"][number] & { input?: number; output?: number };
type ModelPair = [string | null, number];
const jun = (day: number) => Date.UTC(2026, 5, day);
const DAY_CHART = "Token types by UTC day";
const MODEL_CHART = "Top model families by UTC day";
const mkProps = (overrides: Partial<Props> = {}): Props => ({
  data: overview,
  since: Date.parse("2026-06-01T12:00:00Z"),
  until: Date.parse("2026-06-04T00:00:00Z"),
  granularity: "day",
  channelLabel: "",
  mode: "types",
  setMode: vi.fn<Props["setMode"]>(),
  onSessionSelect: vi.fn<Props["onSessionSelect"]>(),
  ...overrides,
});
const el = (props: Props) => <UsageOverview {...props} />;
const mount = (overrides: Partial<Props> = {}) => {
  const props = mkProps(overrides);
  return { ...render(el(props)), props };
};
const chart = (name: string) => screen.getByRole("img", { name });
const btn = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const legend = () => within(screen.getByRole("list", { name: `${MODEL_CHART} legend` }));
const legendTexts = () =>
  legend()
    .getAllByRole("listitem")
    .map((i) => i.textContent);
const pane = (root: HTMLElement, label: string) =>
  within(root.querySelector<HTMLElement>(`[aria-label="Ranked ${label} totals"]`)!);
const ws123: unknown = expect.objectContaining({ workspaceId: "ws-123456789" });
const mkData = (patch: Partial<typeof overview> = {}) => ({ ...overview, ...patch });
const mods = (...list: ModelPair[]) => list.map(([model, tokens]) => ({ model, tokens }));
const row = (day: string, patch: Partial<TrendRow> = {}, base = 0): TrendRow => ({
  ...overview.trend[base],
  day,
  ...patch,
});
const rank = (model: string | null, tokens: number, patch: Partial<RankRow> = {}): RankRow => ({
  model,
  calls: 2,
  tokens,
  prompt: tokens,
  cacheRead: 0,
  ...patch,
});
const noDuplicateKeyError = (spy: { mock: { calls: unknown[][] } }) =>
  expect(
    spy.mock.calls.some((a) => a.some((x) => typeof x === "string" && x.includes("same key"))),
  ).toBe(false);

it("plots UTC day buckets against the half-open window, including interior and all-zero gaps", () => {
  const first = row("2026-06-01");
  const data = mkData({ trend: [first, row("2026-06-03", {}, 1), row("2026-06-04", {}, 1)] });
  const { props, rerender } = mount({ data });
  const day = chart(DAY_CHART);
  expect(day.querySelector("desc")?.textContent).toContain("3 UTC day buckets");
  const titles = [...day.querySelectorAll("title")].map((t) => t.textContent);
  expect(titles).toHaveLength(3);
  expect(titles[0]).toContain("Cache read share: 0%");
  expect(titles[1]).toContain("No tokens; Cache read share: Not available");
  expect(titles[2]).toContain("Cache read share: 96%");
  const hits = [...day.querySelectorAll(".usage-bucket-hit")];
  expect(hits).toHaveLength(3);
  // Default desktop pixel-space viewBox (1080×218, padL=52, padR=42, plotW=986): 60% into plotW.
  expect(day.getAttribute("preserveAspectRatio")).toBeNull();
  expect(day.getAttribute("viewBox")).toBe("0 0 1080 218");
  expect(Number(hits[2].getAttribute("x"))).toBeCloseTo(52 + 0.6 * 986, 1);
  // Chart title & horizontal gridlines are rendered.
  expect(screen.getByRole("heading", { name: "Token usage over time" })).toBeTruthy();
  expect(day.querySelectorAll(".usage-grid-line")).toHaveLength(3);
  // No prompt-bearing neighbours: no solid segment, two circular node markers on measured buckets, one dashed bridge.
  expect(day.querySelectorAll(".usage-share-point")).toHaveLength(2);
  expect(day.querySelector(".usage-share-foreground path")).toBeNull();
  expect(day.querySelector(".usage-share-bridge")?.getAttribute("stroke-dasharray")).toBe("3.5 3");

  // Measured-measured-gap-measured: adjacent solid segment, three circular markers, plus one dashed bridge.
  const mixed = mkData({ trend: [first, row("2026-06-02"), row("2026-06-04", {}, 1)] });
  rerender(el(mkProps({ ...props, data: mixed, since: jun(1), until: jun(5) })));
  const mixedChart = chart(DAY_CHART);
  expect(mixedChart.querySelectorAll(".usage-share-point")).toHaveLength(3);
  expect(mixedChart.querySelector(".usage-share-foreground path")?.getAttribute("d")).toContain(
    " L ",
  );
  expect(mixedChart.querySelectorAll(".usage-share-bridge")).toHaveLength(1);
  expect(mixedChart.querySelectorAll("title")[2].textContent).toContain(
    "No tokens; Cache read share: Not available",
  );

  // Hovering a bucket reveals the floating tooltip; leaving the bucket hit region (e.g. moving onto an axis) hides it.
  const firstHit = mixedChart.querySelectorAll(".usage-bucket-hit")[0];
  fireEvent.mouseEnter(firstHit);
  expect(document.querySelector(".usage-chart-tip")?.textContent).toContain("2026-06-01 (UTC)");
  fireEvent.mouseLeave(firstHit);
  expect(document.querySelector(".usage-chart-tip")).toBeNull();
  // Stacked bar segments stay square-seamed (no per-segment rx) and share a top-rounded clipPath.
  const segRects = [...mixedChart.querySelectorAll("g.usage-col-morph rect")];
  expect(segRects.length).toBeGreaterThan(0);
  expect(segRects.every((r) => r.getAttribute("rx") === null)).toBe(true);
  expect(mixedChart.querySelector("g.usage-col-morph clipPath path")?.getAttribute("d")).toContain(
    " Q ",
  );

  const zero = { prompt: 0, cacheRead: 0, input: 0, cacheWrite: 0, output: 0 };
  const zeroData = mkData({ trend: [row("2026-06-02", zero), row("2026-06-03", zero)] });
  rerender(el(mkProps({ ...props, data: zeroData, since: jun(2), until: jun(4) })));
  const zeroChart = chart(DAY_CHART);
  expect(zeroChart.querySelector(".usage-share-point")).toBeNull();
  expect(zeroChart.querySelector(".usage-share-foreground path")).toBeNull();
  expect(zeroChart.querySelector(".usage-share-bridge")).toBeNull();
  expect(screen.getByText("No dated tokens returned")).toBeTruthy();
});

it.each([
  [80, 80, 90, 192],
  [60, 60, 80, 192],
  [50, 0, 50, 103],
])("plots the cache share %s on the %s%% floor", (cacheRead, floor, middle, y) => {
  const trend = [
    row("2026-06-02", { prompt: 100, cacheRead }),
    row("2026-06-03", { prompt: 100, cacheRead: 100 }),
  ];
  const { container } = mount({ since: jun(2), until: jun(4), data: mkData({ trend }) });
  const day = chart(DAY_CHART);
  expect(day.querySelector("desc")?.textContent).toContain(
    `Cache read share uses the right axis, ${floor}% to 100%.`,
  );
  const ticks = [...container.querySelectorAll(".usage-share-axis text")].map((t) => t.textContent);
  expect(ticks).toEqual(["100%", `${middle}%`, `${floor}%`]);
  // Default desktop plot area: x in [52, 1038] (centers 298.5 & 791.5), y in [14, 192].
  expect(day.querySelector(".usage-share-foreground path")?.getAttribute("d")).toBe(
    `M 298.5 ${y}.0 L 791.5 14.0`,
  );
  expect(day.querySelectorAll(".usage-share-point")).toHaveLength(2);
  expect(day.querySelector(".usage-share-bridge")).toBeNull();
});

it.each([
  [false, 7, 42, "UTC 4h · hourly", "168 UTC hour buckets"],
  [true, 7, 28, "UTC 6h · hourly", "168 UTC hour buckets"],
  [true, 90, 13, "UTC week", "90 UTC day buckets"],
])("rolls buckets into display bars (mobile=%s, days=%s)", (mobile, days, cols, label, buckets) => {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: mobile && q.includes("max-width"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const since = jun(1);
  const until = since + days * 86_400_000;
  const empty = mkData({ trend: [] });
  mount({ since, until, granularity: days === 7 ? "hour" : "day", data: empty });
  vi.unstubAllGlobals();
  const day = chart(days === 7 ? "Token types by UTC hour" : DAY_CHART);
  expect(day.querySelector("desc")?.textContent).toContain(buckets);
  expect(day.querySelectorAll("g.usage-col")).toHaveLength(cols);
  expect(screen.getByText(label)).toBeTruthy();
});

it("labels 7d and mobile 24h hourly windows cleanly even when the window ends at 13:00 UTC", () => {
  const end13 = Date.UTC(2026, 11, 10, 13, 0);
  const { unmount } = mount({
    since: end13 - 7 * 86_400_000,
    until: end13,
    granularity: "hour",
    data: mkData({ trend: [] }),
  });
  const dayLabels = [
    ...chart("Token types by UTC hour").querySelectorAll(".usage-x-axis text"),
  ].map((t) => t.textContent);
  expect(dayLabels.length).toBeGreaterThanOrEqual(6);
  expect(dayLabels).toContain("4 Dec");
  expect(dayLabels).toContain("10 Dec");
  unmount();

  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: q.includes("max-width"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    mount({
      since: end13 - 86_400_000,
      until: end13,
      granularity: "hour",
      data: mkData({ trend: [] }),
    });
    const hourLabels = [
      ...chart("Token types by UTC hour").querySelectorAll(".usage-x-axis text"),
    ].map((t) => t.textContent);
    expect(hourLabels.length).toBeGreaterThanOrEqual(2);
    expect(hourLabels.every((l) => /^\d{2}:\d{2}$/.test(l ?? ""))).toBe(true);
    expect(new Set(hourLabels).size).toBe(hourLabels.length);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("spotlights a known model at the stack base from rankings and legend, without refetching", () => {
  const exModels = mods(["example-model", 4], [null, 2]);
  const famModels = mods(["family", 75], ["example-model", 20]);
  const trend = [
    row("2026-06-01", { models: exModels }),
    row("2026-06-02", { models: famModels, other: 29 }, 1),
  ];
  const data = mkData({ trend });
  const { props, rerender, container } = mount({ data, since: jun(1), until: jun(3) });
  const ranking = pane(container, "model");
  fireEvent.click(ranking.getByRole("button", { name: /^example-model/ }));
  expect(props.setMode).toHaveBeenCalledWith("models");

  rerender(el({ ...props, data, mode: "models" }));
  const models = chart(MODEL_CHART);
  expect(legendTexts()).toEqual([
    "family",
    "example-model ×",
    "Unknown model",
    "Other",
    "Cache read share",
    "No-call bridge",
  ]);
  expect(legend().queryByRole("button", { name: /Unknown model/ })).toBeNull();
  expect(legend().queryByRole("button", { name: /^Other/ })).toBeNull();
  const polygons = [...models.querySelectorAll(".usage-spot-trap")];
  expect(polygons).toHaveLength(1);
  expect(polygons[0].classList.contains("usage-spot-gap")).toBe(false);
  const [spotRect, dimmedRect] = models.querySelectorAll("g.usage-col")[0].querySelectorAll("rect");
  expect(spotRect.getAttribute("class")).toBe("usage-overview-family-0");
  const spotBase = Number(spotRect.getAttribute("y")) + Number(spotRect.getAttribute("height"));
  expect(spotBase).toBeCloseTo(192);
  expect(dimmedRect.getAttribute("opacity")).toBe("0.22");
  fireEvent.click(btn(/example-model · 24 \(21\.8%\) ×/));
  expect(models.querySelectorAll(".usage-spot-trap")).toHaveLength(0);
  expect(ranking.getByRole<HTMLButtonElement>("button", { name: /^Unknown model/ }).disabled).toBe(
    true,
  );
});

it("spotlights one of the client-side top-6 models, folding the rest into Other", () => {
  const models = Array.from({ length: 8 }, (_, i) => ({ model: `m${i + 1}`, tokens: 80 - i * 10 }));
  const second = mods(["m1", 60], ["m2", 20]);
  const trend = [
    row("2026-06-01", { models, other: 0 }),
    row("2026-06-02", { models: second, other: 10 }),
  ];
  const data = mkData({ trend });
  const { props } = mount({ mode: "models", since: jun(1), until: jun(3), data });
  const texts = legendTexts();
  expect(texts).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
    "m6",
    "Other",
    "Cache read share",
    "No-call bridge",
  ]);
  expect(legend().queryByRole("button", { name: /^m[78]$/ })).toBeNull();
  fireEvent.click(legend().getByRole("button", { name: "m2" }));
  expect(props.setMode).toHaveBeenCalledWith("models");
  expect(btn(/m2 ·/)).toBeTruthy();
  expect(chart(MODEL_CHART).querySelectorAll(".usage-spot-trap")).toHaveLength(1);
});

it("keys the models legend by series id so Other and __unknown__ coexist with their rollups", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const mountModels = (models: TrendRow["models"], other: number) => {
      const data = mkData({ trend: [row("2026-06-01", { models, other })] });
      return mount({ mode: "models", since: jun(1), until: jun(2), data });
    };
    const otherModels = mods(["Other", 50], ["alpha", 40]);
    const otherMount = mountModels(otherModels, 10);
    expect(legend().getByRole("button", { name: "Other" })).toBeTruthy();
    const items = legend().getAllByRole("listitem");
    const others = items.filter((i) => i.textContent === "Other");
    expect(others).toHaveLength(2);
    expect(others.some((i) => i.querySelector("button"))).toBe(true);
    expect(others.some((i) => !i.querySelector("button") && i.querySelector("span"))).toBe(true);
    otherMount.unmount();

    const unknownModels = mods(["__unknown__", 60], [null, 40]);
    const unknownMount = mountModels(unknownModels, 0);
    expect(legend().getByRole("button", { name: "__unknown__" })).toBeTruthy();
    expect(legend().getByText("Unknown model")).toBeTruthy();
    unknownMount.rerender(el({ ...unknownMount.props, mode: "types" }));
    unknownMount.rerender(el({ ...unknownMount.props, mode: "models" }));
    fireEvent.click(legend().getByRole("button", { name: "__unknown__" }));
    expect(legend().getByRole("button", { name: "__unknown__ ×" })).toBeTruthy();
    expect(legend().getByText("Unknown model")).toBeTruthy();
    noDuplicateKeyError(error);
  } finally {
    error.mockRestore();
  }
});

it("summarises KPIs, omits zero Reported cost, compacts cache-read subtitle, and renders 5-column rankings", () => {
  const { props, container, rerender } = mount();
  const show = (data: Props["data"]) => rerender(el({ ...props, data }));
  expect(screen.getByText("110")).toBeTruthy();
  expect(screen.getByText("2 calls")).toBeTruthy();
  expect(screen.getByText("104 prompt · 6 output")).toBeTruthy();
  expect(screen.getByText("92.31%")).toBeTruthy();
  expect(screen.getByText("96 / 104 prompt tokens")).toBeTruthy();
  expect(container.querySelectorAll(".usage-mini-stack > span")).toHaveLength(4);

  // Ranking panes include header hints, 5-column headers, cache %, and share bars.
  expect(screen.getByText("Click row to spotlight at stack base")).toBeTruthy();
  expect(screen.getByText("Click to open workspace")).toBeTruthy();
  expect(container.querySelectorAll(".usage-rank-columns")).toHaveLength(2);
  const firstModelRow = container.querySelector(".usage-rank-row")!;
  expect(firstModelRow.children).toHaveLength(5);
  expect(firstModelRow.querySelector(".usage-rank-bar-fill")).toBeTruthy();

  // Billion-scale cache read subtitle uses compact numbers with exact count in title tooltip.
  show(mkData({ cacheRead: 3_266_510_681, input: 168_871_441, cacheWrite: 0 }));
  const cacheSub = screen.getByText("3.3B / 3.4B prompt tokens");
  expect(cacheSub.getAttribute("title")).toBe("3,266,510,681 / 3,435,382,122 prompt tokens");

  show(mkData({ cacheWrite: 0, cacheRead: 0, promptBearing: 0, input: 0 }));
  expect(screen.getByText("Not available")).toBeTruthy();
  expect(container.querySelectorAll(".usage-mini-stack > span")).toHaveLength(3);

  // Reported === 0 is omitted when another basis exists.
  const zeroCost = mkData({ costs: { ...overview.costs, reported: 0 } });
  show(zeroCost);
  expect(screen.queryByText("Reported")).toBeNull();
  expect(screen.getByText("API-equiv")).toBeTruthy();
  expect(screen.getByText("$0.125")).toBeTruthy();
  expect(screen.getByText("1 / 2 priced")).toBeTruthy();
  expect(screen.queryByText("Channel")).toBeNull();

  // Positive Reported receipt is displayed alongside other bases.
  show(
    mkData({ costs: { reported: 42.18, "channel-estimate": 979.72, "api-equivalent": 1313.78 } }),
  );
  expect(screen.getByText("Reported")).toBeTruthy();
  expect(screen.getByText("$42.18")).toBeTruthy();
  expect(screen.getByText("$979.72")).toBeTruthy();
  expect(screen.getByText("$1,313.78")).toBeTruthy();

  // Reported === 0 alone (others null) displays $0 gracefully without a Reported row.
  show(mkData({ costs: { reported: 0, "api-equivalent": null, "channel-estimate": null } }));
  expect(screen.queryByText("Reported")).toBeNull();
  expect(screen.getByText("$0")).toBeTruthy();

  const noCost = { reported: null, "api-equivalent": null, "channel-estimate": null };
  show(mkData({ costs: noCost }));
  expect(screen.getByText("No priced records in this window")).toBeTruthy();
  expect(screen.queryByText("Reported")).toBeNull();
});

it("opens ranked sessions, disables deleted workspaces, and shows the unattributed remainder", () => {
  const firstRanking = overview.sessionRanking.slice(0, 1);
  const { container, props } = mount({ data: mkData({ sessionRanking: firstRanking }) });
  const ranking = pane(container, "session");
  fireEvent.click(ranking.getByRole("button", { name: /^Design workspace/ }));
  expect(props.onSessionSelect).toHaveBeenCalledWith(ws123);
  expect(container.querySelector(".usage-rank-foot")?.textContent).toContain(
    "Unattributed / unranked sessions",
  );
  expect(container.querySelector(".usage-rank-foot strong")?.textContent).toBe("6");

  const archivedWs = [{ id: "ws-123456789", archivedAt: jun(3) }];
  const archived = mount({ workspaces: archivedWs });
  expect(archived.container.textContent).toContain("archived");
  const deleted = pane(archived.container, "session").getByRole<HTMLButtonElement>("button", {
    name: /Deleted workspace/,
  });
  expect(deleted.disabled).toBe(true);
  expect(archived.container.querySelector('[title="ws-deleted"]')?.textContent).toBe(
    "Deleted workspace",
  );
});

it("disables a ranked session when its workspace leaves the live list", () => {
  const { container, rerender } = mount({ workspaces: [{ id: "ws-123456789" }] });
  expect(btn(/^Design workspace/).disabled).toBe(false);
  rerender(el(mkProps({ workspaces: [] })));
  const gone = container
    .querySelector('[title="ws-123456789"]')!
    .closest<HTMLButtonElement>("button")!;
  expect(gone.disabled).toBe(true);
  expect(gone.textContent).toContain("Deleted workspace");
});

it("keeps a nameless live workspace selectable in top sessions", () => {
  const ranking = [{ ...overview.sessionRanking[0], workspaceName: null! }];
  const data = mkData({ sessionRanking: ranking });
  const workspaces = [{ id: "ws-123456789", name: "Design workspace" }];
  const { props } = mount({ workspaces, data });
  const rowButton = btn(/Design workspace/);
  expect(rowButton.disabled).toBe(false);
  expect(screen.queryByText("Deleted workspace")).toBeNull();
  fireEvent.click(rowButton);
  expect(props.onSessionSelect).toHaveBeenCalledWith(ws123);
});

it("keeps live asides named, routing jumpable ones to their parent and disabling unjumpable ones", () => {
  const ranking = [
    { ...overview.sessionRanking[0], workspaceId: "aside-live", workspaceName: "Live Aside" },
    { ...overview.sessionRanking[0], workspaceId: "aside-orphan", workspaceName: "Detached Aside" },
  ];
  const data = mkData({ sessionRanking: ranking });
  const workspaces = [
    { id: "ws-parent", name: "Parent Root" },
    { id: "aside-live", name: "Live Aside", targetWorkspaceId: "ws-parent" },
    { id: "aside-orphan", name: "Detached Aside", targetWorkspaceId: null },
  ];
  const { props } = mount({ workspaces, data });
  expect(screen.queryByText("Deleted workspace")).toBeNull();
  const liveAsideBtn = btn(/Live Aside/);
  expect(liveAsideBtn.disabled).toBe(false);
  fireEvent.click(liveAsideBtn);
  expect(props.onSessionSelect).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId: "ws-parent" }),
  );
  const detachedBtn = btn(/Detached Aside/);
  expect(detachedBtn.disabled).toBe(true);
  expect(detachedBtn.querySelector(".usage-rank-jump")).toBeNull();
});

it("charts the 169-hour boundary but rejects an oversized UTC window", () => {
  const since = Date.parse("2026-06-01T00:30:00Z");
  const until = since + 7 * 86_400_000;
  const { props, rerender } = mount({ since, until, granularity: "hour" });
  expect(chart("Token types by UTC hour").querySelector("desc")?.textContent).toContain(
    "169 UTC hour buckets",
  );
  rerender(el({ ...props, until: until + 3_600_000 }));
  expect(screen.queryByRole("img", { name: "Token types by UTC hour" })).toBeNull();
  expect(
    screen.getByText("Cannot chart this UTC window at the selected granularity."),
  ).toBeTruthy();
});

it("glides columns by the viewBox centre delta, not a pixel-scaled offset", async () => {
  const { props, rerender } = mount();
  const day = chart(DAY_CHART);
  const hits = [...day.querySelectorAll(".usage-bucket-hit")];
  const centres = () =>
    hits.map((h) => Number(h.getAttribute("x")) + Number(h.getAttribute("width")) / 2);
  const before = centres();
  Object.defineProperty(day, "clientWidth", { value: 1000, configurable: true });
  rerender(el({ ...props, until: Date.parse("2026-06-05T00:00:00Z") }));
  const group = day.querySelector<HTMLElement>("g.usage-col")!;
  expect(Number(group.style.transform.match(/translateX\((-?[\d.]+)px\)/)?.[1])).toBeCloseTo(
    before[0] - centres()[0],
  );
  expect(group.style.transition).toBe("none");
  await act(async () => {
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  });
  expect(day.querySelector<HTMLElement>("g.usage-col")!.style.transform).toBe("");
  rerender(el({ ...props, mode: "models" }));
  const col = chart(MODEL_CHART).querySelector<HTMLElement>("g.usage-col")!;
  expect(col.classList.contains("mode-morph")).toBe(false);
  expect(col.style.transform).not.toContain("scaleY");
  expect(col.querySelector("g")!.classList.contains("usage-col-morph")).toBe(true);
});

it("clears an interrupted trend glide when reduced motion turns on between frames", () => {
  let reduced = false,
    seq = 0;
  const listeners = new Set<() => void>(),
    frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query === "(prefers-reduced-motion: reduce)" ? reduced : false;
    },
    addEventListener: (_t: string, fn: () => void) => {
      if (query === "(prefers-reduced-motion: reduce)") listeners.add(fn);
    },
    removeEventListener: (_t: string, fn: () => void) => listeners.delete(fn),
  }));
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++seq, cb);
    return seq;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  try {
    const { props, rerender } = mount();
    rerender(el({ ...props, until: Date.parse("2026-06-05T00:00:00Z") }));
    const cols = () => [...chart(DAY_CHART).querySelectorAll<HTMLElement>("g.usage-col")];
    expect(cols()[0].style.transform).toContain("translateX");
    act(() => {
      const first = frames.entries().next().value!;
      frames.delete(first[0]);
      first[1](0);
    });
    expect(frames.size).toBe(1);
    reduced = true;
    act(() => listeners.forEach((fn) => fn()));
    expect(cols().every((c) => c.style.transform === "")).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("clears an active KPI rolling overlay immediately when reduced motion turns on mid-animation", () => {
  let reduced = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query === "(prefers-reduced-motion: reduce)" ? reduced : false;
    },
    addEventListener: (_t: string, fn: () => void) => {
      if (query === "(prefers-reduced-motion: reduce)") listeners.add(fn);
    },
    removeEventListener: (_t: string, fn: () => void) => {
      listeners.delete(fn);
    },
  }));
  const { props, container, rerender } = mount();
  rerender(el({ ...props, data: mkData({ input: 999 }) }));
  expect(container.querySelector(".usage-roll-overlay")).toBeTruthy();
  reduced = true;
  act(() => listeners.forEach((fn) => fn()));
  expect(container.querySelector(".usage-roll-overlay")).toBeNull();
  expect(container.querySelector(".usage-roll.rolling")).toBeNull();
  vi.unstubAllGlobals();
});

it("settles the KPI roll overlay back to the real target text after 320ms", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    const { props, container, rerender } = mount();
    rerender(el({ ...props, data: mkData({ input: 999 }) }));
    const roll = container.querySelector<HTMLElement>(".usage-roll.rolling")!;
    expect(roll.querySelector(".usage-roll-stack")).toBeTruthy();
    expect(roll.querySelector(".usage-roll-text")?.textContent).toBe("1.1K");
    void act(() => vi.advanceTimersByTime(320));
    expect(roll.querySelector(".usage-roll-overlay")).toBeNull();
    expect(roll.querySelector(".usage-roll-text")?.textContent).toBe("1.1K");
    expect(roll.childElementCount).toBe(1);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("assigns identical colors to tied models (null vs Alpha) across Top models and trend chart", () => {
  const patch = { prompt: 80, cacheRead: 40, input: 40, output: 20 };
  const ranking = [rank(null, 100, patch), rank("Alpha", 100, patch)];
  const models = mods(["Alpha", 100], [null, 100]);
  const trend = [row("2026-06-01", { other: 0, models })];
  const { container } = mount({
    mode: "models",
    since: jun(1),
    until: jun(2),
    data: mkData({ ranking, trend }),
  });
  const rankPane = pane(container, "model");
  const dot = (name: RegExp) =>
    rankPane.getByRole("button", { name }).querySelector<HTMLElement>(".usage-rank-dot")!;
  expect(dot(/Unknown model/).style.background).toContain("var(--usage-family-0)");
  expect(dot(/Alpha/).style.background).toContain("var(--usage-family-1)");
  const unknownSwatch = legend().getByText("Unknown model").closest("span")!.querySelector("i")!;
  expect(unknownSwatch.className).toContain("usage-overview-family-0");
  expect(legend().getByRole("button", { name: "Alpha" }).querySelector("i")!.className).toContain(
    "usage-overview-family-1",
  );
});

it("spotlight chip swatch and ribbon use shared modelColors when a 0-token model leads ranking", () => {
  const alpha = [{ model: "Alpha", tokens: 100 }];
  const alphaPatch = { input: 100, output: 0, prompt: 100, models: alpha, other: 0 };
  const trend = [row("2026-04-06", alphaPatch), row("2026-04-07", alphaPatch)];
  const ranking = [
    rank("ZeroTok", 0, { calls: 1 }),
    rank("Alpha", 200, { prompt: 200, input: 200 }),
  ];
  const data = mkData({ ranking, trend });
  const since = Date.UTC(2026, 3, 6);
  const until = Date.UTC(2026, 3, 8);
  const { container } = mount({ mode: "models", since, until, data });
  fireEvent.click(pane(container, "model").getByRole("button", { name: /Alpha/ }));
  expect(
    container.querySelector<HTMLElement>(".usage-spot-chip .usage-legend-swatch")!.style.background,
  ).toContain("var(--usage-family-1)");
  expect(container.querySelector<SVGPolygonElement>(".usage-spot-trap")!.style.fill).toContain(
    "var(--usage-family-1)",
  );
});
