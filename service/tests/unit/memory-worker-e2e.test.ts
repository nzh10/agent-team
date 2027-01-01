import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import process from "node:process";
import { expect, it, onTestFinished, vi } from "vitest";
import type { MemoryWsEvent } from "../../../shared/memory";
import type { UsageObservation } from "../../../shared/usage";
import { loadConfig } from "../../src/config/config";
import { MemoryService } from "../../src/memory/service";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { yaatLayout } from "../../src/storage/layout";
import { emptyUsage } from "../../src/session/types";
import { insertObservation, withLedger } from "../../src/usage/ledger";
import type { LiveWorkspaceSummarySource } from "../../src/usage/session-summary";
import { recordWorkspaceBinding } from "../../src/usage/workspace-bindings";
import type { AgentState } from "../../src/workspace/types";
import { deferred } from "./helpers/async";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { testDirectory } from "./helpers/temp-directory";

// Serialized model from memory-store.test.ts: opset 13 ReduceMean over the sequence
// axis, float32 input_ids[batch, seq] -> sentence_embedding[batch, 1].
const reduceMeanModel = Buffer.from(
  "CAg6qgEKSQoJaW5wdXRfaWRzEhJzZW50ZW5jZV9lbWJlZGRpbmciClJlZHVjZU1lYW4qCwoEYXhlc0ABoAEHKg8KCGtlZXBkaW1zGAGgAQISDW1pbmltYWxfZW1iZWRaIwoJaW5wdXRfaWRzEhYKFAgBEhAKBxIFYmF0Y2gKBRIDc2VxYikKEnNlbnRlbmNlX2VtYmVkZGluZxITChEIARINCgcSBWJhdGNoCgIIAUIECgAQDQ==",
  "base64",
);

function buildWorker() {
  const out = testDirectory("memory-release-");
  execFileSync(process.execPath, ["esbuild.mjs"], {
    cwd: path.resolve(__dirname, "../.."),
    env: { ...process.env, YAAT_BUILD_OUT_DIR: out },
  });
  const workerPath = path.join(out, "memory-embed-worker.js");
  expect(fs.statSync(workerPath).isFile()).toBe(true);
  const modules = path.join(out, "node_modules");
  for (const pkg of ["onnxruntime-node", "onnxruntime-common"]) {
    expect(fs.statSync(path.join(modules, pkg, "package.json")).isFile()).toBe(true);
  }
  const binaries = path.join(modules, "onnxruntime-node/bin/napi-v6");
  expect(fs.readdirSync(binaries)).toEqual([process.platform]);
  expect(fs.readdirSync(path.join(binaries, process.platform))).toEqual([process.arch]);

  return workerPath;
}

it("switches a cold ONNX rebuild to FTS without aborting the Node process", () => {
  const workerPath = buildWorker();
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      `
    require('tsx/cjs');
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const http = require('node:http');
    const path = require('node:path');
    const { once } = require('node:events');
    const { MemoryService } = require('./src/memory/service.ts');
    const { handleMemoryHttp } = require('./src/server/http/memory.ts');
    const [baseDir, workerPath, model] = process.argv.slice(1);
    (async () => {
      const svc = new MemoryService(baseDir, { workerPath });
      const dir = svc.embedder.localModelDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'model.onnx'), Buffer.from(model, 'base64'));
      svc.createCard({ track: 'fact', content: 'Cold start' });
      const replies = [];
      const onWorker = worker => worker.on('message', msg => replies.push(msg.type));
      process.once('worker', onWorker);
      const job = svc.startEmbeddingJob('rebuild');
      await Promise.resolve();
      await svc.updateSettings({ embedderMode: 'fts-only' });
      process.off('worker', onWorker);
      assert.equal(svc.getJob(job.id).status, 'cancelled');
      assert.deepEqual(replies, ['embed', 'unload']);
      await svc.updateSettings({ embedderMode: 'local-onnx' });
      const server = http.createServer((req, res) => handleMemoryHttp(req, res, req.url,
        new URLSearchParams(), { baseDir, memory: svc }));
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const url = 'http://127.0.0.1:' + server.address().port + '/api/memory/';
      const start = await fetch(url + 'embedder/rebuild', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({mode:'rebuild'}),
      });
      assert.equal(start.status, 202);
      const { job: next } = await start.json();
      const switched = await fetch(url + 'settings', { method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ embedderMode: 'fts-only' }) });
      assert.equal(switched.status, 200);
      assert.equal((await switched.json()).settings.embedderMode, 'fts-only');
      assert.equal(svc.getJob(next.id).status, 'cancelled');
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await svc.close();
      console.log('cold switches closed cleanly');
    })();
  `,
      testDirectory("memory-cold-"),
      workerPath,
      reduceMeanModel.toString("base64"),
    ],
    {
      cwd: path.resolve(__dirname, "../.."),
      env: { ...process.env, ESBUILD_WORKER_THREADS: "0" },
      encoding: "utf8",
      timeout: 20000,
    },
  );
  expect(
    { status: child.status, signal: child.signal },
    `${child.stdout}\n${child.stderr}`,
  ).toEqual({
    status: 0,
    signal: null,
  });
  expect(child.stdout).toContain("cold switches closed cleanly");
}, 30_000);

it("rejects a local model that reduces the batch axis instead of persisting misaligned vectors", async () => {
  const svc = new MemoryService(testDirectory("memory-batch-shape-"));
  onTestFinished(() => svc.close());
  const dir = svc.embedder.localModelDir();
  fs.mkdirSync(dir, { recursive: true });
  const reduceBatch = Buffer.from(reduceMeanModel);
  // No recognized axes: ReduceMean collapses both the batch and sequence.
  reduceBatch[reduceBatch.indexOf("axes") + 4] = 7 << 3;
  fs.writeFileSync(path.join(dir, "model.onnx"), reduceBatch);
  svc.createCard({ track: "fact", content: "Madrid" });
  svc.createCard({ track: "fact", content: "Oslo" });
  await svc.waitForActiveEmbedJob();
  expect(svc.listJobs()).toMatchObject([{ status: "failed", failed: 2 }]);
  expect(svc.listJobs()[0].error).toContain("batch");
  expect(svc.getStats().embeddedForActiveModel).toBe(0);
});

