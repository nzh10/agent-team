import http from "node:http";
import type { TLSSocket } from "node:tls";
import { credentials, frame, rawH2Server } from "./helpers/raw-h2";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { text as readBody } from "node:stream/consumers";
import { performance } from "node:perf_hooks";
import { createGzip, gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { proxyFixture as setup, postOp, expectPaused } from "./helpers/ccpa-proxy";
import type { CcpaObservation } from "../../src/acp-proxy/limit-evidence";
import type { MetricRow } from "../../src/acp-proxy/metrics";

import { deferred } from "./helpers/async";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { agyLaunch } from "../../src/acp-provider/home";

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

it("does not replay generation after a post-upload reset and records only redacted metrics", async () => {
  const seen: { url: string | undefined; body: string; auth: string | undefined }[] = [];
  const { post, proxy, close, log } = await setup(async (req, res) => {
    const body = await readBody(req);
    seen.push({ url: req.url, body, auth: req.headers.authorization });
    if (seen.length === 1) req.socket.destroy();
    else res.end("secret-response");
  });
  expect(await (await post()).json()).toEqual({ error: "pre_header_eof" });
  expect(seen).toHaveLength(1);
  expect(JSON.parse(seen[0].body)).toMatchObject({ prompt: "secret-prompt" });
  expect(seen[0].url).toContain("?token=secret-query");
  expect(seen[0].auth).toBe("Bearer secret-auth");
  const health: unknown = await (await fetch(proxy.url + "/__health")).json();
  expect(health).toMatchObject({ retryRecoveries: 0, perModel: { "carbon-high": 1 } });
  await close();
  const logText = await readFile(log, "utf8");
  expect(logText + JSON.stringify(health)).not.toMatch(/secret-/);
  expect(JSON.parse(logText.trim())).toMatchObject({
    attempts: 1,
    proxyRetryRecovered: false,
    errorCode: "ECONNRESET",
    bytesOut: 0,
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

it("uses 15s cooldown for loadCodeAssist, observes its failures without fake quota events, and unblocks on upstream 2xx recovery", async () => {
  let time = 0,
    calls = 0,
    mode: "fail" | "429" | "ok" = "fail";
  using _clock = vi.spyOn(performance, "now").mockImplementation(() => time);
  const { proxy } = await setup((req, res) => {
    calls++;
    if (req.url?.includes("loadCodeAssist") || req.url?.includes("fetchUserInfo")) {
      if (mode === "fail") return void req.socket.destroy();
      res
        .writeHead(200, { "content-type": "application/json" })
        .end('{"cloudaicompanionProject":"p"}');
      return;
    }
    res.writeHead(mode === "429" ? 429 : 200).end("{}");
  });
  const first = vi.fn<(o: CcpaObservation) => void>();
  const second = vi.fn<(o: CcpaObservation) => void>();
  const one = proxy.registerSession(() => first);
  const two = proxy.registerSession(() => second);
  const load = (url: string) =>
    postOp(url, "loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } });

  // 2 transport blips trip loadCodeAssist with 15s initialCooldown (not 180s).
  const failed = await load(one.url);
  expect(failed.status).toBe(502);
  expect(await failed.json()).toEqual({ error: "pre_header_eof" });
  expect(first).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "proxy_error",
      operation: "loadCodeAssist",
      status: 502,
      errorClass: "pre_header_eof",
      attempts: 2,
    }),
  );

  // Other non-generation bootstrap RPCs (e.g. fetchUserInfo) also use 15s cooldown.
  const userInfoFailed = await postOp(one.url, "fetchUserInfo", {});
  expect(userInfoFailed.status).toBe(502);
  time = 15_000 - 1001;
  await expectPaused(await postOp(two.url, "fetchUserInfo", {}), 1001, 2);

  // Inside the 15s window, a non-2xx (429) on another operation must NOT clear loadCodeAssist's breaker.
  mode = "429";
  const limited = await postOp(two.url, "fetchAvailableModels", {});
  expect(limited.status).toBe(429);
  await limited.text();
  await expectPaused(await load(two.url), 1001, 2);
  expect(second).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "proxy_error",
      operation: "loadCodeAssist",
      status: 503,
      errorClass: "circuit_breaker",
      retryAfterMs: 1001,
      attempts: 2,
    }),
  );

  // Genuine upstream 2xx on streamGenerateContent immediately clears the open non-generation breaker.
  mode = "ok";
  const recovered = await postOp(two.url, "streamGenerateContent", { model: "sample" });
  expect(recovered.status).toBe(200);
  await recovered.text();

  // Still inside the original 15s window (time < 15_000), loadCodeAssist now succeeds immediately!
  const loadCallsBefore = calls;
  const unblocked = await load(two.url);
  expect(unblocked.status).toBe(200);
  expect(await unblocked.json()).toEqual({ cloudaicompanionProject: "p" });
  expect(calls).toBe(loadCallsBefore + 1);
  // loadCodeAssist 200 emits a status-only response observation (never a fake quota event).
  expect(second).toHaveBeenLastCalledWith({ kind: "response", model: "unknown", limited: false });
  expect(second.mock.calls.filter(([o]) => o.kind === "quota")).toHaveLength(1); // Only from the 429 fetchAvailableModels call, never from loadCodeAssist.
}, 10000);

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

