import type * as SC from "../../../shared/session-context";
import * as path from "node:path";
import type { UsageObservation } from "../../../shared/usage";
import { readLifecycle } from "../session/lifecycle";
import { readAcpBindings } from "../storage/acp-registry";
import * as regular from "../storage/regular";
import { hostPaths } from "../storage/host-paths";
import * as layout from "../storage/layout";
import * as shared from "./context-shared";
import { readOnlyUsageSnapshot } from "./ledger";
import { piSessionHeaderId } from "./workspace-bindings";

export interface AcpContextReadOptions {
  baseDir: string;
  workspaceId: string;
  piSessionId: string | null;
  sessionFile?: string | null;
  acpSessionIds?: readonly string[];
  model: string | null;
  contextWindow: number | null;
  beforeStep?: number;
  limit: number;
  step?: number;
  browserOnly?: boolean;
  maxSessionBytes?: number;
  byteBudget?: shared.ByteBudget;
}
export interface AcpContextResult {
  status: SC.ContextStatus;
  statusReason?: string;
  sourceKind: "acp-transcript" | "acp-usage-fallback";
  sessionKey: string | null;
  logicalSessionKey: string | null;
  partial: boolean;
  model: string | null;
  channel: string | null;
  contextWindow: number | null;
  summary: SC.SessionContextSummary;
  timing: SC.SessionContextTiming;
  timeline: SC.SessionContextTimeline;
  browser: SC.SessionContextBrowser | null;
}

type Rec = Record<string, unknown>;
type TranscriptRow = { step_index: number; type: string; [key: string]: unknown };
type ToolBit = { name: string; summary: string; durationMs: number | null };
type PiCompaction = {
  id: string;
  details?: Rec;
  timestamp: number | null;
  firstKeptEntryId: string;
  previousAcpSessionId: string | null;
};
type PiEvents = { compactions: PiCompaction[]; contextEditCount: number; partial: boolean };
type Segment = { id: string; rows: TranscriptRow[]; compactBefore: boolean };
type ChainOptions = Pick<AcpContextReadOptions, "baseDir" | "sessionFile" | "acpSessionIds">;
type Chain = { segments: Segment[]; pi: PiEvents; sessionKey: string; partial: boolean };

const NO_RECORDS_REASON = "No ACP transcript or usage records found for this session.";
const HOST_PREVIEW =
  "Anchored host overhead from the Step 1 measured prompt minus the recorded pre-step user estimate. The provider host prompt and tool schemas are not recorded as individual transcript rows.";
const HOST_TITLE = "Provider host prompt & tool schemas";
const ACP_SESSION_UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const SIMPLE_ROLES: Record<string, "user" | "checkpoint" | "system"> = {
  USER_INPUT: "user",
  CHECKPOINT: "checkpoint",
  SYSTEM_MESSAGE: "system",
};
const ROW_TITLES: Record<string, string> = {
  PLANNER_RESPONSE: "Assistant response",
  USER_INPUT: "User input",
  CHECKPOINT: "Checkpoint",
  SYSTEM_MESSAGE: "System message",
};
const TOOL_SUMMARY_KEYS =
  "command Command cmd path Path file_path filepath file query url pattern prompt description summary toolSummary input text".split(
    " ",
  );

const isRecord = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isSafeNonNegativeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const textOf = (v: unknown): string => (typeof v === "string" ? v : "");
const nonEmpty = (v: unknown): string | null =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
function tsOf(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const parsed = Date.parse(v.trim());
  return Number.isFinite(parsed) ? parsed : null;
}
const estTokens = (text: string): number => (text.length > 0 ? Math.ceil(text.length / 4) : 0);
const estOf = (v: unknown): number => estTokens(textOf(v));
function assistantEst(row: TranscriptRow): number {
  // isValidTranscriptRow already verified every planner tool_call is a record.
  const calls = Array.isArray(row.tool_calls) ? (row.tool_calls as Rec[]) : [];
  return (
    estOf(row.thinking) +
    estOf(row.content) +
    (calls.length > 0 ? estTokens(JSON.stringify(row.tool_calls)) : 0)
  );
}
function stripTimingPrefix(content: string): string {
  let text = content,
    match: RegExpExecArray | null;
  while ((match = /^(?:Created At|Completed At):[^\n]*(?:\n|$)/.exec(text)) !== null)
    text = text.slice(match[0].length);
  return text;
}
function toolDurationMs(content: string): number | null {
  const created = tsOf(content.match(/^Created At:\s*(.+)$/m)?.[1]);
  const completed = tsOf(content.match(/^Completed At:\s*(.+)$/m)?.[1]);
  if (created === null || completed === null) return null;
  const duration = completed - created;
  return duration >= 0 && duration <= 1_800_000 ? duration : null;
}
function summaryFrom(source: Rec): string | null {
  for (const value of [...TOOL_SUMMARY_KEYS.map((k) => source[k]), ...Object.values(source)]) {
    let text: string | null = null;
    if (typeof value === "string") text = value;
    else if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean")
      text = String(value);
    if (text !== null && text.trim().length > 0) return shared.summarizeOneLine(text);
  }
  return null;
}
function toolInfo(
  call: Rec | undefined,
  row: TranscriptRow,
  content: string,
): { name: string; summary: string } {
  const name = (call ? (nonEmpty(call.name) ?? nonEmpty(call.tool)) : null) ?? row.type;
  if (call) {
    const args = call.args ?? call.arguments;
    if (isRecord(args)) {
      const fromArgs = summaryFrom(args);
      if (fromArgs) return { name, summary: fromArgs };
    } else if (typeof args === "string" && args.trim().length > 0) {
      return { name, summary: shared.summarizeOneLine(args) };
    }
    const rest = Object.fromEntries(
      Object.entries(call).filter(([k]) => !["name", "tool", "args", "arguments"].includes(k)),
    );
    const fromCall = summaryFrom(rest);
    if (fromCall) return { name, summary: fromCall };
    if (isRecord(args)) return { name, summary: shared.summarizeOneLine(JSON.stringify(args)) };
  }
  const firstLine = stripTimingPrefix(content)
    .split("\n")
    .find((line) => line.trim().length > 0);
  return { name, summary: firstLine ? shared.summarizeOneLine(firstLine) : "" };
}
function formatRowBody(row: TranscriptRow): string {
  const content = textOf(row.content),
    error = textOf(row.error),
    parts: string[] = [];
  const add = (label: string | undefined, value: string): void => {
    if (label ? value.trim().length > 0 : value.length > 0)
      parts.push(label ? `[${label}]\n${value}` : value);
  };
  if (row.type === "PLANNER_RESPONSE") {
    add("Thinking", textOf(row.thinking));
    if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0)
      add("Tool calls", JSON.stringify(row.tool_calls, null, 2));
    add(undefined, content);
    add("Error", error);
  } else {
    add("Error", error);
    add(undefined, content);
  }
  return parts.join("\n\n") || JSON.stringify(row, null, 2);
}

