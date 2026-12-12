import { stubAgy } from "../agy-stub";
import { appServerConnection } from "./app-server-connection";
// Snap fixtures: scripted Codex and Pi tapes replayed
// through the real session and workspace.
import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { PiRpcPlayer } from "./pi-rpc-player";
export { PiRpcPlayer } from "./pi-rpc-player";
import { seededPng } from "./pixel";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, vi } from "vitest";
import type { SessionConfig, StreamEvent } from "../../src/session/types";
import { PiSession } from "../../src/session/pi";
import { PanelBridge, type PanelSessionRegistration } from "../../src/session/panel-bridge";
import { ProjectManager, type ProjectHost } from "../../src/project/manager";
import { ObjectiveStore } from "../../src/project/objectives";
import { ProjectStore } from "../../src/project/store";
import { ReportJournalStore } from "../../src/project/report-journal";
import { HistoryService } from "../../src/workspace/history-service";
import { CodexSession } from "../../src/session/codex";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import { LocalHost, HostRegistry } from "../../src/session/host";
import { type HostSessionHandle } from "../../src/session/handle";
import type { UsageRecorder } from "../../src/session/usage-observation";
import type { PanelToolset } from "../../src/session/panel-tools";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { type Message, type WorkspaceState } from "../../src/workspace/types";

import {
  type Backend,
  type Entry,
  type Fixture,
  type Header,
  type Recording,
  type PiFrame,
  type PiCheckpoint,
  type Replay as BaseReplay,
  DEFAULT_MODEL,
  RECORD_CWD,
  panelTools,
} from "./fixture.ts";

export * from "./fixture.ts";

export const SNAP_DIR = path.dirname(fileURLToPath(import.meta.url));

export function recordingPath(backend: Backend, name: string): string {
  return path.join(SNAP_DIR, backend, `${name}.jsonl`);
}

export function readRecording(file: string): Recording {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const header = (JSON.parse(lines[0]) as { header: Header }).header;
  const entries = lines.slice(1).map((l) => JSON.parse(l) as Entry);
  return { header, entries };
}

export function listFixtures(backend: Backend): string[] {
  const dir = path.join(SNAP_DIR, backend);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => f.slice(0, -3))
    .sort();
}

export async function loadFixture(backend: Backend, name: string): Promise<Fixture> {
  const mod = (await import(pathToFileURL(path.join(SNAP_DIR, backend, `${name}.ts`)).href)) as {
    default: Fixture;
  };
  return mod.default;
}

export interface Replay extends BaseReplay {
  workspace: Workspace;
  sessions: HostSessionHandle[];
  workspaceState: WorkspaceState;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

// One connection per app-server process. Each recorded write must be the
// session's next write; recorded responses are mapped to its request ids.
export class AppServerPlayer {
  private conn?: ReturnType<typeof appServerConnection>;
  private written: RpcMessage[] = [];
  private ids = new Map<number | string, number | string>();
  private tags = new Map<unknown, unknown>();
  sent: RpcMessage[] = [];

  connect(): Transport {
    const conn = appServerConnection((m) => {
      if (this.conn !== conn) return;
      this.written.push(m);
      this.sent.push(m);
    });
    this.conn = conn;
    return { ...conn.transport, close: () => {} };
  }

