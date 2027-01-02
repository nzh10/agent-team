import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  EmbedderRuntimeStatus,
  ImportCommitResponse,
  ImportDryRunResponse,
  MemoryCard,
  MemoryCardDetail,
  MemoryJobSummary,
  MemorySettings,
  MemoryStats,
  RetrievalSandboxResponse,
  SessionTokenSummaryResponse,
} from "../../shared/memory";
import type { ServerWsMessage } from "../../shared/ws-protocol";
import { MemoryPanel } from "../src/memory/MemoryPanel";
import { ServerProvider } from "../src/state/serverContext";
import { FakeSocket, initFrame } from "./fakeSocket";
import { deferred } from "./helpers/deferred";
import { agent, project } from "./helpers/fixtures";

afterEach(() => {
  vi.unstubAllGlobals();
  FakeSocket.instances = [];
});

const lead = agent("lead", {
  name: "Lead",
  context: { tokens: 32000, window: 128000, estimated: true },
});
const helper = agent("helper", { name: "Helper", isDefault: false });
const summary: SessionTokenSummaryResponse = {
  memoryEnabled: true,
  workspaceId: "ws-1",
  workspaceName: "Project",
  archived: false,
  selectedAgentId: lead.id,
  agents: [lead, helper].map((a) => ({
    agentId: a.id,
    agentName: a.name,
    model: a.model,
    backend: "pi",
    liveContext: a === lead ? { tokens: 1000, window: 128000 } : undefined,
    accountingStatus: a === lead ? "ok" : "ambiguous",
    conversation:
      a === lead
        ? {
            calls: 3,
            input: 2000,
            cacheRead: 7500,
            cacheWrite: 500,
            output: 1200,
            prompt: 10000,
            total: 11200,
            cacheHitRate: 0.75,
          }
        : null,
    monitor:
      a === lead
        ? {
            calls: 1,
            input: 50,
            cacheRead: 0,
            cacheWrite: 0,
            output: 12,
            prompt: 50,
            total: 62,
            cacheHitRate: 0,
          }
        : null,
    ambiguousRows: a === lead ? 0 : 2,
    clearCount: 0,
    retiredCount: 0,
    archived: false,
  })),
};

const rule: MemoryCard = {
  id: "rule-1",
  title: "Review style",
  content: "Use concise reviews.",
  track: "behavior",
  category: "preference_taste",
  scopeCondition: "On pull requests",
  durability: "durable",
  status: "active",
  supersededBy: null,
  alwaysOnCore: false,
  protected: true,
  version: 2,
  importRecordKey: null,
  origin: "manual",
  asOf: null,
  asOfRange: null,
  sourceSentAt: null,
  sourceTz: null,
  confidence: null,
  projectScope: null,
  createdAt: 1,
  updatedAt: 2,
  lineageCount: 1,
  hasActiveEmbedding: true,
};
const fact: MemoryCard = {
  ...rule,
  id: "fact-2",
  title: "Host OS",
  content: "The host runs Linux.",
  track: "fact",
  category: "environment_infra",
  scopeCondition: "On local hosts",
  alwaysOnCore: true,
  protected: false,
};
const stats: MemoryStats = {
  totalCards: 2,
  activeCards: 2,
  archivedCards: 0,
  supersededCards: 0,
  activeByTrack: { behavior: 1, fact: 1 },
  coreCards: 1,
  protectedCards: 1,
  lineageEdges: 2,
  distinctLineageSources: 1,
  activeModelId: "local-e5",
  embeddedForActiveModel: 2,
  pendingEmbeddings: 0,
  staleEmbeddingsOtherModels: 0,
};
const shared = { baseUrl: "", apiKey: "", apiKeyEnv: "", hasApiKey: false };
const role = { ...shared, mode: "offline" as const, connection: "shared" as const, model: "" };
const settings: MemorySettings = {
  shared,
  extract: { ...role, source: "settings", lastError: null, lastErrorAt: null },
  sleep: {
    enabled: false,
    cadenceHours: 24,
    behaviorCosineThreshold: 0.78,
    maxClusterSize: 20,
    synthesizer: role,
  },
  channelB: { distiller: role },
  embedderMode: "local-onnx",
  localOnnx: { modelId: "local-e5", hfBaseUrl: "https://huggingface.co", idleUnloadMs: 60000 },
  openaiCompatible: {
    apiKey: "",
    connection: "custom",
    baseUrl: "https://example.com/v1",
    model: "remote-e5",
    hasApiKey: false,
    apiKeyEnv: "YAAT_MEMORY_EMBED_API_KEY",
    dimensions: null,
  },
  retrieval: {
    budgetChars: 1800,
    maxCards: 4,
    minScoreHybrid: 0.3,
    minScoreFts: 0.16,
    vectorWeight: 0.6,
    ftsWeight: 0.4,
    mmrLambda: 0.78,
    factRecencyHalfLifeDays: 365 * Math.LN2,
    factRecencyMaxBoost: 0.05,
  },
};
const embedder: EmbedderRuntimeStatus = {
  mode: "local-onnx",
  activeModelId: "local-e5",
  ready: true,
  runtimeAvailable: true,
  modelDownloaded: true,
  modelLoaded: true,
  dimensions: 384,
  downloading: null,
  fallbackReason: null,
};

function mountPanel(
  agents = [lead, helper],
  jobs: MemoryJobSummary[] = [],
  config = settings,
  initialSummary = summary,
) {
  vi.stubGlobal("WebSocket", FakeSocket);
  const writes = vi.fn<(method: string, path: string, body: unknown) => void>();
  const cards = [{ ...rule }, { ...fact }];
  const routes: Record<string, (query: URLSearchParams, body: unknown) => unknown> = {
    "GET session-summary": (query) => ({
      ...initialSummary,
      selectedAgentId: query.get("agentId") ?? lead.id,
    }),
    "GET sessions/ws-1/trace": (query) => ({
      workspaceId: "ws-1",
      agentId: query.get("agentId"),
      core: [],
      coreUsage: { usedChars: 0, budgetChars: 500, overflowIds: [] },
      turns: [],
      blockedIds: [],
      blockedTitles: {},
    }),
    "GET stats": () => stats,
    "GET sleep/status": () => ({
      settings: config.sleep,
      activeJob: null,
      pendingConflicts: [],
      resolvedConflicts: [],
      history: [],
    }),
    "GET channel-b/status": () => ({ settings: config.channelB, activeJob: null, recentJobs: [] }),
    "GET jobs": () => ({ jobs }),
    "GET settings": () => ({
      settings: config,
      embedder: { ...embedder, mode: config.embedderMode },
    }),
    "GET cards": (query) => {
      const list = cards.filter(
        (card) =>
          (!query.has("track") || card.track === query.get("track")) &&
          (query.get("coreOnly") !== "1" || card.alwaysOnCore),
      );
      return { cards: list, total: list.length };
    },
  };
  for (const card of cards) {
    routes[`GET cards/${card.id}`] = (): MemoryCardDetail => ({
      ...card,
      promptPreview: `[${card.track}] ${card.content}`,
      lineage: [
        {
          memoryId: card.id,
          sourceId: "source-17",
          relation: "derived",
          createdAt: 1,
          sharedWithIds: cards.filter((peer) => peer !== card).map((peer) => peer.id),
        },
      ],
    });
    routes[`PATCH cards/${card.id}`] = (_, body) => Object.assign(card, body);
  }
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      const method = init?.method ?? "GET";
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (method !== "GET") writes(method, url.pathname, body);
      const route = routes[`${method} ${url.pathname.replace(/^\/api\/memory\//, "")}`];
      if (!route) throw new Error(`Unexpected ${method} ${url.pathname}`);
      return Promise.resolve(route(url.searchParams, body)).then((result) =>
        result instanceof Response ? result : Response.json(result),
      );
    }),
  );
  const panel = (connected: boolean) => (
    <ServerProvider>
      <MemoryPanel
        workspaceId="ws-1"
        connected={connected}
        agents={agents}
        maximized={false}
        refreshToken={0}
        onLoadingChange={() => {}}
      />
    </ServerProvider>
  );
  const { rerender } = render(panel(true));
  const setConnected = (connected: boolean) => rerender(panel(connected));
  const socket = FakeSocket.instances[0];
  act(() => socket.open());
  return {
    cards,
    routes,
    writes,
    socket,
    setConnected,
    setAgent: (next: typeof lead) => {
      agents = [next];
      rerender(panel(true));
    },
  };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const change = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const choose = (label: string | RegExp, option: string | RegExp) => {
  const trigger = screen.getByLabelText(label);
  fireEvent.click(trigger);
  const listbox = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  fireEvent.click(within(listbox!).getByRole("option", { name: option }));
};
function expectMetric(label: string, value: string) {
  expect(screen.getByText(label).nextElementSibling?.textContent).toBe(value);
}

it("keeps session usage available without any library or trace requests when disabled", async () => {
  const { setConnected } = mountPanel(undefined, [], settings, {
    ...summary,
    memoryEnabled: false,
  });
  await screen.findByText("11.2k total");
  expect(screen.queryByRole("group", { name: "Memory library" })).toBeNull();
  expect(screen.getByText("enabled = true")).toBeTruthy();
  fireEvent.click(screen.getByTitle("Expand session tokens"));
  expectMetric("Prompt", "10.0k");
  setConnected(false);
  setConnected(true);
  click("Helper");
  await screen.findByText(/attribution paused/);
  expect(screen.queryByRole("alert")).toBeNull();
  for (const [url] of vi.mocked(fetch).mock.calls)
    expect(url).toMatch(/^\/api\/memory\/session-summary\?/);
});

