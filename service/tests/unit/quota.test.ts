import { agyStubEnv, installAgyStub } from "../agy-stub";
import { resolveAgyCliBinary } from "../../src/acp-provider/agy";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi, afterEach } from "vitest";
import { ACP } from "../../src/acp-provider/constants";
import {
  AcpQuotaSource,
  AgyUnauthenticatedError,
  parseAgyUsageQuota,
  readAgyUsage,
} from "../../src/server/acp-quota-source";

import {
  NATIVE_CODEX,
  QUOTA_AUTO_REFRESH_INTERVAL,
  QUOTA_MANUAL_REFRESH_THROTTLE,
  unavailable,
  type QuotaSnapshot,
} from "../../src/quota/schema";
import { QuotaMonitor as Monitor } from "../../src/quota/monitor";
import { codexQuota, CodexQuotaSource } from "../../src/server/native-codex-quota";
import { ServerQuotaService } from "../../src/server/quota-service";
import * as codex from "../../src/session/codex";
import * as codexRpc from "../../src/session/codex-rpc";
import { QuotaAdapterRegistry } from "../../src/quota/registry";
import { deferred } from "./helpers/async";
import { setupProjects } from "./projectHarness";
import { testDirectory } from "./helpers/temp-directory";
import { appServerConnection } from "../snap/app-server-connection";
type Reader = () => Promise<QuotaSnapshot>;
type Readers = (Reader | undefined)[];
function monitor() {
  return new Monitor(
    () => {},
    new QuotaAdapterRegistry<Readers>(
      [NATIVE_CODEX, ACP].map((id, i) => ({
        id,
        isConfigured: (ctx) => !!ctx[i],
        fetchQuota: (ctx) => ctx[i]!(),
      })),
    ),
  );
}

// Recorded real `agy usage --json` output shape from agy 1.5.29 (`>= 1.5.28`).
function recordedAgyUsageJson(
  groups: Array<{
    name: string;
    buckets: Array<{
      id?: string;
      name?: string;
      window: string;
      remaining_fraction?: number;
      reset_time?: string;
    }>;
  }> = [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remaining_fraction: 0.053215865045785904,
          reset_time: "2026-12-13T00:32:57Z",
        },
        {
          id: "gemini-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remaining_fraction: 0.8877576589584351,
          reset_time: "2026-12-12T06:54:52Z",
        },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        {
          id: "3p-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remaining_fraction: 0.28585776686668396,
          reset_time: "2026-12-15T05:21:47Z",
        },
        {
          id: "3p-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remaining_fraction: 1,
        },
      ],
    },
  ],
) {
  return {
    conversation_id: "00000000-0000-0000-0000-000000000000",
    status: "SUCCESS" as const,
    response: "",
    duration_seconds: 0.41,
    num_turns: 0,
    usage: {},
    command: {
      name: "usage" as const,
      data: {
        description: "Account usage summary",
        groups,
      },
    },
  };
}

it("skips agy buckets without a fraction and drops empty groups, preserving explicit zero", () => {
  const raw = recordedAgyUsageJson([
    { name: "A", buckets: [{ window: "weekly" }, { window: "5h", remaining_fraction: 0 }] },
    { name: "B", buckets: [{ window: "weekly" }] },
  ]);
  expect(parseAgyUsageQuota(raw)).toMatchObject({
    availability: "available",
    groups: [{ name: "A", windows: [{ label: "5h", usedPct: 100 }] }],
  });
});

