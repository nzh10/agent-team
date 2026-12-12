import { stubAgy } from "../agy-stub";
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
  formatAsideQuotePrompt,
  isAcceptedAsideReply,
  isAsideGuestName,
  resolveAsidePersona,
  type AsideInfo,
  type AsideState,
} from "../../../shared/aside";
import { Server } from "../../src/server/server";
import { AsideHub } from "../../src/server/aside-hub";
import { WorkspaceHub } from "../../src/server/workspace-hub";
import { HistoryService } from "../../src/workspace/history-service";
import { ProjectManager } from "../../src/project/manager";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { TranscriptWire } from "../../src/server/transcript-wire";
import { WsMessageRouter } from "../../src/server/ws-router";
import * as codex from "../../src/session/codex";
import { CodexSession } from "../../src/session/codex";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import type { HostSessionHandle } from "../../src/session/handle";
import { LocalHost } from "../../src/session/host";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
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
  ASIDE_FORK_FRAMING,
  ASIDE_FRESH_FRAMING,
  buildAsidePrompt,
  computeSeenMessageIds,
  formatAsideTranscriptForHandoff,
} from "../../src/workspace/aside-context";
import { HistoryResidency } from "../../src/workspace/history-residency";
import {
  closeHistory,
  historyFile,
  historyIndexFile,
  loadAll,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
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

  it("launches Pi read-only sessions with --tools allowlist, YAAT_READ_ONLY=1, and filtered read-only panel tools", async () => {
    const dir = testDirectory("yaat-aside-pi-");
    let capturedOptions: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
    let capturedToolset: { tools: Array<{ name: string }>; instructions: string } | undefined;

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
              capturedToolset = frame as unknown as {
                tools: Array<{ name: string }>;
                instructions: string;
              };
              client.send({
                kind: "ready",
                report: {
                  ownerToolNames: capturedToolset.tools.map((t) => t.name),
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
      instructions: `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\nProject notes available.`,
      tools: [
        {
          tier: "core",
          access: "read",
          name: "read_note",
          description: "read_note",
          shape: {},
          handler: () => Promise.resolve("ok"),
        },
        {
          tier: "core",
          access: "read",
          name: "ask_questions",
          description: "ask_questions",
          shape: {},
          handler: () => Promise.resolve("ok"),
        },
        panelTool("finish_task"),
      ],
    });

    await session.ensureStarted();
    expect(capturedToolset).toBeDefined();
    expect(capturedToolset!.tools.map((t) => t.name)).toEqual(["read_note"]);
    expect(capturedToolset!.instructions).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);
    expect(capturedToolset!.instructions.split(READ_ONLY_ADVISOR_INSTRUCTIONS)).toHaveLength(2);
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
      YAAT_PI_SUBAGENTS_ROOT: undefined,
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

  it("exposes read-only panel tools in Codex read-only threads without duplicating instructions", async () => {
    const dir = testDirectory("yaat-aside-codex-ro-tools-");
    const transport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => transport };

    const session = new CodexSession({
      cwd: dir,
      backend: "codex",
      model: "openai-codex/gpt-5.4",
      readOnly: true,
    });
    const readTool = (name: string, tier: "core" | "deferred" = "core") => ({
      tier,
      access: "read" as const,
      name,
      description: name,
      shape: {},
      handler: () => Promise.resolve("ok"),
    });
    session.setPanelTools({
      instructions: `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\nExtra project read note.`,
      tools: [
        readTool("read_note"),
        readTool("read_session", "deferred"),
        readTool("ask_questions"),
        panelTool("write_note"),
      ],
    });

    await session.send("Check project notes");

    const startCall = transport.sent.find(
      (r): r is { id: number | string; method: string; params?: unknown } =>
        "method" in r && r.method === "thread/start",
    );
    expect(startCall).toBeDefined();
    const params = startCall!.params as Record<string, unknown>;
    expect(params.sandbox).toBe("read-only");
    const devInstructions = String(params.developerInstructions);
    expect(devInstructions.split(READ_ONLY_ADVISOR_INSTRUCTIONS)).toHaveLength(2);
    expect(devInstructions).not.toContain("panel.ask_questions");

    const dynamicTools = params.dynamicTools as Array<{
      name: string;
      tools: Array<{ name: string; deferLoading?: boolean }>;
    }>;
    expect(dynamicTools).toHaveLength(1);
    expect(dynamicTools[0].tools.map((t) => t.name)).toEqual(["read_note", "read_session"]);
    expect(dynamicTools[0].tools[0].deferLoading).toBeUndefined();
    expect(dynamicTools[0].tools[1].deferLoading).toBe(true);
    expect(session.getState().panelToolsDeclared).toBe(true);

    await session.dispose();
  });

  it("does not advertise project tools when resuming a pre-upgrade Codex aside thread without declared dynamicTools", async () => {
    const dir = testDirectory("yaat-aside-codex-resume-");
    const preTransport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => preTransport };
    onTestFinished(() => {
      CodexSession.hooks = null;
    });

    const projectInstructions =
      'You may read project "Alpha" notes (read_note under /notes), issues (list_issues, read_issue).';
    const tools = {
      instructions: `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\n${projectInstructions}`,
      tools: [
        {
          name: "read_note",
          description: "Read a note",
          access: "read" as const,
          tier: "core" as const,
          shape: {},
          handler: () => Promise.resolve("note-body"),
        },
      ],
    };

    // 1. Pre-upgrade persisted Codex aside (has sessionId, no panelToolsDeclared):
    // thread/resume cannot add dynamicTools, so developerInstructions must not advertise read_note.
    const preUpgrade = CodexSession.fromState({
      sessionId: "thr_pre_upgrade",
      config: { backend: "codex", cwd: dir, readOnly: true },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    });
    preUpgrade.setPanelTools(tools);
    await preUpgrade.send("Check notes");
    const resumePre = preTransport.sent.find(
      (r): r is { id: number | string; method: string; params?: unknown } =>
        "method" in r && r.method === "thread/resume",
    );
    expect(resumePre).toBeDefined();
    const preDev = String((resumePre!.params as Record<string, unknown>).developerInstructions);
    expect(preDev).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);
    expect(preDev).not.toContain("read_note");
    await preUpgrade.dispose();

    // 2. Post-upgrade persisted Codex aside (panelToolsDeclared: true):
    // thread/resume keeps advertising the already-declared project tools.
    const postTransport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => postTransport };
    const postUpgrade = CodexSession.fromState({
      sessionId: "thr_post_upgrade",
      panelToolsDeclared: true,
      config: { backend: "codex", cwd: dir, readOnly: true },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    });
    postUpgrade.setPanelTools(tools);
    await postUpgrade.send("Check notes");
    const resumePost = postTransport.sent.find(
      (r): r is { id: number | string; method: string; params?: unknown } =>
        "method" in r && r.method === "thread/resume",
    );
    expect(resumePost).toBeDefined();
    const postDev = String((resumePost!.params as Record<string, unknown>).developerInstructions);
    expect(postDev).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);
    expect(postDev).toContain("read_note");
    await postUpgrade.dispose();
  });

  it("scopes ProjectManager.toolsFor(aside) by project vs isolated vs standalone parent", () => {
    const dir = tempDir("yaat-aside-toolsfor-");
    const host = new FakeHost();
    const hosts = workspaceRegistry(host);
    const byId = new Map<string, Workspace>();
    const manager = new ProjectManager(dir, {
      workspaces: () => [...byId.values()].filter((w) => !w.aside),
      workspace: (id: string) => byId.get(id),
      asidesOf: (id: string) => [...byId.values()].filter((w) => w.aside?.parentWorkspaceId === id),
      createWorkspace: (name: string, cwd: string, projectLink?: Workspace["projectLink"]) => {
        const ws = new Workspace("ws-lead", name, "proj", host.id, cwd, hosts, workspaceCallbacks);
        ws.projectLink = projectLink;
        byId.set(ws.id, ws);
        return ws;
      },
      removeWorkspace: (id: string) => byId.delete(id),
      addAgent: () => {},
      saveWorkspaceNow: () => {},
      workspaceChanged: () => {},
      broadcast: () => {},
      modelCatalog: () => ({ models: ["gpt-5.4"], defaultModel: "gpt-5.4", options: [] }),
      agentPresets: () => [{ name: "Lead", model: "gpt-5.4", avatar: "l", color: "#111" }],
      agentScheduleEnabled: () => true,
      scheduleAction: () => "ok",
    } as never);

    const project = manager.create("Alpha", null);
    const localInstrPath = path.join(dir, "projects", project.id, "INSTRUCTIONS.md");
    fs.writeFileSync(localInstrPath, "SECRET_LOCAL_INSTRUCTIONS");

    const makeParentAndAside = (
      idSuffix: string,
      projectLink?: Workspace["projectLink"],
    ): Workspace => {
      const parent = new Workspace(
        `ws-parent-${idSuffix}`,
        "Parent",
        "proj",
        host.id,
        dir,
        hosts,
        workspaceCallbacks,
      );
      parent.projectLink = projectLink;
      byId.set(parent.id, parent);
      const aside = new Workspace(
        `ws-aside-${idSuffix}`,
        "Aside",
        "proj",
        host.id,
        dir,
        hosts,
        workspaceCallbacks,
        undefined,
        undefined,
        asideState(parent.id),
      );
      byId.set(aside.id, aside);
      return aside;
    };

    const projectAside = makeParentAndAside("proj", { projectId: project.id, role: "worker" });
    const projSet = manager.toolsFor(projectAside);
    const coreNames = projSet.tools.filter((t) => t.tier === "core").map((t) => t.name);
    const deferredNames = projSet.tools.filter((t) => t.tier === "deferred").map((t) => t.name);
    expect(new Set(coreNames)).toEqual(
      new Set(["read_note", "list_issues", "read_issue", "read_board", "project_status"]),
    );
    expect(new Set(deferredNames)).toEqual(
      new Set(["read_session", "search_history", "read_entry", "query_history"]),
    );
    expect(projSet.tools.every((t) => t.access === "read")).toBe(true);
    expect(projSet.tools.some((t) => t.name === "ask_questions")).toBe(false);
    expect(projSet.tools.some((t) => t.name === "schedule_message")).toBe(false);
    expect(projSet.instructions).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);
    expect(projSet.instructions).not.toContain("SECRET_LOCAL_INSTRUCTIONS");

    const isolatedAside = makeParentAndAside("iso", {
      projectId: project.id,
      role: "worker",
      isolated: true,
    });
    const isoSet = manager.toolsFor(isolatedAside);
    expect(isoSet.tools).toEqual([]);
    expect(isoSet.instructions).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);
    expect(isoSet.instructions).not.toContain("SECRET_LOCAL_INSTRUCTIONS");

    const standaloneAside = makeParentAndAside("standalone", undefined);
    const standaloneSet = manager.toolsFor(standaloneAside);
    expect(standaloneSet.tools).toEqual([]);
    expect(standaloneSet.instructions).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);

    // Project deletion revokes child aside tools and blocks stale tool calls.
    const asideAgentInfo = projectAside.addAgent("Sigrika", "gpt-5.4", "s", "#111", {
      backend: "pi",
      readOnly: true,
    });
    const setPanelTools = vi.fn();
    projectAside.agents.get(asideAgentInfo.id)!.session.setPanelTools = setPanelTools;
    const staleReadSession = projSet.tools.find((t) => t.name === "read_session")!;
    manager.delete(project.id);
    expect(setPanelTools).toHaveBeenCalledWith(expect.objectContaining({ tools: [] }));
    expect(() => staleReadSession.handler({ session_id: "ws-lead" })).toThrow(
      "Project read access is no longer available for this aside",
    );
  });

  it("restricts project aside history tools to the aside's own project sessions", async () => {
    const dir = tempDir("yaat-aside-history-scope-");
    const host = new FakeHost();
    const hosts = workspaceRegistry(host);
    const byId = new Map<string, Workspace>();
    const history = new HistoryService(historyIndexFile(dir), historyFile(dir));
    onTestFinished(async () => {
      await history.close();
      closeHistory(dir);
    });
    let leadSeq = 0;
    const manager = new ProjectManager(dir, {
      workspaces: () => [...byId.values()].filter((w) => !w.aside),
      workspace: (id: string) => byId.get(id),
      asidesOf: (id: string) => [...byId.values()].filter((w) => w.aside?.parentWorkspaceId === id),
      createWorkspace: (name: string, cwd: string, projectLink?: Workspace["projectLink"]) => {
        const ws = new Workspace(
          `ws-lead-${++leadSeq}`,
          name,
          "proj",
          host.id,
          cwd,
          hosts,
          workspaceCallbacks,
        );
        ws.projectLink = projectLink;
        byId.set(ws.id, ws);
        return ws;
      },
      removeWorkspace: (id: string) => byId.delete(id),
      addAgent: () => {},
      loadWorkspace: () => true,
      history,
      saveWorkspaceNow: () => {},
      workspaceChanged: () => {},
      broadcast: () => {},
      modelCatalog: () => ({ models: ["gpt-5.4"], defaultModel: "gpt-5.4", options: [] }),
      agentPresets: () => [{ name: "Lead", model: "gpt-5.4", avatar: "l", color: "#111" }],
      agentScheduleEnabled: () => true,
      scheduleAction: () => "ok",
    } as never);

    const projectA = manager.create("Alpha", null);
    const projectB = manager.create("Beta", null);
    const wsA = [...byId.values()].find((w) => w.projectLink?.projectId === projectA.id)!;
    const wsB = [...byId.values()].find((w) => w.projectLink?.projectId === projectB.id)!;
    const wsStandalone = new Workspace(
      "ws-standalone",
      "Standalone",
      "other",
      host.id,
      dir,
      hosts,
      workspaceCallbacks,
    );
    byId.set(wsStandalone.id, wsStandalone);

    wsA.messages.push(testMsg("m-a", "MARKER_INSIDE_ALPHA", 10, { kind: "user" }));
    wsB.messages.push(testMsg("m-b", "MARKER_OUTSIDE_BETA", 20, { kind: "user" }));
    wsStandalone.messages.push(testMsg("m-s", "MARKER_STANDALONE", 30, { kind: "user" }));
    saveWorkspace(dir, wsA.getState());
    saveWorkspace(dir, wsB.getState());
    saveWorkspace(dir, wsStandalone.getState());
    closeHistory(dir);

    const asideA = new Workspace(
      "ws-aside-a",
      "Aside A",
      "proj",
      host.id,
      dir,
      hosts,
      workspaceCallbacks,
    );
    asideA.aside = {
      parentWorkspaceId: wsA.id,
      anchorMessageId: "m-a",
      anchor: { messageId: "m-a", author: "You", content: "hi" },
      advisors: {},
    };
    byId.set(asideA.id, asideA);

    const asideTools = manager.toolsFor(asideA).tools;
    const tool = (name: string) => asideTools.find((t) => t.name === name)!;

    // Cross-project parameter is not even exposed on aside history tool schemas.
    expect("project" in tool("search_history").shape).toBe(false);
    expect("project" in tool("query_history").shape).toBe(false);

    // search_history only returns project A hits and rejects project="*" / outside session_id.
    const hitA = await tool("search_history").handler({ query: "MARKER_INSIDE_ALPHA" });
    expect(hitA).toContain("MARKER_INSIDE_ALPHA");
    const hitB = await tool("search_history").handler({ query: "MARKER_OUTSIDE_BETA" });
    expect(hitB).not.toContain("MARKER_OUTSIDE_BETA");
    await expect(
      tool("search_history").handler({ query: "MARKER_OUTSIDE_BETA", project: "*" }),
    ).rejects.toThrow(/restricted to the current project/i);
    await expect(tool("search_history").handler({ session_id: wsB.id })).rejects.toThrow(
      /outside project/i,
    );
    await expect(tool("search_history").handler({ session_id: wsStandalone.id })).rejects.toThrow(
      /outside project/i,
    );

    // query_history only sees project A sessions and rejects project="*".
    const qA = await tool("query_history").handler({ sql: "SELECT session, text FROM entries" });
    expect(qA).toContain("MARKER_INSIDE_ALPHA");
    expect(qA).not.toContain("MARKER_OUTSIDE_BETA");
    expect(qA).not.toContain("MARKER_STANDALONE");
    await expect(
      tool("query_history").handler({ sql: "SELECT id FROM sessions", project: "*" }),
    ).rejects.toThrow(/restricted to the current project/i);

    // read_session permits project A, rejects project B and standalone.
    expect(await tool("read_session").handler({ session_id: wsA.id })).toContain(
      "MARKER_INSIDE_ALPHA",
    );
    await expect(tool("read_session").handler({ session_id: wsB.id })).rejects.toThrow(
      /outside project/i,
    );
    await expect(tool("read_session").handler({ session_id: wsStandalone.id })).rejects.toThrow(
      /outside project/i,
    );

    // read_entry permits project A's entry and rejects entries from project B / standalone.
    const bEntries = await history.entries(wsB.id, ["m-b"]);
    const sEntries = await history.entries(wsStandalone.id, ["m-s"]);
    const aEntries = await history.entries(wsA.id, ["m-a"]);
    expect(await tool("read_entry").handler({ entry: aEntries[0].entry })).toContain(
      "MARKER_INSIDE_ALPHA",
    );
    await expect(tool("read_entry").handler({ entry: bEntries[0].entry })).rejects.toThrow(
      /outside project/i,
    );
    await expect(tool("read_entry").handler({ entry: sEntries[0].entry })).rejects.toThrow(
      /outside project/i,
    );
  });

  it("allows read-only panel tools and tool_search in pi-extension when YAAT_READ_ONLY=1 while blocking write/bash tools", async () => {
    const frames: ToHost[] = [];
    let peer!: PanelSocket;
    const server = createServer((socket) => {
      peer = new PanelSocket(socket);
      peer.read<ToHost>((op) => frames.push(op));
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    onTestFinished(async () => {
      peer?.close();
      await once(server.close(), "close");
    });

    for (const [name, value] of Object.entries({
      YAAT_READ_ONLY: "1",
      PI_SUBAGENT_CHILD: undefined,
      YAAT_PI_SUBAGENTS_ROOT: undefined,
      YAAT_PANEL_PORT: String((server.address() as AddressInfo).port),
      YAAT_PANEL_KEY: "ro-key",
      YAAT_PANEL_TOKEN: "ro-token",
    })) {
      vi.stubEnv(name, value);
    }

    const hooks = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
    let active = ["read", "bash", "edit", "write", "grep"];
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
      sessionManager: { getSessionId: () => "s-ro-panel", getHeader: () => ({}) },
      modelRegistry: {},
      model: {
        api: "openai-responses",
        compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true },
      },
    };
    for (const fn of hooks.get("session_start") ?? []) fn({}, ctx);
    await vi.waitFor(() =>
      expect(frames[0]).toEqual({ kind: "auth", key: "ro-key", token: "ro-token" }),
    );

    peer.send({
      kind: "toolset",
      version: 1,
      instructions: `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\nProject notes available.`,
      tools: [
        { name: "read_note", description: "read note", schema: {}, tier: "core", access: "read" },
        {
          name: "read_session",
          description: "read session",
          schema: {},
          tier: "deferred",
          access: "read",
        },
        {
          name: "write_note",
          description: "write note",
          schema: {},
          tier: "core",
          access: "write",
        },
        {
          name: "ask_questions",
          description: "ask",
          schema: {},
          tier: "core",
          access: "read",
        },
      ],
    });

    await vi.waitFor(() => expect(frames.some((f) => f.kind === "ready")).toBe(true));
    const ready = frames.find((f) => f.kind === "ready") as {
      report: { ownerToolNames: string[] };
    };
    expect(ready.report.ownerToolNames).toEqual(["read_note", "read_session"]);
    expect(registered.has("write_note")).toBe(false);
    expect(registered.has("ask_questions")).toBe(false);

    const options = {
      selectedTools: ["read", "bash", "edit", "grep", "write_note", "ask_questions"],
      sections: {} as Record<string, string>,
    };
    for (const fn of hooks.get("before_agent_start") ?? []) {
      await fn(
        {
          type: "before_agent_start",
          messageType: "user",
          prompt: "check notes",
          systemPromptOptions: options,
        },
        ctx,
      );
    }
    expect(options.selectedTools).toEqual(["read", "grep", "read_note", "tool_search"]);
    expect(options.sections.agent_team_panel).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);

    const toolCallHandlers = hooks.get("tool_call") ?? [];
    const isBlocked = (toolName: string) =>
      toolCallHandlers.some(
        (fn) =>
          (
            fn({ type: "tool_call", toolCallId: `tc-${toolName}`, toolName, input: {} }, ctx) as
              { block?: boolean } | undefined
          )?.block === true,
      );

    expect(isBlocked("read")).toBe(false);
    expect(isBlocked("read_note")).toBe(false);
    expect(isBlocked("read_session")).toBe(false);
    expect(isBlocked("tool_search")).toBe(false);
    expect(isBlocked("bash")).toBe(true);
    expect(isBlocked("write_note")).toBe(true);
    expect(isBlocked("ask_questions")).toBe(true);
    expect(isBlocked("finish_task")).toBe(true);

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

    expect(sentPrompt).toContain('[Read-only aside on message "Cache tokens in localStorage"]');
    expect(sentPrompt).toContain(
      "— Perseus (fresh read-only advisor; saw only the anchored message and this aside):\nUse HttpOnly cookies.",
    );
    expect(sentPrompt).toContain(
      "— Shorekeeper (fresh read-only advisor; saw only the anchored message and this aside):\nAlso add CSRF token.",
    );
    expect(sentPrompt).toContain("Apply both suggestions");

    const userRow = ws.messages.find((m) => m.kind === "user");
    expect(userRow?.forwardRef?.asideId).toBe("ws-aside-1");
    expect(userRow?.forwardRef?.anchorMessageId).toBe("m-anchor");
    expect(userRow?.forwardRef?.fromAgent).toBe("Aside");
    expect(userRow?.forwardRef?.sources).toHaveLength(2);
    expect(userRow?.forwardRef?.preview).toBe(
      "Perseus: Use HttpOnly cookies. | Shorekeeper: Also add CSRF token.",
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

    // 4. Mid-aside invite adds Shorekeeper with a "joined" divider & prior turns.
    const resInvite = await sendRpc(client, {
      type: "aside_invite",
      asideId,
      advisor: {
        name: "Shorekeeper",
        model: "antigravity-acp/gemini-3-pro",
        avatar: "avatars/Shorekeeper.jpg",
        color: "#7DD3FC",
      },
    });
    expect(resInvite.ok).toBe(true);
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
    expect(sent[0].text).toContain(
      '[Read-only aside on Allen\'s message "Store tokens in localStorage"]',
    );
    expect(sent[0].text).toContain(
      `— Perseus (fresh read-only advisor; saw only the anchored message and this aside):\n  Asked: "Initial review"\n${fullEarlyReply}`,
    );
    expect(sent[0].text).toContain(
      '— Laffey (fresh read-only advisor; saw only the anchored message and this aside):\n  Asked: "Follow-up 105"\nLaffey reply 105',
    );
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

  it("allocates disjoint guest personas for picked models, carries forward across asides, and routes participant aliases and multi-word names", async () => {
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

    for (const [key, value] of Object.entries(stubAgy(base))) vi.stubEnv(key, value);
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

    // 1. Picked unmapped model gets a disjoint guest persona (never stealing bound presets).
    const res1 = await rpcAside(client, wsId, "m-1", "please inspect this", {
      advisors: [
        { name: "Carbon", model: "antigravity-acp/gemini-4-carbon", avatar: "c", color: "#111" },
      ],
    });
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

    // 2. Unjoined @gemini-4-hydrogen / @pro do NOT auto-add; they stay plain text and route to the seated advisor.
    const sentBefore = sent.length;
    const resUnjoined = await rpcAside(client, wsId, "m-1", "@gemini-4-hydrogen compare with @pro");
    expect(resUnjoined.ok).toBe(true);
    expect(sent.length).toBe(sentBefore + 1);
    expect(sent.at(-1)!.agentId).toBe(carbonAdvisor.id);
    finishTurn(sessionsByAgentId.get(carbonAdvisor.id)!, "Still just me.");
    await waitDone(client, created1.aside.id, 4);

    // 3. New aside picking gemini-4-carbon and gemini-4-hydrogen reuses prior guest persona + carries forward,
    // and multi-word participant @Code Reviewer routes strictly to Code Reviewer without truncating at the space.
    const res2 = await rpcAside(client, wsId, "m-2", "@Code Reviewer please double check this", {
      advisors: [
        { name: "Carbon", model: "antigravity-acp/gemini-4-carbon", avatar: "c", color: "#111" },
        {
          name: "Code Reviewer",
          model: "antigravity-acp/gemini-4-hydrogen",
          avatar: "avatars/Laffey.jpg",
          color: "#D8A0D8",
        },
      ],
    });
    expect(res2.ok).toBe(true);
    const created2 = await nextCreatedAside(client);
    const carbonAdvisor2 = agentByModel(created2.aside.agents, "antigravity-acp/gemini-4-carbon");
    const multiWordAdvisor = created2.aside.agents.find((a) => a.name === "Code Reviewer")!;
    expect(carbonAdvisor2.name).toBe(carbonAdvisor.name);
    expect(multiWordAdvisor).toBeDefined();
    expect(multiWordAdvisor.model).toBe("antigravity-acp/gemini-4-hydrogen");
    // Only @Code Reviewer received the turn; @carbon alias routes to carbonAdvisor2 on follow-up with carry-forward.
    expect(sent.some((p) => p.agentId === multiWordAdvisor.id)).toBe(true);
    expect(sent.some((p) => p.agentId === carbonAdvisor2.id)).toBe(false);

    const resCarbonAlias = await rpcAside(client, wsId, "m-2", "@carbon check anchor 2");
    expect(resCarbonAlias.ok).toBe(true);
    const prompt2 = sent.find((p) => p.agentId === carbonAdvisor2.id)!.text;
    expect(prompt2).toContain(
      "[Prior aside conclusion (your own previous reply)]:\nStill just me.",
    );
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
    expect(
      resolveAsidePersona({
        modelId: "deepseek/deepseek-v4-pro",
        parentAgents,
        presets: boundPresets,
        usedNames: allGuestsUsed,
        currentModels: ["m-1", "m-2", "m-3"],
      }),
    ).toEqual({
      kind: "exhausted",
      limit: ASIDE_GUEST_LIMIT,
    });
    // Primary parent model still fits in its dedicated 0/1 seat alongside 3 guests.
    expect(
      resolveAsidePersona({
        modelId: "antigravity-acp/gemini-4-carbon",
        parentAgents,
        presets: boundPresets,
        usedNames: allGuestsUsed,
        currentModels: ["m-1", "m-2", "m-3"],
      }),
    ).toMatchObject({
      kind: "resolved",
      persona: { name: "Allen", source: "parent" },
    });
  });

  it("re-applies read-only project tools to restored project asides on server startup", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-restore-tools-");
    const sessionsByAgentId = installFakeSessions();
    const projectId = "proj-restore-aside";
    const projectsDir = path.join(base, "projects", projectId);
    fs.mkdirSync(path.join(projectsDir, "notes"), { recursive: true });
    fs.writeFileSync(
      path.join(projectsDir, "project.json"),
      JSON.stringify({
        id: projectId,
        name: "RestoreProj",
        root,
        createdAt: 1000,
        status: "active",
      }),
    );
    saveWorkspace(base, {
      id: "ws-parent",
      name: "Parent",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1000,
      agents: [savedAgent("a-main", "Allen", root)],
      messages: [seedMsg("m-anchor", "Anchor reply", 1002)],
      projectLink: { projectId, role: "worker" },
    });
    seedWorkspace(base, root, "ws-aside-restored", [], {
      agents: [savedAgent("adv-restored", "Sigrika", root)],
      aside: asideState("ws-parent"),
    });
    saveIndex(base, ["ws-parent", "ws-aside-restored"]);

    await startServer(base, web);
    await vi.waitFor(() => {
      const asideSession = sessionsByAgentId.get("adv-restored");
      const tools = asideSession?.panelTools?.tools.map((t) => t.name) ?? [];
      expect(tools).toContain("read_note");
      expect(tools).toContain("list_issues");
      expect(tools).toContain("read_issue");
    });
    const tools = sessionsByAgentId.get("adv-restored")!.panelTools!.tools;
    expect(tools.every((t) => t.access === "read")).toBe(true);
    expect(tools.some((t) => t.name === "ask_questions" || t.name === "schedule_message")).toBe(
      false,
    );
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
  it("mentions of multiple seated participants reach all of them (mentions beat explicit targets) and never auto-add unjoined names", async () => {
    const { hosts, sessions, aside, advisor, registry } = makeFamily(family5Options);
    const { hub } = makeAsideHub(registry, hosts);
    const { agent: secondAdvisor } = await hub.inviteAdvisor(aside.id, {
      name: "Laffey",
      model: "claude-sonnet-4-6",
      avatar: "avatars/Laffey.jpg",
      color: "#D8A0D8",
    });
    expect(sessions.get(advisor.id)).toBeDefined();
    await sendAside(hub, `@Perseus @${secondAdvisor.name} @Shorekeeper please both weigh in`, {
      targetAgentIds: [advisor.id],
    });
    expect(aside.agents.size).toBe(2);
    expect([...aside.agents.values()].some((e) => e.info.name === "Shorekeeper")).toBe(false);
    expect(sessions.get(advisor.id)!.sent.some((text) => text.includes("both weigh in"))).toBe(
      true,
    );
    expect(
      sessions.get(secondAdvisor.id)!.sent.some((text) => text.includes("both weigh in")),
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

  it("routes draft guest @name to that guest only, and treats unmatched @tokens as plain text for default targets", async () => {
    const { family, hub } = hubFamily({
      models: () => piModels("model-a", "model-b"),
    });
    // Determine which guest name model-b resolves to (e.g. Sigrika) so draft @<GuestName> routes only to it.
    const probe = await sendAside(hub, "probe", {
      anchorMessageId: "m-anchor-2",
      advisors: [advisorSpec("model-a"), advisorSpec("model-b")],
    });
    const modelBGuestName = [...probe.aside.agents.values()].find(
      (e) => e.info.model === "model-b",
    )!.info.name;
    expect(isAsideGuestName(modelBGuestName)).toBe(true);

    // Fresh anchor: draft with two picks mentioning @<GuestName> routes strictly to that guest.
    family.parent.messages.push(
      testMsg("m-anchor-3", "anchor three", 3, { agentId: family.parentAgent.id }),
      testMsg("m-anchor-4", "anchor four", 4, { agentId: family.parentAgent.id }),
    );
    const targeted = await sendAside(hub, `@${modelBGuestName} review only this`, {
      anchorMessageId: "m-anchor-3",
      advisors: [advisorSpec("model-a"), advisorSpec("model-b")],
    });
    expect(targeted.aside.agents.size).toBe(2);
    for (const entry of targeted.aside.agents.values()) {
      const hit = family.sessions
        .get(entry.info.id)!
        .sent.some((text) => text.includes("review only this"));
      expect(hit).toBe(entry.info.name === modelBGuestName);
    }

    // Draft with unmatched @types/node and @unjoined routes to ALL draft picks as plain text (no hard error).
    const plainDraft = await sendAside(hub, "check @types/node and @unjoined", {
      anchorMessageId: "m-anchor-4",
      advisors: [advisorSpec("model-a"), advisorSpec("model-b")],
    });
    expect(plainDraft.aside.agents.size).toBe(2);
    for (const entry of plainDraft.aside.agents.values()) {
      expect(
        family.sessions
          .get(entry.info.id)!
          .sent.some((text) => text.includes("check @types/node and @unjoined")),
      ).toBe(true);
    }

    // Live aside with unmatched @unjoined does NOT add anyone and routes to defaultAsideTargetId.
    const defaultTarget = [...targeted.aside.agents.values()].find(
      (e) => e.info.name === modelBGuestName,
    )!;
    const otherTarget = [...targeted.aside.agents.values()].find(
      (e) => e.info.name !== modelBGuestName,
    )!;
    const beforeOther = family.sessions.get(otherTarget.info.id)!.sent.length;
    const defaultSession = family.sessions.get(defaultTarget.info.id)!;
    defaultSession.isRunning = false;
    defaultSession.emit("event", { kind: "done" });
    await sendAside(hub, "ask @unjoined about @types/node", {
      anchorMessageId: "m-anchor-3",
    });
    expect(targeted.aside.agents.size).toBe(2);
    expect(
      defaultSession.sent.some((text) => text.includes("ask @unjoined about @types/node")),
    ).toBe(true);
    expect(family.sessions.get(otherTarget.info.id)!.sent.length).toBe(beforeOther);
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

  it("caps non-primary advisors at three per aside while allowing 0/1 primary model (max 4 total)", async () => {
    const { family, hub } = hubFamily({
      models: () =>
        piModels(
          "guest-model-1",
          "guest-model-2",
          "guest-model-3",
          "guest-model-4",
          "openai-codex/gpt-5.4",
        ),
    });
    const primaryModel = [...family.parent.agents.values()][0].info.model;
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
    ).rejects.toThrow(/guest limit \(3\)/);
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
      /guest limit \(3\)/,
    );
    // Parent primary/lead model still fits in its 0/1 seat alongside the 3 guests (total 4).
    await hub.inviteAdvisor(sent.aside.id, advisorSpec(primaryModel));
    expect(sent.aside.agents.size).toBe(4);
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

  it("keeps a prior guest name when both colliding models are picked together", async () => {
    const { hub } = hubFamily({
      models: () => piModels("model-a", "model-b"),
    });
    const first = await sendAside(hub, "first", {
      advisors: [{ name: "X", model: "model-a", avatar: "x", color: "#000" }],
    });
    const priorName = [...first.aside.agents.values()].find((e) => e.info.model === "model-a")!.info
      .name;
    expect(isAsideGuestName(priorName)).toBe(true);
    const second = await sendAside(hub, "both please", {
      anchorMessageId: "m-anchor-2",
      advisors: [advisorSpec("model-b"), advisorSpec("model-a")],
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
    const sent = await sendAside(hub, "please weigh in", {
      anchorMessageId: "m-anchor-3",
      advisors: [advisorSpec("model-c"), advisorSpec("model-a"), advisorSpec("model-b")],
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
});

describe("Q6 unified aside quote hydration, recipient-aware formatting, and inbound framing", () => {
  it("formatAsideQuotePrompt renders all 4 recipient/source roles, unloaded excerpt, anchorStale, and Asked dedup", () => {
    const baseSources = [
      {
        workspaceId: "ws-aside-1",
        messageId: "r-fork",
        agentId: "adv-fork",
        agentName: "Perseus",
        content: "Fork branch finding.",
        contextMode: "fork" as const,
        forkedFromAgentId: "agent-perseus",
        asked: "Check lock contention",
      },
      {
        workspaceId: "ws-aside-1",
        messageId: "r-fresh-same",
        agentId: "adv-fresh-same",
        agentName: "Perseus",
        agentModel: "gpt-5.5",
        content: "Fresh same-name finding.",
        contextMode: "fresh" as const,
        asked: "Check lock contention",
      },
      {
        workspaceId: "ws-aside-1",
        messageId: "r-fresh-other",
        agentId: "adv-sigrika",
        agentName: "Sigrika",
        content: "Fresh other finding.",
        contextMode: "fresh" as const,
        asked: "What about memory leaks?",
      },
      {
        workspaceId: "ws-aside-gone",
        messageId: "r-gone",
        agentId: "",
        agentName: "aside advisor",
        content: "Cached excerpt.",
        unloaded: true,
      },
    ];

    const toPerseus = formatAsideQuotePrompt({
      anchorPreview: "Store tokens in localStorage",
      anchorAuthor: "Perseus",
      anchorStale: true,
      sources: baseSources,
      recipient: { id: "agent-perseus", name: "Perseus", model: "gpt-5.5" },
      userText: "Reconcile these.",
    });
    expect(toPerseus).toBe(
      [
        '[Read-only aside on Perseus\'s message "Store tokens in localStorage"]',
        "(The main thread has continued since that message; reconcile with current context and repo state.)",
        "— Perseus (a read-only branch of YOU, forked at that message; separate session):",
        '  Asked: "Check lock contention"',
        "Fork branch finding.",
        "— Perseus (separate fresh read-only advisor using your name/model; no memory of this thread):",
        "Fresh same-name finding.",
        "— Sigrika (fresh read-only advisor; saw only the anchored message and this aside):",
        '  Asked: "What about memory leaks?"',
        "Fresh other finding.",
        "— aside advisor (read-only aside; excerpt):",
        "Cached excerpt.",
        "",
        "Reconcile these.",
      ].join("\n"),
    );

    const toAyanami = formatAsideQuotePrompt({
      anchorPreview: "Store tokens in localStorage",
      anchorAuthor: "Perseus",
      anchorStale: false,
      sources: baseSources.slice(0, 3),
      recipient: { id: "agent-ayanami", name: "Ayanami" },
      userText: "Apply findings.",
    });
    expect(toAyanami).not.toContain("main thread has continued");
    expect(toAyanami).toContain("— Perseus (read-only branch of Perseus forked at that message):");
    expect(toAyanami).toContain(
      "— Perseus (fresh read-only advisor; saw only the anchored message and this aside):",
    );
    expect(toAyanami).not.toContain("branch of YOU");
    expect(toAyanami).not.toContain("using your name");

    // Same name but different model must not claim the models match.
    const toPerseusDifferentModel = formatAsideQuotePrompt({
      anchorPreview: "Store tokens in localStorage",
      anchorAuthor: "Perseus",
      anchorStale: false,
      sources: [baseSources[1]],
      recipient: { id: "agent-perseus", name: "Perseus", model: "gpt-6.0" },
      userText: "Check this.",
    });
    expect(toPerseusDifferentModel).toContain(
      "— Perseus (separate fresh read-only advisor using your name; no memory of this thread):",
    );
    expect(toPerseusDifferentModel).not.toContain("name/model");

    // Advisory-only ACP fork quoted to its origin agent must not assert that no edits occurred.
    const acpForkPrompt = formatAsideQuotePrompt({
      anchorPreview: "Store tokens in localStorage",
      anchorAuthor: "Perseus",
      anchorStale: false,
      sources: [
        {
          ...baseSources[0],
          agentModel: "antigravity-acp/gemini-3-pro",
        },
      ],
      recipient: { id: "agent-perseus", name: "Perseus", model: "antigravity-acp/gemini-3-pro" },
      userText: "Check this.",
    });
    expect(acpForkPrompt).not.toContain("made no edits");
  });

  it("hydrateAsideQuote authoritatively hydrates fork/fresh metadata, Asked extraction, display order, anchorStale, and recipient-relative queued envelopes", async () => {
    const family = makeFamily({
      autoSend: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { parent, aside, parentAgent, advisor: forkedAdvisor, registry, sessions } = family;
    // Rename parentAgent to Perseus and add a second main agent Ayanami.
    parentAgent.name = "Perseus";
    const ayanami = parent.addAgent(
      "Ayanami",
      "gpt-5.5",
      "avatars/Ayanami.jpg",
      "#88f",
      { backend: "codex" } as never,
      undefined,
      { announce: false },
    );
    const sigrika = aside.addAgent(
      "Sigrika",
      "gpt-5.5",
      "avatars/Sigrika.jpg",
      "#fb7",
      { backend: "codex", readOnly: true } as never,
      undefined,
      { announce: false },
    );
    aside.aside!.anchor.author = "Perseus";
    aside.aside!.anchor.content = "Cache tokens in localStorage";
    aside.aside!.advisors[forkedAdvisor.id] = {
      agentId: forkedAdvisor.id,
      presetName: "Perseus",
      readOnlyEnforcement: "hard",
      contextMode: "fork",
      forkedFrom: { workspaceId: parent.id, agentId: parentAgent.id, messageId: "m-anchor" },
    };
    aside.aside!.advisors[sigrika.id] = {
      agentId: sigrika.id,
      presetName: "Sigrika",
      readOnlyEnforcement: "hard",
      contextMode: "fresh",
    };

    const longQuestion = `@Perseus, @Sigrika: ${"a".repeat(240)}`;
    // Parallel fanout: index 0 is Perseus (finishes later, ts=200), index 1 is Sigrika (finishes earlier, ts=150).
    aside.messages.push(
      testMsg("u-f0", longQuestion, 100, {
        kind: "user",
        queuedFor: forkedAdvisor.id,
        aside: { fanout: "f1", index: 0, included: [] },
      }),
      testMsg("u-f1", longQuestion, 101, {
        kind: "user",
        queuedFor: sigrika.id,
        aside: { fanout: "f1", index: 1, included: [] },
      }),
      testMsg("r-sigrika", "Authoritative Sigrika reply.", 150, {
        agentId: sigrika.id,
        replyTo: "u-f1",
      }),
      testMsg("r-perseus", "Authoritative Perseus fork reply.", 200, {
        agentId: forkedAdvisor.id,
        replyTo: "u-f0",
      }),
    );

    const { hub } = makeWorkspaceHub(registry);
    const perseusSession = sessions.get(parentAgent.id)!;
    const ayanamiSession = sessions.get(ayanami.id)!;

    // 1. No accepted messages after m-anchor (a queued message and an outcome_unknown message) -> anchorStale must be false.
    parent.messages.push(
      testMsg("u-queued-only", "Not yet delivered", 50, {
        kind: "user",
        status: "queued",
        queuedFor: ayanami.id,
      }),
      testMsg("u-unknown-only", "Unconfirmed dispatch", 51, {
        kind: "user",
        status: "outcome_unknown",
      }),
    );

    // Send with spoofed client labels/contextMode and reversed timestamp order [r-sigrika, r-perseus].
    await hub.sendMessage(parent.id, "Apply both", parentAgent.id, undefined, {
      messageId: "r-sigrika",
      agentId: "spoof-id",
      content: "spoofed excerpt",
      workspaceId: aside.id,
      asideId: aside.id,
      anchorMessageId: "spoof-anchor",
      anchorPreview: "spoof preview",
      anchorAuthor: "SpoofAuthor",
      anchorStale: true,
      sources: [
        {
          workspaceId: aside.id,
          messageId: "r-sigrika",
          agentId: "spoof-1",
          agentName: "SpoofSigrika",
          content: "spoof sigrika",
          contextMode: "fork",
          forkedFromAgentId: parentAgent.id,
        },
        {
          workspaceId: aside.id,
          messageId: "r-perseus",
          agentId: "spoof-2",
          agentName: "SpoofPerseus",
          content: "spoof perseus",
          contextMode: "fresh",
        },
      ],
    });

    const perseusPrompt = perseusSession.sent.at(-1)!;
    expect(perseusPrompt).toContain(
      '[Read-only aside on Perseus\'s message "Cache tokens in localStorage"]',
    );
    expect(perseusPrompt).not.toContain("main thread has continued");
    expect(perseusPrompt).not.toContain("Spoof");
    // projectAsideDisplayItems places Perseus (index 0) BEFORE Sigrika (index 1) despite later timestamp.
    const idxPerseus = perseusPrompt.indexOf(
      "— Perseus (a read-only branch of YOU, forked at that message; separate session):",
    );
    const idxSigrika = perseusPrompt.indexOf(
      "— Sigrika (fresh read-only advisor; saw only the anchored message and this aside):",
    );
    expect(idxPerseus).toBeGreaterThan(-1);
    expect(idxSigrika).toBeGreaterThan(idxPerseus);
    expect(perseusPrompt).toContain("Authoritative Perseus fork reply.");
    expect(perseusPrompt).toContain("Authoritative Sigrika reply.");
    // Leading @Perseus, @Sigrika: stripped, truncated to 200 chars, and deduplicated across both sources.
    const askedMatches = perseusPrompt.match(/  Asked: "a{199}…"/g) ?? [];
    expect(askedMatches).toHaveLength(1);

    // Persisted forwardRef carries server-authoritative contextMode and names (never client-trusted),
    // and multi-source preview uses " | " with no middot.
    const firstUserRow = parent.messages.filter((m) => m.kind === "user").at(-1)!;
    expect(firstUserRow.forwardRef?.preview).toContain(" | ");
    expect(firstUserRow.forwardRef?.preview).not.toContain(" · ");
    expect(firstUserRow.forwardRef?.sources).toEqual([
      expect.objectContaining({
        agentName: "Perseus",
        messageId: "r-perseus",
        contextMode: "fork",
      }),
      expect.objectContaining({
        agentName: "Sigrika",
        messageId: "r-sigrika",
        contextMode: "fresh",
      }),
    ]);

    // 2. Now main thread has an accepted message after m-anchor -> anchorStale is true for BOTH fork & fresh,
    // and targeting busy Ayanami freezes recipient-relative prompt in queuedEnvelope before dispatch!
    ayanamiSession.isRunning = true;
    await hub.sendMessage(parent.id, "@Ayanami take over", ayanami.id, undefined, {
      messageId: "r-perseus",
      agentId: forkedAdvisor.id,
      content: "excerpt",
      workspaceId: aside.id,
      asideId: aside.id,
      anchorMessageId: "m-anchor",
      sources: [
        {
          workspaceId: aside.id,
          messageId: "r-perseus",
          agentId: forkedAdvisor.id,
          agentName: "Perseus",
          content: "excerpt",
        },
      ],
    });
    const queuedForAyanami = parent.messages
      .filter((m) => m.kind === "user" && m.queuedFor === ayanami.id)
      .at(-1)!;
    expect(queuedForAyanami.status).toBe("queued");
    expect(queuedForAyanami.queuedEnvelope?.text).toContain(
      "(The main thread has continued since that message; reconcile with current context and repo state.)",
    );
    expect(queuedForAyanami.queuedEnvelope?.text).toContain(
      "— Perseus (read-only branch of Perseus forked at that message):",
    );
    expect(queuedForAyanami.queuedEnvelope?.text).not.toContain("branch of YOU");
    expect(queuedForAyanami.queuedEnvelope?.text).not.toContain("[Quoted from");

    // 3. Unloaded / deleted aside fallback makes NO fork claims and marks excerpt.
    perseusSession.isRunning = false;
    perseusSession.emit("event", { kind: "done" });
    await hub.sendMessage(parent.id, "Use cached note", parentAgent.id, undefined, {
      messageId: "r-deleted",
      agentId: "ghost",
      content: "Old cached text",
      workspaceId: "ws-aside-deleted",
      asideId: "ws-aside-deleted",
      anchorMessageId: "m-anchor",
      anchorPreview: "Deleted anchor",
      anchorAuthor: "SpoofAuthor",
      anchorStale: true,
      sources: [
        {
          workspaceId: "ws-aside-deleted",
          messageId: "r-deleted",
          agentId: "ghost",
          agentName: "SpoofedPerseus",
          content: "Old cached text",
          contextMode: "fork",
          forkedFromAgentId: parentAgent.id,
        },
      ],
    });
    const fallbackPrompt = perseusSession.sent.at(-1)!;
    expect(fallbackPrompt).toContain('[Read-only aside on message "Deleted anchor"]');
    expect(fallbackPrompt).toContain(
      "— aside advisor (read-only aside; excerpt):\nOld cached text",
    );
    expect(fallbackPrompt).not.toContain("SpoofedPerseus");
    expect(fallbackPrompt).not.toContain("branch of YOU");
    expect(fallbackPrompt).not.toContain("forked");
    expect(fallbackPrompt).not.toContain("[Quoted from");
    const fallbackRow = parent.messages.filter((m) => m.kind === "user").at(-1)!;
    expect(fallbackRow.forwardRef?.sources).toEqual([
      { agentName: "aside advisor", messageId: "r-deleted" },
    ]);

    // 4. Legacy single-message aside quote without sources still hydrates through formatAsideQuotePrompt (never [Quoted from]).
    perseusSession.isRunning = false;
    perseusSession.emit("event", { kind: "done" });
    await hub.sendMessage(parent.id, "Check Sigrika's note", parentAgent.id, undefined, {
      messageId: "r-sigrika",
      agentId: sigrika.id,
      content: "clipped",
      workspaceId: aside.id,
      asideId: aside.id,
      anchorMessageId: "m-anchor",
    });
    const singlePrompt = perseusSession.sent.at(-1)!;
    expect(singlePrompt).toContain(
      "— Sigrika (fresh read-only advisor; saw only the anchored message and this aside):",
    );
    expect(singlePrompt).toContain("Authoritative Sigrika reply.");
    expect(singlePrompt).not.toContain("[Quoted from");

    // 5. Loaded aside rejects nonexistent message IDs and non-advisor (user/system) rows instead of lending provenance.
    await expect(
      hub.sendMessage(parent.id, "Forge missing", parentAgent.id, undefined, {
        messageId: "r-does-not-exist",
        agentId: forkedAdvisor.id,
        content: "Forged content",
        workspaceId: aside.id,
        asideId: aside.id,
        anchorMessageId: "m-anchor",
        sources: [
          {
            workspaceId: aside.id,
            messageId: "r-does-not-exist",
            agentId: forkedAdvisor.id,
            agentName: "Perseus",
            content: "Forged content",
          },
        ],
      }),
    ).rejects.toThrow("Quoted aside reply not found");

    // 6. Rejects a mixed-aside bundle whose sources come from two different asides.
    const otherAside = new Workspace(
      "ws-aside-other",
      "Aside Other",
      "proj",
      "local",
      parent.cwd,
      workspaceRegistry(new FakeHost()),
      workspaceCallbacks,
    );
    otherAside.aside = {
      parentWorkspaceId: parent.id,
      anchorMessageId: "m-anchor",
      anchor: { messageId: "m-anchor", author: "Perseus", content: "Other anchor" },
      advisors: {},
    };
    const otherAdvisor = otherAside.addAgent(
      "Denia",
      "gpt-5.5",
      "avatars/Denia.jpg",
      "#88f",
      { backend: "codex", readOnly: true } as never,
      undefined,
      { announce: false },
    );
    otherAside.messages.push(
      testMsg("r-other-1", "Other aside reply.", 50, { agentId: otherAdvisor.id }),
    );
    registry.add(otherAside);
    await expect(
      hub.sendMessage(parent.id, "Mix two asides", parentAgent.id, undefined, {
        messageId: "r-perseus",
        agentId: forkedAdvisor.id,
        content: "excerpt",
        workspaceId: aside.id,
        asideId: aside.id,
        anchorMessageId: "m-anchor",
        sources: [
          {
            workspaceId: aside.id,
            messageId: "r-perseus",
            agentId: forkedAdvisor.id,
            agentName: "Perseus",
            content: "excerpt",
          },
          {
            workspaceId: otherAside.id,
            messageId: "r-other-1",
            agentId: otherAdvisor.id,
            agentName: "Denia",
            content: "other",
          },
        ],
      }),
    ).rejects.toThrow("Quoted aside bundle must belong to a single aside");

    await expect(
      hub.sendMessage(parent.id, "Forge user row", parentAgent.id, undefined, {
        messageId: "u-f0",
        agentId: null,
        content: "User text as advisor",
        workspaceId: aside.id,
        asideId: aside.id,
        anchorMessageId: "m-anchor",
        sources: [
          {
            workspaceId: aside.id,
            messageId: "u-f0",
            agentId: "",
            agentName: "Perseus",
            content: "User text as advisor",
          },
        ],
      }),
    ).rejects.toThrow("Quoted aside reply not found");

    // 6. Asked: preserves unknown @tokens (treated as plain text by Q5) while stripping matching participant model aliases.
    aside.messages.push(
      testMsg("u-unknown-at", "@deprecated is this annotation still supported?", 300, {
        kind: "user",
        queuedFor: sigrika.id,
      }),
      testMsg("r-unknown-at", "Still supported for now.", 301, {
        agentId: sigrika.id,
        replyTo: "u-unknown-at",
      }),
      testMsg("u-model-alias", "@gpt-5.5 check the lock path", 310, {
        kind: "user",
        queuedFor: sigrika.id,
      }),
      testMsg("r-model-alias", "Lock path is clean.", 311, {
        agentId: sigrika.id,
        replyTo: "u-model-alias",
      }),
    );
    perseusSession.isRunning = false;
    perseusSession.emit("event", { kind: "done" });
    await hub.sendMessage(parent.id, "Review unknown @", parentAgent.id, undefined, {
      messageId: "r-unknown-at",
      agentId: sigrika.id,
      content: "clipped",
      workspaceId: aside.id,
      asideId: aside.id,
      sources: [
        {
          workspaceId: aside.id,
          messageId: "r-unknown-at",
          agentId: sigrika.id,
          agentName: "Sigrika",
          content: "clipped",
        },
        {
          workspaceId: aside.id,
          messageId: "r-model-alias",
          agentId: sigrika.id,
          agentName: "Sigrika",
          content: "clipped",
        },
      ],
    });
    const askedTokenPrompt = perseusSession.sent.at(-1)!;
    expect(askedTokenPrompt).toContain(
      '  Asked: "@deprecated is this annotation still supported?"',
    );
    expect(askedTokenPrompt).toContain('  Asked: "check the lock path"');
  });

  it("buildAsidePrompt prepends identity line and live-state framing on first turn for both fresh and forked advisors", () => {
    const asideState: AsideState = {
      parentWorkspaceId: "ws-parent",
      anchorMessageId: "m-1",
      anchor: { messageId: "m-1", agentId: "p1", author: "Perseus", content: "Original reply" },
      advisors: {
        a1: { agentId: "a1", readOnlyEnforcement: "hard", contextMode: "fork" },
        a2: { agentId: "a2", readOnlyEnforcement: "hard", contextMode: "fresh" },
      },
    };
    const soloAgents = new Map<string, AgentInfo>([
      ["a1", agentInfo("a1", "Perseus", "m1", "p", "#ccc")],
    ]);
    const duoAgents = new Map<string, AgentInfo>([
      ["a1", agentInfo("a1", "Perseus", "m1", "p", "#ccc")],
      ["a2", agentInfo("a2", "Sigrika", "m2", "s", "#fb7")],
    ]);

    const soloFork = buildAsidePrompt({
      aside: asideState,
      messages: [],
      agents: soloAgents,
      targetAgentId: "a1",
      userText: "Check this",
    });
    expect(soloFork.prompt).toContain(
      "[You are Perseus, a forked read-only advisor in this aside.]",
    );
    expect(soloFork.prompt).not.toContain("other participants:");
    expect(soloFork.prompt).toContain(ASIDE_FORK_FRAMING);
    expect(soloFork.prompt).toContain("main session may have continued past the anchored message");
    expect(soloFork.prompt).toContain(
      "files on disk and project records reflect current live state",
    );

    const duoFork = buildAsidePrompt({
      aside: asideState,
      messages: [],
      agents: duoAgents,
      targetAgentId: "a1",
      userText: "Check this",
    });
    expect(duoFork.prompt).toContain(
      "[You are Perseus, a forked read-only advisor in this aside; other participants: Sigrika.]",
    );

    const duoFresh = buildAsidePrompt({
      aside: asideState,
      messages: [],
      agents: duoAgents,
      targetAgentId: "a2",
      userText: "Check this",
    });
    expect(duoFresh.prompt).toContain(
      "[You are Sigrika, a fresh read-only advisor in this aside; other participants: Perseus.]",
    );
    expect(duoFresh.prompt).toContain(ASIDE_FRESH_FRAMING);
    expect(duoFresh.prompt).toContain("main session may have continued past the anchored message");
    expect(duoFresh.prompt).toContain(
      "files on disk and project records reflect current live state",
    );
    expect(duoFresh.prompt).toContain("[Anchored message context]:");

    // Second turn omits both identity line and framing.
    const turn2 = buildAsidePrompt({
      aside: asideState,
      messages: [
        testMsg("u1", "Check this", 1, { kind: "user", queuedFor: "a2" }),
        testMsg("r1", "Looks ok", 2, { agentId: "a2", replyTo: "u1" }),
      ],
      agents: duoAgents,
      targetAgentId: "a2",
      userText: "Follow up",
    });
    expect(turn2.prompt).not.toContain("[You are ");
    expect(turn2.prompt).not.toContain(ASIDE_FRESH_FRAMING);
    expect(turn2.prompt).toBe("Follow up");
  });
});