const strFieldsOk = (rec: Rec, fields: readonly string[]): boolean =>
  fields.every((f) => rec[f] === undefined || typeof rec[f] === "string");
function isValidToolCall(call: unknown): boolean {
  if (!isRecord(call)) return false;
  const argOk = (v: unknown): boolean => v === undefined || typeof v === "string" || isRecord(v);
  return strFieldsOk(call, ["name", "tool", "id"]) && argOk(call.args) && argOk(call.arguments);
}
function isValidTranscriptRow(parsed: unknown): boolean {
  if (
    !isRecord(parsed) ||
    !isSafeNonNegativeInt(parsed.step_index) ||
    typeof parsed.type !== "string" ||
    parsed.type.length === 0
  )
    return false;
  const row = parsed as TranscriptRow;
  if (
    row.truncated_fields !== undefined &&
    (!Array.isArray(row.truncated_fields) ||
      !row.truncated_fields.every((v) => typeof v === "string"))
  )
    return false;
  if (row.type === "PLANNER_RESPONSE")
    return (
      isSafeNonNegativeInt(row.input_tokens) &&
      (row.cache_read_tokens === undefined || isSafeNonNegativeInt(row.cache_read_tokens)) &&
      (row.output_tokens === undefined || isSafeNonNegativeInt(row.output_tokens)) &&
      strFieldsOk(row, ["created_at", "content", "thinking", "error", "model"]) &&
      (row.tool_calls === undefined ||
        (Array.isArray(row.tool_calls) && row.tool_calls.every(isValidToolCall)))
    );
  if (SIMPLE_ROLES[row.type]) return strFieldsOk(row, ["created_at", "content"]);
  return (
    strFieldsOk(row, ["created_at", "content", "error", "status"]) &&
    (row.exit_code === undefined ||
      (typeof row.exit_code === "number" && Number.isFinite(row.exit_code))) &&
    (row.tool_call === undefined ||
      (isRecord(row.tool_call) && strFieldsOk(row.tool_call, ["name", "tool"])))
  );
}

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;
function isAbsentOrRejectedPathError(error: unknown): boolean {
  return (
    error instanceof regular.InvalidRegularFile ||
    ["ENOENT", "ELOOP", "ENOTDIR", "EISDIR"].includes(errCode(error) ?? "")
  );
}

const INVALID_ROW = new Error("Invalid ACP transcript row");
/** Scan a transcript once, validating rows and rejecting duplicate step indices. */
function scanTranscript(
  pinned: regular.PinnedDir,
  relParts: readonly string[],
  budget: shared.ByteBudget,
  compactTypesByStep?: Map<number, string>,
): { rows: TranscriptRow[]; partial: boolean } {
  const rows: TranscriptRow[] = [],
    seen = new Set<number>();
  const fail = (partial: boolean) => ({ rows: [] as TranscriptRow[], partial });
  try {
    const result = shared.scanCompleteLinesFromPinnedDir(
      pinned,
      relParts,
      (line) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          throw INVALID_ROW;
        }
        if (!isValidTranscriptRow(parsed)) throw INVALID_ROW;
        const row = parsed as TranscriptRow;
        const expectedType = compactTypesByStep?.get(row.step_index);
        if (seen.has(row.step_index) || (expectedType !== undefined && expectedType !== row.type))
          throw INVALID_ROW;
        seen.add(row.step_index);
        rows.push(row);
      },
      { budget },
    );
    if (result.oversized || result.budgetExceeded || result.incomplete) return fail(true);
    return { rows, partial: result.partial };
  } catch (error) {
    return fail(error === INVALID_ROW || rows.length > 0 || !isAbsentOrRejectedPathError(error));
  }
}

/**
 * Pin the ACP profile root, then its `gemini` child without following links; a `gemini`
 * junction is accepted only for the approved host `gemini` dir. Absent/rejected -> null; `fn` errors propagate.
 */
