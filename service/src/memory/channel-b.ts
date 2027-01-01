import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate, setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type {
  ChannelBDryRunResponse,
  ChannelBScanRequest,
  ChannelBSourceType,
  ChannelBStatusResponse,
  MemoryCardCreate,
  MemoryJobSummary,
  MemoryTarget,
  MemoryWsEvent,
} from "../../../shared/memory";
import { SELECTION_CONTEXT } from "../../../shared/queued-draft";
import { isContextClearedMessage, type WireMessage } from "../../../shared/workspace-types";
import { yaatLayout } from "../storage/layout";
import { decodeMessageBody } from "../workspace/history-db";
import {
  loadMemorySettings,
  loadStoredMemorySettings,
  resolveChannelBDistillerApiKey,
  type StoredMemorySettings,
} from "./settings";
import {
  memoryJobTarget,
  MemoryDraftError,
  type MemoryUsageRecording,
  type MemoryUsageSink,
} from "./provider";
import {
  cleanMemoryText,
  extractMemoryOperations,
  hasLikelyCredential,
  type MemoryExtractionTarget,
} from "./extraction-evidence";
import { resolveMemoryCandidate, type MemoryCandidateSearch } from "./candidate-resolution";
import type { MemoryResolution } from "./candidate-match";
import { MemoryStateConflictError, type MemoryStore } from "./store";

const VALID_SOURCES: ReadonlySet<string> = new Set<ChannelBSourceType>([
  "yaat",
  "pi_jsonl",
  "codex_rollout",
  "claude_code",
  "alma",
  "markdown",
]);

function timestampFromMillis(ms: number): string | null {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeTimestamp(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw))
    return timestampFromMillis(Math.abs(raw) < 1e12 ? raw * 1000 : raw);
  const s = string(raw);
  if (!s) return null;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return timestampFromMillis(s.length === 10 ? n * 1000 : n);
  }
  // Retain the archive's precision and offset; never resolve a wall time in the host zone.
  return /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/i.test(s)
    ? s
    : null;
}

function sourceTimeZone(row: Row): string | undefined {
  const zone = string(
    row.sourceTz ?? row.source_tz ?? row.timeZone ?? row.timezone ?? row.time_zone,
  );
  if (!zone || zone.length > 64) return undefined;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

function validateRequest(req: ChannelBScanRequest) {
  if (!req || !VALID_SOURCES.has(req.sourceType)) {
    throw new RangeError("Unsupported Channel B sourceType");
  }
  if (
    req.content !== undefined &&
    (typeof req.content !== "string" || req.content.startsWith(SQLITE_MAGIC))
  )
    throw new RangeError("Use a server path for native history databases");
  if (req.content === undefined && (typeof req.sourcePath !== "string" || !req.sourcePath.trim())) {
    throw new RangeError("Archive path or content required");
  }
  if (req.content === undefined && req.sourcePath && !fs.existsSync(req.sourcePath)) {
    throw new RangeError("Archive path does not exist");
  }
  if (
    req.distillerMode !== undefined &&
    req.distillerMode !== "offline" &&
    req.distillerMode !== "openai-compatible"
  ) {
    throw new RangeError("Unsupported distillerMode");
  }
  if (req.limit !== undefined && (!Number.isInteger(req.limit) || req.limit < 1)) {
    throw new RangeError("limit must be a positive integer");
  }
}

type EvidenceMessage = {
  role: "user" | "assistant";
  text: string;
  timestamp: string | null;
  timeZone?: string;
};

type Chunk = {
  sourceType: ChannelBSourceType;
  sessionId: string;
  contentHash: string;
  projectScope?: string | null;
  submissionId?: string;
  text: string;
  timestamp: string | null;
  timeZone?: string;
  context?: EvidenceMessage[];
};

function distillationEvidence(chunk: Chunk) {
  const messages: EvidenceMessage[] = [
    ...(chunk.context ?? []),
    { role: "user", text: chunk.text, timestamp: chunk.timestamp, timeZone: chunk.timeZone },
  ];
  return messages.map((message) => ({ ...message, projectId: chunk.projectScope ?? undefined }));
}

type Card = Pick<
  MemoryCardCreate,
  "track" | "category" | "title" | "content" | "scopeCondition" | "asOf" | "durability"
>;
export interface ChannelBDistiller {
  readonly target?: MemoryExtractionTarget;
  distill(chunk: Chunk, signal: AbortSignal): Promise<Card | Card[] | null>;
}

type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}
function string(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
function hash(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}
function identity(c: Chunk) {
  return `${c.sourceType}:${c.sessionId}:${c.contentHash}`;
}

type ArchiveEntry =
  | { name: string; fullPath?: string; kind: "text"; text: string }
  | { name: string; kind: "yaat_db"; filePath: string };

const SQLITE_MAGIC = "SQLite format 3\0";

function isSqliteFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    const bytes = fs.readSync(fd, buf, 0, 16, 0);
    return bytes === 16 && buf.toString("ascii") === SQLITE_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function isManagedPiChildPath(relPath: string): boolean {
  return (
    /(?:^|[/\\])(?:subagent[-_]?runs?|subagent[-_]?artifacts?|task-\d+|run-\d+)(?:[/\\]|$)/i.test(
      relPath,
    ) || relPath.includes("ws-aside-")
  );
}

function isManagedBackendLogDir(relPath: string): boolean {
  return /(?:^|[/\\])(?:logs[/\\])?(?:pi-sessions|codex-sessions|subagent[-_]?runs?|subagent[-_]?artifacts?)(?:[/\\]|$)/i.test(
    relPath,
  );
}

function relPosix(from: string, to: string): string {
  return path.relative(from, to).replaceAll("\\", "/");
}

function* files(req: ChannelBScanRequest): Generator<ArchiveEntry> {
  if (req.content !== undefined) {
    yield { name: req.fileName || "inline", kind: "text", text: req.content };
    return;
  }
  if (!req.sourcePath) throw new Error("Archive path or content required");
  const root = req.sourcePath;
  const rootStat = fs.statSync(root);
  // A recognized YAAT instance root owns authoritative native history in cache/history.db
  // (or a top-level history.db). Prefer it exclusively so backend session logs under
  // logs/pi-sessions/** never duplicate owner turns or leak worker prompts.
  if (req.sourceType === "yaat" && rootStat.isDirectory()) {
    for (const candidate of [
      yaatLayout(path.resolve(root)).historyFile,
      path.join(root, "history.db"),
    ]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        yield {
          name: relPosix(root, candidate) || path.basename(candidate),
          kind: "yaat_db",
          filePath: candidate,
        };
        return;
      }
    }
  }
  function* visit(file: string): Generator<ArchiveEntry> {
    const stat = fs.statSync(file);
    if (stat.isDirectory()) {
      const relDir = relPosix(root, file);
      if (req.sourceType === "yaat" && relDir && isManagedBackendLogDir(relDir)) return;
      for (const entry of fs
        .readdirSync(file, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink()) continue;
        yield* visit(path.join(file, entry.name));
      }
    } else if (stat.isFile()) {
      const name = relPosix(root, file) || path.basename(file);
      if (
        req.sourceType === "yaat" &&
        ((root === file && isSqliteFile(file)) || path.basename(file) === "history.db")
      ) {
        yield { name, kind: "yaat_db", filePath: file };
        return;
      }
      if (
        root === file ||
        (req.sourceType === "markdown" ? /\.(md|markdown|txt)$/i : /\.(jsonl?|ndjson)$/i).test(file)
      ) {
        if (isSqliteFile(file)) return;
        yield {
          name,
          fullPath: path.resolve(file),
          kind: "text",
          text: fs.readFileSync(file, "utf8"),
        };
      }
    }
  }
  yield* visit(root);
}