it.each(["local-onnx", "openai-compatible"] as const)(
  "coalesces %s indexing for active edits, explicit saves, delivered extraction, Channel B and Sleep",
  async (embedderMode) => {
    const state = {};
    const svc = new MemoryService(testDirectory("memory-auto-"), { sessionState: () => state });
    onTestFinished(() => svc.close());
    if (embedderMode === "local-onnx") {
      const dir = svc.embedder.localModelDir();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "model.onnx"), reduceMeanModel);
    } else {
      const server = embeddingServer((input, res) => sendEmbeddings(res, input));
      const port = await listenOnLoopback(server);
      onTestFinished(() => closeLoopback(server));
      await svc.updateSettings({
        embedderMode,
        openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "auto" },
      });
    }
    expect((await svc.embedder.checkStatus()).ready).toBe(true);
    const edited = svc.createCard({ track: "fact", content: "First draft" });
    svc.patchCard(edited.id, { content: "Final draft" });
    const removed = svc.createCard({ track: "fact", content: "Retired" });
    svc.deleteCard(removed.id);
    // Observe the real scheduled job, not just an explicit queue drain.
    await vi.waitFor(() => expect(svc.getCardDetail(edited.id)?.hasActiveEmbedding).toBe(true));
    expect(svc.listJobs()).toMatchObject([
      { kind: "embed_backfill", processed: 1, status: "completed" },
    ]);
    expect(svc.getCardDetail(removed.id)?.hasActiveEmbedding).toBe(false);
    svc.restoreCard(removed.id);
    const tool = svc.recall
      .tools("chat", "a", undefined, () => true)
      .tools.find((t) => t.name === "memory_save")!;
    await tool.handler({ track: "behavior", content: "Verify review citations first." });
    svc.capture({
      workspaceId: "chat",
      messageId: "1",
      text: "Remember that I prefer short reviews.",
      timestamp: Date.now(),
      timeZone: "UTC",
    });
    await vi.waitFor(() => expect(svc.store.getWatermark("extract:chat")).toBe("1"));
    const job = svc.channelB.startRun({ sourceType: "markdown", content: "My name is Avery." });
    expect(await svc.channelB.waitForJob(job.id)).toMatchObject({
      status: "completed",
      detail: { cardsCreated: 1 },
    });
    await svc.waitForActiveEmbedJob();
    expect(svc.getStats()).toMatchObject({ activeCards: 5, embeddedForActiveModel: 5 });
    svc.sleep.startRun({ tracks: "behavior" });
    await svc.sleep.waitForActiveRun();
    await svc.waitForActiveEmbedJob();
    expect(svc.listCards({ track: "behavior", status: "active" }).cards).toMatchObject([
      { origin: "synthesized", hasActiveEmbedding: true },
    ]);
  },
);

it("runs the external YAAT_BUILD_OUT_DIR memory worker with only the host ONNX runtime", async () => {
  const workerPath = buildWorker();
  const svc = new MemoryService(testDirectory("memory-data-"), { workerPath });
  onTestFinished(() => svc.close());
  const dir = svc.embedder.localModelDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "model.onnx"), reduceMeanModel);

  // Without a bundle, the development path can also perform inference inline.
  const spawned = vi.fn();
  process.once("worker", spawned);
  try {
    expect(await svc.embedder.checkStatus()).toMatchObject({ ready: true, runtimeAvailable: true });
    expect(spawned).toHaveBeenCalledOnce();
  } finally {
    process.off("worker", spawned);
  }
  svc.createCard({ track: "fact", content: "The build runs locally." });
  svc.createCard({ track: "behavior", content: "Always run tests before release." });
  const job = svc.startEmbeddingJob("rebuild")!;
  await svc.waitForActiveEmbedJob();
  expect(svc.getJob(job.id)).toMatchObject({ status: "completed", processed: 2, failed: 0 });
  expect(svc.getStats().embeddedForActiveModel).toBe(2);
  const result = await svc.searchSandbox({ mode: "vector", lastUserTurn: "deployment checklist" });
  expect(result.meta.usedVector).toBe(true);
  expect(result.hits[0].vectorScore).toBe(1);
  expect(svc.getSettings().embedder).toMatchObject({ modelLoaded: true, dimensions: 1 });
  expect((await svc.unloadEmbedder()).modelLoaded).toBe(false);
}, 30_000);

it("keeps echoed bearer credentials out of embedding status and failed jobs", async () => {
  const apiKey = "sk-secret-echo-test-12345";
  let authorization: string | undefined;
  const server = http.createServer((req, res) => {
    authorization = req.headers.authorization;
    res.writeHead(401).end(`Rejected ${authorization}`);
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const svc = new MemoryService(testDirectory("memory-echo-"));
  onTestFinished(() => svc.close());
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "echo", apiKey },
  });
  svc.createCard({ track: "fact", content: "test" });
  const job = svc.startEmbeddingJob("rebuild")!;
  await svc.waitForActiveEmbedJob();
  expect(authorization).toBe(`Bearer ${apiKey}`);
  const failed = svc.getJob(job.id)!;
  expect(failed.status).toBe("failed");
  for (const message of [failed.error, svc.embedder.getStatusSync().fallbackReason]) {
    expect(message).toContain("HTTP 401");
    expect(message).not.toContain(apiKey);
  }
});

function embeddingServer(respond: (input: string[], res: http.ServerResponse) => void) {
  return http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
    req.on("end", () => respond((JSON.parse(body) as { input: string[] }).input, res));
  });
}

function sendEmbeddings(res: http.ServerResponse, input: string[]) {
  res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1] })) }));
}

