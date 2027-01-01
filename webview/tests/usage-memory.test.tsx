import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryUsageOverviewResponse, UsageOverviewResponse } from "../../shared/usage";
import { clearUsageOverviewCache, UsageDashboard } from "../src/usage/UsageDashboard";
import { UsageMemoryView } from "../src/usage/UsageMemoryView";
import { overview } from "./usageFixtures";

const since = Date.UTC(2026, 5, 1);
const until = Date.UTC(2026, 5, 4);

const memoryPriced: MemoryUsageOverviewResponse = {
  since,
  until,
  incompleteSources: 0,
  sourcesPending: false,
  totals: {
    calls: 5,
    input: 2_000,
    cacheRead: 6_000,
    cacheWrite: 0,
    output: 1_000,
    unpriced: 1,
    costs: { reported: null, "channel-estimate": 0.425, "api-equivalent": null },
  },
  byRole: [
    {
      role: "extract",
      model: "deepseek-chat",
      channel: "api.deepseek.com",
      calls: 4,
      input: 1_000,
      cacheRead: 6_000,
      cacheWrite: 0,
      output: 1_000,
      usd: 0.425,
      unpricedCalls: 0,
    },
    {
      role: "embed_index",
      model: "text-embedding-3-small",
      channel: "api.openai.com",
      calls: 1,
      input: 1_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      usd: null,
      unpricedCalls: 1,
    },
  ],
  trend: [
    {
      day: "2026-06-01",
      input: 1_500,
      cacheRead: 4_000,
      cacheWrite: 0,
      output: 500,
      roles: [
        { role: "extract", tokens: 5_000 },
        { role: "embed_index", tokens: 1_000 },
      ],
    },
    {
      day: "2026-06-03",
      input: 500,
      cacheRead: 2_000,
      cacheWrite: 0,
      output: 500,
      roles: [{ role: "extract", tokens: 3_000 }],
    },
  ],
};

const memoryEmpty: MemoryUsageOverviewResponse = {
  since,
  until,
  incompleteSources: 0,
  sourcesPending: false,
  totals: {
    calls: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    unpriced: 0,
    costs: { reported: null, "channel-estimate": null, "api-equivalent": null },
  },
  byRole: [],
  trend: [],
};

const chatResponse: UsageOverviewResponse = {
  ...overview,
  since,
  until,
  incompleteSources: 0,
  sourcesPending: false,
};

