import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryUsageEvent, UsageObservation } from "../../../shared/usage";
import { MemoryEmbedder } from "../../src/memory/embedder";
import {
  MemoryDraftError,
  parseChatCompletionUsage,
  parseEmbeddingUsage,
  requestMemoryDraft,
} from "../../src/memory/provider";
import { saveMemorySettings } from "../../src/memory/settings";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import {
  createMemoryUsageSink,
  normalizeMemoryChannel,
  recordMemoryUsage,
  recordUsage,
  withLedger,
} from "../../src/usage/ledger";
import { memoryUsageOverview, overview } from "../../src/usage/queries";
import { parseMemoryUsageRequest } from "../../src/usage/request";
import { readSessionTokenSummary } from "../../src/usage/session-summary";
import { syncSources } from "../../src/usage/sync";
import { saveIndex, saveWorkspace } from "../../src/workspace/state";
import {
  readUsage,
  usageAgent,
  usageObservation,
  usageWorkspace,
  withCompetingWriter,
  writePricing,
} from "../usage-fixtures";
import {
  closeLoopback,
  listenOnLoopback,
  loginForm,
  sessionCookie,
} from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { testDirectory } from "./helpers/temp-directory";

const DAY = 86_400_000;
const since = Date.UTC(2026, 5, 1);

