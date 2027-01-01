import type { AsideAdvisorSpec } from "./aside";
import type { ContextUsage } from "./context-usage";
import type { ExtensionUiEvent, ExtensionUiSnapshot } from "./extension-ui";
import type { MemoryWsEvent } from "./memory";
import type { QuestionAnswer } from "./questions";
import type { QuotaState } from "./quota";
import type { StreamEvent, ThinkingStats } from "./stream-events";
import type { TracePage, TraceTarget, TraceWindow } from "./subagent-trace";
import type { UiDialogRequest, UiDialogResolveReason } from "./ui-dialog";
import type {
  AgentPreset,
  AsideResult,
  CodexAuthState,
  CommandInfo,
  CommandsByAgent,
  DiagnosticIssue,
  GitInfo,
  GlobalFastState,
  HostInfo,
  IssueModules,
  MessageAttachment,
  MessageQuote,
  MessageStatus,
  ModelOption,
  PrInfo,
  RunState,
  SearchHit,
  SearchScope,
  UiPrefs,
  SystemStatus,
  UiDialogIdentity,
  UserProfile,
  WireAgentInfo,
  WireMessage,
  WireProjectInfo,
  SessionPreview,
  WireWorkspaceInfo,
} from "./workspace-types";

// ---- Client → Server frames ------------------------------------------------

export type ScheduleClientActionType = "schedule_cancel" | "schedule_send_now" | "schedule_dismiss";

export interface AgentChoice {
  name: string;
  model: string;
  avatar: string;
  color: string;
  effort?: string;
}

export type ArchivedTarget = {
  workspaceId: string;
  projectId: string | null;
  archivedAt: number;
};

export type ClientWsMessage =
  | { type: "ping" }
  | { type: "refresh_quota"; force?: boolean; providers?: string[] }
  | { type: "recheck_codex_auth" }
  | { type: "list_turns"; wsId: string; reqId: string }
  | {
      type: "load_messages";
      workspaceId: string;
      before?: number | null;
      after?: number | null;
      around?: string | null;
      peek?: true;
      preload?: true;
      limit?: number;
    }
  | { type: "load_message_details"; workspaceId: string; messageId: string }
  | ({ type: "load_subagent_trace"; requestId: number } & TraceTarget & TraceWindow)
  | {
      type: "schedule_create";
      workspaceId: string;
      text: string;
      runAt: number;
      agentId?: string;
      requestId?: string;
    }
  | {
      type: ScheduleClientActionType;
      workspaceId: string;
      id: string;
      requestId?: string;
    }
  | {
      type: "create_workspace";
      name?: string;
      path: string;
      hostId?: string;
      projectName?: string;
    }
  | {
      type: "create_project";
      name?: string;
      root?: string | null;
      model?: string;
      cwd?: string;
    }
  | { type: "seal_project"; projectId: string; reason?: string }
  | { type: "unseal_project"; projectId: string }
  | {
      type: "ui_dialog_response";
      workspaceId: string;
      agentId: string;
      processGeneration: number;
      requestId: string;
      answers?: QuestionAnswer[];
      value?: string;
      confirmed?: boolean;
      cancelled?: boolean;
    }
  | { type: "rename_project"; projectId: string; name: string }
  | { type: "delete_project"; projectId: string }
  | { type: "list_dirs"; prefix?: string }
  | {
      type: "search";
      query?: string;
      palette?: boolean;
      scope?: SearchScope;
      files?: boolean;
      activeProjectId?: string;
      offset?: number;
    }
  | { type: "create_chat" }
  | { type: "rename_chat"; workspaceId: string; title: string }
  | { type: "promote_chat"; workspaceId: string; primaryAgentId?: string }
  | { type: "attach_repo"; projectId: string; root: string }
  | { type: "order_projects"; ids: string[] }
  | { type: "order_sessions"; projectId: string; ids: string[] }
  | { type: "visit_workspace"; workspaceId: string }
  // A Chat can become a project Lead under the same ID while confirmation is open.
  | { type: "delete_workspace"; workspaceId: string; sessionOnly?: true }
  // Old servers ignore extra create_chat fields and would pick a different agent.
  | ({ type: "create_chat_with_agent"; title?: string } & AgentChoice)
  | ({ type: "add_agent"; workspaceId: string; permissionMode?: string } & AgentChoice)
  | {
      type: "set_effort";
      workspaceId: string;
      agentId: string;
      effort: string;
    }
  | { type: "remove_agent"; workspaceId: string; agentId: string }
  | { type: "set_default_agent"; workspaceId: string; agentId: string }
  | {
      type: "send_message";
      /** UTF-16 start of the authored suffix. Omitted when provenance is unknown. */
      authoredStart?: number;
      sourceTz?: string;
      workspaceId: string;
      content: string;
      target?: string;
      images?: MessageAttachment[];
      files?: MessageAttachment[];
      quote?: MessageQuote;
      requestId?: string;
    }
  | { type: "abort"; workspaceId: string; agentId?: string }
  | {
      type: "interrupt";
      workspaceId: string;
      agentId?: string;
      requestId?: string;
      processGeneration?: number;
    }
  | { type: "mark_seen"; workspaceId: string }
  | { type: "archive_workspace"; workspaceId: string }
  | { type: "unarchive_workspace"; workspaceId: string }
  | { type: "purge_archived"; projectId: string | null }
  // Older servers ignore unknown fields on purge_archived and would erase the full scope.
  | { type: "delete_archived_matches"; targets: ArchivedTarget[] }
  | { type: "archive_project"; projectId: string; archived?: boolean }
  | { type: "set_reporting"; workspaceId: string; reports: boolean }
  | {
      type: "steer_queued";
      workspaceId: string;
      messageId: string;
      expectedTurnId: string;
      requestId?: string;
    }
  | { type: "cancel_queued"; workspaceId: string; messageId: string; requestId?: string }
  | { type: "cancel_subagent"; workspaceId: string; agentId: string; taskId: string }
  | { type: "clear_context"; workspaceId: string; agentId: string }
  | {
      type: "aside_send";
      parentWorkspaceId: string;
      anchorMessageId: string;
      content: string;
      images?: MessageAttachment[];
      files?: MessageAttachment[];
      advisors?: AsideAdvisorSpec[];
      targetAgentIds?: string[];
      retryTargetsOnly?: boolean;
      quote?: MessageQuote;
      requestId?: string;
    }
  | {
      type: "aside_invite";
      asideId: string;
      advisor: AsideAdvisorSpec;
      requestId?: string;
    }
  | { type: "restart_server" };

