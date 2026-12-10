// @module-tag mixed-tier
import { readAcp } from "../../src/config/runtime";
import { deferred } from "./helpers/async";
import { migrateInstance, migrationTest } from "./helpers/migrate-instance";
import { performance } from "node:perf_hooks";
import { emptyUsage } from "./fakes";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ccpaObservation } from "../../src/acp-proxy/limit-evidence";
import { ACP_PREPARE_STEP } from "../../src/session/acp/auth";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { closeHistory, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { SessionEventMeta } from "../../src/session/handle";
import { PiRpcResponseError } from "../../src/session/pi-rpc";
import { PiSession } from "../../src/session/pi";
import { readLifecycle } from "../../src/session/lifecycle";
import {
  createPiBranchedSession,
  readSessionLeafId,
  readSessionLeafIdCached,
} from "../../src/session/pi-storage";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionConfig, SessionState, StreamEvent } from "../../src/session/types";

import { piFrame, piReply } from "../snap/pi-wire";
import { piHarness, privateAcpRoute, type PiHarnessOverrides } from "./helpers/pi-session-harness";
import { writeSession } from "./helpers/pi-wire-harness";
import { workspaceCallbacks } from "./helpers/workspace-fixture";
import { setupProjects } from "./projectHarness";
import {
  leadToolset,
  standaloneToolset,
  workerToolset,
  type PanelApi,
} from "../../src/project/tools";
import type { Project } from "../../src/project/store";
import { yaatLayout } from "../../src/storage/layout";

import {
  piSessionTestFiles,
  stubLocalRegistry,
  capturedUserEnd,
  type PiTestRequest as Frame,
} from "./helpers/pi-test-scenarios";
import { sessionMessage } from "./helpers/subagent-artifacts";

type SessionHarness = ReturnType<typeof harness>;
type SessionClient = SessionHarness["clients"][number];
type EmitFrame = SessionClient["event"];
const files = piSessionTestFiles("pi-session-test-");
const { tempDir: temp, cleanup } = files;
const harness = (options?: PiHarnessOverrides) => piHarness(files, options);

function requests(wire: Frame[], type: string) {
  return wire.filter((frame) => frame.type === type);
}

function promptTexts(wire: Frame[] = []) {
  return requests(wire, "prompt").map((frame) => frame.message);
}

function waitForWrite(h: SessionHarness, type: string) {
  return vi.waitFor(() => {
    const frame = h.clients[0]?.wire.find((item) => item.type === type);
    expect(frame).toBeDefined();
    return frame!;
  });
}

function confirmed(config: SessionConfig): SessionState {
  const file = path.join(config.cwd, "saved.jsonl");
  writeSession(file, "saved", config.cwd, [
    sessionMessage("one", null, { role: "user", content: "first" }),
  ]);
  return { config, sessionId: "saved", sessionFile: file, usage: emptyUsage };
}

function assistantStart() {
  return piFrame("message_start", { role: "assistant" });
}

function assistantEnd(
  content: Array<Record<string, unknown>>,
  stopReason = "stop",
  fields?: {
    errorMessage?: string;
    provider?: string;
    model?: string;
    api?: string;
    yaatLimitReset?: number;
  },
) {
  const frame = piFrame("message_end", { role: "assistant" });
  return { ...frame, message: { ...frame.message, content, stopReason, ...fields } };
}

function workspaceWithPi(h: SessionHarness, callbacks: Partial<WorkspaceCallbacks> = {}) {
  const registry = stubLocalRegistry("Local", {
    createSession: () => h.session,
    restoreSession: (_id, state) => PiSession.fromState(state),
  });
  const ws = new Workspace("ws", "test", "project", "local", h.dir, registry, {
    ...workspaceCallbacks,
    ...callbacks,
  });
  const agent = ws.addAgent("Pi", "mock/test", "", "", { backend: "pi" });
  return { ws, registry, agent };
}
function workspaceContext(ws: Workspace) {
  return ws.getInfo().agents[0].context;
}
function finishRecordedAssistant(event: EmitFrame) {
  event(piFrame("message_end", { role: "assistant" }));
  event(piFrame("agent_settled"));
}

function readRecordedPrompt(event: EmitFrame) {
  event(piFrame("agent_start"));
  event(piFrame("message_end", { role: "user" }));
}

it(
  "sends current project-local instructions through the Pi bridge on start and reload",
  { tags: ["fast"] },
  async () => {
    const projectHarness = setupProjects();
    const { project, lead } = projectHarness.create("project");
    const h = harness({ config: { cwd: projectHarness.root }, retire: {} });
    h.session.setPanelTools(projectHarness.manager.toolsFor(lead));
    const file = path.join(yaatLayout(projectHarness.base).projectDir(project.id), "AGENTS.md");
    fs.writeFileSync(file, "First project directive");
    await h.session.ensureStarted();
    expect(h.toolsets.at(-1)?.instructions).toContain("First project directive");

    await h.session.retireIdleProcess(new AbortController().signal);
    fs.writeFileSync(file, "Updated project directive");
    await h.session.ensureStarted();
    expect(h.toolsets.at(-1)?.instructions).toContain("Updated project directive");
    expect(h.toolsets.at(-1)?.instructions).not.toContain("First project directive");
  },
);
migrationTest("resumes the exact migrated Pi leaf without sending a new prompt", async () => {
  const h = harness({
    state(cfg) {
      const state = confirmed(cfg);
      const base = path.join(cfg.cwd, "instance");
      const repo = path.join(cfg.cwd, "checkout");
      fs.mkdirSync(repo);
      const old = path.join(base, "pi-sessions", "ws", "native.jsonl");
      fs.mkdirSync(path.dirname(old), { recursive: true });
      fs.renameSync(state.sessionFile!, old);
      state.sessionFile = old;
      const workspace = { agents: [{ session: state }] };
      const cache = path.join(base, ".agent-team/cache/workspaces");
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(path.join(cache, "ws.json"), JSON.stringify(workspace));
      migrateInstance(base, repo);
      const restored = JSON.parse(
        fs.readFileSync(path.join(base, "cache/workspaces/ws.json"), "utf8"),
      ) as typeof workspace;
      return restored.agents[0].session;
    },
  });
  await h.session.ensureStarted();
  expect(h.factory.mock.calls[0][0].args).toContain(
    path.join(fs.realpathSync(h.dir), "instance/logs/pi-sessions/ws/native.jsonl"),
  );
  expect(promptTexts(h.clients[0].wire)).toEqual([]);
});

describe("ACP binding idle timeout", { tags: ["fast"] }, () => {
  it.each([
    [undefined, "600000"],
    ["5000", "5000"],
  ] as const)("defaults to 600000 ms with environment override %s", async (override, expected) => {
    const { session, factory } = harness({
      config: { piAcp: readAcp({}) },
      options: { env: { PI_ANTIGRAVITY_BINDING_IDLE_MS: override } },
    });
    await session.ensureStarted();
    expect(factory.mock.lastCall![0].env?.PI_ANTIGRAVITY_BINDING_IDLE_MS).toBe(expected);
  });
  it("ignores retired binding_idle_seconds in [pi.acp]", () =>
    expect(readAcp({ binding_idle_seconds: 600 })).toEqual({
      binary: undefined,
      permissions: undefined,
      runtime_updates: undefined,
    }));

  const project = { id: "p", name: "Project", root: "/repo" } as Project;
  const api = {} as PanelApi;
  it.each([
    ["standalone", standaloneToolset(), "mock", undefined, undefined, 300_000],
    ["lead", leadToolset(api, project, "notes", []), "mock", undefined, undefined, 300_000],
    [
      "worker",
      workerToolset(api, "w", project, "notes"),
      "antigravity-acp",
      "http",
      undefined,
      60_000,
    ],
    [
      "isolated",
      workerToolset(api, "w", project, "notes", true),
      "antigravity-acp",
      undefined,
      1800,
      60_000,
    ],
    [
      "unreported",
      workerToolset(api, "w", project, "notes", false, true),
      "antigravity-acp",
      undefined,
      1800,
      process.platform === "linux" ? 300_000 : 110_000,
    ],
    [
      "lead-dynamic-http",
      leadToolset(api, project, "notes", []),
      "antigravity-acp",
      "http",
      1800,
      110_000,
    ],
    [
      "lead-short-overlay",
      leadToolset(api, project, "notes", []),
      "antigravity-acp",
      undefined,
      120,
      110_000,
    ],
  ] as const)(
    "clamps %s ask_questions timeout on %s (transport=%s, overlay=%s) to %dms",
    async (_case, toolset, provider, transport, overlaySeconds, expectedMs) => {
      const h = harness({
        startupModel: { provider, id: "test" },
        models: [{ provider, id: "test", contextWindow: 100 }],
        options: {
          env: {
            AGY_ACP_BIN: "/opt/bin/yaat-agy-acp",
            YAAT_AGY_MCP_TRANSPORT: transport,
            YAAT_AGY_MCP_TIMEOUT_SECONDS: overlaySeconds?.toString(),
          },
        },
      });
      h.session.setPanelTools(toolset);
      await h.session.send("ask");
      readRecordedPrompt(h.emit);
      const call = h.clients[0].peer.request(
        {
          kind: "call",
          name: "ask_questions",
          callId: "q1",
          params: { questions: [{ id: "one", question: "Proceed?", options: [] }] },
        },
        new AbortController().signal,
      );
      const dialog = await vi.waitFor(() => {
        expect(h.session.pendingUiDialogs).toHaveLength(1);
        return h.session.pendingUiDialogs[0];
      });
      expect(dialog.timeoutMs).toBe(expectedMs);
      expect(
        h.session.respondToUiDialog(dialog.requestId, {
          requestId: dialog.requestId,
          cancelled: true,
        }),
      ).toBe("accepted");
      expect(await call).toEqual({
        isError: false,
        text: JSON.stringify({ status: "cancelled", message: "No answer obtained." }),
      });
    },
  );
});

