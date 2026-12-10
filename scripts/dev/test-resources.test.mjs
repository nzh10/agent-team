import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import {
  runBudgetedTasks,
  runCiTestPhases,
  runParallelChecks,
  unsignedGitEnv,
} from "./test-resources.mjs";

test("CI shares one 4-slot budget across units, build and tooling before migration and Chromium", async () => {
  const service = Promise.withResolvers();
  const webview = Promise.withResolvers();
  const build = Promise.withResolvers();
  const tooling = Promise.withResolvers();
  const migration = Promise.withResolvers();
  const started = [];
  const log = [];
  let activeSlots = 0;
  let peakSlots = 0;
  const track = (name, slots, gate) => async () => {
    started.push(name);
    activeSlots += slots;
    peakSlots = Math.max(peakSlots, activeSlots);
    const code = await gate.promise;
    activeSlots -= slots;
    return code;
  };
  const result = runCiTestPhases(
    {
      chromiumReady: Promise.resolve(0),
      chromiumActive: false,
      budget: 4,
      unitJobs: [
        { name: "service", slots: 2, run: track("service", 2, service) },
        { name: "webview", slots: 2, run: track("webview", 2, webview) },
      ],
      build: track("build", 1, build),
      tooling: track("tooling", 1, tooling),
      offlineMigration: () => {
        log.push("migration");
        return migration.promise;
      },
      browser: () => {
        log.push("browser");
        return 0;
      },
      journeys: () => {
        log.push("journeys");
        return 0;
      },
    },
    true,
  );

  // Only service(2) + webview(2) start initially; build and tooling wait for free slots.
  await new Promise(setImmediate);
  assert.deepEqual(started, ["service", "webview"]);
  assert.equal(peakSlots, 4);
  assert.deepEqual(log, []);

  // Once webview(2) finishes, build(1) and tooling(1) backfill alongside service(2).
  webview.resolve(0);
  await new Promise(setImmediate);
  assert.deepEqual(started, ["service", "webview", "build", "tooling"]);
  assert.equal(peakSlots, 4);
  assert.deepEqual(log, []);

  for (const phase of [tooling, build, service]) {
    assert.deepEqual(log, []);
    phase.resolve(0);
    await new Promise(setImmediate);
  }
  assert.deepEqual(log, ["migration"]);
  migration.resolve(0);
  assert.equal(await result, 0);
  assert.deepEqual(log, ["migration", "browser", "journeys"]);
});

test("hosted CI reserves a slot while Chromium install is active and never exceeds 4 slots", async () => {
  const install = Promise.withResolvers();
  const service = Promise.withResolvers();
  const webview = Promise.withResolvers();
  const build = Promise.withResolvers();
  const tooling = Promise.withResolvers();
  const started = [];
  let activeSlots = 1; // Chromium install is already running.
  let peakSlots = activeSlots;
  const track = (name, slots, gate) => async () => {
    started.push(name);
    activeSlots += slots;
    peakSlots = Math.max(peakSlots, activeSlots);
    const code = await gate.promise;
    activeSlots -= slots;
    return code;
  };
  const result = runCiTestPhases(
    {
      chromiumReady: install.promise.then((code) => {
        activeSlots -= 1;
        return code;
      }),
      chromiumActive: true,
      budget: 4,
      unitJobs: [
        { name: "service", slots: 2, run: track("service", 2, service) },
        { name: "webview", slots: 2, run: track("webview", 2, webview) },
      ],
      build: track("build", 1, build),
      tooling: track("tooling", 1, tooling),
      offlineMigration: () => 0,
      browser: () => 0,
      journeys: () => 0,
    },
    true,
  );

  await new Promise(setImmediate);
  // chromium(1) + service(2) + build(1) = 4 slots; webview(2) waits.
  assert.deepEqual(started, ["service", "build"]);
  assert.equal(peakSlots, 4);

  install.resolve(0);
  await new Promise(setImmediate);
  // Freed slot runs tooling(1) while service(2) + build(1) occupy 3 slots.
  assert.deepEqual(started, ["service", "build", "tooling"]);
  assert.equal(peakSlots, 4);

  build.resolve(0);
  tooling.resolve(0);
  await new Promise(setImmediate);
  // With 2 slots free alongside service(2), webview(2) starts.
  assert.deepEqual(started, ["service", "build", "tooling", "webview"]);
  assert.equal(peakSlots, 4);

  service.resolve(0);
  webview.resolve(0);
  assert.equal(await result, 0);
});

