import * as fs from "node:fs";
import { createServer as httpServer } from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { yaatLayout } from "../../src/storage/layout";
import * as deploy from "../../../scripts/ops/deploy.ts";
import {
  assertRegisteredTarget,
  register,
  restartService,
  type Unit,
} from "../../../scripts/ops/unit.ts";
import { deferred } from "./helpers/async";
import { executable, shellQuote } from "./helpers/deploy-sandbox";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { read, seedFile as write } from "./helpers/fs-test";
import { testDirectory } from "./helpers/temp-directory";

let dir: string;
let root: string;
let unit: Unit;
let restart: ReturnType<typeof vi.fn<() => Promise<void>>>;

const enoent = () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
const noProcs = () => Promise.resolve("");

function seedRelease(targetDir: string) {
  for (const file of [
    "instance-layout-v1",
    "server.js",
    "history-worker.js",
    "pi-extension.mjs",
    "pi-antigravity-acp.mjs",
    "pi-antigravity-acp-sdk.mjs",
    "agy-acp-supervisor.mjs",
    "agy-mcp-stdio.mjs",
    "agy-hook.mjs",
    "webview/index.html",
  ])
    write(path.join(targetDir, file), "new");
  write(path.join(targetDir, "webview/manifest.webmanifest"), '{"v":"new"}');
  return Promise.resolve();
}

const ident = (releaseId: string, extra: Record<string, unknown> = {}) => ({
  pid: 100,
  bootId: "b1",
  installedRepoDir: dir,
  baseDir: unit.instance.root,
  label: unit.label,
  port: Number(unit.port),
  releaseId,
  ...extra,
});
const idleStatus = () => ident("gen-old", { sealed: false, blockers: { workspaces: 0 } });
const writeJson = (rel: string, data: unknown) => write(path.join(root, rel), JSON.stringify(data));
const writeDeployState = (id: string, phase: string, extra: Record<string, unknown> = {}) =>
  writeJson("state.json", { id, phase, mode: "deferred", updatedAt: "", ...extra });
const point = (name: "current" | "previous", rel: string) => {
  fs.rmSync(path.join(root, name), { force: true });
  fs.symlinkSync(rel, path.join(root, name));
};
const pointers = () => [deploy.readPointer(root, "current"), deploy.readPointer(root, "previous")];
const expectPhase = async (promise: Promise<{ phase: string }>, phase: string) =>
  expect((await promise).phase).toBe(phase);

const run = (
  opts: Parameters<typeof deploy.runDeploy>[1],
  deps: deploy.RunDeployDeps = {},
  u = unit,
) =>
  deploy.runDeploy(u, opts, {
    stage: seedRelease,
    restart,
    verifyRelease: () => Promise.resolve(),
    listProcesses: noProcs,
    pause: () => Promise.resolve(),
    ...deps,
  });
const seedAll = async (...rels: string[]) => {
  for (const rel of rels) await seedRelease(path.join(root, rel));
};
const rollbackRun = (id: string, force = true, deps: deploy.RunDeployDeps = { request: enoent }) =>
  run({ id, mode: "rollback", force }, deps);
const forceRun = (id: string, deps: deploy.RunDeployDeps = {}, force = true) =>
  run({ id, mode: "force", force }, deps);
const deferredRun = (id: string, deps: deploy.RunDeployDeps = {}, timeoutSec = 60) =>
  run({ id, mode: "deferred", timeoutSec }, deps);

beforeEach(() => {
  dir = fs.realpathSync(testDirectory("yaat-deploy-"));
  root = path.join(dir, ".yaat", "releases");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  restart = vi.fn(() => Promise.resolve());
  unit = {
    os: process.platform === "darwin" ? "Darwin" : "Linux",
    repo: dir,
    instance: yaatLayout(path.join(dir, "base")),
    label: "com.yaat.test",
    uid: "17",
    port: "19991",
    host: "127.0.0.1",
    unitDir: dir,
    plistDir: dir,
    systemctl: "systemctl",
    systemdRun: "systemd-run",
    launchctl: "launchctl",
    dryRun: false,
  };
});