it("rechecks availability before refreshing a previously enabled library on reconnect", async () => {
  const { routes, setConnected, setAgent } = mountPanel([{ ...lead, busy: true }]);
  await screen.findByText(rule.title);
  setConnected(false);
  vi.mocked(fetch).mockClear();
  const pending = deferred<SessionTokenSummaryResponse>();
  routes["GET session-summary"] = () => pending.promise;
  setConnected(true);
  // The reconnect snapshot settles a previously running turn before HTTP responds.
  setAgent({ ...lead, busy: false, state: "idle" });
  pending.resolve({ ...summary, memoryEnabled: false });
  await screen.findByText("enabled = true");
  expect(screen.queryByText(rule.title)).toBeNull();
  for (const [url] of vi.mocked(fetch).mock.calls)
    expect(url).toMatch(/^\/api\/memory\/session-summary\?/);
});

it("prefers live estimated occupancy, separates monitor usage and switches to unattributed usage without zeros", async () => {
  mountPanel();
  const tokens = within(screen.getByRole("region", { name: "Session tokens" }));
  await tokens.findByText("11.2k total");
  expect(tokens.getByText("75% cache")).toBeTruthy();
  expect(tokens.getByTitle("Expand session tokens").getAttribute("aria-expanded")).toBe("false");
  expect(tokens.queryByRole("group", { name: "Workspace agent" })).toBeNull();
  fireEvent.click(screen.getByTitle("Expand session tokens"));
  expect(tokens.getByText("32.0k / 128k (25%)")).toBeTruthy();
  expect(tokens.getByText("Estimated")).toBeTruthy();
  expectMetric("Total", "11.2k");
  expectMetric("Prompt", "10.0k");
  expectMetric("Cache Hit", "75.0%");
  expectMetric("Output", "1.2k");
  expect(tokens.getByText("Safety monitor tracked separately: 1 call (62 tokens)")).toBeTruthy();
  click("Helper");
  await tokens.findByText(/attribution paused to avoid miscounting/);
  expect(tokens.getByText("No active context window reading yet.")).toBeTruthy();
  expect(
    tokens.queryByText(/Estimated|Safety monitor|Total|Prompt|Cache Hit|Output|^0%?$/),
  ).toBeNull();
  click("Lead");
  expect(await tokens.findByText("11.2k")).toBeTruthy();
});

it("distinguishes explicitly unknown occupancy from an absent reading even with a server snapshot", async () => {
  mountPanel([{ ...lead, context: null }]);
  fireEvent.click(screen.getByTitle("Expand session tokens"));
  await screen.findByText("11.2k");
  expect(screen.getByText("Window unknown")).toBeTruthy();
  expect(screen.getByText("Context window occupancy is unknown for this turn.")).toBeTruthy();
  expect(screen.queryByText("Estimated")).toBeNull();
});

it("reports an empty session and opens the sandbox directly from Session Memory", async () => {
  mountPanel();
  const session = within(await screen.findByRole("region", { name: "Session memory" }));
  await session.findByText("No turns recorded yet.");
  expect(screen.queryByLabelText("Latest user turn")).toBeNull();
  fireEvent.click(session.getByRole("button", { name: "Try Sandbox" }));
  expect(screen.getByLabelText("Latest user turn")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Mode" })).toBeNull();
});

it("reloads current Core on live updates and reconnect and clears it on agent switch", async () => {
  const { routes, socket, setConnected } = mountPanel();
  const session = within(await screen.findByRole("region", { name: "Session memory" }));
  await session.findByText("No turns recorded yet.");
  let core = [fact];
  routes["GET sessions/ws-1/trace"] = (query) => ({
    workspaceId: "ws-1",
    agentId: query.get("agentId"),
    blockedIds: [],
    blockedTitles: {},
    turns: [],
    unsupported: query.get("agentId") === helper.id,
    core,
    coreUsage: { usedChars: 490, budgetChars: 500, overflowIds: ["overflow"] },
  });
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "trace_changed", workspaceId: "ws-1", agentId: lead.id },
    } satisfies ServerWsMessage),
  );
  fireEvent.click(await session.findByRole("button", { name: /Active Core 1/ }));
  await session.findByText(/Host OS/);
  expect(session.getByText("490 / 500 chars")).toBeTruthy();
  expect(session.getByText(/Outside the Core budget: overflow/)).toBeTruthy();
  setConnected(false);
  core = [{ ...fact, title: "Changed offline" }];
  setConnected(true);
  await session.findByText(/Changed offline/);
  fireEvent.click(screen.getByTitle("Expand session tokens"));
  click("Helper");
  const switched = within(screen.getByRole("region", { name: "Session memory" }));
  expect(switched.queryByText(/Changed offline/)).toBeNull();
  await switched.findByText("Recall is unavailable for this agent.");
  expect(switched.queryByText(/Active Core/)).toBeNull();
});

it("filters cards by track and core, opens provenance peers and discloses the model prompt", async () => {
  mountPanel();
  await screen.findByText(rule.title);
  expect(screen.getByText(fact.title)).toBeTruthy();
  choose("Filter memory cards", "Behavior");
  await waitFor(() => expect(screen.queryByText(fact.title)).toBeNull());
  expect(screen.getByText(rule.title)).toBeTruthy();
  choose("Filter memory cards", "Fact");
  await screen.findByText(fact.title);
  expect(screen.queryByText(rule.title)).toBeNull();
  choose("Filter memory cards", "Active");
  await screen.findByText(rule.title);
  choose("Filter memory cards", "Core");
  await waitFor(() => expect(screen.queryByText(rule.title)).toBeNull());
  expect(screen.getByText(fact.title)).toBeTruthy();
  choose("Filter memory cards", "Active");
  await screen.findByText(rule.title);
  click(/Review style/);
  // Both responsive layouts are mounted in jsdom; exercise the docked inspector.
  const detail = within(document.querySelector<HTMLElement>(".mem-card-inline-detail")!);
  await detail.findByText("On pull requests");
  expect(detail.getByText("Provenance lineage (1 source)")).toBeTruthy();
  expect(detail.getByText("source-17")).toBeTruthy();
  expect(detail.getByText("Shared with")).toBeTruthy();
  const preview = detail.getByRole("button", { name: /Model prompt preview/ });
  const prompt = `[behavior] ${rule.content}`;
  expect(detail.queryByText(prompt)).toBeNull();
  fireEvent.click(preview);
  expect(detail.getByText(prompt)).toBeTruthy();
  fireEvent.click(preview);
  expect(detail.queryByText(prompt)).toBeNull();
  fireEvent.click(detail.getByRole("button", { name: fact.id }));
  expect(await screen.findAllByText("On local hosts")).not.toHaveLength(0);
});

it("saves edited content with independent core and protection flags and reloads the detail", async () => {
  const { writes } = mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: /Review style/ }));
  const detail = within(document.querySelector<HTMLElement>(".mem-card-inline-detail")!);
  fireEvent.click(await detail.findByRole("button", { name: "Edit" }));
  const content = "Start reviews with blocking issues.";
  fireEvent.change(detail.getByLabelText("Memory content"), { target: { value: content } });
  const core = detail.getByRole<HTMLInputElement>("checkbox", { name: /Always-on Core/ });
  const protectedBox = detail.getByRole<HTMLInputElement>("checkbox", { name: /Protected/ });
  expect([core.checked, protectedBox.checked]).toEqual([false, true]);
  fireEvent.click(core);
  expect([core.checked, protectedBox.checked]).toEqual([true, true]);
  fireEvent.click(protectedBox);
  expect([core.checked, protectedBox.checked]).toEqual([true, false]);
  fireEvent.click(detail.getByRole("button", { name: "Save" }));
  await detail.findByText(content);
  expect(writes).toHaveBeenCalledWith(
    "PATCH",
    "/api/memory/cards/rule-1",
    expect.objectContaining({ content, alwaysOnCore: true, protected: false }),
  );
  expect(detail.getByRole("img", { name: "Core" })).toBeTruthy();
  expect(detail.queryByRole("img", { name: "Protected" })).toBeNull();
});

const preview: ImportDryRunResponse = {
  detectedFormat: "jsonl",
  totalRows: 3,
  validRows: 3,
  filteredOutRows: 0,
  invalidRows: [],
  countsByTrack: { behavior: 2, fact: 1 },
  countsByCategory: { preference_taste: 2, environment_infra: 1 },
  newCount: 2,
  updateCount: 0,
  unchangedCount: 1,
  protectedSkipCount: 0,
  existingDuplicateCount: 1,
  intraBatchDuplicateCount: 0,
  lineageEdgeCount: 4,
  distinctSourceCount: 2,
  missingSourceSentAtCount: 3,
  warnings: ["3 rows lack source timestamps"],
  sample: [],
};