test("hosted CI drains running preparation phases and skips queued work when build fails", async () => {
  const build = Promise.withResolvers();
  const service = Promise.withResolvers();
  let serviceDone = false;
  let webviewStarted = false;
  let toolingStarted = false;
  const result = runCiTestPhases(
    {
      chromiumReady: Promise.resolve(0),
      chromiumActive: false,
      budget: 3,
      unitJobs: [
        {
          name: "service",
          slots: 2,
          run: async () => {
            await service.promise;
            serviceDone = true;
            return 0;
          },
        },
        {
          name: "webview",
          slots: 2,
          run: () => {
            webviewStarted = true;
            return 0;
          },
        },
      ],
      build: () => build.promise,
      tooling: () => {
        toolingStarted = true;
        return 0;
      },
      offlineMigration: () => assert.fail("Migration should stop after a build failure"),
      browser: () => assert.fail("Browser should stop after a build failure"),
      journeys: () => assert.fail("Journeys should stop after a build failure"),
    },
    true,
  );
  await new Promise(setImmediate);
  build.resolve(2);
  await new Promise(setImmediate);
  assert.equal(serviceDone, false);
  service.resolve(0);
  assert.equal(await result, 2);
  assert.equal(serviceDone, true);
  assert.equal(webviewStarted, false);
  assert.equal(toolingStarted, false);
});

test("runBudgetedTasks does not deadlock on a 1-slot budget with a reserved installer", async () => {
  const install = Promise.withResolvers();
  const order = [];
  const run = runBudgetedTasks(
    [
      { name: "service", slots: 2, run: () => (order.push("service"), 0) },
      { name: "build", slots: 1, run: () => (order.push("build"), 0) },
    ],
    { budget: 1, reserved: install.promise },
  );
  await new Promise(setImmediate);
  assert.deepEqual(order, []);
  install.resolve(0);
  assert.equal(await run, 0);
  assert.deepEqual(order, ["service", "build"]);
});

test("local CI drains build before units and tooling and stops on failure", async () => {
  const build = Promise.withResolvers();
  const units = Promise.withResolvers();
  const log = [];
  const result = runCiTestPhases(
    {
      chromiumReady: Promise.resolve(0),
      budget: 4,
      build: () => {
        log.push("build");
        return build.promise;
      },
      unitJobs: [
        {
          name: "service",
          slots: 2,
          run: () => {
            log.push("units");
            return units.promise;
          },
        },
      ],
      tooling: () => {
        log.push("tooling");
        return 1;
      },
      offlineMigration: () => assert.fail("Migration should stop after a tooling failure"),
      browser: () => assert.fail("Browser should stop after a tooling failure"),
      journeys: () => assert.fail("Journeys should stop after a tooling failure"),
    },
    false,
  );
  await new Promise(setImmediate);
  assert.deepEqual(log, ["build"]);
  build.resolve(0);
  await new Promise(setImmediate);
  assert.deepEqual(log, ["build", "units"]);
  units.resolve(0);
  assert.equal(await result, 1);
  assert.deepEqual(log, ["build", "units", "tooling"]);
});

