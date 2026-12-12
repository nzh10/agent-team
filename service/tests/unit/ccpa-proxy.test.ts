import { ccpaRequest } from "../../src/acp-proxy/monitor-usage";
import http from "node:http";
import type { TLSSocket } from "node:tls";
import { credentials, frame, rawH2Server } from "./helpers/raw-h2";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { text as readBody } from "node:stream/consumers";
import { performance } from "node:perf_hooks";
import { brotliCompressSync, createGzip, gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { proxyFixture as setup, postOp, expectPaused } from "./helpers/ccpa-proxy";
import type { CcpaObservation } from "../../src/acp-proxy/limit-evidence";
import type { MetricRow } from "../../src/acp-proxy/metrics";

import { deferred } from "./helpers/async";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { recordUsage } from "../../src/usage/ledger";
import { readUsage, writePricing } from "../usage-fixtures";

async function metrics(log: string): Promise<MetricRow[]> {
  return (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as MetricRow);
}

async function expectPostStatuses(post: () => Promise<Response>, statuses: number[]) {
  for (const status of statuses) {
    const response = await post();
    expect(response.status).toBe(status);
    await response.text();
  }
}

it("retries exactly one pre-header reset, forwards the original request, and records only redacted metrics", async () => {
  const seen: { url: string | undefined; body: string; auth: string | undefined }[] = [];
  const { post, proxy, close, log } = await setup(async (req, res) => {
    const body = await readBody(req);
    seen.push({ url: req.url, body, auth: req.headers.authorization });
    if (seen.length === 1) req.socket.destroy();
    else res.end("secret-response");
  });
  expect(await (await post()).text()).toBe("secret-response");
  expect(seen).toHaveLength(2);
  expect(seen[0]).toEqual(seen[1]);
  expect(seen[0].url).toContain("?token=secret-query");
  expect(seen[0].auth).toBe("Bearer secret-auth");
  const health: unknown = await (await fetch(proxy.url + "/__health")).json();
  expect(health).toMatchObject({ retryRecoveries: 1, perModel: { "carbon-high": 1 } });
  await close();
  const logText = await readFile(log, "utf8");
  expect(logText + JSON.stringify(health)).not.toMatch(/secret-/);
  expect(JSON.parse(logText.trim())).toMatchObject({
    attempts: 2,
    proxyRetryRecovered: true,
    errorCode: "ECONNRESET",
    bytesOut: 15,
  });
}, 10000);

it.each(["fetchAvailableModels", "retrieveUserQuotaSummary"] as const)(
  "shares the %s cooldown across routes and reports the remaining wait",
  async (operation) => {
    let time = 0,
      calls = 0;
    using _clock = vi.spyOn(performance, "now").mockImplementation(() => time);
    const { proxy } = await setup((req, res) => {
      if (++calls <= 2) req.socket.destroy();
      else res.writeHead(calls === 3 ? 429 : 200).end("{}");
    });
    const first = vi.fn(),
      second = vi.fn<(o: CcpaObservation) => void>();
    const send = (url: string) => postOp(url, operation);
    const one = proxy.registerSession(() => first),
      two = proxy.registerSession(() => second);
    const failure = await send(one.url);
    expect(failure.status).toBe(502);
    expect(await failure.json()).toEqual({ error: "pre_header_eof" });
    const observed = { kind: "proxy_error", operation, attempts: 2 };
    expect(first).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...observed, status: 502, errorClass: "pre_header_eof" }),
    );
    time = 15_000 - 1001;
    const error = "circuit_breaker",
      retryAfterMs = 1001;
    await expectPaused(await send(two.url), retryAfterMs, 2);
    expect(second.mock.calls).toEqual([
      [{ ...observed, model: "sample", status: 503, errorClass: error, retryAfterMs }],
    ]);
    expect(calls).toBe(2);
    time = 15_000;
    await expectPostStatuses(() => send(two.url), [429, 200]);
    expect(second.mock.calls.map(([o]) => o.kind)).toEqual(["proxy_error", "quota", "quota"]);
    expect(calls).toBe(4);
  },
  10000,
);