export type ClientWsType = ClientWsMessage["type"];

const CLIENT_WS_TYPE_LIST: readonly ClientWsType[] = [
  "ping",
  "refresh_quota",
  "recheck_codex_auth",
  "list_turns",
  "load_messages",
  "load_message_details",
  "load_subagent_trace",
  "schedule_create",
  "schedule_cancel",
  "schedule_send_now",
  "schedule_dismiss",
  "create_workspace",
  "create_project",
  "seal_project",
  "unseal_project",
  "ui_dialog_response",
  "rename_project",
  "delete_project",
  "list_dirs",
  "search",
  "create_chat",
  "create_chat_with_agent",
  "rename_chat",
  "promote_chat",
  "attach_repo",
  "order_projects",
  "order_sessions",
  "visit_workspace",
  "delete_workspace",
  "add_agent",
  "set_effort",
  "remove_agent",
  "set_default_agent",
  "send_message",
  "abort",
  "interrupt",
  "mark_seen",
  "archive_workspace",
  "unarchive_workspace",
  "purge_archived",
  "delete_archived_matches",
  "archive_project",
  "set_reporting",
  "steer_queued",
  "cancel_queued",
  "cancel_subagent",
  "clear_context",
  "aside_send",
  "aside_invite",
  "restart_server",
];

export const CLIENT_WS_TYPES: ReadonlySet<ClientWsType> = new Set(CLIENT_WS_TYPE_LIST);

export function isClientWsType(value: unknown): value is ClientWsType {
  return typeof value === "string" && CLIENT_WS_TYPES.has(value as ClientWsType);
}

// ---- Server → Client frames ------------------------------------------------

export interface InitConfigPayload {
  presets?: AgentPreset[];
  user?: UserProfile;
  telemetryEnabled?: boolean;
}

export interface TurnDescriptor {
  inputId: string;
  replyId?: string;
  replyTimestamp?: number;
  timestamp: number;
  senderName?: string;
  senderRole?: "user" | "worker" | "lead" | "chat";
  userPreview: string;
  agentPreview?: string;
  agentId?: string;
  hasAside?: boolean;
}

export interface WorkspaceMessagesFrame {
  type: "workspace_messages";
  workspaceId: string;
  messages: WireMessage[];
  hasMore?: boolean;
  hasNewer?: boolean;
  extensionUi?: ExtensionUiSnapshot[];
  pendingDialogs?: UiDialogRequest[];
  before?: number | null;
  after?: number | null;
  around?: string | null;
  // Read-only preview. The last message is the target, preceded by its input if known.
  peek?: true;
  asides?: WorkspaceMessagesFrame[];
}

export interface MessageDoneFrame extends SessionPreview {
  type: "message_done";
  workspaceId: string;
  messageId: string;
  status: MessageStatus;
  completedAt?: number;
  content: string;
  events?: StreamEvent[];
  queued?: boolean;
  to?: string | null;
  queuedFor?: string | null;
  canPromote?: boolean;
  steering?: boolean;
  quote?: MessageQuote | null;
  pendingDelivery?: WireMessage["pendingDelivery"];
  aside?: WireMessage["aside"];
  memory?: WireMessage["memory"];
  context?: ContextUsage | null;
  effort?: string;
  fast?: boolean;
  thinking?: ThinkingStats;
  interrupted?: boolean;
}

export const MAX_ADMITTED_REQUEST_IDS = 128;

export function isAdmittedIntentId(value: unknown): value is string {
  // Old clients sent per-tab counters as strings; those must never deduplicate across tabs.
  return (
    typeof value === "string" &&
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value)
  );
}

export interface InitFrame {
  type: "init";
  uiPrefs?: UiPrefs;
  sessionSearch?: boolean;
  deleteArchivedMatches?: boolean;
  historyWindow?: boolean;
  /** True when archived workspaces/asides follow in a deferred `workspaces_archive` frame. */
  archiveDeferred?: boolean;
  /** True when the server immediately follows `init` with a piggybacked `workspace_messages` tail before `system_status`. */
  tailPiggybacked?: boolean;
  quota?: QuotaState;
  buildId?: string;
  workspaces?: WireWorkspaceInfo[];
  asides?: WireWorkspaceInfo[];
  models: ModelOption[];
  codexAuth?: CodexAuthState | null;
  globalFast?: GlobalFastState | null;
  globalCommands?: CommandInfo[];
  commandsByAgent?: CommandsByAgent;
  extensionUi?: ExtensionUiSnapshot[];
  pendingDialogs?: UiDialogRequest[];
  // Workspace ID -> send UUID -> whether admission was conversational.
  admittedRequestIds?: Record<string, Record<string, boolean>>;
  config: InitConfigPayload;
  hosts?: HostInfo[];
  projects?: WireProjectInfo[];
  issues?: Record<string, IssueModules>;
}

export interface WorkspacesArchiveFrame {
  type: "workspaces_archive";
  workspaces: WireWorkspaceInfo[];
  asides?: WireWorkspaceInfo[];
}