it("previews pasted JSONL with unchanged records, tracks, lineage and warnings before committing the same payload", async () => {
  const { routes, writes } = mountPanel();
  const content = [
    { id: "a", category: "preference_taste", content: rule.content, source_ids: ["s1"] },
    { id: "b", category: "environment_infra", content: fact.content, source_ids: ["s1", "s2"] },
    { id: "c", category: "preference_taste", content: "Use lists.", source_ids: ["s2"] },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
  routes["POST import/dry-run"] = () => preview;
  routes["POST import/commit"] = (): ImportCommitResponse => ({
    ...preview,
    created: 2,
    updated: 0,
    unchanged: 1,
    protectedSkipped: 0,
    lineageEdgesRecorded: 3,
    jobId: "import-1",
    backfillJobId: null,
  });
  fireEvent.click(await screen.findByRole("button", { name: "Import" }));
  click("Paste or options");
  choose("Format", /^JSONL/);
  change("Paste payload", content);
  click("Dry-run preview");
  await screen.findByText("Dry-Run Preview (no changes written)");
  const payload = { content, options: { format: "jsonl", defaultTrack: "behavior" } };
  expect(writes.mock.calls).toEqual([["POST", "/api/memory/import/dry-run", payload]]);
  expectMetric("New cards", "2");
  expectMetric("Tracks", "2 B / 1 F");
  expectMetric("Will update", "0");
  expectMetric("Lineage edges", "4");
  expect(screen.getByText("2 distinct sources")).toBeTruthy();
  expect(screen.getByText("3 rows lack source timestamps")).toBeTruthy();
  click("Import cards");
  expect(screen.getByLabelText("Paste payload").matches(":disabled")).toBe(true);
  expect(
    within(screen.getByLabelText("Paste payload").closest("fieldset")!)
      .getByRole("button", { name: "Clear" })
      .matches(":disabled"),
  ).toBe(true);
  await screen.findByText("Import Complete");
  expect(writes).toHaveBeenLastCalledWith("POST", "/api/memory/import/commit", payload);
  expectMetric("Created", "2");
  expectMetric("Updated", "0");
  expect(screen.getByText("0 protected skipped · 1 unchanged")).toBeTruthy();
});

it("searches latest and recent turns, explains scores and replaces the preview with threshold suppression", async () => {
  const { routes, writes } = mountPanel();
  const renderedText = "[preference] Use concise reviews.";
  const result: RetrievalSandboxResponse = {
    hits: [
      {
        card: rule,
        finalScore: 0.823,
        ftsScore: 0.76,
        vectorScore: 0.91,
        recencyBoost: 0.032,
        mmrPenalty: 0.041,
        matchedViews: ["last_user_turn", "recent_3_turns"],
        matchedTerms: ["concise", "reviews"],
        renderedChars: renderedText.length,
        renderedText,
      },
    ],
    meta: {
      requestedMode: "auto",
      effectiveMode: "hybrid",
      usedVector: true,
      activeModelId: "local-e5",
      fallbackReason: null,
      viewsUsed: ["last_user_turn", "recent_3_turns"],
      totalActiveCandidates: 2,
      suppressedByThreshold: false,
      budgetChars: 1800,
      usedChars: renderedText.length,
      maxCards: 4,
      durationMs: 8,
    },
  };
  routes["POST sandbox/search"] = () => result;
  await screen.findByText(rule.title);
  click("Sandbox");
  change("Latest user turn", "  Write concise reviews  ");
  click("Conversation and mode");
  change(/Recent conversation turns/, "First review\n\n  Second review ");
  click("Run");
  const hit = within(await screen.findByRole("article"));
  expect(writes).toHaveBeenCalledWith("POST", "/api/memory/sandbox/search", {
    lastUserTurn: "Write concise reviews",
    recentTurns: ["First review", "Second review"],
    mode: "auto",
  });
  for (const text of [
    rule.title,
    "0.823",
    "Text 0.76",
    "Semantic 0.91",
    "Recency +0.032",
    "Diversity -0.041",
    "Latest turn",
    "Recent turns",
    "concise",
    "reviews",
  ]) {
    expect(hit.getByText(text)).toBeTruthy();
  }
  expect(hit.queryByText(renderedText)).toBeNull();
  click("Prompt preview");
  expect(hit.getByText(renderedText)).toBeTruthy();
  routes["POST sandbox/search"] = () => ({
    hits: [],
    meta: { ...result.meta, usedChars: 0, suppressedByThreshold: true },
  });
  change("Latest user turn", "Unrelated question");
  click("Run");
  await screen.findByText("No memories recalled — query stayed below the relevance threshold.");
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.queryByText(renderedText)).toBeNull();
});

function embeddingField(label: string | RegExp) {
  return within(screen.getByRole("group", { name: "Embedding" })).getByLabelText<HTMLInputElement>(
    label,
  );
}
function changeEmbedding(label: string | RegExp, value: string) {
  fireEvent.change(embeddingField(label), { target: { value } });
}

it("keeps the draft key while editing the endpoint and clears it when leaving remote mode", async () => {
  const { routes, writes } = mountPanel();
  const baseUrl = "https://new.example/v1";
  routes["PATCH settings"] = () => ({
    settings: {
      ...settings,
      embedderMode: "openai-compatible",
      openaiCompatible: { ...settings.openaiCompatible, baseUrl },
    },
    embedder: { ...embedder, mode: "openai-compatible" },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByRole("button", { name: "Local E5" });
  click("Remote Endpoint");
  changeEmbedding(/^API key/, "previous-endpoint-key");
  changeEmbedding("Endpoint Base URL", baseUrl);
  expect(embeddingField(/^API key/).value).toBe("previous-endpoint-key");
  expect(writes).not.toHaveBeenCalled();
  changeEmbedding(/^API key/, "unsaved-key");
  click("Local E5");
  click("Remote Endpoint");
  expect(embeddingField(/^API key/).value).toBe("");
  click("Save settings");
  await screen.findByText("Settings saved.");
  expect(writes.mock.lastCall?.[2]).toEqual({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl },
  });
});

it("switches embedding engines and displays the saved plaintext API key after saving settings", async () => {
  const { routes, writes } = mountPanel();
  const key = "test-only-embedding-key";
  const saved: MemorySettings = {
    ...settings,
    embedderMode: "openai-compatible",
    openaiCompatible: { ...settings.openaiCompatible, apiKey: key, hasApiKey: true },
  };
  routes["PATCH settings"] = () => ({
    settings: saved,
    embedder: { ...embedder, mode: saved.embedderMode },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByRole("button", { name: "Local E5" });
  expect(screen.queryByRole("spinbutton")).toBeNull();
  expect(screen.getByRole("textbox", { name: "Endpoint Base URL" })).toBeTruthy();
  expect(screen.getByText(/Up to 4 cards/)).toBeTruthy();
  click("Text only");
  expect(screen.getByText(/Offline full-text search/)).toBeTruthy();
  expect(screen.queryByLabelText("Multilingual ONNX model")).toBeNull();
  click("Local E5");
  click("Local model options");
  expect(screen.getByRole("textbox", { name: "Multilingual ONNX model" })).toBeTruthy();
  click("Remote Endpoint");
  expect(embeddingField(/^API key/).type).toBe("text");
  changeEmbedding(/^API key/, key);
  click("Save settings");
  await screen.findByText("Settings saved.");
  expect(writes).toHaveBeenCalledWith(
    "PATCH",
    "/api/memory/settings",
    expect.objectContaining({
      embedderMode: "openai-compatible",
      openaiCompatible: {
        apiKey: key,
      },
    }),
  );
  expect(embeddingField(/^API key/).value).toBe(key);
  click("Save settings");
  await screen.findByText("No settings changed.");
  expect(writes).toHaveBeenCalledTimes(1);
});

const job: MemoryJobSummary = {
  id: "job-1",
  kind: "embed_rebuild",
  status: "running",
  total: 2,
  processed: 0,
  failed: 0,
  detail: {},
  error: null,
  startedAt: 1,
  updatedAt: 1,
  finishedAt: null,
};

it("waits for another client's indexing target and refreshes its missing count", async () => {
  const { routes, socket, writes } = mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  const backfill = await screen.findByRole<HTMLButtonElement>("button", {
    name: "Backfill missing (0)",
  });
  const rebuild = screen.getByRole<HTMLButtonElement>("button", { name: /Rebuild all embeddings/ });
  expect(backfill.disabled).toBe(false);
  const remote = { ...settings, embedderMode: "openai-compatible" as const };
  const status = {
    ...embedder,
    mode: remote.embedderMode,
    activeModelId: "openai:https://example.com/v1:remote-e5",
  };
  const refresh = deferred<{
    settings: MemorySettings;
    embedder: EmbedderRuntimeStatus;
  }>();
  routes["GET settings"] = () => refresh.promise;
  routes["GET stats"] = () => ({
    ...stats,
    activeModelId: status.activeModelId,
    embeddedForActiveModel: 0,
    pendingEmbeddings: 2,
  });
  routes["POST embedder/rebuild"] = () => ({ job: { ...job, kind: "embed_backfill" } });
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "embedder_status", status },
    } satisfies ServerWsMessage),
  );
  expect(backfill.disabled).toBe(true);
  expect(rebuild.disabled).toBe(true);
  fireEvent.click(backfill);
  expect(writes).not.toHaveBeenCalled();
  expect(screen.getByText("Syncing active engine…")).toBeTruthy();
  refresh.resolve({ settings: remote, embedder: status });
  await screen.findByText("Target: Remote endpoint (remote-e5 · https://example.com/v1)");
  await screen.findByText("Backfill missing (2)");
  await waitFor(() => expect(backfill.disabled).toBe(false));
  change("Embedding model", "another-model");
  expect(backfill.disabled).toBe(true);
  expect(rebuild.disabled).toBe(true);
  change("Embedding model", "remote-e5");
  fireEvent.click(backfill);
  expect(writes).not.toHaveBeenCalled();
  click("Send cards");
  await screen.findByText("Backfilling 0 / 2");
  expect(writes).toHaveBeenCalledWith("POST", "/api/memory/embedder/rebuild", {
    mode: "backfill",
    expectedMode: remote.embedderMode,
    expectedModelId: status.activeModelId,
  });
  click("Import");
  expect(screen.getByText(/Imports stay local.*Settings → Vector Index/)).toBeTruthy();
});