it("isolates session routes, observes only model-specific exhaustion, and forwards the original URL and bytes", async () => {
  let body: unknown,
    status = 200;
  const paths: string[] = [];
  const { proxy } = await setup((req, res) => {
    paths.push(req.url!);
    res.writeHead(status);
    res.end(JSON.stringify(body));
  });
  const a = vi.fn(),
    b = vi.fn();
  const one = proxy.registerSession(() => a),
    two = proxy.registerSession(() => b);
  const at = Math.floor(Date.now() / 1000) + 600,
    resetTime = new Date(at * 1000).toISOString();
  const send = async (url: string, operation: string) => {
    const calls = paths.length;
    const response = await postOp(url, `${operation}?alt=sse`);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(body);
    expect(paths).toHaveLength(calls + 1);
    expect(paths.at(-1)).toBe(`/v1internal:${operation}?alt=sse`);
  };
  body = {
    models: {
      full: { quotaInfo: { remainingFraction: 1, resetTime } },
      sample: { quotaInfo: { remainingFraction: 0, resetTime } },
    },
  };
  await send(one.url, "fetchAvailableModels");
  expect(a).toHaveBeenLastCalledWith({ kind: "quota", exhausted: new Map([["sample", at]]) });
  body = {
    groups: [{ displayName: "Gemini Models", buckets: [{ remainingFraction: 0, resetTime }] }],
  };
  await send(one.url, "retrieveUserQuotaSummary");
  expect(a).toHaveBeenLastCalledWith({ kind: "quota", exhausted: new Map() });
  status = 429;
  body = {
    error: {
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "QUOTA_EXHAUSTED",
          metadata: { quotaResetTimeStamp: resetTime },
        },
      ],
    },
  };
  await send(two.url, "streamGenerateContent");
  expect(b).toHaveBeenLastCalledWith({
    kind: "response",
    model: "sample",
    limited: true,
    resetsAt: at,
  });
  body = { error: { status: "PERMISSION_DENIED" } };
  await send(two.url, "streamGenerateContent");
  expect(b).toHaveBeenLastCalledWith({ kind: "response", model: "sample", limited: false });
  body = { error: { status: "RESOURCE_EXHAUSTED", message: "usage_not_included" } };
  await send(two.url, "streamGenerateContent");
  expect(b).toHaveBeenLastCalledWith({ kind: "response", model: "sample", limited: false });
  status = 403;
  await send(two.url, "streamGenerateContent");
  expect(b).toHaveBeenLastCalledWith({ kind: "rejected", model: "sample", status });
  expect(a).toHaveBeenCalledTimes(2);
  expect(b).toHaveBeenCalledTimes(4);
  one.dispose();
  two.dispose();
  expect((await fetch(`${one.url}/v1internal:fetchAvailableModels`)).status).toBe(410);
});

it("observes SDK error lines without holding or changing a stream and retires pre-header retries", async () => {
  const admit = deferred(),
    tail = deferred(),
    waiting = [deferred(), deferred()],
    upstreamClosed = deferred();
  const prefix = `data: ${"x".repeat(70000)}\n\ndata: {"response":{"candidates":[{"error":{"code":400}}]}}\n\n`;
  const suffix =
    'data: {"response":{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"bad"}}}\r\n\r\n';
  let calls = 0;
  const { proxy, close, log } = await setup(async (_req, res) => {
    if (++calls > 1) {
      if (calls === 2) res.once("close", upstreamClosed.resolve);
      return waiting[calls - 2].resolve();
    }
    vi.advanceTimersByTime(600_000); // Healthy inference, no headers or transport fault yet.
    vi.useRealTimers();
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
    const gzip = createGzip();
    gzip.pipe(res);
    gzip.write(prefix + suffix.slice(0, 10));
    gzip.flush();
    await admit.promise;
    gzip.write(suffix.slice(10));
    gzip.flush();
    await tail.promise;
    gzip.end();
  });
  const seen = vi.fn<(event: CcpaObservation) => void>(),
    route = proxy.registerSession(() => seen);
  const post = (signal?: AbortSignal) =>
    postOp(route.url, "streamGenerateContent", { model: "m" }, signal);
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const forwarded = await post();
    expect(forwarded.status).toBe(200);
    const reader = forwarded.body!.getReader(),
      bytes = [Buffer.from((await reader.read()).value!)];
    const evidence = () =>
      seen.mock.calls.map(([event]) => event).filter((event) => event.kind !== "decoding");
    const streaming = { kind: "streaming", model: "m" };
    expect(evidence()).toEqual([streaming]);
    admit.resolve();
    await vi.waitFor(() =>
      expect(evidence()).toEqual([
        streaming,
        { kind: "rejected", model: "m", status: 400, streamMessage: "bad" },
      ]),
    );
    const controller = new AbortController();
    const cancelled = post(controller.signal);
    await waiting[0].promise;
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    await upstreamClosed.promise;
    const retry = post();
    await waiting[1].promise;
    route.dispose();
    expect((await retry).status).toBe(410);
    expect((await post()).status).toBe(410);
    tail.resolve();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes.push(Buffer.from(next.value));
    }
    expect(Buffer.concat(bytes).toString()).toBe(prefix + suffix);
    expect(calls).toBe(3);
    await close();
    expect((await metrics(log)).find((r) => r.errorClass === "client_abort")).toMatchObject({
      attempts: 1,
      circuitBreakerTripped: false,
    });
  } finally {
    vi.useRealTimers();
    admit.resolve();
    tail.resolve();
  }
});

