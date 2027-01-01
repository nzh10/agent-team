import type { Backend } from "../config/presets";
import type {
  StreamEvent,
  SessionState,
  ContextUsage,
  RunState,
  PromptEnvelope,
  DispatchAttempt,
  ExtensionUiSnapshot,
} from "../session/types";
import type { GeminiPoolRouter } from "../quota/gemini-pools";
import type { ScheduleStore } from "./schedule-store";
import type { GitInfo, PrInfo } from "../repo/git";
import type { HostSessionHandle, SessionEventMeta } from "../session/handle";
import type { AsideState } from "../../../shared/aside";
import type {
  AgentBaseInfo,
  AgentRuntimeInfo,
  ForwardRef,
  MessageAttachment,
  MessageKind,
  MessageOrigin,
  MessageQuote,
  ProjectLink,
  ProjectRole,
  ReviewMode,
  ReviewStatus,
  ReviewVerdict,
  SystemMessageKind,
  WireMessage,
  SessionPreview,
  WireWorkspaceInfo,
} from "../../../shared/workspace-types";
export {
  isContextClearedMessage,
  isInterruptedMessage,
  originLabel,
} from "../../../shared/workspace-types";
export type {
  AgentBaseInfo,
  AgentRuntimeInfo,
  ForwardRef,
  MessageAttachment,
  MessageKind,
  MessageOrigin,
  MessageQuote,
  ProjectLink,
  ProjectRole,
  ReviewMode,
  ReviewStatus,
  ReviewVerdict,
  SystemMessageKind,
};
export type {
  AsideAdvisorLastReply,
  AsideAdvisorMeta,
  AsideAdvisorSpec,
  AsideAnchorSnapshot,
  AsideDividerMeta,
  AsideForwardRefSource,
  AsideInfo,
  AsideMessageMeta,
  AsideQuoteSource,
  AsideState,
} from "../../../shared/aside";

// The hold survives cutoff and restart: draining the saved inbox must not wake a
// stopped Lead. A manual message releases it. Never reconstruct it from history.
export interface LeadOutage {
  id: string;
  agentId: string;
  started: number;
  deadline: number;
  next: number;
  attempts: number;
  supersedes: string[];
  retainedReports: string[];
  originInputId?: string;
  reason: string;
  phase: "waiting" | "sending" | "held";
  batch?: {
    id: string;
    reports: string[];
    parts?: ReportPart[];
    manual: boolean;
    manualFollowUp?: boolean;
    progress?: boolean;
    admitted?: boolean;
    completed?: boolean;
    replyId?: string;
    terminalFailure?: "retryable" | "hold";
  };
}

export interface QuoteSource {
  sessionName: string;
  projectName?: string;
  cwd: string;
  agent?: Pick<AgentInfo, "name" | "avatar">;
}

export interface WorkScope {
  objectiveInstanceId?: string;
  objectiveId?: string;
  taskIds: string[];
  issueIds: string[];
  issueInstances?: Record<string, string>;
}

export interface ReportPart {
  reportId: string;
  workerWsId: string;
  start: number;
  end: number;
}

export interface WorkReferences {
  inspectReportId?: string;
  evidenceReportId?: string;
}

export interface ReviewBinding {
  sessionId: string;
  mode: ReviewMode;
  maxRounds: number;
  // HEAD captured at dispatch so code_blind covers all commits even on local main.
  baseSha?: string;
}

export interface ReviewRouteContext {
  candidate?: { cwd: string; branch?: string; headSha?: string; trackedClean?: boolean };
  priorEvidenceReportId?: string;
  reportId: string;
  authorWsId: string;
  authorName: string;
  mode: ReviewMode;
  round: number;
  maxRounds: number;
  git?: {
    cwd: string;
    baseSha: string;
    headSha: string;
    previousHeadSha?: string;
    rebased?: boolean;
    diffStat?: string;
    diffExcerpt?: string;
  };
}