it("uses Sandbox backfill consent and requires a fresh Sleep preview when vectors change", async () => {
  const remote = { ...settings.openaiCompatible, mode: "openai-compatible" as const };
  const config = {
    ...settings,
    embedderMode: remote.mode,
    sleep: { ...settings.sleep, synthesizer: remote },
  };
  const { routes, socket, writes } = mountPanel(undefined, [], config);
  let indexed = 339;
  routes["GET stats"] = () => ({
    ...stats,
    activeCards: 350,
    embeddedForActiveModel: indexed,
    pendingEmbeddings: 350 - indexed,
  });
  routes["POST sleep/dry-run"] = () => ({
    jobId: "preview",
    dryRun: true,
    status: "completed",
    clustersFound: indexed < 350 ? 0 : 1,
    unindexedBehaviors: 350 - indexed,
    behaviorMerges: [],
    factDiffs: [],
  });
  const backfill: MemoryJobSummary = {
    ...job,
    kind: "embed_backfill",
    total: 11,
    detail: { modelId: embedder.activeModelId, mode: remote.mode },
  };
  routes["POST embedder/rebuild"] = () => ({ job: backfill });
  await screen.findByText(rule.title);
  click("Sandbox");
  await screen.findByText("Vectors 339/350 · 11 pending");
  click("Local preview");
  await screen.findByText(/11 unindexed Behavior cards/);
  const draft = screen.getByRole<HTMLButtonElement>("button", { name: "Generate paid draft" });
  expect(draft.disabled).toBe(true);
  click("Index now");
  expect(screen.getByRole("dialog").textContent).toContain("11 missing or outdated active cards");
  expect(writes).not.toHaveBeenCalledWith(
    "POST",
    "/api/memory/embedder/rebuild",
    expect.anything(),
  );
  click("Send cards");
  await screen.findByRole("button", { name: "Indexing…" });
  expect(writes).toHaveBeenCalledWith("POST", "/api/memory/embedder/rebuild", {
    mode: "backfill",
    expectedMode: remote.mode,
    expectedModelId: embedder.activeModelId,
  });
  indexed = 350;
  act(() =>
    socket.receive({
      type: "memory_event",
      event: {
        kind: "job_progress",
        job: { ...backfill, status: "completed", processed: 11, updatedAt: 2, finishedAt: 2 },
      },
    } satisfies ServerWsMessage),
  );
  await screen.findByText("Vector coverage changed. Run a fresh local preview.");
  expect(draft.disabled).toBe(true);
  click("Local preview");
  await waitFor(() => expect(draft.disabled).toBe(false));
  click("Generate paid draft");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Generate draft" }).disabled).toBe(
    false,
  );
  // The library changed even though the refreshed vector count is the same.
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "cards_changed", reason: "embeddings_updated" },
    } satisfies ServerWsMessage),
  );
  const confirmation = within(screen.getByRole("dialog"));
  await confirmation.findByText("Vector coverage changed. Run a fresh local preview.");
  expect(
    confirmation.getByRole<HTMLButtonElement>("button", { name: "Generate draft" }).disabled,
  ).toBe(true);
  expect(writes).not.toHaveBeenCalledWith("POST", "/api/memory/sleep/run", expect.anything());
});

it("shows Channel B indexing progress until refreshed coverage confirms indexed cards", async () => {
  const { routes, socket } = mountPanel();
  const emit = (next: MemoryJobSummary) =>
    act(() =>
      socket.receive({
        type: "memory_event",
        event: { kind: "job_progress", job: next },
      } satisfies ServerWsMessage),
    );
  const pending = deferred<MemoryStats>();
  const backfill: MemoryJobSummary = {
    ...job,
    kind: "embed_backfill",
    total: 3,
    processed: 1,
    detail: { modelId: embedder.activeModelId },
  };
  await screen.findByText(rule.title);
  click("Import");
  await screen.findByText(/Saved distiller/);
  routes["GET stats"] = () => pending.promise;
  emit({
    ...job,
    id: "channel",
    kind: "channel_b",
    status: "completed",
    detail: { cardsCreated: 3 },
  });
  await screen.findByText("3 cards · checking index…");
  expect(screen.queryByText("3 cards · indexed")).toBeNull();
  emit(backfill);
  await screen.findByText("3 cards · indexing… (1/3)");
  emit({ ...backfill, status: "completed", processed: 3, updatedAt: 2, finishedAt: 2 });
  expect(screen.queryByText("3 cards · indexed")).toBeNull();
  pending.resolve({ ...stats, activeCards: 5, embeddedForActiveModel: 5 });
  await screen.findByText("3 cards · indexed");
});

it("blocks indexing across same-engine model changes and ignores a superseded settings response", async () => {
  const { routes, socket } = mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  const backfill = await screen.findByRole<HTMLButtonElement>("button", {
    name: /Backfill missing/,
  });
  const switchModel = (modelId: string) => {
    const status = { ...embedder, activeModelId: `local-onnx:${modelId}` };
    act(() =>
      socket.receive({
        type: "memory_event",
        event: { kind: "embedder_status", status },
      } satisfies ServerWsMessage),
    );
    return {
      settings: { ...settings, localOnnx: { ...settings.localOnnx, modelId } },
      embedder: status,
    };
  };
  const first = deferred<ReturnType<typeof switchModel>>();
  const second = deferred<ReturnType<typeof switchModel>>();
  routes["GET settings"] = () => first.promise;
  const old = switchModel("old");
  expect(backfill.disabled).toBe(true);
  routes["GET settings"] = () => second.promise;
  const coverage = deferred<MemoryStats>();
  routes["GET stats"] = () => coverage.promise;
  const latest = switchModel("latest");
  second.resolve(latest);
  click("Local model options");
  await screen.findByDisplayValue("latest");
  await act(async () => {
    first.resolve(old);
    await first.promise;
  });
  expect(screen.getByText("Target: Local ONNX (latest)")).toBeTruthy();
  expect(backfill.disabled).toBe(true);
  coverage.resolve({ ...stats, activeModelId: latest.embedder.activeModelId });
  await waitFor(() => expect(backfill.disabled).toBe(false));
});

it.each(["completed", "missing"])("clears a %s rebuild on reconnect", async (state) => {
  const { routes, setConnected } = mountPanel(undefined, [job]);
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByText("Rebuilding 0 / 2");
  setConnected(false);
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  expect(document.querySelector(".mem-progress-fill")).toBeTruthy();
  const rebuild = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Rebuild all embeddings (2)" });
  expect(rebuild().disabled).toBe(true);

  const completed = { ...job, status: "completed", processed: 2, updatedAt: 2, finishedAt: 2 };
  routes["GET jobs"] = () => ({ jobs: state === "completed" ? [completed] : [] });
  setConnected(true);
  await waitFor(() => expect(rebuild().disabled).toBe(false));
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(document.querySelector(".mem-progress-fill")).toBeNull();
});

it("keeps replacement rebuild progress and cancels it by ID after a late cancellation", async () => {
  const { routes, writes, socket } = mountPanel();
  routes["POST embedder/rebuild"] = () => ({ job });
  const replacement = { ...job, id: "job-2", startedAt: 2, updatedAt: 2, processed: 1 };
  routes["POST jobs/job-2/cancel"] = () => ({ job: { ...replacement, status: "cancelled" } });
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByText("Loaded in worker");
  click("Rebuild all embeddings (2)");
  await screen.findByText("Rebuilding 0 / 2");
  expect(writes).toHaveBeenCalledWith("POST", "/api/memory/embedder/rebuild", {
    mode: "rebuild",
    expectedMode: settings.embedderMode,
    expectedModelId: embedder.activeModelId,
  });
  const progress = () => document.querySelector<HTMLElement>(".mem-progress-fill")?.style.width;
  expect(progress()).toBe("0%");
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "job_progress", job: replacement },
    } satisfies ServerWsMessage),
  );
  await screen.findByText("Rebuilding 1 / 2");
  expect(progress()).toBe("50%");
  act(() =>
    socket.receive({
      type: "memory_event",
      event: {
        kind: "job_progress",
        job: { ...job, status: "cancelled", updatedAt: 3, finishedAt: 3 },
      },
    } satisfies ServerWsMessage),
  );
  expect(progress()).toBe("50%");
  click("Cancel");
  expect(writes).toHaveBeenLastCalledWith("POST", "/api/memory/jobs/job-2/cancel", undefined);
});

it("keeps a completed rebuild finished when its running start response arrives late", async () => {
  const { routes, socket } = mountPanel();
  const running = { ...job, id: "job-2" };
  const start = deferred<{ job: MemoryJobSummary }>();
  routes["POST embedder/rebuild"] = () => start.promise;
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  const rebuild = await screen.findByRole<HTMLButtonElement>("button", {
    name: "Rebuild all embeddings (2)",
  });
  fireEvent.click(rebuild);
  expect(rebuild.disabled).toBe(true);
  act(() =>
    socket.receive({
      type: "memory_event",
      event: {
        kind: "job_progress",
        job: { ...running, status: "completed", processed: 2, updatedAt: 2, finishedAt: 2 },
      },
    } satisfies ServerWsMessage),
  );
  await act(async () => {
    start.resolve({ job: running });
    await Promise.resolve();
  });
  expect(rebuild.disabled).toBe(false);
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
});

function inlineDetail() {
  return within(document.querySelector<HTMLElement>(".mem-card-inline-detail")!);
}

async function openBeforeCorrection() {
  const { cards, socket, writes, routes } = mountPanel();
  Object.assign(cards[0], { version: 1, protected: false, content: "Old review policy." });
  fireEvent.click(await screen.findByRole("button", { name: /Review style/ }));
  const pane = inlineDetail();
  await pane.findByText("Old review policy.");
  const correct = () => {
    Object.assign(cards[0], rule);
    act(() =>
      socket.receive({
        type: "memory_event",
        event: { kind: "cards_changed", reason: "patch" },
      } satisfies ServerWsMessage),
    );
  };
  return { pane, correct, writes, routes };
}

it("dates a historical card by its observed source even when its date range is blank", async () => {
  const { cards } = mountPanel();
  Object.assign(cards[1], { asOfRange: " ", sourceSentAt: "1700000000" });
  const row = await screen.findByRole("button", { name: /Host OS/ });
  const observed = new Date(1700000000000).toLocaleDateString();
  expect(within(row).getByTitle("Observed").textContent).toBe(observed);
  fireEvent.click(row);
  await inlineDetail().findByText(`Observed ${observed}`);
});

it("refreshes idle detail and the expanded preview before a Core-only save", async () => {
  const { pane, correct, writes } = await openBeforeCorrection();
  fireEvent.click(pane.getByRole("button", { name: /Model prompt preview/ }));
  correct();
  await pane.findByText(rule.content);
  expect(pane.getByText(`[behavior] ${rule.content}`)).toBeTruthy();
  expect(pane.getByRole("img", { name: "Protected" })).toBeTruthy();
  fireEvent.click(pane.getByRole("button", { name: "Edit" }));
  fireEvent.click(pane.getByLabelText(/^Always-on Core/));
  fireEvent.click(pane.getByText("Save"));
  await pane.findByRole("img", { name: "Core" });
  expect(writes.mock.calls).toEqual([
    ["PATCH", "/api/memory/cards/rule-1", { alwaysOnCore: true, expectedVersion: 2 }],
  ]);
});