test("runParallelChecks bounds concurrency, preserves task order and reports every failure", async () => {
  let active = 0;
  let maxActive = 0;
  const gates = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const stdoutLines = [];
  const stderrLines = [];
  const sink = (target) => ({ write: (chunk) => target.push(String(chunk)) });

  const run = runParallelChecks(
    [
      { name: "slow-fail", index: 0 },
      { name: "fast-pass", index: 1 },
      { name: "second-fail", index: 2 },
    ],
    {
      label: "check",
      concurrency: 2,
      stdout: sink(stdoutLines),
      stderr: sink(stderrLines),
      runTask: async (task) => {
        active++;
        maxActive = Math.max(maxActive, active);
        const result = await gates[task.index].promise;
        active--;
        return result;
      },
    },
  );

  await new Promise(setImmediate);
  assert.equal(maxActive, 2);

  // Finish the second task before the first so output ordering proves deterministic buffering.
  gates[1].resolve({
    name: "fast-pass",
    code: 0,
    signal: null,
    error: null,
    chunks: [{ stream: "stdout", data: Buffer.from("pass warning\n") }],
    durationMs: 120,
  });
  await new Promise(setImmediate);
  assert.equal(maxActive, 2);

  gates[2].resolve({
    name: "second-fail",
    code: 3,
    signal: null,
    error: null,
    chunks: [{ stream: "stderr", data: Buffer.from("second error without newline") }],
    durationMs: 250,
  });
  gates[0].resolve({
    name: "slow-fail",
    code: 2,
    signal: null,
    error: null,
    chunks: [
      { stream: "stdout", data: Buffer.from("first stdout\n") },
      { stream: "stderr", data: Buffer.from("first stderr\n") },
    ],
    durationMs: 500,
  });

  assert.equal(await run, 2);
  assert.equal(stdoutLines.join(""), "pass warning\n");
  const err = stderrLines.join("");
  assert.match(
    err,
    /^\[slow-fail\] failed \(exit 2\)\nfirst stdout\nfirst stderr\n\[second-fail\] failed \(exit 3\)\nsecond error without newline\n\[check\] failed: slow-fail, second-fail \(slow-fail 0\.50s, fast-pass 0\.12s, second-fail 0\.25s\)\n$/,
  );
});

