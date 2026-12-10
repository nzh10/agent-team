import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionContextResponse } from "../../shared/session-context";
import { App } from "../src/App";
import { SessionContext, type AgentRuntimeInfo } from "../src/panels/SessionContext";
import * as telemetry from "../src/ui/telemetry";
import { UsageDashboard, clearUsageOverviewCache } from "../src/usage/UsageDashboard";
import { FakeSocket, initFrame } from "./fakeSocket";
import { deferred } from "./helpers/deferred";
import { workspace } from "./helpers/fixtures";
import { overview, overviewResponse, usageUrl } from "./usageFixtures";
afterEach(() => {
  clearUsageOverviewCache();
  vi.unstubAllGlobals();
});
type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;
type DashProps = Parameters<typeof UsageDashboard>[0];
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const lastQuery = (request: FetchMock) =>
  Object.fromEntries(usageUrl(request.mock.lastCall![0]).searchParams);
const scrollBusy = (el: Element) => el.closest(".usage-scroll")?.getAttribute("aria-busy");
const okFetch = (fields: Record<string, unknown> = {}) =>
  vi.fn<typeof fetch>(() => Promise.resolve(overviewResponse(fields)));
const seqFetch = (...items: (Response | Promise<Response>)[]) => {
  let index = 0;
  return vi.fn<typeof fetch>(() => {
    const item = items[Math.min(index++, items.length - 1)];
    return item instanceof Promise ? item : Promise.resolve(item);
  });
};
const mountDash = (request: FetchMock, overrides: Partial<DashProps> = {}) => {
  vi.stubGlobal("fetch", request);
  const onSelectWorkspace = overrides.onSelectWorkspace ?? vi.fn();
  const props = { onClose: vi.fn(), onSelectWorkspace, ...overrides };
  return { ...render(<UsageDashboard {...props} />), onSelectWorkspace };
};
it("loads aggregates only after Usage opens, refetches with exact channel/granularity, selects constructor and ranked sessions, and disables deleted workspaces", async () => {
  using record = vi.spyOn(telemetry, "recordTelemetry");
  vi.stubGlobal("WebSocket", FakeSocket);
  const requestApp = okFetch({ incompleteSources: 2, sourcesPending: true });
  vi.stubGlobal("fetch", requestApp);
  const { unmount: unmountApp } = render(<App />);
  expect(requestApp).not.toHaveBeenCalled();
  button("Usage").focus();
  fireEvent.click(button("Usage"));
  expect(await screen.findByText("92.31%")).toBeTruthy();
  expect(screen.getByRole("dialog", { name: "Usage" })).toBeTruthy();
  expect(lastQuery(requestApp)).toEqual({ range: "30d", granularity: "day" });
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(button("Usage"));
  expect(record.mock.calls).toEqual([["usage.open", "open"]]);
  unmountApp();
  const request = okFetch();
  const { unmount } = mountDash(request);
  await screen.findByText("92.31%");
  expect(button("Antigravity")).toBeTruthy(); // compact channel labels
  const expectQuery = async (query: Record<string, string>) => {
    await waitFor(() => expect(lastQuery(request)).toEqual(query));
  };
  fireEvent.click(button("Codex"));
  await expectQuery({ range: "30d", granularity: "day", channel: "openai-codex" });
  fireEvent.click(button("7d"));
  await expectQuery({ range: "7d", granularity: "hour", channel: "openai-codex" });
  fireEvent.click(button("All"));
  await expectQuery({ range: "7d", granularity: "hour" });
  fireEvent.click(button("24h"));
  await expectQuery({ range: "24h", granularity: "hour" });
  unmount();
  clearUsageOverviewCache();
  const { workspaceName: _name, ...inlineRow } = overview.sessionRanking[0];
  const rows = [{ ...inlineRow, workspaceId: "ws-1" }, ...overview.sessionRanking];
  const request2 = okFetch({ availableChannels: ["constructor"], sessionRanking: rows });
  const workspaces = [
    { id: "ws-1", name: "Live Name" },
    { id: "ws-123456789", name: "Design workspace", archivedAt: 1 },
  ];
  const { onSelectWorkspace } = mountDash(request2, { workspaces });
  await screen.findByText("92.31%");
  fireEvent.click(button("constructor"));
  await waitFor(() => expect(lastQuery(request2).channel).toBe("constructor"));
  fireEvent.click(await screen.findByRole("button", { name: /Live Name/ }));
  expect(onSelectWorkspace).toHaveBeenCalledWith("ws-1");
  const deleted = screen.getAllByRole<HTMLButtonElement>("button", { name: /Deleted workspace/ });
  expect(deleted.every((b) => b.disabled)).toBe(true);
  fireEvent.click(deleted[0]);
  expect(onSelectWorkspace).toHaveBeenCalledTimes(1);
  fireEvent.click(await screen.findByRole("button", { name: /^Design workspace archived/ }));
  expect(onSelectWorkspace).toHaveBeenLastCalledWith("ws-123456789");
});
it("aborts stale requests, keeps previous data on failure, recovers via Refresh, and a failed first load is recoverable", async () => {
  const first = deferred<Response>();
  const request = seqFetch(first.promise, overviewResponse(), Response.json({}));
  const { unmount } = mountDash(request);
  expect(await screen.findByText("Loading usage…")).toBeTruthy();
  fireEvent.click(button("7d"));
  await waitFor(() => expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true));
  expect(await screen.findByText("92.31%")).toBeTruthy();
  fireEvent.click(button("Refresh"));
  expect(await screen.findByText("Update failed; showing previous results")).toBeTruthy();
  expect(scrollBusy(screen.getByText("92.31%"))).toBe("false");
  expect(lastQuery(request)).toEqual({ range: "7d", granularity: "hour", refresh: "1" });
  fireEvent.click(button("Refresh"));
  await waitFor(() =>
    expect(screen.queryByText("Update failed; showing previous results")).toBeNull(),
  );
  expect(screen.getByText("92.31%")).toBeTruthy();
  unmount();
  const pending = deferred<Response>();
  const fail = () => new Response(null, { status: 503 });
  const request2 = seqFetch(fail(), fail(), pending.promise);
  mountDash(request2);
  expect(await screen.findByText(/Could not load usage\. Use Refresh to try again\./)).toBeTruthy();
  expect(scrollBusy(screen.getByText(/Could not load usage/))).toBe("false");
  fireEvent.click(button("Refresh"));
  expect(await screen.findByText(/Could not load usage\. Use Refresh to try again\./)).toBeTruthy();
  fireEvent.click(button("Refresh"));
  expect(screen.getByText("Loading usage…")).toBeTruthy();
  expect(screen.queryByText(/Could not load usage/)).toBeNull();
  act(() => pending.resolve(overviewResponse()));
  expect(await screen.findByText("92.31%")).toBeTruthy();
  expect(lastQuery(request2).refresh).toBe("1");
});