export type ServerWsMessage =
  | InitFrame
  | WorkspacesArchiveFrame
  | { type: "telemetry_config"; telemetryEnabled: boolean }
  | { type: "workspace_updated"; workspace: WireWorkspaceInfo; attentionTitle?: string }
  | {
      type: "workspace_attention";
      workspaceId: string;
      unread: number;
      lastResult?: "done" | "failed";
    }
  | { type: "workspace_seen"; workspaceId: string }
  | { type: "workspace_created"; workspace: WireWorkspaceInfo }
  | { type: "workspace_deleted"; workspaceId: string }
  | { type: "workspace_archived"; workspaceId: string; archivedAt: number }
  | ({ type: "workspace_unarchived"; workspaceId: string } & SessionPreview)
  | { type: "workspace_git_update"; workspaceId: string; git: GitInfo | null; pr: PrInfo | null }
  | { type: "turns_list"; wsId: string; reqId: string; turns: TurnDescriptor[] }
  | WorkspaceMessagesFrame
  | { type: "aside_created"; aside: WireWorkspaceInfo }
  | ({ type: "aside_result"; requestId: string } & AsideResult)
  | { type: "project_deleted"; projectId: string }
  | { type: "project_issues"; projectId: string; modules: IssueModules }
  | { type: "project_updated"; project: WireProjectInfo }
  | {
      type: "agent_commands_update";
      workspaceId: string;
      agentId: string;
      commands: CommandInfo[];
    }
  | { type: "identities_update"; user: UserProfile; presets: AgentPreset[] }
  | { type: "models_update"; models: ModelOption[] }
  | { type: "codex_auth_update"; codexAuth?: CodexAuthState | null }
  | { type: "extension_ui"; event: ExtensionUiEvent }
  | { type: "ui_dialog_request"; dialog: UiDialogRequest }
  | ({ type: "ui_dialog_rejected"; reason: string; expired?: boolean } & UiDialogIdentity)
  | ({
      type: "ui_dialog_resolved";
      dialog?: UiDialogRequest;
      reason?: UiDialogResolveReason;
    } & UiDialogIdentity)
  | { type: "agent_added"; workspaceId: string; agent: WireAgentInfo }
  | { type: "agent_updated"; workspaceId: string; agent: WireAgentInfo }
  | { type: "agent_removed"; workspaceId: string; agentId: string }
  | { type: "agent_busy"; workspaceId: string; agentId: string; streamAt?: number }
  | { type: "agent_idle"; workspaceId: string; agentId: string }
  | { type: "agent_activity"; workspaceId: string; agentId: string; activity: string | null }
  | { type: "agent_state"; workspaceId: string; agentId: string; state: RunState }
  | ({
      type: "new_message";
      workspaceId: string;
      message: WireMessage;
      queued?: boolean;
    } & SessionPreview)
  | {
      type: "stream_event";
      workspaceId: string;
      messageId: string;
      event: StreamEvent;
      agentId?: string | null;
      streamAt?: number;
      retryLabel?: string | null;
    }
  | MessageDoneFrame
  | { type: "message_details"; workspaceId: string; messageId: string; events: StreamEvent[] }
  | ({
      type: "message_removed";
      workspaceId: string;
      messageId: string;
      queued?: boolean;
    } & SessionPreview)
  | {
      type: "cancel_queued_result";
      requestId: string;
      workspaceId: string;
      messageId: string;
      cancelled: boolean;
      message?: WireMessage;
    }
  | {
      type: "steer_queued_result";
      workspaceId: string;
      messageId: string;
      expectedTurnId: string;
      requestId?: string;
      ok: boolean;
      error?: string;
    }
  | { type: "send_receipt"; requestId: string; conversational?: boolean }
  | { type: "chat_created"; workspaceId: string }
  | { type: "ui_prefs"; uiPrefs: UiPrefs }
  | {
      type: "schedule_created";
      workspaceId: string;
      requestId?: string;
      id: string;
      runAt: number;
    }
  | TracePage
  | {
      type: "search_results";
      query: string;
      hits: SearchHit[];
      scope?: SearchScope;
      files?: boolean;
      more?: boolean;
      offset?: number;
    }
  | { type: "dirs"; prefix: string; dirs: string[] }
  | { type: "quota_snapshot"; quota: QuotaState }
  | { type: "memory_event"; event: MemoryWsEvent }
  | ({ type: "system_status"; fastCommand?: true } & SystemStatus)
  | { type: "pong" }
  | {
      type: "error";
      message: string;
      retryable?: boolean;
      requestId?: unknown;
      workspaceId?: string;
      issue?: DiagnosticIssue;
    };

export type ServerWsType = ServerWsMessage["type"];

const SERVER_WS_TYPE_LIST: readonly ServerWsType[] = [
  "init",
  "workspaces_archive",
  "telemetry_config",
  "workspace_updated",
  "workspace_attention",
  "workspace_seen",
  "workspace_created",
  "workspace_deleted",
  "workspace_archived",
  "workspace_unarchived",
  "workspace_git_update",
  "turns_list",
  "workspace_messages",
  "aside_created",
  "aside_result",
  "project_deleted",
  "project_issues",
  "project_updated",
  "agent_commands_update",
  "identities_update",
  "models_update",
  "codex_auth_update",
  "extension_ui",
  "ui_dialog_request",
  "ui_dialog_rejected",
  "ui_dialog_resolved",
  "agent_added",
  "agent_updated",
  "agent_removed",
  "agent_busy",
  "agent_idle",
  "agent_activity",
  "agent_state",
  "new_message",
  "stream_event",
  "message_done",
  "message_details",
  "message_removed",
  "cancel_queued_result",
  "steer_queued_result",
  "send_receipt",
  "chat_created",
  "ui_prefs",
  "schedule_created",
  "subagent_trace_page",
  "search_results",
  "dirs",
  "quota_snapshot",
  "memory_event",
  "system_status",
  "pong",
  "error",
];

export const SERVER_WS_TYPES: ReadonlySet<ServerWsType> = new Set(SERVER_WS_TYPE_LIST);

