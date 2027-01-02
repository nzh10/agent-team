import { samePathOrId } from "../storage/path-identity";
import type {
  ContentBlock,
  InitializeResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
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
import { performance } from "node:perf_hooks";
import { compileFunction, constants } from "node:vm";

import type { AntigravityAcpConnection, AntigravityConnectionOptions } from "./acp/connection";
import type { BindingSetup } from "./acp/diagnostics";
import { abortError, AntigravityAcpError, isAuthFailure } from "./primitives/errors";
import { nativeAgyPermissionPolicy } from "./acp/native-cli";
import { contextOverflow, quotaExhaustion } from "./acp/quota";
import {
  confirmsPermissionMode,
  permissionModeId,
  unsupportedPermissionMode,
} from "./acp/permission-policy";
import type { DeliveredSystem } from "./primitives/delivery";
import type { AcpMemory } from "./primitives/continuity";
import { CheckpointReader, instructionsFor } from "./stream/instructions";
import {
  AcpSessionStore,
  hasCursor,
  type ConversationCursor,
  type Trust,
  type SavedSessionRecord,
} from "./acp/session-store";
import { forkUsageBoundary, stepKey, type ForkOrigin, type ForkAnchor } from "./acp/fork";
import {
  sessionModels,
  sessionModelSelection,
  sessionModes,
  type AcpModelInfo,
  type AcpNewSessionResponse,
} from "./acp/session-state";
import {
  login,
  DEFAULT_BINDING_IDLE_MS,
  DEFAULT_MAX_BINDINGS,
  PERMISSION_RESULT_KIND,
  PERMISSION_TOOL_NAME,
} from "./primitives/constants";
export { PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "./primitives/constants";
import { NativeTools } from "./stream/native-tools";
import { mapSessionUpdate } from "./acp/events";
import { localCredentialId } from "./auth";
import { prepareAgy, agyLaunch, type AgySession } from "./home";
import type { PiMcpBridge, ToolOmission, PiToolInvocation } from "./mcp/bridge";
import { resolveUtilityCwd, type PermissionMode, type ToolActivityMode } from "./primitives/config";
import { resolveAcpModelId } from "./primitives/models";
import {
  type PromptProjectionOptions,
  type PromptParts,
  buildPromptParts,
  MAX_PROMPT_BYTES,
  utf8Bytes,
} from "./stream/context";
import { canonicalJson, isJsonObject } from "./primitives/json";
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

interface Replay {
  base: string;
  context: Context;
  fresh(): PromptParts;
}

interface SessionUi {
  readonly memory?: AcpMemory;
  projection?(messages: Message[], signal?: AbortSignal): Promise<PromptProjectionOptions>;
  notify(message: string, level: "warning" | "error"): void;
  setRetryStatus(status: string | undefined): void;
}

interface BindingOptions {
  cwd?: string;
  restoreOnly?: SavedSessionRecord;
  checkpoint?: boolean;
}

class SavedSessionUnavailableError extends AntigravityAcpError {
  constructor(message: string) {
    super("protocol", message);
  }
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
  trust: Trust;
  messageId?: string | null;
  pendingAnchor?: { messageId: string; timestamp: number; prefix: string };
  inheritedThrough?: number;
  forkPrefix?: number;
  home: string;
  credentialId: string;
  cwd: string;
  connection: AntigravityAcpConnection;
  initialize: InitializeResponse;
  session: AcpNewSessionResponse;
  mode: PermissionMode;
  modeId: string;
  delivered: DeliveredSystem | undefined;
  privateMemory?: boolean;
  previousPrompt?: Buffer;
  confirmMemory?: () => void;
  checkpoints: CheckpointReader;
  modelId: string;
  cursor: ConversationCursor;
  pending: ConversationCursor;
  readOnly: boolean;
  toolsFenced: boolean;
  checkpoint?: { text?: string } | undefined;
  expectedAssistant: string | undefined;
  writer: PiEventWriter | undefined;
  permission: PendingPermission | undefined;
  pendingTools: Map<string, PendingPiTool>;
  slices?: SliceUsage;
  nativeTools?: NativeTools;
  toolBatchTimer: ReturnType<typeof setTimeout> | undefined;
  bridge: PiMcpBridge | undefined;
  piBridge: boolean;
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
    observedContextSize?: number;
    confirmedPermissionMode: PermissionMode;
    confirmedAcpModeId: string;
    omittedTools: ToolOmission[];
    alive: boolean;
    waitingForPermission: boolean;
    waitingForTools: number;
    agentVersion: string | undefined;
    piBridge: boolean;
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
  private readonly sessionUis = new Map<string, SessionUi>();
  private readonly sessionCwds = new Map<string, string>();
  private readonly forkOrigins = new Map<string, ForkOrigin>();
  private readonly sessionBuiltinTools = new Map<string, (name: string) => boolean>();
  private readonly compactedToolAccounts = new Map<string, string>();
  private readonly compactedKeys = new Set<string>();
  // Pi sessions whose saved record should have been removed but the store failed; never restore them.
  private readonly discardedSessions = new Set<string>();
  private evictionQueue: Promise<void> = Promise.resolve();
  private idleCleanupTimer: ReturnType<typeof setInterval> | undefined;
  private usageSeq = 0;

  private readonly connectionFactory?: AntigravityConnectionFactory;
  private readonly sessionStore: AcpSessionStore | undefined;
  private readonly maxBindings: number;
  private readonly idleMs: number;
  private readonly metrics = new RuntimeMetrics();
  private readonly permissionMode: PermissionMode;
  private readonly toolActivityMode: ToolActivityMode;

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
    const fail = (error: unknown) => {
      if (error instanceof AntigravityAcpError && error.code === "invalid_input")
        this.notify(options.sessionId, error.message, "error");
      writer.fail(error, options.signal?.aborted === true || isAbort(error));
    };
    try {
      const { messages } = normalizeContext(context);
      const instructions = instructionsFor(messages);
      const resolvedContext: Context = {
        messages: nonSystemMessages(messages),
        systemPrompt: instructions.prompt,
        tools: instructions.tools,
      };
      if (options.signal?.aborted) throw abortError();
      writer.start();
      void this.runQueued(model, resolvedContext, instructions, options, writer)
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
        .catch(fail);
    } catch (error) {
      fail(error);
    }
    return writer;
  }

  async discoverModels(signal?: AbortSignal): Promise<AcpModelInfo[]> {
    this.assertActive();
    const epoch = this.bindingEpoch;
    if (signal?.aborted) throw abortError();
    this.assertEpoch(epoch);
    const bindingSetup: BindingSetup = { startedAt: performance.now(), reason: "discovery" };
    const cwd = resolveUtilityCwd();
    const credential = prepareAgy(signal);
    const connection = this.createConnection(await loadSdk(), { cwd, bindingSetup }, credential);
    try {
      await connection.initialize(signal);
      this.assertEpoch(epoch);
      const session = await connection.newSession(cwd, signal);
      this.assertEpoch(epoch);
      const models = sessionModels(session).availableModels;
      connection.bindingReady();
      return models;
    } finally {
      await connection.close();
    }
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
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
        const observedContextSize = binding.connection.getObservedContextSize(
          binding.session.sessionId,
        );
        return {
          key,
          ...(pid === undefined ? {} : { pid }),
          generation: binding.connection.process.generation,
          sessionId: binding.session.sessionId,
          modelId: binding.modelId,
          ...(observedContextSize !== undefined ? { observedContextSize } : {}),
          confirmedPermissionMode: binding.mode,
          confirmedAcpModeId: binding.modeId,
          omittedTools: binding.omittedTools,
          alive: binding.connection.process.alive,
          waitingForPermission: binding.permission !== undefined,
          waitingForTools: binding.pendingTools.size,
          agentVersion: binding.initialize.agentInfo?.version,
          piBridge: binding.piBridge,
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

  setSessionUi(id: string, ui: SessionUi): void {
    this.sessionUis.set(id, ui);
  }

  notify(id: string | undefined, message: string, level: "warning" | "error"): void {
    console.warn(`[antigravity-acp] ${message}`);
    try {
      if (id) this.sessionUis.get(id)?.notify(message, level);
    } catch {
      // A detached UI must not prevent a terminal stream error or cancel.
    }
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
    const { prefix, messageId } = pending;
    const assistant = messageFingerprint(message);
    if (
      !prefix ||
      message.timestamp !== pending.timestamp ||
      assistant !== binding.expectedAssistant
    )
      return;
    // A new cut must advance the ACP step, even as old entries age out.
    const last = binding.anchors.at(-1);
    if (last && Number(messageId.slice(5)) <= Number(last.messageId.slice(5))) return;
    // Bound the shared registry (256 records, 2 MiB reader budget).
    binding.anchors = [...binding.anchors.slice(-15), { entryId, messageId, prefix, assistant }];
    this.persistBinding(binding);
  }

  /** Tells which tool names Pi's own implementations back in a session; the bridge asks on each call. */
  setSessionBuiltinTools(piSessionId: string, isBuiltin: (name: string) => boolean): void {
    this.sessionBuiltinTools.set(piSessionId, isBuiltin);
  }

  private builtinToolPredicate(piSessionId: string | undefined): (name: string) => boolean {
    return (name) =>
      piSessionId !== undefined && this.sessionBuiltinTools.get(piSessionId)?.(name) === true;
  }

  /** Closes one Pi session's binding but keeps its saved record so a later turn can resume it. */
  async closeSession(piSessionId: string): Promise<void> {
    const key = `sid:${piSessionId}`;
    this.bumpSessionEpoch(key);
    this.compactedKeys.delete(key);
    this.compactedToolAccounts.delete(piSessionId);
    this.sessionUis.delete(piSessionId);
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

  // A saved cursor alone cannot prove that agy still has the session. Budget a
  // delta only against a live binding — restoring a saved ACP session on demand
  // after restart or idle retirement, and falling back to cold replay if agy
  // cannot restore it.
  async replayContinuation(
    piSessionId: string,
    model: AntigravityModel,
    modelId: string,
    projected: Message[],
    restoreSignal?: AbortSignal,
  ) {
    const key = `sid:${piSessionId}`;
    const instructions = instructionsFor(projected);
    const messages = nonSystemMessages(projected);
    const credentialId = localCredentialId(process.env);
    if (!credentialId) return;
    const cwd = this.sessionCwds.get(piSessionId) ?? process.cwd();
    const epoch = this.bindingEpoch;
    const sessionEpoch = this.sessionEpoch(key);
    this.retainBusyKey(key);
    try {
      restoreSignal?.throwIfAborted();
      let binding = await this.bindings.get(key)?.catch(() => undefined);
      if (!binding || isConnectionDead(binding.connection)) {
        if (!restoreSignal) return;
        const saved = !this.discardedSessions.has(piSessionId)
          ? this.sessionStore?.get(piSessionId)
          : undefined;
        if (
          !saved ||
          !hasCursor(saved) ||
          saved.trust === "divergent" ||
          saved.credentialId !== credentialId ||
          !samePathOrId(saved.cwd, cwd) ||
          saved.delivered.base !== instructions.base ||
          !matchesPrefix(saved.cursor, messages) ||
          (saved.expectedAssistant && unseenBoundary(saved, messages) === saved.cursor.count)
        )
          return;
        try {
          binding = await this.getBinding(
            key,
            model,
            modelId,
            undefined,
            instructions.tools,
            restoreSignal,
            { restoreOnly: saved },
          );
        } catch (error) {
          if (error instanceof SavedSessionUnavailableError) return;
          throw error;
        }
      }
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      const { piToolFingerprint } = await loadSdk();
      if (
        this.bindings.get(key) !== this.bindingPromises.get(binding) ||
        isConnectionDead(binding.connection) ||
        binding.checkpoint ||
        binding.turnCompletion ||
        binding.toolsFenced ||
        binding.modelId !== modelId ||
        binding.trust === "divergent" ||
        binding.credentialId !== credentialId ||
        !samePathOrId(binding.cwd, cwd) ||
        binding.mode !== this.permissionMode ||
        this.confirmedMode(binding) !== this.permissionMode ||
        binding.readOnly !== readOnlyLaunch(instructions.tools) ||
        binding.toolFingerprint !==
          piToolFingerprint(instructions.tools, this.builtinToolPredicate(piSessionId)) ||
        !binding.cursor.count ||
        binding.delivered?.base !== instructions.base
      )
        return;
      if (!matchesPrefix(binding.cursor, messages)) return;
      const unseenStart = unseenBoundary(binding, messages);
      if (binding.expectedAssistant && unseenStart === binding.cursor.count) return;
      const update = instructions.prepare(
        binding.delivered,
        binding.checkpoints.read(binding.home, binding.session.sessionId),
      ).text;
      return { unseenStart, update };
    } finally {
      this.releaseBusyKey(key);
    }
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

  // Diagnostic only: a compacted session may never receive another turn.
  private noteCompaction(key: string): void {
    if (process.env.PI_ANTIGRAVITY_ACP_DEBUG !== "1") return;
    this.compactedKeys.add(key);
    if (this.compactedKeys.size > 256)
      this.compactedKeys.delete(this.compactedKeys.values().next().value!);
  }

  /** A Pi compaction is a new replay boundary even when another hook supplied it. */
  async invalidateSession(piSessionId: string): Promise<void> {
    const key = `sid:${piSessionId}`;
    this.bumpSessionEpoch(key);
    this.noteCompaction(key);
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

  // Pi can compact before it sends a parked result. Keep the call parked on
  // mismatch so the next stream cancels it and emits the terminal diagnostic.
  continuationIdentity(piSessionId: string, messages: Message[]): string {
    const id = localCredentialId(process.env);
    if (!id) throw new AntigravityAcpError("auth", login);
    for (const binding of this.resolvedBindings) {
      if (binding.piSessionId === piSessionId && binding.credentialId !== id && isParked(binding))
        throw accountChanged();
    }
    // A dead process can leave the registry as the only witness to the
    // account that issued a tool call. Never rebuild that step as another user.
    if (messages.at(-1)?.role === "toolResult") {
      const expected = this.compactedToolAccounts.get(piSessionId);
      if (expected && expected !== id) throw accountChanged();
      if (this.discardedSessions.has(piSessionId)) return id;
      const saved = this.sessionStore?.get(piSessionId);
      if (saved && saved.credentialId !== id) throw accountChanged();
    }
    return id;
  }

  confirmCheckpoint(id: string, branch: Message[], credentialId: string): void {
    if (this.continuationIdentity(id, branch) !== credentialId) throw accountChanged();
    // session_compact discards the saved ACP binding. Keep the account
    // witness until Pi has delivered the outstanding tool continuation.
    if (branch.at(-1)?.role === "toolResult") this.compactedToolAccounts.set(id, credentialId);
  }

  async summarizeWarmSession(
    model: AntigravityModel,
    piSessionId: string,
    branch: Message[],
    discardedCount: number,
    prompt: string,
    signal: AbortSignal,
  ): Promise<SummaryResult | undefined> {
    const key = `sid:${piSessionId}`;
    const epoch = this.bindingEpoch;
    const sessionEpoch = this.sessionEpoch(key);
    const history = nonSystemMessages(branch);
    const credentialId = this.continuationIdentity(piSessionId, branch);
    const existing = this.bindings.get(key);
    this.retainBusyKey(key);
    try {
      signal.throwIfAborted();
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      let binding = await existing?.catch(() => undefined);
      if (!binding || isConnectionDead(binding.connection)) {
        const saved = !this.discardedSessions.has(piSessionId)
          ? this.sessionStore?.get(piSessionId)
          : undefined;
        if (
          !saved ||
          !hasCursor(saved) ||
          saved.trust !== "exact" ||
          saved.privateMemory ||
          saved.credentialId !== credentialId ||
          !matchesCompletedHistory(saved, history)
        )
          return;
        binding = await this.getBinding(key, model, saved.acpModelId, undefined, [], signal, {
          checkpoint: true,
          restoreOnly: saved,
        });
      }
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      if (
        this.bindings.get(key) !== this.bindingPromises.get(binding) ||
        binding.checkpoint ||
        binding.credentialId !== credentialId ||
        // A native summary could copy private recall into the durable Pi
        // checkpoint (and future Asides). Pay for a cold Pi-only summary
        // here, while normal requests keep their warm cursor and binding.
        binding.privateMemory ||
        binding.trust !== "exact" ||
        !samePathOrId(binding.cwd, this.sessionCwds.get(piSessionId) ?? process.cwd()) ||
        binding.mode !== this.permissionMode ||
        this.confirmedMode(binding) !== this.permissionMode
      )
        return;
      const completion = binding.turnCompletion;
      if (completion) {
        // Pi may have appended results that the parked ACP prompt hasn't received.
        // Only reuse it when the entire discarded span precedes that assistant slice.
        const count = binding.pending.count;
        const assistant = history[count];
        if (
          binding.steering ||
          !(binding.permission || binding.pendingTools.size) ||
          !binding.writer?.finished ||
          discardedCount > count ||
          assistant?.role !== "assistant" ||
          messageFingerprint(assistant) !== messageFingerprint(binding.writer.message) ||
          messagesFingerprint(history.slice(0, count)) !== binding.pending.digest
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
        // Pi's offline catalog can advertise low even when the resumed session
        // only offers its current effort. Check before changing either selector.
        const { currentModelId, availableModels } = sessionModels(
          binding.connection.getSessionState(binding.session.sessionId),
        );
        if (currentModelId !== binding.modelId) return;
        const hasLow =
          model.thinkingLevelMap?.low === lowModelId &&
          availableModels.some(({ modelId }) => modelId === lowModelId);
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
        const result = await this.runCheckpoint(binding, model, prompt, signal);
        this.noteCompaction(key);
        return result;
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
    signal: AbortSignal,
    credentialId: string,
  ): Promise<SummaryResult> {
    signal.throwIfAborted();
    signal.throwIfAborted();
    if (localCredentialId(process.env) !== credentialId) throw accountChanged();
    const key = `ephemeral:${crypto.randomUUID()}`;
    this.retainBusyKey(key);
    try {
      const binding = await this.getBinding(
        key,
        model,
        resolveAcpModelId(model, "low"),
        undefined,
        [],
        signal,
        { checkpoint: true, cwd },
      );
      binding.checkpoint = {};
      try {
        if (
          binding.credentialId !== credentialId ||
          localCredentialId(process.env) !== credentialId
        )
          throw accountChanged();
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
    instructions: ReturnType<typeof instructionsFor>,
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
    if (options.sessionId && context.messages.at(-1)?.role === "user")
      this.compactedToolAccounts.delete(options.sessionId);
    this.retainBusyKey(key);
    try {
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      const tools = context.tools ?? [];
      const acpModelId = resolveAcpModelId(model, options.reasoning);
      let replayFrom: number | undefined;
      const ui =
        persistent && options.sessionId ? this.sessionUis.get(options.sessionId) : undefined;
      // Projection is transport-only. Saved cursors and parked tool replies
      // must continue to match the original Pi messages.
      const projection = await ui?.projection?.(context.messages, options.signal);
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      let freshParts: PromptParts | undefined;
      const replay = {
        base: instructions.base,
        context,
        fresh: () =>
          (freshParts ??= buildPromptParts(
            context,
            true,
            undefined,
            replayFrom,
            0,
            "",
            projection,
          )),
      };
      const acquire = () =>
        this.getBinding(key, model, acpModelId, writer, tools, options.signal, undefined, replay);
      let binding = await acquire();
      const { piToolFingerprint } = await loadSdk();
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
      const fingerprint = piToolFingerprint(tools, this.builtinToolPredicate(piSessionId));
      const readOnly = readOnlyLaunch(tools);
      if (
        binding.turnCompletion &&
        (binding.readOnly !== readOnly ||
          binding.mode !== this.permissionMode ||
          this.confirmedMode(binding) !== this.permissionMode)
      ) {
        await this.invalidateBinding(binding);
        throw new AntigravityAcpError(
          "protocol",
          "Permission policy changed during a pending operation",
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
      const completion = binding.turnCompletion;
      const parked = completion !== undefined && isParked(binding);
      if (parked && binding.toolFingerprint !== fingerprint) binding.toolsFenced = true;
      const parkedStart = parked ? parkedContextStart(binding, context.messages) : undefined;
      const hasUserAfterParked =
        parkedStart !== undefined &&
        context.messages.slice(parkedStart.index).some((message) => message.role === "user");
      if (parked && (binding.steering || !parkedStart || hasUserAfterParked)) {
        replayFrom = hasUserAfterParked ? parkedStart.index : undefined;
        const compatible =
          parkedStart !== undefined &&
          (!binding.delivered || binding.delivered.base === instructions.base);
        interrupt(binding);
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
        const results = [...binding.pendingTools.values()].map((pending) => {
          const { id, name } = pending.invocation;
          const message = findToolResult(context, id, name);
          // Only the parked MCP call gets the live result. Pi stores and
          // fingerprints a placeholder so a branch cannot replay the hits.
          const text =
            name === "memory_search" && message && !message.isError
              ? ui?.memory?.searchResult(id)
              : undefined;
          return { pending, message, text };
        });
        if (
          (permission && !permissionResult) ||
          results.some((result) => result.message === undefined)
        ) {
          cancelPermission(binding);
          cancelPiTools(binding, "Pi continued without returning every requested tool result");
          await this.dropBinding(key, binding);
          this.assertSessionEpoch(key, epoch, sessionEpoch);
          binding = await acquire();
        } else {
          binding.writer = writer;
          binding.nativeTools?.flush(writer);
          // A tool-use slice is a different Pi entry, never the final anchor.
          delete binding.messageId;
          this.touchBinding(binding);
          binding.pending = cursorFor(context.messages);
          if (results.some((result) => result.text)) binding.privateMemory = true;
          this.commitProgress(binding);
          for (const { pending, message, text } of results) {
            binding.pendingTools.delete(pending.invocation.id);
            pending.resolve(
              text
                ? { content: [{ type: "text", text }] }
                : toMcpToolResult(message as ToolResultMessage),
            );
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
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        // A queued caller may hold an obsolete binding after shutdown/mode changes.
        binding = await acquire();
        if (binding.checkpoint)
          throw new AntigravityAcpError("protocol", "Antigravity is checkpointing this session");
        if (
          binding.mode !== this.permissionMode ||
          this.confirmedMode(binding) !== this.permissionMode ||
          binding.readOnly !== readOnly ||
          (binding.cursor.count > 0 && binding.delivered?.base !== instructions.base) ||
          !matchesPrefix(binding.cursor, context.messages)
        ) {
          replay.fresh();
          await this.dropBinding(key, binding, true);
          this.assertSessionEpoch(key, epoch, sessionEpoch);
          binding = await acquire();
        } else if (binding.toolsFenced || binding.toolFingerprint !== fingerprint) {
          // A stdio bridge owns an immutable catalog. Rebind only after parked calls settle.
          await this.dropBinding(key, binding);
          this.assertSessionEpoch(key, epoch, sessionEpoch);
          binding = await acquire();
        }
        binding.writer = writer;
        const fresh = binding.cursor.count === 0;
        const unseenStart = unseenBoundary(binding, context.messages);
        const rewritten = binding.expectedAssistant && unseenStart === binding.cursor.count;
        const delivery = instructions.prepare(
          fresh ? undefined : binding.delivered,
          fresh ? "" : binding.checkpoints.read(binding.home, binding.session.sessionId),
        );
        const memory = ui?.memory;
        const memoryEpoch = `acp:${binding.session.sessionId}` as const;
        const plan = memory && (await memory.plan(memoryEpoch, options.signal));
        if (memory) this.assertSessionEpoch(key, epoch, sessionEpoch);
        const delta = plan && [plan.prefix, plan.tail].filter(Boolean).join("\n\n");
        const parts = adaptPromptToCapabilities(
          fresh && binding.forkPrefix === undefined && !delta
            ? replay.fresh()
            : buildPromptParts(
                context,
                fresh,
                unseenStart,
                replayFrom,
                binding.forkPrefix,
                delivery.text,
                delta
                  ? { ...projection, memory: delta, invalidations: plan.invalidations }
                  : projection,
              ),
          binding.initialize,
        );
        if (binding.modelId !== acpModelId) {
          try {
            await binding.connection.setModel(
              binding.session.sessionId,
              acpModelId,
              options.signal,
            );
            binding.modelId = acpModelId;
            binding.anchors = [];
            delete binding.pendingAnchor;
            this.persistBinding(binding);
          } catch (error) {
            // A split selection can change the base before effort fails. Neither
            // the warm cache nor its saved session is trustworthy after failure.
            await this.invalidateBinding(binding);
            throw error;
          }
        }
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
        binding.pending = cursorFor(context.messages);
        // Edited replies and shortened results make the Pi prefix inaccurate
        // for every later step of this ACP session, including after resume.
        if (rewritten || parts.truncatedToolResults || parts.replacedReferences?.length) {
          binding.trust = "divergent";
        }
        if (parts.truncatedToolResults) {
          this.notify(
            options.sessionId,
            `Antigravity shortened oversized tool output to fit ${MAX_PROMPT_BYTES} bytes. Pi retains the full result.`,
            "warning",
          );
        }
        delete binding.messageId;
        delete binding.pendingAnchor;
        binding.nativeTools = new NativeTools(
          binding.home,
          binding.session.sessionId,
          binding.cwd,
          this.toolActivityMode,
        );
        binding.slices = new SliceUsage(binding.home, binding.session.sessionId, model);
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
        if (
          binding.delivered !== delivery.unconfirmed ||
          (parts.memoryInjected && !binding.privateMemory)
        ) {
          if (parts.memoryInjected) binding.privateMemory = true;
          binding.delivered = delivery.unconfirmed;
          if (!fresh) this.persistBinding(binding, true);
        }
        const request = { sessionId: binding.session.sessionId, prompt: parts.prompt };
        // A rejected or interrupted request breaks the comparison. Never
        // retain media payloads merely to measure a logical text prefix.
        const previous = binding.previousPrompt;
        delete binding.previousPrompt;
        // A parked tool, permission or partial answer proves exposure even
        // if steering/Stop prevents a terminal response. A resumed cursor
        // must still be able to revoke this prompt's cards.
        if (plan && memory && parts.memoryInjected) {
          const owner = binding;
          binding.confirmMemory = () => {
            delete owner.confirmMemory;
            void memory.delivered({
              epoch: memoryEpoch,
              traceId: plan.traceId,
              invalidationsOnly: parts.invalidationsOnly,
              injected: true,
              stablePrefixBytes: null,
              cacheRead: null,
              uncachedInput: null,
            });
          };
        }
        const response = await binding.connection.prompt(
          request,
          options.signal,
          ui &&
            ((status) => {
              try {
                ui.setRetryStatus(status);
              } catch {
                // A detached UI must not interrupt the owning prompt.
              }
            }),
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
        binding.cursor = binding.pending;
        if (response.stopReason !== "cancelled" && response.stopReason !== "refusal") {
          binding.delivered = delivery.delivered;
          if (plan && memory) {
            let stablePrefixBytes = null;
            if (!parts.prompt.some((block) => block.type === "image")) {
              const bytes = Buffer.from(JSON.stringify(request));
              if (previous) {
                stablePrefixBytes = 0;
                while (
                  stablePrefixBytes < bytes.length &&
                  bytes[stablePrefixBytes] === previous[stablePrefixBytes]
                )
                  stablePrefixBytes++;
              }
              binding.previousPrompt = bytes;
            }
            await memory.delivered({
              epoch: memoryEpoch,
              traceId: plan.traceId,
              invalidationsOnly: parts.invalidationsOnly,
              injected: !!parts.memoryInjected,
              stablePrefixBytes,
              cacheRead: response.usage?.cachedReadTokens != null ? usage.cacheRead : null,
              uncachedInput: response.usage?.inputTokens != null ? usage.input : null,
            });
          }
        }
        if (response.stopReason !== "end_turn") interrupt(binding);
        binding.expectedAssistant =
          response.stopReason === "cancelled"
            ? undefined
            : messageFingerprint(activeWriter.message);
        // A fork names this completed step, even when a previous cancellation
        // makes the session unsuitable for summarizing the entire history.
        const anchorPrefix =
          response.stopReason === "end_turn" && binding.trust !== "divergent"
            ? binding.pending.digest
            : undefined;
        if (anchorPrefix && binding.messageId)
          binding.pendingAnchor = {
            prefix: anchorPrefix,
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
        // A rejected preflight hasn't touched ACP or its saved cursor.
        if (
          !binding.turnCompletion &&
          error instanceof AntigravityAcpError &&
          (error.code === "overflow" || error.code === "invalid_input") &&
          binding.forkPrefix === undefined
        )
          throw error;
        if (binding.steering) return; // The steering caller owns cancellation and recovery.
        delete binding.pendingAnchor;
        interrupt(binding);
        try {
          this.persistBinding(binding);
        } catch {
          /* preserve the original turn error */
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
        delete binding.confirmMemory;
        binding.turnCompletion = undefined;
        binding.abortRequested = false;
        binding.nativeTools = undefined;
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
    writer: PiEventWriter | undefined,
    tools: Context["tools"],
    signal?: AbortSignal,
    options?: BindingOptions,
    replay?: Replay,
  ): Promise<Binding> {
    for (;;) {
      this.assertActive();
      const existing = this.bindings.get(key);
      if (!existing) break;
      const resolved = await existing;
      const credentialId = localCredentialId(process.env);
      if (resolved.credentialId !== credentialId) {
        const parked = isParked(resolved);
        await this.invalidateBinding(resolved);
        if (!credentialId) throw new AntigravityAcpError("auth", login);
        if (parked) throw accountChanged();
        continue;
      }
      if (
        resolved.piSessionId &&
        !samePathOrId(resolved.cwd, this.sessionCwds.get(resolved.piSessionId) ?? process.cwd())
      ) {
        const parked = isParked(resolved);
        await this.invalidateBinding(resolved);
        if (parked)
          throw new AntigravityAcpError(
            "protocol",
            "Working directory changed during a pending operation",
          );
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
      const context = replay?.context;
      if (context?.messages.at(-1)?.role === "toolResult" && key.startsWith("sid:"))
        this.continuationIdentity(key.slice(4), context.messages);
      return this.createBinding(
        key,
        model,
        acpModelId,
        performance.now(),
        prepareAgy(signal),
        writer,
        tools ?? [],
        () => created,
        signal,
        options,
        replay,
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
    startedAt: number,
    credential: AgySession,
    writer: PiEventWriter | undefined,
    tools: NonNullable<Context["tools"]>,
    getEntryPromise: () => Promise<Binding>,
    signal?: AbortSignal,
    options?: BindingOptions,
    replay?: Replay,
  ): Promise<Binding> {
    const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
    const cwd =
      options?.cwd ??
      (piSessionId ? this.sessionCwds.get(piSessionId) : undefined) ??
      process.cwd();
    let binding: Binding | undefined;
    let bridge: PiMcpBridge | undefined;
    const epoch = this.bindingEpoch;
    const sessionEpoch = this.sessionEpoch(key);
    const { credentialId } = credential;
    const mode = this.permissionMode;
    let connection: AntigravityAcpConnection | undefined;
    const freshReason = options?.checkpoint
      ? "checkpoint"
      : this.compactedKeys.has(key)
        ? "post-compaction"
        : "new";
    const bindingSetup: BindingSetup = { startedAt, reason: freshReason };
    let attemptingFork = false;
    try {
      const context = replay?.context;
      const saved =
        piSessionId && !this.discardedSessions.has(piSessionId)
          ? this.sessionStore?.get(piSessionId)
          : undefined;
      const canRestore =
        saved &&
        samePathOrId(saved.cwd, cwd) &&
        hasCursor(saved) &&
        saved.credentialId === credentialId &&
        (!options?.restoreOnly || saved.acpSessionId === options.restoreOnly.acpSessionId) &&
        (!context ||
          (saved.delivered.base === replay?.base && matchesPrefix(saved.cursor, context.messages)));
      const origin = piSessionId && context && this.forkOrigins.get(piSessionId);
      // Only an exact restore or fork can avoid replaying the whole prefix.
      if (!canRestore && !origin) replay?.fresh();
      const sdk = await loadSdk();
      const { PiMcpBridge, piToolFingerprint } = sdk;
      const isBuiltinTool = this.builtinToolPredicate(piSessionId);
      if (tools.length > 0) {
        bridge = new PiMcpBridge({
          tools,
          onCall: (invocation) => this.requestPiTool(binding, invocation),
          onBatchCall: (invocations) => this.requestPiTools(binding, invocations),
          isBuiltinTool,
        });
      }
      const bridgeEnv = await bridge?.start();
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      // Judge native write access from Pi's catalog before stdio prunes write/edit.
      const readOnly = readOnlyLaunch(tools);
      connection = this.createConnection(
        sdk,
        {
          cwd,
          bindingSetup,
          ...(options?.checkpoint && { checkpoint: true }),
          handlers: {
            onUpdate: (notification) => this.consumeUpdate(binding, notification),
            onPermission: (request) => this.requestPermission(binding, request),
          },
        },
        credential,
        mode,
        { ...bridgeEnv, ...(readOnly && { YAAT_READ_ONLY: "1" }) },
        piSessionId,
      );
      const initialize = await connection.initialize(signal);
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      let session: AcpNewSessionResponse | undefined;
      let restored = false;
      if (canRestore && saved) {
        if (initialize.agentCapabilities?.sessionCapabilities?.resume) {
          try {
            if (!options?.checkpoint) bindingSetup.reason = "resume";
            const resumed = await connection.resumeSession(saved.acpSessionId, cwd, signal);
            session = { sessionId: saved.acpSessionId, ...resumed };
            restored = true;
          } catch (error) {
            // Draft resume may be advertised before implementation. Never turn
            // a dead transport or authentication failure into a history replay.
            if (!restoreRpcError(error) || isConnectionDead(connection) || signal?.aborted)
              throw error;
            if (!initialize.agentCapabilities?.loadSession) {
              if (!missingSession(error, saved.acpSessionId)) throw error;
              this.removeSavedSession(saved.piSessionId, saved.acpSessionId);
            }
          }
        }
        if (!session && initialize.agentCapabilities?.loadSession === true) {
          try {
            if (!options?.checkpoint) bindingSetup.reason = "load";
            const loaded = await connection.loadSession(saved.acpSessionId, cwd, signal);
            session = { sessionId: saved.acpSessionId, ...loaded };
            restored = true;
          } catch (error) {
            if (!missingSession(error, saved.acpSessionId)) throw error;
            this.removeSavedSession(saved.piSessionId, saved.acpSessionId);
          }
        }
      }
      if (!session && options?.restoreOnly)
        throw new SavedSessionUnavailableError(
          options.checkpoint
            ? "Saved Antigravity session cannot be restored for checkpointing"
            : "Saved Antigravity session cannot be restored",
        );
      let inheritedThrough = restored ? saved?.inheritedThrough : undefined;
      let forkPrefix: number | undefined;
      const prior = restored && canRestore ? saved : undefined;
      let trust: Trust = prior?.trust ?? "exact";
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
          samePathOrId(parent.cwd, cwd) &&
          parent.credentialId === credentialId &&
          parent.acpModelId === acpModelId
            ? exactAnchor(parent, origin, context.messages, model.id)
            : undefined;
        if (parent && anchor) {
          bindingSetup.reason = "fork";
          attemptingFork = true;
          session = await connection.forkSession(
            parent.acpSessionId,
            anchor.messageId,
            cwd,
            signal,
          );
          if (sessionModels(session).currentModelId !== acpModelId)
            throw Error("Incompatible ACP fork model");
          inheritedThrough = forkUsageBoundary(session.sessionId, anchor.messageId);
          forkPrefix = anchor.end;
          // A fork also inherits any cancelled prompts absent from Pi.
          trust = parent.trust;
        }
      }
      if (!session) {
        replay?.fresh();
        bindingSetup.reason = freshReason;
        session = await connection.newSession(cwd, signal);
      }
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      // A stale currentValue is not proof that the model is still selectable.
      sessionModelSelection(session, acpModelId);
      const acpPolicy = this.acpPermissionPolicy(mode);
      const modeId = permissionModeId(session, acpPolicy);
      if (modeId === undefined) {
        if (piSessionId) this.sessionStore?.remove(piSessionId, session.sessionId);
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
      const currentModel = sessionModels(
        connection.getSessionState(session.sessionId),
      ).currentModelId;
      if (currentModel !== acpModelId)
        await connection.setModel(session.sessionId, acpModelId, signal);
      this.assertSessionEpoch(key, epoch, sessionEpoch);
      const finalState = connection.getSessionState(session.sessionId);
      if (
        restored &&
        (sessionModels(finalState).currentModelId !== acpModelId ||
          !confirmsPermissionMode(finalState, acpPolicy, modeId))
      )
        throw new AntigravityAcpError(
          "protocol",
          "Restored Antigravity session did not confirm model, effort and mode",
        );
      attemptingFork = false;
      const createdBinding: Binding = {
        key,
        anchors: restored && saved?.acpModelId === acpModelId ? (saved.anchors ?? []) : [],
        ...(inheritedThrough !== undefined && { inheritedThrough }),
        ...(forkPrefix !== undefined && { forkPrefix }),
        credentialId,
        home: credential.home,
        cwd,
        connection,
        initialize,
        session,
        mode,
        modeId,
        delivered: prior?.delivered,
        privateMemory: prior?.privateMemory,
        checkpoints: new CheckpointReader(),
        readOnly,
        toolsFenced: false,
        modelId: acpModelId,
        cursor: prior?.cursor ?? cursorFor([]),
        pending: cursorFor([]),
        trust,
        expectedAssistant: prior?.expectedAssistant,
        writer,
        permission: undefined,
        pendingTools: new Map(),
        toolBatchTimer: undefined,
        bridge,
        piBridge: !!bridgeEnv,
        toolFingerprint: bridge?.fingerprint ?? piToolFingerprint(tools, isBuiltinTool),
        omittedTools: bridge?.omissions ?? [],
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
      this.compactedKeys.delete(key);
      connection.bindingReady();
      return createdBinding;
    } catch (error) {
      await Promise.allSettled([connection?.close(), bridge?.close() ?? Promise.resolve()]);
      if (attemptingFork && !signal?.aborted && !isAuthFailure(error)) {
        // Even a timeout may have closed the transport. Rebuild once without
        // fork provenance; never retry -32602 at the session head.
        this.assertSessionEpoch(key, epoch, sessionEpoch);
        return this.createBinding(
          key,
          model,
          acpModelId,
          performance.now(),
          credential,
          writer,
          tools,
          getEntryPromise,
          signal,
          options,
          replay,
        );
      }
      throw error;
    }
  }

  private commitProgress(binding: Binding, assistantMessage?: Context["messages"][number]): void {
    if (!binding.pending.count) return;
    binding.cursor = binding.pending;
    binding.expectedAssistant = assistantMessage ? messageFingerprint(assistantMessage) : undefined;
    this.persistBinding(binding, true);
  }

  private persistBinding(binding: Binding, unfinished = false): void {
    if (
      !binding.piSessionId ||
      this.bindings.get(binding.key) !== this.bindingPromises.get(binding)
    )
      return;
    this.sessionStore?.save({
      piSessionId: binding.piSessionId,
      acpSessionId: binding.session.sessionId,
      ...(binding.privateMemory && { privateMemory: true }),
      ...(binding.anchors.length && { anchors: binding.anchors }),
      ...(binding.inheritedThrough !== undefined && { inheritedThrough: binding.inheritedThrough }),
      acpModelId: binding.modelId,
      credentialId: binding.credentialId,
      cwd: binding.cwd,
      ...(binding.delivered && {
        cursorVersion: 2 as const,
        cursor: binding.cursor,
        // A crash can leave the tool result as the last durable boundary.
        // Only the same live turn can certify its terminal response.
        trust:
          unfinished && binding.trust === "exact"
            ? ("interrupted-anchorable" as const)
            : binding.trust,
        delivered: binding.delivered,
      }),
      ...(binding.expectedAssistant ? { expectedAssistant: binding.expectedAssistant } : {}),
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
      binding.toolsFenced ||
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
        binding.confirmMemory?.();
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

  private requestPiTools(
    binding: Binding | undefined,
    invocations: readonly PiToolInvocation[],
  ): Promise<CallToolResult[]> {
    if (invocations.length === 0) return Promise.resolve([]);
    if (binding?.checkpoint)
      return Promise.resolve(
        invocations.map(() => ({
          content: [{ type: "text", text: CHECKPOINT_TOOLS_DISABLED }],
          isError: true,
        })),
      );
    const batchWriter = binding?.writer;
    if (
      !binding ||
      binding.toolsFenced ||
      !batchWriter ||
      batchWriter.finished ||
      binding.permission ||
      binding.abortRequested
    ) {
      return Promise.resolve(
        invocations.map(() => ({
          content: [{ type: "text", text: "Pi cannot accept this tool call in the current turn" }],
          isError: true,
        })),
      );
    }
    const entries: Array<{
      invocation: PiToolInvocation;
      promise: Promise<CallToolResult>;
      release: () => void;
    }> = [];
    const seenIds = new Set<string>();
    try {
      // Validate every invocation before emitting into batchWriter so a bad item
      // never leaves partial tool calls in the active assistant slice.
      for (const invocation of invocations) {
        if (
          seenIds.has(invocation.id) ||
          binding.pendingTools.has(invocation.id) ||
          !isJsonObject(invocation.arguments)
        ) {
          throw new AntigravityAcpError(
            "invalid_input",
            "Pi tool arguments must be a valid JSON object",
          );
        }
        seenIds.add(invocation.id);
      }
      for (const invocation of invocations) {
        const release = binding.connection.holdPromptWatchdog(binding.session.sessionId);
        let resolveResult!: (result: CallToolResult) => void;
        const promise = new Promise<CallToolResult>((resolve) => {
          resolveResult = resolve;
        });
        entries.push({ invocation, promise, release });
        binding.pendingTools.set(invocation.id, {
          invocation,
          resolve: (result) => {
            release();
            resolveResult(result);
          },
        });
      }
      binding.confirmMemory?.();
      for (const { invocation } of entries) {
        batchWriter.toolCall(invocation.id, invocation.name, invocation.arguments);
      }
      if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
      binding.toolBatchTimer = undefined;
      if (!batchWriter.finished && binding.slices)
        batchWriter.message.usage = binding.slices.tool();
      batchWriter.done("toolUse");
      return Promise.all(entries.map((entry) => entry.promise));
    } catch {
      for (const { invocation, release } of entries) {
        binding.pendingTools.delete(invocation.id);
        release();
      }
      return Promise.resolve(
        invocations.map(() => ({
          content: [{ type: "text", text: "Pi could not accept the tool call" }],
          isError: true,
        })),
      );
    }
  }

  private requestPermission(
    binding: Binding | undefined,
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    // In yolo the Pi permission helper is inactive; fail closed if ACP still asks.
    if (
      !binding?.writer ||
      binding.checkpoint ||
      binding.toolsFenced ||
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
        binding.confirmMemory?.();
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
    if (
      (notification.update.sessionUpdate === "config_option_update" ||
        notification.update.sessionUpdate === "current_mode_update") &&
      this.confirmedMode(binding) !== this.permissionMode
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
    // load replays history before the first live prompt on the new process.
    if (!binding.turnCompletion || !binding.writer) return;
    const update = notification.update;
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "tool_call"
    )
      binding.confirmMemory?.();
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
      else if (activity.type === "plan") binding.writer.thinking(activity.text, true);
      else if (activity.type === "tool") {
        binding.nativeTools?.accept(activity.update, binding.writer);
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
      this.removeSavedSession(binding.piSessionId, binding.session.sessionId);
    }
    await Promise.allSettled([
      binding.connection.close(),
      binding.bridge?.close() ?? Promise.resolve(),
    ]);
  }

  private removeSavedSession(piSessionId: string, acpSessionId: string): void {
    try {
      this.sessionStore?.remove(piSessionId, acpSessionId);
    } catch {
      this.discardedSessions.add(piSessionId);
    }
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

  private confirmedMode(binding: Binding): PermissionMode | undefined {
    return confirmsPermissionMode(
      binding.connection.getSessionState(binding.session.sessionId),
      this.acpPermissionPolicy(binding.mode),
      binding.modeId,
    )
      ? binding.mode
      : undefined;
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
    childEnv?: NodeJS.ProcessEnv,
    piSessionId?: string,
  ): AntigravityAcpConnection {
    this.assertActive();
    const config = { ...options, ...agyLaunch(credential, mode, childEnv, piSessionId) };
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
      { cursor: { count: end - 1, digest: anchor.prefix }, expectedAssistant: anchor.assistant },
      messages.slice(0, end),
    )
  )
    return;
  return { messageId: anchor.messageId, end };
}

function cursorFor(messages: Message[]): ConversationCursor {
  return { count: messages.length, digest: messagesFingerprint(messages) };
}

function matchesPrefix(cursor: ConversationCursor, messages: Message[]) {
  return (
    messages.length >= cursor.count &&
    messagesFingerprint(messages.slice(0, cursor.count)) === cursor.digest
  );
}

function unseenBoundary(
  binding: { cursor: ConversationCursor; expectedAssistant?: string | undefined },
  messages: Message[],
) {
  const { count } = binding.cursor;
  const expected = messages[count];
  return count &&
    expected?.role === "assistant" &&
    binding.expectedAssistant === messageFingerprint(expected)
    ? count + 1
    : count;
}

function matchesCompletedHistory(
  binding: { cursor: ConversationCursor; expectedAssistant?: string | undefined },
  messages: Message[],
): boolean {
  const last = messages.at(-1);
  return (
    messages.length === binding.cursor.count + 1 &&
    last?.role === "assistant" &&
    messageFingerprint(last) === binding.expectedAssistant &&
    matchesPrefix(binding.cursor, messages)
  );
}

function parkedContextStart(binding: Binding, messages: Message[]) {
  if (!matchesPrefix(binding.pending, messages)) return;
  const index = binding.pending.count;
  const assistant = messages[index];
  if (
    !binding.writer ||
    assistant?.role !== "assistant" ||
    messageFingerprint(assistant) !== messageFingerprint(binding.writer.message)
  )
    return;
  return { index };
}

function restoreRpcError(error: unknown) {
  return error instanceof AntigravityAcpError &&
    error.code === "protocol" &&
    error.cause &&
    typeof error.cause === "object" &&
    "code" in error.cause
    ? error.cause
    : undefined;
}

export function missingSession(error: unknown, id: string): boolean {
  const rpc = restoreRpcError(error);
  if (rpc?.code !== -32002) return false;
  const data = "data" in rpc ? rpc.data : undefined;
  if (data && typeof data === "object" && "sessionId" in data) {
    return data.sessionId === id;
  }
  // agy 1.6.4 omits `data` on -32002 and formats the exact session ID into `message`.
  return "message" in rpc && rpc.message === `Session not found: ${id}`;
}

function interrupt(binding: Binding) {
  if (binding.trust === "exact") binding.trust = "interrupted-anchorable";
}

function readOnlyLaunch(tools: NonNullable<Context["tools"]>) {
  return (
    process.env.YAAT_READ_ONLY === "1" ||
    !tools.some(({ name }) => name === "write" || name === "edit")
  );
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
    throw new Error("Unexpected system message in ACP conversation");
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

function accountChanged() {
  return new AntigravityAcpError(
    "auth",
    "Antigravity account changed during a pending operation. Start a new turn.",
  );
}

function isParked(binding: Binding): boolean {
  return (
    binding.turnCompletion !== undefined &&
    (binding.permission !== undefined || binding.pendingTools.size > 0)
  );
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
