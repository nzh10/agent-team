import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import * as path from "node:path";
import { createToolSearchExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ASIDE_GUEST_LIMIT,
  ASIDE_GUEST_POOL,
  READ_ONLY_ADVISOR_INSTRUCTIONS,
  READ_ONLY_PI_TOOLS,
  computeAsideSummary,
  countAsideTurns,
  defaultAsideTargetId,
  isAcceptedAsideReply,
  isAsideGuestName,
  resolveAsidePersona,
  type AsideInfo,
  type AsideState,
} from "../../../shared/aside";
import { Server } from "../../src/server/server";
import { AsideHub } from "../../src/server/aside-hub";
import { WorkspaceHub } from "../../src/server/workspace-hub";
import { ProjectManager } from "../../src/project/manager";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { TranscriptWire } from "../../src/server/transcript-wire";
import { WsMessageRouter } from "../../src/server/ws-router";
import * as codex from "../../src/session/codex";
import { CodexSession } from "../../src/session/codex";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import type { HostSessionHandle } from "../../src/session/handle";
import { LocalHost } from "../../src/session/host";
import { PanelSocket } from "../../src/session/panel-socket";
import { PiSession } from "../../src/session/pi";
import piExtension from "../../src/session/pi-extension";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { yaatLayout } from "../../src/storage/layout";
import type {
  PromptEnvelope,
  SendHooks,
  SendReceipt,
  SessionConfig,
} from "../../src/session/types";
import {
  buildAsidePrompt,
  computeSeenMessageIds,
  formatAsideTranscriptForHandoff,
} from "../../src/workspace/aside-context";
import { HistoryResidency } from "../../src/workspace/history-residency";
import { closeHistory, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { AgentInfo, Message } from "../../src/workspace/types";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { FakeHost, FakeSession } from "./fakes";
import { connectClient, savedAgent, serverDirectories } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";
import { workspaceCallbacks, workspaceRegistry } from "./helpers/workspace-fixture";

afterEach(() => {
  CodexSession.hooks = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

class MockCodexTransport implements Transport {
  readonly sent: RpcMessage[] = [];
  private listeners: Array<(m: RpcMessage) => void> = [];
  private closers: Array<(reason: string) => void> = [];
  closed = false;

  onMessage(cb: (msg: RpcMessage) => void): void {
    this.listeners.push(cb);
  }

  onClose(cb: (reason: string) => void): void {
    this.closers.push(cb);
  }

  write(msg: RpcMessage): void {
    this.sent.push(msg);
    if (!("id" in msg) || !("method" in msg)) return;
    const id = msg.id;
    let result: unknown = {};
    if (msg.method === "thread/start") {
      result = { thread: { id: "thr-ro-1" }, model: "gpt-5.4", modelProvider: "openai" };
    } else if (msg.method === "turn/start") {
      result = { turn: { id: "turn-1" } };
    }
    queueMicrotask(() => {
      for (const cb of this.listeners) cb({ id, result });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const cb of this.closers) cb("closed");
  }
}

// Unified aside test harness: one parameterized family/hub/router builder
// set for every aside describe block below.
const asideHubLinks = new WeakMap<
  WorkspaceRegistry,
  { registry?: WorkspaceRegistry; hub?: AsideHub }
>();

function asideState(parentId: string): AsideState {
  return {
    parentWorkspaceId: parentId,
    anchorMessageId: "m-anchor",
    anchor: { messageId: "m-anchor", author: "Agent", content: "anchor" },
    advisors: {},
  };
}

interface FamilyOptions {
  catalog?: () => Array<{ id: string; effortLevels?: string[] }>;
  autoSend?: boolean;
  model?: string;
  anchors?: string[];
  withLaffey?: boolean;
  callbacks?: Partial<WorkspaceCallbacks>;
}

function idleResidency() {
  return {
    load: () => true,
    schedule: vi.fn(),
    flush: vi.fn(),
    saveIndex: vi.fn(),
    cancel: vi.fn(),
    removeState: vi.fn(),
    remove: vi.fn(),
  };
}

function makeFamily(opts: FamilyOptions = {}) {
  const host = new FakeHost();
  const sessions = new Map<string, FakeSession>();
  const register = (id: string, config: SessionConfig): HostSessionHandle => {
    const session = new FakeSession(config);
    const record = session as unknown as { envelopes: PromptEnvelope[] };
    record.envelopes = [];
    if (opts.autoSend) {
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const envelope = envelopeOf(input);
        record.envelopes.push(envelope);
        session.sent.push(envelope.text);
        session.isRunning = true;
        acceptSend(session, envelope.inputId, hooks);
        return Promise.resolve({ disposition: "started" });
      };
    }
    sessions.set(id, session);
    return session;
  };
  host.createSession = register;
  host.restoreSession = (id: string, state: { config: SessionConfig }) =>
    register(id, state.config);
  const hosts = workspaceRegistry(host);
  const model = opts.model ?? "gpt-5.4";
  const baseCallbacks = {
    ...workspaceCallbacks,
    ...(opts.catalog ? { modelOptions: () => opts.catalog!() as never } : {}),
    ...opts.callbacks,
  };
  const doneFrames: unknown[][] = [];
  const link: { registry?: WorkspaceRegistry; hub?: AsideHub } = {};
  const parent = new Workspace("ws-parent", "Main", "proj", host.id, "/tmp", hosts, {
    ...baseCallbacks,
  });
  const aside = new Workspace(
    "ws-aside-1",
    "Aside",
    "proj",
    host.id,
    "/tmp",
    hosts,
    {
      ...baseCallbacks,
      onMessageDone: (...args: unknown[]) => {
        doneFrames.push(args);
        opts.callbacks?.onMessageDone?.(
          ...(args as unknown as Parameters<WorkspaceCallbacks["onMessageDone"]>),
        );
      },
      prepareAsideDispatch: (wsId: string, msg: Message, envelope: PromptEnvelope) => {
        const target = link.registry?.aside(wsId);
        return target && link.hub ? link.hub.prepareAsideDispatch(target, msg, envelope) : envelope;
      },
    },
    undefined,
    undefined,
    asideState(parent.id),
  );
  const addAdvisor = (
    ws: Workspace,
    name: string,
    agentModel: string,
    avatar: string,
    color: string,
    effort?: string,
  ) =>
    ws.addAgent(
      name,
      agentModel,
      avatar,
      color,
      { backend: "codex", ...(effort ? { effort } : {}) } as never,
      undefined,
      { announce: false },
    );
  const parentAgent = addAdvisor(
    parent,
    "Main",
    model,
    "a",
    "#111",
    opts.autoSend ? "low" : undefined,
  );
  const laffeyParent = opts.withLaffey
    ? addAdvisor(parent, "Laffey", "gpt-6.2-astra", "l", "#333", "low")
    : undefined;
  const advisor = addAdvisor(aside, "Perseus", model, "p", "#222", "low");
  (opts.anchors ?? []).forEach((id, i) =>
    parent.messages.push(
      testMsg(id, id === "m-anchor-2" ? "anchor two" : "anchor", i + 1, {
        agentId: parentAgent.id,
      }),
    ),
  );
  const registry = new WorkspaceRegistry();
  registry.add(parent);
  registry.add(aside);
  link.registry = registry;
  asideHubLinks.set(registry, link);
  return {
    host,
    hosts,
    sessions,
    parent,
    aside,
    parentAgent,
    laffeyParent,
    advisor,
    registry,
    doneFrames,
  };
}

const family5Options = {
  autoSend: true,
  withLaffey: true,
  model: "gpt-5.5",
  anchors: ["m-anchor", "m-anchor-2"],
} satisfies FamilyOptions;

function makeWorkspaceHub(
  registry: WorkspaceRegistry,
  asideHub?: AsideHub,
  residencyOverride?: unknown,
) {
  const broadcastUI = vi.fn<(frame: unknown) => void>();
  const broadcastAgentUpdated = vi.fn<(workspaceId: string, agent: unknown) => void>();
  const quotaRefresh = vi.fn();
  const requestPrRefresh = vi.fn();
  const workerIdle = vi.fn();
  const hub = new WorkspaceHub({
    baseDir: "/tmp",
    uploadsDir: "/tmp",
    registry,
    ...(asideHub ? { asideHub: () => asideHub } : {}),
    config: () => ({ workspace: { archive_after_days: 1 } }) as never,
    startupPiAcp: undefined,
    hostRegistry: workspaceRegistry(new FakeHost()),
    residency: (residencyOverride ?? idleResidency()) as never,
    transcript: {
      callbacks: () => ({ onNewMessage: vi.fn(), onStreamEvent: vi.fn(), onMessageDone: vi.fn() }),
    } as never,
    schedules: { list: () => [], invalidate: vi.fn() } as never,
    git: { requestPrRefresh, cached: () => undefined } as never,
    catalog: { models: [], refresh: vi.fn() } as never,
    cues: {} as never,
    wsHub: { broadcastUI, broadcastAgentUpdated, size: 1 } as never,
    quotaService: {
      providerForModel: () => "openai",
      refresh: quotaRefresh,
      state: () => ({}),
    } as never,
    retries: {} as never,
    projects: () =>
      ({
        get: () => undefined,
        workerIdle,
        showAwaiting: vi.fn(),
        awaitsUser: () => false,
        list: () => [],
        issueSets: () => [],
        toolsFor: () => ({}),
      }) as never,
    dispatchAllowed: () => true,
    isRestored: () => true,
    isRecoveryReady: () => true,
    observeDeployActivity: vi.fn(),
    track: (work: Promise<unknown>) => work,
  } as never);
  return { hub, broadcastUI, broadcastAgentUpdated, quotaRefresh, requestPrRefresh, workerIdle };
}

function makeAsideHub(
  registry: WorkspaceRegistry,
  hosts: ReturnType<typeof workspaceRegistry>,
  overrides: Record<string, unknown> = {},
) {
  const broadcastUI = vi.fn<(frame: unknown) => void>();
  const cancelRetries = vi.fn<(w: Workspace) => void>();
  const clearRuntimeCaches = vi.fn<(w: Workspace) => void>();
  const residency = idleResidency();
  const link = asideHubLinks.get(registry) ?? { registry };
  asideHubLinks.set(registry, link);
  const hub = new AsideHub({
    baseDir: "/tmp",
    uploadsDir: "/tmp",
    registry,
    config: () => ({ presets: [] }),
    piConfig: () => ({}),
    models: () => [
      { id: "gpt-5.4", label: "gpt 5.4", backend: "codex" },
      { id: "gpt-5.5", label: "gpt 5.5", backend: "codex" },
    ],
    hostRegistry: hosts,
    residency: residency as never,
    wsHub: { broadcastUI } as never,
    isProjectSealed: () => false,
    toolsFor: () => ({}) as never,
    makeCallbacks: () => ({
      ...workspaceCallbacks,
      prepareAsideDispatch: (wsId: string, msg: Message, envelope: PromptEnvelope) => {
        const target = registry.aside(wsId);
        return target && link.hub ? link.hub.prepareAsideDispatch(target, msg, envelope) : envelope;
      },
    }),
    listInfo: (w: Workspace) => w.getInfo(false),
    unarchiveWorkspace: () => true,
    onPromotedAgentAdded: vi.fn(),
    cancelRetries,
    clearRuntimeCaches,
    ...overrides,
  } as never);
  link.hub = hub;
  return { hub, broadcastUI, cancelRetries, clearRuntimeCaches, residency };
}

function hubFamily(overrides: Record<string, unknown> = {}) {
  const family = makeFamily(family5Options);
  const { hub } = makeAsideHub(family.registry, family.hosts, overrides);
  return { family, hub };
}

function makeRouter(
  registry: WorkspaceRegistry,
  isSealed: () => boolean = () => false,
  asideHub?: unknown,
) {
  const sendJson = vi.fn<(ws: unknown, frame: unknown) => void>();
  const sendError = vi.fn<(ws: unknown, message: string) => void>();
  const broadcastError = vi.fn();
  const broadcastUI = vi.fn<(frame: unknown) => void>();
  const flush = vi.fn();
  const archive = vi.fn();
  const router = new WsMessageRouter({
    uploadsDir: "/tmp",
    registry,
    ...(asideHub ? { asideHub: asideHub as never } : {}),
    wsHub: {
      sendJson,
      sendError,
      broadcastError,
      broadcastUI,
      broadcastMessageRemoved: vi.fn(),
    } as never,
    workspaceHub: {
      isProjectSealed: isSealed,
      listInfo: (w: Workspace) => w.getInfo(false),
      archive,
      wakeDueSchedules: vi.fn(),
    } as never,
    schedules: { invalidate: vi.fn() } as never,
    residency: { flush, schedule: vi.fn() } as never,
    projects: { leadAgentsChanged: vi.fn() } as never,
    dispatchAllowed: () => true,
    track: (work: Promise<unknown>) => work,
  } as never);
  const results = () =>
    sendJson.mock.calls.map(
      ([, frame]) =>
        frame as {
          type?: string;
          workspaceId?: string;
          agentId?: string;
          effort?: string;
          requestId?: string;
          ok?: boolean;
          error?: string;
        },
    );
  return { router, sendJson, sendError, broadcastError, broadcastUI, flush, archive, results };
}

function makeAsideRouter(registry: WorkspaceRegistry, asideHub: unknown) {
  const { router, sendJson } = makeRouter(registry, () => false, asideHub);
  return { router, sendJson };
}

// Shared compact helpers for the aside suites below: envelope acceptance,
// finished turns, aside sends, advisor specs, gated sessions, anchored
// images, and prior-aside fixtures. Each helper preserves the exact
// behavior previously spelled out inline at every call site.
function envelopeOf(input: string | PromptEnvelope): PromptEnvelope {
  return typeof input === "string" ? { inputId: "i", text: input } : input;
}

function acceptSend(
  session: { emit: (event: string, payload: unknown) => unknown },
  inputId: string,
  hooks?: SendHooks,
): void {
  hooks?.onBeforeWrite?.({
    inputId,
    generation: 1,
    beforeLeafId: null,
    beforeEntryCount: 0,
    startedAt: Date.now(),
  });
  session.emit("user_message_accepted", { inputId });
}

function finishTurn(
  session: { emit: (event: string, payload: unknown) => unknown },
  text?: string,
): void {
  if (text !== undefined) session.emit("event", { kind: "text_delta", content: text });
  session.emit("event", { kind: "result", content: "" });
}

function seedWorkspace(
  base: string,
  root: string,
  id: string,
  messages: Message[],
  opts: {
    name?: string;
    agents?: ReturnType<typeof savedAgent>[];
    aside?: AsideState;
    createdAt?: number;
  } = {},
): void {
  saveWorkspace(base, {
    id,
    name: opts.name ?? "Main",
    project: "repo",
    hostId: "local",
    cwd: root,
    createdAt: opts.createdAt ?? 1000,
    agents: opts.agents ?? [savedAgent("a-main", "Allen", root)],
    messages,
    ...(opts.aside ? { aside: opts.aside } : {}),
  });
}

function seedMsg(
  id: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return { id, kind: "agent", agentId: "a-main", content, timestamp, status: "done", ...extra };
}

function findUserMessage(aside: Workspace, content: string) {
  return aside.messages.find((m) => m.kind === "user" && m.content === content);
}

function testMsg(
  id: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return { id, kind: "agent", agentId: null, content, timestamp, status: "done", ...extra };
}

function agentInfo(
  id: string,
  name: string,
  model: string,
  avatar: string,
  color: string,
  isDefault = false,
): AgentInfo {
  return { id, name, model, avatar, color, isDefault };
}

function mockCodexAuth(): void {
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
    cliAvailable: true,
    authenticated: true,
    status: "authenticated",
    accountType: "apiKey",
    checkedAt: Date.now(),
  });
}

type SendAsideParams = Parameters<AsideHub["sendAside"]>[0];
type AdvisorSpec = NonNullable<SendAsideParams["advisors"]>[number];

function sendAside(hub: AsideHub, content: string, opts: Partial<SendAsideParams> = {}) {
  return hub.sendAside({
    parentWorkspaceId: "ws-parent",
    anchorMessageId: "m-anchor",
    content,
    ...opts,
  });
}

function advisorSpec(model: string, extra: Partial<AdvisorSpec> = {}): AdvisorSpec {
  return { name: "Claimed", model, avatar: "c", color: "#000", ...extra };
}

function piModels(...ids: string[]) {
  return ids.map((id) => ({ id, label: id, backend: "pi" as const }));
}

function armGatedSession(
  session: FakeSession,
  opts: { collect?: boolean; gateEvery?: boolean } = {},
) {
  const envelopes: PromptEnvelope[] = [];
  let release: (() => void) | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let calls = 0;
  (session as unknown as HostSessionHandle).send = async (
    input: string | PromptEnvelope,
    hooks?: SendHooks,
  ) => {
    calls += 1;
    const envelope = envelopeOf(input);
    if (opts.collect !== false) envelopes.push(envelope);
    session.isRunning = true;
    acceptSend(session, envelope.inputId, hooks);
    if (opts.gateEvery || calls === 1) {
      markStarted();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return { disposition: "started" };
  };
  return {
    envelopes,
    started,
    releaseFirst: () => release?.(),
  };
}

const tempDir = testDirectory;

function attachAnchorImage(aside: Workspace, content = "png-ok", name = "anchor.png"): string {
  const uploads = tempDir("yaat-aside-uploads-");
  fs.writeFileSync(path.join(uploads, name), content);
  aside.aside!.anchor.images = [{ name, url: `/files/${name}` }];
  return uploads;
}

function mockPrepareAttachments(
  session: unknown,
  corrupt?: (img: { path: string; name: string }) => boolean,
): void {
  (session as { prepareAttachments: unknown }).prepareAttachments = (
    images: Array<{ path: string; name: string }>,
  ) => {
    for (const img of images) {
      if (corrupt?.(img)) throw new Error(`Invalid attachment image MIME: ${img.name}`);
    }
    return {
      attachmentIds: images.map((i) => path.basename(i.path)),
      promptPrefix: "[attached]\n",
    };
  };
}

function makePriorAside(
  family: ReturnType<typeof makeFamily>,
  opts: {
    id?: string;
    agentName?: string;
    model?: string;
    avatar?: string;
    color?: string;
    conclusion?: string;
    withMessages?: boolean;
    anchorId?: string;
  } = {},
) {
  const priorAside = new Workspace(
    opts.id ?? "ws-aside-prior",
    "Prior aside",
    "proj",
    family.host.id,
    "/tmp",
    family.hosts,
    { ...workspaceCallbacks },
    undefined,
    undefined,
    {
      parentWorkspaceId: family.parent.id,
      anchorMessageId: opts.anchorId ?? "m-anchor-0",
      anchor: {
        messageId: opts.anchorId ?? "m-anchor-0",
        author: "Agent",
        content: "old anchor",
      },
      advisors: {},
    },
  );
  const priorAdvisor = priorAside.addAgent(
    opts.agentName ?? "Perseus",
    opts.model ?? "gpt-5.5",
    opts.avatar ?? "p",
    opts.color ?? "#222",
    { backend: "codex" },
    undefined,
    { announce: false },
  );
  if (opts.withMessages !== false) {
    priorAside.messages.push(
      {
        id: "prior-u",
        kind: "user",
        agentId: null,
        content: "old question",
        timestamp: 1,
        status: "done",
      },
      {
        id: "prior-r",
        kind: "agent",
        agentId: priorAdvisor.id,
        replyTo: "prior-u",
        content: opts.conclusion ?? "Prior aside conclusion text",
        timestamp: 2,
        status: "done",
      },
    );
  }
  family.registry.add(priorAside);
  return { priorAside, priorAdvisor };
}

function carryFromPrior(aside: Workspace, advisorId: string, priorAsideId: string): void {
  aside.aside!.advisors[advisorId] = {
    agentId: advisorId,
    presetName: "Perseus",
    readOnlyEnforcement: "hard",
    carriedFromAsideId: priorAsideId,
    carriedFromMessageId: "prior-r",
    carriedTimestamp: 2,
  };
}

describe("read-only session enforcement", () => {
  const panelTool = (name: string) => ({
    tier: "core" as const,
    access: "write" as const,
    name,
    description: name,
    shape: {},
    handler: () => Promise.resolve("ok"),
  });
  it("configures Codex threads with read-only sandbox, advisor instructions, and no dynamicTools", async () => {
    const dir = testDirectory("yaat-aside-codex-");
    const transport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => transport };

    const session = new CodexSession({
      cwd: dir,
      backend: "codex",
      model: "openai-codex/gpt-5.4",
      readOnly: true,
    });
    session.setPanelTools({ instructions: "Panel notes", tools: [panelTool("ask_questions")] });

    const receipt = await session.send("Review this diff");
    expect(receipt).toBeUndefined();

    const startCall = transport.sent.find(
      (r): r is { id: number | string; method: string; params?: unknown } =>
        "method" in r && r.method === "thread/start",
    );
    expect(startCall).toBeDefined();
    const params = startCall!.params as Record<string, unknown>;
    expect(params.sandbox).toBe("read-only");
    expect(params.dynamicTools).toBeUndefined();
    expect(String(params.developerInstructions)).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);

    await session.dispose();
  });

  it("launches Pi read-only sessions with --tools allowlist, YAAT_READ_ONLY=1, and zero panel tools", async () => {
    const dir = testDirectory("yaat-aside-pi-");
    let capturedOptions: { args: string[]; env: NodeJS.ProcessEnv } | undefined;

    let expectedSessionId = "pi-ro-1";
    class MockPiRpc extends EventEmitter {
      call(command: string) {
        if (command === "get_state") {
          return Promise.resolve({
            sessionId: expectedSessionId,
            sessionFile: `${dir}/pi-ro-1.jsonl`,
            thinkingLevel: "low",
            model: { provider: "openai", id: "gpt-5.4" },
          });
        }
        if (command === "get_available_models") return Promise.resolve({ models: [] });
        if (command === "get_commands") return Promise.resolve({ commands: [] });
        if (command === "get_available_thinking_levels")
          return Promise.resolve({ levels: ["low"] });
        return Promise.resolve({});
      }
      shutdown() {
        return Promise.resolve();
      }
      sendExtensionUIResponse() {
        return Promise.resolve();
      }
    }

    const session = new PiSession(
      {
        cwd: dir,
        dataDir: dir,
        backend: "pi",
        model: "openai/gpt-5.4",
        readOnly: true,
        piArgs: ["--tools", "read", "--no-tools", "--tools=bash", "--custom-flag"],
        piBridgeExtensionPath: __filename,
      },
      {
        rpcFactory: (opts) => {
          const env = opts.env ?? {};
          const args = opts.args ?? [];
          const idIdx = args.indexOf("--session-id");
          if (idIdx >= 0 && args[idIdx + 1]) expectedSessionId = args[idIdx + 1];
          capturedOptions = { args, env };
          const rpc = new MockPiRpc() as unknown as PiRpcClient;
          const key = env.YAAT_PANEL_KEY ?? "";
          const token = env.YAAT_PANEL_TOKEN ?? "";
          const port = Number(env.YAAT_PANEL_PORT);
          const client = PanelSocket.connect(port, key, token);
          client.read((frame) => {
            if ((frame as { kind?: string }).kind === "toolset") {
              expect((frame as { tools: unknown[] }).tools).toEqual([]);
              expect((frame as { instructions: string }).instructions).toBe(
                READ_ONLY_ADVISOR_INSTRUCTIONS,
              );
              client.send({
                kind: "ready",
                report: {
                  ownerToolNames: [],
                  quotaProviders: [],
                  requiredExtensionsRegistered: false,
                  subagentsSessionId: null,
                },
              });
              setImmediate(() => client.close());
            }
          });
          return rpc;
        },
      },
    );

    session.setPanelTools({
      instructions: "Should not leak",
      tools: [panelTool("finish_task")],
    });

    await session.ensureStarted();
    expect(capturedOptions).toBeDefined();
    expect(capturedOptions!.args.filter((a) => a === "--tools")).toHaveLength(1);
    expect(capturedOptions!.args).not.toContain("--no-tools");
    expect(capturedOptions!.args).not.toContain("--tools=bash");
    expect(capturedOptions!.args).toContain("--custom-flag");
    const toolsFlagIdx = capturedOptions!.args.indexOf("--tools");
    expect(toolsFlagIdx).toBeGreaterThan(-1);
    expect(capturedOptions!.args[toolsFlagIdx + 1]).toBe(READ_ONLY_PI_TOOLS.join(","));
    expect(capturedOptions!.env.YAAT_READ_ONLY).toBe("1");
    expect(capturedOptions!.env.YAAT_PI_SUBAGENTS_ROOT).toBeUndefined();

    await session.dispose();
  });

  it("blocks non-read-only tools and filters active tools in pi-extension when YAAT_READ_ONLY=1", async () => {
    const server = createServer((socket) => {
      socket.on("data", () => {});
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    onTestFinished(async () => {
      await once(server.close(), "close");
    });

    for (const [name, value] of Object.entries({
      YAAT_READ_ONLY: "1",
      PI_SUBAGENT_CHILD: undefined,
      YAAT_PANEL_PORT: String((server.address() as AddressInfo).port),
      YAAT_PANEL_KEY: "ro-key",
      YAAT_PANEL_TOKEN: "ro-token",
    })) {
      vi.stubEnv(name, value);
    }

    const hooks = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
    let active = ["read", "bash", "edit", "write", "grep", "tool_search", "finish_task"];
    const registered = new Map<string, { name: string }>();
    const pi = {
      registerCommand: () => {},
      events: { on: () => () => {} },
      on: (name: string, fn: (e: unknown, ctx: unknown) => unknown) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
      },
      getAllTools: () => [...registered.values()],
      getActiveTools: () => active,
      setActiveTools: (names: string[]) => {
        active = names;
      },
      registerTool: (t: { name: string }) => {
        registered.set(t.name, t);
      },
    } as unknown as ExtensionAPI;

    await createToolSearchExtension()(pi);
    piExtension(pi);

    const ctx = {
      sessionManager: { getSessionId: () => "s1", getHeader: () => ({}) },
      modelRegistry: {},
      model: {
        api: "openai-responses",
        compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true },
      },
    };
    for (const fn of hooks.get("session_start") ?? []) fn({}, ctx);

    const options = {
      selectedTools: ["read", "bash", "edit", "grep", "find", "ls", "tool_search", "finish_task"],
      sections: {} as Record<string, string>,
    };
    for (const fn of hooks.get("before_agent_start") ?? []) {
      await fn(
        {
          type: "before_agent_start",
          messageType: "user",
          prompt: "hi",
          systemPromptOptions: options,
        },
        ctx,
      );
    }
    expect(options.selectedTools).toEqual(["read", "grep", "find", "ls"]);

    const toolCallHandlers = hooks.get("tool_call") ?? [];
    const results = toolCallHandlers.map((fn) =>
      fn(
        { type: "tool_call", toolCallId: "tc1", toolName: "bash", input: { command: "rm -rf /" } },
        ctx,
      ),
    );
    expect(results).toContainEqual({
      block: true,
      reason: "Read-only aside session: only read, grep, find, ls tools are allowed.",
    });

    const readResults = toolCallHandlers.map((fn) =>
      fn(
        { type: "tool_call", toolCallId: "tc2", toolName: "read", input: { path: "README.md" } },
        ctx,
      ),
    );
    expect(readResults.every((r) => !(r as { block?: boolean } | undefined)?.block)).toBe(true);

    for (const fn of hooks.get("session_shutdown") ?? []) fn({}, ctx);
  });
});