export function withVerifiedAcpRoot<T>(
  baseDir: string,
  fn: (pinned: regular.PinnedDir) => T,
): T | null {
  let fnEntered = false;
  const tracked = (pinned: regular.PinnedDir): T => {
    fnEntered = true;
    return fn(pinned);
  };
  try {
    return regular.withPinnedDirUnderRoot(
      layout.yaatLayout(baseDir).root,
      layout.yaatLayout(baseDir).acpProfileDir,
      (pinnedProfile) => {
        try {
          return regular.openChildDirNoFollow(pinnedProfile, layout.ACP_GEMINI_DIR, tracked);
        } catch (error) {
          if (fnEntered) throw error;
          const code = errCode(error);
          const isInvalid = error instanceof regular.InvalidRegularFile;
          if (!isInvalid && code !== "ELOOP" && code !== "ENOTDIR") throw error;
          try {
            const linkTarget = regular.readChildSymlinkFromPinnedDir(
              pinnedProfile,
              layout.ACP_GEMINI_DIR,
            );
            if (linkTarget !== null) {
              regular.rejectRawDotSegments(linkTarget);
              const expected = layout.acpProfileLayout(hostPaths().piAgent).acpGeminiDir;
              if (path.resolve(pinnedProfile.canonicalPath, linkTarget) === expected)
                return regular.withPinnedDirUnderRoot(hostPaths().piAgent, expected, tracked);
            }
          } catch (linkError) {
            if (
              fnEntered ||
              (!isAbsentOrRejectedPathError(linkError) && errCode(linkError) !== "EINVAL")
            )
              throw linkError;
          }
          return null as unknown as T;
        }
      },
    );
  } catch (error) {
    if (fnEntered) throw error;
    if (isAbsentOrRejectedPathError(error)) return null;
    throw error;
  }
}

function readPiEvents(
  opts: ChainOptions,
  piSessionId: string,
  budget: shared.ByteBudget,
): PiEvents {
  const result: PiEvents = { compactions: [], contextEditCount: 0, partial: false };
  if (!opts.sessionFile) return result;
  // ACP needs only the active Pi branch's boundaries, not message content or usage.
  const parents = new Map<string, string | null>();
  const compactions = new Map<string, PiCompaction>();
  const edits = new Set<string>();
  let first = true;
  let leaf: string | null = null;
  try {
    const scan = shared.scanCompleteLines(
      opts.sessionFile,
      layout.yaatLayout(opts.baseDir).root,
      (line) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
        if (first) {
          first = false;
          if (piSessionHeaderId(isRecord(parsed) ? parsed : null, false) !== piSessionId) {
            result.partial = true;
            return false;
          }
          return;
        }
        if (
          !isRecord(parsed) ||
          typeof parsed.id !== "string" ||
          !parsed.id ||
          (parsed.parentId !== null && typeof parsed.parentId !== "string") ||
          parents.has(parsed.id)
        ) {
          result.partial = true;
          return;
        }
        const { id, parentId } = parsed;
        parents.set(id, parentId);
        leaf = id;
        if (parsed.type === "context_edit") edits.add(id);
        if (parsed.type === "compaction" && typeof parsed.summary === "string") {
          const details = isRecord(parsed.details) ? parsed.details : undefined;
          const previous = nonEmpty(details?.previousAcpSessionId);
          compactions.set(id, {
            id,
            details,
            timestamp: tsOf(parsed.timestamp),
            firstKeptEntryId: textOf(parsed.firstKeptEntryId),
            previousAcpSessionId: previous && ACP_SESSION_UUID.test(previous) ? previous : null,
          });
        }
      },
      { budget, stopOnOversizedLine: false },
    );
    result.partial ||= scan.partial || scan.incomplete || scan.budgetExceeded;
  } catch (error) {
    result.partial ||= !isAbsentOrRejectedPathError(error);
    return result;
  }
  const seen = new Set<string>();
  for (let id = leaf as string | null; id !== null;) {
    const parent = parents.get(id);
    if (seen.has(id) || parent === undefined) {
      result.partial = true;
      break;
    }
    seen.add(id);
    const compaction = compactions.get(id);
    if (compaction) result.compactions.push(compaction);
    if (edits.has(id)) result.contextEditCount++;
    id = parent;
  }
  result.compactions.reverse();
  return result;
}

const WARM_PROMPT_START =
  "Write only a concise Markdown conversation checkpoint (at most 2,000 words).";
function withoutCheckpointTail(
  rows: TranscriptRow[],
  compactions: readonly PiCompaction[],
): TranscriptRow[] {
  const planner = rows.at(-1)?.type === "PLANNER_RESPONSE";
  const input = rows.at(planner ? -2 : -1);
  if (input?.type !== "USER_INPUT") return rows;
  const content = textOf(input.content)
    .replace(/^\s*<USER_REQUEST>\s*/i, "")
    .trimStart();
  if (!content.startsWith(WARM_PROMPT_START)) return rows;
  const at = tsOf(input.created_at);
  // Cold fallback can follow a failed warm request that already wrote native rows.
  const match = compactions.some(
    (c) =>
      (c.details?.warmCheckpointTail === true || c.details?.mode === "cold") &&
      c.firstKeptEntryId &&
      content.includes(`\n\nPi cut: first kept entry ${c.firstKeptEntryId}.`) &&
      (at === null || c.timestamp === null || at <= c.timestamp),
  );
  return match ? rows.slice(0, planner ? -2 : -1) : rows;
}

function resolveChain(opts: ChainOptions, piSessionId: string, budget: shared.ByteBudget) {
  const instance = layout.yaatLayout(opts.baseDir);
  const registry = readAcpBindings(instance.acpSessionRegistry, instance.root);
  const active = registry.status === "ok" ? registry.bindings.get(piSessionId) : undefined;
  const pi = readPiEvents(opts, piSessionId, budget);
  const retired = new Map<string, PiCompaction[]>();
  for (const c of pi.compactions) {
    if (!c.previousAcpSessionId) continue;
    const boundaries = retired.get(c.previousAcpSessionId) ?? [];
    boundaries.push(c);
    retired.set(c.previousAcpSessionId, boundaries);
  }
  // Align the frozen list at shared IDs so an older unlinked segment does not
  // move past a known Pi boundary. The live registry binding is the final anchor.
  const anchors = new Set(retired.keys());
  if (active) anchors.add(active);
  const before = new Map<string, string[]>();
  let pending: string[] = [];
  for (const id of new Set(opts.acpSessionIds)) {
    if (!ACP_SESSION_UUID.test(id)) continue;
    if (anchors.has(id)) {
      before.set(id, pending);
      pending = [];
    } else pending.push(id);
  }
  if (active && !retired.has(active) && pending.length) {
    before.set(active, [...(before.get(active) ?? []), ...pending]);
    pending = [];
  }
  const ids = [...[...anchors].flatMap((id) => [...(before.get(id) ?? []), id]), ...pending];
  return {
    ids,
    retired,
    pi,
    sessionKey: active ?? ids.at(-1) ?? piSessionId,
    partial: pi.partial || registry.status === "unavailable",
  };
}

