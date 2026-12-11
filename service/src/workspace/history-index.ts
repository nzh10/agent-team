import { openPrivateDatabase } from "../storage/layout";
import * as fs from "fs";
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";
import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import type { StreamEvent } from "../session/types";
import type { Message } from "./types";

// The search index over the history (history-db.ts): every message cut into
// entries — what was said, thinking, each tool call, each tool's output,
// errors, subagents and their work — with a trigram index over their text,
// so any substring (a path, an identifier, Chinese) is found. Built in a
// worker thread (history-worker.ts); derived, so a new INDEX_VERSION or a
// deleted or damaged file just rebuilds it.
const INDEX_VERSION = 6;

export type EntryKind = "said" | "thinking" | "tool_call" | "tool_output" | "error" | "subagent";
export const ENTRY_KINDS: readonly EntryKind[] = [
  "said",
  "thinking",
  "tool_call",
  "tool_output",
  "error",
  "subagent",
];

export interface Entry {
  kind: EntryKind;
  // Who said it (said): user, agent, or subagent.
  role: string | null;
  tool: string | null;
  // 0 in the conversation itself, 1 and more inside subagents.
  depth: number;
  // The child whose events produced this entry, including a subagent's own entry.
  subagentTaskId: string | null;
  text: string;
  // A tool's output: where its call is among the message's entries.
  call?: number;
  // A tool call: from call to result; a subagent or background task: its
  // run. Only on records made since it was measured.
  durationMs?: number;
}

export function hasRunningSubagent(events?: StreamEvent[]): boolean {
  if (!events?.length) return false;
  for (const e of events) {
    if (e.kind !== "subagent_start" || !e.subagent) continue;
    if (isOutstandingSubagentStatus(e.subagent.status)) return true;
    if (hasRunningSubagent(e.subagent.events)) return true;
  }
  return false;
}

export function entriesOf(m: Message): Entry[] {
  const out: Entry[] = [];
  if (m.kind !== "system" && m.content.trim()) {
    out.push({
      kind: "said",
      role: m.kind,
      tool: null,
      depth: 0,
      subagentTaskId: null,
      text: m.content,
    });
  }
  walk(m.events ?? [], 0, out);
  return out;
}

function toolOf(e: StreamEvent): string | null {
  return e.toolName ?? /^\*\*([^*]+)\*\*/.exec(e.content)?.[1] ?? null;
}

