import http from "node:http";
import { createHash, randomUUID, randomInt } from "node:crypto";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { PassThrough, type Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  ccpaObservation,
  observationCap,
  streamEvidence,
  type CcpaOperation,
  type ObserveRequest,
} from "./limit-evidence";
import { UpstreamPool } from "./pool";
import { ProxyMetrics, transportCode, type MetricRow, type ProxyHealth } from "./metrics";
import {
  CcpaRequest,
  monitorResponse,
  observeResponse,
  type MonitorObserver,
} from "./monitor-usage";
import { stripRestartNotice } from "./strip-restart-notice";

export interface CcpaProxyOptions {
  baseDir: string;
  upstreamUrl?: string;
  port?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  maxRetries?: number;
  retryBudgetMs?: number;
  retryBackoffMs?: readonly [number, number];
  /** Optional private CA for a configured upstream. */
  ca?: string | Buffer;
}
export interface CcpaProxy {
  url: string;
  registerSession(
    observe: ObserveRequest,
    monitor?: MonitorObserver,
  ): { url: string; dispose(): void };
  close(): Promise<void>;
  health(): ProxyHealth;
}

const cap = 32 * 1024 * 1024;
const metadataReads = new Set([
  "loadCodeAssist",
  "fetchAvailableModels",
  "listExperiments",
  "retrieveUserQuotaSummary",
  "fetchUserInfo",
  "fetchAdminControls",
]);

const initialCooldown = 15_000;
const maxCooldown = 180_000;
type BudgetEntry = {
  attempts: number;
  wait: number;
  until: number;
  generation: boolean;
  // Only generation requests retain an open breaker after the deadline.
  cooldown?: number;
  probing?: boolean;
};

class FailureBudget {
  private entries = new Map<string, BudgetEntry>();

  private tripped(item: BudgetEntry) {
    return item.attempts >= 2 || item.wait >= 240_000;
  }

  canRetryNormally(key: string) {
    const item = this.entries.get(key);
    return (
      !item ||
      !this.tripped(item) ||
      (item.cooldown === undefined && item.until <= performance.now())
    );
  }

  admit(key: string) {
    const item = this.entries.get(key);
    if (!item || !this.tripped(item)) return;
    const remaining = Math.ceil(item.until - performance.now());
    if (remaining > 0 || item.probing)
      return { item, retryAfterMs: remaining > 0 ? remaining : initialCooldown };
    if (item.cooldown !== undefined) {
      // Age the escalation tier, not an outstanding probe's ownership.
      if (remaining <= -maxCooldown) item.cooldown = 0;
      item.probing = true;
      return { item };
    }
  }

  fail(
    key: string,
    started: number,
    elapsed: number,
    ttl: number,
    generation: boolean,
    probe?: BudgetEntry,
  ) {
    const prior = this.entries.get(key);
    // Normal dials already in flight when the circuit opened cannot extend it.
    if (prior?.cooldown !== undefined && !probe)
      return Math.max(0, Math.ceil(prior.until - performance.now()));
    // An attempt admitted inside the TTL can itself take longer than the TTL.
    const item: BudgetEntry =
      probe ??
      (prior && prior.until > started ? prior : { attempts: 0, wait: 0, until: 0, generation });
    item.attempts++;
    item.wait += elapsed;
    const tripped = this.tripped(item);
    if (tripped && generation)
      item.cooldown = Math.min(maxCooldown, Math.max(initialCooldown, (item.cooldown ?? 0) * 2));
    item.until = performance.now() + (item.cooldown ?? ttl);
    if (this.remember(key, item) && tripped) return item.cooldown ?? ttl;
  }

  private remember(key: string, item: BudgetEntry) {
    this.entries.delete(key);
    if (this.entries.size >= 512) {
      // Never evict an in-flight lease and let a second same-key dial through.
      for (const [oldest, entry] of this.entries) {
        if (entry.probing) continue;
        this.entries.delete(oldest);
        break;
      }
      if (this.entries.size >= 512) return false;
    }
    this.entries.set(key, item);
    return true;
  }