const flash = "gemini-2.5-flash-lite",
  sonar = "gemini-4-hydrogen-sonar";

it("excludes child requests and an oversized primary sonar request from monitor usage", () => {
  const classified = (model: string, request: object, activeModel = "main") =>
    ccpaRequest(Buffer.from(JSON.stringify({ project: "test", model, request })), activeModel);
  expect(classified("gemini-4-neon", {})?.monitor).toBe(false);
  expect(classified(flash, { tools: [{ name: "read" }] })?.monitor).toBe(false);
  expect(classified(sonar, { contents: ["x".repeat(2 ** 20)] }, sonar)?.monitor).toBe(false);
});

it("records only monitor usage on the owning route, from bounded SSE or a JSON response", async () => {
  const usageMetadata = {
    promptTokenCount: 30,
    cachedContentTokenCount: 20,
    candidatesTokenCount: 3,
    thoughtsTokenCount: 6,
  };
  const json = JSON.stringify({ usageMetadata });
  const sse =
    `data: {"usageMetadata":{"promptTokenCount":1}}\n\ndata: ${"x".repeat(1100000)}\n\n` +
    `data: ${JSON.stringify({ response: { usageMetadata } })}\r\n\r\ndata: [DONE]\n\n`;
  let status = 200;
  const { proxy, baseDir, close, log } = await setup((req, res) => {
    req.resume();
    if (req.url!.includes("streamGenerateContent")) {
      res.writeHead(status, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      const bytes = gzipSync(sse);
      res.write(bytes.subarray(0, 7));
      res.end(bytes.subarray(7));
    } else {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(json);
    }
  });
  writePricing(baseDir, {
    schedules: [
      {
        channel: "antigravity-acp",
        effective: "2026-01-01",
        input: 1,
        output: 1,
        cacheRead: 1,
        cacheWrite: 1,
      },
    ],
  });
  const adapter = new PiProviderAdapter(proxy);
  const env: NodeJS.ProcessEnv = {};
  const record = vi.fn((fact: Parameters<typeof recordUsage>[1]) => recordUsage(baseDir, fact));
  adapter.bind(env, undefined, false, {
    piSessionId: "owner",
    workspaceId: "workspace",
    record,
  });
  const post = async (
    model: string,
    request: object = {},
    stream = false,
    url = env.AGY_ACP_CCPA_BASE_URL,
  ) => {
    const op = stream ? "streamGenerateContent?alt=sse" : "generateContent";
    const response = await postOp(url!, op, { project: "test", model, request });
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(stream ? sse : json);
  };
  adapter.begin("antigravity-acp", flash);
  await post(flash);
  adapter.begin("antigravity-acp", "gemini-4-hydrogen");
  await post(flash, {}, false, proxy.url); // Standalone traffic has no owner.
  status = 429;
  await post(flash);
  status = 200;
  expect(record).not.toHaveBeenCalled();
  const started = Date.now();
  await post(flash);
  await post(sonar, { contents: [{ parts: [{ text: "x".repeat(2 ** 20) }] }] }, true);
  await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));
  const observations = readUsage(baseDir);
  expect(observations.map((row) => row.model)).toEqual([flash, sonar]);
  for (const row of observations) {
    expect(row).toMatchObject({
      source: "acp",
      channel: "antigravity-acp",
      unit: "inference",
      sessionId: "owner",
      piSessionId: "owner",
      workspaceId: "workspace",
      input: 10,
      output: 9,
      cacheRead: 20,
      cacheWrite: 0,
      price: { kind: "channel-estimate", usd: 39 / 1000000 },
    });
    expect(row.timestamp).toBeGreaterThanOrEqual(started);
  }
  const failed = vi.fn(() => {
    throw new Error("recorder unavailable");
  });
  const route = proxy.registerSession(() => undefined, {
    activeModel: () => undefined,
    record: failed,
  });
  await post(flash, {}, false, route.url);
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
  await close();
  const large = (await metrics(log)).find((row) => row.bytesIn > 2 ** 20);
  expect(large).toMatchObject({ model: sonar });
  expect(observations[1].id).toBe(`monitor:${large?.reqId}`);
});