export interface Assignment extends WorkScope, WorkReferences {
  // Only the bounded criteria actually supplied with the assignment.
  criteria?: Array<{ task?: string; issue?: string; text: string }>;
  noteVersions?: Record<string, string>;
  baseline?: { agentId: string; fields: Record<string, string> };
  assignmentId: string;
  reviewedReportId?: string;
  review?: ReviewBinding;
  startSha?: string;
  reviewProxy?: WireMessage["reviewProxy"];
  reviewRoute?: ReviewRouteContext;
  reviewRound?: number;
  stopped?: true;
}

export interface Message extends Omit<WireMessage, "events" | "localCommand"> {
  events?: StreamEvent[];
  localCommand?: true;
  // Full quoted passage persisted for aside follow-up context (stripped on wire).
  asideQuote?: { fromAgent: string; content: string };
  // Queued-message bookkeeping: the fully built prompt to dispatch (kept on the message so queues survive restarts).
  queuedEnvelope?: PromptEnvelope;
  // Capture original prose before queue persistence. Only confirmed delivery can submit it.
  pendingSubmission?: Pick<UserSubmission, "text" | "timeZone" | "projectId">;
  dispatchAttempt?: DispatchAttempt;
  assignment?: Assignment;
  // Captured at confirmed delivery, before queuedFor is cleared. Admission
  // order differs from delivery order for queued and steered messages.
  workerInput?: {
    agentId: string;
    order: number;
    scopeId: string;
    needsReview?: true;
    // Set when a review-routed commission finishes silently without finish_task,
    // kept separate from user-facing needsReview so clearing Needs you does not
    // suppress superseded commission release.
    silentCommission?: true;
    finished?: true;
  };
  reportBatch?: { id: string; parts: ReportPart[] };
}

export type AgentInfo = AgentBaseInfo;

export const MAX_RETIRED_SESSIONS = 15;

export interface RetiredAgentSession {
  /** Stable opaque epoch identity; never a filesystem path. */
  id: string;
  backend: Backend;
  /** Logical display model; physicalModel preserves dual-pool routing for source classification. */
  model: string | null;
  physicalModel?: string | null;
  sessionId: string | null;
  codexRollout?: string;
  sessionFile: string | null;
  /** Oldest segment first, current binding last, frozen before ACP's registry can evict it. */
  acpSessionIds?: string[];
  clearedAt: number;
  lastPromptTokens: number | null;
}

export interface DeliveredMemory {
  version: number;
  digest: string;
}
interface MemoryDelivery {
  epoch: string;
  cards: [string, DeliveredMemory][];
}

export interface AgentState extends AgentInfo {
  session: SessionState;
  codexHandoff?: true;
  memoryBlockedIds?: string[];
  memoryDelivery?: MemoryDelivery;
  /** Total successful clear operations, independent of the retired history cap. */
  clearCount?: number;
  /** Materialized retired sessions, newest first, capped at MAX_RETIRED_SESSIONS. */
  retiredSessions?: RetiredAgentSession[];
  // AgentEntry.delivered, and whether the agent got another message since.
  delivered?: TurnInput & { since?: boolean };
  pendingTurnFailures?: PendingTurnFailure[];
  // A rate-limit pause still to be retried, with the prompt the retry sends.
  pausedUntil?: number;
  lastEnvelope?: PromptEnvelope;
  geminiRetry?: GeminiRetry;
  // An independent queue wake has no replayable input.
  queuePausedUntil?: number;
}

export interface WorkspaceInfo extends Omit<
  WireWorkspaceInfo,
  "git" | "pr" | "agents" | "messages" | "archivedAt" | "unread"
> {
  git: GitInfo | null;
  pr: PrInfo | null;
  agents: AgentRuntimeInfo[];
  messages: Message[];
  // Set while the workspace is archived (idle past the configured window or
  // archived by hand). Archived workspaces keep their history on disk only.
  archivedAt: number | null;
  // Actionable results since any client last read the session.
  unread: number;
}

