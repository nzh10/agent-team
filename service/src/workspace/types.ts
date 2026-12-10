import type {
  StreamEvent,
  SessionState,
  ContextUsage,
  RunState,
  BackgroundTask,
  ThinkingStats,
  MessageStatus,
  PromptEnvelope,
  DispatchAttempt,
  ExtensionUiSnapshot,
  PiForkAnchor,
} from "../session/types";
import type { Backend } from "../config/presets";
import type { ScheduledMessage } from "../../../shared/schedule";
import type { GeminiPoolRouter } from "../quota/gemini-pools";
import type { ScheduleStore } from "./schedule-store";
import type { GitInfo, PrInfo } from "../repo/git";
import type { HostSessionHandle, SessionEventMeta } from "../session/handle";
import type {
  AgentHandoffSeed,
  AsideDividerMeta,
  AsideForwardRefSource,
  AsideInfo,
  AsideMessageMeta,
  AsideQuoteSource,
  AsideState,
} from "../../../shared/aside";
export type {
  AgentHandoffSeed,
  AsideAdvisorLastReply,
  AsideAdvisorMeta,
  AsideAdvisorSpec,
  AsideAnchorSnapshot,
  AsideDividerMeta,
  AsideForwardRefSource,
  AsideInfo,
  AsideMessageMeta,
  AsidePromotion,
  AsideQuoteSource,
  AsideState,
  ReadOnlyEnforcement,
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
    manual: boolean;
    manualFollowUp?: boolean;
    progress?: boolean;
    admitted?: boolean;
    completed?: boolean;
    replyId?: string;
    terminalFailure?: "retryable" | "hold";
  };
}

export type MessageKind = "user" | "agent" | "system";

export interface MessageImage {
  name: string;
  url: string;
}

export interface ForwardRef {
  messageId: string;
  workspaceId?: string;
  asideId?: string;
  anchorMessageId?: string;
  sources?: AsideForwardRefSource[];
  fromAgent: string;
  fromAvatar: string;
  preview: string;
}

export interface MessageQuote {
  messageId: string;
  agentId: string | null;
  content: string;
  workspaceId?: string;
  from?: MessageOrigin;
  sources?: AsideQuoteSource[];
  asideId?: string;
  anchorMessageId?: string;
  anchorPreview?: string;
  anchorAuthor?: string;
  anchorStale?: boolean;
}

export interface QuoteSource {
  sessionName: string;
  projectName?: string;
  cwd: string;
  agent?: Pick<AgentInfo, "name" | "avatar">;
}

export interface Message {
  id: string;
  // Present only on the input materialized when a one-off schedule starts a turn.
  triggerId?: string;
  kind: MessageKind;
  agentId: string | null;
  content: string;
  timestamp: number;
  status: MessageStatus;
  events?: StreamEvent[];
  turnId?: string;
  localCommand?: true;
  images?: MessageImage[];
  forwardRef?: ForwardRef;
  // The complete composer quote, unlike the truncated display forwardRef.
  // Kept so cancelling a queued input can restore the original draft.
  quote?: MessageQuote;
  // Sent by another session rather than typed by the user.
  from?: MessageOrigin;
  // Queued-message bookkeeping: which agent will run it and the fully built
  // prompt to dispatch (kept on the message so queues survive restarts).
  queuedFor?: string;
  queuedEnvelope?: PromptEnvelope;
  dispatchAttempt?: DispatchAttempt;
  // The delayed status already shown to readers; keep it stable through the write.
  pendingDelivery?: "starting" | "sending";
  // First agent reply opened for a pending input, independent of delivery receipt.
  replyTo?: string;
  // Reserved for a running turn. Only explicit non-delivery makes it cancellable again.
  steering?: boolean;
  // Wire only: row eligibility, to be combined with the target agent's steerTurnId.
  canPromote?: boolean;
  // Agent replies: reasoning effort the turn ran with, whether it ran in
  // fast mode, and the context occupancy reported when it finished.
  effort?: string;
  fast?: boolean;
  // Pi replies: the exact session leaf the clean turn finished at. Persisted
  // server-side so an aside fork can branch from this reply; stripped from
  // every wire form of the message and projected as `forkableSessionId`.
  piForkAnchor?: PiForkAnchor;
  // Wire only: the Pi session ID that owns this reply's fork anchor.
  forkableSessionId?: string;
  // Agent replies: the model the turn ran on (an agent's model can change).
  model?: string;
  context?: ContextUsage | null;
  // Thinking tokens and time of the turn, when the backend reports them.
  thinking?: ThinkingStats;
  // "summary" when the events carry only chips/counts (history pages); the
  // full events arrive via load_message_details.
  detail?: "summary";
  // Transient live-streaming fields: included in streaming snapshots, never persisted.
  liveThinking?: string;
  liveThinkingSince?: number;
  waitingSince?: number;
  aside?: AsideMessageMeta;
  asideDivider?: AsideDividerMeta;
}

