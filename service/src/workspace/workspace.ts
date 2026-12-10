import { clampGeminiEffort } from "../quota/gemini-pools";
import { sharedGeminiSlug } from "../../../shared/models";
import {
  holdDeadline,
  isAgentHeld,
  isRetryPending,
  type AgentHandoffSeed,
  type AsideDividerMeta,
  type AsideInfo,
  type AsideState,
  type DispatchCallbacks,
  type PendingTurnFailure,
  type AgentEntry,
  type TurnInput,
  type ManualInputAdmission,
  type WorkspaceInfo,
  type WorkspaceState,
  type AgentInfo,
  type AgentRuntimeInfo,
  type AgentState,
  type RetiredAgentSession,
  MAX_RETIRED_SESSIONS,
  type ProjectLink,
  type MessageOrigin,
  type ForwardRef,
  type MessageQuote,
  type QuoteSource,
  type Message,
} from "./types";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  clipAsidePreview,
  computeAsideSummary,
  formatAsideQuotePrompt,
  type AsideSummaryAgent,
} from "../../../shared/aside";
import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import { toolCallFor } from "../../../shared/stream-projection";
import { applyExtensionUi } from "../../../shared/extension-ui";
import {
  SessionConfig,
  StreamEvent,
  SessionState,
  CommandInfo,
  ContextUsage,
  RunState,
  MessageStatus,
  PromptEnvelope,
  ExtensionUiEvent,
  ExtensionUiSnapshot,
  UiDialogRequest,
  UiDialogResponse,
  emptyUsage,
  definedFields,
} from "../session/types";

import { readAcpBindings } from "../storage/acp-registry";
import { yaatLayout } from "../storage/layout";
import { readRegular } from "../storage/regular";
import type { GitInfo, PrInfo } from "../repo/git";
import {
  prepareSessionAttachments,
  probeSessionLeafId,
  sessionCapabilities,
  type HostSessionHandle,
  type SessionEventMeta,
} from "../session/handle";
import { HostRegistry } from "../session/host";
import {
  WorkspaceDispatcher,
  canPromoteQueued,
  genId,
  isLeadInput,
  makeUserMessage,
} from "./dispatcher";

import {
  MODEL_OPTIONS,
  type ModelOption,
  backendForModel,
  defaultEffortForModel,
  effortLevelsForModel,
  supportsFastMode,
} from "../config/presets";

import {
  clearRetry,
  clearLiveTiming,
  findMessageEvent,
  normalizeEvents,
  projectReplyEvent,
  projectSubagentEvent,
  projectToolResult,
  projectLiveProgress,
  withoutLiveTiming,
} from "./stream-projection";

function makeForwardRef(
  messageId: string,
  author: { name: string; avatar: string },
  content: string,
): ForwardRef {
  return {
    messageId,
    fromAgent: author.name,
    fromAvatar: author.avatar,
    preview: content.slice(0, 120) + (content.length > 120 ? "..." : ""),
  };
}

// Metadata belongs on one prompt line; the quoted content is kept verbatim.
function quoteLabel(label: string): string {
  return label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
}

function quoteProvenance(workspaceId: string, source?: QuoteSource): string {
  if (!source) return `another session (${quoteLabel(workspaceId)})`;
  const project = source.projectName ? `project: ${quoteLabel(source.projectName)}, ` : "";
  return `another session ${JSON.stringify(quoteLabel(source.sessionName))} (${project}cwd: ${quoteLabel(source.cwd)})`;
}

// How the panel names a message's sender (the client's label matches).
export function originLabel(from: MessageOrigin): string {
  if (from.role === "lead") return "Lead";
  if (from.role === "panel") return `Panel · ${from.name}`;
  return from.role === "peer" ? `${from.name} · lead` : from.name;
}

type CommandOutcome = string | null;

export interface WorkspaceRateLimit {
  rateLimitType?: string;
  resetsAt?: number;
  turnFinal?: true;
  // Absolute local wake time. An available alternate can be used immediately.
  geminiRetry?: { model: string; at: number };
}

export interface WorkspaceCallbacks extends DispatchCallbacks {
  onStreamEvent: (
    wsId: string,
    msg: Message,
    event: StreamEvent,
    streamAt?: number,
    retryLabel?: string | null,
  ) => void;
  onAttention?: (wsId: string, unread: number, lastResult: WorkspaceInfo["lastResult"]) => void;
  onMessageDone: (
    wsId: string,
    msgId: string,
    status: MessageStatus,
    content: string,
    events?: StreamEvent[],
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "forkableSessionId">> & {
      queuedFor?: string | null;
      quote?: MessageQuote | null;
      steering?: boolean;
      canPromote?: boolean;
      pendingDelivery?: Message["pendingDelivery"];
      aside?: Message["aside"];
    },
  ) => void;
  onLeadTerminal?: (
    workspace: Workspace,
    agentId: string,
    reply: Message,
    interrupted: boolean,
    liveTurn: boolean,
  ) => void;
  onLeadStop?: (workspace: Workspace, agentId?: string) => void;
  onAgentBusy?: (wsId: string, agentId: string, streamAt: number) => void;
  onAgentIdle?: (wsId: string, agentId: string, forkableSessionId?: string | null) => void;
  prepareManualInput?: (
    workspace: Workspace,
    agentId: string,
    pair: boolean,
  ) => ManualInputAdmission | undefined;
  onExtensionUi?: (event: ExtensionUiEvent) => void;
  onUiDialogRequest?: (dialog: UiDialogRequest) => void;
  onUiDialogResolved?: (
    dialog: Pick<UiDialogRequest, "workspaceId" | "agentId" | "processGeneration" | "requestId">,
  ) => void;
  onCommandsUpdate?: (agentId: string, commands: CommandInfo[]) => void;
  onSessionCapabilities?: (wsId: string, agentId: string) => void;
  ensureLoaded?: (ws: Workspace) => boolean;
  canDispatch?: (ws: Workspace) => boolean;
  onDeployActivity?: () => void;
  trackCleanup?: (work: Promise<void>) => Promise<void>;
  onRateLimit?: (wsId: string, agentId: string, info: WorkspaceRateLimit) => void;
  onAgentActivity?: (wsId: string, agentId: string, activity: string | null) => void;
  onAgentState?: (wsId: string, agentId: string, state: RunState) => void;
  // An SDK message the session did not know how to render; logged so a
  // missing rendering is diagnosable instead of silent.
  onUnhandled?: (wsId: string, agentId: string, msg: unknown) => void;
  modelOptions?(): ModelOption[];
  piConfig?: () => Partial<SessionConfig>;
  onSessionReplaced?: (workspace: Workspace, session: HostSessionHandle) => void;
}

export class Workspace {
  leadOutage?: WorkspaceState["leadOutage"];
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  normalizedCwd: string;
  private readonly pendingDialogs = new Map<string, UiDialogRequest>();
  agents = new Map<string, AgentEntry>();
  messages: Message[] = [];
  createdAt: number;
  // Timestamp of the newest message; maintained so it survives unloading.
  lastActivityAt: number;
  archivedAt: number | null = null;
  projectLink?: ProjectLink;
  aside?: AsideState;
  private cachedAsideSummary?: Pick<
    AsideInfo,
    "turnCount" | "latestPreview" | "lastReplyByAdvisor" | "lastReplyByModel"
  >;
  unseen = 0;
  lastResult: WorkspaceInfo["lastResult"];
  // Last projected wait state, persisted so reconnecting does not re-mark it unread.
  projectedAwaitsUser = false;
  // False once the history has been unloaded (archived workspace). Every
  // path that touches `messages` must call ensureLoaded via the server first.
  messagesLoaded = true;
  // Filled by the server's background git scanner; getInfo must never run
  // git itself (a synchronous call here used to block the whole event loop).
  git: GitInfo | null = null;
  pr: PrInfo | null = null;

  private cb?: WorkspaceCallbacks;
  private readonly dispatcher: WorkspaceDispatcher;
  private hostRegistry: HostRegistry;
  private disposed = false;
  // Messages changed since the history was last saved; new and dropped
  // ones are found without it (HistoryDb.save).
  private changed = new Set<string>();