it("queues the edited card and never restores the obsolete vector after inference", async () => {
  const first = deferred<() => void>();
  const second = deferred<() => void>();
  const inputs: string[][] = [];
  const server = embeddingServer((input, res) => {
    inputs.push(input);
    const held = inputs.length === 1 ? first : second;
    held.resolve(() => sendEmbeddings(res, input));
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const svc = new MemoryService(testDirectory("memory-edit-"));
  onTestFinished(() => svc.close());
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "edit" },
  });
  const card = svc.createCard({ track: "fact", content: "before" });
  const job = svc.startEmbeddingJob("rebuild")!;
  const releaseFirst = await first.promise;
  svc.patchCard(card.id, { content: "after" });
  const settled = svc.waitForActiveEmbedJob();
  expect(svc.listJobs()).toMatchObject([{ id: job.id, status: "running" }]);
  releaseFirst();
  const releaseSecond = await second.promise;
  expect(svc.getJob(job.id)?.status).toBe("completed");
  expect(svc.getCardDetail(card.id)).toMatchObject({ content: "after", hasActiveEmbedding: false });
  releaseSecond();
  await settled;
  expect(inputs).toEqual([["before"], ["after"]]);
  expect(svc.getCardDetail(card.id)).toMatchObject({ content: "after", hasActiveEmbedding: true });
});

it.each([
  [400, "manual"],
  [401, "settings"],
  [403, "manual"],
  [404, "settings"],
  [422, "manual"],
] as const)("suspends auto-indexing after HTTP %d and recovers via %s", async (code, recovery) => {
  const inputs: string[][] = [];
  let reject = true;
  const server = embeddingServer((input, res) => {
    inputs.push(input);
    if (reject) res.writeHead(code).end();
    else sendEmbeddings(res, input);
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const svc = new MemoryService(testDirectory("memory-auto-suspend-"));
  onTestFinished(() => svc.close());
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "auto" },
  });
  svc.createCard({ track: "fact", content: "first" });
  await svc.waitForActiveEmbedJob();
  expect(svc.listJobs()).toMatchObject([{ kind: "embed_backfill", status: "failed", failed: 1 }]);
  expect(svc.listJobs()[0].error).toContain(`HTTP ${code}`);
  await svc.updateSettings({ retrieval: { budgetChars: 2600 } });
  svc.createCard({ track: "fact", content: "held" });
  await svc.waitForActiveEmbedJob();
  expect(inputs).toEqual([["first"]]);
  expect(svc.getStats().pendingEmbeddings).toBe(2);

  reject = false;
  if (recovery === "manual") {
    const manual = svc.startEmbeddingJob("backfill")!;
    await svc.waitForActiveEmbedJob();
    expect(svc.getJob(manual.id)?.status).toBe("completed");
    expect(svc.getStats().pendingEmbeddings).toBe(0);
  } else {
    // A credential change resets the breaker without changing the vector fingerprint.
    await svc.updateSettings({ openaiCompatible: { apiKey: "masked-new-key" } });
  }
  const card = svc.createCard({ track: "fact", content: "recovered" });
  await svc.waitForActiveEmbedJob();
  expect(inputs.at(-1)).toEqual(["recovered"]);
  expect(svc.getCardDetail(card.id)?.hasActiveEmbedding).toBe(true);
  expect(svc.getStats().pendingEmbeddings).toBe(recovery === "manual" ? 0 : 2);
});

it("cancels an in-flight rebuild before another provider can receive the next batch", async () => {
  const first = http.createServer();
  const firstPort = await listenOnLoopback(first);
  onTestFinished(() => closeLoopback(first));
  let redirectedRequests = 0;
  const second = http.createServer((_req, res) => {
    redirectedRequests++;
    res.end(JSON.stringify({ data: [{ embedding: [1] }] }));
  });
  const secondPort = await listenOnLoopback(second);
  onTestFinished(() => closeLoopback(second));
  const svc = new MemoryService(testDirectory("memory-switch-"));
  onTestFinished(() => svc.close());
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${firstPort}/v1`, model: "first" },
  });
  for (let i = 0; i < 33; i++) svc.createCard({ track: "fact", content: `Private item ${i}` });
  const inFlight = once(first, "request");
  const job = svc.startEmbeddingJob("rebuild")!;
  const settled = svc.waitForActiveEmbedJob();
  const [req, res] = (await inFlight) as [http.IncomingMessage, http.ServerResponse];
  let body = "";
  for await (const chunk of req.setEncoding("utf8")) body += chunk;
  const { input } = JSON.parse(body) as { input: string[] };
  expect(input).toHaveLength(32);
  await svc.updateSettings({
    openaiCompatible: { baseUrl: `http://127.0.0.1:${secondPort}/v1`, model: "second" },
  });
  res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1] })) }));
  await settled;
  expect(redirectedRequests).toBe(0);
  expect(svc.getJob(job.id)?.status).toBe("cancelled");
});

it("broadcasts cancellation exactly once before a replacement job starts", async () => {
  const progress: string[] = [];
  const svc = new MemoryService(testDirectory("memory-replace-"), {
    onEvent(event) {
      if (event.kind === "job_progress") progress.push(`${event.job.id}:${event.job.status}`);
    },
  });
  onTestFinished(() => svc.close());
  const server = http.createServer((_req, res) =>
    res.end(JSON.stringify({ data: [{ embedding: [1] }] })),
  );
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "replace" },
  });
  svc.createCard({ track: "fact", content: "test" });
  const inFlight = once(server, "request");
  const old = svc.startEmbeddingJob("rebuild")!;
  await inFlight;
  const oldDone = svc.waitForActiveEmbedJob();
  const next = svc.startEmbeddingJob("rebuild")!;
  await Promise.all([oldDone, svc.waitForActiveEmbedJob()]);
  expect(svc.getJob(old.id)?.status).toBe("cancelled");
  expect(progress.slice(0, 3)).toEqual([
    `${old.id}:running`,
    `${old.id}:cancelled`,
    `${next.id}:running`,
  ]);
  expect(progress.slice(3).every((entry) => entry.startsWith(`${next.id}:`))).toBe(true);
  expect(progress.at(-1)).toBe(`${next.id}:completed`);
});