it("streams gzipped responses byte-for-byte, propagates client aborts and retires waiting routes", async () => {
  const admit = deferred(),
    tail = deferred(),
    waiting = [deferred(), deferred()],
    upstreamClosed = deferred();
  const part1 = `chunk-one-${"x".repeat(70000)}\n`;
  const part2 = "chunk-two-tail\n";
  let calls = 0;
  const { proxy, close, log } = await setup(async (_req, res) => {
    if (++calls > 1) {
      if (calls === 2) res.once("close", upstreamClosed.resolve);
      return waiting[calls - 2].resolve();
    }
    res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
    const gzip = createGzip();
    gzip.pipe(res);
    gzip.write(part1);
    gzip.flush();
    await admit.promise;
    gzip.write(part2);
    gzip.flush();
    await tail.promise;
    gzip.end();
  });
  const route = proxy.registerSession(() => undefined);
  const post = (signal?: AbortSignal) =>
    postOp(route.url, "streamGenerateContent", { model: "m" }, signal);
  try {
    const forwarded = await post();
    expect(forwarded.status).toBe(200);
    const reader = forwarded.body!.getReader();
    const bytes = [Buffer.from((await reader.read()).value!)];
    admit.resolve();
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
    expect(Buffer.concat(bytes).toString()).toBe(part1 + part2);
    expect(calls).toBe(3);
    await close();
    expect((await metrics(log)).find((r) => r.errorClass === "client_abort")).toMatchObject({
      attempts: 1,
      circuitBreakerTripped: false,
    });
  } finally {
    admit.resolve();
    tail.resolve();
  }
});

const sonar = "gemini-4-hydrogen-sonar";

it("forwards an early H2 429 without waiting for the model tail, then attributes its reset", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const error = {
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "QUOTA_EXHAUSTED",
        metadata: { quotaResetTimeStamp: new Date(reset * 1000).toISOString() },
      },
    ],
  };
  const origin = rawH2Server((socket, type, id) => {
    if (type !== 1) return;
    // Literal :status 429; never update the initial 65535-byte upload window.
    socket.write(frame(1, 4, id, Buffer.from([8, 3, 52, 50, 57])));
    socket.write(frame(0, 1, id, Buffer.from(JSON.stringify({ error }))));
  });
  const { proxy, close, log } = await setup(origin, { ca: credentials.cert });
  const seen = vi.fn<(o: CcpaObservation) => void>();
  const route = proxy.registerSession(() => seen);
  const req = http.request(route.url + "/v1internal:streamGenerateContent", { method: "POST" });
  const response = once(req, "response");
  req.write('{"request":{"contents":["');
  req.end("x".repeat(2 ** 20) + `"]},"model":"${sonar}"}`);
  const [res] = (await response) as [http.IncomingMessage];
  expect(res.statusCode).toBe(429);
  expect(JSON.parse(await readBody(res))).toEqual({ error });
  await vi.waitFor(() =>
    expect(seen).toHaveBeenCalledExactlyOnceWith({
      kind: "response",
      model: sonar,
      limited: true,
      resetsAt: reset,
    }),
  );
  await close();
  expect(await metrics(log)).toMatchObject([{ model: sonar, statusCode: 429 }]);
});

