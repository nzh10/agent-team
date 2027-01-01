import { cjkPairs } from "../../../shared/search-query";
import { reportRange, type WorkProbe } from "./work-source";
import type { WorkLink } from "../../../shared/workspace-types";
import { zstdDecompressSync } from "node:zlib";
import { compressText, decodeMessageBody } from "./history-db";
import { formulaText, originalPosition } from "./history-formula";
import { openPrivateDatabase } from "../storage/layout";
import * as fs from "fs";
import {
  DatabaseSync,
  constants,
  type SQLInputValue,
  type SQLOutputValue,
  type StatementSync,
} from "node:sqlite";
import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import type { StreamEvent } from "../session/types";
import type { Message } from "./types";

// The search index over the history (history-db.ts): every message cut into
// entries — what was said, thinking, each tool call, each tool's output,
// errors, subagents and their work — with trigrams for recent work and all prose,
// so any substring (a path, an identifier, Chinese) is found. Built in a
// worker thread (history-worker.ts); derived, so a new INDEX_VERSION or a
// deleted or damaged file just rebuilds it.
const INDEX_VERSION = 10;
const COLD_AGE_MS = 7 * 86400_000;
const TOOL_OUTPUT_COLD_AGE_MS = 3 * 86400_000;
const coldAgeMs = (kind: EntryKind) =>
  kind === "tool_output" ? TOOL_OUTPUT_COLD_AGE_MS : COLD_AGE_MS;
// Level 19 runs synchronously in the index worker. Yield between small
// chunks, keeping an individual entry intact even when larger.
const CHUNK_BYTES = 128 * 1024;

// The trigram tokenizer folds with SQLite's Unicode tables. V8's /iu
// agrees for ASCII but also folds newer scripts (e.g. Georgian Mtavruli).
// Learn the equivalence classes once from the tokenizer itself, without
// indexing any history text. Each trigram starts at its reported offset.
let trigramClasses: Map<string, string> | undefined;
function trigramPattern(term: string): RegExp {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!/[^\x00-\x7f]/.test(term)) return new RegExp(escape(term), "iu");
  if (!trigramClasses) {
    using probe = new DatabaseSync(":memory:");
    probe.exec(`create virtual table f using fts5(text,tokenize='trigram');
      create virtual table vocab using fts5vocab(f,instance)`);
    const chars: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      const c = String.fromCodePoint(cp);
      if (/\p{Cased}/u.test(c)) chars.push(c);
    }
    probe.prepare("insert into f values (?)").run(chars.join("") + "  ");
    const groups = new Map<number, string>();
    for (const row of probe.prepare("select term,offset from vocab").iterate()) {
      const key = String(row.term).codePointAt(0)!;
      groups.set(key, (groups.get(key) ?? "") + chars[Number(row.offset)]);
    }
    trigramClasses = new Map();
    for (const group of groups.values()) {
      for (const c of group) trigramClasses.set(c, `[${group}]`);
    }
  }
  return new RegExp([...term].map((c) => trigramClasses!.get(c) ?? escape(c)).join(""), "u");
}

function memoize<K, V>(limit: number, load: (key: K) => V) {
  const cache = new Map<K, V>();
  return (key: K) => {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const value = load(key);
    if (cache.size >= limit) cache.delete(cache.keys().next().value!);
    cache.set(key, value);
    return value;
  };
}

function installEntryReader(db: DatabaseSync) {
  const warm = db.prepare("select body from entry_bodies where id = ?");
  const cold = db.prepare("select body from cold_chunks where id = ?");
  // Concurrent sessions interleave in timestamp order. Keep a few
  // immutable chunks to avoid decoding them again on each switch.
  const chunkTexts = memoize(8, (chunk: number) => {
    const body = cold.get(chunk)!.body as Uint8Array;
    return JSON.parse(zstdDecompressSync(body).toString()) as string[];
  });
  const textOf = (chunk: number, slot: number) => chunkTexts(chunk)[slot];
  db.function("entry_text", (id, chunk, slot) =>
    chunk === null
      ? zstdDecompressSync(warm.get(id)!.body as Uint8Array).toString()
      : textOf(Number(chunk), Number(slot)),
  );
  db.exec(`create temp view readable as
    select *, cast(entry_text(id, chunk_id, slot) as text) as text from main.entries`);
  return textOf;
}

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
  palette?: boolean;
  cjkFallback?: boolean;
  // Direct replies in the palette's dedicated prose index.
  agentId?: string;
  // Multi-agent filter (e.g. `from:Laffey` matching agent IDs across workspaces).
  agentIds?: string[];
  // Direct reply speaker filter (e.g. `from:user` / `from:me`).
  role?: "user" | "agent";
  // Every one must be in the entry: substrings (spaces allowed), any case
  // unless caseSensitive.
  terms: string[];
  // Optional DNF clauses (OR of AND term groups); when present and non-empty,
  // overrides `terms`.
  clauses?: string[][];
  // Negated substrings (`-word` / `-"phrase"`) that must NOT appear in the entry.
  excludes?: string[];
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
  agentId?: string;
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
  agent_id?: string | null;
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

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const cjkPair = new RegExp(`^${cjk.source}{2}$`, "u");
const cjkPhrase = new RegExp(`^${cjk.source}{3,}$`, "u");
const beforePair = new RegExp(`${cjk.source}$`, "u");
const afterPair = new RegExp(`^${cjk.source}`, "u");
const words = new Intl.Segmenter("zh", { granularity: "word" });