  constructor(
    id: string,
    name: string,
    project: string,
    hostId: string,
    cwd: string,
    hostRegistry: HostRegistry,
    cb?: WorkspaceCallbacks,
    private readonly storage?: { dataDir: string; uploadsDir: string },
    normalizedCwd?: string,
    aside?: AsideState,
  ) {
    this.id = id;
    this.name = name;
    this.project = project;
    this.hostId = hostId;
    this.cwd = cwd;
    this.normalizedCwd =
      normalizedCwd ?? (fs.existsSync(cwd) ? fs.realpathSync.native(cwd) : path.resolve(cwd));
    this.hostRegistry = hostRegistry;
    // Pre-upgrade saved asides carried a server-side `collapsed` flag; collapse
    // is client-local now, so strip the legacy key on restore.
    this.aside = aside;
    if (this.aside && "collapsed" in this.aside) {
      const { collapsed: _legacyCollapsed, ...rest } = this.aside as AsideState & {
        collapsed?: unknown;
      };
      this.aside = rest;
    }
    this.cachedAsideSummary = this.aside?.summary;
    this.createdAt = Date.now();
    this.lastActivityAt = this.createdAt;
    this.cb = cb;
    this.dispatcher = new WorkspaceDispatcher(
      this,
      {
        isDisposed: () => this.disposed,
        canDispatch: () => cb?.canDispatch?.(this) !== false,
        prepareManualInput: (agentId, pair) => cb?.prepareManualInput?.(this, agentId, pair),
        updateInput: this.finished.bind(this),
        forgetChanges: (rows) => {
          for (const row of rows) this.changed.delete(row.id);
        },
        beginTurn: (entry, envelope) => this.beginDispatchTurn(entry, envelope),
        openReply: (entry) => this.ensureAgentMsg(entry),
        endTurn: (entry, settleReply) => {
          if (settleReply) {
            if (entry.live.currentMsg) this.settle(entry.live.currentMsg);
            entry.live.currentMsg = null;
          }
          this.endedTurn(entry);
        },
        replaceSteeredReply: (entry, msg) => this.replaceSteeredReply(entry, msg),
        onHandoffConsumed: (agentId) => {
          const entry = this.agents.get(agentId);
          if (!entry) return;
          entry.info.handoff = undefined;
          this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry));
        },
      },
      cb,
    );
  }

  get isArchived(): boolean {
    return this.archivedAt !== null;
  }

  get isIdle(): boolean {
    for (const a of this.agents.values()) {
      if (this.dispatcher.dispatchHeld(a)) return false;
      if (this.agentState(a) === "waiting") return false;
    }
    return !this.messages.some(
      (m) =>
        m.status === "queued" ||
        m.status === "streaming" ||
        m.status === "starting" ||
        m.status === "dispatching",
    );
  }

  // Nothing will run here until a message arrives: no turn, queued message,
  // background task, scheduled wake-up or rate-limit pause.
  get isQuiet(): boolean {
    if (!this.isIdle) return false;
    const now = Date.now();
    for (const a of this.agents.values()) {
      if (this.agentState(a) !== "idle") return false;
      if (isAgentHeld(a.dispatch.hold, now)) return false;
    }
    return true;
  }

  get deployBusyReason(): string | undefined {
    if (this.disposed) return undefined;
    if (this.hasPendingDialogs) return "pending_dialog";
    if (!this.isIdle) {
      if (
        this.messages.some(
          (m) => m.status === "streaming" || m.status === "starting" || m.status === "dispatching",
        )
      )
        return "active_turn";
      return this.messages.some((m) => m.status === "queued") ? "queued_messages" : "agent_busy";
    }
    if (!this.isQuiet) {
      const now = Date.now();
      return [...this.agents.values()].some((a) => isAgentHeld(a.dispatch.hold, now))
        ? "rate_limit_hold"
        : "background_task";
    }
    return [...this.agents.values()].some((entry) => entry.session.deployBusy || entry.session.wake)
      ? "session_busy"
      : undefined;
  }

  get deployBusy(): boolean {
    return this.deployBusyReason !== undefined;
  }

  async retireIdleProcesses(signal: AbortSignal): Promise<void> {
    if (this.disposed) return;
    if (this.deployBusy) throw new Error("Workspace is busy");
    const results = await Promise.allSettled(
      [...this.agents.values()].map(async ({ session }) => {
        await session.retireIdleProcess?.(signal);
      }),
    );
    if (results.some((result) => result.status === "rejected"))
      throw new Error("Backend retirement failed");
  }

  // Per agent, the last message another session sent it and what came of
  // it: the replies of the turns it drove, whether the latest was stopped,
  // and whether the user has written to the agent since.
  lastDelivered(): Array<{
    agentId: string;
    input: Message;
    replies: Message[];
    stopped?: "user" | "restart" | "lead";
    answered: boolean;
    since: boolean;
  }> {
    const out = [];
    for (const [agentId, a] of this.agents) {
      const d = a.turns.delivered;
      const input = d && this.messages.find((m) => m.id === d.id);
      if (!input) continue;
      const replies = this.messages.filter((m) => d.replies.includes(m.id));
      out.push({
        agentId,
        input,
        replies,
        stopped: d.stopped,
        answered: !!d.answered,
        since: a.turns.input !== d,
      });
    }
    return out;
  }

  // Per agent, the last message it got, the replies of the turns it drove
  // and what cut the latest short. A restart keeps that record only for a
  // message from another session; for the user's the messages stand in: the
  // last one not a slash command (the panel may have answered it itself)
  // and the replies up to the next.
  lastTurns(): Array<{
    agentId: string;
    input: Message;
    replies: Message[];
    stopped?: "user" | "restart" | "lead";
    finished?: boolean;
  }> {
    const out = [];
    for (const [agentId, a] of this.agents) {
      const t = a.turns.input;
      if (t) {
        const input = this.messages.find((m) => m.id === t.id);
        if (!input) continue;
        const replies = this.messages.filter((m) => t.replies.includes(m.id));
        out.push({ agentId, input, replies, stopped: t.stopped, finished: t.finished });
        continue;
      }
      const typed = (idx: number) => {
        const m = this.messages[idx];
        return (
          m.kind === "user" &&
          m.status !== "queued" &&
          !m.content.trimStart().startsWith("/") &&
          !this.messages[idx + 1]?.localCommand
        );
      };
      let i = this.messages.length - 1;
      while (i >= 0 && !typed(i)) i--;
      if (i < 0) continue;
      let next = i + 1;
      while (next < this.messages.length && this.messages[next].kind !== "user") next++;
      const replies = this.messages
        .slice(i + 1, next)
        .filter((m) => m.kind === "agent" && m.agentId === agentId);
      out.push({ agentId, input: this.messages[i], replies });
    }
    return out;
  }

  pendingTurnFailures(): PendingTurnFailure[] {
    return [...this.agents.values()].flatMap((a) => a.turns.pendingFailures);
  }

  clearTurnFailure(replyId: string): void {
    for (const a of this.agents.values()) {
      if (a.turns.pendingFailures.length) {
        a.turns.pendingFailures = a.turns.pendingFailures.filter(
          (failure) => failure.replyId !== replyId,
        );
      }
    }
  }

  // Archived: no retry is left to run, and nobody waits on a word from it.
  settleForArchive(): void {
    for (const a of this.agents.values()) {
      this.dispatcher.dropRetry(a);
      a.turns.pendingFailures = [];
      if (a.turns.delivered) a.turns.delivered.answered = true;
    }
  }

  // The session no longer reports to the lead: a rate-limit retry of what
  // the lead sent is not run.
  dropLeadRetries(): void {
    for (const a of this.agents.values()) {
      a.turns.pendingFailures = [];
      if (!isLeadInput(this.messages.find((m) => m.id === a.turns.input?.id)?.from)) continue;
      this.dispatcher.dropRetry(a);
      a.dispatch.lastEnvelope = undefined;
    }
  }

  // Its sender has heard what came of a delivered message.
  markAnswered(messageId: string): void {
    for (const a of this.agents.values()) {
      if (a.turns.delivered?.id === messageId) a.turns.delivered.answered = true;
    }
  }

  // Capture the turns covered by finish_task, not newer turns seen on replay.
  currentInputIds(): string[] {
    const ids = new Set<string>();
    for (const a of this.agents.values()) {
      const id = a.turns.input?.id ?? a.turns.delivered?.id;
      if (id) ids.add(id);
    }
    return [...ids];
  }

  // A successful finish_task clears the attention cue for the turns it covers.
  markFinished(inputIds: readonly string[]): void {
    for (const a of this.agents.values()) {
      const turn = a.turns.input ?? a.turns.delivered;
      if (turn && inputIds.includes(turn.id)) turn.finished = true;
    }
  }

  isRetryPending(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    return !!entry && isRetryPending(entry.dispatch.hold);
  }

  retryDeadline(agentId: string): number | undefined {
    const entry = this.agents.get(agentId);
    return entry && isRetryPending(entry.dispatch.hold)
      ? holdDeadline(entry.dispatch.hold)
      : undefined;
  }

  clearRetry(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (entry) this.dispatcher.dropRetry(entry);
  }

  // Encapsulates rate-limit pause admission so server/ never mutates AgentEntry internals.
  scheduleRateLimitPause(
    agentId: string,
    until: number,
    now = Date.now(),
    retryPhysical?: string,
  ): { hasEnvelope: boolean } | null {
    const entry = this.agents.get(agentId);
    if (!entry) return null;
    if (
      !entry.live.currentMsg &&
      entry.dispatch.phase.kind === "idle" &&
      !isRetryPending(entry.dispatch.hold)
    ) {
      entry.dispatch.lastEnvelope = undefined;
    }
    if (
      isRetryPending(entry.dispatch.hold) &&
      (retryPhysical || (holdDeadline(entry.dispatch.hold) ?? 0) > now)
    ) {
      return null;
    }
    this.dispatcher.pauseAgent(
      agentId,
      until,
      true,
      retryPhysical ? { mode: "resume", physicalModel: retryPhysical } : undefined,
    );
    const hasEnvelope =
      entry.dispatch.hold.kind === "rate_limit_retry" && !!entry.dispatch.hold.envelope;
    return { hasEnvelope };
  }

  isAgentOccupied(agentId: string, now = Date.now()): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return true;
    return (
      entry.session.isRunning ||
      isAgentHeld(entry.dispatch.hold, now) ||
      this.dispatcher.hasActiveForAgent(agentId)
    );
  }

  agentInput(agentId: string): TurnInput | undefined {
    return this.agents.get(agentId)?.turns.input;
  }

  takeChanged(): Set<string> {
    const changed = this.changed;
    this.changed = new Set();
    return changed;
  }

  hasChanges(): boolean {
    return this.changed.size > 0;
  }

  touch(ids: Iterable<string>): void {
    for (const id of ids) this.changed.add(id);
  }

  // Every change a client is told about is one to save.
  private streamed(msg: Message, event: StreamEvent): void {
    this.changed.add(msg.id);
    const agent = msg.agentId ? this.agents.get(msg.agentId) : undefined;
    const { timed, streamAt, retryLabel } = projectLiveProgress(msg, event, agent);
    this.cb?.onStreamEvent(this.id, msg, timed, streamAt, retryLabel);
  }

  private beganTurn(entry: AgentEntry, clearFailure = true): void {
    if (clearFailure && this.lastResult === "failed") {
      this.lastResult = undefined;
      this.cb?.onAttention?.(this.id, this.unseen, this.lastResult);
    }
    entry.live.lastStreamAt ??= Date.now();
    this.cb?.onAgentBusy?.(this.id, entry.info.id, entry.live.lastStreamAt);
  }

  private endedTurn(entry: AgentEntry): void {
    entry.live.lastStreamAt = undefined;
    entry.live.retryLabel = undefined;
    // Publish forkability with idle so clients learn it even if no later agent_updated follows.
    this.cb?.onAgentIdle?.(
      this.id,
      entry.info.id,
      this.forkableSessionId(entry, entry.session.getState()),
    );
  }

  private recordResult(result: NonNullable<WorkspaceInfo["lastResult"]>, addUnread = true): void {
    this.lastResult = result;
    if (addUnread) this.unseen++;
    this.cb?.onAttention?.(this.id, this.unseen, result);
  }

  private finished(
    message: Message,
    status = message.status,
    content = message.content,
    events?: StreamEvent[],
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "forkableSessionId">> & {
      quote?: MessageQuote | null;
    },
  ): void {
    const { id } = message;
    this.changed.add(id);
    const msg = this.findMessage(id);
    const queue =
      msg?.kind === "user"
        ? {
            queuedFor: msg.queuedFor ?? null,
            steering: msg.steering ?? false,
            // Rebuilt aside metadata (included) rides every input update so
            // a live client matches a fresh snapshot.
            ...(msg.aside && { aside: msg.aside }),
            ...(canPromoteQueued(msg, { unreported: this.projectLink?.unreported }) && {
              canPromote: true,
            }),
            ...(msg.pendingDelivery && { pendingDelivery: msg.pendingDelivery }),
          }
        : undefined;
    this.cb?.onMessageDone(this.id, id, status, content, events, { ...patch, ...queue });
  }

  private finishMessage(
    msg: Message,
    status: MessageStatus,
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "forkableSessionId">>,
  ): void {
    this.finished(msg, status, msg.content, msg.events, patch);
  }

  private pushMessage(msg: Message): void {
    this.messages.push(msg);
    if (msg.timestamp > this.lastActivityAt) this.lastActivityAt = msg.timestamp;
    this.cb?.onNewMessage(this.id, msg);
  }

  private asideSummaryAgents(): AsideSummaryAgent[] {
    return [...this.agents.values()].map((a) => ({
      id: a.info.id,
      name: a.info.name,
      model: a.info.model,
      avatar: a.info.avatar,
      color: a.info.color,
    }));
  }

  // Drop the history from memory (it stays on disk). Only meaningful for an
  // idle workspace; the server persists before calling this.
  unloadMessages(): void {
    if (this.aside && this.messagesLoaded) {
      this.cachedAsideSummary = computeAsideSummary(this.messages, this.asideSummaryAgents());
    }
    this.messages = [];
    this.messagesLoaded = false;
    this.dispatcher.clearRuntimeState();
    for (const entry of this.agents.values()) entry.live.currentMsg = null;
  }

  setMessages(messages: Message[]): void {
    const activeTasks = new Map(
      [...this.agents].map(([id, entry]) => [id, activeSubagentTaskIds(entry.session.getState())]),
    );
    for (const m of messages) restoreMessage(m, activeTasks.get(m.agentId ?? ""));
    this.messages = messages;
    this.messagesLoaded = true;
    this.cachedAsideSummary = undefined;
    const last = messages[messages.length - 1];
    if (last && last.timestamp > this.lastActivityAt) this.lastActivityAt = last.timestamp;
  }

  private pushSystemMessage(
    content: string,
    extra?: Pick<Message, "agentId" | "events" | "context">,
  ): void {
    const msg: Message = definedFields({
      id: genId("msg"),
      kind: "system",
      agentId: extra?.agentId ?? null,
      content,
      timestamp: Date.now(),
      status: "done",
      events: extra?.events ?? undefined,
      context: extra?.context,
    });
    this.pushMessage(msg);
  }

  private makeAgentMsg(agentId: string): Message {
    const session = this.agents.get(agentId)?.session;
    const config = session?.nextTurnOptions ?? session?.getState().config;
    const effort = config?.effort ?? session?.effectiveEffort ?? undefined;
    const entry = this.agents.get(agentId);
    const model =
      entry?.dispatch.geminiTurn?.logicalModel ??
      (entry && this.cb?.geminiPools && sharedGeminiSlug(entry.info.model)
        ? entry.info.model
        : config?.model) ??
      entry?.info.model;
    const timestamp = Date.now();
    return definedFields({
      id: genId("msg"),
      kind: "agent" as const,
      agentId,
      content: "",
      timestamp,
      waitingSince: timestamp,
      status: "streaming" as const,
      events: [],
      turnId: genId("turn"),
      effort: effort || undefined,
      fast: config?.fast ? true : undefined,
      model: model || undefined,
    });
  }

  // A reply no result will finish: settled as it stands, and clients told.
  private settle(msg: Message, status: MessageStatus = "done"): void {
    if (msg.status !== "streaming") return;
    msg.status = status;
    clearLiveTiming(msg);
    this.finishMessage(msg, status);
  }

  // Every reply of the agent left streaming that no running turn will finish.
  private settleStale(entry: AgentEntry, status: MessageStatus = "done"): void {
    const live = entry.session.isRunning ? entry.live.currentMsg : null;
    for (const m of this.messages)
      if (m.agentId === entry.info.id && m !== live) this.settle(m, status);
    if (entry.live.currentMsg && !live) {
      entry.live.currentMsg = null;
      this.endedTurn(entry);
    }
  }

  private ensureAgentMsg(entry: AgentEntry): Message {
    if (!entry.live.currentMsg) {
      const opening = this.dispatcher.opening(entry);
      // A turn the CLI started itself: no prompt of ours to retry, unless
      // one is still waiting for its retry.
      if (opening) this.dispatcher.replyOpened(entry);
      else if (!isRetryPending(entry.dispatch.hold)) entry.dispatch.lastEnvelope = undefined;
      entry.live.currentMsg = this.makeAgentMsg(entry.info.id);
      if (opening?.input) entry.live.currentMsg.replyTo = opening.input.id;
      else if (opening?.envelope.inputId) {
        // Automatic replay re-sends the original envelope with no input row
        // attached: link the reply to that original input (without
        // re-admitting it) so its aside context counts as seen once this
        // reply finishes done.
        const originalId = opening.envelope.inputId;
        if (this.findMessage(originalId)) entry.live.currentMsg.replyTo = originalId;
      }
      entry.turns.input?.replies.push(entry.live.currentMsg.id);
      this.pushMessage(entry.live.currentMsg);
    }
    return entry.live.currentMsg;
  }

  private streamSubagent(msg: Message, event: StreamEvent): void {
    const projected = projectSubagentEvent(msg, event);
    if (projected) this.streamed(msg, projected);
  }

  private streamLateToolResult(message: Message, event: StreamEvent): void {
    this.streamed(message, event);
    this.finishMessage(message, message.status);
  }

  private updateLastContext(entry: AgentEntry, context: ContextUsage | null | undefined): number {
    const revision = entry.live.context.revision + 1;
    entry.live.context = { resolved: true, value: context, revision };
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    return revision;
  }

  private recordTerminalContext(
    entry: AgentEntry,
    msg: Message,
    context: ContextUsage | null | undefined,
    pending?: Promise<ContextUsage | null>,
  ): void {
    if (context === undefined) return;
    msg.context = context;
    const revision = this.updateLastContext(entry, context);
    if (!pending) return;
    // Pi reads terminal stats without delaying settlement or queue delivery.
    void pending.then((reported) => {
      if (!reported || this.agents.get(entry.info.id) !== entry) return;
      if (!this.messagesLoaded && !this.cb?.ensureLoaded?.(this)) return;
      const stored = this.findMessage(msg.id);
      if (!stored) return;
      stored.context = reported;
      if (entry.live.context.revision === revision) this.updateLastContext(entry, reported);
      this.finishMessage(stored, stored.status, { context: reported });
    });
  }

  private createEventHandler(agentId: string) {
    return (event: StreamEvent, meta?: SessionEventMeta) => {
      const entry = this.agents.get(agentId);
      if (!entry) return;
      const contextPending = meta?.contextPending;
      const limit = meta?.limit;
      const rateLimit = limit ?? meta?.rateLimit;
      const isolation = meta?.isolation;
      const caps = sessionCapabilities(entry.session);
      const opening = this.dispatcher.opening(entry);

      if (event.kind === "subagent_start" && event.toolUseId) {
        if (!this.messagesLoaded && !this.cb?.ensureLoaded?.(this)) return;
        const found = findMessageEvent(this.messages, toolCallFor(event.toolUseId), agentId);
        if (found && found.message !== entry.live.currentMsg) {
          const { message: owner, event: call } = found;
          const start = { ...event, contentOffset: call.contentOffset };
          owner.events = [...owner.events!, start];
          this.streamed(owner, start);
          this.cb?.onSaveNow?.();
          return;
        }
      }

      // Route subagent events to the message containing their subagent_start,
      // even if that message was already finalized. This prevents orphaned
      // subagent entries from appearing in a new message bubble.
      const enrichment = event.kind === "subagent_enrichment";
      if (event.kind === "subagent_progress" || event.kind === "subagent_done" || enrichment) {
        if (
          !this.messagesLoaded &&
          ((event.kind === "subagent_progress" &&
            isOutstandingSubagentStatus(event.subagent?.status ?? "running")) ||
            !this.cb?.ensureLoaded?.(this))
        )
          return;
        const taskId = event.subagent?.taskId;
        const owner =
          taskId &&
          findMessageEvent(
            this.messages,
            (e) =>
              (e.kind === "subagent_start" || (enrichment && e.kind === "subagent_done")) &&
              e.subagent?.taskId === taskId,
            agentId,
          )?.message;
        if (owner) {
          this.streamSubagent(owner, event);
          if (enrichment || event.kind === "subagent_done") this.cb?.onSaveNow?.();
        }
        return;
      }

      const batch = this.leadOutage?.agentId === agentId && this.leadOutage.batch;
      if (
        batch &&
        this.dispatcher.isHandlingReport(entry, batch.id) &&
        (event.kind === "tool_use" ||
          event.kind === "tool_result" ||
          event.kind === "subagent_start" ||
          ((event.kind === "text_delta" ||
            event.kind === "text" ||
            event.kind === "thinking_delta" ||
            event.kind === "thinking") &&
            event.content.length > 0))
      )
        batch.progress = true;
      if (event.kind === "thinking_tokens" && !entry.live.currentMsg) return;
      // Some backends (Pi) can report an option reset before writing the prompt.
      // It is not output from the turn, and the prompt may be handled without a turn.
      if (
        event.kind === "notice" &&
        opening &&
        event.level === "warning" &&
        caps.preWriteWarningIsSystemNotice &&
        !opening.writeClaimed
      ) {
        this.pushSystemMessage(event.content);
        return;
      }
      if (event.kind === "retry" && !event.content) {
        if (entry.live.currentMsg && clearRetry(entry.live.currentMsg, event))
          this.streamed(entry.live.currentMsg, event);
        return;
      }

      // Nothing in flight: a late tool result belongs to the call that
      // made it, and a banner (CLI notice, post-turn compaction, hook
      // failure) is a system line — opening an agent bubble for either left
      // a "streaming" message nothing would ever finish.
      if (!entry.live.currentMsg && !entry.session.isRunning) {
        if (event.kind === "tool_result" && event.toolUseId) {
          const owner = projectToolResult(this.messages, event);
          if (owner) this.streamLateToolResult(owner, event);
          return;
        }
        if (event.kind === "notice" || event.kind === "compact" || event.kind === "retry") {
          if (event.kind === "compact" && event.context !== undefined) {
            this.updateLastContext(entry, event.context);
            this.pushSystemMessage(event.content, {
              agentId,
              events: [event],
              context: event.context,
            });
            return;
          }
          this.pushSystemMessage(event.content);
          return;
        }
        // A task no turn of ours started: its card gets a reply of its own,
        // finished at once; its updates find it like any finished card's.
        if (event.kind === "subagent_start") {
          const msg = this.makeAgentMsg(agentId);
          this.pushMessage(msg);
          const { projected } = projectReplyEvent(this.messages, msg, event);
          this.streamed(msg, projected);
          this.settle(msg);
          return;
        }
      }

      if (
        !entry.live.currentMsg &&
        event.kind !== "result" &&
        event.kind !== "error" &&
        event.kind !== "compact"
      ) {
        this.beganTurn(entry);
      }

      // text comes via text_delta streaming; finalized text event is redundant
      if (event.kind === "text") return;
      if (event.kind === "result") {
        // Stop wins the visible outcome but cannot waive the polluted-process fence.
        if (isolation) this.dispatcher.handleProcessIsolation(entry, isolation, false);
        // A fast turn can finish before the start RPC resolves. Its terminal event
        // still proves a turn ran, even without output.
        if (!entry.live.currentMsg && opening && caps.materializesEmptyOpeningResult)
          this.ensureAgentMsg(entry);
        if (event.interrupted && entry.turns.input) entry.turns.input.stopped ??= "user";
        if (entry.live.currentMsg) {
          const currentMsg = entry.live.currentMsg;
          if (!event.interrupted && (concludingText(currentMsg) || entry.turns.input?.finished)) {
            const handedOff =
              this.projectLink?.role === "worker" &&
              !this.projectLink.unreported &&
              entry.turns.input?.finished === true &&
              isLeadInput(this.findMessage(entry.turns.input.id)?.from);
            this.recordResult("done", !handedOff);
          }
          // Defense in depth: a turn that ends with neither text nor any
          // visible event is a failure (CLI crash, network drop, spawn
          // problem) — render a diagnostic instead of a silent empty bubble.
          if (event.interrupted) {
            currentMsg.content = withInterrupted(currentMsg.content);
          } else if (!currentMsg.content.trim() && !(currentMsg.events ?? []).length) {
            currentMsg.content =
              "*(no output — the session ended without producing anything; check network/credentials or server logs)*";
          }
          // Pi abort() emits this interrupted result synchronously, before
          // finalizeAbort can settle a restart as outcome_unknown.
          const terminalStatus: MessageStatus =
            this.aside && event.interrupted && entry.live.abortingBy === "restart"
              ? "outcome_unknown"
              : "done";
          currentMsg.status = terminalStatus;
          clearLiveTiming(currentMsg);
          // The retry succeeded; "API retry 2/10 in 5s" is no longer true.
          clearRetry(currentMsg, event);
          this.recordTerminalContext(entry, currentMsg, event.context, contextPending);
          if (event.effort) currentMsg.effort = event.effort;
          if (event.thinking) currentMsg.thinking = event.thinking;
          // Only a clean (non-interrupted) Pi result carries its fork anchor;
          // an interrupted reply must never look forkable.
          if (!event.interrupted && event.piForkAnchor)
            currentMsg.piForkAnchor = event.piForkAnchor;
          this.finishMessage(
            currentMsg,
            terminalStatus,
            definedFields({
              context: currentMsg.context,
              effort: event.effort || undefined,
              thinking: event.thinking || undefined,
              forkableSessionId:
                terminalStatus === "done" && !currentMsg.localCommand
                  ? currentMsg.piForkAnchor?.sessionId
                  : undefined,
            }),
          );
          this.cb?.onLeadTerminal?.(this, entry.info.id, currentMsg, !!event.interrupted, true);
          // A turn the model answered while a retry waits (a wake-up, a
          // task's report): the limit is over. That turn saw the cut prompt,
          // so the retry carries on rather than sending it again, and now.
          if (entry.dispatch.hold.kind === "rate_limit_retry" && answered(currentMsg)) {
            entry.dispatch.lastEnvelope = undefined;
            entry.dispatch.hold = {
              ...entry.dispatch.hold,
              until: entry.dispatch.hold.gemini ? entry.dispatch.hold.until : Date.now(),
              envelope: undefined,
            };
          }
        }
        this.finishReply(entry);
        if (event.interrupted && this.projectLink?.role === "worker") this.cb?.onSaveNow?.();
        return;
      }
      if (event.kind === "error") {
        // The error is an event (rendered as a red banner where it
        // happened); appending it to the text as well showed it twice.
        // A late process diagnostic after an already settled turn is not
        // another failed turn. A usage-limit error awaiting retry is not final.
        const activeTurn =
          entry.live.currentMsg || (opening ? !opening.replied : entry.live.lastStreamAt != null);
        const input = entry.turns.input;
        const msg = this.ensureAgentMsg(entry);
        const from = input && this.findMessage(input.id)?.from;
        // Classify before the server announces and persists the recovery mode.
        // The refusal remains in the transcript; only its exact final span is
        // omitted from the progress check. Tools/thinking and earlier text count.
        const retry =
          rateLimit &&
          (activeTurn || entry.dispatch.geminiTurn) &&
          this.dispatcher.isWritable() &&
          !input?.stopped
            ? this.planTurnLimit(entry, rateLimit)
            : undefined;
        const confirmed = !!retry;
        const refusal =
          isolation?.refusalText ??
          (rateLimit && "refusalText" in rateLimit && typeof rateLimit.refusalText === "string"
            ? rateLimit.refusalText
            : undefined);
        const progress = answered(
          msg,
          refusal && msg.content.endsWith(refusal)
            ? msg.content.slice(0, -refusal.length)
            : msg.content,
        );
        if (confirmed && progress) entry.dispatch.lastEnvelope = undefined;
        const recovery =
          isolation && this.dispatcher.handleProcessIsolation(entry, isolation, progress);
        if (recovery?.repeated)
          event = {
            ...event,
            content: event.content + " Automatic retry failed; no further retry will run.",
          };
        const failedWorkerTurn =
          activeTurn &&
          input &&
          !input.stopped &&
          !confirmed &&
          !isRetryPending(entry.dispatch.hold) &&
          this.projectLink?.role === "worker" &&
          !this.projectLink.unreported &&
          isLeadInput(from);
        if (failedWorkerTurn) {
          entry.turns.pendingFailures.push({ inputId: input.id, replyId: msg.id });
        }
        // The model saw the prompt a waiting retry would send: it carries on.
        if (
          !confirmed &&
          !isolation &&
          entry.dispatch.hold.kind === "rate_limit_retry" &&
          answered(msg)
        ) {
          entry.dispatch.lastEnvelope = undefined;
          entry.dispatch.hold = { ...entry.dispatch.hold, envelope: undefined };
        }
        msg.status = "error";
        this.recordResult("failed");
        clearLiveTiming(msg);
        this.recordTerminalContext(entry, msg, event.context, contextPending);
        const { projected } = projectReplyEvent(this.messages, msg, {
          ...event,
          contentOffset: msg.content.length,
        });
        this.touch([msg.id]);
        if (retry) this.cb?.onRateLimit?.(this.id, agentId, retry);
        this.streamed(msg, projected);
        this.finishMessage(msg, "error", definedFields({ context: msg.context }));
        this.cb?.onLeadTerminal?.(
          this,
          entry.info.id,
          msg,
          false,
          !!activeTurn && !confirmed && !recovery?.retry,
        );
        this.finishReply(entry);
        if (failedWorkerTurn) this.cb?.onSaveNow?.();
        return;
      }

      const msg = this.ensureAgentMsg(entry);
      const { owner, projected } = projectReplyEvent(this.messages, msg, event);
      if (owner === msg && event.kind === "compact" && event.context !== undefined) {
        this.updateLastContext(entry, event.context);
      }
      if (owner === msg) this.streamed(msg, projected);
      else this.streamLateToolResult(owner, projected);
    };
  }

  private finishReply(entry: AgentEntry): void {
    entry.live.currentMsg = null;
    entry.dispatch.geminiTurn = undefined;
    this.dispatcher.finishReply(entry);
  }

  private makeAgentEntry(
    info: AgentInfo,
    session: HostSessionHandle,
    handler: AgentEntry["handler"],
    persisted?: Pick<AgentState, "clearCount" | "retiredSessions">,
  ): AgentEntry {
    return {
      info,
      session,
      clearCount: persisted?.clearCount ?? 0,
      retiredSessions:
        persisted?.retiredSessions?.map((retired) => ({
          ...retired,
          ...(retired.acpSessionIds && { acpSessionIds: [...retired.acpSessionIds] }),
        })) ?? [],
      handler,
      live: {
        currentMsg: null,
        activity: null,
        networkWaiting: false,
        context: { resolved: false, revision: 0 },
      },
      dispatch: {
        phase: { kind: "idle" },
        hold: { kind: "none" },
      },
      turns: {
        pendingFailures: [],
      },
    };
  }

  private clearProgressTimer(entry: AgentEntry): void {
    clearTimeout(entry.live.progressTimer);
    entry.live.progressTimer = undefined;
  }

  addAgent(
    name: string,
    model: string,
    avatar: string,
    color: string,
    config: Partial<SessionConfig>,
    account?: string,
    options?: {
      announce?: boolean;
      announceText?: string;
      handoff?: AgentHandoffSeed;
      // Pre-materialized Pi session to resume on first send (aside fork).
      initialSession?: { sessionId: string; sessionFile: string };
    },
  ): AgentInfo {
    const host = this.hostRegistry.get(this.hostId);
    if (!host) throw new Error(`Host not found: ${this.hostId}`);
    if (!host.connected) throw new Error(`Host not connected: ${this.hostId}`);

    const id = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const isDefault = this.agents.size === 0;

    const info: AgentInfo = {
      id,
      name,
      model,
      avatar,
      color,
      isDefault,
      account,
      ...(options?.handoff && { handoff: options.handoff }),
    };
    const selected = this.selectGeminiModel(
      model,
      undefined,
      Boolean(this.aside || config.readOnly),
    );
    const session = host.createSession(id, {
      cwd: this.cwd,
      model,
      ...config,
      ...(options?.initialSession ? { initialSession: options.initialSession } : undefined),
      ...(selected && {
        model: selected.model,
        effort: clampGeminiEffort(selected.model, config.effort),
      }),
      ...(this.aside ? { readOnly: true } : undefined),
      ...this.sessionStorage(),
    });
    const handler = this.attachSession(id, session);

    this.agents.set(id, this.makeAgentEntry(info, session, handler));
    if (options?.announce !== false) {
      this.pushSystemMessage(options?.announceText ?? `${avatar} **${name}** joined the team`);
    }
    return info;
  }

  private attachSession(
    agentId: string,
    session: HostSessionHandle,
  ): (e: StreamEvent, meta?: SessionEventMeta) => void {
    const handler = this.createEventHandler(agentId);
    session.on("event", handler);
    session.on("commands", (cmds: CommandInfo[]) => {
      this.cb?.onCommandsUpdate?.(agentId, cmds);
      this.cb?.onSessionCapabilities?.(this.id, agentId);
    });
    const updateAgent = (transient: boolean) => {
      const entry = this.agents.get(agentId);
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), transient);
    };
    // Publish the first and last clock in a burst; a reconnect always sees the latest.
    let lastProgressSent = -Infinity;
    const publishProgress = () => {
      const entry = this.agents.get(agentId);
      if (entry) entry.live.progressTimer = undefined;
      if (entry?.session !== session || !session.isRunning || entry.live.lastStreamAt == null)
        return;
      lastProgressSent = Date.now();
      updateAgent(true);
    };
    session.on("stream_progress", () => {
      const entry = this.agents.get(agentId);
      if (entry?.session !== session || !session.isRunning) return;
      entry.live.lastStreamAt = Date.now();
      const delay = 5_000 - (entry.live.lastStreamAt - lastProgressSent);
      if (delay <= 0) {
        this.clearProgressTimer(entry);
        publishProgress();
      } else {
        entry.live.progressTimer ??= setTimeout(publishProgress, Math.min(delay, 5_000)).unref();
      }
    });
    session.on("thinking_levels", () => updateAgent(true));
    session.on("effort_preset_cleared", () => updateAgent(false));
    session.on("config_applied", () => updateAgent(false));
    this.dispatcher.attachSession(agentId, session);
    session.on("extension_ui", ({ processGeneration, change }: ExtensionUiEvent) => {
      const entry = this.agents.get(agentId);
      if (
        !entry ||
        entry.session !== session ||
        processGeneration < (entry.live.extensionUi?.processGeneration ?? 0)
      )
        return;
      const event = { workspaceId: this.id, agentId, processGeneration, change };
      entry.live.extensionUi = applyExtensionUi(entry.live.extensionUi, event);
      this.cb?.onExtensionUi?.(event);
    });
    session.on("ui_dialog_request", (dialog: UiDialogRequest) => {
      const normalized = { ...dialog, workspaceId: this.id, agentId };
      this.pendingDialogs.set(
        dialogKey(agentId, normalized.processGeneration, normalized.requestId),
        normalized,
      );
      this.cb?.onUiDialogRequest?.(normalized);
    });
    session.on("ui_dialog_resolved", (dialog: UiDialogRequest) => {
      if (
        !this.pendingDialogs.delete(dialogKey(agentId, dialog.processGeneration, dialog.requestId))
      )
        return;
      this.cb?.onUiDialogResolved?.({
        workspaceId: this.id,
        agentId,
        processGeneration: dialog.processGeneration,
        requestId: dialog.requestId,
      });
    });
    session.on("rateLimit", (info: { rateLimitType?: string; resetsAt?: number }) => {
      this.cb?.onRateLimit?.(this.id, agentId, info);
    });
    session.on("deploy_activity", () => this.cb?.onDeployActivity?.());
    session.on("backgroundTasks", () => {
      if (session.runState === "waiting") this.cb?.onDeployActivity?.();
      this.cb?.onSaveNow?.();
      updateAgent(true);
    });
    session.on("compaction_changed", () => updateAgent(true));
    session.on("wake", () => updateAgent(true));
    session.on("runState", (state: RunState) => {
      const entry = this.agents.get(agentId);
      if (entry) {
        entry.live.runState = state;
        if (state === "working") entry.live.lastStreamAt ??= Date.now();
        else {
          this.clearProgressTimer(entry);
          entry.live.lastStreamAt = undefined;
        }
      }
      if (entry?.turns.input) {
        if (state === "working") delete entry.turns.input.stopped;
        if (state === "waiting" || state === "sleeping") entry.turns.input.waiting = true;
        else delete entry.turns.input.waiting;
      }
      if (state !== "idle") this.cb?.onDeployActivity?.();
      this.cb?.onAgentState?.(this.id, agentId, state);
      // The pending wake-up (and its time) comes and goes with the state.
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
      // A turn a session's abort ended has no terminal event; this is the
      // one signal that the queue may move.
      if (state === "idle" && entry) this.dispatcher.scheduleDequeueLater(entry);
    });
    session.on("activity", (activity: string | null) => {
      const entry = this.agents.get(agentId);
      if (entry) entry.live.activity = activity;
      this.cb?.onAgentActivity?.(this.id, agentId, activity);
    });
    session.on("unhandled", (msg: unknown) => {
      this.cb?.onUnhandled?.(this.id, agentId, msg);
    });
    return handler;
  }

  // Returns the ids of messages dropped with the agent; null if absent.
  removeAgent(agentId: string): string[] | null {
    const entry = this.agents.get(agentId);
    if (!entry) return null;

    this.dispatcher.removingAgent(entry);
    const cleanup = this.releaseSession(agentId, entry);
    this.dispatcher.trackRemovedAgent(agentId, cleanup);
    this.finalizeAbort(entry, false, "user", false);
    this.agents.delete(agentId);
    this.cb?.onCommandsUpdate?.(agentId, []);

    if (entry.info.isDefault && this.agents.size > 0) {
      const first = this.agents.values().next().value!;
      first.info.isDefault = true;
    }
    const dropped = this.dispatcher.moveRemovedAgentQueue(agentId);

    this.pushSystemMessage(`${entry.info.avatar} **${entry.info.name}** left the team`);
    return dropped;
  }

  // Stopped first, detached after: stopping closes the agent's open cards
  // through its own events.
  private releaseSession(agentId: string, entry: AgentEntry): Promise<void> {
    this.clearProgressTimer(entry);
    this.dispatcher.clearTimers(entry);
    const cleanup = (async () => {
      const host = this.hostRegistry.get(this.hostId);
      if (host) await host.destroySession(agentId);
      else if (entry.session.dispose) await entry.session.dispose();
      else entry.session.abort();
      entry.session.removeAllListeners();
    })();
    return this.cb?.trackCleanup?.(cleanup) ?? cleanup;
  }

  // The workspace is being deleted: stop every session and let the host
  // forget it, without starting anything still queued.
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all(
      [...this.agents].map(([agentId, entry]) => this.releaseSession(agentId, entry)),
    );
    this.agents.clear();
  }

  setDefaultAgent(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;

    for (const a of this.agents.values()) {
      a.info.isDefault = a.info.id === agentId;
    }
    return true;
  }

  resolveAgent(target?: string): AgentEntry | null {
    if (target) {
      for (const entry of this.agents.values()) {
        if (entry.info.id === target || entry.info.name === target) {
          return entry;
        }
      }
      return null;
    }
    for (const entry of this.agents.values()) {
      if (entry.info.isDefault) return entry;
    }
    const first = this.agents.values().next();
    return first.done ? null : first.value;
  }

  // A slash command handled here answers locally; other commands go to the backend.
  private tryHandleCommand(text: string, agent: AgentEntry): CommandOutcome | Promise<string> {
    if (text === "/usage" || text === "/cost") {
      return (
        agent.session
          .getUsageInfo?.()
          .then((data) => (data ? formatUsageInfo(data) : NO_ACTIVE_SESSION)) ?? NO_ACTIVE_SESSION
      );
    }
    if (text === "/context") {
      return formatContextUsage(this.lastContext(agent), agent.info.model);
    }
    if (text === "/effort" || text.startsWith("/effort ")) {
      return this.handleEffortCommand(text.slice("/effort".length).trim(), agent);
    }
    if (text === "/model" || text.startsWith("/model ")) {
      return this.handleModelCommand(text.slice("/model".length).trim(), agent);
    }
    if (text === "/fast" || text.startsWith("/fast ")) {
      return this.handleFastCommand(text.slice("/fast".length).trim(), agent);
    }
    if (text === "/goal" || text.startsWith("/goal ")) return "/goal is disabled.";
    return null;
  }

  private handleFastCommand(arg: string, agent: AgentEntry): string {
    const model = agent.info.model;
    const name = agent.info.name;
    if (!supportsFastMode(model) || !agent.session.setFastMode) {
      return `**${name}** (${model}) does not support fast mode.`;
    }
    const current = Boolean(agent.session.getState().config.fast);
    const want = arg === "" ? !current : arg.toLowerCase();
    if (want !== true && want !== false && want !== "on" && want !== "off") {
      return `Usage: \`/fast [on|off]\` — fast mode in this session for **${name}** is currently **${current ? "on" : "off"}**.`;
    }
    const on = want === true || want === "on";
    if (on === current) {
      return `Fast mode in this session for **${name}** is already **${on ? "on" : "off"}**.`;
    }
    agent.session.setFastMode(on);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    const cost = on ? " Faster responses at higher usage." : "";
    return `Fast mode in this session for **${name}** turned **${on ? "on" : "off"}**.${cost} ${this.appliesWhen(agent)}`;
  }

  private canSwitchBackend(agent: AgentEntry, state: SessionState): boolean {
    return (
      this.messagesLoaded &&
      !!this.hostRegistry.get(this.hostId)?.replaceSession &&
      (state.config.backend === "codex" || state.config.backend === "pi") &&
      this.agentState(agent) === "idle" &&
      !this.dispatcher.dispatchHeld(agent) &&
      !this.dispatcher.held(agent) &&
      !agent.live.currentMsg &&
      !agent.turns.input &&
      !agent.turns.delivered &&
      !state.sessionId &&
      !state.sessionFile &&
      !state.usage.turns &&
      !this.dispatcher.hasActiveForAgent(agent.info.id) &&
      !this.messages.some(
        (m, index) =>
          m.queuedFor === agent.info.id ||
          (m.kind === "agent" &&
            m.agentId === agent.info.id &&
            !m.localCommand &&
            !isLegacyLocalCommandReply(this.messages[index - 1], m)),
      )
    );
  }

  private planTurnLimit(
    entry: AgentEntry,
    limit: WorkspaceRateLimit,
  ): WorkspaceRateLimit | undefined {
    const now = Date.now();
    const resetsAt = limit.resetsAt;
    const future = resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt * 1000 > now;
    const unavailable = limit.rateLimitType === "ultra_unavailable";
    if (!future && !unavailable) return;
    const pools = this.cb?.geminiPools;
    if (pools) {
      const config = entry.session.getState().config;
      const physical = entry.dispatch.geminiTurn?.physicalModel ?? config.model;
      const logical = entry.dispatch.geminiTurn?.logicalModel ?? entry.info.model;
      if (physical) {
        if (unavailable) pools.unavailable(physical);
        else if (future)
          pools.exhausted(physical, resetsAt * 1000, limit.rateLimitType === "ultra_cooldown");
      }
      if (sharedGeminiSlug(logical)) {
        if (this.isArchived || this.leadOutage || entry.info.model !== logical) return;
        const route = this.selectGeminiModel(logical, physical, config.readOnly);
        if (!route || (route.model === physical && route.retryAt === undefined)) return;
        return { turnFinal: true, geminiRetry: { model: route.model, at: route.retryAt ?? now } };
      }
    }
    if (future) return { resetsAt, turnFinal: true };
  }

  private selectGeminiModel(logicalModel: string, preferredPhysical?: string, readOnly?: boolean) {
    return this.cb?.geminiPools?.select(
      logicalModel,
      preferredPhysical,
      readOnly && logicalModel.startsWith("google-ai-ultra/") ? "google-ai-ultra" : undefined,
    );
  }

  private handleModelCommand(arg: string, agent: AgentEntry): string {
    const { name, model: current } = agent.info;
    const state = agent.session.getState();
    const backend =
      state.config.backend === "pi" || state.config.backend === "codex"
        ? state.config.backend
        : backendForModel(current);
    const canSwitchBackend = this.canSwitchBackend(agent, state);
    const catalog: ModelOption[] = this.cb?.modelOptions?.() ?? [
      ...MODEL_OPTIONS,
      ...(agent.session.getAvailableModels?.() ?? [])
        .filter((m) => !MODEL_OPTIONS.some((preset) => preset.id === m.id))
        .map((m) => ({ id: m.id, label: m.name ?? m.id, backend: "pi" as const })),
    ];
    const choices = canSwitchBackend ? catalog : catalog.filter((m) => m.backend === backend);
    const label = (id: string) => choices.find((m) => m.id === id)?.label ?? id;
    if (!arg) {
      return [
        `**${name}** runs on **${label(current)}** (\`${current}\`).`,
        `Available: ${choices.map((m) => (m.id === current ? `**${m.id}**` : `\`${m.id}\``)).join(" · ")}`,
        "",
        canSwitchBackend
          ? "Use `/model <id>` to switch, including to another backend before the first turn."
          : "Use `/model <id>` to switch; the conversation carries over.",
      ].join("\n");
    }
    const next = arg;
    if (next === current) return `**${name}** already runs on **${label(current)}**.`;
    const target = catalog.find((m) => m.id === next);
    const nextBackend = target?.backend ?? backendForModel(next);
    const crossesBackend = backend !== nextBackend;
    if (crossesBackend && !canSwitchBackend) {
      const [kind, of] = {
        pi: ["Pi session", "Pi"],
        codex: ["Codex thread", "Codex"],
      }[backend];
      return `**${name}** cannot move to \`${next}\`: a ${kind} continues only on a ${of} model.`;
    }
    if (crossesBackend && !target) return `\`${next}\` is not in the model list.`;
    if (!crossesBackend && !agent.session.setModel) {
      return `**${name}** cannot switch models; add an agent on \`${next}\` instead.`;
    }

    const declared = crossesBackend
      ? effortLevelsForModel(next, catalog)
      : this.effortLevels(agent, next);
    const effort = state.config.effort;
    const fallback = target?.effort ?? target?.defaultEffort ?? defaultEffortForModel(next);
    const keep =
      effort && declared?.includes(effort)
        ? effort
        : fallback && declared?.includes(fallback) !== false
          ? fallback
          : undefined;
    const fast = Boolean(state.config.fast) && supportsFastMode(next);
    const selected = this.selectGeminiModel(next, undefined, state.config.readOnly);
    const physical = selected?.model ?? next;
    const physicalEffort = selected
      ? clampGeminiEffort(physical, keep, agent.session.getAvailableThinkingLevels?.(physical))
      : keep;
    if (crossesBackend) {
      const host = this.hostRegistry.get(this.hostId);
      if (!host?.connected || !host.replaceSession) return `Host not connected: ${this.hostId}`;
      const session = host.replaceSession(agent.info.id, {
        ...state.config,
        ...(nextBackend === "pi" && this.cb?.piConfig?.()),
        backend: nextBackend,
        model: physical,
        effort: physicalEffort,
        fast,
        ...this.sessionStorage(),
      });
      this.clearProgressTimer(agent);
      this.dispatcher.clearTimers(agent);
      agent.session = session;
      agent.handler = this.attachSession(agent.info.id, session);
      agent.live.runState = undefined;
      agent.live.activity = null;
      this.cb?.onSessionReplaced?.(this, session);
      this.cb?.onCommandsUpdate?.(agent.info.id, session.getCommands?.() ?? []);
    } else {
      agent.session.setModel!(physical, physicalEffort, fast);
    }
    agent.info.model = next;
    if (agent.dispatch.hold.kind === "rate_limit_retry" && agent.dispatch.hold.gemini) {
      this.dispatcher.dropRetry(agent);
      this.dispatcher.scheduleDequeueLater(agent);
    }
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    const known = choices.some((m) => m.id === next);
    return [
      `**${name}** moves from ${label(current)} to **${label(next)}**${crossesBackend ? "." : "; the conversation carries over."} ${this.appliesWhen(agent)}`,
      ...(known
        ? []
        : [
            "",
            `\`${next}\` is not in the model list: if the CLI does not know it, the next turn fails.`,
          ]),
    ].join("\n");
  }

  private effortLevels(agent: AgentEntry, model: string) {
    if (model === agent.info.model && sharedGeminiSlug(model))
      model = agent.session.routedModel ?? agent.session.getState().config.model ?? model;
    return (
      agent.session.getAvailableThinkingLevels?.(model) ??
      effortLevelsForModel(model, this.cb?.modelOptions?.())
    );
  }

  private effortAvailabilityProblem(agent: AgentEntry, model: string): string | undefined {
    const levels = this.effortLevels(agent, model);
    if (!levels) return `Effort levels for ${model} are not yet known.`;
    if (levels.length === 0) {
      return `**${agent.info.name}** (${model}) does not support effort levels.`;
    }
    return undefined;
  }

  private handleEffortCommand(arg: string, agent: AgentEntry): string {
    const model = agent.info.model;
    const unavailable = this.effortAvailabilityProblem(agent, model);
    if (unavailable) return unavailable;
    const levels = this.effortLevels(agent, model)!;

    const current = agent.session.getState().config.effort;
    const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");

    if (!arg) {
      return [
        `**${agent.info.name}** (${model})`,
        `Effort: ${current ?? "*(default)*"}`,
        `Available: ${levelList}`,
        "",
        "Use `/effort <level>` to change it.",
      ].join("\n");
    }

    const level = arg.toLowerCase();
    if (!levels.includes(level)) {
      return `Invalid effort level \`${arg}\` for ${model}. Available: ${levelList}`;
    }
    if (level === current) {
      return `Effort for **${agent.info.name}** is already **${level}**.`;
    }
    const problem = this.applyEffortChange(agent, level);
    if (problem) return problem;
    return `Effort for **${agent.info.name}** set to **${level}**${current ? ` (was ${current})` : ""}. ${this.appliesWhen(agent)}`;
  }

  private applyEffortChange(agent: AgentEntry, level: string): string | undefined {
    const model = agent.info.model;
    const unavailable = this.effortAvailabilityProblem(agent, model);
    if (unavailable) return unavailable;
    const levels = this.effortLevels(agent, model)!;
    if (!levels.includes(level)) {
      const current = agent.session.getState().config.effort;
      const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");
      return `Invalid effort level \`${level}\` for ${model}. Available: ${levelList}`;
    }
    if (!agent.session.setEffort) {
      return `**${agent.info.name}** does not support changing the effort level.`;
    }
    agent.session.setEffort(level);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    return undefined;
  }

  setAgentEffort(agentId: string, effort: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error("Agent not found");
    const level = effort.trim().toLowerCase();
    if (!level) throw new Error("Invalid effort level");
    if (level === agent.session.getState().config.effort) return;
    const problem = this.applyEffortChange(agent, level);
    if (problem) throw new Error(problem);
  }

  private appliesWhen(agent: AgentEntry): string {
    const state = this.agentState(agent);
    return agent.session.optionsPending && (state === "waiting" || state === "sleeping")
      ? `Applies once **${agent.info.name}** has no background work or pending wake-up.`
      : "Applies from the next message.";
  }

  async sendMessage(
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string; path: string }>,
    quote?: MessageQuote,
    onAccepted?: () => void,
    quoteSource?: QuoteSource,
  ): Promise<void> {
    this.dispatcher.assertWritable();
    let resolvedTarget = target;
    let cleanContent = content;
    const mentionMatch = content.match(/(?:^|\s)@(\S+)/);
    if (mentionMatch) {
      if (!resolvedTarget) resolvedTarget = mentionMatch[1];
      cleanContent = content.replace(/(?:^|\s)@\S+\s*/, " ").trim();
    }

    const agent = this.resolveAgent(resolvedTarget);
    if (!agent)
      throw new Error(resolvedTarget ? `Agent not found: ${resolvedTarget}` : "No default agent");

    // A prompt must enter the queue before a later /model can test for an empty session.
    const command = this.tryHandleCommand(cleanContent.trim(), agent);
    const cmdResult = command instanceof Promise ? await command : command;
    if (cmdResult !== null) {
      const userMsg = makeUserMessage(content, "done");
      this.pushMessage(userMsg);

      const agentMsg = this.makeAgentMsg(agent.info.id);
      agentMsg.content = cmdResult;
      agentMsg.status = "done";
      agentMsg.localCommand = true;
      clearLiveTiming(agentMsg);
      this.pushMessage(agentMsg);
      this.finished(agentMsg, "done", cmdResult);
      const text = cleanContent.trim();
      if (/^\/fast(?: |$)|^\/(?:model|effort) +\S/.test(text)) this.cb?.onSaveNow?.();
      onAccepted?.();
      return;
    }

    const msgImages = images?.map(({ name, url }) => ({ name, url }));

    let prompt = cleanContent;
    let forwardRef: ForwardRef | undefined;
    if (quote?.sources?.length) {
      prompt = formatAsideQuotePrompt({
        anchorPreview: quote.anchorPreview ?? "",
        anchorAuthor: quote.anchorAuthor,
        anchorStale: quote.anchorStale,
        sources: quote.sources,
        recipient: { id: agent.info.id, name: agent.info.name, model: agent.info.model },
        userText: cleanContent,
      });
      forwardRef = {
        messageId: quote.messageId || quote.sources[0].messageId,
        ...(quote.workspaceId && { workspaceId: quote.workspaceId }),
        ...(quote.asideId && { asideId: quote.asideId }),
        ...(quote.anchorMessageId && { anchorMessageId: quote.anchorMessageId }),
        sources: quote.sources.map((s) => ({
          agentName: s.agentName,
          ...(s.agentAvatar !== undefined && { agentAvatar: s.agentAvatar }),
          messageId: s.messageId,
          ...(s.contextMode !== undefined && { contextMode: s.contextMode }),
        })),
        fromAgent: quote.sources.length === 1 ? quote.sources[0].agentName : "Aside",
        fromAvatar: quote.sources[0]?.agentAvatar ?? "",
        preview:
          quote.sources.length === 1
            ? clipAsidePreview(quote.sources[0].content, 80)
            : quote.sources
                .map((s) => `${s.agentName}: ${clipAsidePreview(s.content, 60)}`)
                .join(" | "),
      };
    } else if (quote) {
      const sourceId = quote.workspaceId;
      let provenance: string;
      if (sourceId && sourceId !== this.id) {
        const author =
          quoteSource?.agent ??
          this.quoteAuthorFallback(quote, quoteSource?.sessionName || "Another session");
        forwardRef = {
          ...makeForwardRef(quote.messageId, author, quote.content),
          workspaceId: sourceId,
          ...(quote.asideId && { asideId: quote.asideId }),
          ...(quote.anchorMessageId && { anchorMessageId: quote.anchorMessageId }),
        };
        provenance = quoteProvenance(sourceId, quoteSource);
      } else {
        const author = this.authorOf(this.findMessage(quote.messageId) ?? quote);
        forwardRef = {
          ...makeForwardRef(quote.messageId, author, quote.content),
          ...(quote.asideId && { asideId: quote.asideId }),
          ...(quote.anchorMessageId && { anchorMessageId: quote.anchorMessageId }),
        };
        provenance = author.name;
      }
      prompt = `[Quoted from ${provenance}]:\n${quote.content}\n\n${prompt}`;
    }
    const preparedAttachments = images?.length
      ? prepareSessionAttachments(agent.session, images, this.storage?.uploadsDir)
      : undefined;
    const attachmentIds = preparedAttachments?.attachmentIds;
    if (preparedAttachments?.promptPrefix) {
      prompt = `${preparedAttachments.promptPrefix}${prompt || "Please look at the attached image(s)."}`;
    }

    await this.dispatcher.admitManual(
      agent,
      content,
      prompt,
      {
        images: msgImages?.length ? msgImages : undefined,
        forwardRef,
        quote,
        attachmentIds,
      },
      !cleanContent.trimStart().startsWith("/"),
      onAccepted,
    );
  }

  pushAsideDivider(divider: AsideDividerMeta): Message {
    const names = divider.advisorNames.join(" · ");
    const content =
      divider.kind === "parallel"
        ? `${names} · blind parallel`
        : `${names} joined · read ${divider.priorCount ?? 0} above`;
    const msg: Message = {
      id: genId("msg"),
      kind: "system",
      agentId: null,
      content,
      timestamp: Date.now(),
      status: "done",
      asideDivider: divider,
    };
    this.touch([msg.id]);
    this.pushMessage(msg);
    return msg;
  }

  async sendAsideFanout(
    content: string,
    targets: Array<{
      agentId: string;
      prompt: string;
      included: string[];
      attachmentIds?: string[];
    }>,
    onAccepted?: () => void,
  ): Promise<{ failedTargets: Array<{ agentId: string; error: string }> }> {
    this.dispatcher.assertWritable();
    if (!targets.length) throw new Error("No target advisors specified");
    const resolved = targets.map((t) => {
      const agent = this.agents.get(t.agentId);
      if (!agent) throw new Error(`Agent not found: ${t.agentId}`);
      return { agent, ...t };
    });
    const fanout = genId("fanout");
    // Target 0 alone first: its failure throws. Later failures are collected
    // in failedTargets, whether thrown synchronously below or rejected.
    const sends: Promise<void>[] = [];
    const sendAgentIds: string[] = [];
    const failedTargets: Array<{ agentId: string; error: string }> = [];
    const first = resolved[0];
    sends.push(
      this.dispatcher.admitManual(
        first.agent,
        content,
        first.prompt,
        {
          aside: { fanout, index: 0, included: first.included },
          ...(first.attachmentIds?.length ? { attachmentIds: first.attachmentIds } : undefined),
        },
        false,
        onAccepted,
      ),
    );
    sendAgentIds.push(first.agentId);
    for (let index = 1; index < resolved.length; index++) {
      const t = resolved[index];
      try {
        sends.push(
          this.dispatcher.admitManual(
            t.agent,
            content,
            t.prompt,
            {
              aside: { fanout, index, included: t.included },
              ...(t.attachmentIds?.length ? { attachmentIds: t.attachmentIds } : undefined),
            },
            false,
          ),
        );
        sendAgentIds.push(t.agentId);
      } catch (error) {
        failedTargets.push({
          agentId: t.agentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const settled = await Promise.allSettled(sends);
    for (let index = 0; index < settled.length; index++) {
      const outcome = settled[index];
      if (outcome.status !== "rejected") continue;
      if (index === 0) throw outcome.reason;
      failedTargets.push({
        agentId: sendAgentIds[index],
        error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
      });
    }
    return { failedTargets };
  }

  private replaceSteeredReply(entry: AgentEntry, msg: Message): void {
    const agentId = entry.info.id;
    const current = entry.live.currentMsg;
    if (current && !current.content.trim() && !current.events?.length) {
      // Read with the prompt, before any output: the empty reply goes.
      this.messages = this.messages.filter((m) => m !== current);
      if (entry.turns.input)
        entry.turns.input.replies = entry.turns.input.replies.filter((id) => id !== current.id);
      this.cb?.onMessageRemoved?.(this.id, current.id);
    } else if (current) {
      this.settle(current);
    }
    // The model has seen every prompt so far: a usage limit from here on
    // is retried by carrying on, not by sending one of them again.
    if (!isRetryPending(entry.dispatch.hold)) entry.dispatch.lastEnvelope = undefined;
    if (!msg.from) entry.turns.pendingFailures = [];
    entry.turns.input = { id: msg.id, replies: [] };
    if (msg.from) entry.turns.delivered = entry.turns.input;
    entry.live.currentMsg = this.makeAgentMsg(agentId);
    entry.turns.input.replies.push(entry.live.currentMsg.id);
    this.pushMessage(entry.live.currentMsg);
  }

  // Who wrote a message, for quotes and forwards.
  private authorOf(msg: Pick<Message, "agentId" | "from">): { name: string; avatar: string } {
    const agent = msg.agentId ? this.agents.get(msg.agentId) : undefined;
    return agent?.info ?? this.quoteAuthorFallback(msg);
  }

  private quoteAuthorFallback(
    msg: Pick<Message, "agentId" | "from">,
    sourceSession?: string,
  ): { name: string; avatar: string } {
    if (msg.from) return { name: originLabel(msg.from), avatar: "◆" };
    if (sourceSession && msg.agentId !== null) return { name: sourceSession, avatar: "◆" };
    return { name: "User", avatar: "👤" };
  }

  deliver(text: string, from: MessageOrigin, prompt: string): "sent" | "queued" | "steered" {
    return this.dispatcher.deliver(text, from, prompt);
  }

  private beginDispatchTurn(entry: AgentEntry, envelope: PromptEnvelope): void {
    if (entry.live.currentMsg) this.settle(entry.live.currentMsg);
    entry.live.currentMsg = null;
    entry.live.lastStreamAt = undefined;
    entry.live.retryLabel = undefined;
    const caps = sessionCapabilities(entry.session);
    // Standalone compaction on backends where `/compact` is not a model turn
    // does not clear the preceding turn's failure.
    const standaloneCompact =
      caps.standaloneCompactPreservesFailure &&
      envelope.panelContext === undefined &&
      /^\/compact(?:\s|$)/.test(envelope.text.trim());
    this.beganTurn(entry, !standaloneCompact);
  }

  findMessage(id: string): Message | undefined {
    return this.messages.find((msg) => msg.id === id);
  }

  findRecoveryInput(reportId: string): Message | undefined {
    return this.dispatcher.findRecoveryInput(reportId);
  }

  settleRecoveryOnHold(row: Message, restoring: boolean): void {
    this.dispatcher.settleRecoveryOnHold(row, restoring);
  }

  finishBatchedRow(id: string, status: "done" | "outcome_unknown"): void {
    this.dispatcher.finishBatchedRow(id, status);
  }

  resolveQueuedReport(
    row: Message,
    status: "done" | "error" | "outcome_unknown",
    errorMessage?: string,
  ): void {
    this.dispatcher.resolveQueuedReport(row, status, errorMessage);
  }

  recoveryAvailability(agentId: string): "unavailable" | "blocked" | "ready" {
    return this.dispatcher.recoveryAvailability(agentId);
  }

  startRecovery(
    agentId: string,
    reportId: string,
    text: string,
    recovery: NonNullable<PromptEnvelope["recovery"]>,
  ): void {
    this.dispatcher.startRecovery(agentId, reportId, text, recovery);
  }

  ensureReportQueued(
    id: string,
    agentId: string,
    envelope: PromptEnvelope,
    from: MessageOrigin,
    content: string,
  ): Message {
    return this.dispatcher.ensureReportQueued(id, agentId, envelope, from, content);
  }

  settleStartingOnRestore(): void {
    this.dispatcher.settleStartingOnRestore();
  }

  settlePlainDispatchingOnRestore(): void {
    this.dispatcher.settlePlainDispatchingOnRestore();
  }

  recoverDispatchingReport(
    msg: Message,
    commit: (settle: () => void) => Promise<void>,
    probe = true,
  ): Promise<void> {
    return this.dispatcher.recoverDispatchingReport(msg, commit, probe);
  }

  private sessionStorage(): Partial<SessionConfig> {
    return { ...this.storage, workspaceId: this.id, normalizedCwd: this.normalizedCwd };
  }

  get hasPendingDialogs(): boolean {
    return this.pendingDialogs.size > 0;
  }

  getExtensionUi(): ExtensionUiSnapshot[] {
    return [...this.agents.values()].flatMap((entry) =>
      entry.live.extensionUi ? [entry.live.extensionUi] : [],
    );
  }

  getPendingDialogs(): UiDialogRequest[] {
    return [...this.pendingDialogs.values()];
  }

  respondToUiDialog(
    agentId: string,
    generation: number,
    requestId: string,
    response: UiDialogResponse,
  ) {
    if (!this.pendingDialogs.has(dialogKey(agentId, generation, requestId))) return "not_found";
    return (
      this.agents.get(agentId)?.session.respondToUiDialog?.(requestId, response) ?? "not_found"
    );
  }

  async seal(): Promise<void> {
    this.disposed = true;
    this.dispatcher.seal();
    await Promise.allSettled(
      [...this.agents].map(async ([agentId, entry]) => {
        await this.releaseSession(agentId, entry);
        this.finalizeAbort(entry, true, "user", false);
      }),
    );
    this.cb?.onSaveNow?.();
  }

  dequeueNext(agentId: string): void {
    this.dispatcher.dequeueNext(agentId);
  }

  pauseAgent(agentId: string, until: number, retry = false): void {
    this.dispatcher.pauseAgent(agentId, until, retry);
  }

  endPause(agentId: string): void {
    this.dispatcher.endPause(agentId);
  }

  retryLast(agentId: string): boolean {
    return this.dispatcher.retryLast(agentId);
  }

  postSystemMessage(content: string): void {
    this.pushSystemMessage(content);
  }

  promoteQueuedToCurrentTurn(messageId: string, expectedTurnId: string): boolean {
    return this.dispatcher.promoteQueuedToCurrentTurn(messageId, expectedTurnId);
  }

  cancelQueued(messageId: string, evenSteered: boolean | "unclaimed" = false): boolean {
    return this.dispatcher.cancelQueued(messageId, evenSteered);
  }

  cancelSubagent(agentId: string, taskId: string): Promise<void> {
    const entry = this.agents.get(agentId);
    if (!entry) throw new Error(`Agent not found: ${agentId}`);
    if (!entry.session.stopTask) throw new Error("This backend does not support stopping tasks");
    return entry.session.stopTask(taskId);
  }

  isNetworkWaiting(agentId: string): boolean {
    return this.agents.get(agentId)?.live.networkWaiting ?? false;
  }

  // Recovery is stoppable, but is not a running turn and does not hold dispatch.
  setNetworkWaiting(agentId: string, waiting: boolean): void {
    const entry = this.agents.get(agentId);
    if (!entry || entry.live.networkWaiting === waiting) return;
    entry.live.networkWaiting = waiting;
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
  }

  abortAgent(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    this.cb?.onLeadStop?.(this, agentId);
    this.abortEntry(entry, "user");
    if (this.projectLink?.role === "worker") this.cb?.onSaveNow?.();
  }

  abortAll(by: "user" | "restart" | "lead" = "user"): void {
    if (by === "user") this.cb?.onLeadStop?.(this);
    for (const entry of this.agents.values()) this.abortEntry(entry, by);
    if (by === "user" && this.projectLink?.role === "worker") this.cb?.onSaveNow?.();
  }

  private abortEntry(entry: AgentEntry, by: NonNullable<TurnInput["stopped"]>): void {
    const busy = this.hasWork(entry);
    if (by !== "restart")
      this.dispatcher.cancelOpeningPrompt(
        entry,
        by === "lead" ? "Cancelled by project lead" : "Cancelled by user",
      );
    if (busy && entry.turns.input) entry.turns.input.stopped = by;
    entry.live.abortingBy = by;
    try {
      entry.session.abort();
    } finally {
      entry.live.abortingBy = undefined;
    }
    this.finalizeAbort(entry, busy, by);
  }

  // A turn, background task or wake-up that a stop would cut short.
  private hasWork(entry: AgentEntry): boolean {
    return (
      entry.dispatch.phase.kind === "opening" ||
      entry.live.currentMsg?.status === "streaming" ||
      this.agentState(entry) !== "idle"
    );
  }

  // Stop the running turns and nothing else: background tasks and pending
  // wake-ups go on. A Stop the backend cannot take as an interrupt stops by
  // abort: a second one while the first is unanswered (the SDK's request has
  // no timeout), or one while the process is still starting.
  async interruptAgent(agentId: string): Promise<void> {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    this.cb?.onLeadStop?.(this, agentId);
    this.dispatcher.dropRetry(entry);
    const session = entry.session;
    const opening = this.dispatcher.opening(entry);
    if (
      !session.interrupt ||
      session.interruptPending ||
      (opening && (!session.isRunning || !opening.writeClaimed))
    ) {
      this.abortAgent(agentId);
      return;
    }
    this.settleStale(entry);
    const inputBefore = entry.turns.input;
    const msgBefore = entry.live.currentMsg?.id;
    if (this.projectLink?.role === "worker") {
      // Pi can stop before producing any result, and Codex can emit unread steers
      // before its interrupted result. Fence the user stop before the call while
      // leaving queued Lead messages intact.
      entry.turns.pendingFailures = [];
      if (session.isRunning && inputBefore) inputBefore.stopped = "user";
      this.cb?.onSaveNow?.();
    }
    if (
      session.isRunning &&
      !(await session.interrupt()) &&
      session.isRunning &&
      entry.turns.input === inputBefore &&
      entry.live.currentMsg?.id === msgBefore
    ) {
      this.abortAgent(agentId);
    }
  }

  async interruptAll(): Promise<void> {
    await Promise.all([...this.agents.keys()].map((id) => this.interruptAgent(id)));
  }

  // Drops an agent's pending wake-up; null once dropped, else why not.
  cancelWake(agentId: string): string | null {
    const entry = this.agents.get(agentId);
    if (!entry?.session.cancelWake) return "No wake-up to cancel";
    const refused = entry.session.cancelWake();
    if (refused) return refused;
    if (entry.turns.input) entry.turns.input.stopped = "user";
    entry.turns.pendingFailures = [];
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    return null;
  }

  private finalizeAbort(
    entry: AgentEntry,
    busy: boolean,
    by: "user" | "restart" | "lead" = "user",
    scheduleDequeue = true,
  ): void {
    if (busy && entry.turns.input) entry.turns.input.stopped = by;
    if (by !== "restart") {
      entry.turns.pendingFailures = [];
      this.dispatcher.dropRetry(entry);
    }
    // A graceful restart settles an aside reply as outcome_unknown (never
    // done) so a queued follow-up keeps anchor context, attachments, and
    // carry-forward; root workspaces keep the done settlement untouched.
    const staleStatus: MessageStatus = by === "restart" && this.aside ? "outcome_unknown" : "done";
    if (entry.live.currentMsg && entry.live.currentMsg.status === "streaming") {
      entry.live.currentMsg.content = withInterrupted(entry.live.currentMsg.content);
      this.settle(entry.live.currentMsg, staleStatus);
    }
    entry.live.currentMsg = null;
    this.settleStale(entry, staleStatus);
    this.endedTurn(entry);
    if (scheduleDequeue && !this.disposed) this.dispatcher.scheduleDequeueLater(entry);
  }

  private retireContext(entry: AgentEntry): void {
    const state = entry.session.getState();
    const backend = state.config.backend ?? backendForModel(entry.info.model);
    const sessionId = state.sessionId || null;
    const sessionFile = state.sessionFile || null;
    const lastPromptTokens = this.lastContext(entry)?.tokens ?? null;
    const evidence = inspectSessionFileEvidence(sessionFile);
    const acpIds: string[] = [...evidence.previousAcpSessionIds];
    if (backend === "pi" && sessionId && this.storage) {
      try {
        const layout = yaatLayout(this.storage.dataDir);
        const registry = readAcpBindings(layout.acpSessionRegistry, layout.root);
        const current = registry.status === "ok" ? registry.bindings.get(sessionId) : undefined;
        if (current) acpIds.push(current);
      } catch {
        // Clearing stays available when the external ACP registry is unreadable.
      }
    }
    const acpSessionIds = [...new Set(acpIds.filter((id) => ACP_SESSION_ID.test(id)))];
    entry.clearCount++;
    if (!evidence.materialized && acpSessionIds.length === 0) return;
    const retired: RetiredAgentSession = {
      id: genId("epoch"),
      backend,
      model: entry.info.model || state.config.model || null,
      physicalModel: state.config.model || null,
      sessionId,
      sessionFile,
      ...(acpSessionIds.length > 0 && { acpSessionIds }),
      clearedAt: Date.now(),
      lastPromptTokens,
    };
    entry.retiredSessions = [retired, ...entry.retiredSessions].slice(0, MAX_RETIRED_SESSIONS);
  }

  clearContext(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    if (this.dispatcher.dispatchHeld(entry)) return false;
    if (this.hasWork(entry) && entry.turns.input) entry.turns.input.stopped = "user";
    entry.turns.pendingFailures = [];
    this.dispatcher.dropRetry(entry);
    this.retireContext(entry);
    if (entry.session.resetContext) entry.session.resetContext();
    else {
      entry.session.abort();
      entry.session.sessionId = null;
    }
    entry.session.usage = emptyUsage();
    this.settleStale(entry);
    this.updateLastContext(entry, undefined);
    this.pushSystemMessage(`${entry.info.avatar} **${entry.info.name}** context cleared`, {
      agentId,
    });
    return true;
  }

  private agentState(a: AgentEntry): RunState {
    return a.live.runState ?? a.session.runState ?? (a.session.isRunning ? "working" : "idle");
  }

  agentInfo(a: AgentEntry): AgentRuntimeInfo {
    const state = a.session.getState();
    const context = this.lastContext(a);
    const effectiveEffort = a.session.effectiveEffort;
    return {
      ...a.info,
      steerTurnId: this.dispatcher.steerTurnId(a),
      ...definedFields({
        canSwitchBackend: this.canSwitchBackend(a, state),
        busy: a.session.isRunning || a.dispatch.phase.kind === "opening",
        networkWaiting: a.live.networkWaiting,
        retryPending: isRetryPending(a.dispatch.hold),
        state: this.agentState(a),
        activity: a.live.activity,
        lastStreamAt: a.live.lastStreamAt ?? undefined,
        compacting: a.session.isCompacting || undefined,
        retryLabel: a.live.retryLabel || undefined,
        effort: state.config.effort ?? null,
        effectiveEffort: effectiveEffort || undefined,
        effortLevels: this.effortLevels(a, a.info.model) ?? [],
        fast: Boolean(state.config.fast),
        backgroundTasks: a.session.backgroundTaskList ?? [],
        forkableSessionId: this.forkableSessionId(a, state),
        context,
        wake: a.session.wake ?? null,
      }),
    };
  }

  // Admission probe sharing agentInfo logic; allowArchived for sendAside's
  // load-before-unarchive, while the projection keeps archived null.
  forkableSessionIdFor(a: AgentEntry, opts?: { allowArchived?: boolean }): string | null {
    return this.forkableSessionId(a, a.session.getState(), opts);
  }

  // Forkable when the agent is an idle Pi session on a valid on-disk JSONL
  // file and nothing of its is queued or in flight.
  private forkableSessionId(
    a: AgentEntry,
    state: SessionState,
    opts?: { allowArchived?: boolean },
  ): string | null {
    // Archived (unless allowed) is never forkable, regardless of residency.
    if (this.aside || !this.messagesLoaded || (!opts?.allowArchived && this.isArchived))
      return null;
    if (state.config.backend !== "pi") return null;
    if (a.session.isRunning || a.live.currentMsg) return null;
    if (a.dispatch.phase.kind !== "idle") return null;
    if (this.agentState(a) !== "idle") return null;
    if (isRetryPending(a.dispatch.hold)) return null;
    if (a.turns.input?.stopped) return null;
    if (!state.sessionId || !state.sessionFile) return null;
    if (
      this.messages.some(
        (m) =>
          m.queuedFor === a.info.id &&
          (m.status === "queued" || m.status === "starting" || m.status === "dispatching"),
      )
    )
      return null;
    const nativeSession = { id: state.sessionId, file: state.sessionFile };
    if (probeSessionLeafId(nativeSession, this.cwd, { cached: !opts?.allowArchived }) === null)
      return null;
    return state.sessionId;
  }

  // Undefined hides occupancy for fresh, cleared, and archived histories.
  // Null is an explicitly unknown backend boundary: both it and compaction
  // stop the search so older occupancy never resurfaces.
  private lastContext(a: AgentEntry): ContextUsage | null | undefined {
    if (this.isArchived || !this.messagesLoaded) return undefined;
    if (a.live.context.resolved) return a.live.context.value;
    let found: ContextUsage | null | undefined;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.agentId !== a.info.id) continue;
      // Older clear markers carried context: null. They mean absent, not an
      // unknown turn boundary, regardless of what older messages recorded.
      if (isContextClearedMessage(m)) break;
      if (m.context !== undefined) {
        found = m.context;
        break;
      }
      if (isCompactedMessage(m)) {
        found = null;
        break;
      }
    }
    a.live.context = { resolved: true, value: found, revision: a.live.context.revision };
    return found;
  }

  private projectAsideInfo(): AsideInfo | undefined {
    if (!this.aside) return undefined;
    const rawSummary = this.messagesLoaded
      ? computeAsideSummary(this.messages, this.asideSummaryAgents())
      : (this.cachedAsideSummary ?? this.aside.summary);
    const summary = {
      turnCount: rawSummary?.turnCount ?? 0,
      latestPreview: rawSummary?.latestPreview ?? "",
      lastReplyByAdvisor: rawSummary?.lastReplyByAdvisor ?? {},
      lastReplyByModel: rawSummary?.lastReplyByModel ?? {},
    };
    const advisoryReadOnly = Object.values(this.aside.advisors).some(
      (a) => a.readOnlyEnforcement === "advisory",
    );
    const { summary: _persistedSummary, ...asideState } = this.aside;
    return {
      ...asideState,
      ...summary,
      advisoryReadOnly,
    };
  }

  getInfo(includeMessages = true): WorkspaceInfo {
    const aside = this.projectAsideInfo();
    return {
      id: this.id,
      name: this.name,
      project: this.project,
      hostId: this.hostId,
      cwd: this.cwd,
      git: this.git,
      pr: this.pr,
      agents: [...this.agents.values()].map((a) => this.agentInfo(a)),
      messages: includeMessages ? this.messages : [],
      createdAt: this.createdAt,
      lastMessageAt: this.lastActivityAt,
      archivedAt: this.archivedAt,
      ...(this.projectLink && { projectLink: this.projectLink }),
      ...(aside && { aside }),
      unread: this.unseen,
      lastResult: this.lastResult,
      queued: this.hasQueuedInput,
    };
  }

  get hasQueuedInput(): boolean {
    return this.dispatcher.hasAnyQueued();
  }

  getMessages(): Message[] {
    return this.messages;
  }

  getState(): WorkspaceState {
    return definedFields({
      id: this.id,
      name: this.name,
      project: this.project,
      hostId: this.hostId,
      cwd: this.cwd,
      normalizedCwd: this.normalizedCwd,
      leadOutage: this.leadOutage ?? undefined,
      agents: [...this.agents.values()].map((a) => {
        const delivered = a.turns.delivered
          ? (() => {
              const { isolationResumed: _ir, ...persisted } = a.turns.delivered;
              return { ...persisted, ...(a.turns.input !== a.turns.delivered && { since: true }) };
            })()
          : undefined;
        return {
          ...a.info,
          session: a.session.getState(),
          ...(a.clearCount > 0 && { clearCount: a.clearCount }),
          ...(a.retiredSessions.length > 0 && { retiredSessions: a.retiredSessions }),
          ...(delivered && { delivered }),
          ...(a.turns.pendingFailures.length && { pendingTurnFailures: a.turns.pendingFailures }),
          ...(a.dispatch.hold.kind === "rate_limit_retry" && {
            pausedUntil: a.dispatch.hold.until,
            lastEnvelope: a.dispatch.hold.envelope,
            ...(a.dispatch.hold.gemini && { geminiRetry: a.dispatch.hold.gemini }),
          }),
        };
      }),
      messages: this.messagesLoaded ? this.messages.map(withoutLiveTiming) : undefined,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      archivedAt: this.archivedAt,
      projectLink: this.projectLink ?? undefined,
      aside: this.aside
        ? (() => {
            const rawSummary = this.messagesLoaded
              ? computeAsideSummary(this.messages, this.asideSummaryAgents())
              : (this.cachedAsideSummary ?? this.aside.summary);
            const summary = rawSummary
              ? {
                  ...rawSummary,
                  lastReplyByModel: rawSummary.lastReplyByModel ?? {},
                }
              : undefined;
            return {
              ...this.aside,
              ...(summary ? { summary } : undefined),
            };
          })()
        : undefined,
      attention: {
        unread: this.unseen,
        lastResult: this.lastResult,
        awaitsUser: this.projectedAwaitsUser,
      },
    });
  }

  static fromState(
    state: WorkspaceState,
    hostRegistry: HostRegistry,
    cb?: WorkspaceCallbacks,
    storage?: { dataDir: string; uploadsDir: string },
  ): Workspace {
    const hostId = state.hostId || "local";
    const ws = new Workspace(
      state.id,
      state.name,
      state.project,
      hostId,
      state.cwd,
      hostRegistry,
      cb,
      storage,
      state.normalizedCwd,
      state.aside,
    );
    ws.createdAt = state.createdAt;
    ws.archivedAt = state.archivedAt ?? null;
    ws.projectLink = state.projectLink;
    ws.leadOutage = state.leadOutage;
    // Old unread counts included input, placeholders, and system messages.
    ws.unseen = state.attention?.unread ?? 0;
    ws.lastResult = state.attention?.lastResult;
    ws.projectedAwaitsUser = state.attention?.awaitsUser ?? false;
    // No messages: the history could not be read, and a save must not
    // write an empty one over it.
    ws.messagesLoaded = state.messages !== undefined;
    const cut = new Set<string>();
    const activeTasks = new Map(state.agents.map((a) => [a.id, activeSubagentTaskIds(a.session)]));
    ws.messages = (state.messages ?? []).map((m) => {
      const msg = {
        ...m,
        kind: m.kind ?? (m.agentId === null ? "user" : "agent"),
        // An aside's interrupted streaming reply is outcome_unknown, never
        // done: no later turn may treat it as completed (anchor context,
        // attachments, and carry-forward still apply to the next turn).
        status:
          m.status === "streaming"
            ? ((state.aside ? "outcome_unknown" : "done") as MessageStatus)
            : m.status,
      };
      // A Pi reservation before its boundary is safe to release. Once either
      // backend crossed the durable write fence, restore settles it as unknown.
      if (msg.steering) {
        // Older Codex caches persisted manual turn/steer as queued rather than dispatching.
        if (
          !msg.from &&
          msg.status === "queued" &&
          state.agents.find((a) => a.id === msg.queuedFor)?.session.config.backend === "codex"
        )
          msg.status = "dispatching";
        delete msg.steering;
        ws.changed.add(m.id);
      }
      // Cut off by a server restart or crash mid-turn.
      if (m.status === "streaming") {
        msg.content = withInterrupted(m.content);
        ws.changed.add(m.id);
        cut.add(m.id);
      }
      if (restoreMessage(msg, activeTasks.get(msg.agentId ?? ""))) ws.touch([msg.id]);
      return msg;
    });
    ws.dispatcher.restoreQueue(new Set(state.agents.map((a) => a.id)));
    const lastMsg = ws.messages[ws.messages.length - 1];
    ws.lastActivityAt = Math.max(
      state.lastActivityAt ?? 0,
      lastMsg?.timestamp ?? 0,
      state.createdAt,
    );

    const host = hostRegistry.get(hostId) ?? hostRegistry.getDefault()!;
    for (const agentState of state.agents) {
      const session = host.restoreSession(agentState.id, {
        ...agentState.session,
        config: {
          ...agentState.session.config,
          ...(ws.aside ? { readOnly: true } : undefined),
          ...ws.sessionStorage(),
        },
      });
      const legacyPrompt = (agentState as AgentState & { lastPrompt?: string }).lastPrompt;
      const handler = ws.attachSession(agentState.id, session);
      const entry = ws.makeAgentEntry(
        {
          id: agentState.id,
          name: agentState.name,
          model: agentState.model,
          avatar: agentState.avatar,
          color: agentState.color,
          isDefault: agentState.isDefault,
          account: agentState.account,
          ...(agentState.handoff && { handoff: agentState.handoff }),
        },
        session,
        handler,
        agentState,
      );
      const restoredEnvelope =
        agentState.lastEnvelope ??
        (legacyPrompt != null ? { inputId: genId("input"), text: legacyPrompt } : undefined);
      entry.dispatch.lastEnvelope = restoredEnvelope;
      if (agentState.pausedUntil !== undefined) {
        entry.dispatch.hold = {
          kind: "rate_limit_retry",
          until: agentState.pausedUntil,
          envelope: restoredEnvelope,
          ...(agentState.geminiRetry && { gemini: agentState.geminiRetry }),
        };
      }
      entry.turns.pendingFailures = agentState.pendingTurnFailures
        ? [...agentState.pendingTurnFailures]
        : [];
      ws.agents.set(agentState.id, entry);
      if (agentState.delivered) {
        const { since, waiting, ...delivered } = agentState.delivered;
        if (!delivered.stopped && (waiting || cut.has(delivered.replies.at(-1)!))) {
          delivered.stopped = "restart";
        }
        entry.turns.delivered = delivered;
        if (!since) entry.turns.input = delivered;
      }
    }

    return ws;
  }
}

const ACP_SESSION_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const ACP_HISTORY_SCAN_BYTES = 1024 * 1024;

function inspectSessionFileEvidence(sessionFile: string | null): {
  materialized: boolean;
  previousAcpSessionIds: string[];
} {
  const empty = { materialized: false, previousAcpSessionIds: [] as string[] };
  if (!sessionFile) return empty;
  try {
    const stat = fs.lstatSync(sessionFile);
    if (!stat.isFile() || stat.size === 0) return empty;
  } catch {
    return empty;
  }
  const previousAcpSessionIds: string[] = [];
  try {
    readRegular(sessionFile, (fd, size) => {
      // Compaction bindings are near the tail. Bound the synchronous clear-time
      // probe instead of reading an arbitrarily large native transcript.
      const length = Math.min(size, ACP_HISTORY_SCAN_BYTES);
      const bytes = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const count = fs.readSync(fd, bytes, read, length - read, size - length + read);
        if (count === 0) break;
        read += count;
      }
      let text = bytes.toString("utf8", 0, read);
      if (size > length) {
        const firstNewline = text.indexOf("\n");
        text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
      }
      for (const line of text.split("\n")) {
        try {
          const row = JSON.parse(line) as {
            type?: unknown;
            details?: { previousAcpSessionId?: unknown };
          } | null;
          const previous = row?.details?.previousAcpSessionId;
          if (row?.type === "compaction" && typeof previous === "string")
            previousAcpSessionIds.push(previous);
        } catch {
          // Ignore a partial trailing line or unrelated malformed history.
        }
      }
    });
  } catch {
    // A non-empty file still proves materialization if its tail is unreadable.
  }
  return { materialized: true, previousAcpSessionIds: previousAcpSessionIds.reverse() };
}