it("cancels a rebuild on the first completed batch and broadcasts the persisted progress", async () => {
  const batches: number[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) body += chunk;
      const { input } = JSON.parse(body) as { input: string[] };
      batches.push(input.length);
      const data = input.map((_, index) => ({ index, embedding: [1, 0] }));
      res.setHeader("Content-Type", "application/json");
      setTimeout(() => res.end(JSON.stringify({ data })), 30);
    })();
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const events: MemoryWsEvent[] = [];
  const svc = new MemoryService(testDirectory("memory-cancel-"), {
    onEvent(event) {
      events.push(event);
      if (
        event.kind === "job_progress" &&
        event.job.status === "running" &&
        event.job.processed > 0
      ) {
        svc.cancelJob(event.job.id);
      }
    },
  });
  onTestFinished(() => svc.close());
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "batch-test" },
  });
  for (let i = 0; i < 80; i++) svc.createCard({ track: "fact", content: `Batch item ${i}` });
  const job = svc.startEmbeddingJob("rebuild")!;
  expect(job).toMatchObject({ status: "running", processed: 0, total: 80 });
  await svc.waitForActiveEmbedJob();
  expect(batches).toEqual([32]);
  expect(svc.getStats().embeddedForActiveModel).toBe(32);
  const cancelled = svc.getJob(job.id);
  expect(cancelled).toMatchObject({ status: "cancelled", processed: 32, total: 80, failed: 0 });
  const progress = events.flatMap((event) => (event.kind === "job_progress" ? [event.job] : []));
  expect(progress[0]).toEqual(job);
  expect(progress[1]).toMatchObject({ id: job.id, status: "running", processed: 32 });
  expect(progress.at(-1)).toEqual(cancelled);
  expect(events).toContainEqual({ kind: "cards_changed", reason: "create" });
  expect(events.at(-1)).toEqual({ kind: "cards_changed", reason: "embeddings_updated" });
  expect(
    events.some(
      (e) =>
        e.kind === "embedder_status" &&
        e.status.mode === "openai-compatible" &&
        e.status.ready &&
        e.status.dimensions === 2,
    ),
  ).toBe(true);
});