// A call as its input, the command or the path first: the rendered form
// without its **Tool** heading, code fences and inline code marks (the tool
// is a column of its own). Its input is in the rendered form already.
function callText(content: string): string {
  const lines = content
    .replace(/^\*\*[^*\n]+\*\*[ \t]?/, "")
    .split("\n")
    .filter((l) => !/^\s*```[\w-]*\s*$/.test(l));
  while (lines.length && !lines[0].trim()) lines.shift();
  if (lines.length) lines[0] = lines[0].replace(/`([^`]*)`/g, "$1");
  return lines.join("\n");
}

// Terminal colours and cursor moves in command output.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function walk(
  events: StreamEvent[],
  depth: number,
  out: Entry[],
  subagentTaskId: string | null = null,
): void {
  const tools = new Map<string, { tool: string | null; call: number }>();
  // Where the entry went, -1 for none.
  const add = (
    kind: EntryKind,
    text: string | undefined,
    tool: string | null = null,
    call = -1,
    durationMs?: number,
    role: string | null = null,
    ownerTaskId = subagentTaskId,
  ) => {
    if (!text?.trim()) return -1;
    out.push({
      kind,
      role,
      tool,
      depth,
      subagentTaskId: ownerTaskId,
      text,
      ...(call >= 0 && { call }),
      ...(durationMs != null && { durationMs }),
    });
    return out.length - 1;
  };
  for (const e of events) {
    switch (e.kind) {
      case "text":
        // In the conversation itself this is the message's own text.
        if (depth > 0) add("said", e.content, null, -1, undefined, "subagent");
        break;
      case "thinking":
      case "error":
        add(e.kind, e.content);
        break;
      case "tool_use": {
        const tool = toolOf(e);
        const call = add("tool_call", callText(e.content) || tool || "", tool, -1, e.durationMs);
        if (e.toolUseId) tools.set(e.toolUseId, { tool, call });
        add("tool_output", e.toolResult?.replace(ANSI, ""), tool, call);
        break;
      }
      case "tool_result": {
        // Only kept on its own when its call was not found.
        const of = e.toolUseId ? tools.get(e.toolUseId) : undefined;
        add("tool_output", e.content.replace(ANSI, ""), of?.tool ?? null, of?.call ?? -1);
        break;
      }
      case "subagent_start": {
        const sa = e.subagent;
        if (!sa) break;
        const childTaskId = sa.taskId ?? subagentTaskId;
        add(
          "subagent",
          [sa.description, sa.prompt, sa.summary].filter(Boolean).join("\n\n"),
          sa.agentType ?? null,
          -1,
          sa.durationMs,
          null,
          childTaskId,
        );
        const trace = sa.events ?? [];
        walk(trace, depth + 1, out, childTaskId);
        // New Pi traces store the final answer only as a summary. Older traces
        // (and some other backends) already index the same answer as a text step.
        const summary = sa.summary;
        if (
          summary?.trim() &&
          !trace.some((step) => step.kind === "text" && step.content === summary)
        )
          out.push({
            kind: "said",
            role: "subagent",
            tool: null,
            depth: depth + 1,
            subagentTaskId: childTaskId,
            text: summary,
          });
        break;
      }
    }
  }
}

export interface SearchQuery {
  // Every one must be in the entry: substrings (spaces allowed), any case
  // unless caseSensitive.
  terms: string[];
  // Optional DNF clauses (OR of AND term groups); when present and non-empty,
  // overrides `terms`.
  clauses?: string[][];
  // A JavaScript regular expression the entry must match (^ and $ at lines).
  regex?: string;
  caseSensitive?: boolean;
  kinds?: EntryKind[];
  // A tool's name, or the end of one after "__" (an MCP tool's).
  tool?: string;
  // Only outputs whose call holds this text (the command, the path).
  call?: string;
  sessions?: string[];
  message?: string;
  since?: number;
  until?: number;
  depth?: "main" | "subagents";
  subagentTaskId?: string;
  limit: number;
  offset?: number;
  // Matching lines shown per hit, and lines of context around each.
  lines?: number;
  context?: number;
  // False skips fallback elsewhere/tools count queries when hits is empty.
  hints?: boolean;
  // Internal: human sidebar relevance ranking (never exposed to model tools).
  rank?: "relevance";
}

export interface EntryInfo {
  entry: number;
  session: string;
  message: string;
  ts: number;
  kind: EntryKind;
  role: string | null;
  tool: string | null;
  depth: number;
  subagentTaskId: string | null;
  lineCount: number;
}

export interface Hit extends EntryInfo {
  // `match` false: a line of context, or of an entry listed without words.
  lines: Array<{ n: number; text: string; match: boolean }>;
  // Matching lines not shown (lines, for an entry listed without words).
  moreLines: number;
  // For a tool's output: the call it answered.
  call?: { entry: number; head: string };
  // Relevance tier when ranked (0 = best); omitted for strict chronological search.
  tier?: number;
  // Offset of the winning match within lines[0].text when ranked; internal to sidebarHits.
  snippetAt?: number;
}

export interface SearchResult {
  hits: Hit[];
  more: boolean;
  // Messages not indexed yet, while the index catches up.
  pending: number;
  // Nothing found in the kinds asked for: how many entries of the other
  // kinds would match.
  elsewhere?: Partial<Record<EntryKind, number>>;
  // True when elsewhere cross-kind scanning was skipped because no 3+ char FTS prefilter existed.
  elsewhereSkipped?: boolean;
  // Nothing found for a tool: the tools used where it looked.
  tools?: string[];
}

export interface EntryText extends EntryInfo {
  from: number;
  lines: string[];
}

export interface SessionRow {
  id: string;
  name: string;
  cwd: string;
  project: string | null;
  role: string | null;
  created_at: number;
  last_active: number;
  archived_at: number | null;
}

export type SqlValue = string | number | null;

export interface SqlResult {
  columns: string[];
  // Blobs as "<n bytes>", big integers as numbers: plain JSON.
  rows: Array<Record<string, SqlValue>>;
  truncated: boolean;
}

interface Row {
  id: number;
  session: string;
  message: string;
  ts: number;
  kind: EntryKind;
  role: string | null;
  tool: string | null;
  depth: number;
  subagent_task_id: string | null;
  lines: number;
  call: number | null;
  text?: string;
}

const LINE_WIDTH = 300;

// A pattern compiled once per query, not once per row.
function regexpFunctions(db: DatabaseSync): void {
  const cache = new Map<string, RegExp>();
  const compile = (pattern: string, flags: string) => {
    const key = `${flags}/${pattern}`;
    let re = cache.get(key);
    if (!re) cache.set(key, (re = new RegExp(pattern, flags)));
    return re;
  };
  const str = (v: SQLOutputValue) =>
    v instanceof Uint8Array ? Buffer.from(v).toString() : String(v);
  const test = (flags: string) => (pattern: SQLOutputValue, text: SQLOutputValue) =>
    text != null && compile(str(pattern), flags).test(str(text)) ? 1 : 0;
  db.function("regexp", { deterministic: true }, test("m"));
  db.function("iregexp", { deterministic: true }, test("im"));
  // SQLite's lower() folds ASCII only, unless built with ICU: Node's own
  // builds are not (25.9: lower('Ü') is 'Ü').
  db.function("fold", { deterministic: true }, (v: SQLOutputValue) =>
    v == null ? null : str(v).toLowerCase(),
  );
}

function info(r: Row): EntryInfo {
  return {
    entry: r.id,
    session: r.session,
    message: r.message,
    ts: r.ts,
    kind: r.kind,
    role: r.role,
    tool: r.tool,
    depth: r.depth,
    subagentTaskId: r.subagent_task_id,
    lineCount: r.lines,
  };
}

function clipWithOffset(line: string, at: number): { text: string; at: number } {
  if (line.length <= LINE_WIDTH) return { text: line, at };
  const start = Math.max(0, Math.min(at - 80, line.length - LINE_WIDTH));
  const prefix = start > 0 ? "…" : "";
  const suffix = start + LINE_WIDTH < line.length ? "…" : "";
  return {
    text: `${prefix}${line.slice(start, start + LINE_WIDTH)}${suffix}`,
    at: Math.max(0, at - start) + prefix.length,
  };
}

function clip(line: string, at: number): string {
  return clipWithOffset(line, at).text;
}

// Words, "quoted phrases" kept whole, and standalone unquoted uppercase OR
// separating alternatives (with at least one term on both sides).
export function parseQueryClauses(query: string): string[][] {
  const tokens = [...query.matchAll(/"([^"]+)"|(\S+)/g)].map((m) =>
    m[1] !== undefined ? { text: m[1], quoted: true } : { text: m[2], quoted: false },
  );
  if (tokens.length === 0) return [];
  const isUnquotedOr = (token: { text: string; quoted: boolean }) =>
    !token.quoted && token.text === "OR";
  const clauses: string[][] = [];
  let current: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      isUnquotedOr(token) &&
      current.length > 0 &&
      i + 1 < tokens.length &&
      !isUnquotedOr(tokens[i + 1])
    ) {
      clauses.push(current);
      current = [];
    } else {
      current.push(token.text);
    }
  }
  if (current.length > 0) clauses.push(current);
  return clauses;
}