describe("aside-context pure helpers", () => {
  const agents = new Map<string, AgentInfo>([
    ["a1", agentInfo("a1", "Perseus", "m1", "p.jpg", "#ccc", true)],
    ["a2", agentInfo("a2", "Laffey", "m2", "l.jpg", "#d8a")],
    ["a3", agentInfo("a3", "Shorekeeper", "m3", "s.jpg", "#7df")],
  ]);

  const aside = {
    parentWorkspaceId: "ws-parent",
    anchorMessageId: "m-anchor",
    anchor: {
      messageId: "m-anchor",
      author: "Allen",
      content: "We should cache tokens in localStorage.",
      replyToContent: "How should we store tokens?",
    },
    advisors: {},
  };

  it("derives seen message IDs only from accepted inputs and excludes error/rejected inputs", () => {
    const messages: Message[] = [
      testMsg("u1", "Turn 1", 1, {
        kind: "user",
        queuedFor: "a1",
        aside: { fanout: "f1", index: 0, included: ["ext-1"] },
      }),
      testMsg("r1", "Reply 1", 2, { agentId: "a1", replyTo: "u1" }),
      testMsg("u-err", "Failed turn", 3, {
        kind: "user",
        queuedFor: "a1",
        status: "error",
        aside: { fanout: "f2", index: 0, included: ["ext-should-not-count"] },
      }),
      testMsg("u-unknown", "Unknown turn", 4, {
        kind: "user",
        queuedFor: "a1",
        status: "outcome_unknown",
        aside: { fanout: "f3", index: 0, included: ["ext-also-not-seen"] },
      }),
    ];

    const seen = computeSeenMessageIds(messages, "a1");
    expect(seen).toEqual(new Set(["u1", "ext-1", "r1"]));
  });

  it("builds first-prompt context with carry-forward, anchor, collapsed fanout turns, and streaming notice, then delta catch-up on follow-up", () => {
    const messages: Message[] = [
      testMsg("div-1", "Perseus · Laffey · blind parallel", 1, {
        kind: "system",
        asideDivider: {
          kind: "parallel",
          advisorNames: ["Perseus", "Laffey"],
          advisorIds: ["a1", "a2"],
        },
      }),
      testMsg("u1-p", "Check security", 2, {
        kind: "user",
        queuedFor: "a1",
        aside: { fanout: "f1", index: 0, included: [] },
      }),
      testMsg("u1-l", "Check security", 3, {
        kind: "user",
        queuedFor: "a2",
        aside: { fanout: "f1", index: 1, included: [] },
      }),
      testMsg("r1-p", "XSS risk with localStorage.", 4, { agentId: "a1", replyTo: "u1-p" }),
      testMsg("r1-l", "Still checking CSRF...", 5, {
        agentId: "a2",
        replyTo: "u1-l",
        status: "streaming",
      }),
    ];

    const first = buildAsidePrompt({
      aside,
      messages,
      agents,
      targetAgentId: "a3",
      userText: "Synthesize this",
      carryForwardReply: { content: "Earlier I recommended HttpOnly cookies.", timestamp: 0 },
    });

    expect(first.included).toEqual(["u1-p", "r1-p"]);
    expect(first.prompt).toContain("[Prior aside conclusion (your own previous reply)]:");
    expect(first.prompt).toContain("Earlier I recommended HttpOnly cookies.");
    expect(first.prompt).toContain("[Anchored message context]:");
    expect(first.prompt).toContain("User prompt:\nHow should we store tokens?");
    expect(first.prompt).toContain("Allen:\nWe should cache tokens in localStorage.");
    expect(first.prompt).toContain("You:\nCheck security");
    expect(first.prompt).toContain("Perseus:\nXSS risk with localStorage.");
    expect(first.prompt).toContain("(Laffey still replying — omitted)");
    expect(first.prompt).not.toContain("Still checking CSRF...");
    expect(first.prompt.endsWith("Synthesize this")).toBe(true);

    messages[4] = { ...messages[4], status: "done", content: "Also need SameSite=Strict." };
    const followup = buildAsidePrompt({
      aside,
      messages,
      agents,
      targetAgentId: "a1",
      userText: "What do you think of Laffey's point?",
    });

    expect(followup.included).toEqual(["r1-l"]);
    expect(followup.prompt).not.toContain("[Anchored message context]:");
    expect(followup.prompt).not.toContain("You:\nCheck security");
    expect(followup.prompt).toContain("[New aside turns since your last reply]:");
    expect(followup.prompt).toContain("Laffey:\nAlso need SameSite=Strict.");
    expect(followup.prompt).toContain("What do you think of Laffey's point?");
  });

  it("formats handoff transcript in deterministic fanout index order", () => {
    const messages: Message[] = [
      testMsg("u1-p", "Review", 2, {
        kind: "user",
        queuedFor: "a1",
        aside: { fanout: "f1", index: 0, included: [] },
      }),
      testMsg("u1-l", "Review", 3, {
        kind: "user",
        queuedFor: "a2",
        aside: { fanout: "f1", index: 1, included: [] },
      }),
      testMsg("r1-l", "Laffey point", 4, { agentId: "a2", replyTo: "u1-l" }),
      testMsg("r1-p", "Perseus point", 5, { agentId: "a1", replyTo: "u1-p" }),
    ];

    const handoff = formatAsideTranscriptForHandoff(aside, messages, agents);
    const pIdx = handoff.indexOf("Perseus:\nPerseus point");
    const lIdx = handoff.indexOf("Laffey:\nLaffey point");
    expect(pIdx).toBeGreaterThan(-1);
    expect(lIdx).toBeGreaterThan(pIdx);
  });
});