async function memoryHttp(svc: MemoryService, live?: LiveWorkspaceSummarySource) {
  const baseDir = svc.baseDir;
  const handler = new HttpHandler({
    auth: new Auth(() => null),
    webDir: baseDir,
    uploadsDir: path.join(baseDir, "uploads"),
    baseDir,
    memory: { baseDir, memory: svc, workspaceSummaryOf: (id) => (live?.id === id ? live : null) },
  });
  const server = http.createServer((req, res) => handler.handle(req, res));
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  return async (route: string, method = "GET", body?: unknown, status = 200): Promise<unknown> => {
    const response = await loopbackRequest(port, `/api/memory/${route}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(status);
    return JSON.parse(response.body.toString("utf8"));
  };
}

it("serves live per-agent session-summary totals across reconnect, clear and shared bindings", async () => {
  const base = testDirectory("memory-summary-");
  const svc = new MemoryService(base);
  onTestFinished(() => svc.close());
  const workspaceId = "room";
  function agent(id: string, backend: "pi" | "codex", sessionId: string): AgentState {
    const model = backend === "pi" ? "antigravity-acp/gemini-4-neon" : "gpt-5.4";
    return {
      id,
      name: id,
      model,
      isDefault: id === "alpha",
      avatar: id[0],
      color: "#4285f4",
      session: { config: { backend, cwd: base, model }, sessionId, usage: emptyUsage() },
    };
  }
  const pi = agent("alpha", "pi", "pi-old");
  const codex = agent("beta", "codex", "thread");
  const liveContext = { tokens: 5000, window: 100_000, estimated: true } as const;
  const unsupported = { state: codex, liveContext: null, recallSupported: false };
  const live: LiveWorkspaceSummarySource = {
    id: workspaceId,
    name: "Room",
    archived: false,
    defaultAgentId: pi.id,
    agents: [{ state: pi, liveContext }, unsupported],
  };
  const row: UsageObservation = {
    source: "pi",
    sessionId: "pi-old",
    id: "turn",
    unit: "inference",
    timestamp: null,
    model: pi.model,
    input: 20,
    cacheRead: 70,
    cacheWrite: 10,
    output: 15,
    price: { kind: "unpriced", usd: null },
  };
  const prices = { schedules: [], receipts: [] };
  withLedger(base, (db) => {
    insertObservation(db, { ...row, workspaceId }, prices);
    insertObservation(
      db,
      {
        ...row,
        workspaceId,
        source: "acp",
        piSessionId: "pi-old",
        id: "monitor:1",
        input: 40,
        output: 5,
      },
      prices,
    );
    insertObservation(
      db,
      { ...row, source: "codex", model: codex.model, sessionId: "thread", input: 120 },
      prices,
    );
    recordWorkspaceBinding(db, "codex", "thread", workspaceId);
  });
  const request = await memoryHttp(svc, live);
  await request("session-summary", "GET", undefined, 400);
  await request("session-summary?workspaceId=unknown", "GET", undefined, 404);
  const route = `session-summary?workspaceId=${workspaceId}&agentId=beta`;
  const summary = await request(route);
  const beta = {
    agentId: "beta",
    accountingStatus: "ok",
    liveContext: null,
    conversation: { calls: 1, prompt: 200, total: 215, cacheHitRate: 0.35 },
    monitor: null,
  };
  expect(summary).toMatchObject({
    workspaceId,
    selectedAgentId: "beta",
    agents: [
      {
        agentId: "alpha",
        accountingStatus: "ok",
        liveContext,
        conversation: {
          calls: 1,
          input: 20,
          cacheRead: 70,
          cacheWrite: 10,
          output: 15,
          prompt: 100,
          total: 115,
          cacheHitRate: 0.7,
        },
        monitor: {
          calls: 1,
          input: 40,
          cacheRead: 70,
          cacheWrite: 10,
          output: 5,
          prompt: 120,
          total: 125,
          cacheHitRate: 70 / 120,
        },
      },
      beta,
    ],
  });
  const reconnect = await memoryHttp(svc, live);
  expect(await reconnect(route)).toEqual(summary);
  svc.createCard({ track: "behavior", content: "Concise answers", alwaysOnCore: true });
  expect(await reconnect(`sessions/${workspaceId}/trace?agentId=beta`)).toMatchObject({
    unsupported: true,
    core: [],
    coreUsage: { usedChars: 0, budgetChars: 0, overflowIds: [] },
  });

  // Clear rotates only Alpha's session; the old ledger rows remain intact.
  pi.session.sessionId = "pi-new";
  pi.clearCount = 1;
  live.agents[0].liveContext = null;
  expect(await reconnect(route)).toMatchObject({
    agents: [
      {
        agentId: "alpha",
        clearCount: 1,
        liveContext: null,
        accountingStatus: "pending",
        conversation: null,
        monitor: null,
      },
      beta,
    ],
  });
  withLedger(base, (db) => {
    insertObservation(db, { ...row, workspaceId, sessionId: "pi-new", output: 42 }, prices);
    recordWorkspaceBinding(db, "codex", "thread", "other-room");
  });
  expect(await reconnect(route)).toMatchObject({
    agents: [
      {
        agentId: "alpha",
        accountingStatus: "ok",
        conversation: { calls: 1, total: 142 },
        monitor: null,
      },
      {
        agentId: "beta",
        accountingStatus: "ambiguous",
        ambiguousRows: 1,
        conversation: null,
        monitor: null,
      },
    ],
  });
});

it("previews and commits imports idempotently and masks the API key in HTTP settings", async () => {
  const svc = new MemoryService(testDirectory("memory-import-http-"));
  onTestFinished(() => svc.close());
  const request = await memoryHttp(svc);
  const payload = {
    content: JSON.stringify([
      { id: "A", category: "preference_taste", content: "Prefer small patches." },
      { id: "B", category: "environment_infra", content: "Local builds use Node." },
    ]),
    options: { triggerEmbeddingBackfill: false },
  };
  expect(await request("import/dry-run", "POST", payload)).toMatchObject({
    validRows: 2,
    newCount: 2,
  });
  expect(await request("cards")).toEqual({ cards: [], total: 0 });
  expect(await request("import/commit", "POST", payload)).toMatchObject({ created: 2 });
  const cards = (await request("cards")) as { total: number; cards: Array<{ id: string }> };
  expect(cards.total).toBe(2);
  expect(cards.cards.map((c) => c.id).sort()).toEqual(["A", "B"]);
  expect(await request("import/commit", "POST", payload)).toMatchObject({
    created: 0,
    updated: 0,
    unchanged: 2,
  });
  expect(await request("cards")).toEqual(cards);

  const apiKey = "test-private-key-plaintext";
  const patched = await request("settings", "PATCH", { openaiCompatible: { apiKey } });
  for (const response of [patched, await request("settings")]) {
    expect(response).toMatchObject({ settings: { openaiCompatible: { apiKey, hasApiKey: true } } });
  }
});

it.each(["rebuild", "import"])("queues a scoped import behind an in-flight %s", async (first) => {
  const server = http.createServer();
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const svc = new MemoryService(testDirectory("memory-queue-"));
  onTestFinished(() => svc.close());
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "queue" },
  });
  const importCards = (...contents: string[]) =>
    svc.commitImport({
      content: JSON.stringify(contents.map((content) => ({ content }))),
      options: { triggerEmbeddingBackfill: true },
    });
  const inFlight = once(server, "request");
  const originals = ["alpha", "beta"];
  if (first === "rebuild") {
    for (const content of originals) svc.createCard({ track: "fact", content });
  }
  const id =
    first === "rebuild"
      ? svc.startEmbeddingJob("rebuild")!.id
      : importCards(...originals).backfillJobId!;
  const settled = svc.waitForActiveEmbedJob();
  const [, res] = (await inFlight) as [http.IncomingMessage, http.ServerResponse];
  server.on("request", (_req, next) => next.end(JSON.stringify({ data: [{ embedding: [1] }] })));
  const queued = importCards("gamma");
  res.end(JSON.stringify({ data: originals.map((_, index) => ({ index, embedding: [1] })) }));
  await settled;
  expect(svc.getJob(id)).toMatchObject({ status: "completed", processed: 2 });
  expect(queued.backfillJobId).toBe(id);
  const jobs = svc.listJobs().filter((job) => job.kind !== "import");
  expect(jobs.map((job) => job.status)).toEqual(["completed", "completed"]);
  expect(svc.listCards().cards.map((card) => card.hasActiveEmbedding)).toEqual([true, true, true]);
});

it.each(["opt-out", "retrieval save"])(
  "preserves scoped remote consent across %s",
  async (action) => {
    const inputs: string[][] = [];
    const held = deferred<() => void>();
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        const { input } = JSON.parse(body) as { input: string[] };
        inputs.push(input);
        const reply = () =>
          res.end(JSON.stringify({ data: input.map(() => ({ embedding: [1] })) }));
        if (inputs.length === 1) held.resolve(reply);
        else reply();
      });
    });
    const port = await listenOnLoopback(server);
    onTestFinished(() => closeLoopback(server));
    const svc = new MemoryService(testDirectory("memory-consent-"));
    onTestFinished(() => svc.close());
    const { settings } = await svc.updateSettings({
      embedderMode: "openai-compatible",
      openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "queue" },
    });
    const commit = (id: string, content: string, triggerEmbeddingBackfill = true) =>
      svc.commitImport({
        content: JSON.stringify([{ id, content }]),
        options: { triggerEmbeddingBackfill },
      });
    const jobId = commit("A", "alpha").backfillJobId!;
    const release = await held.promise;
    if (action === "opt-out") expect(commit("B", "beta").backfillJobId).toBe(jobId);
    expect(commit("C", "gamma").backfillJobId).toBe(jobId);
    if (action === "opt-out") {
      expect(commit("B", "private revision", false).backfillJobId).toBeNull();
    } else {
      await svc.updateSettings({ retrieval: { budgetChars: 2600 } });
      const { connection, baseUrl, model, apiKeyEnv, dimensions } = settings.openaiCompatible;
      await svc.updateSettings({
        embedderMode: settings.embedderMode,
        openaiCompatible: { connection, baseUrl, model, apiKeyEnv, dimensions },
        sleep: {
          synthesizer: {
            connection: settings.sleep.synthesizer.connection,
            mode: settings.sleep.synthesizer.mode,
          },
        },
        retrieval: { budgetChars: 2800 },
      });
      await svc.updateSettings({ localOnnx: { idleUnloadMs: 30000 } });
    }
    release();
    await svc.waitForActiveEmbedJob();
    expect(svc.getJob(jobId)?.status).toBe("completed");
    expect(inputs).toEqual([["alpha"], ["gamma"]]);
    expect(svc.getCardDetail("C")).toMatchObject({ version: 1, hasActiveEmbedding: true });
    if (action === "opt-out")
      expect(svc.getCardDetail("B")).toMatchObject({
        version: 2,
        content: "private revision",
        hasActiveEmbedding: false,
      });
  },
);

it("rejects stale rebuild targets before sending any remote requests", async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.end(JSON.stringify({ data: [{ embedding: [1] }] }));
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const svc = new MemoryService(testDirectory("memory-target-"));
  onTestFinished(() => svc.close());
  const request = await memoryHttp(svc);
  svc.createCard({ track: "fact", content: "private" });
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "current" },
  });
  for (const body of [
    { expectedMode: "local-onnx" },
    { expectedModelId: "old" },
    { expectedModelId: null },
  ]) {
    expect(await request("embedder/rebuild", "POST", { mode: "rebuild", ...body }, 400)).toEqual({
      error: "Embedding target changed on the server; refresh settings and try again.",
    });
  }
  await svc.waitForActiveEmbedJob();
  expect(requests).toBe(0);
  expect(svc.listJobs()).toEqual([]);
});

it("keeps imports local by default and limits opted-in remote embedding to the import", async () => {
  const inputs: string[][] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      inputs.push(input);
      res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1] })) }));
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const svc = new MemoryService(testDirectory("mem-consent-"));
  onTestFinished(() => svc.close());
  for (const content of ["older", "oldest"]) svc.createCard({ track: "fact", content });
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test" },
  });
  const req = { content: JSON.stringify([{ id: "local", content: "local" }]) };
  expect(svc.dryRunImport(req).newCount).toBe(1);
  expect(inputs).toEqual([]);
  const result = svc.commitImport(req);
  await svc.waitForActiveEmbedJob();
  expect.soft(result.backfillJobId).toBeNull();
  expect.soft(inputs).toEqual([]);
  const optedIn = svc.commitImport({
    content: JSON.stringify([{ id: "remote", content: "remote" }]),
    options: { triggerEmbeddingBackfill: true },
  });
  expect(optedIn.backfillJobId).not.toBeNull();
  await svc.waitForActiveEmbedJob();
  expect(inputs).toEqual([["remote"]]);
  svc.startEmbeddingJob("backfill");
  await svc.waitForActiveEmbedJob();
  expect(inputs[1].sort()).toEqual(["local", "older", "oldest"]);
});

it("returns the single cleared status broadcast at the end of a local model download", async () => {
  const server = http.createServer((req, res) =>
    res.end(req.url?.endsWith(".onnx") ? reduceMeanModel : "{}"),
  );
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const events: MemoryWsEvent[] = [];
  const svc = new MemoryService(testDirectory("mem-download-"), {
    onEvent: (event) => events.push(event),
  });
  onTestFinished(() => svc.close());
  await svc.updateSettings({ localOnnx: { hfBaseUrl: `http://127.0.0.1:${port}` } });
  events.length = 0;
  const status = await svc.downloadLocalModel();
  expect(status.downloading).toBeNull();
  expect(events.at(-1)).toEqual({ kind: "embedder_status", status });
  expect(
    events.filter((event) => event.kind === "embedder_status" && !event.status.downloading),
  ).toHaveLength(1);
});

it("records loaded state and schedules idle unload when a cold local rebuild is cancelled mid-inference", async () => {
  const svc = new MemoryService(testDirectory("mem-cancel-idle-"));
  onTestFinished(() => svc.close());
  const dir = svc.embedder.localModelDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "model.onnx"), reduceMeanModel);
  await svc.updateSettings({ localOnnx: { idleUnloadMs: 30_000 } });
  svc.createCard({ track: "fact", content: "Cancelled cold inference" });

  const scheduled: Array<{ fn: () => void; delay: number }> = [];
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === 30_000) {
      scheduled.push({ fn: () => fn(...args), delay });
      return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  onTestFinished(() => spy.mockRestore());

  const job = svc.startEmbeddingJob("rebuild")!;
  await Promise.resolve();
  svc.cancelJob(job.id);
  await svc.waitForActiveEmbedJob();

  expect(svc.getJob(job.id)?.status).toBe("cancelled");
  expect(svc.embedder.getStatusSync().modelLoaded).toBe(true);
  expect(scheduled).toHaveLength(1);
  scheduled[0].fn();
  await vi.waitFor(() => expect(svc.embedder.getStatusSync().modelLoaded).toBe(false));
});