  async expect(rec: RpcMessage, where: string, ioTimeoutMs?: number): Promise<void> {
    if (ioTimeoutMs !== undefined) {
      await expect
        .poll(() => this.written.length, { timeout: ioTimeoutMs, interval: 10, message: where })
        .toBeGreaterThan(0);
    } else {
      for (let i = 0; i < 40 && this.written.length === 0; i++) {
        await flush();
        if (i >= 10) await new Promise((r) => setTimeout(r, 2));
      }
    }
    const m = this.written.shift();
    const what = (x: RpcMessage | undefined) =>
      !x ? "nothing" : (x.method ?? `the answer to request ${String(x.id)}`);
    const same = m && (rec.method ? m.method === rec.method : !m.method && m.id === rec.id);
    if (!same) {
      throw new Error(
        `replay: the session wrote ${what(m)} where the recorder wrote ${what(rec)} (${where}); re-record if the session's requests changed`,
      );
    }
    const ids = (x: RpcMessage) => {
      const p = (x.params ?? {}) as Record<string, unknown>;
      return [p.threadId, p.turnId, p.expectedTurnId];
    };
    expect(ids(m), `ids of ${what(m)} (${where})`).toEqual(ids(rec));
    if (rec.method && rec.id != null && m.id != null) this.ids.set(rec.id, m.id);
    const tag = (x: RpcMessage) =>
      (x.params as { clientUserMessageId?: unknown })?.clientUserMessageId;
    if (tag(rec) !== undefined) this.tags.set(tag(rec), tag(m));
  }

  finish(): void {
    expect(
      this.written.map((m) => m.method ?? `answer ${String(m.id)}`),
      "unrecorded writes",
    ).toEqual([]);
  }

  play(frame: RpcMessage): void {
    let m =
      !frame.method && frame.id != null
        ? { ...frame, id: this.ids.get(frame.id) ?? frame.id }
        : frame;
    const params = m.params as { item?: { clientId?: unknown } } | undefined;
    const clientId = params?.item?.clientId;
    if (clientId != null && this.tags.has(clientId)) {
      m = {
        ...m,
        params: { ...params, item: { ...params!.item, clientId: this.tags.get(clientId) } },
      };
    }
    this.conn?.deliver(m);
  }