export interface WorkspaceState extends SessionPreview {
  leadOutage?: LeadOutage;
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  normalizedCwd?: string;
  agents: AgentState[];
  // Absent when the workspace's history is not loaded in memory; the
  // persistence layer then keeps whatever is already on disk.
  messages?: Message[];
  createdAt: number;
  lastActivityAt?: number;
  archivedAt?: number | null;
  sealed?: boolean;
  projectLink?: ProjectLink;
  aside?: AsideState;
  attention?: {
    unread: number;
    lastResult?: WorkspaceInfo["lastResult"];
    awaitsUser: boolean;
    hasTerminalFailure?: boolean;
  };
}

// Mutually exclusive queue-hold / retry states for an agent.
export interface GeminiRetry {
  mode: "queue" | "resume";
  physicalModel: string;
}

export interface WorkspaceRateLimit {
  rateLimitType?: string;
  resetsAt?: number;
  turnFinal?: true;
  // Absolute local wake time. An available alternate can be used immediately.
  geminiRetry?: { model: string; at: number };
}

export type AgentHoldState =
  | { readonly kind: "none" }
  // Spaced start pause: lifts automatically when the timer expires; never persisted.
  | { readonly kind: "spacing"; readonly until: number }
  // A local cooldown wakes only queued work. No replay or carry-on.
  | { readonly kind: "queue_cooldown"; readonly until: number }
  // Usage/rate-limit backoff: persisted across restarts; retries `envelope` or carries on.
  | {
      readonly kind: "rate_limit_retry";
      readonly until: number;
      readonly envelope?: PromptEnvelope;
      readonly gemini?: GeminiRetry;
    }
  // Backend-initiated process isolation handoff: runs once after the isolated process exits.
  | {
      readonly kind: "isolation_resume";
      readonly source: string;
      readonly mode: "replay" | "continue";
      readonly envelope?: PromptEnvelope;
    };

export function isRetryPending(
  hold: AgentHoldState,
): hold is Extract<AgentHoldState, { readonly kind: "rate_limit_retry" | "isolation_resume" }> {
  return hold.kind === "rate_limit_retry" || hold.kind === "isolation_resume";
}

export function needsWake(hold: AgentHoldState): boolean {
  return hold.kind === "queue_cooldown" || isRetryPending(hold);
}

export function holdDeadline(hold: AgentHoldState): number | undefined {
  return "until" in hold ? hold.until : undefined;
}

export function isAgentHeld(hold: AgentHoldState, now = Date.now()): boolean {
  return needsWake(hold) || (hold.kind === "spacing" && now < hold.until);
}

// Mutually exclusive dispatch fence states owned by WorkspaceDispatcher.
export type AgentDispatchPhase =
  | { readonly kind: "idle" }
  | {
      readonly kind: "opening";
      readonly envelope: PromptEnvelope;
      readonly input?: Message;
      writeClaimed: boolean;
      replied: boolean;
      memory?: Array<
        (previous: Message["memory"], replyId: string) => NonNullable<Message["memory"]>
      >;
      deliveryTimer?: ReturnType<typeof setTimeout>;
    }
  | { readonly kind: "probing_recovery" };

// Context at the latest boundary: explicitly separates unresolved cache from an
// intentionally absent (undefined) or unknown (null) backend occupancy value.
export type ContextCache =
  | { readonly resolved: false; readonly revision: number }
  | {
      readonly resolved: true;
      readonly value: ContextUsage | null | undefined;
      readonly model?: string;
      readonly revision: number;
    };

export interface AgentLiveState {
  currentMsg: Message | null;
  turnFast?: boolean;
  // Abort reason active while `session.abort()` runs: a backend may emit its
  // interrupted result synchronously from abort(), before finalizeAbort.
  abortingBy?: "user" | "restart" | "lead";
  runState?: RunState;
  activity: string | null;
  lastStreamAt?: number;
  retryLabel?: string;
  networkWaiting: boolean;
  extensionUi?: ExtensionUiSnapshot;
  context: ContextCache;
  progressTimer?: ReturnType<typeof setTimeout>;
}