function scanChain(
  pinned: regular.PinnedDir,
  resolved: ReturnType<typeof resolveChain>,
  budget: shared.ByteBudget,
): Chain {
  const segments: Segment[] = [];
  let { partial } = resolved;
  let compactBefore = false;
  for (const id of resolved.ids) {
    const parsed = scanTranscript(pinned, layout.acpTranscriptRelativeParts(id), budget);
    const boundaries = resolved.retired.get(id);
    const rows = boundaries ? withoutCheckpointTail(parsed.rows, boundaries) : parsed.rows;
    partial ||= parsed.partial || (!!boundaries && rows.length === 0);
    segments.push({ id, rows, compactBefore });
    if (rows.some((row) => row.type === "PLANNER_RESPONSE")) compactBefore = false;
    if (boundaries) compactBefore = true;
    if (budget.exceeded) break;
  }
  return { ...resolved, segments, partial };
}

function* segmentRows(segments: readonly Segment[]) {
  for (const segment of segments)
    for (const [index, row] of segment.rows.entries())
      yield { row, segment, newSegment: index === 0 };
}

function resultBase(
  opts: AcpContextReadOptions,
  model: string | null,
  channel: string | null,
  partial: boolean,
) {
  return {
    sessionKey: opts.piSessionId ?? null,
    logicalSessionKey: opts.piSessionId ?? null,
    partial,
    model,
    channel,
    contextWindow: shared.inferContextWindow(model, opts.contextWindow),
  };
}
function unavailableResult(
  opts: AcpContextReadOptions,
  statusReason: string,
  partial = false,
): AcpContextResult {
  return {
    status: "unavailable",
    statusReason,
    sourceKind: "acp-usage-fallback",
    ...resultBase(opts, opts.model ?? null, null, partial),
    summary: shared.emptySummary(),
    timing: shared.emptyTiming(),
    timeline: shared.emptyTimeline(),
    browser: null,
  };
}

function blankStep(): SC.SessionContextStep {
  return {
    ...Object.fromEntries(
      "turn timestamp model promptTokens inputTokens cacheReadTokens cacheWriteTokens outputTokens deltaTokens durationMs ttftMs decodeMs toolMs event toolName"
        .split(" ")
        .map((k) => [k, null]),
    ),
    categories: [],
    ...Object.fromEntries(["userSummary", "toolSummary", "replySummary"].map((k) => [k, ""])),
  } as unknown as SC.SessionContextStep;
}
function summarizeSteps(
  steps: SC.SessionContextStep[],
  counts: { compactionCount: number; modelSwitchCount: number; contextEditCount?: number },
): SC.SessionContextSummary {
  let [cumulativeInput, cumulativeCacheRead, cumulativeCacheWrite, cumulativeOutput] = [0, 0, 0, 0];
  let peakPromptTokens: number | null = null,
    totalTurns = 0;
  for (const step of steps) {
    cumulativeInput += step.inputTokens ?? 0;
    cumulativeCacheRead += step.cacheReadTokens ?? 0;
    cumulativeCacheWrite += step.cacheWriteTokens ?? 0;
    if (step.outputTokens !== null) cumulativeOutput += step.outputTokens;
    peakPromptTokens = Math.max(peakPromptTokens ?? 0, step.promptTokens ?? 0);
    totalTurns = Math.max(totalTurns, step.turn ?? 0);
  }
  const promptTotal = cumulativeInput + cumulativeCacheRead + cumulativeCacheWrite;
  return {
    ...shared.emptySummary(),
    totalSteps: steps.length,
    totalTurns,
    cumulativeInput,
    cumulativeCacheRead,
    cumulativeCacheWrite,
    cumulativeOutput,
    cumulativeTotal: promptTotal + cumulativeOutput,
    cacheHitRate: promptTotal > 0 ? cumulativeCacheRead / promptTotal : null,
    livePromptTokens: steps[steps.length - 1]?.promptTokens ?? null,
    peakPromptTokens,
    compactionCount: counts.compactionCount,
    contextEditCount: counts.contextEditCount ?? 0,
    modelSwitchCount: counts.modelSwitchCount,
  };
}

