import { z } from "zod";
import { READ_ONLY_ADVISOR_INSTRUCTIONS } from "../../../shared/aside";
import { estimatedContext } from "../../../shared/context-usage";
import {
  codexContextWindow,
  codexFastTier,
  codexModelId,
  defaultEffortForModel,
} from "../config/presets";
import { CodexObservation, type UsageThreadModel } from "./codex-observation";
import {
  codexProcessEnv,
  probeCodexAccount,
  probeCodexRateLimits,
  type CodexAuthState,
  type CodexAuthStatus,
} from "./codex-probe";
import {
  CodexStreamProjector,
  PANEL_NAMESPACE,
  codexTerminalError,
  windowType,
} from "./codex-projection";
import { CodexRecovery, RECOVERY_REJECTED, type RecoveryTurnStart } from "./codex-recovery";
import {
  AppServerClient,
  RpcRequestError,
  spawnAppServer,
  type CodexThread,
  type CodexTurn,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type RateLimitSnapshot,
  type RateLimitWindow,
  type ThreadItem,
  type ThreadTokenUsage,
  type Transport,
  type TurnError,
} from "./codex-rpc";
import { applyNonInteractiveGitEnv } from "./git-env";
import { CODEX_CAPABILITIES } from "./handle";
import { parsePanelToolArgs } from "./panel-dispatch";
import type { PanelToolset } from "./panel-tools";
import { QuestionDialogs, questionTool } from "./questions";
import { HostSessionBase } from "./session-base";
import {
  type ContextUsage,
  type InputTrigger,
  type NoticeLevel,
  type PromptEnvelope,
  type RunState,
  type SendHooks,
  type SendReceipt,
  type SessionConfig,
  type SessionState,
  type StreamEvent,
  type UiDialogResponse,
} from "./types";
import { isTokenCount, type UsageRecorder } from "./usage-observation";

export { codexProcessEnv, type CodexAuthState, type CodexAuthStatus };

// The panel's tools reach Codex as client-defined tools of this namespace,
// declared when the thread starts (the thread keeps them across resumes;
// snap fixture codex/resume) and answered here. A subagent's thread does not
// get them (codex/tools), so nothing needs refusing to subagents.
const questionGuidance =
  "In YAAT, use panel.ask_questions when the next step needs a user decision or authorization. Do not use request_user_input_async: YAAT renders it as plain chat text which subsequent tool steps can bury. If functions.exec yields, wait on the same cell until the answer arrives. Do not repeat the question or take dependent actions without an answer. If the tool is unavailable, ask clearly in plain text and end the turn. Optional clarifications may stay in plain text.";

type OpenThreadResponse = UsageThreadModel & { thread: CodexThread };

// "no rollout found for thread id …" (codex 0.153): the thread is gone from
// ~/.codex/sessions.
const THREAD_GONE = /no rollout found|thread not found/i;

// "Selected model is at capacity" fails the turn at once, often after work
// was done, and passes in minutes. The prompt is in the thread by then (its
// rollout records it before the model is asked), so a retry asks to carry on
// rather than sending it again.
const CAPACITY_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
const CAPACITY_CONTINUE = [
  "Continue from where you left off.",
  "The previous turn was interrupted because the selected model was at capacity.",
  "Inspect the current conversation and workspace state, preserve completed work, and do not repeat commands or edits that already succeeded.",
].join(" ");

// Cohesive turn-scoped state: created on beginTurn and discarded on endTurn so
// no turnId, interrupt flag, timer, or waiter can leak across turns.
class CodexActiveTurn {
  readonly startedAt = Date.now();
  readonly compactionItems = new Set<string>();
  readonly toolAbort = new AbortController();
  turnId: string | null = null;
  // Codex announced the turn (turn/started): it can be interrupted.
  started = false;
  interruptRequested = false;
  interruptSent = false;
  // Steers waiting for the turn's id (turn/start not answered yet).
  private waiters: Array<() => void> = [];
  // The turn's error (an `error` notification); turn/completed follows.
  error: TurnError | null = null;
  // The panel's turn runs on in a new one of codex's once this fires.
  capacityRetry: NodeJS.Timeout | null = null;
  capacityRetries = 0;
  context: ContextUsage | null = null;

  constructor(
    public awaitingPrompt: boolean,
    public compacting: boolean,
  ) {}

  waitForTurnId(): Promise<void> {
    return new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  releaseWaiters(): void {
    for (const release of this.waiters.splice(0)) release();
  }

  cancelCapacityRetry(): void {
    clearTimeout(this.capacityRetry ?? undefined);
    this.capacityRetry = null;
  }

  resetAttempt(): void {
    this.turnId = null;
    this.compactionItems.clear();
    this.context = null;
    this.started = false;
    this.interruptSent = false;
    this.error = null;
  }

  cleanup(): void {
    this.toolAbort.abort();
    this.cancelCapacityRetry();
    this.turnId = null;
    this.interruptRequested = false;
    this.releaseWaiters();
  }
}

// A Codex session is one long-lived `codex app-server` (JSON-RPC over stdio,
// see codex-rpc.ts) holding one thread, started on the first message and
// resumed by thread id after a restart. A turn runs from turn/start to
// turn/completed; a message sent meanwhile is steered into it (turn/steer),
// and Stop is turn/interrupt, which leaves the process up. Frame facts are
// in the stream-debug skill; every case below has a recording in
// tests/snap/codex.
export class CodexSession extends HostSessionBase {
  readonly capabilities = CODEX_CAPABILITIES;

