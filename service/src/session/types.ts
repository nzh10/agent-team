import type { LegacyBackend, AnyBackend, Backend } from "../config/presets";
import type {
  ScheduleToolAction,
  StreamEvent as SharedStreamEvent,
  SubAgentInfo as SharedSubAgentInfo,
  ThinkingStats,
  ToolInput,
} from "../../../shared/stream-events";
export type {
  NoticeLevel,
  ScheduleToolAction,
  ThinkingStats,
  ToolInput,
} from "../../../shared/stream-events";
import type { SubagentStatus } from "../../../shared/subagent-status";
export type { ContextUsage } from "../../../shared/context-usage";

/** Project optional fields without confusing omission with empty strings, false or null. */
export function definedFields<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
}
export function isLegacyBackend(b: string | undefined): b is LegacyBackend {
  return b === "claude" || b === "cursor" || b === "agy";
}

export function isActiveBackend(b: string | undefined): b is Backend {
  return b === "pi" || b === "codex";
}

export interface CommandInfo {
  name: string;
  description: string;
  argumentHint: string;
  aliases?: string[];
  source?: "panel" | "pi" | "extension" | "skill" | "prompt";
}

export type ToolSource = "panel" | "builtin" | "extension" | "mcp";

export type StreamEventKind =
  | "thinking"
  | "thinking_delta"
  // Thinking tokens of the API call whose thinking block was the last
  // "thinking" event; applied to that event, never listed itself.
  | "thinking_tokens"
  | "text"
  | "text_delta"
  | "tool_use"
  | "tool_result"
  | "result"
  | "error"
  | "subagent_start"
  | "subagent_progress"
  | "subagent_done"
  | "subagent_enrichment"
  | "compact"
  // One-line banner from the CLI loop: hook feedback, notifications,
  // permission denials, compact failures, auth prompts.
  | "notice"
  // API retry in progress; replaces the previous retry event of the turn.
  // Empty content clears it, as do real assistant progress and terminal errors.
  | "retry";

/** Exact Pi JSONL leaf a clean finished turn was parked at; server-side only. */
export interface PiForkAnchor {
  sessionId: string;
  sessionFile: string;
  leafId: string;
}

export interface StreamEvent extends SharedStreamEvent {
  kind: StreamEventKind;
  // Confirmed transient transport on a terminal error; not delivery proof.
  networkFailure?: true;
  // Present only on a non-interrupted Pi result: the leaf the session
  // finished at, so an aside fork can prove the session has not advanced.
  // Stripped before the wire; persisted on the finished message.
  piForkAnchor?: PiForkAnchor;
  toolSource?: ToolSource;
  // Terminal turn stats and the effort the turn actually ran at.
  effort?: string;
  thinking?: ThinkingStats;
  interrupted?: boolean;
  subagent?: SubAgentInfo;
}

// What an agent is doing from the user's point of view. "waiting" = the
// turn ended but background work (subagents, tasks) will re-invoke it;
// "sleeping" = a scheduled wake-up is pending. Messages can be sent in every
// state but "working" (where they queue).
export type RunState = "idle" | "working" | "waiting" | "sleeping";

export interface SubAgentInfo extends SharedSubAgentInfo {
  prompt?: string;
  events?: StreamEvent[];
  _innerEvent?: StreamEvent;
}

export interface UsageStats {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  turns: number;
  duration_ms: number;
  cost_usd?: number;
}

export const emptyUsage = (): UsageStats => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  turns: 0,
  duration_ms: 0,
});

export interface BackgroundTask {
  id: string;
  type: string;
  description: string;
  // Epoch ms when the panel first saw it.
  since: number;
  status?: SubagentStatus;
  cancellable?: boolean;
}

export type MessageStatus =
  "done" | "streaming" | "error" | "queued" | "starting" | "dispatching" | "outcome_unknown";

export type InputTrigger = "user" | "lead" | "worker" | "peer" | "system" | "auto" | "retry";

export interface PromptEnvelope {
  trigger?: InputTrigger;
  inputId: string;
  text: string;
  attachmentIds?: string[];
  panelContext?: string;
  reportId?: string;
  // For later native Codex attempts, delta is only new panel context (empty if unchanged).
  recovery?: { outageId: string; supersedes: string[]; delta?: string };
  consumesHandoff?: boolean;
}

export interface DispatchAttempt {
  inputId: string;
  reportId?: string;
  generation: number;
  beforeLeafId: string | null;
  beforeEntryCount: number;
  startedAt: number;
  piSession?: { file: string; id: string };
}

export type SendDisposition = "started" | "handled" | "rejected";