describe("Workspace handoff and bundle quote", () => {
  function makeHandoffWs(
    opts: {
      turnCount?: number;
      callbacks?: WorkspaceCallbacks;
      name?: string;
      avatar?: string;
      color?: string;
      handoff?: boolean;
    } = {},
  ) {
    const callbacks = opts.callbacks ?? workspaceCallbacks;
    const dir = testDirectory("yaat-aside-handoff-");
    const host = new FakeHost();
    const ws = new Workspace(
      "ws-1",
      "Main",
      "proj",
      host.id,
      dir,
      workspaceRegistry(host),
      callbacks,
    );
    const agent = ws.addAgent(
      opts.name ?? "Perseus",
      "gpt-5.4",
      opts.avatar ?? "p.jpg",
      opts.color ?? "#ccc",
      { backend: "codex" },
      undefined,
      opts.handoff === false
        ? undefined
        : {
            announceText: "Perseus joined · from aside",
            handoff: {
              asideId: "ws-aside-1",
              text: "Aside summary",
              turnCount: opts.turnCount ?? 2,
            },
          },
    );
    return { ws, agent, entry: ws.agents.get(agent.id)! };
  }

  it("keeps handoff if send is rejected before write claim and clears it only after persistWriteClaim", async () => {
    const updated: AgentInfo[] = [];
    const { ws, agent, entry } = makeHandoffWs({
      turnCount: 2,
      callbacks: {
        ...workspaceCallbacks,
        onAgentUpdated: (_wsId, agent) => updated.push(agent),
      },
    });
    const session = entry.session;

    session.send = (): Promise<SendReceipt> =>
      Promise.resolve({ disposition: "rejected", error: "transient" });
    await ws.sendMessage("First attempt", agent.id);
    expect(entry.info.handoff).toEqual({
      asideId: "ws-aside-1",
      text: "Aside summary",
      turnCount: 2,
    });

    let sentPrompt = "";
    session.send = (input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt> => {
      sentPrompt = typeof input === "string" ? input : input.text;
      hooks?.onBeforeWrite?.({
        inputId: typeof input === "string" ? "i1" : input.inputId,
        generation: 1,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      return Promise.resolve({ disposition: "started" });
    };

    await ws.sendMessage("Please apply the fix", agent.id);
    expect(sentPrompt).toContain("[Handoff from Aside (2 turns)]:\nAside summary");
    expect(sentPrompt).toContain("Please apply the fix");
    expect(entry.info.handoff).toBeUndefined();
    expect(updated.some((a) => a.id === agent.id && a.handoff === undefined)).toBe(true);

    const userRows = ws.messages.filter((m) => m.kind === "user");
    expect(userRows.at(-1)?.content).toBe("Please apply the fix");
  });

  it("sends handoff seed once when a 2nd message queues before 1st write-claim and never double-prepends on retry", async () => {
    const { ws, agent, entry } = makeHandoffWs({ turnCount: 2 });
    const session = entry.session as unknown as FakeSession;
    session.on("event", (e: { kind: string }) => {
      if (e.kind === "result") session.isRunning = false;
    });

    let releaseFirst!: () => void;
    const sentInputs: string[] = [];
    let attemptNum = 0;
    (session as unknown as HostSessionHandle).send = async (
      input: string | PromptEnvelope,
      hooks?: SendHooks,
    ): Promise<SendReceipt> => {
      attemptNum += 1;
      const text = typeof input === "string" ? input : input.text;
      const inputId = typeof input === "string" ? `i-${attemptNum}` : input.inputId;
      if (attemptNum === 1) {
        // Retryable rejection before write-claim must not mutate queuedEnvelope or double-prepend later.
        return { disposition: "rejected", retryable: true, error: "busy" };
      }
      if (attemptNum === 2) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      sentInputs.push(text);
      session.isRunning = true;
      acceptSend(session, inputId, hooks);
      return { disposition: "started" };
    };

    // Start message 1 (gets retryable rejection, retries via dequeueNext and pauses before onBeforeWrite).
    const firstSend = ws.sendMessage("First message", agent.id);
    await vi.waitFor(() => {
      expect(releaseFirst).toBeTypeOf("function");
    });

    // Queue message 2 while message 1 has not yet crossed write-claim.
    await ws.sendMessage("Second message", agent.id);
    expect(entry.info.handoff).toBeDefined();

    // Release message 1, settle its turn, and wait for message 2 to dispatch.
    releaseFirst();
    await firstSend;
    session.emit("event", { kind: "result", content: "" });
    await vi.waitFor(() => {
      expect(sentInputs).toHaveLength(2);
    });

    expect(sentInputs[0]).toContain("[Handoff from Aside (2 turns)]:\nAside summary");
    expect(sentInputs[0].match(/\[Handoff from Aside/g)).toHaveLength(1);
    expect(sentInputs[0]).toContain("First message");
    expect(sentInputs[1]).not.toContain("[Handoff from Aside");
    expect(sentInputs[1]).toBe("Second message");
    expect(entry.info.handoff).toBeUndefined();
  });

  it("keeps handoff seed for 2nd message when 1st message is rejected before write-claim", async () => {
    const { ws, agent, entry } = makeHandoffWs({ turnCount: 3 });
    const session = entry.session as unknown as FakeSession;

    let rejectFirst!: () => void;
    const sentInputs: string[] = [];
    let callNum = 0;
    (session as unknown as HostSessionHandle).send = async (
      input: string | PromptEnvelope,
      hooks?: SendHooks,
    ): Promise<SendReceipt> => {
      callNum += 1;
      const text = typeof input === "string" ? input : input.text;
      const inputId = typeof input === "string" ? `i-${callNum}` : input.inputId;
      if (callNum === 1) {
        await new Promise<void>((resolve) => {
          rejectFirst = resolve;
        });
        return { disposition: "rejected", error: "denied before write" };
      }
      sentInputs.push(text);
      session.isRunning = true;
      acceptSend(session, inputId, hooks);
      return { disposition: "started" };
    };

    const firstSend = ws.sendMessage("First message", agent.id);
    await vi.waitFor(() => {
      expect(rejectFirst).toBeTypeOf("function");
    });

    await ws.sendMessage("Second message", agent.id);
    rejectFirst();
    await firstSend;

    await vi.waitFor(() => {
      expect(sentInputs).toHaveLength(1);
    });
    expect(sentInputs[0]).toContain("[Handoff from Aside (3 turns)]:\nAside summary");
    expect(sentInputs[0]).toContain("Second message");
    expect(entry.info.handoff).toBeUndefined();
  });

  it("formats bundled aside quote prompts and attaches structured forwardRef", async () => {
    const { ws, agent } = makeHandoffWs({
      name: "Allen",
      avatar: "a.jpg",
      color: "#8ab",
      handoff: false,
    });
    const session = ws.agents.get(agent.id)!.session;

    let sentPrompt = "";
    session.send = (input: string | PromptEnvelope): Promise<SendReceipt> => {
      sentPrompt = typeof input === "string" ? input : input.text;
      return Promise.resolve({ disposition: "started" });
    };

    const quoteSource = (
      messageId: string,
      agentId: string,
      agentName: string,
      agentAvatar: string,
      content: string,
    ) => ({ workspaceId: "ws-aside-1", messageId, agentId, agentName, agentAvatar, content });
    await ws.sendMessage("Apply both suggestions", agent.id, undefined, {
      workspaceId: "ws-aside-1",
      asideId: "ws-aside-1",
      anchorMessageId: "m-anchor",
      anchorPreview: "Cache tokens in localStorage",
      messageId: "r-1",
      agentId: "adv-1",
      content: "Use HttpOnly cookies.",
      sources: [
        quoteSource("r-1", "adv-1", "Perseus", "p.jpg", "Use HttpOnly cookies."),
        quoteSource("r-2", "adv-2", "Shorekeeper", "s.jpg", "Also add CSRF token."),
      ],
    });

    expect(sentPrompt).toContain('[Aside review of "Cache tokens in localStorage"]');
    expect(sentPrompt).toContain("— Perseus:\nUse HttpOnly cookies.");
    expect(sentPrompt).toContain("— Shorekeeper:\nAlso add CSRF token.");
    expect(sentPrompt).toContain("Apply both suggestions");

    const userRow = ws.messages.find((m) => m.kind === "user");
    expect(userRow?.forwardRef?.asideId).toBe("ws-aside-1");
    expect(userRow?.forwardRef?.anchorMessageId).toBe("m-anchor");
    expect(userRow?.forwardRef?.fromAgent).toBe("Aside");
    expect(userRow?.forwardRef?.sources).toHaveLength(2);
    expect(userRow?.forwardRef?.preview).toBe(
      "Perseus: Use HttpOnly cookies. · Shorekeeper: Also add CSRF token.",
    );

    // Single-source aside bundle quote omits redundant "<Name>: " from preview
    // because the header already labels "Aside · <Name>".
    await ws.sendMessage("Apply Allen's suggestion", agent.id, undefined, {
      messageId: "r-allen",
      agentId: "adv-allen",
      content: "**一句话总结**",
      workspaceId: "ws-aside-1",
      asideId: "ws-aside-1",
      anchorMessageId: "m-anchor",
      anchorPreview: "Original answer",
      sources: [
        {
          workspaceId: "ws-aside-1",
          messageId: "r-allen",
          agentId: "adv-allen",
          agentName: "Allen",
          agentAvatar: "a.jpg",
          content: "**一句话总结**",
        },
      ],
    });
    const singleUserRow = ws.messages.filter((m) => m.kind === "user").at(-1);
    expect(singleUserRow?.forwardRef?.fromAgent).toBe("Allen");
    expect(singleUserRow?.forwardRef?.preview).toBe("**一句话总结**");
  });
});

describe("Server aside lifecycle & protocol isolation", () => {
  const createdDirs: string[] = [];
  const activeServers = new Set<Server>();
  const activeClients = new Set<{ terminate(): void }>();
  let savedHome: string | undefined;

  afterEach(async () => {
    try {
      for (const socket of activeClients) socket.terminate();
      activeClients.clear();
      for (const server of activeServers) await server.close();
    } finally {
      activeServers.clear();
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      for (const dir of createdDirs.splice(0)) {
        closeHistory(dir);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });

  function sendRpc(
    client: Awaited<ReturnType<typeof connectClient>>,
    payload: Record<string, unknown>,
  ) {
    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const prevCount = client.all("aside_result").length;
    client.send({ ...payload, requestId });
    return vi.waitFor(
      () => {
        const matches = client.all("aside_result").slice(prevCount);
        const hit = matches.find((f) => (f as { requestId?: string }).requestId === requestId);
        if (!hit) throw new Error(`Waiting for aside_result ${requestId}`);
        return hit as {
          type: "aside_result";
          requestId: string;
          ok: boolean;
          asideId?: string;
          newAgentId?: string;
          newAgentName?: string;
          error?: string;
        };
      },
      { timeout: 4000 },
    );
  }

  function rpcAside(
    client: Awaited<ReturnType<typeof connectClient>>,
    parentWorkspaceId: string,
    anchorMessageId: string,
    content: string,
    opts: { advisors?: unknown[]; targetAgentIds?: string[] } = {},
  ) {
    return sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId,
      anchorMessageId,
      content,
      ...opts,
    });
  }

  function agentByModel<T extends { model?: string }>(agents: T[], model: string): T {
    return agents.find((a) => a.model === model)!;
  }

  async function nextCreatedAside(client: Awaited<ReturnType<typeof connectClient>>) {
    return (await client.next("aside_created")) as {
      aside: {
        id: string;
        aside?: { advisoryReadOnly?: boolean };
        agents: Array<{
          id: string;
          name: string;
          model?: string;
          avatar?: string;
          color?: string;
        }>;
      };
    };
  }

  async function nextMessagesPage(client: Awaited<ReturnType<typeof connectClient>>) {
    return (await client.next("workspace_messages")) as {
      workspaceId: string;
      messages: Message[];
      hasMore: boolean;
      before: number | null;
    };
  }

  interface SentRecord {
    agentId: string;
    text: string;
    config: SessionConfig;
    model: string;
    attachmentIds?: string[];
  }

  function bootServerDirs(prefix: string) {
    savedHome = process.env.HOME;
    vi.spyOn(console, "log").mockImplementation(() => {});
    mockCodexAuth();
    return serverDirs(prefix);
  }

  function serverDirs(prefix: string) {
    return serverDirectories(prefix, (d) => createdDirs.push(d));
  }

  async function connect(port: number) {
    const client = await connectClient(port);
    activeClients.add(client.socket);
    return client;
  }

  async function startServer(base: string, web: string) {
    const server = new Server(0, base, web);
    activeServers.add(server);
    const port = await server.listening;
    const client = await connect(port);
    return { server, port, client };
  }

  function installFakeSessions(sent: SentRecord[] = []) {
    const sessionsByAgentId = new Map<string, FakeSession>();
    const register = (id: string, config: SessionConfig): HostSessionHandle => {
      const session = Object.assign(new FakeSession(config), {
        setRoutedModel: (model: string, effort?: string) => {
          session.setModel(model, effort, false);
          return Promise.resolve();
        },
      });
      session.abort = () => {
        session.isRunning = false;
      };
      session.on("event", (e: { kind: string }) => {
        if (e.kind === "result") session.isRunning = false;
      });
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const envelope = envelopeOf(input);
        sent.push({
          agentId: id,
          text: envelope.text,
          config: session.getState().config,
          model: config.model ?? "",
          attachmentIds: typeof input === "string" ? undefined : input.attachmentIds,
        });
        session.sent.push(envelope.text);
        session.isRunning = true;
        acceptSend(session, envelope.inputId, hooks);
        return Promise.resolve({ disposition: "started" });
      };
      sessionsByAgentId.set(id, session);
      return session;
    };
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
      register(id, state.config),
    );
    return sessionsByAgentId;
  }

  async function waitDone(
    client: Awaited<ReturnType<typeof connectClient>>,
    asideId: string,
    n: number,
  ): Promise<void> {
    await vi.waitFor(() => {
      const done = client
        .all("message_done")
        .filter((f) => (f as { workspaceId?: string }).workspaceId === asideId);
      expect(done.length).toBeGreaterThanOrEqual(n);
    });
  }

  async function waitAsideAgents(
    client: Awaited<ReturnType<typeof connectClient>>,
    match: (a: { name: string; model: string }) => boolean,
    label: string,
  ) {
    return vi.waitFor(
      () => {
        const hit = client
          .all("workspace_updated")
          .map(
            (f) =>
              f as unknown as {
                workspace: {
                  agents: Array<{ id: string; name: string; model: string; avatar: string }>;
                };
              },
          )
          .find((f) => f.workspace?.agents?.some(match));
        if (!hit) throw new Error(`Waiting for workspace_updated with ${label}`);
        return hit.workspace.agents;
      },
      { timeout: 4000 },
    );
  }

  it("supports parallel fanout, mid-aside invite, carry-forward, atomic open_workspace, ws-router guards, promote, and cascade archive/delete", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-srv-");
    const wsId = "ws-main";
    const anchorMsgId = "m-anchor-1";
    const promptMsgId = "m-user-0";

    seedWorkspace(
      base,
      root,
      wsId,
      [
        seedMsg(promptMsgId, "How should we design auth?", 1001, { kind: "user", agentId: null }),
        seedMsg(anchorMsgId, "Store JWT in localStorage.", 1002, { replyTo: promptMsgId }),
        seedMsg("m-anchor-2", "Second main reply.", 1003, { replyTo: promptMsgId }),
      ],
      { agents: [savedAgent("a-main", "Perseus", root)] },
    );
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { port, client } = await startServer(base, web);

    // 1. Create an aside with 2 parallel advisors.
    const res1 = await rpcAside(client, wsId, anchorMsgId, "Review this decision", {
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "antigravity-acp/gemini-3-flash", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(res1.ok).toBe(true);
    const asideId = res1.asideId!;
    expect(asideId).toMatch(/^ws-aside-/);

    const createdAside = (await nextCreatedAside(client)).aside;
    expect(createdAside.id).toBe(asideId);
    expect(createdAside.aside?.advisoryReadOnly).toBe(true);
    expect(createdAside.agents).toHaveLength(2);
    // Identity is server-resolved: claimed preset names are not honored for unbound models.
    expect(createdAside.agents.every((a) => isAsideGuestName(a.name))).toBe(true);

    const [perseusAgent, laffeyAgent] = createdAside.agents;
    const perseusSession = sessionsByAgentId.get(perseusAgent.id)!;
    const laffeySession = sessionsByAgentId.get(laffeyAgent.id)!;
    expect(perseusSession.getState().config.readOnly).toBe(true);
    expect(laffeySession.getState().config.readOnly).toBe(true);

    finishTurn(perseusSession, "Avoid localStorage for JWT.");
    finishTurn(laffeySession, "Use HttpOnly cookies instead.");

    await waitDone(client, asideId, 4);

    // 2. Reject nesting aside inside an aside.
    const nestedErr = await rpcAside(client, asideId, anchorMsgId, "Nested?");
    expect(nestedErr.ok).toBe(false);
    expect(nestedErr.error).toContain("nested");

    // 3. Reject mutating workspace WS commands directed at an aside.
    const errBefore = client.all("error").length;
    client.send({ type: "send_message", workspaceId: asideId, content: "direct send" });
    await vi.waitFor(() => {
      expect(client.all("error").length).toBeGreaterThan(errBefore);
    });

    // 4. Mid-aside @Shorekeeper mention adds Shorekeeper with a "joined" divider & prior turns.
    const resJoin = await rpcAside(client, wsId, anchorMsgId, "@Shorekeeper please weigh in");
    expect(resJoin.ok).toBe(true);
    const shorekeeperPrompt = sent.at(-1)!.text;
    expect(shorekeeperPrompt).toContain("[Aside discussion so far]:");
    expect(shorekeeperPrompt).toContain(`${perseusAgent.name}:\nAvoid localStorage for JWT.`);
    expect(shorekeeperPrompt).toContain(`${laffeyAgent.name}:\nUse HttpOnly cookies instead.`);

    const shorekeeperEntry = [...sessionsByAgentId.entries()].find(
      ([id]) => id !== perseusAgent.id && id !== laffeyAgent.id && id !== "a-main",
    )!;
    finishTurn(shorekeeperEntry[1], "Agreed with both.");
    await waitDone(client, asideId, 6);

    // 5. Carry-forward on a second aside for Perseus (carryForward default true) vs Laffey (carryForward: false).
    const res2 = await rpcAside(client, wsId, "m-anchor-2", "Check second reply", {
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        {
          name: "Laffey",
          model: "antigravity-acp/gemini-3-flash",
          avatar: "l.jpg",
          color: "#d8a",
          carryForward: false,
        },
      ],
    });
    expect(res2.ok).toBe(true);
    const lastTwo = sent.slice(-2);
    expect(lastTwo[0].text).toContain(
      "[Prior aside conclusion (your own previous reply)]:\nAvoid localStorage for JWT.",
    );
    expect(lastTwo[1].text).not.toContain("[Prior aside conclusion");

    // 6. open_workspace returns atomic parent + asides frames; init separates workspaces vs asides.
    client.send({ type: "open_workspace", workspaceId: wsId });
    const wsMsgs = await client.next("workspace_messages");
    const openFrame = wsMsgs as {
      workspaceId: string;
      asides?: Array<{ workspaceId: string; messages: Message[] }>;
    };
    expect(openFrame.workspaceId).toBe(wsId);
    expect(openFrame.asides?.some((a) => a.workspaceId === asideId)).toBe(true);
    const asideOpen = openFrame.asides!.find((a) => a.workspaceId === asideId)!;
    expect(asideOpen.messages.some((m) => m.asideDivider?.kind === "parallel")).toBe(true);
    expect(asideOpen.messages.some((m) => m.asideDivider?.kind === "joined")).toBe(true);
    expect(asideOpen.messages.find((m) => m.asideDivider?.kind === "parallel")?.content).toContain(
      "blind parallel",
    );
    expect(asideOpen.messages.find((m) => m.asideDivider?.kind === "joined")?.content).toContain(
      "joined · read 3 above",
    );

    // 7. Reconnect client gets separate workspaces and asides in init (asides never enter workspaces).
    const client2 = await connect(port);
    const init2 = client2.init as {
      workspaces: Array<{ id: string }>;
      asides: Array<{ id: string }>;
    };
    const initWsIds = init2.workspaces.map((w) => w.id);
    const initAsideIds = init2.asides.map((a) => a.id);
    expect(initWsIds).toContain(wsId);
    expect(initWsIds).not.toContain(asideId);
    expect(initWsIds).not.toContain(res2.asideId!);
    expect(initAsideIds).toContain(asideId);
    expect(initAsideIds).toContain(res2.asideId!);

    // 7b. Collapse is client-local now: the retired aside_set_collapsed op
    // is unknown to the server, and load_messages on asideId still works.
    client.send({ type: "aside_set_collapsed", asideId, collapsed: true });
    await vi.waitFor(() => {
      const errors = client.all("error").map((f) => (f as { message?: string }).message ?? "");
      expect(errors.some((m) => m.includes("aside_set_collapsed"))).toBe(true);
    });
    client.send({ type: "load_messages", workspaceId: asideId });
    const asideMsgsFrame = await vi.waitFor(
      () => {
        const hit = client
          .all("workspace_messages")
          .find((f) => (f as { workspaceId?: string }).workspaceId === asideId);
        if (!hit) throw new Error("Waiting for aside workspace_messages");
        return hit as { workspaceId: string; messages: Message[] };
      },
      { timeout: 3000 },
    );
    expect(asideMsgsFrame.messages.length).toBeGreaterThan(0);

    // 8. Promote the first advisor from aside1 into parent and freeze aside1.
    const promoteRes = await sendRpc(client, {
      type: "aside_promote",
      asideId,
      agentId: perseusAgent.id,
    });
    expect(promoteRes.ok).toBe(true);
    expect(promoteRes.newAgentName).toBe(perseusAgent.name);
    expect(promoteRes.newAgentId).toBeDefined();

    // Send a message to the promoted co-worker and verify handoff is consumed once write-claimed.
    client.send({
      type: "send_message",
      workspaceId: wsId,
      target: promoteRes.newAgentId,
      content: "Implement the fix now",
    });
    const promotedSession = sessionsByAgentId.get(promoteRes.newAgentId!)!;
    await vi.waitFor(() => {
      expect(promotedSession.sent.some((t) => t.includes("[Handoff from Aside ("))).toBe(true);
    });
    finishTurn(promotedSession, "Done.");
    await vi.waitFor(() => expect(promotedSession.isRunning).toBe(false));
    expect(
      openFrame.asides &&
        client
          .all("new_message")
          .some((f) =>
            String((f as { message?: { content?: string } }).message?.content ?? "").includes(
              "joined the team · from aside",
            ),
          ),
    ).toBe(true);

    const frozenSend = await rpcAside(client, wsId, anchorMsgId, "Can we keep chatting?");
    expect(frozenSend.ok).toBe(false);
    expect(frozenSend.error).toContain("frozen");

    // Finish any still-running advisor turns: archiving now refuses a busy family.
    for (const s of sessionsByAgentId.values()) {
      if (!s.isRunning) continue;
      finishTurn(s, "Wrapped up.");
    }
    await waitDone(client, res2.asideId!, 4);

    // 8b. Archiving parent cascades to child asides.
    client.send({ type: "archive_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const archivedIds = client
        .all("workspace_archived")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(archivedIds).toContain(wsId);
      expect(archivedIds).toContain(asideId);
      expect(archivedIds).toContain(res2.asideId!);
    });

    // 9. Deleting parent workspace cascades and deletes child asides.
    client.send({ type: "delete_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const deletedIds = client
        .all("workspace_deleted")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(deletedIds).toContain(wsId);
      expect(deletedIds).toContain(asideId);
      expect(deletedIds).toContain(res2.asideId!);
    });
  });

  it("paginates aside history past 200 messages and hydrates full untruncated bundle quote content from disk", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-pag-");
    const wsId = "ws-main";
    const asideId = "ws-aside-long";
    const anchorMsgId = "m-anchor";
    const fullEarlyReply =
      "Perseus full detailed security finding: " +
      "never persist bearer tokens in localStorage because any XSS payload can exfiltrate them across origins; prefer HttpOnly SameSite=Strict cookies.";
    expect(fullEarlyReply.length).toBeGreaterThan(140);

    seedWorkspace(base, root, wsId, [seedMsg(anchorMsgId, "Store tokens in localStorage", 1000)]);

    const asideMessages: Message[] = [
      seedMsg("u-0", "Initial review", 1001, {
        kind: "user",
        agentId: null,
        queuedFor: "adv-a",
        aside: { fanout: "f0", index: 0, included: [] },
      }),
      seedMsg("r-early", fullEarlyReply, 1002, { agentId: "adv-a", replyTo: "u-0" }),
    ];
    for (let i = 1; i <= 105; i++) {
      const ts = 1000 + i * 10;
      asideMessages.push(
        seedMsg(`u-${i}`, `Follow-up ${i}`, ts, {
          kind: "user",
          agentId: null,
          queuedFor: "adv-b",
        }),
        seedMsg(`r-${i}`, `Laffey reply ${i}`, ts + 1, { agentId: "adv-b", replyTo: `u-${i}` }),
      );
    }

    seedWorkspace(base, root, asideId, asideMessages, {
      name: "Main · Aside",
      createdAt: 1001,
      agents: [savedAgent("adv-a", "Perseus", root), savedAgent("adv-b", "Laffey", root)],
      aside: {
        parentWorkspaceId: wsId,
        anchorMessageId: anchorMsgId,
        anchor: {
          messageId: anchorMsgId,
          author: "Allen",
          content: "Store tokens in localStorage",
        },
        advisors: {
          "adv-a": { agentId: "adv-a", presetName: "Perseus", readOnlyEnforcement: "hard" },
          "adv-b": { agentId: "adv-b", presetName: "Laffey", readOnlyEnforcement: "hard" },
        },
      },
    });
    saveIndex(base, [wsId, asideId]);

    const sent: SentRecord[] = [];
    installFakeSessions(sent);

    const { client } = await startServer(base, web);

    // Latest 200-message page omits r-early and signals hasMore: true.
    client.send({ type: "load_messages", workspaceId: asideId, limit: 200 });
    const page1 = await nextMessagesPage(client);
    expect(page1.workspaceId).toBe(asideId);
    expect(page1.messages).toHaveLength(200);
    expect(page1.hasMore).toBe(true);
    expect(page1.messages.some((m) => m.id === "r-early")).toBe(false);

    // Paginating with before returns older messages including r-early.
    client.send({
      type: "load_messages",
      workspaceId: asideId,
      before: page1.messages[0].timestamp,
      limit: 200,
    });
    const page2 = await nextMessagesPage(client);
    expect(page2.workspaceId).toBe(asideId);
    expect(page2.hasMore).toBe(false);
    expect(page2.messages.some((m) => m.id === "r-early")).toBe(true);

    // Sending a bundle quote with truncated preview for Perseus hydrates the full untruncated reply.
    const initAside = (
      client.init as {
        asides: Array<{ id: string; aside: AsideInfo }>;
      }
    ).asides.find((a) => a.id === asideId)!;
    const perseusPreview = initAside.aside.lastReplyByAdvisor.Perseus.preview;
    expect(perseusPreview.length).toBeLessThan(fullEarlyReply.length);

    client.send({
      type: "send_message",
      workspaceId: wsId,
      content: "Implement both recommendations",
      quote: {
        workspaceId: asideId,
        asideId,
        anchorMessageId: anchorMsgId,
        anchorPreview: "Store tokens in localStorage",
        messageId: "r-early",
        agentId: "adv-a",
        content: perseusPreview,
        sources: [
          {
            workspaceId: asideId,
            messageId: "r-early",
            agentId: "adv-a",
            agentName: "Perseus",
            content: perseusPreview,
          },
          {
            workspaceId: asideId,
            messageId: "r-105",
            agentId: "adv-b",
            agentName: "Laffey",
            content: "Laffey reply 105",
          },
        ],
      },
    });

    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThan(0);
    });
    expect(sent[0].text).toContain(`— Perseus:\n${fullEarlyReply}`);
    expect(sent[0].text).toContain("— Laffey:\nLaffey reply 105");
  });

  it("preserves archived aside turnCount, latestPreview, and lastReplyByAdvisor across server restart", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-arch-");
    const wsId = "ws-main";
    const anchorMsgId = "m-anchor";
    seedWorkspace(base, root, wsId, [seedMsg(anchorMsgId, "Anchor text", 1001)]);
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { server: server1, port: port1, client: client1 } = await startServer(base, web);

    const created = await rpcAside(client1, wsId, anchorMsgId, "Review auth plan", {
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "antigravity-acp/gemini-3-flash", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(created.ok).toBe(true);
    const asideId = created.asideId!;
    const createdAside = await nextCreatedAside(client1);
    for (const a of createdAside.aside.agents) {
      const s = sessionsByAgentId.get(a.id)!;
      finishTurn(s, `${a.name} final conclusion`);
    }
    await waitDone(client1, asideId, 4);

    client1.send({ type: "archive_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const archived = client1
        .all("workspace_archived")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(archived).toContain(asideId);
    });

    const beforeRestartClient = await connect(port1);
    const beforeInfo = (
      beforeRestartClient.init as { asides: Array<{ id: string; aside: AsideInfo }> }
    ).asides.find((a) => a.id === asideId)!.aside;
    expect(beforeInfo.turnCount).toBe(3);
    expect(beforeInfo.latestPreview).toContain("final conclusion");
    expect(Object.keys(beforeInfo.lastReplyByAdvisor).sort()).toEqual(
      createdAside.aside.agents.map((a) => a.name).sort(),
    );
    expect(Object.keys(beforeInfo.lastReplyByModel).sort()).toEqual([
      "antigravity-acp/gemini-3-flash",
      "gpt-5.4",
    ]);
    expect(beforeInfo.lastReplyByModel["gpt-5.4"].model).toBe("gpt-5.4");
    const flashAgent = createdAside.aside.agents[1];
    expect(beforeInfo.lastReplyByModel["antigravity-acp/gemini-3-flash"].agentAvatar).toBe(
      flashAgent.avatar,
    );
    expect(beforeInfo.lastReplyByModel["antigravity-acp/gemini-3-flash"].agentColor).toBe(
      flashAgent.color,
    );

    client1.socket.terminate();
    beforeRestartClient.socket.terminate();
    await server1.close();

    // Restart server on the same data dir; archived messages are NOT loaded on startup.
    const { client: client2 } = await startServer(base, web);
    const afterInfo = (
      client2.init as { asides: Array<{ id: string; aside: AsideInfo }> }
    ).asides.find((a) => a.id === asideId)!.aside;

    expect(afterInfo.turnCount).toBe(beforeInfo.turnCount);
    expect(afterInfo.latestPreview).toBe(beforeInfo.latestPreview);
    expect(afterInfo.lastReplyByAdvisor).toEqual(beforeInfo.lastReplyByAdvisor);
    expect(afterInfo.lastReplyByModel).toEqual(beforeInfo.lastReplyByModel);
  });

  it("includes anchored image context and prepared attachments on first aside prompt only", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-img-");
    const uploadsDir = yaatLayout(base).uploadsDir;
    fs.mkdirSync(uploadsDir, { recursive: true });
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(path.join(uploadsDir, "shot.png"), pngHeader);

    const wsId = "ws-main";
    const userImgMsgId = "m-user-img";
    const anchorMsgId = "m-agent-img";
    seedWorkspace(base, root, wsId, [
      seedMsg(userImgMsgId, "Check this layout bug", 1001, {
        kind: "user",
        agentId: null,
        images: [{ name: "shot.png", url: "/uploads/shot.png" }],
      }),
      seedMsg(anchorMsgId, "Looks like flex wrapping", 1002, { replyTo: userImgMsgId }),
    ]);
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { client } = await startServer(base, web);

    const res = await rpcAside(client, wsId, anchorMsgId, "Is flex wrapping the real issue?", {
      advisors: [
        { name: "Perseus", model: "anthropic/claude-sonnet-4-5", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "gpt-5.4", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(res.ok).toBe(true);
    const asideId = res.asideId!;
    const createdAside = await nextCreatedAside(client);
    const perseus = agentByModel(createdAside.aside.agents, "anthropic/claude-sonnet-4-5");
    const laffey = createdAside.aside.agents.find((a) => a.model === "gpt-5.4")!;

    const perseusSend1 = sent.find((e) => e.agentId === perseus.id)!;
    expect(perseusSend1.text).toContain("[Attached images: shot.png]");
    expect(perseusSend1.attachmentIds).toEqual(["shot.png"]);

    const laffeySend1 = sent.find((e) => e.agentId === laffey.id)!;
    expect(laffeySend1.text).toContain("[Attached images: shot.png]");
    expect(laffeySend1.text).toContain("[User attached image(s). Use the Read tool to view:");
    expect(laffeySend1.text).toContain("shot.png");

    // Finish first turn and send follow-up -> second turn does not re-attach anchor images.
    finishTurn(sessionsByAgentId.get(perseus.id)!, "Confirmed.");
    await waitDone(client, asideId, 2);

    const followup = await rpcAside(client, wsId, anchorMsgId, "And padding?", {
      targetAgentIds: [perseus.id],
    });
    expect(followup.ok).toBe(true);
    const perseusSend2 = sent.filter((e) => e.agentId === perseus.id).at(-1)!;
    expect(perseusSend2.attachmentIds).toBeUndefined();
    expect(perseusSend2.text).not.toContain("[Attached images:");
  });

  it("keys Continue carry-forward strictly by modelId across different personas and does not cross-carry different models with the same persona name", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-model-carry-");
    const wsId = "ws-main";
    seedWorkspace(base, root, wsId, [
      seedMsg("m-1", "First anchor", 1001),
      seedMsg("m-2", "Second anchor", 1002),
    ]);
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { client } = await startServer(base, web);

    // Aside 1: Ayanami runs antigravity-acp/gemini-4-carbon; Perseus runs gpt-5.4.
    const res1 = await rpcAside(client, wsId, "m-1", "Check auth", {
      advisors: [
        advisorSpec("antigravity-acp/gemini-4-carbon", {
          name: "Ayanami",
          avatar: "avatars/Ayanami.jpg",
          color: "#A5B4FC",
        }),
        advisorSpec("gpt-5.4", {
          name: "Perseus",
          avatar: "avatars/Perseus.jpg",
          color: "#C0C0C0",
        }),
      ],
    });
    expect(res1.ok).toBe(true);
    const created1 = await nextCreatedAside(client);
    const ayanami = agentByModel(created1.aside.agents, "antigravity-acp/gemini-4-carbon");
    const perseus1 = created1.aside.agents.find((a) => a.model === "gpt-5.4")!;

    finishTurn(sessionsByAgentId.get(ayanami.id)!, "Carbon says use CSRF double-submit.");
    finishTurn(sessionsByAgentId.get(perseus1.id)!, "GPT-5.4 says use SameSite=Lax.");

    await waitDone(client, created1.aside.id, 4);

    // Aside 2: Shorekeeper runs antigravity-acp/gemini-4-carbon (different persona name!),
    // while Perseus runs gpt-6-astra (same persona name as Aside 1's Perseus, different model!).
    const res2 = await rpcAside(client, wsId, "m-2", "Follow up on anchor 2", {
      advisors: [
        advisorSpec("antigravity-acp/gemini-4-carbon", {
          name: "Shorekeeper",
          avatar: "avatars/Shorekeeper.jpg",
          color: "#7DD3FC",
        }),
        advisorSpec("gpt-6-astra", {
          name: "Perseus",
          avatar: "avatars/Perseus.jpg",
          color: "#C0C0C0",
        }),
      ],
    });
    expect(res2.ok).toBe(true);
    const created2 = await nextCreatedAside(client);
    const shorekeeper2 = agentByModel(created2.aside.agents, "antigravity-acp/gemini-4-carbon");
    const perseus2 = created2.aside.agents.find((a) => a.model === "gpt-6-astra")!;

    const shorekeeperPrompt = sent.find((s) => s.agentId === shorekeeper2.id)!.text;
    const perseus2Prompt = sent.find((s) => s.agentId === perseus2.id)!.text;

    expect(shorekeeperPrompt).toContain(
      "[Prior aside conclusion (your own previous reply)]:\nCarbon says use CSRF double-submit.",
    );
    expect(perseus2Prompt).not.toContain("[Prior aside conclusion");
    expect(perseus2Prompt).not.toContain("GPT-5.4 says use SameSite=Lax.");
  });

  it("resolves @carbon and @gemini-4-carbon mentions to available models with unused preset personas", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-mention-model-");
    const presetToml = (
      name: string,
      avatar: string,
      color: string,
      model: string,
      effort?: string,
    ) =>
      `[[agent_presets]]\nname = "${name}"\navatar = "${avatar}"\ncolor = "${color}"\nmodel = "${model}"${effort ? `\neffort = "${effort}"` : ""}`;
    fs.writeFileSync(
      path.join(base, "config.toml"),
      `[pi]\n\n${presetToml("ProReviewer", "avatars/Perseus.jpg", "#AABBCC", "antigravity-acp/gemini-3-pro", "high")}\n\n${presetToml("Code Reviewer", "avatars/Laffey.jpg", "#D8A0D8", "antigravity-acp/gemini-4-hydrogen")}\n`,
    );

    vi.stubEnv("AGY_ACP_BIN", process.execPath);
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      ...["gemini-4-carbon", "gemini-4-hydrogen", "gemini-3-pro"].map((modelId) => ({
        id: `antigravity-acp/${modelId}`,
        provider: "antigravity-acp",
        modelId,
      })),
      {
        id: "google-ai-ultra/gemini-4-carbon",
        provider: "google-ai-ultra",
        modelId: "gemini-4-carbon",
      },
    ]);

    const wsId = "ws-main";
    seedWorkspace(base, root, wsId, [
      seedMsg("m-1", "Anchor 1", 1001),
      seedMsg("m-2", "Anchor 2", 1002),
    ]);
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { client } = await startServer(base, web);

    // 1. @carbon resolves to antigravity-acp/gemini-4-carbon with a disjoint guest persona (never stealing bound presets).
    const res1 = await rpcAside(client, wsId, "m-1", "@carbon please inspect this");
    expect(res1.ok).toBe(true);
    const created1 = await nextCreatedAside(client);
    expect(created1.aside.agents).toHaveLength(1);
    const carbonAdvisor = created1.aside.agents[0];
    expect(carbonAdvisor.model).toBe("antigravity-acp/gemini-4-carbon");
    expect(isAsideGuestName(carbonAdvisor.name)).toBe(true);
    expect(carbonAdvisor.name).not.toBe("ProReviewer");
    expect(carbonAdvisor.name).not.toBe("Code Reviewer");

    finishTurn(sessionsByAgentId.get(carbonAdvisor.id)!, "Carbon inspection result.");
    await waitDone(client, created1.aside.id, 2);

    // 2. @gemini-4-hydrogen in the same aside picks a DIFFERENT unused preset persona.
    const resJoin = await rpcAside(client, wsId, "m-1", "@gemini-4-hydrogen compare with @pro");
    expect(resJoin.ok).toBe(true);
    const updated1Agents = await waitAsideAgents(
      client,
      (a) => a.model === "antigravity-acp/gemini-4-hydrogen",
      "hydrogen advisor",
    );
    const hydrogenAdvisor = agentByModel(updated1Agents, "antigravity-acp/gemini-4-hydrogen");
    const proAdvisor = updated1Agents.find((a) => a.model === "antigravity-acp/gemini-3-pro")!;
    expect(hydrogenAdvisor).toBeDefined();
    expect(hydrogenAdvisor.name).not.toBe(carbonAdvisor.name);
    expect(hydrogenAdvisor.avatar).toMatch(/^avatars\//);
    // @pro matched the preset explicitly bound to antigravity-acp/gemini-3-pro.
    expect(proAdvisor).toBeDefined();
    expect(proAdvisor.name).toBe("ProReviewer");

    // 3. New aside mentioning @gemini-4-carbon reuses the prior persona for that modelId and carries forward!
    const res2 = await rpcAside(client, wsId, "m-2", "@gemini-4-carbon check anchor 2");
    expect(res2.ok).toBe(true);
    const created2 = await nextCreatedAside(client);
    const carbonAdvisor2 = created2.aside.agents[0];
    expect(carbonAdvisor2.model).toBe("antigravity-acp/gemini-4-carbon");
    expect(carbonAdvisor2.name).toBe(carbonAdvisor.name);
    const prompt2 = sent.find((p) => p.agentId === carbonAdvisor2.id)!.text;
    expect(prompt2).toContain(
      "[Prior aside conclusion (your own previous reply)]:\nCarbon inspection result.",
    );

    // 4. Multi-word preset name (@Code Reviewer) resolves cleanly without truncating at the space.
    const resMulti = await rpcAside(client, wsId, "m-2", "@Code Reviewer please double check this");
    expect(resMulti.ok).toBe(true);
    const updated2Agents = await waitAsideAgents(
      client,
      (a) => a.name === "Code Reviewer",
      "Code Reviewer",
    );
    const multiWordAdvisor = updated2Agents.find((a) => a.name === "Code Reviewer");
    expect(multiWordAdvisor).toBeDefined();
    expect(multiWordAdvisor!.model).toBe("antigravity-acp/gemini-4-hydrogen");
  });

  it("enforces done-only acceptance, failed-Turn-1 anchor retention, guest pool cap, and joined-divider routing", () => {
    const aside: AsideState = {
      parentWorkspaceId: "ws-main",
      anchorMessageId: "m-anchor",
      anchor: { messageId: "m-anchor", author: "Lead", content: "Anchor body" },
      advisors: {},
    };
    const agents = new Map<string, AgentInfo>([
      ["a1", agentInfo("a1", "Perseus", "openai-codex/gpt-6.2-sol", "p.jpg", "#ccc", true)],
      ["a2", agentInfo("a2", "Shorekeeper", "openai-codex/gpt-6.2-astra", "s.jpg", "#7dd")],
    ]);

    const messages: Message[] = [
      testMsg("u1", "First try", 1, { kind: "user", queuedFor: "a1" }),
      testMsg("r1", "ACP error -32602", 2, { agentId: "a1", replyTo: "u1", status: "error" }),
      testMsg("u2", "Second try", 3, { kind: "user", queuedFor: "a2" }),
      testMsg("r2", "Unconfirmed output", 4, {
        agentId: "a2",
        replyTo: "u2",
        status: "outcome_unknown",
      }),
    ];

    expect(isAcceptedAsideReply(messages[1])).toBe(false);
    expect(isAcceptedAsideReply(messages[3])).toBe(false);
    expect(countAsideTurns(messages)).toBe(0);
    const summary = computeAsideSummary(messages, [...agents.values()]);
    expect(summary.turnCount).toBe(0);
    expect(summary.lastReplyByAdvisor).toEqual({});
    expect(summary.lastReplyByModel).toEqual({});

    const retry = buildAsidePrompt({
      aside,
      messages,
      agents,
      targetAgentId: "a1",
      userText: "Retry please",
      carryForwardReply: { content: "Prior conclusion", timestamp: 0 },
    });
    expect(retry.prompt).toContain("[Prior aside conclusion (your own previous reply)]:");
    expect(retry.prompt).toContain("[Anchored message context]:");
    expect(retry.prompt).not.toContain("Unconfirmed output");
    expect(retry.prompt).not.toContain("ACP error");

    const handoff = formatAsideTranscriptForHandoff(aside, messages, agents);
    expect(handoff).not.toContain("ACP error");
    expect(handoff).not.toContain("Unconfirmed output");

    const withJoin: Message[] = [
      ...messages,
      testMsg("d-join", "Shorekeeper joined", 5, {
        kind: "system",
        asideDivider: { kind: "joined", advisorNames: ["Shorekeeper"], advisorIds: ["a2"] },
      }),
    ];
    expect(defaultAsideTargetId(withJoin, [...agents.values()])).toBe("a2");

    const boundPreset = (name: string, model: string, effort: string, color: string) => ({
      name,
      avatar: `avatars/${name}.jpg`,
      color,
      model,
      effort,
    });
    const boundPresets = [
      boundPreset("Shorekeeper", "openai-codex/gpt-6.2-astra", "high", "#7DD3FC"),
      boundPreset("Perseus", "openai-codex/gpt-6.2-sol", "medium", "#C0C0C0"),
    ];
    const parentAgents = [
      {
        name: "Allen",
        model: "antigravity-acp/gemini-4-carbon",
        avatar: "avatars/Allen.jpg",
        color: "#8AB4F8",
      },
    ];
    const resolvePersona = (
      modelId: string,
      usedNames: Set<string>,
      priorHint?: Parameters<typeof resolveAsidePersona>[0]["priorHint"],
    ) =>
      resolveAsidePersona({
        modelId,
        parentAgents,
        presets: boundPresets,
        usedNames,
        ...(priorHint ? { priorHint } : {}),
      });
    const rParent = resolvePersona("antigravity-acp/gemini-4-carbon", new Set());
    expect(rParent).toMatchObject({
      kind: "resolved",
      persona: { name: "Allen", source: "parent" },
    });

    const g1 = resolvePersona("xai/grok-4.7", new Set(), {
      agentName: "Shorekeeper",
      agentAvatar: "avatars/Shorekeeper.jpg",
      agentColor: "#7DD3FC",
    });
    expect(g1.kind).toBe("resolved");
    if (g1.kind === "resolved") {
      expect(isAsideGuestName(g1.persona.name)).toBe(true);
      expect(g1.persona.defaultEffort).toBeUndefined();
    }

    const allGuestsUsed = new Set(ASIDE_GUEST_POOL.map((g) => g.name));
    expect(resolvePersona("deepseek/deepseek-v4-pro", allGuestsUsed)).toEqual({
      kind: "exhausted",
      limit: ASIDE_GUEST_LIMIT,
    });
  });
});