it("counts a stale import snapshot as skipped and indexes the manual edit in a separate job", async () => {
  const gate = deferred();
  const received: string[][] = [];
  const server = embeddingServer((input, res) => {
    received.push(input);
    if (received.length === 1) void gate.promise.then(() => sendEmbeddings(res, input));
    else sendEmbeddings(res, input);
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const svc = new MemoryService(testDirectory("mem-skipped-count-"));
  onTestFinished(() => svc.close());
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test" },
  });

  // 33 cards -> batch 1 (32 cards, held) + batch 2 (1 card mutated before batch 2 runs).
  const rows = Array.from({ length: 33 }, (_, i) => ({
    id: `BATCH-${String(i).padStart(2, "0")}`,
    content: `Card number ${i}`,
  }));
  const imported = svc.commitImport({
    content: JSON.stringify(rows),
    options: { triggerEmbeddingBackfill: true },
  });
  await vi.waitFor(() => expect(received[0]).toHaveLength(32));
  svc.patchCard("BATCH-32", { content: "Edited before batch 2" });
  gate.resolve();
  await svc.waitForActiveEmbedJob();

  const job = svc.getJob(imported.backfillJobId!)!;
  expect(job.status).toBe("completed");
  expect(job.total).toBe(33);
  expect(job.processed).toBe(33);
  expect(job.failed).toBe(0);
  expect(job.detail.skipped).toBe(1);
  expect(received).toEqual([
    rows.slice(0, 32).map(({ content }) => content),
    ["Edited before batch 2"],
  ]);
  expect(svc.listJobs().filter((entry) => entry.kind === "embed_backfill")).toMatchObject([
    { status: "completed", total: 1, processed: 1 },
    { id: job.id },
  ]);
});

