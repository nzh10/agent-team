import { QuestionDialogs } from "./questions";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import { READ_ONLY_ADVISOR_INSTRUCTIONS, READ_ONLY_PI_TOOLS } from "../../../shared/aside";
import { estimatedContext, type ContextUsage } from "../../../shared/context-usage";
import type { PanelToolset } from "./panel-tools";
import { classifyNetworkFailure } from "./network-failure";
import * as storage from "../storage/layout";
import { lifecycleWriter, type LifecycleRecord } from "./lifecycle";
import {
  attachments,
  dispatchAttempt,
  entriesStrict,
  persistedInput,
  tryPiEntryCount,
  validatePiLeafChain,
  verifySessionHeader,
} from "./pi-storage";
import { compactionEntries, completedCompaction } from "./pi-compaction";
import { futureReset } from "../quota/reset";
import { applyNonInteractiveGitEnv } from "./git-env";
import { PI_CAPABILITIES, type BoundarySteer, type SessionEventMeta } from "./handle";
import { HostSessionBase } from "./session-base";
import { PanelBridge } from "./panel-bridge";
import {
  acpQuestionTimeoutCapMs,
  allowsBoundarySteer,
  PiProviderAdapter,
  type PiFailure,
} from "./acp/adapter";
import { ACP, inspectAcpRuntime } from "./acp/auth";
import type { AcpProcessTarget } from "./acp/process-exit";
import {
  discoverLocalPiPackages,
  packageSource,
  prepareControlledPiAgentHome,
} from "./pi-agent-home";
import { PiExtensionUi } from "./pi-extension-ui";
import { PiRpcClient, PiRpcResponseError, type PiRpcSpawnOptions, type Command } from "./pi-rpc";
import { encodePrompt } from "./pi-recovery";
import { PiSubagents } from "./pi-subagents";
import { formatPiToolUse, extractPiToolResultText } from "./pi-tool-format";
import { piAssistantUsage, type UsageRecorder } from "./usage-observation";
import * as host from "./types";
import { PiReply } from "./pi-stream";
import { PiCatalog } from "./pi-catalog";
import { GOOGLE_AI_ULTRA, piUltraLimit } from "./pi-ultra-limit";
import { contentText as userText, row as obj, rows, string as str, type Row } from "./pi-values";

export interface PiSessionOptions extends Pick<host.SessionConfig, "piBinary" | "piArgs"> {
  panel?: PanelBridge;
  provider?: PiProviderAdapter;
  rpcFactory?: (options: PiRpcSpawnOptions) => PiRpcClient;
  recordUsage?: UsageRecorder["recordUsage"];
  env?: NodeJS.ProcessEnv;
  catalogOnly?: boolean;
  readyTimeoutMs?: number;
  interruptTimeoutMs?: number;
  dialogFallbackTimeoutMs?: number;
}
const rejected = (error: string, retryable?: boolean): host.SendReceipt =>
  host.definedFields({ disposition: "rejected", error, retryable });

type Engine = {
  rpc: PiRpcClient;
  key: string;
  token: string;
  acpBoundarySteer: boolean;
  acpTarget?: AcpProcessTarget;
  applying?: Promise<void>;
};