  close(): void {
    const conn = this.conn;
    this.conn = undefined;
    conn?.exit("the backend exited (recording)");
  }
}

class SnapHost extends LocalHost {
  created: HostSessionHandle[] = [];
  createSession(agentId: string, config: Parameters<LocalHost["createSession"]>[1]) {
    const s = super.createSession(agentId, config);
    this.created.push(s);
    return s;
  }
}

const noopCallbacks: WorkspaceCallbacks = {
  onNewMessage: () => {},
  onStreamEvent: () => {},
  onMessageDone: () => {},
};

function restart(ws: Workspace, host: SnapHost, tools: PanelToolset | null): void {
  const attach = (
    ws as unknown as {
      attachSession(id: string, s: HostSessionHandle): (e: StreamEvent) => void;
    }
  ).attachSession.bind(ws);
  for (const [id, entry] of ws.agents) {
    const session = host.restoreSession(id, entry.session.getState());
    session.setPanelTools?.(tools);
    host.created.push(session);
    entry.handler = attach(id, session);
    entry.session = session;
  }
}

export async function replay(
  backend: Backend,
  rec: Recording,
  fixture: Fixture,
  cb?: WorkspaceCallbacks,
  usageRecorder?: UsageRecorder,
  lifecycleDir?: string,
): Promise<Replay> {
  if (backend === "pi") return replayPi(rec, fixture, cb, usageRecorder, lifecycleDir);
  const model = rec.header.model || DEFAULT_MODEL[backend];
  const host = new SnapHost("local", "Local", undefined, usageRecorder);
  const registry = new HostRegistry();
  registry.register(host);
  const ws = new Workspace("ws", "t", "p", "local", RECORD_CWD, registry, cb ?? noopCallbacks);
  ws.addAgent("A", model, "🤖", "#888", {
    backend: "codex",
    effort: fixture.effort,
    dataDir: lifecycleDir,
  });
  const tools = fixture.tools ? panelTools(fixture.tools, fixture.instructions) : null;
  for (const entry of ws.agents.values()) entry.session.setPanelTools?.(tools);
  const events: StreamEvent[] = [];
  const states: string[] = [];
  const limits: Replay["limits"] = [];
  const seen = new Set<HostSessionHandle>();
  const attach = () => {
    for (const s of host.created) {
      if (seen.has(s)) continue;
      seen.add(s);
      s.on("event", (e: StreamEvent) => events.push(JSON.parse(JSON.stringify(e)) as StreamEvent));
      s.on("runState", (st: string) => states.push(st));
      s.on("rateLimit", (info: Replay["limits"][number]) => limits.push(info));
    }
  };

  const player = new AppServerPlayer();
  const end = rec.entries.at(-1)?.t ?? 0;
  const base = (Date.parse(rec.header.recordedAt) || Date.now()) - end;
  const at = (t: number) => {
    if (vi.isFakeTimers()) vi.setSystemTime(base + t);
  };

  CodexSession.hooks = {
    transport: (session) => {
      if (!host.created.includes(session)) throw new Error("a session from another replay");
      return player.connect();
    },
  };

  const running: Promise<unknown>[] = [];
  try {
    for (const [i, e] of rec.entries.entries()) {
      at(e.t);
      if ("step" in e) {
        const op = e.step.op;
        if (op === "send" && !e.step.requeued) running.push(ws.sendMessage(e.step.text));
        else if (op === "compact") running.push(ws.sendMessage("/compact"));
        else if (op === "interrupt" || op === "abort") running.push(ws.interruptAll());
        else if (op === "end") restart(ws, host, tools);
        await flush();
        attach();
      } else if ("sent" in e) {
        const sent = e.sent as RpcMessage;
        if (sent.method === "turn/steer") {
          // Legacy tapes have a plain send marker; the recorded native write anchors promotion.
          const { input, expectedTurnId } = sent.params as {
            input: Array<{ text: string }>;
            expectedTurnId: string;
          };
          const row = ws.messages.find((m) => m.kind === "user" && m.content === input[0].text);
          expect(row).toMatchObject({ status: "queued" });
          expect(row?.steering).toBeFalsy();
          expect(ws.resolveAgent()!.session.steerTurnId).toBe(expectedTurnId);
          expect(ws.promoteQueuedToCurrentTurn(row!.id, expectedTurnId)).toBe(true);
          expect(row!.steering).toBe(true);
        }
        await player.expect(sent, `entry ${i + 1}`);
      } else if ("frame" in e) {
        player.play(e.frame as RpcMessage);
        await flush();
      } else if ("close" in e) {
        player.close();
        await flush();
      }
    }
    await Promise.all(running);
    await flush();
    player.finish();
  } finally {
    CodexSession.hooks = null;
  }

  return {
    workspace: ws,
    messages: ws.messages,
    workspaceState: ws.getState(),
    events,
    states,
    limits,
    sessions: host.created,
    sent: player.sent,
  };
}

async function replayPi(
  rec: Recording,
  fixture: Fixture,
  cb?: WorkspaceCallbacks,
  usageRecorder?: UsageRecorder,
  lifecycleDir?: string,
): Promise<Replay> {
  const base = Date.parse(rec.header.recordedAt) - (rec.entries.at(-1)?.t ?? 0);
  if (vi.isFakeTimers()) vi.setSystemTime(base);
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "yaat-pi-snap-")));
  // Notifications have no wire acknowledgement. Advance the tape when the real handler finishes.
  const handled = new EventEmitter();
  const panel = new (class extends PanelBridge {
    override registerSession(options: PanelSessionRegistration) {
      return super.registerSession({
        ...options,
        onOp: async (op) => {
          await options.onOp?.(op);
          handled.emit(op.kind);
        },
      });
    }
  })();
  const stats = rec.entries
    .flatMap((entry) => ("frame" in entry ? [entry.frame as PiFrame] : []))
    .find((frame) => frame.command === "get_session_stats");
  const context = (stats?.data as { contextUsage?: { contextWindow?: number } })?.contextUsage;
  const player = new PiRpcPlayer(
    dir,
    rec.header.model || DEFAULT_MODEL.pi,
    context?.contextWindow ?? 1000,
  );
  const env = stubAgy(dir);
  const sessions: PiSession[] = [];
  const events: StreamEvent[] = [];
  const states: string[] = [];
  const pi: NonNullable<Replay["pi"]> = {
    checkpoints: {},
    dialogs: [],
    sent: player.sent,
    connections: player.connections,
  };
  const uploadsDir = path.join(dir, "uploads");
  fs.mkdirSync(uploadsDir);
  const registry = new HostRegistry();
  registry.register(
    new (class extends LocalHost {
      override createSession(agentId: string, config: SessionConfig) {
        const session = new PiSession(
          { ...config, agentId, piAgentDir: dir, uploadsDir },
          {
            panel,
            recordUsage: this.workspaceUsageRecorder(config.workspaceId)?.recordUsage,
            rpcFactory: player.connect,
            readyTimeoutMs: 1500,
            env,
          },
        );
        sessions.push(session);
        session.on("event", (event: StreamEvent) => events.push(structuredClone(event)));
        session.on("runState", (state: string) => states.push(state));
        return session;
      }
    })("local", "Local", undefined, usageRecorder),
  );
  const callbacks: WorkspaceCallbacks = {
    ...noopCallbacks,
    ...cb,
    onUiDialogRequest: (dialog) => {
      pi.dialogs.push({ kind: "request", id: dialog.requestId });
      cb?.onUiDialogRequest?.(dialog);
    },
    onUiDialogResolved: (dialog) => {
      pi.dialogs.push({ kind: "resolved", id: dialog.requestId });
      cb?.onUiDialogResolved?.(dialog);
    },
  };
  const ws = new Workspace("ws", "t", "p", "local", dir, registry, callbacks);
  const agent = ws.addAgent("A", rec.header.model || DEFAULT_MODEL.pi, "🤖", "#888", {
    backend: "pi",
    // The tape's RPC transport never launches Pi or loads the bridge bundle.
    piBridgeExtensionPath: "fixture",
    workspaceId: ws.id,
    dataDir: lifecycleDir,
  });
  const session = sessions[0];
  const running: Promise<unknown>[] = [];
  let project: ReturnType<typeof makePiProject> | undefined;
  try {
    if (fixture.piProject) project = makePiProject(dir, registry, ws, session);
    const steps = rec.entries.flatMap((e) => ("step" in e ? [e.step] : []));
    expect(steps).toEqual(fixture.steps.map((step, i) => ({ ...step, i })));
    const clocks = () => [
      ws.agentInfo(ws.agents.get(agent.id)!).lastStreamAt,
      ws.messages.at(-1)?.waitingSince,
    ];
    for (const entry of rec.entries) {
      const type = "frame" in entry && (entry.frame as PiFrame).type;
      const beforeRetry = (type === "auto_retry_start" || type === "auto_retry_end") && clocks();
      if (vi.isFakeTimers()) vi.setSystemTime(base + entry.t);
      if ("step" in entry) {
        const step = entry.step;
        switch (step.op) {
          case "send":
            running.push(ws.sendMessage(step.text));
            break;
          case "image": {
            const name = "pixel.png";
            const file = path.join(uploadsDir, name);
            player.image = seededPng(step.seed);
            fs.writeFileSync(file, player.image);
            running.push(
              ws.sendMessage(step.text, undefined, [{ name, url: `/uploads/${name}`, path: file }]),
            );
            break;
          }
          case "interrupt":
            running.push(ws.interruptAll());
            break;
          case "uiDialogResponse": {
            const dialog = ws.getPendingDialogs()[0];
            expect(dialog?.requestId).toBe(step.requestId);
            await ws.respondToUiDialog(agent.id, dialog.processGeneration, step.requestId, step);
            break;
          }
          case "panelCall":
            expect(project, "real project toolset").toBeDefined();
            await player.panelCall(step.callId);
            break;
          case "check": {
            const checkpoint: PiCheckpoint = {
              steerTurnId: session.steerTurnId,
              runState: session.runState,
              userStatuses: ws.messages.filter((m) => m.kind === "user").map((m) => m.status),
              prompts: player.sent.filter((m) => m.type === "prompt").map((m) => String(m.message)),
              terminalCount: events.filter((e) => e.kind === "result" || e.kind === "error").length,
              retryBanner:
                [...ws.messages]
                  .reverse()
                  .find((m) => m.kind === "agent")
                  ?.events?.find((e) => e.kind === "retry")?.content ?? null,
              thinkingClosed: events.some(
                (e) =>
                  e.kind === "thinking_delta" && e.content === "" && e.durationMs !== undefined,
              ),
              pendingDialogIds: ws.getPendingDialogs().map((d) => d.requestId),
              contextUsage: await session.getContextUsage(),
              backgroundTasks: session.backgroundTaskList,
              lastEnvelope: ws.agents.get(agent.id)?.dispatch.lastEnvelope,
              generation: ws.messages.filter((m) => m.kind === "user").at(-1)?.dispatchAttempt
                ?.generation,
            };
            pi.checkpoints[step.name] = structuredClone(checkpoint);
            break;
          }
          default:
            throw new Error(`Unsupported Pi step ${step.op}`);
        }
      } else if ("sent" in entry) await player.expect(entry.sent as PiFrame);
      else if ("frame" in entry) player.play(entry.frame as PiFrame);
      else if ("panel" in entry) {
        const done = once(handled, "jobs_changed", { signal: AbortSignal.timeout(1500) });
        player.panel(entry.panel);
        await done;
      } else if ("close" in entry) player.crash();
      else throw new Error("Unsupported Pi tape entry");
      await flush();
      if (beforeRetry) expect(clocks()).toEqual(beforeRetry);
    }
    player.finish();
    await Promise.all(running);
    project?.verify();
    return {
      workspace: ws,
      messages: ws.messages,
      workspaceState: ws.getState(),
      events,
      states,
      sessions,
      limits: [],
      sent: [],
      pi,
    };
  } finally {
    try {
      await Promise.all(sessions.map((s) => s.dispose()));
      await project?.close();
    } finally {
      player.close();
      await panel.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function makePiProject(dir: string, registry: HostRegistry, worker: Workspace, session: PiSession) {
  const workspaces = new Map([[worker.id, worker]]);

  const history = new HistoryService(path.join(dir, "history.db"), path.join(dir, "history.jsonl"));
  const host: ProjectHost = {
    workspaces: () => workspaces.values(),
    workspace: (id) => workspaces.get(id),
    createWorkspace(name, cwd, link) {
      const lead = new Workspace("lead", name, "p", "local", cwd, registry, {
        canDequeue: () => false,
        ...noopCallbacks,
      });
      lead.projectLink = link;
      workspaces.set(lead.id, lead);
      return lead;
    },
    addAgent: (ws, name, model, avatar, color) => {
      ws.addAgent(name, model, avatar, color, { backend: "pi" });
    },
    removeWorkspace: (id) => {
      workspaces.delete(id);
    },
    archiveWorkspace: () => false,
    restoreWorkspace: () => false,
    loadWorkspace: () => true,
    history,
    isLeadOnline: () => true,
    modelOptions: () => [{ id: DEFAULT_MODEL.pi, label: DEFAULT_MODEL.pi, backend: "pi" }],
    persistWorkspace: () => {},
    saveWorkspaceNow: () => {},
    workspaceChanged: () => {},
    broadcast: () => {},
  };
  const manager = new ProjectManager(dir, host);
  const project = manager.create("Synthetic project", null, DEFAULT_MODEL.pi);
  worker.projectLink = { projectId: project.id, role: "worker" };
  const store = new ProjectStore(dir);
  const board = new ObjectiveStore(store.objectivesDir(project.id));
  board.write({
    id: "pi-e2e/suite",
    area: "pi-e2e",
    title: "Seed objective",
    goal: "Exercise a project update.",
    status: "active",
    priority: "normal",
    dependsOn: [],
    decisions: [],
    sessions: [worker.id],
    tasks: [{ id: "t1", text: "Replay a sample.", state: "doing", session: worker.id }],
    updatedAt: Date.now(),
  });
  session.setPanelTools(manager.toolsFor(worker));
  return {
    verify() {
      expect(fs.readFileSync(path.join(store.notesDir(project.id), "design.md"), "utf8")).toContain(
        "pi-e2e note body",
      );
      expect(board.get("pi-e2e/suite")).toMatchObject({
        title: "Pi E2E",
        context: "reviewed by scenario",
        tasks: [{ id: "t1", state: "review", session: worker.id }],
      });
      expect(new ReportJournalStore().load(store.projectDir(project.id))).toEqual([
        expect.objectContaining({
          callId: "report",
          boardState: "applied",
          leadDelivery: { state: "enqueued" },
          payload: { text: "pi-e2e-worker-report", context: "reviewed by scenario" },
        }),
      ]);
    },
    async close() {
      manager.close();
      await history.close();
    },
  };
}

// --- transcript -------------------------------------------------------------

const q = (s: string | undefined, max = 100): string => {
  const one = (s ?? "").replace(/\s+/g, " ").trim();
  return JSON.stringify(one.length > max ? one.slice(0, max) + "…" : one);
};

function renderEvents(
  events: StreamEvent[],
  indent: string,
  out: string[],
  backend: Backend,
  scenario: boolean,
): void {
  const duration = (ms: number | undefined, variable: boolean) =>
    ms == null ? "" : ` ${variable ? "<elapsed>" : ms}ms`;
  for (const e of events) {
    switch (e.kind) {
      case "subagent_progress":
      case "subagent_done":
      case "subagent_enrichment":
        // Folded into their start by the aggregation.
        continue;
      case "subagent_start": {
        const sa = e.subagent!;
        const label = [sa.agentType, sa.taskType].filter(Boolean).join("/");
        const ran = duration(sa.durationMs, scenario);
        out.push(
          `${indent}card ${label} ${sa.status ?? "?"}${ran} ${q(sa.prompt ?? sa.description)}`,
        );
        renderEvents(sa.events ?? [], indent + "  ", out, backend, scenario);
        if (sa.summary) out.push(`${indent}  summary ${q(sa.summary)}`);
        continue;
      }
      case "tool_use": {
        // A real Notes response includes the filesystem mtime, outside the replay clock.
        const text =
          backend === "pi" && e.toolName === "mcp__panel__write_note"
            ? e.toolResult?.replace(/"updatedAt":\d+(?:\.\d+)?/, '"updatedAt":"<mtime>"')
            : e.toolResult;
        const result =
          text == null ? " → (pending)" : ` → ${e.toolResultIsError ? "error " : ""}${q(text, 80)}`;
        const took = duration(e.durationMs, scenario && e.toolSource !== "panel");
        out.push(`${indent}tool ${e.toolName ?? "?"} ${q(e.content)}${result}${took}`);
        continue;
      }
      case "tool_result":
        out.push(`${indent}orphan tool_result ${e.isError ? "error " : ""}${q(e.content, 80)}`);
        continue;
      case "notice":
        out.push(`${indent}notice:${e.level ?? "info"} ${q(e.content)}`);
        continue;
      case "text":
        if (backend === "pi" && indent.length > 2) out.push(`${indent}text ${q(e.content, 80)}`);
        continue;
      case "text_delta":
      case "thinking_delta":
        continue;
      default:
        out.push(`${indent}${e.kind} ${q(e.content, 80)}`);
    }
  }
}

export function transcript(
  messages: Message[],
  backend: Backend = "codex",
  scenario = false,
): string {
  const out: string[] = [];
  messages.forEach((m, i) => {
    const meta = [
      m.kind,
      m.status,
      m.context && `ctx ${scenario ? "<observed>" : m.context.tokens}/${m.context.window}`,
      m.thinking && `thought ${m.thinking.tokens} tokens`,
    ]
      .filter(Boolean)
      .join(" ");
    out.push(`## ${i + 1} ${meta}`);
    if (m.content) out.push(`  text ${q(m.content, 200)}`);
    renderEvents(m.events ?? [], "  ", out, backend, scenario);
  });
  return out.join("\n") + "\n";
}