describe.skipIf(process.platform === "win32")("two-version deploy", () => {
  it("prunes unused generations while keeping current, previous, and live process releases", async () => {
    for (const id of ["curr", "prev", "live", "old1", "old2"])
      write(path.join(root, `gen-${id}/server.js`), id);
    fs.symlinkSync("gen-curr", path.join(root, "current"));
    fs.symlinkSync("gen-prev", path.join(root, "previous"));
    writeJson("jobs/legacy/status.json", {});
    writeDeployState("x", "restarting", { mode: "force" });
    expect(await deploy.pruneReleases(root, noProcs)).toEqual([]);

    write(path.join(root, "state.json"), "{corrupt");
    expect(await deploy.pruneReleases(root, noProcs)).toEqual([]);
    await expect(forceRun("after-corrupt", { request: enoent })).rejects.toThrow(
      "Corrupt deploy state",
    );
    expect(fs.existsSync(path.join(root, "gen-old1"))).toBe(true);

    fs.rmSync(path.join(root, "state.json"));
    const liveDir = path.join(root, "gen-live");
    expect(
      await deploy.pruneReleases(root, () => Promise.resolve(`123 node ${liveDir}/server.js\n`)),
    ).toEqual(["gen-old1", "gen-old2"]);
    expect(fs.existsSync(liveDir)).toBe(true);
    expect(fs.existsSync(path.join(root, "jobs"))).toBe(false);
  });

  it("handles deferred cancel, cutover commit, and ignores stale late workers", async () => {
    write(path.join(root, "gen-old/server.js"), "old");
    fs.symlinkSync("gen-old", path.join(root, "current"));
    const statusGate = deferred();
    const statusEntered = deferred();
    let statusCalls = 0;

    writeDeployState("w-cancel", "queued");
    const cancelRun = deferredRun("w-cancel", {
      request: async (_base, msg) => {
        if ((msg as Record<string, unknown>).cmd === "status" && ++statusCalls === 2) {
          statusEntered.resolve();
          await statusGate.promise;
        }
        return idleStatus();
      },
    });
    await statusEntered.promise;
    expect(() => deploy.deployCancel(unit, "other-id", false)).toThrow("not the active job");
    deploy.deployCancel({ ...unit, dryRun: true }, "w-cancel", false);
    expect(fs.existsSync(path.join(root, "cancel"))).toBe(false);
    deploy.deployCancel(unit, "w-cancel", false);
    statusGate.resolve();
    await expectPhase(cancelRun, "cancelled");
    expect(restart).not.toHaveBeenCalled();

    const restartEntered = deferred();
    const restartGate = deferred();
    writeDeployState("w-commit", "queued");
    const commitRun = deferredRun("w-commit", {
      restart: async () => {
        restartEntered.resolve();
        await restartGate.promise;
        await restart();
      },
      request: (_base, msg) =>
        Promise.resolve(
          (msg as Record<string, unknown>).cmd === "seal"
            ? ident("gen-old", { deployId: "w-commit", commitReady: true })
            : idleStatus(),
        ),
    });
    await restartEntered.promise;
    expect(() => deploy.deployCancel(unit, "w-commit", false)).toThrow("No cancellable deploy job");
    restartGate.resolve();
    await expectPhase(commitRun, "succeeded");
    expect(pointers()).toEqual(["gen-w-commit", "gen-old"]);

    expect((await deferredRun("stale", { request: enoent })).id).toBe("w-commit");
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it.each(["agy-mcp-stdio.mjs", "agy-hook.mjs"])(
    "rejects a new release missing %s before cutover",
    async (missing) => {
      await seedAll("gen-old", "gen-staged-fixture");
      point("current", "gen-old");
      const fixture = path.join(root, "gen-staged-fixture");
      fs.rmSync(path.join(fixture, missing));
      const npm = executable(
        dir,
        "npm",
        `if [[ "$3" == "-w" && "$4" == "service" ]]; then
  cp -R ${shellQuote(fixture)}/. "$YAAT_BUILD_OUT_DIR"
fi`,
      );
      await expect(
        forceRun("incomplete", {
          stage: undefined,
          request: enoent,
          resolveBuildRuntime: () => ({ node: process.execPath, npm, pi: "", env: process.env }),
        }),
      ).rejects.toThrow(`Missing release artifact: ${missing}`);
      expect(pointers()).toEqual(["gen-old", null]);
      expect(restart).not.toHaveBeenCalled();
    },
  );

  it("rescues interrupted cutover before building, handles double-interrupt, hung socket, timeout, and first-deploy rollback", async () => {
    await seedAll("gen-first-prior", "gen-crashed0");
    for (const file of ["agy-mcp-stdio.mjs", "agy-hook.mjs"])
      fs.rmSync(path.join(root, "gen-first-prior", file));
    point("current", "gen-crashed0");
    writeDeployState("c0", "restarting", {
      mode: "force",
      candidate: "gen-crashed0",
      prior: "gen-first-prior",
    });
    await expectPhase(rollbackRun("rb0"), "succeeded");
    expect(pointers()).toEqual(["gen-first-prior", null]);
    expect(fs.existsSync(path.join(root, "gen-crashed0"))).toBe(false);

    await seedAll("gen-v0", "gen-v1", "gen-crashed");
    point("current", "gen-crashed");
    point("previous", "gen-v0");
    writeDeployState("crashed", "restarting", {
      mode: "force",
      candidate: "gen-crashed",
      prior: "gen-v1",
    });
    await expect(forceRun("off1", { request: enoent }, false)).rejects.toThrow("did not finish");

    const mgrDown = { restart: () => Promise.reject(new Error("mgr down")), request: enoent };
    await expect(forceRun("rescue-fail", mgrDown)).rejects.toThrow("mgr down");
    expect(deploy.readState(root)).toMatchObject({
      id: "crashed",
      phase: "restarting",
      prior: "gen-v1",
    });

    let activeRel = "";
    let seq = 0;
    const trackingRestart = vi.fn(
      () => ((activeRel = deploy.readPointer(root, "current")!), seq++, Promise.resolve()),
    );
    const activeRequest = () =>
      activeRel
        ? Promise.resolve(ident(activeRel, { pid: 200 + seq, bootId: `b-${seq}` }))
        : enoent();

    const badBuild = forceRun("v2-bad", {
      stage: () => Promise.reject(new Error("build failed")),
      restart: trackingRestart,
      request: activeRequest,
    });
    await expect(badBuild).rejects.toThrow("build failed");
    expect([activeRel, deploy.readPointer(root, "current")]).toEqual(["gen-v1", "gen-v1"]);
    expect(deploy.readState(root)).toMatchObject({ phase: "failed", recoveryRequired: false });

    await seedAll("gen-1", "gen-2");
    activeRel = "gen-1";
    point("current", "gen-2");
    writeDeployState("c2", "restarting", { mode: "force", candidate: "gen-2", prior: "gen-v1" });
    await expectPhase(
      forceRun("v2", { restart: trackingRestart, request: activeRequest }),
      "succeeded",
    );
    expect(pointers()).toEqual(["gen-v2", "gen-v1"]);
    expect([
      fs.existsSync(path.join(root, "gen-1")),
      fs.existsSync(path.join(root, "gen-2")),
    ]).toEqual([false, false]);

    const sockFile = unit.instance.deploySocketFile;
    fs.mkdirSync(path.dirname(sockFile), { recursive: true, mode: 0o700 });
    const sockets = new Set<net.Socket>();
    const hung = net.createServer((s) => sockets.add(s));
    await new Promise<void>((r) => hung.listen(sockFile, r));
    fs.chmodSync(sockFile, 0o600);
    try {
      expect(() => assertRegisteredTarget(unit)).toThrow("Service registration not found");
      await register(unit, true, true);
      expect(() => assertRegisteredTarget(unit)).not.toThrow();
      expect(() => assertRegisteredTarget({ ...unit, port: "19999" })).toThrow("does not match");
      await expectPhase(
        forceRun("hung", {
          restart: trackingRestart,
          request: deploy.controlRequest,
          verifyRegistration: () => assertRegisteredTarget(unit),
        }),
        "succeeded",
      );
      expect(deploy.readPointer(root, "current")).toBe("gen-hung");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => hung.close(() => r()));
    }

    let restartCalls = 0;
    const failOnce = vi.fn(() =>
      ++restartCalls === 1 ? Promise.reject(new Error("kickstart boom")) : Promise.resolve(),
    );
    await expectPhase(forceRun("bad-r", { restart: failOnce, request: enoent }), "rolled_back");
    expect(pointers()).toEqual(["gen-hung", "gen-v2"]);
    expect(fs.existsSync(path.join(root, "gen-bad-r"))).toBe(false);

    const dbl = forceRun("dbl", {
      verifyRelease: () => Promise.reject(new Error("unhealthy")),
      request: enoent,
    });
    await expect(dbl).rejects.toThrow("rollback verification also failed");
    expect(deploy.readState(root)).toMatchObject({ phase: "failed", recoveryRequired: true });

    await expectPhase(rollbackRun("rb1"), "succeeded");
    expect(pointers()).toEqual(["gen-v2", "gen-hung"]);
  });

  it("rescues without npm, recovers legacy transaction.json cleanly, and kills hung build process groups", async () => {
    await seedAll("gen-good", "gen-bad", "gen-tx-good", "gen-tx-bad");
    point("current", "gen-bad");
    writeDeployState("no-npm-prev", "restarting", {
      mode: "force",
      candidate: "gen-bad",
      prior: "gen-good",
    });
    await expect(
      forceRun("no-npm", {
        stage: undefined,
        request: enoent,
        resolveBuildRuntime: () => {
          throw new Error("npm not found");
        },
      }),
    ).rejects.toThrow("npm not found");
    expect(deploy.readPointer(root, "current")).toBe("gen-good");
    expect(deploy.readState(root)).toMatchObject({ phase: "failed", recoveryRequired: false });

    // Empty, missing-prior, or corrupt transaction.json must fail closed without changing pointers.
    point("current", "gen-tx-bad");
    fs.rmSync(path.join(root, "previous"), { force: true });
    for (const bad of [
      "{}",
      '{"prior":"gen-tx-good"}',
      '{"id":"x","candidate":"gen-other","prior":"gen-tx-good"}',
      '{"id":"tx-bad","candidate":"gen-tx-bad","prior":"gen-missing"}',
      "{corrupt",
    ]) {
      write(path.join(root, "transaction.json"), bad);
      await expect(forceRun("bad-tx", { request: enoent })).rejects.toThrow("legacy transaction");
      expect(pointers()).toEqual(["gen-tx-bad", null]);
      expect(fs.existsSync(path.join(root, "transaction.json"))).toBe(true);
    }

    writeJson("transaction.json", {
      id: "tx-bad",
      candidate: "gen-tx-bad",
      prior: "gen-tx-good",
    });
    await expectPhase(forceRun("after-tx", { request: enoent }), "succeeded");
    expect(pointers()).toEqual(["gen-after-tx", "gen-tx-good"]);
    expect(fs.existsSync(path.join(root, "transaction.json"))).toBe(false);
    expect(fs.existsSync(path.join(root, "gen-tx-bad"))).toBe(false);
    await expectPhase(rollbackRun("rb-clean", false), "succeeded");
    expect(pointers()).toEqual(["gen-tx-good", "gen-after-tx"]);

    // Hung build with a grandchild ignoring SIGTERM must terminate the whole process group before returning.
    const childPidFile = path.join(dir, "grandchild.pid");
    const slowNpm = executable(
      dir,
      "slow-npm",
      `bash -c 'trap "" TERM; echo $$ > ${shellQuote(childPidFile)}; sleep 30' &
wait`,
    );
    const slowRuntime = () => ({ node: process.execPath, npm: slowNpm, pi: "", env: process.env });
    const waitChild = async (id: string) => {
      for (let i = 0; i < 60; i++) {
        if (deploy.readState(root)?.id === id && fs.existsSync(childPidFile))
          return Number(read(childPidFile).trim());
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for ${id} build grandchild`);
    };
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    process.env.YAAT_DEPLOY_KILL_GRACE_MS = "150";
    try {
      const req = () => Promise.resolve(ident("gen-tx-good", { sealed: false, blockers: {} }));
      writeDeployState("hung-c", "queued");
      const cancelBuild = deferredRun("hung-c", {
        stage: undefined,
        resolveBuildRuntime: slowRuntime,
        request: req,
      });
      const gpid1 = await waitChild("hung-c");
      deploy.deployCancel(unit, "hung-c", false);
      await expectPhase(cancelBuild, "cancelled");
      expect(isAlive(gpid1)).toBe(false);

      fs.rmSync(childPidFile, { force: true });
      writeDeployState("hung-f", "queued");
      const preempted = deferredRun("hung-f", {
        stage: undefined,
        resolveBuildRuntime: slowRuntime,
        request: req,
      });
      const gpid2 = await waitChild("hung-f");
      await expectPhase(forceRun("takeover", { request: enoent }), "succeeded");
      await expectPhase(preempted, "cancelled");
      expect(isAlive(gpid2)).toBe(false);
      expect(deploy.readPointer(root, "current")).toBe("gen-takeover");
    } finally {
      delete process.env.YAAT_DEPLOY_KILL_GRACE_MS;
    }
  });

  it("enforces target identity, build timeout, terminal worker failure, and launchd retry", async () => {
    await seedRelease(path.join(root, "gen-old"));
    fs.symlinkSync("gen-old", path.join(root, "current"));

    const wrongTarget = {
      request: () => Promise.resolve(ident("gen-old", { installedRepoDir: "/other" })),
    };
    await expect(forceRun("wrong", wrongTarget)).rejects.toThrow("Deploy target identity mismatch");
    expect(restart).not.toHaveBeenCalled();

    let fakeNow = 1000;
    writeDeployState("t-build", "queued");
    const slowStage = () => ((fakeNow += 6000), Promise.resolve());
    await expectPhase(
      deferredRun(
        "t-build",
        { stage: slowStage, request: () => Promise.resolve(idleStatus()), now: () => fakeNow },
        5,
      ),
      "timed_out",
    );
    expect(restart).not.toHaveBeenCalled();

    const http = httpServer((_req, res) => res.end('{"v":"new"}'));
    const port = await listenOnLoopback(http);
    const portUnit = { ...unit, port: String(port) };
    try {
      process.env.YAAT_DEPLOY_HEALTH_WAIT_SEC = "1";
      await expect(
        run(
          { id: "nosock", mode: "force", force: true },
          { request: enoent, verifyRelease: undefined },
          portUnit,
        ),
      ).rejects.toThrow("ENOENT");
      fs.rmSync(path.join(root, "state.json"), { force: true });
      const unownedReq = () =>
        deploy.readPointer(root, "current") === "gen-unowned"
          ? Promise.resolve(ident("gen-unowned", { pid: 555, bootId: "b2", port }))
          : enoent();
      await expect(
        run(
          { id: "unowned", mode: "force", force: true },
          { request: unownedReq, managerPid: () => 999, verifyRelease: undefined },
          portUnit,
        ),
      ).rejects.toThrow("Service manager does not own");
    } finally {
      delete process.env.YAAT_DEPLOY_HEALTH_WAIT_SEC;
      await closeLoopback(http);
    }

    writeDeployState("early-fail", "queued");
    await expect(deferredRun("early-fail", { request: enoent })).rejects.toThrow("ENOENT");
    expect(deploy.readState(root)).toMatchObject({ id: "early-fail", phase: "failed" });

    writeDeployState("first1", "queued");
    await expect(deploy.scheduleDeferred(unit, "60", { whenIdle: true })).rejects.toThrow(
      "Another deploy holds",
    );
  });

  it("retries transient launchd bootout/bootstrap races and bounds manager timeouts", async () => {
    const calls = path.join(dir, "calls");
    const count = path.join(dir, "count");
    const bootouts = path.join(dir, "bootouts");
    const loaded = path.join(dir, "loaded");
    write(path.join(dir, "com.yaat.test.plist"), "<plist/>");
    const launchctl = executable(
      dir,
      "launchctl",
      `echo "$*" >> ${shellQuote(calls)}
if [[ $1 == print ]]; then [[ -f ${shellQuote(loaded)} ]] && exit 0; exit 113
elif [[ $1 == bootout ]]; then
  b=$(cat ${shellQuote(bootouts)} 2>/dev/null || echo 0); echo $((b + 1)) > ${shellQuote(bootouts)}
  if (( b < 1 )); then exit 37; fi
  rm -f ${shellQuote(loaded)}
elif [[ $1 == bootstrap ]]; then
  n=$(cat ${shellQuote(count)} 2>/dev/null || echo 0); echo $((n + 1)) > ${shellQuote(count)}
  if (( n < 2 )); then echo 'Bootstrap failed: 5 (37: Operation already in progress)' >&2; exit 37; fi
fi`,
    );
    const macUnit: Unit = { ...unit, os: "Darwin", launchctl };
    await restartService(macUnit, process.env, () => {});
    expect(Number(read(count).trim())).toBe(3);
    write(loaded, "1");
    await restartService(macUnit, process.env, () => {});
    expect(read(calls)).toContain("kickstart -k gui/17/com.yaat.test");
    write(count, "0");
    await register(macUnit, false, true);
    expect(Number(read(bootouts).trim())).toBe(2);
    expect(Number(read(count).trim())).toBe(3);

    process.env.YAAT_SERVICE_CMD_TIMEOUT_MS = "150";
    try {
      const slowCtl = executable(dir, "slow-ctl", "sleep 2");
      await expect(
        restartService({ ...unit, os: "Linux", systemctl: slowCtl }, process.env),
      ).rejects.toThrow(/ETIMEDOUT/);
    } finally {
      delete process.env.YAAT_SERVICE_CMD_TIMEOUT_MS;
    }
  });
});