it("reports unavailable when agy omits every fraction", () => {
  const raw = recordedAgyUsageJson([{ name: "A", buckets: [{ window: "weekly" }] }]);
  expect(parseAgyUsageQuota(raw)).toMatchObject({ availability: "unavailable", groups: [] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("reads direct agy usage --json quota through AcpQuotaSource, deduplicates pending reads and handles unconfigured/unauthenticated states", async () => {
  let hasAcpModels = false;
  const env = agyStubEnv(testDirectory("quota-runtime-"));
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  expect(resolveAgyCliBinary()).toBeUndefined();

  const source = new AcpQuotaSource(() => hasAcpModels);
  const registry = new QuotaAdapterRegistry([source], 250);
  const raw = deferred<unknown>();
  const readSpy = vi
    .spyOn(AcpQuotaSource.prototype, "readUsage")
    .mockImplementation(() => raw.promise);

  // When no ACP models are configured, reason is "not configured" and agy is never spawned.
  expect(await registry.read(ACP, undefined)).toMatchObject({
    availability: "unavailable",
    reason: "not configured",
  });
  expect(readSpy).not.toHaveBeenCalled();

  // When ACP models are configured but the native agy runtime is missing, reason is "waiting for ACP setup".
  hasAcpModels = true;
  expect(await registry.read(ACP, undefined)).toMatchObject({
    availability: "unavailable",
    reason: "waiting for ACP setup",
  });
  expect(readSpy).not.toHaveBeenCalled();

  // Once the native agy runtime is ready, concurrent reads coalesce and normalize real agy usage --json groups.
  installAgyStub(env.YAAT_AGY_BIN);
  expect(resolveAgyCliBinary()).toBe(env.YAAT_AGY_BIN);
  const both = Promise.all([registry.read(ACP, undefined), registry.read(ACP, undefined)]);
  raw.resolve(recordedAgyUsageJson());
  const [a, b] = await both;
  expect(a).toEqual(b);
  expect(readSpy).toHaveBeenCalledOnce();
  expect(a.groups).toEqual([
    {
      name: "Gemini Models",
      windows: [
        { label: "weekly", usedPct: 95, resetsAt: Date.parse("2026-12-13T00:32:57Z") },
        { label: "5h", usedPct: 11, resetsAt: Date.parse("2026-12-12T06:54:52Z") },
      ],
    },
    {
      name: "Claude",
      windows: [
        { label: "weekly", usedPct: 71, resetsAt: Date.parse("2026-12-15T05:21:47Z") },
        { label: "5h", usedPct: 0 },
      ],
    },
  ]);

  // Preserves distinct colliding "Claude" group names without merging them.
  readSpy.mockResolvedValueOnce(
    recordedAgyUsageJson([
      { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0.6 }] },
      { name: "Claude", buckets: [{ window: "5h", remaining_fraction: 0.4 }] },
    ]),
  );
  expect(
    (await registry.read(ACP, undefined, undefined, { force: true })).groups.map((g) => g.name),
  ).toEqual(["Claude and GPT models", "Claude"]);

  // Rounding keeps non-zero remainder below 100%.
  for (const [remaining_fraction, usedPct] of [
    [0.004, 99],
    [0, 100],
  ] as const) {
    expect(
      parseAgyUsageQuota(
        recordedAgyUsageJson([{ name: "A", buckets: [{ window: "5h", remaining_fraction }] }]),
      ).groups[0].windows[0].usedPct,
    ).toBe(usedPct);
  }

  // Out-of-range payload fails closed; unauthenticated agy stderr downgrades to "not configured".
  expect(
    parseAgyUsageQuota(
      recordedAgyUsageJson([{ name: "bad", buckets: [{ window: "5h", remaining_fraction: -1 }] }]),
    ),
  ).toMatchObject({ availability: "unavailable", groups: [] });
  readSpy.mockRejectedValueOnce(
    new AgyUnauthenticatedError("Please sign in to view account usage."),
  );
  expect(await registry.read(ACP, undefined, undefined, { force: true })).toMatchObject({
    availability: "unavailable",
    reason: "not configured",
  });
  await expect(readAgyUsage(process.env, AbortSignal.abort())).resolves.toBeNull();
  expect((await registry.read("other", undefined)).availability).toBe("unsupported");
});

it("spawns agy usage --json from a path with spaces while clearing GEMINI_HOME unless opted in", async () => {
  const spacedDir = testDirectory("agy quota space ");
  const isWin = process.platform === "win32";
  const scriptJs = path.join(spacedDir, "probe.js");
  fs.writeFileSync(
    scriptJs,
    `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), geminiHome: process.env.GEMINI_HOME ?? null }));\n`,
  );
  const cli = path.join(spacedDir, isWin ? "agy.cmd" : "agy");
  if (isWin) {
    fs.writeFileSync(cli, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`);
  } else {
    fs.writeFileSync(cli, `#!${process.execPath}\nrequire(${JSON.stringify(scriptJs)});\n`, {
      mode: 0o755,
    });
  }

  expect(
    await readAgyUsage({
      ...process.env,
      YAAT_AGY_BIN: cli,
      GEMINI_HOME: "/tmp/isolated-acp-store",
      YAAT_AGY_USAGE_KEEP_GEMINI_HOME: undefined,
    }),
  ).toEqual({ args: ["usage", "--json"], geminiHome: null });

  expect(
    await readAgyUsage({
      ...process.env,
      YAAT_AGY_BIN: cli,
      GEMINI_HOME: "/tmp/isolated-acp-store",
      YAAT_AGY_USAGE_KEEP_GEMINI_HOME: "1",
    }),
  ).toEqual({ args: ["usage", "--json"], geminiHome: "/tmp/isolated-acp-store" });

  // Epoch-zero reset_time is omitted rather than surfaced as 1970.
  expect(
    parseAgyUsageQuota(
      recordedAgyUsageJson([
        {
          name: "Gemini Models",
          buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" }],
        },
      ]),
    ).groups[0].windows[0],
  ).toEqual({ label: "5h", usedPct: 50 });
});

function codexLimits(usedPercent: number, resetsAt: number | null = null, limitId = "codex") {
  return {
    primary: { usedPercent, windowDurationMins: 300, resetsAt },
    secondary: null,
    limitId,
    planType: null,
  };
}
function group(at: number, name: string, pct: number, provider = ACP as string): QuotaSnapshot {
  const groups = [{ name, windows: [{ label: "5h", usedPct: pct }] }];
  return { provider, observedAt: at, availability: "available", groups };
}
const currentGroup = (name: string, pct: number, provider?: string) =>
  group(Date.now(), name, pct, provider);
const quotaReader = (name: string, pct: number, provider?: string) =>
  vi.fn(() => Promise.resolve(currentGroup(name, pct, provider)));
const acpRow = (q: Monitor<Readers>) => q.state().rows.find((row) => row.provider === ACP);
const acpOnly = { providers: [ACP] };
const forceAcp = { ...acpOnly, force: true };
const retryableReader = (error = "retryable") =>
  vi.fn<Reader>().mockRejectedValue(new Error(error));

it("keeps groups and providers independent and never revives an unavailable row from passive evidence", async () => {
  const q = monitor();
  const now = Date.now();
  const sample = group(now, "A", 31);
  q.accept(sample);
  q.accept(group(now - 10, "B", 54));
  q.accept(group(now - 5, "A", 99));
  const native = codexQuota(codexLimits(41, 123, "account"), now);
  const nativeReader = () => Promise.resolve(native);
  await q.refresh(() => [nativeReader]);
  q.accept(sample);
  const row = (name: string) => q.state().rows.find((row) => row.name === name);
  expect(row("A")).toMatchObject({
    observedAt: now,
    availability: "unavailable",
    windows: [{ label: "5h", usedPct: 31 }],
  });
  expect(row("B")).toMatchObject({ observedAt: now - 10, windows: [{ usedPct: 54 }] });
  expect(q.state().rows.find((row) => row.provider === NATIVE_CODEX)?.windows).toEqual([
    { label: "5h", usedPct: 41, resetsAt: 123000 },
  ]);
  await q.refresh(() => [nativeReader, () => Promise.resolve(group(now - 1, "A", 81))], {
    newlyReadable: [ACP],
  });
  expect(row("A")).toMatchObject({
    availability: "available",
    observedAt: now,
    windows: [{ usedPct: 31 }],
  });
});

it("makes room for current groups and providers at capacity", () => {
  const q = monitor();
  const now = Date.now();
  for (let i = 0; i < 32; i++) q.accept(group(now - 1, `g${i}`, 1));
  q.accept(group(now, "new", 1));
  expect(q.state().rows.map((r) => r.name)).toContain("new");
  for (let i = 0; i < 32; i++) q.accept(unavailable(`p${i}`, now));
  expect(q.state().rows.map((r) => r.provider)).toContain("p31");
});
it("merges sparse native windows received from independent sessions", () => {
  const q = monitor();
  const at = Date.now();
  const full = {
    ...codexLimits(13),
    secondary: { usedPercent: 27, windowDurationMins: 10080, resetsAt: null },
  };
  const source = new CodexQuotaSource();
  q.accept(source.snapshot(full, at - 1));
  q.accept(source.snapshot({ ...full, primary: null }, at, true));
  expect(q.state().rows.find((r) => r.provider === NATIVE_CODEX)?.windows).toHaveLength(2);
});
it("deduplicates automatic reads of stale groups and throttles forced refresh separately", async () => {
  vi.useFakeTimers();
  const q = monitor();
  q.accept(group(Date.now() - 2 * QUOTA_AUTO_REFRESH_INTERVAL, "old", 5));
  q.accept(group(Date.now(), "new", 90));
  const acp = quotaReader("old", 41);
  const readers = () => [undefined, acp];
  await Promise.all([q.refresh(readers), q.refresh(readers)]);
  await q.refresh(readers, forceAcp);
  expect(acp).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(QUOTA_MANUAL_REFRESH_THROTTLE);
  await q.refresh(readers, forceAcp);
  await q.refresh(readers);
  expect(acp).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  "preserves queued provider scope with warm native cache=%s",
  async (warm) => {
    vi.useFakeTimers();
    const q = monitor();
    const { promise, resolve } = deferred<QuotaSnapshot>();
    const acp = vi
      .fn<Reader>()
      .mockReturnValueOnce(promise)
      .mockResolvedValue(currentGroup("A", 22));
    const native = quotaReader("Native", 7, NATIVE_CODEX);
    const readers = () => [native, acp];
    if (warm) await q.refresh(readers, { providers: [NATIVE_CODEX] });
    const active = q.refresh(readers, acpOnly);
    await q.refresh(readers);
    await q.refresh(readers, warm ? forceAcp : acpOnly);
    await vi.advanceTimersByTimeAsync(QUOTA_MANUAL_REFRESH_THROTTLE);
    resolve(currentGroup("A", 11));
    await active;
    expect(acp).toHaveBeenCalledTimes(warm ? 2 : 1);
    expect(native).toHaveBeenCalledOnce();
  },
);

it.each(["recovers", "exhausts"])(
  "backs off only the transient provider and %s",
  async (outcome) => {
    vi.useFakeTimers();
    const q = monitor();
    const ttl = QUOTA_AUTO_REFRESH_INTERVAL;
    const old = Date.now() - ttl;
    q.accept(group(old, "ACP plan", 42));
    const native = vi.fn(() =>
      Promise.resolve({ ...unavailable(NATIVE_CODEX), reason: "not configured" as const }),
    );
    const acp = retryableReader();
    await q.refresh(() => [native, acp]);
    expect(acpRow(q)).toMatchObject({ observedAt: old, windows: [{ label: "5h", usedPct: 42 }] });
    await vi.advanceTimersByTimeAsync(ttl - 1);
    expect(acp).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(acp).toHaveBeenCalledTimes(2);
    if (outcome === "recovers")
      acp.mockImplementation(() => Promise.resolve(currentGroup("ACP plan", 26)));
    await vi.advanceTimersByTimeAsync(10 * ttl);
    expect(acp).toHaveBeenCalledTimes(3);
    expect(native).toHaveBeenCalledTimes(1);
    expect(acpRow(q)?.availability).toBe(outcome === "recovers" ? "available" : "unavailable");
  },
);

it("closes the Codex quota app-server on shutdown without waiting for RPC or timeout", async () => {
  vi.useFakeTimers();
  const { promise: readStarted, resolve: markReadStarted } = deferred<void>();
  const write = vi.fn((msg: codexRpc.RpcMessage) => {
    if (msg.method === "initialize") conn.deliver({ id: msg.id, result: {} });
    if (msg.method === "account/rateLimits/read") markReadStarted();
  });
  const conn = appServerConnection(write);
  const close = vi.spyOn(conn.transport, "close");
  vi.spyOn(codexRpc, "spawnAppServer").mockReturnValue(conn.transport);
  const q = new Monitor(() => {}, new QuotaAdapterRegistry([new CodexQuotaSource()]));
  const ongoing = q.refresh(() => undefined);
  await q.refresh(() => undefined, { newlyReadable: [NATIVE_CODEX] });
  await readStarted;
  expect(close).not.toHaveBeenCalled();
  q.stop();
  await ongoing;
  expect(close).toHaveBeenCalledTimes(1);
  expect(write.mock.calls.map(([msg]) => msg.method)).toEqual([
    "initialize",
    "initialized",
    "account/rateLimits/read",
  ]);
  expect(write.mock.lastCall?.[0].params).toEqual({ excludeResetCreditDetails: true });
  expect(vi.getTimerCount()).toBe(0);
});

it("does not spawn a Codex quota app-server for an already cancelled read", async () => {
  const spawn = vi.spyOn(codexRpc, "spawnAppServer").mockImplementation(() => {
    throw new Error("Unexpected quota app-server spawn");
  });
  await expect(codex.readCodexRateLimits({}, AbortSignal.abort())).resolves.toBeNull();
  expect(spawn).not.toHaveBeenCalled();
});

it("gates CodexQuotaSource.isConfigured() on Codex auth state and recovers immediately once enabled", async () => {
  let authed = false;
  const source = new CodexQuotaSource(() => authed);
  const fetchSpy = vi
    .spyOn(source, "fetchQuota")
    .mockResolvedValue(codexQuota(codexLimits(18), Date.now()));
  const registry = new QuotaAdapterRegistry<undefined>([source]);
  const mon = new Monitor(() => {}, registry);

  expect(source.isConfigured()).toBe(false);
  await mon.refresh(() => undefined);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mon.state().rows[0]).toMatchObject({ provider: NATIVE_CODEX, reason: "not configured" });

  authed = true;
  expect(source.isConfigured()).toBe(true);
  await mon.refresh(() => undefined, { newlyReadable: [NATIVE_CODEX] });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(mon.state().rows[0]).toMatchObject({
    availability: "available",
    windows: [{ label: "5h", usedPct: 18 }],
  });
});

it("deduplicates Codex rows in ServerQuotaService.state() while preserving providerForModel and normalizing ACP Claude labels", async () => {
  let nativeConfigured = false;
  let piConfigured: string[] = [];
  const service = new ServerQuotaService({
    geminiPriority: () => undefined,
    hasCodexQuota: () => nativeConfigured,
    dispatchAllowed: () => true,
    isClosing: () => false,
    hasClients: () => false,
    hostRegistry: () =>
      ({
        getAll: () =>
          piConfigured.length
            ? [{ quotaReader: () => ({ configured: piConfigured, read: vi.fn() }) }]
            : [],
      }) as never,
    broadcastQuota: () => {},
  });
  const codexProviders = () =>
    service
      .state()
      .rows.filter((r) => r.provider === NATIVE_CODEX || r.provider === "openai-codex")
      .map((r) => r.provider);

  // Cold start with neither Codex configured keeps native-codex as the sole unconfigured row.
  expect(codexProviders()).toEqual([NATIVE_CODEX]);
  expect(service.providerForModel("openai-codex/gpt-5.4")).toBe("openai-codex");

  // Cold start / unconfigured native-codex falls back to openai-codex once Pi openai-codex is configured or observed.
  piConfigured = ["openai-codex"];
  expect(codexProviders()).toEqual(["openai-codex"]);
  service.onCodexQuotaChanged(false, false);
  service.monitor.accept(currentGroup("Codex", 25, "openai-codex"));
  piConfigured = [];
  expect(codexProviders()).toEqual(["openai-codex"]);

  // Once native-codex is configured, it wins over openai-codex while providerForModel stays intact.
  nativeConfigured = true;
  service.monitor.accept(codexQuota(codexLimits(15), Date.now()));
  expect(codexProviders()).toEqual([NATIVE_CODEX]);
  expect(service.providerForModel("openai-codex/gpt-5.4")).toBe("openai-codex");

  // ACP aliases normalize without merging a distinct group that already uses the short name.
  const now = Date.now();
  const acpStateRow = (name: string, usedPct = 30) => ({
    provider: ACP,
    name,
    observedAt: now,
    availability: "available" as const,
    windows: [{ label: "5h", usedPct }],
  });
  service.monitor.accept(group(now, "Claude and GPT models", 35, ACP));
  expect(service.state().rows.find((r) => r.provider === ACP)).toMatchObject({ name: "Claude" });
  expect(
    service
      .state({ refreshing: false, rows: [acpStateRow("Claude and GPT"), acpStateRow("Claude")] })
      .rows.filter((r) => r.provider === ACP)
      .map((r) => r.name),
  ).toEqual(["Claude and GPT", "Claude"]);

  const h = setupProjects();
  h.host.projectDefaults = () => ({ quota_details_in_context: true });
  const { lead } = h.create("project");
  h.host.quotaState = () => ({
    refreshing: false,
    rows: [acpStateRow("Claude and GPT models"), acpStateRow("Claude", 40)],
  });
  const collisionStatus = await h.call(lead, "project_status");
  expect(collisionStatus).toContain("- antigravity-acp/Claude and GPT: 5h 70% left");
  expect(collisionStatus).toContain("- antigravity-acp/Claude: 5h 60% left");
});
