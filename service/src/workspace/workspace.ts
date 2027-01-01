import { conclusionText } from "../../../shared/reply-preview";
import {
  summarizeLastPreview,
  summarizeSessionPreview,
  summarizeTurnProgress,
} from "../../../shared/peek-summary";
import { isQuestionDialog } from "../../../shared/ui-dialog";
import { capMessageMemoryEntries } from "../../../shared/memory";
import { routeMessage } from "../../../shared/mentions";
import type { ReportKind, SessionPreview } from "../../../shared/workspace-types";
import { isAdmittedIntentId, MAX_ADMITTED_REQUEST_IDS } from "../../../shared/ws-protocol";
import { clampGeminiEffort } from "../quota/gemini-pools";
import { sharedGeminiSlug, splitAcpEffortModel } from "../../../shared/models";
import {
  isContextClearedMessage,
  isInterruptedMessage,
  needsWake,
  originLabel,
  type AsideDividerMeta,
  type AsideInfo,
  type AsideState,
  type DispatchCallbacks,
  type PendingTurnFailure,
  type AgentEntry,
  type TurnInput,
  type UserSubmission,
  type ManualInputAdmission,
  type WorkspaceInfo,
  type WorkspaceRateLimit,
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
import { canonicalPath, diskSpelling } from "../storage/path-identity";
import { genId } from "../storage/id";
import {
  INTERRUPTED_REPLY_MARKER,
  formatAsideDivider,
  formatAsideQuotePrompt,
  type AsideSummaryAgent,
} from "../../../shared/aside";
import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import { isCompletedCompactEvent } from "../../../shared/stream-events";
import { toolCallFor } from "../../../shared/stream-projection";
import {
  SessionConfig,
  StreamEvent,
  SessionState,
  CommandInfo,
  ContextUsage,
  RunState,
  MessageStatus,
  PromptEnvelope,
  ExtensionUiSnapshot,
  UiDialogRequest,
  UiDialogResponder,
  UiDialogResponse,
  emptyUsage,
  definedFields,
} from "../session/types";

import type { GitInfo, PrInfo } from "../repo/git";
import {
  prepareSessionAttachments,
  sessionCapabilities,
  type HostSessionHandle,
  type SessionEventMeta,
} from "../session/handle";
import { HostRegistry } from "../session/host";
import { inspectSessionFileEvidence } from "../session/session-evidence";
import { prepareWorkspacePiFork, type PreparedPiFork } from "./aside-fork";
import {
  asideForwardRef,
  normalizeAsideState,
  persistAsideState,
  projectAsideInfo as buildAsideInfo,
  resolveAsideSummary,
} from "./aside-state";
import type { WorkspaceEvent as BaseWorkspaceEvent } from "./events";
import { ExtensionUiState } from "./extension-ui";
import {
  agentEffortLevels,
  applyEffortChange,
  shouldPersistLocalCommand,
  tryHandleCommand,
  type GlobalFastControl,
  type WorkspaceCommandContext,
} from "./commands";
import { WorkspaceDispatcher, canPromoteQueued, isLeadInput, makeUserMessage } from "./dispatcher";

import {
  backendForModel,
  findModelOption,
  supportsFastMode,
  type Backend,
  type ModelOption,
} from "../config/presets";

import {
  clearRetry,
  clearLiveTiming,
  findMessageEvent,
  isEphemeralStreamEvent,
  normalizeEvents,
  projectReplyEvent,
  projectSubagentEvent,
  projectToolProgress,
  projectToolResult,
  projectLiveProgress,
  withoutLiveTiming,
} from "./stream-projection";
import { canSummarizeResidentMessage, summarizeResidentMessage } from "./summary";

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

// How the panel names a message's sender (canonical format shared with webview).
export { originLabel };
export type WorkspaceEvent = BaseWorkspaceEvent<Workspace>;
export type { PreparedPiFork, WorkspaceRateLimit };

export interface WorkspaceCallbacks extends DispatchCallbacks {
  globalFast?: GlobalFastControl;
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
    patch?: Partial<
      Pick<
        Message,
        "context" | "memory" | "effort" | "fast" | "thinking" | "interrupted" | "completedAt"
      >
    > & {
      to?: string | null;
      queuedFor?: string | null;
      quote?: MessageQuote | null;
      steering?: boolean;
      canPromote?: boolean;
      pendingDelivery?: Message["pendingDelivery"];
      aside?: Message["aside"];
    },
  ) => void;
  prepareManualInput?: (
    workspace: Workspace,
    agentId: string,
    pair: boolean,
  ) => ManualInputAdmission | undefined;
  ensureLoaded?: (ws: Workspace) => boolean;
  loadFullMessage?: (ws: Workspace, messageId: string) => Message | undefined;
  onMessageUnpinned?: (ws: Workspace) => void;
  canDispatch?: (ws: Workspace) => boolean;
  onDeployActivity?: () => void;
  trackCleanup?: (work: Promise<void>) => Promise<void>;
  modelOptions?(): ModelOption[];
  piConfig?: () => Partial<SessionConfig>;
  onSessionReplaced?: (workspace: Workspace, session: HostSessionHandle, agentId: string) => void;
}

export class Workspace {
  leadOutage?: WorkspaceState["leadOutage"];
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  normalizedCwd: string;
  private readonly extensionUi: ExtensionUiState;
  private readonly eventListeners = new Set<(event: WorkspaceEvent) => void>();
  agents = new Map<string, AgentEntry>();
  messages: Message[] = [];
  createdAt: number;
  // Timestamp of the newest message; maintained so it survives unloading.
  lastActivityAt: number;
  archivedAt: number | null = null;
  // Persisted seal copied from the owning project so hot-path checks
  // never reach upward into ProjectManager. Separate from `disposed`.
  sealed = false;
  projectLink?: ProjectLink;
  aside?: AsideState;
  private cachedAsideSummary?: AsideState["summary"];
  private cachedPreview: SessionPreview = {};
  unseen = 0;
  hasTerminalFailure = false;
  lastResult: WorkspaceInfo["lastResult"];
  // The aggregate suppresses duplicate unread increments on restore. Dialogs
  // are process-local and pending Lead review is rebuilt from the journal.
  projectedAttention: {
    pendingDecision: boolean;
    needsReview: boolean;
    needsReviewId?: string;
  } = { pendingDecision: false, needsReview: false };
  pendingLeadReview = false;
  reviewStatus?: import("../../../shared/workspace-types").ReviewStatus;
  reviewAssignments?: import("../../../shared/workspace-types").WireWorkspaceInfo["reviewAssignments"];
  pendingReviewItems?: import("../../../shared/workspace-types").WireWorkspaceInfo["pendingReviewItems"];
  // False once the history has been unloaded (archived workspace). Every
  // path that touches `messages` must call ensureLoaded via the server first.
  messagesLoaded = true;
  // Filled by the server's background git scanner; getInfo must never run
  // git itself (a synchronous call here used to block the whole event loop).
  git: GitInfo | null = null;
  pr: PrInfo | null = null;