test("runParallelChecks executes real subprocesses and handles spawn errors without swallowing output", async () => {
  const out = [];
  const err = [];
  const sink = (target) => ({ write: (chunk) => target.push(String(chunk)) });
  const passCode = await runParallelChecks(
    [
      { name: "a", args: ["-e", 'process.stdout.write("hello a\\n")'], cwd: process.cwd() },
      { name: "b", args: ["-e", 'process.stdout.write("hello b\\n")'], cwd: process.cwd() },
    ],
    { label: "real", concurrency: 2, stdout: sink(out), stderr: sink(err) },
  );
  assert.equal(passCode, 0);
  assert.equal(err.join(""), "");
  assert.match(out.join(""), /^hello a\nhello b\n\[real\] ok \(a \d+\.\d\ds, b \d+\.\d\ds\)\n$/);

  const errOut = [];
  const errErr = [];
  const failCode = await runParallelChecks(
    [
      {
        name: "missing",
        command: join(tmpdir(), "yaat-no-such-binary-check"),
        args: [],
        cwd: process.cwd(),
      },
      {
        name: "nonzero",
        args: ["-e", 'process.stderr.write("boom"); process.exit(4);'],
        cwd: process.cwd(),
      },
    ],
    { label: "real", concurrency: 2, stdout: sink(errOut), stderr: sink(errErr) },
  );
  assert.equal(failCode, 1);
  const combinedErr = errErr.join("");
  assert.match(combinedErr, /\[missing\] failed \(/);
  assert.match(combinedErr, /\[nonzero\] failed \(exit 4\)\nboom\n/);
  assert.match(combinedErr, /\[real\] failed: missing, nonzero/);
});

test(
  "another checkout waits for the owner and acquires the lock after a crash",
  { timeout: 10000 },
  async (t) => {
    using sandbox = mkdtempDisposableSync(join(tmpdir(), "yaat-test-lock-"));
    const module = new URL("./test-resources.mjs", import.meta.url).href;
    const env = {
      ...process.env,
      CI: "",
      YAAT_TEST_LOCK: "1",
      TMPDIR: sandbox.path,
      TMP: sandbox.path,
      TEMP: sandbox.path,
    };
    const processes = [];
    function start(args, cwd, extra = {}) {
      const child = spawn(process.execPath, ["--input-type=module", ...args], {
        cwd,
        env: { ...env, ...extra },
        stdio: ["pipe", "ignore", "pipe"],
      });
      child.on("error", (error) => child.stderr.destroy(error));
      const closed = new Promise((resolve) => child.once("close", resolve));
      processes.push({ child, closed });
      const lines = createInterface({ input: child.stderr })[Symbol.asyncIterator]();
      return { child, closed, line: async () => (await lines.next()).value };
    }
    function runner(name, hold) {
      const cwd = join(sandbox.path, name);
      mkdirSync(cwd);
      const code = `import {withTestLock, jobPreload} from ${JSON.stringify(module)};
        import {once} from "node:events";
        await withTestLock("browser", async () => {
          if (${hold}) {
            console.error(JSON.stringify({ args: jobPreload(), lease: process.env.YAAT_TEST_JOB_LEASE }));
            process.stdin.resume();
            await once(process.stdin, "end");
          }
        });`;
      return start(["-e", code], cwd);
    }
    const kill = () => {
      for (const { child } of processes) child.kill("SIGKILL");
    };
    t.signal.addEventListener("abort", kill, { once: true });
    try {
      const first = runner("first", true);
      assert.match(await first.line(), /acquired by .*first/);
      const { args, lease } = JSON.parse(await first.line());
      // The test owns the job as a sibling so Windows can reap the runner
      // without closing libuv's job object for the lease holder.
      const job = start(
        [...args, "-e", 'console.error("job started"); process.stdin.resume();'],
        join(sandbox.path, "first"),
        { YAAT_TEST_JOB_LEASE: lease },
      );
      assert.equal(await job.line(), "job started");
      assert.equal(first.child.kill("SIGKILL"), true);
      await first.closed;
      const second = runner("second", false);
      assert.match(await second.line(), /waiting for .*first/);
      job.child.stdin.end();
      assert.equal(await job.closed, 0);
      assert.match(await second.line(), /acquired by .*second/);
      assert.equal(await second.closed, 0);
    } finally {
      kill();
      await Promise.all(processes.map(({ closed }) => closed));
      t.signal.removeEventListener("abort", kill);
    }
  },
);

test("unsignedGitEnv disables GPG signing without clobbering existing GIT_CONFIG entries", () => {
  const fresh = unsignedGitEnv({});
  assert.equal(fresh.GIT_CONFIG_COUNT, "2");
  assert.equal(fresh.GIT_CONFIG_KEY_0, "commit.gpgsign");
  assert.equal(fresh.GIT_CONFIG_VALUE_0, "false");
  assert.equal(fresh.GIT_CONFIG_KEY_1, "tag.gpgsign");
  assert.equal(fresh.GIT_CONFIG_VALUE_1, "false");
  assert.deepEqual(unsignedGitEnv(fresh), fresh);

  const appended = unsignedGitEnv({
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
    GIT_CONFIG_KEY_1: "commit.gpgSign",
    GIT_CONFIG_VALUE_1: "true",
  });
  assert.equal(appended.GIT_CONFIG_COUNT, "4");
  assert.equal(appended.GIT_CONFIG_KEY_0, "safe.directory");
  assert.equal(appended.GIT_CONFIG_VALUE_0, "*");
  assert.equal(appended.GIT_CONFIG_KEY_2, "commit.gpgsign");
  assert.equal(appended.GIT_CONFIG_VALUE_2, "false");
  assert.equal(appended.GIT_CONFIG_KEY_3, "tag.gpgsign");
  assert.equal(appended.GIT_CONFIG_VALUE_3, "false");
});