export interface SendReceipt {
  disposition: SendDisposition;
  error?: string;
  retryable?: boolean;
}

export interface SendHooks {
  onBeforeWrite?: (attempt: DispatchAttempt) => void;
}

export type { ExtensionUiEvent, ExtensionUiSnapshot, UiChange } from "../../../shared/extension-ui";

export type UiDialogResult = "accepted" | "invalid" | "not_found";

export type { UiDialogMethod, UiDialogRequest, UiDialogResponse } from "../../../shared/ui-dialog";

export interface DispatchedReportProbeResult {
  found: boolean;
  anchorMissing: boolean;
  matchedEntryId?: string;
}

export interface SessionConfig {
  cwd: string;
  backend?: AnyBackend;
  model?: string;
  effort?: string;
  // Fast mode (codex: the model's fast service tier).
  fast?: boolean;
  // Retained for backward-compatible state deserialization only; /goal is disabled.
  goal?: string;
  permissionMode?: string;
  systemPrompt?: string;
  panelInstructions?: string;
  // Pi host runtime wiring (populated by LocalHost / tests, omitted from user presets).
  dataDir?: string;
  uploadsDir?: string;
  normalizedCwd?: string;
  // Caller-owned override; YAAT only manages profiles in homes it prepares itself.
  piAgentDir?: string;
  piSessionDir?: string;
  piBridgeExtensionPath?: string;
  piSubagentsRoot?: string;
  piAntigravityEntryPath?: string;
  piAcp?: {
    binding_idle_seconds?: number;
    permissions?: "yolo" | "default" | "auto_edit";
    runtime_updates?: "automatic" | "notify" | "manual";
  };
  piPackages?: string[];
  piExcludePackages?: string[];
  piOffline?: boolean;
  piBinary?: string;
  piArgs?: string[];
  workspaceId?: string;
  agentId?: string;
  // A pre-materialized Pi session (an aside fork branch) to resume on first
  // send instead of creating a fresh one. Ignored once state is restored.
  initialSession?: { sessionId: string; sessionFile: string };
  readOnly?: boolean;
}

export interface CodexRecoveryProof {
  outageId: string;
  inputId: string;
  threadId: string;
  turnId: string;
  userItem: { id: string; textHash: string } | null;
}

export interface SessionState {
  sessionId: string | null;
  config: SessionConfig;
  usage: UsageStats;
  sessionFile?: string | null;
  // Observed settled admission; Codex must independently confirm the latest failed turn.
  codexRecoveryProof?: CodexRecoveryProof;
  asyncTasks?: { runId: string; taskId: string; asyncDir: string }[];
}

export const REPORT_MARKER_PREFIX = "[agent-team:report:";

export function formatReportMarker(reportId: string): string {
  return `${REPORT_MARKER_PREFIX}${reportId}]`;
}

// What the panel's instructions and tool descriptions may take.
export const MCP_TEXT_LIMIT = 8192;

// Card label for a non-agent background task ("local_bash" -> "shell").
export function backgroundTaskLabel(taskType: string | undefined): string {
  switch (taskType) {
    case "local_bash":
      return "shell";
    case "local_monitor":
      return "monitor";
    case "local_workflow":
      return "workflow";
    default:
      return taskType?.replace(/^local_/, "") || "task";
  }
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (v == null) return "";
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return JSON.stringify(v);
}

