import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type {
  SessionContextItemBody,
  SessionContextResponse,
} from "../../../shared/session-context";
import { yaatLayout } from "../storage/layout";
import { resolveScratchParentOutsideRoot } from "../storage/regular";
import { ContextNotFoundError, type ContextItemQuery, type ContextQuery } from "./context-request";
import { ensureUsageMigrated } from "./service";
const bundle = join(__dirname, "context-worker.js");
type ContextJobBase = { baseDir: string; liveContextWindows?: Record<string, number> };
export type ContextJob = ContextJobBase &
  ({ kind: "context"; query: ContextQuery } | { kind: "item"; query: ContextItemQuery });
type ContextResult = SessionContextResponse | SessionContextItemBody | null;
type WorkerMessage = { result: ContextResult } | { invalid: string } | { notFound: string };
export interface ContextWorkerTestConfig {
  bundle?: string;
  timeoutMs?: number;
  allowInline?: boolean;
  onScratchDir?: (dir: string | null) => void;
  allocateScratchDir?: (baseDir: string) => string | null;
}
let testWorkerConfig: ContextWorkerTestConfig | null = null;
export function setContextWorkerTestConfig(config: ContextWorkerTestConfig | null): void {
  testWorkerConfig = config;
}
const inlineRunnerPath = "./session-context";
async function runInlineContextJob(job: ContextJob): Promise<ContextResult> {
  // Keep session-context / Pi SDK projection code out of dist/server.js (it belongs only in
  // dist/context-worker.js; allowInline is Vitest-only).
  const mod = (await import(inlineRunnerPath)) as typeof import("./session-context");
  return job.kind === "item"
    ? mod.readSessionContextItem(job.baseDir, job.query)
    : mod.readSessionContext(job.baseDir, job.query, job.liveContextWindows);
}
const WORKER_TIMEOUT_MS = 15_000;
function allocateJobScratchDir(baseDir: string): string | null {
  try {
    const root = yaatLayout(baseDir).root;
    const realRoot = existsSync(root) ? realpathSync.native(root) : root;
    return join(resolveScratchParentOutsideRoot(realRoot), `yaat-ctx-job-${randomUUID()}`);
  } catch {
    return null;
  }
}
function run(job: ContextJob): Promise<ContextResult> {
  const workerBundle = testWorkerConfig?.bundle ?? bundle;
  const timeoutMs = testWorkerConfig?.timeoutMs ?? WORKER_TIMEOUT_MS;
  if (!existsSync(workerBundle)) {
    if (testWorkerConfig?.allowInline === true) return runInlineContextJob(job);
    return Promise.reject(new Error("Context worker bundle is missing"));
  }
  const scratchDir = testWorkerConfig?.allocateScratchDir
    ? testWorkerConfig.allocateScratchDir(job.baseDir)
    : allocateJobScratchDir(job.baseDir);
  testWorkerConfig?.onScratchDir?.(scratchDir);
  const cleanupScratch = () => {
    try {
      if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
    } catch {}
  };
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerBundle, {
      workerData: { ...job, scratchDir },
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
    });
    let settled = false;
    let timedOut = false;
    let workerError: Error | null = null;
    let pendingMessage: WorkerMessage | null = null;
    const timer = setTimeout(() => {
      if (settled || timedOut) return;
      timedOut = true;
      void worker.terminate();
    }, timeoutMs);
    timer.unref();
    worker.once("message", (msg: WorkerMessage) => {
      if (!timedOut) pendingMessage = msg;
    });
    worker.once("error", (err) => {
      workerError = err instanceof Error ? err : new Error(String(err));
      void worker.terminate();
    });
    worker.once("exit", () => {
      cleanupScratch();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) reject(new Error("Context read timed out"));
      else if (workerError) reject(workerError);
      else if (!pendingMessage) reject(new Error("Context worker stopped without a result"));
      else if ("invalid" in pendingMessage) reject(new RangeError(pendingMessage.invalid));
      else if ("notFound" in pendingMessage)
        reject(new ContextNotFoundError(pendingMessage.notFound));
      else resolve(pendingMessage.result);
    });
  });
}
let contextTail = Promise.resolve();
let contextOutstanding = 0;
async function queuedContextRead(job: ContextJob): Promise<ContextResult> {
  if (contextOutstanding >= 8) throw new Error("Context reader busy");
  contextOutstanding++;
  const read = contextTail
    .then(() => ensureUsageMigrated(job.baseDir).catch(() => {}))
    .then(() => run(job));
  contextTail = read.then(
    () => undefined,
    () => undefined,
  );
  try {
    return await read;
  } finally {
    contextOutstanding--;
  }
}
export function sessionContextView(
  baseDir: string,
  query: ContextQuery,
  liveContextWindows?: Record<string, number>,
): Promise<SessionContextResponse> {
  return queuedContextRead({
    kind: "context",
    baseDir,
    query,
    liveContextWindows,
  }) as Promise<SessionContextResponse>;
}
export function sessionContextItemView(
  baseDir: string,
  query: ContextItemQuery,
): Promise<SessionContextItemBody | null> {
  return queuedContextRead({
    kind: "item",
    baseDir,
    query,
  }) as Promise<SessionContextItemBody | null>;
}
