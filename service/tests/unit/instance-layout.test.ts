import { execFileSync, spawn } from "node:child_process";
import { createECDH } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import WebSocket from "ws";
import { waitForState } from "../e2e/pilot-assertions";
import { lifecycleWriter } from "../../src/session/lifecycle";
import { recordUsage } from "../../src/usage/ledger";
import { saveCachedCommands } from "../../src/workspace/state";
import { inventory, migrateArgs, read, seedFile } from "./helpers/migrate-instance";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { checkoutGitEnv } from "./helpers/checkout-git";
import { rpc, runNode } from "./helpers/deploy-sandbox";
import { watchClient } from "./helpers/seeded-server";
const windows = process.platform === "win32";
const preload = pathToFileURL(join(__dirname, "fixtures/foreground-preload.mjs")).href;
const serverArgs = ["--import", preload, "dist/server.js"];
const jsonFile = (file: string): unknown => JSON.parse(read(file));
const sidecars = (file: string) => [`${file}-wal`, `${file}-shm`];
let scratch: string;

beforeAll(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(join(windows ? tmpdir() : "/tmp", "yl-")));
  execFileSync(process.execPath, ["esbuild.mjs"], {
    cwd: resolve(__dirname, "../.."),
    env: { ...process.env, YAAT_BUILD_OUT_DIR: join(scratch, "dist") },
    timeout: 10_000,
  });
}, 15_000);

afterAll(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

function sandbox(name: string) {
  const home = join(scratch, `${name}-home`);
  const repo = join(scratch, name);
  for (const dir of [home, repo]) fs.mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    ...checkoutGitEnv(home),
    ...Object.fromEntries(
      "LOCALAPPDATA APPDATA TMPDIR TEMP TMP XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME"
        .split(" ")
        .map((key) => [key, home]),
    ),
    AGENT_TEAM_HOST: "127.0.0.1",
    AGENT_TEAM_PORT: "0",
    YAAT_PI_BIN: process.execPath,
    VITEST: "1",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env });
  git("init", "--quiet", "--template=");
  seedFile(join(repo, "tracked.txt"), "workspace content\n");
  git("add", "tracked.txt");
  fs.cpSync(join(scratch, "dist"), join(repo, "dist"), { recursive: true });
  return { home, repo, env };
}

function instanceDir(mode: string, repo: string, env: NodeJS.ProcessEnv) {
  return mode === "explicit" ? (env.AGENT_TEAM_BASE_DIR = `${repo} instance`) : join(repo, ".yaat");
}

function onlyEntry(dir: string) {
  const files = fs.readdirSync(dir);
  expect(files, dir).toHaveLength(1);
  return files[0];
}

function assertPrivateEntry(file: string, info: fs.Stats) {
  expect(info.isDirectory() || info.isFile() || info.isSocket(), file).toBe(true);
  if (!windows) {
    expect(info.uid, file).toBe(process.getuid?.());
    expect(info.mode & 0o777, file).toBe(info.isDirectory() ? 0o700 : 0o600);
  }
}