export function queryClauses(q: Pick<SearchQuery, "terms" | "clauses">): string[][] {
  if (q.clauses?.length) {
    return q.clauses.filter((c) => c.length > 0);
  }
  return q.terms.length ? [q.terms] : [];
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function hasAsciiEdgeBoundary(
  text: string,
  index: number,
  len: number,
  checkStart: boolean,
  checkEnd: boolean,
): boolean {
  if (checkStart && index > 0 && isAsciiAlnum(text.charCodeAt(index - 1))) return false;
  const end = index + len;
  if (checkEnd && end < text.length && isAsciiAlnum(text.charCodeAt(end))) return false;
  return true;
}

function findBoundaryIndex(
  haystack: string,
  needle: string,
  checkStart: boolean,
  checkEnd: boolean,
): number {
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) return -1;
    if (hasAsciiEdgeBoundary(haystack, idx, needle.length, checkStart, checkEnd)) return idx;
    pos = idx + 1;
  }
  return -1;
}

function hasAsciiEdge(term: string): boolean {
  return (
    term.length > 0 &&
    (isAsciiAlnum(term.charCodeAt(0)) || isAsciiAlnum(term.charCodeAt(term.length - 1)))
  );
}

// Only U+0130 ('İ' -> 'i\u0307') changes UTF-16 length under .toLowerCase() on Node 26 V8.
// When lengths match, indices map 1:1; otherwise map folded [start, start+len) back to `text`.
function foldedSpanToOriginal(
  text: string,
  foldedLength: number,
  start: number,
  len: number,
): [number, number] {
  if (foldedLength === text.length) return [start, start + len];
  let origStart = 0;
  let f = 0;
  while (origStart < text.length) {
    const step = text.charCodeAt(origStart) === 0x0130 ? 2 : 1;
    if (f + step > start) break;
    f += step;
    origStart++;
  }
  let origEnd = origStart;
  const endTarget = start + len;
  while (origEnd < text.length && f < endTarget) {
    f += text.charCodeAt(origEnd) === 0x0130 ? 2 : 1;
    origEnd++;
  }
  return [origStart, origEnd];
}

function findFoldedBoundaryIndex(
  text: string,
  folded: string,
  needle: string,
  checkStart: boolean,
  checkEnd: boolean,
): number {
  let pos = 0;
  while (pos <= folded.length - needle.length) {
    const idx = folded.indexOf(needle, pos);
    if (idx < 0) return -1;
    const [origStart, origEnd] = foldedSpanToOriginal(text, folded.length, idx, needle.length);
    if (hasAsciiEdgeBoundary(text, origStart, origEnd - origStart, checkStart, checkEnd)) {
      return origStart;
    }
    pos = idx + 1;
  }
  return -1;
}

export function matchesNameToken(name: string, term: string): boolean {
  if (!term) return false;
  const lowerName = name.toLowerCase();
  const lowerTerm = term.toLowerCase();
  const checkStart = isAsciiAlnum(term.charCodeAt(0));
  const checkEnd = isAsciiAlnum(term.charCodeAt(term.length - 1));
  if (!checkStart && !checkEnd) return lowerName.includes(lowerTerm);
  return findFoldedBoundaryIndex(name, lowerName, lowerTerm, checkStart, checkEnd) >= 0;
}

// Smart-Case + [A-Za-z0-9]-edge boundary scoring for a single term:
// - No ASCII alnum edges (e.g. CJK): always Tier 0.
// - Uppercase ASCII term (e.g. "MIT"): exact-case boundary (0) > ci boundary (1) > substring (2).
// - Lowercase ASCII term (e.g. "sidebar"): ci boundary (0) > substring (2).
function termMatch(
  text: string,
  folded: string,
  term: string,
  caseSensitive?: boolean,
): { tier: number; at: number } | null {
  if (!term) return null;
  const checkStart = isAsciiAlnum(term.charCodeAt(0));
  const checkEnd = isAsciiAlnum(term.charCodeAt(term.length - 1));
  const lower = term.toLowerCase();
  if (!checkStart && !checkEnd) {
    if (caseSensitive) {
      const at = text.indexOf(term);
      return at >= 0 ? { tier: 0, at } : null;
    }
    const idx = folded.indexOf(lower);
    if (idx < 0) return null;
    const [origStart] = foldedSpanToOriginal(text, folded.length, idx, lower.length);
    return { tier: 0, at: origStart };
  }
  const hasUpper = /[A-Z]/.test(term);
  if (hasUpper || caseSensitive) {
    const exactBoundary = findBoundaryIndex(text, term, checkStart, checkEnd);
    if (exactBoundary >= 0) return { tier: 0, at: exactBoundary };
    if (caseSensitive) {
      const exactSub = text.indexOf(term);
      return exactSub >= 0 ? { tier: 2, at: exactSub } : null;
    }
    const ciBoundary = findFoldedBoundaryIndex(text, folded, lower, checkStart, checkEnd);
    if (ciBoundary >= 0) return { tier: 1, at: ciBoundary };
    const ciSub = folded.indexOf(lower);
    if (ciSub < 0) return null;
    const [origStart] = foldedSpanToOriginal(text, folded.length, ciSub, lower.length);
    return { tier: 2, at: origStart };
  }
  const ciBoundary = findFoldedBoundaryIndex(text, folded, lower, checkStart, checkEnd);
  if (ciBoundary >= 0) return { tier: 0, at: ciBoundary };
  const ciSub = folded.indexOf(lower);
  if (ciSub < 0) return null;
  const [origStart] = foldedSpanToOriginal(text, folded.length, ciSub, lower.length);
  return { tier: 2, at: origStart };
}

export function bestLineTermMatch(
  line: string,
  terms: string[],
  caseSensitive?: boolean,
): { tier: number; at: number } | null {
  const folded = caseSensitive ? line : line.toLowerCase();
  let best: { tier: number; at: number } | null = null;
  for (const term of terms) {
    const m = termMatch(line, folded, term, caseSensitive);
    if (!m) continue;
    if (!best || m.tier < best.tier || (m.tier === best.tier && m.at < best.at)) {
      best = m;
    }
  }
  return best;
}