it("preserves a draft through an external correction and a 409 until Reload latest", async () => {
  const { pane, correct, writes, routes } = await openBeforeCorrection();
  routes["PATCH cards/rule-1"] = () =>
    Response.json({ error: "Card version conflict" }, { status: 409 });
  fireEvent.click(pane.getByRole("button", { name: "Edit" }));
  const draft = "  My draft  ";
  fireEvent.change(pane.getByLabelText("Memory content"), { target: { value: draft } });
  correct();
  await pane.findByText(/This card was updated elsewhere/);
  expect(pane.getByRole("button", { name: "Reload latest" })).toBeTruthy();
  expect(pane.getByLabelText<HTMLTextAreaElement>("Memory content").value).toBe(draft);
  fireEvent.click(pane.getByText("Save"));
  await pane.findByText("Card version conflict");
  expect(writes.mock.lastCall?.[2]).toEqual({ content: draft.trim(), expectedVersion: 1 });
  expect(pane.getByLabelText<HTMLTextAreaElement>("Memory content").value).toBe(draft);
  fireEvent.click(pane.getByRole("button", { name: "Reload latest" }));
  await pane.findByText(rule.content);
  expect(pane.queryByRole("button", { name: "Reload latest" })).toBeNull();
  expect(pane.queryByLabelText("Memory content")).toBeNull();
});

it("skips unchanged edits and versions archive requests", async () => {
  const { pane, writes } = await openBeforeCorrection();
  fireEvent.click(pane.getByRole("button", { name: "Edit" }));
  fireEvent.click(pane.getByText("Save"));
  expect(writes).not.toHaveBeenCalled();
  fireEvent.click(pane.getByRole("button", { name: "Archive" }));
  await pane.findByRole("button", { name: "Restore" });
  expect(writes.mock.lastCall?.[2]).toEqual({ status: "archived", expectedVersion: 1 });
});

it("confirms permanent deletion in card detail, handles rejection, and clears only the deleted selection", async () => {
  const { cards, routes, writes } = mountPanel();
  const remove = vi.fn((query: URLSearchParams) => query.get("hard"));
  const card = await screen.findByRole("button", { name: /Review style/ });
  fireEvent.click(card);
  const pane = inlineDetail();
  const opener = await pane.findByRole("button", { name: "Delete permanently" });
  const confirm = () => {
    fireEvent.click(opener);
    return within(screen.getByRole("dialog", { name: "Delete memory card permanently?" }));
  };
  let dialog = confirm();
  expect(dialog.getByText(/Review style.*all sessions.*cannot be undone/)).toBeTruthy();
  expect(document.activeElement).toBe(dialog.getByRole("button", { name: "Cancel" }));
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(writes).not.toHaveBeenCalled();

  routes["DELETE cards/rule-1"] = (query) => {
    remove(query);
    return Response.json({ error: "Storage unavailable" }, { status: 503 });
  };
  dialog = confirm();
  fireEvent.click(dialog.getByRole("button", { name: "Delete permanently" }));
  expect((await pane.findByRole("alert")).textContent).toContain("Storage unavailable");
  expect(document.activeElement).toBe(opener);
  expect(card.getAttribute("aria-expanded")).toBe("true");

  routes["DELETE cards/rule-1"] = (query) => {
    remove(query);
    cards.shift();
    return { ok: true };
  };
  dialog = confirm();
  const action = dialog.getByRole("button", { name: "Delete permanently" });
  fireEvent.click(action);
  fireEvent.click(action);
  await screen.findByText("Deleted “Review style” permanently.");
  expect(remove.mock.calls.map(([query]) => query.get("hard"))).toEqual(["1", "1"]);
  expect(screen.queryByRole("button", { name: /Review style/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Host OS/ }).getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search memories" }));
});

it("does not send a permanent delete when card detail changed without a live update", async () => {
  const { cards, writes } = mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: /Review style/ }));
  const pane = inlineDetail();
  fireEvent.click(await pane.findByRole("button", { name: "Delete permanently" }));
  Object.assign(cards[0], { version: rule.version + 1, content: "Revised rule." });
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Delete permanently" }),
  );
  await pane.findByText(/The card changed/);
  expect(writes).not.toHaveBeenCalled();
  await pane.findByText("Revised rule.");
});

it("returns to the previous page when quick archive empties the last page", async () => {
  const { routes, cards } = mountPanel();
  const firstPage = Array.from({ length: 10 }, (_, index) => ({
    ...fact,
    id: `note-${index}`,
    title: `Note ${index}`,
  }));
  routes["GET cards"] = (query) => {
    const offset = Number(query.get("offset"));
    const list = [...firstPage, cards[0]].filter((card) => card.status === query.get("status"));
    return { cards: list.slice(offset, offset + Number(query.get("limit"))), total: list.length };
  };
  fireEvent.click(await screen.findByRole("button", { name: "Next" }));
  fireEvent.click(await screen.findByTitle(`Archive ${rule.title}`));
  await screen.findByText("Note 0");
  expect(screen.getByText("Note 9")).toBeTruthy();
  expect(screen.queryByText(rule.title)).toBeNull();
});

it("shows a quick archive conflict on the affected card and reloads without retrying the write", async () => {
  const { routes, writes, cards } = mountPanel();
  routes["PATCH cards/rule-1"] = () =>
    Response.json({ error: "Card version conflict" }, { status: 409 });
  const archive = await screen.findByTitle(`Archive ${rule.title}`);
  fireEvent.click(archive);
  const row = within(archive.closest<HTMLElement>(".mem-card-wrap")!);
  expect((await row.findByRole("alert")).textContent).toContain("Card version conflict");
  Object.assign(cards[0], { title: "Updated review style", version: rule.version + 1 });
  fireEvent.click(row.getByRole("button", { name: "Reload list" }));
  await row.findByText("Updated review style");
  expect(row.queryByRole("alert")).toBeNull();
  expect(writes.mock.calls).toEqual([
    ["PATCH", "/api/memory/cards/rule-1", { status: "archived", expectedVersion: rule.version }],
  ]);
});

it.each([false, true])("edits an unprotected card with explicit opt-out: %s", async (optOut) => {
  const { writes } = mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: /Host OS/ }));
  const pane = inlineDetail();
  fireEvent.click(await pane.findByRole("button", { name: "Edit" }));
  const box = pane.getByLabelText<HTMLInputElement>(/^Protected/);
  expect(box.checked).toBe(false);
  fireEvent.change(pane.getByLabelText("Memory content"), { target: { value: "Linux host" } });
  expect(box.checked).toBe(true);
  if (optOut) fireEvent.click(box);
  fireEvent.click(pane.getByText("Save"));
  await pane.findByText("Linux host");
  const patch = writes.mock.lastCall?.[2];
  expect(patch).toMatchObject({ expectedVersion: fact.version, content: "Linux host" });
  expect(patch).not.toHaveProperty("alwaysOnCore");
  if (optOut) expect(patch).toHaveProperty("protected", false);
  else expect(patch).not.toHaveProperty("protected");
});

it("discards content and checkbox drafts on Cancel", async () => {
  mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: /Host OS/ }));
  const pane = inlineDetail();
  fireEvent.click(await pane.findByRole("button", { name: "Edit" }));
  fireEvent.change(pane.getByLabelText("Memory content"), { target: { value: "discard me" } });
  fireEvent.click(pane.getByLabelText(/^Protected/));
  fireEvent.click(pane.getByText("Cancel"));
  fireEvent.click(pane.getByRole("button", { name: "Edit" }));
  expect(pane.getByDisplayValue(fact.content)).toBeTruthy();
  expect(pane.getByLabelText<HTMLInputElement>(/^Protected/).checked).toBe(false);
  expect(pane.getByLabelText("Category").textContent).toBe("Environment & Infra");
  expect(pane.getByLabelText(/^Always-on Core/)).toBeTruthy();
});

it.each([false, true])("ignores a late first card GET (after save: %s)", async (afterSave) => {
  const { routes, writes } = mountPanel();
  const pending = deferred<void>();
  const getRule = routes["GET cards/rule-1"];
  routes["GET cards/rule-1"] = (query, body) => pending.promise.then(() => getRule(query, body));
  fireEvent.click(await screen.findByRole("button", { name: /Review style/ }));
  click(/Host OS/);
  const pane = inlineDetail();
  await pane.findByText(fact.content);
  const release = async () =>
    act(async () => {
      pending.resolve();
      await pending.promise;
    });
  if (!afterSave) await release();
  fireEvent.click(pane.getByRole("button", { name: "Edit" }));
  fireEvent.change(pane.getByLabelText("Memory content"), { target: { value: "New host" } });
  fireEvent.click(pane.getByText("Save"));
  expect(writes.mock.lastCall?.[1]).toBe("/api/memory/cards/fact-2");
  await pane.findByText("New host");
  if (afterSave) await release();
  expect(pane.getByText("New host")).toBeTruthy();
});

it("keeps a filtered-out lineage peer readable and dismissible inline", async () => {
  mountPanel();
  await screen.findByText(fact.title);
  choose("Filter memory cards", "Behavior");
  await waitFor(() => expect(screen.queryByText(fact.title)).toBeNull());
  click(/Review style/);
  fireEvent.click(await inlineDetail().findByText(fact.id));
  const detached = await screen.findByText("Viewing linked card");
  const pane = within(detached.closest<HTMLElement>(".mem-cards-list .mem-card-detached-detail")!);
  expect(await pane.findByText(fact.content)).toBeTruthy();
  fireEvent.click(pane.getByRole("button", { name: "Close" }));
  expect(document.querySelector(".mem-card-detached-detail")).toBeNull();
});