const rejected = { error: { code: 400, message: "bad" } };
const usageOnly = { usageMetadata: {} };
it.each([
  ["gzip", rejected, ["rejected"]],
  ["br", rejected, ["rejected"]],
  ["gzip padding", usageOnly, ["interrupted"]],
  ["br padding", usageOnly, ["interrupted"]],
  ["retire", usageOnly, []],
  ["abort", usageOnly, []],
  ["too large", { text: "x".repeat(2 ** 20) }, ["unobserved"]],
  [
    "continuation",
    { ...usageOnly, candidates: [{ finishReason: "CONTINUATION" }] },
    ["interrupted"],
  ],
  ["stop", { response: { candidates: [{ finishReason: "STOP" }] } }, ["response"]],
  ["blocked", { promptFeedback: { blockReason: "SAFETY" } }, ["response"]],
] as const)(
  "settles only observable, pre-terminal upstream cuts: %s",
  async (mode, data, expected) => {
    const cut = deferred(),
      upstreamClosed = deferred();
    const sse = `data: ${JSON.stringify(data)}\n\n`;
    const bytes = mode.endsWith("padding")
      ? Buffer.concat([
          (mode.startsWith("br") ? brotliCompressSync : gzipSync)(sse),
          Buffer.alloc(1),
        ])
      : mode === "br"
        ? brotliCompressSync(sse)
        : mode === "gzip"
          ? gzipSync(sse).subarray(0, -8)
          : Buffer.from(sse);
    const { proxy, close, log } = await setup(async (_req, res) => {
      res.once("close", upstreamClosed.resolve);
      if (/^(gzip|br)/.test(mode)) res.setHeader("content-encoding", mode.split(" ")[0]);
      res.write(bytes);
      await cut.promise;
      res.destroy();
    });
    const seen = vi.fn<(observation: CcpaObservation) => void>(),
      route = proxy.registerSession(() => seen);
    const req = http.request(`${route.url}/v1internal:streamGenerateContent`, { method: "POST" });
    req.end('{"model":"m"}');
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    const chunks: Buffer[] = [];
    let received = 0;
    res.on("data", (buf: Buffer) => {
      chunks.push(buf);
      if ((received += buf.length) !== bytes.length) return;
      if (mode === "retire") route.dispose();
      if (mode === "abort") res.destroy();
      else cut.resolve();
    });
    await once(res, "close").catch(() => {});
    if (mode === "abort") await upstreamClosed.promise;
    cut.resolve();
    await close();
    const result = seen.mock.calls
      .map(([o]) => o.kind)
      .filter((k) => !["streaming", "decoding"].includes(k));
    expect(result).toEqual(expected);
    const errorClass =
      mode === "abort" ? "client_abort" : mode === "retire" ? "retiring" : "mid_stream_eof";
    expect(await metrics(log)).toMatchObject([
      {
        errorClass,
        attempts: 1,
        ...(errorClass === "mid_stream_eof" && { errorCode: "ECONNRESET" }),
      },
    ]);
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    expect(res.complete).toBe(false);
  },
);

