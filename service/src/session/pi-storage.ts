import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { detectImageExt } from "../storage/image";
import type { SessionHeader, SessionEntry } from "@earendil-works/pi-coding-agent";
import { optional, parseJson, row, contentText } from "./pi-values";
import { PI_PANEL_CONTEXT_TYPE } from "./pi-recovery";
import { formatReportMarker, type DispatchAttempt, type PromptEnvelope } from "./types";

import { readRegular, readBounded } from "../storage/regular";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "../storage/layout";

export function attachments(dir: string | undefined, ids: string[] = [], encode = true) {
  if (!ids.length) return;
  const oversized = "Pi prompt images exceed the 12 MiB raw-byte budget";
  let available = 12 * 1024 * 1024;
  return ids.map((id) => {
    if (!dir) throw new Error("Pi uploads directory is not configured");
    const name = id.replace(/^uploads\//, ""),
      ext = path.extname(name).slice(1).toLowerCase();
    const kind = ext === "jpg" ? "jpeg" : ext;
    if (name !== path.basename(name) || !["png", "jpeg", "gif", "webp"].includes(kind))
      throw new Error(`Unsupported attachment MIME: ${id}`);
    const file = path.join(fs.realpathSync(dir), name);
    const { bytes } = readBounded(file, available, oversized);
    if (detectImageExt(bytes) !== (kind === "jpeg" ? ".jpg" : `.${kind}`))
      throw new Error(`Invalid attachment image MIME: ${id}`);
    available -= bytes.length;
    const data = encode ? bytes.toString("base64") : "";
    return { type: "image" as const, mimeType: `image/${kind}`, data };
  });
}

export function validatePiAttachments(dir: string | undefined, ids: string[]) {
  attachments(dir, ids, false);
}

export type NativeSession = { file: string; id: string };

// Read physical line 1 only. Keep any body bytes from the last read for callers
// that need evidence, so ownership and body come from the same descriptor.
function readHeader(fd: number, id: string, cwd: string): Buffer {
  const prefix = Buffer.allocUnsafe(64 * 1024 + 1); // Allow a newline after the last header byte.
  for (let length = 0; length < prefix.length;) {
    const count = fs.readSync(fd, prefix, length, Math.min(4096, prefix.length - length), null);
    const newline = prefix.subarray(length, length + count).indexOf(10);
    if (newline !== -1 || count === 0) {
      const end = newline === -1 ? length : length + newline;
      const header = parseJson<SessionHeader>(prefix.toString("utf8", 0, end));
      if (
        header?.type !== "session" ||
        header.id !== id ||
        typeof header.cwd !== "string" ||
        header.cwd === "" ||
        fs.realpathSync(header.cwd) !== fs.realpathSync(cwd)
      )
        throw new Error("Pi session header does not match this workspace");
      return prefix.subarray(end + 1, length + count);
    }
    length += count;
  }
  throw new Error("Pi session header exceeds 64 KiB");
}

export function verifySessionHeader({ file, id }: NativeSession, cwd: string): void {
  readRegular(file, (fd) => readHeader(fd, id, cwd));
}

const warnedMalformed = new Map<string, number>();
function warnMalformed(file: string, count: number) {
  const previous = warnedMalformed.get(file) ?? 0;
  warnedMalformed.delete(file);
  warnedMalformed.set(file, Math.max(previous, count));
  if (warnedMalformed.size > 1024) warnedMalformed.delete(warnedMalformed.keys().next().value!);
  if (count > previous)
    console.warn("[pi] Skipped %d malformed session JSONL line(s) in %s", count, file);
}

export function entries(
  session: NativeSession | undefined,
  cwd: string,
  mode?: "append",
  strict = false,
): SessionEntry[] {
  // A new native session has no file until Pi persists the first user message.
  if (!session || (mode === "append" && !fs.lstatSync(session.file, { throwIfNoEntry: false })))
    return [];
  const { file, id } = session;
  const raw = readRegular(file, (fd) => {
    const prefix = readHeader(fd, id, cwd);
    const rest = fs.readFileSync(fd);
    return (prefix.length ? Buffer.concat([prefix, rest]) : rest).toString("utf8");
  });
  const records: SessionEntry[] = [];
  let malformed = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const entry = parseJson<SessionEntry>(line);
    if (entry && typeof entry === "object" && !Array.isArray(entry)) records.push(entry);
    else if (strict) throw new Error(`Malformed Pi session JSONL line in ${file}`);
    else malformed++;
  }
  if (malformed) warnMalformed(file, malformed);
  return records;
}

