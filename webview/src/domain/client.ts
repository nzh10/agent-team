import type {
  AgentHandoffSeed,
  AsideAdvisorLastReply,
  AsideContextMode,
  AsideForkOrigin,
  AsideAdvisorSpec,
  AsideDisplayItem,
  AsideDividerMeta,
  AsideForwardRefSource,
  AsideGuestPersona,
  AsideInfo,
  AsideMessageMeta,
  AsideParentAgent,
  AsidePersonaPreset,
  AsidePersonaResolution,
  AsideQuoteSource,
  AsideState,
  ReadOnlyEnforcement,
  ResolvedAsidePersona,
} from "../../../shared/aside";
import type { SubagentStatus } from "../../../shared/subagent-status";
import type { ContextUsage } from "../../../shared/context-usage";
import type { ScheduledMessage } from "../../../shared/schedule";
import type { StreamEvent, ThinkingStats } from "../../../shared/stream-events";
import type { UiDialogRequest as WireDialog } from "../../../shared/ui-dialog";

export {
  ASIDE_GUEST_LIMIT,
  ASIDE_GUEST_POOL,
  clipAsidePreview,
  countAsideTurns,
  defaultAsideTargetId,
  extractAsideMentions,
  isAcceptedAsideReply,
  isAsideGuestModel,
  isAsideGuestName,
  isAsideGuestPoolExhausted,
  projectAsideDisplayItems,
  resolveAsidePersona,
} from "../../../shared/aside";
export type {
  AgentHandoffSeed,
  AsideAdvisorLastReply,
  AsideAdvisorSpec,
  AsideContextMode,
  AsideForkOrigin,
  AsideDisplayItem,
  AsideDividerMeta,
  AsideForwardRefSource,
  AsideGuestPersona,
  AsideInfo,
  AsideMessageMeta,
  AsideParentAgent,
  AsidePersonaPreset,
  AsidePersonaResolution,
  AsideQuoteSource,
  AsideState,
  ReadOnlyEnforcement,
  ResolvedAsidePersona,
};
export type {
  NoticeLevel,
  StreamEvent,
  SubAgentInfo,
  ThinkingStats,
  ToolInput,
} from "../../../shared/stream-events";

export type RunState = "idle" | "working" | "waiting" | "sleeping";

export interface GitInfo {
  branch: string | null;
  dirty: number;
  ahead: number;
  behind: number;
}

export interface PrInfo {
  number: number;
  url: string;
  title: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  checks: "success" | "failure" | "pending" | null;
}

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

// One quote-jump contract for composer bars and transcript forward
// references: `messageId` is the anchor (parent) message used as the
// fallback landing row, `asideMessageId` is the quoted aside reply.
// `rootWorkspaceId` is the aside's parent session; an empty value means
// the caller does not know it and the shell resolves it from the aside
// record (never from whichever workspace happens to be active).
export interface AsideJumpTarget {
  rootWorkspaceId: string;
  messageId: string;
  asideId?: string;
  asideMessageId?: string;
}

export type ProjectRole = "lead" | "worker";

export interface ProjectLink {
  projectId: string;
  role: ProjectRole;
  isolated?: boolean;
  unreported?: boolean;
}

export interface MessageOrigin {
  workspaceId: string;
  name: string;
  role: "lead" | "worker" | "peer" | "panel";
  projectId?: string;
}