function resolvePackageRoot(entryPath: string): string {
  let dir = path.dirname(path.resolve(entryPath));
  for (let i = 0; i < 4; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.dirname(path.resolve(entryPath));
}

type PendingSteer = {
  wire: string;
  input: BoundarySteer;
  writing: boolean;
  observed: boolean;
};

function readOnlyToolset(tools: PanelToolset | null): PanelToolset {
  const filtered =
    tools?.tools.filter((t) => t.access === "read" && t.name !== "ask_questions") ?? [];
  const base = tools?.instructions?.trim() ?? "";
  const instructions = !base
    ? READ_ONLY_ADVISOR_INSTRUCTIONS
    : base.includes(READ_ONLY_ADVISOR_INSTRUCTIONS)
      ? base
      : `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\n${base}`;
  return { tools: filtered, instructions };
}

class Turn {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  readonly reply = new PiReply();
  readonly tools = new Map<string, { name: string; start: number }>();
  accepted = false;
  failure?: PiFailure;
  stoppedMessage?: AssistantMessage;
  settling?: { interrupted: boolean; drained: Promise<void> };
  reset = 0;
  ultraLimit?: ReturnType<typeof piUltraLimit>;
  refusal = "";
  attempt?: host.DispatchAttempt;
  beforeEntryCount?: number;
  modelStep = "";
  wakeAnnounced = false;
  nextTrigger = "";
  compactionFloor?: number;
  compactionStartedAt?: number;
  firstDelta = false;
  // Pi exposes agent-loop boundaries, but no native turn ID in its RPC frames.
  steerCycleId?: string;
  compacting = false;
  provider?: string;
  steer?: PendingSteer;

  constructor(readonly envelope?: host.PromptEnvelope) {}
}

type Life =
  | { phase: "idle" }
  | { phase: "starting"; boot: Promise<void> }
  | { phase: "ready"; engine: Engine }
  | { phase: "running" | "compacting"; engine: Engine; turn: Turn }
  | { phase: "closing"; closed: Promise<void>; isolating?: boolean };

// Owns one `pi --mode rpc` process paired with an authenticated PanelBridge TCP
// route. `generation` advances on every close() so late RPC or bridge callbacks
// from a retired process cannot mutate a replacement engine.
export class PiSession extends HostSessionBase {
  readonly capabilities = PI_CAPABILITIES;
  readonly canSteer = false; // Only the explicit Pi turn boundary can claim a queued input.
  private file: string | null = null;
  private acpBound: boolean;

  private life: Life = { phase: "idle" };
  // Set by send() to block concurrent sends across async startup, and retained
  // alongside `life.turn` until the startup receipt or send() cleanup clears it;
  // both fields can temporarily point to the same Turn.
  private opening?: Turn;
  private disposed = false;
  private isolationFailed = false;
  private routed = false;
  private routing = false;
  private stopping?: Promise<boolean>;
  private resetting?: Promise<void>;

  private bridge: PanelBridge;
  private provider: PiProviderAdapter;
  private tools: PanelToolset | null = null;
  private ownerTools = new Set<string>();
  private children: PiSubagents;
  private childRoot?: string;
  private catalog: PiCatalog;
  private context: ContextUsage | null = null;
  private stats?: Row;
  private boundary?: (explicitOnly: boolean) => BoundarySteer | undefined;
  private acpQuestionCapMs?: number;
  private readonly questions = new QuestionDialogs(
    () => (this.turn && !this.stopping ? this.identity() : undefined),
    (e, r) => this.emit(e, r),
    () =>
      (this.turn?.provider ?? this.catalog.applied?.split("/", 1)[0]) === ACP
        ? this.acpQuestionCapMs
        : undefined,
  );
  private readonly extUi: PiExtensionUi;
  private log: ReturnType<typeof lifecycleWriter>;

  constructor(
    private config: host.SessionConfig,
    private options: PiSessionOptions = {},
    restored?: host.SessionState,
  ) {
    super();
    this.bridge = options.panel ?? new PanelBridge();
    this.provider = options.provider ?? new PiProviderAdapter();
    this.catalog = new PiCatalog(config, (content) => {
      this.event({ kind: "notice", level: "warning", content });
      this.emit("effort_preset_cleared");
    });
    this.extUi = new PiExtensionUi(
      {
        identity: () => this.identity(),
        sendResponse: (payload) => {
          void this.engine?.rpc.sendExtensionUIResponse(payload).catch(() => undefined);
        },
        onExtensionUi: (event) => this.emit("extension_ui", event),
        onDialogRequest: (request) => this.emit("ui_dialog_request", request),
        onDialogResolved: (request) => this.emit("ui_dialog_resolved", request),
        onUnhandled: (frame) => this.emit("unhandled", frame),
      },
      options.dialogFallbackTimeoutMs ?? 110_000,
    );

    const anchor = obj(obj(restored).persistedSessionAnchor);
    // A restored state stays authoritative (its nulls mean the context was
    // reset); a brand-new session may instead start from a pre-materialized
    // branched file, e.g. an aside fork, without spawning Pi yet.
    this.sessionId = restored
      ? (restored.sessionId ?? (str(anchor.sessionId) || null))
      : (config.initialSession?.sessionId ?? null);
    this.file = restored
      ? (restored.sessionFile ?? (str(anchor.sessionFile) || null))
      : (config.initialSession?.sessionFile ?? null);
    this.acpBound = restored?.acpBound === true;
    if (restored) this.usage = { ...restored.usage };
    this.log = lifecycleWriter(config, "pi", () => this.sessionId);

    const children = (this.children = this.makeSubagents(restored?.asyncTasks));
    this.initSyncedState();
    if (restored?.asyncTasks?.length)
      setImmediate(() => void children.recover(this.file ?? this.sessionId));
  }

  private makeSubagents(targets?: host.SessionState["asyncTasks"]) {
    return new PiSubagents(
      (event) => {
        this.event(event);
        this.emit("backgroundTasks");
        this.syncRunState();
      },
      async (method, params) => {
        const engine = this.engine;
        if (!engine) throw new Error("Panel connection unavailable");
        return this.bridge.request(engine.key, { kind: "subagents", method, params });
      },
      targets,
      () => this.file ?? this.sessionId,
    );
  }

  static fromState(s: host.SessionState, o?: PiSessionOptions) {
    return new PiSession(s.config, o, s);
  }

  private get engine() {
    return "engine" in this.life ? this.life.engine : undefined;
  }

  private get native() {
    return this.file && this.sessionId ? { file: this.file, id: this.sessionId } : undefined;
  }

  private get turn() {
    return "turn" in this.life ? this.life.turn : undefined;
  }

  get backgroundTaskList() {
    return this.children.tasks;
  }

  get runState(): host.RunState {
    if (this.isRunning) return "working";
    return this.children.targets.length ? "waiting" : "idle";
  }

  get isRunning() {
    return !!(this.turn || this.opening);
  }

  get isCompacting() {
    return !!this.turn?.compacting;
  }

  get dispatchBlocked() {
    return this.isolationFailed || !!(this.life.phase === "closing" && this.life.isolating);
  }

  get steerTurnId(): string | null {
    const turn = this.turn;
    return this.life.phase === "running" &&
      turn?.accepted &&
      !turn.compacting &&
      !this.stopping &&
      turn.provider &&
      allowsBoundarySteer(turn.provider, this.life.engine.acpBoundarySteer)
      ? (turn.steerCycleId ?? null)
      : null;
  }

  get effectiveEffort() {
    return this.catalog.effort ?? null;
  }

  get optionsPending() {
    const { model, effort } = this.config;
    return (
      !!this.engine &&
      ((!!model && model !== this.catalog.applied) || (!!effort && effort !== this.catalog.effort))
    );
  }

  get interruptPending() {
    return !!this.stopping;
  }

  get deployBusy() {
    return (
      this.runState !== "idle" ||
      !!this.extUi.size ||
      this.routing ||
      this.life.phase === "starting" ||
      this.life.phase === "closing"
    );
  }

  getState(): host.SessionState {
    return {
      sessionId: this.sessionId,
      sessionFile: this.file,
      ...(this.acpBound ? { acpBound: true } : {}),
      config: { ...this.config },
      usage: { ...this.usage },
      asyncTasks: this.children.targets,
    };
  }

  getAvailableModels = () => this.catalog.models;

  getAvailableThinkingLevels(id = this.catalog.applied) {
    if (id === this.catalog.applied || this.catalog.find(id)?.id === this.catalog.applied)
      return this.catalog.levels;
  }

  getCommands = () => this.catalog.commands;

  getContextUsage() {
    return Promise.resolve(this.formatContextUsage(this.context, this.catalog.applied));
  }

  getUsageInfo = () => Promise.resolve(this.stats ?? null);

  setPanelTools(tools: PanelToolset | null) {
    this.tools = this.config.readOnly ? readOnlyToolset(tools) : tools;
    if (this.engine) this.bridge.notifyToolsetChanged(this.engine.key);
  }

  setPiConfig = (config: Partial<host.SessionConfig>) => {
    Object.assign(this.config, config);
  };

  setModel(model: string, effort?: string) {
    const next = this.catalog.find(model)?.id ?? model;
    if (next !== this.config.model) this.routed = false;
    this.config.model = next;
    this.config.effort = effort;
    if (this.life.phase === "ready" && !this.opening && !this.routing) {
      const generation = this.generation;
      void this.applyOptions(this.life.engine)
        .catch(() => undefined)
        .finally(() => {
          if (this.generation === generation && this.life.phase === "ready")
            this.emit("config_applied");
        });
    }
  }

  get routedModel() {
    return this.routed && this.engine ? this.catalog.applied : undefined;
  }

  async setRoutedModel(model: string, effort?: string): Promise<void> {
    if (this.disposed || this.dispatchBlocked || this.isRunning || this.routing)
      throw Error("Pi is not idle for a routed model change");
    if (this.life.phase !== "idle" && this.life.phase !== "ready")
      throw Error("Pi is not ready for a routed model change");
    const target = { model: this.catalog.find(model)?.id ?? model, effort };
    if (this.life.phase === "ready") {
      const engine = this.life.engine;
      this.routing = true;
      try {
        await this.applyOptions(engine, target);
        if (this.life.phase !== "ready" || this.engine !== engine)
          throw Error("Pi process changed during routed model selection");
      } finally {
        this.routing = false;
      }
    }
    this.routed = true;
    Object.assign(this.config, target);
  }

  private applyOptions(engine: Engine, route?: { model: string; effort?: string }) {
    const apply = async () => {
      if (this.engine !== engine || this.life.phase !== "ready")
        throw Error("Pi is not ready for a model change");
      await this.catalog.apply(
        engine.rpc,
        route,
        () => this.engine === engine && this.life.phase === "ready",
      );
    };
    const pending = (engine.applying ?? Promise.resolve()).then(apply);
    engine.applying = pending.catch(() => undefined);
    return pending;
  }

  setEffort(level: string) {
    this.setModel(this.config.model ?? this.catalog.applied ?? "", level);
  }

  setBoundarySteerSource(source: (explicitOnly: boolean) => BoundarySteer | undefined) {
    this.boundary = source;
  }

  private event = (e: host.StreamEvent) => this.emitEvent(e);

  private set(life: Life) {
    this.life = life;
    this.syncRunState();
    this.syncSteerTurn();
  }

  async ensureStarted(): Promise<void> {
    if (this.disposed) throw new Error("Pi session is disposed");
    if (this.isolationFailed) throw new Error("ACP process isolation was not confirmed");
    if (this.resetting) {
      await this.resetting;
      return this.ensureStarted();
    }
    if (this.engine) return;
    if (this.life.phase === "starting") return this.life.boot;
    if (this.life.phase === "closing") {
      await this.life.closed;
      return this.ensureStarted();
    }
    const generation = this.generation;
    const boot = this.start(generation).catch((error) => {
      if (generation === this.generation) this.set({ phase: "idle" });
      throw error;
    });
    this.set({ phase: "starting", boot });
    return boot;
  }

  private async start(generation: number) {
    const c = this.config,
      options = this.options,
      cwd = fs.realpathSync(c.cwd),
      layout = storage.yaatLayout(storage.resolveInstanceDir(c.dataDir, cwd));
    const dir = c.piSessionDir ?? layout.piSessionDir(c.workspaceId ?? "local");
    storage.ensurePrivateDir(dir, c.piSessionDir ?? layout.root);
    const id = (this.sessionId ??= randomUUID());
    if (this.native) verifySessionHeader(this.native, cwd);

    const args = this.file ? ["--session", this.file] : ["--session-dir", dir, "--session-id", id];
    const home = c.piAgentDir ? undefined : prepareControlledPiAgentHome(c, layout.root);
    const agentDir = c.piAgentDir ?? home!.piAgentDir;
    const packages =
      home?.resolvedPackages ??
      discoverLocalPiPackages(agentDir, c.piPackages, c.piExcludePackages);
    this.childRoot = c.readOnly ? undefined : (c.piSubagentsRoot ?? packages.piSubagentsRoot);

    const { port } = await this.bridge.listen();
    if (generation !== this.generation) throw new Error("Pi startup cancelled");
    const key = randomUUID();
    const children = this.children;
    const current = () => generation === this.generation && children === this.children;
    const reconcile = async () => {
      if (current()) await children.recover(this.file ?? this.sessionId, !!this.childRoot);
    };
    const token = this.bridge.registerSession({
      sessionKey: key,
      dialogs: this.questions,
      getToolset: () => (c.readOnly ? readOnlyToolset(this.tools) : this.tools),
      onTools: (names) => {
        this.ownerTools = new Set(names);
      },
      onReconnect: reconcile,
      onOp: async (op) => {
        if (!current()) return;
        if (op.kind === "quota") this.emit("piQuota", op.snapshot);
        if (op.kind === "steer") await this.steerBoundary(op.open);
        if (op.kind === "jobs_changed") {
          if (op.started) children.onAsyncStarted(op.started);
          if (op.completion) children.onAsyncComplete(op.completion);
          await children.refresh();
        }
      },
    });

    let rpc: PiRpcClient | undefined;
    try {
      const env = applyNonInteractiveGitEnv({
        ...process.env,
        ...options.env,
        PI_CODING_AGENT_DIR: agentDir,
        YAAT_PANEL_KEY: key,
        YAAT_PANEL_TOKEN: token,
        YAAT_PANEL_PORT: String(port),
        ...(this.childRoot ? { YAAT_PI_SUBAGENTS_ROOT: this.childRoot } : undefined),
      });
      if (!this.childRoot) delete env.YAAT_PI_SUBAGENTS_ROOT;
      if (c.readOnly) env.YAAT_READ_ONLY = "1";
      else delete env.YAAT_READ_ONLY;
      // Strip parent-session markers when YAAT itself runs inside a host Pi or subagent.
      for (const name of Object.keys(env))
        if (/^PI_(?:SUBAGENT_(?:CHILD|PARENT_SESSION|RUNNER_PID)|SESSION_(?:ID|FILE))$/.test(name))
          delete env[name];
      if (c.piOffline !== false || options.catalogOnly) env.PI_OFFLINE = "1";
      else delete env.PI_OFFLINE;

      env.PI_ANTIGRAVITY_BINDING_IDLE_MS ??= "600000";
      this.acpQuestionCapMs = acpQuestionTimeoutCapMs(env);
      const extraArgs = options.piArgs ?? c.piArgs ?? [];
      const providerEntry = c.piAntigravityEntryPath ?? packages.piAntigravityEntryPath;
      const acpBoundarySteer =
        !!providerEntry &&
        providerEntry === packages.piAntigravityEntryPath &&
        packages.acpProfile?.supportsPiToolBoundaries === true &&
        !extraArgs.some((arg) => arg === "--no-extensions" || arg === "-ne");
      env.YAAT_PI_ACP_BOUNDARY_STEER = acpBoundarySteer ? "1" : undefined;
      this.provider.bind(
        env,
        cwd,
        providerEntry,
        home?.providerError,
        options.catalogOnly,
        options.recordUsage && {
          piSessionId: id,
          workspaceId: c.workspaceId,
          record: options.recordUsage,
        },
      );

      const extension =
        c.piBridgeExtensionPath ??
        [
          path.join(__dirname, "pi-extension.mjs"),
          path.resolve(__dirname, "../../../dist/pi-extension.mjs"),
        ].find(fs.existsSync);
      if (!extension) throw new Error("Standalone Pi extension not found");

      const acpProviderDir =
        providerEntry === packages.piAntigravityEntryPath && packages.acpProfile
          ? packageSource(packages.acpProfile.entry)
          : providerEntry
            ? resolvePackageRoot(providerEntry)
            : undefined;
      const acpBinary = inspectAcpRuntime(env, cwd).value || undefined;
      const acpTarget: AcpProcessTarget | undefined =
        acpProviderDir || acpBinary
          ? { providerDir: acpProviderDir, binary: acpBinary }
          : undefined;

      const binary = options.piBinary ?? c.piBinary ?? env.YAAT_PI_BIN;
      args.unshift("--mode", "rpc");
      const effectiveExtraArgs: string[] = [];
      if (c.readOnly) {
        for (let i = 0; i < extraArgs.length; i++) {
          const arg = extraArgs[i];
          if (arg === "--tools") {
            i++;
            continue;
          }
          if (arg.startsWith("--tools=") || arg === "--no-tools" || arg === "--no-builtin-tools") {
            continue;
          }
          effectiveExtraArgs.push(arg);
        }
        args.push("--tools", READ_ONLY_PI_TOOLS.join(","));
      } else {
        effectiveExtraArgs.push(...extraArgs);
      }
      args.push("-e", extension, ...effectiveExtraArgs);
      if (this.routed && c.model) {
        args.push("--model", c.model);
        if (c.effort) args.push("--thinking", c.effort);
      }
      const { rpcFactory } = options;
      const spawnOptions = { binary, cwd, env, args };
      rpc = rpcFactory ? rpcFactory(spawnOptions) : PiRpcClient.spawn(spawnOptions);
      const engine = { rpc, key, token, acpBoundarySteer, acpTarget };

      // Pi creates the session JSONL file lazily on the first persisted message; harden it once it appears.
      let hardened = !!c.piSessionDir;
      rpc.on("event", (frame) => {
        if (this.engine !== engine || !current()) return;
        if (!hardened && this.file && path.dirname(this.file) === dir && fs.existsSync(this.file)) {
          storage.restrictPrivateFile(this.file, layout.root);
          hardened = true;
        }
        this.frame(obj(frame));
      });
      rpc.once("closed", (error: Error) => {
        if (this.engine === engine) void this.close(error.message);
        else this.bridge.unregisterSession(key);
      });

      const timeoutMs = options.readyTimeoutMs ?? 15_000;
      const query = <C extends Command>(command: C) => rpc!.call(command, undefined, { timeoutMs });
      const [state, ready, { models }, { commands }, levels] = await Promise.all([
        query("get_state"),
        this.bridge.waitForReady(key, timeoutMs),
        query("get_available_models"),
        query("get_commands"),
        query("get_available_thinking_levels").catch(() => undefined),
      ]);

      if (generation !== this.generation || state.sessionId !== id)
        throw new Error("Pi startup identity mismatch");
      if (this.file && this.file !== state.sessionFile)
        throw new Error("Pi resumed a different session file");
      if (this.childRoot && (!ready.subagentsSessionId || !ready.requiredExtensionsRegistered))
        throw new Error("Pi subagent RPC unavailable");

      this.file = state.sessionFile ?? null;
      this.catalog.effort = state.thinkingLevel;
      this.catalog.levels = levels?.levels;
      this.catalog.applied = state.model && `${state.model.provider}/${state.model.id}`;
      this.catalog.load(models, commands, agentDir, options.catalogOnly);
      if (!this.routed && (!c.model || this.catalog.applied === c.model)) this.catalog.validate();
      if (!this.routed && !options.catalogOnly) {
        // A resumed (e.g. aside-forked) session reports the thinking level its
        // history parked at; apply this agent's configured model/effort now so
        // the first send does not silently run at the parent's effort.
        await this.catalog.apply(rpc, undefined, () => generation === this.generation);
        if (generation !== this.generation) throw new Error("Pi startup identity mismatch");
      }

      this.set({ phase: "ready", engine });
      this.emit("commands", this.catalog.commands);
      this.emit("thinking_levels");
      if (this.childRoot || this.children.targets.length) void reconcile();
    } catch (e) {
      this.bridge.unregisterSession(key);
      await rpc?.shutdown();
      if (generation === this.generation) this.provider.dispose();
      throw e;
    }
  }

  async send(
    input: string | host.PromptEnvelope,
    hooks?: host.SendHooks,
  ): Promise<host.SendReceipt> {
    if (this.dispatchBlocked) return rejected("ACP process isolation is not confirmed");
    if (this.disposed || this.isRunning || this.routing)
      return rejected("Pi session is busy or disposed", !this.disposed);
    const envelope = typeof input === "string" ? { inputId: randomUUID(), text: input } : input;
    const turn = (this.opening = new Turn(envelope));
    const compact =
      envelope.panelContext === undefined &&
      /^\/compact(?:\s+([\s\S]+))?$/.exec(envelope.text.trim());

    try {
      this.syncRunState();
      const images = attachments(this.config.uploadsDir, envelope.attachmentIds);
      if (compact && images?.length) throw new Error("/compact does not accept attachments");
      await this.ensureStarted();

      const engine = this.engine!;
      const model =
        this.catalog.find(this.config.model)?.id ?? this.config.model ?? this.catalog.applied;
      const policy = this.provider.preflight(envelope.text, model);
      if (policy) throw new Error(policy);
      await this.applyOptions(
        engine,
        this.routed && model ? { model, effort: this.config.effort } : undefined,
      );
      if (this.opening !== turn || this.life.phase !== "ready" || this.engine !== engine)
        throw new Error("Pi is already processing a turn");

      const wire = encodePrompt(envelope, engine.token);
      this.set({ phase: compact ? "compacting" : "running", engine, turn });
      const onBeforeWrite = () => {
        if (this.turn !== turn) throw new Error("Pi is already processing a turn");
        const attempt = dispatchAttempt(envelope, this.generation, this.native, this.config.cwd);
        hooks?.onBeforeWrite?.(attempt);
        turn.attempt = attempt;
        this.beginProviderTurn();
      };

      if (compact) {
        try {
          await engine.rpc.call(
            "compact",
            { customInstructions: compact[1] || undefined },
            { timeoutMs: 15 * 60_000, onBeforeWrite },
          );
        } catch (error) {
          if (!turn.accepted || this.turn === turn) throw error;
        }
        if (this.turn === turn) {
          turn.accepted = true;
          this.settle(turn, false);
        }
        return { disposition: "handled" };
      }

      const receipt = await engine.rpc.input("prompt", wire, {
        images,
        onBeforeWrite,
        onStarted: () => {
          if (this.opening !== turn) return;
          this.opening = undefined;
          this.set({ phase: "running", engine, turn });
        },
        timeoutMs: envelope.text.startsWith("/quota") ? 50_000 : undefined,
      });

      const disposition = receipt?.disposition;
      if (disposition === "started") return { disposition };
      if (disposition !== "handled") throw new Error("Pi returned an unknown prompt disposition");
      this.releasePrompt(turn);
      return envelope.panelContext !== undefined
        ? rejected("Pi did not run the paired prompt")
        : { disposition };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Pre-write errors and explicit RPC rejections leave the process clean; post-write transport errors do not.
      if (!turn.attempt || error instanceof PiRpcResponseError) {
        const message =
          error instanceof PiRpcResponseError ? this.provider.explain(reason) : reason;
        this.releasePrompt(turn);
        return rejected(message, /already processing/i.test(reason) || undefined);
      }
      if (this.turn === turn || this.opening === turn) await this.close(reason);
      throw error;
    } finally {
      if (this.opening === turn) {
        this.opening = undefined;
        this.syncRunState();
      }
    }
  }

  private beginProviderTurn() {
    const model = this.catalog.find();
    this.provider.begin(model?.provider, model?.modelId, model?.variants, (content) => {
      if (this.turn && !this.stopping) this.event({ kind: "retry", content });
    });
  }

  private releasePrompt(turn: Turn) {
    if (this.turn !== turn) return;
    this.provider.end();
    this.set({ phase: "ready", engine: this.engine! });
  }
  // Confirm acceptance only once the prompt entry is durable in Pi's JSONL log,
  // not merely written to stdin, so crash recovery never drops or double-sends.
  private acknowledge(turn: Turn, expected = turn.envelope?.text) {
    const attempt = turn.attempt;
    if (turn.accepted || !attempt || !persistedInput(attempt, this.config.cwd, expected)) return;
    turn.accepted = true;
    this.syncSteerTurn();
    const { inputId, reportId, generation } = attempt;
    this.emit("user_message_accepted", { inputId, reportId, generation });
    this.mark(turn, "user", "stepEnd", attempt.inputId);
  }

  private mark(
    turn: Turn,
    kind: LifecycleRecord["kind"],
    marker: LifecycleRecord["marker"],
    stepId: string,
    detail: Partial<LifecycleRecord> = {},
  ) {
    const trigger = turn.envelope?.trigger ?? "auto";
    this.log?.({ turnId: turn.id, stepId, kind, marker, at: Date.now(), trigger, ...detail });
  }

  private uncertain(turn: Turn, reason: string) {
    this.acknowledge(turn);
    if (turn.steer)
      this.finishSteer(turn, turn.steer, turn.steer.writing ? "outcome_unknown" : "rejected");
    if (turn.attempt && !turn.accepted)
      this.emit("prompt_outcome_unknown", { inputId: turn.attempt.inputId, reason });
  }

  // Claim a queued steer only inside onBeforeWrite while the extension's turn_end
  // window is still open; finish as "read" only after Pi echoes it and starts work.
  private async steerBoundary(open: () => boolean) {
    const engine = this.engine;
    const turn = this.turn;
    const turnId = this.steerTurnId;
    const valid = () => this.turn === turn && this.steerTurnId === turnId && open();
    if (!engine || !turn || !turnId || turn.steer || !valid()) return;
    const input = this.boundary?.(turn.provider === ACP);
    if (!input) return;
    const wire = `[Panel input ${input.envelope.inputId}]\n${input.envelope.text}`;
    const pending: PendingSteer = { input, wire, writing: false, observed: false };
    turn.steer = pending;
    try {
      await engine.rpc.input("steer", wire, {
        images: attachments(this.config.uploadsDir, input.envelope.attachmentIds),
        timeoutMs: 1500,
        onBeforeWrite: () => {
          if (!valid() || !input.claim()) throw new Error("Boundary expired");
          if (turn.steer !== pending || !valid()) throw new Error("Boundary expired");
          pending.writing = true;
        },
        onResponse: (data, rejected) => {
          const disposition = obj(data).disposition;
          if (rejected) this.finishSteer(turn, pending, "rejected");
          else if (disposition !== "queued")
            this.finishSteer(
              turn,
              pending,
              disposition === "handled" ? "handled" : "outcome_unknown",
            );
        },
      });
    } catch {
      this.finishSteer(turn, pending, pending.writing ? "outcome_unknown" : "rejected");
    }
  }

  private finishSteer(
    turn: Turn,
    pending: PendingSteer,
    outcome: Parameters<BoundarySteer["finish"]>[0],
  ) {
    if (turn.steer !== pending) return;
    turn.steer = undefined;
    pending.input.finish(outcome);
  }

  private confirmSteer(turn: Turn) {
    const pending = turn.steer;
    if (pending?.observed && !this.interruptPending) {
      turn.reply.split();
      this.finishSteer(turn, pending, "read");
    }
  }

  private announceWake(turn: Turn) {
    // An idle agent_start and the custom messages consumed before its first
    // model step are one wake. A later followUp in the same turn is another.
    if (turn.wakeAnnounced) return;
    turn.wakeAnnounced = true;
    this.event({ kind: "notice", level: "wakeup", content: "Pi carried on" });
  }

  private frame(f: Row) {
    const pending = this.turn?.settling;
    if (pending) {
      const owner = this.engine;
      const children = this.children;
      void pending.drained.then(() => {
        if (this.engine === owner && this.children === children) this.frame(f);
      });
      return;
    }
    if (f.type === "extension_ui_request")
      return this.extUi.handle(f as unknown as RpcExtensionUIRequest);
    const engine = this.engine!;

    // Autonomous wakes arrive with no turn (or before send() reaches onBeforeWrite);
    // if send() already wrote stdin, keep `opening` so onStarted restores its Turn.
    if (f.type === "agent_start" && (!this.turn || this.turn === this.opening)) {
      const opening = this.opening;
      if (!opening?.attempt) this.opening = undefined;
      const turn = new Turn();
      turn.beforeEntryCount = this.native
        ? tryPiEntryCount(this.native, this.config.cwd)
        : undefined;
      this.set({ phase: "running", engine, turn });
      if (!opening?.attempt) {
        this.beginProviderTurn();
        this.announceWake(turn);
      }
    }

    let turn = this.turn;
    if (f.type === "agent_start" && turn && this.life.phase === "running") {
      turn.steerCycleId = randomUUID();
      turn.provider = this.catalog.applied?.split("/", 1)[0];
      if (turn.provider === ACP) this.acpBound = true;
      this.syncSteerTurn();
    } else if (f.type === "agent_end" && turn) {
      turn.steerCycleId = undefined;
      this.syncSteerTurn();
    }
    const history = () => compactionEntries(this.native, this.config.cwd);

    if (f.type === "compaction_start") {
      const startedAt = Date.now();
      if (
        f.reason === "manual" &&
        this.opening?.attempt &&
        this.opening.envelope?.text.startsWith("/compact")
      ) {
        turn = this.opening;
        this.opening = undefined;
        turn.accepted = true;
        this.set({ phase: "compacting", engine, turn });
        this.emit("user_message_accepted", { inputId: turn.envelope!.inputId });
      }
      if (!turn) this.set({ phase: "compacting", engine, turn: (turn = new Turn()) });
      turn.compactionStartedAt = startedAt;
      turn.compacting = true;
      this.emit("compaction_changed");
      this.syncSteerTurn();
      if (this.log) turn.compactionFloor = history()?.length;
      this.event({ kind: "compact", content: `Compacting context (${String(f.reason)})` });
      return;
    }

    if (f.type === "compaction_end") {
      const at = Date.now();
      const window = this.catalog.find()?.contextWindow;
      const { event, marker } = completedCompaction(f, window, history, turn?.compactionFloor);
      if (turn) {
        const durationMs =
          turn.compactionStartedAt === undefined
            ? undefined
            : Math.max(0, at - turn.compactionStartedAt);
        if (marker)
          this.mark(turn, "compaction", "compaction", randomUUID(), { ...marker, at, durationMs });
        turn.compactionStartedAt = turn.compactionFloor = undefined;
      }
      if (event.context !== undefined) this.context = event.context;
      if (turn) turn.compacting = false;
      this.emit("compaction_changed");
      this.event(event);
      if (turn && this.life.phase === "compacting") {
        if (turn.envelope) {
          if (f.errorMessage) this.event({ kind: "error", content: event.content });
          this.settle(turn, f.aborted === true);
        } else this.set({ phase: "ready", engine });
      }
      this.syncSteerTurn();
      return;
    }

    const msg = obj(f.message);
    if (!turn) return;

    if (f.type === "message_start" && msg.role === "assistant") {
      const provider = str(msg.provider);
      if (provider === ACP || str(msg.api) === ACP) this.acpBound = true;
      if (provider) {
        turn.provider = provider;
        this.syncSteerTurn();
      }
      turn.wakeAnnounced = false;
      turn.reply.nextMessage();
      turn.stoppedMessage = undefined;
      turn.failure = undefined;
      turn.reset = 0;
      turn.ultraLimit = undefined;
      turn.modelStep = randomUUID();
      turn.firstDelta = false;
      const trigger = turn.steer?.observed
        ? (turn.steer.input.envelope.trigger ?? "user")
        : turn.nextTrigger || (turn.accepted ? (turn.envelope?.trigger ?? "user") : "auto");
      this.mark(turn, "model", "stepStart", turn.modelStep, { model: str(msg.model), trigger });
      turn.nextTrigger = "continuation";
    } else if (f.type === "message_update") {
      const update = obj(f.assistantMessageEvent);
      if (!turn.firstDelta && update.delta && turn.modelStep) {
        turn.firstDelta = true;
        this.mark(turn, "model", "firstDelta", turn.modelStep);
      }
      const content = str(update.delta ?? update.content) ?? "";
      if (content || update.type === "toolcall_start") this.confirmSteer(turn);
      turn.reply.update(Number(update.contentIndex), String(update.type), content, this.event);
    } else if (f.type === "message_end") {
      if (msg.role === "user") {
        const input = userText(msg.content);
        if (turn.steer && input === turn.steer.wire) turn.steer.observed = true;
        if (this.opening !== turn && input) this.acknowledge(turn, input);
      }
      if (msg.role === "custom" && msg.customType === "subagent-notify") this.announceWake(turn);
      if (msg.role === "assistant") this.assistant(turn, msg);
      this.acknowledge(turn);
    } else if (f.type === "turn_start" || f.type === "turn_end") this.acknowledge(turn);
    else if (f.type === "agent_settled") this.settle(turn, f.aborted === true);
    else if (f.type === "auto_retry_start") {
      turn.nextTrigger = "retry";
      turn.stoppedMessage = undefined;
      turn.failure = undefined;
      turn.reset = 0;
      turn.ultraLimit = undefined;
      this.provider.retry();
      const delay = Math.round(Number(f.delayMs) / 1000);
      this.event({
        kind: "retry",
        content: `Retrying (${String(f.attempt)}/${String(f.maxAttempts)} in ${delay >= 60 ? Math.round(delay / 60) + "m" : delay + "s"}): ${String(f.errorMessage)}`,
      });
    } else if (f.type === "auto_retry_end") {
      const raw = str(f.finalError);
      // Pi echoes the terminal assistant error here, except on cancellation.
      // A replacement error has no corroborating observation from message_end.
      if (f.success === false && raw && raw !== turn.failure?.raw) {
        turn.failure = this.provider.diagnose(raw, false);
        turn.reset = 0;
        turn.ultraLimit = undefined;
      }
      this.event({ kind: "retry", content: "" });
    } else if (String(f.type).startsWith("tool_execution_")) this.tool(turn, f);
  }

  private tokens(tokens: Row, add = false) {
    const { input, output, cacheRead = 0, cacheWrite = 0 } = tokens;
    if (typeof input !== "number" || typeof output !== "number") return;
    const update = (key: keyof host.SessionState["usage"], value: number) =>
      (this.usage[key] = value + (add ? (this.usage[key] ?? 0) : 0));
    update("input_tokens", input);
    update("output_tokens", output);
    update("cache_read_tokens", Number(cacheRead));
    update("cache_creation_tokens", Number(cacheWrite));
  }

  private assistant(turn: Turn, msg: Row) {
    if (["stop", "toolUse", "length"].includes(String(msg.stopReason))) this.confirmSteer(turn);
    rows(msg.content).forEach((b, i) => {
      if (b.type === "text" || b.type === "thinking")
        turn.reply.update(i, `${b.type}_end`, str(b[b.type]) ?? "", this.event);
    });
    const message = msg as unknown as AssistantMessage;
    if (message.provider === ACP || str(msg.api) === ACP) this.acpBound = true;
    turn.stoppedMessage = message.stopReason === "stop" ? message : undefined;
    const classified = message.stopReason === "error" ? this.provider.classify(message) : undefined;
    turn.failure =
      msg.stopReason === "error"
        ? this.provider.diagnose(str(msg.errorMessage) || "Pi assistant failed")
        : undefined;
    turn.refusal = turn.failure ? userText(msg.content) : "";
    const ultra = message.provider === GOOGLE_AI_ULTRA;
    turn.ultraLimit =
      ultra &&
      message.api === "google-interactions" &&
      `${message.provider}/${message.model}` === this.catalog.applied &&
      turn.failure
        ? piUltraLimit(turn.failure.raw, message.model)
        : undefined;
    const nativeReset =
      message.provider !== ACP && (!ultra || turn.ultraLimit?.kind === "allowance")
        ? futureReset(msg.yaatLimitReset)
        : undefined;
    turn.reset = classified?.resetsAt ?? nativeReset ?? 0;

    const usage = this.sessionId && piAssistantUsage(this.sessionId, msg);
    if (usage) {
      if (usage.id) this.options.recordUsage?.({ ...usage, id: usage.id });
      this.tokens(usage, true);
    }
    this.mark(turn, "model", "stepEnd", turn.modelStep || randomUUID(), {
      model: str(msg.model),
      ...(usage && {
        inferenceId: usage.id,
        piMessageKey: usage.piMessageKey,
        promptTokens: usage.input + usage.cacheRead + usage.cacheWrite,
      }),
    });
  }

  private tool(turn: Turn, f: Row) {
    const id = str(f.toolCallId),
      name = str(f.toolName);
    if (!id || !name) return;
    const done = f.type === "tool_execution_end",
      result = obj(done ? f.result : f.partialResult);

    if (f.type === "tool_execution_start") {
      const startedAt = Date.now();
      const args = obj(f.args);
      if (name === "subagent") this.children.start(id, args);
      const use = formatPiToolUse(name, args, this.ownerTools);
      turn.tools.set(id, { name: use.toolName, start: startedAt });
      this.mark(turn, "tool", "toolStart", id, { toolCallId: id });
      this.event({ kind: "tool_use", ...use, toolUseId: id, startedAt });
      return;
    }

    if (name === "subagent") this.children.tool(id, result.details, done);
    if (f.type === "tool_execution_update" && turn.tools.has(id)) this.emit("stream_progress");
    if (done) {
      const call = turn.tools.get(id);
      turn.tools.delete(id);
      this.mark(turn, "tool", "toolResult", id, { toolCallId: id });
      this.event({
        kind: "tool_result",
        toolName: call?.name ?? name,
        toolUseId: id,
        content: extractPiToolResultText(result.content),
        isError: f.isError === true,
        durationMs: call && Date.now() - call.start,
      });
    }
  }

  private settle(turn: Turn, interrupted: boolean) {
    if (this.turn !== turn) return;
    if (turn.settling) {
      turn.settling.interrupted ||= interrupted;
      return;
    }
    const draining = turn.stoppedMessage && this.provider.draining;
    if (draining) {
      const pending = (turn.settling = { interrupted, drained: draining });
      void draining.then(() => {
        turn.settling = undefined;
        this.settle(turn, pending.interrupted);
      });
      return;
    }
    const engine = this.engine!;
    turn.steerCycleId = undefined;
    this.syncSteerTurn();
    // Pi may retain a native queued steer after abort; settlement alone is not a rejection.
    this.uncertain(turn, "Pi settled without confirming the input");
    this.cancelDialogs();
    if (!turn.envelope || turn.accepted)
      this.emit("agent_settled", { inputId: turn.envelope?.inputId });

    this.recordTurnUsage(turn.startedAt);
    // A newer primary stream can complete between message_end and agent_settled.
    const swallowed = turn.stoppedMessage && this.provider.classify(turn.stoppedMessage);
    if (swallowed?.error && this.stopping) interrupted = true;
    // tool_execution_start/end own this map across assistant slices. An absent
    // result is not a failure receipt: the tool may already have had side effects.
    const verifyTools = !!swallowed?.error && turn.tools.size > 0;
    const failure = swallowed?.error
      ? {
          raw: swallowed.error,
          content:
            swallowed.error +
            (verifyTools
              ? " A tool has no recorded result. Verify its effects before retrying; no automatic retry will run."
              : ""),
        }
      : turn.failure;
    const canRecover = failure && turn.accepted && !interrupted;
    const ultraLimit = canRecover && !this.stopping ? turn.ultraLimit : undefined;
    const ultraReset =
      ultraLimit?.kind === "allowance"
        ? (futureReset(turn.reset) ?? futureReset(ultraLimit.resetsAt))
        : undefined;
    const limit: SessionEventMeta["limit"] =
      ultraLimit?.kind === "allowance"
        ? {
            resetsAt: ultraReset || Date.now() / 1000 + 30 * 60,
            refusalText: turn.refusal,
            ...(!ultraReset && { rateLimitType: "ultra_cooldown" }),
          }
        : canRecover && !turn.ultraLimit && turn.reset
          ? { resetsAt: turn.reset, refusalText: turn.refusal }
          : undefined;
    const rateLimit: SessionEventMeta["rateLimit"] =
      ultraLimit?.kind === "unavailable"
        ? { rateLimitType: "ultra_unavailable", turnFinal: true }
        : undefined;
    const terminal: host.StreamEvent =
      failure && !interrupted
        ? {
            kind: "error",
            content: failure.content,
            ...(!swallowed?.error &&
              !this.stopping &&
              classifyNetworkFailure({
                backend: "pi",
                errorMessage: failure.raw,
                proxyFailure: failure.proxyFailure,
              }) === "transient" && { networkFailure: true }),
          }
        : { kind: "result", content: turn.reply.text, effort: this.catalog.effort, interrupted };
    // A clean finished turn parks the session at its last JSONL entry; record
    // that exact leaf so a later aside fork can branch at this reply.
    // The leaf must prove THIS turn: strictly read the entries appended
    // after the turn began, requiring the validated root-to-leaf chain for
    // the final entry to contain a newly appended assistant entry, and a
    // final entry with an id whose parent chain terminates cleanly at an
    // explicit `parentId === null` root (validatePiLeafChain). A leaf on a
    // sibling branch that omits the appended assistant does not prove this
    // turn. Interrupted, failed, truncated, missing-parentId, or otherwise
    // unidentifiable leaves get no anchor (fail closed).
    const beforeEntryCount = turn.attempt?.beforeEntryCount ?? turn.beforeEntryCount;
    if (
      terminal.kind === "result" &&
      !interrupted &&
      !failure &&
      this.native &&
      beforeEntryCount !== undefined
    ) {
      const native = this.native;
      try {
        const allEntries = entriesStrict(native, this.config.cwd);
        const appended = allEntries.slice(beforeEntryCount);
        const last = appended[appended.length - 1];
        if (
          Number.isSafeInteger(beforeEntryCount) &&
          beforeEntryCount >= 0 &&
          appended.length > 0 &&
          typeof last?.id === "string" &&
          last.id
        ) {
          const appendedIds = new Set(appended.map((entry) => entry.id));
          const chain = validatePiLeafChain(allEntries, last.id);
          if (
            chain.some(
              (entry) =>
                appendedIds.has(entry.id) &&
                entry.type === "message" &&
                entry.message?.role === "assistant",
            )
          )
            terminal.piForkAnchor = {
              sessionId: native.id,
              sessionFile: native.file,
              leafId: last.id,
            };
        }
      } catch {
        // Malformed/truncated JSONL: fail closed with no anchor.
      }
    }

    if (swallowed?.error) {
      const isolated = this.close(swallowed.error, true);
      // A standalone consumer may not implement workspace recovery.
      void isolated.catch(() => {});
      terminal.context = null;
      this.emitEvent(terminal, {
        isolation: {
          isolated,
          refusalText: swallowed.refusalText,
          retry: turn.accepted && !interrupted && !verifyTools ? turn.envelope : undefined,
          source: "ACP",
        },
      });
      this.emit("done", terminal);
      return;
    }
    const compact = this.life.phase === "compacting";
    const ready: Life = { phase: "ready", engine };
    this.provider.end();
    this.set(ready);
    const readContext = async () => {
      const stats = await engine.rpc.getSessionStats();
      const { tokens, contextWindow, window } = obj(stats.contextUsage);
      const context = estimatedContext(tokens, contextWindow ?? window);
      if (this.life === ready) {
        this.stats = stats;
        this.tokens(obj(stats.tokens));
        this.context = context;
        this.emit("usage", this.usage);
      }
      return context;
    };
    const contextPending = compact ? undefined : readContext().catch(() => null);
    terminal.context = compact ? this.context : null;
    const meta: SessionEventMeta | undefined =
      contextPending || limit || rateLimit ? { contextPending, limit, rateLimit } : undefined;
    this.emitEvent(terminal, meta);
    this.emit("done", terminal);
  }

  get pendingUiDialogs() {
    return [...this.questions.requests, ...this.extUi.requests];
  }

  private identity() {
    const { workspaceId = "", agentId = "" } = this.config;
    return { workspaceId, agentId, processGeneration: this.generation };
  }

  respondToUiDialog(id: string, r: host.UiDialogResponse): host.UiDialogResult {
    const question = this.questions.respond(id, r);
    if (question !== "not_found") return question;
    return this.extUi.respond(id, r);
  }

  private cancelDialogs() {
    this.questions.stop();
    this.extUi.cancelAll();
  }

  async stopTask(id: string) {
    const root = this.childRoot ?? this.config.piSubagentsRoot;
    await this.children.stop(id, this.file ?? this.sessionId, root, !!this.engine);
  }

  interrupt(): Promise<boolean> {
    const engine = this.engine;
    if (!engine || !this.turn) return Promise.resolve(false);
    if (this.stopping) return this.stopping;
    const timeoutMs = this.options.interruptTimeoutMs ?? 2000;
    const interrupt = async () => {
      const settled = once(this, "done", { signal: AbortSignal.timeout(timeoutMs) });
      try {
        await Promise.all([settled, engine.rpc.call("abort", undefined, { timeoutMs })]);
        return true;
      } catch {
        if (this.engine === engine) await this.close("Pi interrupt not confirmed");
        return false;
      } finally {
        this.stopping = undefined;
        this.syncSteerTurn();
      }
    };
    this.stopping = interrupt();
    this.syncSteerTurn();
    this.questions.stop();
    return this.stopping;
  }

  abort() {
    if (this.life.phase !== "closing") void this.stopProcess();
  }

  private async stopProcess() {
    if (this.turn) this.settle(this.turn, true);
    if (this.turn?.settling) {
      const owner = this.engine;
      await once(this, "done");
      if (this.engine !== owner) {
        if (this.life.phase === "closing") await this.life.closed;
        return;
      }
    }
    await this.close("Pi stopped");
  }

  resetContext() {
    if (this.resetting) return;
    // An interrupted turn can still be draining provider evidence. Do not resume that engine.
    this.resetting = this.stopProcess().finally(() => {
      this.resetting = undefined;
    });
    void this.resetting.catch(() => undefined);
    this.file = this.sessionId = null;
    this.acpBound = false;
    this.context = null;
    // Old runners belong to the retired conversation, not the next session file.
    this.children.endForeground();
    this.children.endAsync();
    this.children = this.makeSubagents();
  }

  async retireIdleProcess(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.deployBusy) throw new Error("Pi is busy");
    const engine = this.engine;
    if (!engine) return;
    await engine.rpc.retire();
    if (this.engine === engine) await this.close("Pi retired");
    signal.throwIfAborted();
  }

  private async close(reason: string, isolate = false) {
    if (this.life.phase === "closing") return this.life.closed;
    const engine = this.engine,
      turn = this.turn;
    this.children.endForeground();
    if (this.opening && this.opening !== turn) this.uncertain(this.opening, reason);
    if (turn && !isolate) {
      turn.steerCycleId = undefined;
      this.syncSteerTurn();
      for (const [toolUseId, call] of turn.tools)
        this.event({
          kind: "tool_result",
          toolUseId,
          toolName: call.name,
          isError: true,
          content: reason,
        });
      this.uncertain(turn, reason);
      const terminal: host.StreamEvent = { kind: "error", content: reason };
      this.event(terminal);
      this.emit("done", terminal);
    }
    this.opening = undefined;
    this.cancelDialogs();
    this.advanceGeneration();
    this.emit("extension_ui", { ...this.identity(), change: { kind: "reset" } });
    this.provider.dispose();
    if (engine) this.bridge.unregisterSession(engine.key);
    const closed =
      (isolate ? engine?.rpc.isolateAcp(engine.acpTarget) : engine?.rpc.shutdown()) ??
      Promise.resolve();
    this.set({ phase: "closing", closed, isolating: isolate });
    try {
      await closed;
    } catch (error) {
      if (isolate) this.isolationFailed = true;
      throw error;
    } finally {
      this.set({ phase: "idle" });
    }
  }

  async dispose() {
    this.disposed = true;
    this.children.closed = true;
    // Detached package runners have their own control inbox, outside the parent process group.
    await Promise.allSettled(this.children.targets.map((t) => this.stopTask(t.taskId)));
    await this.close("Pi disposed");
    if (!this.options.panel) await this.bridge.close();
  }
}