function fallbackResult(
  opts: AcpContextReadOptions,
  acpSessionId: string | null,
  piSessionId: string,
  partial: boolean,
): AcpContextResult {
  type Row = { session: unknown; fact: unknown };
  const snapshot = readOnlyUsageSnapshot(opts.baseDir, (db) => {
    const qBySession =
      "SELECT session, fact FROM observations WHERE source = 'acp' AND session = ? AND unit = 'inference' ORDER BY timestamp, rowid";
    const qImporter =
      "SELECT session, fact FROM observations WHERE source = 'acp' AND unit = 'inference' AND instr(fact, ?) > 0 ORDER BY timestamp, rowid";
    return [
      ...(acpSessionId ? [{ rows: db.prepare(qBySession).all(acpSessionId) as Row[] }] : []),
      { rows: db.prepare(qImporter).all(piSessionId) as Row[], importer: true },
      { rows: db.prepare(qBySession).all(piSessionId) as Row[] },
    ];
  });
  if (snapshot.status === "missing") return unavailableResult(opts, NO_RECORDS_REASON, partial);
  if (snapshot.status === "failed") return unavailableResult(opts, NO_RECORDS_REASON, true);
  let observations: UsageObservation[] = [];
  for (const { rows, importer } of snapshot.value) {
    observations = [];
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.fact)) as unknown;
      } catch {
        partial = true;
        continue;
      }
      if (!isRecord(parsed)) {
        if (!importer) partial = true;
        continue;
      }
      if (importer && (parsed.piSessionId !== piSessionId || String(row.session) === piSessionId))
        continue;
      if (
        [parsed.input, parsed.cacheRead, parsed.cacheWrite, parsed.output].every(
          isSafeNonNegativeInt,
        )
      )
        observations.push(parsed as unknown as UsageObservation);
      else partial = true;
    }
    if (observations.length > 0) break;
  }
  if (observations.length === 0) return unavailableResult(opts, NO_RECORDS_REASON, partial);
  if (
    opts.step !== undefined &&
    (!Number.isInteger(opts.step) || opts.step < 1 || opts.step > observations.length)
  )
    throw new RangeError("Step out of range");
  const steps: SC.SessionContextStep[] = [];
  let lastModel: string | null = null,
    lastChannel: string | null = null;
  for (const [index, obs] of observations.entries()) {
    const promptTokens = obs.input + obs.cacheRead + obs.cacheWrite;
    const model = nonEmpty(obs.model);
    const channel = nonEmpty(obs.channel);
    if (model) lastModel = model;
    if (channel) lastChannel = channel;
    steps.push({
      ...blankStep(),
      step: index + 1,
      entryId: typeof obs.id === "string" && obs.id.length > 0 ? obs.id : `acp:${index + 1}`,
      timestamp:
        typeof obs.timestamp === "number" && Number.isFinite(obs.timestamp) ? obs.timestamp : null,
      model,
      promptTokens,
      inputTokens: obs.input,
      cacheReadTokens: obs.cacheRead,
      cacheWriteTokens: obs.cacheWrite,
      outputTokens: obs.output,
      deltaTokens: index === 0 ? null : promptTokens - (steps[index - 1].promptTokens ?? 0),
      unestimatedTokens: promptTokens,
    });
  }
  return {
    status: "fallback",
    statusReason: "Native ACP transcript unavailable; showing measured usage ledger totals only.",
    sourceKind: "acp-usage-fallback",
    ...resultBase(opts, opts.model ?? lastModel, lastChannel ?? "antigravity-acp", partial),
    summary: summarizeSteps(steps, { compactionCount: 0, modelSwitchCount: 0 }),
    timing: shared.emptyTiming(),
    timeline: shared.sliceTimelineSteps(steps, opts.beforeStep, opts.limit),
    browser: null,
  };
}

