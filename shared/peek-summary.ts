import { agentPreview, conclusionText, replyPreview, userPreview } from "./reply-preview";
import { isOutstandingSubagentStatus } from "./subagent-status";
import type { StreamEvent } from "./stream-events";
import type {
  AgentTurnProgress,
  BackgroundTask,
  SessionPreview,
  WireMessage,
} from "./workspace-types";

const PEEK_PREVIEW_MAX = 240;
const SUBAGENT_LABEL_MAX = 24;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1).trimEnd() + "…";
}

function cleanPeekToolName(event: Pick<StreamEvent, "toolName" | "content">): string | undefined {
  const raw = (event.toolName ?? /^\*\*([^*]+)\*\*/.exec(event.content ?? "")?.[1])?.trim();
  if (!raw) return undefined;
  if (raw === "ScheduleWakeup") return "Wake-up";
  if (raw === "mcp__panel__schedule_message") return "Schedule";
  const mcp = /^mcp__[^_]+(?:-[^_]+)*__(.+)$/.exec(raw);
  if (mcp) return mcp[1];
  return raw;
}

function isRunningToolEvent(event: StreamEvent): boolean {
  return (
    event.kind === "tool_use" &&
    event.toolResult == null &&
    event.resultLength == null &&
    event.durationMs == null
  );
}

function messagePreview(msg: WireMessage): string | undefined {
  if (msg.kind === "system") return undefined;
  if (msg.kind === "user") {
    const text = userPreview(msg);
    return text ? clip(text, PEEK_PREVIEW_MAX) : undefined;
  }
  const text = agentPreview(msg);
  if (text) return clip(text, PEEK_PREVIEW_MAX);
  for (let i = (msg.events?.length ?? 0) - 1; i >= 0; i--) {
    const ev = msg.events![i];
    if (ev.kind === "error" && ev.content?.trim()) return clip(ev.content, PEEK_PREVIEW_MAX);
  }
  const full = msg.content ? replyPreview(msg.content, "") : "";
  return full ? clip(full, PEEK_PREVIEW_MAX) : undefined;
}

export function summarizeLastPreview(
  messages: readonly WireMessage[],
  agentId?: string | null,
): string | undefined {
  if (agentId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.kind === "agent" && m.agentId === agentId) {
        const text = messagePreview(m);
        if (text) return text;
      }
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = messagePreview(messages[i]);
    if (text) return text;
  }
  return undefined;
}

// A session has one latest exchange, even if several agents share the room.
// Empty streaming placeholders and system notices are not new speakers.
export function summarizeSessionPreview(messages: readonly WireMessage[]): SessionPreview {
  for (let i = messages.length - 1; i >= 0; i--) {
    const last = messages[i];
    const lastPreview = messagePreview(last);
    if (!lastPreview) continue;
    if (last.kind === "user") {
      return { lastPreview, lastExchange: { kind: "user", id: last.id, from: last.from } };
    }
    const input = findTurnPrompt(messages, i);
    const text = input && messagePreview(input);
    return {
      lastPreview,
      lastExchange: {
        kind: "agent",
        id: last.id,
        agentId: last.agentId,
        ...(input && text && { prompt: { id: input.id, text, from: input.from } }),
      },
    };
  }
  return { lastExchange: null };
}

export function summarizeLastExchange(
  messages: readonly WireMessage[],
  agentId?: string | null,
): { prompt?: string; reply?: string } {
  let replyIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === "agent" && (!agentId || m.agentId === agentId)) {
      replyIndex = i;
      break;
    }
  }
  if (replyIndex >= 0) {
    const reply = messagePreview(messages[replyIndex]);
    const input = findTurnPrompt(messages, replyIndex);
    const prompt = input && messagePreview(input);
    // If a newer user turn sits after the last agent reply, prefer it as the latest prompt.
    let newerPrompt: string | undefined;
    for (let i = messages.length - 1; i > replyIndex; i--) {
      if (messages[i].kind === "user") {
        newerPrompt = messagePreview(messages[i]);
        if (newerPrompt) break;
      }
    }
    return {
      ...(newerPrompt || prompt ? { prompt: newerPrompt ?? prompt } : {}),
      ...(reply ? { reply } : {}),
    };
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].kind === "user") {
      const prompt = messagePreview(messages[i]);
      if (prompt) return { prompt };
    }
  }
  return {};
}

export function findTurnPrompt<T extends WireMessage>(
  messages: readonly T[],
  index: number,
): T | undefined {
  const reply = messages[index];
  for (let i = index - 1; i >= 0; i--) {
    const input = messages[i];
    if (input.kind !== "user") continue;
    if (reply.replyTo) {
      if (input.id === reply.replyTo) return input;
      continue;
    }
    const to = input.to ?? input.queuedFor;
    return !to || to === reply.agentId ? input : undefined;
  }
  return undefined;
}

