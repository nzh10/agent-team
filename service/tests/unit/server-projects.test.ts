// @module-tag mixed-tier
// The real Server in-process over a seeded data dir, with in-memory sessions.
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "fs";
import { savedAgent as agent, serverDirectories, watchClient } from "./helpers/seeded-server";
import { endSessionTurn } from "./helpers/project-scenarios";
import { DeployControl } from "../../src/server/deploy-control";
import * as path from "path";
import WebSocket from "ws";
import type { Message, WorkspaceInfo, WorkspaceState, AgentState } from "../../src/workspace/types";
import type { Project } from "../../src/project/store";
import { yaatLayout } from "../../src/storage/layout";
import { PushStore } from "../../src/push/store";
import { Server } from "../../src/server/server";
import { SETTLE_MS, START_SPACING_MS } from "../../src/project/manager";
import {
  closeHistory,
  historyOf,
  readWorkspaceMetadata,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import type { PanelToolset } from "../../src/session/panel-tools";
import type { SessionConfig } from "../../src/session/types";
import * as codex from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import { PiSession } from "../../src/session/pi";
import { QuestionDialogs } from "../../src/session/questions";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { PiRpcPlayer } from "../snap/pi-rpc-player";
import { NATIVE_CODEX, type QuotaState } from "../../src/quota/schema";
import { RecordingSession, FakeSession } from "./fakes";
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
const ENV_KEYS = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "YAAT_ACP_PERMISSIONS"];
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
});

function useFakeSessions() {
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
}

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
const newMessage = (frames: Frame[], content: string, status?: Message["status"]) =>
  newMessageFrames(frames).some(
    (message) =>
      message?.content === content && (status === undefined || message.status === status),
  );

async function reconnectSnapshot(port: number, workspaceId: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
  try {
    const { frames } = await watchClient(socket, until);
    const active = initialWorkspace(frames, workspaceId);
    if (active) return active;
    const init = initialFrame(frames);
    if (init.archiveDeferred) {
      await until(() => frames.some(frameOfType("workspaces_archive")), "workspaces_archive");
      const archive = frames.find(frameOfType("workspaces_archive")) as {
        workspaces: WorkspaceInfo[];
      };
      return archive.workspaces.find((w) => w.id === workspaceId)!;
    }
    return active;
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
    .map((f) => f.workspace as WorkspaceInfo)
    .filter((w) => w.id === workspaceId);
}

// A project with its lead, one archived worker and one live worker.
function seed(opts: { piWorkers?: boolean } = {}) {
  // The instance path must leave room for run/deploy.sock under macOS TMPDIR.
  const { base, root, web } = serverDirectories("yaat-proj-", (dir) => seededDirs.add(dir));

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

  const now = Date.now();
  const cache = path.join(base, "cache");
  fs.mkdirSync(path.join(cache, "workspaces"), { recursive: true });
  const savedWorkspace = (
    id: string,
    name: string,
    savedAgent: AgentState,
    overrides: Partial<Pick<WorkspaceState, "createdAt" | "archivedAt" | "projectLink">> = {},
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
      archivedAt: null,
      projectLink: { projectId: project.id, role: "lead" },
    }),
    savedWorkspace("ws-w", "worker", agent("a-w", "Worker", root), {
      createdAt: 1,
      archivedAt: 5,
    }),
    savedWorkspace("ws-live", "live", agent("a-live", "Live", root)),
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
    writeConfig: (source: string) => fs.writeFileSync(config, source),
    start: (deploy = false) => start(base, web, deploy),
  };
}

async function start(base: string, web: string, deploy = false) {
  // Exercise the seal state machine without binding the deployment socket.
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
  const prompt = (workspaceId: string, content: string) =>
    send({ type: "send_message", workspaceId, content });
  const waitForFrame = (
    type: string,
    what: string,
    matches: (frame: Frame) => boolean = () => true,
  ) => until(() => hasFrame(frames, type, matches), what);
  const rpc = (message: Record<string, unknown>) => server["deploy"]!.request(message);
  return { server, port, frames, init, send, stop, prompt, waitForFrame, rpc };
}

async function startSeeded(deploy = false) {
  const dirs = seed();
  return { ...dirs, ...(await dirs.start(deploy)) };
}

// A workspace as saved: what it is, and its history.
const readState = (base: string, id: string): WorkspaceState => {
  const meta = [...readWorkspaceMetadata(base)].find((workspace) => workspace.id === id)!;
  const messages = historyOf(base).load(id);
  closeHistory(base);
  return { ...meta, messages };
};