export const entriesStrict = (session: NativeSession | undefined, cwd: string, mode?: "append") =>
  entries(session, cwd, mode, true);

export function validatePiLeafChain(list: readonly SessionEntry[], leafId: string): SessionEntry[] {
  const byId = new Map<string, SessionEntry>();
  const badStr = (v: unknown) => typeof v !== "string" || !v;
  const badParent = (v: unknown) => !(v === null || (typeof v === "string" && v.length > 0));
  for (const entry of list) {
    const c = entry as unknown as Record<string, unknown> | null;
    if (!c || typeof c !== "object" || Array.isArray(c) || badStr(c.id) || badStr(c.type))
      throw new Error("Malformed Pi session entry");
    if (c.type === "session" || badParent(c.parentId))
      throw new Error("Malformed Pi session entry");
    if (byId.has(entry.id)) throw new Error(`Duplicate Pi session entry id ${entry.id}`);
    byId.set(entry.id, entry);
  }
  let current = byId.get(leafId);
  if (!current) throw new Error(`Pi session entry ${leafId} not found`);
  const reversed: SessionEntry[] = [];
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(current.id)) throw new Error(`Pi session parent chain cycles at ${current.id}`);
    seen.add(current.id);
    reversed.push(current);
    if (current.parentId === null) break;
    const parent = byId.get(current.parentId);
    if (!parent) throw new Error(`Pi session parent chain is broken at ${current.parentId}`);
    current = parent;
  }
  const chain = reversed.reverse();
  const onChain = new Set<string>();
  for (const entry of chain) {
    if (entry.type === "compaction") {
      const kept = (entry as unknown as Record<string, unknown>).firstKeptEntryId;
      if (kept !== entry.id && !(typeof kept === "string" && onChain.has(kept)))
        throw new Error(`Bad compaction firstKeptEntryId ${entry.id}: ${String(kept)}`);
    }
    onChain.add(entry.id);
  }
  return chain;
}