export function originLabel(from: MessageOrigin): string {
  if (from.role === "lead") return "Lead";
  if (from.role === "panel") return `Panel: ${from.name}`;
  return from.role === "peer" ? `${from.name} (lead)` : from.name;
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

// A project's objectives (server: project/objectives.ts).
export type ObjectiveStatus = "active" | "later" | "done" | "dropped";
export type Priority = "high" | "normal" | "low";
export type TaskState = "todo" | "doing" | "review" | "done" | "dropped";

export interface ObjectiveTask {
  id: string;
  text: string;
  state: TaskState;
  session?: string;
}

export interface ObjectiveDecision {
  id: string;
  question: string;
  outcome?: string;
}

export interface Objective {
  id: string;
  area: string;
  title: string;
  goal: string;
  status: ObjectiveStatus;
  priority: Priority;
  reason?: string;
  // Where it stands, and when and at which commit that was written.
  context?: string;
  contextWritten?: number;
  contextCommit?: string;
  dependsOn: string[];
  tasks: ObjectiveTask[];
  decisions: ObjectiveDecision[];
  sessions: string[];
  // Links to design docs.
  notes?: string;
  updatedAt: number;
  // In the archive, out of the board's main view.
  archived?: boolean;
}

// A file the server could not read.
export interface BrokenObjective {
  id: string;
  error: string;
  archived?: boolean;
}

// A project's issues, one module per file (server: project/issues.ts).
export type IssueState = "open" | "decision" | "accepted";
export type Evidence = "R" | "V" | "H" | "S" | "C";

export interface Issue {
  id: string;
  state: IssueState;
  evidence?: Evidence;
  tags: string[];
  // When its text was written, and at which commit.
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

export interface IssueModule {
  id: string;
  title: string;
  notes?: string;
  objectives: string[];
  issues: Issue[];
  groups: IssueGroup[];
  updatedAt: number;
}

// A module file the server could not read.
export interface BrokenIssueModule {
  id: string;
  error: string;
}

export type IssueModules = Array<IssueModule | BrokenIssueModule>;

export interface Project {
  id: string;
  name: string;
  root: string | null;
  leadWorkspaceId: string | null;
  createdAt: number;
  schemaVersion?: number;
  status?: "active" | "sealed";
  sealedAt?: number | null;
  sealedReason?: string | null;
  lead?: { hostId: string; workspaceId: string } | null;
  // Filed away: listed apart in the sidebar.
  archivedAt?: number | null;
  objectives: Array<Objective | BrokenObjective>;
}

export interface Message {
  id: string;
  kind: "user" | "agent" | "system";
  agentId: string | null;
  content: string;
  timestamp: number;
  status:
    "streaming" | "done" | "error" | "queued" | "starting" | "dispatching" | "outcome_unknown";
  events?: StreamEvent[];
  turnId?: string;
  triggerId?: string;
  images?: MessageImage[];
  forwardRef?: ForwardRef;
  quote?: MessageQuote;
  queuedFor?: string;
  // The delivery status already revealed by the workspace.
  pendingDelivery?: "starting" | "sending";
  replyTo?: string;
  // Being sent into the running turn; not yet proof the agent read it.
  steering?: boolean;
  canPromote?: boolean;
  // Sent by another session, not the user: the project's lead, one of its
  // sessions, or another project's lead (peer, named by its project).
  from?: MessageOrigin;
  effort?: string;
  fast?: boolean;
  // The model the turn ran on; an agent's model can change mid-session.
  model?: string;
  context?: ContextUsage | null;
  thinking?: ThinkingStats;
  // History pages arrive as summaries; full events load on first expand.
  detail?: "summary";
  // Transient live-streaming state: bounded liveThinking and timestamps arrive in streaming snapshots.
  liveThinking?: string;
  // Keep the body in place until the separately batched thinking event arrives.
  closingThinking?: string;
  liveThinkingSince?: number;
  waitingSince?: number;
  aside?: AsideMessageMeta;
  asideDivider?: AsideDividerMeta;
  localCommand?: boolean;
  forkableSessionId?: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  model: string;
  avatar: string;
  color: string;
  isDefault: boolean;
  canSwitchBackend?: boolean;
  steerTurnId?: string | null;
  busy?: boolean;
  networkWaiting?: boolean;
  retryPending?: boolean;
  state?: RunState;
  compacting?: boolean;
  lastStreamAt?: number;
  retryLabel?: string;
  // Transient label of what the agent is doing (compacting, a long tool...).
  activity?: string | null;
  // Configured override and the backend's reasoning effort when known.
  effort?: string | null;
  effectiveEffort?: string;
  // The levels /effort takes for its model.
  effortLevels?: string[];
  fast?: boolean;
  // Background work the agent is waiting on (background Bash, subagents,
  // Monitor); the CLI reports back on its own when it finishes.
  backgroundTasks?: BackgroundTask[];
  // Context occupancy at its latest backend boundary, when known.
  context?: ContextUsage | null;
  // The scheduled wake-up it sleeps until.
  wake?: { at: number; reason: string } | null;
  // Active Pi session id eligible for aside forking; null when busy, not Pi,
  // or its session cannot be forked right now.
  forkableSessionId?: string | null;
  handoff?: AgentHandoffSeed;
}

export interface BackgroundTask {
  id: string;
  type: string;
  description: string;
  since: number;
  status?: SubagentStatus;
  cancellable?: boolean;
}

export interface HostInfo {
  id: string;
  label: string;
  type: "local" | "remote";
  connected: boolean;
}

// Set before the page reloads itself for a new build: nobody asked for that
// load, so it is no sign that someone is at the screen.
export const AUTO_RELOAD = "agentTeamAutoReload";
// Tracks the target buildId of the last auto-reload so a proxy serving stale
// HTML cannot trap the client in an infinite reload loop.
export const AUTO_RELOAD_TARGET = "agentTeamAutoReloadTarget";

export interface Workspace {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  git?: GitInfo | null;
  pr?: PrInfo | null;
  agents: AgentInfo[];
  messages: Message[];
  createdAt: number;
  lastMessageAt?: number;
  archivedAt?: number | null;
  schedules?: ScheduledMessage[];
  projectLink?: ProjectLink;
  // A worker stopped on the user's reply (its task asked them something).
  awaitsUser?: boolean;
  // Actionable results since any client last read the session (server-owned).
  unread?: number;
  lastResult?: "done" | "failed";
  queued?: boolean;
  hasMore?: boolean;
  messagesLoaded?: boolean;
  // Connection epoch of the last unpaged history fetch for this workspace:
  // an open aside whose stamp lags the current epoch is stale across a
  // reconnect and must refetch even though cached messages are retained.
  messagesEpoch?: number;
  // An older page has been requested and not yet arrived.
  loadingOlder?: boolean;
  aside?: AsideInfo;
}

export interface AsideResult {
  ok: boolean;
  asideId?: string;
  newAgentId?: string;
  newAgentName?: string;
  failedAgentIds?: string[];
  error?: string;
}

export type ScheduleAction = "schedule_cancel" | "schedule_send_now" | "schedule_dismiss";

export type ScheduleCreateResult =
  { kind: "created"; runAt: number } | { kind: "rejected"; message: string } | { kind: "unknown" };

export interface SystemStatus {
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

export const DEFAULT_USER = { name: "You", avatar: "avatars/header.jpg" };

export interface AgentPreset {
  model?: string;
  effort?: string;
  name: string;
  avatar: string;
  color: string;
}

export interface ModelOption {
  id: string;
  label: string;
  backend: "pi" | "codex";
  // The effort levels it takes (none: it takes none), and the one it runs at
  // when none is chosen (`effort` the panel sets, else the backend's own).
  effortLevels?: string[];
  effort?: string;
  defaultEffort?: string;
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

export interface DialogClientState {
  answeredEpoch?: number;
  draft?: string;
  rejection?: string;
}
export type UiDialogRequest = WireDialog & DialogClientState;
export type { UiDialogAnswer, UiDialogMethod } from "../../../shared/ui-dialog";

export interface SearchHit {
  workspaceId: string;
  workspaceName: string;
  messageId: string;
  timestamp: number;
  snippet: string;
}

export type SendOutcome = "not_sent" | "rejected" | "accepted" | "unknown";

export type CancelQueuedOutcome =
  | { kind: "cancelled"; message?: Message }
  | { kind: "refused" }
  | { kind: "unknown"; removed: boolean };