const UI_DIALOG_RESOLVE_REASONS: ReadonlySet<UiDialogResolveReason> = new Set([
  "answered",
  "cancelled",
  "timed_out",
  "stopped",
  "not_found",
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSearchScope(value: unknown): value is SearchScope {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === "workspaceId" || key === "agentId") &&
    typeof value.workspaceId === "string" &&
    !!value.workspaceId.trim() &&
    (value.agentId === undefined || (typeof value.agentId === "string" && !!value.agentId.trim()))
  );
}

export function isServerWsMessage(value: unknown): value is ServerWsMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (!SERVER_WS_TYPES.has(value.type as ServerWsType)) return false;
  const type = value.type as ServerWsType;
  switch (type) {
    case "init":
      return isRecord(value.config) && Array.isArray(value.models);
    case "workspaces_archive":
      return (
        Array.isArray(value.workspaces) &&
        (value.asides === undefined || Array.isArray(value.asides))
      );
    case "telemetry_config":
      return typeof value.telemetryEnabled === "boolean";
    case "workspace_updated":
    case "workspace_created":
      return isRecord(value.workspace) && typeof value.workspace.id === "string";
    case "workspace_attention":
      return typeof value.workspaceId === "string" && typeof value.unread === "number";
    case "ui_prefs":
      return (
        isRecord(value.uiPrefs) &&
        Array.isArray(value.uiPrefs.projectOrder) &&
        Array.isArray(value.uiPrefs.recentWsIds)
      );
    case "chat_created":
    case "workspace_seen":
    case "workspace_deleted":
    case "workspace_unarchived":
    case "workspace_git_update":
      return typeof value.workspaceId === "string";
    case "workspace_archived":
      return typeof value.workspaceId === "string" && typeof value.archivedAt === "number";
    case "turns_list":
      return (
        typeof value.wsId === "string" &&
        typeof value.reqId === "string" &&
        Array.isArray(value.turns)
      );
    case "workspace_messages":
      return typeof value.workspaceId === "string" && Array.isArray(value.messages);
    case "aside_created":
      return isRecord(value.aside) && typeof value.aside.id === "string";
    case "aside_result":
      return typeof value.ok === "boolean" && value.requestId !== undefined;
    case "project_deleted":
      return typeof value.projectId === "string";
    case "project_issues":
      return typeof value.projectId === "string" && Array.isArray(value.modules);
    case "project_updated":
      return isRecord(value.project) && typeof value.project.id === "string";
    case "agent_commands_update":
      return (
        typeof value.workspaceId === "string" &&
        typeof value.agentId === "string" &&
        Array.isArray(value.commands)
      );
    case "identities_update":
      return isRecord(value.user) && Array.isArray(value.presets);
    case "models_update":
      return Array.isArray(value.models);
    case "codex_auth_update":
      return value.codexAuth === undefined || value.codexAuth === null || isRecord(value.codexAuth);
    case "extension_ui":
      return isRecord(value.event);
    case "ui_dialog_request":
      return isRecord(value.dialog) && typeof value.dialog.requestId === "string";
    case "ui_dialog_rejected":
      return (
        typeof value.workspaceId === "string" &&
        typeof value.agentId === "string" &&
        typeof value.processGeneration === "number" &&
        typeof value.requestId === "string" &&
        (value.expired === undefined || typeof value.expired === "boolean")
      );
    case "ui_dialog_resolved":
      return (
        (value.reason === undefined ||
          (typeof value.reason === "string" &&
            UI_DIALOG_RESOLVE_REASONS.has(value.reason as UiDialogResolveReason))) &&
        ((isRecord(value.dialog) && typeof value.dialog.requestId === "string") ||
          (typeof value.workspaceId === "string" &&
            typeof value.agentId === "string" &&
            typeof value.processGeneration === "number" &&
            typeof value.requestId === "string"))
      );
    case "agent_added":
    case "agent_updated":
      return (
        typeof value.workspaceId === "string" &&
        isRecord(value.agent) &&
        typeof value.agent.id === "string"
      );
    case "agent_removed":
    case "agent_busy":
    case "agent_idle":
    case "agent_activity":
      return typeof value.workspaceId === "string" && typeof value.agentId === "string";
    case "agent_state":
      return (
        typeof value.workspaceId === "string" &&
        typeof value.agentId === "string" &&
        typeof value.state === "string"
      );
    case "new_message":
      return (
        typeof value.workspaceId === "string" &&
        isRecord(value.message) &&
        typeof value.message.id === "string"
      );
    case "stream_event":
      return (
        typeof value.workspaceId === "string" &&
        typeof value.messageId === "string" &&
        isRecord(value.event)
      );
    case "message_done":
      return (
        typeof value.workspaceId === "string" &&
        typeof value.messageId === "string" &&
        typeof value.status === "string" &&
        typeof value.content === "string"
      );
    case "message_details":
      return (
        typeof value.workspaceId === "string" &&
        typeof value.messageId === "string" &&
        Array.isArray(value.events)
      );
    case "message_removed":
      return typeof value.workspaceId === "string" && typeof value.messageId === "string";
    case "cancel_queued_result":
      return typeof value.workspaceId === "string" && typeof value.messageId === "string";
    case "steer_queued_result":
      return (
        typeof value.workspaceId === "string" &&
        typeof value.messageId === "string" &&
        typeof value.ok === "boolean"
      );
    case "send_receipt":
      return typeof value.requestId === "string";
    case "schedule_created":
      return typeof value.runAt === "number";
    case "subagent_trace_page":
      return typeof value.requestId === "number" && Array.isArray(value.events);
    case "search_results":
      return (
        typeof value.query === "string" &&
        Array.isArray(value.hits) &&
        (value.scope === undefined || isSearchScope(value.scope))
      );
    case "dirs":
      return typeof value.prefix === "string" && Array.isArray(value.dirs);
    case "quota_snapshot":
      return isRecord(value.quota);
    case "memory_event":
      return isRecord(value.event) && typeof value.event.kind === "string";
    case "system_status":
      return typeof value.osName === "string" && typeof value.hostname === "string";
    case "pong":
      return true;
    case "error":
      return typeof value.message === "string";
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
}