function buildTranscriptResult(opts: AcpContextReadOptions, chain: Chain): AcpContextResult {
  const steps: SC.SessionContextStep[] = [],
    items: SC.SessionContextBrowserItem[] = [];
  let turn = 1,
    hasPlannerInTurn = false,
    currentUserSummary = "";
  let userAcc = 0,
    assistantAcc = 0,
    toolAcc = 0,
    hostOverhead = 0;
  let previousPrompt: number | null = null,
    previousModel: string | null = null;
  let compactPending = false,
    leadingCheckpointDuplicatesPi = false,
    compactionCount = chain.pi.compactions.length,
    modelSwitchCount = 0;
  let currentCalls: Rec[] = [];
  let acceptingTools = false,
    postPlannerToolCount = 0;
  let pendingTools: ToolBit[] = [];
  let timingToolMs = 0,
    timingToolRuns = 0,
    decodeMsSum = 0,
    decodeCalls = 0;
  let tpsOutput = 0,
    tpsModelMs = 0;
  let plannerItem: SC.SessionContextBrowserItem | null = null,
    plannerLabelPending = false;

  const contextStarts: number[] = [];
  const plannerIndices: number[] = [];
  const hostItems: { step: number; tokens: number }[] = [];
  let contextStart = 0;
  let segmentHasPlanner = false;
  let segmentHost = { step: 1, tokens: 0 };
  const unlinkedBoundaries = chain.pi.compactions
    .flatMap((c) => (!c.previousAcpSessionId && c.timestamp !== null ? [c.timestamp] : []))
    .sort((a, b) => a - b);
  let unlinkedIndex = 0;

  for (const { row, segment, newSegment } of segmentRows(chain.segments)) {
    if (newSegment) {
      if (hasPlannerInTurn) turn++;
      hasPlannerInTurn = segmentHasPlanner = false;
      userAcc = assistantAcc = toolAcc = hostOverhead = 0;
      acceptingTools = false;
      currentUserSummary = "";
      pendingTools = [];
      contextStart = items.length;
      compactPending ||= segment.compactBefore;
      leadingCheckpointDuplicatesPi = segment.compactBefore;
    }
    const itemId = `acp:${segment.id}:${row.step_index}`;
    const content = textOf(row.content);
    const timestamp =
      tsOf(row.created_at) ??
      (!SIMPLE_ROLES[row.type] && row.type !== "PLANNER_RESPONSE"
        ? tsOf(content.match(/^Created At:\s*(.+)$/m)?.[1])
        : null);
    const flagTruncated = Array.isArray(row.truncated_fields) && row.truncated_fields.length > 0;
    let category: SC.ContextCategoryId = "tool",
      step = steps.length + 1;
    let tag = "",
      label = "",
      previewText = "";
    let estimatedTokens = 0,
      ok = true;
    let itemDurationMs: number | null = null;
    if (SIMPLE_ROLES[row.type]) {
      const cleaned = content
        .replace(/<\/?USER_REQUEST>/gi, "")
        .replace(/Content of urn:\S+/gi, "")
        .trim();
      if (row.type === "USER_INPUT") {
        if (hasPlannerInTurn) turn++;
        hasPlannerInTurn = false;
        currentUserSummary = shared.summarizeOneLine(cleaned);
      }
      if (row.type === "CHECKPOINT") {
        userAcc = estTokens(content);
        assistantAcc = 0;
        toolAcc = 0;
        contextStart = items.length;
        compactPending = true;
        if (leadingCheckpointDuplicatesPi) leadingCheckpointDuplicatesPi = false;
        else compactionCount++;
      } else {
        userAcc += estTokens(content);
      }
      acceptingTools = false;
      previewText = row.type === "USER_INPUT" ? cleaned : content;
      category = "user";
      tag = row.type === "USER_INPUT" ? "user" : row.type === "CHECKPOINT" ? "compact" : "system";
      label = shared.summarizeOneLine(previewText) || ROW_TITLES[row.type] || "";
    } else if (row.type === "PLANNER_RESPONSE") {
      const inputTokens = row.input_tokens as number;
      const cacheReadTokens = isSafeNonNegativeInt(row.cache_read_tokens)
        ? row.cache_read_tokens
        : 0;
      const outputTokens = isSafeNonNegativeInt(row.output_tokens) ? row.output_tokens : null;
      const promptTokens = inputTokens + cacheReadTokens;
      const model = nonEmpty(row.model);
      let eventNote: string | undefined;
      while (timestamp !== null && unlinkedBoundaries[unlinkedIndex] <= timestamp) {
        compactPending = true;
        unlinkedIndex++;
      }
      const isCompact = compactPending;
      if (isCompact && previousPrompt !== null && previousPrompt > promptTokens)
        eventNote = `Compacted · reclaimed ${previousPrompt - promptTokens} tokens`;
      compactPending = leadingCheckpointDuplicatesPi = false;
      const isModelSwitch = model !== null && previousModel !== null && model !== previousModel;
      if (isModelSwitch) modelSwitchCount++;
      if (isModelSwitch && !isCompact)
        eventNote = `Model changed from ${previousModel} to ${model}`;
      if (!segmentHasPlanner) {
        hostOverhead = Math.max(0, promptTokens - userAcc);
        segmentHost = { step, tokens: hostOverhead };
        segmentHasPlanner = true;
      }
      contextStarts.push(contextStart);
      plannerIndices.push(items.length);
      hostItems.push(segmentHost);
      const capped = shared.capCategoriesToPrompt(
        [
          { id: "system", tokens: hostOverhead },
          { id: "user", tokens: userAcc },
          { id: "assistant", tokens: assistantAcc },
          { id: "tool", tokens: toolAcc },
        ],
        promptTokens,
      );
      const thinking = textOf(row.thinking);
      const calls = Array.isArray(row.tool_calls) ? (row.tool_calls as Rec[]) : [];
      const contentSummary = shared.summarizeOneLine(content);
      const thinkingSummary = shared.summarizeOneLine(thinking);
      const pendingToolMs = pendingTools.some((t) => t.durationMs !== null)
        ? pendingTools.reduce((sum, t) => sum + (t.durationMs ?? 0), 0)
        : null;
      const pendingFirstSummary = pendingTools[0]?.summary ?? "";
      steps.push({
        ...blankStep(),
        step: steps.length + 1,
        turn,
        entryId: itemId,
        timestamp,
        model,
        promptTokens,
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        outputTokens,
        deltaTokens:
          steps.length === 0 || previousPrompt === null ? null : promptTokens - previousPrompt,
        event: isCompact ? "compact" : isModelSwitch ? "model" : null,
        ...(eventNote ? { eventNote } : {}),
        categories: capped.categories,
        unestimatedTokens: capped.unestimatedTokens,
        userSummary: currentUserSummary,
        toolName: pendingTools[0]?.name ?? null,
        toolSummary: pendingTools
          .map((t) => t.summary)
          .filter((s) => s.length > 0)
          .join("; "),
        toolMs: pendingToolMs,
        durationMs: pendingToolMs,
        replySummary: contentSummary || thinkingSummary,
      });
      label = contentSummary || thinkingSummary || pendingFirstSummary || "Assistant reply";
      plannerLabelPending =
        !contentSummary && !thinkingSummary && !pendingFirstSummary && pendingTools.length === 0;
      pendingTools = [];
      if (model !== null) previousModel = model;
      previousPrompt = promptTokens;
      hasPlannerInTurn = true;
      assistantAcc += assistantEst(row);
      currentCalls = calls;
      acceptingTools = true;
      postPlannerToolCount = 0;
      previewText = content.trim().length > 0 ? content : thinking;
      category = "assistant";
      tag =
        thinking.trim().length > 0 && content.trim().length === 0 && calls.length > 0
          ? "thinking"
          : "reply";
    } else {
      const durationMs = toolDurationMs(content);
      step = acceptingTools ? steps[steps.length - 1].step : steps.length + 1;
      const call = acceptingTools ? currentCalls[postPlannerToolCount] : undefined;
      const info = toolInfo(call, row, content);
      if (durationMs !== null) {
        timingToolMs += durationMs;
        timingToolRuns++;
      }
      if (acceptingTools) {
        const stepObj = steps[steps.length - 1];
        if (postPlannerToolCount === 0) {
          const modelDur =
            stepObj.timestamp !== null && timestamp !== null ? timestamp - stepObj.timestamp : null;
          if (modelDur !== null && modelDur >= 0 && modelDur <= 900_000) {
            stepObj.decodeMs = modelDur;
            stepObj.durationMs = modelDur + (stepObj.toolMs ?? 0);
            decodeMsSum += modelDur;
            decodeCalls++;
            if (stepObj.outputTokens !== null && modelDur > 0) {
              tpsOutput += stepObj.outputTokens;
              tpsModelMs += modelDur;
            }
            if (plannerItem !== null) plannerItem.durationMs = modelDur;
          }
          if (plannerLabelPending && info.summary && plannerItem !== null)
            plannerItem.label = info.summary;
        }
        postPlannerToolCount++;
        if (info.summary)
          stepObj.toolSummary = stepObj.toolSummary
            ? `${stepObj.toolSummary}; ${info.summary}`
            : info.summary;
        if (stepObj.toolName === null) stepObj.toolName = info.name;
        if (durationMs !== null) {
          stepObj.toolMs = (stepObj.toolMs ?? 0) + durationMs;
          stepObj.durationMs = (stepObj.decodeMs ?? 0) + stepObj.toolMs;
        }
      } else pendingTools.push({ name: info.name, summary: info.summary, durationMs });
      toolAcc += estTokens(content);
      const stripped = stripTimingPrefix(content);
      previewText = stripped.trim().length > 0 ? stripped : textOf(row.error);
      tag = shared.shortToolTag(info.name);
      label = info.summary || info.name;
      ok =
        row.status !== "ERROR" &&
        !row.error &&
        (row.exit_code === undefined || row.exit_code === 0);
      itemDurationMs = durationMs;
    }
    estimatedTokens = category === "assistant" ? assistantEst(row) : estTokens(content);
    const preview = shared.buildPreview(previewText);
    const kind = shared.detectPreviewKind(previewText);
    const item: SC.SessionContextBrowserItem = {
      id: itemId,
      category,
      step,
      tag,
      label,
      timestamp,
      estimatedTokens,
      ok,
      durationMs: itemDurationMs,
      lineCount: shared.countLines(previewText),
      preview: preview.preview,
      previewKind: kind.previewKind,
      ...(kind.language ? { language: kind.language } : {}),
      hasMoreBody: preview.hasMoreBody || flagTruncated,
    };
    items.push(item);
    if (row.type === "PLANNER_RESPONSE") plannerItem = item;
  }

  const timing: SC.SessionContextTiming =
    decodeCalls > 0 || timingToolRuns > 0
      ? {
          ...shared.emptyTiming(),
          available: true,
          mode: "2-part",
          totalActiveMs: decodeMsSum + timingToolMs,
          ttftMs: null,
          ttftCalls: 0,
          decodeMs: decodeCalls > 0 ? decodeMsSum : null,
          decodeCalls,
          toolMs: timingToolMs,
          toolRuns: timingToolRuns,
          tps: tpsModelMs > 0 ? tpsOutput / (tpsModelMs / 1000) : null,
          tpsBasis: tpsModelMs > 0 ? "output / model" : null,
        }
      : shared.emptyTiming();

  const buildBrowser = (): SC.SessionContextBrowser | null => {
    if (opts.beforeStep !== undefined && opts.step === undefined && !opts.browserOnly) return null;
    const targetStep = opts.step ?? steps.length;
    if (targetStep < 1 || targetStep > steps.length) throw new RangeError("Step out of range");
    const target = steps[targetStep - 1];
    const plannerIndex = plannerIndices[targetStep - 1];
    const startIndex = contextStarts[targetStep - 1];
    const included = items.slice(startIndex, plannerIndex + 1);
    for (let i = plannerIndex + 1; i < items.length && items[i].step <= targetStep; i++) {
      if (items[i].category === "tool" && items[i].step === targetStep) included.push(items[i]);
    }
    const host = hostItems[targetStep - 1];
    const hostKind = shared.detectPreviewKind(HOST_PREVIEW);
    const hostItem: SC.SessionContextBrowserItem = {
      id: "acp:host",
      category: "system",
      step: host.step,
      tag: "host",
      label: HOST_TITLE,
      timestamp: null,
      estimatedTokens: host.tokens,
      ok: true,
      durationMs: null,
      lineCount: shared.countLines(HOST_PREVIEW),
      preview: shared.buildPreview(HOST_PREVIEW).preview,
      previewKind: hostKind.previewKind,
      ...(hostKind.language ? { language: hostKind.language } : {}),
      hasMoreBody: shared.buildPreview(HOST_PREVIEW).hasMoreBody,
    };
    const categories = (["system", "user", "assistant", "tool"] as const).map((id) => {
      const groupItems = id === "system" ? [hostItem] : included.filter((i) => i.category === id);
      return {
        id,
        name: shared.ACP_CATEGORY_NAMES[id],
        estimatedTokens: groupItems.reduce((sum, i) => sum + i.estimatedTokens, 0),
        recorded: id !== "system",
        items: groupItems,
      };
    });
    const estimatedTotalTokens = categories.reduce((sum, c) => sum + c.estimatedTokens, 0);
    return {
      step: targetStep,
      isLive: targetStep === steps.length,
      measuredPromptTokens: target.promptTokens,
      estimatedTotalTokens,
      unestimatedTokens: Math.max(0, (target.promptTokens ?? 0) - estimatedTotalTokens),
      categories,
    };
  };

  return {
    status: "ok",
    sourceKind: "acp-transcript",
    ...resultBase(opts, opts.model ?? previousModel, "antigravity-acp", chain.partial),
    sessionKey: chain.sessionKey,
    summary: summarizeSteps(steps, {
      compactionCount,
      modelSwitchCount,
      contextEditCount: chain.pi.contextEditCount,
    }),
    timing,
    timeline: opts.browserOnly
      ? { ...shared.emptyTimeline(), totalSteps: steps.length }
      : shared.sliceTimelineSteps(steps, opts.beforeStep, opts.limit),
    browser: buildBrowser(),
  };
}

