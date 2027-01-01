import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { UsageObservation } from "../../../shared/usage";
import { loadUsagePricing } from "../../src/config/config";
import { yaatLayout } from "../../src/storage/layout";
import { recordMemoryUsage, recordUsage } from "../../src/usage/ledger";
import { loadBuiltinPricingCatalog, refreshPricingCatalog } from "../../src/usage/pricing-catalog";
import { syncSources } from "../../src/usage/sync";
import { queryUsage, readUsage, writePricing } from "../usage-fixtures";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

const TS = Date.UTC(2026, 11, 15, 12, 0, 0);
const MILLION = 1_000_000;

function baseObs(overrides: Partial<UsageObservation> = {}): UsageObservation {
  return {
    source: "codex",
    sessionId: "sess-1",
    unit: "inference",
    id: "obs-1",
    timestamp: TS,
    model: "gpt-6.3-astra",
    channel: "openai",
    input: MILLION,
    cacheRead: MILLION,
    cacheWrite: MILLION,
    output: MILLION,
    price: { kind: "unpriced", usd: null },
    ...overrides,
  };
}

describe("pricing catalog (3-tier TOML)", () => {
  let dir: string;
  beforeEach(() => {
    dir = testDirectory("yaat-pricing-catalog-");
  });

  it("prices usage across harnesses from the built-in seed and reconciles a memory receipt", () => {
    const builtin = loadBuiltinPricingCatalog();
    // Official moonshotai overrides reseller alibaba for shared kimi-k3.1-pro ID.
    expect(builtin?.models["kimi-k3.1-pro"]).toMatchObject({
      provider: "moonshotai",
      input: 2,
      output: 10,
    });

    for (const [id, channel, model] of [
      ["astra-openai", "openai", "gpt-6.3-astra"],
      ["astra-prefixed-effort", "antigravity-acp", "openai/GPT-6.3-Astra-xhigh"],
      ["qwen-max-exact", "dashscope", "qwen3.7-max"],
    ]) {
      recordUsage(dir, baseObs({ id, channel, model }));
    }
    recordMemoryUsage(dir, {
      role: "extract",
      scope: "global",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-6-luna",
      timestamp: TS,
      input: MILLION,
      cacheRead: 0,
      cacheWrite: 0,
      output: MILLION,
    });
    recordUsage(
      dir,
      baseObs({
        id: "mini-memory",
        source: "memory",
        unit: "memory",
        channel: "api.openai.com",
        model: "gpt-4.1-mini",
      }),
    );
    recordUsage(
      dir,
      baseObs({
        id: "uncataloged-embed",
        source: "memory",
        unit: "memory",
        channel: "dashscope.aliyuncs.com",
        model: "qwen3.7-text-embedding-flash",
      }),
    );

    const rows = readUsage(dir);
    const byId = new Map(rows.map((row) => [row.id, row.price]));
    // gpt-6.3-astra: 8 + 0.4 + 10 + 40 = 58.4
    expect(byId.get("astra-openai")).toEqual({
      kind: "api-equivalent",
      usd: 58.4,
      asOf: "2026-12-11",
    });
    expect(byId.get("astra-prefixed-effort")).toEqual({
      kind: "api-equivalent",
      usd: 58.4,
      asOf: "2026-12-11",
    });
    // gpt-4.1-mini: 0.4 + 0.1 + 0 + 1.6 = 2.1
    expect(byId.get("mini-memory")).toEqual({
      kind: "api-equivalent",
      usd: 2.1,
      asOf: "2025-04-14",
    });
    // qwen3.7-max exact key matches: 2.5 + 0.5 + 3.125 + 7.5 = 13.625
    expect(byId.get("qwen-max-exact")).toEqual({
      kind: "api-equivalent",
      usd: 13.625,
      asOf: "2026-05-21",
    });
    // Absent model stays unpriced (never fabricated).
    expect(byId.get("uncataloged-embed")).toEqual({ kind: "unpriced", usd: null });

    // gpt-6-luna memory extraction: 0.1 + 0.5 = 0.6
    const memoryExtract = rows.find(
      (row) => row.source === "memory" && row.sessionId === "extract:global",
    )!;
    expect(memoryExtract.price).toEqual({
      kind: "api-equivalent",
      usd: 0.6,
      asOf: "2026-09-22",
    });
    const { source, sessionId, id } = memoryExtract;
    writePricing(dir, { receipts: [{ source, sessionId, id, asOf: "2026-12-30", usd: 0.42 }] });
    const reconciled = queryUsage(dir).find(
      (row) => row.source === source && row.sessionId === sessionId && row.id === id,
    );
    expect(reconciled?.price).toEqual({ kind: "reported", usd: 0.42, asOf: "2026-12-30" });
  });

  it("applies schedule precedence: channel+model > channel-only > model-only > catalog", () => {
    const defaults = { effective: "2026-01-01", cacheRead: 0, cacheWrite: 0, output: 0 };
    writePricing(dir, {
      schedules: [
        { ...defaults, channel: "openai", model: "gpt-6.3-astra", input: 10 },
        { ...defaults, channel: "openai", input: 5 },
        { ...defaults, model: "gpt-6-luna", input: 3 },
        { ...defaults, model: "gpt-6.3-astra", input: 7 },
      ],
    });

    const cases = [
      ["ch-model", "openai", "gpt-6.3-astra-high", "channel-estimate", 10, "2026-01-01"],
      ["ch-only", "openai", "gpt-6-luna", "channel-estimate", 5, "2026-01-01"],
      ["model-only", "custom-gw", "gpt-6-luna-low", "channel-estimate", 3, "2026-01-01"],
      ["no-channel", undefined, "gpt-6.3-astra", "channel-estimate", 7, "2026-01-01"],
      ["catalog-fallback", "custom-gw", "gpt-4.1-mini", "api-equivalent", 2.1, "2025-04-14"],
    ] as const;
    for (const [id, channel, model] of cases) recordUsage(dir, baseObs({ id, channel, model }));
    expect(readUsage(dir).map(({ id, price }) => [id, price])).toEqual(
      cases.map(([id, , , kind, usd, asOf]) => [id, { kind, usd, asOf }]),
    );

    // Reject schedules that specify neither channel nor model.
    writePricing(dir, { schedules: [{ ...defaults, input: 1, output: 1 }] });
    expect(() => loadUsagePricing(dir)).toThrow(/channel or model/i);
  });

  it("refreshes gzipped pricing, backfills old rows, and preserves the catalog on failure", async () => {
    const catalogFile = yaatLayout(dir).pricingCatalogFile;
    expect(existsSync(catalogFile)).toBe(false);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
    onTestFinished(() => {
      fetchSpy.mockRestore();
    });
    expect(await refreshPricingCatalog(catalogFile)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    expect(existsSync(catalogFile)).toBe(false);

    const modelId = "custom-live-backfill-v1";
    for (const [id, channel] of [
      ["old-unpriced", "api.openai.com"],
      ["old-unpriced-no-channel", undefined],
    ] as const) {
      recordUsage(dir, baseObs({ id, channel, model: modelId, cacheRead: 0, cacheWrite: 0 }));
    }
    expect(readUsage(dir).map((r) => r.price)).toEqual([
      { kind: "unpriced", usd: null },
      { kind: "unpriced", usd: null },
    ]);

    const payload = {
      openai: {
        models: {
          [modelId]: {
            last_updated: "2026-12-20",
            cost: { input: 1.5, output: 4.5, cache_read: 0.15 },
          },
        },
      },
      untrusted_provider: {
        models: {
          "evil-model": {
            last_updated: "2026-12-20",
            cost: { input: 99, output: 99 },
          },
        },
      },
    };
    const gzipped = gzipSync(JSON.stringify(payload));
    const encodings: Array<string | undefined> = [];
    let response: "gzip" | "error" | "malformed" = "gzip";
    const server = createServer((req, res) => {
      encodings.push(req.headers["accept-encoding"]);
      if (response === "error") return res.writeHead(500).end("boom");
      res.setHeader("Content-Type", "application/json");
      if (response === "malformed") return res.end("{not valid json");
      res.setHeader("Content-Encoding", "gzip");
      res.end(gzipped);
    });
    const port = await listenOnLoopback(server);
    onTestFinished(() => closeLoopback(server));
    const url = `http://127.0.0.1:${port}/api.json`;

    expect(await refreshPricingCatalog(catalogFile, { url, now: Date.UTC(2026, 11, 31) })).toBe(
      true,
    );
    expect(encodings).toEqual([expect.stringContaining("gzip")]);
    expect(syncSources(dir)).toBe(0);

    const { mode, mtimeMs } = statSync(catalogFile);
    if (process.platform !== "win32") expect(mode & 0o777).toBe(0o600);
    const savedToml = readFileSync(catalogFile, "utf8");
    expect(savedToml).toContain(modelId);
    expect(savedToml).not.toContain("evil-model");

    // Backfilled historical rows (including channel IS NULL) are now api-equivalent.
    expect(readUsage(dir).map((r) => [r.id, r.price])).toEqual([
      ["old-unpriced", { kind: "api-equivalent", usd: 6, asOf: "2026-12-20" }],
      ["old-unpriced-no-channel", { kind: "api-equivalent", usd: 6, asOf: "2026-12-20" }],
    ]);

    // Built-in seed models still resolve via Tier 3 overlay.
    recordUsage(dir, baseObs({ id: "tier3-check", model: "gpt-4.1-mini" }));
    expect(readUsage(dir).find((r) => r.id === "tier3-check")?.price).toEqual({
      kind: "api-equivalent",
      usd: 2.1,
      asOf: "2025-04-14",
    });

    // Compare both paths at the same time within the cooldown window.
    const now = mtimeMs + 60 * 60 * 1000;
    expect(await refreshPricingCatalog(catalogFile, { url, now })).toBe(false);
    expect(encodings).toHaveLength(1);
    const forced = { url, now, force: true };
    expect(await refreshPricingCatalog(catalogFile, forced)).toBe(true);
    expect(encodings).toHaveLength(2);

    const lastGood = readFileSync(catalogFile);
    for (const [failure, requestCount] of [
      ["error", 3],
      ["malformed", 4],
    ] as const) {
      response = failure;
      expect(await refreshPricingCatalog(catalogFile, forced)).toBe(false);
      expect(encodings).toHaveLength(requestCount);
      expect(readFileSync(catalogFile)).toEqual(lastGood);
    }
  });
});
