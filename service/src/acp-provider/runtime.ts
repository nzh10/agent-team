import type {
  ContentBlock,
  InitializeResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
  collapseSystemMessages,
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
  type Context,
  type Message,
  type Model,
  type Usage,
  type SimpleStreamOptions,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { compileFunction, constants } from "node:vm";

import type { AntigravityAcpConnection, AntigravityConnectionOptions } from "./acp/connection";
import { abortError, AntigravityAcpError } from "./acp/errors";
import { nativeAgyPermissionPolicy } from "./acp/native-cli";
import { contextOverflow, quotaExhaustion } from "./acp/quota";
import {
  confirmsPermissionMode,
  permissionModeId,
  unsupportedPermissionMode,
} from "./acp/permission-policy";
import { AcpSessionStore, type SavedSessionRecord } from "./acp/session-store";
import { forkUsageBoundary, stepKey, type ForkOrigin, type ForkAnchor } from "./acp/fork";
import {
  sessionModels,
  sessionModes,
  type AcpModelInfo,
  type AcpNewSessionResponse,
} from "./acp/session-state";
import {
  DEFAULT_BINDING_IDLE_MS,
  DEFAULT_MAX_BINDINGS,
  PERMISSION_RESULT_KIND,
  PERMISSION_TOOL_NAME,
} from "./constants";
export { PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "./constants";
import { mapSessionUpdate } from "./acp/events";
import { prepareAgy, agyLaunch, type AgySession } from "./home";
import type { PiMcpBridge, ToolOmission, PiToolInvocation } from "./mcp/bridge";
import { resolveUtilityCwd, type PermissionMode, type ToolActivityMode } from "./config";
import { resolveAcpModelId } from "./models";
import {
  type PromptParts,
  buildPromptParts,
  currentSystemInstructions,
  MAX_PROMPT_BYTES,
  utf8Bytes,
} from "./stream/context";
import { canonicalJson } from "./stream/json";
import { PiEventWriter } from "./stream/pi-events";
import { usageFromPrompt } from "./stream/usage";
import { SliceUsage } from "./stream/slice-usage";
import { RuntimeMetrics } from "./status";

type Sdk = typeof import("./sdk");
let sdk: Promise<Sdk> | undefined;
function loadSdk(): Promise<Sdk> {
  if (sdk) return sdk;
  // @ts-expect-error The service checks CommonJS types, but esbuild emits this entry as ESM.
  const bundle = new URL("./pi-antigravity-acp-sdk.mjs", import.meta.url);
  if (existsSync(bundle)) {
    // jiti rewrites import expressions and runs extensions without a VM import callback.
    const nativeImport = compileFunction("return import(url)", ["url"], {
      importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    }) as (url: string) => Promise<Sdk>;
    sdk = nativeImport(bundle.href);
  } else {
    sdk = import("./sdk");
  }
  return sdk;
}

const PERMISSION_TIMEOUT_MS = 120_000;
const TOOL_BATCH_MS = 100;

type AntigravityModel = Model<"antigravity-acp">;
const CHECKPOINT_TOOLS_DISABLED =
  "Tools are disabled during checkpointing. Output the Markdown summary directly.";

interface CheckpointBindingOptions {
  cwd?: string;
  restoreOnly?: SavedSessionRecord;
}

interface SummaryResult {
  summary: string;
  usage: Usage;
}

interface PendingPermission {
  id: string;
  request: RequestPermissionRequest;
  resolve: (response: RequestPermissionResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingPiTool {
  invocation: PiToolInvocation;
  /** Resolve the parked tool request and release its bounded work-watchdog hold. */
  resolve: (result: CallToolResult) => void;
}

interface Binding {
  key: string;
  anchors: ForkAnchor[];
  messageId?: string | null;
  pendingAnchor?: { messageId: string; timestamp: number };
  inheritedThrough?: number;
  forkPrefix?: number;
  credentialId: string;
  cwd: string;
  connection: AntigravityAcpConnection;
  initialize: InitializeResponse;
  session: AcpNewSessionResponse;
  mode: PermissionMode;
  modeId: string;
  pendingMode?: { mode: PermissionMode; modeId: string } | undefined;
  instructionsFingerprint: string | undefined;
  needsReconstruction: boolean;
  modelId: string;
  messageCount: number;
  historyFingerprint: string;
  checkpointFingerprint: string | undefined;
  checkpointEligible: boolean;
  checkpoint?: { text?: string } | undefined;
  expectedAssistantFingerprint: string | undefined;
  pendingContextCount: number;
  pendingContextFingerprint: string;
  pendingHistoryCount: number;
  pendingHistoryFingerprint: string;
  writer: PiEventWriter | undefined;
  permission: PendingPermission | undefined;
  pendingTools: Map<string, PendingPiTool>;
  slices?: SliceUsage;
  toolBatchTimer: ReturnType<typeof setTimeout> | undefined;
  bridge: PiMcpBridge | undefined;
  mcpHttp: boolean;
  toolFingerprint: string;
  omittedTools: ToolOmission[];
  turnCompletion: Promise<"returned" | "failed"> | undefined;
  steering?: Promise<"warm" | "rebuild" | "interrupted"> | undefined;
  abortRequested: boolean;
  piSessionId: string | undefined;
  restored: boolean;
  lastUsedAt: number;
  lastUsedSeq: number;
}

export interface PermissionView {
  id: string;
  title: string;
  options: Array<{ id: string; label: string; kind: string }>;
}

export interface PermissionToolResult {
  kind: typeof PERMISSION_RESULT_KIND;
  requestId: string;
  optionId?: string;
  cancelled: boolean;
}

export interface AntigravityRuntimeOptions {
  maxBindings?: number;
  idleMs?: number;
  toolActivityMode?: ToolActivityMode;
}

export interface RuntimeSnapshot {
  bindings: number;
  permissionMode: PermissionMode;
  toolActivityMode: ToolActivityMode;
  metrics: ReturnType<RuntimeMetrics["snapshot"]>;
  processes: Array<{
    key: string;
    pid?: number;
    generation: number;
    sessionId: string;
    modelId: string;
    confirmedPermissionMode: PermissionMode;
    confirmedAcpModeId: string;
    omittedTools: ToolOmission[];
    alive: boolean;
    waitingForPermission: boolean;
    waitingForTools: number;
    agentVersion: string | undefined;
    mcpHttp: boolean;
    restored: boolean;
    ignoredStdoutNoiseLines: number;
    stderrTail?: string;
    diagnosticsPath?: string;
  }>;
}

export type AntigravityConnectionFactory = (
  options: AntigravityConnectionOptions,
) => AntigravityAcpConnection;

export class AntigravityRuntime {
  private readonly bindings = new Map<string, Promise<Binding>>();
  private readonly resolvedBindings = new Set<Binding>();
  private readonly bindingPromises = new WeakMap<Binding, Promise<Binding>>();
  private disposed = false;
  private closePromise: Promise<void> | undefined;
  private bindingEpoch = 0;
  private readonly sessionEpochs = new Map<string, number>();
  private readonly busyKeys = new Map<string, number>();
  private readonly activeConnections = new Set<AntigravityAcpConnection>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly sessionCwds = new Map<string, string>();
  private readonly forkOrigins = new Map<string, ForkOrigin>();
  private readonly sessionBuiltinTools = new Map<string, (name: string) => boolean>();
  // Pi sessions whose saved record should have been removed but the store failed; never restore them.
  private readonly discardedSessions = new Set<string>();
  private modeChanges = Promise.resolve();
  private evictionQueue: Promise<void> = Promise.resolve();
  private idleCleanupTimer: ReturnType<typeof setInterval> | undefined;
  private usageSeq = 0;

  private readonly connectionFactory?: AntigravityConnectionFactory;
  private readonly sessionStore: AcpSessionStore | undefined;
  private readonly maxBindings: number;
  private readonly idleMs: number;
  private readonly metrics = new RuntimeMetrics();
  private permissionMode: PermissionMode;
  private toolActivityMode: ToolActivityMode;

  constructor(
    connectionFactory?: AntigravityConnectionFactory,
    permissionMode: PermissionMode = "yolo",
    sessionStore?: AcpSessionStore,
    options?: AntigravityRuntimeOptions,
  ) {
    this.connectionFactory = connectionFactory;
    const defaultStore = connectionFactory === undefined;
    this.permissionMode = permissionMode;
    this.toolActivityMode = options?.toolActivityMode ?? "compact";
    this.sessionStore = sessionStore ?? (defaultStore ? new AcpSessionStore() : undefined);
    this.maxBindings = positiveInt(
      options?.maxBindings ?? process.env.PI_ANTIGRAVITY_MAX_BINDINGS,
      DEFAULT_MAX_BINDINGS,
      1,
    );
    this.idleMs = positiveInt(
      options?.idleMs ?? process.env.PI_ANTIGRAVITY_BINDING_IDLE_MS,
      DEFAULT_BINDING_IDLE_MS,
      1,
    );
  }

  stream(
    model: AntigravityModel,
    context: Context,
    options: SimpleStreamOptions = {},
  ): PiEventWriter {
    const writer = new PiEventWriter(model);
    // ACP has no mid-conversation system-message API. Replay Pi's prompt/tool
    // deltas into a checkpoint; its fingerprint invalidates stale warm sessions.
    try {
      const transcript = collapseSystemMessages(normalizeContext(context));
      const resolvedContext: Context = {
        messages: transcript.messages,
        systemPrompt: getCurrentSystemPrompt(transcript.messages),
        tools: getCurrentTools(transcript.messages),
      };
      currentSystemInstructions(resolvedContext);
      if (options.signal?.aborted) throw abortError();
      writer.start();
      void this.runQueued(model, resolvedContext, options, writer)
        .then(() => {
          if (!writer.finished) {
            writer.fail(
              new AntigravityAcpError(
                "protocol",
                "Antigravity ACP stream ended without completing the response",
              ),
              options.signal?.aborted === true,
            );
          }
        })
        .catch((error: unknown) => {
          writer.fail(error, options.signal?.aborted === true || isAbort(error));
        });
    } catch (error) {
      writer.fail(error, options.signal?.aborted === true || isAbort(error));
    }
    return writer;
  }

  async discoverModels(signal?: AbortSignal): Promise<AcpModelInfo[]> {
    this.assertActive();
    const epoch = this.bindingEpoch;
    if (signal?.aborted) throw abortError();
    this.assertEpoch(epoch);
    const cwd = resolveUtilityCwd();
    const credential = await prepareAgy(signal);
    const connection = this.createConnection(await loadSdk(), { cwd }, credential);
    try {
      await connection.initialize(signal);
      this.assertEpoch(epoch);
      const session = await connection.newSession(cwd, signal);
      this.assertEpoch(epoch);
      return sessionModels(session)?.availableModels ?? [];
    } finally {
      await connection.close();
    }
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  setPermissionMode(mode: PermissionMode): Promise<void> {
    const change = this.modeChanges.then(async () => {
      this.assertActive();
      this.permissionMode = mode;
      const acpPolicy = this.acpPermissionPolicy(mode);
      await Promise.all(
        [...this.resolvedBindings].map(async (binding) => {
          if (binding.mode === mode && this.confirmedMode(binding) === mode) return;
          // Native yolo is process-wide; an ACP mode update cannot add or remove its launch flag.
          if (
            nativeAgyPermissionPolicy(binding.mode).skipPermissions !==
            nativeAgyPermissionPolicy(mode).skipPermissions
          ) {
            await this.invalidateBinding(binding);
            return;
          }
          // Never change policy under an executing turn or leave an unsupported session alive.
          const modeId = permissionModeId(
            binding.connection.getSessionState(binding.session.sessionId),
            acpPolicy,
          );
          if (!binding.turnCompletion && !binding.checkpoint && modeId !== undefined) {
            binding.pendingMode = { mode, modeId };
            try {
              await binding.connection.setMode(binding.session.sessionId, modeId);
              if (
                this.resolvedBindings.has(binding) &&
                confirmsPermissionMode(
                  binding.connection.getSessionState(binding.session.sessionId),
                  acpPolicy,
                  modeId,
                )
              ) {
                binding.mode = mode;
                binding.modeId = modeId;
                return;
              }
            } catch {
              /* Close below; the next turn must negotiate again. */
            } finally {
              if (binding.pendingMode?.mode === mode && binding.pendingMode.modeId === modeId) {
                binding.pendingMode = undefined;
              }
            }
          }
          await this.invalidateBinding(binding);
        }),
      );
    });
    this.modeChanges = change.catch(() => undefined);
    return change;
  }

  setToolActivityMode(mode: ToolActivityMode): void {
    this.toolActivityMode = mode;
  }

  getPermission(requestId: string): PermissionView | undefined {
    for (const binding of this.resolvedBindings) {
      if (binding.permission?.id === requestId) return permissionView(binding.permission);
    }
    return undefined;
  }

  async snapshot(includeStderr = false): Promise<RuntimeSnapshot> {
    const entries = [...this.bindings.entries()];
    const processes = await Promise.all(
      entries.map(async ([key, pending]) => {
        const binding = await pending;
        const pid = binding.connection.process.pid;
        return {
          key,
          ...(pid === undefined ? {} : { pid }),
          generation: binding.connection.process.generation,
          sessionId: binding.session.sessionId,
          modelId: binding.modelId,
          confirmedPermissionMode: binding.mode,
          confirmedAcpModeId: binding.modeId,
          omittedTools: binding.omittedTools,
          alive: binding.connection.process.alive,
          waitingForPermission: binding.permission !== undefined,
          waitingForTools: binding.pendingTools.size,
          agentVersion: binding.initialize.agentInfo?.version,
          mcpHttp: binding.mcpHttp,
          restored: binding.restored,
          ignoredStdoutNoiseLines: binding.connection.process.ignoredStdoutNoiseLines,
          ...(includeStderr ? { stderrTail: binding.connection.process.stderrTail } : {}),
          ...(binding.connection.diagnosticsPath
            ? { diagnosticsPath: binding.connection.diagnosticsPath }
            : {}),
        };
      }),
    );
    return {
      bindings: processes.length,
      permissionMode: this.permissionMode,
      toolActivityMode: this.toolActivityMode,
      metrics: this.metrics.snapshot(),
      processes,
    };
  }

  close(): Promise<void> {
    this.disposed = true;
    return (this.closePromise ??= this.closeBindings());
  }

  /** Sets the working directory for a Pi session's future ACP session; unset sessions use process.cwd(). */
  setSessionCwd(piSessionId: string, cwd: string, origin?: ForkOrigin): void {
    this.sessionCwds.set(piSessionId, cwd);
    if (origin) this.forkOrigins.set(piSessionId, origin);
    else this.forkOrigins.delete(piSessionId);
  }

  // Pi supplies the durable entry id only at turn_end, after message_end.
  settleForkAnchor(piSessionId: string, entryId: string, message: Message): void {
    const binding = [...this.resolvedBindings].find((item) => item.piSessionId === piSessionId);
    if (!binding?.pendingAnchor || message.role !== "assistant" || message.stopReason !== "stop")
      return;
    const pending = binding.pendingAnchor;
    delete binding.pendingAnchor;
    const prefix = binding.checkpointFingerprint;
    const assistant = messageFingerprint(message);
    if (
      !prefix ||
      message.timestamp !== pending.timestamp ||
      assistant !== binding.expectedAssistantFingerprint
    )
      return;
    // Bound the shared registry (256 records, 2 MiB reader budget).
    binding.anchors = [
      ...binding.anchors.slice(-15),
      { entryId, messageId: pending.messageId, prefix, assistant },
    ];
    this.persistBinding(binding);
  }

  /** Tells which tool names Pi's own implementations back in a session; the bridge asks on each call. */
  setSessionBuiltinTools(piSessionId: string, isBuiltin: (name: string) => boolean): void {
    this.sessionBuiltinTools.set(piSessionId, isBuiltin);
  }

  /** Closes one Pi session's binding but keeps its saved record so a later turn can resume it. */
  async closeSession(piSessionId: string): Promise<void> {
    const key = `sid:${piSessionId}`;
    this.bumpSessionEpoch(key);
    this.sessionCwds.delete(piSessionId);
    this.forkOrigins.delete(piSessionId);
    this.sessionBuiltinTools.delete(piSessionId);
    this.queues.delete(key);
    const binding = await this.bindings.get(key)?.catch(() => undefined);
    if (!binding) return;
    const completion = binding.turnCompletion;
    if (completion) {
      abortTurn(binding);
      void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        completion,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1_500);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    await this.dropBinding(key, binding, false);
  }

  /** Returns the current ACP binding ID, including a saved binding if the process is closed. */
  getActiveAcpSessionId(piSessionId: string): string | undefined {
    const pending = this.bindings.get(`sid:${piSessionId}`);
    if (pending) {
      for (const binding of this.resolvedBindings) {
        if (
          this.bindingPromises.get(binding) === pending &&
          !isConnectionDead(binding.connection)
        ) {
          return binding.session.sessionId;
        }
      }
    }
    if (!this.discardedSessions.has(piSessionId))
      return this.sessionStore?.getAcpSessionId(piSessionId);
  }

  /** A Pi compaction is a new replay boundary even when another hook supplied it. */
  async invalidateSession(piSessionId: string): Promise<void> {
    const key = `sid:${piSessionId}`;
    this.bumpSessionEpoch(key);
    const pending = this.bindings.get(key);
    this.bindings.delete(key);
    try {
      const saved = this.sessionStore?.get(piSessionId);
      if (saved) this.sessionStore?.remove(piSessionId, saved.acpSessionId);
    } catch {
      this.discardedSessions.add(piSessionId);
    }
    const binding = await pending?.catch(() => undefined);
    if (binding) await this.invalidateBinding(binding);
  }

  async summarizeWarmSession(
    model: AntigravityModel,
    piSessionId: string,
    branch: Message[],
    discardedCount: number,
    prompt: string,
    credential: AgySession,
    signal: AbortSignal,
  ): Promise<SummaryResult | undefined> {
    const key = `sid:${piSessionId}`;
    const epoch = this.bindingEpoch;
    const sessionEpoch = this.sessionEpoch(key);
    const history = nonSystemMessages(branch);
    const { credentialId } = credential;
    const existing = this.bindings.get(key);
    this.retainBusyKey(key);
    try {
      await this.modeChanges;
      signal.throwIfAborted();
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      let binding = await existing?.catch(() => undefined);
      if (!binding || isConnectionDead(binding.connection)) {
        const saved = !this.discardedSessions.has(piSessionId)
          ? this.sessionStore?.get(piSessionId)
          : undefined;
        if (
          !saved ||
          saved.credentialId !== credentialId ||
          !matchesCompletedHistory(saved, history)
        )
          return;
        binding = await this.getBinding(
          key,
          model,
          saved.acpModelId,
          credential,
          undefined,
          [],
          signal,
          { restoreOnly: saved },
        );
      }
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      if (
        this.bindings.get(key) !== this.bindingPromises.get(binding) ||
        binding.checkpoint ||
        binding.credentialId !== credentialId ||
        binding.needsReconstruction ||
        !binding.checkpointEligible ||
        binding.mode !== this.permissionMode ||
        this.confirmedMode(binding) !== this.permissionMode
      )
        return;
      const completion = binding.turnCompletion;
      if (completion) {
        // Pi may have appended results that the parked ACP prompt hasn't received.
        // Only reuse it when the entire discarded span precedes that assistant slice.
        const count = binding.pendingHistoryCount;
        const assistant = history[count];
        if (
          binding.steering ||
          !(binding.permission || binding.pendingTools.size) ||
          !binding.writer?.finished ||
          discardedCount > count ||
          assistant?.role !== "assistant" ||
          messageFingerprint(assistant) !== messageFingerprint(binding.writer.message) ||
          messagesFingerprint(history.slice(0, count)) !== binding.pendingHistoryFingerprint
        )
          return;
        const calls = new Set(
          assistant.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])),
        );
        const tail = history.slice(count + 1);
        if (
          tail.some((message) => message.role !== "toolResult" || !calls.delete(message.toolCallId))
        )
          return;
      } else if (!matchesCompletedHistory(binding, history)) return;
      binding.checkpoint = {};
      try {
        if (completion && (await this.cancelForSteering(binding, completion, true)) !== "warm")
          return;
        signal.throwIfAborted();
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        const lowModelId = resolveAcpModelId(model, "low");
        const hasLow = model.thinkingLevelMap?.low === lowModelId;
        if (lowModelId !== binding.modelId && hasLow) {
          // A failed split selection can leave the model partially changed. Let
          // the caller retry once on a fresh session rather than trust that state.
          await binding.connection.setModel(binding.session.sessionId, lowModelId, signal);
        } else if (
          !hasLow &&
          binding.modelId !== model.id &&
          !Object.values(model.thinkingLevelMap ?? {}).includes(binding.modelId)
        ) {
          return; // The retained model is from a different family and there is no low variant.
        }
        return await this.runCheckpoint(binding, model, prompt, signal);
      } finally {
        await this.dropBinding(key, binding, true);
      }
    } finally {
      this.releaseBusyKey(key);
    }
  }

  /** Exactly one prompt in an isolated, non-persisted session, with no Pi tool bridge. */
  async summarizeFreshSession(
    model: AntigravityModel,
    cwd: string,
    prompt: string,
    credential: AgySession,
    signal: AbortSignal,
  ): Promise<SummaryResult> {
    signal.throwIfAborted();
    await this.modeChanges;
    signal.throwIfAborted();
    const key = `ephemeral:${crypto.randomUUID()}`;
    this.retainBusyKey(key);
    try {
      const binding = await this.getBinding(
        key,
        model,
        resolveAcpModelId(model, "low"),
        credential,
        undefined,
        [],
        signal,
        { cwd },
      );
      binding.checkpoint = {};
      try {
        return await this.runCheckpoint(binding, model, prompt, signal);
      } finally {
        await this.dropBinding(key, binding);
      }
    } finally {
      this.releaseBusyKey(key);
    }
  }

  private async runCheckpoint(
    binding: Binding,
    model: AntigravityModel,
    prompt: string,
    signal: AbortSignal,
  ): Promise<SummaryResult> {
    if (!binding.checkpoint || utf8Bytes(prompt) > MAX_PROMPT_BYTES)
      throw new AntigravityAcpError("invalid_input", "Checkpoint exceeds the ACP prompt budget");
    if (
      this.confirmedMode(binding) !== this.permissionMode ||
      isConnectionDead(binding.connection)
    ) {
      throw new AntigravityAcpError(
        "process_exit",
        "Antigravity session closed or changed mode before checkpointing",
      );
    }
    binding.checkpoint.text = "";
    const response = await binding.connection.prompt(
      { sessionId: binding.session.sessionId, prompt: [{ type: "text", text: prompt }] },
      signal,
    );
    signal.throwIfAborted();
    const usage = usageFromPrompt(response, model);
    this.metrics.record(response, usage);
    const summary = binding.checkpoint.text.trim();
    if (response.stopReason !== "end_turn")
      throw new Error(`incomplete summary (${response.stopReason})`);
    if (!summary) throw new Error("summary is empty");
    if (!usage.totalTokens && (quotaExhaustion(summary) || contextOverflow(summary)))
      throw new Error("Antigravity refused the checkpoint request");
    return { summary, usage };
  }

  private async closeBindings(): Promise<void> {
    this.bindingEpoch += 1;
    const pending = [...this.bindings.values()];
    this.bindings.clear();
    for (const binding of this.resolvedBindings) {
      cancelPermission(binding);
      cancelPiTools(binding, "Provider shut down before Pi returned the tool result");
    }
    this.resolvedBindings.clear();
    this.syncIdleCleanupTimer(true);
    // Includes authentication/discovery and sessions still initializing, not just warm bindings.
    await Promise.allSettled([...this.activeConnections].map((connection) => connection.close()));
    await Promise.allSettled(
      pending.map(async (binding) => {
        const value = await binding;
        await Promise.allSettled([
          value.connection.close(),
          value.bridge?.close() ?? Promise.resolve(),
        ]);
      }),
    );
  }

  private async runQueued(
    model: AntigravityModel,
    context: Context,
    options: SimpleStreamOptions,
    writer: PiEventWriter,
  ): Promise<void> {
    this.assertActive();
    const epoch = this.bindingEpoch;
    // One-off requests (e.g. compaction summaries) never keep or save a session.
    const persistent = Boolean(options.sessionId) && options.cacheRetention !== "none";
    const key = persistent
      ? `sid:${options.sessionId}`
      : (this.findContinuationKey(context) ?? `ephemeral:${crypto.randomUUID()}`);
    const sessionEpoch = this.sessionEpoch(key);
    this.retainBusyKey(key);
    try {
      await this.modeChanges;
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      const tools = context.tools ?? [];
      const acpModelId = resolveAcpModelId(model, options.reasoning);
      const credential = await prepareAgy(options.signal);
      let binding = await this.getBinding(
        key,
        model,
        acpModelId,
        credential,
        writer,
        tools,
        options.signal,
        undefined,
        context,
      );
      const { piToolFingerprint } = await loadSdk();
      await this.modeChanges;
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      // Check before continuation early returns as well as before fresh prompts.
      if (
        binding.mode !== this.permissionMode ||
        this.confirmedMode(binding) !== this.permissionMode ||
        binding.toolFingerprint !== piToolFingerprint(tools)
      ) {
        await this.invalidateBinding(binding);
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        binding = await this.getBinding(
          key,
          model,
          acpModelId,
          credential,
          writer,
          tools,
          options.signal,
        );
      } else if (isConnectionDead(binding.connection)) {
        await this.dropBinding(key, binding, false);
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        binding = await this.getBinding(
          key,
          model,
          acpModelId,
          credential,
          writer,
          tools,
          options.signal,
        );
      }

      // Permission and Pi tool results resume the still-running ACP prompt rather than
      // starting a second Antigravity turn. One inference can raise a pi-bridge call and a
      // permission request together; Pi answers both in one continuation, so resolve both.
      if (binding.checkpoint)
        throw new AntigravityAcpError("protocol", "Antigravity is checkpointing this session");
      if (!binding.turnCompletion) {
        if (binding.permission) cancelPermission(binding);
        if (binding.pendingTools.size > 0)
          cancelPiTools(binding, "Antigravity turn ended before Pi returned the tool result");
      }
      let replayFrom: number | undefined;
      const completion = binding.turnCompletion;
      const parked =
        completion !== undefined &&
        (binding.permission !== undefined || binding.pendingTools.size > 0);
      const parkedStart = parked ? parkedContextStart(binding, context.messages) : undefined;
      const hasUserAfterParked =
        parkedStart !== undefined &&
        context.messages.slice(parkedStart.index).some((message) => message.role === "user");
      if (
        parked &&
        (binding.steering ||
          !parkedStart ||
          parkedStart.conversationRewritten ||
          hasUserAfterParked)
      ) {
        replayFrom = hasUserAfterParked ? parkedStart.index : undefined;
        const compatible =
          parkedStart?.matchesPrefix === true &&
          !binding.needsReconstruction &&
          binding.instructionsFingerprint === instructionFingerprint(context);
        binding.checkpointEligible = false; // The cancelled prompt may contain a reply not present in Pi.
        const outcome = await this.cancelForSteering(binding, completion, compatible);
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        if (options.signal?.aborted) throw abortError();
        if (outcome === "interrupted") {
          writer.thinking(
            "Antigravity did not finish cancelling the previous prompt cleanly; rebuilding the session from Pi history.",
          );
        }
      } else if (parked) {
        const permission = binding.permission;
        const permissionResult = permission
          ? findPermissionResult(context, permission.id)
          : undefined;
        const results = [...binding.pendingTools.values()].map((pending) => ({
          pending,
          message: findToolResult(context, pending.invocation.id, pending.invocation.name),
        }));
        if (
          (permission && !permissionResult) ||
          results.some((result) => result.message === undefined)
        ) {
          cancelPermission(binding);
          cancelPiTools(binding, "Pi continued without returning every requested tool result");
          await this.dropBinding(key, binding);
          this.assertSessionEpoch(key, epoch, sessionEpoch);
          binding = await this.getBinding(
            key,
            model,
            acpModelId,
            credential,
            writer,
            tools,
            options.signal,
          );
        } else {
          binding.writer = writer;
          // A tool-use slice is a different Pi entry, never the final anchor.
          delete binding.messageId;
          this.touchBinding(binding);
          this.noteContinuationInstructions(binding, context);
          binding.pendingContextCount = context.messages.length;
          binding.pendingContextFingerprint = messagesFingerprint(context.messages);
          const continuationHistory = nonSystemMessages(context.messages);
          binding.pendingHistoryCount = continuationHistory.length;
          binding.pendingHistoryFingerprint = messagesFingerprint(continuationHistory);
          this.commitProgress(binding);
          for (const { pending, message } of results) {
            binding.pendingTools.delete(pending.invocation.id);
            pending.resolve(toMcpToolResult(message as ToolResultMessage));
          }
          if (permission && permissionResult) {
            binding.permission = undefined;
            clearTimeout(permission.timer);
            if (
              !permissionResult.cancelled &&
              permissionResult.optionId &&
              permission.request.options.some(
                (option) => option.optionId === permissionResult.optionId,
              )
            ) {
              permission.resolve({
                outcome: { outcome: "selected", optionId: permissionResult.optionId },
              });
            } else {
              permission.resolve({ outcome: { outcome: "cancelled" } });
            }
          }
          await this.awaitContinuation(binding, options.signal);
          if (!writer.finished) {
            writer.fail(
              new AntigravityAcpError(
                "protocol",
                permission
                  ? "Antigravity ACP permission continuation ended without completing the response"
                  : "Antigravity ACP tool continuation ended without completing the response",
              ),
              options.signal?.aborted === true,
            );
          }
          return;
        }
      }

      const previous = this.queues.get(key) ?? Promise.resolve();
      let release!: () => void;
      const queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.queues.set(key, queue);
      await previous;

      let completeTurn: ((outcome: "returned" | "failed") => void) | undefined;
      let promptReturned = false;
      let onTurnAbort: (() => void) | undefined;
      try {
        await this.modeChanges;
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        // A queued caller may hold an obsolete binding after shutdown/mode changes.
        binding = await this.getBinding(
          key,
          model,
          acpModelId,
          credential,
          writer,
          tools,
          options.signal,
        );
        if (binding.checkpoint)
          throw new AntigravityAcpError("protocol", "Antigravity is checkpointing this session");
        if (
          binding.needsReconstruction ||
          binding.mode !== this.permissionMode ||
          this.confirmedMode(binding) !== this.permissionMode ||
          binding.toolFingerprint !== piToolFingerprint(tools) ||
          context.messages.length < binding.messageCount ||
          messagesFingerprint(context.messages.slice(0, binding.messageCount)) !==
            binding.historyFingerprint
        ) {
          await this.dropBinding(key, binding, true);
          this.assertSessionEpoch(key, epoch, sessionEpoch);
          binding = await this.getBinding(
            key,
            model,
            acpModelId,
            credential,
            writer,
            tools,
            options.signal,
          );
        }
        binding.writer = writer;
        if (binding.modelId !== acpModelId) {
          try {
            await binding.connection.setModel(
              binding.session.sessionId,
              acpModelId,
              options.signal,
            );
            binding.modelId = acpModelId;
            binding.anchors = [];
          } catch (error) {
            // A split selection can change the base before effort fails. Neither
            // the warm cache nor its saved session is trustworthy after failure.
            await this.invalidateBinding(binding);
            throw error;
          }
        }

        const fresh = binding.messageCount === 0;
        let unseenStart = binding.messageCount;
        const expected = context.messages[unseenStart];
        if (
          !fresh &&
          expected?.role === "assistant" &&
          binding.expectedAssistantFingerprint === messageFingerprint(expected)
        ) {
          unseenStart += 1;
        } else if (binding.expectedAssistantFingerprint) {
          // Normal turns can replay edited assistant output. The old reply is
          // still present in ACP, so don't summarize that divergent history.
          binding.checkpointEligible = false;
        }
        const parts = adaptPromptToCapabilities(
          buildPromptParts(context, fresh, unseenStart, replayFrom, binding.forkPrefix),
          binding.initialize,
        );
        await this.modeChanges;
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        if (
          binding.mode !== this.permissionMode ||
          this.confirmedMode(binding) !== this.permissionMode
        ) {
          await this.invalidateBinding(binding);
          throw new AntigravityAcpError(
            "protocol",
            "Permission mode changed before prompting; retry the turn",
          );
        }
        if (isConnectionDead(binding.connection)) {
          await this.dropBinding(key, binding, false);
          throw new AntigravityAcpError(
            "process_exit",
            "Antigravity ACP connection closed before prompting",
          );
        }
        binding.instructionsFingerprint = instructionFingerprint(context);
        binding.needsReconstruction = false;
        binding.pendingContextCount = context.messages.length;
        binding.pendingContextFingerprint = messagesFingerprint(context.messages);
        const promptHistory = nonSystemMessages(context.messages);
        binding.pendingHistoryCount = promptHistory.length;
        binding.pendingHistoryFingerprint = messagesFingerprint(promptHistory);
        binding.checkpointEligible &&= !parts.historyTruncated;
        delete binding.messageId;
        delete binding.pendingAnchor;
        binding.slices = new SliceUsage(credential.home, binding.session.sessionId, model);
        binding.turnCompletion = new Promise<"returned" | "failed">((resolve) => {
          completeTurn = resolve;
        });
        this.touchBinding(binding);
        if (options.signal) {
          const promptBinding = binding;
          onTurnAbort = () => {
            if (!promptBinding.steering) abortTurn(promptBinding);
          };
          options.signal.addEventListener("abort", onTurnAbort, { once: true });
          if (options.signal.aborted) onTurnAbort();
        }
        const response = await binding.connection.prompt(
          { sessionId: binding.session.sessionId, prompt: parts.prompt },
          options.signal,
        );
        promptReturned = true;
        if (binding.steering) return;
        if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
        const activeWriter = binding.writer ?? writer;
        if (binding.abortRequested) throw abortError();
        const usage = usageFromPrompt(response, model);
        this.metrics.record(response, usage);
        // agy reports exhaustion and overflow as ordinary replies; fail them before the turn is persisted.
        const reply = activeWriter.message.content
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("");
        // Only a reply with no inference usage, or a refusal, can be the server's notice rather than a model answer.
        const rejected = usage.totalTokens === 0 || response.stopReason === "refusal";
        const quota = rejected ? quotaExhaustion(reply) : undefined;
        if (quota) {
          throw new AntigravityAcpError(
            "quota",
            `Antigravity quota exceeded for ${binding.modelId}.${quota.resetAt ? ` Resets at ${quota.resetAt}.` : ""}`,
            {
              details: {
                reason: "account_exhausted",
                model: binding.modelId,
                ...(quota.resetAt ? { resetAt: quota.resetAt } : {}),
              },
            },
          );
        }
        const overflow = rejected ? contextOverflow(reply) : undefined;
        if (overflow) throw new AntigravityAcpError("overflow", overflow);
        activeWriter.message.usage = binding.slices.terminal(usage);
        activeWriter.message.rawStopReason = response.stopReason;
        binding.messageCount = binding.pendingContextCount || parts.messageCount;
        binding.historyFingerprint = binding.pendingContextFingerprint;
        binding.checkpointFingerprint =
          binding.checkpointEligible && response.stopReason === "end_turn"
            ? binding.pendingHistoryFingerprint
            : undefined;
        binding.expectedAssistantFingerprint = messageFingerprint(activeWriter.message);
        if (binding.checkpointFingerprint && binding.messageId)
          binding.pendingAnchor = {
            messageId: binding.messageId,
            timestamp: activeWriter.message.timestamp,
          };
        this.persistBinding(binding);
        if (response.stopReason !== "cancelled") delete binding.forkPrefix;
        switch (response.stopReason) {
          case "cancelled":
            throw abortError();
          case "max_tokens":
          case "max_turn_requests":
            activeWriter.done("length");
            break;
          default:
            activeWriter.done("stop");
        }
      } catch (error) {
        if (binding.steering) return; // The steering caller owns cancellation and recovery.
        binding.checkpointEligible = false;
        if (binding.checkpointFingerprint) {
          binding.checkpointFingerprint = undefined;
          try {
            this.persistBinding(binding);
          } catch {
            /* preserve the original turn error */
          }
        }
        if (
          (binding.permission || binding.pendingTools.size > 0) &&
          (binding.writer ?? writer).finished
        ) {
          this.commitProgress(binding, (binding.writer ?? writer).message);
        }
        if (isAbort(error) || binding.abortRequested) abortTurn(binding);
        // A failed first child prompt may have partially applied instructions.
        // Never replay Pi history into a fork already holding that same history.
        const discard =
          binding.forkPrefix !== undefined ||
          (error instanceof AntigravityAcpError &&
            (error.code === "quota" || error.code === "overflow"));
        // Evict closing connections before failing the stream can wake a retry.
        if (!discard && isConnectionDead(binding.connection)) await this.dropBinding(key, binding);
        binding.writer?.fail(error, isAbort(error));
        // agy keeps a refused prompt in its session while Pi does not count it as seen, so a retry on that
        // session would append the unseen tail again; rebuild the next turn from Pi history instead.
        // Closing first would fail the stream with a generic error. A retry waits for this turn's queue.
        if (discard) await this.dropBinding(key, binding, true);
        throw error;
      } finally {
        if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
        // ACP can time out before Pi's tool finishes; replay late results in a new prompt, not a dead continuation.
        cancelPermission(binding);
        cancelPiTools(binding, "Antigravity prompt ended before Pi returned the tool result");
        binding.turnCompletion = undefined;
        binding.abortRequested = false;
        binding.writer = undefined;
        this.touchBinding(binding);
        const steering = binding.steering;
        completeTurn?.(promptReturned ? "returned" : "failed");
        // Finalize the old cursor or discard the session before dequeuing another prompt.
        if (steering) await steering.catch(() => undefined);
        release();
        if (this.queues.get(key) === queue) this.queues.delete(key);
        if (!persistent && !steering) await this.dropBinding(key, binding);
        else if (this.bindings.size > this.maxBindings) void this.evictForCapacity();
      }
    } finally {
      this.releaseBusyKey(key);
    }
  }

  private cancelForSteering(
    binding: Binding,
    completion: NonNullable<Binding["turnCompletion"]>,
    compatible: boolean,
  ): NonNullable<Binding["steering"]> {
    return (binding.steering ??= (async () => {
      // Keep the tool/permission replies parked until the prompt settles. Even returning
      // a synthetic tool error sooner could let the old prompt run without the steer.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled: "returned" | "failed";
      try {
        settled = await Promise.race([
          binding.connection.cancel(binding.session.sessionId).then(
            () => completion,
            () => "failed" as const,
          ),
          new Promise<"failed">((resolve) => {
            timer = setTimeout(() => resolve("failed"), 1_500);
            timer.unref();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (settled === "failed" || isConnectionDead(binding.connection)) {
        // Close first so unresponsive agents cannot act on any parked replies.
        await binding.connection.close();
        await completion;
        await this.dropBinding(binding.key, binding, true);
        return "interrupted";
      }
      if (!compatible) {
        await this.dropBinding(binding.key, binding, true);
        return "rebuild";
      }
      // Count only the input acknowledged by the old prompt. The Pi tool boundary
      // (including tool call IDs), real results and steer are still unseen.
      this.commitProgress(binding);
      return "warm";
    })().finally(() => {
      binding.steering = undefined;
    }));
  }

  private async awaitContinuation(binding: Binding, signal?: AbortSignal): Promise<void> {
    const completion = binding.turnCompletion;
    if (!completion)
      throw new AntigravityAcpError(
        "protocol",
        "Antigravity prompt ended before Pi could continue",
      );
    if (!signal) {
      await completion;
      return;
    }
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      if (binding.turnCompletion !== completion || binding.abortRequested) return;
      abortTurn(binding);
      void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
      killTimer = setTimeout(() => {
        if (binding.turnCompletion === completion) void binding.connection.close();
      }, 1_500);
      killTimer.unref?.();
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      await completion;
    } finally {
      signal.removeEventListener("abort", abort);
      if (killTimer) clearTimeout(killTimer);
    }
  }

  private findContinuationKey(context: Context): string | undefined {
    for (const binding of this.resolvedBindings) {
      if (!binding.turnCompletion) continue;
      if (binding.permission && findPermissionResult(context, binding.permission.id))
        return binding.key;
      if (
        binding.pendingTools.size > 0 &&
        [...binding.pendingTools.values()].every((pending) =>
          findToolResult(context, pending.invocation.id, pending.invocation.name),
        )
      ) {
        return binding.key;
      }
    }
    return undefined;
  }

  private async getBinding(
    key: string,
    model: AntigravityModel,
    acpModelId: string,
    credential: AgySession,
    writer: PiEventWriter | undefined,
    tools: Context["tools"],
    signal?: AbortSignal,
    checkpoint?: CheckpointBindingOptions,
    context?: Context,
  ): Promise<Binding> {
    const { credentialId } = credential;
    for (;;) {
      this.assertActive();
      const existing = this.bindings.get(key);
      if (!existing) break;
      const resolved = await existing;
      if (resolved.credentialId !== credentialId) {
        await this.invalidateBinding(resolved);
        continue;
      }
      if (!isConnectionDead(resolved.connection)) {
        this.touchBinding(resolved);
        return resolved;
      }
      await this.dropBinding(key, resolved, false);
    }
    const epoch = this.bindingEpoch;
    const sessionEpoch = this.sessionEpoch(key);
    const created: Promise<Binding> = (async () => {
      await this.evictForCapacity();
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      return this.createBinding(
        key,
        model,
        acpModelId,
        credential,
        writer,
        tools ?? [],
        () => created,
        signal,
        checkpoint,
        context,
      );
    })().catch((error) => {
      if (this.bindings.get(key) === created) this.bindings.delete(key);
      throw error;
    });
    this.bindings.set(key, created);
    return created;
  }

  private async createBinding(
    key: string,
    model: AntigravityModel,
    acpModelId: string,
    credential: AgySession,
    writer: PiEventWriter | undefined,
    tools: NonNullable<Context["tools"]>,
    getEntryPromise: () => Promise<Binding>,
    signal?: AbortSignal,
    checkpoint?: CheckpointBindingOptions,
    context?: Context,
  ): Promise<Binding> {
    const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
    const cwd =
      checkpoint?.cwd ??
      (piSessionId ? this.sessionCwds.get(piSessionId) : undefined) ??
      process.cwd();
    let binding: Binding | undefined;
    let bridge: PiMcpBridge | undefined;
    const epoch = this.bindingEpoch;
    const sessionEpoch = this.sessionEpoch(key);
    const { credentialId } = credential;
    const mode = this.permissionMode;
    let connection: AntigravityAcpConnection | undefined;
    let attemptingFork = false;
    try {
      const sdk = await loadSdk();
      const { PiMcpBridge, planToolProjection, piToolFingerprint } = sdk;
      const omittedTools = planToolProjection(tools);
      if (tools.length > 0) {
        bridge = new PiMcpBridge({
          tools,
          onCall: (invocation) => this.requestPiTool(binding, invocation),
          isBuiltinTool: (name) =>
            piSessionId !== undefined && this.sessionBuiltinTools.get(piSessionId)?.(name) === true,
        });
      }
      const bridgeEnv = await bridge?.start();
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      connection = this.createConnection(
        sdk,
        {
          cwd,
          ...(checkpoint && { checkpoint: true }),
          handlers: {
            onUpdate: (notification) => this.consumeUpdate(binding, notification),
            onPermission: (request) => this.requestPermission(binding, request),
          },
        },
        credential,
        mode,
        bridgeEnv,
      );
      const initialize = await connection.initialize(signal);
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      const saved =
        piSessionId && !this.discardedSessions.has(piSessionId)
          ? this.sessionStore?.get(piSessionId)
          : undefined;
      let session: AcpNewSessionResponse | undefined;
      let restored = false;
      if (
        saved?.cwd === cwd &&
        saved.credentialId === credentialId &&
        // A crash before the first child prompt leaves no advisor instructions in ACP.
        !(saved.inheritedThrough !== undefined && saved.messageCount === 0) &&
        (!checkpoint?.restoreOnly || saved.acpSessionId === checkpoint.restoreOnly.acpSessionId)
      ) {
        if (initialize.agentCapabilities?.sessionCapabilities?.resume) {
          try {
            const resumed = await connection.resumeSession(saved.acpSessionId, cwd, signal);
            session = { sessionId: saved.acpSessionId, ...resumed };
            restored = true;
          } catch {
            // Some Antigravity builds advertise the draft method before implementing it.
          }
        }
        if (!session && initialize.agentCapabilities?.loadSession === true) {
          try {
            const loaded = await connection.loadSession(saved.acpSessionId, cwd, signal);
            session = { sessionId: saved.acpSessionId, ...loaded };
            restored = true;
          } catch {
            this.sessionStore?.remove(saved.piSessionId);
          }
        }
      }
      if (!session && checkpoint?.restoreOnly)
        throw new AntigravityAcpError(
          "protocol",
          "Saved Antigravity session cannot be restored for checkpointing",
        );
      let inheritedThrough = restored ? saved?.inheritedThrough : undefined;
      let forkPrefix: number | undefined;
      const origin = piSessionId && context && this.forkOrigins.get(piSessionId);
      if (piSessionId && context) this.forkOrigins.delete(piSessionId);
      if (
        origin &&
        !saved &&
        context &&
        process.env.YAAT_READ_ONLY === "1" &&
        initialize.agentCapabilities?.sessionCapabilities?.fork
      ) {
        const parent = this.sessionStore?.forkParent(origin.sourceId);
        const anchor =
          parent &&
          parent.cwd === cwd &&
          parent.credentialId === credentialId &&
          parent.acpModelId === acpModelId
            ? exactAnchor(parent, origin, context.messages, model.id)
            : undefined;
        if (parent && anchor) {
          attemptingFork = true;
          session = await connection.forkSession(
            parent.acpSessionId,
            anchor.messageId,
            cwd,
            signal,
          );
          if (sessionModels(session)?.currentModelId !== acpModelId)
            throw Error("Incompatible ACP fork model");
          inheritedThrough = forkUsageBoundary(session.sessionId, anchor.messageId);
          forkPrefix = anchor.end;
        }
      }
      session ??= await connection.newSession(cwd, signal);
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      const acpPolicy = this.acpPermissionPolicy(mode);
      const modeId = permissionModeId(session, acpPolicy);
      if (modeId === undefined) {
        if (piSessionId) this.sessionStore?.remove(piSessionId);
        const applying = mode === acpPolicy ? "" : ` while applying '${mode}'`;
        throw new AntigravityAcpError(
          "protocol",
          `Antigravity ${restored ? "restored" : "new"} session${applying} ${unsupportedPermissionMode(session, acpPolicy)}`,
        );
      }
      if (sessionModes(session)?.currentModeId !== modeId)
        await connection.setMode(session.sessionId, modeId, signal);
      if (
        !confirmsPermissionMode(connection.getSessionState(session.sessionId), acpPolicy, modeId)
      ) {
        throw new AntigravityAcpError(
          "protocol",
          "Antigravity did not confirm the requested permission mode",
        );
      }
      const currentModel = sessionModels(session)?.currentModelId;
      if (currentModel !== acpModelId)
        await connection.setModel(session.sessionId, acpModelId, signal);
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      if (mode !== this.permissionMode)
        throw new AntigravityAcpError(
          "protocol",
          "Permission mode changed during session setup; retry the turn",
        );
      attemptingFork = false;
      const createdBinding: Binding = {
        key,
        anchors: restored && saved?.acpModelId === acpModelId ? (saved.anchors ?? []) : [],
        ...(inheritedThrough !== undefined && { inheritedThrough }),
        ...(forkPrefix !== undefined && { forkPrefix }),
        credentialId,
        cwd,
        connection,
        initialize,
        session,
        mode,
        modeId,
        instructionsFingerprint: undefined,
        needsReconstruction: false,
        modelId: acpModelId,
        messageCount: restored && saved ? saved.messageCount : 0,
        historyFingerprint: restored && saved ? saved.historyFingerprint : messagesFingerprint([]),
        checkpointFingerprint: restored ? saved?.checkpointFingerprint : undefined,
        checkpointEligible: !restored || saved?.checkpointFingerprint !== undefined,
        expectedAssistantFingerprint: restored ? saved?.expectedAssistantFingerprint : undefined,
        pendingContextCount: 0,
        pendingContextFingerprint: messagesFingerprint([]),
        pendingHistoryCount: 0,
        pendingHistoryFingerprint: messagesFingerprint([]),
        writer,
        permission: undefined,
        pendingTools: new Map(),
        toolBatchTimer: undefined,
        bridge,
        mcpHttp: !!bridgeEnv,
        toolFingerprint: piToolFingerprint(tools),
        omittedTools,
        turnCompletion: undefined,
        abortRequested: false,
        piSessionId,
        restored,
        lastUsedAt: Date.now(),
        lastUsedSeq: ++this.usageSeq,
      };
      const entryPromise = getEntryPromise();
      binding = createdBinding;
      this.bindingPromises.set(createdBinding, entryPromise);
      this.persistBinding(createdBinding);
      this.resolvedBindings.add(createdBinding);
      this.syncIdleCleanupTimer();
      void connection.process.exited
        .then(() => {
          cancelPermission(createdBinding);
          cancelPiTools(
            createdBinding,
            "Antigravity process exited before Pi returned the tool result",
          );
          this.resolvedBindings.delete(createdBinding);
          this.syncIdleCleanupTimer();
          void bridge?.close().catch(() => undefined);
          if (this.bindings.get(key) === entryPromise) this.bindings.delete(key);
        })
        .catch(() => undefined);
      return createdBinding;
    } catch (error) {
      await Promise.allSettled([connection?.close(), bridge?.close() ?? Promise.resolve()]);
      if (attemptingFork && !signal?.aborted) {
        // Even a timeout may have closed the transport. Rebuild once without
        // fork provenance; never retry -32602 at the session head.
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        return this.createBinding(
          key,
          model,
          acpModelId,
          credential,
          writer,
          tools,
          getEntryPromise,
          signal,
        );
      }
      throw error;
    }
  }

  private commitProgress(binding: Binding, assistantMessage?: Context["messages"][number]): void {
    if (binding.pendingContextCount <= 0) return;
    binding.messageCount = binding.pendingContextCount;
    binding.historyFingerprint = binding.pendingContextFingerprint;
    binding.checkpointFingerprint = undefined;
    binding.expectedAssistantFingerprint = assistantMessage
      ? messageFingerprint(assistantMessage)
      : undefined;
    this.persistBinding(binding);
  }

  private persistBinding(binding: Binding): void {
    if (
      !binding.piSessionId ||
      this.bindings.get(binding.key) !== this.bindingPromises.get(binding)
    )
      return;
    if (binding.needsReconstruction) {
      this.sessionStore?.remove(binding.piSessionId);
      return;
    }
    this.sessionStore?.save({
      piSessionId: binding.piSessionId,
      acpSessionId: binding.session.sessionId,
      ...(binding.anchors.length && { anchors: binding.anchors }),
      ...(binding.inheritedThrough !== undefined && { inheritedThrough: binding.inheritedThrough }),
      acpModelId: binding.modelId,
      credentialId: binding.credentialId,
      cwd: binding.cwd,
      messageCount: binding.messageCount,
      historyFingerprint: binding.historyFingerprint,
      ...(binding.checkpointFingerprint && {
        checkpointFingerprint: binding.checkpointFingerprint,
      }),
      ...(binding.expectedAssistantFingerprint
        ? { expectedAssistantFingerprint: binding.expectedAssistantFingerprint }
        : {}),
      lastActive: Date.now(),
    });
    // The save replaced any record the store failed to remove.
    this.discardedSessions.delete(binding.piSessionId);
  }

  private requestPiTool(
    binding: Binding | undefined,
    invocation: PiToolInvocation,
  ): Promise<CallToolResult> {
    if (binding?.checkpoint)
      return Promise.resolve({
        content: [{ type: "text", text: CHECKPOINT_TOOLS_DISABLED }],
        isError: true,
      });
    const batchWriter = binding?.writer;
    if (
      !binding ||
      !batchWriter ||
      batchWriter.finished ||
      binding.permission ||
      binding.abortRequested
    ) {
      return Promise.resolve({
        content: [{ type: "text", text: "Pi cannot accept this tool call in the current turn" }],
        isError: true,
      });
    }
    return new Promise<CallToolResult>((resolve) => {
      let release: (() => void) | undefined;
      try {
        release = binding.connection.holdPromptWatchdog(binding.session.sessionId);
        const held = release;
        binding.pendingTools.set(invocation.id, {
          invocation,
          resolve: (result) => {
            held();
            resolve(result);
          },
        });
        // End the slice that received this call; by the time the timer fires Pi may already
        // be streaming the continuation through a newer writer.
        batchWriter.toolCall(invocation.id, invocation.name, invocation.arguments);
        if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
        const batchTimer = setTimeout(() => {
          if (binding.toolBatchTimer === batchTimer) binding.toolBatchTimer = undefined;
          if (!batchWriter.finished && binding.slices)
            batchWriter.message.usage = binding.slices.tool();
          batchWriter.done("toolUse");
        }, TOOL_BATCH_MS);
        binding.toolBatchTimer = batchTimer;
        binding.toolBatchTimer.unref();
      } catch {
        binding.pendingTools.delete(invocation.id);
        release?.();
        resolve({
          content: [{ type: "text", text: "Pi could not accept the tool call" }],
          isError: true,
        });
      }
    });
  }

  private requestPermission(
    binding: Binding | undefined,
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    // In yolo the Pi permission helper is inactive; fail closed if ACP still asks.
    if (
      !binding?.writer ||
      binding.checkpoint ||
      binding.mode === "yolo" ||
      binding.writer.finished ||
      binding.permission ||
      binding.abortRequested ||
      request.sessionId !== binding.session.sessionId
    ) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const id = crypto.randomUUID();
    return new Promise<RequestPermissionResponse>((resolve) => {
      const timer = setTimeout(() => {
        if (binding.permission?.id !== id) return;
        binding.permission = undefined;
        resolve({ outcome: { outcome: "cancelled" } });
      }, PERMISSION_TIMEOUT_MS);
      timer.unref();
      binding.permission = { id, request, resolve, timer };
      try {
        binding.writer?.toolCall(id, PERMISSION_TOOL_NAME, { requestId: id });
        // This ends the slice, including any Pi tool calls still in the batching window.
        if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
        binding.toolBatchTimer = undefined;
        if (binding.slices && binding.writer) binding.writer.message.usage = binding.slices.tool();
        binding.writer?.done("toolUse");
      } catch {
        clearTimeout(timer);
        if (binding.permission?.id === id) binding.permission = undefined;
        resolve({ outcome: { outcome: "cancelled" } });
      }
    });
  }

  private consumeUpdate(binding: Binding | undefined, notification: SessionNotification): void {
    if (!binding || notification.sessionId !== binding.session.sessionId) return;
    const expected = binding.pendingMode ?? { mode: binding.mode, modeId: binding.modeId };
    if (
      (notification.update.sessionUpdate === "config_option_update" ||
        notification.update.sessionUpdate === "current_mode_update") &&
      this.confirmedMode(binding, expected) !== this.permissionMode
    ) {
      binding.writer?.fail(
        new AntigravityAcpError(
          "protocol",
          "Antigravity changed the permission mode unexpectedly; session closed",
        ),
        false,
      );
      void this.invalidateBinding(binding).catch(() => undefined);
      return;
    }
    if (binding.checkpoint) {
      if (
        binding.checkpoint.text !== undefined &&
        notification.update.sessionUpdate === "agent_message_chunk" &&
        notification.update.content.type === "text"
      ) {
        binding.checkpoint.text += notification.update.content.text;
      }
      return;
    }
    if (!binding.writer) return;
    const update = notification.update;
    if (update.sessionUpdate === "agent_message_chunk") {
      const id = update.messageId;
      binding.messageId =
        id && stepKey.test(id) && (binding.messageId === undefined || binding.messageId === id)
          ? id
          : null;
    }
    for (const activity of mapSessionUpdate(notification)) {
      if (activity.type === "text") binding.writer.text(activity.delta);
      else if (activity.type === "thought") binding.writer.thinking(activity.delta);
      else if (activity.type === "plan") binding.writer.thinking(activity.text);
      else if (activity.type === "tool") {
        if (this.toolActivityMode === "full") {
          binding.writer.thinking(activity.text);
        } else if (this.toolActivityMode === "compact" && !activity.isUpdate) {
          binding.writer.thinking(activity.compactText);
        }
      } else if (activity.type === "usage") {
        binding.slices?.observe(activity.used);
        if (!binding.writer.finished) binding.writer.message.usage.totalTokens = activity.used;
      }
    }
  }

  private async dropBinding(key: string, binding: Binding, removeSaved = false): Promise<void> {
    this.resolvedBindings.delete(binding);
    this.syncIdleCleanupTimer();
    const entryPromise = this.bindingPromises.get(binding);
    const current = this.bindings.get(key);
    if (
      current &&
      (entryPromise
        ? entryPromise === current
        : (await current.catch(() => undefined)) === binding && this.bindings.get(key) === current)
    ) {
      this.bindings.delete(key);
    }
    cancelPermission(binding);
    cancelPiTools(binding, "Antigravity session closed before Pi returned the tool result");
    // The process exit handler may already have evicted the binding, so match the record by its ACP session,
    // which also spares a newer binding's record.
    if (removeSaved && binding.piSessionId) {
      try {
        this.sessionStore?.remove(binding.piSessionId, binding.session.sessionId);
      } catch {
        this.discardedSessions.add(binding.piSessionId);
      }
    }
    await Promise.allSettled([
      binding.connection.close(),
      binding.bridge?.close() ?? Promise.resolve(),
    ]);
  }

  private touchBinding(binding: Binding): void {
    binding.lastUsedAt = Date.now();
    binding.lastUsedSeq = ++this.usageSeq;
  }

  private isBindingIdle(binding: Binding): boolean {
    return (
      binding.turnCompletion === undefined &&
      binding.checkpoint === undefined &&
      binding.permission === undefined &&
      binding.pendingTools.size === 0 &&
      !this.queues.has(binding.key) &&
      (this.busyKeys.get(binding.key) ?? 0) === 0
    );
  }

  private syncIdleCleanupTimer(forceStop = false): void {
    if (forceStop || this.disposed || this.resolvedBindings.size === 0) {
      if (this.idleCleanupTimer) {
        clearInterval(this.idleCleanupTimer);
        this.idleCleanupTimer = undefined;
      }
      return;
    }
    if (this.idleCleanupTimer) return;
    const intervalMs = Math.max(10, Math.min(Math.floor(this.idleMs / 2), 30_000));
    this.idleCleanupTimer = setInterval(() => {
      void this.evictExpiredBindings();
    }, intervalMs);
    this.idleCleanupTimer.unref();
  }

  private runEviction(task: () => Promise<void>): Promise<void> {
    const next = this.evictionQueue.then(task, task);
    this.evictionQueue = next.catch(() => undefined);
    return next;
  }

  private evictExpiredBindings(): Promise<void> {
    return this.runEviction(async () => {
      if (this.disposed) return;
      const now = Date.now();
      const expired = [...this.resolvedBindings].filter(
        (binding) => this.isBindingIdle(binding) && now - binding.lastUsedAt >= this.idleMs,
      );
      await Promise.all(expired.map((binding) => this.dropBinding(binding.key, binding, false)));
    });
  }

  private evictForCapacity(): Promise<void> {
    return this.runEviction(async () => {
      if (this.disposed || this.bindings.size <= this.maxBindings) return;
      const excess = this.bindings.size - this.maxBindings;
      const candidates = [...this.resolvedBindings]
        .filter((binding) => this.isBindingIdle(binding))
        .sort(
          (left, right) =>
            left.lastUsedAt - right.lastUsedAt || left.lastUsedSeq - right.lastUsedSeq,
        )
        .slice(0, excess);
      await Promise.all(candidates.map((binding) => this.dropBinding(binding.key, binding, false)));
    });
  }

  private acpPermissionPolicy(mode: PermissionMode): PermissionMode {
    return nativeAgyPermissionPolicy(mode).acpPolicy;
  }

  private confirmedMode(
    binding: Binding,
    expected = { mode: binding.mode, modeId: binding.modeId },
  ): PermissionMode | undefined {
    return confirmsPermissionMode(
      binding.connection.getSessionState(binding.session.sessionId),
      this.acpPermissionPolicy(expected.mode),
      expected.modeId,
    )
      ? expected.mode
      : undefined;
  }

  private noteContinuationInstructions(binding: Binding, context: Context): void {
    if (binding.instructionsFingerprint !== instructionFingerprint(context)) {
      // ACP has no system-update RPC. Finish this immutable prompt, then rebuild;
      // do not persist a fingerprint claiming the new instructions reached ACP.
      binding.needsReconstruction = true;
      if (binding.piSessionId) this.sessionStore?.remove(binding.piSessionId);
    }
  }

  private async invalidateBinding(binding: Binding): Promise<void> {
    if (binding.turnCompletion) abortTurn(binding);
    await this.dropBinding(binding.key, binding, true);
  }

  private createConnection(
    sdk: Sdk,
    options: Omit<AntigravityConnectionOptions, "nativeCli" | "env">,
    credential: AgySession,
    mode: PermissionMode = "default",
    bridge?: NodeJS.ProcessEnv,
  ): AntigravityAcpConnection {
    this.assertActive();
    const config = { ...options, ...agyLaunch(credential, mode, bridge) };
    const connection = this.connectionFactory
      ? this.connectionFactory(config)
      : new sdk.AntigravityAcpConnection(config);
    this.activeConnections.add(connection);
    void connection.process.exited
      .then(() => this.activeConnections.delete(connection))
      .catch(() => undefined);
    return connection;
  }

  private sessionEpoch(key: string): number {
    return this.sessionEpochs.get(key) ?? 0;
  }

  private bumpSessionEpoch(key: string): void {
    this.sessionEpochs.set(key, this.sessionEpoch(key) + 1);
  }

  private retainBusyKey(key: string): void {
    this.busyKeys.set(key, (this.busyKeys.get(key) ?? 0) + 1);
  }

  private releaseBusyKey(key: string): void {
    const count = this.busyKeys.get(key) ?? 0;
    if (count <= 1) this.busyKeys.delete(key);
    else this.busyKeys.set(key, count - 1);
  }

  private assertSessionEpoch(key: string, epoch: number, sessionEpoch: number): void {
    this.assertEpoch(epoch);
    if (this.sessionEpoch(key) !== sessionEpoch) {
      throw new AntigravityAcpError("process_exit", "Antigravity session was closed during setup");
    }
  }

  private assertEpoch(epoch: number): void {
    this.assertActive();
    if (epoch !== this.bindingEpoch)
      throw new AntigravityAcpError("process_exit", "Antigravity session was closed during setup");
  }

  private assertActive(): void {
    if (this.disposed)
      throw new AntigravityAcpError("process_exit", "Antigravity ACP runtime is closed");
  }
}

function positiveInt(value: number | string | undefined, fallback: number, minimum = 1): number {
  if (value === undefined || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback;
}

function adaptPromptToCapabilities(
  parts: PromptParts,
  initialize: InitializeResponse,
): PromptParts {
  const capabilities = initialize.agentCapabilities?.promptCapabilities;
  const output: ContentBlock[] = [];
  for (const block of parts.prompt) {
    if (block.type === "image" && capabilities?.image !== true) {
      throw new AntigravityAcpError(
        "invalid_input",
        "This Antigravity ACP runtime did not advertise image input",
      );
    }
    if (block.type === "resource" && capabilities?.embeddedContext !== true) {
      const resource = block.resource;
      if ("text" in resource) output.push({ type: "text", text: resource.text });
      continue;
    }
    output.push(block);
  }
  return { ...parts, prompt: output };
}

function permissionView(permission: PendingPermission): PermissionView {
  const call = permission.request.toolCall;
  const details = {
    kind: call.kind,
    locations: call.locations,
    content: call.content,
    rawInput: call.rawInput,
  };
  const visibleDetails = JSON.stringify(details, null, 2).slice(0, 8_000);
  return {
    id: permission.id,
    title: `${call.title ?? "Antigravity requests permission"}\n\n${visibleDetails}`,
    options: permission.request.options.map((option) => ({
      id: option.optionId,
      label: option.name,
      kind: option.kind,
    })),
  };
}

function findPermissionResult(
  context: Context,
  requestId: string,
): PermissionToolResult | undefined {
  for (let index = context.messages.length - 1; index >= 0; index--) {
    const message = context.messages[index];
    if (
      message?.role !== "toolResult" ||
      message.toolName !== PERMISSION_TOOL_NAME ||
      message.toolCallId !== requestId
    ) {
      continue;
    }
    const details = message.details as Partial<PermissionToolResult> | undefined;
    if (
      details?.kind === PERMISSION_RESULT_KIND &&
      details.requestId === requestId &&
      typeof details.cancelled === "boolean"
    ) {
      return details as PermissionToolResult;
    }
    // A missing/disabled tool or malformed output is an immediate denial,
    // never an implicit approval and never a hung ACP request.
    return {
      kind: PERMISSION_RESULT_KIND,
      requestId,
      cancelled: true,
    };
  }
  return undefined;
}

function nonSystemMessages(messages: Context["messages"]): Context["messages"] {
  return messages.filter((message) => message.role !== "system");
}

function exactAnchor(
  parent: SavedSessionRecord,
  origin: ForkOrigin,
  messages: Message[],
  modelId: string,
) {
  const matches = parent.anchors?.filter((anchor) => anchor.entryId === origin.entryId);
  if (matches?.length !== 1) return;
  const anchor = matches[0];
  if (parent.anchors?.filter((a) => a.messageId === anchor.messageId).length !== 1) return;
  let end = messages.length;
  while (end && messages[end - 1].role !== "assistant") end--;
  const last = messages[end - 1];
  if (
    last?.role !== "assistant" ||
    last.stopReason !== "stop" ||
    last.model !== modelId ||
    last.timestamp !== origin.timestamp ||
    !messages.slice(end).some((m) => m.role === "user") ||
    !matchesCompletedHistory(
      { checkpointFingerprint: anchor.prefix, expectedAssistantFingerprint: anchor.assistant },
      nonSystemMessages(messages.slice(0, end)),
    )
  )
    return;
  return { messageId: anchor.messageId, end };
}

function matchesCompletedHistory(
  binding: {
    checkpointFingerprint?: string | undefined;
    expectedAssistantFingerprint?: string | undefined;
  },
  messages: Message[],
): boolean {
  const last = messages.at(-1);
  return Boolean(
    binding.checkpointFingerprint &&
    last?.role === "assistant" &&
    messageFingerprint(last) === binding.expectedAssistantFingerprint &&
    messagesFingerprint(messages.slice(0, -1)) === binding.checkpointFingerprint,
  );
}

function parkedContextStart(
  binding: Binding,
  messages: Context["messages"],
): { index: number; matchesPrefix: boolean; conversationRewritten: boolean } | undefined {
  const start = binding.pendingContextCount;
  if (messagesFingerprint(messages.slice(0, start)) === binding.pendingContextFingerprint) {
    return { index: start, matchesPrefix: true, conversationRewritten: false };
  }
  // A system checkpoint or compaction can change the prefix without removing
  // the assistant message that exposed the parked tool or permission.
  if (!binding.writer) return undefined;
  const expected = messageFingerprint(binding.writer.message);
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === "assistant" && messageFingerprint(message) === expected) {
      const priorHistory = nonSystemMessages(messages.slice(0, index));
      const conversationRewritten =
        priorHistory.length < binding.pendingHistoryCount ||
        messagesFingerprint(priorHistory.slice(0, binding.pendingHistoryCount)) !==
          binding.pendingHistoryFingerprint;
      return { index, matchesPrefix: false, conversationRewritten };
    }
  }
  return undefined;
}

function messagesFingerprint(messages: Context["messages"]): string {
  const fingerprints = messages.map(messageFingerprint);
  return createHash("sha256").update(fingerprints.join("\n")).digest("hex");
}

function messageFingerprint(message: Context["messages"][number]): string {
  let value: unknown;
  if (message.role === "user") {
    value = { role: message.role, content: message.content };
  } else if (message.role === "assistant") {
    value = {
      role: message.role,
      provider: message.provider,
      model: message.model,
      content: message.content,
    };
  } else if (message.role === "system") {
    value = {
      role: message.role,
      content: message.content,
      sections: message.sections,
      toolsAdded: message.toolsAdded,
      toolsRemoved: message.toolsRemoved,
    };
  } else {
    value = {
      role: message.role,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      content: message.content,
      isError: message.isError,
    };
  }
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function findToolResult(
  context: Context,
  toolCallId: string,
  toolName: string,
): ToolResultMessage | undefined {
  for (let index = context.messages.length - 1; index >= 0; index--) {
    const message = context.messages[index];
    if (
      message?.role === "toolResult" &&
      message.toolCallId === toolCallId &&
      message.toolName === toolName
    ) {
      return message;
    }
  }
  return undefined;
}

function toMcpToolResult(message: ToolResultMessage): CallToolResult {
  return {
    content: message.content.map((block) =>
      block.type === "text"
        ? { type: "text" as const, text: block.text }
        : { type: "image" as const, data: block.data, mimeType: block.mimeType },
    ),
    isError: message.isError,
  };
}

function cancelPermission(binding: Binding): void {
  if (!binding.permission) return;
  clearTimeout(binding.permission.timer);
  binding.permission.resolve({ outcome: { outcome: "cancelled" } });
  binding.permission = undefined;
}

function instructionFingerprint(context: Context): string {
  return createHash("sha256").update(currentSystemInstructions(context)).digest("hex");
}

function abortTurn(binding: Binding): void {
  binding.abortRequested = true;
  cancelPermission(binding);
  cancelPiTools(binding, "Pi turn was aborted before returning the tool result");
}

function cancelPiTools(binding: Binding, reason: string): void {
  if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
  binding.toolBatchTimer = undefined;
  for (const pending of binding.pendingTools.values()) {
    pending.resolve({ content: [{ type: "text", text: reason }], isError: true });
  }
  binding.pendingTools.clear();
}

function isConnectionDead(connection: AntigravityAcpConnection): boolean {
  return connection.closed === true || !connection.process.alive;
}

function isAbort(error: unknown): boolean {
  return error instanceof AntigravityAcpError
    ? error.code === "aborted"
    : error instanceof DOMException && error.name === "AbortError";
}