describe("WorkspaceRegistry unified routing (Commit 3 regressions)", () => {
  const lowCatalog = () => [{ id: "gpt-5.4", effortLevels: ["low"] }];
  it("routes ui_dialog_response to an aside workspace via registry.any", async () => {
    const { aside, advisor, registry } = makeFamily({
      catalog: lowCatalog,
    });
    const respond = vi.fn(() => "ok" as never);
    aside.respondToUiDialog = respond;
    const { router } = makeRouter(registry);
    router.handleMessage({} as never, {
      type: "ui_dialog_response",
      workspaceId: aside.id,
      agentId: advisor.id,
      processGeneration: 1,
      requestId: "dlg-1",
      value: "yes",
    });
    expect(respond).toHaveBeenCalledWith(
      advisor.id,
      1,
      "dlg-1",
      expect.objectContaining({ requestId: "dlg-1", value: "yes" }),
    );
    await Promise.resolve();
  });

  it("routes cancel_subagent to an aside workspace via registry.any", () => {
    const { aside, advisor, registry } = makeFamily({
      catalog: lowCatalog,
    });
    const cancel = vi.fn(async () => {});
    aside.cancelSubagent = cancel;
    const { router } = makeRouter(registry);
    router.handleMessage({} as never, {
      type: "cancel_subagent",
      workspaceId: aside.id,
      agentId: advisor.id,
      taskId: "task-1",
    });
    expect(cancel).toHaveBeenCalledWith(advisor.id, "task-1");
  });

  it("modelsChanged refreshes aside advisor effortLevels", () => {
    let catalog: Array<{ id: string; effortLevels?: string[] }> = [
      { id: "gpt-5.4", effortLevels: ["low"] },
    ];
    const { aside, advisor, registry } = makeFamily({ catalog: () => catalog });
    const { hub, broadcastAgentUpdated, broadcastUI } = makeWorkspaceHub(registry);
    const previous = [{ id: "gpt-5.4", effortLevels: ["low"] }] as never;
    catalog = [{ id: "gpt-5.4", effortLevels: ["low", "high"] }];
    hub.modelsChanged(previous, catalog as never);
    expect(broadcastUI).toHaveBeenCalledWith(expect.objectContaining({ type: "models_update" }));
    expect(broadcastAgentUpdated).toHaveBeenCalledWith(
      aside.id,
      expect.objectContaining({ id: advisor.id, effortLevels: ["low", "high"] }),
    );
  });

  it("onAgentIdle refreshes quota and broadcasts workspace_updated for an aside, root-only PR/workerIdle", () => {
    const { parent, parentAgent, aside, advisor, registry } = makeFamily({
      catalog: lowCatalog,
    });
    const { hub, broadcastUI, quotaRefresh, requestPrRefresh, workerIdle } =
      makeWorkspaceHub(registry);
    const callbacks = hub.makeCallbacks(aside.id);
    callbacks.onAgentIdle!(aside.id, advisor.id);
    expect(quotaRefresh).toHaveBeenCalledWith({ force: false, providers: ["openai"] });
    const updated = broadcastUI.mock.calls
      .map(([frame]) => frame as { type?: string; workspace?: { id?: string } })
      .find((f) => f.type === "workspace_updated");
    expect(updated?.workspace?.id).toBe(aside.id);
    expect(requestPrRefresh).not.toHaveBeenCalled();
    expect(workerIdle).not.toHaveBeenCalled();

    quotaRefresh.mockClear();
    broadcastUI.mockClear();
    const rootCallbacks = hub.makeCallbacks(parent.id);
    rootCallbacks.onAgentIdle!(parent.id, parentAgent.id);
    expect(requestPrRefresh).toHaveBeenCalled();
    expect(workerIdle).toHaveBeenCalledWith(parent);
    expect(quotaRefresh).toHaveBeenCalled();
  });
});