function warn(warnings: string[], message: string) {
  if (!warnings.includes(message)) warnings.push(message);
}

function* readYaatHistoryDb(filePath: string, warnings: string[]): Generator<Message> {
  const abs = path.resolve(filePath);
  const dir = path.dirname(abs);
  const layout = yaatLayout(path.basename(dir) === "cache" ? path.dirname(dir) : dir);
  let db: DatabaseSync | undefined;
  try {
    // Immutable SQLite ignores WAL. Only use it for a checkpointed archive; do not
    // create missing sidecars when supplied with an incomplete live snapshot.
    const wal = fs.statSync(`${abs}-wal`, { throwIfNoEntry: false })?.size;
    if (wal && !fs.existsSync(`${abs}-shm`)) {
      warn(warnings, "Incomplete history WAL; use a checkpointed archive");
      return;
    }
    db = new DatabaseSync(`${pathToFileURL(abs).href}?mode=ro${wal ? "" : "&immutable=1"}`, {
      readOnly: true,
    });
    const rows = db
      .prepare(
        `SELECT session,id,ts,kind,body FROM messages
      WHERE (kind IN ('user','agent') AND status='done') OR kind='system' ORDER BY session,seq`,
      )
      .iterate();
    let lastSession: string | undefined, projectScope: string | null | undefined;
    for (const row of rows) {
      const sessionId = string(row.session);
      const base: Message = {
        sessionId,
        role: row.kind === "agent" ? "assistant" : String(row.kind),
        text: "",
        timestamp: typeof row.ts === "number" ? timestampFromMillis(row.ts) : null,
      };
      if (sessionId !== lastSession) {
        lastSession = sessionId;
        projectScope = undefined;
        try {
          if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) throw new Error();
          const file = layout.workspaceMetadataFile(sessionId);
          const meta = object(JSON.parse(fs.readFileSync(file, "utf8")));
          if (meta.id !== sessionId) throw new Error();
          const projectId = string(object(meta.projectLink).projectId);
          if (meta.projectLink !== undefined && !projectId) throw new Error();
          projectScope = projectId || null;
        } catch {
          warn(warnings, "Skipped native sessions with missing or invalid workspace metadata");
        }
      }
      if (projectScope === undefined) {
        if (base.role !== "system") yield { ...base, noise: "invalid" };
        continue;
      }
      let parsed: Row;
      try {
        parsed = object(JSON.parse(decodeMessageBody(row.body as string | Uint8Array)));
        if (
          parsed.id !== row.id ||
          parsed.kind !== row.kind ||
          (row.kind !== "system" && parsed.status !== "done") ||
          typeof parsed.content !== "string"
        )
          throw new Error();
      } catch {
        warn(warnings, "Skipped unreadable history message(s)");
        yield { ...base, noise: "invalid" };
        continue;
      }
      if (base.role === "system") {
        if (isContextClearedMessage(parsed as unknown as WireMessage))
          yield { ...base, boundary: true };
        continue;
      }
      if (
        sessionId.startsWith("ws-aside-") ||
        string(parsed.agentId).startsWith("ws-aside-") ||
        parsed.localCommand ||
        parsed.from ||
        parsed.reportKind ||
        parsed.triggerId ||
        (base.role === "user" && parsed.origin && parsed.origin !== "user")
      ) {
        yield { ...base, noise: "subagent" };
      } else if (parsed.forwardRef || parsed.quote || parsed.asideQuote) {
        // Delivery removes the clean submission. Do not reconstruct it from a merged row.
        yield { ...base, noise: "wrapper" };
      } else {
        yield {
          ...base,
          text: string(parsed.content),
          timestamp: base.timestamp,
          timeZone: sourceTimeZone(parsed),
          projectScope,
          agentId: string(base.role === "user" ? parsed.to : parsed.agentId) || undefined,
          submissionId: base.role === "user" ? `${sessionId}/${String(row.id)}` : undefined,
        };
      }
    }
  } catch {
    warn(warnings, "Could not read native history database");
  } finally {
    db?.close();
  }
}