// Keep isolated pairs even if ICU splits them. In running text prefer a
// single word (对角线) over a pair straddling words (对 / 角色).
function pairMatch(text: string, term: string) {
  const first = text.indexOf(term);
  if (first < 0) return null;
  for (let at = first; at >= 0; at = text.indexOf(term, at + 1)) {
    const end = at + term.length;
    if (
      !beforePair.test(text.slice(Math.max(0, at - 2), at)) &&
      !afterPair.test(text.slice(end, end + 2))
    )
      return { tier: 0, at };
    // Segment local context only, irrespective of the length of the reply.
    const start = Math.max(0, at - 8);
    const part = words.segment(text.slice(start, end + 8)).containing(at - start);
    if (part && part.index + part.segment.length >= end - start) return { tier: 0, at };
  }
  return { tier: 2, at: first };
}

// Smart-Case + [A-Za-z0-9]-edge boundary scoring for a single term:
// - Uppercase ASCII term (e.g. "MIT"): exact-case boundary (0) > ci boundary (1) > substring (2).
// - Lowercase ASCII term (e.g. "sidebar"): ci boundary (0) > substring (2).
function termMatch(
  text: string,
  folded: string,
  term: string,
  caseSensitive?: boolean,
): { tier: number; at: number } | null {
  if (!term) return null;
  if (cjkPair.test(term)) return pairMatch(text, term);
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
    const uniqueTerms = [...new Set(rawTerms)];
    const rankedMatches: Array<{
      i: number;
      pos: number;
      tier: number;
      covered: Set<number>;
    }> = [];
    all.forEach((line, i) => {
      const searchable = q.palette ? formulaText(line) : line;
      const folded = q.caseSensitive ? searchable : searchable.toLowerCase();
      let best: { tier: number; at: number } | null = null;
      const covered = new Set<number>();
      for (let t = 0; t < uniqueTerms.length; t++) {
        const m = termMatch(searchable, folded, uniqueTerms[t], q.caseSensitive);
        if (!m) continue;
        covered.add(t);
        if (!best || m.tier < best.tier || (m.tier === best.tier && m.at < best.at)) {
          best = m;
        }
      }
      if (best)
        rankedMatches.push({
          i,
          pos: searchable === line ? best.at : originalPosition(line, best.at),
          tier: best.tier,
          covered,
        });
    });
    rankedMatches.sort((a, b) => b.covered.size - a.covered.size || a.tier - b.tier || a.i - b.i);
    let shown: typeof rankedMatches;
    if (max > 1 && uniqueTerms.length > 1 && rankedMatches.length > 1) {
      shown = [rankedMatches[0]];
      const covered = new Set(rankedMatches[0].covered);
      for (let k = 1; k < rankedMatches.length && shown.length < max; k++) {
        const cand = rankedMatches[k];
        if ([...cand.covered].some((t) => !covered.has(t))) {
          shown.push(cand);
          for (const t of cand.covered) covered.add(t);
        }
      }
      if (!q.palette) {
        for (let k = 1; k < rankedMatches.length && shown.length < max; k++) {
          if (!shown.includes(rankedMatches[k])) shown.push(rankedMatches[k]);
        }
      }
    } else {
      shown = rankedMatches.slice(0, max);
    }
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

const hasTrigrams = (t: string) => [...t].length >= 3;
export function hasFtsPrefilter(clauses: string[][]): boolean {
  return clauses.length > 0 && clauses.every((c) => c.some(hasTrigrams));
}

// The conditions of a query on `entries e` or `said e`, all but the kinds when asked.
// Put indexed/scalar predicates before text-scanning predicates so SQLite
// rejects non-matching rows before decoding text or calling JS UDFs.
function conditions(q: SearchQuery, opts: { table?: "entries" | "said"; cold?: boolean } = {}) {
  const { table = "entries" } = opts;
  const ftsTable = table === "said" ? "said_fts" : "entries_fts";
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  const add = (sql: string, ...values: SQLInputValue[]) => {
    where.push(sql);
    params.push(...values);
  };
  if (table === "entries" && q.kinds?.length) {
    if (q.kinds.length === 1) add("e.kind = ?", q.kinds[0]);
    else add("e.kind in (select value from json_each(?))", JSON.stringify(q.kinds));
  }
  if (q.agentId !== undefined) {
    if (table === "said") add("e.agent_id = ?", q.agentId);
    else add("0");
  } else if (q.agentIds !== undefined) {
    if (table !== "said" || q.agentIds.length === 0) add("0");
    else if (q.agentIds.length === 1) add("e.agent_id = ?", q.agentIds[0]);
    else add("e.agent_id in (select value from json_each(?))", JSON.stringify(q.agentIds));
  }
  if (q.role !== undefined) {
    if (table === "said") add("e.role = ?", q.role);
    else add("0");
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
  const phrase = (terms: string[]) => terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" ");
  const aliases = q.palette && clauses.some((c) => c.some((t) => t.includes("\\")));
  const fts = `select rowid from ${ftsTable}(?)${aliases ? " union select rowid from formula_fts(?)" : ""}`;
  const match = `e.id in (${fts})`;
  const bindings = (query: string) => (aliases ? [query, query] : [query]);
  // A short-only OR branch must not be excluded by a trigram prefilter.
  if (opts.cold) add("e.chunk_id is not null");
  const useFts = !opts.cold && hasFtsPrefilter(clauses);
  let from = table === "said" ? "said e" : "readable e";
  if (useFts) {
    const query = clauses.map((c) => `(${phrase(c.filter(hasTrigrams))})`).join(" OR ");
    if (table === "entries") {
      from = `${aliases ? `(${fts})` : "entries_fts(?)"} f cross join readable e on e.id = f.rowid`;
      params.unshift(...bindings(query));
    } else add(match, ...bindings(query));
  }
  // A mixed OR needs every branch verified independently. Preserve FTS
  // Unicode folding for long terms even when a short term needs instr().
  const verified = useFts && !q.caseSensitive && clauses.every((c) => c.every(hasTrigrams));
  if (clauses.length && !verified) {
    const branches = clauses.map((clause) => {
      const tests: string[] = [];
      const indexed = !opts.cold && !q.caseSensitive ? clause.filter(hasTrigrams) : [];
      if (indexed.length && clauses.length > 1) {
        tests.push(match);
        params.push(...bindings(phrase(indexed)));
      }
      for (const term of clause) {
        if (!q.caseSensitive && hasTrigrams(term)) {
          if (opts.cold) {
            tests.push("trigram_contains(?, e.chunk_id, e.slot)");
            params.push(term);
          }
        } else {
          const expr = containsExpr("e.text", term, q.caseSensitive);
          tests.push(expr.sql);
          params.push(...expr.params);
        }
      }
      return tests.join(" and ");
    });
    where.push(`(${branches.join(" or ")})`);
  }
  if (q.excludes?.length) {
    for (const ex of q.excludes) {
      const expr = containsExpr("e.text", ex, q.caseSensitive);
      add(`not (${expr.sql})`, ...expr.params);
    }
  }
  if (q.regex) add(q.caseSensitive ? "regexp(?, e.text)" : "iregexp(?, e.text)", q.regex);
  if (table === "entries" && q.call) {
    const expr = containsExpr("c.text", q.call);
    add(`exists (select 1 from readable c where c.id = e.call and ${expr.sql})`, ...expr.params);
  }
  return {
    from,
    useFts,
    split: clauses.some((c) => c.some(hasTrigrams)),
    where: where.length ? `where ${where.join(" and ")}` : "",
    params,
  };
}

export class HistoryIndex {
  private db: DatabaseSync;
  private source: DatabaseSync | null = null;
  // Dirty sessions awaiting diff against history.db; "all" on cold open.
  private dirtySessions: Set<string> | "all" = "all";
  // Earliest timestamp when a currently warm entry expires; 0 forces an initial check.
  private nextExpiry = 0;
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
          pragma auto_vacuum = incremental;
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
            chunk_id integer,
            slot integer
          );
          create table entry_bodies (id integer primary key, body blob not null);
          create table cold_chunks (
            id integer primary key autoincrement, body blob not null
          );
          create index entries_chunk on entries(chunk_id) where chunk_id is not null;
          create index entries_cold_ts on entries(ts) where chunk_id is not null;
          create index entries_session_ts on entries(session, ts);
          create index entries_kind_ts on entries(kind, ts, id, lines);
          create index entries_tool_ts on entries(tool, ts) where tool is not null;
          create virtual table formula_fts using fts5 (
            text, content = '', contentless_delete = 1, tokenize = 'trigram'
          );
          create trigger remove_entry after delete on entries begin
            delete from formula_fts where rowid = old.id;
            delete from entry_bodies where id = old.id;
            delete from cold_chunks where id = old.chunk_id
              and not exists (select 1 from entries where chunk_id = old.chunk_id);
          end;
          create index warm_session on entries(session, ts) where chunk_id is null;
          create index warm_tool_output_ts on entries(ts) where chunk_id is null and kind = 'tool_output';
          create index warm_other_ts on entries(ts) where chunk_id is null and kind != 'tool_output';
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
            agent_id text,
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
      db.exec(
        "pragma synchronous = normal; pragma busy_timeout = 5000; pragma cache_size = -32768",
      );
      regexpFunctions(db);
      const textOf = installEntryReader(db);
      const pattern = memoize(128, trigramPattern);
      db.function("trigram_contains", (term, chunk, slot) =>
        Number(pattern(String(term)).test(textOf(Number(chunk), Number(slot)))),
      );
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
    if (budgetMs <= 0) return this.todo.length === 0;
    const deadline = start + budgetMs;
    if (!this.todo.length) return this.balance(deadline, true);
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
      "insert into entries (session, message, ts, kind, role, tool, depth, subagent_task_id, lines, call, duration_ms) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const writeWarm = this.warmWriter();
    const insertSaid = this.write(
      "insert into said (id, session, message, ts, role, agent_id, depth, subagent_task_id, lines, text) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertAlias = this.write("insert into formula_fts (rowid, text) values (?, ?)");
    const insertSaidFts = this.write("insert into said_fts (rowid, text) values (?, ?)");

    // On rebuild, never build a trigram index just to discard it. Group
    // adjacent old messages until the session changes or the slice ends.
    let batch: Array<{ id: number | bigint; text: string }> = [];
    let bytes = 0;
    let batchSession: string | undefined;
    const flush = () => {
      if (!batch.length) return;
      this.pack(batch);
      batch = [];
      bytes = 0;
    };
    let processed = 0;
    this.db.exec("begin immediate");
    try {
      while (processed < this.todo.length && (processed === 0 || Date.now() - start < budgetMs)) {
        const { session, message } = this.todo[processed++];
        let row: { body: string | Uint8Array; hash: string; ts: number } | undefined;
        let parsed: Message | null = null;
        let entries: Entry[] = [];
        try {
          row = readRow?.get(session, message) as
            { body: string | Uint8Array; hash: string; ts: number } | undefined;
          if (row) {
            parsed = JSON.parse(decodeMessageBody(row.body)) as Message;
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
          if (batchSession !== session) flush();
          batchSession = session;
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
            );
            ids.push(lastInsertRowid);
            const age = coldAgeMs(e.kind);
            const cold = row.ts < start - age;
            // Palette searches `said` across all time (including cold rows), so keep
            // formula aliases for all `said` entries, and only for warm non-`said` rows.
            if (!cold || e.kind === "said") {
              const alias = formulaText(e.text);
              if (alias !== e.text) insertAlias.run(lastInsertRowid, alias);
            }
            if (cold) {
              batch.push({ id: lastInsertRowid, text: e.text });
              bytes += Buffer.byteLength(e.text);
              if (bytes >= CHUNK_BYTES) flush();
            } else {
              writeWarm(lastInsertRowid, e.text);
              this.nextExpiry = Math.min(this.nextExpiry, row.ts + age);
            }
            if (e.kind === "said") {
              insertSaid.run(
                lastInsertRowid,
                session,
                message,
                row.ts,
                e.role,
                // Panel commands use agent-shaped rows but supply their own prose.
                e.role === "agent" && !parsed?.localCommand ? (parsed?.agentId ?? null) : null,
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
      flush();
      this.db.exec("commit");
      if (processed > 0) this.todo.splice(0, processed);
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("rollback");
      this.markDirty();
      throw e;
    }
    return !this.todo.length && this.balance(deadline, processed === 0);
  }

  private warmWriter() {
    const body = this.write("insert into entry_bodies values (?, ?)");
    const fts = this.write("insert into entries_fts(rowid,text) values (?, ?)");
    return (id: number | bigint, text: string) => {
      body.run(id, compressText(text, 3));
      fts.run(id, text);
    };
  }

  private pack(rows: Array<{ id: number | bigint; text: string }>): void {
    // SQLite's UTF-8 binding replaces unpaired UTF-16 surrogates. JSON
    // otherwise preserves them and a cold scan would see different text.
    const body = compressText(
      JSON.stringify(rows.map((r) => r.text.replace(/[\uD800-\uDFFF]/gu, "�"))),
      19,
    );
    const chunk = this.write("insert into cold_chunks(body) values (?)").run(body).lastInsertRowid;
    const move = this.write("update entries set chunk_id = ?, slot = ? where id = ?");
    rows.forEach((r, i) => move.run(chunk, i, r.id));
  }

  // Demote expired warm entries one single-session chunk per transaction,
  // without renumbering any entry ids.
  private balance(deadline: number, allowFirst = false): boolean {
    const now = Date.now();
    if (now <= this.nextExpiry) return true;
    const toolCutoff = now - TOOL_OUTPUT_COLD_AGE_MS;
    const otherCutoff = now - COLD_AGE_MS;
    const expiredToolSession = this.db.prepare(
      "select session from entries where chunk_id is null and kind = 'tool_output' and ts < ? order by ts asc limit 1",
    );
    const expiredOtherSession = this.db.prepare(
      "select session from entries where chunk_id is null and kind != 'tool_output' and ts < ? order by ts asc limit 1",
    );
    const warmExpired = this.db.prepare(
      `select id, kind, text from readable
       where session = ? and chunk_id is null and ts < ? and (kind = 'tool_output' or ts < ?)
       order by ts asc, id asc`,
    );
    const removeFts = this.write("delete from entries_fts where rowid = ?");
    const removeBody = this.write("delete from entry_bodies where id = ?");
    const removeFormulaFts = this.write("delete from formula_fts where rowid = ?");
    let chunks = 0;
    while (true) {
      if ((chunks > 0 || !allowFirst) && Date.now() >= deadline) return false;
      const target =
        (expiredToolSession.get(toolCutoff) as { session: string } | undefined) ??
        (expiredOtherSession.get(otherCutoff) as { session: string } | undefined);
      if (!target) break;
      const rows: Array<{ id: number; kind: EntryKind; text: string }> = [];
      let size = 0;
      for (const { id, kind, text } of warmExpired.iterate(
        target.session,
        toolCutoff,
        otherCutoff,
      )) {
        const str = String(text);
        rows.push({ id: Number(id), kind: kind as EntryKind, text: str });
        size += Buffer.byteLength(str);
        if (size >= CHUNK_BYTES) break;
      }
      if (!rows.length) break;
      this.db.exec("begin immediate");
      try {
        this.pack(rows);
        for (const { id, kind } of rows) {
          removeFts.run(id);
          removeBody.run(id);
          if (kind !== "said") removeFormulaFts.run(id);
        }
        this.db.exec("commit");
      } catch (error) {
        if (this.db.isTransaction) this.db.exec("rollback");
        throw error;
      }
      chunks++;
      this.db.exec("pragma incremental_vacuum(64)");
    }
    const minTool = (
      this.db
        .prepare(
          "select min(ts) as ts from entries where chunk_id is null and kind = 'tool_output'",
        )
        .get() as { ts: number | null }
    ).ts;
    const minOther = (
      this.db
        .prepare(
          "select min(ts) as ts from entries where chunk_id is null and kind != 'tool_output'",
        )
        .get() as { ts: number | null }
    ).ts;
    this.nextExpiry = Math.min(
      minTool != null ? minTool + TOOL_OUTPUT_COLD_AGE_MS : Infinity,
      minOther != null ? minOther + COLD_AGE_MS : Infinity,
    );
    return true;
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
              "select session, id, hash, status from messages order by ts desc, session, seq",
            )
            .all()
        : source
            .prepare(
              "select session, id, hash, status from messages where session in (select value from json_each(?)) order by ts desc, session, seq",
            )
            .all(JSON.stringify(scope))
    ) as Array<{ session: string; id: string; hash: string; status: string }>;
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

  // Work has exact keys. Probe the canonical (session,id) index even during
  // a cold FTS rebuild, including queued rows excluded from text search.
  workSources(probes: WorkProbe[]): WorkLink["state"][] {
    const get = this.openSource()?.prepare(
      "select body from messages where session = ? and id = ?",
    );
    const seen = new Map<string, Message>();
    return probes.map(({ messageId, leadId, workerId, receipt }) => {
      const session = receipt ? leadId : workerId;
      const key = session + "\n" + messageId;
      try {
        let m = seen.get(key);
        if (!m) {
          const row = get?.get(session, messageId);
          if (!row) return "unavailable";
          m = JSON.parse(decodeMessageBody(row.body as string | Uint8Array)) as Message;
          seen.set(key, m);
        }
        if (m.id !== messageId || m.kind !== "user") return "unavailable";
        if (receipt) {
          if (!reportRange(m, leadId, workerId, receipt)) return "unavailable";
        } else if (
          m.assignment?.assignmentId !== messageId ||
          m.from?.role !== "lead" ||
          m.from.workspaceId !== leadId
        )
          return "unavailable";
        switch (m.status) {
          case "done":
            return "delivered";
          case "queued":
          case "starting":
          case "dispatching":
            return "queued";
          case "error":
            return "rejected";
          default:
            return "unknown";
        }
      } catch {
        return "unavailable";
      }
    });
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

  private *searchRows(q: SearchQuery, said: boolean, ranked: boolean): Generator<Row> {
    const table = said ? "said" : "entries";
    const plan = conditions(q, { table });
    const { where, params, split, useFts } = plan;
    const order = "order by e.ts desc, e.id desc";
    const offset = q.offset ?? 0;
    const need = offset + q.limit + 1;
    if (said) {
      const statement = this.db.prepare(`select e.id, e.session, e.message, e.ts, 'said' as kind,
        e.role, e.agent_id, null as tool, e.depth, e.subagent_task_id, e.lines, null as call, e.text
        from said e ${where} ${order} ${ranked ? "" : "limit ? offset ?"}`);
      if (!ranked) params.push(q.limit + 1, offset);
      for (const row of statement.iterate(...params)) yield row as unknown as Row;
      return;
    }

    // A regex or short term alone has no FTS prefilter. Walk all metadata
    // in time order and stop at the page boundary. For trigram queries,
    // sort only matching ids, never the payloads.
    type Candidate = Pick<Row, "id" | "ts">;
    const newest = (a: Candidate, b: Candidate) => b.ts - a.ts || b.id - a.id;
    const limit = ranked ? -1 : need;
    const select = (
      { from, where, params }: typeof plan,
      extra = "",
      ...bounds: SQLInputValue[]
    ) => {
      const filter = extra ? `${where ? "and" : "where"} ${extra}` : "";
      return this.db
        .prepare(`select e.id, e.ts from ${from} ${where} ${filter} ${order} limit ?`)
        .all(...params, ...bounds, limit) as Candidate[];
    };
    // A rebuild assigns ids newest first, later writes append. Probe the
    // id range covering the latest entries before reading huge posting
    // lists. Only a full page strictly newer than the boundary proves
    // completeness, even with equal timestamps and non-monotonic ids.
    let candidates;
    if (useFts && !ranked && need <= 256) {
      // Bind integer (not REAL) bounds so FTS5 actually seeks by rowid.
      const ranges = this.db
        .prepare(
          `select min(id) lo, max(id) hi, min(ts) oldest
           from (select id,ts from entries order by ts desc,id desc limit 4096)
           group by id / 8192`,
        )
        .all() as Array<{ lo: number; hi: number; oldest: number }>;
      if (ranges.length && ranges.length <= 4) {
        const oldest = Math.min(...ranges.map((r) => r.oldest));
        const recent = ranges
          .flatMap(({ lo, hi }) => select(plan, "f.rowid between ? and ?", BigInt(lo), BigInt(hi)))
          .sort(newest);
        if (recent.length >= need && recent[need - 1].ts > oldest)
          candidates = recent.slice(0, need);
      }
    }
    candidates ??= select(plan, split && !useFts ? "e.chunk_id is null" : "");
    // Interactive deep search uses postings only. Cold tool bodies have no
    // postings; decoding every cold chunk on each keystroke stalls the worker.
    if (split && !q.palette) {
      const cold = conditions(q, { cold: true });
      // Old messages in a recently active session may interleave with
      // cold hits. The extra candidate determines 'more', including ties.
      const last = candidates.length === limit ? candidates.at(-1) : undefined;
      const older = last ? select(cold, "(e.ts,e.id) > (?,?)", last.ts, last.id) : select(cold);
      if (older.length) candidates = candidates.concat(older).sort(newest);
    }
    const read = this.db.prepare("select * from readable where id = ?");
    for (const { id } of ranked ? candidates : candidates.slice(offset, need))
      yield read.get(id) as unknown as Row;
  }

  search(q: SearchQuery): SearchResult {
    const re = q.regex ? new RegExp(q.regex, q.caseSensitive ? "" : "i") : null;
    const clauses = queryClauses(q);
    const useSaid = q.kinds?.length === 1 && q.kinds[0] === "said" && !q.tool && !q.call;
    const offset = q.offset ?? 0;
    const isRanked = q.rank === "relevance" && clauses.length > 0;
    const fallback =
      useSaid && q.cjkFallback && cjkPhrase.test(q.terms[0]) ? q.terms[0] : undefined;
    const hasRankableTerm =
      isRanked &&
      (!!fallback ||
        clauses.some((clause) => clause.some((term) => hasAsciiEdge(term) || cjkPair.test(term))));
    const rows = this.searchRows(q, useSaid, hasRankableTerm);
    type Scored = { row: Row; tier?: number; bestTerms?: string[] };
    let page: Scored[];
    if (hasRankableTerm) {
      const need = offset + q.limit + 1;
      const buckets: Scored[][] = [[], [], []];
      for (const row of rows) {
        const score = rankEntry(
          q.palette ? formulaText(row.text!) : row.text!,
          clauses,
          q.caseSensitive,
        );
        const bucket = buckets[score.tier];
        if (bucket.length < need) bucket.push({ row, ...score });
        // Rows arrive newest first. No later row can outrank a full tier 0.
        if (buckets[0].length === need) break;
      }
      // Test before slicing, so paging beyond the last exact hit never
      // introduces approximate results. Only direct prose may scan short terms.
      if (fallback && buckets.every((bucket) => !bucket.length)) {
        const chars = [...fallback];
        const alternatives = cjkPairs(chars).map((pair) => [pair]);
        for (const row of this.searchRows({ ...q, clauses: alternatives }, true, true)) {
          const text = row.text!;
          const { tier, bestTerms } = rankEntry(text, alternatives, true);
          // A lone character may strengthen a bigram match (对角线 +
          // 矩阵 for 对角阵), but must never admit a row by itself.
          const cooccurs = bestTerms.length > 1 || chars.every((c) => text.includes(c));
          const bucket = tier === 2 ? 2 : cooccurs ? 0 : 1;
          if (buckets[bucket].length < need)
            buckets[bucket].push({ row, bestTerms, tier: 3 + bucket });
          if (buckets[0].length === need) break;
        }
      }
      page = buckets.flat().slice(offset);
    } else {
      page = [...rows].map((row) => ({ row, ...(isRanked && { tier: 0 }) }));
    }
    const more = page.length > q.limit;
    const callOf = useSaid ? null : this.db.prepare("select text from readable where id = ?");
    const hits = page.slice(0, q.limit).map(({ row, tier, bestTerms }): Hit => {
      const hit: Hit = {
        ...info(row),
        ...(q.palette && row.agent_id && { agentId: row.agent_id }),
        ...matchingLines(row.text!, q, re, bestTerms),
        ...(tier != null && { tier }),
      };
      if (callOf && row.call != null) {
        const head = callOf.get(row.call)?.text;
        if (typeof head === "string")
          hit.call = { entry: row.call, head: head.split("\n", 1)[0].slice(0, 160) };
      }
      return hit;
    });
    const result: SearchResult = { hits, more, pending: this.pending };
    if (hits.length === 0 && !offset && q.hints !== false) {
      if (q.kinds?.length && q.kinds.length < ENTRY_KINDS.length && q.sessions?.length !== 0) {
        if (hasFtsPrefilter(clauses)) {
          const counts: Partial<Record<EntryKind, number>> = {};
          const warm = conditions({ ...q, kinds: undefined }, { cold: false });
          const cold = conditions({ ...q, kinds: undefined }, { cold: true });
          const stmt = this.db.prepare(
            `select kind, count(*) n from (
               select e.id, e.kind from ${warm.from} ${warm.where}
               union
               select e.id, e.kind from ${cold.from} ${cold.where}
             ) group by kind`,
          );
          for (const { kind, n } of stmt.all(...warm.params, ...cold.params) as Array<{
            kind: EntryKind;
            n: number;
          }>) {
            if (!q.kinds.includes(kind)) counts[kind] = n;
          }
          if (Object.keys(counts).length) result.elsewhere = counts;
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
    const r = this.db.prepare("select * from readable where id = ?").get(entry) as unknown as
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
         from readable where session = ? and message in (select value from json_each(?))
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

// SQL also documents "entries_fts MATCH ...". For the ordinary rowid
// lookup, let SQLite parse the SQL and supply the actual MATCH operand.
// Building a complete temporary trigram index for one word would exceed
// the SQL timeout on a large archive.
function installSqlMatch(db: DatabaseSync, textOf: (chunk: number, slot: number) => string): void {
  db.exec(`create temp view entries_fts as
    select id as rowid, id as entries_fts from temp.entries`);
  const warm = db.prepare("select rowid from main.entries_fts(?)");
  const cold = db.prepare(`select id, chunk_id, slot from main.entries
    where chunk_id is not null and session in (select id from temp.sessions)
    order by chunk_id`);
  let complex: StatementSync | undefined;
  const matches = memoize(8, (pattern: string) => {
    const ids = new Set<number>();
    for (const row of warm.iterate(pattern)) ids.add(Number(row.rowid));
    const literal = /^"(?:[^"]|"")*"$/u.test(pattern)
      ? pattern.slice(1, -1).replaceAll('""', '"')
      : /^[a-zA-Z0-9_\u0080-\u{10ffff}]+$/u.test(pattern)
        ? pattern
        : undefined;
    if (literal === undefined) {
      // Keep SQLite's full phrase, prefix, column and boolean grammar.
      if (!complex) {
        db.exec(`create virtual table temp.cold_fts using fts5(text,content='',tokenize='trigram');
          insert into temp.cold_fts(rowid,text) select id,text from temp.entries
          where id in (select id from main.entries where chunk_id is not null)`);
        complex = db.prepare("select rowid from temp.cold_fts(?)");
      }
      for (const row of complex.iterate(pattern)) ids.add(Number(row.rowid));
    } else if (hasTrigrams(literal)) {
      const re = trigramPattern(literal);
      for (const row of cold.iterate()) {
        if (re.test(textOf(Number(row.chunk_id), Number(row.slot)))) ids.add(Number(row.id));
      }
    }
    return ids;
  });
  db.function("match", (operand, id) => Number(matches(String(operand)).has(Number(id))));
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
  const textOf = installEntryReader(db);
  db.function("message_json", (body) => decodeMessageBody(body as string | Uint8Array));
  db.exec(`create temp table sessions (
      id text primary key, name text, cwd text, project text, role text,
      created_at integer, last_active integer, archived_at integer)`);
  const insert = db.prepare("insert into temp.sessions values (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const s of sessions) {
    insert.run(s.id, s.name, s.cwd, s.project, s.role, s.created_at, s.last_active, s.archived_at);
  }
  // Pin the snapshot while deciding if every indexed session is visible.
  // In that case grouping can walk just the covering kind index.
  db.exec("pragma mmap_size = 33554432; begin");
  const scoped = db
    .prepare("select 1 from docs where session not in (select id from temp.sessions) limit 1")
    .get();
  db.exec(`
      create temp view entries as
        select id, session, message, ts, kind, role, tool, depth, subagent_task_id, lines,
          call, duration_ms, text from readable
          ${scoped ? "where session in (select id from temp.sessions)" : ""};
      create temp view said as
        select * from main.said where session in (select id from temp.sessions);
      create temp view messages as
        select session,id,seq,ts,kind,status,hash,cast(message_json(body) as text) as body from history.messages where session in (select id from temp.sessions);
    `);
  // Explicit FTS SQL can use the full MATCH grammar. Build a scoped
  // temporary index only for that statement, never for ordinary queries.
  const columns = new Set<string>();
  let match = false;
  db.setAuthorizer((action, name, column, _database, view) => {
    if (action === constants.SQLITE_READ && name === "entries_fts") columns.add(column ?? "");
    if (action === constants.SQLITE_FUNCTION && column === "match") match = true;
    if (action === constants.SQLITE_READ && name === "readable" && view !== "entries")
      return constants.SQLITE_DENY;
    if (action === constants.SQLITE_FUNCTION && column === "entry_text" && view !== "readable")
      return constants.SQLITE_DENY;
    return constants.SQLITE_OK;
  });
  let statement = db.prepare(query);
  if (columns.size) {
    if (
      match &&
      columns.has("entries_fts") &&
      [...columns].every((c) => c === "ROWID" || c === "entries_fts")
    ) {
      installSqlMatch(db, textOf);
    } else {
      db.exec(`create virtual table temp.entries_fts using fts5(text,content='',tokenize='trigram');
        insert into temp.entries_fts(rowid,text) select id,text from temp.entries order by id`);
    }
    statement = db.prepare(query);
  }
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
  | { type: "work"; probes: WorkProbe[] }
  | { type: "search"; query: SearchQuery }
  | { type: "search_batch"; queries: SearchQuery[] }
  | { type: "read"; entry: number; from: number; count: number; fromChar?: number }
  | { type: "entries"; session: string; messages: string[] }
  | ({ type: "sql" } & SqlRequest);

// Catches up for up to `budgetMs` first, so what was just saved is found.
export function answer(index: HistoryIndex, req: IndexRequest, budgetMs: number): unknown {
  if (req.type === "work") return index.workSources(req.probes);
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
