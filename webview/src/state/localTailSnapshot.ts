import type { Message, Workspace } from "../domain/client";

const STORAGE_KEY = "yaat-tail-snapshot-v1";
const MAX_BYTES = 100_000;
const MAX_MESSAGES = 12;
const encoder = new TextEncoder();

export function initialWorkspaceId(): string | null {
  if (typeof location === "undefined") return null;
  const id = new URLSearchParams(location.search).get("ws");
  if (id) return id;
  try {
    return localStorage.getItem("activeWsId");
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidAgent(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.name === "string" &&
    typeof value.model === "string" &&
    typeof value.avatar === "string" &&
    typeof value.color === "string" &&
    typeof value.isDefault === "boolean"
  );
}

function isValidMessage(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    (value.kind === "user" || value.kind === "agent" || value.kind === "system") &&
    (typeof value.agentId === "string" || value.agentId === null) &&
    typeof value.content === "string" &&
    typeof value.timestamp === "number" &&
    Number.isFinite(value.timestamp) &&
    typeof value.status === "string"
  );
}

function isValidSnapshot(value: unknown): value is Workspace {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.name === "string" &&
    typeof value.project === "string" &&
    typeof value.hostId === "string" &&
    typeof value.cwd === "string" &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    Array.isArray(value.agents) &&
    value.agents.every(isValidAgent) &&
    Array.isArray(value.messages) &&
    value.messages.length <= MAX_MESSAGES &&
    value.messages.every(isValidMessage)
  );
}

export function readLocalTailSnapshot(): Workspace | undefined {
  if (typeof location === "undefined" || new URLSearchParams(location.search).has("replay")) return;
  const workspaceId = initialWorkspaceId();
  if (!workspaceId) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    if (encoder.encode(raw).byteLength > MAX_BYTES) {
      clearLocalTailSnapshot();
      return;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isValidSnapshot(parsed)) {
      clearLocalTailSnapshot();
      return;
    }
    if (parsed.id !== workspaceId) return;
    return { ...parsed, messagesLoaded: true, messagesEpoch: -1 };
  } catch {
    clearLocalTailSnapshot();
    return;
  }
}

function summarize(message: Message): Message {
  const {
    id,
    kind,
    agentId,
    content,
    timestamp,
    status,
    replyTo,
    from,
    to,
    completedAt,
    localCommand,
    systemKind,
    aside,
    asideDivider,
    interrupted,
  } = message;
  return {
    id,
    kind,
    agentId,
    content,
    timestamp,
    status,
    replyTo,
    from,
    to,
    completedAt,
    localCommand,
    systemKind,
    aside,
    asideDivider,
    interrupted,
    detail: "summary",
  };
}

export function writeLocalTailSnapshot(workspace: Workspace): void {
  const {
    id,
    name,
    project,
    hostId,
    cwd,
    agents,
    createdAt,
    lastMessageAt,
    archivedAt,
    projectLink,
    git,
    pr,
  } = workspace;
  const messages = workspace.messages.slice(-MAX_MESSAGES).map(summarize);
  const snapshot = {
    id,
    name,
    project,
    hostId,
    cwd,
    agents,
    createdAt,
    lastMessageAt,
    archivedAt,
    projectLink,
    git,
    pr,
    messages,
    hasMore: false,
  };
  try {
    for (;;) {
      snapshot.hasMore = !!workspace.hasMore || messages.length < workspace.messages.length;
      const raw = JSON.stringify(snapshot);
      if (encoder.encode(raw).byteLength <= MAX_BYTES) {
        localStorage.setItem(STORAGE_KEY, raw);
        return;
      }
      if (!messages.length) return clearLocalTailSnapshot();
      messages.shift();
    }
  } catch {
    // Private mode, disabled storage, and quota errors must not affect the reader.
  }
}

export function clearLocalTailSnapshot(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage is optional.
  }
}