function privateTree(
  root: string,
  stat: (file: string) => fs.Stats = (file) => fs.lstatSync(file),
) {
  assertPrivateEntry(root, stat(root));
  for (const { parentPath, name } of fs.readdirSync(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    const file = join(parentPath, name);
    let info: fs.Stats;
    try {
      info = stat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    assertPrivateEntry(file, info);
  }
}

it.each(["foreground", "explicit"])(
  "confines compiled service writers and shuts down in %s mode",
  async (mode) => {
    const { home, repo, env } = sandbox(mode);
    const before = inventory(repo);
    const base = instanceDir(mode, repo, env);
    const at = (...parts: string[]) => join(base, ...parts);
    env.YAAT_TEST_INSTANCE = base;
    const installed = mode === "explicit" && !windows;
    if (installed)
      Object.assign(env, { AGENT_TEAM_INSTALLED_REPO: repo, YAAT_SERVICE_LABEL: "layout-gate" });
    fs.mkdirSync(base, { mode: 0o755 });
    const upstream = createServer((_request, response) => response.end("{}"));
    const upstreamPort = await listenOnLoopback(upstream);
    seedFile(
      at("config.toml"),
      `[pi]\noffline = true\n[pi.acp.proxy]\nupstream_url = "http://127.0.0.1:${upstreamPort}"\n[telemetry]\nenabled = true\n`,
    );
    const child = spawn(process.execPath, serverArgs, { cwd: repo, env });
    const done = once(child, "close");
    void done.catch(() => {});
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
    let ws: WebSocket | undefined;
    let successful = false;
    try {
      const listener = () => /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      const origin = (await waitForState("foreground http listener", listener, Boolean))!;
      const upload = await fetch(`${origin}/upload`, {
        method: "POST",
        headers: { "x-filename": "layout.png" },
        body: "offline bytes",
        signal: AbortSignal.timeout(3000),
      });
      expect(upload.status).toBe(200);
      const { url } = (await upload.json()) as { url: string };
      expect(read(at("state/uploads", basename(url)))).toBe("offline bytes");
      const post = (route: string, body: unknown) =>
        fetch(origin + route, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(3000),
        });
      expect(
        (
          await post("/api/telemetry", {
            tab_run_id: "a".repeat(32),
            events: [{ ts: Date.now(), layout: "wide", action: "chat.send", outcome: "trigger" }],
          })
        ).status,
      ).toBe(204);
      const debug = await post("/debug/snapshot", { offline: true });
      expect(debug.status).toBe(200);
      const snapshot = (await debug.json()) as { path: string };
      expect(read(at("logs/debug", basename(snapshot.path)))).toBe('{"offline":true}');

      ws = new WebSocket(origin.replace("http:", "ws:"));
      ws.on("error", (error) => {
        output += `WebSocket: ${error.message}\n`;
      });
      const { frames, send } = await watchClient(ws, async (ready, label) => {
        await waitForState(label, ready, Boolean);
      });
      const frame = async (
        type: string,
        condition: (frame: (typeof frames)[number]) => boolean = () => true,
      ) =>
        (await waitForState(
          type,
          () => frames.find((f) => f.type === type && condition(f)),
          Boolean,
        ))!;
      send({ type: "create_workspace", name: "Offline layout", path: repo });
      const created = await frame("workspace_created");
      const { id: workspaceId } = created.workspace as { id: string };
      send({
        type: "add_agent",
        workspaceId,
        name: "Offline Pi",
        avatar: "P",
        color: "#112233",
        model: "openai-codex/gpt-6.2-astra",
        effort: "high",
      });
      const { agent } = await frame("agent_added", (f) => f.workspaceId === workspaceId);
      const content = "offline layout turn";
      send({ type: "open_workspace", workspaceId });
      send({ type: "send_message", workspaceId, target: (agent as { id: string }).id, content });
      await frame("message_done", (f) => f.workspaceId === workspaceId && f.content === "xxxxx");
      await frame("agent_idle", (f) => f.workspaceId === workspaceId);
      const nativeLogs = at("logs/pi-sessions", workspaceId);
      const native = join(nativeLogs, onlyEntry(nativeLogs));
      expect(read(native)).toContain(content);
      if (!windows)
        await waitForState(
          "private Pi log",
          () => fs.statSync(native).mode & 0o777,
          (mode) => mode === 0o600,
        );
      expect(
        (await fetch(`${origin}/api/push/public-key`, { signal: AbortSignal.timeout(3000) }))
          .status,
      ).toBe(200);
      // Subscribe only after idle; the fixture never sends a notification.
      const endpoint = "https://93.184.215.14/offline";
      const keys = {
        p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
        auth: Buffer.alloc(16).toString("base64url"),
      };
      expect((await post("/api/push/subscribe", { endpoint, keys })).status).toBe(200);
      const subscriptions = at("state/push/subscriptions.json");
      expect(jsonFile(subscriptions)).toMatchObject([{ endpoint }]);
      expect((await post("/api/push/unsubscribe", { endpoint })).status).toBe(200);
      expect(jsonFile(subscriptions)).toEqual([]);
      const expected = [
        `cache/workspaces/${workspaceId}.json`,
        "cache/history.db",
        "cache/history-index.db",
        "cache/index.json",
        "state/telemetry.db",
        "state/push/vapid.json",
        "state/pi-home/settings.json",
        "state/usage.sqlite",
        "state/lifecycle.sqlite",
        `logs/workspaces/${workspaceId}/stream.jsonl`,
        "logs/ccpa-proxy-metrics.jsonl",
        `projects/${onlyEntry(at("projects"))}/project.json`,
      ];
      await waitForState(
        "compiled writer artifacts",
        () => expected.filter((file) => !fs.existsSync(at(file))),
        (missing) => missing.length === 0,
      );
      if (installed) {
        await waitForState("deploy socket", () => fs.existsSync(at("run/deploy.sock")), Boolean);
        const identity = { pid: child.pid, baseDir: base, releaseId: "legacy", sealed: false };
        expect(await rpc(base, { cmd: "status" })).toMatchObject(identity);
      }
      privateTree(base);
      if (windows && mode === "foreground") {
        const offline = fs.mkdtempSync(join(scratch, "offline-"));
        const probe = runNode(migrateArgs(join(offline, "instance"), offline));
        expect(probe.status, probe.stderr).toBe(1);
        expect(probe.stderr).toContain(`YAAT process ${child.pid} may be using this layout`);
        expect(fs.readdirSync(offline)).toEqual([]);
      }
      successful = true;
    } catch (cause) {
      throw new Error(`YAAT ${mode}: ${String(cause)}\n${output}`, { cause });
    } finally {
      ws?.terminate();
      upstream.closeAllConnections();
      await closeLoopback(upstream);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      const exit = await Promise.race([done, delay(3000, undefined, { ref: false })]);
      if (!exit) {
        child.kill("SIGKILL");
        await done;
        if (successful) throw new Error(`YAAT did not stop on SIGTERM:\n${output}`);
      } else if (successful && !windows) expect(exit, output).toEqual([0, null]);
    }
    expect(inventory(repo, mode === "foreground" ? "outside-instance" : "repo")).toEqual(before);
    expect(fs.readdirSync(home)).toEqual([]);
  },
  windows ? 35_000 : 25_000,
);

it.each([
  ["foreground", "missing"],
  ["foreground", "legacy"],
  ["explicit", "invalid"],
])("fails before %s writes for %s config", (mode, kind) => {
  const { home, repo, env } = sandbox(`${mode}-${kind}`);
  const base = instanceDir(mode, repo, env);
  if (kind === "invalid") seedFile(join(base, "config.toml"), "[broken\n");
  if (kind === "legacy") seedFile(join(repo, "config.toml"), "[telemetry]\nenabled = true\n");
  const instance = () => (fs.existsSync(base) ? inventory(base) : null);
  const before = [inventory(repo), instance()];
  const result = runNode(serverArgs, { cwd: repo, env });
  expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
  expect(result.stderr).toContain("config.toml");
  if (kind === "legacy") expect(result.stderr).toContain("migrate-layout --apply");
  expect(result.stdout).not.toContain("server listening");
  expect([inventory(repo), instance()]).toEqual(before);
  expect(fs.readdirSync(home)).toEqual([]);
});

it("keeps the command cache and both SQLite lock fallbacks in the instance", () => {
  const { repo } = sandbox("fallback");
  const before = inventory(repo);
  const base = join(repo, ".yaat");
  saveCachedCommands(base, [{ name: "fixture", description: "offline command", argumentHint: "" }]);
  const workspaceId = "fixture";
  const identity = { workspaceId, sessionId: "session", source: "pi" } as const;
  const step = { turnId: "turn", stepId: "step", kind: "user" } as const;
  const writeLifecycle = lifecycleWriter({ dataDir: base, workspaceId }, "pi", () => "session")!;
  const fact = {
    ...identity,
    unit: "inference",
    id: "first",
    timestamp: 1,
    model: null,
    input: 10,
    cacheRead: 0,
    cacheWrite: 0,
    output: 5,
    price: { kind: "unpriced", usd: null },
  } as const;
  writeLifecycle({ ...step, marker: "stepStart", at: 1 });
  recordUsage(base, fact);
  const state = join(base, "state");
  using usage = new DatabaseSync(join(state, "usage.sqlite"));
  using lifecycle = new DatabaseSync(join(state, "lifecycle.sqlite"));
  usage.exec("BEGIN IMMEDIATE");
  lifecycle.exec("BEGIN IMMEDIATE");
  recordUsage(base, { ...fact, id: "blocked" });
  writeLifecycle({ ...step, marker: "stepEnd", at: 2 });
  for (const [pending, fact] of [
    ["usage-pending", { id: "blocked" }],
    [`lifecycle-pending/${Buffer.from(workspaceId).toString("base64url")}`, { marker: "stepEnd" }],
  ] as const) {
    const dir = join(state, pending);
    expect(jsonFile(join(dir, onlyEntry(dir)))).toMatchObject(fact);
  }
  expect(jsonFile(join(base, "cache/commands.json"))).toMatchObject({
    commands: [{ name: "fixture" }],
  });
  for (const file of ["usage.sqlite", "lifecycle.sqlite"].flatMap(sidecars))
    expect(fs.lstatSync(join(state, file)).isFile()).toBe(true);
  privateTree(base);
  expect(inventory(repo, "outside-instance")).toEqual(before);
});

it("tolerates transient ENOENT entries in privateTree without masking bad modes or missing root", () => {
  const dir = fs.mkdtempSync(join(scratch, "private-tree-"));
  fs.chmodSync(dir, 0o700);
  const cache = join(dir, "cache");
  fs.mkdirSync(cache, { mode: 0o700 });
  const db = join(cache, "history-index.db");
  const journal = join(cache, "history-index.db-journal");
  fs.writeFileSync(db, "", { mode: 0o600 });
  fs.writeFileSync(journal, "", { mode: 0o600 });

  let vanished = false;
  privateTree(dir, (file) => {
    if (!vanished && basename(file) === "history-index.db-journal") {
      vanished = true;
      fs.unlinkSync(file);
    }
    return fs.lstatSync(file);
  });
  expect(vanished).toBe(true);
  expect(() => privateTree(join(dir, "missing"))).toThrow(/ENOENT/);
  if (!windows) {
    fs.chmodSync(db, 0o644);
    expect(() => privateTree(dir)).toThrow();
  }
});
