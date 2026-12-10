import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { QuotaState } from "../../../shared/quota";
import type {
  SessionContextItemBody,
  SessionContextResponse,
} from "../../../shared/session-context";
import { initFrame } from "../fakeSocket";
import {
  cleanupSocketApp,
  expectInViewport,
  expectNoHorizontalOverflow,
  mountSocketApp,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { deferred } from "../helpers/deferred";
import { workspace } from "../helpers/fixtures";
import { overview, overviewResponse, recordsUntil, usageUrl } from "../usageFixtures";
import "../../src/styles.css";

const viewports = [
  { width: 1280, height: 800, theme: "light", mobile: false },
  { width: 390, height: 760, theme: "dark", mobile: true },
];
const session = workspace("local:usage", { name: "Usage workspace" });
const notFound = () => new Response(null, { status: 404 });
const unavailable = () => new Response(null, { status: 503 });

function boot(request: typeof fetch = () => Promise.resolve(notFound()), quota?: QuotaState) {
  vi.stubGlobal("fetch", request);
  return mountSocketApp(
    undefined,
    initFrame([session, workspace("ws-123456789", { name: "Design workspace" })], { quota }),
  ).view.container;
}

async function openMobileSidebar(mobile: boolean) {
  if (mobile) await page.getByRole("button", { name: /^Open workspace menu/ }).click();
}

async function tabTo(element: HTMLElement) {
  for (let count = 0; count < 20 && document.activeElement !== element; count++) {
    await userEvent.keyboard("{Tab}");
  }
  expect(document.activeElement).toBe(element);
  expect(element.matches(":focus-visible")).toBe(true);
}

afterEach(cleanupSocketApp);

it.each(viewports)(
  "Usage opens as a BoardPage sheet with switching, spotlight, failure retention and session jump at $width",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
    const failure = deferred<Response>();
    const retry = deferred<Response>();
    let refreshes = 0;
    const day = 86_400_000;
    const spans: Record<string, number> = {
      "24h": day,
      "7d": 7 * day,
      "30d": 30 * day,
      "90d": 90 * day,
    };
    const trend = [
      {
        ...overview.trend[0],
        models: [
          { model: "example-model", tokens: 3 },
          { model: null, tokens: 3 },
        ],
      },
      {
        ...overview.trend[1],
        models: [
          { model: "example-model", tokens: 100 },
          { model: null, tokens: 4 },
        ],
      },
    ];
    const windowed = (range: string) =>
      overviewResponse({
        since: recordsUntil - (spans[range] ?? spans["30d"]),
        until: recordsUntil,
        trend,
      });
    const request = vi.fn<typeof fetch>(async (url) => {
      const { pathname, searchParams } = usageUrl(url);
      if (pathname !== "/api/usage/overview") return notFound();
      if (searchParams.has("refresh")) {
        refreshes += 1;
        return refreshes === 1 ? failure.promise : retry.promise;
      }
      return windowed(searchParams.get("range") ?? "30d");
    });
    boot(request);
    await openMobileSidebar(mobile);
    const opener = page.getByRole("button", { name: "Usage", exact: true });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await expect.element(dialog.getByRole("img", { name: "Token types by UTC day" })).toBeVisible();
    const frame = dialog.element() as HTMLElement;
    expect(frame.classList.contains("usage-page")).toBe(true);
    await expect.element(dialog.getByText("92.31%", { exact: true })).toBeVisible();
    const hero = frame.querySelector<HTMLElement>(".usage-kpi-val")!;
    expect(getComputedStyle(hero).fontVariantNumeric).toContain("tabular-nums");

    const range = dialog.getByRole("group", { name: "Range" });
    await expect
      .element(range.getByRole("button", { name: "30d" }))
      .toHaveAttribute("aria-pressed", "true");
    const channelGroup = dialog.getByRole("group", { name: "Channel" });
    await channelGroup.getByRole("button", { name: "Codex" }).click();
    await expect.element(dialog.getByText("UTC day · Codex")).toBeVisible();
    let last = usageUrl(request.mock.lastCall![0]).searchParams;
    expect(last.get("channel")).toBe("openai-codex");
    expect(last.get("range")).toBe("30d");

    await range.getByRole("button", { name: "7d" }).click();
    const hourChart = dialog.getByRole("img", { name: "Token types by UTC hour" });
    await expect.element(hourChart).toBeVisible();
    await expect
      .element(dialog.getByText(mobile ? "UTC 6h · hourly · Codex" : "UTC 4h · hourly · Codex"))
      .toBeVisible();
    expect(hourChart.element().querySelectorAll("g.usage-col")).toHaveLength(mobile ? 28 : 42);
    last = usageUrl(request.mock.lastCall![0]).searchParams;
    expect(last.get("range")).toBe("7d");
    expect(last.get("granularity")).toBe("hour");

    await range.getByRole("button", { name: "30d" }).click();
    await expect.element(dialog.getByRole("img", { name: "Token types by UTC day" })).toBeVisible();

    const requestsBeforeSpotlight = request.mock.calls.length;
    await dialog.getByRole("button", { name: /^example-model/ }).click();
    await expect
      .element(dialog.getByRole("img", { name: "Top model families by UTC day" }))
      .toBeVisible();
    await expect
      .poll(() => dialog.element().querySelectorAll(".usage-spot-trap").length)
      .toBeGreaterThan(0);
    expect(request).toHaveBeenCalledTimes(requestsBeforeSpotlight);

    const modelsChart = dialog.getByRole("img", { name: "Top model families by UTC day" });
    const refreshButton = dialog.getByRole("button", { name: "Refresh", exact: true });
    await refreshButton.click();
    await expect.element(dialog.getByText("Updating usage…")).toBeVisible();
    await expect.element(modelsChart).toBeVisible();
    failure.resolve(unavailable());
    await expect.element(dialog.getByText("Update failed; showing previous results")).toBeVisible();
    await expect.element(modelsChart).toBeVisible();
    await refreshButton.click();
    await expect.element(dialog.getByText("Updating usage…")).toBeVisible();
    retry.resolve(windowed("30d"));
    const status = dialog.getByRole("status");
    await expect.element(status).toBeEmptyDOMElement();
    await expect.element(modelsChart).toBeVisible();
    expectNoHorizontalOverflow(1, frame, frame.querySelector(".usage-scroll")!);
    expectInViewport(frame, 1);

    await expect.element(dialog.getByRole("button", { name: /Deleted workspace/ })).toBeDisabled();
    await dialog.getByRole("button", { name: /^Design workspace/ }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(document.querySelector(".sidebar")?.classList.contains("sidebar-open")).toBe(false);

    await openMobileSidebar(mobile);
    await opener.click();
    await expect.element(dialog.getByRole("img", { name: /by UTC day/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(opener).toHaveFocus();
  },
);

it("keeps all six mobile channels reachable in the scrolling selector at 390px", async () => {
  await themedViewport(390, 760, "dark");
  const channels = [
    "openai-codex",
    "antigravity-acp",
    "kimi-coding",
    "channel-four",
    "channel-five",
    "a-very-long-custom-channel-id",
  ];
  const request = vi.fn<typeof fetch>(() =>
    Promise.resolve(overviewResponse({ availableChannels: channels })),
  );
  boot(request);
  await openMobileSidebar(true);
  await page.getByRole("button", { name: "Usage", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Usage" });
  await expect.element(dialog.getByRole("img", { name: "Token types by UTC day" })).toBeVisible();
  const frame = dialog.element() as HTMLElement;
  const selector = frame.querySelector<HTMLElement>(".usage-channel")!;
  expect(selector.scrollWidth).toBeGreaterThan(selector.clientWidth);
  const final = dialog
    .getByRole("group", { name: "Channel" })
    .getByRole("button", { name: "a-very-long-custom-channel-id" });
  selector.scrollLeft = selector.scrollWidth;
  await expect.element(final).toBeVisible();
  await final.click();
  await expect
    .poll(() => usageUrl(request.mock.lastCall![0]).searchParams.get("channel"))
    .toBe("a-very-long-custom-channel-id");
  expectNoHorizontalOverflow(1, frame, frame.querySelector(".usage-scroll")!);
});

it.each([...viewports, { ...viewports[1], theme: "light" }])(
  "Session context opens docked on desktop, maximizes on demand, loads older steps, and previews raw items at $width ($theme)",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
    const step2: SessionContextResponse["timeline"]["steps"][number] = {
      step: 2,
      turn: 2,
      entryId: "e2",
      timestamp: Date.UTC(2026, 4, 22, 10, 5),
      model: "openai-codex/gpt-6.2-sol",
      promptTokens: 48_000,
      inputTokens: 4_000,
      cacheReadTokens: 44_000,
      cacheWriteTokens: 0,
      outputTokens: 600,
      deltaTokens: 12_000,
      durationMs: 4_200,
      ttftMs: 600,
      decodeMs: 2_400,
      toolMs: 1_200,
      event: null,
      categories: [
        { id: "system", tokens: 12_000 },
        { id: "tool", tokens: 30_000 },
      ],
      unestimatedTokens: 6_000,
      userSummary: "Check bundle size",
      toolName: "read_file",
      toolSummary: "webview/vite.budget.ts",
      replySummary: "Initial JS is under budget.",
    };
    const step1 = {
      ...step2,
      step: 1,
      turn: 1,
      entryId: "e1",
      promptTokens: 36_000,
      deltaTokens: null,
    };
    const basePayload = (withOlder: boolean): SessionContextResponse => ({
      workspaceId: session.id,
      workspaceName: session.name,
      agents: [
        {
          id: "agent-1",
          name: "Coder",
          avatar: "🤖",
          color: "#4285f4",
          model: "openai-codex/gpt-6.2-sol",
          isDefault: true,
          backend: "pi",
        },
      ],
      selectedAgentId: "agent-1",
      clearCount: 0,
      selectedEpochId: "current",
      epochs: [
        {
          id: "current",
          current: true,
          backend: "pi",
          model: "openai-codex/gpt-6.2-sol",
          clearedAt: null,
          lastPromptTokens: 48_000,
        },
      ],
      retiredSessionsLimit: 15,
      status: "ok",
      sourceKind: "pi",
      partial: false,
      model: "openai-codex/gpt-6.2-sol",
      channel: "openai-codex",
      contextWindow: 400_000,
      summary: {
        totalSteps: 2,
        totalTurns: 2,
        cumulativeInput: 8_000,
        cumulativeCacheRead: 76_000,
        cumulativeCacheWrite: 0,
        cumulativeOutput: 1_200,
        cumulativeTotal: 85_200,
        cacheHitRate: 76_000 / 84_000,
        livePromptTokens: 48_000,
        peakPromptTokens: 48_000,
        compactionCount: 0,
        contextEditCount: 0,
        modelSwitchCount: 0,
        hasRecordedSystem: true,
      },
      timing: {
        available: true,
        mode: "3-part",
        totalActiveMs: 8_400,
        ttftMs: 1_200,
        ttftCalls: 2,
        decodeMs: 4_800,
        decodeCalls: 2,
        toolMs: 2_400,
        toolRuns: 2,
        compactionMs: null,
        compactionRuns: 0,
        tps: 250,
        tpsBasis: "output / decode",
      },
      timeline: withOlder
        ? {
            totalSteps: 2,
            loadedRange: { firstStep: 2, lastStep: 2 },
            hasOlder: true,
            olderCount: 1,
            nextBeforeStep: 2,
            steps: [step2],
          }
        : {
            totalSteps: 2,
            loadedRange: { firstStep: 1, lastStep: 1 },
            hasOlder: false,
            olderCount: 0,
            nextBeforeStep: null,
            steps: [step1],
          },
      browser: withOlder
        ? {
            step: 2,
            isLive: true,
            measuredPromptTokens: 48_000,
            estimatedTotalTokens: 42_000,
            unestimatedTokens: 6_000,
            categories: [
              {
                id: "tool",
                name: "Tool Results",
                estimatedTokens: 30_000,
                recorded: true,
                items: [
                  {
                    id: "entry:t2",
                    category: "tool",
                    step: 2,
                    tag: "read",
                    label: "webview/vite.budget.ts",
                    timestamp: Date.UTC(2026, 4, 22, 10, 5),
                    estimatedTokens: 30_000,
                    ok: true,
                    durationMs: 120,
                    lineCount: 2,
                    preview: "export const LIMIT = 900000;",
                    previewKind: "code",
                    language: "ts",
                    hasMoreBody: true,
                  },
                ],
              },
            ],
          }
        : null,
    });
    const rawBody: SessionContextItemBody = {
      itemId: "entry:t2",
      title: "webview/vite.budget.ts",
      step: 2,
      category: "tool",
      estimatedTokens: 30_000,
      lineCount: 2,
      truncated: false,
      source: "pi-session",
      previewKind: "code",
      language: "ts",
      content: "export const LIMIT = 900000;\nexport const OK = true;",
    };
    const older = deferred<Response>();
    let requestedOlder = false;
    const contextPath = `/api/workspaces/${encodeURIComponent(session.id)}/context`;
    const itemPath = `${contextPath}/item`;
    boot(async (url) => {
      const { pathname, searchParams } = usageUrl(url);
      if (pathname === itemPath) return Response.json(rawBody);
      if (pathname !== contextPath) return notFound();
      if (!searchParams.get("beforeStep")) return Response.json(basePayload(true));
      if (!requestedOlder) {
        requestedOlder = true;
        return older.promise;
      }
      return Response.json(basePayload(false));
    });

    const rail = page.elementLocator(
      document.querySelector(mobile ? ".header-rail" : ".side-rail")!,
    );
    const opener = rail.getByRole("button", { name: "Session context" });
    expectInViewport(opener.element(), 1);
    await opener.click();
    const panel = page.getByRole("complementary", { name: "Session context" });
    expectInViewport(panel.element(), 1);
    if (!mobile) {
      expect(panel.element().classList.contains("maximized")).toBe(false);
      await expect
        .element(panel.getByTitle("Maximise over the chat"))
        .toHaveAttribute("aria-pressed", "false");
    }
    await expect.element(panel.getByText("Session Tokens", { exact: true })).toBeVisible();
    await expect.element(panel.getByText("TPS 250 tok/s", { exact: true })).toBeVisible();
    expectNoHorizontalOverflow(1, panel.element().querySelector(".side-panel-body")!);

    if (!mobile) {
      await panel.getByTitle("Maximise over the chat").click();
      expect(panel.element().classList.contains("maximized")).toBe(true);
      await expect
        .element(panel.getByTitle("Back beside the chat"))
        .toHaveAttribute("aria-pressed", "true");
      await panel.getByTitle("Back beside the chat").click();
      expect(panel.element().classList.contains("maximized")).toBe(false);
    }

    const loadOlder = panel.getByRole("button", { name: "← Load older (1)" });
    await loadOlder.click();
    older.resolve(Response.json(basePayload(false)));
    await expect.element(loadOlder).not.toBeInTheDocument();

    await panel.getByRole("button", { name: /webview\/vite\.budget\.ts/ }).click();
    await panel.getByRole("button", { name: "Open raw viewer ↗" }).click();
    await expect.element(panel.getByText("export const OK = true;")).toBeVisible();
    await panel.getByRole("button", { name: "← Back to browser" }).click();
    await expect.element(panel.getByText("Context Browser", { exact: true })).toBeVisible();

    await panel.getByRole("button", { name: "Close Session context" }).click();
    await expect.element(panel).not.toBeInTheDocument();
  },
);

it.each(viewports)(
  "Quota exposes window details and the ACP setup boundary inline at $width",
  async ({ width, height, theme, mobile }) => {
    await themedViewport(width, height, theme);
    const now = Date.now();
    const quota: QuotaState = {
      refreshing: false,
      acpPrepareStep: "yaat-service prepare-acp",
      rows: [
        {
          provider: "openai-codex",
          name: "Codex",
          availability: "available",
          observedAt: now - 15_000,
          windows: [{ label: "5h", usedPct: 40, resetsAt: now + 2 * 3_600_000 }],
        },
        {
          provider: "antigravity-acp",
          name: "",
          availability: "unavailable",
          reason: "waiting for ACP setup",
          observedAt: 0,
          windows: [],
        },
      ],
    };
    const app = boot(undefined, quota);
    await openMobileSidebar(mobile);
    const panel = page.getByRole("region", { name: "Quota used" });
    const codex = panel.getByRole("button", { name: /^Codex/ });
    await expect.element(codex).toHaveAttribute("aria-expanded", "false");
    await codex.click();
    await expect.element(codex).toHaveAttribute("aria-expanded", "true");
    const windowDetail = panel.getByText("40% used", { exact: true });
    await expect.element(windowDetail).toBeVisible();
    await expect.element(panel.getByText(/Resets /)).toBeVisible();
    await expect.element(codex).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect.element(codex).toHaveAttribute("aria-expanded", "false");
    // The grid track stays mounted to animate closed; inert and clipping make
    // its details inaccessible and invisible immediately.
    const closedDetails = document.getElementById(codex.element().getAttribute("aria-controls")!)!;
    await expect.poll(() => closedDetails.getBoundingClientRect().height).toBe(0);
    expect(getComputedStyle(closedDetails).opacity).toBe("0");
    expect(closedDetails.getAttribute("aria-hidden")).toBe("true");
    expect(closedDetails.hasAttribute("inert")).toBe(true);

    const acp = panel.getByRole("button", { name: /waiting for setup/ });
    await tabTo(acp.element() as HTMLElement);
    await userEvent.keyboard("{Enter}");
    await expect.element(acp).toHaveAttribute("aria-expanded", "true");
    const setup = panel.getByText(quota.acpPrepareStep!, { exact: true });
    await expect.element(setup).toBeVisible();
    await expect.element(panel.getByText(/Waiting for explicit ACP setup/)).toBeVisible();
    await expect.element(acp).toHaveFocus();
    const sidebar = app.querySelector<HTMLElement>(".sidebar")!;
    const box = setup.element().getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(sidebar.getBoundingClientRect().left);
    expect(box.right).toBeLessThanOrEqual(sidebar.getBoundingClientRect().right + 1);
    expect(box.top).toBeGreaterThanOrEqual(acp.element().getBoundingClientRect().bottom);
    expectInViewport(panel.element(), 1);
    expectNoHorizontalOverflow(1, sidebar, panel.element());
    if (mobile) expect(acp.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
  },
);

function rectsOverlap(a: DOMRect, b: DOMRect): boolean {
  return (
    a.left < b.right - 0.5 &&
    a.right > b.left + 0.5 &&
    a.top < b.bottom - 0.5 &&
    a.bottom > b.top + 0.5
  );
}

it("Usage hugs content on tall desktop (2285x1165) with aligned 5-column rankings, crisp SVG circles, and clean KPIs", async () => {
  await themedViewport(2285, 1165, "light");
  const request = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      overviewResponse({
        input: 168_871_441,
        cacheRead: 3_266_510_681,
        cacheWrite: 0,
        output: 24_690_903,
        count: 24_252,
        unpriced: 112,
        costs: { reported: 0, "channel-estimate": 677.59, "api-equivalent": 234.59 },
      }),
    ),
  );
  boot(request);
  await page.getByRole("button", { name: "Usage", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Usage" });
  await expect
    .element(dialog.getByRole("heading", { name: "Token usage over time" }))
    .toBeVisible();

  const frame = dialog.element() as HTMLElement;
  const head = frame.querySelector<HTMLElement>(".usage-head")!;
  const overviewEl = frame.querySelector<HTMLElement>(".usage-overview")!;
  const frameRect = frame.getBoundingClientRect();
  const contentHeight =
    head.getBoundingClientRect().height + overviewEl.getBoundingClientRect().height;
  // Measure element boxes: sheet hugs content instead of forcing a 90vh slab with ~350px bottom void.
  expect(frameRect.height).toBeLessThan(1165 * 0.85);
  expect(frameRect.height - contentHeight).toBeLessThanOrEqual(24);

  // KPI cleanup: $0 Reported omitted, compact cache-read subtitle with exact title tooltip.
  await expect.element(dialog.getByText("Reported")).not.toBeInTheDocument();
  await expect.element(dialog.getByText("Channel")).toBeVisible();
  await expect.element(dialog.getByText("API-equiv")).toBeVisible();
  const cacheSub = dialog.getByText("3.3B / 3.4B prompt tokens");
  await expect.element(cacheSub).toBeVisible();
  expect(cacheSub.element().getAttribute("title")).toBe(
    "3,266,510,681 / 3,435,382,122 prompt tokens",
  );

  // 5-column ranking alignment: rightmost token cell aligns with pane & Unattributed footer.
  const sessionPane = frame.querySelectorAll<HTMLElement>(".usage-rank-pane")[1];
  const row = sessionPane.querySelector<HTMLElement>(".usage-rank-row")!;
  expect(row.children).toHaveLength(5);
  const tokRect = row.querySelector<HTMLElement>(".usage-rank-tok")!.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  expect(rowRect.right - tokRect.right).toBeLessThanOrEqual(16);
  const footVal = sessionPane.querySelector<HTMLElement>(".usage-rank-foot strong")!;
  expect(Math.abs(footVal.getBoundingClientRect().right - tokRect.right)).toBeLessThanOrEqual(2);

  // Undistorted pixel-space SVG with crisp circular node markers.
  const svg = frame.querySelector<SVGSVGElement>(".usage-plot svg")!;
  expect(svg.getAttribute("preserveAspectRatio")).toBeNull();
  const circle = svg.querySelector<SVGCircleElement>(".usage-share-point")!;
  const cr = circle.getBoundingClientRect();
  expect(Math.abs(cr.width - cr.height)).toBeLessThanOrEqual(0.5);
  expectNoHorizontalOverflow(1, frame, frame.querySelector(".usage-scroll")!);
});

it("Session Context fits 371px docked timing cleanly without overlap and expands timeline when maximized at 2285x1165", async () => {
  await themedViewport(2285, 1165, "light");
  localStorage.setItem("filesPanelWidth", "371");
  try {
    const contextPath = `/api/workspaces/${encodeURIComponent(session.id)}/context`;
    const step: SessionContextResponse["timeline"]["steps"][number] = {
      step: 1,
      turn: 1,
      entryId: "e1",
      timestamp: Date.UTC(2026, 4, 22, 10, 5),
      model: "antigravity-acp/gemini-4-neon",
      promptTokens: 190_600,
      inputTokens: 12_000,
      cacheReadTokens: 178_600,
      cacheWriteTokens: 0,
      outputTokens: 2_400,
      deltaTokens: 12_000,
      durationMs: 14_000,
      ttftMs: 1_200,
      decodeMs: 9_800,
      toolMs: 3_000,
      event: null,
      categories: [
        { id: "system", tokens: 30_000 },
        { id: "tool", tokens: 120_000 },
      ],
      unestimatedTokens: 40_600,
      userSummary: "Check layout",
      toolName: "read_file",
      toolSummary: "SessionContext.css",
      replySummary: "Verified.",
    };
    const payload: SessionContextResponse = {
      workspaceId: session.id,
      workspaceName: session.name,
      agents: [
        {
          id: "agent-1",
          name: "Lead",
          avatar: "🤖",
          color: "#4285f4",
          model: "antigravity-acp/gemini-4-neon",
          isDefault: true,
          backend: "pi",
        },
      ],
      selectedAgentId: "agent-1",
      clearCount: 2,
      selectedEpochId: "current",
      epochs: [
        {
          id: "current",
          current: true,
          backend: "pi",
          model: "antigravity-acp/gemini-4-neon",
          clearedAt: null,
          lastPromptTokens: 190_600,
        },
        {
          id: "epoch-before-clear",
          current: false,
          backend: "pi",
          model: "antigravity-acp/gemini-4-neon",
          clearedAt: Date.UTC(2026, 4, 21, 9, 45),
          lastPromptTokens: 175_000,
        },
      ],
      retiredSessionsLimit: 15,
      status: "ok",
      sourceKind: "pi",
      partial: false,
      model: "antigravity-acp/gemini-4-neon",
      channel: "antigravity-acp",
      contextWindow: 450_000,
      summary: {
        totalSteps: 39,
        totalTurns: 9,
        cumulativeInput: 220_700,
        cumulativeCacheRead: 6_300_000,
        cumulativeCacheWrite: 0,
        cumulativeOutput: 51_700,
        cumulativeTotal: 6_572_400,
        cacheHitRate: 0.966,
        livePromptTokens: 190_600,
        peakPromptTokens: 190_600,
        compactionCount: 0,
        contextEditCount: 0,
        modelSwitchCount: 0,
        hasRecordedSystem: true,
      },
      timing: {
        available: true,
        mode: "3-part",
        totalActiveMs: 629_000, // 10m 29s
        ttftMs: 42_000,
        ttftCalls: 39,
        decodeMs: 345_000, // 5m 45s
        decodeCalls: 39,
        toolMs: 182_000, // 3m 2s
        toolRuns: 83,
        compactionMs: 60_000, // 1m 0s
        compactionRuns: 2,
        tps: 81,
        tpsBasis: "output / model",
      },
      timeline: {
        totalSteps: 1,
        loadedRange: { firstStep: 1, lastStep: 1 },
        hasOlder: false,
        olderCount: 0,
        nextBeforeStep: null,
        steps: [step],
      },
      browser: {
        step: 1,
        isLive: true,
        measuredPromptTokens: 190_600,
        estimatedTotalTokens: 150_000,
        unestimatedTokens: 40_600,
        categories: [
          {
            id: "tool",
            name: "Tool Results",
            estimatedTokens: 120_000,
            recorded: true,
            items: [],
          },
        ],
      },
    };
    boot((url) => {
      const { pathname } = usageUrl(url);
      return Promise.resolve(pathname === contextPath ? Response.json(payload) : notFound());
    });

    const opener = page
      .elementLocator(document.querySelector(".side-rail")!)
      .getByRole("button", { name: "Session context" });
    await opener.click();
    const panel = page.getByRole("complementary", { name: "Session context" });
    await expect.element(panel.getByText("10m 29s")).toBeVisible();

    // Opens docked by default at the saved 371px width.
    const panelEl = panel.element() as HTMLElement;
    expect(panelEl.classList.contains("maximized")).toBe(false);
    expect(panelEl.getBoundingClientRect().width).toBeCloseTo(371, 0);
    await expect.element(panel.getByRole("combobox", { name: "Context epoch" })).toBeVisible();
    await expect.element(panel.getByText("Cleared 2×", { exact: true })).toBeVisible();
    // Measure element boxes in Timing Stats: zero overlap or overflow at 371px.
    const timingPane = panelEl.querySelector<HTMLElement>('section[aria-label="Timing stats"]')!;
    const paneRect = timingPane.getBoundingClientRect();
    const donutRect = timingPane
      .querySelector<HTMLElement>(".ctx-donut-box")!
      .getBoundingClientRect();
    const rows = [...timingPane.querySelectorAll<HTMLElement>(".ctx-tg-row")];
    expect(rows).toHaveLength(4);
    const compactionRow = rows.find((row) =>
      row.querySelector(".ctx-tg-name")?.textContent?.includes("Compaction"),
    )!;
    expect(compactionRow.querySelector(".ctx-tg-sub")?.textContent).toBe("1m 0s · 2 runs");
    expect(compactionRow.querySelector(".ctx-tg-pct")?.textContent).toBe("9.5%");
    expect(timingPane.querySelectorAll("circle[data-bucket]")).toHaveLength(4);
    expect(
      timingPane.querySelector('circle[data-bucket="Compaction"]')?.getAttribute("stroke"),
    ).toBe("var(--timing-compaction)");
    for (const row of rows) {
      const nameRect = row.querySelector<HTMLElement>(".ctx-tg-name")!.getBoundingClientRect();
      const subRect = row.querySelector<HTMLElement>(".ctx-tg-sub")!.getBoundingClientRect();
      const pctRect = row.querySelector<HTMLElement>(".ctx-tg-pct")!.getBoundingClientRect();
      expect(rectsOverlap(nameRect, pctRect)).toBe(false);
      expect(rectsOverlap(subRect, pctRect)).toBe(false);
      expect(rectsOverlap(nameRect, subRect)).toBe(false);
      expect(rectsOverlap(donutRect, nameRect)).toBe(false);
      expect(rectsOverlap(donutRect, subRect)).toBe(false);
      expect(subRect.right).toBeLessThanOrEqual(paneRect.right + 1);
      expect(pctRect.right).toBeLessThanOrEqual(paneRect.right + 1);
    }
    // Donut center duration text fits cleanly inside the inner ring hole (diameter ~67.5px).
    const durText = timingPane.querySelector<SVGTextElement>(".ctx-donut-box svg text")!;
    expect(durText.getBoundingClientRect().width).toBeLessThanOrEqual(61);
    expectNoHorizontalOverflow(1, panelEl.querySelector(".side-panel-body")!, timingPane);

    // Maximize at 2285x1165: Context Timeline fills the exact vertical space after header, legend,
    // and pane padding (both Duration on and off), and Timing Stats switches cleanly to single-row tracks.
    await panel.getByTitle("Maximise over the chat").click();
    expect(panelEl.classList.contains("maximized")).toBe(true);
    const tlViewport = panelEl.querySelector<HTMLElement>(".ctx-tl-viewport")!;
    const tlPane = panelEl.querySelector<HTMLElement>(".ctx-timeline-pane")!;
    const tlLegend = tlPane.querySelector<HTMLElement>(".ctx-tl-legend")!;
    await expect.poll(() => tlViewport.getBoundingClientRect().height).toBeGreaterThanOrEqual(600);
    await expect
      .poll(() => tlPane.getBoundingClientRect().bottom - tlLegend.getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(24);
    const maxTimingRows = [...timingPane.querySelectorAll<HTMLElement>(".ctx-tg-row")];
    const maxNameRects = maxTimingRows.map((r) =>
      r.querySelector<HTMLElement>(".ctx-tg-name")!.getBoundingClientRect(),
    );
    for (let i = 0; i < maxTimingRows.length; i++) {
      const r = maxTimingRows[i];
      const nameR = maxNameRects[i];
      const subR = r.querySelector<HTMLElement>(".ctx-tg-sub")!.getBoundingClientRect();
      const pctR = r.querySelector<HTMLElement>(".ctx-tg-pct")!.getBoundingClientRect();
      expect(rectsOverlap(nameR, subR)).toBe(false);
      expect(rectsOverlap(subR, pctR)).toBe(false);
      expect(rectsOverlap(nameR, pctR)).toBe(false);
      expect(Math.abs(nameR.top - pctR.top)).toBeLessThanOrEqual(4);
      if (i > 0) expect(nameR.top).toBeGreaterThan(maxNameRects[i - 1].bottom - 1);
    }
    // Toggling Duration off keeps the maximized timeline filling down to the pane's bottom padding.
    await panel.getByRole("button", { name: "Duration" }).click();
    await expect
      .poll(() => tlPane.getBoundingClientRect().bottom - tlLegend.getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(24);
    await panel.getByRole("button", { name: "Duration" }).click();

    // Resizing from desktop maximized directly into phone layout settles at the compact phone height (228px)
    // without feeding the pane height back into itself.
    await themedViewport(390, 844, "light");
    await expect.poll(() => Math.round(tlViewport.getBoundingClientRect().height)).toBe(228);
  } finally {
    localStorage.removeItem("filesPanelWidth");
  }
});