async function openShell(port: number, id: string) {
  vi.stubEnv("SHELL", "/bin/sh");
  const shell = await watchClient(new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?wsId=${id}`));
  shell.send({ type: "attach", cols: 80, rows: 24 });
  await vi.waitFor(() => expect(shell.frames.some(frameOfType("ready"))).toBe(true));
  return shell;
}

describe("server project boundaries", () => {
  it("keeps a terminal failure visible across standalone Pi compaction", async () => {
    useFakeSessions();
    const { base, start } = seed({ piWorkers: true });
    const worker = readState(base, "ws-live");
    saveWorkspace(base, {
      ...worker,
      attention: { unread: 1, awaitsUser: false, lastResult: "failed", hasTerminalFailure: true },
    });
    const { port, prompt, waitForFrame } = await start();
    prompt(worker.id, "/compact");
    await waitForFrame("agent_busy", "Pi compact", (f) => f.workspaceId === worker.id);
    expect(await reconnectSnapshot(port, worker.id)).toMatchObject({
      lastResult: "failed",
      hasTerminalFailure: true,
    });
  });

  it("keeps chat titles separate from agent names through rename and reload", async () => {
    const dirs = seed();
    const { port, init, frames, send, waitForFrame, stop } = await dirs.start();
    const model = (init.models as { id: string }[])[0].id;
    const create = async (title: string, expected: string) => {
      const count = framesOfType(frames, "chat_created").length;
      send({
        type: "create_chat_with_agent",
        title,
        model,
        name: "Writer",
        avatar: "W",
        color: "blue",
      });
      await until(() => framesOfType(frames, "chat_created").length > count, "chat creation");
      const id = framesOfType(frames, "chat_created").at(-1)!.workspaceId as string;
      expect(await reconnectSnapshot(port, id)).toMatchObject({
        name: expected,
        agents: [{ name: "Writer" }],
      });
      return id;
    };
    const id = await create("  Notes  ", "Notes");
    await create(" ", "New chat");
    await create("", "New chat 2");
    send({ type: "rename_chat", workspaceId: id, title: "  Research  " });
    await waitForFrame(
      "workspace_updated",
      "renamed chat",
      (f) => (f.workspace as { name: string }).name === "Research",
    );
    expect(await reconnectSnapshot(port, id)).toMatchObject({ name: "Research" });
    await stop();
    expect(initialWorkspace((await dirs.start()).frames, id).name).toBe("Research");
  });

  it("refreshes Chat rosters across add, remove, restore and session replacement", async () => {
    const dirs = seed();
    const firstRun = await dirs.start();
    const { frames, init, send, stop, waitForFrame } = firstRun;
    const model = (init.models as { id: string; backend: string }[]).find(
      (choice) => choice.backend === "codex",
    )!.id;
    const readerModel = "mock/test";
    send({
      type: "create_chat_with_agent",
      title: "Notes",
      name: "Writer",
      model,
      avatar: "W",
      color: "blue",
    });
    await waitForFrame("chat_created", "chat");
    const workspaceId = frames.find(frameOfType("chat_created"))!.workspaceId as string;
    const writer = readState(dirs.base, workspaceId).agents[0].id;
    let activeServer = firstRun.server;
    const sessionOf = (id: string) =>
      activeServer["registry"].root(workspaceId)!.agents.get(id)!.session;
    const toolsetOf = (id: string) => {
      const s = sessionOf(id) as unknown as {
        panelTools?: PanelToolset | null;
        tools?: PanelToolset | null;
      };
      return (s.panelTools ?? s.tools)!;
    };
    const instructions = (id: string) => toolsetOf(id).instructions;
    expect.soft(instructions(writer)).toContain("You are Writer in this Chat");

    const add = async (name: string, agentModel = model) => {
      send({
        type: "add_agent",
        workspaceId,
        name,
        model: agentModel,
        avatar: name[0],
        color: "blue",
      });
      const matches = (f: Frame) => (f.agent as { name: string }).name === name;
      await waitForFrame("agent_added", name, matches);
      return (framesOfType(frames, "agent_added").find(matches)!.agent as { id: string }).id;
    };
    const editor = await add("Editor");
    const reader = await add("Reader", readerModel);
    for (const [id, name] of [
      [writer, "Writer"],
      [editor, "Editor"],
      [reader, "Reader"],
    ]) {
      const prompt = instructions(id);
      expect.soft(prompt).toContain(`You are ${name}.`);
      expect.soft(prompt).toContain("Also here:");
      expect.soft(prompt).toContain(`read_session panel tool with session_id="${workspaceId}"`);
      expect
        .soft(prompt)
        .toContain(
          "Each agent replies to the user independently and cannot see the others' turns.",
        );
      expect.soft(prompt).not.toContain("joined the team");
    }
    expect
      .soft(instructions(writer))
      .toContain(`Also here: Editor (${model}), Reader (${readerModel})`);
    expect
      .soft(instructions(editor))
      .toContain(`Also here: Writer (${model}, primary), Reader (${readerModel})`);
    expect
      .soft(instructions(reader))
      .toContain(`Also here: Writer (${model}, primary), Editor (${model})`);
    expect(toolsetOf(editor).tools.find((t) => t.name === "read_session")!.tier).toBe("deferred");

    send({ type: "remove_agent", workspaceId, agentId: writer });
    await waitForFrame("agent_removed", "primary removal", (f) => f.agentId === writer);
    const autoPromotion = (f: Frame) => {
      const agent = f.agent as { id: string; isDefault: boolean };
      return agent.id === editor && agent.isDefault;
    };
    await waitForFrame("agent_updated", "new primary broadcast", autoPromotion);
    const remaining = () => {
      expect.soft(instructions(editor)).toContain(`Also here: Reader (${readerModel})`);
      expect.soft(instructions(reader)).toContain(`Also here: Editor (${model}, primary)`);
      for (const id of [editor, reader]) expect.soft(instructions(id)).not.toContain("Writer");
    };
    remaining();
    await stop();
    const restored = await dirs.start();
    activeServer = restored.server;
    remaining();

    restored.send({
      type: "send_message",
      workspaceId,
      target: reader,
      content: `/model ${model}`,
    });
    await restored.waitForFrame("agent_updated", "Reader model changed", (f) => {
      const agent = f.agent as { id: string; model: string };
      return agent.id === reader && agent.model === model;
    });
    expect(sessionOf(reader).getState().config.backend).toBe("codex");
    expect(instructions(reader)).toContain(`You are Reader. Also here: Editor (${model}, primary)`);
  });

  it("deletes a Chat's private scratch directory with its files", async () => {
    const { base, frames, send, waitForFrame } = await startSeeded();
    send({ type: "create_chat" });
    await waitForFrame("chat_created", "chat");
    const workspaceId = frames.find(frameOfType("chat_created"))!.workspaceId as string;
    const scratch = path.join(base, "scratch", workspaceId);
    fs.writeFileSync(path.join(scratch, "note"), "test");
    send({ type: "delete_workspace", workspaceId });
    await waitForFrame("workspace_deleted", "chat deletion");
    expect(fs.existsSync(scratch)).toBe(false);
  });

  it("retires the scratch shell on attach and deletes only scratch on project deletion", async () => {
    const { base, port, frames, send, waitForFrame } = await startSeeded();
    const root = path.join(fs.realpathSync.native(base), "attached");
    execFileSync("git", ["init", "-q", root]);
    send({ type: "create_chat" });
    await waitForFrame("chat_created", "chat");
    const id = frames.find(frameOfType("chat_created"))!.workspaceId as string;
    const shell = await openShell(port, id);
    send({ type: "promote_chat", workspaceId: id });
    const promoted = () =>
      framesOfType(frames, "project_updated")
        .map((f) => f.project as Project)
        .find((p) => p.leadWorkspaceId === id);
    await vi.waitFor(() => expect(promoted()).toBeDefined());
    const projectId = promoted()!.id;
    // A second tab can still have the pre-promotion Chat confirmation open.
    send({ type: "delete_workspace", workspaceId: id, sessionOnly: true });
    await vi.waitFor(() =>
      expect(
        frames.find((frame) => frame.type === "error" || frame.type === "project_deleted"),
      ).toMatchObject({
        type: "error",
        message: "This session now leads a project. Use Delete project instead.",
      }),
    );
    expect(fs.existsSync(path.join(base, "scratch", id))).toBe(true);
    send({ type: "attach_repo", projectId, root });
    await vi.waitFor(() =>
      expect(workspaceUpdates(frames, id).at(-1)).toMatchObject({ cwd: root }),
    );
    await vi.waitFor(() => expect(shell.frames.map((frame) => frame.type)).toContain("ended"));

    const scratch = path.join(base, "scratch", id);
    expect(fs.existsSync(scratch)).toBe(true);
    send({ type: "seal_project", projectId });
    await waitForFrame(
      "project_updated",
      "seal",
      (f) => (f.project as Project).status === "sealed",
    );
    send({ type: "delete_project", projectId });
    await waitForFrame("project_deleted", "project deletion");
    expect(fs.existsSync(scratch)).toBe(false);
    expect(fs.existsSync(path.join(root, ".git"))).toBe(true);
  });

  it("reopens a sealed family after restart and releases workers when its sealed lead is deleted", async () => {
    useFakeSessions();
    const { base, start } = seed();
    const worker = readState(base, "ws-live");
    saveWorkspace(base, {
      ...worker,
      id: "ws-child",
      projectLink: undefined,
      agents: [agent("a-child", "Advisor", worker.cwd)],
      aside: {
        parentWorkspaceId: worker.id,
        anchorMessageId: "anchor",
        anchor: { messageId: "anchor", author: "User", content: "note" },
        advisors: { "a-child": { agentId: "a-child" } },
      },
    });
    saveIndex(base, ["ws-lead", "ws-w", worker.id, "ws-child"]);
    const first = await start();
    first.server["registry"].root(worker.id)!.postSystemMessage("before seal");
    const projectId = "proj-1";
    const projects = first.server["projects"];
    await projects.sealProject(projectId);
    await projects.unsealProject(projectId);
    expect(sessionsByAgent.get("a-live")?.panelTools?.tools.map((t) => t.name)).toContain(
      "finish_task",
    );
    expect(sessionsByAgent.get("a-child")?.getState().config.readOnly).toBe(true);
    await projects.sealProject(projectId, "done");
    await first.stop();
    const { server, send, waitForFrame, prompt, frames } = await start();
    const live = server["registry"].root(worker.id)!;
    expect(live.messagesLoaded).toBe(false);
    expect(server["registry"].aside("ws-child")?.sealed).toBe(true);
    send({ type: "unseal_project", projectId });
    await waitForFrame(
      "project_updated",
      "unseal",
      (f) => (f.project as Project).status === "active",
    );
    expect(server["projects"].get(projectId)).toMatchObject({ sealedAt: null, sealedReason: null });
    expect(live.messages.map((m) => m.content)).toContain("before seal");
    for (const id of ["ws-lead", "ws-w", worker.id, "ws-child"]) {
      expect(server["registry"].any(id)?.sealed).toBe(false);
      expect(workspaceUpdates(frames, id).length).toBeGreaterThan(0);
    }
    prompt("ws-lead", "reopened");
    await waitForLaunch(1, "unsealed lead");
    expect(launches[0].sent[0]).toContain("reopened");
    await server["projects"].sealProject(projectId);
    send({ type: "delete_workspace", workspaceId: "ws-lead" });
    await waitForFrame("project_deleted", "sealed lead deletion");
    expect(live.projectLink).toBeUndefined();
    expect(sessionsByAgent.get("a-live")!.panelTools!.tools.map((t) => t.name)).not.toContain(
      "finish_task",
    );
    expect(server["registry"].aside("ws-child")?.sealed).toBe(false);
    prompt(worker.id, "standalone");
    await waitForLaunch(2, "detached worker");
    expect(launches[1].sent[0]).toContain("standalone");
    const saved = [...readWorkspaceMetadata(base)];
    expect(saved.map((w) => w.id).sort()).toEqual(["ws-child", "ws-live", "ws-w"]);
    expect(saved.every((w) => !w.sealed && !w.projectLink)).toBe(true);
  });

  it("closes the detached worker shell but keeps its working directory on project deletion", async () => {
    const { base, start } = seed();
    const scratch = path.join(base, "scratch", "ws-lead");
    const cwd = path.join(scratch, "worker");
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, "note"), "keep");
    saveWorkspace(base, { ...readState(base, "ws-live"), cwd });
    const { port, send, waitForFrame } = await start();
    const shell = await openShell(port, "ws-live");
    send({ type: "delete_project", projectId: "proj-1" });
    await waitForFrame("project_deleted", "project deletion");
    expect(fs.readFileSync(path.join(cwd, "note"), "utf8")).toBe("keep");
    await vi.waitFor(() => expect(shell.frames.map((frame) => frame.type)).toContain("ended"));
  });

  it("creates a project leaf but not a session leaf", async () => {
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

  it("seals without scheduling project timers when retiring started and unstarted Pi workers", async () => {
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
    const started = server["registry"].root("ws-live")?.resolveAgent()?.session;
    const unstarted = server["registry"].root("ws-w")?.resolveAgent()?.session;
    await (started as PiSession).ensureStarted();
    // Give setup its full settle window before measuring timers caused by the seal.
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(unstarted?.getState().sessionId).toBeNull();
    expect(spawn).toHaveBeenCalledOnce();

    const status = await rpc({ cmd: "status" });
    expect(
      Object.fromEntries(Object.entries(status.blockers).filter(([, count]) => count)),
    ).toEqual({});
    expect(await rpc({ cmd: "seal", bootId: status.bootId, deployId: "job" })).toMatchObject({
      sealed: true,
      commitReady: true,
      blockers: { projectTimers: 0 },
    });
    expect(exited).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it(
    "records completed Lead handoffs without adding or clearing unread",
    { tags: ["fast"] },

    async () => {
      useFakeSessions();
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
    useFakeSessions();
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
    const dialogs = new QuestionDialogs(
      () => ({ workspaceId: "ws-live", agentId: "a-live", processGeneration: 1 }),
      (event, dialog) => worker.emit(event, dialog),
    );
    const question = dialogs.ask(
      [{ id: "review", question: "Review?", options: [] }],
      new AbortController().signal,
    );
    worker.emit("event", { kind: "result", content: "" });
    expect(push.mock.calls.flat()).toEqual([
      { wsId: "ws-live", title: "demo / Live", trigger: "yourTurn", body: "Review?" },
    ]);
    dialogs.stop();
    await question;
    expect(push.mock.calls.flat()).toEqual([
      { wsId: "ws-live", title: "demo / Live", trigger: "yourTurn", body: "Review?" },
      { wsId: "ws-lead", title: "demo / Lead", trigger: "reply", body: "Ready to merge." },
    ]);
  });

  it("reconciles a lead's persisted wait before showing a new dialog to connected clients", async () => {
    useFakeSessions();
    const { base, start } = seed();
    const lead = readState(base, "ws-lead");
    saveWorkspace(base, { ...lead, attention: { unread: 0, awaitsUser: true } });
    closeHistory(base);
    const push = capturePushes();
    const { frames, port, stop } = await start();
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
    expect(update()).toMatchObject({
      unread: 1,
      awaitsUser: true,
      pendingDecision: true,
      hasPendingQuestions: false,
    });
    expect(push).not.toHaveBeenCalled();
    const dialogs = new QuestionDialogs(
      () => ({ workspaceId: "ws-lead", agentId: "a-lead", processGeneration: 1 }),
      (event, dialog, reason) => sessionsByAgent.get("a-lead")!.emit(event, dialog, reason),
    );
    const question = dialogs.ask(
      [{ id: "branch", question: "使用哪个分支？", options: [] }],
      new AbortController().signal,
    );
    await until(
      () => hasFrame(frames, "workspace_updated", (f) => f.attentionTitle === "demo / Lead"),
      "question cue",
    );
    expect(push.mock.calls.flat()).toEqual([
      { trigger: "yourTurn", title: "demo / Lead", wsId: "ws-lead", body: "使用哪个分支？" },
    ]);
    expect(await reconnectSnapshot(port, "ws-lead")).toMatchObject({
      pendingDecision: true,
      hasPendingQuestions: true,
    });
    const updatesBeforeResolve = workspaceUpdates(frames, "ws-lead").length;
    dialogs.stop();
    await question;
    await until(
      () =>
        hasFrame(frames, "ui_dialog_resolved") &&
        workspaceUpdates(frames, "ws-lead").length > updatesBeforeResolve,
      "resolved",
    );
    expect(framesOfType(frames, "ui_dialog_resolved").at(-1)).toMatchObject({ reason: "stopped" });
    expect(workspaceUpdates(frames, "ws-lead").at(-1)).toMatchObject({
      unread: 1,
      awaitsUser: true,
      hasPendingQuestions: false,
    });
    // The original dialog is still pending at shutdown. Its resolution must not
    // schedule a metadata save after the final flush has captured the roster.
    useRecoveryClock();
    await stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(readState(base, "ws-lead").agents.map((a) => a.id)).toEqual(["a-lead"]);
  });

  it("does not schedule settlement for a deleted worker with an open question", async () => {
    useFakeSessions();
    const { send, waitForFrame, rpc } = await startSeeded(true);
    const worker = sessionsByAgent.get("a-live")!;
    const dialogs = new QuestionDialogs(
      () => ({ workspaceId: "ws-live", agentId: "a-live", processGeneration: 1 }),
      (event, dialog) => worker.emit(event, dialog),
    );
    const answer = dialogs.ask(
      [{ id: "review", question: "Review?", options: [] }],
      new AbortController().signal,
    );
    await waitForFrame("ui_dialog_request", "worker question");
    send({ type: "delete_workspace", workspaceId: "ws-live" });
    await waitForFrame("workspace_deleted", "worker deletion");
    dialogs.stop();
    await answer;
    expect((await rpc({ cmd: "status" })).blockers).toMatchObject({ projectTimers: 0 });
  });

  it("removes an agent's queued row for connected clients", async () => {
    useFakeSessions();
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

  it("removes manual queue rows and transfers peer messages when removing the primary", async () => {
    useFakeSessions();
    const workspaceId = "ws-live";
    const { base, start } = seed();
    const saved = readState(base, workspaceId);
    saved.agents.push({ ...agent("a-heir", "Heir", saved.cwd), isDefault: false });
    saveWorkspace(base, saved);
    const { server, frames, send, prompt, waitForFrame } = await start();
    const workspace = server["registry"].root(workspaceId)!;
    prompt(workspaceId, "First turn");
    await waitForLaunch(1, "busy worker");
    prompt(workspaceId, "Remove with agent");
    await until(() => newMessage(frames, "Remove with agent", "queued"), "manual input queued");
    const manual = newMessageFrames(frames).find((m) => m.content === "Remove with agent")!;
    expect(
      workspace.deliver(
        "Keep queued",
        { workspaceId: "ws-lead", name: "Lead", role: "lead" },
        "Keep queued",
      ),
    ).toBe("queued");
    const peer = workspace.messages.find((m) => m.content === "Keep queued")!;
    send({ type: "remove_agent", workspaceId, agentId: "a-live" });
    await waitForFrame("message_removed", "manual input removed", (f) => f.messageId === manual.id);
    expect(framesOfType(frames, "message_done")).toContainEqual(
      expect.objectContaining({
        messageId: peer.id,
        status: "queued",
        to: "a-heir",
        queuedFor: "a-heir",
      }),
    );
    await until(
      () => sessionsByAgent.get("a-heir")!.sent.includes("Keep queued"),
      "peer input delivered to heir",
    );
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

  it("drops schedules on restart when a project seal persisted before runtime cleanup", async () => {
    const { server, start, stop } = await startSeeded();
    server["schedules"].create({
      workspaceId: "ws-live",
      text: "check back later",
      trigger: { kind: "once", runAt: Date.now() + 3600_000 },
      createdBy: "user",
    });
    await server["projects"].sealProject("proj-1");
    await stop();
    const { frames } = await start();
    expect(initialWorkspace(frames, "ws-live").schedules).toEqual([]);
  });

  it("auto-archives an idle project on sweep, respects pending schedules, and keeps restore grace across restart", async () => {
    const old = Date.now() - 20 * 86_400_000;
    const { base, start } = seed();
    // Age ws-live as well so the entire project has been idle past archive_after_days.
    const liveState = readState(base, "ws-live");
    saveWorkspace(base, { ...liveState, createdAt: old, lastActivityAt: old }, "all");
    closeHistory(base);

    // Seed a future schedule on ws-live before starting: startup sweep must not archive it or proj-1.
    const schedulesFile = yaatLayout(base).schedulesFile;
    fs.mkdirSync(path.dirname(schedulesFile), { recursive: true });
    fs.writeFileSync(
      schedulesFile,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "sched-1",
            triggerId: "schedule-1",
            workspaceId: "ws-live",
            text: "check back later",
            trigger: { kind: "once", runAt: Date.now() + 3600_000 },
            createdBy: "user",
            createdAt: Date.now() - 1000,
            status: "scheduled",
          },
        ],
      }),
    );

    const run1 = await start();
    expect(initialWorkspace(run1.frames, "ws-lead").archivedAt).toBeNull();
    expect(initialWorkspace(run1.frames, "ws-live").archivedAt).toBeNull();
    expect((run1.init.projects as Project[])[0].archivedAt ?? null).toBeNull();

    // Cancel the pending schedule and sweep again: whole project and live members auto-archive.
    run1.send({ type: "schedule_cancel", workspaceId: "ws-live", id: "sched-1" });
    await run1.waitForFrame(
      "workspace_updated",
      "schedule cancelled",
      (f) =>
        (f.workspace as { id: string; schedules?: unknown[] })?.id === "ws-live" &&
        ((f.workspace as { schedules?: unknown[] }).schedules?.length ?? 0) === 0,
    );
    const beforeSweep = run1.frames.length;
    run1.server["sweepArchives"]();
    await until(
      () =>
        hasFrame(
          run1.frames.slice(beforeSweep),
          "project_updated",
          (f) => ((f.project as { archivedAt?: number | null }).archivedAt ?? 0) > 0,
        ) &&
        hasFrame(
          run1.frames.slice(beforeSweep),
          "workspace_archived",
          (f) => f.workspaceId === "ws-lead",
        ) &&
        hasFrame(
          run1.frames.slice(beforeSweep),
          "workspace_archived",
          (f) => f.workspaceId === "ws-live",
        ),
      "idle project auto-archived",
    );

    // Explicitly restore ws-live (which restores the project & lead): immediate sweep must not re-archive.
    const beforeRestore = run1.frames.length;
    run1.send({ type: "unarchive_workspace", workspaceId: "ws-live" });
    await until(
      () =>
        hasFrame(
          run1.frames.slice(beforeRestore),
          "project_updated",
          (f) => (f.project as { archivedAt?: number | null }).archivedAt === null,
        ) &&
        hasFrame(
          run1.frames.slice(beforeRestore),
          "workspace_unarchived",
          (f) => f.workspaceId === "ws-lead",
        ) &&
        hasFrame(
          run1.frames.slice(beforeRestore),
          "workspace_unarchived",
          (f) => f.workspaceId === "ws-live",
        ),
      "project restored",
    );
    const afterRestore = run1.frames.length;
    run1.server["sweepArchives"]();
    expect(framesOfType(run1.frames.slice(afterRestore), "workspace_archived")).toEqual([]);
    await run1.stop();

    // Restarting triggers startup sweepArchives(): persisted restore grace still protects project & members.
    const run2 = await start();
    expect((run2.init.projects as Project[])[0].archivedAt ?? null).toBeNull();
    expect(initialWorkspace(run2.frames, "ws-lead").archivedAt).toBeNull();
    expect(initialWorkspace(run2.frames, "ws-live").archivedAt).toBeNull();
    await run2.stop();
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

it("keeps pending questions, user review and Lead review independent live and after reconnect, and clears Review on mark_seen", async () => {
  useFakeSessions();
  useRecoveryClock();
  const { frames, port, prompt, send } = await startSeeded();
  const session_id = "ws-live",
    objective_id = "parser/test";
  const lead = sessionsByAgent.get("a-lead")!,
    worker = sessionsByAgent.get("a-live")!;
  const act = (action: string, args: Record<string, unknown> = {}) =>
    lead.projectTool("manage_session").handler({ session_id, action, ...args });
  await lead
    .projectTool("write_objective")
    .handler({ objective_id, title: "Parser", goal: "Test" });
  await lead.projectTool("write_item").handler({ objective_id, action: "add", tasks: ["Verify"] });
  await act("message", { message: "Verify", objective_id, task_id: "t1" });
  await worker.projectTool("finish_task").handler({ summary: "verified" });
  worker.emit("event", { kind: "result", content: "" });
  const flags = (w?: {
    pendingDecision?: boolean;
    needsReview?: boolean;
    pendingLeadReview?: boolean;
    awaitsUser?: boolean;
  }) => [!!w?.pendingDecision, !!w?.needsReview, !!w?.pendingLeadReview, !!w?.awaitsUser];
  const check = async (decision: boolean, user: boolean, review: boolean) => {
    const expected = [decision, user, review, decision || user];
    const live = () => flags(workspaceUpdates(frames, session_id).at(-1));
    await until(() => live().join() === expected.join(), "live worker cues " + expected.join());
    expect(flags(await reconnectSnapshot(port, session_id))).toEqual(expected);
  };
  await check(false, false, true);

  // Direct human chat on a reporting worker never sets needsReview.
  prompt(session_id, "Can you revise that?");
  await until(() => worker.sent.length === 2, "direct correction delivered");
  worker.emit("event", { kind: "text_delta", content: "Revised directly." });
  worker.emit("event", { kind: "result", content: "" });
  await check(false, false, true);

  // A Lead follow-up stopping without finish_task sets needsReview independently of pendingLeadReview.
  await act("message", { message: "Check one more detail" });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  await until(() => worker.sent.length === 3, "Lead follow-up delivered");
  worker.emit("event", { kind: "text_delta", content: "Please check this change." });
  worker.emit("event", { kind: "result", content: "" });
  await check(false, true, true);

  const dialogs = new QuestionDialogs(
    () => ({ workspaceId: session_id, agentId: "a-live", processGeneration: 1 }),
    (event, dialog, reason) => worker.emit(event, dialog, reason),
  );
  const answer = dialogs.ask(
    [{ id: "q", question: "Use this?", options: [] }],
    new AbortController().signal,
  );
  await check(true, true, true);
  await expect(act("archive")).rejects.toThrow(/waiting for the user in a dialog/);
  dialogs.stop();
  await answer;
  await check(false, true, true);
  await act("accept");
  await check(false, true, false);

  // mark_seen clears needsReview permanently on the backend (live and across reconnect)
  // and subsequent direct messages never resurrect it.
  send({ type: "mark_seen", workspaceId: session_id });
  await check(false, false, false);
  prompt(session_id, "Thanks!");
  await until(() => worker.sent.length === 4, "follow-up after mark_seen delivered");
  worker.emit("event", { kind: "text_delta", content: "You're welcome." });
  worker.emit("event", { kind: "result", content: "" });
  await check(false, false, false);

  await expect(act("archive")).resolves.toContain("Archived");
});

it("hides archived worker reviews and restores the assignment immediately on reopen", async () => {
  useFakeSessions();
  const dirs = seed();
  const first = await dirs.start();
  const lead = sessionsByAgent.get("a-lead")!;
  const objective_id = "parser/check";
  const workspaceId = "ws-live";
  await lead.projectTool("write_objective").handler({ objective_id, title: "Check", goal: "Ship" });
  await lead.projectTool("write_item").handler({ objective_id, action: "add", tasks: ["Verify"] });
  await lead.projectTool("manage_session").handler({
    action: "message",
    session_id: workspaceId,
    message: "Verify",
    objective_id,
    task_id: "t1",
    review_session_id: "ws-w",
  });
  endSessionTurn(sessionsByAgent.get("a-live")!);
  const before = await reconnectSnapshot(first.port, workspaceId);
  const assignmentId = before.reviewAssignments![0].assignmentId;
  expect(before.reviewStatus?.round).toBe(0);
  expect(before.needsReviewId).toBe(assignmentId);

  first.send({ type: "archive_workspace", workspaceId });
  await first.waitForFrame("workspace_archived", "worker archive");
  const archived = await reconnectSnapshot(first.port, workspaceId);
  expect.soft(archived.reviewAssignments).toBeUndefined();
  expect.soft(archived.reviewStatus).toBeUndefined();
  const updates = workspaceUpdates(first.frames, workspaceId).filter((w) => w.archivedAt);
  expect(updates).toHaveLength(1);
  expect(updates[0]).not.toHaveProperty("reviewAssignments");
  expect(updates[0]).not.toHaveProperty("needsReviewId");
  await first.stop();

  const second = await dirs.start();
  second.send({ type: "unarchive_workspace", workspaceId });
  await second.waitForFrame("workspace_unarchived", "worker reopen");
  const status = await sessionsByAgent.get("a-lead")!.projectTool("project_status").handler({});
  expect.soft(status).toContain(`assignment_id=${assignmentId}`);
  expect(await reconnectSnapshot(second.port, workspaceId)).toMatchObject({
    reviewAssignments: before.reviewAssignments,
    reviewStatus: before.reviewStatus,
  });
});

it("refreshes board work for a silent verdict and serves the same verified receipt after reconnect", async () => {
  useFakeSessions();
  const { frames, port } = await startSeeded();
  const lead = sessionsByAgent.get("a-lead")!,
    worker = sessionsByAgent.get("a-live")!;
  const objective_id = "work/test",
    session_id = "ws-live";
  const read = async (query = "") => {
    const response = await fetch(
      `http://127.0.0.1:${port}/api/project/work?project=proj-1${query}`,
    );
    expect(response.status).toBe(200);
    return (await response.json()) as import("../../../shared/workspace-types").WorkActivity[];
  };
  await lead.projectTool("write_objective").handler({ objective_id, title: "Work", goal: "Ship" });
  await lead.projectTool("write_item").handler({ objective_id, action: "add", tasks: ["Check"] });
  const manage = lead.projectTool("manage_session");
  await manage.handler({
    session_id,
    action: "message",
    objective_id,
    task_id: "t1",
    message: "Check",
  });
  const assignmentId = (await reconnectSnapshot(port, session_id)).reviewAssignments![0]
    .assignmentId;
  const edit = async (review: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/project/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "proj-1", sessionId: session_id, assignmentId, review }),
    });
  const binding = { sessionId: "ws-w", mode: "report_challenge", maxRounds: 3 };
  expect((await edit({ ...binding, sessionId: session_id })).status).toBe(409);
  expect((await edit(binding)).status).toBe(200);
  expect(await reconnectSnapshot(port, session_id)).toMatchObject({
    reviewAssignments: [{ assignmentId, review: binding }],
    reviewStatus: { round: 0, maxRounds: 3 },
  });
  expect((await edit(null)).status).toBe(200);
  expect((await reconnectSnapshot(port, session_id)).reviewStatus).toBeUndefined();
  await worker.projectTool("finish_task").handler({ summary: "Checked" });
  worker.emit("event", { kind: "result", content: "" });
  const [report] = await read();
  expect(report.kind).toBe("report");
  const endpoint = `http://127.0.0.1:${port}/api/project/report?project=proj-1&report=`;
  expect(await (await fetch(endpoint + report.links[0].reportId)).json()).toMatchObject({
    workerId: session_id,
    text: "Checked",
  });
  expect((await fetch(endpoint + "missing")).status).toBe(404);
  expect(report.links[0]).toMatchObject({ workspaceId: "ws-lead", state: "delivered" });
  const latest = () =>
    framesOfType(frames, "project_updated").at(-1)
      ?.project as import("../../../shared/workspace-types").WireProjectInfo;
  await manage.handler({ session_id, action: "accept", report_id: report.links[0].reportId });
  await until(
    () => latest()?.objectives.some((o) => "tasks" in o && o.tasks[0]?.state === "done"),
    "live accepted objective",
  );
  const events = await read("&objective=" + objective_id);
  expect(events.map((e) => e.kind)).toEqual(["accept", "report", "dispatch"]);
  expect(events[0].links[0].messageId).toBe(report.links[0].messageId);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
  try {
    const fresh = initialFrame((await watchClient(socket, until)).frames).projects;
    expect(fresh).toEqual([latest()]);
    expect(await read()).toEqual([events[0]]);
    expect(await read("&objective=" + objective_id)).toEqual(events);
  } finally {
    socket.close();
  }
});
