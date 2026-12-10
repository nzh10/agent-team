import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir, totalmem, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { isCI } from "./test-reporter.mjs";

export function workerSlots() {
  const cap = Number(process.env.YAAT_TEST_MAX_WORKERS ?? Infinity);
  if (!(cap === Infinity || (Number.isSafeInteger(cap) && cap >= 1)))
    throw new Error("YAAT_TEST_MAX_WORKERS must be a positive integer");
  // Leave room for the OS, Vite and the two Vitest coordinators.
  return Math.max(
    1,
    Math.min(availableParallelism(), Math.floor((totalmem() / 2 ** 30 - 2) / 2), cap),
  );
}

// Each browser worker starts Chromium's renderer and utility processes in addition to Vitest.
export function browserWorkers() {
  return Math.max(1, Math.min(4, Math.floor(workerSlots() / 4)));
}

export async function runBudgetedTasks(tasks, { budget = workerSlots(), reserved = null } = {}) {
  const totalSlots = Math.max(1, budget);
  const pending = tasks.map((task) => ({
    ...task,
    weight: Math.max(1, Math.min(totalSlots, task.slots ?? 1)),
  }));
  let used = reserved ? 1 : 0;
  let running = 0;
  let reservedDone = !reserved;
  let failed = 0;
  let fatalError = null;

  return new Promise((resolve, reject) => {
    const settleIfDone = () => {
      if (running > 0 || !reservedDone) return;
      if (fatalError) reject(fatalError);
      else resolve(failed);
    };

    const schedule = () => {
      while (!failed && !fatalError) {
        const index = pending.findIndex((task) => used + task.weight <= totalSlots);
        if (index < 0) break;
        const [task] = pending.splice(index, 1);
        used += task.weight;
        running++;
        Promise.resolve()
          .then(() => task.run())
          .then(
            (code) => {
              used -= task.weight;
              running--;
              if (code && !failed) failed = code;
              schedule();
              settleIfDone();
            },
            (error) => {
              used -= task.weight;
              running--;
              if (!fatalError) fatalError = error;
              settleIfDone();
            },
          );
      }
      settleIfDone();
    };

    if (reserved) {
      Promise.resolve(reserved).then(
        (code) => {
          used -= 1;
          reservedDone = true;
          if (code && !failed) failed = code;
          schedule();
          settleIfDone();
        },
        (error) => {
          used -= 1;
          reservedDone = true;
          if (!fatalError) fatalError = error;
          settleIfDone();
        },
      );
    }

    schedule();
  });
}

export async function runCiTestPhases(
  {
    chromiumReady,
    chromiumActive = false,
    build = () => 0,
    unitJobs,
    tooling,
    offlineMigration,
    browser,
    journeys,
    budget = workerSlots(),
  },
  hosted = isCI(process.env),
) {
  // Preserve local sequencing. On hosted runners install, units, webview build
  // and tooling share one slot budget so 4-vCPU runners never oversubscribe,
  // while Chromium's renderer and utility processes keep their own phase.
  const preparation = hosted
    ? (await runBudgetedTasks(
        [
          ...unitJobs,
          { name: "build:webview", slots: 1, run: build },
          { name: "tooling", slots: 1, run: tooling },
        ],
        { budget, reserved: chromiumActive ? chromiumReady : null },
      )) || (chromiumActive ? 0 : await chromiumReady)
    : (await chromiumReady) ||
      (await build()) ||
      (await runBudgetedTasks(unitJobs, { budget })) ||
      (await tooling());
  return preparation || (await offlineMigration()) || (await browser()) || (await journeys());
}

function endsWithNewline(chunk) {
  return typeof chunk === "string" ? chunk.endsWith("\n") : chunk[chunk.length - 1] === 10;
}