it("never echoes invalid credentials or overwrites unreadable or malformed settings", async () => {
  const svc = new MemoryService(testDirectory("memory-settings-error-"));
  onTestFinished(() => svc.close());
  const request = await memoryHttp(svc);
  const file = yaatLayout(svc.baseDir).memorySettingsFile;
  for (const baseUrl of [
    "https://user:secret@host.invalid/v1",
    "https://host.invalid/v1?apiKey=secret",
  ]) {
    const response = await request("settings", "PATCH", { shared: { baseUrl } }, 400);
    expect(JSON.stringify(response)).not.toContain("secret");
  }
  for (const contents of [
    '{"shared":{"apiKey":"secret"',
    '{"shared":{"apiKey":["secret"]}}',
    "null",
  ]) {
    fs.writeFileSync(file, contents);
    expect(JSON.stringify(await request("settings", "GET", undefined, 500))).not.toContain(
      "secret",
    );
    const failed = await request("settings", "PATCH", { retrieval: { maxCards: 10 } }, 500);
    expect(JSON.stringify(failed)).not.toContain("secret");
    expect(fs.readFileSync(file, "utf8")).toBe(contents);
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  await request("settings", "PATCH", { embedderMode: "fts-only" }, 500);
  expect(fs.statSync(file).isDirectory()).toBe(true);
});

it("rejects a changed default embedding width after restart without hiding indexed cards", async () => {
  const dir = testDirectory("memory-width-restart-");
  let data = [{ embedding: [1, 0] }];
  const server = http.createServer((req, res) => {
    req.resume();
    res.end(JSON.stringify({ data }));
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const initial = new MemoryService(dir);
  try {
    await initial.updateSettings({
      embedderMode: "openai-compatible",
      openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test", dimensions: null },
    });
    initial.createCard({ id: "A", track: "fact", content: "A" });
    initial.startEmbeddingJob("backfill");
    await initial.waitForActiveEmbedJob();
    expect(initial.getStats().embeddedForActiveModel).toBe(1);
  } finally {
    await initial.close();
  }

  const svc = new MemoryService(dir);
  onTestFinished(() => svc.close());
  svc.createCard({ id: "B", track: "fact", content: "B" });
  data = [{ embedding: [1] }];
  const job = svc.startEmbeddingJob("backfill")!;
  await svc.waitForActiveEmbedJob();
  const { activeModelId, embeddedForActiveModel, pendingEmbeddings } = svc.getStats();
  const slab = svc.store.getVectorSlab(activeModelId!);
  expect({ embeddedForActiveModel, pendingEmbeddings, ids: slab?.ids }).toEqual({
    embeddedForActiveModel: 1,
    pendingEmbeddings: 1,
    ids: ["A"],
  });
  const result = svc.getJob(job.id)!;
  expect(result.status).toBe("failed");
  expect(result.error).toMatch(/set dimensions/i);
  expect(slab?.dimensions).toBe(2);
});

it("preserves coverage across rejected rebuilds and only replaces validated vectors for a new width", async () => {
  const events: MemoryWsEvent[] = [];
  const svc = new MemoryService(testDirectory("memory-width-"), { onEvent: (e) => events.push(e) });
  onTestFinished(() => svc.close());
  let status = 200;
  let data: unknown[] = [
    { index: 1, embedding: [0, 1] },
    { index: 0, embedding: [1, 0] },
  ];
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(status).end(JSON.stringify({ data }));
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl, model: "test" },
  });
  const legacy = `openai:${baseUrl}:test`;
  expect(svc.getStats().activeModelId).toBe(legacy);
  for (const id of ["A", "B"]) svc.createCard({ id, track: "fact", content: id });
  const run = async (mode: "backfill" | "rebuild" = "rebuild") => {
    const job = svc.startEmbeddingJob(mode)!;
    await svc.waitForActiveEmbedJob();
    expect(events.at(-1)).toEqual({ kind: "cards_changed", reason: "embeddings_updated" });
    return svc.getJob(job.id)!;
  };
  expect((await run()).status).toBe("completed");
  expect(svc.getStats()).toMatchObject({ pendingEmbeddings: 0, embeddedForActiveModel: 2 });
  status = 401;
  expect((await run()).error).toContain("HTTP 401");
  expect(svc.getStats()).toMatchObject({ pendingEmbeddings: 0, embeddedForActiveModel: 2 });
  await svc.updateSettings({ openaiCompatible: { dimensions: 1 } });
  expect(svc.getStats().activeModelId).not.toBe(legacy);
  expect(svc.getStats()).toMatchObject({
    pendingEmbeddings: 2,
    embeddedForActiveModel: 0,
    staleEmbeddingsOtherModels: 2,
  });
  expect((await run("backfill")).status).toBe("failed");
  status = 200;
  for (const invalid of [
    data,
    [{ embedding: [1] }, { embedding: [1, 0] }],
    [{ embedding: [1] }, { embedding: ["1"] }],
    [
      { index: 1, embedding: [1] },
      { index: 1, embedding: [1] },
    ],
  ]) {
    data = invalid;
    expect((await run()).status).toBe("failed");
    expect(svc.getStats()).toMatchObject({ pendingEmbeddings: 2, staleEmbeddingsOtherModels: 2 });
  }
  await svc.updateSettings({ openaiCompatible: { dimensions: null } });
  expect(svc.getStats()).toMatchObject({ activeModelId: legacy, embeddedForActiveModel: 2 });
  await svc.updateSettings({ openaiCompatible: { dimensions: 1 } });
  data = [{ embedding: [1] }, { embedding: [1] }];
  expect((await run("backfill")).status).toBe("completed");
  expect(svc.getStats()).toMatchObject({
    pendingEmbeddings: 0,
    embeddedForActiveModel: 2,
    staleEmbeddingsOtherModels: 0,
  });
  svc.patchCard("A", { content: "changed" });
  expect(svc.getStats().pendingEmbeddings).toBe(1);
});