function rankEntry(
  text: string,
  clauses: string[][],
  caseSensitive?: boolean,
): { tier: number; bestTerms: string[] } {
  const folded = caseSensitive ? text : text.toLowerCase();
  let bestTier = Infinity;
  const clauseTiers: Array<{ tier: number; terms: string[] }> = [];
  for (const clause of clauses) {
    let worst = 0;
    let matched = true;
    for (const term of clause) {
      const m = termMatch(text, folded, term, caseSensitive);
      if (!m) {
        matched = false;
        break;
      }
      if (m.tier > worst) worst = m.tier;
    }
    if (matched) {
      clauseTiers.push({ tier: worst, terms: clause });
      if (worst < bestTier) bestTier = worst;
    }
  }
  if (!Number.isFinite(bestTier)) {
    return { tier: 2, bestTerms: clauses.flat() };
  }
  const bestTerms = clauseTiers.filter((c) => c.tier === bestTier).flatMap((c) => c.terms);
  return { tier: bestTier, bestTerms };
}

function matchedClauseTerms(text: string, clauses: string[][], caseSensitive?: boolean): string[] {
  if (clauses.length <= 1) return clauses[0] ?? [];
  const hay = caseSensitive ? text : text.toLowerCase();
  const matched = clauses.filter((clause) =>
    clause.every((t) => hay.includes(caseSensitive ? t : t.toLowerCase())),
  );
  return (matched.length ? matched : clauses).flat();
}

// The lines that hold a term (or match the pattern) with the context asked
// for, grep-like; the first lines when the query has neither.
function matchingLines(text: string, q: SearchQuery, re: RegExp | null, highlightTerms?: string[]) {
  const all = text.split("\n");
  const max = q.lines ?? 3;
  const clauses = queryClauses(q);
  if (!re && clauses.length === 0) {
    const lines = all.slice(0, max).map((l, i) => ({ n: i + 1, text: clip(l, 0), match: false }));
    return { lines, moreLines: all.length - lines.length };
  }
  const rawTerms = highlightTerms ?? matchedClauseTerms(text, clauses, q.caseSensitive);
  if (q.rank === "relevance" && rawTerms.length > 0 && !re) {
    const rankedMatches: Array<{ i: number; pos: number; tier: number }> = [];
    all.forEach((line, i) => {
      const m = bestLineTermMatch(line, rawTerms, q.caseSensitive);
      if (m) rankedMatches.push({ i, pos: m.at, tier: m.tier });
    });
    rankedMatches.sort((a, b) => a.tier - b.tier || a.i - b.i);
    const shown = rankedMatches.slice(0, max);
    const context = q.context ?? 0;
    const keep = new Map<number, number>();
    for (const { i } of shown) {
      for (let j = Math.max(0, i - context); j <= Math.min(all.length - 1, i + context); j++) {
        if (!keep.has(j)) keep.set(j, -1);
      }
    }
    for (const { i, pos } of shown) keep.set(i, pos);
    let snippetAt: number | undefined;
    const lines = [...keep.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([i, pos]) => {
        const clipped = clipWithOffset(all[i], Math.max(pos, 0));
        if (snippetAt === undefined && pos >= 0) snippetAt = clipped.at;
        return { n: i + 1, text: clipped.text, match: pos >= 0 };
      });
    return {
      lines,
      moreLines: rankedMatches.length - shown.length,
      ...(snippetAt !== undefined && { snippetAt }),
    };
  }
  const terms = q.caseSensitive ? rawTerms : rawTerms.map((t) => t.toLowerCase());
  // Where the pattern or a word is in the line; -1 for neither.
  const at = (line: string): number => {
    let first = re?.exec(line)?.index ?? Infinity;
    const hay = q.caseSensitive ? line : line.toLowerCase();
    for (const term of terms) {
      const index = hay.indexOf(term);
      if (index >= 0) first = Math.min(first, index);
    }
    return Number.isFinite(first) ? first : -1;
  };
  const matches: Array<[number, number]> = [];
  all.forEach((line, i) => {
    const pos = at(line);
    if (pos >= 0) matches.push([i, pos]);
  });
  const shown = matches.slice(0, max);
  const context = q.context ?? 0;
  const keep = new Map<number, number>();
  for (const [i] of shown) {
    for (let j = Math.max(0, i - context); j <= Math.min(all.length - 1, i + context); j++) {
      if (!keep.has(j)) keep.set(j, -1);
    }
  }
  for (const [i, pos] of shown) keep.set(i, pos);
  const lines = [...keep.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([i, pos]) => ({ n: i + 1, text: clip(all[i], Math.max(pos, 0)), match: pos >= 0 }));
  return { lines, moreLines: matches.length - shown.length };
}

const MANY_SESSIONS = 20;

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// Exhaustively verified over all Unicode codepoints on Node 26 V8:
// - Zero codepoints fold via .toLowerCase() into Han/Hiragana/Katakana/Hangul/0-9.
// - Only U+212A ('K' -> 'k') and U+0130 ('İ' -> 'i\u0307') fold from non-ASCII into ASCII [ -~].
const CASELESS_FAST_PATH =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}0-9]+$/u;
const PRINTABLE_ASCII = /^[ -~]+$/;

function containsExpr(
  column: string,
  term: string,
  caseSensitive?: boolean,
): { sql: string; params: SQLInputValue[] } {
  if (caseSensitive) return { sql: `instr(${column}, ?) > 0`, params: [term] };
  if (CASELESS_FAST_PATH.test(term)) return { sql: `instr(${column}, ?) > 0`, params: [term] };
  if (PRINTABLE_ASCII.test(term)) {
    const lower = term.toLowerCase();
    if (!/[a-z]/.test(lower)) return { sql: `instr(${column}, ?) > 0`, params: [lower] };
    const guards: string[] = [];
    if (lower.includes("k")) guards.push(`instr(${column}, 'K') > 0`);
    if (lower.includes("i")) guards.push(`instr(${column}, 'İ') > 0`);
    if (guards.length === 0) {
      return { sql: `instr(lower(${column}), ?) > 0`, params: [lower] };
    }
    return {
      sql: `(instr(lower(${column}), ?) > 0 or ((${guards.join(" or ")}) and instr(fold(${column}), ?) > 0))`,
      params: [lower, lower],
    };
  }
  return { sql: `instr(fold(${column}), ?) > 0`, params: [term.toLowerCase()] };
}

