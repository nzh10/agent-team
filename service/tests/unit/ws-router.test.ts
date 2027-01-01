import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import {
  isServerWsMessage,
  MAX_ADMITTED_REQUEST_IDS,
  parseClientWsMessage,
} from "../../../shared/ws-protocol";
import { ProjectManager } from "../../src/project/manager";
import { newMessageFrame } from "../../src/server/transcript-wire";
import { WorkspaceHub, type WorkspaceHubDeps } from "../../src/server/workspace-hub";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { WsMessageRouter, type WsRouterDeps } from "../../src/server/ws-router";
import { LocalHost } from "../../src/session/host";
import { QuestionDialogs } from "../../src/session/questions";
import { RunGate } from "../../src/storage/run-gate";
import { makeUserMessage } from "../../src/workspace/dispatcher";
import { closeHistory, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { Workspace } from "../../src/workspace/workspace";
import { savedAgent, SEEDED_CODEX_MODELS, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";
import { createWorkspace } from "./helpers/workspace-fixture";

it.each(["root", "aside"] as const)(
  "returns late and missing receipts for standalone Chat %s questions",
  async (kind) => {
    const base = testDirectory("yaat-router-dialogs-");
    fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
    const now = Date.now();
    saveWorkspace(base, {
      id: "chat",
      name: "Chat",
      project: "repo",
      hostId: "local",
      cwd: base,
      agents: [savedAgent("a-chat", "Assistant", base)],
      createdAt: now,
      archivedAt: null,
      messages: [],
    });
    if (kind === "aside") {
      saveWorkspace(base, {
        id: "aside",
        name: "Aside",
        project: "repo",
        hostId: "local",
        cwd: base,
        agents: [savedAgent("a-aside", "Assistant", base)],
        createdAt: now,
        archivedAt: null,
        aside: {
          parentWorkspaceId: "chat",
          anchorMessageId: "m",
          anchor: { messageId: "m", author: "A", content: "Hi" },
          advisors: {},
        },
        messages: [],
      });
    }
    saveIndex(base, kind === "aside" ? ["chat", "aside"] : ["chat"]);
    closeHistory(base);

    await using run = await startSeededServer(base, base, SEEDED_CODEX_MODELS);
    const ws =
      kind === "root"
        ? run.server["registry"].root("chat")!
        : run.server["registry"].aside("aside")!;
    const agent = ws.resolveAgent()!.info;
    const owner = { workspaceId: ws.id, agentId: agent.id, processGeneration: 1 };
    const session = ws.agents.get(agent.id)!.session;
    const dialogs = new QuestionDialogs(
      () => owner,
      (event, dialog, reason) => session.emit(event, dialog, reason),
      () => 0,
    );
    Object.assign(session, { respondToUiDialog: dialogs.respond.bind(dialogs) });
    const questions = [{ id: "q", question: "Where?", options: [] }];
    const signal = new AbortController().signal;
    // Read-only Asides accept session UI requests but never gain a write tool.
    const result =
      kind === "root"
        ? run.server["projects"]
            .toolsFor(ws)
            .tools.find((t) => t.name === "ask_questions")!
            .handler({ questions }, signal, undefined, dialogs)
        : dialogs.ask(questions, signal);
    const { requestId } = dialogs.requests[0];
    const identity = { ...owner, requestId };
    const answer = { requestId, answers: [{ id: "q", selected: [], other: "Here" }] };
    expect(ws.respondToUiDialog(agent.id, 1, requestId, answer, "lead")).toBe("forbidden");
    const peer = [...run.server["wsHub"]["clients"].keys()][0];
    const send = () =>
      run.server["wsRouter"].handleMessage(peer, {
        type: "ui_dialog_response",
        ...identity,
        answers: answer.answers,
      });
    send();
    expect(JSON.parse(await result)).toMatchObject({ status: "timed_out" });
    const rejected = await run.next("ui_dialog_rejected");
    const timedOut = await run.next("ui_dialog_resolved");
    send();
    const resolved = await run.next("ui_dialog_resolved");
    expect([rejected, timedOut, resolved]).toMatchObject([
      { type: "ui_dialog_rejected", ...identity, expired: true },
      { type: "ui_dialog_resolved", ...identity, reason: "timed_out" },
      { type: "ui_dialog_resolved", ...identity, reason: "not_found" },
    ]);
    expect([rejected, timedOut, resolved].every(isServerWsMessage)).toBe(true);
  },
);

it("requires an explicit archive purge scope", () => {
  const type = "purge_archived";
  for (const raw of [{}, { projectId: "" }, { projectId: " " }, { projectId: 1 }]) {
    expect(parseClientWsMessage({ type, ...raw })).toEqual({
      ok: false,
      error: "Invalid purge_archived scope",
    });
  }
  for (const projectId of [null, "project-1"]) {
    const message = { type, projectId };
    expect(parseClientWsMessage(message)).toEqual({ ok: true, message });
  }
});

it("rejects incomplete or ambiguous archive selections", () => {
  const type = "delete_archived_matches";
  const target = { workspaceId: "one", projectId: null, archivedAt: 1 };
  for (const targets of [
    undefined,
    [],
    [target, null],
    [target, { ...target, archivedAt: 2 }],
    [{ ...target, workspaceId: " " }],
    [{ ...target, projectId: undefined }],
    [{ ...target, projectId: "" }],
    [{ ...target, archivedAt: null }],
    [{ ...target, archivedAt: "1" }],
    [{ ...target, archivedAt: -1 }],
    [{ ...target, archivedAt: Infinity }],
  ])
    expect(parseClientWsMessage({ type, targets }).ok).toBe(false);
});

it("parses set_default_agent and optional promote_chat.primaryAgentId", () => {
  const workspaceId = "room";
  for (const message of [
    { type: "set_default_agent", workspaceId, agentId: "agent" },
    { type: "promote_chat", workspaceId },
    { type: "promote_chat", workspaceId, primaryAgentId: "agent" },
  ])
    expect(parseClientWsMessage(message)).toEqual({ ok: true, message });
  for (const raw of [
    { type: "set_default_agent", workspaceId },
    { type: "set_default_agent", workspaceId, agentId: 1 },
    { type: "set_default_agent", agentId: "agent" },
    { type: "promote_chat", workspaceId, primaryAgentId: null },
    { type: "promote_chat", workspaceId, primaryAgentId: 1 },
  ])
    expect(parseClientWsMessage(raw)).toEqual({ ok: false, error: `Invalid ${raw.type} payload` });
});

it("rejects default changes outside a live main room and refuses unknown agents", async () => {
  const base = testDirectory("yaat-router-default-");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  const now = Date.now();
  saveWorkspace(base, {
    id: "room",
    name: "Room",
    project: "repo",
    hostId: "local",
    cwd: base,
    agents: [
      savedAgent("a-first", "First", base),
      { ...savedAgent("a-standby", "Standby", base), isDefault: false },
    ],
    createdAt: now,
    archivedAt: null,
    messages: [],
  });
  saveWorkspace(base, {
    id: "aside",
    name: "Aside",
    project: "repo",
    hostId: "local",
    cwd: base,
    agents: [savedAgent("a-aside", "Aside", base)],
    createdAt: now,
    archivedAt: null,
    aside: {
      parentWorkspaceId: "room",
      anchorMessageId: "anchor",
      anchor: { messageId: "anchor", author: "User", content: "Anchor" },
      advisors: {},
    },
    messages: [],
  });
  saveIndex(base, ["room", "aside"]);
  closeHistory(base);

  await using run = await startSeededServer(base, base, SEEDED_CODEX_MODELS);
  const ws = run.server["registry"].root("room")!;
  const first = ws.resolveAgent()!;
  const schedule = vi.spyOn(run.server["residency"], "schedule");
  const expectRejected = async (workspaceId: string, agentId: string, message: string) => {
    run.send({ type: "set_default_agent", workspaceId, agentId });
    expect((await run.next("error")).message).toBe(message);
  };
  await expectRejected("aside", "a-standby", "Operation not supported on aside room");
  ws.archivedAt = 1;
  await expectRejected("room", "a-standby", "Workspace is archived");
  ws.archivedAt = null;
  ws.sealed = true;
  await expectRejected("room", "a-standby", "Project is sealed");
  ws.sealed = false;
  await expectRejected("room", "unknown", "Agent not found");
  expect(ws.resolveAgent()).toBe(first);
  expect(schedule).not.toHaveBeenCalled();
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function holdImage() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function sends() {
  const dir = testDirectory("yaat-router-intents-");
  const host = new LocalHost("local", "Local");
  const gate = new RunGate();
  const registry = new WorkspaceRegistry();
  const dispatchAllowed = () => gate.allowed;
  const frames: Array<Record<string, unknown>> = [];
  const {
    ws,
    agent,
    registry: hostRegistry,
  } = createWorkspace(host, {
    canDispatch: () => gate.allowed && !registry.isRelocating(ws.id),
    onSaveNow: () => save(),
    onNewMessage: (id, msg) => frames.push(newMessageFrame(id, msg)),
  });
  // Pause the real agent so admitted messages queue cleanly without spawning Codex.
  ws.pauseAgent(agent.id, Date.now() + 60_000);
  const save = vi.fn(() => saveWorkspace(dir, ws.getState()));
  frames.length = 0;
  registry.add(ws);
  saveIndex(dir, [ws.id]);
  onTestFinished(async () => {
    await ws.dispose();
    await host.close();
    closeHistory(dir);
  });

  const wsHub = {
    sendJson: (_socket: WebSocket, frame: Record<string, unknown>) => {
      frames.push(frame);
    },
    sendError: (_socket: WebSocket, message: string, opts?: Record<string, unknown>) => {
      frames.push({ type: "error", message, ...opts });
    },
  };
  const workspaceHub = new WorkspaceHub({
    baseDir: dir,
    registry,
    wsHub,
    dispatchAllowed,
    residency: { load: () => true, schedule: () => {} },
    config: () => ({ presets: [], user: { name: "Test", avatar: "" } }),
    catalog: { models: [], auth: null },
    quotaService: { state: () => null },
    globalFast: { current: () => null },
    hostRegistry,
    projects: () => projects,
    schedules: { list: () => [] },
  } as unknown as WorkspaceHubDeps);
  const projects = new ProjectManager(dir, workspaceHub.projectHost());
  onTestFinished(() => projects.close());
  const fetchImages = vi.fn(async () => {});
  const works: Promise<unknown>[] = [];
  const router = new WsMessageRouter({
    registry,
    workspaceHub,
    wsHub,
    uploadsDir: dir,
    dispatchAllowed,
    track: <T>(work: Promise<T>) => {
      const tracked = gate.track(work);
      works.push(tracked);
      return tracked;
    },
    fetchRemoteImages: fetchImages,
  } as unknown as WsRouterDeps);
  const flush = async () => {
    while (works.length) await Promise.all(works.splice(0));
  };
  const tabs = [{} as WebSocket, {} as WebSocket];
  const send = (requestId: string, content: string, tab = 0, withImage = false) =>
    router.handleMessage(tabs[tab], {
      type: "send_message",
      workspaceId: ws.id,
      requestId,
      content,
      ...(withImage && { images: [{ name: "missing.png", url: "/uploads/missing.png" }] }),
    });
  return {
    ws,
    registry,
    hostRegistry,
    workspaceHub,
    dir,
    gate,
    frames,
    save,
    fetchImages,
    flush,
    send,
    handle: (message: object) => router.handleMessage(tabs[0], message),
  };
}

const receipt = (requestId: string) => ({ type: "send_receipt", requestId, conversational: true });

it("admits distinct tab intents and returns the same conversational receipt for one repeated UUID", async () => {
  const h = sends();
  const image = holdImage();
  h.fetchImages.mockReturnValueOnce(image.promise);
  h.send(uuid(1), "from tab one", 0, true);
  h.send(uuid(1), "from tab one", 1);
  h.send(uuid(2), "from tab two", 1);
  image.resolve();
  await h.flush();
  h.send(uuid(1), "must not send again", 1, true);
  await h.flush();
  expect(h.frames.filter((f) => f.type === "send_receipt")).toEqual([
    receipt(uuid(1)),
    receipt(uuid(1)),
    receipt(uuid(2)),
    receipt(uuid(1)),
  ]);
  expect(h.ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
    "from tab one",
    "from tab two",
  ]);
  expect(h.fetchImages).toHaveBeenCalledOnce();
  expect(h.workspaceHub.initPayload("test", false).admittedRequestIds).toEqual({
    [h.ws.id]: { [uuid(1)]: true, [uuid(2)]: true },
  });
});

it("blocks both waiting duplicates and cached receipts during attachment and preserves admission after reopening", async () => {
  const h = sends();
  h.send(uuid(1), "/model");
  await h.flush();
  expect(h.frames).toContainEqual({ type: "send_receipt", requestId: uuid(1) });
  const image = holdImage();
  h.fetchImages.mockReturnValueOnce(image.promise);
  h.send(uuid(2), "during attachment", 0, true);
  h.send(uuid(2), "during attachment", 1);
  const { ws, registry, workspaceHub } = h;
  registry.relocating = new Set([ws.id]);
  expect(workspaceHub.getRequestAdmission(ws.id, uuid(1))).toBeUndefined();
  h.send(uuid(1), "/model", 1);
  h.send(uuid(2), "during attachment", 1);
  await ws.closeForAttachment();
  image.resolve();
  await h.flush();
  expect(
    h.frames.filter((f) => f.type === "error").map((f) => [f.requestId, f.message, f.retryable]),
  ).toEqual([
    [uuid(1), "Project attachment in progress", true],
    [uuid(2), "Project attachment in progress", true],
    [uuid(2), "Project attachment in progress", true],
    [uuid(2), "Project attachment in progress", true],
  ]);
  ws.reopenAfterAttachment(ws.attachmentState("Promoted", ws.cwd));
  registry.relocating = undefined;
  h.gate.seal();
  expect(workspaceHub.getRequestAdmission(ws.id, uuid(1))).toBeUndefined();
  h.gate.unseal();
  ws.sealed = true;
  expect(workspaceHub.getRequestAdmission(ws.id, uuid(1))).toBeUndefined();
  ws.sealed = false;
  h.send(uuid(1), "must not send again", 1);
  expect(h.frames.filter((f) => f.type === "send_receipt")).toEqual([
    { type: "send_receipt", requestId: uuid(1) },
    { type: "send_receipt", requestId: uuid(1) },
  ]);
  expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual(["/model"]);
});

it("loads a bounded set of UUID admissions from history, including the original receipt kind", async () => {
  const h = sends();
  for (let i = 0; i < MAX_ADMITTED_REQUEST_IDS; i++) {
    h.ws.messages.push(
      makeUserMessage(`prior ${i}`, "done", { clientRequestId: uuid(i), timestamp: i }),
    );
  }
  const latest = uuid(MAX_ADMITTED_REQUEST_IDS);
  h.send(latest, "last admitted");
  await h.flush();
  closeHistory(h.dir);
  const restored = Workspace.fromState(loadAll(h.dir)[0], h.hostRegistry);
  onTestFinished(() => restored.dispose());
  const ids = Object.keys(restored.getRecentAdmissions() ?? {});
  expect(ids).toHaveLength(MAX_ADMITTED_REQUEST_IDS);
  expect(ids[0]).toBe(uuid(1));
  expect(ids.at(-1)).toBe(latest);
  expect(restored.getRequestAdmission(latest)).toBe(true);
  expect(restored.getMessages().find((m) => m.clientRequestId === latest)?.content).toBe(
    "last admitted",
  );
});