it("releases an incomplete buffered upload on route retirement without waiting for its tail", async () => {
  const { proxy } = await setup((_req, res) => void res.end());
  const route = proxy.registerSession(() => {
    setImmediate(() => route.dispose());
    return undefined;
  });
  const req = http.request(route.url + "/v1internal:streamGenerateContent", {
    method: "POST",
    headers: { "content-length": 2 ** 20 },
  });
  const response = once(req, "response");
  req.write("{");
  try {
    const [res] = (await response) as [http.IncomingMessage];
    expect(res.statusCode).toBe(410);
    await readBody(res);
    await vi.waitFor(() => expect(proxy.health().errors).toEqual({ retiring: 1 }));
  } finally {
    req.destroy();
  }
});

it("routes foreground and detached child failures through the shared breaker without parent evidence", async () => {
  const { proxy, baseDir } = await setup((req) => {
    req.socket.destroy();
  });
  const adapter = new PiProviderAdapter(proxy);
  const env: NodeJS.ProcessEnv = {};
  adapter.bind(env, undefined, false, { piSessionId: "parent" });
  const banner = vi.fn();
  adapter.begin("antigravity-acp", "sample", [], banner);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const launch = (id: string) => {
    const { nativeCli, env } = agyLaunch(
      { command: "agy", home: baseDir, credentialId: "offline" },
      "default",
      undefined,
      id,
    );
    expect(nativeCli.args.at(-1)).toBe(env.AGY_ACP_CCPA_BASE_URL);
    return env.AGY_ACP_CCPA_BASE_URL!;
  };
  try {
    vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
    const parent = launch("parent");
    const child = launch("child");
    expect(child).toBe(proxy.url);
    vi.stubEnv("PI_SUBAGENT_CHILD", "1");
    expect(launch("parent")).toBe(child);
    const models = "fetchAvailableModels",
      generation = "streamGenerateContent";
    expect((await postOp(child, models)).status).toBe(502);
    expect((await postOp(child, generation)).status).toBe(502);
    expect(banner).not.toHaveBeenCalled();
    const catalog = () =>
      adapter.diagnose("Empty", [
        {
          type: "antigravity-acp:error",
          timestamp: 1,
          error: { code: "protocol", message: "Empty" },
          details: { reason: "empty_model_catalog" },
        },
      ]);
    expect(catalog().proxyFailure).toBeUndefined();
    expect((await postOp(parent, models)).status).toBe(503);
    expect(catalog().proxyFailure).toMatchObject({
      operation: models,
      status: 503,
      retryAfterMs: expect.any(Number) as unknown,
    });
    expect((await postOp(parent, generation)).status).toBe(502);
    expect(banner).toHaveBeenCalledOnce();
    adapter.dispose();
    expect((await postOp(parent, models)).status).toBe(410);
    expect((await postOp(child, models)).status).toBe(503);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("does not replay a generation when a silent peer blackholes the uploaded body", async () => {
  let uploads = 0;
  const origin = rawH2Server((_socket, type, _id, payload) => {
    if (type === 0 && payload.length) uploads++;
  });
  const { post, close, log } = await setup(origin, {
    ca: credentials.cert,
    pingIntervalMs: 20,
    pingTimeoutMs: 40,
  });
  const response = await post();
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "ping_timeout" });
  await close();
  expect(uploads).toBe(1);
  expect(await metrics(log)).toMatchObject([{ attempts: 1, errorCode: "ping_timeout" }]);
});

it.each(["refused", "reset-refused", "accepted", "abrupt"])(
  "replays only unprocessed H2 generation: %s",
  async (mode) => {
    let requests = 0;
    const origin = rawH2Server((socket, type, id) => {
      if (type !== 1) return;
      if (++requests > 1) return void socket.write(frame(1, 5, id, Buffer.from([0x88])));
      if (mode === "reset-refused")
        return void socket.write(frame(3, 0, id, Buffer.from([0, 0, 0, 7])));
      const payload = Buffer.alloc(8);
      if (mode === "accepted") payload.writeUInt32BE(id);
      if (mode === "abrupt") payload.writeUInt32BE(2, 4);
      socket.write(frame(7, 0, 0, payload));
      if (mode === "accepted") socket.write(frame(3, 0, id, Buffer.from([0, 0, 0, 8])));
    });
    const { post, close, log } = await setup(origin, { ca: credentials.cert });
    const response = await post();
    const safe = mode.endsWith("refused");
    expect(response.status).toBe(safe ? 200 : 502);
    await response.text();
    expect(requests).toBe(safe ? 2 : 1);
    await close();
    expect(await metrics(log)).toMatchObject([
      { errorCode: safe ? "h2_refused" : "h2_goaway", proxyRetryRecovered: safe },
    ]);
  },
);

it("keeps Standard independent of a flow-controlled Bulk upload and honors late and subsequent PING ACKs", async () => {
  const stalled = deferred(),
    closed = deferred();
  const pings: Buffer[] = [];
  let acknowledged: ReturnType<typeof deferred<void>> | undefined;
  let received = deferred();
  let bulk: TLSSocket | undefined,
    stream = 0,
    bytes = 0;
  const length = 2 ** 20;
  const origin = rawH2Server((socket, type, id, payload) => {
    if (type === 1 && !bulk) {
      bulk = socket;
      stream = id;
      socket.once("close", closed.resolve);
    }
    if (socket !== bulk) {
      if (type === 1) socket.write(frame(1, 5, id, Buffer.from([0x88])));
      return;
    }
    if (type === 4) acknowledged?.resolve();
    if (type === 6) {
      pings.push(payload);
      received.resolve();
    }
    if (type !== 0) return;
    bytes += payload.length;
    if (bytes === 65535) stalled.resolve();
    if (bytes === length) socket.write(frame(1, 5, id, Buffer.from([0x88])));
  });
  vi.useFakeTimers({
    toFake: ["performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  try {
    const { post, proxy } = await setup(origin, {
      ca: credentials.cert,
      pingIntervalMs: 100,
      pingTimeoutMs: 100,
    });
    const uploading = post("x".repeat(length));
    await stalled.promise;
    expect((await postOp(proxy.url, "fetchAvailableModels")).status).toBe(200);
    expect(proxy.health().activeH2Sessions).toBe(2);
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(500);
      await received.promise;
      // Wait for a SETTINGS round trip behind the ACK before moving the fake clock.
      acknowledged = deferred();
      bulk!.write(Buffer.concat([frame(6, 1, 0, pings.shift()), frame(4, 0)]));
      await acknowledged.promise;
      received = deferred();
    }
    expect(proxy.health().activeH2Sessions).toBe(0);
    expect(proxy.health().lastPingRttMs).not.toBeNull();
    const window = Buffer.alloc(4);
    window.writeUInt32BE(length);
    bulk!.write(Buffer.concat([frame(8, 0, 0, window), frame(8, 0, stream, window)]));
    expect((await uploading).status).toBe(200);
    await closed.promise;
    expect(bytes).toBe(length);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["advancing", "silent"])("retires a PING-silent H2 peer: %s", async (mode) => {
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
    data("a");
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
    vi.advanceTimersByTime(100);
    await ping.promise;
    vi.advanceTimersByTime(100);
    expect(proxy.health().activeH2Sessions).toBe(0);
    if (mode === "advancing") {
      expect(await (await post()).text()).toBe("fresh");
      expect(peers[1]).not.toBe(peers[0]);
      for (let i = 0; i < 10; i++) {
        data("b");
        expect(await chunk()).toBe("b");
        vi.advanceTimersByTime(200);
      }
      data("c", true);
      expect(await chunk()).toBe("c");
      expect((await reader.read()).done).toBe(true);
    } else {
      vi.advanceTimersByTime(600);
      await expect(reader.read()).rejects.toThrow();
    }
    await closed.promise;
    await close();
    if (mode === "silent") {
      expect(await metrics(log)).toMatchObject([
        { attempts: 1, errorClass: "mid_stream_eof", errorCode: "ping_timeout" },
      ]);
      expect(proxy.health().errors).toEqual({ mid_stream_eof: 1 });
    }
  } finally {
    vi.useRealTimers();
  }
});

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

it("streams uploads over the retry cap immediately and attributes failures after the model arrives", async () => {
  const observed = deferred();
  let size = 0;
  const { proxy } = await setup(async (req) => {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      observed.resolve();
    }
    req.socket.destroy();
  });
  const adapter = new PiProviderAdapter(proxy);
  const env: NodeJS.ProcessEnv = {};
  adapter.bind(env, undefined, false, { piSessionId: "owner" });
  const banner = vi.fn();
  adapter.begin("antigravity-acp", sonar, [], banner);
  const prefix = '{"request":{"contents":["',
    suffix = `"]},"model":"${sonar}"}`;
  const length = 32 * 1024 * 1024 + prefix.length + suffix.length;
  const req = http.request(env.YAAT_CCPA_ROUTE_URL + "/v1internal:streamGenerateContent", {
    method: "POST",
    headers: { "content-length": length },
  });
  const response = once(req, "response");
  req.write(prefix);
  await observed.promise;
  const block = Buffer.alloc(1024 * 1024, 97);
  for (let i = 0; i < 32; i++) if (!req.write(block)) await once(req, "drain");
  req.end(suffix);
  const [resp] = (await response) as [http.IncomingMessage];
  expect(resp.statusCode).toBe(502);
  await readBody(resp);
  expect(size).toBe(length);
  expect(banner).toHaveBeenCalledOnce();
  expect(adapter.diagnose("streamGenerateContent failed").proxyFailure).toMatchObject({
    model: sonar,
    attempts: 1,
    status: 502,
  });
});

const restartNoticeSubagents =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T15:05:52Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.\n</SYSTEM_MESSAGE>";
const restartNoticeTasksOnly =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T16:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your background tasks have been stopped due to server restart. Interrupted subagents are being resumed automatically and may report back on their own. Please resume your work and restart tasks as needed.\n</SYSTEM_MESSAGE>";

it("strips false restart notices on buffered generation requests, updates cloned content-length, aligns breaker keys, and preserves reservation accounting", async () => {
  let failGeneration = false;
  let time = 0;
  using _clock = vi.spyOn(performance, "now").mockImplementation(() => time);
  const received: { url: string; contentLength: string | undefined; body: Buffer }[] = [];
  const { proxy } = await setup(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    received.push({
      url: req.url!,
      contentLength: req.headers["content-length"],
      body,
    });
    if (failGeneration) return void req.socket.destroy();
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });

  const userTurn = {
    role: "user",
    parts: [
      { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
      { text: "<USER_REQUEST>\nContinue\n</USER_REQUEST>" },
    ],
  };
  const modelTurn = {
    role: "model",
    parts: [{ text: "Working on it.", thoughtSignature: "sig-xyz==" }],
  };
  const dirtyObj = {
    model: "gemini-4-neon-high",
    request: {
      contents: [
        userTurn,
        { role: "user", parts: [{ text: restartNoticeSubagents }] },
        { role: "user", parts: [{ text: restartNoticeTasksOnly }] },
        modelTurn,
      ],
    },
  };
  const cleanJson = JSON.stringify({
    model: "gemini-4-neon-high",
    request: { contents: [userTurn, modelTurn] },
  });
  const goEscapedDirty = JSON.stringify(dirtyObj)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  const goEscapedClean = cleanJson.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");

  // 1. Both streamGenerateContent and generateContent strip notices and update content-length.
  for (const op of ["streamGenerateContent", "generateContent"]) {
    const res = await fetch(`${proxy.url}/v1internal:${op}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer token" },
      body: goEscapedDirty,
    });
    expect(res.status).toBe(200);
    await res.text();
    const last = received.at(-1)!;
    expect(last.body.toString("utf8")).toBe(goEscapedClean);
    expect(last.contentLength).toBe(String(Buffer.byteLength(goEscapedClean)));
    expect(Number(last.contentLength)).toBeLessThan(Buffer.byteLength(goEscapedDirty));
  }

  // 2. Breaker key is computed from the rewritten body: tripping on the dirty payload
  // blocks the equivalent clean payload under the same circuit breaker entry.
  failGeneration = true;
  const dirtyBody = JSON.stringify(dirtyObj);
  const callsBeforeTrip = received.length;
  for (let i = 0; i < 2; i++) {
    const res = await fetch(`${proxy.url}/v1internal:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: dirtyBody,
    });
    expect(res.status).toBe(502);
    await res.text();
  }
  expect(received.length).toBe(callsBeforeTrip + 2);
  const blockedClean = await fetch(`${proxy.url}/v1internal:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: cleanJson,
  });
  await expectPaused(blockedClean, 15_000, 2);
  expect(received.length).toBe(callsBeforeTrip + 2);

  // 3. Reservation accounting: 3 sequential 24 MiB stripped requests exceed 2 * 32 MiB cap
  // cumulatively; if reservation leaked, the 3rd request would fall back to unbuffered
  // streaming and fail to strip.
  failGeneration = false;
  time += 200_000;
  const bigPad = "a".repeat(24 * 1024 * 1024);
  for (let i = 0; i < 3; i++) {
    const bigDirty = JSON.stringify({
      model: "gemini-4-neon-high",
      request: {
        contents: [
          { role: "user", parts: [{ text: `<USER_REQUEST>\n${i}:${bigPad}\n</USER_REQUEST>` }] },
          { role: "user", parts: [{ text: restartNoticeSubagents }] },
        ],
      },
    });
    const bigClean = JSON.stringify({
      model: "gemini-4-neon-high",
      request: {
        contents: [
          { role: "user", parts: [{ text: `<USER_REQUEST>\n${i}:${bigPad}\n</USER_REQUEST>` }] },
        ],
      },
    });
    const res = await fetch(`${proxy.url}/v1internal:streamGenerateContent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bigDirty,
    });
    expect(res.status).toBe(200);
    await res.text();
    const last = received.at(-1)!;
    expect(last.body.length).toBe(Buffer.byteLength(bigClean));
    expect(last.contentLength).toBe(String(Buffer.byteLength(bigClean)));
  }
}, 15_000);