// pi-subagents stores default child sessions below the parent's filename stem.
// A reported path does not grant access to other Pi sessions or custom roots.
export function readChildSession(
  parent: string | null,
  file: string,
  read: (fd: number, size: number, stat: fs.BigIntStats) => void,
) {
  if (!parent || !path.isAbsolute(parent) || !path.isAbsolute(file) || !file.endsWith(".jsonl"))
    return;
  return optional(() => {
    const parentDir = path.dirname(parent);
    const stem = path.basename(parent, ".jsonl");
    if (!stem || stem === "." || stem === "..") return;
    const relative = path.relative(path.join(parentDir, stem), file);
    if (
      !relative ||
      // Pi stores branched copies here, even before resolved context reaches the panel.
      relative.split(path.sep, 1)[0].toLowerCase() === "forks" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return;
    const expected = path.join(fs.realpathSync(parentDir), stem, relative);
    if (fs.realpathSync(expected) !== expected) return;
    const before = fs.lstatSync(expected, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return;
    // Re-verify dev/ino and realpath on the open fd to close symlink/hardlink swap races.
    readRegular(expected, (fd, size) => {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (
        stat.ino === before.ino &&
        stat.dev === before.dev &&
        fs.realpathSync(expected) === expected
      )
        read(fd, size, stat);
    });
  });
}

function assistantEntryRawText(entry: SessionEntry): string {
  if (entry.type !== "message" || entry.message.role !== "assistant") return "";
  const content: unknown = entry.message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const b of content as unknown[]) {
    if (b && typeof b === "object") {
      const rec = b as { type?: unknown; text?: unknown };
      if (rec.type === "text" && typeof rec.text === "string") out += rec.text;
    }
  }
  return out;
}

function assistantEntryHasTurnEvidence(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant") return false;
  const content: unknown = entry.message.content;
  if (!Array.isArray(content)) return false;
  return (content as unknown[]).some((b) => {
    if (!b || typeof b !== "object") return false;
    const rec = b as { type?: unknown; thinking?: unknown; text?: unknown };
    if (rec.type === "thinking") {
      return (
        (typeof rec.thinking === "string" && rec.thinking.trim().length > 0) ||
        (typeof rec.text === "string" && rec.text.trim().length > 0)
      );
    }
    return rec.type === "toolCall";
  });
}

const REAL_EPOCH_MS = 1_000_000_000_000;
const FORK_TIME_SKEW_MS = 5_000;

export function resolvePiForkLeaf(
  allEntries: readonly SessionEntry[],
  anchor: { content: string; timestamp: number },
  opts?: { nextTurnTimestamp?: number; anchorOrdinal?: number; totalMatchingReplies?: number },
): string {
  interface TurnSummary {
    leafId: string;
    rawText: string;
    hasEvidence: boolean;
    ts: number;
  }

  const byId = new Map<string, SessionEntry>();
  for (const entry of allEntries) {
    if (typeof entry.id === "string" && entry.id.length > 0 && !byId.has(entry.id)) {
      byId.set(entry.id, entry);
    }
  }

  const completed: TurnSummary[] = [];
  for (const entry of allEntries) {
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    if (typeof entry.id !== "string" || entry.id.length === 0) continue;
    const stopReason = entry.message.stopReason;
    if (stopReason === "aborted" || stopReason === "error" || stopReason === "toolUse") continue;

    // Walk only within this assistant turn along its parentId chain (O(turn steps),
    // never to the root) so sibling Pi branches never merge and large linear logs
    // stay O(N). Native Pi auto-retries keep the panel reply open across an
    // intermediate stopReason:"error" assistant step, so continue past error steps
    // until a real turn boundary (user/custom/compaction/branch or prior stop/abort).
    const steps: SessionEntry[] = [entry];
    const visited = new Set<string>([entry.id]);
    let curParent = entry.parentId;
    while (typeof curParent === "string" && curParent.length > 0 && !visited.has(curParent)) {
      const parent = byId.get(curParent);
      if (!parent) break;
      visited.add(parent.id);
      if (
        (parent.type === "message" && parent.message?.role === "user") ||
        parent.type === "custom_message" ||
        parent.type === "compaction" ||
        parent.type === "branch_summary"
      ) {
        break;
      }
      if (parent.type === "message" && parent.message?.role === "assistant") {
        if (parent.message.stopReason === "toolUse" || parent.message.stopReason === "error") {
          steps.push(parent);
        } else {
          break;
        }
      }
      curParent = parent.parentId;
    }
    steps.reverse();

    // Match shared/stream-projection.ts and pi-stream.ts verbatim concatenation
    // across multi-step assistant replies (no synthetic spaces inserted).
    const rawText = steps.map(assistantEntryRawText).join("");
    const hasEvidence = steps.some(assistantEntryHasTurnEvidence);
    const parsed = Date.parse(entry.timestamp);
    const ts = Number.isFinite(parsed)
      ? parsed
      : typeof entry.message.timestamp === "number"
        ? entry.message.timestamp
        : 0;
    completed.push({ leafId: entry.id, rawText, hasEvidence, ts });
  }

  const isEmptyAnchor = anchor.content.trim().length === 0;
  const candidates = completed.filter((t) =>
    isEmptyAnchor ? t.rawText.trim().length === 0 && t.hasEvidence : t.rawText === anchor.content,
  );
  if (!candidates.length) {
    throw new Error("Fork aside anchor reply was not found in the author's Pi session");
  }

  // Reject unresolved sibling-branch ambiguity whenever two matching turns are
  // not linearly ordered on the same ancestry chain (single O(N) walk from the
  // latest candidate back to root).
  if (candidates.length > 1) {
    const chainDepth = new Map<string, number>();
    let depth = 0;
    let cur: string | null | undefined = candidates[candidates.length - 1].leafId;
    while (typeof cur === "string" && cur.length > 0 && !chainDepth.has(cur)) {
      chainDepth.set(cur, depth++);
      cur = byId.get(cur)?.parentId;
    }
    for (let i = 0; i + 1 < candidates.length; i++) {
      const earlierDepth = chainDepth.get(candidates[i].leafId);
      const laterDepth = chainDepth.get(candidates[i + 1].leafId);
      if (earlierDepth === undefined || laterDepth === undefined || earlierDepth <= laterDepth) {
        throw new Error("Fork aside anchor reply is ambiguous in the author's Pi session");
      }
    }
  }

  let chosen: TurnSummary;
  if (opts?.totalMatchingReplies !== undefined) {
    if (
      candidates.length !== opts.totalMatchingReplies ||
      opts.anchorOrdinal === undefined ||
      opts.anchorOrdinal < 0 ||
      opts.anchorOrdinal >= candidates.length
    ) {
      throw new Error(
        "Fork aside anchor reply could not be unambiguously matched in the author's Pi session",
      );
    }
    chosen = candidates[opts.anchorOrdinal];
  } else if (candidates.length === 1) {
    chosen = candidates[0];
  } else {
    throw new Error("Fork aside anchor reply is ambiguous in the author's Pi session");
  }

  // Tie even a single candidate to the anchor's real-epoch timeline: Pi appends
  // assistant entries at step completion (>= reply open, <= next turn open).
  if (chosen.ts >= REAL_EPOCH_MS) {
    if (anchor.timestamp >= REAL_EPOCH_MS && chosen.ts < anchor.timestamp - FORK_TIME_SKEW_MS) {
      throw new Error("Fork aside anchor reply does not match the author's Pi session timeline");
    }
    if (
      opts?.nextTurnTimestamp !== undefined &&
      opts.nextTurnTimestamp >= REAL_EPOCH_MS &&
      chosen.ts > opts.nextTurnTimestamp + FORK_TIME_SKEW_MS
    ) {
      throw new Error("Fork aside anchor reply does not match the author's Pi session timeline");
    }
  }

  validatePiLeafChain(allEntries, chosen.leafId);
  return chosen.leafId;
}

type PiBranchedEntry = SessionEntry & Record<string, unknown>;
export function createPiBranchedSession(opts: {
  source: NativeSession;
  cwd: string;
  leafId: string;
  targetDir: string;
  instanceRoot?: string;
}): NativeSession {
  const { source, cwd, leafId, targetDir, instanceRoot } = opts;
  const list = entriesStrict(source, cwd) as PiBranchedEntry[];
  const labelsById = new Map<string, { label: string; timestamp: string }>();
  for (const entry of list) {
    if (entry.type !== "label") continue;
    if (entry.label)
      labelsById.set(entry.targetId, { label: entry.label, timestamp: entry.timestamp });
    else labelsById.delete(entry.targetId);
  }
  const pathToLeaf = validatePiLeafChain(list, leafId) as PiBranchedEntry[];
  const replaced = new Map<string, string>();
  const pending: string[] = [];
  let parentId: string | null = null;
  const kept: PiBranchedEntry[] = [];
  for (const entry of pathToLeaf) {
    if (entry.type === "label") pending.push(entry.id);
    else {
      for (const id of pending.splice(0)) replaced.set(id, entry.id);
      const chained: PiBranchedEntry = { ...entry, parentId };
      if (entry.type === "compaction" && entry.firstKeptEntryId !== entry.id) {
        const keptId = replaced.get(entry.firstKeptEntryId);
        if (keptId) chained.firstKeptEntryId = keptId;
      }
      parentId = entry.id;
      kept.push(chained);
    }
  }
  const taken = new Set(kept.map((e) => e.id));
  const labelEntries: PiBranchedEntry[] = [];
  for (const [targetId, { label, timestamp }] of labelsById) {
    if (!taken.has(targetId)) continue;
    let id = randomUUID().slice(0, 8);
    while (taken.has(id)) id = randomUUID().slice(0, 8);
    taken.add(id);
    const labelParentId = labelEntries.at(-1)?.id ?? kept.at(-1)?.id ?? null;
    labelEntries.push({ type: "label", id, parentId: labelParentId, timestamp, targetId, label });
  }
  const newSessionId = randomUUID();
  const timestamp = new Date().toISOString();
  const inheritedEndId = labelEntries.at(-1)?.id ?? kept.at(-1)?.id;
  // Omit parentSession (would mark this a child session); yaatInheritedEndId lets import skip the prefix.
  const header = { type: "session", version: 3, id: newSessionId, timestamp, cwd };
  if (inheritedEndId) Object.assign(header, { yaatInheritedEndId: inheritedEndId });
  // Only attest to an active-branch ancestor. A historical sibling can still
  // be copied, but must be reconstructed from the copied entries alone.
  const tail = list.at(-1);
  if (tail && optional(() => validatePiLeafChain(list, tail.id).some((e) => e.id === leafId)))
    Object.assign(header, { yaatForkSourceId: source.id });
  ensurePrivateDir(targetDir, instanceRoot ?? targetDir);
  const fileName = `${timestamp.replace(/[:.]/g, "-")}_${newSessionId}.jsonl`;
  const newSessionFile = path.join(targetDir, fileName);
  const body = [header, ...kept, ...labelEntries].map((e) => JSON.stringify(e)).join("\n") + "\n";
  const tmpFile = path.join(targetDir, `.fork-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpFile, body, { mode: PRIVATE_FILE_MODE, flag: "wx" });
    fs.renameSync(tmpFile, newSessionFile);
  } catch (error) {
    optional(() => fs.rmSync(tmpFile, { force: true }));
    throw error;
  }
  return { id: newSessionId, file: newSessionFile };
}

export function dispatchAttempt(
  input: PromptEnvelope,
  generation: number,
  piSession: NativeSession | undefined,
  cwd: string,
): DispatchAttempt {
  const { inputId, reportId } = input;
  const beforeEntryCount = entries(piSession, cwd, "append").length;
  return {
    inputId,
    reportId,
    beforeEntryCount,
    beforeLeafId: null,
    startedAt: Date.now(),
    generation,
    piSession,
  };
}

// Inspect entries appended after `beforeEntryCount` to determine whether an interrupted turn
// already durably persisted its user message or panel report context in Pi's JSONL log.
export function persistedInput(attempt: DispatchAttempt, cwd: string, expected?: string): boolean {
  const { piSession, reportId, beforeEntryCount } = attempt;
  if (!piSession || !Number.isSafeInteger(beforeEntryCount) || beforeEntryCount < 0) return false;
  const recent = optional(() => entries(piSession, cwd))?.slice(beforeEntryCount) ?? [];
  return recent.some((entry) => {
    if (entry?.type === "custom_message" && entry.customType === PI_PANEL_CONTEXT_TYPE)
      return !!reportId && row(entry.details).reportId === reportId;
    if (entry?.type !== "message" || entry.message?.role !== "user") return false;
    const text = contentText(entry.message.content);
    return reportId ? text.startsWith(formatReportMarker(reportId)) : text === expected;
  });
}

export const hasPersistedPiReport = (attempt: DispatchAttempt, cwd: string) =>
  !!attempt.reportId && persistedInput(attempt, cwd);