export interface AgentInfo {
  id: string;
  name: string;
  model: string;
  avatar: string;
  color: string;
  isDefault: boolean;
  // Named account from config [accounts.*]; undefined = local login.
  account?: string;
  handoff?: AgentHandoffSeed;
  // Runtime projection (never persisted on the agent): the active Pi session
  // ID when this agent is idle and forkable, or null when busy, stopped,
  // queued, unloaded, archived, or not Pi.
  forkableSessionId?: string | null;
}

// Wire form of an agent: info plus transient runtime state.
export interface AgentRuntimeInfo extends AgentInfo {
  // Both capability and identity: null unless this specific turn can accept manual steering.
  steerTurnId: string | null;
  canSwitchBackend: boolean;
  busy: boolean;
  networkWaiting: boolean;
  retryPending: boolean;
  state: RunState;
  activity: string | null;
  compacting?: boolean;
  lastStreamAt?: number;
  retryLabel?: string;
  effort: string | null;
  // Backend default when known; does not change the configured override above.
  effectiveEffort?: string;
  // The levels /effort takes for its model.
  effortLevels: string[];
  fast: boolean;
  // Background work the agent is waiting on (see RunState "waiting").
  backgroundTasks: BackgroundTask[];
  // Context occupancy at its latest backend boundary. Undefined means there
  // is no occupancy to show (fresh, cleared, or an archived/unloaded history).
  context?: ContextUsage | null;
  // A scheduled wake-up it is sleeping until.
  wake: { at: number; reason: string } | null;
}

export const MAX_RETIRED_SESSIONS = 15;

export interface RetiredAgentSession {
  /** Stable opaque epoch identity; never a filesystem path. */
  id: string;
  backend: Backend;
  /** Logical display model; physicalModel preserves dual-pool routing for source classification. */
  model: string | null;
  physicalModel?: string | null;
  sessionId: string | null;
  sessionFile: string | null;
  /** Newest binding first, frozen before ACP's registry can evict it. */
  acpSessionIds?: string[];
  clearedAt: number;
  lastPromptTokens: number | null;
}

export interface AgentState extends AgentInfo {
  session: SessionState;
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
}

// A workspace in a project: its lead agent's, or a worker session the lead
// started (see project/manager.ts).
export type ProjectRole = "lead" | "worker";

export interface ProjectLink {
  projectId: string;
  role: ProjectRole;
  // A worker kept to its own task: its panel tools reach nothing else of
  // the project.
  isolated?: boolean;
  // A worker that does not report to the lead (one the user made, or one
  // the user switched off): it reads the project, the lead neither hears
  // from it nor sends it work.
  unreported?: boolean;
}

// Who sent a message the user did not type: the project's lead, one of its
// worker sessions, another project's lead, or the panel about a worker (its
// workspace and name).
export interface MessageOrigin {
  workspaceId: string;
  name: string;
  role: "lead" | "worker" | "peer" | "panel";
  // The sender's project, for a peer.
  projectId?: string;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  git: GitInfo | null;
  pr: PrInfo | null;
  agents: AgentRuntimeInfo[];
  messages: Message[];
  createdAt: number;
  lastMessageAt?: number;
  // Set while the workspace is archived (idle past the configured window or
  // archived by hand). Archived workspaces keep their history on disk only.
  archivedAt: number | null;
  projectLink?: ProjectLink;
  // A worker stopped on the user (project/manager.ts awaitsUser); the server
  // adds it to the list it sends.
  awaitsUser?: boolean;
  // Actionable results since any client last read the session.
  unread: number;
  lastResult?: "done" | "failed";
  queued?: boolean;
  schedules?: ScheduledMessage[];
  aside?: AsideInfo;
}

export interface WorkspaceState {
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
  projectLink?: ProjectLink;
  aside?: AsideState;
  attention?: { unread: number; lastResult?: WorkspaceInfo["lastResult"]; awaitsUser: boolean };
}

// Mutually exclusive queue-hold / retry states for an agent.
export interface GeminiRetry {
  mode: "queue" | "resume";
  physicalModel: string;
}

export type AgentHoldState =
  | { readonly kind: "none" }
  // Spaced start pause: lifts automatically when the timer expires; never persisted.
  | { readonly kind: "spacing"; readonly until: number }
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

export function holdDeadline(hold: AgentHoldState): number | undefined {
  return hold.kind === "spacing" || hold.kind === "rate_limit_retry" ? hold.until : undefined;
}

export function isAgentHeld(hold: AgentHoldState, now = Date.now()): boolean {
  return isRetryPending(hold) || (hold.kind === "spacing" && now < hold.until);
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
      readonly revision: number;
    };

export interface AgentLiveState {
  currentMsg: Message | null;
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

export interface DispatchCallbacks {
  geminiPools?: Pick<
    GeminiPoolRouter,
    "select" | "exhausted" | "unavailable" | "activated" | "catalogKnown"
  >;
  onRouteWake?: (wsId: string, agentId: string, delayMs?: number) => void;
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