function hasFtsPrefilter(clauses: string[][]): boolean {
  return clauses.length > 0 && clauses.every((clause) => clause.some((t) => [...t].length >= 3));
}

// The conditions of a query on `entries e` or `said e`, all but the kinds when asked.
// Put indexed/scalar predicates before text-scanning predicates so SQLite
// rejects non-matching rows before decoding text or calling JS UDFs.
function conditions(
  q: SearchQuery,
  opts: { withKinds?: boolean; table?: "entries" | "said" } = {},
) {
  const { withKinds = true, table = "entries" } = opts;
  const ftsTable = table === "said" ? "said_fts" : "entries_fts";
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  const add = (sql: string, ...values: SQLInputValue[]) => {
    where.push(sql);
    params.push(...values);
  };
  if (table === "entries" && withKinds && q.kinds?.length) {
    if (q.kinds.length === 1) add("e.kind = ?", q.kinds[0]);
    else add("e.kind in (select value from json_each(?))", JSON.stringify(q.kinds));
  }
  if (q.depth) add(q.depth === "main" ? "e.depth = 0" : "e.depth > 0");
  if (q.subagentTaskId != null) add("e.subagent_task_id = ?", q.subagentTaskId);
  if (q.message) add("e.message = ?", q.message);
  if (q.since != null) add("e.ts >= ?", q.since);
  if (q.until != null) add("e.ts < ?", q.until);
  if (q.sessions) {
    // Over many sessions their index would fetch every entry of them all to
    // sort it (1.6 s for a one-letter word over the whole history): walking
    // entries_ts / said_main_ts newest first stops at the limit instead.
    // Over a few, the index is the short way.
    if (q.sessions.length === 1) add("e.session = ?", q.sessions[0]);
    else {
      const many = q.sessions.length > MANY_SESSIONS;
      add(
        `${many ? "+" : ""}e.session in (select value from json_each(?))`,
        JSON.stringify(q.sessions),
      );
    }
  }
  if (table === "entries" && q.tool)
    add(
      "(lower(e.tool) = lower(?) or lower(e.tool) like ? escape '\\')",
      q.tool,
      `%\\_\\_${escapeLike(q.tool.toLowerCase())}`,
    );
  const clauses = queryClauses(q);
  const quote = (t: string) => `"${t.replace(/"/g, '""')}"`;
  // Trigrams: a word of fewer than three characters has none to look up.
  // Push FTS5 OR prefilter only when EVERY clause has at least one 3+ char term;
  // otherwise evaluate the full DNF predicate in SQL so short-only clauses are never dropped.
  const useFts = hasFtsPrefilter(clauses);
  if (useFts) {
    const ftsQuery =
      clauses.length === 1
        ? clauses[0]
            .filter((t) => [...t].length >= 3)
            .map(quote)
            .join(" ")
        : clauses
            .map(
              (clause) =>
                `(${clause
                  .filter((t) => [...t].length >= 3)
                  .map(quote)
                  .join(" ")})`,
            )
            .join(" OR ");
    add(`e.id in (select rowid from ${ftsTable} where ${ftsTable} match ?)`, ftsQuery);
  }
  if (clauses.length === 1) {
    for (const t of clauses[0]) {
      if (q.caseSensitive || [...t].length < 3) {
        const expr = containsExpr("e.text", t, q.caseSensitive);
        add(expr.sql, ...expr.params);
      }
    }
  } else if (clauses.length > 1) {
    const allVerifiedByFts =
      useFts && !q.caseSensitive && clauses.every((c) => c.every((t) => [...t].length >= 3));
    if (!allVerifiedByFts) {
      // Match each branch using the exact same FTS (3+ char ci) + containsExpr (<3 char or cs)
      // predicates as standalone single-clause search so adding an OR branch never drops Unicode hits.
      const clauseSqls: string[] = [];
      const clauseParams: SQLInputValue[] = [];
      for (const clause of clauses) {
        const termSqls: string[] = [];
        const longTerms = q.caseSensitive ? [] : clause.filter((t) => [...t].length >= 3);
        if (longTerms.length) {
          termSqls.push(`e.id in (select rowid from ${ftsTable} where ${ftsTable} match ?)`);
          clauseParams.push(longTerms.map(quote).join(" "));
        }
        for (const t of clause) {
          if (q.caseSensitive || [...t].length < 3) {
            const expr = containsExpr("e.text", t, q.caseSensitive);
            termSqls.push(expr.sql);
            clauseParams.push(...expr.params);
          }
        }
        clauseSqls.push(`(${termSqls.join(" and ")})`);
      }
      add(`(${clauseSqls.join(" or ")})`, ...clauseParams);
    }
  }
  if (q.regex) add(q.caseSensitive ? "regexp(?, e.text)" : "iregexp(?, e.text)", q.regex);
  if (table === "entries" && q.call) {
    const expr = containsExpr("c.text", q.call);
    add(`exists (select 1 from entries c where c.id = e.call and ${expr.sql})`, ...expr.params);
  }
  return { where: where.length ? `where ${where.join(" and ")}` : "", params };
}

export class HistoryIndex {
  private db: DatabaseSync;
  private source: DatabaseSync | null = null;
  // Dirty sessions awaiting diff against history.db; "all" on cold open.
  private dirtySessions: Set<string> | "all" = "all";
  private todo: Array<{ session: string; message: string }> = [];

  constructor(
    readonly file: string,
    readonly historyFile: string,
  ) {
    try {
      this.db = this.open();
    } catch (e) {
      console.error("[history-index] rebuilding an unreadable index:", e);
      this.remove();
      this.db = this.open();
    }
  }

  private remove(): void {
    for (const f of [this.file, `${this.file}-wal`, `${this.file}-shm`]) {
      fs.rmSync(f, { force: true });
    }
  }