  connected(key: string | undefined, probe?: BudgetEntry, successful = false) {
    // A normal dial from before the outage cannot release someone else's lease.
    if (key && (probe || !this.entries.get(key)?.probing)) this.entries.delete(key);
    if (successful) {
      // Genuine upstream recovery clears pending/open non-generation bootstrap breakers.
      for (const [entryKey, entry] of this.entries) {
        if (!entry.generation && entry.cooldown === undefined && !entry.probing)
          this.entries.delete(entryKey);
      }
    }
  }
}

function transportError(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException)?.code ?? "";
  if (
    [
      "ping_timeout",
      "pre_header_eof",
      "tls_eof",
      "h2_goaway",
      "h2_refused",
      "connect_error",
    ].includes(code)
  )
    return code;
  if (code === "ECONNRESET" || code === "EPIPE" || code === "ERR_STREAM_PREMATURE_CLOSE")
    return "pre_header_eof";
  if (code === "ERR_HTTP2_GOAWAY_SESSION") return "h2_goaway";
  if (
    [
      "ERR_HTTP2_ERROR",
      "ERR_HTTP2_STREAM_ERROR",
      "ERR_HTTP2_SESSION_ERROR",
      "ERR_HTTP2_INVALID_SESSION",
      "ERR_HTTP2_STREAM_CANCEL",
      "ERR_HTTP2_INVALID_STREAM",
    ].includes(code)
  )
    return "h2_error";
  if (
    ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH", "EAI_AGAIN", "ENETUNREACH"].includes(
      code,
    )
  )
    return "connect_error";
  return null;
}