function isAgentBackgroundTask(task: BackgroundTask): boolean {
  const type = task.type.toLowerCase();
  return type === "local_agent" || type === "subagent" || type === "agent";
}

function backgroundTaskShortLabel(task: BackgroundTask): string {
  if (task.type === "local_bash")
    return task.description ? clip(task.description, SUBAGENT_LABEL_MAX) : "shell";
  return clip(task.description || task.type || "task", SUBAGENT_LABEL_MAX);
}

export function summarizeTurnProgress(
  messages: readonly WireMessage[],
  agentId: string,
  backgroundTasks?: readonly BackgroundTask[],
): AgentTurnProgress | undefined {
  let streamingIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === "agent" && m.agentId === agentId && m.status === "streaming") {
      streamingIndex = i;
      break;
    }
  }

  let toolCount = 0;
  let lastTool: string | undefined;
  let hasRunningTool = false;
  let hasThinking = false;
  const activeSubagents = new Map<string, string>();
  const activeBackground = new Map<string, string>();
  const seenToolIds = new Set<string>();

  if (streamingIndex >= 0) {
    const msg = messages[streamingIndex];
    hasThinking = msg.liveThinkingSince != null;
    for (const ev of msg.events ?? []) {
      if (ev.kind === "tool_use") {
        toolCount++;
        if (ev.toolUseId) seenToolIds.add(ev.toolUseId);
        const name = cleanPeekToolName(ev);
        if (name) lastTool = name;
        if (isRunningToolEvent(ev)) hasRunningTool = true;
      } else if (
        ev.kind === "subagent_start" ||
        ev.kind === "subagent_progress" ||
        ev.kind === "subagent_done"
      ) {
        const sa = ev.subagent;
        if (ev.kind === "subagent_start" && (!ev.toolUseId || !seenToolIds.has(ev.toolUseId))) {
          toolCount++;
          lastTool = "subagent";
        }
        if (sa?.taskId) {
          const status = sa.status ?? (ev.kind === "subagent_done" ? "completed" : "running");
          if (isOutstandingSubagentStatus(status)) {
            const label = clip(sa.agentType || sa.description || "subagent", SUBAGENT_LABEL_MAX);
            activeSubagents.set(sa.taskId, label);
          } else {
            activeSubagents.delete(sa.taskId);
          }
        }
      } else if (ev.kind === "thinking" || ev.kind === "thinking_delta") {
        hasThinking = true;
      }
    }
  }

  for (const task of backgroundTasks ?? []) {
    if (task.status && !isOutstandingSubagentStatus(task.status)) continue;
    if (isAgentBackgroundTask(task)) {
      if (!activeSubagents.has(task.id)) {
        const label = clip(task.description || "subagent", SUBAGENT_LABEL_MAX);
        activeSubagents.set(task.id, label);
      }
    } else if (!activeBackground.has(task.id)) {
      activeBackground.set(task.id, backgroundTaskShortLabel(task));
    }
  }

  const subagentCount = activeSubagents.size;
  const subagentLabels = [...new Set(activeSubagents.values())].slice(0, 2);
  const subagentLabel = subagentLabels.length ? subagentLabels.join(", ") : undefined;
  const backgroundCount = activeBackground.size;
  const backgroundLabels = [...new Set(activeBackground.values())].slice(0, 2);
  const backgroundLabel = backgroundLabels.length ? backgroundLabels.join(", ") : undefined;

  if (streamingIndex < 0) {
    if (subagentCount === 0 && backgroundCount === 0) return undefined;
    return {
      toolCount: 0,
      ...(subagentCount > 0 && { subagentCount }),
      ...(subagentLabel && { subagentLabel }),
      ...(backgroundCount > 0 && { backgroundCount }),
      ...(backgroundLabel && { backgroundLabel }),
    };
  }

  const msg = messages[streamingIndex];
  const conclusion = conclusionText(msg);
  const phase: AgentTurnProgress["phase"] =
    conclusion && !hasRunningTool
      ? "replying"
      : hasRunningTool || subagentCount > 0 || backgroundCount > 0
        ? "tool"
        : hasThinking
          ? "thinking"
          : toolCount > 0
            ? "tool"
            : undefined;
  const reply = conclusion ? clip(agentPreview(msg), PEEK_PREVIEW_MAX) : undefined;
  const input = reply ? undefined : findTurnPrompt(messages, streamingIndex);
  const preview = reply || (input && messagePreview(input));

  return {
    toolCount,
    ...(lastTool && { lastTool }),
    ...(phase && { phase }),
    ...(subagentCount > 0 && { subagentCount }),
    ...(subagentLabel && { subagentLabel }),
    ...(backgroundCount > 0 && { backgroundCount }),
    ...(backgroundLabel && { backgroundLabel }),
    ...(preview && { preview }),
    ...(preview && input && { previewPrompt: { id: input.id, from: input.from } }),
  };
}