function dialogKey(agentId: string, generation: number, requestId: string): string {
  return `${agentId}:${generation}:${requestId}`;
}

function activeSubagentTaskIds(session: SessionState): Set<string> {
  return new Set(session.asyncTasks?.map((task) => task.taskId));
}

function restoreMessage(
  msg: Message & { queuedPrompt?: string },
  activeTasks?: ReadonlySet<string>,
): boolean {
  clearLiveTiming(msg);
  if (msg.events) normalizeEvents(msg.events, activeTasks);
  if (msg.queuedPrompt === undefined) return false;
  msg.queuedEnvelope ??= { inputId: msg.id, text: msg.queuedPrompt };
  delete msg.queuedPrompt;
  return true;
}

// The model answered in the reply: text, thinking or a tool call, not just
// the notices and retry banners of a turn the API refused.
function answered(msg: Message, content = msg.content): boolean {
  const output = ["thinking", "tool_use", "subagent_start"];
  return !!content.trim() || !!msg.events?.some((e) => output.includes(e.kind));
}

// A plan or preamble before the last tool call is not the turn's conclusion.
function concludingText(msg: Message): boolean {
  let after = 0;
  for (const e of msg.events ?? []) {
    if (e.kind === "tool_use" || e.kind === "tool_result" || e.kind === "subagent_start") {
      after = Math.max(after, e.contentOffset ?? 0);
    }
  }
  return !!msg.content.slice(after).trim();
}