it("passes through compressed, non-generation, streamed/chunked, malformed JSON, and user-pasted notices untouched", async () => {
  const seen: { url: string; encoding: string | undefined; body: Buffer }[] = [];
  const { proxy } = await setup(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    seen.push({
      url: req.url!,
      encoding: req.headers["content-encoding"],
      body: Buffer.concat(chunks),
    });
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });

  const strippableJson = JSON.stringify({
    model: "gemini-4-neon-high",
    request: {
      contents: [
        { role: "user", parts: [{ text: "<USER_REQUEST>\nHello\n</USER_REQUEST>" }] },
        { role: "user", parts: [{ text: restartNoticeSubagents }] },
      ],
    },
  });

  // 1. Compressed (content-encoding: gzip) generation request passes through untouched.
  const gzipped = gzipSync(Buffer.from(strippableJson));
  const gzRes = await fetch(`${proxy.url}/v1internal:streamGenerateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: gzipped,
  });
  expect(gzRes.status).toBe(200);
  await gzRes.text();
  expect(seen.at(-1)!.encoding).toBe("gzip");
  expect(seen.at(-1)!.body.equals(gzipped)).toBe(true);

  // 2. Non-generation route passes through untouched.
  const nonGenRes = await fetch(`${proxy.url}/v1internal:countTokens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: strippableJson,
  });
  expect(nonGenRes.status).toBe(200);
  await nonGenRes.text();
  expect(seen.at(-1)!.body.toString("utf8")).toBe(strippableJson);

  // 3. Streamed/chunked (transfer-encoding: chunked) generation request passes through untouched.
  const chunkedReq = http.request(`${proxy.url}/v1internal:streamGenerateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
  });
  const chunkedResp = once(chunkedReq, "response");
  chunkedReq.write(strippableJson.slice(0, 64));
  chunkedReq.end(strippableJson.slice(64));
  const [chunkedRes] = (await chunkedResp) as [http.IncomingMessage];
  expect(chunkedRes.statusCode).toBe(200);
  await readBody(chunkedRes);
  expect(seen.at(-1)!.body.toString("utf8")).toBe(strippableJson);

  // 4. Malformed JSON generation request fails open and passes through untouched.
  const malformed = strippableJson + " trailing";
  const malformedRes = await fetch(`${proxy.url}/v1internal:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: malformed,
  });
  expect(malformedRes.status).toBe(200);
  await malformedRes.text();
  expect(seen.at(-1)!.body.toString("utf8")).toBe(malformed);

  // 5. User-pasted 520-char notice inside <USER_REQUEST> passes through untouched.
  const pasted = JSON.stringify({
    model: "gemini-4-neon-high",
    request: {
      contents: [
        { role: "user", parts: [{ text: "<USER_REQUEST>\nFirst\n</USER_REQUEST>" }] },
        {
          role: "user",
          parts: [{ text: `<USER_REQUEST>\n${restartNoticeSubagents}\n</USER_REQUEST>` }],
        },
      ],
    },
  });
  const pastedRes = await fetch(`${proxy.url}/v1internal:streamGenerateContent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: pasted,
  });
  expect(pastedRes.status).toBe(200);
  await pastedRes.text();
  expect(seen.at(-1)!.body.toString("utf8")).toBe(pasted);
});