  private open(): DatabaseSync {
    let db = openPrivateDatabase(this.file);
    try {
      const { user_version } = db.prepare("pragma user_version").get() as {
        user_version: number;
      };
      if (user_version === INDEX_VERSION) {
        db.prepare("select count(*) from docs").get();
        db.prepare("select count(*) from said").get();
      } else {
        db.close();
        this.remove();
        db = openPrivateDatabase(this.file);
        db.exec(`
          pragma journal_mode = wal;
          pragma synchronous = normal;
          create table docs (
            session text not null,
            message text not null,
            hash text not null,
            primary key (session, message)
          );
          create table entries (
            id integer primary key autoincrement,
            session text not null,
            message text not null,
            ts integer not null,
            kind text not null,
            role text,
            tool text,
            depth integer not null,
            subagent_task_id text,
            lines integer not null,
            call integer,
            duration_ms integer,
            text text not null
          );
          create index entries_message on entries (session, message);
          create index entries_ts on entries (ts);
          create index entries_subagent_task_id on entries (subagent_task_id);
          create virtual table entries_fts using fts5 (
            text, content = '', contentless_delete = 1, tokenize = 'trigram'
          );
          create table said (
            id integer primary key,
            session text not null,
            message text not null,
            ts integer not null,
            role text,
            depth integer not null,
            subagent_task_id text,
            lines integer not null,
            text text not null
          );
          create index said_message on said (session, message);
          create index said_ts on said (ts);
          create index said_main_ts on said (ts) where depth = 0;
          create virtual table said_fts using fts5 (
            text, content = '', contentless_delete = 1, tokenize = 'trigram'
          );
          pragma user_version = ${INDEX_VERSION};
        `);
      }
      db.exec("pragma synchronous = normal; pragma busy_timeout = 5000");
      regexpFunctions(db);
      return db;
    } catch (e) {
      if (db.isOpen) db.close();
      throw e;
    }
  }

  markDirty(sessionId?: string): void {
    if (sessionId === undefined) {
      this.dirtySessions = "all";
    } else if (this.dirtySessions !== "all") {
      this.dirtySessions.add(sessionId);
    }
  }