it("invalidates previews on payload and option changes, including a pending dry run", async () => {
  const { routes, writes } = mountPanel();
  routes["POST import/dry-run"] = () => preview;
  fireEvent.click(await screen.findByRole("button", { name: "Import" }));
  click("Paste or options");
  change("Paste payload", "Alpha");
  for (const edit of [
    () => change("Paste payload", "Delta"),
    () => choose("Format", "Markdown sections"),
    () => choose("Default track", "Fact"),
    () => click("Core Rule"),
    () => fireEvent.click(screen.getByLabelText(/Mark imported/)),
  ]) {
    click("Dry-run preview");
    await screen.findByText("New cards");
    edit();
    expect(screen.queryByText("New cards")).toBeNull();
  }
  const pending = deferred<ImportDryRunResponse>();
  routes["POST import/dry-run"] = () => pending.promise;
  click("Dry-run preview");
  expect(writes.mock.lastCall?.[2]).toMatchObject({
    content: "Delta",
    options: { includeCategories: ["core_rule"], alwaysOnCore: true },
  });
  change("Paste payload", "Beta");
  await act(async () => {
    pending.resolve(preview);
    await pending.promise;
  });
  expect(screen.queryByText("New cards")).toBeNull();
});

it("distinguishes updates, unchanged records and protected skips in the import preview", async () => {
  const { routes } = mountPanel();
  routes["POST import/dry-run"] = (): ImportDryRunResponse => ({
    ...preview,
    validRows: 4,
    totalRows: 4,
    newCount: 1,
    existingDuplicateCount: 3,
    updateCount: 1,
    protectedSkipCount: 1,
    sample: (["create", "update", "unchanged", "protected_skip"] as const).map((action, i) => ({
      ...rule,
      importRecordKey: String(i),
      action,
      contentPreview: rule.content,
      missingSourceSentAt: false,
    })),
  });
  fireEvent.click(await screen.findByRole("button", { name: "Import" }));
  click("Paste or options");
  change("Paste payload", "Alpha");
  click("Dry-run preview");
  await screen.findByText("New cards");
  expect(screen.queryByText("Duplicates")).toBeNull();
  expectMetric("Will update", "1");
  expect(screen.getByText("1 protected skipped · 1 unchanged")).toBeTruthy();
  for (const label of ["New", "Update", "Unchanged", "Protected skip"])
    expect(screen.getByText(label)).toBeTruthy();
});

it("keeps remote indexing explicit and shows the target and library scope", async () => {
  const { routes, writes } = mountPanel(undefined, [], {
    ...settings,
    embedderMode: "openai-compatible",
  });
  routes["POST import/commit"] = () => ({
    ...preview,
    created: 2,
    updated: 0,
    protectedSkipped: 0,
    unchanged: 1,
  });
  await screen.findByText(rule.title);
  click("Import");
  expect(screen.getByText(/Imports stay local.*Settings → Vector Index/)).toBeTruthy();
  routes["POST import/dry-run"] = () => preview;
  click("Paste or options");
  change("Paste payload", "Alpha");
  click("Dry-run preview");
  await screen.findByText("New cards");
  click("Import cards");
  await screen.findByText("Import Complete");
  expect(writes.mock.lastCall?.[2]).toEqual({
    content: "Alpha",
    options: { format: "auto", defaultTrack: "behavior" },
  });
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  expect(
    screen.getByText("Target: Remote endpoint (remote-e5 · https://example.com/v1)"),
  ).toBeTruthy();
  expect(screen.getByText("Backfill missing (0)")).toBeTruthy();
  expect(screen.getByText("Rebuild all embeddings (2)")).toBeTruthy();
});

it("refreshes totals only on settlement and drops stale usage and context immediately on Clear", async () => {
  const context = { tokens: 512, window: 1024 };
  const idle = { ...lead, context, busy: false, state: "idle" as const };
  const snapshot = (total: number) => ({
    ...summary,
    agents: [
      {
        ...summary.agents[0],
        liveContext: context,
        conversation: { ...summary.agents[0].conversation!, total },
      },
    ],
  });
  const { routes, setAgent } = mountPanel([idle], [], settings, snapshot(550));
  await screen.findByText("550 total");
  const getSummary = vi.fn(() => snapshot(1100));
  routes["GET session-summary"] = getSummary;
  setAgent({ ...idle, busy: true });
  setAgent({ ...idle, busy: true, context: { ...context, tokens: 600 } });
  expect(getSummary).not.toHaveBeenCalled();
  setAgent(idle);
  expect(getSummary).toHaveBeenCalledTimes(1);
  await screen.findByText("1.1k total");
  expect(screen.getByText("512 / 1.0k (50%)")).toBeTruthy();
  const pending = deferred<void>();
  const clear = vi.fn(() =>
    pending.promise.then(() => ({
      ...summary,
      agents: [
        {
          ...summary.agents[0],
          liveContext: context,
          conversation: null,
          accountingStatus: "missing",
        },
      ],
    })),
  );
  routes["GET session-summary"] = clear;
  setAgent({ ...idle, context: undefined });
  expect(screen.queryByText(/512 \/|^550 total$|^1\.1k total$/)).toBeNull();
  expect(clear).toHaveBeenCalledTimes(1);
  pending.resolve();
  fireEvent.click(screen.getByTitle("Expand session tokens"));
  await screen.findByText(/No ledger entries/);
  expect(screen.queryByText(/512 \//)).toBeNull();
});

it("keeps an unsaved key editable when a cross-client refresh switches remote endpoints", async () => {
  const endpointA: MemorySettings = {
    ...settings,
    embedderMode: "openai-compatible",
    openaiCompatible: {
      ...settings.openaiCompatible,
      baseUrl: "https://endpoint-a.example/v1",
      model: "model-a",
    },
  };
  const endpointB: MemorySettings = {
    ...endpointA,
    openaiCompatible: {
      ...endpointA.openaiCompatible,
      baseUrl: "https://endpoint-b.example/v1",
      model: "model-b",
    },
  };
  const { routes, writes, socket } = mountPanel(undefined, [], endpointA);
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByDisplayValue("https://endpoint-a.example/v1");
  changeEmbedding(/^API key/, "endpoint-a-secret");
  expect(embeddingField(/^API key/).value).toBe("endpoint-a-secret");

  const statusB: EmbedderRuntimeStatus = {
    ...embedder,
    mode: "openai-compatible",
    activeModelId: "openai:model-b",
  };
  routes["GET settings"] = () => ({ settings: endpointB, embedder: statusB });
  routes["PATCH settings"] = () => ({ settings: endpointB, embedder: statusB });
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "embedder_status", status: statusB },
    } satisfies ServerWsMessage),
  );
  await screen.findByDisplayValue("https://endpoint-b.example/v1");
  expect(embeddingField(/^API key/).value).toBe("endpoint-a-secret");
  expect(writes).not.toHaveBeenCalled();
  changeEmbedding(/^API key/, "");
  changeEmbedding("Fallback env variable", "OTHER_EMBED_KEY");
  click("Save settings");
  await screen.findByText("Settings saved.");
  expect(writes.mock.lastCall?.[2]).not.toHaveProperty("openaiCompatible.apiKey");
});

it("refetches authoritative settings instead of letting a late save overwrite a newer live target", async () => {
  const { routes, socket } = mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByRole("button", { name: "Local E5" });

  const saveDeferred = deferred<{
    settings: MemorySettings;
    embedder: EmbedderRuntimeStatus;
  }>();
  routes["PATCH settings"] = () => saveDeferred.promise;

  const remoteSettings: MemorySettings = {
    ...settings,
    embedderMode: "openai-compatible",
    openaiCompatible: {
      ...settings.openaiCompatible,
      baseUrl: "https://remote-winner.example/v1",
      model: "remote-winner",
    },
  };
  const remoteStatus: EmbedderRuntimeStatus = {
    ...embedder,
    mode: "openai-compatible",
    activeModelId: "openai:remote-winner",
  };
  const staleSaveSettings: MemorySettings = {
    ...settings,
    localOnnx: { ...settings.localOnnx, modelId: "local-stale" },
  };
  const staleSaveStatus: EmbedderRuntimeStatus = {
    ...embedder,
    mode: "local-onnx",
    activeModelId: "local-stale",
  };

  click("Local model options");
  change("Multilingual ONNX model", "local-stale");
  click("Save settings");

  // Another client switches to remote-winner while our PATCH is still in flight.
  routes["GET settings"] = () => ({ settings: remoteSettings, embedder: remoteStatus });
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "embedder_status", status: remoteStatus },
    } satisfies ServerWsMessage),
  );
  await screen.findByText(
    "Target: Remote endpoint (remote-winner · https://remote-winner.example/v1)",
  );

  // Now our stale local-stale PATCH resolves late; it must NOT overwrite remote-winner!
  await act(async () => {
    saveDeferred.resolve({ settings: staleSaveSettings, embedder: staleSaveStatus });
    await saveDeferred.promise;
  });
  await screen.findByText(
    "Target: Remote endpoint (remote-winner · https://remote-winner.example/v1)",
  );
  expect(screen.queryByText(/Target: Local ONNX/)).toBeNull();
});

it("refreshes stale detail when cancelling or saving an unchanged edit after an external update", async () => {
  const { routes, socket } = mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: /Review style/ }));
  const pane = inlineDetail();
  await pane.findByText("On pull requests");
  fireEvent.click(pane.getByRole("button", { name: "Edit" }));

  // External client updates rule-1 to v3 while edit is open.
  const updatedRule: MemoryCardDetail = {
    ...rule,
    version: 3,
    content: "Updated externally to v3.",
    promptPreview: "[behavior] Updated externally to v3.",
    lineage: [],
  };
  routes["GET cards/rule-1"] = () => updatedRule;
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "cards_changed", reason: "patch" },
    } satisfies ServerWsMessage),
  );
  await pane.findByText(/updated elsewhere/i);

  // Cancel must refresh detail to v3 instead of silently dropping the stale notice over v2.
  fireEvent.click(pane.getByRole("button", { name: "Cancel" }));
  await pane.findByText("Updated externally to v3.");
  expect(pane.getByText("Version 3")).toBeTruthy();

  // Also verify saving an unchanged draft after another external update refreshes to v4.
  fireEvent.click(pane.getByRole("button", { name: "Edit" }));
  const v4Rule: MemoryCardDetail = {
    ...updatedRule,
    version: 4,
    content: "Updated externally to v4.",
    promptPreview: "[behavior] Updated externally to v4.",
  };
  routes["GET cards/rule-1"] = () => v4Rule;
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "cards_changed", reason: "patch" },
    } satisfies ServerWsMessage),
  );
  await pane.findByText(/updated elsewhere/i);
  fireEvent.click(pane.getByRole("button", { name: "Save" }));
  await pane.findByText("Updated externally to v4.");
  expect(pane.getByText("Version 4")).toBeTruthy();
});