function spawnCheckTask(task) {
  return new Promise((resolve) => {
    const start = performance.now();
    const chunks = [];
    let settled = false;
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      resolve({
        name: task.name,
        code,
        signal,
        error,
        chunks,
        durationMs: performance.now() - start,
      });
    };
    let child;
    try {
      child = spawn(
        task.command ?? process.execPath,
        task.command ? task.args : [...jobPreload(), ...task.args],
        {
          cwd: task.cwd,
          env: task.env ?? process.env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      finish(1, null, error);
      return;
    }
    child.stdout?.on("data", (data) => chunks.push({ stream: "stdout", data }));
    child.stderr?.on("data", (data) => chunks.push({ stream: "stderr", data }));
    child.once("error", (error) => finish(1, null, error));
    child.once("close", (code, signal) => finish(code ?? 1, signal, null));
  });
}

export async function runParallelChecks(
  tasks,
  {
    label = "check",
    concurrency = workerSlots(),
    runTask = spawnCheckTask,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  if (!tasks.length) return 0;
  const limit = Math.max(1, Math.min(tasks.length, concurrency));
  const results = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= tasks.length) return;
      results[index] = await runTask(tasks[index]);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));

  const failed = [];
  for (const result of results) {
    const isFailure = Boolean(result.code || result.signal || result.error);
    if (isFailure) {
      failed.push(result);
      const reason = result.error
        ? result.error.message
        : result.signal
          ? `signal ${result.signal}`
          : `exit ${result.code}`;
      stderr.write(`[${result.name}] failed (${reason})\n`);
    }
    let lastChunk = null;
    let lastTarget = stdout;
    for (const { stream, data } of result.chunks) {
      if (!data.length) continue;
      // Keep a failed task's stdout and stderr contiguous under its header on stderr
      // so piped CI logs never reorder them across streams.
      const target = isFailure || stream === "stderr" ? stderr : stdout;
      target.write(data);
      lastChunk = data;
      lastTarget = target;
    }
    if (lastChunk !== null && !endsWithNewline(lastChunk)) {
      lastTarget.write("\n");
    }
  }

  const summary = results.map((r) => `${r.name} ${(r.durationMs / 1000).toFixed(2)}s`).join(", ");
  if (failed.length) {
    stderr.write(`[${label}] failed: ${failed.map((r) => r.name).join(", ")} (${summary})\n`);
    return failed[0].code || 1;
  }
  stdout.write(`[${label}] ok (${summary})\n`);
  return 0;
}

export async function withTestLock(tier, run) {
  if (
    isCI(process.env) ||
    process.env.YAAT_TEST_LOCK === "0" ||
    !["slow", "ci", "browser", "e2e"].includes(tier)
  )
    return run();
  const user = userInfo();
  const dir = join(
    tmpdir(),
    "yaat-tests-" + (user.uid >= 0 ? user.uid : encodeURIComponent(user.username)),
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const directory = lstatSync(dir);
  if (
    !directory.isDirectory() ||
    (user.uid >= 0 && (directory.uid !== user.uid || directory.mode & 0o077))
  )
    throw new Error(`Test lock directory must be private to the current user: ${dir}`);
  // SQLite owns the OS lock. A killed process cannot strand it or unlink a successor's lock.
  const db = new DatabaseSync(join(dir, "lock.sqlite"));
  const ownerFile = join(dir, "owner");
  const owner = JSON.stringify({ pid: process.pid, tier, cwd: process.cwd() });
  let waiting = false;
  try {
    const acquire = async (database, statement) => {
      for (;;) {
        try {
          database.exec(statement);
          break;
        } catch (error) {
          if (error.errcode !== 5) throw error;
          if (!waiting) {
            let holder = "another runner";
            try {
              holder = readFileSync(ownerFile, "utf8");
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
            console.error(`[test lock] waiting for ${holder}`);
            waiting = true;
          }
          await delay(250);
        }
      }
    };
    await acquire(db, "BEGIN IMMEDIATE");
    const path = join(dir, "jobs.sqlite");
    const jobs = new DatabaseSync(path);
    const token = randomUUID();
    try {
      await acquire(jobs, "BEGIN EXCLUSIVE");
      jobs.exec("CREATE TABLE IF NOT EXISTS owner(token TEXT); DELETE FROM owner");
      jobs.prepare("INSERT INTO owner(token) VALUES (?)").run(token);
      jobs.exec("COMMIT");
    } finally {
      jobs.close();
    }
    process.env.YAAT_TEST_JOB_LEASE = JSON.stringify({ path, token });
    writeFileSync(ownerFile, owner, { mode: 0o600 });
    console.error(`[test lock] acquired by ${owner}`);
    return await run();
  } finally {
    delete process.env.YAAT_TEST_JOB_LEASE;
    db.close();
  }
}

export function jobPreload() {
  return process.env.YAAT_TEST_JOB_LEASE
    ? ["--import", new URL("./test-job-lease.mjs", import.meta.url).href]
    : [];
}

// Disable host GPG signing for test fixture commits/tags without mutating ~/.gitconfig.
export function unsignedGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  let count = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  const existing = new Map();
  for (let i = 0; i < count; i += 1) {
    const key = env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase();
    if (key) existing.set(key, env[`GIT_CONFIG_VALUE_${i}`]);
  }
  for (const [key, value] of [
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
  ]) {
    if (existing.get(key) === value) continue;
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}