describe("Pi deployment retirement", { tags: ["fast"] }, () => {
  it("holds a busy turn and can start a replacement after clean idle retirement", async () => {
    const active = harness({ retire: {} });
    await active.session.send("busy");
    const signal = new AbortController().signal;
    await expect(active.session.retireIdleProcess(signal)).rejects.toThrow("busy");
    expect(active.clients[0].end).not.toHaveBeenCalled();
    const idle = harness({ retire: {} });
    await idle.session.ensureStarted();
    const state = vi.fn();
    idle.session.on("runState", state);
    await idle.session.retireIdleProcess(signal);
    expect(state).not.toHaveBeenCalled();
    await idle.session.send("after unseal");
    expect(idle.clients).toHaveLength(2);
  });

  it("blocks a seal while an aborted idle process is still shutting down", async () => {
    const { session, clients } = harness();
    await session.ensureStarted();
    const shutdown = clients[0].rpc.shutdown.bind(clients[0].rpc);
    const closing = deferred();
    vi.spyOn(clients[0].rpc, "shutdown").mockImplementation(async () => {
      await closing.promise;
      await shutdown();
    });
    session.abort();
    try {
      expect(session.deployBusy).toBe(true);
      await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
        "Pi is busy",
      );
    } finally {
      closing.resolve();
    }
    await vi.waitFor(() => expect(session.deployBusy).toBe(false));
  });

  it("rejects deployment retirement when an idle process exits nonzero", async () => {
    const { session } = harness({ retire: { code: 1 } });
    await session.ensureStarted();
    await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
      "did not exit cleanly",
    );
  });

  it("observes an unsolicited start between process exit and stdout close", async () => {
    const { session } = harness({ retire: { trailing: { type: "agent_start" } } });
    await session.ensureStarted();
    const lease = new AbortController();
    session.on("runState", (state: string) => {
      if (state === "working") lease.abort(new Error("seal revoked"));
    });
    await expect(session.retireIdleProcess(lease.signal)).rejects.toThrow("seal revoked");
  });
});

describe("Pi boundary steering", { tags: ["fast"] }, () => {
  async function setup(override?: PiHarnessOverrides) {
    const h = harness(override);
    const claim = vi.fn(() => true);
    const finish = vi.fn();
    const source = vi.fn((_explicitOnly: boolean) => ({
      envelope: { text: "follow", inputId: "B" },
      claim,
      finish,
    }));
    h.session.setBoundarySteerSource(source);
    await h.session.send("first");
    const client = h.clients[0];
    const boundary = (open = () => true) =>
      h.register.mock.calls[0][0].onOp!({ kind: "steer", open });
    readRecordedPrompt(client.event);
    return { ...h, client, boundary, source, claim, finish, write: () => waitForWrite(h, "steer") };
  }

  it("never writes after the boundary expires during the durable claim", async () => {
    const h = await setup();
    let open = true;
    h.claim.mockImplementation(() => {
      open = false;
      return true;
    });
    await h.boundary(() => open);
    expect(h.source).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.finish.mock.calls).toEqual([["rejected"]]);
    expect(requests(h.client.wire, "steer")).toHaveLength(0);
  });

  it.each([false, true])(
    "withholds the steer cycle during compaction (retry=%s)",
    async (retry) => {
      const h = await setup();
      const changed = vi.fn();
      h.session.on("steer_turn_changed", changed);
      const before = h.session.steerTurnId;
      expect(before).toEqual(expect.any(String));
      if (retry) {
        h.client.event(piFrame("agent_end"));
        expect(h.session.steerTurnId).toBeNull();
      }
      h.client.event(piFrame("compaction_start"));
      expect(h.session.steerTurnId).toBeNull();
      await h.boundary();
      expect(h.claim).not.toHaveBeenCalled();
      h.client.event(piFrame("compaction_end"));
      expect(h.session.steerTurnId).toBe(retry ? null : before);
      if (retry) h.client.event(piFrame("agent_start"));
      const after = h.session.steerTurnId;
      if (retry) {
        expect(after).toEqual(expect.any(String));
        expect(after).not.toBe(before);
        h.client.event(piFrame("agent_end"));
        h.client.event(piFrame("agent_settled"));
      }
      expect(changed.mock.calls).toEqual(retry ? [[null], [after], [null]] : [[null], [before]]);
    },
  );

  it.each([
    ["0.1.25", true],
    ["0.1.26", true],
    ["0.2.0", true],
    ["0.1.24", false],
    ["0.1.25-alpha.1", false],
    ["invalid", false],
    ["unreadable", false],
    [undefined, false],
    ["0.1.25", false, "--no-extensions"],
    ["0.1.25", false, "-ne"],
  ] as const)(
    "gates ACP boundary steering with installed manifest %s (enabled=%s, flag=%s)",
    async (version, enabled, flag?: "--no-extensions" | "-ne") => {
      const root = path.join(temp(), "pi-antigravity-acp-provider");
      fs.mkdirSync(path.join(root, "extensions"), { recursive: true });
      fs.writeFileSync(path.join(root, "extensions/index.ts"), "");
      if (version !== undefined)
        fs.writeFileSync(
          path.join(root, "package.json"),
          version === "unreadable" ? "{" : JSON.stringify({ name: path.basename(root), version }),
        );
      const model = { provider: "antigravity-acp", id: "test" };
      const h = await setup({
        config: { piAgentDir: undefined, dataDir: temp(), piPackages: [root] },
        startupModel: model,
        models: [model],
        options: {
          piArgs: flag ? [flag, "-e", "other-provider.ts"] : undefined,
          env: { AGY_ACP_BIN: process.execPath, YAAT_PI_ACP_BOUNDARY_STEER: "1" },
        },
      });
      expect(h.session.isRunning).toBe(true);
      expect(h.factory.mock.calls[0][0].env?.YAAT_PI_ACP_BOUNDARY_STEER).toBe(
        enabled ? "1" : undefined,
      );
      if (enabled) {
        expect(h.session.steerTurnId).toEqual(expect.any(String));
        const handoff = h.boundary();
        const frame = await h.write();
        h.client.respond(frame, { disposition: "queued" });
        await handoff;
        expect(h.claim).toHaveBeenCalledOnce();
        expect(h.source).toHaveBeenCalledExactlyOnceWith(true);
      } else {
        expect(h.session.steerTurnId).toBeNull();
        await h.boundary();
        expect(h.claim).not.toHaveBeenCalled();
        expect(requests(h.client.wire, "steer")).toHaveLength(0);
      }
    },
  );

  it("invalidates the cycle on Stop before agent_settled", async () => {
    const h = await setup();
    const changed = vi.fn();
    h.session.on("steer_turn_changed", changed);
    const stopping = h.session.interrupt();
    expect(h.session.steerTurnId).toBeNull();
    await h.boundary();
    h.client.event(piFrame("agent_settled"));
    expect(await stopping).toBe(true);
    expect(h.claim).not.toHaveBeenCalled();
    expect(changed.mock.calls).toEqual([[null]]);
  });

  it.each(["denied", "exited", "admitted", "malformed"])(
    "finishes a written steer at the settlement boundary (%s)",
    async (outcome) => {
      const h = await setup();
      const handoff = h.boundary();
      const frame = await h.write();
      const reply = piReply("steer");
      if (outcome === "denied") {
        h.client.respond(frame, undefined, false);
        h.client.event(piFrame("agent_settled"));
      } else if (outcome === "exited") h.client.disconnect();
      else {
        if (outcome === "malformed") {
          delete reply.data;
          delete reply.success;
        }
        h.client.event({ ...reply, id: frame.id });
      }
      await handoff;
      if (outcome === "admitted") h.client.event(piFrame("agent_settled"));
      if (outcome === "exited") expect(h.session.steerTurnId).toBeNull();
      expect(h.finish.mock.calls).toEqual([
        [outcome === "denied" ? "rejected" : "outcome_unknown"],
      ]);
    },
  );

  it("keeps the matched input across another user message and assigns end-only output to its reply", async () => {
    const h = await setup();
    const handoff = h.boundary();
    const frame = await h.write();
    h.client.event({ ...piReply("steer"), id: frame.id });
    await handoff;
    let owner = "A";
    const replies: Record<string, string> = { A: "initial", B: "" };
    h.finish.mockImplementation(() => {
      owner = "B";
    });
    h.session.on("event", (event: StreamEvent) => {
      if (event.kind === "text_delta") replies[owner] += event.content;
    });
    for (const text of [frame.message, "another input"]) h.client.event(capturedUserEnd(text));
    h.client.event(piFrame("message_update", { update: "text_end" }));
    expect(replies).toEqual({ A: "initial", B: "xxxxx" });
    expect(h.finish.mock.calls).toEqual([["read"]]);
  });
});

