// @module-tag mixed-tier
// The real Server in-process over a seeded data dir, with in-memory sessions.
import { deferred } from "./helpers/async";
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import * as fs from "fs";
import {
  connectClient,
  savedAgent as agent,
  serverDirectories,
  watchClient,
} from "./helpers/seeded-server";
import * as ccpaProxy from "../../src/acp-proxy/proxy";
import { AcpQuotaSource } from "../../src/server/acp-quota-source";
import { DeployControl } from "../../src/server/deploy-control";
import * as path from "path";
import WebSocket from "ws";
import { Workspace } from "../../src/workspace/workspace";
import type { Message, WorkspaceState, AgentState } from "../../src/workspace/types";
import type { Project } from "../../src/project/store";
import type { Objective } from "../../src/project/objectives";
import { workspaceRegistry } from "./helpers/workspace-fixture";
import { workerBoardToolNames } from "./helpers/project-scenarios";

import { yaatLayout } from "../../src/storage/layout";
import type { ScheduledMessage } from "../../../shared/schedule";
import { PushStore } from "../../src/push/store";
import { Server } from "../../src/server/server";
import { SETTLE_MS, START_SPACING_MS } from "../../src/project/manager";
import { standaloneToolset } from "../../src/project/tools";
import {
  closeHistory,
  historyOf,
  readWorkspaceMetadata,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import type { SessionConfig } from "../../src/session/types";
import * as codex from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import { PiSession } from "../../src/session/pi";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { PiRpcPlayer } from "../snap/pi-rpc-player";
import { NATIVE_CODEX, type QuotaState } from "../../src/quota/schema";
import { ACP, ACP_PREPARE_STEP } from "../../src/acp-provider/constants";
import { agyStubEnv, installAgyStub } from "../agy-stub";
import { RecordingSession, FakeSession } from "./fakes";
import { historyMessage, userMessage } from "./helpers/history";
import {
  frameOfType,
  initialFrame,
  initialWorkspace,
  newMessageFrames,
  workspaceFrame,
  type Frame,
} from "./helpers/workspace-test-frames";

let launches: FakeSession[] = [];
let sessionsByAgent = new Map<string, FakeSession>();
const ENV_KEYS = [
  "https_proxy",
  "HTTPS_PROXY",
  "http_proxy",
  "HTTP_PROXY",
  "YAAT_ACP_PERMISSIONS",
  "YAAT_ACP_RUNTIME_UPDATES",
];
let savedEnv: Record<string, string | undefined>;
const seededDirs = new Set<string>();
const stopClients = new Set<() => Promise<void>>();

function authenticatedCodex(accountType: "apiKey" | "chatgpt") {
  return {
    cliAvailable: true,
    authenticated: true,
    status: "authenticated" as const,
    accountType,
    checkedAt: Date.now(),
  };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  launches = [];
  sessionsByAgent = new Map();
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue(authenticatedCodex("apiKey"));
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
  vi.spyOn(FakeSession.prototype, "send").mockImplementation(function (this: FakeSession, input) {
    if (!this.sent.length) launches.push(this);
    return RecordingSession.prototype.send.call(this, input);
  });
  const register = (id: string, config: SessionConfig) => {
    const session = new FakeSession(config);
    session.abort = () => {
      session.isRunning = false;
    };
    session.on("event", (e: { kind: string }) => {
      if (e.kind === "result") session.isRunning = false;
    });
    sessionsByAgent.set(id, session);
    return session;
  };
  vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
  vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
    register(id, state.config),
  );
});

afterEach(async () => {
  // Close servers before restoring clocks and backend doubles.
  try {
    for (const stop of stopClients) await stop();
  } finally {
    stopClients.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const base of seededDirs) {
      closeHistory(base);
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    }
    seededDirs.clear();
  }
});

function capturePushes() {
  return vi
    .spyOn(PushStore.prototype, "broadcast")
    .mockResolvedValue({ accepted: 0, expired: 0, failed: 0, errors: {} });
}

function holdFirstSend(leadSession: FakeSession): () => void {
  const origSend = leadSession.send.bind(leadSession);
  const gate = deferred();
  vi.spyOn(leadSession, "send").mockImplementationOnce(async (input) => {
    await gate.promise;
    await origSend(input);
  });
  return gate.resolve;
}

const useRecoveryClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

const realSetTimeout = globalThis.setTimeout;
const realNow = Date.now;