  // Replaced by the tests: the connection a session opens (a recording
  // played back, an in-memory server) instead of a real app-server.
  static hooks: {
    transport?: (session: CodexSession, env: NodeJS.ProcessEnv) => Transport;
    idleTimeoutMs?: number;
    capacityRetryDelaysMs?: number[];
  } | null = null;

  private client: AppServerClient | null = null;
  private connecting: Promise<AppServerClient> | null = null;
  // What the running process was started with; a change takes effect by
  // restarting it (the thread resumes) before the next turn.
  private launched: string | null = null;
  private panelTools: PanelToolset | null = null;
  private panelToolsDeclared = false;

  private turn: CodexActiveTurn | null = null;
  private idleTimer?: NodeJS.Timeout;
  private idleRetirement?: Promise<void>;

  private clearIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private scheduleIdleRetirement(): void {
    this.clearIdleTimer();
    if (!this.client || this.turn || this.config.goal || this.idleRetirement) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.deployBusy || this.pendingUiDialogs.length) {
        this.scheduleIdleRetirement();
        return;
      }
      const client = this.client;
      if (!client) return;
      this.idleRetirement = Promise.resolve()
        .then(() => client.retireProcess())
        .catch(() => {
          if (client === this.client) {
            if (this.turn) this.failTurn("Codex closed during idle retirement");
            this.closeProcess();
          }
        })
        .finally(() => {
          this.idleRetirement = undefined;
        });
    }, CodexSession.hooks?.idleTimeoutMs ?? 600_000).unref();
  }
  private panelCalls = 0;
  private readonly retiring = new Set<Promise<void>>();
  private questionInterrupt?: Promise<void>;
  private readonly questions = new QuestionDialogs(
    () => ({
      workspaceId: this.config.workspaceId ?? "",
      agentId: this.config.agentId ?? "",
      processGeneration: this.generation,
    }),
    (e, r) => this.emit(e, r),
  );

  private readonly recovery = new CodexRecovery();
  private readonly projector = new CodexStreamProjector((event) => this.emitEvent(event));
  private readonly steers = new Map<
    string,
    { turnId: string; manual: boolean; resolve(taken: boolean): void }
  >();
  private context: ContextUsage | null = null;
  private rateLimits: RateLimitSnapshot | null = null;
  // Codex repeats a warning on every turn (a model without metadata): each
  // is shown once.
  private readonly warned = new Set<string>();

  private readonly observation: CodexObservation;

  constructor(
    public config: SessionConfig,
    usageRecorder?: UsageRecorder,
  ) {
    super();
    this.observation = new CodexObservation(config, usageRecorder, (turnId) =>
      this.matchesTurn(turnId),
    );
    this.initSyncedState();
  }

  get pendingUiDialogs() {
    return this.questions.requests;
  }

  async respondToUiDialog(id: string, response: UiDialogResponse) {
    // A reply racing Stop waits for the interrupt decision. A failed interrupt
    // leaves the original request open, while an accepted one invalidates it.
    if (this.questionInterrupt) await this.questionInterrupt;
    return this.questions.respond(id, response);
  }

  get isRunning(): boolean {
    return this.turn !== null;
  }

  get runState(): RunState {
    return this.turn !== null ? "working" : "idle";
  }

  get effectiveEffort(): string | null {
    return (
      this.config.effort ?? (this.config.model ? defaultEffortForModel(this.config.model) : null)
    );
  }

  get canSteer(): boolean {
    return !this.turn?.capacityRetry;
  }

  get steerTurnId(): string | null {
    const turn = this.turn;
    return turn &&
      this.client &&
      !this.client.closed &&
      !turn.interruptRequested &&
      !turn.compacting &&
      !turn.compactionItems.size &&
      !turn.capacityRetry
      ? turn.turnId
      : null;
  }

  get interruptPending(): boolean {
    return !!this.turn?.interruptRequested;
  }

  // Effort, model and Fast are turn/start parameters: they apply from the
  // next turn without touching the process.
  setEffort(level: string): void {
    this.config.effort = level;
  }

  setFastMode(on: boolean): void {
    this.config.fast = on || undefined;
  }

  setModel(model: string, effort: string | undefined, fast: boolean): void {
    this.config.model = model;
    this.config.effort = effort;
    this.config.fast = fast || undefined;
  }

  setGoal(goal: string | null): void {
    this.config.goal = goal ?? undefined;
    this.scheduleIdleRetirement();
  }

  // Codex retains tool declarations in the thread. Refresh panel
  // instructions on start/resume, without mutating an active turn.
  setPanelTools(tools: PanelToolset | null): void {
    this.panelTools = tools;
  }

  private launchKey(): string {
    return JSON.stringify(this.config.model ? codexContextWindow(this.config.model) : null);
  }

  private env(): NodeJS.ProcessEnv {
    return applyNonInteractiveGitEnv(codexProcessEnv());
  }

  private connect(requireExistingThread = false): Promise<AppServerClient> {
    if (this.client && this.launched !== this.launchKey()) this.closeProcess();
    if (this.client && !this.client.closed && !this.connecting) {
      return Promise.resolve(this.client);
    }
    if (!this.connecting) {
      const opening = this.open(requireExistingThread);
      this.connecting = opening;
      void opening
        .finally(() => {
          if (this.connecting === opening) this.connecting = null;
        })
        .catch(() => {});
    }
    return this.connecting;
  }

  private async open(requireExistingThread: boolean): Promise<AppServerClient> {
    const key = this.launchKey();
    const env = this.env();
    const transport =
      CodexSession.hooks?.transport?.(this, env) ?? spawnAppServer({ cwd: this.config.cwd, env });
    const client: AppServerClient = new AppServerClient(transport, {
      notification: (method, params, emittedAtMs) => {
        if (client === this.client) {
          this.onNotification(method, params, emittedAtMs);
          if (!this.turn) this.scheduleIdleRetirement();
        }
      },
      // A process being shut down calls no panel tool any more.
      request: (method, params) =>
        client === this.client
          ? this.onRequest(method, params)
          : Promise.reject(new Error("This session's app-server is shutting down.")),
      close: (reason) => this.onClose(client, reason),
    });
    this.client = client;
    try {
      await client.initialize();
      const opened = await this.openThread(client, requireExistingThread);
      const { threadId } = opened;
      if (client !== this.client) throw new Error("The app-server was replaced while starting.");
      this.observation.openThread(opened, this.sessionId);
      this.sessionId = threadId;
    } catch (e) {
      if (this.client === client) this.client = null;
      client.close();
      throw e;
    }
    this.launched = key;
    return client;
  }

  private allowedPanelTools() {
    const tools = this.panelTools?.tools ?? [];
    return this.config.readOnly
      ? tools.filter((t) => t.access === "read" && t.name !== questionTool.name)
      : tools;
  }

  private threadParams(resuming = false): Record<string, unknown> {
    const model = this.config.model;
    const window = model ? codexContextWindow(model) : null;
    const readOnly = !!this.config.readOnly;
    // Codex retains tool declarations from thread/start; a pre-upgrade read-only
    // thread resumed without panelToolsDeclared cannot call newly granted tools,
    // so do not advertise them in developerInstructions.
    const advertisePanel = !readOnly || !resuming || this.panelToolsDeclared;
    const panelInstructions = advertisePanel ? this.panelTools?.instructions : undefined;
    const instructions = readOnly
      ? panelInstructions?.includes(READ_ONLY_ADVISOR_INSTRUCTIONS)
        ? panelInstructions
        : [READ_ONLY_ADVISOR_INSTRUCTIONS, panelInstructions].filter(Boolean).join("\n\n")
      : panelInstructions;
    const hasQuestion =
      !readOnly && !!this.panelTools?.tools.some((t) => t.name === questionTool.name);
    return {
      cwd: this.config.cwd,
      ...(model && { model: codexModelId(model) }),
      sandbox: readOnly ? "read-only" : "danger-full-access",
      approvalPolicy: "never",
      serviceTier: this.serviceTier(),
      // app-server 0.172.0 reloads feature defaults when a fresh process resumes the thread.
      config: {
        ...(window && { model_context_window: window }),
        "features.apps": false,
        "features.sleep_tool": false,
      },
      ...(instructions && {
        developerInstructions: hasQuestion
          ? instructions + "\n\n" + questionGuidance
          : instructions,
      }),
    };
  }

  private async openThread(
    client: AppServerClient,
    requireExistingThread: boolean,
  ): Promise<UsageThreadModel & { threadId: string }> {
    const threadId = this.sessionId;
    if (threadId) {
      try {
        const res = await client.request<OpenThreadResponse>("thread/resume", {
          threadId,
          ...this.threadParams(true),
          excludeTurns: true,
        });
        if (requireExistingThread && res?.thread?.id !== threadId)
          throw new Error("Could not verify the resumed Codex thread for recovery");
        return { threadId, model: res?.model, modelProvider: res?.modelProvider };
      } catch (e) {
        if (
          requireExistingThread ||
          !(e instanceof RpcRequestError) ||
          !THREAD_GONE.test(e.message)
        )
          throw e;
        this.notice(
          "warning",
          `The Codex thread could not be resumed (${e.message}); this is a fresh thread without the earlier conversation.`,
        );
      }
    }
    if (requireExistingThread) throw new Error("Missing Codex thread for recovery");
    const tools = this.allowedPanelTools();
    const res = await client.request<OpenThreadResponse>("thread/start", {
      ...this.threadParams(false),
      ...(tools.length && {
        dynamicTools: [this.panelNamespace(tools)],
      }),
    });
    this.panelToolsDeclared = tools.length > 0;
    return { threadId: res.thread.id, model: res.model, modelProvider: res.modelProvider };
  }

  private panelNamespace(tools: PanelToolset["tools"]): Record<string, unknown> {
    return {
      type: "namespace",
      name: PANEL_NAMESPACE,
      description: "The agent-team panel: its projects, sessions and board.",
      tools: tools.map((t) => {
        const { $schema: _, ...schema } = z.toJSONSchema(z.object(t.shape));
        return {
          type: "function",
          name: t.name,
          description: t.description,
          inputSchema: schema,
          ...(t.tier === "deferred" && { deferLoading: true }),
        };
      }),
    };
  }

  private serviceTier(): string {
    const tier = this.config.fast && this.config.model ? codexFastTier(this.config.model) : null;
    // Explicit either way: the user's config.toml may name a tier of its own.
    return tier ?? "default";
  }

  private turnParams(): Record<string, unknown> {
    const model = this.config.model;
    return {
      ...(model && { model: codexModelId(model) }),
      ...(this.config.effort && { effort: this.config.effort }),
      serviceTier: this.serviceTier(),
      // gpt-6 models default to no reasoning summary at all.
      summary: "detailed",
    };
  }

  async send(input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt | void> {
    if (this.idleRetirement) {
      const generation = this.generation;
      await this.idleRetirement;
      if (generation !== this.generation)
        return { disposition: "rejected", error: "Codex dispatch cancelled" };
    }
    if (this.turn) throw new Error("Session is busy");
    const prompt: PromptEnvelope =
      typeof input === "string" ? { text: input, inputId: "codex" } : input;
    const { text, panelContext } = prompt;
    const compact = panelContext === undefined && text.trim() === "/compact";
    const prepared = this.recovery.prepare(prompt, compact, this.sessionId);
    if (!prepared) return RECOVERY_REJECTED;
    const { recovery, previous, texts } = prepared;
    this.beginTurn(!compact && texts.length > 0, compact);
    this.observation.setTrigger(prompt.trigger ?? "user");
    // A turn stopped and replaced meanwhile: what this one's requests do
    // later is not the new turn's.
    const generation = this.generation;
    let writeClaimed = false;
    try {
      const client = await this.connect(!!previous);
      if (generation !== this.generation)
        return { disposition: "rejected", error: "Codex dispatch cancelled" };
      if (previous) {
        const safe = await this.recovery.isLastFailed(client, previous).catch(() => false);
        const active = this.currentTurn();
        if (
          !safe ||
          !this.recovery.hasProof(previous) ||
          client !== this.client ||
          client.closed ||
          this.sessionId !== previous.threadId ||
          generation !== this.generation ||
          !active ||
          active.turnId ||
          active.interruptRequested
        ) {
          this.recovery.discardProof(previous);
          if (generation === this.generation && active && !active.turnId) this.endTurn();
          return RECOVERY_REJECTED;
        }
        // Workspace persists this consumed proof before it allows the write.
        this.recovery.discardProof();
      }
      hooks?.onBeforeWrite?.({
        inputId: prompt.inputId,
        reportId: prompt.reportId,
        generation,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      writeClaimed = true;
      const threadId = this.sessionId;
      if (compact) {
        await client.request("thread/compact/start", { threadId });
      } else {
        const evidence =
          recovery && this.recovery.beginAttempt(recovery.outageId, prompt.inputId, texts[0]);
        await this.startTurn(client, texts, generation, evidence);
      }
    } catch (e) {
      if (previous) this.recovery.discardProof(previous);
      if (generation === this.generation && this.turn) {
        this.failTurn(e instanceof Error ? e.message : String(e));
      }
      if (hooks) {
        // A negative RPC response is definitive. A lost response after the
        // write claim cannot tell us whether the server took the turn.
        if (!writeClaimed || e instanceof RpcRequestError)
          return { disposition: "rejected", error: e instanceof Error ? e.message : String(e) };
        throw e;
      }
    }
  }

  private currentTurn(): CodexActiveTurn | null {
    return this.turn;
  }

  private async startTurn(
    client: AppServerClient,
    texts: string[],
    generation: number,
    evidence?: RecoveryTurnStart,
  ) {
    const res = await client.request<{ turn: CodexTurn }>("turn/start", {
      threadId: this.sessionId,
      ...evidence?.params,
      input: texts.map((text) => ({ type: "text", text, text_elements: [] })),
      ...this.turnParams(),
    });
    evidence?.acknowledge(res);
    const turn = this.turn;
    if (
      generation === this.generation &&
      turn &&
      !turn.turnId &&
      res.turn.status === "inProgress"
    ) {
      turn.turnId = res.turn.id;
      turn.releaseWaiters();
      this.syncSteerTurn();
    }
  }

  private retryAfterCapacity(error: TurnError, completedTurnId: string): boolean {
    const turn = this.turn;
    const delays = CodexSession.hooks?.capacityRetryDelaysMs ?? CAPACITY_RETRY_DELAYS_MS;
    if (
      !turn ||
      turn.compacting ||
      turn.interruptRequested ||
      turn.capacityRetries >= delays.length
    ) {
      return false;
    }
    const delay = delays[turn.capacityRetries++];
    this.emitEvent({
      kind: "retry",
      content: `${error.message} Retrying in ${Math.ceil(delay / 1000)}s (${turn.capacityRetries}/${delays.length}).`,
    });
    this.resetTurnAttempt(turn);
    // Dropped with the failed turn, like a stopped one's: the queue runs them.
    this.finishPendingSteers(completedTurnId);
    const generation = this.generation;
    turn.capacityRetry = setTimeout(() => void this.carryOn(generation), delay);
    return true;
  }

  private async carryOn(generation: number): Promise<void> {
    const turn = this.turn;
    if (!turn || generation !== this.generation) return;
    turn.capacityRetry = null;
    turn.awaitingPrompt = true;
    try {
      const client = await this.connect();
      // Not when codex carried on by itself meanwhile.
      if (generation === this.generation && this.turn === turn && !turn.turnId) {
        this.observation.setTrigger("retry");
        await this.startTurn(client, [CAPACITY_CONTINUE], generation);
      }
    } catch (e) {
      if (generation === this.generation && this.turn) {
        this.failTurn(e instanceof Error ? e.message : String(e));
      }
    }
  }

  // False is safe to requeue. A successful write stays pending for native read/end
  // evidence; on transport loss the outcome event owns the input instead.
  async steer(
    message: string,
    inputId: string,
    trigger: InputTrigger = "user",
    expectedTurnId?: string,
  ): Promise<boolean> {
    const turn = this.turn;
    if (!turn || turn.interruptRequested || turn.capacityRetry || message.trim() === "/compact")
      return false;
    const manual = expectedTurnId !== undefined;
    if (manual && this.steerTurnId !== expectedTurnId) return false;
    const generation = this.generation;
    if (!manual && !turn.turnId) await turn.waitForTurnId();
    const client = this.client;
    const turnId = this.turn?.turnId;
    if (
      generation !== this.generation ||
      !turnId ||
      !client ||
      client.closed ||
      this.turn?.interruptRequested
    )
      return false;

    if (this.steers.has(inputId)) return true;

    // Record before the request: read, end and denial can arrive in the same stdout chunk.
    this.recovery.discardAttempt();
    return new Promise<boolean>((resolve) => {
      const pending = { turnId, manual, resolve };
      this.steers.set(inputId, pending);
      this.observation.queueSteer(inputId, trigger);
      const unknown = () => {
        if (this.steers.get(inputId) === pending) {
          this.removeSteer(inputId);
          this.emit("steer_outcome_unknown", inputId);
        }
      };
      void client
        .request(
          "turn/steer",
          {
            threadId: this.sessionId,
            input: [{ type: "text", text: message, text_elements: [] }],
            expectedTurnId: turnId,
            clientUserMessageId: inputId,
          },
          (response) => {
            if (this.steers.get(inputId) !== pending) return;
            if (typeof response.error?.message === "string") this.removeSteer(inputId, false);
            else if ((response.result as { turnId?: unknown } | undefined)?.turnId === turnId)
              resolve(true);
            else unknown();
          },
        )
        .catch(unknown);
    });
  }

  // Stops the running turn; the process lives on. False when none runs.
  async interrupt(): Promise<boolean> {
    const turn = this.turn;
    if (!turn) return false;
    if (turn.capacityRetry) {
      this.endTurn(this.resultEvent(turn, true));
      return true;
    }
    turn.interruptRequested = true;
    this.syncSteerTurn();
    await this.sendInterrupt(turn);
    return true;
  }

  // Only once codex started the turn (turn/started): before, there is no
  // turn of its to stop. A failed request leaves the turn running, and a
  // second Stop tries again.
  private async sendInterrupt(turn: CodexActiveTurn): Promise<void> {
    const client = this.client;
    if (!client || !turn.started || !turn.turnId || turn.interruptSent) return;
    turn.interruptSent = true;
    const generation = this.generation;
    const tools = turn.toolAbort;
    const interrupt = client
      .request("turn/interrupt", { threadId: this.sessionId, turnId: turn.turnId })
      .then(
        () => tools.abort(),
        () => {
          if (generation === this.generation && this.turn === turn) {
            turn.interruptSent = false;
            turn.interruptRequested = false;
            this.syncSteerTurn();
          }
        },
      );
    this.questionInterrupt = interrupt;
    try {
      await interrupt;
    } finally {
      if (this.questionInterrupt === interrupt) this.questionInterrupt = undefined;
    }
  }

  private removeSteer(inputId: string, taken = true): void {
    this.steers.get(inputId)?.resolve(taken);
    this.steers.delete(inputId);
    this.observation.removeSteer(inputId);
  }

  private finishPendingSteers(completedTurnId?: string): void {
    const ids = [...this.steers]
      .filter(([, steer]) => completedTurnId === undefined || steer.turnId === completedTurnId)
      .map(([id]) => id);
    for (const id of ids) this.removeSteer(id);
    if (completedTurnId === undefined) {
      for (const id of ids) this.emit("steer_outcome_unknown", id);
    } else if (ids.length) this.emit("unread", ids);
  }

  // Ends the process. A turn it cuts off ends without a terminal event; the
  // workspace closes its message itself.
  abort(): void {
    this.advanceGeneration();
    if (this.turn) this.recovery.discardProof();
    this.closeProcess();
    if (this.turn) this.endTurn();
  }

  get deployBusy(): boolean {
    return Boolean(
      this.turn ||
      this.connecting ||
      this.client?.hasPendingRequests ||
      this.panelCalls ||
      this.idleRetirement ||
      this.retiring.size ||
      this.projector.hasActiveProcessActivity,
    );
  }

  async retireIdleProcess(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.deployBusy) throw new Error("Codex is busy");
    this.clearIdleTimer();
    try {
      await this.client?.retireProcess();
    } finally {
      this.scheduleIdleRetirement();
    }
  }

  async dispose(): Promise<void> {
    this.abort();
    await this.idleRetirement;
    await Promise.all(this.retiring);
  }

  private closeProcess(): void {
    this.clearIdleTimer();
    const client = this.client;
    this.client = null;
    this.syncSteerTurn();
    this.connecting = null;
    this.projector.clearProcessActivity();
    if (client?.exited && !client.closed) {
      const exited = client.exited;
      this.retiring.add(exited);
      void exited.then(() => this.retiring.delete(exited));
    }
    client?.close();
  }

  private onClose(client: AppServerClient, reason: string): void {
    if (client !== this.client) return;
    this.clearIdleTimer();
    if (this.turn) this.recovery.discardProof();
    this.client = null;
    this.syncSteerTurn();
    this.projector.clearProcessActivity();
    if (this.turn) this.failTurn(reason);
  }

  private resetTurnAttempt(turn: CodexActiveTurn): void {
    turn.resetAttempt();
    this.syncSteerTurn();
    this.observation.resetTurnAttempt();
  }

  private beginTurn(withPrompt: boolean, compacting = false): void {
    this.clearIdleTimer();
    this.advanceGeneration();
    this.questionInterrupt = undefined;
    this.turn = new CodexActiveTurn(withPrompt, compacting);
    this.observation.resetTurnAttempt();
    this.recovery.discardAttempt();
    this.projector.resetTurn();
    this.syncSteerTurn();
    this.syncRunState();
  }

  // turn clears before the terminal event: the workspace moves its queue
  // on that event and checks isRunning.
  private endTurn(terminal?: StreamEvent, completedTurnId?: string): void {
    const turn = this.turn;
    if (!turn) return;
    if (terminal?.kind === "error" && turn.started && !turn.compacting)
      terminal.context = turn.context;
    if (terminal?.context !== undefined) this.context = terminal.context;
    this.turn = null;
    turn.cleanup();
    this.recovery.discardAttempt();
    this.syncSteerTurn();
    this.recordTurnUsage(turn.startedAt);
    if (completedTurnId !== undefined) this.finishPendingSteers(completedTurnId);
    this.finishPendingSteers();
    if (terminal) this.emitEvent(terminal);
    this.scheduleIdleRetirement();
    this.syncRunState();
  }

  private failTurn(message: string): void {
    this.projector.closeOpenTools("(stopped)");
    // Process/RPC failures do not establish what the remote model or its tools did.
    this.endTurn({ kind: "error", content: `[Codex error] ${message}` });
  }

  private completeTurn(turnFrame: CodexTurn): void {
    const active = this.turn;
    if (!active || (active.turnId && turnFrame.id !== active.turnId)) {
      this.finishPendingSteers(turnFrame.id);
      return;
    }
    if (turnFrame.status === "failed") {
      const error = turnFrame.error ?? active.error;
      this.recovery.settleFailedTurn(
        turnFrame,
        this.client && this.sessionId,
        active.started && !active.interruptRequested,
      );
      this.projector.closeOpenTools("(stopped)");
      if (error?.codexErrorInfo === "usageLimitExceeded") {
        this.endTurn(this.refused(error), turnFrame.id);
        return;
      }
      if (
        error?.codexErrorInfo === "serverOverloaded" &&
        this.retryAfterCapacity(error, turnFrame.id)
      )
        return;
      this.endTurn(codexTerminalError(error, active.error), turnFrame.id);
      return;
    }
    const interrupted = turnFrame.status === "interrupted";
    this.projector.closeOpenTools(interrupted ? "(interrupted)" : "(no result)");
    this.endTurn(this.resultEvent(active, interrupted), turnFrame.id);
  }

  private resultEvent(turn: CodexActiveTurn, interrupted: boolean): StreamEvent {
    return {
      kind: "result",
      content: "",
      ...(!(interrupted && turn.compacting) && { context: turn.context }),
      effort: this.effectiveEffort ?? undefined,
      ...(interrupted && { interrupted: true }),
    };
  }

  // Quota has its own native reset/future account-failover path, not network backoff.
  // A turn the usage limit refused (codex/usage-limit): the limit's window
  // and reset come in the account/rateLimits/updated sent just before.
  private refused(error: TurnError): StreamEvent {
    const spent = [this.rateLimits?.primary, this.rateLimits?.secondary]
      .filter((w): w is RateLimitWindow => !!w && w.usedPercent >= 100)
      .sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
    const rateLimitType = spent ? windowType(spent) : undefined;
    const resetsAt = spent?.resetsAt ?? undefined;
    this.emit("rateLimit", { rateLimitType, resetsAt });
    const label = rateLimitType ? ` (${rateLimitType.replace(/_/g, "-")})` : "";
    const reset = resetsAt
      ? ` Resets at ${new Date(resetsAt * 1000).toLocaleString("en-US")}.`
      : "";
    return {
      kind: "error",
      content: spent ? `Usage limit reached${label}.${reset}` : `[Codex error] ${error.message}`,
    };
  }

  private onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.recovery.discardAttempt();
    this.recovery.discardProof();
    if (method !== "item/tool/call")
      return Promise.reject(new Error(`agent-team does not answer ${method}`));
    this.panelCalls++;
    this.emit("deploy_activity");
    return this.callTool(params as unknown as DynamicToolCallParams).finally(
      () => this.panelCalls--,
    );
  }

  private async callTool(call: DynamicToolCallParams): Promise<DynamicToolCallResponse> {
    const reply = (text: string, success: boolean): DynamicToolCallResponse => ({
      contentItems: [{ type: "inputText", text }],
      success,
    });
    const tool =
      call.namespace === PANEL_NAMESPACE && call.threadId === this.sessionId
        ? this.allowedPanelTools().find((t) => t.name === call.tool)
        : undefined;
    if (!tool) return reply(`${call.tool} is not available to this session.`, false);
    const args = parsePanelToolArgs(tool, call.arguments);
    if (!args.success) return reply(z.prettifyError(args.error), false);
    try {
      const turn = this.turn;
      if (!turn || turn.interruptRequested || (turn.turnId && call.turnId !== turn.turnId))
        return reply("Turn ended", false);
      return reply(
        await tool.handler(args.data, turn.toolAbort.signal, call.callId, this.questions),
        true,
      );
    } catch (e) {
      return reply(e instanceof Error ? e.message : String(e), false);
    }
  }

  private onNotification(
    method: string,
    params: Record<string, unknown>,
    emittedAtMs?: number,
  ): void {
    const threadId = params.threadId as string | undefined;
    const root = threadId === this.sessionId;
    const started = method === "item/started";
    const itemBoundary = started || method === "item/completed";
    const item = itemBoundary ? (params.item as ThreadItem | undefined) : undefined;
    const active = this.turn;
    this.recovery.observe(
      method,
      params,
      root,
      item,
      !!active?.started,
      active ? active.turnId : null,
    );
    // Lifecycle reads the current turn and prompt state before this frame can change them.
    const lifecycleSample = this.observation.observeLifecycle(
      method,
      params,
      threadId,
      root,
      item,
      !!active?.awaitingPrompt,
      !!active?.compacting,
    );
    this.projector.trackCommand(item, started);
    if (method === "turn/started" || started) this.emit("deploy_activity");
    this.observation.observeUsage(
      method,
      params,
      threadId,
      item,
      started,
      emittedAtMs,
      lifecycleSample,
    );
    if (threadId && !root) {
      if (item) this.projector.projectSubagentItem(threadId, item, started);
      return;
    }
    switch (method) {
      case "turn/started": {
        const turnFrame = params.turn as CodexTurn;
        if (!this.turn) {
          // A turn codex started itself (a goal carrying on).
          this.beginTurn(false);
          this.notice("wakeup", "Codex carried on");
        }
        const turn = this.turn!;
        turn.cancelCapacityRetry();
        if (turn.turnId !== turnFrame.id) {
          turn.context = null;
          turn.compactionItems.clear();
        }
        turn.turnId = turnFrame.id;
        turn.started = true;
        turn.releaseWaiters();
        this.syncSteerTurn();
        if (turn.interruptRequested) void this.sendInterrupt(turn);
        return;
      }
      case "turn/completed":
        return this.completeTurn(params.turn as CodexTurn);
      case "item/started":
        return this.projectItem(item as ThreadItem, true, params.turnId);
      case "item/completed":
        return this.projectItem(item as ThreadItem, false, params.turnId);
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
      case "item/fileChange/patchUpdated":
      case "item/mcpToolCall/progress":
      case "item/reasoning/textDelta":
        if (root && this.matchesTurn(params.turnId)) this.emit("stream_progress");
        return;
      case "item/agentMessage/delta":
        return this.projector.text(params.itemId as string, params.delta as string);
      case "item/reasoning/summaryTextDelta":
        return this.projector.thinkingDelta(params.itemId as string, params.delta as string);
      case "thread/tokenUsage/updated":
        return this.noteTokens(params.tokenUsage as ThreadTokenUsage, params.turnId);
      case "account/rateLimits/updated":
        return this.noteRateLimits(params.rateLimits as RateLimitSnapshot);
      case "error": {
        const error = params.error as TurnError;
        if (params.willRetry) this.emitEvent({ kind: "retry", content: error.message });
        else if (this.turn) this.turn.error = error;
        break;
      }
      case "turn/plan/updated": {
        const plan = (params.plan as Array<{ step: string; status: string }>) ?? [];
        const lines = plan.map((p) => `- [${p.status === "completed" ? "x" : " "}] ${p.step}`);
        if (lines.length) this.notice("info", `**Plan**\n${lines.join("\n")}`);
        break;
      }
      case "warning": {
        const message = params.message as string;
        if (threadId && !this.warned.has(message)) {
          this.warned.add(message);
          this.notice("warning", `Codex: ${message}`);
        }
        break;
      }
    }
  }

  private notice(level: NoticeLevel, content: string): void {
    this.emitEvent({ kind: "notice", level, content });
  }

  private projectItem(item: ThreadItem, started: boolean, turnId: unknown): void {
    if (item.type === "userMessage") {
      if (!started) return;
      const turn = this.turn;
      const direct = item.clientId && this.steers.get(item.clientId);
      const manualRead =
        direct && direct.manual && this.matchesTurn(turnId) && direct.turnId === turnId;
      if (!manualRead && turn?.awaitingPrompt) {
        if (!direct || !direct.manual || this.matchesTurn(turnId)) turn.awaitingPrompt = false;
        return;
      }
      const inputId = item.clientId
        ? direct && (!direct.manual || manualRead) && item.clientId
        : [...this.steers].find(([, steer]) => !steer.manual)?.[0];
      if (!inputId) return;
      this.removeSteer(inputId);
      // What follows answers the steered message: a reply of its own.
      this.projector.resetParagraphs();
      this.emit("steered", inputId);
      return;
    }
    if (item.type === "contextCompaction") {
      const turn = this.turn;
      if (!turn || !this.matchesTurn(turnId)) return;
      if (started) {
        turn.compactionItems.add(item.id);
        this.syncSteerTurn();
        turn.context = null;
        return;
      }
      turn.compactionItems.delete(item.id);
      this.syncSteerTurn();
      // The compacted-context update can arrive before item/completed (codex/resume).
      this.context = turn.context;
      this.emitEvent({
        kind: "compact",
        content: "Context compacted",
        context: this.context,
      });
      return;
    }
    this.projector.projectRootItem(item, started);
  }

  private matchesTurn(turnId: unknown): boolean {
    return this.turn !== null && this.turn.turnId !== null && turnId === this.turn.turnId;
  }

  private noteTokens(usage: ThreadTokenUsage, turnId: unknown): void {
    const last = usage.last;
    this.usage.input_tokens += last.inputTokens - last.cachedInputTokens;
    this.usage.output_tokens += last.outputTokens;
    this.usage.cache_read_tokens += last.cachedInputTokens;
    this.usage.cache_creation_tokens += last.cacheWriteInputTokens;
    if (!this.turn || !this.matchesTurn(turnId)) return;
    const { inputTokens, outputTokens, reasoningOutputTokens } = last;
    // Occupancy is estimated from the request input and retained output, not
    // from billing totals. A compact-only update can have no request counts.
    this.turn.context =
      isTokenCount(inputTokens) &&
      inputTokens > 0 &&
      isTokenCount(outputTokens) &&
      isTokenCount(reasoningOutputTokens) &&
      reasoningOutputTokens <= outputTokens
        ? estimatedContext(
            inputTokens + (outputTokens - reasoningOutputTokens),
            usage.modelContextWindow,
          )
        : null;
  }

  // Updates are sparse: a missing window keeps the one seen last.
  private noteRateLimits(update: RateLimitSnapshot): void {
    if (update.limitId && this.rateLimits?.limitId !== update.limitId) this.rateLimits = null;
    this.rateLimits = {
      limitId: update.limitId ?? this.rateLimits?.limitId ?? null,
      primary: update.primary ?? this.rateLimits?.primary ?? null,
      secondary: update.secondary ?? this.rateLimits?.secondary ?? null,
      planType: update.planType ?? this.rateLimits?.planType ?? null,
    };
    this.emit("quota", this.rateLimits, { ...update, limitId: this.rateLimits.limitId });
  }

  getContextUsage(): Promise<Record<string, unknown> | null> {
    return Promise.resolve(this.formatContextUsage(this.context, this.config.model));
  }

  async getUsageInfo(): Promise<Record<string, unknown> | null> {
    const limits = this.rateLimits ?? (await readCodexRateLimits(this.env()));
    if (!limits) return null;
    const rate_limits: Record<string, unknown> = {};
    for (const w of [limits.primary, limits.secondary]) {
      if (!w) continue;
      rate_limits[windowType(w)] = {
        utilization: w.usedPercent,
        resets_at: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : undefined,
      };
    }
    return { rate_limits, ...(limits.planType && { subscription_type: limits.planType }) };
  }

  getState(): SessionState {
    const proof = this.recovery.snapshot();
    return {
      sessionId: this.sessionId,
      config: { ...this.config },
      usage: { ...this.usage },
      ...(this.panelToolsDeclared && { panelToolsDeclared: true }),
      ...(proof && { codexRecoveryProof: proof }),
    };
  }

  static fromState(state: SessionState, usageRecorder?: UsageRecorder): CodexSession {
    const session = new CodexSession(state.config, usageRecorder);
    session.sessionId = state.sessionId;
    session.panelToolsDeclared = state.panelToolsDeclared === true;
    session.usage = { ...state.usage };
    session.recovery.restore(state.codexRecoveryProof, state.sessionId);
    return session;
  }
}

// The account's Codex limits without a turn: account/rateLimits/read on a
// short-lived app-server costs no quota. Null without a ChatGPT login.
export async function readCodexRateLimits(
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<RateLimitSnapshot | null> {
  if (signal?.aborted || CodexSession.hooks?.transport) return null;
  return probeCodexRateLimits(env, signal);
}

// Probe Codex CLI authentication without starting a thread or spending quota.
export async function probeCodexAuth(
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    timeoutMs?: number;
    transport?: () => Transport;
    codexBinary?: () => string;
  },
): Promise<CodexAuthState> {
  return probeCodexAccount(env, opts);
}