// ---- Runtime boundary parser for inbound client frames ---------------------

export type ParseClientWsResult =
  { ok: true; message: ClientWsMessage } | { ok: false; error: string; silent?: true };

const optString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const optNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function parseMessageQuote(raw: unknown): MessageQuote | null {
  if (!isRecord(raw) || typeof raw.messageId !== "string" || typeof raw.content !== "string") {
    return null;
  }
  const q = raw as Partial<MessageQuote>;
  return {
    ...q,
    messageId: raw.messageId,
    agentId: typeof q.agentId === "string" ? q.agentId : null,
    content: raw.content,
  };
}

function parseAttachments(raw: unknown): MessageAttachment[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const images: MessageAttachment[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.url !== "string") {
      return null;
    }
    images.push({ name: item.name, url: item.url });
  }
  return images;
}

export function isUploadImage(url: string): boolean {
  return /^\/?uploads\/(?!file-)[a-z0-9_\-][\w.\-]*\.(?:jpe?g|png|webp|gif)$/i.test(url);
}

export function isUploadFile(url: string): boolean {
  return /^uploads\/file-\d+-[a-f0-9]{32}(?:\.[a-z0-9]{1,16})?$/.test(url);
}

function parseMessageAttachments(raw: Record<string, unknown>) {
  const files = parseAttachments(raw.files);
  if (files === null || files?.some((f) => !f.name.trim() || !isUploadFile(f.url)))
    return { ok: false, error: "Invalid file attachment" } as const;
  const images = parseAttachments(raw.images);
  if (images === null) return { ok: false, error: "Invalid images" } as const;
  return {
    ok: true,
    value: {
      ...(images !== undefined ? { images } : {}),
      ...(files?.length ? { files } : {}),
    },
  } as const;
}

function parseAsideAdvisorSpec(raw: unknown): AsideAdvisorSpec | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || typeof raw.model !== "string") {
    return null;
  }
  if (raw.contextMode !== undefined && raw.contextMode !== "fresh" && raw.contextMode !== "fork") {
    return null;
  }
  return raw as unknown as AsideAdvisorSpec;
}

export const SEARCH_PAGE_SIZE = 50;
export const SEARCH_FILES_PAGE_SIZE = 20;
export const SEARCH_NOTES_PAGE_SIZE = 20;
const MAX_SIDEBAR_SEARCH_OFFSET = 50_000;