export function readAcpContext(opts: AcpContextReadOptions): AcpContextResult {
  if (!opts.piSessionId)
    return unavailableResult(opts, "ACP session has not been initialized yet.");
  const budget = opts.byteBudget ?? shared.createByteBudget(opts.maxSessionBytes);
  const resolved = resolveChain(opts, opts.piSessionId, budget);
  let chain: Chain = { ...resolved, segments: [] };
  if (resolved.ids.length) {
    try {
      chain =
        withVerifiedAcpRoot(opts.baseDir, (pinned) => scanChain(pinned, resolved, budget)) ?? chain;
    } catch {
      chain.partial = true;
    }
  }
  const { compactions, contextEditCount } = chain.pi;
  let result: AcpContextResult;
  if (hasPlanner(chain)) result = buildTranscriptResult(opts, chain);
  else {
    // Ledger native IDs take precedence over Pi-keyed monitor records.
    result = fallbackResult(opts, resolved.ids.at(-1) ?? null, opts.piSessionId, chain.partial);
    result.summary.compactionCount = compactions.length;
    result.summary.contextEditCount = contextEditCount;
  }
  result.sessionKey = chain.sessionKey;
  if (compactions.length) {
    let records: ReturnType<typeof readLifecycle> = [];
    if (compactions.some((c) => !isSafeNonNegativeInt(c.details?.durationMs))) {
      try {
        records = readLifecycle(opts.baseDir, opts.workspaceId);
      } catch {}
    }
    result.timing = shared.addCompactionTiming(
      result.timing,
      compactions,
      records,
      opts.piSessionId,
    );
  }
  return result;
}