const until = async (cond: () => boolean, what: string) => {
  const deadline = realNow() + 5000;
  while (!cond() && realNow() < deadline) {
    await new Promise<void>((r) => realSetTimeout(r, 2));
  }
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

const framesOfType = (frames: Frame[], type: string) => frames.filter(frameOfType(type));
const hasFrame = (frames: Frame[], type: string, matches: (frame: Frame) => boolean = () => true) =>
  frames.some((frame) => frame.type === type && matches(frame));
const matchesRequest = (requestId: string) => (frame: Frame) => frame.requestId === requestId;
const newMessage = (frames: Frame[], content: string, status?: Message["status"]) =>
  newMessageFrames(frames).some(
    (message) =>
      message?.content === content && (status === undefined || message.status === status),
  );

async function reconnectSnapshot(port: number, workspaceId: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
  try {
    return initialWorkspace((await watchClient(socket, until)).frames, workspaceId);
  } finally {
    socket.close();
  }
}

function waitForLaunch(count: number, what: string) {
  return until(() => launches.length === count, what);
}

function workspaceUpdates(frames: Frame[], workspaceId: string) {
  return frames
    .filter((f) => f.type === "workspace_updated")
    .map((f) => f.workspace as { id: string; awaitsUser?: boolean; schedules?: ScheduledMessage[] })
    .filter((w) => w.id === workspaceId);
}

const ledger = (base: string): ScheduledMessage[] =>
  (
    JSON.parse(fs.readFileSync(yaatLayout(base).schedulesFile, "utf8")) as {
      entries: ScheduledMessage[];
    }
  ).entries;

const HISTORY = [
  userMessage("h1", "old prompt", 1000),
  historyMessage("h2", "old reply", 1001, { agentId: "a-w" }),
];

// A project "demo" with its lead, one archived worker with history, one live
// worker, and a workspace still linked to a project that no longer exists.
function seed(opts: { leadArchived?: boolean; piWorkers?: boolean } = {}) {
  const { base, root, web } = serverDirectories("agent-team-server-projects-", (dir) =>
    seededDirs.add(dir),
  );

  const pdir = path.join(base, "projects", "proj-1");
  fs.mkdirSync(path.join(pdir, "notes"), { recursive: true });
  const project: Omit<Project, "schemaVersion" | "status" | "lead"> = {
    id: "proj-1",
    name: "demo",
    root,
    leadWorkspaceId: "ws-lead",
    createdAt: 1,
  };
  fs.writeFileSync(path.join(pdir, "project.json"), JSON.stringify(project));
  fs.mkdirSync(path.join(pdir, "objectives", "core"), { recursive: true });
  fs.writeFileSync(
    path.join(pdir, "objectives", "core", "o.toml"),
    'title = "o"\ngoal = "g"\nsessions = ["ws-w", "ws-live"]\n',
  );

  const now = Date.now();
  const cache = path.join(base, "cache");
  fs.mkdirSync(path.join(cache, "workspaces"), { recursive: true });
  const savedWorkspace = (
    id: string,
    name: string,
    savedAgent: AgentState,
    overrides: Partial<
      Pick<WorkspaceState, "createdAt" | "archivedAt" | "messages" | "projectLink">
    > = {},
  ): WorkspaceState => ({
    id,
    name,
    agents: [savedAgent],
    project: "repo",
    hostId: "local",
    cwd: root,
    createdAt: now,
    messages: [],
    projectLink: { projectId: project.id, role: "worker" },
    ...overrides,
  });
  const states = [
    savedWorkspace("ws-lead", "demo · lead", agent("a-lead", "Lead", root), {
      createdAt: 1,
      archivedAt: opts.leadArchived ? 5 : null,
      projectLink: { projectId: project.id, role: "lead" },
    }),
    savedWorkspace("ws-w", "worker", agent("a-w", "Worker", root), {
      createdAt: 1,
      archivedAt: 5,
      messages: HISTORY,
    }),
    savedWorkspace("ws-live", "live", agent("a-live", "Live", root)),
    savedWorkspace("ws-orphan", "orphan", agent("a-o", "O", root), {
      projectLink: { projectId: "proj-gone", role: "worker" },
    }),
  ];
  for (const s of states) {
    if (opts.piWorkers && (s.id === "ws-w" || s.id === "ws-live")) {
      s.archivedAt = null;
      s.lastActivityAt = now;
      for (const a of s.agents) {
        a.model = "mock/test";
        Object.assign(a.session.config, {
          backend: "pi",
          model: a.model,
          piBridgeExtensionPath: "fixture",
        });
      }
    }
    saveWorkspace(base, s);
  }
  saveIndex(
    base,
    states.map((s) => s.id),
  );
  closeHistory(base);
  const config = path.join(base, "config.toml");
  return {
    base,
    root,
    web,
    writeConfig: (source: string) => fs.writeFileSync(config, source),
    start: (deploy = false) => start(base, web, deploy),
  };
}

async function start(base: string, web: string, deploy = false) {
  // Socket ownership is covered by deploy-control.test on POSIX. Here exercise the real seal state machine.
  if (deploy) vi.spyOn(DeployControl.prototype, "listen").mockResolvedValue();
  const server = new Server(
    0,
    base,
    web,
    deploy
      ? { baseDir: base, port: 0, label: "test", releaseId: "gen-test", installedRepoDir: base }
      : undefined,
  );
  let ws: WebSocket | undefined;
  const stop = () => {
    stopClients.delete(stop);
    ws?.close();
    return server.close();
  };
  stopClients.add(stop);
  const port = await server.listening;
  await server.controlReady;
  const client = (ws = new WebSocket(`ws://127.0.0.1:${port}/`));
  const { frames, send } = await watchClient(client, until);
  const init = initialFrame(frames);
  const prompt = (
    workspaceId: string,
    content: string,
    extra: { requestId?: string; images?: unknown[] } = {},
  ) => send({ type: "send_message", workspaceId, content, ...extra });
  const waitForFrame = (
    type: string,
    what: string,
    matches: (frame: Frame) => boolean = () => true,
  ) => until(() => hasFrame(frames, type, matches), what);
  const rpc = (message: Record<string, unknown>) => server["deploy"]!.request(message);
  return { server, port, frames, init, send, stop, prompt, waitForFrame, rpc };
}

async function startSeeded(options?: Parameters<typeof seed>[0], deploy = false) {
  const dirs = seed(options);
  return { ...dirs, ...(await dirs.start(deploy)) };
}

// A workspace as saved: what it is, and its history.
const readState = (base: string, id: string): WorkspaceState => {
  const meta = [...readWorkspaceMetadata(base)].find((workspace) => workspace.id === id)!;
  const messages = historyOf(base).load(id);
  closeHistory(base);
  return { ...meta, messages };
};

describe("server project boundaries", () => {
  it("creates a project leaf but not a session leaf", { tags: ["fast"] }, async () => {
    const { base, frames, send, waitForFrame } = await startSeeded();
    const root = path.join(base, "new-project");
    send({ type: "create_workspace", path: root });
    await waitForFrame("error", "missing session directory");
    expect(frames.find(frameOfType("error"))?.message).toBe(`Not a directory: ${root}`);
    expect(fs.existsSync(root)).toBe(false);

    send({ type: "create_project", root, name: "New project" });
    await until(
      () => hasFrame(frames, "project_updated") || framesOfType(frames, "error").length > 1,
      "project creation outcome",
    );
    expect(frames.find(frameOfType("project_updated"))?.project).toMatchObject({
      root,
      name: "New project",
    });
    expect(fs.statSync(root).isDirectory()).toBe(true);
  });

  it("keeps cwd strict and rolls back on model failure", { tags: ["fast"] }, async () => {
    const { base, frames, send, waitForFrame } = await startSeeded();
    const root = path.join(base, "new-project");
    const cwd = path.join(base, "missing-cwd");
    send({ type: "create_project", root, cwd });
    await waitForFrame("error", "invalid cwd");
    expect(frames.find(frameOfType("error"))?.message).toBe(`Not a directory: ${cwd}`);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(cwd)).toBe(false);

    send({ type: "create_project", root, model: "unavailable-model" });
    const isModelError = (f: Frame) =>
      (f.issue as { code?: string } | undefined)?.code === "invalid_explicit_model";
    await waitForFrame("error", "invalid model", isModelError);
    expect(fs.existsSync(root)).toBe(false);
  });

  it("treats the lead's own turn as busy, then gates sends and resumes after unseal", async () => {
    const { prompt, rpc, waitForFrame } = await startSeeded(undefined, true);
    prompt("ws-lead", "schedule deploy", { requestId: "one" });
    await waitForFrame("send_receipt", "admitted lead send", matchesRequest("one"));
    expect(launches).toHaveLength(1);
    const status = await rpc({ cmd: "status" });
    expect(status.blockers).toMatchObject({ workspaces: 1 });
    const seal = { ...status, cmd: "seal", deployId: "job" };
    expect(await rpc(seal)).toMatchObject({ sealed: false });
    launches[0].emit("event", { kind: "result", content: "" });
    await vi.waitFor(async () =>
      expect((await rpc({ cmd: "status" })).blockers).toMatchObject({ workspaces: 0 }),
    );
    expect(await rpc(seal)).toMatchObject({ sealed: true, commitReady: true });
    prompt("ws-lead", "keep this draft", { requestId: "two" });
    await waitForFrame(
      "error",
      "retryable seal rejection",
      (f) => f.requestId === "two" && f.retryable === true,
    );
    expect(launches[0].sent).toEqual(["schedule deploy"]);
    await rpc({ ...seal, cmd: "unseal" });
    prompt("ws-lead", "keep this draft", { requestId: "three" });
    await waitForFrame("send_receipt", "admitted retry", matchesRequest("three"));
    expect(launches[0].sent).toEqual(["schedule deploy", "keep this draft"]);
  });

  it(
    "seals without scheduling project timers when retiring started and unstarted Pi workers",
    { tags: ["fast"] },
    async () => {
      vi.spyOn(LocalHost.prototype, "restoreSession").mockRestore();
      vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
      useRecoveryClock();
      const dirs = seed({ piWorkers: true });
      const player = new PiRpcPlayer(dirs.base, "mock/test", 100);
      onTestFinished(() => player.close());
      const exited = vi.fn();
      const spawn = vi.spyOn(PiRpcClient, "spawn").mockImplementation((options) => {
        const rpc = player.connect(options!);
        rpc["transport"].child!.once("close", exited);
        return rpc;
      });

      const { server, rpc } = await dirs.start(true);
      expect(server["projects"].get("proj-1")?.status).toBe("active");
      const started = server["registry"].root("ws-live")?.resolveAgent()?.session;
      const unstarted = server["registry"].root("ws-w")?.resolveAgent()?.session;
      expect(started).toBeInstanceOf(PiSession);
      expect(unstarted).toBeInstanceOf(PiSession);
      await (started as PiSession).ensureStarted();
      // Give setup its full settle window before measuring timers caused by the seal.
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(unstarted?.getState().sessionId).toBeNull();
      expect(spawn).toHaveBeenCalledOnce();

      const status = await rpc({ cmd: "status" });
      expect(
        Object.fromEntries(Object.entries(status.blockers).filter(([, count]) => count)),
      ).toEqual({});
      expect(await rpc({ ...status, cmd: "seal", deployId: "job" })).toMatchObject({
        sealed: true,
        commitReady: true,
        blockers: { projectTimers: 0 },
      });
      expect(exited).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledOnce();
    },
  );

  it.each(["read", "unread"] as const)(
    "dispatches a due schedule after a later promoted input is %s and the FIFO drains",
    { tags: ["fast"] },
    async (receipt) => {
      useRecoveryClock();
      const { server, base, port, frames, send, prompt, waitForFrame } = await startSeeded();
      const workspaceId = "ws-live";
      const w = server["registry"].root(workspaceId)!;
      const session = Object.assign(sessionsByAgent.get("a-live")!, {
        steerTurnId: "native-turn",
        steer: vi.fn(() => Promise.resolve(true)),
      });
      send({
        type: "schedule_create",
        workspaceId,
        text: "follow up",
        runAt: Date.now() + 1000,
        requestId: "schedule",
      });
      await waitForFrame("schedule_created", "schedule admitted", matchesRequest("schedule"));
      expect(w.deployBusy).toBe(false);
      prompt(workspaceId, "foreground");
      prompt(workspaceId, "next");
      prompt(workspaceId, "later");
      await until(
        () => w.messages.filter((m) => m.status === "queued").length === 2,
        "normal queue admission",
      );
      await vi.advanceTimersByTimeAsync(1000);
      const snapshot = server["schedules"].list(workspaceId);
      expect(snapshot).toMatchObject([{ status: "due_waiting" }]);
      expect(w.messages.filter((m) => m.triggerId)).toEqual([]);
      await until(
        () =>
          workspaceUpdates(frames, workspaceId).at(-1)?.schedules?.[0]?.status === "due_waiting",
        "live due projection",
      );
      expect((await reconnectSnapshot(port, workspaceId)).schedules).toEqual(snapshot);
      expect(workspaceUpdates(frames, workspaceId).at(-1)).toMatchObject({ schedules: snapshot });
      expect(session.steer).not.toHaveBeenCalled();
      const later = w.messages.find((m) => m.content === "later")!;
      send({
        type: "steer_queued",
        workspaceId,
        messageId: later.id,
        expectedTurnId: session.steerTurnId,
        requestId: "promote",
      });
      await waitForFrame(
        "steer_queued_result",
        "later input promoted",
        (f) => f.requestId === "promote" && f.ok === true,
      );
      expect(session.steer).toHaveBeenCalledWith("later", later.id, "user", session.steerTurnId);
      if (receipt === "unread") session.emit("unread", [later.id]);
      else session.emit("steered", later.id);
      const foreground =
        receipt === "unread" ? ["foreground", "next", "later"] : ["foreground", "next"];
      for (let i = 0; i < foreground.length; i++) {
        expect(session.sent).toEqual(foreground.slice(0, i + 1));
        expect(w.messages.some((m) => m.triggerId)).toBe(false);
        session.emit("event", { kind: "result", content: "done" });
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(session.sent).toEqual([...foreground, "[Scheduled follow-up]\nfollow up"]);
      expect(w.promoteQueuedToCurrentTurn(snapshot[0].triggerId, session.steerTurnId)).toBe(false);
      expect(session.steer).toHaveBeenCalledOnce();
      const rows = w.messages.filter((m) => m.triggerId);
      expect(rows).toMatchObject([
        { id: snapshot[0].triggerId, triggerId: snapshot[0].triggerId, status: "done" },
      ]);
      expect(w.deployBusy).toBe(true);
      expect(ledger(base)[0].status).toBe("dispatched");
      expect(ledger(base)[0].dispatchedAt).toBeTypeOf("number");
      expect(ledger(base)[0]).not.toHaveProperty("turnCompletedAt");
      session.emit("event", { kind: "result", content: "done" });
      await vi.advanceTimersByTimeAsync(5);
      expect(w.deployBusy).toBe(false);
      expect(server["schedules"].list(workspaceId)).toEqual([]);
      expect(session.sent).toHaveLength(foreground.length + 1);
      expect(ledger(base)[0].turnCompletedAt).toBeGreaterThanOrEqual(ledger(base)[0].dispatchedAt!);
    },
  );

  it(
    "keeps a claimed scheduled chat row unique across a restart without a receipt",
    { tags: ["fast"] },
    async () => {
      useRecoveryClock();
      const { start } = seed();
      const workspaceId = "ws-live";
      const first = await start();
      vi.spyOn(sessionsByAgent.get("a-live")!, "send").mockReturnValueOnce(new Promise(() => {}));
      first.send({ type: "schedule_create", workspaceId, runAt: Date.now() + 1000, text: "once" });
      await first.waitForFrame("schedule_created", "admission");
      await vi.advanceTimersByTimeAsync(1000);
      const row = first.server["registry"].root(workspaceId)!.messages.find((m) => m.triggerId)!;
      expect(row.status).toBe("starting");
      await first.stop();
      const second = await start();
      const w = second.server["registry"].root(workspaceId)!;
      w.dequeueNext("a-live");
      expect(w.messages.filter((m) => m.triggerId)).toMatchObject([
        { id: row.id, status: "outcome_unknown" },
      ]);
      expect(sessionsByAgent.get("a-live")!.sent).toEqual([]);
      expect(initialWorkspace(second.frames, workspaceId).schedules).toEqual([]);
    },
  );

  it("keeps due waits outside deployment, restores them as missed and never re-arms archived schedules", async () => {
    useRecoveryClock();
    const { start, writeConfig, base } = seed();
    writeConfig("[workspace]\nagent_schedule = true\n");
    const first = await start(true);
    const workspaceId = "ws-live";
    const runAt = Date.now() + 2000;
    const agent = sessionsByAgent.get("a-live")!;
    await agent
      .projectTool("schedule_message")
      .handler({ action: "create", text: "agent follow-up", runAt });
    first.send({ type: "schedule_create", workspaceId, text: "another", runAt });
    await first.waitForFrame("schedule_created", "both schedules persisted");
    const status = await first.rpc({ cmd: "status" });
    expect(await first.rpc({ ...status, cmd: "seal", deployId: "job" })).toMatchObject({
      sealed: true,
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(ledger(base).map((s) => [s.createdBy, s.status])).toEqual([
      ["agent", "due_waiting"],
      ["user", "due_waiting"],
    ]);
    expect(first.server["registry"].root(workspaceId)!.deployBusy).toBe(false);
    await first.stop();
    const second = await start();
    const items = initialWorkspace(second.frames, workspaceId).schedules!;
    expect(items.map((s) => s.status)).toEqual(["missed", "missed"]);
    expect(launches).toHaveLength(0);
    second.send({ type: "schedule_dismiss", workspaceId, id: items[1].id });
    second.send({ type: "schedule_send_now", workspaceId, id: items[0].id });
    await waitForLaunch(1, "explicit missed delivery");
    expect(launches[0].sent).toEqual(["[Scheduled follow-up]\nagent follow-up"]);
    launches[0].emit("event", { kind: "result", content: "done" });
    second.send({
      type: "schedule_create",
      workspaceId,
      text: "never reroute",
      runAt: Date.now() + 5000,
    });
    await second.waitForFrame("schedule_created", "future item");
    second.send({ type: "archive_workspace", workspaceId });
    await second.waitForFrame("workspace_archived", "target archived");
    second.send({ type: "unarchive_workspace", workspaceId });
    await second.waitForFrame("workspace_unarchived", "target restored");
    await vi.advanceTimersByTimeAsync(5000);
    expect(ledger(base).at(-1)?.status).toBe("cancelled");
    expect(launches[0].sent).toHaveLength(1);
  });

  it("admits sends in order after a slow image and before cold dispatch completes", async () => {
    const { server, frames, rpc, prompt } = await startSeeded(undefined, true);
    const releaseColdStart = holdFirstSend(sessionsByAgent.get("a-lead")!);
    const download = deferred();
    const imageHost = server as unknown as {
      fetchRemoteImages: (images: Array<{ path: string }>) => Promise<void>;
    };
    const fetchImages = vi
      .spyOn(imageHost, "fetchRemoteImages")
      .mockImplementation(async (images) => {
        await download.promise;
        for (const { path } of images) fs.writeFileSync(path, "img");
      });
    prompt("ws-lead", "cold start msg", {
      requestId: "cold-1",
      images: [{ name: "delayed.png", url: "/uploads/delayed.png" }],
    });
    prompt("ws-lead", "queued while cold", { requestId: "cold-2" });
    await until(() => fetchImages.mock.calls.length === 1, "slow image request started");
    expect(framesOfType(frames, "send_receipt")).toEqual([]);
    download.resolve();
    await until(() => framesOfType(frames, "send_receipt").length === 2, "both admissions");
    expect(framesOfType(frames, "send_receipt").map((f) => f.requestId)).toEqual([
      "cold-1",
      "cold-2",
    ]);
    expect(launches).toHaveLength(0);
    const status = await rpc({ cmd: "status" });
    expect(status.blockers).toMatchObject({ workspaces: 1 });
    expect((status.blockers as { requests: number }).requests).toBeGreaterThanOrEqual(1);

    await until(() => newMessage(frames, "queued while cold", "queued"), "follow-up is queued");

    releaseColdStart();
    await waitForLaunch(1, "cold start completed");
    expect(launches[0].sent).toHaveLength(1);
    expect(launches[0].sent[0]).toMatch(/delayed\.png\]\n\ncold start msg$/);
    launches[0].emit("event", { kind: "result", content: "" });
    await until(
      () => launches[0].sent.includes("queued while cold"),
      "queued follow-up dispatched after cold start turn",
    );
    launches[0].emit("event", { kind: "result", content: "" });
  });

  it("dispatches on the new backend with worker tools and persists the switch", async () => {
    const { base, root, start, writeConfig } = seed();
    writeConfig("[pi]\n");
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      { id: "demo/model", provider: "demo", modelId: "model", effortLevels: ["low"] },
    ]);
    const state = readState(base, "ws-live");
    state.agents[0].session.config.effort = "low";
    saveWorkspace(base, state);
    closeHistory(base);
    const { server, frames, prompt, waitForFrame } = await start();
    await until(
      () => frames.some((f) => JSON.stringify(f.models ?? f.config ?? null).includes("demo/model")),
      "Pi catalog",
    );
    prompt("ws-live", "/model demo/model");
    await waitForFrame(
      "agent_updated",
      "replacement",
      (f) => f.workspaceId === "ws-live" && (f.agent as AgentState).model === "demo/model",
    );
    prompt("ws-live", "first prompt");
    await waitForLaunch(1, "first dispatch");
    expect(launches[0].getState().config).toMatchObject({
      cwd: root,
      model: "demo/model",
      effort: "low",
    });
    expect(launches[0].sent).toEqual(["first prompt"]);
    expect(launches[0].panelTools?.tools.map((tool) => tool.name)).toContain("finish_task");
    launches[0].emit("event", { kind: "text_delta", content: "done" });
    launches[0].emit("event", { kind: "result", content: "" });
    await server.close();
    const saved = readState(base, "ws-live");
    expect(saved.projectLink).toMatchObject({ projectId: "proj-1", role: "worker" });
    expect(saved.agents[0]).toMatchObject({
      id: "a-live",
      model: "demo/model",
      session: { config: { backend: "pi", effort: "low", cwd: root } },
    });
    const restarted = await start();
    expect(initialWorkspace(restarted.frames, "ws-live").agents[0]).toMatchObject({
      id: "a-live",
      model: "demo/model",
      effort: "low",
      canSwitchBackend: false,
    });
  });

  const onePreset = '[[agent_presets]]\nname="One"\ncolor="blue"\navatar="1"';
  const firstDispatchHint = `${onePreset}\nwhen_to_use="First dispatch hint"`;

  it("sends identities on init and refreshes preset names and hints in lead tools on config reload", async () => {
    const projectStatus = () =>
      sessionsByAgent.get("a-lead")!.projectTool("project_status").handler({});
    const { writeConfig, start } = seed();
    const source = `[user]\nname="Ada"\n${firstDispatchHint}`;
    writeConfig(source);
    const { frames } = await start();
    expect(initialFrame(frames).config).toMatchObject({
      user: { name: "Ada" },
      presets: [{ name: "One" }],
    });
    expect(await projectStatus()).toContain('Presets: "One".');
    expect(await projectStatus()).toContain('Dispatch hints: "One": First dispatch hint.');
    writeConfig(
      `${source
        .replace("Ada", "Other")
        .replace("One", "Two")
        .replace(
          "First dispatch hint",
          "Second dispatch hint",
        )}\n[projects]\nquota_details_in_context=true\n`,
    );
    await vi.waitFor(
      () =>
        expect(frames.find((f) => f.type === "identities_update")).toMatchObject({
          user: { name: "Other" },
          presets: [{ name: "Two" }],
        }),
      { timeout: 3500 },
    );
    expect(await projectStatus()).toContain('Presets: "Two".');
    expect(await projectStatus()).toContain('Dispatch hints: "Two": Second dispatch hint.');
    expect(await projectStatus()).not.toContain('"One"');
    expect(await projectStatus()).not.toContain("First dispatch hint");
    expect(sessionsByAgent.get("a-lead")!.panelTools?.instructions).toContain(
      "Route quietly among equally capable pools by quota",
    );
    writeConfig(`[user]\nname="Other"\n${onePreset.replace("One", "Two")}`);
    await vi.waitFor(async () => expect(await projectStatus()).not.toContain("Dispatch hints:"), {
      timeout: 3500,
    });
    expect(sessionsByAgent.get("a-lead")!.panelTools?.instructions).toContain(
      "Mention quota only if a confirmed exhausted pool blocks the choice",
    );
  });

  it("reloads Pi session settings without changing startup ACP policy or proxy", async () => {
    const { base, start, writeConfig } = seed({ piWorkers: true });
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
    writeConfig(
      '[pi]\noffline = true\nexclude_packages = ["private-extension"]\n[pi.acp]\npermissions = "auto_edit"\nruntime_updates = "notify"\n[pi.acp.proxy]\nenabled = false\n',
    );
    vi.spyOn(LocalHost.prototype, "restoreSession").mockRestore();
    const { server } = await start();
    const pi = server["registry"].root("ws-live")!.resolveAgent()!.session;
    expect(pi.getState().config).toMatchObject({
      piOffline: true,
      piExcludePackages: ["private-extension"],
    });
    const startupPolicy = { YAAT_ACP_PERMISSIONS: "auto_edit", YAAT_ACP_RUNTIME_UPDATES: "notify" };
    expect(process.env).toMatchObject(startupPolicy);
    expect(server["ccpaProxy"]).toBeUndefined();
    writeConfig(
      '[pi.acp]\npermissions = "default"\nruntime_updates = "automatic"\n[pi.acp.proxy]\nenabled = true\n',
    );
    const updated = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(base, "config.toml"), updated, updated);
    await vi.waitFor(
      () =>
        expect(pi.getState().config).toMatchObject({
          piOffline: undefined,
          piExcludePackages: undefined,
        }),
      { timeout: 3500 },
    );
    expect(process.env).toMatchObject(startupPolicy);
    expect(server["ccpaProxy"]).toBeUndefined();
  });

  it("installs and refreshes standalone instructions on restore, detach, add and replace", async () => {
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      { id: "demo/model", provider: "demo", modelId: "model" },
    ]);
    const { writeConfig, start } = seed();
    const source = '[user]\nlanguage="Icelandic"\n[pi]\n';
    writeConfig(source);
    const { frames, send, waitForFrame } = await start();
    const restored = sessionsByAgent.get("a-o")!;
    expect(restored.panelTools).toEqual(standaloneToolset("Icelandic"));

    const original = sessionsByAgent.get("a-live")!;
    expect(original.panelTools?.tools.map((t) => t.name)).toContain("finish_task");
    send({ type: "delete_project", projectId: "proj-1" });
    await waitForFrame("project_deleted", "project deletion");
    expect(original.panelTools).toEqual(standaloneToolset("Icelandic"));

    send({
      type: "add_agent",
      workspaceId: "ws-live",
      name: "Standalone",
      model: "gpt-6.2-astra[1m]",
      avatar: "S",
      color: "blue",
    });
    await waitForFrame("agent_added", "standalone agent", (f) => f.workspaceId === "ws-live");
    const addedId = (frames.find(frameOfType("agent_added"))!.agent as AgentState).id;
    const added = sessionsByAgent.get(addedId)!;
    expect(added.panelTools).toEqual(standaloneToolset("Icelandic"));

    send({
      type: "send_message",
      workspaceId: "ws-live",
      target: "a-live",
      content: "/model demo/model",
    });
    await waitForFrame(
      "agent_updated",
      "standalone replacement",
      (f) => f.workspaceId === "ws-live" && (f.agent as AgentState).model === "demo/model",
    );
    const replaced = sessionsByAgent.get("a-live")!;
    expect(replaced).not.toBe(original);
    expect(replaced.panelTools).toEqual(standaloneToolset("Icelandic"));

    writeConfig(source.replace("Icelandic", "简体中文"));
    await waitForFrame(
      "identities_update",
      "standalone language reload",
      (f) => (f.user as { language?: string }).language === "简体中文",
    );
    for (const session of [restored, added, replaced]) {
      expect(session.panelTools).toEqual(standaloneToolset("简体中文"));
    }
  });

  it("refreshes project_status models on unstarted/idle leads and defers running leads until idle", async () => {
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      {
        id: "antigravity-acp/claude-opus-4-6-thinking",
        provider: "antigravity-acp",
        modelId: "claude-opus-4-6-thinking",
      },
    ]);
    const { base, start, writeConfig } = seed();
    writeConfig("[pi]\n");
    const { send, prompt, waitForFrame } = await start();
    const leadSession = sessionsByAgent.get("a-lead")!;
    const liveSession = sessionsByAgent.get("a-live")!;
    const status = (session: FakeSession) => session.projectTool("project_status").handler({});
    // Boot-discovered Pi models reach the restored unstarted lead.
    expect(await status(leadSession)).toContain("antigravity-acp/claude-opus-4-6-thinking");

    // Create a second project whose lead stays unstarted/idle.
    const beforeIds = new Set(sessionsByAgent.keys());
    send({ type: "create_project", root: null, cwd: base, name: "idle-proj" });
    await waitForFrame(
      "project_updated",
      "second project created",
      (f) => (f.project as { name?: string }).name === "idle-proj",
    );
    const idleLeadId = [...sessionsByAgent.keys()].find((id) => !beforeIds.has(id))!;
    const idleLeadSession = sessionsByAgent.get(idleLeadId)!;
    expect(await status(idleLeadSession)).toContain("antigravity-acp/claude-opus-4-6-thinking");

    // Start a turn on ws-lead so it is actively running.
    prompt("ws-lead", "hello");
    await waitForLaunch(1, "lead turn running");

    // Discover a new Pi model while ws-lead is running.
    Object.assign(liveSession, {
      getAvailableModels: () => [
        {
          id: "kimi-coding/k2p5",
          provider: "kimi-coding",
          modelId: "k2p5",
        },
      ],
    });
    liveSession.emit("commands", []);
    await waitForFrame("models_update", "models_update broadcast", (f) =>
      (f.models as Array<{ id: string }>).some((m) => m.id === "kimi-coding/k2p5"),
    );

    // The unstarted/idle lead updates immediately; the running lead is untouched mid-turn.
    expect(await status(idleLeadSession)).toContain("kimi-coding/k2p5");
    expect(await status(leadSession)).not.toContain("kimi-coding/k2p5");

    // Once the running lead finishes its turn and becomes idle, its tools refresh.
    launches[0].emit("event", { kind: "result", content: "done" });
    await vi.waitFor(async () => expect(await status(leadSession)).toContain("kimi-coding/k2p5"));
    expect(await status(leadSession)).toContain("kimi-coding/k2p5");
  });

  it("re-attaches the panel tools and delivers to an archived worker without losing its history", async () => {
    const { base, start } = seed();
    const { frames, init, prompt, waitForFrame, stop } = await start();
    // Idle far past archive_after_days, but a lead is never auto-archived.
    expect(initialWorkspace(frames, "ws-lead")).toMatchObject({
      projectLink: { projectId: "proj-1", role: "lead" },
      archivedAt: null,
    });
    // Its project is unreadable or gone: the link stays (a repaired
    // project.json brings it back), it just gets no tools.
    expect(initialWorkspace(frames, "ws-orphan").projectLink).toBeDefined();
    expect((init.projects as Project[]).map((p) => p.id)).toEqual(["proj-1"]);

    prompt("ws-lead", "hello");
    await waitForLaunch(1, "lead query");
    const reply = await launches[0]
      .projectTool("manage_session")
      .handler({ action: "message", session_id: "ws-w", message: "please rebase" });
    expect(reply).toBe('Sent to "worker".');
    await waitForLaunch(2, "worker query");
    expect(launches[1].panelTools?.tools.map((t) => t.name)).toEqual(workerBoardToolNames);
    await waitForFrame("new_message", "delivered frame", (f) => f.workspaceId === "ws-w");
    expect(frames).toContainEqual({ type: "workspace_unarchived", workspaceId: "ws-w" });
    const delivered = frames.find(workspaceFrame("new_message", "ws-w"))!.message;
    expect(delivered).toMatchObject({
      content: "please rebase",
      status: "starting",
      from: { workspaceId: "ws-lead", role: "lead" },
    });
    await stop();
    const saved = readState(base, "ws-w");
    expect(saved.archivedAt).toBeNull();
    expect(saved.messages!.map((m) => m.id).slice(0, 2)).toEqual(["h1", "h2"]);
    expect(saved.messages!.some((m) => m.from?.role === "lead")).toBe(true);
  });

  it(
    "records completed Lead handoffs without adding or clearing unread",
    { tags: ["fast"] },
    async () => {
      useRecoveryClock();
      const { base, frames, port, prompt, send } = await startSeeded();
      const workspaceId = "ws-live";
      const worker = sessionsByAgent.get("a-live")!;
      const dispatch = sessionsByAgent.get("a-lead")!.projectTool("manage_session");
      const isAttention = workspaceFrame("workspace_attention", workspaceId);
      for (const [message, unread] of [
        ["Lead task", 0],
        ["User question", 1],
        ["Lead follow-up", 1],
        ["No report", 2],
        ["Reporting disabled", 3],
      ] as const) {
        const count = worker.sent.length;
        if (message === "User question") prompt(workspaceId, message);
        else {
          await dispatch.handler({ action: "message", session_id: workspaceId, message });
          await vi.advanceTimersByTimeAsync(START_SPACING_MS);
        }
        await until(() => worker.sent.length > count, message);
        if (message !== "No report")
          expect(await worker.projectTool("finish_task").handler({ summary: "Ready." })).toBe(
            "Reported to the lead.",
          );
        if (message === "Reporting disabled") {
          send({ type: "set_reporting", workspaceId, reports: false });
          await until(() => !worker.projectTool("finish_task"), "reporting disabled");
        }
        const before = frames.length;
        const updated = () => frames.slice(before).find(isAttention);
        if (message === "No report") worker.emit("event", { kind: "text_delta", content: "Done." });
        worker.emit("event", { kind: "result", content: "" });
        const result = { unread, lastResult: "done" };
        await until(() => !!updated(), message);
        expect(updated()).toMatchObject(result);
        expect(await reconnectSnapshot(port, workspaceId)).toMatchObject(result);
        await vi.advanceTimersByTimeAsync(500);
        expect(
          [...readWorkspaceMetadata(base)].find((w) => w.id === workspaceId)?.attention,
        ).toMatchObject(result);
      }
    },
  );

  it("delivers the final Lead reply only when the reporting worker settles after the Lead", async () => {
    const push = capturePushes();
    const { prompt } = await startSeeded();
    prompt("ws-live", "Finish the report");
    await waitForLaunch(1, "worker launch");
    const worker = launches[0];
    await worker.projectTool("finish_task").handler({ summary: "Ready." });
    await waitForLaunch(2, "Lead launch");
    const lead = launches[1];
    lead.emit("event", { kind: "text_delta", content: "**Ready to merge**." });
    lead.emit("event", { kind: "result", content: "" });
    expect(push).not.toHaveBeenCalled();
    worker.emit("event", { kind: "result", content: "" });
    await until(() => push.mock.calls.length > 0, "deferred notification");
    expect(push.mock.calls.flat()).toEqual([
      { wsId: "ws-lead", trigger: "reply", body: "Ready to merge." },
    ]);
  });

  it("shows a worker waiting for the user to a client that connects, and once restored", async () => {
    const { base, start } = seed();
    const push = capturePushes();
    const waiting = (agentId: string) => [
      historyMessage(`${agentId}-t`, "do it", 1000, {
        kind: "user",
        agentId: null,
        from: { workspaceId: "ws-lead", name: "lead", role: "lead" },
      }),
      historyMessage(`${agentId}-r`, "Which branch?", 1001, { agentId }),
    ];
    historyOf(base).save("ws-live", waiting("a-live"), "all");
    historyOf(base).save("ws-w", waiting("a-w"), "all");
    closeHistory(base);
    const { frames, send, port, prompt } = await start();
    expect(initialWorkspace(frames, "ws-live").awaitsUser).toBe(true);
    expect(initialWorkspace(frames, "ws-w").awaitsUser).toBeUndefined();
    expect(initialWorkspace(frames, "ws-lead").awaitsUser).toBeUndefined();

    // The user writes to it: what a client that connects now gets, the
    // first is told too.
    prompt("ws-live", "main");
    await waitForLaunch(1, "the turn");
    expect((await reconnectSnapshot(port, "ws-live")).awaitsUser).toBeUndefined();
    const told = () => workspaceUpdates(frames, "ws-live").some((w) => w.awaitsUser === undefined);
    await until(told, "the first client told it no longer waits");

    send({ type: "unarchive_workspace", workspaceId: "ws-w" });
    await until(() => workspaceUpdates(frames, "ws-w").length > 0, "the restored worker's update");
    expect(workspaceUpdates(frames, "ws-w")[0].awaitsUser).toBe(true);
    expect(push).not.toHaveBeenCalled(); // History load, restore, and both init snapshots.
    launches[0].emit("event", { kind: "text_delta", content: "Which revision?" });
    expect(push).not.toHaveBeenCalled();
    launches[0].emit("event", { kind: "result", content: "" });
    await until(() => push.mock.calls.length > 0, "live worker notification");
    expect(push.mock.calls.flat()).toEqual([
      { trigger: "yourTurn", wsId: "ws-live", body: "Waiting for your reply" },
    ]);
  });

  it("reconciles a lead's persisted wait before showing a new dialog to connected clients", async () => {
    const { base, start } = seed();
    const lead = readState(base, "ws-lead");
    saveWorkspace(base, { ...lead, attention: { unread: 0, awaitsUser: true } });
    closeHistory(base);
    const { frames } = await start();
    expect(initialWorkspace(frames, "ws-lead").awaitsUser).toBeUndefined();
    sessionsByAgent.get("a-lead")!.emit("ui_dialog_request", {
      workspaceId: "ws-lead",
      agentId: "a-lead",
      processGeneration: 1,
      requestId: "new-dialog",
    });
    const update = () =>
      workspaceUpdates(frames, "ws-lead").find((workspace) => workspace.awaitsUser);
    await until(() => Boolean(update()), "live lead wait");
    expect(update()).toMatchObject({ unread: 1, awaitsUser: true });
  });

  it(
    "restores only a confirmed user cancellation to its requester",
    { tags: ["fast"] },
    async () => {
      const { server, base, port, prompt } = await startSeeded();
      const ws = server["registry"].root("ws-live")!;
      const client = await connectClient(port);
      const observer = await connectClient(port);
      prompt(ws.id, "First turn");
      await waitForLaunch(1, "busy worker");
      const quote = {
        messageId: "original",
        agentId: "a-live",
        content: "Original answer",
        workspaceId: "ws-source",
        from: { workspaceId: "ws-lead", name: "Lead", role: "lead" as const },
      };
      const images = [
        { name: "diagram.png", url: "uploads/diagram.png", path: "/tmp/diagram.png" },
      ];
      const text = "@Live follow up";
      await ws.sendMessage(text, undefined, images, quote);
      const row = ws.messages.find((m) => m.content === text)!;
      const draft = {
        content: text,
        queuedFor: "a-live",
        images: [{ name: "diagram.png", url: "uploads/diagram.png" }],
        quote,
      };
      await vi.waitFor(() =>
        expect(
          historyOf(base)
            .load(ws.id)
            .find((m) => m.id === row.id),
        ).toMatchObject(draft),
      );
      const saved = [...readWorkspaceMetadata(base)].find((state) => state.id === ws.id)!;
      const restoredWorkspace = Workspace.fromState(
        { ...saved, messages: historyOf(base).load(ws.id) },
        workspaceRegistry(),
      );
      onTestFinished(() => restoredWorkspace.dispose());
      expect(restoredWorkspace.findMessage(row.id)).toMatchObject(draft);
      async function cancel(messageId: string, requestId: string, workspaceId = ws.id) {
        client.send({ type: "cancel_queued", messageId, requestId, workspaceId });
        const reply = await client.next("cancel_queued_result");
        expect(reply).toMatchObject({ messageId, requestId, workspaceId });
        return reply;
      }
      const restored = await cancel(row.id, "remove");
      expect(restored).toMatchObject({ cancelled: true, message: draft });
      expect(restored.message).not.toHaveProperty("queuedEnvelope");
      expect(await observer.next("message_removed")).toEqual({
        type: "message_removed",
        workspaceId: ws.id,
        messageId: row.id,
        queued: false,
      });
      observer.send({ type: "ping" });
      await observer.next("pong");
      expect(observer.all("cancel_queued_result")).toEqual([]);
      const refused = await cancel(row.id, "again");
      expect(refused.cancelled).toBe(false);
      expect(refused).not.toHaveProperty("message");

      await ws.sendMessage(text, undefined, images, quote);
      const next = ws.messages.find((m) => m.content === text)!;
      ws.deliver("Project instruction", quote.from, "Project prompt");
      {
        const other = ws.messages.find(
          (m) => m.status === "queued" && m.content === "Project instruction",
        )!;
        const result = await cancel(other.id, "remove-" + other.id);
        expect(result.cancelled).toBe(true);
        expect(result).not.toHaveProperty("message");
      }
      expect((await cancel(next.id, "missing", "missing")).cancelled).toBe(false);
      vi.spyOn(server["residency"], "load").mockReturnValueOnce(false);
      expect((await cancel(next.id, "unloadable")).cancelled).toBe(false);
      expect(ws.findMessage(next.id)?.status).toBe("queued");
      next.status = "dispatching";
      expect((await cancel(next.id, "already-started")).cancelled).toBe(false);
      expect(client.all("message_removed").some((f) => f.messageId === next.id)).toBe(false);
      expect(ws.findMessage(next.id)).toBe(next);
      next.status = "queued";
      launches[0].emit("event", { kind: "result", content: "" });
      await vi.waitFor(() =>
        expect(client.all("message_done")).toContainEqual(
          expect.objectContaining({ messageId: next.id, quote: null }),
        ),
      );
      expect(ws.findMessage(next.id)?.quote).toBeUndefined();
    },
  );

  it("removes an agent's queued row for connected clients", async () => {
    const { frames, send, prompt, waitForFrame } = await startSeeded();
    const workspaceId = "ws-live";
    prompt(workspaceId, "First turn");
    await waitForLaunch(1, "busy worker");
    prompt(workspaceId, "Remove with agent");
    const match = (f: Frame) =>
      (f.message as Message).content === "Remove with agent" && f.queued === true;
    await waitForFrame("new_message", "queued row", match);
    const { id } = framesOfType(frames, "new_message").find(match)!.message as Message;
    send({ type: "remove_agent", workspaceId, agentId: "a-live" });
    await waitForFrame(
      "message_removed",
      "agent queue cleared",
      (f) => f.workspaceId === workspaceId && f.messageId === id && f.queued === false,
    );
  });

  it("saves a worker's turn a shutdown cut off as cut by the restart, and what drove it", async () => {
    const { base, prompt, stop } = await startSeeded();
    prompt("ws-lead", "hello");
    await waitForLaunch(1, "lead query");
    await launches[0]
      .projectTool("manage_session")
      .handler({ action: "message", session_id: "ws-live", message: "build it" });
    await waitForLaunch(2, "worker query");
    await stop();
    const saved = readState(base, "ws-live");
    const asked = saved.messages!.find((m) => m.content === "build it")!;
    expect(saved.agents[0].delivered).toMatchObject({ id: asked.id, stopped: "restart" });
  });

  it("archives a lead only with its project, which a session opened again brings back", async () => {
    const { base, frames, send, waitForFrame, stop } = await startSeeded();
    const archived = () => framesOfType(frames, "workspace_archived").map((f) => f.workspaceId);
    const project = () =>
      framesOfType(frames, "project_updated").at(-1)?.project as { archivedAt?: number };
    send({ type: "archive_workspace", workspaceId: "ws-lead" });
    await waitForFrame("error", "the refusal");
    expect(frames.find((f) => f.type === "error")!.message).toBe(
      "A lead goes with its project: archive the project",
    );
    expect(archived()).toEqual([]);

    const beforeArchive = frames.length;
    send({ type: "archive_project", projectId: "proj-1", archived: true });
    await until(
      () => archived().length === 2 && hasFrame(frames.slice(beforeArchive), "project_updated"),
      "the project's sessions archived",
    );
    expect(archived().sort()).toEqual(["ws-lead", "ws-live"]);
    expect(project().archivedAt).toBeGreaterThan(0);

    const unarchived = () => framesOfType(frames, "workspace_unarchived").map((f) => f.workspaceId);
    send({ type: "unarchive_workspace", workspaceId: "ws-w" });
    await until(
      () => project()?.archivedAt === null && unarchived().length === 2,
      "the project back",
    );
    expect(unarchived().sort()).toEqual(["ws-lead", "ws-w"]);
    await stop();
    expect(readState(base, "ws-lead").archivedAt).toBeNull();
    expect(readState(base, "ws-live").archivedAt).toBeGreaterThan(0);
  });

  it("reconciles sessions still marked live when an archived project starts", async () => {
    const { base, start } = seed();
    const file = path.join(base, "projects/proj-1/project.json");
    const project = JSON.parse(fs.readFileSync(file, "utf8")) as Project;
    fs.writeFileSync(file, JSON.stringify({ ...project, archivedAt: 5 }));
    await (await start()).stop();
    for (const id of ["ws-lead", "ws-live"])
      expect(readState(base, id).archivedAt).toBeGreaterThan(0);
  });

  it("purges archived workers but never an archived lead, and the board forgets them", async () => {
    const { base, frames, send, stop, waitForFrame } = await startSeeded({ leadArchived: true });
    send({ type: "purge_archived" });
    await waitForFrame("workspace_deleted", "worker purge", (f) => f.workspaceId === "ws-w");
    await waitForFrame("project_updated", "board update");
    expect(framesOfType(frames, "workspace_deleted")).toEqual([
      { type: "workspace_deleted", workspaceId: "ws-w" },
    ]);
    expect(hasFrame(frames, "project_deleted")).toBe(false);
    const updated = framesOfType(frames, "project_updated").at(-1)!;
    expect((updated.project as { objectives: Objective[] }).objectives[0].sessions).toEqual([
      "ws-live",
    ]);
    await stop();
    expect(readState(base, "ws-lead").archivedAt).toBeGreaterThan(0);
  });

  const hasNativeCodex = (f: Frame) =>
    (f.models as Array<{ backend: string }>).some((m) => m.backend === "codex");
  const nativeCodexQuota = (f: Frame) =>
    (f.quota as QuotaState).rows.find((row) => row.provider === NATIVE_CODEX);
  const mockCodexLimits = () =>
    vi.spyOn(codex, "readCodexRateLimits").mockResolvedValue({
      limitId: "codex",
      planType: "plus",
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: null },
      secondary: null,
    });

  it("refreshes native Codex models and quota for a connected UI after auth retry", async () => {
    useRecoveryClock();
    vi.mocked(codex.probeCodexAuth)
      .mockResolvedValueOnce({
        ...authenticatedCodex("chatgpt"),
        authenticated: false,
        status: "error",
        accountType: null,
      })
      .mockResolvedValue(authenticatedCodex("chatgpt"));
    const readLimits = mockCodexLimits();
    const { init, waitForFrame } = await startSeeded();
    expect(init.codexAuth).toMatchObject({ status: "error" });
    expect(hasNativeCodex(init)).toBe(false);
    expect(nativeCodexQuota(init)).toMatchObject({
      availability: "unavailable",
      reason: "not configured",
    });
    expect(readLimits).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(readLimits).toHaveBeenCalledOnce();
    await waitForFrame("models_update", "native catalog after auth retry", hasNativeCodex);
    await waitForFrame(
      "quota_snapshot",
      "native quota after auth retry",
      (f) => nativeCodexQuota(f)?.availability === "available",
    );
  });

  it("gates native Codex on auth while retaining the Pi catalog", async () => {
    const { start, writeConfig } = seed();
    writeConfig("[pi]\n");
    const piModel = { id: "openai-codex/gpt-5.4", provider: "openai-codex", modelId: "gpt-5.4" };
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([piModel]);
    const signedOut = {
      ...authenticatedCodex("chatgpt"),
      authenticated: false,
      status: "unauthenticated" as const,
      accountType: null,
    };
    const auth = vi.mocked(codex.probeCodexAuth).mockResolvedValue(signedOut);
    const readLimits = mockCodexLimits();
    const { frames, init, send, waitForFrame } = await start();
    const pi = expect.objectContaining({ id: piModel.id, backend: "pi" }) as unknown;
    expect(init.codexAuth).toMatchObject({ authenticated: false });
    expect(hasNativeCodex(init)).toBe(false);
    expect(init.models).toContainEqual(pi);
    const quotaRow = (f: Frame, availability: string) =>
      nativeCodexQuota(f)?.availability === availability;
    expect(quotaRow(init, "unavailable")).toBe(true);
    send({ type: "refresh_quota", force: true });
    const refreshed = (f: Frame) => !(f.quota as QuotaState).refreshing;
    await waitForFrame("quota_snapshot", "auth-gated refresh", refreshed);
    expect(readLimits).not.toHaveBeenCalled();

    auth.mockResolvedValue(authenticatedCodex("chatgpt"));
    send({ type: "recheck_codex_auth" });
    await waitForFrame("models_update", "native catalog", hasNativeCodex);
    await waitForFrame("quota_snapshot", "native quota", (f) => quotaRow(f, "available"));
    expect(frames.filter(frameOfType("models_update")).at(-1)?.models).toContainEqual(pi);

    const beforeSignOut = frames.length;
    auth.mockResolvedValue(signedOut);
    send({ type: "recheck_codex_auth" });
    await until(() => {
      const fresh = frames.slice(beforeSignOut);
      return (
        hasFrame(fresh, "models_update", (f) => !hasNativeCodex(f)) &&
        hasFrame(fresh, "quota_snapshot", (f) => quotaRow(f, "unavailable"))
      );
    }, "native Codex is gated again at sign-out");
    expect(frames.filter(frameOfType("models_update")).at(-1)?.models).toContainEqual(pi);

    const beforeApiKey = frames.length;
    readLimits.mockClear();
    auth.mockResolvedValue(authenticatedCodex("apiKey"));
    send({ type: "recheck_codex_auth" });
    await until(
      () => hasFrame(frames.slice(beforeApiKey), "models_update", hasNativeCodex),
      "API-key catalog",
    );
    const beforeRefresh = frames.length;
    send({ type: "refresh_quota", force: true });
    await until(
      () =>
        hasFrame(
          frames.slice(beforeRefresh),
          "quota_snapshot",
          (f) => refreshed(f) && nativeCodexQuota(f)?.reason === "not configured",
        ),
      "API-key usage quota remains inapplicable",
    );
    expect(readLimits).not.toHaveBeenCalled();
  });
});