it.each(["advancing", "silent", "hard deadline", "idle"])(
  "retires a PING-silent H2 peer: %s",
  async (mode) => {
    const ping = deferred(),
      closed = deferred();
    const peers: TLSSocket[] = [];
    let data!: (text: string, end?: boolean) => void;
    const origin = rawH2Server((socket, type, id) => {
      if (type === 6) return ping.resolve(); // Deliberately withhold the ACK.
      if (type !== 1) return;
      peers.push(socket);
      socket.write(frame(1, 4, id, Buffer.from([0x88]))); // :status 200
      if (peers.length > 1) return void socket.write(frame(0, 1, id, Buffer.from("fresh")));
      socket.once("close", closed.resolve);
      data = (s, end = false) => {
        socket.write(frame(0, Number(end), id, Buffer.from(s)));
      };
      data("a", mode === "idle");
    });
    vi.useFakeTimers({
      toFake: ["performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const { post, close, log, proxy } = await setup(origin, {
        ca: credentials.cert,
        pingIntervalMs: 100,
        pingTimeoutMs: 100,
      });
      const reader = (await post()).body!.getReader();
      const chunk = async () => Buffer.from((await reader.read()).value!).toString();
      expect(await chunk()).toBe("a");
      if (mode === "idle") expect((await reader.read()).done).toBe(true);
      vi.advanceTimersByTime(100);
      await ping.promise;
      vi.advanceTimersByTime(100);
      expect(proxy.health().activeH2Sessions).toBe(0);
      if (mode === "idle") await closed.promise; // no further clock advance
      if (mode === "advancing" || mode === "idle") {
        expect(await (await post()).text()).toBe("fresh");
        expect(peers[1]).not.toBe(peers[0]);
      }
      if (mode === "advancing" || mode === "hard deadline") {
        for (let i = 0; i < (mode === "advancing" ? 2 : 6); i++) {
          data("b");
          expect(await chunk()).toBe("b");
          vi.advanceTimersByTime(200);
        }
      }
      if (mode === "advancing") {
        data("c", true);
        expect(await chunk()).toBe("c");
        expect((await reader.read()).done).toBe(true);
      } else if (mode !== "idle") {
        if (mode === "silent") vi.advanceTimersByTime(100);
        await expect(reader.read()).rejects.toThrow();
      }
      await closed.promise;
      await close();
      if (["silent", "hard deadline"].includes(mode)) {
        expect(await metrics(log)).toMatchObject([
          { attempts: 1, errorClass: "mid_stream_eof", errorCode: "ping_timeout" },
        ]);
        expect(proxy.health().errors).toEqual({ mid_stream_eof: 1 });
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it("leases one probe per window during an outage, releases on retirement and ages out", async () => {
  let time = 0,
    calls = 0,
    holding = false;
  using _clock = vi.spyOn(performance, "now").mockImplementation(() => time);
  const entered = deferred();
  const { proxy, close, log } = await setup((req, res) => {
    if (req.url!.endsWith("?other")) return void res.end("healthy");
    // First exhaust the request's internal retry budget, then outlast its failure TTL.
    if (++calls === 1) time += 200_000;
    else if (calls === 2) time += 181_000;
    if (req.url!.endsWith("?slow")) time += 240_000;
    if (holding) return entered.resolve();
    req.socket.destroy();
  });
  const op = "generateContent",
    post = () => postOp(proxy.url, op);
  await expectPostStatuses(post, [502, 502]);
  await expectPaused(await post(), 15_000, 2);
  time += 15_000;
  holding = true;
  const owner = proxy.registerSession(() => undefined),
    probe = postOp(owner.url, op);
  await entered.promise;
  await Promise.all(Array.from({ length: 10 }, () => expectPostStatuses(post, [503])));
  expect(await (await postOp(proxy.url, op + "?other")).text()).toBe("healthy");
  owner.dispose();
  expect((await probe).status).toBe(410);
  holding = false;
  expect(calls).toBe(3);
  for (const cooldown of [30000, 60000, 120000, 180000, 180000, 15000]) {
    await expectPostStatuses(post, [502]);
    await expectPaused(await post(), cooldown, calls - 1);
    time += cooldown;
    if (calls === 8) time += 3600_000;
  }
  const slow = () => postOp(proxy.url, op + "?slow");
  await expectPostStatuses(slow, [502]);
  await expectPaused(await slow(), 15_000, 1);
  await close();
  const rows = await metrics(log);
  expect(rows.filter((r) => r.breaker === "probe_failed").map((r) => r.attempts)).toEqual(
    Array(6).fill(1),
  );
  expect(rows.filter((r) => r.breaker === "probe")).toMatchObject([{ errorClass: "retiring" }]);
  expect(
    rows.filter((r) => r.breaker === "blocked").every((r) => !r.attempts && r.retryAfterMs),
  ).toBe(true);
  expect(calls).toBe(10);
}, 10_000);

it("streams uploads over the retry cap before the client finishes sending", async () => {
  const observed = deferred();
  let size = 0;
  const { proxy } = await setup(async (req, res) => {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      observed.resolve();
    }
    res.end(String(size));
  });
  const length = 32 * 1024 * 1024 + 1;
  const req = http.request(proxy.url + "/upload", {
    method: "POST",
    headers: { "content-length": length },
  });
  const response = once(req, "response");
  req.write("x");
  await observed.promise;
  const block = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 32; i++) if (!req.write(block)) await once(req, "drain");
  req.end();
  const [resp] = (await response) as [http.IncomingMessage];
  expect(await readBody(resp)).toBe(String(length));
});