it("renders cached overview immediately on reopen and range switch while refreshing in background", async () => {
  const day30 = overviewResponse({ input: 100, cacheRead: 900, cacheWrite: 0, output: 10 }); // 90%
  const day7 = overviewResponse({ input: 250, cacheRead: 750, cacheWrite: 0, output: 10 }); // 75%
  const back30 = deferred<Response>();
  const firstMount = seqFetch(day30, day7, back30.promise);
  const { unmount } = mountDash(firstMount);
  expect(await screen.findByText("90%")).toBeTruthy();
  fireEvent.click(button("7d"));
  expect(await screen.findByText("75%")).toBeTruthy();
  fireEvent.click(button("30d"));
  expect(screen.getByText("90%")).toBeTruthy();
  expect(screen.getByText("Updating usage…")).toBeTruthy();
  act(() =>
    back30.resolve(overviewResponse({ input: 200, cacheRead: 800, cacheWrite: 0, output: 10 })),
  );
  expect(await screen.findByText("80%")).toBeTruthy();
  await waitFor(() => expect(screen.queryByText("Updating usage…")).toBeNull());
  unmount();

  const reopenPending = deferred<Response>();
  const refreshPending = deferred<Response>();
  const secondMount = seqFetch(reopenPending.promise, refreshPending.promise);
  const { unmount: unmount2 } = mountDash(secondMount);
  expect(screen.getByText("80%")).toBeTruthy();
  expect(screen.queryByText("Loading usage…")).toBeNull();
  expect(screen.getByText("Updating usage…")).toBeTruthy();
  act(() => reopenPending.resolve(new Response(null, { status: 503 })));
  expect(await screen.findByText("Update failed; showing previous results")).toBeTruthy();
  expect(screen.getByText("80%")).toBeTruthy();

  fireEvent.click(button("Refresh"));
  expect(lastQuery(secondMount)).toEqual({ range: "30d", granularity: "day", refresh: "1" });
  expect(screen.getByText("Updating usage…")).toBeTruthy();
  act(() =>
    refreshPending.resolve(
      overviewResponse({ input: 350, cacheRead: 650, cacheWrite: 0, output: 10 }),
    ),
  );
  expect(await screen.findByText("65%")).toBeTruthy();
  unmount2();

  const thirdMount = seqFetch(deferred<Response>().promise);
  const { unmount: unmount3 } = mountDash(thirdMount);
  expect(screen.getByText("65%")).toBeTruthy();
  expect(screen.queryByText("Loading usage…")).toBeNull();
  unmount3();

  // Auth rejection (401/403) clears cached and displayed data instead of keeping stale figures.
  const authRejected = seqFetch(new Response(null, { status: 401 }));
  const { unmount: unmount4 } = mountDash(authRejected);
  expect(await screen.findByText(/Could not load usage\. Use Refresh to try again\./)).toBeTruthy();
  expect(screen.queryByText("65%")).toBeNull();
  unmount4();

  const afterAuth = seqFetch(deferred<Response>().promise);
  mountDash(afterAuth);
  expect(screen.getByText("Loading usage…")).toBeTruthy();
  expect(screen.queryByText("65%")).toBeNull();
});