it("rejects startup when the required child extensions did not register without ACP", async () => {
  const { session } = harness({
    config: { piSubagentsRoot: "fixture" },
    requiredExtensionsRegistered: false,
  });
  await expect(session.ensureStarted()).rejects.toThrow("Pi subagent RPC unavailable");
});

describe("PiSession ACP readiness", () => {
  const acp = { provider: "antigravity-acp", id: "sample" };
  const rejected = {
    disposition: "rejected",
    error: `Antigravity ACP runtime is not ready. ${ACP_PREPARE_STEP}`,
  };

  function stubRuntime(runtime = path.join(temp(), "agy")) {
    fs.writeFileSync(runtime, "not run", { mode: 0o700 });
    return runtime;
  }

  it.each([undefined, "sample"])(
    "rejects an ACP turn on model %s before writing and retries in the same Pi after setup",
    async (model) => {
      const runtime = path.join(temp(), "yaat-agy-acp");
      const h = harness({
        config: { model },
        options: { env: { AGY_ACP_BIN: runtime } },
        startupModel: model ? undefined : acp,
        models: [acp],
      });
      const onBeforeWrite = vi.fn();
      expect(await h.session.send("hello", { onBeforeWrite })).toEqual(rejected);
      expect(await h.session.send("/compact", { onBeforeWrite })).toEqual(rejected);
      expect(onBeforeWrite).not.toHaveBeenCalled();
      expect(h.clients[0].wire.some(({ type }) => type === "prompt" || type === "compact")).toBe(
        false,
      );

      stubRuntime(runtime);
      expect(await h.session.send("hello", { onBeforeWrite })).toEqual({ disposition: "started" });
      expect(onBeforeWrite).toHaveBeenCalledOnce();
      expect(h.factory).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["RPC error -32000: Authentication required", "antigravity-acp", true],
    ["RPC error -32000: Rate limit exceeded", "antigravity-acp", false],
    ["RPC error -32000: Authentication required", "mock", false],
  ])("makes %s actionable only for ACP (model %s)", async (errorMessage, provider, acp) => {
    const model = { provider, id: "test" };
    const options = { env: { AGY_ACP_BIN: stubRuntime() } };
    const { session, emit, done } = harness({ startupModel: model, models: [model], options });
    await session.send("hello");
    readRecordedPrompt(emit);
    emit(assistantEnd([], "error", { errorMessage }));
    emit(piFrame("agent_settled"));
    expect(done.mock.lastCall?.[0]).toMatchObject({
      kind: "error",
      content: acp
        ? (expect.stringContaining("/login antigravity-acp in standalone host Pi") as unknown)
        : errorMessage,
    });
  });

  it("redirects setup and policy changes for both ACP aliases even with a ready runtime", async () => {
    const h = harness({
      options: { env: { AGY_ACP_BIN: stubRuntime() } },
      disposition: "handled",
      delayedQuota: true,
    });
    const onBeforeWrite = vi.fn();
    for (const alias of ["antigravity-acp", "gemini-acp"]) {
      for (const cmd of ["setup", "update-runtime"]) {
        const result = await h.session.send(`/${alias} ${cmd}`, { onBeforeWrite });
        expect(result.disposition).toBe("rejected");
        expect(result.error).toContain(ACP_PREPARE_STEP);
      }
      for (const cmd of ["permissions  yolo", "updates automatic", "tool-activity off"]) {
        const result = await h.session.send(`/${alias}  ${cmd}`, { onBeforeWrite });
        expect(result.disposition).toBe("rejected");
        expect(result.error).toContain("managed by YAAT");
      }
    }
    expect(onBeforeWrite).not.toHaveBeenCalled();
    expect(requests(h.clients[0].wire, "prompt")).toHaveLength(0);
    expect(await h.session.send("/gemini-acp status")).toEqual({ disposition: "handled" });
    vi.useFakeTimers();
    try {
      const quota = h.session.send("/quota");
      await vi.advanceTimersByTimeAsync(31_001);
      await expect(quota).resolves.toEqual({ disposition: "handled" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PiSession dispatch and stream state", () => {
  it("applies reloaded offline mode and package exclusions at the next launch", async () => {
    const dataDir = temp();
    const packages = ["keep", "drop"].map((name) => path.join(dataDir, name));
    for (const directory of packages) fs.mkdirSync(directory);
    const h = harness({
      config: { piAgentDir: undefined, dataDir, piPackages: packages, piOffline: false },
    });
    h.session.setPiConfig({ piPackages: packages, piExcludePackages: ["drop"], piOffline: true });
    await h.session.ensureStarted();
    const settings = fs.readFileSync(path.join(dataDir, "state/pi-home/settings.json"), "utf8");
    expect(JSON.parse(settings)).toMatchObject({ packages: [fs.realpathSync.native(packages[0])] });
    expect(h.factory.mock.calls[0][0].env?.PI_OFFLINE).toBe("1");
  });

  it.each([false, true])(
    "settles manual compaction without prompting (empty=%s)",
    async (empty) => {
      const h = harness({ state: empty ? undefined : confirmed });
      const { ws, agent, registry } = workspaceWithPi(h);
      const events: StreamEvent[] = [];
      h.session.on("event", (e: StreamEvent) => events.push(e));
      const sending = empty
        ? h.session.send("/compact")
        : ws.sendMessage("/compact Keep\ndecisions", agent.id);
      const request = await waitForWrite(h, "compact");
      const client = h.clients[0];
      if (empty) {
        const tape = fs.readFileSync(
          path.join(__dirname, "fixtures/pi-compact-empty.jsonl"),
          "utf8",
        );
        for (const line of tape.trim().split("\n")) {
          const frame = JSON.parse(line) as Frame;
          client.event(frame.id ? { ...frame, id: request.id } : frame);
        }
        await expect(sending).resolves.toEqual({ disposition: "handled" });
        expect(events.find((e) => e.kind === "error")?.content).toContain("Nothing to compact");
      } else {
        expect(request.customInstructions).toBe("Keep\ndecisions");
        const result = {
          summary: "S",
          firstKeptEntryId: "kept",
          tokensBefore: 1234,
          estimatedTokensAfter: 17,
        };
        client.event({ type: "compaction_start", reason: "manual" });
        client.event({ type: "compaction_end", reason: "manual", result });
        client.respond(request, result);
        await sending;
        const expected = { tokens: 17, window: 100, estimated: true };
        expect(workspaceContext(ws)).toEqual(expected);
        expect(workspaceContext(Workspace.fromState(ws.getState(), registry))).toEqual(expected);
      }
      expect(promptTexts(client.wire)).toEqual([]);
      expect(h.session.isRunning).toBe(false);
    },
  );

  it(
    "pairs recorded compaction timing with the newly appended Pi entry",
    { tags: ["fast"] },
    async () => {
      const dataDir = temp();
      const h = harness({ state: confirmed, config: { dataDir } });
      await h.session.ensureStarted();
      const start = piFrame("compaction_start");
      const end = piFrame("compaction_end");
      const clock = vi.spyOn(Date, "now");
      try {
        clock.mockReturnValue(1000);
        h.emit(start);
        expect(readLifecycle(dataDir, "workspace")).toEqual([]);
        fs.appendFileSync(
          h.state!.sessionFile!,
          JSON.stringify({
            ...(end.result as Record<string, unknown>),
            type: "compaction",
            id: "actual-compact",
            parentId: "one",
            timestamp: new Date(1350).toISOString(),
          }) + "\n",
        );
        clock.mockReturnValue(1350);
        h.emit(end);
        expect(readLifecycle(dataDir, "workspace")).toEqual([
          expect.objectContaining({
            kind: "compaction",
            marker: "compaction",
            source: "pi",
            sessionId: "saved",
            piCompactionEntryId: "actual-compact",
            at: 1350,
            durationMs: 350,
          }),
        ]);
        clock.mockReturnValue(2000);
        h.emit(start);
        h.emit({ ...end, aborted: true });
        expect(readLifecycle(dataDir, "workspace")).toHaveLength(1);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("keeps missing terminal context unknown when earlier Pi stats arrive late", async () => {
    const h = harness();
    const { ws, registry, agent } = workspaceWithPi(h);
    await h.session.ensureStarted();
    const delayedStats = deferred<Record<string, unknown>>();
    vi.spyOn(h.clients[0].rpc, "getSessionStats")
      .mockReturnValueOnce(delayedStats.promise)
      .mockResolvedValueOnce({});
    const reply = async (text: string) => {
      await ws.sendMessage(text, agent.id);
      readRecordedPrompt(h.emit);
      finishRecordedAssistant(h.emit);
      return ws.getMessages().at(-1)!;
    };
    const firstReply = await reply("first"),
      secondReply = await reply("second");
    delayedStats.resolve({ contextUsage: { tokens: 17, contextWindow: 100 } });
    await vi.waitFor(() =>
      expect(firstReply.context).toEqual({ tokens: 17, window: 100, estimated: true }),
    );
    expect(secondReply.context).toBeNull();
    expect(workspaceContext(ws)).toBeNull();
    expect(workspaceContext(Workspace.fromState(ws.getState(), registry))).toBeNull();
  });

  it("discovers levels from each model's metadata, not the catalog session level list", async () => {
    const thinkingLevelMap = { off: null, xhigh: "extra", max: "max" };
    const models = [
      { provider: "mock", id: "plain", reasoning: false },
      { provider: "mock", id: "extended", reasoning: true, thinkingLevelMap },
    ];
    const h = harness({ models });
    await h.session.ensureStarted();
    expect(h.session.getAvailableModels().map((m) => m.effortLevels)).toEqual([
      ["off"],
      ["minimal", "low", "medium", "high", "xhigh", "max"],
    ]);
  });

  it("restores a persistently claimed steer as unknown and drains only the next FIFO input", async () => {
    const h = harness();
    const { ws, agent } = workspaceWithPi(h, {
      onSaveNow: () => saveWorkspace(h.dir, ws.getState()),
    });
    cleanup.push(() => closeHistory(h.dir));
    saveIndex(h.dir, [ws.id]);
    await ws.sendMessage("first", agent.id);
    const client = h.clients[0];
    client.event({ type: "agent_start" });
    client.event({ type: "message_end", message: { role: "user" } });
    ws.deliver(
      "lead follow",
      { role: "lead", name: "Lead", workspaceId: "lead" },
      "[From the lead] follow",
    );
    await ws.sendMessage("next", agent.id);
    const boundary = h.register.mock.calls[0][0].onOp!({ kind: "steer", open: () => true });
    const frame = await waitForWrite(h, "steer");
    expect(frame.message).toContain("[From the lead] follow");
    client.respond(frame, { disposition: "queued" });
    await boundary;
    const persisted = loadAll(h.dir)[0];
    expect(persisted.messages?.find((msg) => msg.content === "lead follow")?.status).toBe(
      "dispatching",
    );
    const fresh = harness();
    const registry = stubLocalRegistry("Local", {
      createSession: () => fresh.session,
      restoreSession: () => fresh.session,
    });
    const restored = Workspace.fromState(persisted, registry);
    restored.settlePlainDispatchingOnRestore();
    restored.dequeueNext(agent.id);
    await vi.waitFor(() => expect(promptTexts(fresh.clients[0]?.wire)).toEqual(["next"]));
    expect(restored.getMessages().find((msg) => msg.content === "lead follow")?.status).toBe(
      "outcome_unknown",
    );
    client.event({ type: "agent_settled" });
    await ws.dispose();
    await restored.dispose();
  });

  it(
    "emits one idle transition when abort cancels an opening turn",
    { tags: ["fast"] },
    async () => {
      const { session, factory } = harness();
      const states: string[] = [];
      session.on("runState", (state: string) => states.push(state));
      const sending = session.send("stop during startup");
      expect(states).toEqual(["working"]);
      session.abort();
      await expect(sending).resolves.toMatchObject({ disposition: "rejected" });
      expect(states).toEqual(["working", "idle"]);
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it(
    "separates prewrite, RPC admission, durable receipt and settlement",
    { tags: ["fast"] },
    async () => {
      const { session, clients, done } = harness();
      const accepted = vi.fn();
      session.on("user_message_accepted", accepted);
      const input = { text: "[agent-team:report:r] report", inputId: "input", reportId: "r" };
      const before = vi.fn(() => {
        expect(promptTexts(clients[0].wire)).toEqual([]);
        expect(session.sessionId).toBeTruthy();
      });
      const sending = session.send(input, { onBeforeWrite: before });
      await expect(session.send("concurrent")).resolves.toMatchObject({
        disposition: "rejected",
        retryable: true,
      });
      await expect(sending).resolves.toEqual({ disposition: "started" });
      expect(before).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          inputId: "input",
          beforeLeafId: null,
          beforeEntryCount: 0,
          generation: 0,
        }),
      );
      expect(promptTexts(clients[0].wire)).toEqual([input.text]);
      expect(accepted).not.toHaveBeenCalled();
      clients[0].event(piFrame("agent_start"));
      for (let i = 0; i < 2; i++) clients[0].event(capturedUserEnd(input.text));
      expect(accepted).toHaveBeenCalledExactlyOnceWith({
        inputId: "input",
        reportId: "r",
        generation: 0,
      });
      clients[0].event({ type: "agent_end", willRetry: true });
      expect(session.isRunning).toBe(true);
      expect(done).not.toHaveBeenCalled();
      for (let i = 0; i < 2; i++) clients[0].event(piFrame("agent_settled"));
      expect(session.isRunning).toBe(false);
      expect(done).toHaveBeenCalledOnce();
    },
  );

  it("explains only matching ACP proxy failures and keeps catalog probes route-free", () => {
    const { provider: adapter, registerSession, observe } = privateAcpRoute("private", "public");
    const env: NodeJS.ProcessEnv = {};
    adapter.bind(env, ".", undefined, undefined, true);
    expect(env.AGY_ACP_CCPA_BASE_URL).toBe("public");
    expect(registerSession).not.toHaveBeenCalled();
    adapter.bind({}, ".");
    adapter.begin("antigravity-acp", "m");
    const error = "Antigravity ACP error -32603: Internal error: fetchAvailableModels failed";
    const failure = {
      kind: "proxy_error",
      operation: "fetchAvailableModels",
      model: "m",
      status: 502,
      attempts: 2,
      errorClass: "pre_header_eof",
    } as const;
    observe("fetchAvailableModels")(failure);
    expect(adapter.explain(error)).toMatch(/502.*closed before response headers/);
    const paused = {
      ...failure,
      status: 503,
      errorClass: "circuit_breaker",
      retryAfterMs: 1201,
    } as const;
    using clock = vi.spyOn(performance, "now").mockReturnValue(0);
    observe("fetchAvailableModels")(paused);
    expect(adapter.explain(error)).toMatch(/503.*no upstream connection was attempted.*2s/i);
    observe("streamGenerateContent")({ ...failure, operation: "streamGenerateContent" });
    expect(adapter.explain("streamGenerateContent failed")).toMatch(/502/);
    expect(adapter.explain(error + ": authentication required")).toMatch(
      /^Antigravity ACP authentication failed/,
    );
    for (const raw of [
      error + ": 429 quota exceeded",
      error + ": certificate verification failed",
      error + ": HTTP 403",
      "HTTP 503 Service Unavailable",
    ])
      expect(adapter.diagnose(raw)).toEqual({ raw, content: raw });
    expect(adapter.explain("retrieveUserQuotaSummary failed")).toBe(
      "retrieveUserQuotaSummary failed",
    );
    const timeout =
      "Antigravity ACP session/prompt timed out: no progress for 600000ms: authentication required; fetchAvailableModels failed\nquota";
    const rpc = "Pi is already processing a turn";
    expect(adapter.explain(rpc)).toBe(rpc);
    observe("streamGenerateContent")({
      ...paused,
      operation: "streamGenerateContent",
      retryAfterMs: 180000,
    });
    clock.mockReturnValue(600000);
    const explanation = adapter.explain(timeout);
    expect(explanation).toMatch(/^YAAT.*503.*No upstream connection was attempted/);
    expect(explanation.endsWith(timeout)).toBe(true);
    expect(explanation).not.toContain("Retry after");
    observe("streamGenerateContent")({ kind: "response", model: "m", limited: false });
    expect(adapter.explain(timeout)).toBe(timeout);
    for (const status of [200, 401]) {
      observe("fetchAvailableModels")(paused);
      const retry = observe("fetchAvailableModels");
      expect(adapter.explain(error)).toMatch(/503/);
      retry(ccpaObservation("fetchAvailableModels", "unknown", status, {}));
      expect(adapter.diagnose(error)).toEqual({ raw: error, content: error });
    }
    const stale = observe("fetchAvailableModels");
    stale(paused);
    adapter.retry();
    stale(paused);
    expect(adapter.explain(error)).toBe(error);
  });

  it("binds ACP transport evidence to the admitted request's turn and final provider failure", async () => {
    const model = { provider: "antigravity-acp", id: "test" };
    const { provider, observe, monitor } = privateAcpRoute();
    const recordUsage = vi.fn();
    const h = harness({
      startupModel: model,
      models: [{ ...model, thinkingLevelMap: { high: "test-high" } }],
      options: {
        env: { AGY_ACP_CCPA_BASE_URL: undefined, AGY_ACP_BIN: process.execPath },
        recordUsage,
        provider,
      },
    });
    const resetsAt = Math.floor(Date.now() / 1000) + 900;
    const limits: unknown[] = [];
    h.session.on("event", (_e, meta?: { limit?: unknown }) => {
      if (meta?.limit) limits.push(meta.limit);
    });
    const begin = async () => {
      await h.session.send("work");
      readRecordedPrompt(h.clients[0].event);
      h.clients[0].event(assistantStart());
    };
    const refusalText =
      "Usage Limit Reached\n\nYou have reached your current quota for this period.";
    const end = (error = "Antigravity quota exceeded for test.") => {
      h.clients[0].event(
        assistantEnd([{ type: "text", text: refusalText }], error ? "error" : "stop", {
          provider: model.provider,
          model: model.id,
          errorMessage: error,
        }),
      );
      h.clients[0].event(piFrame("agent_settled"));
    };
    const response = { kind: "response" as const, model: "test", limited: true, resetsAt };
    await begin();
    expect(monitor()?.activeModel()).toBe(model.id);
    monitor()?.record({
      reqId: "monitor-request",
      model: "gemini-2.5-flash-lite",
      timestamp: Date.now(),
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: "monitor:monitor-request",
        source: "acp",
        sessionId: h.session.sessionId,
      }),
    );
    const metadataFailure = () =>
      observe("fetchAvailableModels")({
        kind: "proxy_error",
        operation: "fetchAvailableModels",
        status: 502,
        model: "unknown",
        attempts: 2,
        errorClass: "pre_header_eof",
      });
    const previous = observe("streamGenerateContent");
    end(); // quota alone
    await begin();
    previous(response);
    end(); // delayed previous turn
    for (const { replies, error } of [
      { replies: [response], error: "" },
      { replies: [{ ...response, model: "other" }] },
      { replies: [response, { ...response, limited: false }] },
    ]) {
      await begin();
      for (const reply of replies) observe("streamGenerateContent")(reply);
      end(error);
    }
    expect(limits).toEqual([]);
    await begin();
    observe("streamGenerateContent")({ ...response, model: "test-high" });
    metadataFailure();
    end();
    expect(limits).toEqual([{ resetsAt, refusalText }]);
  });

  it.each(["final", "retry-success", "unknown-delivery", "bare", "acp"])(
    "only promotes turn-final native evidence (%s)",
    { tags: ["fast"] },
    async (scenario) => {
      const h = harness();
      const resetsAt = Math.floor(Date.now() / 1000) + 90;
      const limits: unknown[] = [];
      h.session.on("event", (_e, meta?: { limit?: unknown }) => {
        if (meta?.limit) limits.push(meta.limit);
      });
      await h.session.send("work");
      const { emit: event } = h;
      event(piFrame("agent_start"));
      if (scenario !== "unknown-delivery") event(piFrame("message_end", { role: "user" }));
      event(assistantStart());
      event(
        assistantEnd([{ type: "text", text: "429 refusal" }], "error", {
          errorMessage: "429 refusal",
          ...(scenario === "acp" && { provider: "antigravity-acp" }),
          ...(scenario !== "bare" && { yaatLimitReset: resetsAt }),
        }),
      );
      if (scenario === "retry-success") {
        event(piFrame("auto_retry_start"));
        event(assistantStart());
        event(assistantEnd([{ type: "text", text: "success" }]));
      }
      event(piFrame("agent_settled"));
      expect(limits).toEqual(
        scenario === "final" ? [{ resetsAt, refusalText: "429 refusal" }] : [],
      );
    },
  );

  it("enforces MIME, missing files, and the aggregate 12 MiB raw budget before dispatch", async () => {
    const { dir, session, factory, clients } = harness();
    const before = vi.fn();
    const png = Buffer.alloc(6 * 1024 * 1024);
    Buffer.from("89504e470d0a1a0a", "hex").copy(png);
    fs.writeFileSync(path.join(dir, "a.png"), png);
    fs.writeFileSync(path.join(dir, "b.png"), Buffer.concat([png, Buffer.alloc(1)]));
    fs.writeFileSync(path.join(dir, "fake.png"), "not a PNG");
    const send = (attachmentIds: string[]) =>
      session.send({ inputId: "img", text: "", attachmentIds }, { onBeforeWrite: before });
    for (const [files, error] of [
      [["fake.png"], /MIME/],
      [["missing.png"], /ENOENT/],
      [["a.png", "b.png"], /12 MiB/],
    ] as const)
      await expect(send([...files])).resolves.toMatchObject({
        disposition: "rejected",
        error: expect.stringMatching(error) as unknown,
      });
    expect(before).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(session.runState).toBe("idle");
    await expect(send(["uploads/a.png", "a.png"])).resolves.toEqual({ disposition: "started" });
    expect(before).toHaveBeenCalledTimes(1);
    expect(
      clients[0].wire.find((frame) => frame.type === "prompt")?.images as unknown[],
    ).toHaveLength(2);
  });

  it("bounds extension UI and clears a retired generation", async () => {
    const h = harness();
    const { session, emit } = h;
    const { ws, agent } = workspaceWithPi(h);
    await session.ensureStarted();
    const ui = (method: string, fields: object) =>
      emit({ type: "extension_ui_request", id: "ui", method, ...fields });
    for (let i = 0; i < 25; i++) {
      ui("setStatus", { statusKey: `s${i}`, statusText: "x".repeat(255) + "🐈" });
      ui("setWidget", { widgetKey: `w${i}`, widgetLines: Array<string>(20).fill("x".repeat(300)) });
    }
    const [saved] = ws.getExtensionUi();
    expect(saved.statuses).toHaveLength(16);
    expect(saved.statuses[0]).toEqual({ key: "s9", text: "x".repeat(255) });
    expect(saved.widgets).toHaveLength(8);
    expect(saved.widgets[0]).toMatchObject({
      key: "w17",
      lines: Array<string>(12).fill("x".repeat(256)),
    });
    ui("setStatus", { statusKey: "s24", statusText: null });
    expect(ws.getExtensionUi()).toEqual([saved]);
    session.resetContext();
    ui("setStatus", { statusKey: "late", statusText: "obsolete" });
    expect(ws.getExtensionUi()).toEqual([
      { workspaceId: ws.id, agentId: agent.id, processGeneration: 1, statuses: [], widgets: [] },
    ]);
  });
});

describe("native Pi session recovery", { tags: ["fast"] }, () => {
  it("clears old child tasks and fences the retiring Pi process during provider drain", async () => {
    const { provider } = privateAcpRoute();
    const drain = deferred();
    vi.spyOn(provider, "draining", "get").mockReturnValueOnce(drain.promise);
    const taskId = "pi:run/step%3A0";
    const h = harness({
      options: { provider },
      state(config) {
        const state = confirmed(config);
        fs.writeFileSync(
          path.join(config.cwd, "status.json"),
          JSON.stringify({
            sessionId: state.sessionFile,
            runId: "run",
            steps: [{ status: "running" }],
          }),
        );
        return { ...state, asyncTasks: [{ runId: "run", asyncDir: config.cwd, taskId }] };
      },
    });
    const { session, emit } = h;
    const event = vi.fn<(e: StreamEvent) => void>();
    session.on("event", event);
    await vi.waitFor(() => expect(session.backgroundTaskList).toHaveLength(1));
    await session.send("work");
    readRecordedPrompt(emit);
    emit(assistantEnd([{ type: "text", text: "done" }]));
    emit(piFrame("agent_settled"));
    try {
      expect(h.done).not.toHaveBeenCalled();
      session.resetContext();
      expect(session.getState().asyncTasks).toEqual([]);
      expect(event.mock.lastCall?.[0]).toMatchObject({
        kind: "subagent_done",
        subagent: { taskId, status: "stopped" },
      });
      await h.register.mock.calls[0][0].onOp?.({
        kind: "jobs_changed",
        started: { runId: "old", asyncDir: h.dir },
      });
      expect(session["children"]["runs"].size).toBe(0);
      const reopening = session.ensureStarted();
      drain.resolve();
      await reopening;
      expect(h.clients).toHaveLength(2);
      expect(session.getState().sessionFile).not.toBe(h.state!.sessionFile);
      expect(session.getState().asyncTasks).toEqual([]);
      expect(h.done.mock.lastCall?.[0]).toMatchObject({ kind: "result", interrupted: true });
    } finally {
      drain.resolve();
    }
  });

  it.each(["wrong owner", "not line one", "empty cwd", "hardlink", "missing"])(
    "refuses a saved session with %s before spawning",
    async (invalid) => {
      const h = harness({ state: confirmed });
      const file = h.state!.sessionFile!;
      h.session.setPiConfig({ cwd: invalid === "empty cwd" ? process.cwd() : h.dir });
      if (invalid === "wrong owner") writeSession(file, "wrong", h.dir);
      else if (invalid === "empty cwd") writeSession(file, "saved", "");
      else if (invalid === "not line one")
        fs.writeFileSync(file, "\n" + fs.readFileSync(file, "utf8"));
      else if (invalid === "hardlink") fs.linkSync(file, path.join(h.dir, "link.jsonl"));
      else fs.unlinkSync(file);
      await expect(h.session.ensureStarted()).rejects.toThrow(/header|private regular file|ENOENT/);
      expect(h.factory).not.toHaveBeenCalled();
    },
  );

  it.each(["header at EOF", "torn body"])("starts and sends with %s", async (kind) => {
    const h = harness({ state: confirmed });
    const file = h.state!.sessionFile!;
    if (kind === "header at EOF")
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n")[0]);
    else fs.appendFileSync(file, "\0".repeat(1494));
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await h.session.ensureStarted();
    expect(warn).not.toHaveBeenCalled();
    await expect(h.session.send("next")).resolves.toEqual({ disposition: "started" });
  });
});
describe("PiSession interrupt recovery", () => {
  it(
    "retires an unconfirmed interrupt generation and drops its late settled, exit and stats",
    { tags: ["fast"] },
    async () => {
      const h = harness({ options: { interruptTimeoutMs: 25 } });
      await h.session.send("previous");
      const old = h.clients[0];
      let delayedStats: ReturnType<typeof deferred<Record<string, unknown>>>;
      const stats = vi
        .spyOn(old.rpc, "getSessionStats")
        .mockImplementation(() => (delayedStats = deferred()).promise);
      writeSession(path.join(h.dir, "session.jsonl"), h.session.sessionId!, h.dir, [
        sessionMessage("previous", null, { role: "user", content: "previous" }),
      ]);
      old.event({ type: "turn_end" });
      old.event({ type: "agent_settled" });
      expect(stats).toHaveBeenCalledOnce();
      await h.session.send("timeout");
      await expect(h.session.interrupt()).resolves.toBe(false);
      await vi.waitFor(() => expect(old.end).toHaveBeenCalledOnce());
      expect(requests(old.wire, "abort")).toHaveLength(1);
      expect(requests(old.wire, "clear_queue")).toHaveLength(0);
      const before = vi.fn();
      await expect(h.session.send("replacement", { onBeforeWrite: before })).resolves.toEqual({
        disposition: "started",
      });
      expect(before).toHaveBeenCalledWith(expect.objectContaining({ generation: 1 }));
      expect(h.clients).toHaveLength(2);
      // Inject callbacks queued by the retired RPC generation.
      old.rpc.emit("event", { type: "agent_settled" });
      old.rpc.emit("exit", 1, null);
      delayedStats!.resolve({ tokens: { input: 500 }, contextUsage: { tokens: 42, window: 100 } });
      expect(await h.session.getContextUsage()).toBeNull();
      expect(h.session.isRunning).toBe(true);
      expect(h.session.usage.input_tokens).toBe(0);
      h.clients[1].event({ type: "agent_settled" });
      expect(h.session.runState).toBe("idle");
      expect(h.done).toHaveBeenCalledTimes(3);
    },
  );
});

describe("aside fork Pi session anchoring", { tags: ["fast"] }, () => {
  const U = { role: "user", content: [{ type: "text", text: "question" }] };
  const A = { role: "assistant", content: [{ type: "text", text: "answer" }] };
  const U1 = sessionMessage("u1", null, U);
  const A1 = sessionMessage("a1", "u1", A);
  const U2 = sessionMessage("u2", "c1", U);
  const E = (type: string, id: string, parentId: string, extra: object = {}) => ({
    type,
    id,
    parentId,
    ...extra,
  });
  function branchedHarness(over: PiHarnessOverrides = {}) {
    const dir = temp();
    const file = path.join(dir, "branched.jsonl");
    writeSession(file, "branched-session", dir, [U1, A1]);
    const initial = { sessionId: "branched-session", sessionFile: file };
    const config = { cwd: dir, effort: "high", initialSession: initial, ...over.config };
    return { dir, file, h: harness({ ...over, config }) };
  }
  function repairHarnessEntry(file: string): string | null {
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    let previousId: string | null = null;
    const repaired = lines.map((line, index) => {
      if (index === 0) return line;
      const entry = JSON.parse(line) as Record<string, unknown>;
      entry.id = typeof entry.id === "string" && entry.id ? entry.id : `harness-user-${index}`;
      if (!(entry.parentId === null || (typeof entry.parentId === "string" && entry.parentId)))
        entry.parentId = previousId;
      previousId = String(entry.id);
      return JSON.stringify(entry);
    });
    fs.writeFileSync(file, repaired.join("\n") + "\n");
    return previousId;
  }
  const appendEntries = (h: SessionHarness, entries: object[]) => {
    const body = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    fs.appendFileSync(h.clients[0].sessionFile, body);
  };
  async function settledTurn(append: (parentId: string | null) => object[], aborted = false) {
    const h = harness({ state: confirmed });
    await h.session.send("second question");
    h.emit(piFrame("agent_start"));
    h.emit(capturedUserEnd("second question"));
    appendEntries(h, append(repairHarnessEntry(h.clients[0].sessionFile)));
    h.emit(assistantEnd([{ type: "text", text: "answer" }]));
    h.emit({ type: "agent_settled", ...(aborted ? { aborted: true } : {}) });
    return h;
  }
  const lastResult = (h: SessionHarness) => h.done.mock.calls.at(-1)![0];
  function branchTo(dir: string, file: string, id: string, leafId: string, out: string) {
    return createPiBranchedSession({
      source: { file, id },
      cwd: dir,
      leafId,
      targetDir: path.join(dir, out),
    });
  }
  it("resumes an initial branched session without spawning until first use, applying effort", async () => {
    const { file, h } = branchedHarness();
    expect(h.factory).not.toHaveBeenCalled();
    const state = h.session.getState();
    expect(state).toMatchObject({ sessionId: "branched-session", sessionFile: file });
    await h.session.ensureStarted();
    expect(h.factory.mock.calls[0][0].args).toContain(file);
    expect(h.clients[0].wire).toContainEqual(
      expect.objectContaining({ type: "set_thinking_level", level: "high" }),
    );
  });
  it("attaches piForkAnchor to a clean result; interrupted or broken chain attaches none", async () => {
    const clean = await settledTurn((p) => [sessionMessage("leaf-1", p, A)]);
    expect(lastResult(clean).piForkAnchor).toEqual({
      sessionId: "saved",
      sessionFile: clean.clients[0].sessionFile,
      leafId: "leaf-1",
    });
    const interrupted = await settledTurn((p) => [sessionMessage("leaf-1", p, A)], true);
    const broken = await settledTurn(() => [E("message", "leaf-1", "ghost", { message: A })]);
    for (const turned of [interrupted, broken])
      expect(lastResult(turned).piForkAnchor).toBeUndefined();
  });
  it("publishes forkableSessionId on idle when terminal session stats fail", async () => {
    const h = harness();
    const idleEvents: Array<Record<string, unknown>> = [];
    const donePatches: Array<Record<string, unknown> | undefined> = [];
    const { ws, agent } = workspaceWithPi(h, {
      onAgentIdle: (w, a, f) =>
        idleEvents.push({ workspaceId: w, agentId: a, forkableSessionId: f }),
      onMessageDone: (_w, _id, _s, _c, _e, patch) => donePatches.push(patch),
    });
    await h.session.ensureStarted();
    const rpc = h.clients[0].rpc;
    const stats = vi.spyOn(rpc, "getSessionStats").mockRejectedValue(new Error("no stats"));
    await ws.sendMessage("second question", agent.id);
    h.emit(piFrame("agent_start"));
    h.emit(capturedUserEnd("second question"));
    appendEntries(h, [sessionMessage("leaf-1", repairHarnessEntry(h.clients[0].sessionFile), A)]);
    h.emit(assistantEnd([{ type: "text", text: "answer" }]));
    h.emit({ type: "agent_settled" });
    expect(stats).toHaveBeenCalled();
    const sessionId = h.session.getState().sessionId!;
    const reply = ws.getMessages().at(-1)!;
    expect(reply).toMatchObject({ kind: "agent", status: "done" });
    expect(reply.piForkAnchor?.leafId).toBe("leaf-1");
    expect(donePatches.at(-1)).toMatchObject({ forkableSessionId: sessionId });
    expect(idleEvents.at(-1)).toMatchObject({
      workspaceId: ws.id,
      agentId: agent.id,
      forkableSessionId: sessionId,
    });
    expect(ws.agentInfo(ws.agents.get(agent.id)!).forkableSessionId).toBe(sessionId);
  });
  it("records piForkAnchor and exposes forkableSessionId on an unprompted Pi wakeup turn", async () => {
    const h = harness({ state: confirmed });
    const idleEvents: Array<Record<string, unknown>> = [];
    const donePatches: Array<Record<string, unknown> | undefined> = [];
    const { ws, agent } = workspaceWithPi(h, {
      onAgentIdle: (w, a, f) =>
        idleEvents.push({ workspaceId: w, agentId: a, forkableSessionId: f }),
      onMessageDone: (_w, _id, _s, _c, _e, patch) => donePatches.push(patch),
    });
    await h.session.ensureStarted();
    const parentId = repairHarnessEntry(h.clients[0].sessionFile);
    h.emit(piFrame("agent_start"));
    appendEntries(h, [sessionMessage("wake-leaf", parentId, A)]);
    h.emit(assistantEnd([{ type: "text", text: "wakeup answer" }]));
    h.emit({ type: "agent_settled" });
    const sessionId = h.session.getState().sessionId!;
    const reply = ws.getMessages().at(-1)!;
    expect(reply).toMatchObject({ kind: "agent", status: "done" });
    expect(reply.piForkAnchor).toEqual({
      sessionId,
      sessionFile: h.clients[0].sessionFile,
      leafId: "wake-leaf",
    });
    expect(donePatches.at(-1)).toMatchObject({ forkableSessionId: sessionId });
    expect(idleEvents.at(-1)).toMatchObject({
      workspaceId: ws.id,
      agentId: agent.id,
      forkableSessionId: sessionId,
    });
    expect(ws.agentInfo(ws.agents.get(agent.id)!).forkableSessionId).toBe(sessionId);
  });
  async function awaitHeldFrame(h: SessionHarness, client: number, match: object, type: string) {
    await vi.waitFor(() =>
      expect(h.clients[client]?.wire).toContainEqual(expect.objectContaining(match)),
    );
    return h.clients[client].wire.find((f) => f.type === type)!;
  }
  it("aborts startup when Stop races catalog.apply and never installs the ready engine", async () => {
    const { h } = branchedHarness({ holdCommand: "set_thinking_level" });
    const boot = h.session.ensureStarted();
    const bootRejection = expect(boot).rejects.toThrow("Pi startup identity mismatch");
    const held = await awaitHeldFrame(h, 0, { type: "set_thinking_level" }, "set_thinking_level");
    const shutdown = vi.spyOn(h.clients[0].rpc, "shutdown");
    h.session.abort();
    h.clients[0].respond(held);
    await bootRejection;
    expect(shutdown).toHaveBeenCalled();
    expect((h.session as unknown as { engine?: unknown }).engine).toBeUndefined();
  });
  it("createPiBranchedSession branches an earlier historical leaf after later turns", () => {
    const dir = temp();
    const file = path.join(dir, "advanced.jsonl");
    writeSession(file, "advanced-session", dir, [
      U1,
      A1,
      sessionMessage("u2", "a1", U),
      sessionMessage("a2", "u2", A),
    ]);
    const branched = createPiBranchedSession({
      source: { file, id: "advanced-session" },
      cwd: dir,
      leafId: "a1",
      targetDir: path.join(dir, "historical-out"),
    });
    expect(readSessionLeafId(branched, dir)).toBe("a1");
  });
  it("rejects manual dispatch and omits wakeup anchor when Pi session header mismatches", async () => {
    const h = harness();
    await h.session.ensureStarted();
    const state = h.session.getState();
    writeSession(state.sessionFile!, "wrong-session-id", h.dir, [U1, A1]);

    const res = await h.session.send("should not write");
    expect(res).toMatchObject({ disposition: "rejected" });
    expect(h.clients[0].wire.find((f) => f.type === "prompt")).toBeUndefined();

    // Autonomous wake against the same unreadable/mismatched file settles without piForkAnchor.
    const client = h.clients[0];
    client.event(piFrame("agent_start"));
    finishRecordedAssistant(client.event);
    expect(h.done).toHaveBeenCalledOnce();
    expect(h.done.mock.calls[0][0].piForkAnchor).toBeUndefined();
  });
  it("readOnly Pi session filters panel tools to read-only (excluding ask_questions) without duplicating instructions", async () => {
    const { READ_ONLY_ADVISOR_INSTRUCTIONS } = await import("../../../shared/aside");
    const h = harness({ config: { readOnly: true } });
    const dummyHandler = () => Promise.resolve("ok");
    const toolset = {
      instructions: "Project context",
      tools: [
        {
          tier: "core" as const,
          access: "read" as const,
          name: "read_notes",
          description: "read",
          shape: {},
          handler: dummyHandler,
        },
        {
          tier: "core" as const,
          access: "read" as const,
          name: "ask_questions",
          description: "ask",
          shape: {},
          handler: dummyHandler,
        },
        {
          tier: "core" as const,
          access: "write" as const,
          name: "write_notes",
          description: "write",
          shape: {},
          handler: dummyHandler,
        },
      ],
    };
    h.session.setPanelTools(toolset);
    await h.session.ensureStarted();
    const getToolset = h.register.mock.calls[0][0].getToolset;
    const first = getToolset()!;
    expect(first.tools.map((t) => t.name)).toEqual(["read_notes"]);
    expect(first.instructions).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);
    expect(first.instructions).toContain("Project context");
    expect(first.instructions.split(READ_ONLY_ADVISOR_INSTRUCTIONS)).toHaveLength(2);
    // Repeated setPanelTools must not duplicate READ_ONLY_ADVISOR_INSTRUCTIONS
    h.session.setPanelTools(first);
    const second = getToolset()!;
    expect(second.tools.map((t) => t.name)).toEqual(["read_notes"]);
    expect(second.instructions.split(READ_ONLY_ADVISOR_INSTRUCTIONS)).toHaveLength(2);
  });
  it("compaction firstKeptEntryId must be itself or an ancestor on the chain", () => {
    const dir = temp();
    for (const firstKeptEntryId of ["a1", "c1"]) {
      const file = path.join(dir, `${firstKeptEntryId}-compaction.jsonl`);
      const sessionId = `${firstKeptEntryId}-session`;
      const compaction = E("compaction", "c1", "a1", { firstKeptEntryId });
      writeSession(file, sessionId, dir, [U1, A1, compaction, U2]);
      const branched = branchTo(dir, file, sessionId, "u2", `${firstKeptEntryId}-out`);
      expect(readSessionLeafId(branched, dir)).toBe("u2");
    }
    const file = path.join(dir, "dangling-compaction.jsonl");
    const dangling = E("compaction", "c1", "a1", { firstKeptEntryId: "missing" });
    writeSession(file, "dangling-session", dir, [U1, A1, dangling, U2]);
    expect(readSessionLeafId({ file, id: "dangling-session" }, dir)).toBeNull();
    expect(() => branchTo(dir, file, "dangling-session", "u2", "out")).toThrow("firstKeptEntryId");
  });
  it("branching accepts context_edit replacements and Pi builds the branched context", () => {
    const cases: Array<[unknown, unknown]> = [
      [null, [[{ type: "text", text: "question" }]]],
      [
        { content: "edited" },
        [[{ type: "text", text: "question" }], [{ type: "text", text: "edited" }]],
      ],
    ];
    const dir = temp();
    for (const [replacement, expected] of cases) {
      const file = path.join(dir, "context-edit.jsonl");
      const edit = E("context_edit", "edit1", "a1", { targetId: "a1", replacement });
      writeSession(file, "context-edit-session", dir, [U1, A1, edit]);
      const branched = branchTo(dir, file, "context-edit-session", "edit1", "out");
      expect(readSessionLeafId(branched, dir)).toBe("edit1");
      const context = SessionManager.open(branched.file).buildSessionContext();
      expect(context.messages.map((m) => ("content" in m ? m.content : undefined))).toEqual(
        expected,
      );
    }
  });
  it("readSessionLeafIdCached reflects appends and replacement; missing fails closed", () => {
    const dir = temp();
    const file = path.join(dir, "cached-leaf.jsonl");
    const native = { file, id: "cached-leaf-session" };
    writeSession(file, native.id, dir, [U1, A1]);
    expect(readSessionLeafIdCached(native, dir)).toBe("a1");
    fs.appendFileSync(file, JSON.stringify(sessionMessage("u2", "a1", U)) + "\n");
    expect(readSessionLeafIdCached(native, dir)).toBe("u2");
    writeSession(file, native.id, dir, [U1]);
    expect(readSessionLeafIdCached(native, dir)).toBe("u1");
    const missing = { file: path.join(dir, "missing.jsonl"), id: native.id };
    expect(readSessionLeafIdCached(missing, dir)).toBeNull();
  });
  it("emits config_applied only after a held setEffort RPC settles", async () => {
    const h = harness({ holdCommand: "set_thinking_level" });
    await h.session.ensureStarted();
    const applied = vi.fn();
    h.session.on("config_applied", applied);
    h.session.setEffort("high");
    const frame = await awaitHeldFrame(h, 0, { type: "set_thinking_level" }, "set_thinking_level");
    expect(applied).not.toHaveBeenCalled();
    h.clients[0].respond(frame);
    await vi.waitFor(() => expect(applied).toHaveBeenCalledTimes(1));
  });
});

const ultra = { provider: "google-ai-ultra", id: "gemini-4-neon" };
const acp = { provider: "antigravity-acp", id: "gemini-4-neon" };
const model = (physical: typeof ultra) => `${physical.provider}/${physical.id}`;

// Error strings emitted by physical Pi 1.9.0's google-interactions transport
// against a local HTTP stand-in. The RPC event scaffolding is from Pi recordings.
const allowance = "429 You've reached your monthly Google AI Ultra allowance in third-party apps.";
const guide = "Learn more: https://ai.dev/connect";
const account =
  "403 Permission denied Your Google account does not have an eligible Google AI Ultra plan. Upgrade at https://ai.dev/ultra, or use a Gemini API key.";
const unsupported =
  "400 Model isn't supported for this request gemini-4-neon is not available on the Google AI Ultra plan. Choose another model.";
const unavailable = { rateLimitType: "ultra_unavailable", turnFinal: true };

const assistantError = (errorMessage: string, fields?: Parameters<typeof assistantEnd>[2]) =>
  assistantEnd([], "error", {
    provider: ultra.provider,
    model: ultra.id,
    api: "google-interactions",
    errorMessage,
    ...fields,
  });

describe("PiSession Ultra allowance and ineligibility", { tags: ["fast"] }, () => {
  it.each([
    ["long reset", `${allowance} Resets in 2h 2m. ${guide}`, 7301, undefined],
    ["Pi-formatted reset", `${allowance} Resets in 2h 2m. ${guide}`, 7320, undefined],
    ["estimated cooldown", `${allowance} ${guide}`, 1800, "ultra_cooldown"],
    ["account ineligible", account, undefined, "ultra_unavailable"],
    ["payment required", account.replace("403", "402"), undefined, "ultra_unavailable"],
    [
      "service disabled",
      "403 SERVICE_DISABLED The Google AI Ultra plan is currently unavailable in Pi.",
      undefined,
      "ultra_unavailable",
    ],
    [
      "zero plan limit",
      "429 Please upgrade your tier gemini-4-neon is not available on the Google AI Ultra plan. Choose another model.",
      undefined,
      "ultra_unavailable",
    ],
    ["unsupported request does not disqualify the account", unsupported, undefined, undefined],
    ["per-minute", "429 Rate limit exceeded (requests per minute)", undefined, undefined],
    ["transient", "503 Service unavailable", undefined, undefined],
    ["sign-in", "401 Permission denied Run /login to sign in again.", undefined, undefined],
  ] as const)("reports only settled evidence: %s", async (scenario, error, seconds, kind) => {
    const h = harness({ startupModel: ultra, models: [ultra] });
    const seen = vi.fn();
    h.session.on("event", (event: StreamEvent, meta?: SessionEventMeta) => {
      if (event.kind === "error") seen(meta?.limit, meta?.rateLimit);
    });
    await h.session.send("work");
    const at = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(at * 1000);
    h.emit(piFrame("agent_start"));
    h.emit(capturedUserEnd("work"));
    h.emit(
      assistantError(error, {
        yaatLimitReset:
          scenario === "long reset" ? at + 7301 : scenario === "per-minute" ? at + 30 : undefined,
      }),
    );
    expect(seen).not.toHaveBeenCalled();
    h.emit(piFrame("agent_settled"));
    expect(seen).toHaveBeenCalledExactlyOnceWith(
      seconds
        ? {
            resetsAt: at + seconds,
            refusalText: "",
            ...(kind === "ultra_cooldown" && { rateLimitType: kind }),
          }
        : undefined,
      kind === "ultra_unavailable" ? unavailable : undefined,
    );
  });

  it.each([
    "replacement retry error",
    "later success",
    "unconfirmed input",
    "interrupted",
    "wrong model",
    "ACP",
  ] as const)("discards unsupported evidence: %s", async (scenario) => {
    const physical = scenario === "ACP" ? acp : ultra;
    const h = harness({ startupModel: physical, models: [physical] });
    const evidence = vi.fn();
    h.session.on("event", (_event: StreamEvent, meta?: SessionEventMeta) => {
      if (meta?.limit || meta?.rateLimit) evidence(meta);
    });
    await h.session.send("work");
    h.emit(piFrame("agent_start"));
    if (scenario !== "unconfirmed input") h.emit(capturedUserEnd("work"));
    h.emit(
      assistantError(account, {
        provider: physical.provider,
        model: scenario === "wrong model" ? "gemini-4-carbon" : physical.id,
      }),
    );
    if (scenario === "replacement retry error")
      h.emit({ ...piFrame("auto_retry_end"), success: false, finalError: "Retry cancelled" });
    if (scenario === "later success") {
      h.emit(piFrame("auto_retry_start"));
      h.emit(piFrame("message_end", { role: "assistant" }));
    }
    h.emit({ ...piFrame("agent_settled"), aborted: scenario === "interrupted" });
    expect(h.done).toHaveBeenCalledOnce();
    expect(evidence).not.toHaveBeenCalled();
  });
});

describe("PiSession.setRoutedModel", { tags: ["fast"] }, () => {
  it("applies an idle route before the first prompt and switches back on the same engine", async () => {
    const h = harness({
      startupModel: ultra,
      models: [ultra, acp],
      options: { env: { AGY_ACP_BIN: process.execPath } },
    });
    const { session, factory } = h;
    await session.setRoutedModel(model(acp), "high");
    expect(factory).not.toHaveBeenCalled();
    expect(session.getState().config).toMatchObject({ model: model(acp), effort: "high" });
    await expect(session.send("work")).resolves.toEqual({ disposition: "started" });
    expect(factory.mock.calls[0][0].args?.slice(-4)).toEqual([
      "--model",
      model(acp),
      "--thinking",
      "high",
    ]);
    const client = h.clients[0];
    expect(
      client.wire.filter(({ type }) =>
        ["set_model", "set_thinking_level", "prompt"].includes(type),
      ),
    ).toEqual([
      expect.objectContaining({ type: "set_model", provider: acp.provider, modelId: acp.id }),
      expect.objectContaining({ type: "set_thinking_level", level: "high" }),
      expect.objectContaining({ type: "prompt" }),
    ]);
    await expect(session.setRoutedModel(model(ultra), "low")).rejects.toThrow("not idle");
    client.event(piFrame("agent_start"));
    client.event(capturedUserEnd("work"));
    finishRecordedAssistant(client.event);
    const native = session.getState();
    await session.setRoutedModel(model(ultra), "low");
    expect(session.effectiveEffort).toBe("low");
    expect(session.getState()).toMatchObject({
      sessionId: native.sessionId,
      sessionFile: native.sessionFile,
      config: { model: model(ultra), effort: "low" },
    });
    expect(factory).toHaveBeenCalledOnce();
  });

  it("checks a pre-start effort before claiming the first prompt", async () => {
    const h = harness({ startupModel: ultra, models: [ultra] });
    const claim = vi.fn();
    await h.session.setRoutedModel(model(ultra), "max");
    expect(h.factory).not.toHaveBeenCalled();
    await expect(h.session.send("work", { onBeforeWrite: claim })).resolves.toMatchObject({
      disposition: "rejected",
      error: expect.stringContaining("has no effort max") as unknown,
    });
    expect(claim).not.toHaveBeenCalled();
    expect(h.clients[0].wire.find(({ type }) => type === "prompt")).toBeUndefined();
  });

  it("rejects invalid physical model or effort without writing a prompt", async () => {
    const h = harness({ startupModel: ultra, models: [ultra, acp] });
    await h.session.ensureStarted();
    await expect(h.session.setRoutedModel("google-ai-ultra/missing")).rejects.toThrow(
      "not available",
    );
    const client = h.clients[0];
    const call = vi.spyOn(client.rpc, "call");
    call.mockRejectedValueOnce(new PiRpcResponseError("no ACP auth"));
    await expect(h.session.setRoutedModel(model(acp))).rejects.toThrow("no ACP auth");
    await expect(h.session.setRoutedModel(model(acp), "max")).rejects.toThrow("has no effort max");
    call.mockRejectedValueOnce(new PiRpcResponseError("effort update failed"));
    await expect(h.session.setRoutedModel(model(acp), "high")).rejects.toThrow(
      "effort update failed",
    );
    expect(h.session.getState().config.model).toBeUndefined();
    expect(client.wire.find(({ type }) => type === "prompt")).toBeUndefined();
  });
});