type Message = {
  sessionId: string;
  role: string;
  text: string;
  timestamp: string | null;
  timeZone?: string;
  projectScope?: string | null;
  agentId?: string;
  submissionId?: string;
  boundary?: boolean;
  noise?: "subagent" | "heartbeat" | "tool_dump" | "invalid" | "wrapper";
};
function* markdown(text: string, sessionId: string): Generator<Message> {
  let role = "user";
  let lines: string[] = [];
  let fence: string | undefined;
  let quoteDepth = 0;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (!quoteDepth && (marker || fence)) {
      if (!fence) fence = marker;
      else if (marker?.startsWith(fence) && /^[ \t]*(?:`{3,}|~{3,})[ \t]*$/.test(line))
        fence = undefined;
      lines.push(line);
      continue;
    }
    const previouslyQuoted = quoteDepth > 0;
    for (const tag of line.matchAll(/<(\/?)quote\b[^>]*>/gi))
      quoteDepth = Math.max(0, quoteDepth + (tag[1] ? -1 : 1));
    if (previouslyQuoted || quoteDepth) {
      lines.push(line);
      continue;
    }
    const heading = /^#{1,6}\s+/.exec(line)?.[0] ?? "";
    const prefix =
      /^(?:\*\*)?(user|human|assistant|system|tool)(?:\*\*)?(?::(?:\*\*)?\s*|\s*$)/i.exec(
        line.slice(heading.length),
      );
    if (!prefix) {
      // Keep nested headings in the same body so generated sections cannot be split into targets.
      if (/^---+\s*$/.test(line)) lines.push("");
      else if (!heading || lines.some((part) => part.trim())) lines.push(line);
      continue;
    }
    const body = lines.join("\n").trim();
    if (body) yield { sessionId, role, text: body, timestamp: null };
    role = prefix[1].toLowerCase();
    lines = [prefix.input.slice(prefix[0].length)];
  }
  const body = lines.join("\n").trim();
  if (body) yield { sessionId, role, text: body, timestamp: null };
}

function* records(text: string, warnings: string[]): Generator<unknown> {
  try {
    yield JSON.parse(text);
    return;
  } catch {
    /* JSONL */
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line);
    } catch {
      warn(warnings, "Skipped invalid JSON line(s)");
    }
  }
}

function* messages(
  source: ChannelBSourceType,
  entry: ArchiveEntry,
  warnings: string[],
): Generator<Message> {
  if (entry.kind === "yaat_db") {
    yield* readYaatHistoryDb(entry.filePath, warnings);
    return;
  }
  const file = entry.name;
  const text = entry.text;
  if (source === "markdown") {
    yield* markdown(text, file);
    return;
  }
  let session = file;
  let isChildSession =
    (source === "pi_jsonl" || source === "yaat") && isManagedPiChildPath(entry.fullPath ?? file);
  function* parse(
    value: unknown,
    parent?: string,
    projectScope?: string | null,
  ): Generator<Message> {
    if (Array.isArray(value)) {
      for (const item of value) yield* parse(item, parent, projectScope);
      return;
    }
    const row = object(value),
      payload = object(row.payload);
    const binding = [
      object(row.projectLink).projectId,
      row.projectId,
      row.projectScope,
      row.project_scope,
    ].find((value) => value === null || string(value));
    if (binding !== undefined) projectScope = binding === null ? null : string(binding);
    if (row.type === "session") {
      session = string(row.id) || session;
      if (
        Boolean(
          string(
            row.parentSession ?? row.parent_session ?? row.parentSessionId ?? row.parent_session_id,
          ),
        ) ||
        row.isSubagent === true ||
        row.isSidechain === true ||
        string(row.agentRole).toLowerCase() === "worker"
      ) {
        isChildSession = true;
      }
      return;
    }
    if (row.type === "session_meta") session = string(payload.id) || session;
    const sessionId =
      string(row.sessionId ?? row.session_id ?? row.thread_id ?? row.workspaceId) ||
      parent ||
      session;
    if (source === "alma" || source === "yaat") {
      let container = false;
      // Generated memory records are not raw user evidence; only read conversation bodies.
      for (const key of ["threads", "conversations", "messages"]) {
        if (!Array.isArray(row[key])) continue;
        container = true;
        yield* parse(row[key], string(row.id) || sessionId, projectScope);
      }
      if (container) return;
    }
    const codex = source === "codex_rollout";
    const message = codex ? payload : object(row.message);
    const rawKind = string(message.kind ?? row.kind).toLowerCase();
    const mappedKind =
      rawKind === "agent"
        ? "assistant"
        : rawKind === "user"
          ? "user"
          : rawKind === "system"
            ? "system"
            : "";
    const role = string(
      message.role ??
        row.role ??
        (mappedKind || (payload.type === "user_message" ? "user" : row.type)),
    ).toLowerCase();
    const origin = string(message.origin ?? row.origin).toLowerCase();
    const fromObj = object(message.from ?? row.from);
    const hasNonUserFrom =
      Boolean(string(fromObj.role)) ||
      Boolean(string(fromObj.workspaceId)) ||
      Boolean(string(message.reportKind ?? row.reportKind));
    const content =
      message.content ??
      row.content ??
      row.text ??
      (payload.type === "user_message" ? payload.message : null);
    const body = Array.isArray(content)
      ? content
          .map(object)
          .filter(
            (b) =>
              b.type === "text" ||
              b.type === "input_text" ||
              (role === "assistant" && b.type === "output_text"),
          )
          .map((b) => string(b.text))
          .join("\n")
          .trim()
      : string(content);
    const timestamp =
      row.timestamp ??
      row.sentAt ??
      row.sent_at ??
      row.createdAt ??
      row.created_at ??
      message.timestamp ??
      message.sentAt ??
      message.sent_at ??
      message.createdAt ??
      message.created_at;
    const base = {
      sessionId,
      role,
      text: body,
      timestamp: normalizeTimestamp(timestamp),
      timeZone: sourceTimeZone(message) ?? sourceTimeZone(row),
      projectScope,
      agentId:
        source === "yaat"
          ? string(
              role === "assistant" ? (message.agentId ?? row.agentId) : (message.to ?? row.to),
            ) || undefined
          : undefined,
    };
    const isChildRecord =
      isChildSession ||
      Boolean(string(row.parentSession ?? row.parent_session ?? row.parentSessionId)) ||
      row.isSubagent === true;
    if (
      source === "yaat" &&
      role === "system" &&
      isContextClearedMessage({
        kind: "system",
        content: body,
        systemKind: (message.systemKind ?? row.systemKind) as WireMessage["systemKind"],
      })
    )
      yield { ...base, boundary: true };
    else if (
      isChildRecord ||
      row.isSidechain ||
      row.isMeta ||
      sessionId.startsWith("ws-aside-") ||
      string(row.workspaceId).startsWith("ws-aside-") ||
      string(row.agentId).startsWith("ws-aside-") ||
      role === "system" ||
      role === "tool" ||
      row.localCommand === true ||
      message.localCommand === true ||
      (source === "yaat" &&
        role === "user" &&
        (hasNonUserFrom || message.triggerId || row.triggerId || (origin && origin !== "user"))) ||
      (source === "yaat" &&
        (message.status ?? row.status) !== undefined &&
        (message.status ?? row.status) !== "done")
    )
      yield { ...base, noise: "subagent" };
    else if (
      message.forwardRef ||
      row.forwardRef ||
      message.quote ||
      row.quote ||
      message.asideQuote ||
      row.asideQuote
    )
      yield { ...base, noise: "wrapper" };
    else if (row.type === "session_meta" || row.type === "turn_context")
      yield { ...base, noise: "heartbeat" };
    else if (
      role === "toolresult" ||
      (role === "user" &&
        Array.isArray(content) &&
        content.some((b) => {
          const type = string(object(b).type);
          return type === "tool_result" || (!body && /tool/i.test(type));
        }))
    )
      yield { ...base, noise: "tool_dump" };
    else if ((role === "user" || role === "human") && typeof content !== "string" && !body) {
      warn(warnings, "Skipped malformed transcript message(s)");
      yield { ...base, noise: "invalid" };
    } else if (role === "user" || role === "human" || role === "assistant") yield base;
  }
  for (const record of records(text, warnings)) yield* parse(record);
}

const MAX_TARGET_CHARS = 12000;
const MAX_CONTEXT_CHARS = 2000;
const MAX_CONTEXT_MESSAGES = 3;

function clean(m: Message): { reason: string } | { text: string } {
  if (m.noise) return { reason: m.noise };
  const body = m.text
    .replace(/<quote\b[^>]*>[\s\S]*?<\/quote>/gi, " ")
    .replace(/^[ \t]*>.*$/gm, "")
    .trim();
  if (!body && m.text) return { reason: "quote" };
  if (
    /^(system|tool)$/.test(m.role) ||
    /ws-aside-|\[from (?:subagent|the panel)|subagent_result|pi-subagents|\[worker (?:status|update|report)|<worker_status>/i.test(
      body,
    )
  )
    return { reason: "subagent" };
  if (
    /^(?:heartbeat(?:_ok)?\b|ping\b|pong\b|session_meta|turn_context|#*\s*agents\.md\b)|<system-reminder>|<environment_context>|<instructions>|<permissions instructions>|\bcron\b.*keep[ -]?alive/i.test(
      body,
    )
  )
    return { reason: "heartbeat" };
  if (
    /<tool_call>|<tool_result>|<function_calls>|^\s*(?:```(?:json)?\s*)?[\[{]\s*(?:\{|"[^"]+"\s*:)|^(?:stdout:|command output:|traceback \(most recent call last\))|(?:\n\s+at [^\n]+){3}/i.test(
      body,
    ) ||
    (body.length > 4000 && /^(?:\$ |❯ |stdout|stderr|command:|exit code:)/im.test(body))
  )
    return { reason: "tool_dump" };
  if (
    body.includes(SELECTION_CONTEXT) ||
    /<\/?quote\b/i.test(body) ||
    /^[ \t]*(?:\[(?:Quoted from\b|Read-only aside\b|Attached files\]|(?:Core|Relevant) memory\.)|(?:user|human|assistant|system|developer|tool):|`{3,}|~{3,})/im.test(
      body,
    ) ||
    /^(?:["“「『]|\/\w)/.test(body)
  )
    return { reason: "wrapper" };
  if (
    !/\p{L}/u.test(body) ||
    (m.role !== "assistant" &&
      ((!/\p{Script=Han}/u.test(body) && body.replace(/[^\p{L}\p{N}]/gu, "").length < 8) ||
        /^(?:ok|thanks|thank you|继续|好的|嗯|yes|lgtm)[.!。！]*$/i.test(body)))
  )
    return { reason: "empty" };
  if (hasLikelyCredential(body)) return { reason: "credential" };
  if (body.length > MAX_TARGET_CHARS) return { reason: "oversized" };
  // Keep scan eligibility aligned with extractMemoryOperations so locally
  // filtered chunks never get advertised or written as provider abstentions.
  if (m.role !== "assistant" && !cleanMemoryText(body)) return { reason: "wrapper" };
  return { text: body };
}

function explicitOfflineCard(text: string): Card | null {
  // This estimate deliberately abstains on contextual corrections and implicit stance.
  if (
    /[?？]|\b(?:this (?:time|run|attempt|patch)|just this once|for now|today|tomorrow|remember to|plan to|might|maybe|considering)\b|(?:仅本次|这次|这回|先试试|暂时|临时|打算|也许|可能会)/i.test(
      text,
    )
  )
    return null;
  const content = text
    .replace(/^(?:(?:please\s+)?remember(?:\s+that)?[\s:]+|(?:请)?(?:记住|牢记)[：:，,\s]*)/i, "")
    .trim();
  if (!content || /^(?:["“\[「『>]|<|\/)/.test(content)) return null;
  const scope = /^((?:when|for|in) [^,\n]+|(?:当|在)[^，\n]+)[,，]\s*/i.exec(content);
  const statement = content.slice(scope?.[0].length ?? 0);
  if (
    /^(?:for this (?:task|change|turn|request)\b|when you (?:finish|are done)\b|在本次|在这次)/i.test(
      scope?.[1] ?? "",
    ) ||
    /^(?:i (?:(?:strongly )?prefer|like) (?:this|that|the (?:first|second|current))\b|my role is to\b)/i.test(
      statement,
    )
  )
    return null;
  let category: string;
  if (
    /^(?:my (?:name|time ?zone|birthday|location|job|role|(?:native )?language) is\b|i (?:live in|work as|speak)\b|i(?: am|'m) an? (?:[\p{L}-]+ ){0,4}(?:developer|engineer|designer|researcher|teacher|writer|student)\b|call me\s|我叫|我住在|我的(?:名字|时区|生日|职业|母语)(?:是|为))/iu.test(
      statement,
    )
  )
    category = "user_profile";
  else if (
    /^(?:my (?:(?:primary|main) )?(?:server|machine|laptop|workstation|environment|setup) (?:runs?|uses?|is hosted on)\b|my (?:(?:primary|main) )?(?:os|stack|editor) is\b|(?:i|we) (?:normally|usually|primarily|always) (?:use|run)\b|我(?:常用|长期使用)|我的(?:主力(?:机|电脑|工作站)|服务器|开发环境)(?:运行|使用|托管在))/i.test(
      statement,
    )
  )
    category = "environment_infra";
  else if (
    /^(?:lesson learned\s*[:：]|never\s+[^.!\n]+?\s+without\b|(?:作为|这是一条)长期(?:规则|原则)|(?:通用|长期)教训[：:])/i.test(
      statement,
    )
  )
    category = "lesson_antipattern";
  else if (
    /^(?:i (?:(?:strongly )?prefer|like)\s|my (?:standing |default )?preference is\s|(?:as a rule|from now on)[, ]+|我(?:更|一向|一直)?(?:偏好|喜欢)|我的(?:长期|默认)偏好(?:是|为))/i.test(
      statement,
    ) ||
    (content !== text && /^(?:always\b|never\b|(?:长期|始终|永远|默认))/i.test(statement))
  )
    category = "preference_taste";
  else return null;
  return {
    track: category === "environment_infra" || category === "user_profile" ? "fact" : "behavior",
    category,
    content,
    scopeCondition: scope?.[1] ?? "",
  };
}
export class OfflineChannelBDistiller implements ChannelBDistiller {
  distill(chunk: Chunk) {
    return Promise.resolve(explicitOfflineCard(chunk.text));
  }
}
class OpenAICompatibleChannelBDistiller implements ChannelBDistiller {
  readonly target: MemoryExtractionTarget;
  constructor(
    destination: MemoryTarget,
    settings: StoredMemorySettings,
    private readonly usage?: MemoryUsageRecording,
  ) {
    this.target = { ...destination, apiKey: resolveChannelBDistillerApiKey(settings), batch: true };
  }
  async distill(chunk: Chunk, signal: AbortSignal): Promise<Card[]> {
    const operations = await extractMemoryOperations(
      distillationEvidence(chunk),
      this.target,
      signal,
      { addOnly: true, usage: this.usage },
    );
    return operations.map(({ card }) => card);
  }
}

type Work = {
  chunks: Chunk[];
  checkpoint: string;
  target: MemoryTarget;
  savedMode: MemoryTarget["mode"];
  pendingScan?: ChannelBScanRequest;
};
type Active = {
  id: string;
  work: Work;
  distiller: ChannelBDistiller;
  index: number;
  abort: AbortController;
  done: Promise<void>;
};
export class ChannelBManager {
  private active?: Active;
  constructor(
    private readonly store: MemoryStore,
    private readonly options: {
      baseDir: string;
      onEvent?: (event: MemoryWsEvent) => void;
      distiller?: ChannelBDistiller;
      search?: MemoryCandidateSearch;
      chunkDelayMs?: number;
      usageSink?: MemoryUsageSink;
    },
  ) {}

  private abstentionKey(chunk: Chunk, target: MemoryTarget) {
    const model = target.mode === "offline" ? "offline" : hash(JSON.stringify(target));
    return `channel_b:abstain:${model}:${identity(chunk)}`;
  }
  private duplicate(chunk: Chunk, target: MemoryTarget) {
    const key = identity(chunk);
    if (
      this.store.getWatermark(this.abstentionKey(chunk, target)) !== null ||
      this.store.db.prepare("SELECT 1 FROM memories WHERE import_record_key=?").get(`chb:${key}`) ||
      (chunk.submissionId &&
        this.store.db
          .prepare("SELECT 1 FROM memory_lineage WHERE source_id=?")
          .get(chunk.submissionId))
    )
      return true;
    const old = this.store.getWatermark(`channel_b:dedup:${key}`);
    // Legacy offline abstentions shared the successful-card watermark.
    return (
      old !== null &&
      (target.mode === "offline" || this.store.getJob(old)?.detail.distillerMode !== "offline")
    );
  }
  private async scan(
    req: ChannelBScanRequest,
    collect: boolean,
    target: MemoryTarget,
    checkpoint: string,
    signal: AbortSignal,
  ) {
    const { sourceType } = req;
    signal.throwIfAborted();
    const preview: ChannelBDryRunResponse = {
      sourceType,
      filesScanned: 0,
      sessionsFound: 0,
      totalMessages: 0,
      filteredNoiseCount: 0,
      filteredReasons: {},
      eligibleChunks: 0,
      duplicateChunks: 0,
      newChunks: 0,
      estimatedCards: 0,
      checkpointCursor: this.store.getWatermark(checkpoint),
      sample: [],
      warnings: [],
    };
    const chunks: Chunk[] = [];
    const seen = new Set<string>();
    const sessions = new Set<string>();
    scan: for (const entry of files(req)) {
      await setImmediate(undefined, { signal });
      preview.filesScanned++;
      let recent: EvidenceMessage[] = [];
      let previous: Message | undefined;
      for (const message of messages(sourceType, entry, preview.warnings)) {
        if (preview.totalMessages % 64 === 0) await setImmediate(undefined, { signal });
        const { sessionId, timestamp, timeZone, projectScope, submissionId } = message;
        if (
          message.boundary ||
          previous?.sessionId !== sessionId ||
          previous.projectScope !== projectScope ||
          previous.agentId !== message.agentId
        )
          recent = [];
        previous = message;
        if (message.boundary) continue;
        sessions.add(sessionId);
        preview.totalMessages++;
        const result = clean(message);
        if ("reason" in result) {
          preview.filteredNoiseCount++;
          preview.filteredReasons[result.reason] =
            (preview.filteredReasons[result.reason] ?? 0) + 1;
          // An omitted turn may change the referent of the next short reply.
          recent = [];
          continue;
        }
        const { text } = result;
        const role = message.role === "assistant" ? "assistant" : "user";
        const context = recent.length ? recent : undefined;
        if (text.length > MAX_CONTEXT_CHARS) recent = [];
        else if (recent.at(-1)?.text !== text || recent.at(-1)?.role !== role)
          recent = [...recent.slice(1 - MAX_CONTEXT_MESSAGES), { role, text, timestamp, timeZone }];
        if (role === "assistant") continue;
        // Keep the existing identity independent of surrounding evidence and presentation whitespace.
        const contentHash = hash(text.replace(/\s+/g, " "));
        const chunk: Chunk = {
          sourceType,
          sessionId,
          timestamp,
          timeZone,
          contentHash,
          text,
          projectScope,
          submissionId,
          context,
        };
        const key = identity(chunk);
        const duplicate = seen.has(key) || this.duplicate(chunk, target);
        seen.add(key);
        const candidateTrack = explicitOfflineCard(text)?.track ?? null;
        preview.eligibleChunks++;
        if (duplicate) preview.duplicateChunks++;
        else {
          preview.newChunks++;
          if (candidateTrack) preview.estimatedCards++;
          if (collect) chunks.push(chunk);
        }
        if (preview.sample.length < 20)
          preview.sample.push({
            sourceType,
            sessionId,
            timestamp,
            contentHash,
            sourceRef: entry.name,
            previewText: text.slice(0, 240),
            duplicate,
            candidateTrack,
          });
        if (preview.newChunks === req.limit) break scan;
      }
    }
    if (!preview.filesScanned || (!preview.totalMessages && !preview.warnings.length))
      warn(preview.warnings, "No readable transcript messages found");
    preview.sessionsFound = sessions.size;
    return { preview, chunks };
  }
  private prepare(req: ChannelBScanRequest) {
    validateRequest(req);
    const settings = loadStoredMemorySettings(this.options.baseDir);
    const role = settings.channelB.distiller;
    const target = memoryJobTarget(
      { ...role, mode: req.distillerMode ?? role.mode },
      req.expectedTarget,
    );
    const sourceKey =
      req.content !== undefined ? req.fileName || "inline" : path.resolve(req.sourcePath || ".");
    const checkpoint = `channel_b:checkpoint:${req.sourceType}:${sourceKey}`;
    return { target, settings, checkpoint };
  }
  async dryRun(
    req: ChannelBScanRequest,
    { signal = new AbortController().signal }: { signal?: AbortSignal } = {},
  ): Promise<ChannelBDryRunResponse> {
    const { target, checkpoint } = this.prepare(req);
    try {
      return (await this.scan(req, false, target, checkpoint, signal)).preview;
    } catch {
      signal.throwIfAborted();
      throw new RangeError("Could not read Channel B archive");
    }
  }
  getStatus(): ChannelBStatusResponse {
    const recentJobs = this.store.listJobsByKind("channel_b");
    return {
      settings: loadMemorySettings(this.options.baseDir).channelB,
      activeJob: recentJobs.find((j) => j.status === "running" || j.status === "paused") ?? null,
      recentJobs,
    };
  }
  private progress(job: MemoryJobSummary) {
    this.options.onEvent?.({ kind: "job_progress", job });
    return job;
  }
  startRun(req: ChannelBScanRequest): MemoryJobSummary {
    const { target, settings, checkpoint } = this.prepare(req);
    if (this.getStatus().activeJob)
      throw new MemoryStateConflictError("A Channel B job is already active");
    const job = this.store.createJob("channel_b", 0, {
      stage: "scanning",
      target,
      sourceType: req.sourceType,
      distillerMode: target.mode,
      duplicateChunks: 0,
      cardsCreated: 0,
    });
    const { sourceType, sourcePath, fileName, content, limit } = req;
    return this.launch(
      job,
      {
        chunks: [],
        checkpoint,
        target,
        savedMode: settings.channelB.distiller.mode,
        pendingScan: { sourceType, sourcePath, fileName, content, limit },
      },
      settings,
    );
  }
  private launch(job: MemoryJobSummary, work: Work, settings: StoredMemorySettings) {
    const active: Active = {
      id: job.id,
      work,
      distiller:
        this.options.distiller ??
        (work.target.mode === "offline"
          ? new OfflineChannelBDistiller()
          : new OpenAICompatibleChannelBDistiller(
              work.target,
              settings,
              this.options.usageSink && {
                sink: this.options.usageSink,
                context: { role: "channel_b", scope: job.id, turnId: job.id },
              },
            )),
      index: 0,
      abort: new AbortController(),
      done: Promise.resolve(),
    };
    this.active = active;
    active.done = this.process(active, job);
    return this.progress(job);
  }
  private transaction<T>(run: () => T): T {
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.store.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
  }
  private insert(chunk: Chunk, card: Card, index: number) {
    const id = `mem-${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const { track, content, title = "", scopeCondition = "" } = card;
    const key = `chb:${identity(chunk)}${index ? `:${index + 1}` : ""}`;
    this.store.db
      .prepare(
        `INSERT INTO memories(id,track,category,title,content,scope_condition,durability,import_record_key,origin,as_of,source_sent_at,source_tz,project_scope,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,'extracted',?,?,?,?,?,?)`,
      )
      .run(
        id,
        track,
        card.category || (track === "fact" ? "user_profile" : "preference_taste"),
        title,
        content,
        scopeCondition,
        card.durability || (track === "fact" ? "stable" : "permanent"),
        key,
        card.asOf ?? null,
        chunk.timestamp,
        chunk.timeZone ?? null,
        chunk.projectScope ?? null,
        now,
        now,
      );
    this.store.syncCardFts(id, title, content, scopeCondition);
    this.store.db
      .prepare(
        "INSERT INTO memory_lineage(memory_id,source_id,relation,created_at) VALUES(?,?,'distilled_from',?)",
      )
      .run(id, `${chunk.sourceType}:${chunk.sessionId}:${chunk.contentHash.slice(0, 8)}`, now);
  }
  private async process(active: Active, job: MemoryJobSummary) {
    const {
      id,
      work,
      abort: { signal },
    } = active;
    try {
      await setImmediate(undefined, { signal });
      if (work.pendingScan) {
        const { preview, chunks } = await this.scan(
          work.pendingScan,
          true,
          work.target,
          work.checkpoint,
          signal,
        );
        if (signal.aborted) return;
        work.chunks = chunks;
        work.pendingScan = undefined;
        const {
          filesScanned,
          duplicateChunks,
          filteredNoiseCount,
          warnings,
          newChunks,
          estimatedCards,
        } = preview;
        job = this.store.updateJob(id, {
          total: job.processed + chunks.length,
          detail: {
            ...job.detail,
            stage: "distilling",
            filesScanned,
            duplicateChunks,
            filteredNoiseCount,
            warnings,
            newChunks,
            estimatedCards,
          },
        })!;
        this.progress(job);
        signal.throwIfAborted();
        if (!preview.eligibleChunks && warnings.length)
          throw new MemoryDraftError(warnings[0], true);
      }
      for (const chunk of work.chunks) {
        if (this.options.chunkDelayMs)
          await setTimeout(this.options.chunkDelayMs, undefined, { signal });
        else await setImmediate(undefined, { signal });
        const decisions: MemoryResolution[] = [];
        let created = 0;
        try {
          const result = await active.distiller.distill(chunk, signal);
          for (const draft of result === null ? [] : Array.isArray(result) ? result : [result]) {
            const card = {
              ...draft,
              projectScope: chunk.projectScope,
              sourceSentAt: chunk.timestamp,
              sourceTz: chunk.timeZone,
            };
            decisions.push(
              await resolveMemoryCandidate(
                this.store,
                { operation: "add", card },
                {
                  target: active.distiller.target,
                  search: this.options.search,
                  signal,
                  usage: this.options.usageSink && {
                    sink: this.options.usageSink,
                    context: { role: "resolution", scope: id, turnId: id },
                  },
                },
              ),
            );
          }
          if (signal.aborted) return;
          // If a comparison went stale, roll back the entire chunk so even an
          // earlier successful addition cannot make the remaining cards unretryable.
          job = this.transaction(() => {
            if (!this.duplicate(chunk, work.target)) {
              for (const decision of decisions) {
                const checked = this.store.checkMemoryResolution(decision);
                if (checked.kind === "skip" && checked.stale)
                  throw new MemoryDraftError(
                    "A related card changed during comparison. Rescan to retry.",
                  );
                if (checked.kind === "add" || checked.kind === "addition")
                  this.insert(chunk, checked.card, created++);
              }
              this.store.setWatermark(
                created
                  ? `channel_b:dedup:${identity(chunk)}`
                  : this.abstentionKey(chunk, work.target),
                id,
              );
            }
            this.store.setWatermark(work.checkpoint, identity(chunk));
            return this.store.updateJob(id, {
              processed: job.processed + 1,
              detail: { ...job.detail, cardsCreated: Number(job.detail.cardsCreated) + created },
            })!;
          });
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof MemoryDraftError) || error.fatal) throw error;
          // Do not checkpoint quarantined chunks; the next scan can retry them.
          created = 0;
          const warnings = [...(job.detail.warnings as string[])];
          warn(warnings, error.message);
          const prevCounts =
            job.detail.failureCounts &&
            typeof job.detail.failureCounts === "object" &&
            !Array.isArray(job.detail.failureCounts)
              ? (job.detail.failureCounts as Record<string, number>)
              : {};
          const failureCounts = { ...prevCounts };
          const bucket =
            error.message in failureCounts || Object.keys(failureCounts).length < 12
              ? error.message
              : "Other chunk validation errors";
          failureCounts[bucket] = (failureCounts[bucket] ?? 0) + 1;
          job = this.store.updateJob(id, {
            processed: job.processed + 1,
            failed: job.failed + 1,
            detail: { ...job.detail, warnings, failureCounts },
          })!;
        }
        active.index++;
        this.progress(job);
        if (created) this.options.onEvent?.({ kind: "cards_changed", reason: "channel_b" });
        if (signal.aborted) return;
      }
      signal.throwIfAborted();
      if (job.failed && job.processed > 0 && job.failed >= job.processed)
        this.finish(id, "failed", `All ${job.failed} chunk(s) failed`, job.failed);
      else this.finish(id, "completed", undefined, job.failed);
    } catch (error) {
      if (!signal.aborted)
        this.finish(
          id,
          "failed",
          error instanceof MemoryDraftError
            ? error.message
            : "Channel B failed to read or process archive",
          job.failed + 1,
        );
    }
  }
  private finish(
    id: string,
    status: "completed" | "cancelled" | "failed",
    error?: string,
    failed?: number,
  ) {
    const job = this.transaction(() => {
      this.store.deleteWatermark(`channel_b:paused:${id}`);
      return this.store.updateJob(id, { status, error: error ?? null, failed })!;
    });
    this.active = undefined;
    return this.progress(job);
  }
  pauseJob(id: string): MemoryJobSummary | null {
    const active = this.active;
    if (!active || active.id !== id || active.abort.signal.aborted) return null;
    const { work, index } = active;
    // Keep transcript data out of public job summaries and progress events.
    const job = this.transaction(() => {
      this.store.setWatermark(
        `channel_b:paused:${id}`,
        JSON.stringify({ ...work, chunks: work.chunks.slice(index) }),
      );
      return this.store.updateJob(id, { status: "paused" })!;
    });
    active.abort.abort();
    active.work.chunks = [];
    return this.progress(job);
  }
  resumeJob(id: string): MemoryJobSummary | null {
    const job = this.store.getJob(id);
    if (job?.kind !== "channel_b" || job.status !== "paused") return null;
    const saved = this.store.getWatermark(`channel_b:paused:${id}`);
    if (!saved) return null;
    const work = JSON.parse(saved) as Work;
    if (!work.target)
      throw new MemoryStateConflictError("Paused job lacks a confirmed target; cancel and rescan");
    const settings = loadStoredMemorySettings(this.options.baseDir);
    const role = settings.channelB.distiller;
    memoryJobTarget(role, { ...work.target, mode: work.savedMode });
    return this.launch(this.store.updateJob(id, { status: "running" })!, work, settings);
  }
  cancelJob(id: string): MemoryJobSummary | null {
    const job = this.store.getJob(id);
    if (job?.kind !== "channel_b" || (job.status !== "running" && job.status !== "paused"))
      return null;
    this.active?.abort.abort();
    return this.finish(id, "cancelled");
  }
  async waitForJob(id: string): Promise<MemoryJobSummary | null> {
    if (this.active?.id === id) await this.active.done;
    const job = this.store.getJob(id);
    return job?.kind === "channel_b" ? job : null;
  }
  async close(): Promise<void> {
    const active = this.active;
    if (active) {
      this.pauseJob(active.id);
      await active.done;
    }
  }
}
