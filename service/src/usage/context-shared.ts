import fs from "node:fs";
import type * as SC from "../../../shared/session-context";
import { MODEL_OPTIONS } from "../config/presets";
import { ACP } from "../acp-provider/constants";
import type { LifecycleRecord } from "../session/lifecycle";
import { readRegularFromPinnedDir, readRegularUnderRoot, type PinnedDir } from "../storage/regular";
export { assertNoSymlinkPath } from "../storage/regular";
export function isAcpAssistantMessage(msg: Record<string, unknown>): boolean {
  return (
    msg.role === "assistant" &&
    ([msg.provider, msg.api].includes(ACP) ||
      (typeof msg.model === "string" && msg.model.startsWith(`${ACP}/`)))
  );
}
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_SESSION_BYTES = 128 * 1024 * 1024;
export const MAX_RAW_BODY_BYTES = 512 * 1024;
export const MAX_PREVIEW_CHARS = 1200;
export const MAX_PREVIEW_LINES = 20;
export const IMAGE_TOKEN_ESTIMATE = 1200;
const SUMMARY_ZEROS =
  "totalSteps totalTurns cumulativeInput cumulativeCacheRead cumulativeCacheWrite cumulativeOutput cumulativeTotal compactionCount contextEditCount modelSwitchCount".split(
    " ",
  );
export function emptySummary(): SC.SessionContextSummary {
  return {
    ...Object.fromEntries(SUMMARY_ZEROS.map((key) => [key, 0])),
    ...Object.fromEntries(SUMMARY_NULLS.map((key) => [key, null])),
    hasRecordedSystem: false,
  } as SC.SessionContextSummary;
}
const SUMMARY_NULLS = "cacheHitRate livePromptTokens peakPromptTokens".split(" ");
const TIMING_ZEROS = "totalActiveMs ttftCalls decodeCalls toolMs toolRuns compactionRuns".split(
  " ",
);
export function emptyTiming(): SC.SessionContextTiming {
  return {
    ...Object.fromEntries(TIMING_ZEROS.map((key) => [key, 0])),
    ...Object.fromEntries(TIMING_NULLS.map((key) => [key, null])),
    available: false,
    mode: "none",
  } as SC.SessionContextTiming;
}
const TIMING_NULLS = "ttftMs decodeMs compactionMs tps tpsBasis".split(" ");

const measuredMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function addCompactionTiming(
  timing: SC.SessionContextTiming,
  entries: readonly { id: string; details?: unknown }[],
  records: readonly LifecycleRecord[],
  sessionId: string,
): SC.SessionContextTiming {
  const byEntry = new Map<string, number | null>();
  for (const record of records) {
    const id = record.piCompactionEntryId;
    if (
      record.source !== "pi" ||
      record.sessionId !== sessionId ||
      record.kind !== "compaction" ||
      record.marker !== "compaction" ||
      !id ||
      !measuredMs(record.durationMs)
    )
      continue;
    byEntry.set(id, byEntry.has(id) ? null : record.durationMs);
  }
  let compactionMs = 0;
  let compactionRuns = 0;
  for (const entry of entries) {
    const value = (entry.details as { durationMs?: unknown } | null)?.durationMs;
    const duration = measuredMs(value) ? value : byEntry.get(entry.id);
    if (duration == null) continue;
    compactionMs += duration;
    compactionRuns++;
  }
  if (compactionRuns === 0) return timing;
  return {
    ...timing,
    available: true,
    mode: timing.mode === "none" ? "2-part" : timing.mode,
    totalActiveMs: timing.totalActiveMs + compactionMs,
    compactionMs,
    compactionRuns,
  };
}
export type ByteBudget = { remaining: number; consumed: number; exceeded: boolean };
export function createByteBudget(maxBytes = MAX_SESSION_BYTES): ByteBudget {
  return { remaining: Math.max(0, maxBytes), consumed: 0, exceeded: false };
}
type ScanFlag = "oversized" | "budgetExceeded" | "incomplete" | "partial";
export type ScanLinesResult = Record<ScanFlag, boolean>;
export type ScanLinesOptions = { budget?: ByteBudget; stopOnOversizedLine?: boolean } & {
  maxTotalBytes?: number;
};
type LineHandler = (line: string) => boolean | void;
type SLO = ScanLinesOptions;
type ScanCtx = { cb: LineHandler; opts?: ScanLinesOptions };
function scanFd(fd: number, size: number, { cb, opts }: ScanCtx): ScanLinesResult {
  const budget = opts?.budget ?? createByteBudget(opts?.maxTotalBytes ?? MAX_SESSION_BYTES);
  const done = (
    oversized: boolean,
    budgetExceeded: boolean,
    incomplete: boolean,
    partial: boolean,
  ): ScanLinesResult => ({ oversized, budgetExceeded, incomplete, partial });
  if (budget.exceeded) return done(false, true, false, true);
  const buf = Buffer.allocUnsafe(Math.max(0, Math.min(65536, size, budget.remaining)));
  let chunks: Buffer[] = [];
  let len = 0;
  let { over, part } = { over: false, part: false };
  for (let off = 0, n = 0; off < size; off += n) {
    if (budget.remaining <= 0) {
      Object.assign(budget, { remaining: 0, exceeded: true });
      return done(over, true, false, true);
    }
    n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - off, budget.remaining), off);
    if (!n) return done(over, false, true, true);
    Object.assign(budget, { remaining: budget.remaining - n, consumed: budget.consumed + n });
    for (let pos = 0, lf = 0; pos < n; pos = lf + 1, chunks = [], len = 0) {
      lf = buf.subarray(0, n).indexOf(10, pos);
      len += (lf === -1 ? n : lf) - pos;
      if (len > MAX_LINE_BYTES) over = true;
      if (len > MAX_LINE_BYTES && (opts?.stopOnOversizedLine ?? true))
        return done(true, false, false, false);
      if (len > MAX_LINE_BYTES) chunks = [];
      else chunks.push(Buffer.from(buf.subarray(pos, lf === -1 ? n : lf)));
      if (lf === -1) break;
      const t =
        len > MAX_LINE_BYTES ? "" : Buffer.concat(chunks, len).toString("utf8").replace(/\r$/, "");
      if (len > MAX_LINE_BYTES) part = true;
      else if (t.trim().length > 0 && cb(t) === false) return done(over, false, false, part);
    }
  }
  over ||= len > MAX_LINE_BYTES;
  part ||=
    len > MAX_LINE_BYTES ||
    (len > 0 && Buffer.concat(chunks, len).toString("utf8").trim().length > 0);
  return done(over, false, false, part);
}
export function scanCompleteLines(file: string, root: string, cb: LineHandler, opts?: SLO) {
  return readRegularUnderRoot(root, file, (fd, size) => scanFd(fd, size, { cb, opts }));
}
export function scanCompleteLinesFromPinnedDir(
  pinned: PinnedDir,
  rel: readonly string[],
  cb: LineHandler,
  opts?: SLO,
) {
  return readRegularFromPinnedDir(pinned, rel, (fd, size) => scanFd(fd, size, { cb, opts }));
}
export function readPrefixWithBudget(
  file: string,
  rootDir: string,
  maxBytes: number,
  budget: ByteBudget,
): { bytes: Buffer; incomplete: boolean } {
  if (budget.exceeded || budget.remaining <= 0) {
    Object.assign(budget, { remaining: 0, exceeded: true });
    return { bytes: Buffer.alloc(0), incomplete: true };
  }
  return readRegularUnderRoot(rootDir, file, (fd, size) => {
    const cap = Math.min(size, maxBytes, budget.remaining);
    if (cap < Math.min(size, maxBytes)) budget.exceeded = true;
    if (cap <= 0) return { bytes: Buffer.alloc(0), incomplete: cap < Math.min(size, maxBytes) };
    const bytes = Buffer.alloc(cap);
    for (let n = 0; n < cap;) {
      const count = fs.readSync(fd, bytes, n, Math.min(cap - n, budget.remaining), n);
      if (!count) return { bytes: bytes.subarray(0, n), incomplete: true };
      Object.assign(budget, {
        remaining: budget.remaining - count,
        consumed: budget.consumed + count,
      });
      n += count;
    }
    return { bytes, incomplete: cap < Math.min(size, maxBytes) };
  });
}
export function capCategoriesToPrompt(
  raw: readonly SC.SessionContextCategorySlice[],
  prompt: number | null,
): { categories: SC.SessionContextCategorySlice[]; unestimatedTokens: number } {
  const nz = raw.filter((s) => s.tokens > 0);
  if (prompt === null || prompt <= 0) return { categories: [], unestimatedTokens: 0 };
  const est = nz.reduce((sum, s) => sum + s.tokens, 0);
  if (est <= 0) return { categories: [], unestimatedTokens: prompt };
  const cats = nz.map((s) => ({
    id: s.id,
    tokens: est > prompt ? Math.floor((s.tokens / est) * prompt) : Math.round(s.tokens),
  }));
  const remainder = prompt - cats.reduce((sum, s) => sum + s.tokens, 0);
  if (est > prompt && remainder > 0 && cats.length > 0) {
    const largest = cats.reduce((best, s, i) => (s.tokens > cats[best].tokens ? i : best), 0);
    cats[largest].tokens += remainder;
  }
  return {
    categories: est > prompt ? cats.filter((s) => s.tokens > 0) : cats,
    unestimatedTokens: est > prompt ? 0 : prompt - est,
  };
}
export function inferContextWindow(model: string | null, liveWindow: number | null): number | null {
  if (liveWindow && Number.isSafeInteger(liveWindow) && liveWindow > 0) return liveWindow;
  if (!model) return null;
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const preset = MODEL_OPTIONS.find((o) => o.id === model || o.id === bare);
  if (preset?.contextWindow) return preset.contextWindow;
  const lower = bare.toLowerCase();
  if (/\[1m\]$/.test(lower) || lower.startsWith("gemini-")) return 1_000_000;
  if (lower.startsWith("gpt-5") || lower.startsWith("gpt-6")) return 400_000;
  if (lower.includes("codex")) return 400_000;
  if (lower.startsWith("claude-")) return 200_000;
  return lower.startsWith("kimi-") ? 256_000 : null;
}
export function summarizeOneLine(text: string, maxChars = 140): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}
export function countLines(text: string): number {
  return text ? text.split("\n").length : 0;
}
export function buildPreview(text: string): { preview: string; hasMoreBody: boolean } {
  const lines = text.split("\n");
  const joined = lines.slice(0, MAX_PREVIEW_LINES).join("\n");
  let out = joined;
  if (out.length > MAX_PREVIEW_CHARS) out = `${out.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
  return { preview: out, hasMoreBody: lines.length > MAX_PREVIEW_LINES || out !== joined };
}
const TRUNCATION_NOTICE = "\n\n[Truncated at 512 KiB for browser safety]";
export function capRawBody(text: string): { content: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_RAW_BODY_BYTES)
    return { content: text, truncated: false };
  const budget = MAX_RAW_BODY_BYTES - Buffer.byteLength(TRUNCATION_NOTICE, "utf8");
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const cb = Buffer.byteLength(ch, "utf8");
    if (bytes + cb > budget) break;
    bytes += cb;
    end += ch.length;
  }
  return { content: `${text.slice(0, end)}${TRUNCATION_NOTICE}`, truncated: true };
}
function pairMap(spec: string): Map<string, string> {
  return new Map(spec.split(" ").map((p) => p.split(":") as [string, string]));
}
const LANG_BY_EXT = pairMap(
  "ts:ts tsx:tsx js:js jsx:jsx mjs:js cjs:js css:css html:html json:json jsonl:json md:markdown py:python sh:bash sql:sql toml:toml yaml:yaml yml:yaml",
);
export function detectPreviewKind(
  text: string,
  hint?: string,
): { previewKind: SC.ContextPreviewKind; language?: string } {
  if (/^diff --git /m.test(text)) return { previewKind: "diff", language: "diff" };
  if (/^--- /m.test(text) && /^\+\+\+ /m.test(text) && /^@@ /m.test(text))
    return { previewKind: "diff", language: "diff" };
  const ext = hint?.match(/\.([a-zA-Z0-9]+)(?:\b|$)/)?.[1]?.toLowerCase();
  const language = ext ? LANG_BY_EXT.get(ext) : undefined;
  if (language) return { previewKind: "code", language };
  const t = text.trimStart();
  return (t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))
    ? { previewKind: "code", language: "json" }
    : { previewKind: "text" };
}
const SHORT_TOOL_TAGS = pairMap(
  "bash:bash run_command:bash read:read read_file:read view_file:read edit:edit edit_file:edit write:write write_file:write code_action:edit search_web:web grep:grep find:find ls:ls read_board:board write_objective:board write_item:board search_history:search project_status:status manage_session:session start_session:spawn subagent:spawn panel_tool:panel context_edit:prune",
);
export function shortToolTag(name: string): string {
  const cleaned = name.replace(/^mcp_pi-bridge_/, "").replace(/^pi_/, "");
  return SHORT_TOOL_TAGS.get(cleaned.toLowerCase()) ?? cleaned.replace(/_file$/, "").slice(0, 14);
}
export function sliceTimelineSteps<T extends { step: number }>(
  all: readonly T[],
  beforeStep: number | undefined,
  limit: number,
): Omit<SC.SessionContextTimeline, "steps"> & { steps: T[] } {
  const eligible = beforeStep !== undefined ? all.filter((s) => s.step < beforeStep) : all;
  const steps = eligible.slice(Math.max(0, eligible.length - limit));
  const loadedRange = steps.length
    ? { firstStep: steps[0].step, lastStep: steps[steps.length - 1].step }
    : null;
  return {
    steps,
    totalSteps: all.length,
    loadedRange,
    hasOlder: steps.length < eligible.length,
    olderCount: eligible.length - steps.length,
    nextBeforeStep: steps.length < eligible.length && loadedRange ? loadedRange.firstStep : null,
  };
}
export function emptyTimeline(): SC.SessionContextTimeline {
  return sliceTimelineSteps([], undefined, 0);
}
export const PI_CATEGORY_NAMES: Record<SC.ContextCategoryId, string> = {
  system: "System & Rules",
  schema: "Tool Schemas",
  user: "User & Injected",
  assistant: "Assistant",
  tool: "Tool Results",
};
export const ACP_CATEGORY_NAMES: Record<SC.ContextCategoryId, string> = {
  ...PI_CATEGORY_NAMES,
  system: "Provider Host & Schemas",
  user: "User & Checkpoints",
  assistant: "Assistant & Thinking",
};