function json(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

export async function startCcpaProxy(opts: CcpaProxyOptions): Promise<CcpaProxy> {
  const pool = new UpstreamPool({
    upstreamUrl: opts.upstreamUrl ?? "https://daily-cloudcode-pa.googleapis.com",
    pingIntervalMs: opts.pingIntervalMs ?? 25_000,
    pingTimeoutMs: opts.pingTimeoutMs ?? 10_000,
    ca: opts.ca,
  });
  const [retryBackoffMin, retryBackoffMax] = opts.retryBackoffMs ?? [1500, 3001];
  const metrics = new ProxyMetrics(opts.baseDir);
  const health = () => metrics.health(pool.activeH2Sessions, pool.lastPingRttMs);
  const budget = new FailureBudget();
  const routes = new Map<
    string,
    { observe: ObserveRequest; monitor?: MonitorObserver; retiring: AbortController }
  >();
  let observationSlots = 4;
  let monitorSlots = 4;
  let reserved = 0;
  const tasks = new Set<Promise<void>>();

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    req.socket.setNoDelay(true);
    let path = req.url ?? "/";
    const prefix = /^\/_yaat\/([a-f0-9-]+)(?=\/)/.exec(path);
    const session = prefix ? routes.get(prefix[1]) : undefined;
    if (prefix) {
      if (!session) return json(res, 410, { error: "session_retired" });
      path = path.slice(prefix[0].length);
    }
    if (req.method === "GET" && path === "/__health") return json(res, 200, health());
    if (!path.startsWith("/") || path.startsWith("//")) {
      return json(res, 400, { error: "invalid_path" });
    }

    const method = req.method ?? "GET";
    const start = performance.now();
    // Never persist arbitrary paths or query values; only the CCPA operation is diagnostic.
    const route = /^\/v1internal:[A-Za-z]{1,80}(?=\?|$)/.exec(path)?.[0] ?? "/other";
    const operation = route.slice("/v1internal:".length) as CcpaOperation;
    // Capture the owner at admission, never on response (which could arrive
    // after another turn started, or after the process was replaced).
    const observer =
      session &&
      method === "POST" &&
      [
        "streamGenerateContent",
        "fetchAvailableModels",
        "retrieveUserQuotaSummary",
        "loadCodeAssist",
      ].includes(operation)
        ? session.observe(operation)
        : undefined;
    const generation =
      method === "POST" &&
      (route === "/v1internal:streamGenerateContent" || route === "/v1internal:generateContent");
    const metadata = method === "POST" && metadataReads.has(operation);
    const idempotent = metadata || method === "GET" || method === "HEAD";
    const monitor = generation ? session?.monitor : undefined;
    const ttl = generation ? maxCooldown : initialCooldown;
    const activeModel = monitor?.activeModel();

    const row: MetricRow = {
      ts: new Date().toISOString(),
      reqId: randomUUID(),
      path: route,
      model: "unknown",
      isStream: route.endsWith(":streamGenerateContent"),
      httpProto: null,
      connReused: false,
      tlsHandshakeMs: null,
      ttfbMs: null,
      totalMs: 0,
      statusCode: 0,
      bytesIn: 0,
      bytesOut: 0,
      attempts: 0,
      proxyRetryRecovered: false,
      circuitBreakerTripped: false,
      errorClass: null,
      errorCode: null,
      errorElapsedMs: null,
      pingRttMs: null,
    };

    // A peer can answer before granting enough flow-control credit to upload
    // the model tail. Defer only bounded evidence, never the response bytes.
    const pendingModel = () =>
      generation && row.model === "unknown" && !req.readableEnded && !req.closed;
    const afterUpload = (publish: () => void) => {
      if (pendingModel()) req.once("close", publish);
      else publish();
    };
    const observe: ReturnType<ObserveRequest> =
      observer &&
      ((event) => {
        if (!pendingModel() || event.kind === "quota") return observer(event);
        // Per-chunk decoder progress is unbounded; only track it once the owner is known.
        if (event.kind === "decoding") return;
        afterUpload(() => {
          if (!session?.retiring.signal.aborted && row.model !== "unknown")
            observer({ ...event, model: row.model });
        });
      });
    const localFailure = (errorClass: string, attempts: number, retryAfterMs?: number) => {
      const failure =
        retryAfterMs === undefined
          ? { status: 502 as const }
          : { status: 503 as const, retryAfterMs };
      row.statusCode = failure.status;
      if (!control.signal.aborted)
        observe?.({
          kind: "proxy_error",
          operation,
          model: row.model,
          ...failure,
          errorClass,
          attempts,
        });
    };
    const control = new AbortController();
    const abort = () => control.abort();
    const retire = () => {
      // An admitted request can still be waiting for headers (or retry backoff).
      // Already forwarded streams keep their original status and bytes.
      if (!res.headersSent) {
        abort();
        if (!req.complete) res.once("finish", () => req.destroy());
        json(res, 410, { error: "session_retired" });
      }
    };
    session?.retiring.signal.addEventListener("abort", retire, { once: true });
    res.once("close", abort);
    req.once("aborted", abort);
    let probe: BudgetEntry | undefined;
    let observingBody = false;
    let reservation = 0;
    let upload: PassThrough | undefined;
    let capture: ReturnType<typeof monitorResponse>;
    let streamCopy: ReturnType<typeof observeResponse>;
    let failureSide: "read" | "write" | undefined;
    let onUpstreamCut: (() => void) | undefined;

    try {
      const unknownLength = req.headers["transfer-encoding"] !== undefined;
      const declared = Number(req.headers["content-length"] ?? (unknownLength ? cap : 0));
      const inspector = new CcpaRequest();
      const inspect = (chunk: Buffer) => {
        row.bytesIn += chunk.length;
        inspector.write(chunk);
        // An upstream can answer as soon as we forward the last data chunk,
        // before the upload iterator reports EOF.
        row.model = inspector.details(activeModel)?.model ?? "unknown";
      };
      // Reserve process-wide before reading. An excess or unknown-size upload can still flow
      // with backpressure and a single attempt, without competing for retry buffer memory.
      const bufferable =
        (!unknownLength || metadata) && declared <= cap && reserved + declared <= 2 * cap;
      if (bufferable) {
        reservation = declared;
        reserved += reservation;
      }

      const it = req.iterator({ destroyOnReturn: false });
      let chunks: Buffer[] = [];
      let complete = false;
      if (bufferable) {
        // Pack fragments into bounded slabs; one Buffer per tiny network read would
        // leave the object count (and retained backing memory) effectively uncapped.
        let slab: Buffer | undefined;
        let offset = 0;
        for (;;) {
          const n = await it.next();
          if (n.done) {
            complete = true;
            break;
          }
          const chunk = n.value as Buffer;
          inspect(chunk);
          for (let i = 0; i < chunk.length;) {
            if (!slab || offset === slab.length) {
              slab = Buffer.allocUnsafe(Math.min(declared || 1, 64 * 1024));
              chunks.push(slab);
              offset = 0;
            }
            const count = chunk.copy(slab, offset, i);
            offset += count;
            i += count;
          }
          if (row.bytesIn > cap) break;
        }
        if (slab && offset < slab.length) chunks[chunks.length - 1] = slab.subarray(0, offset);
      }

      let body: Buffer | Readable;
      let headers = req.headers;
      let key: string | undefined;
      if (complete) {
        body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, row.bytesIn);
        chunks = [];
        if (generation && !req.headers["content-encoding"]) {
          const rewritten = stripRestartNotice(body);
          if (rewritten !== body) {
            body = rewritten;
            headers = { ...req.headers, "content-length": String(body.length) };
          }
        }
        key = createHash("sha256")
          .update(method)
          .update("\0")
          .update(path)
          .update("\0")
          .update(body)
          .digest("hex");
      } else {
        if (bufferable) await it.return?.();
        upload = new PassThrough();
        for (const chunk of chunks) upload.write(chunk);
        chunks = [];
        // Observe the inbound leg even if an early response closes the outbound
        // leg. pipe applies backpressure until that point; finally drains the tail.
        req.on("data", inspect);
        body = req.pipe(upload);
      }

      const lane = metadata || declared < 2 ** 20 ? "standard" : "bulk";
      const retryBudget = opts.retryBudgetMs ?? 200_000;
      for (;;) {
        control.signal.throwIfAborted();
        const admission = key ? budget.admit(key) : undefined;
        if (admission?.retryAfterMs !== undefined) {
          const { item, retryAfterMs } = admission;
          row.circuitBreakerTripped = true;
          row.breaker = "blocked";
          row.retryAfterMs = retryAfterMs;
          row.errorClass = "circuit_breaker";
          localFailure(row.errorClass, item.attempts, retryAfterMs);
          res.setHeader("Retry-After", Math.ceil(retryAfterMs / 1000));
          return json(res, 503, {
            error: row.errorClass,
            model: row.model,
            attempts: item.attempts,
            elapsedWaitMs: item.wait,
            retryAfterMs,
          });
        }

        probe = admission?.item;
        if (probe) {
          row.breaker = "probe";
          observe?.({ kind: "probing", model: row.model });
        }
        row.attempts++;
        const attempt = performance.now();
        let reply;
        try {
          reply = await pool.request(method, path, headers, body, control.signal, lane);
        } catch (e) {
          control.signal.throwIfAborted();
          row.errorCode = transportCode(e);
          const kind = transportError(e);
          row.errorClass = kind ?? "upstream_error";
          row.errorElapsedMs = Math.round(performance.now() - attempt);
          if (kind && key) {
            row.retryAfterMs = budget.fail(
              key,
              attempt,
              row.errorElapsedMs,
              ttl,
              generation,
              probe,
            );
            if (probe) row.breaker = "probe_failed";
            const backoff =
              retryBackoffMax > retryBackoffMin
                ? randomInt(retryBackoffMin, retryBackoffMax)
                : Math.max(0, retryBackoffMin);
            if (
              // Pre-header EOF (even an immediate one) does not prove generation was refused.
              (idempotent || kind === "h2_refused" || (e as { notSent?: boolean }).notSent) &&
              row.attempts === 1 &&
              (opts.maxRetries ?? 1) > 0 &&
              !probe &&
              row.retryAfterMs === undefined &&
              performance.now() - start + backoff < retryBudget
            ) {
              await delay(backoff, undefined, { signal: control.signal });
              // A different request can open the breaker during backoff. Only a new
              // arrival may take the half-open lease; finish this one with its original 502.
              if (performance.now() - start < retryBudget && budget.canRetryNormally(key)) continue;
            }
          }
          localFailure(row.errorClass, row.attempts);
          return json(res, 502, { error: row.errorClass });
        }

        row.ttfbMs = Math.round(performance.now() - start);
        row.statusCode = reply.status;
        row.httpProto = reply.httpProto;
        row.connReused = reply.connReused;
        row.tlsHandshakeMs = reply.tlsHandshakeMs;
        const successful = reply.status >= 200 && reply.status < 300;
        if (probe || successful) budget.connected(key, probe, successful);
        if (probe) row.breaker = "probe_recovered";
        row.errorClass = null;

        // agy can act on an HTTP rejection before it consumes the body. Publish
        // status-only evidence before forwarding headers; never sample its text.
        const observeBody = row.isStream
          ? reply.status === 429
          : reply.status === 200 &&
            (operation === "fetchAvailableModels" || operation === "retrieveUserQuotaSummary");
        const publish = (bytes?: Buffer) => {
          if (!observer) return;
          afterUpload(() => {
            if (!session?.retiring.signal.aborted)
              observer(ccpaObservation(operation, row.model, reply.status, reply.headers, bytes));
          });
        };
        const successStream = row.isStream && reply.status === 200;
        let rejected = false,
          terminal = false;
        if (successStream && observe && (row.model !== "unknown" || pendingModel())) {
          observe({ kind: "streaming", model: row.model });
          let cut = false;
          const settleCopy = (at: number | undefined, inspected: boolean) => {
            if (rejected || terminal || session?.retiring.signal.aborted) return;
            // Even an opaque cut belongs to this request, not to a prior HTTP refusal.
            if (cut) observe({ kind: inspected ? "interrupted" : "unobserved", model: row.model });
            else if (at !== undefined) publish();
          };
          onUpstreamCut = () => {
            cut = true;
            if (!streamCopy || streamCopy.abandoned) return settleCopy(undefined, false);
            if (streamCopy.draining)
              observe({ kind: "decoding", model: row.model, drained: streamCopy.draining });
            streamCopy.cut();
            streamCopy = undefined;
          };
          streamCopy = observeResponse(
            reply.headers,
            true,
            (line) => {
              if (rejected || session?.retiring.signal.aborted) return;
              const evidence = streamEvidence(line, row.model);
              if (evidence?.kind === "rejected") {
                rejected = true;
                observe(evidence);
              } else if (!terminal && evidence?.kind === "response") {
                terminal = true;
                observe(evidence);
              }
            },
            settleCopy,
          );
        }
        if (!observeBody && !successStream) publish();
        res.writeHead(reply.status, reply.headers);
        res.flushHeaders();

        let sample: Buffer[] | undefined;
        if (observe && observeBody && observationSlots > 0) {
          observationSlots--;
          observingBody = true;
          sample = [];
        }
        if (
          monitor &&
          (inspector.details(activeModel)?.monitor || pendingModel()) &&
          reply.status === 200 &&
          monitorSlots > 0
        ) {
          capture = monitorResponse(reply.headers, row.isStream, (tokens, timestamp) => {
            if (!tokens || timestamp === undefined) {
              monitorSlots++;
              return;
            }
            afterUpload(() =>
              setImmediate(() => {
                try {
                  if (inspector.details(activeModel)?.monitor)
                    monitor.record({ reqId: row.reqId, model: row.model, timestamp, ...tokens });
                } catch {
                  // A usage recorder cannot affect the response.
                } finally {
                  monitorSlots++;
                }
              }),
            );
          });
          if (capture) monitorSlots--;
        }

        failureSide = "read";
        for await (const chunk of reply.stream as AsyncIterable<Buffer>) {
          failureSide = undefined;
          row.bytesOut += chunk.length;
          if (sample && row.bytesOut <= observationCap) sample.push(chunk);
          else sample = undefined;
          failureSide = "write";
          const written = res.write(chunk);
          failureSide = undefined;
          void capture?.write(chunk);
          const drained = streamCopy?.write(chunk, true);
          if (drained) observe?.({ kind: "decoding", model: row.model, drained });
          if (!written) {
            failureSide = "write";
            await once(res, "drain", { signal: control.signal });
          }
          failureSide = "read";
        }
        failureSide = undefined;
        if (observeBody) publish(sample && Buffer.concat(sample));
        if (successStream && !terminal && !rejected && (!streamCopy || streamCopy.abandoned))
          publish();
        // EOF stays on the wire immediately. Only Pi settlement waits for bytes
        // already received by a compressed observer, never for an in-flight retry.
        if (streamCopy?.draining)
          observe?.({ kind: "decoding", model: row.model, drained: streamCopy.draining });
        streamCopy?.end(Date.now());
        streamCopy = undefined;
        res.end();
        capture?.end(Date.now());
        capture = undefined;
        row.proxyRetryRecovered = row.attempts > 1 && successful;
        return;
      }
    } catch (error) {
      row.errorCode = transportCode(error);
      row.errorClass = session?.retiring.signal.aborted
        ? "retiring"
        : control.signal.aborted
          ? "client_abort"
          : failureSide === "read"
            ? "mid_stream_eof"
            : failureSide === "write"
              ? "downstream_write"
              : "proxy_error";
      if (row.errorClass === "mid_stream_eof") onUpstreamCut?.();
      row.errorElapsedMs = Math.round(performance.now() - start);
      if (!res.headersSent && !res.destroyed) {
        localFailure(row.errorClass, row.attempts);
        json(res, 502, { error: row.errorClass });
      } else if (!res.writableEnded) res.destroy();
    } finally {
      if (probe) probe.probing = false;
      capture?.abort();
      streamCopy?.abort();
      session?.retiring.signal.removeEventListener("abort", retire);
      abort();
      if (upload) {
        req.unpipe(upload);
        upload.destroy();
      }
      req.resume();
      res.off("close", abort);
      req.off("aborted", abort);
      reserved -= reservation;
      row.totalMs = Math.round(performance.now() - start);
      row.pingRttMs = pool.lastPingRttMs;
      afterUpload(() => {
        if (observingBody) observationSlots++;
        metrics.record(row);
      });
    }
  };

  const server = http.createServer((req, res) => {
    const task = handle(req, res);
    tasks.add(task);
    void task.then(
      () => tasks.delete(task),
      () => {
        tasks.delete(task);
        res.destroy();
      },
    );
  });
  // Disable Node's inbound header/request receipt timeouts for large prompt uploads and clear the
  // socket inactivity timeout (`timeout`) so long-thinking upstream SSE responses do not drop.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  server.listen(opts.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback TCP listener");
  const url = `http://127.0.0.1:${address.port}`;

  return {
    url,
    registerSession(observe, monitor) {
      const key = randomUUID();
      const retiring = new AbortController();
      routes.set(key, { observe, monitor, retiring });
      return {
        url: `${url}/_yaat/${key}`,
        dispose: () => {
          routes.delete(key);
          retiring.abort();
        },
      };
    },
    health,
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      pool.close();
      await closed;
      await Promise.allSettled(tasks);
      await metrics.close();
    },
  };
}