export interface AgentDispatchState {
  phase: AgentDispatchPhase;
  hold: AgentHoldState;
  // Last prompt dispatched to the session — the retry unit for rate limits.
  lastEnvelope?: PromptEnvelope;
  // Actual route pinned for this turn, even if /model selects a different next turn.
  geminiTurn?: { logicalModel: string; physicalModel: string };
  activeReportId?: string;
  scheduledTurn?: { row: Message; ended: boolean };
  dequeueTimer?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
}

export interface AgentTurnHistory {
  // The message the agent got last, and the last one from another session
  // (the same record while nothing came after it).
  input?: TurnInput;
  delivered?: TurnInput;
  pendingFailures: PendingTurnFailure[];
}

export interface AgentEntry {
  info: AgentInfo;
  session: HostSessionHandle;
  codexHandoff?: true;
  memoryBlockedIds?: string[];
  memoryDelivery?: MemoryDelivery;
  clearCount: number;
  retiredSessions: RetiredAgentSession[];
  handler: (event: StreamEvent, meta?: SessionEventMeta) => void;
  readonly live: AgentLiveState;
  readonly dispatch: AgentDispatchState;
  readonly turns: AgentTurnHistory;
}

export interface PendingTurnFailure {
  inputId: string;
  replyId: string;
}

// A message an agent got and the turns it drove: their replies (a wake-up's
// included, not a local command's), what cut the latest short, and whether
// its sender has heard what came of it.
export interface TurnInput {
  recovery?: true;
  id: string;
  replies: string[];
  stopped?: "user" | "restart" | "lead";
  answered?: boolean;
  finished?: boolean;
  // Background work or a wake-up was still to come: a crash cuts it off.
  waiting?: boolean;
  // Runtime-only guard so process isolation never retries the same turn input twice.
  isolationResumed?: true;
}

export interface ManualInputAdmission {
  panelContext?: {
    reportId: string;
    text: string;
    recovery: NonNullable<PromptEnvelope["recovery"]>;
  };
  stage(): void;
  rollback(): void;
  committed(): void;
}

export interface UserSubmission {
  agentId?: string;
  workspaceId: string;
  projectId?: string;
  messageId: string;
  timestamp: number;
  timeZone: string;
  text: string;
}

export interface DispatchCallbacks {
  onUserSubmission?: (submission: UserSubmission, prior?: readonly UserSubmission[]) => void;
  geminiPools?: Pick<
    GeminiPoolRouter,
    "select" | "exhausted" | "unavailable" | "activated" | "catalogKnown"
  >;
  takeStartSlot?: (earliest?: number) => number;
  onWorkerIdle?: () => void;
  canDequeue?: () => boolean;
  // Rebuilds a queued aside prompt at dispatch time so a failed prior turn
  // does not strip anchor context, images, or carry-forward from the next.
  prepareAsideDispatch?: (
    workspaceId: string,
    msg: Message,
    envelope: PromptEnvelope,
  ) => PromptEnvelope | void;
  schedules?: ScheduleStore;
  onSaveNow?: () => void;
  // Deferred persistence retry when an immediate save fails, so disk and
  // clients converge without another user action.
  onPersist?: () => void;
  checkAssignmentEvidence?: (wsId: string, msg: Message) => void;
  prepareAssignment?: (workspaceId: string, agentId: string, input: Message) => string;
  onAssignmentSettled?: (workspaceId: string) => void;
  onReportDeliveryState?: (
    reportId: string,
    state: "enqueued" | "dispatching" | "sent_to_pi" | "outcome_unknown" | "error" | "settled",
    meta?: { errorMessage?: string; acceptedByPiAt?: number; settledAt?: number },
  ) => void;
  onNewMessage: (wsId: string, msg: Message) => void;
  onMessageRemoved?: (wsId: string, msgId: string) => void;
  // Transient updates describe runtime state that needs no save.
  onAgentUpdated?: (wsId: string, agent: AgentRuntimeInfo, transient?: boolean) => void;
}