it("saves only the chosen remote roles and shared connection, preserving draft fields through folds, tabs and refresh", async () => {
  const { routes, writes, setConnected } = mountPanel();
  const baseUrl = "https://provider.example/v1";
  const saved = {
    ...settings,
    shared: { ...shared, baseUrl, apiKey: "draft-token", hasApiKey: true },
    sleep: {
      ...settings.sleep,
      synthesizer: { ...role, model: "chat", mode: "openai-compatible" },
    },
  };
  routes["PATCH settings"] = () => ({ settings: saved, embedder });
  await screen.findByText(rule.title);
  click("Settings");
  change("Endpoint Base URL", baseUrl);
  change(/^API key/, "draft-token");
  fireEvent.click(screen.getByLabelText("Remote Sleep"));
  change("Sleep model", "chat");
  click(/Shared connection · Sleep/);
  fireEvent.click(screen.getByLabelText("Use a custom connection"));
  const sleep = within(screen.getByRole("group", { name: "Sleep" }));
  expect(sleep.getByLabelText<HTMLInputElement>("Endpoint Base URL").value).toBe("");
  expect(sleep.getByLabelText<HTMLInputElement>(/^API key/).value).toBe("");
  fireEvent.change(sleep.getByLabelText(/^API key/), { target: { value: "custom-key" } });
  click(/Custom connection · Sleep/);
  click("Import");
  setConnected(false);
  setConnected(true);
  await screen.findByText(/Saved distiller/);
  click("Settings");
  click(/Custom connection · Sleep/);
  expect(sleep.getByLabelText<HTMLInputElement>(/^API key/).value).toBe("custom-key");
  fireEvent.click(screen.getByLabelText("Use a custom connection"));
  click("Save settings");
  await screen.findByText("Settings saved.");
  expect(writes.mock.lastCall?.[2]).toEqual({
    shared: { baseUrl, apiKey: "draft-token" },
    sleep: { synthesizer: { mode: "openai-compatible", model: "chat" } },
  });
  expect(screen.getByLabelText<HTMLInputElement>(/^API key/).value).toBe("draft-token");
  change("Sleep model", "unsaved");
  expect(screen.queryByText("Settings saved.")).toBeNull();
});

it("guards indexing against unsaved shared credentials and lets plaintext keys stay editable across URL edits", async () => {
  const connection = {
    ...shared,
    baseUrl: "https://old.example/v1",
    apiKey: "saved-key",
    apiKeyEnv: "OLD_KEY",
    hasApiKey: true,
  };
  const config: MemorySettings = {
    ...settings,
    embedderMode: "openai-compatible",
    shared: connection,
    openaiCompatible: { ...settings.openaiCompatible, ...connection, connection: "shared" },
  };
  const { routes, writes } = mountPanel(undefined, [], config);
  routes["PATCH settings"] = () => ({
    settings: config,
    embedder: { ...embedder, mode: config.embedderMode },
  });
  await screen.findByText(rule.title);
  click("Settings");
  const rebuild = screen.getByRole<HTMLButtonElement>("button", { name: /Rebuild all/ });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save settings" });
  expect(rebuild.disabled).toBe(false);
  expect(screen.getByLabelText<HTMLInputElement>(/^API key/).value).toBe("saved-key");
  change(/^API key/, "old-draft");
  expect(rebuild.disabled).toBe(true);
  change(/^API key/, "saved-key");
  expect(rebuild.disabled).toBe(false);
  change("Fallback env variable", "ANOTHER_KEY");
  expect(rebuild.disabled).toBe(true);
  change("Endpoint Base URL", "https://new.example/v1");
  expect(screen.getByLabelText<HTMLInputElement>(/^API key/).value).toBe("saved-key");
  expect(save.disabled).toBe(false);
  change(/^API key/, "");
  change("Fallback env variable", "");
  change(/Dimensions/, "512");
  click("Save settings");
  await screen.findByText("Settings saved.");
  expect(writes.mock.lastCall?.[2]).toEqual({
    shared: { baseUrl: "https://new.example/v1", apiKey: "", apiKeyEnv: "" },
    openaiCompatible: { dimensions: 512 },
  });
});

it("keeps a local Sleep preview across tabs and recovers each job's terminal status on reconnect", async () => {
  const { routes, setConnected } = mountPanel(undefined, [{ ...job, kind: "sleep", id: "s" }, job]);
  routes["POST sleep/dry-run"] = () => ({
    jobId: "local",
    dryRun: true,
    planId: "local",
    clustersFound: 0,
    behaviorMerges: [],
    factDiffs: [],
  });
  await screen.findByText(rule.title);
  click("Sandbox");
  await screen.findByText(/Saved synthesizer/);
  click("Local preview");
  await screen.findByText("Zero writes");
  click("Settings");
  await screen.findByText("Rebuilding 0 / 2");
  click("Import");
  await screen.findByText(/Saved distiller/);
  setConnected(false);
  const terminal = {
    ...job,
    status: "interrupted",
    processed: 1,
    finishedAt: 2,
    updatedAt: 2,
    error: "Restarted",
  };
  routes["GET jobs"] = () => ({ jobs: [terminal] });
  routes["GET stats"] = () => ({ ...stats, activeCards: 3, pendingEmbeddings: 1 });
  routes["GET channel-b/status"] = () => ({
    settings: settings.channelB,
    activeJob: null,
    recentJobs: [{ ...terminal, kind: "channel_b", detail: { cardsCreated: 1 } }],
  });
  routes["GET sleep/status"] = () => ({
    settings: settings.sleep,
    history: [
      { jobId: "s", status: "interrupted", factDiffs: [], behaviorMerges: [], startedAt: 1 },
    ],
    pendingConflicts: [],
    resolvedConflicts: [],
    activeJob: null,
  });
  setConnected(true);
  await screen.findByText("1 card · index pending");
  click("Sandbox");
  const sleep = within(screen.getByRole("region", { name: "Sleep Consolidation" }));
  expect(sleep.getByText("Zero writes")).toBeTruthy();
  expect(sleep.getByText("Vector coverage changed. Run a fresh local preview.")).toBeTruthy();
  await sleep.findByText("Interrupted");
  click("Settings");
  await screen.findByText(/Rebuild interrupted · 1 \/ 2 processed/);
});

it("reports a failed creation in place and keeps its project binding for retry", async () => {
  const { routes, writes } = mountPanel();
  routes["POST cards"] = () => Response.json({ error: "Could not save card" }, { status: 409 });
  await screen.findByText(rule.title);
  click("New card");
  change("Content", "Check type errors first");
  change(/Project ID/, "repo");
  click("Create");
  await screen.findByText("Could not save card");
  expect(screen.getByDisplayValue("repo")).toBeTruthy();
  expect(writes.mock.lastCall?.[2]).toMatchObject({ projectScope: "repo" });
});

it("keeps archive pagination on restore and uses the restore route from Cards too", async () => {
  const { routes, writes } = mountPanel();
  const inactive = Array.from({ length: 23 }, (_, i) => ({
    ...rule,
    id: `archived-${i}`,
    title: `Note ${i}`,
    status: "archived",
    supersededBy: "replacement",
    projectScope: "demo",
    sourceSentAt: "2019-02-03",
  }));
  routes["GET cards"] = (query) => {
    const offset = Number(query.get("offset"));
    const rows = query.get("status") === "archived" ? inactive : [];
    return { cards: rows.slice(offset, offset + Number(query.get("limit"))), total: rows.length };
  };
  routes["POST cards/archived-20/restore"] = () => inactive.splice(20, 1)[0];
  routes["POST cards/archived-0/restore"] = () => inactive.shift();
  await screen.findByText("No memories yet. Add a card or import your memories.");
  click("Archive");
  await screen.findByText("Note 0");
  click("Next");
  const row = within((await screen.findByText("Note 20")).closest("article")!);
  expect(row.getByText("Project: demo")).toBeTruthy();
  expect(row.getByText("2019-02-03")).toBeTruthy();
  fireEvent.click(row.getByRole("button", { name: "Restore" }));
  await screen.findByText("21–22 of 22");
  expect(screen.queryByText("Note 0")).toBeNull();
  click("Archive");
  choose("Filter memory cards", "Archived");
  await screen.findByText("Note 0");
  fireEvent.click(screen.getAllByRole("button", { name: "Restore card" })[0]);
  await waitFor(() => expect(screen.queryByText("Note 0")).toBeNull());
  expect(writes.mock.lastCall).toEqual(["POST", "/api/memory/cards/archived-0/restore", undefined]);
});

it("shows the environment Extract failure and can opt out without changing other providers", async () => {
  const config: MemorySettings = {
    ...settings,
    extract: {
      ...settings.extract,
      mode: "openai-compatible",
      source: "environment",
      connection: "custom",
      baseUrl: "https://example.com",
      model: "extractor",
      lastError: "HTTP 503",
      lastErrorAt: 123,
    },
  };
  const { routes, writes } = mountPanel(undefined, [], config);
  routes["PATCH settings"] = () => ({ settings, embedder });
  await screen.findByText(rule.title);
  click("Settings");
  expect(screen.getByText(/Extract is configured by the environment/)).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("HTTP 503");
  fireEvent.click(screen.getByLabelText("Remote Extract"));
  click("Save settings");
  await screen.findByText("Settings saved.");
  expect(writes.mock.lastCall?.[2]).toEqual({ extract: { mode: "offline" } });
});