beforeEach(() => {
  clearUsageOverviewCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("renders Memory KPIs, role-stacked chart, spotlight toggle, priced/unpriced rows, and empty skeleton", () => {
  const { rerender } = render(
    <UsageMemoryView data={memoryPriced} since={since} until={until} granularity="day" />,
  );

  expect(screen.getByText("5 calls")).toBeTruthy();
  // Weighted cache read excludes embedding roles (6,000 / 7,000 = 85.71%, not 6,000 / 8,000 = 75%).
  expect(screen.getByText("Weighted cache read")).toBeTruthy();
  expect(screen.getByText("85.71%")).toBeTruthy();
  expect(screen.getByText("6K / 7K LLM prompt tokens")).toBeTruthy();
  // Cost by basis always renders explicit basis row even when only one basis is priced.
  expect(screen.getByText("Cost by basis")).toBeTruthy();
  expect(document.querySelector(".usage-cost-rows")?.textContent).toContain("Channel");
  expect(document.querySelector(".usage-cost-rows")?.textContent).toContain("$0.425");
  expect(screen.getByText("4 / 5 priced")).toBeTruthy();

  // Chart renders 3 UTC day buckets, unified UTC tooltip dates, and LLM Cache share.
  const chart = screen.getByRole("img", { name: "Memory tokens by role per UTC day" });
  expect(chart.querySelector("desc")?.textContent).toContain("3 UTC day buckets");
  const firstHit = chart.querySelectorAll(".usage-bucket-hit")[0];
  fireEvent.mouseEnter(firstHit);
  const tip = document.querySelector(".usage-chart-tip");
  expect(tip?.textContent).toContain("1 Jun (UTC)");
  expect(tip?.textContent).toContain("Cache share");
  expect(tip?.textContent).toContain("88.89%");
  fireEvent.mouseLeave(firstHit);
  expect(document.querySelector(".usage-chart-tip")).toBeNull();
  // Keyboard focus exposes the same bucket detail without a pointer.
  fireEvent.focus(firstHit);
  expect(firstHit.getAttribute("aria-label")).toContain("Extract: 5,000");
  expect(document.querySelector(".usage-chart-tip")?.textContent).toContain("1 Jun (UTC)");
  fireEvent.blur(firstHit);
  expect(document.querySelector(".usage-chart-tip")).toBeNull();

  const legend = within(screen.getByRole("list", { name: "Memory roles by UTC day legend" }));
  const extractBtn = legend.getByRole("button", { name: "Extract" });
  fireEvent.click(extractBtn);
  expect(extractBtn.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByTitle("Clear role filter")).toBeTruthy();

  // Role & model breakdown identifies the model and channel with no cache share for embeddings.
  const rows = within(screen.getByLabelText("Memory usage by role and model")).getAllByRole(
    "button",
  );
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("Extract");
  expect(rows[0].textContent).toContain("deepseek-chat");
  expect(rows[0].textContent).toContain("api.deepseek.com");
  expect(rows[0].querySelector(".col-cache")?.textContent).toBe("85.7%");
  expect(rows[0].textContent).toContain("8K");
  expect(rows[0].textContent).toContain("$0.425");
  expect(rows[1].textContent).toContain("Embed index");
  expect(rows[1].querySelector(".col-cache")?.textContent).toBe("—");
  expect(rows[1].textContent).toContain("unpriced");

  // An embedding-only, all-unpriced window has no LLM calls or cache share.
  const embedOnly: MemoryUsageOverviewResponse = {
    ...memoryPriced,
    totals: {
      calls: 1,
      input: 1_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      unpriced: 1,
      costs: { reported: null, "channel-estimate": null, "api-equivalent": null },
    },
    byRole: [memoryPriced.byRole[1]],
    trend: [
      {
        day: "2026-06-01",
        input: 1_000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        roles: [{ role: "embed_index", tokens: 1_000 }],
      },
    ],
  };
  rerender(<UsageMemoryView data={embedOnly} since={since} until={until} granularity="day" />);
  expect(screen.getByText("1 call")).toBeTruthy();
  expect(screen.getByText("No LLM calls")).toBeTruthy();
  expect(screen.getByText("No priced records in this window")).toBeTruthy();
  expect(screen.getByText("0 / 1 priced")).toBeTruthy();
  const embedHit = screen
    .getByRole("img", { name: "Memory tokens by role per UTC day" })
    .querySelectorAll(".usage-bucket-hit")[0];
  fireEvent.mouseEnter(embedHit);
  const embedTip = document.querySelector(".usage-chart-tip");
  expect(embedTip?.textContent).toContain("1 Jun (UTC)");
  expect(embedTip?.textContent).not.toContain("Cache share");
  fireEvent.mouseLeave(embedHit);

  // Empty state keeps full KPI + chart + breakdown skeleton matching Chat's calm zero-state.
  rerender(<UsageMemoryView data={memoryEmpty} since={since} until={until} granularity="day" />);
  expect(screen.getByText("0 calls")).toBeTruthy();
  expect(screen.getByText("Weighted cache read")).toBeTruthy();
  expect(screen.getByText("No LLM calls")).toBeTruthy();
  expect(screen.getByText("No priced records in this window")).toBeTruthy();
  expect(screen.getByRole("img", { name: "Memory tokens by role per UTC day" })).toBeTruthy();
  expect(screen.getByText("No dated tokens returned")).toBeTruthy();
  expect(screen.getByText("No role totals returned")).toBeTruthy();
});

it("switches between Chat and Memory tabs, hides Vendor on Memory, surfaces source statuses, and caches each tab independently", async () => {
  const memoryWithStatus: MemoryUsageOverviewResponse = {
    ...memoryPriced,
    sourcesPending: true,
    incompleteSources: 1,
  };
  const fetchMock = vi.fn().mockImplementation((input: string) => {
    const payload = input.startsWith("api/usage/memory") ? memoryWithStatus : chatResponse;
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<UsageDashboard onClose={() => {}} />);

  await waitFor(() =>
    expect(screen.getByRole("heading", { name: "Token usage over time" })).toBeTruthy(),
  );
  expect(screen.getByRole("group", { name: "Vendor" })).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringMatching(/^api\/usage\/overview\?/),
    expect.anything(),
  );

  // Switch to Memory tab: hides Vendor, fetches api/usage/memory.
  const tabGroup = within(screen.getByRole("group", { name: "Usage view" }));
  fireEvent.click(tabGroup.getByRole("button", { name: "Memory" }));

  expect(screen.queryByRole("group", { name: "Vendor" })).toBeNull();
  await waitFor(() =>
    expect(screen.getByRole("heading", { name: "Memory tokens over time" })).toBeTruthy(),
  );
  expect(screen.getByText("Scan pending")).toBeTruthy();
  expect(screen.getByText("1 partial source")).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledWith(
    "api/usage/memory?range=30d&granularity=day",
    expect.anything(),
  );

  // Clicking Refresh on Memory tab fetches api/usage/memory with refresh=1.
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() =>
    expect(fetchMock).toHaveBeenCalledWith(
      "api/usage/memory?range=30d&granularity=day&refresh=1",
      expect.anything(),
    ),
  );

  // Switching back to Chat shows cached Chat content immediately even before background fetch finishes.
  const pendingResolvers: Array<(res: Response) => void> = [];
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        pendingResolvers.push(resolve);
      }),
  );
  fireEvent.click(tabGroup.getByRole("button", { name: "Chat" }));
  expect(screen.getByRole("heading", { name: "Token usage over time" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "Vendor" })).toBeTruthy();

  pendingResolvers[0]?.(
    new Response(JSON.stringify(chatResponse), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  await waitFor(() => expect(screen.queryByText("Updating usage…")).toBeNull());
});