function formatDelay(seconds: number): string {
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(seconds % 3600 ? 1 : 0)}h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`;
  return `${seconds}s`;
}

// A fence longer than any backtick run in the body, so a heredoc or a
// markdown file holding its own ``` cannot close it early.
export function fenced(body: string, lang = ""): string {
  let longest = 0;
  for (const run of body.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

export function formatToolUse(block: Record<string, unknown>): string {
  const name = block.name as string;
  const input = block.input as Record<string, unknown> | undefined;

  if (!input) return `**${name}**`;

  switch (name) {
    case "Bash":
      return `**Bash**\n${fenced(str(input.command), "bash")}`;

    case "Read":
      return `**Read** \`${str(input.file_path)}\``;

    case "Write":
      return `**Write** \`${str(input.file_path)}\`\n${fenced(str(input.content))}`;

    case "Edit": {
      const old_str = str(input.old_string ?? "");
      const new_str = str(input.new_string ?? "");
      return `**Edit** \`${str(input.file_path)}\`\n\`\`\`diff\n${old_str
        .split("\n")
        .map((l) => "- " + l)
        .join("\n")}\n${new_str
        .split("\n")
        .map((l) => "+ " + l)
        .join("\n")}\n\`\`\``;
    }

    case "Grep":
      return `**Grep** \`${str(input.pattern)}\`${input.path ? ` in \`${str(input.path)}\`` : ""}`;

    case "Glob":
      return `**Glob** \`${str(input.pattern)}\``;

    case "Agent":
      return `**Agent** ${str(input.prompt ?? "")}`;

    case "ScheduleWakeup": {
      if (input.stop) return "**ScheduleWakeup** stop — loop ended";
      const delay = Number(input.delaySeconds ?? 0);
      const when = formatDelay(delay);
      const reason = input.reason ? ` — ${input.reason as string}` : "";
      const prompt = input.prompt ? `\n\n> ${str(input.prompt).replace(/\n/g, "\n> ")}` : "";
      return `**ScheduleWakeup** in ${when}${input.noop ? " (no change)" : ""}${reason}${prompt}`;
    }

    case "CronCreate":
      return `**CronCreate** \`${str(input.cron ?? "")}\`${input.prompt ? ` — ${str(input.prompt).slice(0, 120)}` : ""}`;

    default:
      if (name.startsWith("mcp__panel__")) {
        return formatPanelTool(name.slice("mcp__panel__".length), input);
      }
      return `**${name}**\n${fenced(JSON.stringify(input, null, 2), "json")}`;
  }
}

const SCHEDULE_TOOL_ACTIONS: ReadonlySet<ScheduleToolAction> = new Set([
  "list",
  "create",
  "cancel",
  "send_now",
  "dismiss",
]);

// Keep structured schedule inputs browser-local: never bake host-timezone dates into persisted text.
export function panelToolInput(
  tool: string,
  input: Record<string, unknown>,
): ToolInput | undefined {
  if (tool !== "schedule_message") return undefined;
  const rawAction = input.action;
  const scheduleAction =
    typeof rawAction === "string" && SCHEDULE_TOOL_ACTIONS.has(rawAction as ScheduleToolAction)
      ? (rawAction as ScheduleToolAction)
      : undefined;
  const runAt =
    typeof input.runAt === "number" && Number.isFinite(input.runAt) ? input.runAt : undefined;
  if (!scheduleAction && runAt === undefined) return undefined;
  return {
    tool: "schedule_message",
    ...(scheduleAction && { scheduleAction }),
    ...(runAt !== undefined && { runAt }),
  };
}

// The panel's own tools (project/tools.ts), shown by what they do.
export function formatPanelTool(
  tool: string,
  input: Record<string, unknown>,
  remaining?: Record<string, unknown>,
): string {
  // Callers can show arguments not already in the heading without duplicating the tool schema.
  const field = (key: string) => {
    if (remaining) delete remaining[key];
    return input[key];
  };
  const head = `**${tool}**`;
  const quote = (v: unknown) => `\n\n> ${str(v).replace(/\n/g, "\n> ")}`;
  switch (tool) {
    case "start_session":
      return `${head} ${str(field("title"))} in \`${str(field("cwd"))}\`${quote(input.task)}`;
    case "manage_session":
      if (field("action") === "archive") return `${head} archive \`${str(field("session_id"))}\``;
      return `${head} \`${str(field("session_id"))}\`${quote(input.message)}`;
    case "message_project":
      return `${head} \`${str(field("project_id"))}\`${quote(input.message)}`;
    case "read_session":
    case "stop_session":
      return `${head} \`${str(field("session_id"))}\``;
    case "report_progress":
      return `${head}${quote(input.text)}`;
    case "finish_task":
      return `${head}${quote(input.summary)}`;
    case "read_note":
      return input.slug === undefined ? head : `${head} \`${str(field("slug"))}\``;
    case "write_note": {
      const version = field("expected_version");
      return `${head} \`${str(field("slug"))}\`${version ? ` (v:${str(version)})` : ""}`;
    }
    case "schedule_message": {
      const action = field("action");
      field("id");
      const text = field("text");
      field("runAt");
      switch (action) {
        case "create":
          return typeof text === "string" && text.trim()
            ? `${head} Schedule message${quote(text.trim())}`
            : `${head} Schedule message`;
        case "list":
          return `${head} List scheduled messages`;
        case "cancel":
          return `${head} Cancel scheduled message`;
        case "send_now":
          return `${head} Send scheduled message now`;
        case "dismiss":
          return `${head} Dismiss scheduled message`;
        default:
          return action ? `${head} ${str(action)}` : head;
      }
    }
    default:
      if (remaining) return head;
      return Object.keys(input).length
        ? `${head}\n${fenced(JSON.stringify(input, null, 2), "json")}`
        : head;
  }
}