it("keeps the in-flight local preview cancellable after switching tabs", async () => {
  const { routes } = mountPanel();
  const response = deferred<unknown>();
  routes["POST sleep/dry-run"] = () => response.promise;
  await screen.findByText(rule.title);
  click("Sandbox");
  await screen.findByText(/Saved synthesizer/);
  click("Local preview");
  const signal = vi.mocked(fetch).mock.lastCall?.[1]?.signal;
  click("Cards");
  expect(signal?.aborted).toBe(false);
  click("Sandbox");
  click("Cancel preview");
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    response.resolve({ dryRun: true });
    await response.promise;
  });
  expect(screen.queryByText("Zero writes")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Local preview" }).disabled).toBe(
    false,
  );
});

it("resets active injected cards per stateless Pi turn while carrying earlier cards on stateful turns", async () => {
  const mkEntry = (id: string, title: string, content: string) => ({
    cardId: id,
    version: 1,
    title,
    content,
    track: "behavior" as const,
    action: "injected" as const,
    reason: "Relevant",
  });
  let tracePayload = {
    workspaceId: "ws-1",
    agentId: lead.id,
    blockedIds: [] as string[],
    blockedTitles: {} as Record<string, string>,
    core: [],
    coreUsage: { usedChars: 0, budgetChars: 500, overflowIds: [] as string[] },
    turns: [
      {
        id: "t2",
        createdAt: 2000,
        stateful: false,
        input: 1000,
        cacheRead: 0,
        entries: [mkEntry("m-b", "Card B", "Second stateless card")],
      },
      {
        id: "t1",
        createdAt: 1000,
        stateful: false,
        input: 900,
        cacheRead: 0,
        entries: [mkEntry("m-a", "Card A", "First stateless card")],
      },
    ],
  };
  const { routes, socket } = mountPanel();
  routes["GET sessions/ws-1/trace"] = () => tracePayload;
  const session = within(await screen.findByRole("region", { name: "Session memory" }));

  // Stateless Pi: Turn 2 rebuilds projection, so only Card B is active (not Card A)
  const injectedToggle = await session.findByRole("button", {
    name: /Injected in session 1 \+1 this turn/,
  });
  const injectedGroup = within(injectedToggle.closest<HTMLElement>(".mem-injected-group")!);
  expect(session.getByText("1", { selector: ".mem-session-impact-count strong" })).toBeTruthy();
  fireEvent.click(injectedToggle);
  expect(injectedGroup.getByText("Card B")).toBeTruthy();
  expect(injectedGroup.queryByText("Card A")).toBeNull();
  expect(injectedGroup.queryByText("Earlier in session")).toBeNull();

  // Stateful backend: Turn 1's Card A carries forward alongside Turn 2's Card B
  tracePayload = {
    ...tracePayload,
    turns: tracePayload.turns.map((turn) => ({ ...turn, stateful: true })),
  };
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "trace_changed", workspaceId: "ws-1", agentId: lead.id },
    } satisfies ServerWsMessage),
  );
  await session.findByRole("button", {
    name: /Injected in session 2 \+1 this turn · 1 earlier/,
  });
  expect(session.getByText("2", { selector: ".mem-session-impact-count strong" })).toBeTruthy();
  expect(injectedGroup.getByText("Earlier in session")).toBeTruthy();
  expect(injectedGroup.getByText("Card A")).toBeTruthy();
});

it("preserves unsaved card edits across live trace refreshes and subgroup moves", async () => {
  const mkEntry = (id: string, title: string, content: string) => ({
    cardId: id,
    version: 1,
    title,
    content,
    track: "behavior" as const,
    action: "injected" as const,
    reason: "Relevant",
  });
  let tracePayload = {
    workspaceId: "ws-1",
    agentId: lead.id,
    blockedIds: [] as string[],
    blockedTitles: {} as Record<string, string>,
    core: [],
    coreUsage: { usedChars: 0, budgetChars: 500, overflowIds: [] as string[] },
    turns: [
      {
        id: "t1",
        createdAt: 1000,
        stateful: true,
        entries: [mkEntry(rule.id, rule.title, rule.content)],
      },
    ],
  };
  const { routes, socket } = mountPanel();
  routes["GET sessions/ws-1/trace"] = () => tracePayload;
  const session = within(await screen.findByRole("region", { name: "Session memory" }));

  fireEvent.click(await session.findByRole("button", { name: /Injected in session 1/ }));
  fireEvent.click(session.getByRole("button", { name: new RegExp(rule.title) }));
  fireEvent.click(session.getByRole("button", { name: "Edit" }));
  const editor = await session.findByLabelText<HTMLTextAreaElement>("Edit library memory");
  fireEvent.change(editor, { target: { value: "Unsaved draft that must survive" } });
  expect(editor.value).toBe("Unsaved draft that must survive");

  // New turn arrives: another card is added this turn, moving rule into Earlier in session
  tracePayload = {
    ...tracePayload,
    turns: [
      {
        id: "t2",
        createdAt: 2000,
        stateful: true,
        entries: [mkEntry(fact.id, fact.title, fact.content)],
      },
      ...tracePayload.turns,
    ],
  };
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "trace_changed", workspaceId: "ws-1", agentId: lead.id },
    } satisfies ServerWsMessage),
  );
  await session.findByRole("button", {
    name: /Injected in session 2 \+1 this turn · 1 earlier/,
  });
  expect(session.getByLabelText<HTMLTextAreaElement>("Edit library memory").value).toBe(
    "Unsaved draft that must survive",
  );
});

it("clamps earlier-memory and turn-history pagers cleanly across shrink and regrowth", async () => {
  const mkEntries = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      cardId: `earlier-${i}`,
      version: 1,
      title: `Earlier ${i}`,
      content: `Content ${i}`,
      track: "behavior" as const,
      action: "injected" as const,
      reason: "Relevant",
    }));
  const mkTurns = (turnCount: number, earlierCount: number) => [
    {
      id: "t-latest",
      createdAt: 100_000,
      stateful: true,
      entries: [
        {
          cardId: "latest-card",
          version: 1,
          title: "Latest Card",
          content: "Latest content",
          track: "behavior" as const,
          action: "injected" as const,
          reason: "Relevant",
        },
      ],
    },
    ...Array.from({ length: turnCount - 1 }, (_, i) => ({
      id: `t-old-${i}`,
      createdAt: 90_000 - i * 1000,
      stateful: true,
      entries: i === turnCount - 2 ? mkEntries(earlierCount) : [],
    })),
  ];

  let tracePayload = {
    workspaceId: "ws-1",
    agentId: lead.id,
    blockedIds: [] as string[],
    blockedTitles: {} as Record<string, string>,
    core: [],
    coreUsage: { usedChars: 0, budgetChars: 500, overflowIds: [] as string[] },
    turns: mkTurns(13, 11),
  };
  const { routes, socket } = mountPanel();
  routes["GET sessions/ws-1/trace"] = () => tracePayload;
  const session = within(await screen.findByRole("region", { name: "Session memory" }));

  // Navigate both pagers to page 3 (earlier: 11-11 of 11; turns: 13-13 of 13)
  fireEvent.click(await session.findByRole("button", { name: /Injected in session 12/ }));
  fireEvent.click(session.getByRole("button", { name: "Next earlier memories" }));
  fireEvent.click(session.getByRole("button", { name: "Next earlier memories" }));
  expect(session.getByText("11–11 of 11")).toBeTruthy();

  fireEvent.click(session.getByRole("button", { name: /Turn history 13/ }));
  fireEvent.click(session.getByRole("button", { name: "Next turns" }));
  fireEvent.click(session.getByRole("button", { name: "Next turns" }));
  expect(session.getByText("13–13 of 13")).toBeTruthy();

  // Shrink both lists to 2 pages (10 earlier cards, 12 turns)
  tracePayload = { ...tracePayload, turns: mkTurns(12, 10) };
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "trace_changed", workspaceId: "ws-1", agentId: lead.id },
    } satisfies ServerWsMessage),
  );
  await session.findByText("6–10 of 10");
  await session.findByText("7–12 of 12");

  // Single click on Previous moves immediately to page 1 (not stuck on page 2)
  fireEvent.click(session.getByRole("button", { name: "Previous earlier memories" }));
  expect(session.getByText("1–5 of 10")).toBeTruthy();
  fireEvent.click(session.getByRole("button", { name: "Previous turns" }));
  expect(session.getByText("1–6 of 12")).toBeTruthy();

  // Regrowing back to 3 pages stays on page 1 instead of snapping to page 3
  tracePayload = { ...tracePayload, turns: mkTurns(13, 11) };
  act(() =>
    socket.receive({
      type: "memory_event",
      event: { kind: "trace_changed", workspaceId: "ws-1", agentId: lead.id },
    } satisfies ServerWsMessage),
  );
  await session.findByText("1–5 of 11");
  await session.findByText("1–6 of 13");
});

it("formats ISO observed timestamps cleanly and resolves project scope IDs to project names", async () => {
  const iso = "2027-01-02T01:07:39.146Z";
  const { cards, socket } = mountPanel();
  Object.assign(cards[0], {
    projectScope: "proj-1",
    sourceSentAt: iso,
  });
  Object.assign(cards[1], {
    projectScope: "proj-unknown",
    sourceSentAt: "2026-12-18",
  });
  act(() =>
    socket.receive(
      initFrame([], {
        projects: [project("proj-1", { name: "yaat" })],
      }),
    ),
  );
  const firstRow = await screen.findByRole("button", { name: /Review style/ });
  expect(within(firstRow).getByTitle("Observed").textContent).toBe(
    new Date(iso).toLocaleDateString(),
  );
  const resolvedScope = within(firstRow).getByText("Project: yaat");
  expect(resolvedScope.getAttribute("title")).toBe("proj-1");

  const secondRow = await screen.findByRole("button", { name: /Host OS/ });
  expect(within(secondRow).getByTitle("Observed").textContent).toBe("2026-12-18");
  expect(within(secondRow).getByText("Project: proj-unknown")).toBeTruthy();
});