it("keeps pre-snapshot names, disables deleted last workspace after snapshot, and routes live asides to their parent", async () => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  const rootWs = workspace("ws-only", { name: "Only Workspace" });
  const liveAside = workspace("aside-1", {
    name: "Quick Aside",
    aside: {
      parentWorkspaceId: rootWs.id,
      anchorMessageId: "m1",
      anchor: { messageId: "m1", author: "You", content: "hello" },
      advisors: {},
      turnCount: 1,
      latestPreview: "reply",
      advisoryReadOnly: true,
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });
  const baseRow = overview.sessionRanking[0];
  const request = okFetch({
    sessionRanking: [
      { ...baseRow, workspaceId: rootWs.id, workspaceName: rootWs.name },
      { ...baseRow, workspaceId: liveAside.id, workspaceName: liveAside.name, tokens: 1200 },
    ],
  });
  vi.stubGlobal("fetch", request);
  const { unmount } = render(<App />);
  const socket = FakeSocket.instances.at(-1)!;
  act(() => socket.open());
  // Open Usage BEFORE the initial snapshot arrives: rows must retain server names.
  fireEvent.click(button("Usage"));
  expect(
    (await screen.findByRole<HTMLButtonElement>("button", { name: /Only Workspace/ })).disabled,
  ).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /Quick Aside/ }).disabled).toBe(
    false,
  );
  // Snapshot arrives with the live root and its live aside: aside stays named and jumps to its parent.
  act(() => socket.receive(initFrame([rootWs], { asides: [liveAside] })));
  const asideBtn = screen.getByRole<HTMLButtonElement>("button", { name: /Quick Aside/ });
  expect(asideBtn.disabled).toBe(false);
  expect(screen.queryByText("Deleted workspace")).toBeNull();
  fireEvent.click(asideBtn);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Usage" })).toBeNull());
  expect(socket.frames("load_messages").some((f) => f.workspaceId === rootWs.id)).toBe(true);
  // Re-open Usage and delete the last remaining workspace: row must become disabled "Deleted workspace".
  fireEvent.click(button("Usage"));
  expect(
    (await screen.findByRole<HTMLButtonElement>("button", { name: /Only Workspace/ })).disabled,
  ).toBe(false);
  act(() => {
    socket.receive({ type: "workspace_deleted", workspaceId: rootWs.id });
    socket.receive({ type: "workspace_deleted", workspaceId: liveAside.id });
  });
  const deletedButtons = screen.getAllByRole<HTMLButtonElement>("button", {
    name: /Deleted workspace/,
  });
  expect(deletedButtons).toHaveLength(2);
  expect(deletedButtons.every((b) => b.disabled)).toBe(true);
  unmount();
});
describe("SessionContext", () => {
  type CtxStep = SessionContextResponse["timeline"]["steps"][number];
  type CtxBrowser = NonNullable<SessionContextResponse["browser"]>;
  type CtxItem = CtxBrowser["categories"][number]["items"][number];
  type CtxOpts = Partial<SessionContextResponse> & {
    agent?: string;
    hasOlder?: boolean;
    nextBeforeStep?: number | null;
    totalSteps?: number;
  };
  const ctxAgents = (["a", "b"] as const).map((s): AgentRuntimeInfo => ({
    id: `agent-${s}`,
    name: `Agent ${s.toUpperCase()}`,
    model: `model-${s}`,
    avatar: s,
    color: "#4285f4",
    isDefault: s === "a",
  }));
  const tokIn = { promptTokens: 1000, inputTokens: 100, cacheReadTokens: 900 };
  const tokOut = { cacheWriteTokens: 0, outputTokens: 10, deltaTokens: 100 };
  const stepDur = { durationMs: 1000, ttftMs: 100, decodeMs: 500, toolMs: 400 };
  const stepMisc = { event: null, unestimatedTokens: 0, toolName: null, toolSummary: "" };
  const ctxStep = (step: number, patch: Partial<CtxStep> = {}): CtxStep => ({
    ...tokIn,
    ...tokOut,
    ...stepDur,
    ...stepMisc,
    step,
    turn: step,
    entryId: `e${step}`,
    timestamp: Date.UTC(2026, 4, 22),
    model: "model-a",
    categories: [{ id: "system", tokens: 1000 }],
    userSummary: `User ${step}`,
    replySummary: `Reply ${step}`,
    ...patch,
  });
  const itemCat = { category: "tool" as const, tag: "read" };
  const itemKind = { previewKind: "text" as const, hasMoreBody: false };
  const itemEst = { estimatedTokens: 100, ok: true, durationMs: null };
  const itemNums = { lineCount: 1, timestamp: null };
  const ctxItem = (step: number, patch: Partial<CtxItem> = {}): CtxItem => ({
    ...itemCat,
    ...itemKind,
    ...itemEst,
    ...itemNums,
    id: `item-${step}`,
    step: patch.step ?? step,
    label: `label-${step}`,
    preview: `preview-${step}`,
    ...patch,
  });
  const cat = { id: "tool" as const, name: "Tool Results", estimatedTokens: 100, recorded: true };
  const ctxBrowser = (step: number, itemStep = step): CtxBrowser => ({
    step,
    isLive: true,
    measuredPromptTokens: 1000,
    estimatedTotalTokens: 100,
    unestimatedTokens: 0,
    categories: [{ ...cat, items: [ctxItem(step, { step: itemStep })] }],
  });
  const stepCounts = { totalSteps: 0, totalTurns: 0 };
  const editCounts = { compactionCount: 0, contextEditCount: 0, modelSwitchCount: 0 };
  const cacheSums = { cumulativeInput: 0, cumulativeCacheRead: 0 };
  const tokSums = { cumulativeCacheWrite: 0, cumulativeOutput: 0, cumulativeTotal: 1000 };
  const promptSums = { cacheHitRate: null, livePromptTokens: 1000, peakPromptTokens: 1000 };
  const ctxSummary = {
    ...stepCounts,
    ...editCounts,
    ...cacheSums,
    ...tokSums,
    ...promptSums,
    hasRecordedSystem: true,
  };
  const timingNums = {
    totalActiveMs: 0,
    ttftCalls: 0,
    decodeCalls: 0,
    toolMs: 0,
    toolRuns: 0,
    compactionRuns: 0,
  };
  const timingNulls = {
    ttftMs: null,
    decodeMs: null,
    compactionMs: null,
    tps: null,
    tpsBasis: null,
  };
  const ctxTiming: SessionContextResponse["timing"] = {
    available: false,
    mode: "none",
    ...timingNums,
    ...timingNulls,
  };
  const wsMeta = { workspaceId: "ws-1", workspaceName: "WS" };
  const ctxMeta = { model: "model-a", channel: null, contextWindow: 100_000 };
  const currentEpoch: SessionContextResponse["epochs"][number] = {
    id: "current",
    current: true,
    backend: "pi",
    model: "model-a",
    clearedAt: null,
    lastPromptTokens: 1000,
  };
  const mkCtx = (steps: CtxStep[], opts: CtxOpts = {}): SessionContextResponse => ({
    ...wsMeta,
    agents: ctxAgents.map((a) => ({ ...a, backend: "pi" })),
    selectedAgentId: opts.agent ?? "agent-a",
    clearCount: opts.clearCount ?? 0,
    selectedEpochId: opts.selectedEpochId ?? "current",
    epochs: opts.epochs ?? [currentEpoch],
    retiredSessionsLimit: opts.retiredSessionsLimit ?? 15,
    status: opts.status ?? "ok",
    ...(opts.statusReason !== undefined ? { statusReason: opts.statusReason } : {}),
    sourceKind: opts.sourceKind ?? "pi",
    ...(opts.sessionKey !== undefined ? { sessionKey: opts.sessionKey } : {}),
    ...(opts.logicalSessionKey !== undefined ? { logicalSessionKey: opts.logicalSessionKey } : {}),
    partial: opts.partial ?? false,
    ...ctxMeta,
    summary: {
      ...ctxSummary,
      ...opts.summary,
      totalSteps: opts.summary?.totalSteps ?? steps.length,
      totalTurns: opts.summary?.totalTurns ?? steps.length,
    },
    timing: opts.timing ?? ctxTiming,
    timeline: {
      totalSteps:
        opts.totalSteps ?? Math.max(steps.length, steps.at(-1)?.step ?? 0, opts.hasOlder ? 120 : 0),
      loadedRange: steps.length ? { firstStep: steps[0].step, lastStep: steps.at(-1)!.step } : null,
      hasOlder: !!opts.hasOlder,
      olderCount: opts.hasOlder ? 60 : 0,
      nextBeforeStep: opts.nextBeforeStep ?? null,
      steps,
    },
    browser:
      opts.browser === undefined && steps.length
        ? ctxBrowser(steps.at(-1)!.step)
        : (opts.browser ?? null),
  });
  const range = (a: number, b: number) =>
    Array.from({ length: b - a + 1 }, (_, i) => ctxStep(a + i));
  const two = () => [ctxStep(1), ctxStep(2)];
  const res = (steps: CtxStep[], opts: CtxOpts = {}) => Response.json(mkCtx(steps, opts));
  const paged = (a: number, b: number, opts: CtxOpts = {}) =>
    mkCtx(range(a, b), { totalSteps: 120, sessionKey: "sess-a", ...opts });
  const page = (a: number, b: number, opts: CtxOpts = {}) => Response.json(paged(a, b, opts));
  const stepOutBody = { error: "Step out of range", code: "step_out_of_range" };
  const rawHead = { title: "raw title", step: 2, category: "tool", estimatedTokens: 100 };
  const rawTail = { lineCount: 1, truncated: false, source: "pi-session", previewKind: "text" };
  const rawBody = (p: URLSearchParams, content = "raw-2", patch: Record<string, unknown> = {}) => ({
    itemId: p.get("itemId"),
    ...rawHead,
    ...rawTail,
    content,
    ...patch,
  });
  const ctxFetch = (route: (p: URLSearchParams) => Response | Promise<Response>) =>
    vi.fn<typeof fetch>((input) => Promise.resolve(route(usageUrl(input).searchParams)));
  const ctxEl = (agents: readonly AgentRuntimeInfo[], connected = true) => (
    <SessionContext workspaceId="ws-1" connected={connected} agents={agents} maximized />
  );
  const renderCtx = (request: FetchMock, agents = ctxAgents, connected = true) => {
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    return render(ctxEl(agents, connected));
  };
  const hits = (r: Element) =>
    [...r.querySelectorAll(".ctx-tl-hit")].map((e) => e.getAttribute("data-step"));
  const clickStep = (root: HTMLElement, step: number) =>
    fireEvent.click(root.querySelector(`[data-step="${step}"]`)!);
  const clickBtn = (name: string | RegExp) => fireEvent.click(button(name));
  const openRaw = (label: string | RegExp) => {
    clickBtn(label);
    clickBtn(/Open raw viewer/);
  };
  const hasText = (root: HTMLElement, txt: string) =>
    [...root.querySelectorAll("text")].some((t) => t.textContent === txt);
  const callsMatching = (req: FetchMock, key: string, val?: string) =>
    req.mock.calls.filter(([input]) => {
      const p = usageUrl(input).searchParams;
      return val === undefined ? p.has(key) : p.get(key) === val;
    });
  const cnt = (req: FetchMock, key: string, val?: string) => callsMatching(req, key, val).length;
  const lastAborted = (req: FetchMock, key: string, val?: string) =>
    callsMatching(req, key, val).at(-1)?.[1]?.signal?.aborted;
  const findAlert = async (text?: string) => {
    const alert = await screen.findByRole("alert");
    if (text) expect(alert.textContent).toContain(text);
    return alert;
  };
  const alertClick = async (name: string) =>
    fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name }));
  const copyBtn = () => screen.getByRole<HTMLButtonElement>("button", { name: "Copy" });
  type Def = ReturnType<typeof deferred<Response>>;
  const resolveJson = (d: Def, body: unknown) => act(() => d.resolve(Response.json(body)));
  const cloneD = (d: Def) => d.promise.then((r) => r.clone());
  type RouteFn = (p: URLSearchParams) => Response | Promise<Response>;
  async function mountPaged(older: RouteFn, stepFn?: RouteFn, browser?: CtxBrowser) {
    const mainOpts = { hasOlder: true, nextBeforeStep: 61, browser: browser ?? ctxBrowser(120, 2) };
    const request = ctxFetch((p) => {
      if (p.has("beforeStep")) return older(p);
      const step = p.get("step");
      if (step)
        return stepFn
          ? stepFn(p)
          : page(Number(step), Number(step), { browser: ctxBrowser(Number(step)) });
      return page(61, 120, mainOpts);
    });
    const view = renderCtx(request);
    await screen.findByRole("button", { name: /Load older/ });
    return { ...view, request };
  }
  it.each([
    { name: "zero runs", compactionMs: 3_000, compactionRuns: 0 },
    { name: "zero duration", compactionMs: 0, compactionRuns: 2 },
  ])("hides the Compaction timing bucket with $name", async ({ compactionMs, compactionRuns }) => {
    const timing: SessionContextResponse["timing"] = {
      ...ctxTiming,
      available: true,
      mode: "3-part",
      totalActiveMs: 7_000,
      ttftMs: 1_000,
      ttftCalls: 1,
      decodeMs: 5_000,
      decodeCalls: 1,
      toolMs: 1_000,
      toolRuns: 1,
      compactionMs,
      compactionRuns,
    };
    const request = ctxFetch(() => res([ctxStep(1)], { timing }));
    const { container, unmount } = renderCtx(request);
    expect(await screen.findByText("label-1")).toBeTruthy();
    expect(screen.queryByText("Compaction", { exact: true })).toBeNull();
    expect(container.querySelector('[data-bucket="Compaction"]')).toBeNull();
    unmount();
  });
  it("shows Compaction duration, active-time share, singular run count, and a donut segment without inventing unsplit model time", async () => {
    const timing: SessionContextResponse["timing"] = {
      ...ctxTiming,
      available: true,
      mode: "3-part",
      totalActiveMs: 10_000,
      ttftMs: 1_000,
      ttftCalls: 1,
      decodeMs: 5_000,
      decodeCalls: 1,
      toolMs: 1_000,
      toolRuns: 1,
      compactionMs: 3_000,
      compactionRuns: 1,
    };
    const request = ctxFetch(() => res([ctxStep(1)], { timing }));
    const { container } = renderCtx(request);
    const name = await screen.findByText("Compaction", { exact: true });
    const row = name.closest<HTMLElement>(".ctx-tg-row")!;
    expect(within(row).getByText("3s · 1 run")).toBeTruthy();
    expect(within(row).getByText("30.0%")).toBeTruthy();
    expect(screen.queryByText("Model (unsplit)", { exact: true })).toBeNull();
    expect(container.querySelectorAll("circle[data-bucket]")).toHaveLength(4);
    expect(
      container.querySelector('circle[data-bucket="Compaction"]')?.getAttribute("stroke"),
    ).toBe("var(--timing-compaction)");
  });
  it("keeps retired epochs reachable while current Codex context is unavailable, scopes requests and raw items, surfaces the retention cap, and resets on agent switches", async () => {
    const retiredEpochs: SessionContextResponse["epochs"] = Array.from({ length: 15 }, (_, i) => ({
      id: `epoch-${i}`,
      current: false,
      backend: "pi",
      model: "model-a",
      clearedAt: Date.UTC(2026, 4, 22, 10, 0),
      lastPromptTokens: 2_000 + i,
    }));
    const epochs: SessionContextResponse["epochs"] = [
      { ...currentEpoch, backend: "codex" },
      ...retiredEpochs,
    ];
    const unavailableCurrent = mkCtx([], {
      status: "unavailable",
      sourceKind: "codex",
      statusReason: "Native Codex sessions do not expose a local context transcript.",
      clearCount: 17,
      epochs,
    });
    const retiredSummary = {
      ...ctxSummary,
      totalSteps: 2,
      totalTurns: 2,
      compactionCount: 1,
    };
    const request = ctxFetch((p) => {
      if (p.has("itemId")) return Response.json(rawBody(p));
      if (p.get("agentId") === "agent-b") return res([ctxStep(1)], { agent: "agent-b" });
      if (p.get("epochId") === "epoch-1") return new Response(null, { status: 404 });
      if (p.get("epochId") === "epoch-0") {
        const step = Number(p.get("step") ?? 2);
        const browser = { ...ctxBrowser(step), isLive: step === 2 };
        return res(two(), {
          clearCount: 17,
          selectedEpochId: "epoch-0",
          epochs,
          summary: retiredSummary,
          browser,
        });
      }
      return Response.json(unavailableCurrent);
    });
    const { container, unmount } = renderCtx(request);
    expect(
      await screen.findByText("Native Codex sessions do not expose a local context transcript."),
    ).toBeTruthy();
    const epochSelect = () =>
      screen.getByRole<HTMLSelectElement>("combobox", { name: "Context epoch" });
    expect(epochSelect().options).toHaveLength(16);
    expect(new Set([...epochSelect().options].map((option) => option.textContent)).size).toBe(16);
    expect(epochSelect().value).toBe("current");
    expect(screen.getByText("Cleared 17× · recent 15")).toBeTruthy();

    fireEvent.change(epochSelect(), { target: { value: "epoch-1" } });
    await waitFor(() => expect(lastQuery(request).epochId).toBe("epoch-1"));
    await waitFor(() => expect(lastQuery(request).epochId).toBeUndefined());
    expect(
      await screen.findByText("Native Codex sessions do not expose a local context transcript."),
    ).toBeTruthy();
    expect(epochSelect().value).toBe("current");

    fireEvent.change(epochSelect(), { target: { value: "epoch-0" } });
    expect(await screen.findByText("label-2")).toBeTruthy();
    expect(lastQuery(request).epochId).toBe("epoch-0");
    expect(hits(container)).toEqual(["1", "2"]);
    expect(screen.getByText("1 ✂ · 0 E")).toBeTruthy();
    expect(screen.queryByText(/17 ✂/)).toBeNull();
    expect(screen.getByText("Final · Turn 2 · Step 2")).toBeTruthy();
    clickStep(container, 1);
    expect(await screen.findByText("label-1")).toBeTruthy();
    clickBtn("Back to final step");
    expect(await screen.findByText("label-2")).toBeTruthy();

    openRaw(/label-2/);
    expect(await screen.findByText("raw-2")).toBeTruthy();
    const rawCall = callsMatching(request, "itemId").at(-1)!;
    expect(usageUrl(rawCall[0]).searchParams.get("epochId")).toBe("epoch-0");

    fireEvent.change(epochSelect(), { target: { value: "current" } });
    expect(
      await screen.findByText("Native Codex sessions do not expose a local context transcript."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Back to browser/ })).toBeNull();
    expect(epochSelect().value).toBe("current");

    fireEvent.change(epochSelect(), { target: { value: "epoch-0" } });
    expect(await screen.findByText("label-2")).toBeTruthy();
    clickBtn("Agent B");
    expect(await screen.findByText("label-1")).toBeTruthy();
    await waitFor(() => expect(lastQuery(request).agentId).toBe("agent-b"));
    expect(lastQuery(request).epochId).toBeUndefined();
    expect(screen.queryByRole("combobox", { name: "Context epoch" })).toBeNull();

    clickBtn("Agent A");
    expect(
      await screen.findByText("Native Codex sessions do not expose a local context transcript."),
    ).toBeTruthy();
    expect(lastQuery(request).epochId).toBeUndefined();
    expect(epochSelect().value).toBe("current");
    unmount();
  });
  it("live agents prop is authoritative and inspected raw viewer survives an unrelated agent turn end", async () => {
    const request = ctxFetch((p) => {
      if (p.has("itemId")) return Response.json(rawBody(p));
      return p.get("agentId") === "agent-b" ? res(two(), { agent: "agent-b" }) : res(two());
    });
    const busyB = (busy: boolean) => [
      { ...ctxAgents[0], busy: false },
      { ...ctxAgents[1], busy },
    ];
    const { rerender } = renderCtx(request, busyB(true));
    expect(await screen.findByText("label-2")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Workspace agent" })).toBeTruthy();
    rerender(ctxEl([ctxAgents[0]]));
    expect(screen.queryByRole("group", { name: "Workspace agent" })).toBeNull();
    rerender(ctxEl(ctxAgents));
    clickBtn("Agent B");
    await waitFor(() => expect(lastQuery(request).agentId).toBe("agent-b"));
    rerender(ctxEl([ctxAgents[0]]));
    await waitFor(() => expect(lastQuery(request).agentId).toBe("agent-a"));
    rerender(ctxEl([]));
    await waitFor(() => expect(lastQuery(request).agentId).toBeUndefined());
    expect(screen.queryByRole("group", { name: "Workspace agent" })).toBeNull();
    expect(await screen.findByText("label-2")).toBeTruthy();
    rerender(ctxEl(busyB(true)));
    expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
    openRaw(/label-2/);
    expect(await screen.findByText("raw-2")).toBeTruthy();
    const calls = request.mock.calls.length;
    rerender(ctxEl(busyB(false)));
    expect(screen.getByText("raw-2")).toBeTruthy();
    expect(request.mock.calls.length).toBe(calls);
  });
  it("reveals an unloaded older step over multiple pages, closing a category cancels its pending item reveal, Inspect @ S2 restores scroll after an outgoing expansion, and user scrolling survives a delayed Load older", async () => {
    const cursors: (string | null)[] = [];
    const olderD = (p: URLSearchParams) => {
      cursors.push(p.get("beforeStep"));
      return p.get("beforeStep") === "61"
        ? page(31, 60, { hasOlder: true, nextBeforeStep: 31 })
        : page(1, 30);
    };
    const { container: containerD, unmount: unmountD } = await mountPaged(olderD);
    clickBtn(/label-120/);
    expect(screen.getByText("preview-120")).toBeTruthy();
    await waitFor(() => expect(hits(containerD)).toContain("2"));
    expect(cursors).toContain("31");
    expect(hits(containerD)).toContain("61");
    expect(screen.getByText("preview-120")).toBeTruthy();
    expect(hasText(containerD, "S2")).toBe(true);
    unmountD();
    const itemOlder = deferred<Response>();
    const stepOlder = deferred<Response>();
    const step2 = deferred<Response>();
    let olderCalls = 0;
    const older = () => cloneD(olderCalls++ === 0 ? itemOlder : stepOlder);
    const items = [
      ctxItem(120, { id: "item-a", step: 2, label: "label-a", preview: "preview-a" }),
      ctxItem(120, { id: "item-b", step: 110, label: "label-b", preview: "preview-b" }),
    ];
    const browser = ctxBrowser(120, items[0].step);
    browser.categories[0].items = items;
    const { container, request, unmount } = await mountPaged(older, () => step2.promise, browser);
    clickBtn(/label-a/);
    const track = container.querySelector<HTMLElement>(".ctx-tl-scroll")!;
    const beforeClose = track.scrollLeft;
    const catBtn = container.querySelector<HTMLButtonElement>(".ctx-acc-trigger")!;
    fireEvent.click(catBtn);
    expect(lastAborted(request, "beforeStep")).toBe(true);
    expect(container.querySelector(".ctx-tl-origin-ring")).toBeNull();
    resolveJson(itemOlder, paged(1, 60));
    await Promise.resolve();
    expect(track.scrollLeft).toBe(beforeClose);
    expect(hits(container)).not.toContain("2");
    fireEvent.click(catBtn);
    clickBtn(/label-a/);
    clickBtn("Inspect @ S2");
    fireEvent.click(catBtn);
    expect(lastAborted(request, "beforeStep")).toBe(false);
    resolveJson(stepOlder, paged(1, 60));
    await waitFor(() => expect(hits(container)).toContain("2"));
    const track2 = container.querySelector<HTMLElement>(".ctx-tl-scroll")!;
    const atS2 = track2.scrollLeft;
    fireEvent.click(container.querySelector<HTMLButtonElement>(".ctx-acc-trigger")!);
    clickBtn(/label-b/);
    expect(screen.getByText("preview-b")).toBeTruthy();
    expect(track2.scrollLeft).not.toBe(atS2);
    resolveJson(step2, mkCtx([ctxStep(2)], { browser: ctxBrowser(2), sessionKey: "sess-a" }));
    expect(await screen.findByText("label-2")).toBeTruthy();
    expect(track2.scrollLeft).toBe(atS2);
    expect(screen.queryByText("preview-b")).toBeNull();
    expect(hasText(container, "S2")).toBe(true);
    unmount();
    const olderG = deferred<Response>();
    const { container: containerG } = await mountPaged(() => olderG.promise);
    const loadBtn = await screen.findByRole("button", { name: /Load older/ });
    const trackG = containerG.querySelector<HTMLElement>(".ctx-tl-scroll")!;
    Object.defineProperty(trackG, "scrollWidth", {
      get: () => Number(trackG.querySelector("svg")?.getAttribute("width") ?? 0),
      configurable: true,
    });
    const widthBefore = trackG.scrollWidth;
    expect(widthBefore).toBeGreaterThan(0);
    trackG.scrollLeft = 400;
    fireEvent.click(loadBtn);
    trackG.scrollLeft = 120;
    resolveJson(olderG, paged(1, 60, { hasOlder: false, nextBeforeStep: null }));
    await waitFor(() => expect(hits(containerG)).toContain("1"));
    const widthAfter = trackG.scrollWidth;
    expect(widthAfter).toBeGreaterThan(widthBefore);
    expect(trackG.scrollLeft).toBe(120 + (widthAfter - widthBefore));
  });
  let settlePhase: "init" | "fail" | "live3" | "live4" = "init";
  it.each([
    {
      name: "partial ok with browser",
      init: { sessionKey: "sess-1" },
      retry: false,
      bad: () => mkCtx(range(1, 3), { browser: null, partial: true, sessionKey: "sess-1" }),
    },
    {
      name: "same-session pi unavailable",
      init: { sessionKey: "sess-1" },
      retry: false,
      bad: () =>
        mkCtx([], { browser: null, status: "unavailable", sourceKind: "pi", sessionKey: "sess-1" }),
    },
    {
      name: "totalSteps>0 with empty steps",
      bad: () => mkCtx([], { totalSteps: 2, browser: null }),
    },
    {
      name: "ok without browser",
      bad: (b: SessionContextResponse) => ({ ...b, browser: null }),
    },
    {
      name: "ok browser step mismatch",
      text: "Snapshot step mismatch",
      bad: (b: SessionContextResponse) => ({ ...b, browser: ctxBrowser(1) }),
    },
    {
      name: "turn-settle failure then Retry and reconnect reload",
      text: "HTTP 503",
      mode: "settle",
      bad: () =>
        settlePhase === "fail"
          ? new Response(null, { status: 503 })
          : mkCtx(range(1, settlePhase === "live4" ? 4 : 3)),
    },
  ])("preserves cached step 1 when a reload is rejected: $name", async (tc) => {
    const init = "init" in tc ? tc.init : undefined;
    const text = "text" in tc ? tc.text : "Snapshot unavailable";
    const retry = "retry" in tc ? tc.retry : true;
    const settle = "mode" in tc;
    const { bad } = tc;
    let sendBad = false;
    const busyAgents = (busy: boolean) => [{ ...ctxAgents[0], busy }, ctxAgents[1]];
    const request = ctxFetch((p) => {
      if (p.get("step") === "1") return res(two(), { ...init, browser: ctxBrowser(1) });
      if (sendBad) {
        const badBody = bad(mkCtx(two(), init));
        return badBody instanceof Response ? badBody : Response.json(badBody);
      }
      return res(two(), init);
    });
    const { container, rerender } = renderCtx(request, busyAgents(true));
    expect(await screen.findByText("label-2")).toBeTruthy();
    clickStep(container, 1);
    expect(await screen.findByText("label-1")).toBeTruthy();
    clickStep(container, 2);
    if (settle) settlePhase = "fail";
    sendBad = true;
    if (settle) rerender(ctxEl(busyAgents(false)));
    else clickBtn("Refresh");
    await findAlert(text);
    if (retry) expect(button("Retry")).toBeTruthy();
    expect(screen.getByText("label-2")).toBeTruthy();
    const before = cnt(request, "step", "1");
    clickStep(container, 1);
    expect(screen.getByText("label-1")).toBeTruthy();
    expect(cnt(request, "step", "1")).toBe(before);
    if (!settle) return;
    clickStep(container, 2);
    settlePhase = "live3";
    await alertClick("Retry");
    expect(await screen.findByText("label-3")).toBeTruthy();
    settlePhase = "live4";
    rerender(ctxEl(busyAgents(false), false));
    rerender(ctxEl(busyAgents(false), true));
    expect(await screen.findByText("label-4")).toBeTruthy();
  });
  const emptyOpts = { totalSteps: 120, sessionKey: "sess-a" };
  it.each([
    ["sourceKind change", "60", () => paged(60, 60, { sourceKind: "acp-transcript" })],
    ["different sessionKey", "1", () => paged(1, 60, { sessionKey: "sess-new" })],
    ["empty page with totalSteps>0", "1", () => mkCtx([], emptyOpts)],
    ["impossible step 0", "0", () => paged(0, 0, { browser: null })],
    ["totalSteps shrinks (120 -> 140 -> 130)", "1", () => paged(1, 30, { totalSteps: 130 }), true],
  ])(
    "rejects Load older guard (%s), offers Refresh, and keeps Load older and range",
    async (
      _name: string,
      forbidden: string,
      pageBody: () => SessionContextResponse,
      shrink?: boolean,
    ) => {
      const older = (p: URLSearchParams) =>
        shrink && p.get("beforeStep") === "61"
          ? page(31, 60, { hasOlder: true, nextBeforeStep: 31, totalSteps: 140 })
          : Response.json(pageBody());
      const { container } = await mountPaged(older);
      clickBtn(/Load older/);
      if (shrink) {
        await waitFor(() => expect(hits(container)).toContain("31"));
        clickBtn(/Load older/);
      }
      const alert = await findAlert("Session source changed — refresh to reload");
      expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
      expect(within(alert).getByRole("button", { name: "Refresh" })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Load older/ })).toBeTruthy();
      expect(hits(container)).not.toContain(forbidden);
      expect(hits(container)).toContain(shrink ? "31" : "61");
      expect(hits(container)).toContain("120");
    },
  );
  it("retains the view with inline Retry when Load older fails transiently", async () => {
    let failOlder = true;
    const { container } = await mountPaged(() => {
      if (!failOlder) return page(60, 60);
      failOlder = false;
      return new Response(null, { status: 503 });
    });
    clickBtn(/Load older/);
    await findAlert("HTTP 503");
    expect(screen.getByText("label-120")).toBeTruthy();
    await alertClick("Retry");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(hits(container)).toContain("60");
  });
  it("rejects a step response after a sessionKey mismatch, keeps the old browser, and offers Refresh", async () => {
    const mismatch = { sessionKey: "sess-new", browser: ctxBrowser(1) };
    const sessA = { sessionKey: "sess-a" };
    const request = ctxFetch((p) =>
      p.get("step") === "1" ? res(two(), mismatch) : res(two(), sessA),
    );
    const { container, unmount } = renderCtx(request);
    expect(await screen.findByText("label-2")).toBeTruthy();
    clickStep(container, 1);
    const alert = await findAlert("Session source changed — refresh to reload");
    expect(screen.getByText("label-2")).toBeTruthy();
    expect(screen.queryByText("label-1")).toBeNull();
    expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
    clickStep(container, 1);
    await findAlert("Session source changed — refresh to reload");
    expect(cnt(request, "step", "1")).toBe(2);
    await alertClick("Refresh");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByText("label-2")).toBeTruthy();
    unmount();
    let reset = false,
      fail98 = true;
    const mainOpts = { totalSteps: 100, hasOlder: true, nextBeforeStep: 61, sessionKey: "sess-1" };
    const request2 = ctxFetch((p) => {
      if (p.get("step") === "98") {
        if (fail98) {
          fail98 = false;
          return new Response(null, { status: 503 });
        }
        return res([ctxStep(98)], { browser: ctxBrowser(98), sessionKey: "sess-1" });
      }
      if (p.get("step") === "99") return Response.json(stepOutBody, { status: 400 });
      if (reset) return res(range(1, 5), { totalSteps: 5, sessionKey: "sess-2" });
      return res(range(61, 100), mainOpts);
    });
    const view2 = renderCtx(request2);
    expect(await screen.findByText("label-100")).toBeTruthy();
    clickStep(view2.container, 98);
    const transient = await findAlert("HTTP 503");
    expect(within(transient).queryByRole("button", { name: "Refresh" })).toBeNull();
    await alertClick("Retry");
    expect(await screen.findByText("label-98")).toBeTruthy();
    reset = true;
    clickStep(view2.container, 99);
    const resetAlert = await findAlert("refresh to reload");
    expect(within(resetAlert).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("label-98")).toBeTruthy();
    await alertClick("Refresh");
    expect(await screen.findByText("label-5")).toBeTruthy();
    expect(hits(view2.container)).toEqual(["1", "2", "3", "4", "5"]);
  });
  it("ACP ledger fallback suppresses bands/tooltips and keeps selection local, and step fetch 503 with a null browser offers Retry before Back aborts pending raw", async () => {
    const acpPatch = { turn: null, categories: [], unestimatedTokens: 1000 };
    const steps = [1, 2].map((n) => ctxStep(n, acpPatch));
    const request = ctxFetch(() =>
      res(steps, { status: "fallback", sourceKind: "acp-usage-fallback", browser: null }),
    );
    const { container, unmount } = renderCtx(request);
    await waitFor(() => expect(container.querySelectorAll(".ctx-tl-hit")).toHaveLength(2));
    expect(container.querySelectorAll(".ctx-tl-turn-pill")).toHaveLength(0);
    expect(container.textContent).not.toContain("Turn ");
    expect(await screen.findByText("Measured prompt")).toBeTruthy();
    const hit1 = container.querySelector('.ctx-tl-hit[data-step="1"]')!;
    fireEvent.mouseEnter(hit1);
    expect(container.querySelector(".ctx-tip")?.textContent).toContain("Step 1");
    expect(container.querySelector(".ctx-tip")?.textContent).not.toContain("Turn ");
    const calls = request.mock.calls.length;
    fireEvent.click(hit1);
    expect(request.mock.calls.length).toBe(calls);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(hasText(container, "S1")).toBe(true);
    unmount();
    let failedS = false;
    const rawDS = deferred<Response>();
    const requestS = ctxFetch((p) => {
      if (p.has("itemId")) return rawDS.promise;
      if (p.get("step") === "1") {
        if (!failedS) {
          failedS = true;
          return new Response(null, { status: 503 });
        }
        return res([ctxStep(1)], { browser: ctxBrowser(1) });
      }
      return res(two(), { browser: null, partial: true });
    });
    const { container: containerS } = renderCtx(requestS);
    expect(await screen.findByText("No browser snapshot for this session yet.")).toBeTruthy();
    clickStep(containerS, 1);
    await findAlert("Could not load step");
    await alertClick("Retry");
    expect(lastQuery(requestS).step).toBe("1");
    fireEvent.click(await screen.findByRole("button", { name: /Tool Results/ }));
    expect(await screen.findByText("label-1")).toBeTruthy();
    openRaw(/label-1/);
    clickBtn(/Back to browser/);
    expect(lastAborted(requestS, "itemId")).toBe(true);
    expect(screen.queryByRole("button", { name: /Back to browser/ })).toBeNull();
  });
  it("raw viewer rejects an itemId-mismatched body with Retry and Copy disabled, then shows truncated, exact line counts, and a plain pre with full-text Copy over 2000 lines", async () => {
    let attempt = 0;
    const request = ctxFetch((p) => {
      if (p.has("itemId")) {
        attempt += 1;
        return attempt === 1
          ? Response.json(rawBody(p, "wrong-body", { itemId: "other-item" }))
          : Response.json(rawBody(p, "valid-raw-body", { truncated: true }));
      }
      return res(two());
    });
    const { unmount } = renderCtx(request);
    expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
    openRaw(/label-2/);
    await findAlert("Item response mismatch");
    expect(screen.queryByText("wrong-body")).toBeNull();
    expect(copyBtn().disabled).toBe(true);
    await alertClick("Retry");
    expect(await screen.findByText("valid-raw-body")).toBeTruthy();
    expect(await screen.findByText(/truncated/)).toBeTruthy();
    expect(copyBtn().disabled).toBe(false);
    unmount();
    for (const [content, rows] of [
      ["", 0],
      ["a\n", 2],
      ["x\n".repeat(1999), 2000],
    ] as const) {
      const request = ctxFetch((p) =>
        p.has("itemId") ? Response.json(rawBody(p, content, { lineCount: rows })) : res(two()),
      );
      const { container, unmount } = renderCtx(request);
      expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
      openRaw(/label-2/);
      await waitFor(() => expect(container.querySelector(".ctx-code-box")).toBeTruthy());
      expect(container.querySelector("pre.ctx-code-box.ctx-code-plain")).toBeNull();
      expect(container.querySelectorAll(".ctx-code-line")).toHaveLength(rows);
      unmount();
    }
    const plain = "pre.ctx-code-box.ctx-code-plain";
    const content = "x\n".repeat(2000);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const requestU = ctxFetch((p) =>
      p.has("itemId") ? Response.json(rawBody(p, content, { lineCount: 2001 })) : res(two()),
    );
    const { container } = renderCtx(requestU);
    expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
    openRaw(/label-2/);
    await waitFor(() => expect(container.querySelector(plain)).toBeTruthy());
    expect(container.querySelectorAll(".ctx-code-line")).toHaveLength(0);
    clickBtn("Copy");
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(content));
  });
  it("raw viewer rejects a replacement-session body, offers Refresh, and does not render the secret", async () => {
    let swapped = false;
    const acpBrowser = (label: string) => {
      const browser = ctxBrowser(1);
      browser.categories[0].items = [ctxItem(1, { id: "acp:0", label })];
      return browser;
    };
    const acpOpts = (sessionKey: string, logical: string, label: string) => ({
      sourceKind: "acp-transcript" as const,
      sessionKey,
      logicalSessionKey: logical,
      browser: acpBrowser(label),
    });
    const request = ctxFetch((p) => {
      if (p.has("itemId"))
        return Response.json(
          rawBody(p, "replacement-session-secret", {
            source: "acp-transcript",
            sessionKey: "acp-uuid-2",
            step: 1,
          }),
        );
      return swapped
        ? res([ctxStep(1)], acpOpts("acp-uuid-2", "pi-2", "new-acp-item"))
        : res([ctxStep(1)], acpOpts("acp-uuid-1", "pi-1", "old-acp-item"));
    });
    renderCtx(request);
    expect(await screen.findByRole("button", { name: /old-acp-item/ })).toBeTruthy();
    clickBtn(/old-acp-item/);
    swapped = true;
    clickBtn(/Open raw viewer/);
    const alert = await findAlert("Session source changed — refresh to reload");
    expect(screen.queryByText("replacement-session-secret")).toBeNull();
    expect(copyBtn().disabled).toBe(true);
    expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
    await alertClick("Refresh");
    expect(await screen.findByText("new-acp-item")).toBeTruthy();
  });
  it("raw viewer offers Refresh when the item returns step_out_of_range after the session shrinks", async () => {
    let shrunk = false;
    const request = ctxFetch((p) => {
      if (p.has("itemId")) return Response.json(stepOutBody, { status: 400 });
      return res(shrunk ? [ctxStep(1)] : two(), { sessionKey: "sess-1" });
    });
    const { container } = renderCtx(request);
    expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
    clickBtn(/label-2/);
    shrunk = true;
    clickBtn(/Open raw viewer/);
    const alert = await findAlert("refresh to reload");
    expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(copyBtn().disabled).toBe(true);
    await alertClick("Refresh");
    expect(await screen.findByText("label-1")).toBeTruthy();
    expect(hits(container)).toEqual(["1"]);
  });
});