it("bounds transient retries and isolates a rejected input without losing the rest of the batch", async () => {
  const svc = new MemoryService(testDirectory("memory-retry-"));
  onTestFinished(() => svc.close());
  const requests: string[][] = [];
  let outage = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      requests.push(input);
      if (outage || requests.length <= 2)
        res.writeHead(requests.length === 1 ? 429 : 503, { "Retry-After": "0" }).end();
      else if (input.includes("B")) res.writeHead(413).end();
      else res.end(JSON.stringify({ data: input.map(() => ({ embedding: [1] })) }));
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test" },
  });
  for (const id of ["A", "B", "C"]) svc.createCard({ id, track: "fact", content: id });
  const job = svc.startEmbeddingJob("backfill")!;
  await svc.waitForActiveEmbedJob();
  expect(requests.slice(0, 3)).toEqual(Array(3).fill(["A", "B", "C"]));
  expect(svc.getJob(job.id)).toMatchObject({
    status: "failed",
    failed: 1,
    processed: 3,
  });
  expect(svc.getJob(job.id)?.error).toContain("413");
  expect(svc.getStats()).toMatchObject({ pendingEmbeddings: 1, embeddedForActiveModel: 2 });
  expect(svc.getCardDetail("B")?.hasActiveEmbedding).toBe(false);
  outage = true;
  requests.length = 0;
  const backfill = svc.startEmbeddingJob("backfill")!;
  await svc.waitForActiveEmbedJob();
  expect(requests).toEqual([["B"], ["B"], ["B"]]);
  expect(svc.getJob(backfill.id)).toMatchObject({
    status: "failed",
    failed: 1,
  });
  expect(svc.getJob(backfill.id)?.error).toContain("503");
});

it("stops a systemic 400 after opposite-end probes but reuses successful probes for bad input isolation", async () => {
  const svc = new MemoryService(testDirectory("memory-config-error-"));
  onTestFinished(() => svc.close());
  const requests: string[][] = [];
  let broken = true;
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      requests.push(input);
      if (broken || input.includes("A")) res.writeHead(400).end("provider-secret");
      else res.end(JSON.stringify({ data: input.map(() => ({ embedding: [1] })) }));
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test" },
  });
  const all = ["A", "B", "C", "D"];
  for (const id of all) svc.createCard({ id, track: "fact", content: id });
  const failed = svc.startEmbeddingJob("rebuild")!;
  await svc.waitForActiveEmbedJob();
  expect(svc.getJob(failed.id)?.error).toContain("HTTP 400");
  expect(JSON.stringify(svc.listJobs())).not.toContain("provider-secret");
  expect(requests).toEqual([all, ["A"], ["D"]]);
  requests.length = 0;
  broken = false;
  const partial = svc.startEmbeddingJob("backfill")!;
  await svc.waitForActiveEmbedJob();
  expect(requests).toEqual([all, ["A"], ["D"], ["B", "C"]]);
  expect(svc.getJob(partial.id)).toMatchObject({ status: "failed", processed: 4, failed: 1 });
  expect(svc.getStats()).toMatchObject({ pendingEmbeddings: 1, embeddedForActiveModel: 3 });
});

it("drains unrelated queued writes after a transient 503 failure without requeueing the failed batch", async () => {
  const svc = new MemoryService(testDirectory("memory-transient-drain-"));
  onTestFinished(() => svc.close());
  const requests: string[][] = [];
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstInFlight = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      requests.push(input);
      if (input.includes("card-A")) {
        if (requests.length === 1) {
          firstStarted();
          void firstGate.then(() => res.writeHead(503, { "Retry-After": "0" }).end());
        } else {
          res.writeHead(503, { "Retry-After": "0" }).end();
        }
        return;
      }
      res.end(JSON.stringify({ data: input.map(() => ({ embedding: [1, 0] })) }));
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test" },
  });

  svc.createCard({ id: "A", track: "fact", content: "card-A" });
  await firstInFlight;
  // Create B while A's job is still open so B queues in queuedBackfillEntries.
  svc.createCard({ id: "B", track: "fact", content: "card-B" });
  await new Promise((resolve) => setTimeout(resolve, 650));
  releaseFirst();
  await vi.waitFor(() => {
    expect(svc.getCardDetail("B")?.hasActiveEmbedding).toBe(true);
  });
  await svc.waitForActiveEmbedJob();
  // A exhausted its bounded 3 attempts and was NOT requeued; B drained cleanly.
  expect(svc.getCardDetail("A")?.hasActiveEmbedding).toBe(false);
  expect(requests.filter((batch) => batch.includes("card-A"))).toHaveLength(3);
  expect(requests.filter((batch) => batch.includes("card-B"))).toHaveLength(1);
});

it("defaults memory.embed_batch_size to 32 and honors configured batch limits", async () => {
  const dir = testDirectory("memory-embed-batch-size-");
  const configPath = yaatLayout(dir).configFile;
  fs.writeFileSync(configPath, "[memory]\nenabled = true\n");
  expect(loadConfig(dir).memory.embed_batch_size).toBe(32);

  fs.writeFileSync(configPath, "[memory]\nenabled = true\nembed_batch_size = 0\n");
  expect(() => loadConfig(dir)).toThrow(/embed_batch_size/);

  fs.writeFileSync(configPath, "[memory]\nenabled = true\nembed_batch_size = 2\n");
  const config = loadConfig(dir);
  expect(config.memory.embed_batch_size).toBe(2);

  const svc = new MemoryService(dir, { config: config.memory });
  onTestFinished(() => svc.close());
  for (const id of ["c1", "c2", "c3", "c4", "c5"])
    svc.createCard({ id, track: "fact", content: id });
  const batchSizes: number[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      batchSizes.push(input.length);
      res.end(JSON.stringify({ data: input.map(() => ({ embedding: [1, 0] })) }));
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  await svc.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "text-embedding-v4" },
  });
  const job = svc.startEmbeddingJob("rebuild")!;
  await svc.waitForActiveEmbedJob();
  expect(svc.getJob(job.id)).toMatchObject({ status: "completed", processed: 5, failed: 0 });
  expect(batchSizes).toEqual([2, 2, 1]);
});
