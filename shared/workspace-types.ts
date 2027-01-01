import {
  isInterruptedMessage,
  type AsideDividerMeta,
  type AsideForwardRefSource,
  type AsideInfo,
  type AsideMessageMeta,
  type AsideQuoteSource,
} from "./aside";
import type { ContextUsage } from "./context-usage";
import type { ScheduledMessage } from "./schedule";
import type { StreamEvent, ThinkingStats } from "./stream-events";
import type { SubagentStatus } from "./subagent-status";
import type { UiDialogRequest } from "./ui-dialog";

export { isInterruptedMessage };

export type Backend = "pi" | "codex";

// What an agent is doing from the user's point of view. "waiting" = the
// turn ended but background work (subagents, tasks) will re-invoke it.
// Messages can be sent in every state but "working" (where they queue).
export type RunState = "idle" | "working" | "waiting";

export type MessageKind = "user" | "agent" | "system";

export type MessageStatus =
  "done" | "streaming" | "error" | "queued" | "starting" | "dispatching" | "outcome_unknown";

export type SystemMessageKind = "context_cleared";

export type ReportKind = "final" | "progress" | "failure";

export type ReviewMode = "code_blind" | "report_challenge";
export type ReviewVerdict = "pass" | "rework" | "escalate";

export interface ReviewStatus {
  state: "active";
  mode?: ReviewMode;
  round: number;
  maxRounds: number;
  reviewerName: string;
}

export function reviewTagLabel(
  ws: Pick<WireWorkspaceInfo, "pendingLeadReview" | "reviewStatus">,
): string | null {
  const s = ws.reviewStatus;
  if (s?.state === "active")
    return `Review ${s.round}/${s.maxRounds} · ${s.reviewerName}${s.mode ? " · " + (s.mode === "code_blind" ? "Code Blind" : "Acceptance") : ""}`;

  return ws.pendingLeadReview ? "Lead review" : null;
}

export interface GitInfo {
  branch: string | null;
  // Modified + untracked entries in the working tree.
  dirty: number;
  ahead: number;
  behind: number;
}

export type PrState = "open" | "merged" | "closed";
export type CheckState = "success" | "failure" | "pending";

export interface PrInfo {
  number: number;
  url: string;
  title: string;
  state: PrState;
  draft: boolean;
  // Rolled-up CI status; null when the PR has no checks.
  checks: CheckState | null;
  // The branch it merges into.
  base?: string | null;
}