export function parseClientWsMessage(raw: Record<string, unknown>): ParseClientWsResult {
  const type = raw.type;
  if (!isClientWsType(type)) {
    return { ok: false, error: `Unknown message type: ${String(type)}` };
  }

  switch (type) {
    case "create_chat":
    case "ping":
      return { ok: true, message: { type } };

    case "attach_repo":
      if (typeof raw.projectId !== "string" || typeof raw.root !== "string" || !raw.root.trim())
        return { ok: false, error: "Choose a repository" };
      return { ok: true, message: { type, projectId: raw.projectId, root: raw.root } };

    case "order_projects":
    case "order_sessions": {
      const ids = raw.ids;
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
        return { ok: false, error: "Invalid sidebar order" };
      if (type === "order_projects") return { ok: true, message: { type, ids } };
      if (typeof raw.projectId !== "string") return { ok: false, error: "Missing project" };
      return { ok: true, message: { type, ids, projectId: raw.projectId } };
    }

    case "recheck_codex_auth":
      return { ok: true, message: { type } };

    case "restart_server":
      return { ok: true, message: { type } };

    case "refresh_quota": {
      if (raw.providers !== undefined) {
        if (!Array.isArray(raw.providers) || raw.providers.length > 32) {
          return { ok: false, error: "Invalid quota providers" };
        }
        if (raw.providers.some((v) => typeof v !== "string")) {
          return { ok: false, error: "Invalid quota providers" };
        }
      }
      return {
        ok: true,
        message: {
          type,
          force: raw.force === true,
          ...(raw.providers !== undefined ? { providers: raw.providers as string[] } : {}),
        },
      };
    }

    case "list_turns":
      return typeof raw.wsId === "string" && typeof raw.reqId === "string"
        ? { ok: true, message: { type, wsId: raw.wsId, reqId: raw.reqId } }
        : { ok: false, error: "Invalid list_turns payload" };

    case "load_messages": {
      if (typeof raw.workspaceId !== "string") {
        return { ok: false, error: `Invalid ${type} payload` };
      }
      const before =
        raw.before === null ? null : typeof raw.before === "number" ? raw.before : undefined;
      const after =
        raw.after === null ? null : typeof raw.after === "number" ? raw.after : undefined;
      const around =
        raw.around === null
          ? null
          : typeof raw.around === "string" && raw.around.length > 0
            ? raw.around
            : undefined;
      const activeCursors = [before != null, after != null, around != null].filter(Boolean).length;
      if (activeCursors > 1) {
        return { ok: false, error: `Invalid ${type} payload` };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          ...(before !== undefined ? { before } : {}),
          ...(after !== undefined ? { after } : {}),
          ...(around !== undefined ? { around } : {}),
          ...(around && raw.peek === true && { peek: true as const }),
          ...(raw.preload === true && { preload: true as const }),
          ...(optNumber(raw.limit) !== undefined ? { limit: optNumber(raw.limit) } : {}),
        },
      };
    }

    case "load_message_details": {
      if (typeof raw.workspaceId !== "string" || typeof raw.messageId !== "string") {
        return { ok: false, error: "Invalid load_message_details payload" };
      }
      return {
        ok: true,
        message: { type, workspaceId: raw.workspaceId, messageId: raw.messageId },
      };
    }

    case "load_subagent_trace": {
      if (typeof raw.requestId !== "number" || !Number.isSafeInteger(raw.requestId)) {
        return { ok: false, error: "Invalid load_subagent_trace payload", silent: true };
      }
      const direction =
        raw.direction === "before" || raw.direction === "after" ? raw.direction : undefined;
      const path = Array.isArray(raw.path)
        ? raw.path.filter((v): v is string => typeof v === "string")
        : undefined;
      return {
        ok: true,
        message: {
          type,
          requestId: raw.requestId,
          workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : "",
          messageId: typeof raw.messageId === "string" ? raw.messageId : "",
          taskId: typeof raw.taskId === "string" ? raw.taskId : "",
          ...(typeof raw.cursor === "number" ? { cursor: raw.cursor } : {}),
          ...(direction ? { direction } : {}),
          ...(path ? { path } : {}),
          ...(typeof raw.limit === "number" ? { limit: raw.limit } : {}),
          ...(typeof raw.maxBytes === "number" ? { maxBytes: raw.maxBytes } : {}),
        },
      };
    }

    case "schedule_create": {
      if (typeof raw.workspaceId !== "string") {
        return { ok: false, error: "Workspace not found" };
      }
      if (typeof raw.runAt !== "number" || typeof raw.text !== "string") {
        return { ok: false, error: "Expected a message and a future time" };
      }
      if (raw.agentId !== undefined && typeof raw.agentId !== "string") {
        return { ok: false, error: "Schedule target agent not found" };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          text: raw.text,
          runAt: raw.runAt,
          ...(raw.agentId !== undefined ? { agentId: raw.agentId } : {}),
          ...(optString(raw.requestId) !== undefined
            ? { requestId: optString(raw.requestId) }
            : {}),
        },
      };
    }

    case "schedule_cancel":
    case "schedule_send_now":
    case "schedule_dismiss": {
      if (typeof raw.workspaceId !== "string") {
        return { ok: false, error: "Workspace not found" };
      }
      if (typeof raw.id !== "string") {
        return { ok: false, error: "Expected a schedule ID" };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          id: raw.id,
          ...(optString(raw.requestId) !== undefined
            ? { requestId: optString(raw.requestId) }
            : {}),
        },
      };
    }

    case "create_workspace": {
      if (typeof raw.path !== "string") {
        return { ok: false, error: `Not a directory: ${String(raw.path)}` };
      }
      return {
        ok: true,
        message: {
          type,
          path: raw.path,
          ...(optString(raw.name) !== undefined ? { name: optString(raw.name) } : {}),
          ...(optString(raw.hostId) !== undefined ? { hostId: optString(raw.hostId) } : {}),
          ...(optString(raw.projectName) !== undefined
            ? { projectName: optString(raw.projectName) }
            : {}),
        },
      };
    }

    case "create_project": {
      if (raw.cwd !== undefined && typeof raw.cwd !== "string") {
        return { ok: false, error: "Invalid cwd: expected a directory path" };
      }
      const pathInput = raw.root;
      if (pathInput !== null && typeof pathInput !== "string") {
        return { ok: false, error: "Invalid project root: expected a directory path" };
      }
      return {
        ok: true,
        message: {
          type,
          ...(optString(raw.name) !== undefined ? { name: optString(raw.name) } : {}),
          ...(raw.root !== undefined ? { root: raw.root as string | null } : {}),
          ...(optString(raw.model) !== undefined ? { model: optString(raw.model) } : {}),
          ...(raw.cwd !== undefined ? { cwd: raw.cwd } : {}),
        },
      };
    }

    case "seal_project": {
      if (typeof raw.projectId !== "string") {
        return { ok: false, error: "Invalid seal_project payload" };
      }
      return {
        ok: true,
        message: {
          type,
          projectId: raw.projectId,
          ...(optString(raw.reason) !== undefined ? { reason: optString(raw.reason) } : {}),
        },
      };
    }

    case "ui_dialog_response": {
      if (
        typeof raw.workspaceId !== "string" ||
        typeof raw.agentId !== "string" ||
        typeof raw.processGeneration !== "number" ||
        typeof raw.requestId !== "string"
      ) {
        return { ok: false, error: "Invalid ui_dialog_response payload", silent: true };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          agentId: raw.agentId,
          processGeneration: raw.processGeneration,
          requestId: raw.requestId,
          ...(Array.isArray(raw.answers) ? { answers: raw.answers as QuestionAnswer[] } : {}),
          ...(typeof raw.value === "string" ? { value: raw.value } : {}),
          ...(typeof raw.confirmed === "boolean" ? { confirmed: raw.confirmed } : {}),
          ...(raw.cancelled === true ? { cancelled: true } : {}),
        },
      };
    }

    case "rename_project": {
      if (typeof raw.projectId !== "string" || typeof raw.name !== "string") {
        return { ok: false, error: "Invalid rename_project payload" };
      }
      return { ok: true, message: { type, projectId: raw.projectId, name: raw.name } };
    }

    case "unseal_project":
    case "delete_project": {
      if (typeof raw.projectId !== "string") {
        return { ok: false, error: `Invalid ${type} payload` };
      }
      return { ok: true, message: { type, projectId: raw.projectId } };
    }

    case "list_dirs":
      return {
        ok: true,
        message: {
          type,
          ...(optString(raw.prefix) !== undefined ? { prefix: optString(raw.prefix) } : {}),
        },
      };

    case "search": {
      if (raw.scope !== undefined && (raw.palette !== true || !isSearchScope(raw.scope)))
        return { ok: false, error: "Invalid search scope" };
      const rawOffset = raw.offset;
      if (
        rawOffset !== undefined &&
        (typeof rawOffset !== "number" ||
          !Number.isSafeInteger(rawOffset) ||
          rawOffset < 0 ||
          (raw.palette !== true && rawOffset > MAX_SIDEBAR_SEARCH_OFFSET))
      )
        return { ok: false, error: "Invalid search offset" };
      return {
        ok: true,
        message: {
          type,
          ...(optString(raw.query) !== undefined ? { query: optString(raw.query) } : {}),
          ...(raw.palette === true && { palette: true }),
          ...(raw.files === true && { files: true }),
          ...(optString(raw.activeProjectId) !== undefined
            ? { activeProjectId: optString(raw.activeProjectId) }
            : {}),
          ...(rawOffset !== undefined && rawOffset > 0 && { offset: rawOffset }),
          ...(raw.scope !== undefined && { scope: raw.scope }),
        },
      };
    }

    case "rename_chat": {
      if (typeof raw.workspaceId !== "string" || typeof raw.title !== "string" || !raw.title.trim())
        return { ok: false, error: "Invalid rename_chat payload" };
      return { ok: true, message: { type, workspaceId: raw.workspaceId, title: raw.title.trim() } };
    }

    case "promote_chat": {
      if (
        typeof raw.workspaceId !== "string" ||
        (raw.primaryAgentId !== undefined && typeof raw.primaryAgentId !== "string")
      )
        return { ok: false, error: "Invalid promote_chat payload" };
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          ...(raw.primaryAgentId !== undefined && { primaryAgentId: raw.primaryAgentId }),
        },
      };
    }

    case "delete_workspace": {
      if (
        typeof raw.workspaceId !== "string" ||
        (raw.sessionOnly !== undefined && raw.sessionOnly !== true)
      )
        return { ok: false, error: "Invalid delete_workspace payload" };
      return {
        ok: true,
        message: { type, workspaceId: raw.workspaceId, sessionOnly: raw.sessionOnly },
      };
    }

    case "visit_workspace":
    case "mark_seen":
    case "archive_workspace":
    case "unarchive_workspace": {
      if (typeof raw.workspaceId !== "string") {
        return { ok: false, error: `Invalid ${type} payload` };
      }
      return { ok: true, message: { type, workspaceId: raw.workspaceId } };
    }

    case "create_chat_with_agent":
    case "add_agent": {
      if (typeof raw.name !== "string" || typeof raw.model !== "string")
        return { ok: false, error: `Invalid ${type} payload` };
      const agent = {
        name: raw.name,
        model: raw.model,
        avatar: typeof raw.avatar === "string" ? raw.avatar : "",
        color: typeof raw.color === "string" ? raw.color : "",
        ...(optString(raw.effort) ? { effort: optString(raw.effort) } : {}),
      };
      if (type === "create_chat_with_agent") {
        if (
          !agent.name.trim() ||
          !agent.model.trim() ||
          (raw.effort !== undefined && !agent.effort)
        )
          return { ok: false, error: "Choose an agent and model" };
        if (raw.title !== undefined && typeof raw.title !== "string")
          return { ok: false, error: "Invalid chat title" };
        return { ok: true, message: { type, ...agent, title: raw.title?.trim() } };
      }
      if (typeof raw.workspaceId !== "string")
        return { ok: false, error: "Invalid add_agent payload" };
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          ...agent,
          ...(optString(raw.permissionMode) !== undefined
            ? { permissionMode: optString(raw.permissionMode) }
            : {}),
        },
      };
    }

    case "set_effort": {
      if (typeof raw.workspaceId !== "string") {
        return { ok: false, error: "Workspace not found" };
      }
      if (typeof raw.agentId !== "string" || typeof raw.effort !== "string" || !raw.effort.trim()) {
        return { ok: false, error: "Invalid set_effort payload" };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          agentId: raw.agentId,
          effort: raw.effort,
        },
      };
    }

    case "remove_agent":
    case "set_default_agent":
    case "clear_context": {
      if (typeof raw.workspaceId !== "string" || typeof raw.agentId !== "string") {
        return { ok: false, error: `Invalid ${type} payload` };
      }
      return { ok: true, message: { type, workspaceId: raw.workspaceId, agentId: raw.agentId } };
    }

    case "send_message": {
      if (typeof raw.workspaceId !== "string" || typeof raw.content !== "string") {
        return { ok: false, error: "Invalid send_message payload" };
      }
      const attachments = parseMessageAttachments(raw);
      if (!attachments.ok) return attachments;
      let quote: MessageQuote | undefined;
      if (raw.quote !== undefined) {
        const parsedQuote = parseMessageQuote(raw.quote);
        if (!parsedQuote) return { ok: false, error: "Invalid quote" };
        quote = parsedQuote;
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          content: raw.content,
          ...(typeof raw.authoredStart === "number" &&
            Number.isInteger(raw.authoredStart) &&
            raw.authoredStart >= 0 &&
            raw.authoredStart < raw.content.length &&
            typeof raw.sourceTz === "string" && {
              authoredStart: raw.authoredStart,
              sourceTz: raw.sourceTz,
            }),
          ...(optString(raw.target) !== undefined ? { target: optString(raw.target) } : {}),
          ...attachments.value,
          ...(quote ? { quote } : {}),
          ...(optString(raw.requestId) !== undefined
            ? { requestId: optString(raw.requestId) }
            : {}),
        },
      };
    }

    case "abort": {
      if (typeof raw.workspaceId !== "string") {
        return { ok: false, error: "Invalid abort payload" };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          ...(optString(raw.agentId) !== undefined ? { agentId: optString(raw.agentId) } : {}),
        },
      };
    }

    case "interrupt": {
      if (typeof raw.workspaceId !== "string") {
        return { ok: false, error: "Invalid interrupt payload" };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          ...(optString(raw.agentId) !== undefined ? { agentId: optString(raw.agentId) } : {}),
          ...(optString(raw.requestId) !== undefined
            ? { requestId: optString(raw.requestId) }
            : {}),
          ...(typeof raw.processGeneration === "number"
            ? { processGeneration: raw.processGeneration }
            : {}),
        },
      };
    }

    case "delete_archived_matches": {
      const error = "Invalid archived session selection";
      if (!Array.isArray(raw.targets) || !raw.targets.length) return { ok: false, error };
      const targets: ArchivedTarget[] = [];
      const seen = new Set<string>();
      for (const target of raw.targets) {
        if (!isRecord(target)) return { ok: false, error };
        const { workspaceId, projectId, archivedAt } = target;
        if (
          typeof workspaceId !== "string" ||
          !workspaceId.trim() ||
          seen.has(workspaceId) ||
          (projectId !== null && (typeof projectId !== "string" || !projectId.trim())) ||
          typeof archivedAt !== "number" ||
          !Number.isSafeInteger(archivedAt) ||
          archivedAt < 0
        )
          return { ok: false, error };
        seen.add(workspaceId);
        targets.push({ workspaceId, projectId, archivedAt });
      }
      return { ok: true, message: { type, targets } };
    }

    case "purge_archived": {
      const projectId = raw.projectId;
      if (projectId !== null && (typeof projectId !== "string" || !projectId.trim())) {
        return { ok: false, error: "Invalid purge_archived scope" };
      }
      return { ok: true, message: { type, projectId } };
    }

    case "archive_project": {
      if (typeof raw.projectId !== "string") {
        return { ok: false, error: "Invalid archive_project payload" };
      }
      return {
        ok: true,
        message: {
          type,
          projectId: raw.projectId,
          ...(typeof raw.archived === "boolean" ? { archived: raw.archived } : {}),
        },
      };
    }

    case "set_reporting": {
      if (typeof raw.workspaceId !== "string") {
        return { ok: false, error: "Invalid set_reporting payload" };
      }
      return {
        ok: true,
        message: { type, workspaceId: raw.workspaceId, reports: raw.reports === true },
      };
    }

    case "steer_queued": {
      if (
        typeof raw.workspaceId !== "string" ||
        typeof raw.messageId !== "string" ||
        typeof raw.expectedTurnId !== "string"
      ) {
        return { ok: false, error: "This message can no longer steer that turn." };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          messageId: raw.messageId,
          expectedTurnId: raw.expectedTurnId,
          ...(optString(raw.requestId) !== undefined
            ? { requestId: optString(raw.requestId) }
            : {}),
        },
      };
    }

    case "cancel_queued": {
      if (typeof raw.workspaceId !== "string" || typeof raw.messageId !== "string") {
        return { ok: false, error: "Invalid cancel_queued payload" };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          messageId: raw.messageId,
          ...(optString(raw.requestId) !== undefined
            ? { requestId: optString(raw.requestId) }
            : {}),
        },
      };
    }

    case "cancel_subagent": {
      if (
        typeof raw.workspaceId !== "string" ||
        typeof raw.agentId !== "string" ||
        typeof raw.taskId !== "string"
      ) {
        return { ok: false, error: "Invalid cancel_subagent payload" };
      }
      return {
        ok: true,
        message: {
          type,
          workspaceId: raw.workspaceId,
          agentId: raw.agentId,
          taskId: raw.taskId,
        },
      };
    }

    case "aside_send": {
      if (
        typeof raw.parentWorkspaceId !== "string" ||
        typeof raw.anchorMessageId !== "string" ||
        typeof raw.content !== "string"
      ) {
        return { ok: false, error: "Invalid aside_send payload" };
      }
      const attachments = parseMessageAttachments(raw);
      if (!attachments.ok) return attachments;
      if (attachments.value.images?.some((image) => !isUploadImage(image.url)))
        return { ok: false, error: "Invalid images" };
      let advisors: AsideAdvisorSpec[] | undefined;
      if (Array.isArray(raw.advisors)) {
        const validated: AsideAdvisorSpec[] = [];
        for (const item of raw.advisors) {
          if (!isRecord(item)) {
            return { ok: false, error: "Invalid aside_send payload" };
          }
          if (
            item.contextMode !== undefined &&
            item.contextMode !== "fresh" &&
            item.contextMode !== "fork"
          ) {
            return { ok: false, error: "Invalid aside contextMode" };
          }
          if (typeof item.model !== "string") {
            return { ok: false, error: "Invalid aside_send payload" };
          }
          validated.push(item as unknown as AsideAdvisorSpec);
        }
        advisors = validated;
      }
      const targetAgentIds = Array.isArray(raw.targetAgentIds)
        ? raw.targetAgentIds.filter((v): v is string => typeof v === "string")
        : undefined;
      let quote: MessageQuote | undefined;
      if (raw.quote !== undefined) {
        const parsedQuote = parseMessageQuote(raw.quote);
        if (!parsedQuote) return { ok: false, error: "Invalid aside quote" };
        quote = parsedQuote;
      }
      return {
        ok: true,
        message: {
          type,
          parentWorkspaceId: raw.parentWorkspaceId,
          anchorMessageId: raw.anchorMessageId,
          content: raw.content,
          ...attachments.value,
          ...(advisors !== undefined ? { advisors } : {}),
          ...(targetAgentIds !== undefined ? { targetAgentIds } : {}),
          ...(raw.retryTargetsOnly === true ? { retryTargetsOnly: true } : {}),
          ...(quote ? { quote } : {}),
          ...(optString(raw.requestId) !== undefined
            ? { requestId: optString(raw.requestId) }
            : {}),
        },
      };
    }

    case "aside_invite": {
      const targetAsideId = optString(raw.asideId);
      const advisor = parseAsideAdvisorSpec(raw.advisor);
      if (!targetAsideId || !advisor) {
        return { ok: false, error: "Invalid aside_invite payload" };
      }
      return {
        ok: true,
        message: {
          type,
          asideId: targetAsideId,
          advisor,
          ...(optString(raw.requestId) !== undefined
            ? { requestId: optString(raw.requestId) }
            : {}),
        },
      };
    }
  }
}