const hasPlanner = (chain: Chain): boolean =>
  chain.segments.some(({ rows }) => rows.some((row) => row.type === "PLANNER_RESPONSE"));

export function readAcpContextItem(
  opts: Pick<
    AcpContextReadOptions,
    | "baseDir"
    | "piSessionId"
    | "sessionFile"
    | "acpSessionIds"
    | "step"
    | "maxSessionBytes"
    | "byteBudget"
  > & { itemId: string },
): SC.SessionContextItemBody | null {
  if (!opts.piSessionId || !opts.itemId) return null;
  const budget = opts.byteBudget ?? shared.createByteBudget(opts.maxSessionBytes);
  const isHost = opts.itemId === "acp:host";
  const parts = /^acp:(?:([\da-f-]+):)?(\d+)$/i.exec(opts.itemId);
  const targetStepIndex = parts ? Number(parts[2]) : NaN;
  if (!isHost && !Number.isSafeInteger(targetStepIndex)) return null;
  const resolved = resolveChain(opts, opts.piSessionId, budget);
  const segmentId = parts?.[1] ?? resolved.sessionKey;
  if (!resolved.ids.length || (!isHost && !resolved.ids.includes(segmentId))) return null;
  try {
    return withVerifiedAcpRoot(opts.baseDir, (pinned) => {
      const chain = scanChain(pinned, resolved, budget);
      if (!hasPlanner(chain)) return null;
      const lookupId = isHost ? opts.itemId : `acp:${segmentId}:${targetStepIndex}`;
      const matched = buildTranscriptResult(
        { ...opts, workspaceId: "", model: null, contextWindow: null, limit: 1, browserOnly: true },
        chain,
      )
        .browser?.categories.flatMap((c) => c.items)
        .find((item) => item.id === lookupId);
      if (!matched) return null;
      if (isHost) {
        let n = 0;
        let firstPlanner: TranscriptRow | undefined;
        for (const { row } of segmentRows(chain.segments)) {
          if (row.type === "PLANNER_RESPONSE" && ++n === matched.step) {
            firstPlanner = row;
            break;
          }
        }
        const firstPromptTokens = firstPlanner
          ? (firstPlanner.input_tokens as number) +
            (isSafeNonNegativeInt(firstPlanner.cache_read_tokens)
              ? firstPlanner.cache_read_tokens
              : 0)
          : null;
        const bodyText = `Provider host prompt and tool schemas are not recorded as individual ACP transcript rows.\nEstimated host overhead: ${matched.estimatedTokens} tokens. Anchored from the Step 1 measured prompt${firstPromptTokens !== null ? ` (${firstPromptTokens} tokens)` : ""} minus the recorded pre-step user estimate.`;
        const capped = shared.capRawBody(bodyText);
        const kind = shared.detectPreviewKind(bodyText);
        return {
          itemId: opts.itemId,
          title: HOST_TITLE,
          step: matched.step,
          category: "system",
          estimatedTokens: matched.estimatedTokens,
          lineCount: shared.countLines(capped.content),
          truncated: capped.truncated,
          source: "acp-transcript",
          sessionKey: chain.sessionKey,
          previewKind: kind.previewKind,
          ...(kind.language ? { language: kind.language } : {}),
          content: capped.content,
        };
      }
      const segment = chain.segments.find((s) => s.id === segmentId);
      if (!segment) return null;
      const compactRow = segment.rows.find((r) => r.step_index === targetStepIndex) ?? null;
      const fullScanned = scanTranscript(
        pinned,
        layout.acpFullTranscriptRelativeParts(segment.id),
        budget,
        new Map(segment.rows.map((r) => [r.step_index, r.type] as [number, string])),
      );
      const fullRow = fullScanned.rows.find((r) => r.step_index === targetStepIndex) ?? null;
      const useFull = compactRow !== null && fullRow !== null && fullRow.type === compactRow.type;
      const row = useFull ? fullRow : compactRow;
      if (!row) return null;
      const capped = shared.capRawBody(formatRowBody(row));
      const kind = shared.detectPreviewKind(formatRowBody(row));
      return {
        itemId: opts.itemId,
        title: ROW_TITLES[row.type] ?? row.type,
        step: matched.step,
        category:
          row.type === "PLANNER_RESPONSE" ? "assistant" : SIMPLE_ROLES[row.type] ? "user" : "tool",
        estimatedTokens: row.type === "PLANNER_RESPONSE" ? assistantEst(row) : estOf(row.content),
        lineCount: shared.countLines(capped.content),
        truncated:
          capped.truncated ||
          (Array.isArray(row.truncated_fields) && row.truncated_fields.length > 0),
        source: useFull ? "acp-transcript-full" : "acp-transcript",
        sessionKey: chain.sessionKey,
        previewKind: kind.previewKind,
        ...(kind.language ? { language: kind.language } : {}),
        content: capped.content,
      };
    });
  } catch (error) {
    if (error instanceof RangeError && error.message === "Step out of range") throw error;
    return null;
  }
}