describe("server quota and retry wiring", () => {
  it.each(["retry", "continue", "stop", "archive", "past reset", "unrelated 429"])(
    "persists the turn-final decision and only dispatches at the correct reset (%s)",
    async (mode) => {
      useRecoveryClock();
      const { base, start } = seed();
      const running = await start();
      running.prompt("ws-live", "original");
      await waitForLaunch(1, "original prompt");
      const { frames } = running;
      const session = sessionsByAgent.get("a-live")!;
      const expected =
        mode === "retry"
          ? "original"
          : mode === "continue"
            ? "[From the panel] A usage limit cut your turn off. Carry on where you left off."
            : undefined;
      const past = mode === "past reset";
      const reset = Date.now() + (past ? -1 : 120_000);
      const error = "provider refused the turn";
      if (mode === "continue") {
        session.emit("event", {
          kind: "tool_use",
          toolName: "write",
          toolUseId: "t",
          content: "write",
        });
        session.emit("event", { kind: "tool_result", toolUseId: "t", content: "saved once" });
      }
      session.emit("event", { kind: "text_delta", content: "refused" });
      session.isRunning = false;
      session.emit(
        "event",
        { kind: "error", content: error },
        mode === "unrelated 429"
          ? undefined
          : { limit: { resetsAt: reset / 1000, refusalText: "refused" } },
      );
      await until(
        () =>
          hasFrame(
            frames,
            "message_done",
            (f) => f.workspaceId === "ws-live" && f.status === "error",
          ),
        "refusal is visible",
      );
      if (mode === "stop" || mode === "archive") {
        const ws = running.server["registry"].root("ws-live")!;
        if (mode === "stop") ws.abortAll();
        else {
          running.send({ type: "archive_workspace", workspaceId: "ws-live" });
          await until(() => ws.isArchived, "archive after refusal");
        }
      }
      await running.stop();
      const persisted = readState(base, "ws-live");
      const reply = persisted.messages!.find((message) => message.content === "refused");
      expect(reply?.events).toContainEqual(
        expect.objectContaining({ kind: "error", content: error }),
      );
      if (mode === "continue")
        expect(reply?.events).toContainEqual(expect.objectContaining({ toolResult: "saved once" }));
      expect(persisted.agents[0].pausedUntil).toBe(expected ? reset : undefined);
      await start();
      const sent = () => launches.flatMap((entry) => entry.sent);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(sent()).toEqual(["original"]);
      await vi.advanceTimersByTimeAsync(200_000);
      expect(sent()).toEqual(expected ? ["original", expected] : ["original"]);
    },
  );

  it("backs off a native Codex refusal whose advertised reset has already passed", async () => {
    useRecoveryClock();
    const { base, prompt, stop } = await startSeeded();
    prompt("ws-live", "original");
    await waitForLaunch(1, "Codex turn");
    const now = Date.now();
    launches[0].emit("rateLimit", { rateLimitType: "five_hour", resetsAt: now / 1000 - 600 });
    await stop();
    expect(readState(base, "ws-live").agents[0].pausedUntil! - now).toBeGreaterThanOrEqual(
      30 * 60_000,
    );
  });

  it("gates live ACP quota via AcpQuotaSource, forwards scoped refresh, and refreshes only the settled turn's provider", async () => {
    const { base, writeConfig, start } = seed();
    writeConfig("[pi]\n[pi.acp.proxy]\nenabled = false\n");
    const provider = ACP;
    const agy = agyStubEnv(base);
    for (const [key, value] of Object.entries(agy)) vi.stubEnv(key, value);
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      { provider, id: `${provider}/gemini-4-neon`, modelId: "gemini-4-neon" },
    ]);
    const agyUsageSpy = vi.spyOn(AcpQuotaSource.prototype, "readUsage").mockResolvedValue({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [{ window: "weekly", remaining_fraction: 0.58 }],
            },
          ],
        },
      },
    });
    const read = vi.fn((id: string) =>
      Promise.resolve({
        provider: id,
        observedAt: Date.now(),
        availability: "available" as const,
        groups: [{ name: "Plan", windows: [{ label: "weekly", usedPct: 42 }] }],
      }),
    );
    vi.spyOn(LocalHost.prototype, "quotaReader").mockReturnValue({
      configured: ["kimi-coding"],
      read,
    });
    const { server, init, frames, send, prompt } = await start();
    const row = (quota: QuotaState) => quota.rows.find((r) => r.provider === provider);
    const latest = () =>
      (frames.filter(frameOfType("quota_snapshot")).at(-1)?.quota ?? init.quota) as QuotaState;
    expect((init.quota as QuotaState).acpPrepareStep).toBe(ACP_PREPARE_STEP);
    await until(
      () => row(latest())?.reason === "waiting for ACP setup",
      "ACP models discovered before runtime setup",
    );
    const refresh = vi.spyOn(server["quota"], "refresh");
    send({ type: "refresh_quota", force: true, providers: [provider] });
    await until(
      () => refresh.mock.calls.some(([, options]) => options?.force === true),
      "scoped refresh reached the monitor",
    );
    expect(refresh).toHaveBeenCalledWith(expect.any(Function), {
      force: true,
      providers: [provider],
    });
    expect(agyUsageSpy).not.toHaveBeenCalled();
    expect(read.mock.calls.flat()).not.toContain(provider);

    installAgyStub(agy.YAAT_AGY_BIN);
    send({ type: "refresh_quota", force: true, providers: [provider] });
    await until(() => row(latest())?.availability === "available", "installed ACP quota");
    expect(agyUsageSpy).toHaveBeenCalledOnce();
    expect(row(latest())).toMatchObject({
      name: "Gemini Models",
      windows: [{ label: "weekly", usedPct: 42 }],
    });

    fs.unlinkSync(agy.YAAT_AGY_BIN);
    send({ type: "refresh_quota", force: true, providers: [provider] });
    await until(() => row(latest())?.reason === "waiting for ACP setup", "removed ACP runtime");

    refresh.mockClear();
    prompt("ws-live", "use quota");
    await waitForLaunch(1, "quota turn start");
    launches[0].emit("event", { kind: "result", content: "done" });
    await until(() => refresh.mock.calls.length === 1, "turn-end refresh");
    expect(refresh).toHaveBeenCalledWith(expect.any(Function), {
      force: false,
      providers: [NATIVE_CODEX],
    });
  });
});

describe("server ACP proxy startup", () => {
  it("shows proxy health from the running server", async () => {
    const { port } = await startSeeded();
    const response = await fetch(`http://127.0.0.1:${port}/api/diagnostics`);
    expect(response.ok).toBe(true);
    expect(await response.json()).toMatchObject({
      ccpaProxy: { totalRequests: 0, activeH2Sessions: 0 },
    });
  });

  it("refuses to start when the ACP proxy fails to bind without rewriting the workspace index", async () => {
    const { base, web, writeConfig } = seed();
    writeConfig("[pi]\n");
    const before = [...readWorkspaceMetadata(base)].map((workspace) => workspace.id);
    expect(before.length).toBeGreaterThan(0);
    vi.spyOn(ccpaProxy, "startCcpaProxy").mockRejectedValueOnce(new Error("EADDRINUSE"));
    const catalog = vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
    catalog.mockClear();
    const server = new Server(0, base, web);
    try {
      await expect(server.controlReady).rejects.toThrow("EADDRINUSE");
      expect(catalog).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
    expect([...readWorkspaceMetadata(base)].map((workspace) => workspace.id)).toEqual(before);
  });
});