export interface MessageAttachment {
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

export type ProjectRole = "lead" | "worker";

export interface ProjectLink {
  projectId: string;
  role: ProjectRole;
  // A worker kept to its own task: its panel tools reach nothing else of the project.
  isolated?: boolean;
  // A worker that does not report to the lead: it reads the project, the lead
  // neither hears from it nor sends it work.
  unreported?: boolean;
}

// Who sent a message the user did not type: the project's lead, one of its
// worker sessions, a peer (project lead or Chat), or the panel about a worker.
export interface MessageOrigin {
  workspaceId: string;
  name: string;
  role: "lead" | "worker" | "peer" | "panel";
  // Snapshot the peer kind so promotion cannot relabel earlier messages.
  chat?: true;
  projectId?: string;
}

export function originLabel(from: MessageOrigin): string {
  if (from.role === "lead") return "Lead";
  if (from.role === "panel") return `Panel: ${from.name}`;
  return from.role === "peer" ? `${from.name} (${from.chat ? "chat" : "lead"})` : from.name;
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

export interface MessageMemoryEntry {
  cardId: string;
  version: number;
  title: string;
  action: "injected" | "updated" | "revoked";
}

export interface MessageMemorySummary {
  traceId: string;
  /** All active cards in this reply's context, including earlier deliveries. */
  active: number;
  /** Active cards carried unchanged from earlier turns, computed before display truncation. */
  carried?: number;
  entries: MessageMemoryEntry[];
  fallback?: "timeout" | "unavailable";
  vectorMs?: number;
}

export interface WireMessage {
  reviewProxy?: {
    projectId: string;
    reportId?: string;
    workerId: string;
    workerName: string;
    mode: ReviewMode;
    round: number;
    maxRounds: number;
    role: "author" | "reviewer";
  };
  id: string;
  kind: MessageKind;
  agentId: string | null;
  content: string;
  timestamp: number;
  status: MessageStatus;
  events?: StreamEvent[];
  turnId?: string;
  triggerId?: string;
  clientRequestId?: string;
  clientRequestConversational?: true;
  localCommand?: boolean;
  systemKind?: SystemMessageKind;
  reportKind?: ReportKind;
  interrupted?: boolean;
  images?: MessageAttachment[];
  files?: MessageAttachment[];
  forwardRef?: ForwardRef;
  quote?: MessageQuote;
  from?: MessageOrigin;
  // The addressee survives delivery; queuedFor only describes unfinished work.
  to?: string;
  queuedFor?: string;
  pendingDelivery?: "starting" | "sending";
  replyTo?: string;
  steering?: boolean;
  canPromote?: boolean;
  effort?: string;
  fast?: boolean;
  model?: string;
  context?: ContextUsage | null;
  memory?: MessageMemorySummary;
  thinking?: ThinkingStats;
  detail?: "summary";
  liveThinking?: string;
  liveThinkingSince?: number;
  waitingSince?: number;
  aside?: AsideMessageMeta;
  asideDivider?: AsideDividerMeta;
}

export function isContextClearedMessage(
  msg: Pick<WireMessage, "kind" | "content" | "systemKind">,
): boolean {
  if (msg.systemKind !== undefined) return msg.systemKind === "context_cleared";
  // Disk-compat fallback for persisted messages written before `systemKind` existed.
  return msg.kind === "system" && msg.content.endsWith(" context cleared");
}

export interface BackgroundTask {
  id: string;
  type: string;
  description: string;
  // Epoch ms when the panel first saw it.
  since: number;
  status?: SubagentStatus;
  cancellable?: boolean;
}

export interface AgentBaseInfo {
  id: string;
  name: string;
  model: string;
  avatar: string;
  color: string;
  isDefault: boolean;
  backend?: Backend;
}

export interface AgentTurnProgress {
  toolCount: number;
  lastTool?: string;
  phase?: "thinking" | "tool" | "replying";
  subagentCount?: number;
  subagentLabel?: string;
  backgroundCount?: number;
  backgroundLabel?: string;
  preview?: string;
  // Before any reply text, preview can be the input that started this turn.
  previewPrompt?: { id: string; from?: MessageOrigin };
}

export interface AgentRuntimeFields {
  // Both capability and identity: null unless this specific turn can accept manual steering.
  steerTurnId: string | null;
  canSwitchBackend: boolean;
  busy: boolean;
  networkWaiting: boolean;
  retryPending: boolean;
  state: RunState;
  activity: string | null;
  turnProgress?: AgentTurnProgress | null;
  compacting?: boolean;
  lastStreamAt?: number;
  retryLabel?: string;
  effort: string | null;
  // Backend default when known; does not change the configured override above.
  effectiveEffort?: string;
  // The levels /effort takes for its model.
  effortLevels: string[];
  supportsFast?: boolean;
  fast: boolean;
  // Codex goal objective in force, if one was set with /goal.
  goal: string | null;
  // Background work the agent is waiting on (see RunState "waiting").
  backgroundTasks: BackgroundTask[];
  // Context occupancy at its latest backend boundary.
  context?: ContextUsage | null;
}

export interface AgentRuntimeInfo extends AgentBaseInfo, AgentRuntimeFields {}

// Wire/client form of an agent: base info plus optional runtime fields.
export type WireAgentInfo = AgentBaseInfo & Partial<AgentRuntimeFields>;

export interface HostInfo {
  id: string;
  label: string;
  type: "local";
  connected: boolean;
}

// lastPreview is the final speaker's text. A null exchange explicitly
// clears it, while an absent exchange means the source lacks attribution.
export type SessionPreview = {
  lastPreview?: string;
  lastExchange?:
    | { kind: "user"; id: string; from?: MessageOrigin }
    | {
        kind: "agent";
        id: string;
        agentId: string | null;
        prompt?: { id: string; text: string; from?: MessageOrigin };
      }
    | null;
};

export interface WireWorkspaceInfo extends SessionPreview {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  git?: GitInfo | null;
  pr?: PrInfo | null;
  agents: WireAgentInfo[];
  messages: WireMessage[];
  createdAt: number;
  lastMessageAt?: number;
  archivedAt?: number | null;
  projectLink?: ProjectLink;
  awaitsUser?: boolean;
  pendingDecision?: boolean;
  needsReview?: boolean;
  needsReviewId?: string;
  pendingLeadReview?: boolean;
  reviewStatus?: ReviewStatus;
  reviewAssignments?: Array<{
    assignmentId: string;
    title: string;
    queued: boolean;
    review?: { sessionId: string; mode: ReviewMode; maxRounds: number };
    round?: number;
    reportId?: string;
  }>;
  pendingReviewItems?: Array<{ reportId: string; taskIds: string[]; issueIds: string[] }>;
  hasPendingQuestions?: boolean;
  hasTerminalFailure?: boolean;
  unread?: number;
  lastResult?: "done" | "failed";
  queued?: boolean;
  hasMore?: boolean;
  messagesLoaded?: boolean;
  schedules?: ScheduledMessage[];
  aside?: AsideInfo;
}

// Project objectives (server: project/objectives.ts).
export const OBJECTIVE_STATUSES = ["active", "later", "done", "dropped"] as const;
export const PRIORITIES = ["high", "normal", "low"] as const;
export const TASK_STATES = ["todo", "doing", "review", "done", "dropped"] as const;

export type ObjectiveStatus = (typeof OBJECTIVE_STATUSES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type TaskState = (typeof TASK_STATES)[number];

export interface ObjectiveTask {
  id: string;
  text: string;
  state: TaskState;
  session?: string;
  assignmentId?: string;
  reportId?: string;
}

export interface ObjectiveDecision {
  id: string;
  question: string;
  outcome?: string;
}

export interface Objective {
  id: string;
  instanceId?: string;
  area: string;
  title: string;
  goal: string;
  status: ObjectiveStatus;
  priority: Priority;
  reason?: string;
  context?: string;
  contextWritten?: number;
  contextCommit?: string;
  dependsOn: string[];
  tasks: ObjectiveTask[];
  decisions: ObjectiveDecision[];
  sessions: string[];
  notes?: string;
  updatedAt: number;
  archived?: boolean;
}

export interface BrokenObjective {
  id: string;
  error: string;
  archived?: boolean;
}

// Project issues (server: project/issues.ts).
export const ISSUE_STATES = ["open", "decision", "accepted"] as const;
export const EVIDENCE = ["R", "V", "H", "S", "C"] as const;

export type IssueState = (typeof ISSUE_STATES)[number];
export type Evidence = (typeof EVIDENCE)[number];

export interface Issue {
  id: string;
  session?: string;
  instanceId?: string;
  state: IssueState;
  evidence?: Evidence;
  tags: string[];
  text: string;
  written?: number;
  commit?: string;
  objectives: string[];
}

export interface IssueGroup {
  id: string;
  title: string;
  notes?: string;
  objectives: string[];
  issues: Issue[];
}

export interface IssueModule extends IssueGroup {
  groups: IssueGroup[];
  updatedAt: number;
}

export interface BrokenIssueModule {
  id: string;
  error: string;
}

export type IssueModules = Array<IssueModule | BrokenIssueModule>;

export interface ProjectLead {
  hostId: string;
  workspaceId: string;
}

export interface WorkLink {
  journalProjectId?: string;
  kind: "dispatch" | "report" | "reviewed" | "evidence" | "inspection";
  reportId?: string;
  state: "delivered" | "queued" | "rejected" | "unknown" | "unavailable" | "pending";
  workspaceId?: string;
  messageId?: string;
}

export interface WorkActivity {
  seq: number;
  kind: "dispatch" | "inspect" | "report" | "accept" | "rework";
  workerId: string;
  objectiveId?: string;
  taskIds: string[];
  issueIds: string[];
  links: WorkLink[];
  skipped?: boolean;
}

export interface WireProjectInfo {
  workRevision?: number;
  id: string;
  name: string;
  root: string | null;
  leadWorkspaceId: string | null;
  createdAt: number;
  schemaVersion?: number;
  status?: "active" | "sealed";
  sealedAt?: number | null;
  sealedReason?: string | null;
  lead?: ProjectLead | null;
  archivedAt?: number | null;
  restoredAt?: number | null;
  objectives: Array<Objective | BrokenObjective>;
}

export interface UserProfile {
  name: string;
  avatar: string;
  language?: string;
}

export interface AgentPreset {
  name: string;
  avatar: string;
  color: string;
  model?: string;
  effort?: string;
  when_to_use?: string;
}

export interface ModelOption {
  id: string;
  label: string;
  backend: Backend;
  // The effort levels it takes (none: it takes none), and the one it runs at
  // when none is chosen (`effort` the panel sets, else the backend's own).
  effortLevels?: string[];
  effort?: string;
  defaultEffort?: string;
  contextWindow?: number;
  fastTier?: string;
}

export type CodexAuthStatus = "authenticated" | "unauthenticated" | "unavailable" | "error";

export interface CodexAuthState {
  cliAvailable: boolean;
  authenticated: boolean;
  status: CodexAuthStatus;
  accountType?: string | null;
  error?: string;
  checkedAt: number;
}

export interface CommandInfo {
  name: string;
  description: string;
  argumentHint: string;
  aliases?: string[];
  source?: "panel" | "pi" | "extension" | "skill" | "prompt";
}

export type CommandsByAgent = Record<string, Record<string, CommandInfo[]>>;

export interface GlobalFastState {
  until: number;
  source: "duration" | "reset";
}

export interface SystemStatus {
  globalFast?: GlobalFastState | null;
  osName: string;
  osArch: string;
  cpuModel: string;
  cpuCores: number;
  cpuUsage: number;
  memTotal: number;
  memUsed: number;
  uptime: number;
  hostname: string;
}

// Archive refusals travel in the existing error message field. Keep its
// wire spelling and decoding together, independent of the displayed copy.
export const SESSION_ARCHIVE_BUSY = "Workspace is still busy";
const BUSY_PREFIX = "Still busy: ";
const BUSY_SUFFIX = "; stop them first";

export function projectArchiveBusy(sessions: readonly { name: string }[]): string {
  return BUSY_PREFIX + sessions.map((w) => `"${w.name}"`).join(", ") + BUSY_SUFFIX;
}

export function archiveBlocker(message: string) {
  if (message === SESSION_ARCHIVE_BUSY) return { kind: "session" } as const;
  if (message.startsWith(BUSY_PREFIX + '"') && message.endsWith('"' + BUSY_SUFFIX)) {
    return {
      kind: "project",
      names: message.slice(BUSY_PREFIX.length, -BUSY_SUFFIX.length),
    } as const;
  }
}

export interface UiPrefs {
  projectOrder: string[];
  recentWsIds: string[];
  sessionOrder?: Record<string, string[]>;
}

export interface SearchScope {
  workspaceId: string;
  agentId?: string;
}

export interface SearchHit {
  memory?: Pick<
    import("./memory").MemoryCard,
    "title" | "content" | "track" | "scopeCondition" | "durability" | "version"
  >;
  /** Prose relevance, lower is better. Tiers 3+ are CJK bigram fallback hits. */
  tier?: number;
  /** Direct agent prose only, resolved in the hit's own workspace. */
  agentId?: string;
  kind?:
    | "file"
    | "code"
    | "board"
    | "note"
    | "memory"
    | "said"
    | "subagent"
    | "tool_call"
    | "thinking"
    | "tool_output"
    | "aside";
  projectId?: string;
  targetId?: string;
  path?: string;
  line?: number;
  workspaceId: string;
  workspaceName: string;
  messageId: string;
  timestamp: number;
  snippet: string;
}

export interface AsideResult {
  ok: boolean;
  asideId?: string;
  newAgentId?: string;
  newAgentName?: string;
  failedAgentIds?: string[];
  error?: string;
}

export interface DiagnosticIssue {
  severity?: "info" | "warning";
  stage: string;
  code: string;
  value: string | null;
  source: string;
  impact: string;
  nextStep: string;
}

export type UiDialogIdentity = Pick<
  UiDialogRequest,
  "workspaceId" | "agentId" | "processGeneration" | "requestId"
>;