  // Indexes what changed for up to `budgetMs`; true when caught up.
  sync(budgetMs: number): boolean {
    const start = Date.now();
    if (this.dirtySessions === "all") {
      this.dirtySessions = new Set();
      try {
        this.todo = this.changes("all");
      } catch (e) {
        this.dirtySessions = "all";
        throw e;
      }
    } else if (this.dirtySessions.size > 0) {
      const sessions = [...this.dirtySessions];
      this.dirtySessions = new Set();
      try {
        const delta = this.changes(sessions);
        if (this.todo.length === 0) {
          this.todo = delta;
        } else {
          const scopeSet = new Set(sessions);
          this.todo = [...delta, ...this.todo.filter((item) => !scopeSet.has(item.session))];
        }
      } catch (e) {
        for (const s of sessions) this.dirtySessions.add(s);
        throw e;
      }
    }
    if (this.todo.length === 0 || budgetMs <= 0) return this.todo.length === 0;
    const source = this.openSource();
    const readRow = source?.prepare(
      "select body, hash, ts from messages where session = ? and id = ?",
    );
    const hasDoc = this.db.prepare("select 1 from docs where session = ? and message = ?");
    const updateDocHash = this.write("update docs set hash = ? where session = ? and message = ?");
    const upsertDoc = this.write(
      "insert or replace into docs (session, message, hash) values (?, ?, ?)",
    );
    const deleteDoc = this.write("delete from docs where session = ? and message = ?");
    const deleteEntriesFts = this.write(
      "delete from entries_fts where rowid in (select id from entries where session = ? and message = ?)",
    );
    const deleteEntries = this.write("delete from entries where session = ? and message = ?");
    const deleteSaidFts = this.write(
      "delete from said_fts where rowid in (select id from said where session = ? and message = ?)",
    );
    const deleteSaid = this.write("delete from said where session = ? and message = ?");
    const insertEntry = this.write(
      "insert into entries (session, message, ts, kind, role, tool, depth, subagent_task_id, lines, call, duration_ms, text) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertEntryFts = this.write("insert into entries_fts (rowid, text) values (?, ?)");
    const insertSaid = this.write(
      "insert into said (id, session, message, ts, role, depth, subagent_task_id, lines, text) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertSaidFts = this.write("insert into said_fts (rowid, text) values (?, ?)");

    let processed = 0;
    this.db.exec("begin immediate");
    try {
      while (processed < this.todo.length && (processed === 0 || Date.now() - start < budgetMs)) {
        const { session, message } = this.todo[processed++];
        let row: { body: string; hash: string; ts: number } | undefined;
        let parsed: Message | null = null;
        let entries: Entry[] = [];
        try {
          row = readRow?.get(session, message) as
            { body: string; hash: string; ts: number } | undefined;
          if (row) {
            parsed = JSON.parse(row.body) as Message;
            // Avoid 45x delete+reinsert churn while async subagents inside an already-indexed
            // done message are still running; advance docs.hash until they settle.
            if (hasRunningSubagent(parsed.events) && hasDoc.get(session, message) !== undefined) {
              updateDocHash.run(row.hash, session, message);
              continue;
            }
            entries = entriesOf(parsed);
          }
        } catch (e) {
          console.error(`[history-index] ${session} ${message}:`, e);
          continue;
        }
        deleteEntriesFts.run(session, message);
        deleteEntries.run(session, message);
        deleteSaidFts.run(session, message);
        deleteSaid.run(session, message);
        if (row) {
          const ids: Array<number | bigint> = [];
          for (const e of entries) {
            const lines = e.text.split("\n").length;
            const { lastInsertRowid } = insertEntry.run(
              session,
              message,
              row.ts,
              e.kind,
              e.role,
              e.tool,
              e.depth,
              e.subagentTaskId,
              lines,
              e.call !== undefined ? ids[e.call] : null,
              e.durationMs ?? null,
              e.text,
            );
            ids.push(lastInsertRowid);
            insertEntryFts.run(lastInsertRowid, e.text);
            if (e.kind === "said") {
              insertSaid.run(
                lastInsertRowid,
                session,
                message,
                row.ts,
                e.role,
                e.depth,
                e.subagentTaskId,
                lines,
                e.text,
              );
              insertSaidFts.run(lastInsertRowid, e.text);
            }
          }
          upsertDoc.run(session, message, row.hash);
        } else {
          deleteDoc.run(session, message);
        }
      }
      this.db.exec("commit");
      if (processed > 0) this.todo.splice(0, processed);
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("rollback");
      this.markDirty();
      throw e;
    }
    return this.todo.length === 0;
  }

  get pending(): number {
    const dirty = this.dirtySessions === "all" || this.dirtySessions.size > 0 ? 1 : 0;
    return this.todo.length + dirty;
  }

  // Final messages whose text is not indexed as it is now, and indexed ones
  // no longer in the history. A message still being written waits.
  private changes(scope: "all" | string[]): Array<{ session: string; message: string }> {
    const source = this.openSource();
    if (!source) return [];
    const key = (s: string, m: string) => `${s}\n${m}`;
    const docRows = (
      scope === "all"
        ? this.db.prepare("select session, message, hash from docs").all()
        : this.db
            .prepare(
              "select session, message, hash from docs where session in (select value from json_each(?))",
            )
            .all(JSON.stringify(scope))
    ) as Array<{ session: string; message: string; hash: string }>;
    const indexed = new Map(docRows.map((d) => [key(d.session, d.message), d.hash]));
    const out: Array<{ session: string; message: string }> = [];
    const present = new Set<string>();
    const msgRows = (
      scope === "all"
        ? source
            .prepare(
              "select session, id, hash, status, ts from messages order by ts desc, session, seq",
            )
            .all()
        : source
            .prepare(
              "select session, id, hash, status, ts from messages where session in (select value from json_each(?)) order by ts desc, session, seq",
            )
            .all(JSON.stringify(scope))
    ) as Array<{ session: string; id: string; hash: string; status: string; ts: number }>;
    for (const r of msgRows) {
      const k = key(r.session, r.id);
      present.add(k);
      if (["streaming", "queued", "starting", "dispatching"].includes(r.status)) continue;
      if (indexed.get(k) !== r.hash) out.push({ session: r.session, message: r.id });
    }
    for (const k of indexed.keys()) {
      if (present.has(k)) continue;
      const [session, message] = k.split("\n");
      out.push({ session, message });
    }
    return out;
  }

  private openSource(): DatabaseSync | null {
    if (!this.source && fs.existsSync(this.historyFile)) {
      this.source = openPrivateDatabase(this.historyFile, { readOnly: true, timeout: 5000 });
    }
    return this.source;
  }

  // FTS5 writes rows of its own, some with ids past 2^53, and can leave the
  // connection's last insert id at one: run() throws making it a number, which
  // rolled back every message indexed after on a long-lived index.
  private write(sql: string): StatementSync {
    const s = this.db.prepare(sql);
    s.setReadBigInts(true);
    return s;
  }

  search(q: SearchQuery): SearchResult {
    const re = q.regex ? new RegExp(q.regex, q.caseSensitive ? "" : "i") : null;
    const clauses = queryClauses(q);
    const useSaid = q.kinds?.length === 1 && q.kinds[0] === "said" && !q.tool && !q.call;
    const table = useSaid ? "said" : "entries";
    const selectCols = useSaid
      ? "e.id, e.session, e.message, e.ts, 'said' as kind, e.role, null as tool, e.depth, e.subagent_task_id, e.lines, null as call, e.text"
      : "e.*";
    const { where, params } = conditions(q, { withKinds: !useSaid, table });
    const offset = q.offset ?? 0;
    const isRanked = q.rank === "relevance" && clauses.length > 0;
    // Terms with no [A-Za-z0-9] edge (e.g. pure CJK) always score Tier 0, so SQL LIMIT suffices.
    const hasRankableTerm =
      isRanked && clauses.some((clause) => clause.some((term) => hasAsciiEdge(term)));
    let hits: Hit[];
    let more: boolean;
    if (hasRankableTerm) {
      const need = offset + q.limit + 1;
      type Scored = { row: Row; tier: number; bestTerms: string[] };
      const buckets: [Scored[], Scored[], Scored[]] = [[], [], []];
      let overflow = false;
      const stmt = this.db.prepare(
        `select ${selectCols} from ${table} e ${where} order by e.ts desc, e.id desc`,
      );
      for (const raw of stmt.iterate(...params)) {
        const row = raw as unknown as Row;
        const { tier, bestTerms } = rankEntry(row.text!, clauses, q.caseSensitive);
        const bucket = buckets[tier] ?? buckets[2];
        if (bucket.length < need) {
          bucket.push({ row, tier, bestTerms });
          // Rows arrive in ts DESC, id DESC order: once Tier 0 is full, no later row can rank higher.
          if (tier === 0 && bucket.length === need) break;
        } else {
          overflow = true;
        }
      }
      const combined = [...buckets[0], ...buckets[1], ...buckets[2]];
      more = overflow || combined.length > offset + q.limit;
      const callOf = useSaid ? null : this.db.prepare("select id, text from entries where id = ?");
      hits = combined.slice(offset, offset + q.limit).map(({ row: r, tier, bestTerms }): Hit => {
        const hit: Hit = {
          ...info(r),
          ...matchingLines(r.text!, q, re, bestTerms),
          tier,
        };
        if (callOf && r.call != null) {
          const call = callOf.get(r.call) as { id: number; text: string } | undefined;
          if (call) hit.call = { entry: call.id, head: call.text.split("\n")[0].slice(0, 160) };
        }
        return hit;
      });
    } else {
      const rows = this.db
        .prepare(
          `select ${selectCols} from ${table} e ${where} order by e.ts desc, e.id desc limit ? offset ?`,
        )
        .all(...params, q.limit + 1, offset) as unknown as Row[];
      const callOf = useSaid ? null : this.db.prepare("select id, text from entries where id = ?");
      hits = rows.slice(0, q.limit).map((r): Hit => {
        const hit: Hit = {
          ...info(r),
          ...matchingLines(r.text!, q, re),
          ...(isRanked && { tier: 0 }),
        };
        if (callOf && r.call != null) {
          const call = callOf.get(r.call) as { id: number; text: string } | undefined;
          if (call) hit.call = { entry: call.id, head: call.text.split("\n")[0].slice(0, 160) };
        }
        return hit;
      });
      more = rows.length > q.limit;
    }
    const result: SearchResult = { hits, more, pending: this.pending };
    if (hits.length === 0 && !offset && q.hints !== false) {
      if (q.kinds?.length && q.kinds.length < ENTRY_KINDS.length && q.sessions?.length !== 0) {
        if (hasFtsPrefilter(clauses)) {
          const all = conditions(q, { withKinds: false, table: "entries" });
          const counts = this.db
            .prepare(`select e.kind, count(*) as n from entries e ${all.where} group by e.kind`)
            .all(...all.params) as Array<{ kind: EntryKind; n: number }>;
          const elsewhere = counts.filter((c) => !q.kinds!.includes(c.kind));
          if (elsewhere.length)
            result.elsewhere = Object.fromEntries(elsewhere.map((c) => [c.kind, c.n]));
        } else {
          result.elsewhereSkipped = true;
        }
      }
      if (q.tool) {
        const scope = conditions({ terms: [], limit: 0, sessions: q.sessions });
        result.tools = (
          this.db
            .prepare(
              `select e.tool, count(*) as n from entries e ${scope.where}
               ${scope.where ? "and" : "where"} e.tool is not null
               group by e.tool order by n desc limit 40`,
            )
            .all(...scope.params) as Array<{ tool: string }>
        ).map((t) => t.tool);
      }
    }
    return result;
  }

  // Lines `from` (1-based) on of an entry, at most `count`; the first of
  // them from its character `fromChar` on.
  read(entry: number, from: number, count: number, fromChar = 0): EntryText | null {
    const r = this.db.prepare("select * from entries where id = ?").get(entry) as unknown as
      Row | undefined;
    if (!r) return null;
    const start = Math.max(1, from);
    const lines = r.text!.split("\n").slice(start - 1, start - 1 + count);
    if (lines.length && fromChar > 0) lines[0] = lines[0].slice(fromChar);
    return { ...info(r), from: start, lines };
  }

  // The entries of these messages, in order, without their text.
  entries(session: string, messages: string[]): Array<EntryInfo & { head: string }> {
    const rows = this.db
      .prepare(
        `select id, session, message, ts, kind, role, tool, depth, subagent_task_id, lines,
           substr(text, 1, 200) as head
         from entries where session = ? and message in (select value from json_each(?))
         order by id`,
      )
      .all(session, JSON.stringify(messages)) as unknown as Array<Row & { head: string }>;
    return rows.map((r) => ({ ...info(r), head: r.head.split("\n")[0] }));
  }

  close(): void {
    this.source?.close();
    this.db.close();
  }
}

// One read-only statement over the index and the history, as far as the
// sessions given reach: `entries` and `messages` are views of theirs. A
// fresh connection each time, the statement may change its state (detach,
// pragmas); and outside the index's own, so it can be run in a process that
// is killed when it takes too long (history-service.ts).
export function querySql(
  file: string,
  historyFile: string,
  query: string,
  sessions: SessionRow[],
  maxRows: number,
): SqlResult {
  using db = openPrivateDatabase(file, { readOnly: true });
  db.exec(`attach database '${historyFile.replace(/'/g, "''")}' as history`);
  regexpFunctions(db);
  db.exec(`create temp table sessions (
      id text primary key, name text, cwd text, project text, role text,
      created_at integer, last_active integer, archived_at integer)`);
  const insert = db.prepare("insert into temp.sessions values (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const s of sessions) {
    insert.run(s.id, s.name, s.cwd, s.project, s.role, s.created_at, s.last_active, s.archived_at);
  }
  db.exec(`
      create temp view entries as
        select * from main.entries where session in (select id from temp.sessions);
      create temp view said as
        select * from main.said where session in (select id from temp.sessions);
      create temp view messages as
        select * from history.messages where session in (select id from temp.sessions);
    `);
  const statement = db.prepare(query);
  const plain = (v: SQLOutputValue): SqlValue =>
    v instanceof Uint8Array ? `<${v.length} bytes>` : typeof v === "bigint" ? Number(v) : v;
  const rows: Array<Record<string, SqlValue>> = [];
  for (const row of statement.iterate()) {
    if (rows.length === maxRows)
      return { columns: statement.columns().map((c) => c.name), rows, truncated: true };
    rows.push(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, plain(v)])));
  }
  return { columns: statement.columns().map((c) => c.name), rows, truncated: false };
}

export interface SqlRequest {
  query: string;
  sessions: SessionRow[];
  maxRows: number;
}

export type IndexRequest =
  | { type: "search"; query: SearchQuery }
  | { type: "search_batch"; queries: SearchQuery[] }
  | { type: "read"; entry: number; from: number; count: number; fromChar?: number }
  | { type: "entries"; session: string; messages: string[] }
  | ({ type: "sql" } & SqlRequest);

// Catches up for up to `budgetMs` first, so what was just saved is found.
export function answer(index: HistoryIndex, req: IndexRequest, budgetMs: number): unknown {
  index.sync(budgetMs);
  switch (req.type) {
    case "search":
      return index.search(req.query);
    case "search_batch":
      return req.queries.map((query) => index.search(query));
    case "read":
      return index.read(req.entry, req.from, req.count, req.fromChar);
    case "entries":
      return index.entries(req.session, req.messages);
    case "sql":
      return querySql(index.file, index.historyFile, req.query, req.sessions, req.maxRows);
  }
}