describe("memory usage ledger isolation and pricing", () => {
  let dir: string;

  beforeEach(() => {
    dir = testDirectory("yaat-usage-memory-");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("normalizes baseUrl hosts to lowercase channels", () => {
    expect(normalizeMemoryChannel("https://API.DeepSeek.COM/v1")).toBe("api.deepseek.com");
    expect(normalizeMemoryChannel("https://api.openai.com:443/v1/")).toBe("api.openai.com");
    expect(normalizeMemoryChannel("http://127.0.0.1:11434/v1")).toBe("127.0.0.1");
    expect(normalizeMemoryChannel("https://api.openai.com./v1")).toBe("api.openai.com");
    expect(normalizeMemoryChannel("not-a-url")).toBeUndefined();
    expect(normalizeMemoryChannel("")).toBeUndefined();
  });

  it("keeps usage.sqlite at user_version=4 and isolates memory rows from chat overview, channels, and session summary", () => {
    const ws = usageWorkspace("ws-1", null, [usageAgent("pi-sess-1", "pi")]);
    saveWorkspace(dir, ws);
    saveIndex(dir, [ws.id]);

    const chatObs: UsageObservation = {
      ...usageObservation,
      id: "chat-1",
      source: "pi",
      unit: "inference",
      sessionId: "pi-sess-1",
      workspaceId: "ws-1",
      channel: "antigravity-acp",
      model: "gemini-4-neon",
      timestamp: since + 1_000,
      input: 100,
      cacheRead: 200,
      cacheWrite: 0,
      output: 50,
    };
    recordUsage(dir, chatObs);

    recordMemoryUsage(dir, {
      role: "extract",
      scope: "ws-1:pi-sess-1",
      workspaceId: "ws-1",
      turnId: "trace-1",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      timestamp: since + 2_000,
      input: 400,
      cacheRead: 600,
      cacheWrite: 0,
      output: 120,
    });
    recordMemoryUsage(dir, {
      role: "embed_index",
      scope: "job-42",
      turnId: "job-42",
      baseUrl: "https://api.openai.com/v1",
      model: "text-embedding-3-small",
      timestamp: since + DAY + 1_000,
      input: 2_500,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });

    // Schema stays v4 and queries use the existing unit+timestamp index.
    withLedger(dir, (db) => {
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT count(*) FROM observations WHERE unit = 'memory' AND timestamp < ? AND timestamp >= ? AND source = 'memory'",
        )
        .all(since + 2 * DAY, since);
      expect(String(plan[0].detail)).toMatch(/USING (?:COVERING )?INDEX observations_unit_time/);
    });

    // Chat overview and availableChannels stay 100% uncontaminated.
    const chat = overview(dir, { since, until: since + 2 * DAY });
    expect(chat.count).toBe(1);
    expect(chat.input).toBe(100);
    expect(chat.cacheRead).toBe(200);
    expect(chat.output).toBe(50);
    expect(chat.availableChannels).toEqual(["antigravity-acp"]);

    // Current-session token summary stays 100% uncontaminated.
    const summary = readSessionTokenSummary(dir, "ws-1");
    expect(summary?.agents[0].conversation).toMatchObject({
      calls: 1,
      input: 100,
      cacheRead: 200,
      output: 50,
    });

    // Memory overview sees only memory rows, ordered by total tokens desc.
    const mem = memoryUsageOverview(dir, { since, until: since + 2 * DAY, granularity: "day" });
    expect(mem).toEqual({
      totals: {
        calls: 2,
        input: 2_900,
        cacheRead: 600,
        cacheWrite: 0,
        output: 120,
        unpriced: 1,
        costs: { reported: null, "channel-estimate": null, "api-equivalent": 0.00005 },
      },
      byRole: [
        {
          role: "embed_index",
          model: "text-embedding-3-small",
          channel: "api.openai.com",
          calls: 1,
          input: 2_500,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          usd: 0.00005,
          unpricedCalls: 0,
        },
        {
          role: "extract",
          model: "deepseek-chat",
          channel: "api.deepseek.com",
          calls: 1,
          input: 400,
          cacheRead: 600,
          cacheWrite: 0,
          output: 120,
          usd: null,
          unpricedCalls: 1,
        },
      ],
      trend: [
        {
          day: "2026-06-01",
          input: 400,
          cacheRead: 600,
          cacheWrite: 0,
          output: 120,
          roles: [{ role: "extract", tokens: 1_120 }],
        },
        {
          day: "2026-06-02",
          input: 2_500,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          roles: [{ role: "embed_index", tokens: 2_500 }],
        },
      ],
    });
  });

  it("prevents usage_workspace collisions across scoped sessions and strips workspaceId on global sessions", () => {
    recordMemoryUsage(dir, {
      role: "extract",
      scope: "ws-a:agent-1",
      workspaceId: "ws-a",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      timestamp: since,
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
    });
    recordMemoryUsage(dir, {
      role: "extract",
      scope: "ws-b:agent-1",
      workspaceId: "ws-b",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      timestamp: since + 1_000,
      input: 20,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
    });
    // Explicitly global scope must never bind usage_workspace even if workspaceId is accidentally passed.
    recordMemoryUsage(dir, {
      role: "sleep",
      scope: "global",
      workspaceId: "ws-a",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      timestamp: since + 2_000,
      input: 30,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
    });
    // Omitted scope defaults to global and must not attach workspaceId or bind usage_workspace.
    recordMemoryUsage(dir, {
      role: "resolution",
      workspaceId: "ws-c",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      timestamp: since + 3_000,
      input: 40,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
    });
    // Non-workspace job scope must not bind usage_workspace to a workspace either.
    recordMemoryUsage(dir, {
      role: "channel_b",
      scope: "job-shared-1",
      workspaceId: "ws-a",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      timestamp: since + 4_000,
      input: 50,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
    });

    const rows = readUsage(dir);
    expect(rows.map((r) => [r.sessionId, r.workspaceId ?? null])).toEqual([
      ["extract:ws-a:agent-1", "ws-a"],
      ["extract:ws-b:agent-1", "ws-b"],
      ["sleep:global", null],
      ["resolution:global", null],
      ["channel_b:job-shared-1", null],
    ]);

    withLedger(dir, (db) => {
      const bindings = db
        .prepare("SELECT source, session, workspace FROM usage_workspace ORDER BY session")
        .all()
        .map((r) => [String(r.source), String(r.session), String(r.workspace)]);
      expect(bindings).toEqual([
        ["memory", "extract:ws-a:agent-1", "ws-a"],
        ["memory", "extract:ws-b:agent-1", "ws-b"],
      ]);
    });
  });

  it("prices memory calls via schedules by channel host at capture time, during sync priceUnpriced, and via pending spool", () => {
    // 1. Unpriced write before schedule exists.
    recordMemoryUsage(dir, {
      role: "extract",
      scope: "ws-1:a-1",
      workspaceId: "ws-1",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      timestamp: since,
      input: 1_000_000,
      cacheRead: 2_000_000,
      cacheWrite: 0,
      output: 500_000,
    });
    expect(memoryUsageOverview(dir, { since, until: since + DAY }).totals.unpriced).toBe(1);

    // 2. Add schedule for api.deepseek.com and record a spooled write under a competing writer.
    writePricing(dir, {
      schedules: [
        {
          channel: "api.deepseek.com",
          model: "deepseek-chat",
          effective: "2026-01-01",
          input: 0.28,
          cacheRead: 0.028,
          cacheWrite: 0,
          output: 0.42,
        },
      ],
    });
    withCompetingWriter(dir, () => {
      createMemoryUsageSink(dir)({
        role: "sleep",
        scope: "job-1",
        baseUrl: "https://API.DEEPSEEK.COM/v1",
        model: "deepseek-chat",
        timestamp: since + 10_000,
        input: 500_000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 500_000,
      });
    });

    // Before sync, the spooled row is not in SQLite yet.
    expect(memoryUsageOverview(dir, { since, until: since + DAY }).totals.calls).toBe(1);

    // Sync replays pending spool AND prices the previously unpriced extract row.
    expect(syncSources(dir)).toBe(0);
    const res = memoryUsageOverview(dir, { since, until: since + DAY });
    expect(res.totals.calls).toBe(2);
    expect(res.totals.unpriced).toBe(0);
    // extract: 1M*0.28 + 2M*0.028 + 0.5M*0.42 = 0.28 + 0.056 + 0.21 = 0.546
    // sleep:   0.5M*0.28 + 0.5M*0.42 = 0.14 + 0.21 = 0.35
    expect(res.totals.costs["channel-estimate"]).toBeCloseTo(0.896, 6);
    expect(res.byRole.find((r) => r.role === "extract")?.usd).toBeCloseTo(0.546, 6);
    expect(res.byRole.find((r) => r.role === "sleep")?.usd).toBeCloseTo(0.35, 6);
    expect(res.byRole.every((r) => r.unpricedCalls === 0)).toBe(true);
  });

  it("validates memory usage requests and rejects chat-only or malformed filters", () => {
    const now = Date.UTC(2026, 5, 10, 12);
    expect(parseMemoryUsageRequest(new URLSearchParams("range=24h&refresh=1"), now)).toEqual({
      filters: {
        granularity: "hour",
        since: Date.UTC(2026, 5, 9, 13),
        until: Date.UTC(2026, 5, 10, 13),
      },
      refresh: true,
    });
    expect(
      parseMemoryUsageRequest(new URLSearchParams(`since=${since}&until=${since + 10 * DAY}`), now),
    ).toEqual({
      filters: { since, until: since + 10 * DAY, granularity: "day" },
    });
    for (const bad of [
      "source=memory",
      "source=pi",
      "channel=api.deepseek.com",
      "channels=openai",
      "range=30d&granularity=hour",
      "refresh=true",
      "unit=memory",
    ]) {
      expect(() => parseMemoryUsageRequest(new URLSearchParams(bad), now)).toThrow(RangeError);
    }
  });
});

describe("provider and embedder usage capture", () => {
  let dir: string;

  beforeEach(() => {
    dir = testDirectory("yaat-memory-capture-");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("parses OpenAI, DeepSeek, and embedding usage payloads accurately", () => {
    expect(
      parseChatCompletionUsage({
        prompt_tokens: 1_000,
        completion_tokens: 250,
        prompt_tokens_details: { cached_tokens: 700 },
      }),
    ).toEqual({ input: 300, cacheRead: 700, cacheWrite: 0, output: 250 });

    expect(
      parseChatCompletionUsage({
        prompt_tokens: 1_200,
        completion_tokens: 180,
        prompt_cache_hit_tokens: 900,
        prompt_cache_miss_tokens: 300,
      }),
    ).toEqual({ input: 300, cacheRead: 900, cacheWrite: 0, output: 180 });

    expect(
      parseChatCompletionUsage({
        prompt_tokens: 1_200,
        completion_tokens: 180,
        prompt_cache_hit_tokens: 900,
      }),
    ).toEqual({ input: 300, cacheRead: 900, cacheWrite: 0, output: 180 });

    expect(parseEmbeddingUsage({ prompt_tokens: 512, total_tokens: 512 })).toEqual({
      input: 512,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(parseEmbeddingUsage({ total_tokens: 256 })).toEqual({
      input: 256,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(parseChatCompletionUsage(undefined)).toBeNull();
    expect(parseEmbeddingUsage({})).toBeNull();
  });

  it("records requestMemoryDraft usage for OpenAI & DeepSeek BEFORE content/JSON validation", async () => {
    const events: MemoryUsageEvent[] = [];
    const sink = (event: MemoryUsageEvent) => events.push(event);

    // 1. DeepSeek valid JSON response
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: "deepseek-chat",
            usage: {
              prompt_tokens: 800,
              completion_tokens: 90,
              prompt_cache_hit_tokens: 500,
              prompt_cache_miss_tokens: 300,
            },
            choices: [{ message: { content: '{"ok":true}' } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const parsed = await requestMemoryDraft(
      { mode: "openai-compatible", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
      "sk-test",
      [{ role: "user", content: "hi" }],
      AbortSignal.timeout(5_000),
      {
        usage: {
          sink,
          context: { role: "extract", scope: "ws-1:a-1", workspaceId: "ws-1", turnId: "t-1" },
        },
      },
    );
    expect(parsed).toEqual({ ok: true });

    // 2. OpenAI malformed JSON response MUST still record usage before throwing MemoryDraftError!
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: "gpt-4o-mini-2024-07-18",
            usage: {
              prompt_tokens: 1_500,
              completion_tokens: 300,
              prompt_tokens_details: { cached_tokens: 1_000 },
            },
            choices: [{ message: { content: "{not valid json" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    await expect(
      requestMemoryDraft(
        { mode: "openai-compatible", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
        "sk-test",
        [{ role: "user", content: "hi" }],
        AbortSignal.timeout(5_000),
        {
          usage: {
            sink,
            context: { role: "sleep", scope: "sleep-job-1", turnId: "sleep-job-1" },
          },
        },
      ),
    ).rejects.toThrow(MemoryDraftError);

    // 3. Missing choices/content still records usage, and a throwing sink never masks provider output.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            usage: { prompt_tokens: 100, completion_tokens: 20 },
            choices: [{ message: { content: "NO_MEMORY" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const ok = await requestMemoryDraft(
      { mode: "openai-compatible", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
      "sk-test",
      [{ role: "user", content: "hi" }],
      AbortSignal.timeout(5_000),
      {
        usage: {
          sink: () => {
            throw new Error("disk full");
          },
          context: { role: "channel_b", scope: "cb-1" },
        },
      },
    );
    expect(ok).toBe("NO_MEMORY");

    expect(events).toEqual([
      {
        role: "extract",
        scope: "ws-1:a-1",
        workspaceId: "ws-1",
        turnId: "t-1",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        input: 300,
        cacheRead: 500,
        cacheWrite: 0,
        output: 90,
      },
      {
        role: "sleep",
        scope: "sleep-job-1",
        turnId: "sleep-job-1",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        input: 500,
        cacheRead: 1_000,
        cacheWrite: 0,
        output: 300,
      },
    ]);
  });

  it("captures embedding usage before vector validation, uses retries=0 for isQuery, and emits nothing for local ONNX", async () => {
    saveMemorySettings(dir, {
      embedderMode: "openai-compatible",
      openaiCompatible: {
        baseUrl: "https://api.openai.com/v1",
        model: "text-embedding-3-small",
        dimensions: 3,
      },
    });
    const events: MemoryUsageEvent[] = [];
    const embedder = new MemoryEmbedder(dir, { usageSink: (e) => events.push(e) });

    // 1. Valid embedding batch records usage via constructor usageSink as embed_index.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [1, 0, 0] }],
            usage: { prompt_tokens: 42, total_tokens: 42 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const res = await embedder.embedTexts(["hello"], {
      usageContext: { scope: "backfill-1", turnId: "backfill-1" },
    });
    expect(res && !("error" in res)).toBe(true);

    // 2. Malformed vector payload still records usage BEFORE vector validation rejects it.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ index: 0, embedding: [0, 0, 0] }],
            usage: { total_tokens: 19 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const bad = await embedder.embedQuery("bad vector query");
    expect(bad).toBeNull();

    expect(events).toEqual([
      {
        role: "embed_index",
        scope: "backfill-1",
        turnId: "backfill-1",
        baseUrl: "https://api.openai.com/v1",
        model: "text-embedding-3-small",
        input: 42,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      },
      {
        role: "embed_query",
        baseUrl: "https://api.openai.com/v1",
        model: "text-embedding-3-small",
        input: 19,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      },
    ]);

    // 3. isQuery: true fails fast with retries=0 (exactly 1 HTTP attempt on 500).
    const queryFetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(new Response("boom", { status: 500 })));
    vi.stubGlobal("fetch", queryFetch);
    const failedQuery = await embedder.embedTexts(["interactive"], { isQuery: true });
    expect(failedQuery).toMatchObject({ status: 500 });
    expect(queryFetch).toHaveBeenCalledTimes(1);

    // 4. Local ONNX emits ZERO usage rows even when usageSink is attached.
    saveMemorySettings(dir, { embedderMode: "local-onnx" });
    events.length = 0;
    const onnxRes = await embedder.embedTexts(["local text"]);
    expect(onnxRes).toBeNull();
    expect(events).toEqual([]);
  });
});

describe("GET /api/usage/memory HTTP endpoint", () => {
  let base: string;
  let port: number;
  let server: http.Server;
  let cookie: string;

  beforeEach(async () => {
    base = testDirectory("yaat-http-memory-usage-");
    const web = path.join(base, "web");
    const uploads = path.join(base, "state", "uploads");
    fs.mkdirSync(web, { recursive: true });
    fs.mkdirSync(uploads, { recursive: true });
    fs.writeFileSync(path.join(web, "index.html"), "<html></html>");
    const auth = new Auth(() => ({
      username: "u",
      password: "p",
      session_secret: "s1",
      max_age_days: 1,
    }));
    const handler = new HttpHandler({ auth, webDir: web, uploadsDir: uploads, baseDir: base });
    server = http.createServer((req, res) => handler.handle(req, res));
    port = await listenOnLoopback(server);
    cookie = sessionCookie((await loopbackRequest(port, "/login", loginForm, false)).headers);
  });

  afterEach(async () => {
    await closeLoopback(server);
  });

  it("requires auth, returns memory usage overview JSON, and rejects invalid filters", async () => {
    expect(
      (
        await loopbackRequest(
          port,
          `/api/usage/memory?since=${since}&until=${since + DAY}`,
          {},
          false,
        )
      ).status,
    ).toBe(401);

    writePricing(base, {
      schedules: [
        {
          channel: "api.deepseek.com",
          model: "deepseek-chat",
          effective: "2026-01-01",
          input: 1,
          cacheRead: 0.1,
          cacheWrite: 0,
          output: 2,
        },
      ],
    });
    recordMemoryUsage(base, {
      role: "extract",
      scope: "ws-1:a-1",
      workspaceId: "ws-1",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      timestamp: since + 500,
      input: 1_000_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 500_000,
    });

    const ok = await loopbackRequest(
      port,
      `/api/usage/memory?since=${since}&until=${since + DAY}`,
      { headers: { Cookie: cookie } },
      false,
    );
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body.toString())).toMatchObject({
      since,
      until: since + DAY,
      totals: {
        calls: 1,
        input: 1_000_000,
        output: 500_000,
        unpriced: 0,
        costs: { "channel-estimate": 2 },
      },
      byRole: [
        {
          role: "extract",
          model: "deepseek-chat",
          channel: "api.deepseek.com",
          calls: 1,
          usd: 2,
          unpricedCalls: 0,
        },
      ],
    });

    const bad = await loopbackRequest(
      port,
      "/api/usage/memory?source=memory",
      { headers: { Cookie: cookie } },
      false,
    );
    expect(bad.status).toBe(400);
  });
});