describe("aside family lifecycle (Commit 4 regressions)", () => {
  it("sealChildrenOf cancels timers/retries/caches and seals every child aside via the project host", async () => {
    const { host, hosts, parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    const {
      hub: asideHub,
      cancelRetries,
      clearRuntimeCaches,
      residency,
    } = makeAsideHub(registry, hosts);
    const { hub } = makeWorkspaceHub(registry, asideHub);
    const session = aside.agents.get(advisor.id)!.session as FakeSession;
    session.isRunning = true;
    await hub.projectHost().sealWorkspaceChildren!(parent);
    expect(residency.cancel).toHaveBeenCalledWith(aside.id);
    expect(cancelRetries).toHaveBeenCalledWith(aside);
    expect(clearRuntimeCaches).toHaveBeenCalledWith(aside);
    expect(host.destroyed).toContain(advisor.id);
  });

  it("archive_workspace is refused while an aside is busy, and sweepArchives respects aside activity/family idle", () => {
    const { parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    const { router, broadcastError, archive } = makeRouter(registry);
    aside.messages.push(
      testMsg("m-stream", "working", 2, { agentId: advisor.id, status: "streaming" }),
    );
    router.handleMessage({} as never, {
      type: "archive_workspace",
      workspaceId: parent.id,
    });
    expect(broadcastError).toHaveBeenCalledWith("Workspace is still busy");
    expect(archive).not.toHaveBeenCalled();

    aside.messages.find((m) => m.id === "m-stream")!.status = "done";
    router.handleMessage({} as never, {
      type: "archive_workspace",
      workspaceId: parent.id,
    });
    expect(archive).toHaveBeenCalledWith(parent);

    // Sweep: parent activity refreshed by aside turns keeps it out of the sweep.
    const dir = tempDir("yaat-aside-sweep-");
    const residency = new HistoryResidency(dir, registry, () => {});
    const swept: Workspace[] = [];
    const twoDaysAgo = Date.now() - 2 * 86400_000;
    parent.lastActivityAt = twoDaysAgo;
    aside.lastActivityAt = Date.now();
    residency.sweepArchives(1, (ws) => swept.push(ws));
    expect(swept).toEqual([parent]);
    swept.length = 0;
    aside.messages.push(
      testMsg("m-stream-2", "working again", 3, { agentId: advisor.id, status: "streaming" }),
    );
    residency.sweepArchives(1, (ws) => swept.push(ws));
    expect(swept).toEqual([]);
  });

  it("advisor turn completion refreshes parent lastActivityAt", () => {
    const { parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    const { hub } = makeWorkspaceHub(registry);
    const old = Date.now() - 2 * 86400_000;
    parent.lastActivityAt = old;
    aside.lastActivityAt = Date.now() - 1000;
    hub.makeCallbacks(aside.id).onAgentIdle!(aside.id, advisor.id);
    expect(parent.lastActivityAt).toBeGreaterThanOrEqual(aside.lastActivityAt);
    expect(parent.lastActivityAt).toBeGreaterThan(old);
  });

  it("project archive and host archiveWorkspace refuse while a child aside is streaming", () => {
    const { parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    aside.messages.push(
      testMsg("m-stream", "working", 2, { agentId: advisor.id, status: "streaming" }),
    );
    expect(parent.isIdle).toBe(true);
    expect(aside.isIdle).toBe(false);
    const { hub } = makeWorkspaceHub(registry);
    expect(hub.projectHost().archiveWorkspace(parent)).toBe(false);
    expect(parent.archivedAt).toBeNull();
    expect(aside.isIdle).toBe(false);

    const dir = tempDir("yaat-aside-project-archive-");
    const manager = new ProjectManager(dir, {
      workspaces: () => [parent],
      workspace: (id: string) => (id === parent.id ? parent : undefined),
      isFamilyIdle: (w: Workspace) => registry.familyIdle(w),
      archiveWorkspace: () => false,
    } as never);
    onTestFinished(() => manager.close());
    const project = manager["store"].create("P", "/tmp/repo");
    parent.projectLink = { projectId: project.id, role: "worker" };
    expect(() => manager.setArchived(project.id, true)).toThrow(/Still busy/);
    expect(manager["store"].get(project.id)?.archivedAt ?? null).toBeNull();
  });

  it("persists parent lastActivityAt refreshed by an aside turn across reopen", async () => {
    const { hosts, parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    const dir = tempDir("yaat-aside-activity-");
    const residency = new HistoryResidency(dir, registry, () => {});
    const { hub } = makeWorkspaceHub(registry, undefined, residency);
    const twoDaysAgo = Date.now() - 2 * 86400_000;
    parent.createdAt = twoDaysAgo;
    parent.lastActivityAt = twoDaysAgo;
    aside.lastActivityAt = Date.now() - 1000;
    residency.flush(parent.id, true);
    residency.saveIndex();
    hub.makeCallbacks(aside.id).onAgentIdle!(aside.id, advisor.id);
    await vi.waitFor(
      () => {
        const saved = loadAll(dir).find((w) => w.id === parent.id);
        expect(saved?.lastActivityAt).toBeGreaterThan(twoDaysAgo + 86400_000);
      },
      { timeout: 4000, interval: 50 },
    );
    await residency.close();
    const reopened = Workspace.fromState(
      loadAll(dir).find((w) => w.id === parent.id)!,
      hosts,
      { ...workspaceCallbacks },
    );
    expect(reopened.lastActivityAt).toBeGreaterThan(twoDaysAgo + 86400_000);
    const freshRegistry = new WorkspaceRegistry();
    freshRegistry.add(reopened);
    const freshResidency = new HistoryResidency(dir, freshRegistry, () => {});
    const swept: Workspace[] = [];
    freshResidency.sweepArchives(1, (ws) => swept.push(ws));
    expect(swept).toEqual([]);
    await freshResidency.close();
  });

  it("strips legacy collapsed from restored aside state on save", () => {
    const { host, hosts, parent } = makeFamily({ anchors: ["m-anchor"] });
    const legacy = { ...asideState(parent.id), collapsed: true };
    const restored = new Workspace(
      "ws-aside-legacy",
      "Aside",
      "proj",
      host.id,
      "/tmp",
      hosts,
      { ...workspaceCallbacks },
      undefined,
      undefined,
      legacy,
    );
    expect(restored.aside).not.toHaveProperty("collapsed");
    expect(restored.getInfo(false).aside).not.toHaveProperty("collapsed");
    expect(restored.getState().aside).not.toHaveProperty("collapsed");
    const reopened = Workspace.fromState({ ...restored.getState(), aside: legacy }, hosts, {
      ...workspaceCallbacks,
    });
    expect(reopened.getInfo(false).aside).not.toHaveProperty("collapsed");
    expect(reopened.getState().aside).not.toHaveProperty("collapsed");
  });

  it("deleteChildrenOf cancels retries/caches, removes disk+registry, and saves the index once", () => {
    const { hosts, parent, aside, registry } = makeFamily({ anchors: ["m-anchor"] });
    const {
      hub: asideHub,
      broadcastUI,
      cancelRetries,
      clearRuntimeCaches,
      residency,
    } = makeAsideHub(registry, hosts);
    asideHub.deleteChildrenOf(parent.id);
    expect(cancelRetries).toHaveBeenCalledWith(aside);
    expect(clearRuntimeCaches).toHaveBeenCalledWith(aside);
    expect(residency.removeState).toHaveBeenCalledWith(aside.id);
    expect(residency.saveIndex).toHaveBeenCalledTimes(1);
    expect(registry.aside(aside.id)).toBeUndefined();
    expect(broadcastUI).toHaveBeenCalledWith({ type: "workspace_deleted", workspaceId: aside.id });
  });

  it("canDispatch is false for an orphan aside without a live parent", () => {
    const { aside, registry } = makeFamily({ anchors: ["m-anchor"] });
    const { hub } = makeWorkspaceHub(registry);
    expect(hub.makeCallbacks(aside.id).canDispatch!(aside)).toBe(true);
    registry.delete("ws-parent");
    expect(hub.makeCallbacks(aside.id).canDispatch!(aside)).toBe(false);
  });

  it("remove_agent unpromotes the matching aside and re-enables aside_send", async () => {
    const { hosts, parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    const promotedAgent = parent.addAgent(
      "Perseus 2",
      "gpt-5.4",
      "p",
      "#222",
      { backend: "codex" },
      undefined,
      { announce: false },
    );
    aside.aside!.promoted = {
      agentId: promotedAgent.id,
      agentName: promotedAgent.name,
      agentAvatar: promotedAgent.avatar,
      promotedAt: Date.now(),
    };
    const { hub: asideHub } = makeAsideHub(registry, hosts);
    const session = aside.agents.get(advisor.id)!.session as FakeSession;
    session.send = ((input: string | PromptEnvelope, hooks?: SendHooks) => {
      session.sent.push(typeof input === "string" ? input : input.text);
      const inputId = typeof input === "string" ? "i" : input.inputId;
      acceptSend(session, inputId, hooks);
      return Promise.resolve({ disposition: "started" } as SendReceipt);
    }) as never;
    await expect(
      sendAside(asideHub, "while frozen", { targetAgentIds: [advisor.id] }),
    ).rejects.toThrow("frozen");

    const { router, broadcastUI, flush } = makeRouter(registry);
    router.handleMessage({} as never, {
      type: "remove_agent",
      workspaceId: parent.id,
      agentId: promotedAgent.id,
    });
    expect(parent.agents.has(promotedAgent.id)).toBe(false);
    expect(aside.aside?.promoted).toBeUndefined();
    expect(flush).toHaveBeenCalledWith(aside.id);
    const updated = broadcastUI.mock.calls
      .map(([frame]) => frame as { type?: string; workspace?: { id?: string } })
      .find((f) => f.type === "workspace_updated" && f.workspace?.id === aside.id);
    expect(updated).toBeDefined();

    const sent = await sendAside(asideHub, "continue after unpromote", {
      targetAgentIds: [advisor.id],
    });
    expect(sent.aside.id).toBe(aside.id);
    expect(session.sent.some((text) => text.includes("continue after unpromote"))).toBe(true);
  });

  it("startup restore deletes orphan asides from disk and registry and logs one line", async () => {
    const savedHome = process.env.HOME;
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    mockCodexAuth();
    const createdDirs: string[] = [];
    const { base, root, web } = serverDirectories("yaat-aside-orphan-", (d) => createdDirs.push(d));
    let server: Server | undefined;
    try {
      const orphanId = "ws-aside-orphan";
      seedWorkspace(
        base,
        root,
        orphanId,
        [
          testMsg("m-queued", "queued before restart", 1001, {
            kind: "user",
            status: "queued",
            queuedFor: "a-orphan-advisor",
          }),
        ],
        {
          name: "Orphan aside",
          agents: [savedAgent("a-orphan-advisor", "Perseus", root)],
          aside: {
            parentWorkspaceId: "ws-missing-parent",
            anchorMessageId: "m-anchor",
            anchor: { messageId: "m-anchor", author: "Agent", content: "anchor" },
            advisors: {},
          },
        },
      );
      saveIndex(base, [orphanId]);

      const sessionsByAgentId = new Map<string, FakeSession>();
      const register = (id: string, config: SessionConfig): HostSessionHandle => {
        const session = new FakeSession(config);
        sessionsByAgentId.set(id, session);
        return session;
      };
      vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
      vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
        register(id, state.config),
      );

      server = new Server(0, base, web);
      await server.listening;
      const registry = server["registry"];
      expect(registry.aside(orphanId)).toBeUndefined();
      expect(loadAll(base).map((w) => w.id)).not.toContain(orphanId);
      expect(logs.some((line) => line.includes("orphan") && line.includes(orphanId))).toBe(true);
      const orphanSession = sessionsByAgentId.get("a-orphan-advisor");
      expect(orphanSession?.sent ?? []).toEqual([]);
    } finally {
      try {
        await server?.close();
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        for (const dir of createdDirs.splice(0)) {
          closeHistory(dir);
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
      }
    }
  });
});

describe("aside routing, validation, and unified set_effort (Commit 5 regressions)", () => {
  it("mixed @existing @new mentions reach both advisors (mentions beat explicit targets)", async () => {
    const { hosts, sessions, aside, advisor, registry } = makeFamily(family5Options);
    const { hub } = makeAsideHub(registry, hosts);
    expect(sessions.get(advisor.id)).toBeDefined();
    await sendAside(hub, "@Perseus @Laffey please both weigh in", { targetAgentIds: [advisor.id] });
    const laffeyAdvisor = [...aside.agents.values()].find((e) => e.info.name === "Laffey")!;
    expect(laffeyAdvisor).toBeDefined();
    expect(sessions.get(advisor.id)!.sent.some((text) => text.includes("both weigh in"))).toBe(
      true,
    );
    expect(
      sessions.get(laffeyAdvisor.info.id)!.sent.some((text) => text.includes("both weigh in")),
    ).toBe(true);
  });

  it("punctuation-stripped mention prefers the existing aside advisor over a parent agent named with the raw token", async () => {
    const { hosts, sessions, aside, advisor, parent, registry } = makeFamily(family5Options);
    parent.addAgent(
      "Perseus!",
      "gpt-5.4",
      "!",
      "#444",
      { backend: "codex", effort: "low" } as never,
      undefined,
      { announce: false },
    );
    const { hub } = makeAsideHub(registry, hosts);
    await sendAside(hub, "@Perseus! weigh in please");
    expect([...aside.agents.keys()]).toEqual([advisor.id]);
    expect(sessions.get(advisor.id)!.sent.some((text) => text.includes("weigh in"))).toBe(true);
  });

  it("unresolved @types/react token keeps explicit targetAgentIds", async () => {
    const { hosts, sessions, advisor, registry } = makeFamily(family5Options);
    const { hub } = makeAsideHub(registry, hosts);
    await sendAside(hub, "@types/react broke the build", { targetAgentIds: [advisor.id] });
    expect(sessions.get(advisor.id)!.sent.some((text) => text.includes("@types/react"))).toBe(true);
  });

  it("rejects invalid spec.effort and strips client-supplied account", async () => {
    const { hosts, parent, registry } = makeFamily(family5Options);
    const { hub } = makeAsideHub(registry, hosts);
    await expect(
      sendAside(hub, "review please", {
        anchorMessageId: "m-anchor-2",
        advisors: [
          {
            name: "BogusEffort",
            model: "gpt-5.5",
            avatar: "b",
            color: "#999",
            effort: "bogus",
            account: "evil-account",
          },
        ],
      }),
    ).rejects.toThrow("gpt-5.5 has no effort bogus");
    expect(registry.findAsideByAnchor(parent.id, "m-anchor-2")).toBeUndefined();

    await sendAside(hub, "review please", {
      anchorMessageId: "m-anchor-2",
      advisors: [
        {
          name: "StripMe",
          model: "gpt-5.5",
          avatar: "s",
          color: "#888",
          effort: "low",
          account: "evil-account",
        },
      ],
    });
    const created = registry.findAsideByAnchor(parent.id, "m-anchor-2")!;
    const stripMe = [...created.agents.values()].find((e) => e.info.model === "gpt-5.5")!;
    expect(stripMe).toBeDefined();
    // Identity is server-resolved (parent persona), never client-claimed.
    expect(stripMe.info.name).not.toBe("StripMe");
    expect(stripMe.info.account).toBeUndefined();
  });

  function setEffort(
    router: WsMessageRouter,
    workspaceId: string,
    agentId: string,
    effort: string,
    requestId?: string,
  ) {
    router.handleMessage({} as never, {
      type: "set_effort",
      workspaceId,
      agentId,
      effort,
      ...(requestId ? { requestId } : {}),
    });
  }

  function armEffort(session: HostSessionHandle) {
    session.setEffort = (level: string) => {
      session.getState().config.effort = level;
    };
    session.getAvailableThinkingLevels = () => ["low", "high"];
  }

  it("serializes concurrent aside_send calls for the same anchor", async () => {
    const { parent, registry } = makeFamily(family5Options);
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const fakeAside = registry.aside("ws-aside-1")!;
    const asideHub = {
      sendAside: async (params: { content: string }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${params.content}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
        order.push(`end:${params.content}`);
        active -= 1;
        return { aside: fakeAside, created: false };
      },
    };
    const { router, sendJson } = makeAsideRouter(registry, asideHub);
    const payload = (content: string, requestId: string) => ({
      type: "aside_send",
      parentWorkspaceId: parent.id,
      anchorMessageId: "m-anchor",
      content,
      requestId,
    });
    router.handleMessage({} as never, payload("first", "r-first"));
    router.handleMessage({} as never, payload("second", "r-second"));
    await vi.waitFor(() => expect(order).toHaveLength(4), { timeout: 4000 });
    expect(maxActive).toBe(1);
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
    const results = sendJson.mock.calls.map(
      ([, frame]) => frame as { type?: string; ok?: boolean; requestId?: string },
    );
    expect(results.filter((f) => f.type === "aside_result").map((f) => f.requestId)).toEqual([
      "r-first",
      "r-second",
    ]);
  });

  it("set_effort works on a root agent and an aside advisor, mutating only the target", () => {
    const { parent, aside, parentAgent, advisor, registry } = makeFamily(family5Options);
    armEffort(parent.agents.get(parentAgent.id)!.session);
    armEffort(aside.agents.get(advisor.id)!.session);
    const { router, broadcastUI, flush, results } = makeRouter(registry, () => false);

    setEffort(router, parent.id, parentAgent.id, "high", "eff-1");
    expect(parent.agents.get(parentAgent.id)!.session.getState().config.effort).toBe("high");
    expect(aside.agents.get(advisor.id)!.session.getState().config.effort).toBe("low");
    expect(results()).toContainEqual(
      expect.objectContaining({
        type: "set_effort_result",
        workspaceId: parent.id,
        agentId: parentAgent.id,
        effort: "high",
        requestId: "eff-1",
        ok: true,
      }),
    );
    expect(flush).toHaveBeenCalledWith(parent.id);
    expect(
      broadcastUI.mock.calls.some(
        ([frame]) =>
          (frame as { type?: string; workspace?: { id?: string } }).type === "workspace_updated" &&
          (frame as { workspace?: { id?: string } }).workspace?.id === parent.id,
      ),
    ).toBe(true);
    expect(parent.messages.some((m) => m.content.includes("/effort"))).toBe(false);

    setEffort(router, aside.id, advisor.id, "high", "eff-2");
    expect(aside.agents.get(advisor.id)!.session.getState().config.effort).toBe("high");
    expect(results()).toContainEqual(
      expect.objectContaining({
        type: "set_effort_result",
        workspaceId: aside.id,
        agentId: advisor.id,
        effort: "high",
        requestId: "eff-2",
        ok: true,
      }),
    );
    expect(flush).toHaveBeenCalledWith(aside.id);
  });

  it("set_effort rejects invalid effort, sealed, archived, and promoted targets cleanly", () => {
    const { parent, aside, advisor, registry } = makeFamily(family5Options);
    armEffort(aside.agents.get(advisor.id)!.session);
    let sealed = false;
    const { router, sendError, results } = makeRouter(registry, () => sealed);
    const attempt = (requestId: string, effort = "bogus") =>
      setEffort(router, aside.id, advisor.id, effort, requestId);

    attempt("bad-effort");
    const bad = results().find((f) => f.requestId === "bad-effort")!;
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("Invalid effort");
    expect(aside.agents.get(advisor.id)!.session.getState().config.effort).toBe("low");

    sealed = true;
    attempt("sealed-1", "high");
    expect(results().find((f) => f.requestId === "sealed-1")).toMatchObject({
      ok: false,
      error: "Project is sealed",
    });
    sealed = false;

    aside.archivedAt = Date.now();
    attempt("archived-1", "high");
    expect(results().find((f) => f.requestId === "archived-1")).toMatchObject({
      ok: false,
      error: "Workspace is archived",
    });
    aside.archivedAt = null;

    aside.aside!.promoted = {
      agentId: "promoted-agent",
      agentName: "Perseus 2",
      agentAvatar: "p",
      promotedAt: Date.now(),
    };
    attempt("promoted-1", "high");
    const promotedResult = results().find((f) => f.requestId === "promoted-1")!;
    expect(promotedResult.ok).toBe(false);
    expect(promotedResult.error).toContain("frozen");
    expect(aside.agents.get(advisor.id)!.session.getState().config.effort).toBe("low");
    expect(parent.agents.size).toBeGreaterThan(0);

    aside.aside!.promoted = undefined;
    setEffort(router, aside.id, advisor.id, "bogus");
    expect(sendError.mock.calls.map(([, message]) => message)).toContainEqual(
      expect.stringContaining("Invalid effort"),
    );
  });

  it("inlines archived asides on the wire only while streaming", () => {
    const { parent, aside, advisor, registry, sessions } = makeFamily(family5Options);
    aside.messages.push(
      testMsg("wire-u1", "Review?", 10, { kind: "user" }),
      testMsg("wire-r1", "Looks fine", 11, { agentId: advisor.id, replyTo: "wire-u1" }),
    );
    const wire = new TranscriptWire("/tmp", registry, { load: () => true } as never);
    aside.archivedAt = Date.now();
    const idleFrame = wire.reply({ type: "load_messages" }, parent) as {
      asides?: Array<{ workspaceId: string }>;
    };
    expect(idleFrame.asides?.map((a) => a.workspaceId) ?? []).not.toContain(aside.id);

    sessions.get(advisor.id)!.isRunning = true;
    const streamingFrame = wire.reply({ type: "load_messages" }, parent) as {
      asides?: Array<{ workspaceId: string }>;
    };
    expect(streamingFrame.asides?.map((a) => a.workspaceId)).toContain(aside.id);
  });

  it("draft aside with only a resolving @mention sends, and an unresolvable mention errors cleanly", async () => {
    const { hub } = hubFamily();
    const sent = await sendAside(hub, "@Laffey please review this", {
      anchorMessageId: "m-anchor-2",
      advisors: [],
    });
    expect(sent.created).toBe(true);
    expect([...sent.aside.agents.values()].map((e) => e.info.name)).toContain("Laffey");

    const family2 = makeFamily(family5Options);
    const { hub: hub2 } = makeAsideHub(family2.registry, family2.hosts);
    await expect(
      sendAside(hub2, "@NobodyHere please review this", {
        anchorMessageId: "m-anchor-2",
        advisors: [],
        parentWorkspaceId: family2.parent.id,
      }),
    ).rejects.toThrow("No advisor matches the @mention");
    expect(family2.registry.findAsideByAnchor(family2.parent.id, "m-anchor-2")).toBeUndefined();
  });

  it("rebuilds a queued aside turn at dispatch when the prior turn fails", async () => {
    const family = makeFamily(family5Options);
    const { aside, advisor, registry, sessions } = family;
    const { priorAside } = makePriorAside(family);
    carryFromPrior(aside, advisor.id, priorAside.id);
    const uploads = attachAnchorImage(aside, "png");

    const { hub } = makeAsideHub(registry, family.hosts, { uploadsDir: uploads });
    const session = sessions.get(advisor.id)!;
    mockPrepareAttachments(session);
    const { envelopes, started, releaseFirst } = armGatedSession(session);

    const first = sendAside(hub, "first question", { targetAgentIds: [advisor.id] });
    await started;
    await sendAside(hub, "second question", { targetAgentIds: [advisor.id] });
    releaseFirst();
    await first;
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "boom" });
    await vi.waitFor(() => expect(envelopes).toHaveLength(2), { timeout: 4000 });
    const second = envelopes[1];
    expect(second.text).toContain("second question");
    expect(second.text).toContain("[Anchored message context]");
    expect(second.text).toContain("[Prior aside conclusion");
    expect(second.text).toContain("Prior aside conclusion text");
    expect(second.attachmentIds).toContain("anchor.png");
  });

  it("caps guests at three per aside and rejects a fourth draft pick or sequential invite", async () => {
    const { family, hub } = hubFamily({
      models: () => piModels("guest-model-1", "guest-model-2", "guest-model-3", "guest-model-4"),
    });
    await expect(
      sendAside(hub, "review", {
        anchorMessageId: "m-anchor-2",
        advisors: [
          advisorSpec("guest-model-1"),
          advisorSpec("guest-model-2"),
          advisorSpec("guest-model-3"),
          advisorSpec("guest-model-4"),
        ],
      }),
    ).rejects.toThrow(/guest limit/);
    expect(family.registry.findAsideByAnchor(family.parent.id, "m-anchor-2")).toBeUndefined();

    const sent = await sendAside(hub, "review", {
      anchorMessageId: "m-anchor-2",
      advisors: [
        advisorSpec("guest-model-1"),
        advisorSpec("guest-model-2"),
        advisorSpec("guest-model-3"),
      ],
    });
    expect(sent.aside.agents.size).toBe(3);
    await expect(hub.inviteAdvisor(sent.aside.id, advisorSpec("guest-model-4"))).rejects.toThrow(
      /guest limit/,
    );
  });

  it("resolves identity server-side against bound and unbound preset names", async () => {
    const { hub } = hubFamily({
      config: () => ({
        presets: [
          { name: "Perseus", avatar: "P", color: "#111", model: "bound-model" },
          { name: "Indomitable", avatar: "avatars/Indomitable.jpg", color: "#222" },
        ],
      }),
      models: () => [{ id: "model-a", label: "model a", backend: "pi" as const }],
    });
    const sent = await sendAside(hub, "review", {
      anchorMessageId: "m-anchor-2",
      advisors: [{ name: "Perseus", model: "model-a", avatar: "evil", color: "#666" }],
    });
    const created = [...sent.aside.agents.values()][0].info;
    expect(created.name).not.toBe("Perseus");
    expect(created.name).not.toBe("Indomitable");
    expect(created.avatar).not.toBe("evil");
    expect(isAsideGuestName(created.name)).toBe(true);
  });

  it("full-draft mention of an already-picked guest routes only to that guest", async () => {
    const { family, hub } = hubFamily({
      models: () => piModels("model-a", "model-b", "model-c"),
    });
    const sent = await sendAside(hub, "@model-b please weigh in", {
      anchorMessageId: "m-anchor-2",
      advisors: [advisorSpec("model-a"), advisorSpec("model-b"), advisorSpec("model-c")],
    });
    expect(sent.aside.agents.size).toBe(3);
    for (const entry of sent.aside.agents.values()) {
      const hit = family.sessions
        .get(entry.info.id)!
        .sent.some((text) => text.includes("please weigh in"));
      expect(hit).toBe(entry.info.model === "model-b");
    }
  });

  it("valid @mention ignores stale targetAgentIds", async () => {
    const { family, hub } = hubFamily();
    await sendAside(hub, "@Perseus hi there", { targetAgentIds: ["gone"] });
    expect(
      family.sessions.get(family.advisor.id)!.sent.some((text) => text.includes("hi there")),
    ).toBe(true);
  });

  it("validates Pi catalog effort in sendAside and inviteAdvisor before unarchiving", async () => {
    const { family, hub } = hubFamily({
      models: () => [
        {
          id: "pi-dynamic",
          label: "pi dynamic",
          backend: "pi" as const,
          effortLevels: ["low", "high"],
        },
      ],
    });
    const spec = {
      name: "X",
      model: "pi-dynamic",
      avatar: "x",
      color: "#000",
      effort: "bogus",
    };
    await expect(
      sendAside(hub, "review", { anchorMessageId: "m-anchor-2", advisors: [spec] }),
    ).rejects.toThrow("pi-dynamic has no effort bogus");
    await expect(hub.inviteAdvisor(family.aside.id, spec)).rejects.toThrow(
      "pi-dynamic has no effort bogus",
    );

    family.aside.archivedAt = Date.now();
    const { router, sendJson } = makeAsideRouter(family.registry, hub);
    router.handleMessage({} as never, {
      type: "aside_invite",
      asideId: family.aside.id,
      advisor: spec,
      requestId: "inv-bogus",
    });
    await vi.waitFor(() => expect(sendJson).toHaveBeenCalled(), { timeout: 4000 });
    expect(family.aside.archivedAt).not.toBeNull();
    const frames = sendJson.mock.calls.map(([, frame]) => frame as Record<string, unknown>);
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "aside_result", ok: false, requestId: "inv-bogus" }),
    );
  });

  it("keeps a prior guest name when both colliding models are mentioned together", async () => {
    const { hub } = hubFamily({
      models: () => piModels("model-a", "model-b"),
    });
    const first = await sendAside(hub, "first", {
      advisors: [{ name: "X", model: "model-a", avatar: "x", color: "#000" }],
    });
    const priorName = [...first.aside.agents.values()].find((e) => e.info.model === "model-a")!.info
      .name;
    expect(isAsideGuestName(priorName)).toBe(true);
    const second = await sendAside(hub, "@model-b @model-a both please", {
      anchorMessageId: "m-anchor-2",
      advisors: [],
    });
    const nameFor = (model: string) =>
      [...second.aside.agents.values()].find((e) => e.info.model === model)!.info.name;
    expect(nameFor("model-a")).toBe(priorName);
    expect(nameFor("model-b")).not.toBe(priorName);
    expect(isAsideGuestName(nameFor("model-b"))).toBe(true);
  });

  it("buildAsidePrompt excludes the target's own fanout question (peer already answered it)", () => {
    const fanoutAgents = new Map<string, AgentInfo>([
      ["a1", agentInfo("a1", "Perseus", "m1", "p", "#ccc", true)],
      ["a2", agentInfo("a2", "Laffey", "m2", "l", "#d8a")],
    ]);
    const messages: Message[] = [
      testMsg("u1-a", "Warmup", 1, {
        kind: "user",
        queuedFor: "a1",
        aside: { fanout: "f1", index: 0, included: [] },
      }),
      testMsg("r1-a", "Warmup take", 2, { agentId: "a1", replyTo: "u1-a" }),
      testMsg("u2-a", "Shared question", 3, {
        kind: "user",
        queuedFor: "a1",
        status: "queued",
        aside: { fanout: "f2", index: 0, included: [] },
      }),
      testMsg("u2-b", "Shared question", 4, {
        kind: "user",
        queuedFor: "a2",
        aside: { fanout: "f2", index: 1, included: [] },
      }),
      testMsg("r2-b", "B take", 5, { agentId: "a2", replyTo: "u2-b" }),
    ];
    const built = buildAsidePrompt({
      aside: {
        parentWorkspaceId: "ws-parent",
        anchorMessageId: "m-anchor",
        anchor: { messageId: "m-anchor", author: "Allen", content: "anchor" },
        advisors: {},
      },
      messages,
      agents: fanoutAgents,
      targetAgentId: "a1",
      userText: "Shared question",
      excludeFanout: "f2",
    });
    expect(built.prompt.split("Shared question")).toHaveLength(2);
    expect(built.prompt).toContain("Laffey:\nB take");
    expect(built.included).toContain("r2-b");
    expect(built.included).not.toContain("u2-a");
    expect(built.included).not.toContain("u2-b");
  });

  it("fails only the queued input when rebuilding its aside prompt throws on a corrupt anchor image", async () => {
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { aside, advisor, registry, sessions } = family;
    const uploads = attachAnchorImage(aside);
    const { hub } = makeAsideHub(registry, family.hosts, { uploadsDir: uploads });
    const session = sessions.get(advisor.id)!;
    // Corruption is transient for exactly one dispatch rebuild: the queued
    // successor behind the failing input must still dispatch in the same
    // dequeue drain, without a new send after the file is repaired.
    let corruptFailuresLeft = 0;
    mockPrepareAttachments(session, (img) => {
      if (!fs.readFileSync(img.path, "utf8").includes("corrupt") || corruptFailuresLeft <= 0) {
        return false;
      }
      corruptFailuresLeft--;
      return true;
    });
    const { envelopes, started, releaseFirst } = armGatedSession(session);
    const first = sendAside(hub, "first question", { targetAgentIds: [advisor.id] });
    await started;
    await sendAside(hub, "second question", { targetAgentIds: [advisor.id] });
    // Queue the valid Turn 3 successor before Turn 1 fails, so the dequeue
    // drain loop itself (not a later send) dispatches it after settling
    // the corrupt Turn 2 input.
    await sendAside(hub, "third question", { targetAgentIds: [advisor.id] });
    fs.writeFileSync(path.join(uploads, "anchor.png"), "corrupt");
    corruptFailuresLeft = 1;
    releaseFirst();
    await first;
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "boom" });
    await vi.waitFor(
      () => {
        const second = findUserMessage(aside, "second question");
        expect(second?.status).toBe("error");
      },
      { timeout: 4000 },
    );
    await vi.waitFor(() => expect(envelopes).toHaveLength(2), { timeout: 4000 });
    expect(envelopes[1].text).toContain("third question");
    expect(envelopes[1].text).toContain("[Anchored message context]");
    expect(envelopes[1].attachmentIds).toContain("anchor.png");
  });

  it("save failure during prep-error settlement still broadcasts the update and schedules a persist retry", async () => {
    let failSave = false;
    const onPersist = vi.fn();
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
      callbacks: {
        onSaveNow: () => {
          if (failSave) throw new Error("disk full");
        },
        onPersist,
      },
    });
    const { aside, advisor, registry, sessions, doneFrames } = family;
    const uploads = attachAnchorImage(aside);
    const { hub } = makeAsideHub(registry, family.hosts, { uploadsDir: uploads });
    const session = sessions.get(advisor.id)!;
    mockPrepareAttachments(session, (img) => fs.readFileSync(img.path, "utf8").includes("corrupt"));
    const { started, releaseFirst } = armGatedSession(session, {
      collect: false,
      gateEvery: true,
    });
    const first = sendAside(hub, "first question", { targetAgentIds: [advisor.id] });
    await started;
    await sendAside(hub, "second question", { targetAgentIds: [advisor.id] });
    const second = findUserMessage(aside, "second question")!;
    fs.writeFileSync(path.join(uploads, "anchor.png"), "corrupt");
    failSave = true;
    releaseFirst();
    await first;
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "boom" });
    await vi.waitFor(() => expect(second.status).toBe("error"), { timeout: 4000 });
    // The client update still broadcast despite the throwing save...
    expect(doneFrames.some((args) => args[1] === second.id && args[2] === "error")).toBe(true);
    // ...and a deferred persist retry was scheduled so disk converges too.
    expect(onPersist).toHaveBeenCalled();
  });

  it("queued fanout rebuild excludes its own question once and ships rebuilt included on the live update", async () => {
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { aside, advisor, registry, sessions } = family;
    const laffey = aside.addAgent(
      "Laffey",
      "gpt-6.2-astra",
      "l",
      "#333",
      { backend: "codex" },
      undefined,
      { announce: false },
    );
    aside.aside!.advisors[laffey.id] = {
      agentId: laffey.id,
      presetName: "Laffey",
      readOnlyEnforcement: "hard",
    };
    const { hub } = makeAsideHub(registry, family.hosts);
    const aSession = sessions.get(advisor.id)!;
    const bSession = sessions.get(laffey.id)!;
    const {
      envelopes: envelopesB,
      started: startedB,
      releaseFirst: releaseB,
    } = armGatedSession(bSession);
    const warmup = sendAside(hub, "warmup", { targetAgentIds: [laffey.id] });
    await startedB;
    await sendAside(hub, "Shared question", { targetAgentIds: [advisor.id, laffey.id] });
    aSession.emit("event", { kind: "text_delta", content: "A take" });
    aSession.emit("event", { kind: "result" });
    const aReply = aside.messages.find(
      (m) => m.agentId === advisor.id && m.status === "done" && m.content.includes("A take"),
    )!;
    expect(aReply).toBeDefined();
    const aInput = aside.messages.find((m) => m.id === aReply.replyTo)!;
    releaseB();
    await warmup;
    bSession.isRunning = false;
    bSession.emit("event", { kind: "error", content: "boom" });
    await vi.waitFor(() => expect(envelopesB).toHaveLength(2), { timeout: 4000 });
    const rebuilt = envelopesB[1];
    expect(rebuilt.text.split("Shared question")).toHaveLength(2);
    expect(rebuilt.text).toContain("Perseus:\nA take");
    const bInput = aside.messages.find(
      (m) => m.aside?.fanout === aInput.aside?.fanout && m.aside?.index === 1,
    )!;
    expect(bInput.aside?.included).toContain(aReply.id);
    const livePatch = family.doneFrames
      .filter((args) => args[1] === bInput.id)
      .map((args) => (args[5] as { aside?: { included: string[] } } | undefined)?.aside)
      .at(-1);
    expect(livePatch?.included).toContain(aReply.id);
  });

  it("restart settles an interrupted aside streaming reply as outcome_unknown so the queued turn keeps anchor context", async () => {
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { aside, advisor, parent, registry } = family;
    const uploads = attachAnchorImage(aside, "png");
    const { priorAside } = makePriorAside(family);
    carryFromPrior(aside, advisor.id, priorAside.id);
    aside.messages.push(
      testMsg("u1", "first", 10, {
        kind: "user",
        aside: { fanout: "f1", index: 0, included: [] },
      }),
      testMsg("r1", "partial", 11, { agentId: advisor.id, replyTo: "u1", status: "streaming" }),
      testMsg("u2", "second question", 12, {
        kind: "user",
        queuedFor: advisor.id,
        status: "queued",
        aside: { fanout: "f2", index: 0, included: [] },
        queuedEnvelope: { inputId: "u2", text: "second question" },
      }),
    );
    const { hub } = makeAsideHub(registry, family.hosts, { uploadsDir: uploads });
    // Pi abort() synchronously emits its interrupted result, before
    // finalizeAbort runs; stand in for that so the result branch (not only
    // the stale sweep) is what settles the live reply.
    const advisorSession = family.sessions.get(advisor.id)!;
    advisorSession.abort = () => {
      advisorSession.emit("event", { kind: "result", content: "partial", interrupted: true });
    };
    advisorSession.isRunning = true;
    aside.agents.get(advisor.id)!.live.currentMsg = aside.findMessage("r1")!;
    // A graceful restart (abortAll("restart") + flush) settles the live
    // streaming reply outcome_unknown before the state is even saved, so
    // the restored queued turn keeps anchor context and carry-forward.
    aside.abortAll("restart");
    expect(aside.findMessage("r1")?.status).toBe("outcome_unknown");
    expect(aside.findMessage("r1")?.content).toContain("partial");
    const restored = Workspace.fromState(aside.getState(), family.hosts, {
      ...workspaceCallbacks,
      prepareAsideDispatch: (_wsId, msg, envelope) =>
        hub.prepareAsideDispatch(restored, msg, envelope),
    });
    const interrupted = restored.findMessage("r1")!;
    expect(interrupted.status).toBe("outcome_unknown");
    expect(interrupted.content).toContain("partial");
    const session = restored.agents.get(advisor.id)!.session as unknown as {
      envelopes: PromptEnvelope[];
      prepareAttachments: unknown;
    };
    session.prepareAttachments = () => ({
      attachmentIds: ["anchor.png"],
      promptPrefix: "[attached]\n",
    });
    restored.dequeueNext(advisor.id);
    await vi.waitFor(() => expect(session.envelopes).toHaveLength(1), { timeout: 4000 });
    const dispatched = session.envelopes[0];
    expect(dispatched.text).toContain("[Anchored message context]");
    expect(dispatched.text).toContain("[Prior aside conclusion");
    expect(dispatched.text).toContain("Prior aside conclusion text");
    expect(dispatched.text).toContain("second question");
    expect(dispatched.attachmentIds).toContain("anchor.png");
    // Ordinary user Stop still settles done, even when abort() emits the
    // interrupted result synchronously.
    restored.messages.push(
      testMsg("r-user-stop", "user partial", 13, {
        agentId: advisor.id,
        replyTo: "u2",
        status: "streaming",
      }),
    );
    const restoredSession = restored.agents.get(advisor.id)!.session as unknown as FakeSession;
    restoredSession.abort = () => {
      restoredSession.emit("event", {
        kind: "result",
        content: "user partial",
        interrupted: true,
      });
    };
    restoredSession.isRunning = true;
    restored.agents.get(advisor.id)!.live.currentMsg = restored.findMessage("r-user-stop")!;
    restored.abortAll("user");
    expect(restored.findMessage("r-user-stop")?.status).toBe("done");
    // Root workspace restore is untouched: streaming still settles done there,
    // including through a graceful-restart abort whose result is emitted
    // synchronously from abort().
    const rootAgent = parent.agents.values().next().value!;
    parent.messages.push(
      testMsg("root-streaming", "root partial", 99, {
        agentId: rootAgent.info.id,
        status: "streaming",
      }),
    );
    const rootSession = family.sessions.get(rootAgent.info.id)!;
    rootSession.abort = () => {
      rootSession.emit("event", {
        kind: "result",
        content: "root partial",
        interrupted: true,
      });
    };
    rootSession.isRunning = true;
    rootAgent.live.currentMsg = parent.findMessage("root-streaming")!;
    parent.abortAll("restart");
    expect(parent.findMessage("root-streaming")?.status).toBe("done");
    const restoredParent = Workspace.fromState(parent.getState(), family.hosts, {
      ...workspaceCallbacks,
    });
    expect(restoredParent.findMessage("root-streaming")?.status).toBe("done");
  });

  it("automatic retry reply links to the original input so its included context counts as seen", async () => {
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { aside, advisor, registry, sessions } = family;
    aside.messages.push(testMsg("ext-1", "Already seen secret", 1, { kind: "user" }));
    const { hub } = makeAsideHub(registry, family.hosts);
    await sendAside(hub, "Turn one question", { targetAgentIds: [advisor.id] });
    const session = sessions.get(advisor.id)!;
    const turn1 = findUserMessage(aside, "Turn one question")!;
    expect(turn1.aside?.included).toContain("ext-1");
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "boom" });
    aside.pauseAgent(advisor.id, Date.now() + 60_000, true);
    expect(aside.retryLast(advisor.id)).toBe(true);
    session.emit("event", { kind: "text_delta", content: "Retry take" });
    session.emit("event", { kind: "result" });
    const retryReply = aside.messages.find(
      (m) => m.kind === "agent" && m.content.includes("Retry take"),
    )!;
    expect(retryReply.status).toBe("done");
    expect(retryReply.replyTo).toBe(turn1.id);
    session.isRunning = false;
    await sendAside(hub, "Turn two question", { targetAgentIds: [advisor.id] });
    const envelopes = (session as unknown as { envelopes: PromptEnvelope[] }).envelopes;
    const second = envelopes.at(-1)!;
    expect(second.text).toContain("Turn two question");
    expect(second.text).not.toContain("Already seen secret");
    expect(second.text).not.toContain("Turn one question");
  });

  it("three guest picks join when two models previously used the same guest name in different rooms", async () => {
    const family = makeFamily(family5Options);
    family.parent.messages.push(
      testMsg("m-anchor-3", "anchor three", 3, { agentId: family.parentAgent.id }),
    );
    for (const [id, model] of [
      ["ws-aside-prior-a", "model-a"],
      ["ws-aside-prior-b", "model-b"],
    ] as const) {
      makePriorAside(family, {
        id,
        agentName: "Denia",
        model,
        avatar: "avatars/Denia.jpg",
        color: "#FBBF24",
        withMessages: false,
        anchorId: "m-anchor",
      });
    }
    const { hub } = makeAsideHub(family.registry, family.hosts, {
      models: () => piModels("model-a", "model-b", "model-c"),
    });
    const sent = await sendAside(hub, "@model-c @model-a @model-b please weigh in", {
      anchorMessageId: "m-anchor-3",
      advisors: [],
    });
    expect(sent.aside.agents.size).toBe(3);
    const names = [...sent.aside.agents.values()].map((e) => e.info.name);
    expect(new Set(names).size).toBe(3);
    for (const name of names) expect(isAsideGuestName(name)).toBe(true);
    expect(new Set([...sent.aside.agents.values()].map((e) => e.info.model))).toEqual(
      new Set(["model-a", "model-b", "model-c"]),
    );
  });

  it("sendAside validates fallback targets before creating or mutating anything", async () => {
    const family = makeFamily(family5Options);
    const { hub, broadcastUI } = makeAsideHub(family.registry, family.hosts);
    const agentsBefore = family.aside.agents.size;
    const messagesBefore = family.aside.messages.length;
    await expect(
      sendAside(hub, "hello", {
        advisors: [{ name: "New", model: "gpt-6.2-astra", avatar: "n", color: "#000" }],
        targetAgentIds: ["gone"],
      }),
    ).rejects.toThrow("Advisor not found: gone");
    expect(family.aside.agents.size).toBe(agentsBefore);
    expect(family.aside.messages.length).toBe(messagesBefore);
    expect(broadcastUI).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "workspace_updated" }),
    );
    await expect(
      sendAside(hub, "hello", { anchorMessageId: "m-anchor-2", targetAgentIds: ["gone"] }),
    ).rejects.toThrow("Advisor not found: gone");
    expect(family.registry.findAsideByAnchor(family.parent.id, "m-anchor-2")).toBeUndefined();
  });

  it("sendAside with stale targets leaves an archived parent archived and broadcasts nothing", async () => {
    const family = makeFamily(family5Options);
    const broadcastUI = vi.fn<(frame: unknown) => void>();
    const unarchiveWorkspace = vi.fn((w: Workspace) => {
      w.archivedAt = null;
      broadcastUI({ type: "workspace_unarchived", workspaceId: w.id });
      return true;
    });
    const { hub } = makeAsideHub(family.registry, family.hosts, {
      wsHub: { broadcastUI },
      unarchiveWorkspace,
    });
    const archivedAt = Date.now();
    family.parent.archivedAt = archivedAt;
    await expect(sendAside(hub, "hello", { targetAgentIds: ["gone"] })).rejects.toThrow(
      "Advisor not found: gone",
    );
    expect(family.parent.archivedAt).toBe(archivedAt);
    expect(unarchiveWorkspace).not.toHaveBeenCalled();
    expect(broadcastUI).not.toHaveBeenCalled();
  });

  it("inviteAdvisor rejects invalid effort for an already-joined model without unarchiving", async () => {
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { hub, broadcastUI } = makeAsideHub(family.registry, family.hosts, {
      models: () => [
        {
          id: "gpt-5.5",
          label: "gpt 5.5",
          backend: "codex" as const,
          effortLevels: ["low", "high"],
        },
      ],
    });
    family.aside.archivedAt = Date.now();
    await expect(
      hub.inviteAdvisor(family.aside.id, {
        name: "Perseus",
        model: "gpt-5.5",
        avatar: "p",
        color: "#222",
        effort: "bogus",
      }),
    ).rejects.toThrow("gpt-5.5 has no effort bogus");
    expect(family.aside.archivedAt).not.toBeNull();
    expect(broadcastUI).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "workspace_unarchived" }),
    );
  });

  it("applies [projects].effort on empty-parent preset fallback while letting explicit preset effort win", async () => {
    const hosts = workspaceRegistry();
    const registry = new WorkspaceRegistry();
    const parent = Workspace.fromState(
      {
        id: "ws-empty-parent",
        name: "Empty parent",
        project: "demo",
        hostId: "local",
        cwd: "/tmp/demo",
        agents: [],
        createdAt: 1,
        messages: [
          {
            id: "m-anchor",
            kind: "agent",
            agentId: "retired",
            content: "Historic output",
            timestamp: 10,
            status: "done",
          },
          {
            id: "m-anchor-2",
            kind: "agent",
            agentId: "retired",
            content: "Second historic output",
            timestamp: 20,
            status: "done",
          },
        ],
      },
      hosts,
      workspaceCallbacks,
    );
    registry.add(parent);
    const presets = [
      { name: "Defaulted", avatar: "D", color: "#111" },
      { name: "ExplicitEffort", avatar: "E", color: "#222", effort: "low" },
    ];
    const { hub } = makeAsideHub(registry, hosts, {
      config: () => ({
        presets,
        projects: { model: "gpt-5.5", effort: "high" },
      }),
      models: () => [
        {
          id: "gpt-5.5",
          label: "gpt 5.5",
          backend: "codex" as const,
          effortLevels: ["low", "high"],
        },
      ],
    });

    const defaulted = await hub.sendAside({
      parentWorkspaceId: parent.id,
      anchorMessageId: "m-anchor",
      content: "@Defaulted check this",
    });
    const defaultedAgent = [...defaulted.aside.agents.values()][0];
    expect(defaultedAgent.info.model).toBe("gpt-5.5");
    expect(defaultedAgent.session.getState().config.effort).toBe("high");

    const explicit = await hub.sendAside({
      parentWorkspaceId: parent.id,
      anchorMessageId: "m-anchor-2",
      content: "@ExplicitEffort check this too",
    });
    const explicitAgent = [...explicit.aside.agents.values()][0];
    expect(explicitAgent.info.model).toBe("gpt-5.5");
    expect(explicitAgent.session.getState().config.effort).toBe("low");
  });
});
