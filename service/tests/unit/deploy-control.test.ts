import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  DeployControl,
  type Blockers,
  type BlockingWorkspace,
} from "../../src/server/deploy-control";
import { retireOnEof } from "../../src/session/retire";
import { spawn } from "node:child_process";

import { testDirectory } from "./helpers/temp-directory";
import { rpc } from "./helpers/deploy-sandbox";
import { modeOf } from "./helpers/fs-test";

afterEach(() => vi.useRealTimers());

let baseDir: string;
beforeEach(() => {
  baseDir = testDirectory("yaat-dc-");
});

function setup(
  retire = (_signal: AbortSignal) => Promise.resolve(),
  leaseMs = 20_000,
  blockingWorkspaces: BlockingWorkspace[] = [],
) {
  const blockers: Blockers = { workspaces: 0 };
  const resumed = vi.fn();
  const control = new DeployControl(
    { baseDir, port: 19738, label: "test", releaseId: "gen-one", installedRepoDir: baseDir },
    () => blockers,
    retire,
    resumed,
    leaseMs,
    () => blockingWorkspaces,
  );
  onTestFinished(() => control.close());
  const seal = { ...control.status(), cmd: "seal", deployId: "job" };
  return { blockers, blockingWorkspaces, resumed, control, seal };
}

it.skipIf(process.platform === "win32")(
  "seals only the right target and owner over a private socket",
  async () => {
    const { control, seal, blockers } = setup();
    const run = join(baseDir, "run");
    const call = (command: unknown) => rpc(baseDir, command);
    await control.listen();
    expect([modeOf(run), modeOf(join(run, "deploy.sock"))]).toEqual([0o700, 0o600]);
    expect(await call({ cmd: "status" })).toMatchObject({ pid: process.pid, bootId: seal.bootId });
    for (const key of "bootId releaseId installedRepoDir label port baseDir pid".split(" "))
      await expect(call({ ...seal, [key]: "wrong" })).rejects.toThrow("Target identity mismatch");
    blockers.workspaces = 1;
    expect(await call(seal)).toMatchObject({ sealed: false, blockers: { workspaces: 1 } });
    blockers.workspaces = 0;
    expect(await call(seal)).toMatchObject({ sealed: true, deployId: "job", commitReady: true });
    const unseal = { ...seal, cmd: "unseal" };
    await expect(call({ ...unseal, deployId: "another" })).rejects.toThrow("Seal owner mismatch");
    expect(await call(unseal)).toMatchObject({ sealed: false });
    chmodSync(run, 0o755);
    await expect(setup().control.listen()).rejects.toThrow("already listening");
    expect(modeOf(run)).toBe(0o700);
    expect(await call({ cmd: "status" })).toMatchObject({ bootId: seal.bootId });
  },
);

it("revokes the lease even if unsolicited work ends before retirement returns", async () => {
  const { control, seal, resumed } = setup(
    (signal) =>
      new Promise<void>((resolve) => {
        expect(signal.aborted).toBe(false);
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  );
  const attempt = control.request(seal);
  expect(control.status()).toMatchObject({ sealed: true, commitReady: false });
  control.observe(true);
  expect(await attempt).toMatchObject({ sealed: false, commitReady: false });
  expect(resumed).toHaveBeenCalledOnce();
});

it("expires a seal lease and resumes queued work", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { control, seal, resumed } = setup(undefined, 100);
  await control.request(seal);
  await vi.advanceTimersByTimeAsync(101);
  expect(control.sealed).toBe(false);
  expect(resumed).toHaveBeenCalledOnce();
});

it("retires without signalling a child, and drains its final frames before returning", async () => {
  const child = spawn(
    process.execPath,
    ["-e", `process.stdin.resume(); process.stdin.on('end', () => console.log('settled'))`],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  let frames = "";
  child.stdout.on("data", (data: Buffer) => {
    frames += data.toString();
  });
  await retireOnEof(child, child.stdin);
  expect(child.signalCode).toBe(null);
  expect(frames.trim()).toBe("settled");
});

it("includes blockingWorkspaces in status only when non-empty", () => {
  const { control, blockingWorkspaces } = setup();
  expect(control.status().blockingWorkspaces).toBeUndefined();
  blockingWorkspaces.push({ id: "ws-1", title: "Deploy Lead", reason: "active_turn" });
  expect(control.status().blockingWorkspaces).toEqual([
    { id: "ws-1", title: "Deploy Lead", reason: "active_turn" },
  ]);
});