  private cb?: WorkspaceCallbacks;
  private readonly dispatcher: WorkspaceDispatcher;
  // Original prose is not recoverable from the assembled Pi messages. Keep only
  // this live agent's last three delivered submissions, never transcript copies.
  private readonly memorySubmissions = new WeakMap<AgentEntry, UserSubmission[]>();
  // Track full touched active card IDs per reply so multi-plan carried counts stay
  // exact even after persisted display entries are bounded to 12.
  private readonly memoryReplyTouched = new WeakMap<TurnInput, Set<string>>();
  private hostRegistry: HostRegistry;
  private disposed = false;
  // Messages changed since the history was last saved; new and dropped
  // ones are found without it (HistoryDb.save).
  private changed = new Set<string>();
  // Completed messages awaiting asynchronous terminal context stats stay full
  // until the patch lands so message_done never sends a summary over client details.
  private readonly pendingContextCounts = new Map<string, number>();
  // Recent admissions outlive the socket and host handle, not this transcript's residency.
  private readonly admittedRequestIds = new Map<string, boolean>();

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
    this.cwd = hostId === "local" ? diskSpelling(cwd) : cwd;
    this.normalizedCwd = canonicalPath(normalizedCwd ?? cwd);
    this.hostRegistry = hostRegistry;
    this.aside = normalizeAsideState(aside);
    this.cachedAsideSummary = this.aside?.summary;
    this.extensionUi = new ExtensionUiState(id, (event) => this.emit(event));
    this.createdAt = Date.now();
    this.lastActivityAt = this.createdAt;
    this.cb = cb;
    this.dispatcher = new WorkspaceDispatcher(
      this,
      {
        isDisposed: () => this.sealed || this.disposed,
        canDispatch: () => cb?.canDispatch?.(this) !== false,
        ensureLoaded: () => cb?.ensureLoaded?.(this) ?? true,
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
        recordAdmission: (msg) =>
          this.recordAdmission(msg.clientRequestId, msg.clientRequestConversational),
      },
      cb?.onUserSubmission
        ? {
            ...cb,
            onUserSubmission: (source) => {
              const recipient = this.findMessage(source.messageId)?.to;
              const entry = recipient && this.agents.get(recipient);
              if (this.projectLink?.isolated || this.aside) return;
              const turns = entry ? this.memorySubmissions.get(entry) : undefined;
              if (entry) this.memorySubmissions.set(entry, [...(turns?.slice(-2) ?? []), source]);
              cb.onUserSubmission?.(source, turns);
            },
          }
        : cb,
    );
  }

  rename(name: string) {
    const previous = this.name;
    this.name = name;
    try {
      this.cb?.onSaveNow?.();
    } catch (error) {
      this.name = previous;
      throw error;
    }
  }

  get isArchived(): boolean {
    return this.archivedAt !== null;
  }

  // Workspace has no active or blocked dispatch, no agent waiting on background
  // tasks, and no unsettled transcript inputs/replies (archive & idle boundary).
  get isIdle(): boolean {
    for (const a of this.agents.values()) {
      if (this.dispatcher.dispatchHeld(a)) return false;
      if (this.agentState(a) === "waiting") return false;
    }
    return !this.messages.some((m) => isUnsettledMessageStatus(m.status));
  }

  // Nothing will run here until a message arrives: no turn, queued message,
  // background task, scheduled wake-up or rate-limit/spacing pause.
  get isQuiet(): boolean {
    if (!this.isIdle) return false;
    const now = Date.now();
    for (const a of this.agents.values()) {
      if (this.agentState(a) !== "idle") return false;
      if (this.dispatcher.held(a, now)) return false;
    }
    return true;
  }

  // Goal continuations can span an idle gap between two native turns.
  get settledForReply(): boolean {
    if (this.hasPendingDialogs || this.leadOutage || !this.isQuiet) return false;
    for (const { session, live } of this.agents.values()) {
      if (live.currentMsg || session.goalActive || session.backgroundTaskList?.length) return false;
    }
    return true;
  }

  // Classifies why a staged service cutover must wait on this workspace.
  get deployBusyReason(): string | undefined {
    if (this.sealed || this.disposed) return undefined;
    if (this.hasPendingDialogs) return "pending_dialog";
    if (!this.isIdle) {
      if (this.messages.some((m) => isInFlightMessageStatus(m.status))) return "active_turn";
      if (this.messages.some((m) => m.status === "queued")) return "queued_messages";
      return [...this.agents.values()].some((a) => this.agentState(a) === "waiting")
        ? "background_task"
        : "agent_busy";
    }
    if (!this.isQuiet) {
      const now = Date.now();
      return [...this.agents.values()].some((a) => this.dispatcher.held(a, now))
        ? "rate_limit_hold"
        : "background_task";
    }
    return [...this.agents.values()].some((entry) => entry.session.deployBusy)
      ? "session_busy"
      : undefined;
  }

  get deployBusy(): boolean {
    return this.deployBusyReason !== undefined;
  }

  async retireIdleProcesses(signal: AbortSignal): Promise<void> {
    if (this.sealed || this.disposed) return;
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
    this.clearNeedsReview();
    for (const a of this.agents.values()) {
      this.dispatcher.dropRetry(a);
      a.turns.pendingFailures = [];
      if (a.turns.delivered) a.turns.delivered.answered = true;
    }
  }

  // Clear user-facing `Review` attention across worker inputs so a viewed,
  // taken-over, superseded, finished, or archived turn never resurrects in
  // `Needs you` on subsequent messages or reloads.
  clearNeedsReview(): boolean {
    let cleared = false;
    for (const m of this.messages) {
      if (m.workerInput?.needsReview) {
        delete m.workerInput.needsReview;
        this.touch([m.id]);
        cleared = true;
      }
    }
    return cleared;
  }

  // The session no longer reports to the lead: a rate-limit retry of what
  // the lead sent is not run.
  dropLeadRetries(): void {
    for (const a of this.agents.values()) {
      a.turns.pendingFailures = [];
      if (!isLeadInput(this.messages.find((m) => m.id === a.turns.input?.id)?.from)) continue;
      this.dispatcher.dropRetry(a, true);
    }
  }

  // Its sender has heard what came of a delivered message.
  markAnswered(messageId: string): void {
    for (const a of this.agents.values()) {
      if (a.turns.delivered?.id === messageId) a.turns.delivered.answered = true;
    }
  }

  // Identify the Lead input currently being answered when selecting a verdict.
  currentInputIds(): string[] {
    const ids = new Set<string>();
    for (const a of this.agents.values()) {
      const id = a.turns.input?.id ?? a.turns.delivered?.id;
      if (id) ids.add(id);
    }
    return [...ids];
  }

  // A successful finish_task clears the attention cue for the turns it covers.
  markFinished(inputIds: readonly string[], partial = false): void {
    for (const a of this.agents.values()) {
      const turn = a.turns.input ?? a.turns.delivered;
      if (turn && inputIds.includes(turn.id)) turn.finished = true;
    }
    // A partial delivery answers this turn but does not release earlier
    // requests for user review of the remaining work.
    if (partial) return;
    for (const id of inputIds) {
      const delivered = this.findMessage(id)?.workerInput;
      if (!delivered || delivered.finished) continue;
      delivered.finished = true;
      delete delivered.needsReview;
      delete delivered.silentCommission;
      this.touch([id]);
    }
    this.clearNeedsReview();
  }

  isRetryPending(agentId: string): boolean {
    return this.dispatcher.isRetryPending(agentId);
  }

  hasPendingWake(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    return !!entry && needsWake(entry.dispatch.hold);
  }

  retryDeadline(agentId: string): number | undefined {
    return this.dispatcher.retryDeadline(agentId);
  }

  clearRetry(agentId: string): void {
    this.dispatcher.clearRetry(agentId);
  }

  get pendingRetryCount(): number {
    return this.dispatcher.pendingRetryCount;
  }

  scheduleRetry(agentId: string, delayMs: number): void {
    this.dispatcher.scheduleRetry(agentId, delayMs);
  }

  cancelAllRetries(): void {
    this.dispatcher.cancelAllRetries();
  }

  resumeQueue(): void {
    this.dispatcher.resumeQueue();
  }

  // Encapsulates rate-limit pause admission so server/ never mutates AgentEntry internals.
  scheduleRateLimitPause(
    agentId: string,
    until: number,
    now = Date.now(),
    retryPhysical?: string,
  ): { hasEnvelope: boolean } | null {
    return this.dispatcher.scheduleRateLimitPause(agentId, until, now, retryPhysical);
  }

  // Per-agent project dispatch occupancy: running turn, active hold/retry, or
  // queued/active delivery owned by DeliveryQueue.
  isAgentOccupied(agentId: string, now = Date.now()): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return true;
    return (
      entry.session.isRunning ||
      this.dispatcher.held(entry, now) ||
      this.dispatcher.hasActiveForAgent(agentId)
    );
  }

  // Strict warm-fork fence for Aside branching: any live turn, compaction,
  // non-idle session/live runState, unsettled message, non-idle dispatch phase,
  // pending retry, or stopped last input downgrades branching to cold disk-only.
  isAgentBusyForFork(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return true;
    return (
      entry.session.isRunning ||
      Boolean(entry.session.isCompacting) ||
      (entry.live.runState !== undefined && entry.live.runState !== "idle") ||
      (entry.session.runState !== undefined && entry.session.runState !== "idle") ||
      Boolean(entry.live.currentMsg) ||
      this.dispatcher.isBusyForFork(entry) ||
      Boolean(entry.turns.input?.stopped) ||
      this.messages.some(
        (m) =>
          (m.agentId === entry.info.id && m.status === "streaming") ||
          (m.queuedFor === entry.info.id && isUnsettledMessageStatus(m.status)),
      )
    );
  }

  preparePiFork(anchorMsg: Message, requestedModel: string): PreparedPiFork {
    return prepareWorkspacePiFork(this, anchorMsg, requestedModel);
  }

  agentInput(agentId: string): TurnInput | undefined {
    return this.agents.get(agentId)?.turns.input;
  }

  recordMemory(
    agentId: string,
    summary: NonNullable<Message["memory"]>,
    owner: TurnInput | undefined,
    detail?: {
      activeIds: ReadonlySet<string>;
      touchedIds: ReadonlySet<string>;
      revokedIds: ReadonlySet<string>;
    },
  ): void {
    const entry = this.agents.get(agentId);
    if (!owner || !entry || this.sealed || this.disposed) return;
    // Codex can deliver Core before the prompt write creates a reply. Keep it
    // on that opening so cancellation cannot leak it to a later dispatch.
    const current = owner === entry.turns.input;
    const opening = current && this.dispatcher.opening(entry);
    const pending = opening && !opening.replied ? opening : undefined;
    let message = current ? entry.live.currentMsg : undefined;
    if (!pending && !message) {
      const id = owner.replies.at(-1);
      if (!id || (!this.messagesLoaded && !this.cb?.ensureLoaded?.(this))) return;
      message = this.hydrateMessage(id);
    }
    const target = pending ?? message;
    if (!target) return;
    const prev = target.memory;
    const entries = new Map((prev?.entries ?? []).map((e) => [e.cardId, e]));
    if (detail) {
      // Drop prior entries superseded by complete turn sets even when the
      // incoming summary was capped and omitted the replacement/revocation row.
      for (const id of detail.revokedIds) entries.delete(id);
      for (const id of detail.touchedIds) entries.delete(id);
    }
    for (const item of summary.entries) {
      entries.delete(item.cardId);
      entries.set(item.cardId, item);
    }
    const touched = this.memoryReplyTouched.get(owner) ?? new Set<string>();
    this.memoryReplyTouched.set(owner, touched);
    if (detail) {
      for (const id of detail.touchedIds) touched.add(id);
      for (const id of detail.revokedIds) touched.delete(id);
    } else {
      for (const item of summary.entries) {
        if (item.action === "revoked") touched.delete(item.cardId);
        else touched.add(item.cardId);
      }
    }
    let carried: number | undefined;
    if (detail) {
      let unchanged = 0;
      for (const id of detail.activeIds) if (!touched.has(id)) unchanged++;
      carried = unchanged;
    } else if (summary.carried !== undefined) {
      const incomingIds = new Set(summary.entries.map((e) => e.cardId));
      const priorTouchedActive = (prev?.entries ?? []).filter(
        (e) => e.action !== "revoked" && !incomingIds.has(e.cardId),
      ).length;
      carried = prev
        ? Math.min(
            prev.carried ?? summary.carried,
            Math.max(0, summary.carried - priorTouchedActive),
          )
        : summary.carried;
    }
    target.memory = {
      ...summary,
      ...(carried !== undefined && { carried }),
      entries: capMessageMemoryEntries(entries.values()),
    };
    if (!pending && message && message.status !== "streaming")
      this.finishMessage(message, message.status);
  }

  memoryQuery(agentId: string): { id: string; recentTurns: string[] } | undefined {
    const entry = this.agents.get(agentId);
    const id = entry?.turns.input?.id;
    if (!entry || !id) return;
    const turns = (this.memorySubmissions.get(entry) ?? []).filter(
      (source) => source.projectId === this.projectLink?.projectId,
    );
    const recentTurns = turns.map((source) => source.text);
    // Codex plans before the write fence, Pi may race its receipt. Only the current
    // opening may supply a pending submission, never a queued draft.
    const input = this.dispatcher.opening(entry)?.input;
    if (
      input?.id === id &&
      (input.status === "dispatching" || input.status === "starting") &&
      input.pendingSubmission &&
      input.pendingSubmission.projectId === this.projectLink?.projectId
    )
      recentTurns.push(input.pendingSubmission.text);
    else if (turns.at(-1)?.messageId !== id) return;
    return { id, recentTurns: recentTurns.slice(-3) };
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
    for (const id of ids) {
      if (this.findMessage(id)?.detail === "summary") {
        throw new Error(`Cannot mark read-only summary message dirty: ${id}`);
      }
      this.changed.add(id);
    }
  }

  private pinnedFullMessageIds(): Set<string> {
    const pinned = new Set<string>(this.changed);
    for (const id of this.pendingContextCounts.keys()) pinned.add(id);
    for (const entry of this.agents.values()) {
      if (entry.live.currentMsg) pinned.add(entry.live.currentMsg.id);
      for (const failure of entry.turns.pendingFailures) pinned.add(failure.replyId);
    }
    return pinned;
  }

  // Replace committed, unpinned full messages in RAM with read-only summaries.
  // SQLite history.db remains the sole authoritative copy of full events.
  demoteCommittedMessages(isCommitted?: (id: string) => boolean): number {
    if (!this.messagesLoaded) return 0;
    const pinned = this.pinnedFullMessageIds();
    let demoted = 0;
    for (let i = 0; i < this.messages.length; i++) {
      const msg = this.messages[i];
      if (!canSummarizeResidentMessage(msg, pinned)) continue;
      if (isCommitted && !isCommitted(msg.id)) continue;
      this.messages[i] = summarizeResidentMessage(withoutLiveTiming(msg));
      demoted++;
    }
    return demoted;
  }

  // Restore full events from history.db before mutating a read-only summary.
  private hydrateMessage(id: string): Message | undefined {
    const index = this.messages.findIndex((m) => m.id === id);
    if (index < 0) return undefined;
    const current = this.messages[index];
    if (current.detail !== "summary") return current;
    const full = this.cb?.loadFullMessage?.(this, id);
    if (!full || full.detail === "summary") {
      console.error(`[workspace] ${this.id}: could not hydrate summary message ${id}`);
      return undefined;
    }
    this.messages[index] = full;
    return full;
  }

  // Every change a client is told about is one to save.
  private streamed(msg: Message, event: StreamEvent): void {
    this.changed.add(msg.id);
    this.streamEphemeral(msg, event);
  }

  // Ephemeral live progress updates clients without marking the transcript dirty on disk.
  private streamEphemeral(msg: Message, event: StreamEvent): void {
    const agent = msg.agentId ? this.agents.get(msg.agentId) : undefined;
    const { timed, streamAt, retryLabel } = projectLiveProgress(msg, event, agent);
    this.cb?.onStreamEvent(this.id, msg, timed, streamAt, retryLabel);
  }

  on(listener: (event: WorkspaceEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emit(event: WorkspaceEvent): void {
    for (const listener of this.eventListeners) listener(event);
  }

  private beganTurn(entry: AgentEntry, clearFailure = true): void {
    const clearedFailure = clearFailure && this.hasTerminalFailure;
    if (clearedFailure) this.hasTerminalFailure = false;
    if (clearFailure && this.lastResult === "failed") {
      this.lastResult = undefined;
      this.cb?.onAttention?.(this.id, this.unseen, this.lastResult);
    }
    entry.live.lastStreamAt ??= Date.now();
    this.emit({
      type: "agent_busy",
      workspaceId: this.id,
      agentId: entry.info.id,
      streamAt: entry.live.lastStreamAt,
      clearedFailure,
    });
  }

  private endedTurn(entry: AgentEntry): void {
    entry.live.turnFast = undefined;
    entry.live.lastStreamAt = undefined;
    entry.live.retryLabel = undefined;
    this.emit({ type: "agent_idle", workspaceId: this.id, agentId: entry.info.id });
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
    patch?: Partial<Pick<Message, "context" | "effort" | "fast" | "thinking">> & {
      quote?: MessageQuote | null;
    },
  ): void {
    const { id } = message;
    if (
      message.kind === "agent" &&
      (status === "done" || status === "error" || status === "outcome_unknown")
    ) {
      message.completedAt ??= Date.now();
    }
    this.changed.add(id);
    const msg = this.findMessage(id);
    const queue =
      msg?.kind === "user"
        ? {
            to: msg.to ?? null,
            queuedFor: msg.queuedFor ?? null,
            steering: msg.steering ?? false,
            // Rebuilt aside metadata (included) rides every input update so
            // a live client matches a fresh snapshot.
            ...(msg.aside && { aside: msg.aside }),
            ...(canPromoteQueued(msg, {
              agents: this.agents,
              unreported: this.projectLink?.unreported,
            }) && {
              canPromote: true,
            }),
            ...(msg.pendingDelivery && { pendingDelivery: msg.pendingDelivery }),
          }
        : undefined;
    this.cb?.onMessageDone(this.id, id, status, content, events, {
      ...patch,
      ...queue,
      ...(message.completedAt != null && { completedAt: message.completedAt }),
      ...(message.memory && { memory: message.memory }),
    });
  }

  private finishMessage(
    msg: Message,
    status: MessageStatus,
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "interrupted">>,
  ): void {
    this.finished(msg, status, msg.content, msg.events, patch);
  }

  private pushMessage(msg: Message): void {
    this.messages.push(msg);
    if (msg.timestamp > this.lastActivityAt) this.lastActivityAt = msg.timestamp;
    this.cb?.onNewMessage(this.id, msg);
  }

  private asideSummaryAgents(): AsideSummaryAgent[] {
    if (!this.aside || !this.messagesLoaded) return [];
    return [...this.agents.values()].map((a) => ({
      id: a.info.id,
      name: a.info.name,
      model: a.info.model,
      avatar: a.info.avatar,
      color: a.info.color,
    }));
  }

  getRequestAdmission(requestId: string | undefined): boolean | undefined {
    return requestId === undefined ? undefined : this.admittedRequestIds.get(requestId);
  }

  getRecentAdmissions(): Record<string, boolean> | undefined {
    if (this.admittedRequestIds.size) return Object.fromEntries(this.admittedRequestIds);
  }

  private recordAdmission(requestId: string | undefined, conversational = false): void {
    if (!isAdmittedIntentId(requestId)) return;
    this.admittedRequestIds.set(requestId, conversational);
    if (this.admittedRequestIds.size > MAX_ADMITTED_REQUEST_IDS) {
      this.admittedRequestIds.delete(this.admittedRequestIds.keys().next().value!);
    }
  }

  private seedAdmissions(): void {
    this.admittedRequestIds.clear();
    for (const msg of this.messages) {
      if (msg.kind === "user")
        this.recordAdmission(msg.clientRequestId, msg.clientRequestConversational);
    }
  }

  // Drop the history from memory (it stays on disk). Only meaningful for an
  // idle workspace; the server persists before calling this.
  unloadMessages(): void {
    if (this.messagesLoaded) {
      if (this.aside) {
        this.cachedAsideSummary = resolveAsideSummary(
          this.aside,
          this.messages,
          this.messagesLoaded,
          this.cachedAsideSummary,
          this.asideSummaryAgents(),
        );
      }
      this.cachedPreview = this.getSessionPreview();
    }
    this.messages = [];
    this.messagesLoaded = false;
    this.admittedRequestIds.clear();
    this.dispatcher.clearRuntimeState();
    for (const entry of this.agents.values()) {
      entry.live.currentMsg = null;
      this.memorySubmissions.delete(entry);
    }
  }

  setMessages(messages: Message[]): void {
    const activeTasks = new Map(
      [...this.agents].map(([id, entry]) => [id, activeSubagentTaskIds(entry.session.getState())]),
    );
    for (const m of messages) {
      if (restoreMessage(m, activeTasks.get(m.agentId ?? ""))) this.touch([m.id]);
    }
    this.messages = messages;
    this.messagesLoaded = true;
    this.seedAdmissions();
    this.cachedAsideSummary = undefined;
    const last = messages[messages.length - 1];
    if (last && last.timestamp > this.lastActivityAt) this.lastActivityAt = last.timestamp;
  }

  private pushSystemMessage(
    content: string,
    extra?: Pick<Message, "agentId" | "events" | "context" | "systemKind">,
  ): void {
    this.pushMessage(this.systemMessage(content, extra));
  }

  private systemMessage(
    content: string,
    extra?: Pick<Message, "agentId" | "events" | "context" | "systemKind">,
  ): Message {
    return definedFields({
      id: genId("msg"),
      kind: "system",
      agentId: extra?.agentId ?? null,
      content,
      timestamp: Date.now(),
      status: "done",
      events: extra?.events ?? undefined,
      context: extra?.context,
      systemKind: extra?.systemKind,
    });
  }

  private makeAgentMsg(agentId: string, turnFast?: boolean): Message {
    const session = this.agents.get(agentId)?.session;
    const config = session?.nextTurnOptions ?? session?.getState().config;
    const effort = config?.effort ?? session?.effectiveEffort ?? undefined;
    const entry = this.agents.get(agentId);
    const model =
      this.dispatcher.geminiLogicalModel(entry) ??
      (session?.isRunning ? session.effectiveModel : undefined) ??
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
      fast: (turnFast ?? config?.fast) || undefined,
      model: model || undefined,
    });
  }

  // A reply no result will finish: settled as it stands, and clients told.
  private settle(msg: Message, status: MessageStatus = "done"): void {
    if (msg.status !== "streaming") return;
    msg.status = status;
    clearLiveTiming(msg);
    this.finishMessage(msg, status, msg.interrupted ? { interrupted: true } : undefined);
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
      const opening = this.dispatcher.replyOpened(entry);
      entry.live.currentMsg = this.makeAgentMsg(entry.info.id, entry.live.turnFast);
      if (opening?.memory) entry.live.currentMsg.memory = opening.memory;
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
    if (!projected) return;
    if (isEphemeralStreamEvent(event)) this.streamEphemeral(msg, projected);
    else this.streamed(msg, projected);
  }

  private streamLateToolResult(message: Message, event: StreamEvent): void {
    this.streamed(message, event);
    this.finishMessage(message, message.status);
  }

  private updateLastContext(
    entry: AgentEntry,
    context: ContextUsage | null | undefined,
    model = entry.session.effectiveModel ?? entry.info.model,
  ): void {
    const previous = entry.live.context;
    // Even identical readings supersede pending stats from an earlier turn.
    const revision = previous.revision + 1;
    entry.live.context = { resolved: true, value: context, model, revision };
    if (
      previous.resolved &&
      previous.model === model &&
      (previous.value === context ||
        (previous.value &&
          context &&
          previous.value.tokens === context.tokens &&
          previous.value.window === context.window &&
          previous.value.estimated === context.estimated))
    )
      return;
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
  }

  private recordTerminalContext(
    entry: AgentEntry,
    msg: Message,
    context: ContextUsage | null | undefined,
    pending?: Promise<ContextUsage | null>,
  ): void {
    if (context === undefined) return;
    msg.context = context;
    if (!pending) {
      this.updateLastContext(entry, context, msg.model);
      return;
    }
    // Keep the last step visible while Pi reads terminal stats without blocking the queue.
    const revision = entry.live.context.revision + 1;
    entry.live.context = { ...entry.live.context, revision };
    this.pendingContextCounts.set(msg.id, (this.pendingContextCounts.get(msg.id) ?? 0) + 1);
    void pending
      .then((reported) => {
        if (this.agents.get(entry.info.id) !== entry) return;
        if (entry.live.context.revision === revision)
          this.updateLastContext(entry, reported, msg.model);
        if (!reported) return;
        if (!this.messagesLoaded && !this.cb?.ensureLoaded?.(this)) return;
        const stored = this.hydrateMessage(msg.id);
        if (!stored) return;
        stored.context = reported;
        this.finishMessage(stored, stored.status, { context: reported });
      })
      .catch(() => {})
      .finally(() => {
        const next = (this.pendingContextCounts.get(msg.id) ?? 1) - 1;
        if (next <= 0) this.pendingContextCounts.delete(msg.id);
        else this.pendingContextCounts.set(msg.id, next);
        if (next <= 0 && !this.changed.has(msg.id)) this.cb?.onMessageUnpinned?.(this);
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
          const owner = this.hydrateMessage(found.message.id);
          if (!owner) return;
          const start = { ...event, contentOffset: found.event.contentOffset };
          owner.events = [...(owner.events ?? []), start];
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
        const foundOwner =
          taskId &&
          findMessageEvent(
            this.messages,
            (e) =>
              (e.kind === "subagent_start" || (enrichment && e.kind === "subagent_done")) &&
              e.subagent?.taskId === taskId,
            agentId,
          )?.message;
        if (foundOwner) {
          if (foundOwner.detail === "summary" && isEphemeralStreamEvent(event)) return;
          const owner = this.hydrateMessage(foundOwner.id);
          if (!owner) return;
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
      if (event.kind === "tool_progress" && event.toolUseId) {
        const owner = projectToolProgress(this.messages, event, entry.live.currentMsg ?? undefined);
        if (owner) this.streamEphemeral(owner, event);
        return;
      }

      // Nothing in flight: a late tool result belongs to the call that
      // made it, and a banner (CLI notice, post-turn compaction, hook
      // failure) is a system line — opening an agent bubble for either left
      // a "streaming" message nothing would ever finish.
      if (!entry.live.currentMsg && !entry.session.isRunning) {
        if (event.kind === "tool_result" && event.toolUseId) {
          const owner = projectToolResult(this.messages, event, undefined, (m) =>
            this.hydrateMessage(m.id),
          );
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
          if (!event.interrupted && (conclusionText(currentMsg) || entry.turns.input?.finished)) {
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
            markInterrupted(currentMsg);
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
          // Reporting-worker `Review` attention invariant:
          // Blocking dialogs stay pinned until resolved; non-blocking cues
          // auto-clear on view/takeover; normal stops never interrupt.
          //
          // Only flag `delivery.needsReview = true` when a reporting worker
          // completes an unstopped, non-interrupted Lead-assigned turn (or a
          // panel-resumed continuation of one) without calling `finish_task`.
          // Direct human turns (`!input.from`) MUST NEVER set `needsReview`:
          // empirically, ~99% of sticky review flags and >90% of manual
          // `Needs you` dismissals came from direct user turns on reporting
          // workers sticking across follow-ups until `finish_task`.
          const turn = entry.turns.input;
          const input = turn && this.findMessage(turn.id);
          const delivery = input?.workerInput;
          if (
            delivery &&
            this.projectLink?.role === "worker" &&
            !this.projectLink.unreported &&
            !turn?.finished &&
            !delivery.finished &&
            !turn?.stopped &&
            !event.interrupted &&
            isLeadReviewInput(this, input)
          ) {
            delivery.needsReview = true;
            if (input.assignment?.reviewRoute) delivery.silentCommission = true;
            this.touch([input.id]);
          }
          currentMsg.status = terminalStatus;
          clearLiveTiming(currentMsg);
          // The retry succeeded; "API retry 2/10 in 5s" is no longer true.
          clearRetry(currentMsg, event);
          this.recordTerminalContext(entry, currentMsg, event.context, contextPending);
          if (event.effort) currentMsg.effort = event.effort;
          if (event.thinking) currentMsg.thinking = event.thinking;
          this.finishMessage(
            currentMsg,
            terminalStatus,
            definedFields({
              context: currentMsg.context,
              effort: event.effort || undefined,
              thinking: event.thinking || undefined,
              interrupted: currentMsg.interrupted,
            }),
          );
          this.emit({
            type: "lead_terminal",
            workspace: this,
            agentId: entry.info.id,
            reply: currentMsg,
            interrupted: !!event.interrupted,
            liveTurn: true,
          });
          if (answered(currentMsg)) this.dispatcher.onTurnAnswered(entry, true);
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
        const rateLimitEligible = activeTurn || this.dispatcher.hasGeminiTurn(entry);
        const input = entry.turns.input;
        const msg = this.ensureAgentMsg(entry);
        const from = input && this.findMessage(input.id)?.from;
        // Classify before the server announces and persists the recovery mode.
        // The refusal remains in the transcript; only its exact final span is
        // omitted from the progress check. Tools/thinking and earlier text count.
        const retry =
          rateLimit && rateLimitEligible && this.dispatcher.isWritable() && !input?.stopped
            ? this.dispatcher.planTurnLimit(entry, rateLimit)
            : undefined;
        const confirmed = !!retry;
        const refusal =
          isolation?.refusalText ??
          meta?.queueCooldown?.refusalText ??
          (rateLimit && "refusalText" in rateLimit && typeof rateLimit.refusalText === "string"
            ? rateLimit.refusalText
            : undefined);
        const progress = answered(
          msg,
          refusal && msg.content.endsWith(refusal)
            ? msg.content.slice(0, -refusal.length)
            : msg.content,
        );
        if (confirmed && progress) this.dispatcher.clearLastEnvelope(entry);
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
          !input.finished &&
          !input.answered &&
          !confirmed &&
          !this.dispatcher.hasPendingRetry(entry) &&
          this.projectLink?.role === "worker" &&
          !this.projectLink.unreported &&
          isLeadInput(from);
        if (failedWorkerTurn) {
          entry.turns.pendingFailures.push({ inputId: input.id, replyId: msg.id });
        }
        if (!confirmed && !isolation && answered(msg)) {
          this.dispatcher.onTurnAnswered(entry, false);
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
        if (retry) this.dispatcher.handleRateLimit(agentId, retry);
        else if (
          meta?.queueCooldown &&
          activeTurn &&
          !progress &&
          !input?.stopped &&
          this.dispatcher.isWritable()
        )
          this.dispatcher.pauseLimitedQueue(entry);
        this.streamed(msg, projected);
        this.finishMessage(msg, "error", definedFields({ context: msg.context }));
        this.emit({
          type: "lead_terminal",
          workspace: this,
          agentId: entry.info.id,
          reply: msg,
          interrupted: false,
          liveTurn: !!activeTurn && !confirmed && !recovery?.retry,
        });
        this.finishReply(entry);
        if (failedWorkerTurn) this.cb?.onSaveNow?.();
        return;
      }

      const msg = this.ensureAgentMsg(entry);
      const { owner, projected } = projectReplyEvent(this.messages, msg, event, (m) =>
        this.hydrateMessage(m.id),
      );
      if (!owner) return;
      if (owner === msg && event.kind === "compact" && event.context !== undefined) {
        this.updateLastContext(entry, event.context);
      }
      if (owner === msg) this.streamed(msg, projected);
      else this.streamLateToolResult(owner, projected);
    };
  }

  private finishReply(entry: AgentEntry): void {
    entry.live.currentMsg = null;
    this.dispatcher.finishReply(entry);
  }

  private makeAgentEntry(
    info: AgentInfo,
    session: HostSessionHandle,
    handler: AgentEntry["handler"],
    persisted?: Pick<
      AgentState,
      "clearCount" | "retiredSessions" | "codexHandoff" | "memoryBlockedIds" | "memoryDelivery"
    >,
  ): AgentEntry {
    return {
      info,
      session,
      codexHandoff: persisted?.codexHandoff,
      memoryBlockedIds: persisted?.memoryBlockedIds,
      memoryDelivery: persisted?.memoryDelivery,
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
      dispatch: WorkspaceDispatcher.initialState(),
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
    options?: {
      announce?: boolean;
      announceText?: string;
      // Pre-materialized Pi session to resume on first send (aside fork).
      initialSession?: { sessionId: string; sessionFile: string };
    },
  ): AgentInfo {
    const host = this.hostRegistry.get(this.hostId);
    if (!host) throw new Error(`Host not found: ${this.hostId}`);
    if (!host.connected) throw new Error(`Host not connected: ${this.hostId}`);

    const id = genId("agent");
    const isDefault = this.agents.size === 0;

    const info: AgentInfo = {
      id,
      name,
      model,
      avatar,
      color,
      isDefault,
    };
    const selected = this.cb?.geminiPools?.select(model);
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
    session.on("context", (context) => {
      const entry = this.agents.get(agentId);
      if (entry?.session === session && session.isRunning) this.updateLastContext(entry, context);
    });
    if (session.setGlobalFastSource) {
      session.setGlobalFastSource(() => Boolean(this.cb?.globalFast?.current()));
      session.on("turn_fast", (fast: boolean) => {
        const entry = this.agents.get(agentId);
        if (entry?.session !== session) return;
        entry.live.turnFast = fast;
        // A retry may reuse an already published reply across a tier change.
        const msg = entry.live.currentMsg;
        if (msg && Boolean(msg.fast) !== fast) {
          msg.fast = fast || undefined;
          this.finished(msg, msg.status, msg.content, undefined, { fast });
        }
      });
    }
    session.on("commands", (cmds: CommandInfo[]) => {
      this.emit({ type: "commands_update", workspaceId: this.id, agentId, commands: cmds });
      this.emit({ type: "session_capabilities", workspaceId: this.id, agentId });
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
    this.extensionUi.attachSession(agentId, session, () => this.agents.get(agentId));
    session.on("rateLimit", (info: { rateLimitType?: string; resetsAt?: number }) => {
      this.dispatcher.handleRateLimit(agentId, info);
    });
    session.on("deploy_activity", () => this.cb?.onDeployActivity?.());
    session.on("goalState", (active: boolean) => {
      if (!active) this.emit({ type: "background_settled", workspace: this });
    });
    session.on("backgroundTasks", () => {
      if (session.runState === "waiting") this.cb?.onDeployActivity?.();
      else if (!session.backgroundTaskList?.length)
        this.emit({ type: "background_settled", workspace: this });
      this.cb?.onSaveNow?.();
      updateAgent(true);
    });
    session.on("compaction_changed", () => updateAgent(true));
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
        if (state === "waiting") entry.turns.input.waiting = true;
        else delete entry.turns.input.waiting;
      }
      if (state !== "idle") this.cb?.onDeployActivity?.();
      this.emit({ type: "agent_state", workspaceId: this.id, agentId, state });
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
      // A turn a session's abort ended has no terminal event; this is the
      // one signal that the queue may move.
      if (state === "idle" && entry) this.dispatcher.scheduleDequeueLater(entry);
    });
    session.on("activity", (activity: string | null) => {
      const entry = this.agents.get(agentId);
      if (entry) entry.live.activity = activity;
      this.emit({ type: "agent_activity", workspaceId: this.id, agentId, activity });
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
    this.extensionUi.flushPendingDialogs(agentId);
    this.emit({ type: "commands_update", workspaceId: this.id, agentId, commands: [] });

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
    this.dispatcher.cancelAllRetries();
    this.extensionUi.flushPendingDialogs();
    await Promise.all(
      [...this.agents].map(([agentId, entry]) => this.releaseSession(agentId, entry)),
    );
    this.agents.clear();
  }

  // Attachment commits the idle room separately; an ordinary switch commits its queue and notice here.
  setDefaultAgent(agentId: string, commit?: { notice?: string }): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    if (entry.info.isDefault) return true;

    const previous = this.resolveAgent();
    const wasDefault = entry.info.isDefault;
    const defaults = [...this.agents.values()].filter((a) => a.info.isDefault);
    for (const a of defaults) a.info.isDefault = false;
    entry.info.isDefault = true;
    if (commit) {
      const notice = commit.notice ? this.systemMessage(commit.notice) : undefined;
      const lastActivityAt = this.lastActivityAt;
      if (notice) {
        this.messages.push(notice);
        this.lastActivityAt = Math.max(notice.timestamp, lastActivityAt);
      }
      try {
        this.dispatcher.transferDefaultQueue(
          previous === entry ? undefined : previous?.info.id,
          entry,
          () => this.cb?.onSaveNow?.(),
        );
      } catch (error) {
        entry.info.isDefault = wasDefault;
        for (const a of defaults) a.info.isDefault = true;
        if (notice) this.messages.pop();
        this.lastActivityAt = lastActivityAt;
        throw error;
      }
      if (notice) this.cb?.onNewMessage(this.id, notice);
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
        (m) =>
          m.queuedFor === agent.info.id ||
          (m.kind === "agent" && m.agentId === agent.info.id && !m.localCommand),
      )
    );
  }

  private replaceBackendSession(
    agent: AgentEntry,
    params: {
      stateConfig: SessionConfig;
      nextBackend: Backend;
      model: string;
      effort: string | undefined;
      fast: boolean;
    },
  ): string | undefined {
    const host = this.hostRegistry.get(this.hostId);
    if (!host?.connected || !host.replaceSession) return `Host not connected: ${this.hostId}`;
    const session = host.replaceSession(agent.info.id, {
      ...params.stateConfig,
      ...(params.nextBackend === "pi" && this.cb?.piConfig?.()),
      backend: params.nextBackend,
      model: params.model,
      effort: params.effort,
      fast: params.fast,
      ...this.sessionStorage(),
    });
    this.clearProgressTimer(agent);
    this.dispatcher.clearTimers(agent);
    this.extensionUi.flushPendingDialogs(agent.info.id);
    agent.live.context = {
      resolved: true,
      value: undefined,
      revision: agent.live.context.revision + 1,
    };
    agent.session = session;
    agent.handler = this.attachSession(agent.info.id, session);
    agent.live.runState = undefined;
    agent.live.activity = null;
    this.cb?.onSessionReplaced?.(this, session, agent.info.id);
    this.emit({
      type: "commands_update",
      workspaceId: this.id,
      agentId: agent.info.id,
      commands: session.getCommands?.() ?? [],
    });
    return undefined;
  }

  private commandContext(): WorkspaceCommandContext {
    return {
      globalFast: this.cb?.globalFast,
      lastContext: (agent) => this.lastContext(agent),
      agentState: (agent) => this.agentState(agent),
      canSwitchBackend: (agent, state) => this.canSwitchBackend(agent, state),
      modelOptions: () => this.cb?.modelOptions?.(),
      selectGeminiModel: (logicalModel) => this.cb?.geminiPools?.select(logicalModel),
      replaceBackendSession: (agent, params) => this.replaceBackendSession(agent, params),
      onModelChanged: (agent) => this.dispatcher.onModelChanged(agent),
      notifyAgentUpdated: (agent) => this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent)),
    };
  }

  setAgentEffort(agentId: string, effort: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error("Agent not found");
    const level = effort.trim().toLowerCase();
    if (!level) throw new Error("Invalid effort level");
    if (level === agent.session.getState().config.effort) return;
    const problem = applyEffortChange(agent, level, this.commandContext());
    if (problem) throw new Error(problem);
  }

  async sendMessage(
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string; path: string }>,
    quote?: MessageQuote,
    onAccepted?: (conversational?: boolean) => void,
    quoteSource?: QuoteSource,
    files?: Array<{ name: string; url: string; path: string }>,
    requestId?: string,
    authored?: { text: string; timeZone: string },
  ): Promise<void> {
    this.dispatcher.assertWritable();
    const intentId = isAdmittedIntentId(requestId) ? requestId : undefined;
    const previousAdmission = this.getRequestAdmission(intentId);
    if (previousAdmission !== undefined) {
      onAccepted?.(previousAdmission);
      return;
    }
    const roster = [...this.agents.values()].map(({ info }) => info);
    const routed = routeMessage(content, roster);
    const resolvedTarget = target || routed.agent?.id;
    let cleanContent = routed.content;

    const agent = this.resolveAgent(resolvedTarget);
    if (!agent)
      throw new Error(resolvedTarget ? `Agent not found: ${resolvedTarget}` : "No default agent");

    // A prompt must enter the queue before a later /model can test for an empty session.
    const command = files?.length
      ? null
      : tryHandleCommand(cleanContent.trim(), agent, this.commandContext());
    const cmdResult = command instanceof Promise ? await command : command;
    if (command instanceof Promise) this.dispatcher.assertWritable();
    if (cmdResult && typeof cmdResult !== "string" && "forward" in cmdResult) {
      cleanContent = cmdResult.forward;
      this.cb?.onSaveNow?.();
    } else if (cmdResult !== null) {
      if (typeof cmdResult === "string") {
        const userMsg = makeUserMessage(content, "done", {
          to: agent.info.id,
          localCommand: true,
          ...(intentId && { clientRequestId: intentId }),
        });
        const agentMsg = this.makeAgentMsg(agent.info.id);
        agentMsg.content = cmdResult;
        agentMsg.status = "done";
        agentMsg.completedAt = agentMsg.timestamp;
        agentMsg.localCommand = true;
        clearLiveTiming(agentMsg);

        const previousActivity = this.lastActivityAt;
        this.lastActivityAt = Math.max(previousActivity, userMsg.timestamp, agentMsg.timestamp);
        const start = this.messages.length;
        this.messages.push(userMsg, agentMsg);
        this.touch([userMsg.id, agentMsg.id]);
        // Never expose an admission proof for command rows a failed save rolls back.
        try {
          if (shouldPersistLocalCommand(cleanContent.trim())) this.cb?.onSaveNow?.();
        } catch (error) {
          this.messages.splice(start, 2);
          this.changed.delete(userMsg.id);
          this.changed.delete(agentMsg.id);
          this.lastActivityAt = previousActivity;
          throw error;
        }
        this.recordAdmission(intentId);
        this.cb?.onNewMessage(this.id, userMsg);
        this.cb?.onNewMessage(this.id, agentMsg);
        this.finished(agentMsg, "done", cmdResult);
      } else {
        if (cmdResult.notice) this.extensionUi.publish(agent, cmdResult.notice);
        // Fast notices have no transcript row. Only this process can reconcile them.
        if (shouldPersistLocalCommand(cleanContent.trim())) this.cb?.onSaveNow?.();
        this.recordAdmission(intentId);
      }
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
      forwardRef = asideForwardRef(quote, quote.sources);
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
    if (files?.length) {
      const paths = files.map(({ name, path }) => JSON.stringify({ name, path })).join("\n");
      prompt = `[Attached files]\n${paths}\n\n${prompt}`;
    }
    const preparedAttachments = images?.length
      ? prepareSessionAttachments(agent.session, images, this.storage?.uploadsDir)
      : undefined;
    const attachmentIds = preparedAttachments?.attachmentIds;
    if (preparedAttachments?.promptPrefix) {
      prompt = `${preparedAttachments.promptPrefix}${prompt || "Please look at the attached image(s)."}`;
    }

    // A direct user message means the human has taken over the worker:
    // clear any prior `Review` attention so it never resurrects later.
    this.clearNeedsReview();
    const conversational = !cleanContent.trimStart().startsWith("/");
    await this.dispatcher.admitManual(
      agent,
      content,
      prompt,
      {
        images: msgImages?.length ? msgImages : undefined,
        files: files?.map(({ name, url }) => ({ name, url })),
        forwardRef,
        quote,
        attachmentIds,
        authored:
          authored && conversational && cmdResult === null
            ? { ...authored, text: routeMessage(authored.text, roster).content }
            : undefined,
        clientRequestId: intentId,
      },
      conversational,
      () => onAccepted?.(conversational),
    );
  }

  pushAsideDivider(divider: AsideDividerMeta): Message {
    const content = formatAsideDivider(divider);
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
    onAdmitted?: (failedTargets: Array<{ agentId: string; error: string }>) => void,
    meta?: Pick<Message, "forwardRef" | "quote" | "images" | "files">,
  ): Promise<{ failedTargets: Array<{ agentId: string; error: string }> }> {
    this.dispatcher.assertWritable();
    if (!targets.length) throw new Error("No target advisors specified");
    const resolved = targets.map((t) => {
      const agent = this.agents.get(t.agentId);
      if (!agent) throw new Error(`Agent not found: ${t.agentId}`);
      return { agent, ...t };
    });
    const fanout = genId("fanout");
    // Target 0 admits synchronously first: its admission failure throws. Later
    // synchronous admission failures are collected in failedTargets, and
    // onAdmitted fires immediately once every target is admitted (before cold
    // backend startup/dispatch settles, matching normal chat send_receipt).
    const sends: Promise<void>[] = [];
    const sendAgentIds: string[] = [];
    const failedTargets: Array<{ agentId: string; error: string }> = [];
    const first = resolved[0];
    const firstSending = this.dispatcher.startManual(
      first.agent,
      content,
      first.prompt,
      {
        ...meta,
        aside: { fanout, index: 0, included: first.included },
        ...(first.attachmentIds?.length ? { attachmentIds: first.attachmentIds } : undefined),
      },
      false,
    );
    if (firstSending) {
      sends.push(firstSending);
      sendAgentIds.push(first.agentId);
    }
    for (let index = 1; index < resolved.length; index++) {
      const t = resolved[index];
      try {
        const sending = this.dispatcher.startManual(
          t.agent,
          content,
          t.prompt,
          {
            ...meta,
            aside: { fanout, index, included: t.included },
            ...(t.attachmentIds?.length ? { attachmentIds: t.attachmentIds } : undefined),
          },
          false,
        );
        if (sending) {
          sends.push(sending);
          sendAgentIds.push(t.agentId);
        }
      } catch (error) {
        failedTargets.push({
          agentId: t.agentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    onAdmitted?.([...failedTargets]);
    const settled = await Promise.allSettled(sends);
    for (let index = 0; index < settled.length; index++) {
      const outcome = settled[index];
      if (outcome.status !== "rejected") continue;
      if (sendAgentIds[index] === first.agentId) throw outcome.reason;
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
    if (!msg.from) entry.turns.pendingFailures = [];
    entry.turns.input = { id: msg.id, replies: [] };
    if (msg.from) entry.turns.delivered = entry.turns.input;
    entry.live.currentMsg = this.makeAgentMsg(agentId, entry.live.turnFast);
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

  assertWritable(): void {
    this.dispatcher.assertWritable();
  }

  deliver(
    text: string,
    from: MessageOrigin,
    prompt: string,
    assignment?: Message["assignment"],
  ): "sent" | "queued" | "steered" {
    if (from.role === "lead" || assignment) this.clearNeedsReview();
    return this.dispatcher.deliver(text, from, prompt, assignment);
  }

  private beginDispatchTurn(entry: AgentEntry, envelope: PromptEnvelope): void {
    entry.live.turnFast = undefined;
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
    reportKind?: ReportKind,
  ): Message {
    return this.dispatcher.ensureReportQueued(id, agentId, envelope, from, content, reportKind);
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
    return this.extensionUi.hasPendingDialogs;
  }

  getExtensionUi(): ExtensionUiSnapshot[] {
    return this.extensionUi.getExtensionUi(this.agents.values());
  }

  getPendingDialogs(): UiDialogRequest[] {
    return this.extensionUi.getPendingDialogs();
  }

  respondToUiDialog(
    agentId: string,
    generation: number,
    requestId: string,
    response: UiDialogResponse,
    actor: UiDialogResponder = "user",
  ) {
    return this.extensionUi.respondToUiDialog(
      agentId,
      generation,
      requestId,
      response,
      actor,
      () => this.agents.get(agentId)?.session,
    );
  }

  async seal(): Promise<void> {
    this.sealed = true;
    this.disposed = true;
    this.extensionUi.flushPendingDialogs();
    this.dispatcher.seal();
    await Promise.allSettled(
      [...this.agents].map(async ([agentId, entry]) => {
        await this.releaseSession(agentId, entry);
        this.finalizeAbort(entry, true, "user", false);
      }),
    );
    this.cb?.onSaveNow?.();
  }

  unseal(): void {
    if (!this.sealed) return;
    const host = this.hostRegistry.get(this.hostId);
    if (!host?.connected) throw new Error(`Host not connected: ${this.hostId}`);
    // Seal destroyed the registered handles and listeners, not the conversation.
    for (const [id, entry] of this.agents) {
      entry.session = host.restoreSession(id, entry.session.getState());
      entry.handler = this.attachSession(id, entry.session);
    }
    // The dispatcher reads these flags through isDisposed on every admission.
    this.sealed = this.disposed = false;
  }

  // Restored handles still supply metadata. Release them without loading or rewriting history.
  async releaseSealedSessions(): Promise<void> {
    if (!this.sealed) return;
    this.disposed = true;
    await Promise.allSettled(
      [...this.agents].map(([agentId, entry]) => this.releaseSession(agentId, entry)),
    );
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
    this.emit({ type: "lead_stop", workspace: this, agentId });
    this.abortEntry(entry, "user");
    if (this.projectLink?.role === "worker") this.cb?.onSaveNow?.();
  }

  abortAll(by: "user" | "restart" | "lead" = "user"): void {
    if (by === "user") this.emit({ type: "lead_stop", workspace: this });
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

  // Per-agent interruptible activity (opening dispatch, streaming reply, or
  // non-idle runState) that Stop, abort, or clearContext records as stopped.
  private hasWork(entry: AgentEntry): boolean {
    return (
      this.dispatcher.isOpening(entry) ||
      entry.live.currentMsg?.status === "streaming" ||
      this.agentState(entry) !== "idle"
    );
  }

  // An unresponsive turn can be stopped by abort only if nothing else needs
  // the process. Pi also lists foreground children as non-cancellable cards.
  // Codex uses that same flag for independent commands and subagents.
  private interruptFallback(entry: AgentEntry): void {
    const { session } = entry;
    const { config, asyncTasks } = session.getState();
    const background =
      asyncTasks?.length ||
      session.backgroundTaskList?.some(
        (task) =>
          (task.status == null || isOutstandingSubagentStatus(task.status)) &&
          !(config.backend === "pi" && task.type === "local_agent" && task.cancellable === false),
      );
    if (!background) return this.abortAgent(entry.info.id);
    const opening = this.dispatcher.opening(entry);
    if (opening && (!opening.writeClaimed || !session.isRunning)) {
      // Invalidate the dispatcher's before-write fence without killing the shared backend.
      this.dispatcher.cancelOpeningPrompt(entry, "Cancelled by user");
      this.finalizeAbort(entry, true);
      if (this.projectLink?.role === "worker") this.cb?.onSaveNow?.();
    } else if (!session.isRunning) this.settleStale(entry);
    else if (!session.interruptPending)
      throw new Error("Could not interrupt this turn without stopping background tasks");
  }

  async interruptAgent(agentId: string): Promise<void> {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    this.emit({ type: "lead_stop", workspace: this, agentId });
    if (this.dispatcher.hasPendingRetry(entry)) this.dispatcher.dropRetry(entry);
    const session = entry.session;
    const opening = this.dispatcher.opening(entry);
    if (
      !session.interrupt ||
      session.interruptPending ||
      (opening && (!session.isRunning || !opening.writeClaimed))
    ) {
      return this.interruptFallback(entry);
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
      this.agents.get(agentId)?.session === session &&
      session.isRunning &&
      entry.turns.input === inputBefore &&
      entry.live.currentMsg?.id === msgBefore
    ) {
      this.interruptFallback(entry);
    }
  }

  async interruptAll(): Promise<void> {
    await Promise.all([...this.agents.keys()].map((id) => this.interruptAgent(id)));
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
      markInterrupted(entry.live.currentMsg);
      this.settle(entry.live.currentMsg, staleStatus);
    }
    entry.live.currentMsg = null;
    this.settleStale(entry, staleStatus);
    this.endedTurn(entry);
    if (scheduleDequeue && !this.disposed) this.dispatcher.scheduleDequeueLater(entry);
  }

  async closeForAttachment(): Promise<void> {
    const host = this.hostRegistry.get(this.hostId);
    if (!host?.connected) throw new Error("Host not connected");
    const closed = await Promise.allSettled(
      [...this.agents.keys()].map((id) => host.destroySession(id)),
    );
    const failed = closed.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  attachmentState(project: string, cwd: string): WorkspaceState {
    const { messages: _messages, ...state } = this.getState();
    state.cwd = cwd;
    state.normalizedCwd = canonicalPath(cwd);
    state.project = project;
    for (const agent of state.agents) {
      const config = { ...agent.session.config, cwd, normalizedCwd: state.normalizedCwd };
      if (config.backend === "codex" && agent.session.sessionId) {
        this.retireContext(this.agents.get(agent.id)!, agent);
        agent.session = {
          sessionId: null,
          usage: emptyUsage(),
          config,
        };
        agent.codexHandoff = true;
      } else agent.session.config = config;
    }
    return state;
  }

  reopenAfterAttachment(state: WorkspaceState): void {
    const host = this.hostRegistry.get(this.hostId)!;
    this.cwd = state.cwd;
    this.normalizedCwd = canonicalPath(state.cwd);
    this.project = state.project;
    this.projectLink = state.projectLink;
    this.git = null;
    this.pr = null;
    for (const agent of state.agents) {
      const entry = this.agents.get(agent.id)!;
      entry.session.removeAllListeners();
      entry.retiredSessions = agent.retiredSessions ?? [];
      entry.codexHandoff = agent.codexHandoff;
      entry.session = host.restoreSession(agent.id, agent.session);
      entry.handler = this.attachSession(agent.id, entry.session);
      entry.live.runState = undefined;
      entry.live.activity = null;
      this.cb?.onSessionReplaced?.(this, entry.session, agent.id);
      this.emit({
        type: "commands_update",
        workspaceId: this.id,
        agentId: agent.id,
        commands: entry.session.getCommands?.() ?? [],
      });
    }
  }

  private retireContext(entry: AgentEntry, destination?: AgentState): void {
    const state = entry.session.getState();
    const backend = state.config.backend ?? backendForModel(entry.info.model);
    const sessionId = state.sessionId || null;
    const sessionFile = backend === "pi" ? state.sessionFile || null : null;
    // Native Codex occupancy includes retained output, not just request input.
    const lastPromptTokens = backend === "codex" ? null : (this.lastContext(entry)?.tokens ?? null);
    const { materialized, acpSessionIds } = inspectSessionFileEvidence(
      sessionFile,
      backend === "pi" ? { sessionId, dataDir: this.storage?.dataDir } : undefined,
    );
    this.memorySubmissions.delete(entry);
    delete entry.memoryDelivery;
    if (!destination) entry.clearCount++;
    if (backend === "codex" ? !sessionId : !materialized && acpSessionIds.length === 0) return;
    const retired: RetiredAgentSession = {
      id: genId("epoch"),
      backend,
      model: entry.info.model || state.config.model || null,
      physicalModel: state.config.model || null,
      sessionId,
      sessionFile,
      ...(backend === "codex" && state.codexRollout && { codexRollout: state.codexRollout }),
      ...(acpSessionIds.length > 0 && { acpSessionIds }),
      clearedAt: Date.now(),
      lastPromptTokens,
    };
    (destination ?? entry).retiredSessions = [retired, ...entry.retiredSessions].slice(
      0,
      MAX_RETIRED_SESSIONS,
    );
  }

  clearContext(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    if (!entry.session.isRunning && entry.dispatch.phase.kind === "idle") {
      entry.session.releaseUnverifiedIsolation?.();
    }
    if (this.dispatcher.dispatchHeld(entry)) return false;
    if (this.hasWork(entry) && entry.turns.input) entry.turns.input.stopped = "user";
    entry.turns.pendingFailures = [];
    if (this.dispatcher.hasPendingRetry(entry)) this.dispatcher.dropRetry(entry);
    this.retireContext(entry);
    delete entry.codexHandoff;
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
      systemKind: "context_cleared",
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
    const runState = this.agentState(a);
    const busy = a.session.isRunning || this.dispatcher.isOpening(a);
    const backgroundTasks = a.session.backgroundTaskList ?? [];
    const turnProgress =
      busy || runState !== "idle"
        ? summarizeTurnProgress(
            this.messagesLoaded ? this.messages : [],
            a.info.id,
            backgroundTasks,
          )
        : undefined;
    return {
      ...a.info,
      steerTurnId: this.dispatcher.steerTurnId(a),
      ...definedFields({
        canSwitchBackend: this.canSwitchBackend(a, state),
        busy,
        networkWaiting: a.live.networkWaiting,
        retryPending: this.dispatcher.hasPendingRetry(a),
        state: runState,
        activity: a.live.activity,
        turnProgress,
        lastStreamAt: a.live.lastStreamAt ?? undefined,
        compacting: a.session.isCompacting || undefined,
        retryLabel: a.live.retryLabel || undefined,
        effort: state.config.effort ?? null,
        effectiveEffort: effectiveEffort || undefined,
        effortLevels: agentEffortLevels(a, a.info.model, this.cb?.modelOptions?.()) ?? [],
        supportsFast: !!a.session.setFastMode && supportsFastMode(a.info.model),
        fast: Boolean(state.config.fast),
        goal: state.config.goal ?? null,
        backgroundTasks,
        backend: state.config.backend,
        context,
      }),
    };
  }

  // Undefined hides occupancy for fresh, cleared, and archived histories.
  // Null is an explicitly unknown backend boundary: both it and compaction
  // stop the search so older occupancy never resurfaces.
  private lastContext(a: AgentEntry): ContextUsage | null | undefined {
    if (this.isArchived || !this.messagesLoaded) return undefined;
    const cached = a.live.context.resolved ? a.live.context : this.resolveHistoryContext(a);
    if (!cached.value) return cached.value;
    // Native usage can report a smaller effective window than the catalog. Only
    // substitute the catalog window when another model will consume this history.
    const model = a.session.effectiveModel ?? a.info.model;
    const context = cached.value;
    if (cached.model === model) return context;
    const window =
      a.session.getAvailableModels?.().find((m) => m.id === model)?.contextWindow ??
      this.cb?.modelOptions?.().find((m) => m.id === model)?.contextWindow ??
      findModelOption(model)?.contextWindow;
    return window && window > 0 && Number.isSafeInteger(window) && window !== context.window
      ? { ...context, window }
      : context;
  }

  private resolveHistoryContext(a: AgentEntry) {
    let model: string | undefined;
    let found: ContextUsage | null | undefined;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.agentId !== a.info.id) continue;
      // Older clear markers carried context: null. They mean absent, not an
      // unknown turn boundary, regardless of what older messages recorded.
      if (isContextClearedMessage(m)) break;
      if (m.context !== undefined) {
        found = m.context;
        // A missing source model is not evidence of a switch. Preserve its native window.
        model = m.model ?? a.info.model;
        break;
      }
      if (isCompactedMessage(m)) {
        found = null;
        break;
      }
    }
    a.live.context = { resolved: true, value: found, model, revision: a.live.context.revision };
    return a.live.context;
  }

  private projectAsideInfo(): AsideInfo | undefined {
    return buildAsideInfo(
      this.aside,
      this.messages,
      this.messagesLoaded,
      this.cachedAsideSummary,
      this.asideSummaryAgents(),
    );
  }

  getSessionPreview(): SessionPreview {
    if (!this.messagesLoaded) return this.cachedPreview;
    if (this.aside) return { lastPreview: summarizeLastPreview(this.messages) };
    return summarizeSessionPreview(this.messages);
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
      ...this.getSessionPreview(),
      archivedAt: this.archivedAt,
      ...(this.projectLink && { projectLink: this.projectLink }),
      ...(aside && { aside }),
      unread: this.unseen,
      lastResult: this.lastResult,
      hasPendingQuestions: this.getPendingDialogs().some(isQuestionDialog),
      hasTerminalFailure: this.hasTerminalFailure,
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
          ...(a.codexHandoff && { codexHandoff: a.codexHandoff }),
          ...(a.memoryDelivery && { memoryDelivery: a.memoryDelivery }),
          ...(a.memoryBlockedIds?.length && { memoryBlockedIds: a.memoryBlockedIds }),
          ...(a.clearCount > 0 && { clearCount: a.clearCount }),
          ...(a.retiredSessions.length > 0 && { retiredSessions: a.retiredSessions }),
          ...(delivered && { delivered }),
          ...(a.turns.pendingFailures.length && { pendingTurnFailures: a.turns.pendingFailures }),
          ...this.dispatcher.persistedHold(a),
        };
      }),
      messages: this.messagesLoaded ? this.messages.map(withoutLiveTiming) : undefined,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      ...this.getSessionPreview(),
      archivedAt: this.archivedAt,
      ...(this.sealed ? { sealed: true } : {}),
      projectLink: this.projectLink ?? undefined,
      aside: persistAsideState(
        this.aside,
        this.messages,
        this.messagesLoaded,
        this.cachedAsideSummary,
        this.asideSummaryAgents(),
      ),
      attention: {
        unread: this.unseen,
        lastResult: this.lastResult,
        awaitsUser: this.projectedAttention.pendingDecision || this.projectedAttention.needsReview,
        ...(this.hasTerminalFailure && { hasTerminalFailure: true }),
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
    ws.cachedPreview = { lastPreview: state.lastPreview, lastExchange: state.lastExchange };
    ws.sealed = state.sealed === true;
    if (ws.sealed) ws.disposed = true;
    ws.projectLink = state.projectLink;
    ws.leadOutage = state.leadOutage;
    // Old unread counts included input, placeholders, and system messages.
    ws.unseen = state.attention?.unread ?? 0;
    ws.lastResult = state.attention?.lastResult;
    ws.hasTerminalFailure = state.attention?.hasTerminalFailure ?? false;
    ws.projectedAttention.needsReview = state.attention?.awaitsUser ?? false;
    // No messages: the history could not be read, and a save must not
    // write an empty one over it.
    ws.messagesLoaded = Array.isArray(state.messages);
    const cut = new Set<string>();
    const activeTasks = new Map(state.agents.map((a) => [a.id, activeSubagentTaskIds(a.session)]));
    ws.messages = (Array.isArray(state.messages) ? state.messages : []).map((m) => {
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
        markInterrupted(msg);
        ws.changed.add(m.id);
        cut.add(m.id);
      }
      if (restoreMessage(msg, activeTasks.get(msg.agentId ?? ""))) ws.touch([msg.id]);
      return msg;
    });
    ws.seedAdmissions();
    ws.dispatcher.restoreQueue(new Set(state.agents.map((a) => a.id)));
    const lastMsg = ws.messages[ws.messages.length - 1];
    ws.lastActivityAt = Math.max(
      state.lastActivityAt ?? 0,
      lastMsg?.timestamp ?? 0,
      state.createdAt,
    );

    const host = hostRegistry.get(hostId) ?? hostRegistry.getDefault()!;
    for (const agentState of state.agents) {
      // Normalize legacy effort-qualified ACP model IDs (e.g. claude-opus-5-5-high)
      // in memory on restore while preserving their effort intent without rewriting disk state.
      const legacyAgent = splitAcpEffortModel(agentState.model);
      const legacySession =
        typeof agentState.session.config.model === "string"
          ? splitAcpEffortModel(agentState.session.config.model)
          : undefined;
      const restoredModel = legacyAgent?.model ?? agentState.model;
      const restoredSessionModel = legacySession?.model ?? agentState.session.config.model;
      const restoredEffort =
        agentState.session.config.effort ?? legacySession?.effort ?? legacyAgent?.effort;
      const session = host.restoreSession(agentState.id, {
        ...agentState.session,
        config: {
          ...agentState.session.config,
          ...(restoredSessionModel !== undefined ? { model: restoredSessionModel } : undefined),
          ...(restoredEffort !== undefined ? { effort: restoredEffort } : undefined),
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
          model: restoredModel,
          avatar: agentState.avatar,
          color: agentState.color,
          isDefault: agentState.isDefault,
        },
        session,
        handler,
        agentState,
      );
      const restoredEnvelope =
        agentState.lastEnvelope ??
        (legacyPrompt != null ? { inputId: genId("input"), text: legacyPrompt } : undefined);
      ws.dispatcher.restoreHold(entry, agentState, restoredEnvelope);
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

    if (
      state.attention?.awaitsUser &&
      ws.projectLink?.role === "worker" &&
      !ws.projectLink.unreported &&
      !ws.messages.some((m) => m.workerInput)
    )
      ws.restoreReview();
    return ws;
  }

  // Upgrade an aggregate wait only with a completed, attributable Lead-assigned
  // reply. Direct human turns never qualify, and persisted dialogs expire with
  // the owning process.
  private restoreReview() {
    const reply = [...this.messages].reverse().find((m) => m.kind === "agent" && !m.localCommand);
    if (
      !reply?.agentId ||
      reply.status !== "done" ||
      isInterruptedMessage(reply) ||
      reply.events?.some(
        (e) =>
          e.kind === "tool_use" && e.toolName === "mcp__panel__finish_task" && !e.toolResultIsError,
      )
    )
      return;
    const turn = this.agents.get(reply.agentId)?.turns.delivered;
    const inputId = reply.replyTo ?? (turn?.replies.includes(reply.id) ? turn.id : undefined);
    const input = inputId && this.findMessage(inputId);
    if (
      !input ||
      input.status !== "done" ||
      input.triggerId ||
      input.localCommand ||
      turn?.finished ||
      turn?.stopped
    )
      return;
    const task = turn ? this.findMessage(turn.id) : undefined;
    if (input.assignment?.stopped || task?.assignment?.stopped) return;
    const leadOrigin =
      input.from?.role === "lead" ||
      !!input.assignment ||
      (input.from?.role === "panel" && !!task && (task.from?.role === "lead" || !!task.assignment));
    if (!leadOrigin) return;
    if (task?.assignment && task !== input) {
      task.workerInput = { agentId: reply.agentId, order: 1, scopeId: task.id };
      this.touch([task.id]);
    }
    input.workerInput = {
      agentId: reply.agentId,
      order: task?.workerInput ? 2 : 1,
      scopeId: task?.assignment ? task.id : input.id,
      needsReview: true,
    };
    this.touch([input.id]);
  }
}

// Reporting-worker `Review` eligibility predicate shared by live turn
// completion (`workspace.ts`) and attention projection (`reporting.ts`).
// Direct human turns (`!m.from`) and retired/stopped assignments never qualify.
export function isLeadReviewInput(
  w: Pick<Workspace, "findMessage">,
  m: Pick<Message, "from" | "assignment" | "workerInput">,
): boolean {
  if (m.assignment?.stopped) return false;
  const scope = m.workerInput ? w.findMessage(m.workerInput.scopeId) : undefined;
  if (scope?.assignment?.stopped) return false;
  if (m.from?.role === "lead" || !!m.assignment) return true;
  if (m.from?.role === "panel" && scope) {
    return scope.from?.role === "lead" || !!scope.assignment;
  }
  return false;
}

function isInFlightMessageStatus(status: MessageStatus): boolean {
  return status === "streaming" || status === "starting" || status === "dispatching";
}

function isUnsettledMessageStatus(status: MessageStatus): boolean {
  return status === "queued" || isInFlightMessageStatus(status);
}

function activeSubagentTaskIds(session: SessionState): Set<string> {
  return new Set(session.asyncTasks?.map((task) => task.taskId));
}

function restoreMessage(
  msg: Message & { queuedPrompt?: string },
  activeTasks?: ReadonlySet<string>,
): boolean {
  clearLiveTiming(msg);
  if (msg.detail !== "summary" && msg.events) normalizeEvents(msg.events, activeTasks);
  const steering = msg.steering !== undefined;
  delete msg.steering;
  if (msg.queuedPrompt === undefined) return steering;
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

// A turn the user stopped keeps what it said, marked both structurally and visibly.
function markInterrupted(msg: Message): void {
  msg.content = msg.content
    ? `${msg.content}\n\n${INTERRUPTED_REPLY_MARKER}`
    : INTERRUPTED_REPLY_MARKER;
  msg.interrupted = true;
}

function isCompactedMessage(msg: Message): boolean {
  return Boolean(msg.events?.some(isCompletedCompactEvent));
}