const NO_ACTIVE_SESSION = "No active session — send a message first to start a session.";

function isLegacyLocalCommandReply(input: Message | undefined, reply: Message): boolean {
  if (
    input?.kind !== "user" ||
    input.from ||
    input.status !== "done" ||
    reply.status !== "done" ||
    !reply.turnId ||
    reply.events?.length !== 0
  )
    return false;
  const prompt = input.content.replace(/(?:^|\s)@\S+\s*/, " ").trim();
  const hasArgs = (name: string) => prompt === name || prompt.startsWith(`${name} `);
  // Older local commands wrote adjacent user/reply pairs with no localCommand marker.
  if (hasArgs("/model"))
    return /^\*\*.*\*\* (?:runs on|already runs on|moves from|cannot move to|cannot switch models)\b/.test(
      reply.content,
    );
  if (hasArgs("/effort"))
    return /^(?:Effort (?:levels for|for)|Invalid effort level|\*\*[^\n]+(?:does not support|\nEffort:))/.test(
      reply.content,
    );
  if (hasArgs("/fast"))
    return /^(?:Fast mode (?:in this session )?for |Usage: `\/fast|\*\*.*\*\* .*does not support fast mode)/.test(
      reply.content,
    );
  if (prompt === "/usage" || prompt === "/cost")
    return reply.content.startsWith("## Session Usage") || reply.content === NO_ACTIVE_SESSION;
  if (prompt === "/context")
    return reply.content.startsWith("## Context Usage") || reply.content === NO_ACTIVE_SESSION;
  return hasArgs("/goal") && reply.content === "/goal is disabled.";
}

function formatUsageInfo(data: Record<string, unknown>): string {
  const lines: string[] = ["## Session Usage"];

  const session = data.session as Record<string, unknown> | undefined;
  if (session) {
    const cost = session.total_cost_usd as number | undefined;
    if (cost != null) lines.push(`**Session cost:** $${cost.toFixed(4)}`);
    const dur = session.total_duration_ms as number | undefined;
    if (dur != null) lines.push(`**Duration:** ${Math.round(dur / 1000)}s`);
    const added = session.total_lines_added as number | undefined;
    const removed = session.total_lines_removed as number | undefined;
    if (added != null || removed != null)
      lines.push(`**Lines:** +${added ?? 0} / -${removed ?? 0}`);
  }

  const sub = data.subscription_type as string | undefined;
  if (sub) lines.push(`**Plan:** ${sub}`);

  const rl = data.rate_limits as Record<string, unknown> | undefined;
  if (rl) {
    lines.push("", "### Rate Limits");
    for (const key of ["five_hour", "seven_day"] as const) {
      const w = rl[key] as Record<string, unknown> | undefined;
      if (!w) continue;
      const util = w.utilization as number;
      const resets = w.resets_at as string | undefined;
      const label = key === "five_hour" ? "5-hour" : "7-day";
      const bar = renderBar(util);
      const resetStr = resets ? ` (resets ${new Date(resets).toLocaleTimeString()})` : "";
      lines.push(`**${label}:** ${bar} ${util.toFixed(1)}%${resetStr}`);
    }
  }

  return lines.join("\n");
}

function formatContextUsage(context: ContextUsage | null | undefined, model: string): string {
  const lines = ["## Context Usage", `**Model:** ${model}`];
  if (context === undefined) return [...lines, "**Occupancy:** Empty"].join("\n");
  if (context === null) return [...lines, "**Occupancy:** Unknown"].join("\n");
  const { tokens, window, estimated } = context;
  const pct = (tokens / window) * 100;
  lines.push(
    `**Tokens${estimated ? " (estimate)" : ""}:** ${(tokens / 1000).toFixed(1)}k / ${(window / 1000).toFixed(1)}k ${renderBar(pct)} ${pct.toFixed(1)}%`,
  );
  return lines.join("\n");
}

function renderBar(pct: number): string {
  const filled = Math.max(0, Math.min(20, Math.round(pct / 5)));
  return "█".repeat(filled) + "░".repeat(20 - filled);
}

// A turn the user stopped keeps what it said, marked.
function withInterrupted(content: string): string {
  return content ? `${content}\n\n*\\[interrupted\\]*` : "*\\[interrupted\\]*";
}

function isContextClearedMessage(msg: Message): boolean {
  return msg.kind === "system" && msg.content.endsWith(" context cleared");
}

function isCompactedEvent(event: StreamEvent): boolean {
  return event.kind === "compact" && /^Context compacted\b/.test(event.content);
}

function isCompactedMessage(msg: Message): boolean {
  return Boolean(msg.events?.some(isCompactedEvent));
}
