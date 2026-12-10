import { createHash } from "node:crypto";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { buildSessionProjection, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { InvalidRegularFile, yaatLayout } from "../storage/layout";
import type * as SC from "../../../shared/session-context";
import { readLifecycle, type LifecycleRecord } from "../session/lifecycle";
import { CONTROL_CHAR, MAX_PARAM_LENGTH } from "./context-request";
import {
  addCompactionTiming,
  buildPreview,
  capCategoriesToPrompt as capCats,
  capRawBody,
  countLines,
  createByteBudget,
  detectPreviewKind as kindOf,
  emptySummary,
  emptyTimeline,
  emptyTiming,
  inferContextWindow,
  isAcpAssistantMessage,
  PI_CATEGORY_NAMES,
  scanCompleteLines,
  shortToolTag,
  sliceTimelineSteps,
  summarizeOneLine as oneLine,
  type ByteBudget,
} from "./context-shared";
import { piSessionHeaderId } from "./workspace-bindings";
export interface PiContextReadOptions {
  baseDir: string;
  workspaceId: string;
  sessionId: string | null;
  sessionFile: string | null;
  model: string | null;
  contextWindow: number | null;
  beforeStep?: number;
  limit: number;
  step?: number;
  browserOnly?: boolean;
  maxSessionBytes?: number;
  byteBudget?: ByteBudget;
  onAcpMirrorDetected?: (headerId: string | null) => void;
  onUnverifiedSource?: () => void;
}
export type PiContextResult = Omit<
  SC.SessionContextResponse,
  | "workspaceId"
  | "workspaceName"
  | "agents"
  | "selectedAgentId"
  | "sourceKind"
  | "clearCount"
  | "selectedEpochId"
  | "epochs"
  | "retiredSessionsLimit"
> & { sessionKey: string | null; logicalSessionKey: string | null };
const ESTIMATED_IMAGE_CHARS = 4800;
const CATEGORY_ORDER: SC.ContextCategoryId[] = ["system", "schema", "user", "assistant", "tool"];
const NO_TIMING = { durationMs: null, ttftMs: null, decodeMs: null, toolMs: null };
const BND_R = "user,system,custom,branchSummary,compactionSummary".split(",");
const BND_T = "compaction,branch_summary,custom_message,context_edit,model_change".split(",");
type Cat = "user" | "assistant" | "tool";
type Rec = Record<string, unknown>;
type EMap = Map<string, SessionEntry>;
type SNMap = Map<string, string | null>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const rec = (v: unknown): Rec => (isRec(v) ? v : {});
const isStr = (v: unknown): v is string => typeof v === "string";
const str = (v: unknown): string | null => (isStr(v) && v.length > 0 ? v : null);
const fin = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const tok = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
const nonNeg = (n: number | null): number | null => (n !== null && n >= 0 ? n : null);
function js(v: unknown, space?: number): string {
  try {
    return JSON.stringify(v, null, space) ?? "";
  } catch {
    return "";
  }
}
const put = <K, V>(mp: Map<K, V>, k: K, make: () => V): V =>
  mp.get(k) ?? (mp.set(k, make()).get(k) as V);
const parseTs = (v: unknown): number | null =>
  isStr(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;
const txtB = (b: Rec): b is Rec & { text: string } => b.type === "text" && isStr(b.text);
const userB = (b: Rec) => txtB(b) || (b.type === "image" && !!str(b.data) && !!str(b.mimeType));
const asstB = (b: Rec) =>
  txtB(b) ||
  (b.type === "thinking" && isStr(b.thinking)) ||
  (b.type === "toolCall" && !!str(b.name) && !!str(b.id) && isRec(b.arguments));
const blkOk = (v: unknown, p: (b: Rec) => boolean) =>
  isStr(v) || (Array.isArray(v) && v.every((x) => isRec(x) && p(rec(x))));
const blocksOf = (c: unknown): Rec[] => (Array.isArray(c) ? c.map(rec) : []);
const undefOrStr = (v: unknown) => v === undefined || isStr(v);
function validSysMsg(msg: unknown): boolean {
  if (!isRec(msg) || msg.role !== "system") return false;
  if (fin(msg.timestamp) === null || !blkOk(msg.content, txtB)) return false;
  const secOk =
    msg.sections === undefined ||
    (isRec(msg.sections) && Object.values(msg.sections).every((v) => v === null || isStr(v)));
  const toolsOk = (v: unknown) =>
    v === undefined || (Array.isArray(v) && v.every((t) => isRec(t) && isStr(t.name)));
  return secOk && toolsOk(msg.toolsAdded) && toolsOk(msg.toolsRemoved);
}
function validMsg(msg: unknown): boolean {
  if (!isRec(msg) || !str(msg.role)) return false;
  if (msg.role === "system") return validSysMsg(msg);
  if (msg.role === "assistant")
    return Array.isArray(msg.content) && msg.content.every((b) => isRec(b) && asstB(rec(b)));
  if (msg.role === "user" || msg.role === "custom") return blkOk(msg.content, userB);
  if (msg.role === "toolResult")
    return !!str(msg.toolCallId) && !!str(msg.toolName) && blkOk(msg.content, userB);
  return (
    (msg.role === "bashExecution" && undefOrStr(msg.command) && undefOrStr(msg.output)) ||
    ((msg.role === "branchSummary" || msg.role === "compactionSummary") && undefOrStr(msg.summary))
  );
}
/** Matches pi-coding-agent `estimateTokens` for session messages (CJS bundle cannot import it). */
export function estimateMessageTokens(m: Rec): number {
  if (m.role === "bashExecution") {
    if (m.excludeFromContext) return 0;
    return Math.ceil(((str(m.command) ?? "").length + (str(m.output) ?? "").length) / 4);
  }
  if (m.role === "branchSummary" || m.role === "compactionSummary")
    return Math.ceil((isStr(m.summary) ? m.summary.length : 0) / 4);
  if (m.role === "assistant") {
    let n = 0;
    for (const b of blocksOf(m.content)) {
      if (txtB(b)) n += b.text.length;
      else if (b.type === "thinking" && isStr(b.thinking)) n += b.thinking.length;
      else if (b.type === "toolCall")
        n += (isStr(b.name) ? b.name.length : 0) + js(b.arguments).length;
    }
    return Math.ceil(n / 4);
  }
  if (m.role === "system" || m.role === "user" || m.role === "custom" || m.role === "toolResult") {
    let n = 0;
    if (isStr(m.content)) n = m.content.length;
    else
      for (const b of blocksOf(m.content))
        n += txtB(b) ? b.text.length : b.type === "image" ? ESTIMATED_IMAGE_CHARS : 0;
    if (m.role === "system") {
      if (isRec(m.sections)) for (const v of Object.values(m.sections)) if (isStr(v)) n += v.length;
      if (m.toolsAdded) n += js(m.toolsAdded).length;
    }
    return Math.ceil(n / 4);
  }
  return 0;
}
const est = estimateMessageTokens;
function fmtMsg(m: Rec, mode: "preview" | "body" | "summary"): string {
  const role = m.role;
  if (role === "assistant") {
    const pieces: string[] = [];
    for (const b of blocksOf(m.content)) {
      if (txtB(b) && b.text) pieces.push(b.text);
      else if (b.type === "thinking" && isStr(b.thinking) && b.thinking)
        pieces.push(`[Thinking]\n${b.thinking}`);
      else if (b.type === "toolCall") {
        const name = isStr(b.name) ? b.name : "tool";
        const args = js(b.arguments ?? {});
        pieces.push(args ? `[Tool call: ${name}] ${args}` : `[Tool call: ${name}]`);
      }
    }
    return pieces.join("\n\n");
  }
  if (role === "bashExecution") {
    const cmd = str(m.command) ?? "",
      out = str(m.output) ?? "";
    let text = `Ran \`${cmd}\`\n${out ? `\`\`\`\n${out}\n\`\`\`` : "(no output)"}`;
    if (m.cancelled) text += "\n\n(command cancelled)";
    else if (typeof m.exitCode === "number" && m.exitCode !== 0)
      text += `\n\nCommand exited with code ${m.exitCode}`;
    if (m.truncated) {
      const p = str(m.fullOutputPath),
        e = str(m.fullOutputError);
      if (p) text += `\n\n[Output truncated. Full output: ${p}]`;
      else if (e) text += `\n\n[Output truncated. Could not save the full output: ${e}]`;
      else text += "\n\n[Output truncated]";
    }
    return text;
  }
  if (role === "branchSummary" || role === "compactionSummary")
    return isStr(m.summary) ? m.summary : "";
  if (isStr(m.content)) return m.content;
  const parts: string[] = [];
  const imgLabel =
    mode === "summary"
      ? "[image]"
      : mode === "preview"
        ? "[Image attachment (~1,200 tok est)]"
        : null;
  for (const b of blocksOf(m.content)) {
    if (txtB(b)) parts.push(b.text);
    else if (b.type === "image")
      parts.push(imgLabel ?? `[Image: ${str(b.mimeType) ?? "image"} (~1,200 tok est)]`);
  }
  return parts.join("\n");
}
type Origin = { v: string; step: number };
type Ents = ReadonlyArray<readonly [string, string]>;
/** System state: base text plus per-section/tool origins; secChars/toolChars are O(1) running totals. */
function systemState(track = false) {
  const s = {
    bc: 0,
    bt: "",
    bs: null as number | null,
    recorded: false,
    secChars: 0,
    toolChars: 0,
    sec: new Map<string, Origin>(),
    tools: new Map<string, Origin>(),
  };
  const clear = () => {
    Object.assign(s, { bc: 0, bt: "", bs: null, secChars: 0, toolChars: 0 });
    for (const mp of [s.sec, s.tools]) mp.clear();
  };
  const addChars = (mp: Map<string, Origin>, delta: number) => {
    if (mp === s.sec) s.secChars += delta;
    else s.toolChars += delta;
  };
  const set = (mp: Map<string, Origin>, k: string, v: string | null | undefined, step: number) => {
    if (v === undefined) return;
    const prev = mp.get(k);
    if (v === null) {
      if (prev) {
        mp.delete(k);
        addChars(mp, -prev.v.length);
      }
    } else if (prev?.v !== v) {
      mp.set(k, { v, step });
      addChars(mp, v.length - (prev?.v.length ?? 0));
    }
  };
  const rebuild = (mp: Map<string, Origin>, ents: Ents, step: number) => {
    const old = new Map(mp);
    mp.clear();
    let total = 0;
    for (const [k, v] of ents) {
      const origin = old.get(k);
      mp.set(k, origin?.v === v ? origin : { v, step });
      total += v.length;
    }
    if (mp === s.sec) s.secChars = total;
    else s.toolChars = total;
  };
  const apply = (m: Rec, step: number) => {
    s.recorded = true;
    const text = fmtMsg({ role: "user", content: m.content }, "body");
    if (text) {
      if (s.bs === null) s.bs = step;
      if (track) s.bt = s.bt ? `${s.bt}\n\n${text}` : text;
      s.bc += (s.bc > 0 ? 2 : 0) + text.length;
    }
    if (isRec(m.sections))
      for (const [k, v] of Object.entries(m.sections))
        set(s.sec, k, isStr(v) ? v : v === null ? null : undefined, step);
    const applyTools = (list: unknown, remove: boolean) => {
      if (!Array.isArray(list)) return;
      for (const t of list) {
        const n = isStr(t) ? t || null : str(rec(t).name);
        if (n) set(s.tools, n, remove ? null : js(t), step);
      }
    };
    applyTools(m.toolsRemoved, true);
    applyTools(m.toolsAdded, false);
  };
  const replace = (m: Rec, step: number) => {
    s.recorded = true;
    const text = fmtMsg({ role: "user", content: m.content }, "body");
    if (!text) clear();
    else if (!(text === s.bt && s.bs !== null)) Object.assign(s, { bt: text, bs: step });
    if (text) s.bc = text.length;
    const se: Ents = isRec(m.sections)
      ? Object.entries(m.sections).flatMap(([k, v]) => (isStr(v) ? [[k, v] as const] : []))
      : [];
    rebuild(s.sec, se, step);
    const te: Ents = Array.isArray(m.toolsAdded)
      ? m.toolsAdded.flatMap((t) => {
          const n = str(rec(t).name);
          return n ? [[n, js(t)] as const] : [];
        })
      : [];
    rebuild(s.tools, te, step);
  };
  return Object.assign(s, { apply, replace, clear });
}
type Call = [id: string, dur: number | null];
type SysSnap = { bs: number | null; sec: Map<string, Origin>; tools: Map<string, Origin> };
type Aux = [msg: Rec, calls: Call[]];
/** Replay system state once, up to the target assistant entry, for the single selected browser step. */
function replaySystemState(
  path: SessionEntry[],
  stepBy: Map<string, number>,
  target: number,
  targetEntryId: string | undefined,
): SysSnap {
  const sys = systemState(true);
  for (const e of path) {
    if (e.id === targetEntryId) break;
    const step = stepBy.get(e.id) ?? target;
    if (e.type === "message") {
      const m = rec(e.message);
      if (m.role === "system") sys.apply(m, step);
    } else if (e.type === "compaction") {
      if (e.systemMessage) sys.replace(rec(e.systemMessage), step);
      else sys.clear();
    }
  }
  return { bs: sys.bs, sec: sys.sec, tools: sys.tools };
}
function walkActivePath(path: SessionEntry[]) {
  const stepBy = new Map<string, number>(),
    matched = new Map<string, number>();
  const steps: SC.SessionContextStep[] = [],
    aux: Aux[] = [];
  const pathIdx = new Map(path.map((e, i) => [e.id, i] as const)),
    hist = new Map<string, [Cat, number, Rec]>();
  const trees: Record<Cat, number[]> = { user: [], assistant: [], tool: [] };
  for (const c of ["user", "assistant", "tool"] as const)
    trees[c] = Array.from({ length: path.length + 1 }, () => 0);
  const bitAdd = (cat: Cat, idx: number, delta: number) => {
    const tree = trees[cat];
    for (let i = idx + 1; i < tree.length; i += i & -i) tree[i] += delta;
  };
  const bitPrefix = (cat: Cat, index: number) => {
    const tree = trees[cat];
    let sum = 0;
    for (let i = index + 1; i > 0; i -= i & -i) sum += tree[i];
    return sum;
  };
  const bitSuffix = (cat: Cat, from: number) =>
    from >= path.length ? 0 : bitPrefix(cat, path.length - 1) - bitPrefix(cat, from - 1);
  const add = (id: string, cat: Cat, m: Rec, idx: number) => {
    hist.set(id, [cat, idx, m]);
    bitAdd(cat, idx, est(m));
  };
  const sys = systemState(true);
  let stepNo = 0,
    turn = 1,
    userCarry = false,
    lastUser = "",
    cutoff = 0,
    baseTok = 0;
  let editPend = false,
    modelPend = false,
    atBnd = false;
  let pendTok: number | null | undefined,
    curModel: string | null = null;
  let curProvider: string | null = null,
    lastProvider: string | null = null;
  const sum = emptySummary(),
    slots = new Map<string, { slots: number[]; head: number }>();
  for (let i = 0; i < path.length; i++) {
    const e = path[i],
      m = e.type === "message" ? rec(e.message) : null,
      isA = m?.role === "assistant",
      bnd = m
        ? BND_R.includes(m.role as string) || (m.role === "bashExecution" && !m.excludeFromContext)
        : BND_T.includes(e.type);
    if (isA) stepNo++;
    if (isA) atBnd = false;
    else if (bnd) atBnd = true;
    const stepForEntry = isA ? stepNo : atBnd || stepNo === 0 ? stepNo + 1 : stepNo;
    stepBy.set(e.id, stepForEntry);
    if (isA || bnd) slots.clear();
    if (m) {
      if (m.role === "system") sys.apply(m, stepForEntry);
      else if (m.role === "user") {
        turn += stepNo > 0 && !userCarry ? 1 : 0;
        userCarry = stepNo > 0;
        lastUser = oneLine(fmtMsg(m, "summary"));
        add(e.id, "user", m, i);
      } else if (m.role === "assistant") {
        const u = rec(m.usage);
        const [inp, cr, cw, out] = [u.input, u.cacheRead, u.cacheWrite, u.output].map(tok);
        const allTok = inp !== null && cr !== null && cw !== null && out !== null;
        const prompt =
          allTok && (inp + cr + cw + out > 0 || isStr(m.responseId)) ? inp + cr + cw : null;
        const model = str(m.model) ?? curModel,
          provider = str(m.provider) ?? curProvider,
          prev = steps.at(-1);
        const switched =
          stepNo > 1 &&
          (modelPend || (prev?.model != null && model !== null && model !== prev.model));
        if (switched) sum.modelSwitchCount++;
        let eventNote: string | undefined;
        if (pendTok != null && prompt !== null)
          eventNote = `Compacted · reclaimed ${Math.max(0, pendTok - prompt)} tokens`;
        else if (pendTok != null) eventNote = `Compacted · ${pendTok} tokens before`;
        const blks = blocksOf(m.content);
        const callBlks = blks.filter((b) => b.type === "toolCall");
        const firstCall = callBlks[0];
        const toolName = firstCall ? str(firstCall.name) : null;
        const firstArgs = firstCall ? js(firstCall.arguments) : "";
        let toolSummary = "";
        if (firstCall) {
          const suffix = callBlks.length > 1 ? ` +${callBlks.length - 1}` : "";
          const label = `${toolName ?? "tool"}${firstArgs && firstArgs !== "{}" ? ` ${firstArgs}` : ""}${suffix}`;
          toolSummary = oneLine(label);
        }
        const calls: Call[] = callBlks.flatMap((b) => {
          const id = str(b.id);
          return id !== null ? [[id, null] as Call] : [];
        });
        const reply = blks.flatMap((b) => (txtB(b) ? [b.text] : [])).join("\n");
        const schemaTok =
          sys.tools.size === 0
            ? 0
            : Math.ceil((sys.toolChars + 2 + Math.max(0, sys.tools.size - 1)) / 4);
        const { categories: cats, unestimatedTokens: unest } = capCats(
          [
            { id: "system", tokens: Math.ceil((sys.bc + sys.secChars) / 4) },
            { id: "schema", tokens: schemaTok },
            { id: "user", tokens: bitSuffix("user", cutoff) + baseTok },
            { id: "assistant", tokens: bitSuffix("assistant", cutoff) },
            { id: "tool", tokens: bitSuffix("tool", cutoff) },
          ],
          prompt,
        );
        steps.push({
          step: stepNo,
          turn,
          entryId: e.id,
          timestamp: fin(m.timestamp) ?? parseTs(m.timestamp) ?? parseTs(e.timestamp),
          model,
          promptTokens: prompt,
          inputTokens: inp,
          cacheReadTokens: cr,
          cacheWriteTokens: cw,
          outputTokens: out,
          deltaTokens:
            prompt !== null && prev?.promptTokens != null ? prompt - prev.promptTokens : null,
          ...NO_TIMING,
          event: pendTok !== undefined ? "compact" : editPend ? "edit" : switched ? "model" : null,
          ...(eventNote !== undefined ? { eventNote } : {}),
          categories: cats,
          unestimatedTokens: unest,
          userSummary: lastUser,
          toolName,
          toolSummary,
          replySummary: oneLine(reply),
        });
        aux.push([m, calls]);
        calls.forEach((c, s2) => put(slots, c[0], () => ({ slots: [], head: 0 })).slots.push(s2));
        sum.cumulativeInput += inp ?? 0;
        sum.cumulativeCacheRead += cr ?? 0;
        sum.cumulativeCacheWrite += cw ?? 0;
        sum.cumulativeOutput += out ?? 0;
        if (prompt !== null) {
          sum.livePromptTokens = prompt;
          sum.peakPromptTokens = Math.max(sum.peakPromptTokens ?? 0, prompt);
        }
        add(e.id, "assistant", m, i);
        pendTok = undefined;
        editPend = modelPend = userCarry = false;
        lastProvider = provider;
      } else if (m.role === "toolResult") {
        add(e.id, "tool", m, i);
        const slot = slots.get(str(m.toolCallId) ?? "");
        if (slot && slot.head < slot.slots.length) {
          const s2 = slot.slots[slot.head++],
            dv = nonNeg(fin(m.durationMs));
          matched.set(e.id, aux.length - 1);
          if (dv !== null) aux[aux.length - 1][1][s2][1] = dv;
        }
      } else if (bnd) add(e.id, "user", m, i);
    } else if (e.type === "compaction") {
      sum.compactionCount++;
      pendTok = nonNeg(fin(e.tokensBefore));
      baseTok = est({ ...e, role: "compactionSummary" });
      if (e.systemMessage) sys.replace(rec(e.systemMessage), stepForEntry);
      else sys.clear();
      const fk = isStr(e.firstKeptEntryId) ? (pathIdx.get(e.firstKeptEntryId) ?? -1) : -1;
      cutoff = fk >= 0 && fk <= i ? fk : i + 1;
    } else if (e.type === "branch_summary") add(e.id, "user", { ...e, role: "branchSummary" }, i);
    else if (e.type === "custom_message") add(e.id, "user", { ...e, role: "custom" }, i);
    else if (e.type === "context_edit") {
      sum.contextEditCount++;
      editPend = true;
      const t = hist.get(e.targetId),
        repl = e.replacement;
      if (t && repl === null) {
        bitAdd(t[0], t[1], -est(t[2]));
        t[2] = { ...t[2], content: "" };
      } else if (t && repl && "content" in repl) {
        let c: unknown = repl.content;
        if ((t[2].role === "assistant" || t[2].role === "toolResult") && isStr(c))
          c = [{ type: "text", text: c }];
        bitAdd(t[0], t[1], est({ ...t[2], content: c }) - est(t[2]));
        t[2] = { ...t[2], content: c };
      }
    } else if (e.type === "model_change") {
      modelPend = true;
      curModel = str(e.modelId) ?? curModel;
      curProvider = str(e.provider) ?? curProvider;
    }
  }
  sum.totalSteps = steps.length;
  sum.totalTurns = steps.at(-1)?.turn ?? 0;
  const cpSum = sum.cumulativeInput + sum.cumulativeCacheRead + sum.cumulativeCacheWrite;
  sum.cumulativeTotal = cpSum + sum.cumulativeOutput;
  sum.cacheHitRate = cpSum > 0 ? sum.cumulativeCacheRead / cpSum : null;
  sum.hasRecordedSystem = sys.recorded;
  return {
    stepByEntryId: stepBy,
    matchedToolResultStep: matched,
    steps,
    aux,
    summary: sum,
    lastProvider,
  };
}
type ResolveTool = (i: number, id: string, fb: number | null) => number | null;
type Group = { turnId: string | null; m: Map<string, number>; key: string | null };
type Span = { s: number | null; e: number | null; ns: number; ne: number };
const jkey = (...parts: unknown[]): string => JSON.stringify(parts);
const bump = (mp: Map<string, number>, k: string) => mp.set(k, (mp.get(k) ?? 0) + 1);
const piDigest = (m: Rec) => createHash("sha256").update(js(m)).digest("hex");
const STEP_MARKS = new Set(["stepStart", "firstDelta", "stepEnd"]);
const newSpan = (): Span => ({ s: null, e: null, ns: 0, ne: 0 });
function applyLifecycleTiming(
  base: string,
  ws: string,
  filter: string,
  entries: SessionEntry[],
  activePath: SessionEntry[],
  steps: SC.SessionContextStep[],
  aux: Aux[],
): { timing: SC.SessionContextTiming; resolveToolDuration: ResolveTool } {
  let records: LifecycleRecord[] = [];
  try {
    records = readLifecycle(base, ws);
  } catch {}
  // Tool markers pair only within one (turnId, toolCallId) key; duplicates stay ambiguous.
  const groups = new Map<string, Group>(),
    join = new Map<string, Group | null>();
  const spans = new Map<string, Span>();
  const poison = (k: string, g: Group) => join.set(k, join.has(k) && join.get(k) !== g ? null : g);
  for (const r of records.filter((x) => x.source === "pi" && (!filter || x.sessionId === filter))) {
    if (r.kind === "tool") {
      const tid = str(r.toolCallId);
      if (!tid || (r.marker !== "toolStart" && r.marker !== "toolResult")) continue;
      const span = put(spans, jkey(isStr(r.turnId) ? r.turnId : "", tid), newSpan);
      const at = fin(r.at);
      if (r.marker === "toolStart") span.ns++;
      else span.ne++;
      if (at !== null && r.marker === "toolStart" && span.s === null) span.s = at;
      if (at !== null && r.marker !== "toolStart" && span.e === null) span.e = at;
      continue;
    }
    if (r.kind !== "model") continue;
    const turnId = isStr(r.turnId) ? r.turnId : null;
    const g = put(groups, jkey(r.turnId, r.stepId), () => ({ turnId, m: new Map(), key: null }));
    const at = fin(r.at);
    if (at !== null && STEP_MARKS.has(r.marker) && !g.m.has(r.marker)) g.m.set(r.marker, at);
    const infId = str(r.inferenceId);
    if (infId) poison(infId, g);
    const msgKey = str(r.piMessageKey);
    if (msgKey && !g.key) g.key = msgKey;
    if (msgKey && g.key === msgKey) poison(`m:${msgKey}`, g);
  }
  const counts = new Map<string, number>();
  const compKey = (m: Rec) => jkey("pi", filter, str(m.provider), str(m.responseId));
  // Count identities across ALL entries so an abandoned sibling cannot appear unique.
  for (const e of entries) {
    const m = e.type === "message" ? rec(e.message) : null;
    if (m?.role !== "assistant") continue;
    const rid = str(m.responseId);
    if (rid) {
      bump(counts, `r:${rid}`);
      bump(counts, `c:${compKey(m)}`);
    }
    bump(counts, `d:${piDigest(m)}`);
  }
  const tN = new Map<string, number>(),
    unm = new Set<string>();
  const sGrps: Array<Group | null> = [];
  aux.forEach((x, i) => {
    const rid = str(x[0].responseId),
      ck = rid ? compKey(x[0]) : null,
      dg = piDigest(x[0]);
    let g: Group | null = null;
    if (ck && counts.get(`c:${ck}`) === 1) g = join.get(ck) ?? null;
    if (!g && rid && counts.get(`r:${rid}`) === 1) g = join.get(rid) ?? null;
    if (!g && counts.get(`d:${dg}`) === 1) g = join.get(`m:${dg}`) ?? null;
    sGrps.push(g);
    const tid = g?.turnId ?? null;
    for (const c of x[1])
      if (tid === null) unm.add(jkey(steps[i].turn, c[0]));
      else bump(tN, jkey(tid, c[0]));
  });
  const resolveToolDuration: ResolveTool = (idx, tid, fb) => {
    const turnId = sGrps[idx]?.turnId ?? null;
    if (turnId === null) return fb;
    const tk = jkey(turnId, tid),
      span = spans.get(tk),
      turn = steps[idx]?.turn;
    if (tN.get(tk) !== 1 || (turn != null && unm.has(jkey(turn, tid)))) return fb;
    return span?.ns === 1 && span.ne === 1 && span.s !== null && span.e !== null && span.e >= span.s
      ? span.e - span.s
      : fb;
  };
  const acc1 = { ttft: 0, ttftN: 0, dec: 0, decN: 0, model: 0, modelN: 0 };
  const acc2 = { tool: 0, runs: 0, three: false, outDec: 0, decOut: 0, outMod: 0, modOut: 0 };
  aux.forEach((x, i) => {
    const st = steps[i];
    const [start, first, end] = [...STEP_MARKS].map((k) => sGrps[i]?.m.get(k) ?? null);
    const ttft = start !== null && first !== null && first >= start ? first - start : null,
      dec = first !== null && end !== null && end >= first ? end - first : null,
      has3 = ttft !== null && dec !== null,
      modelMs = has3 ? null : nonNeg(fin(x[0].durationMs));
    const vals = x[1].map((c) => resolveToolDuration(i, c[0], c[1]));
    const toolMs = vals.some((v) => v !== null)
      ? vals.reduce<number>((s, v) => s + (v ?? 0), 0)
      : null;
    const modelDur = has3 ? (ttft ?? 0) + (dec ?? 0) : modelMs;
    st.ttftMs = has3 ? ttft : null;
    st.decodeMs = has3 ? dec : null;
    st.toolMs = toolMs;
    st.durationMs = modelDur === null && toolMs === null ? null : (modelDur ?? 0) + (toolMs ?? 0);
    const runs = vals.filter((v) => v !== null).length;
    if (has3) acc2.three = true;
    acc1.ttft += has3 ? ttft : 0;
    acc1.ttftN += has3 ? 1 : 0;
    acc1.dec += has3 ? dec : 0;
    acc1.decN += has3 ? 1 : 0;
    const outTok = st.outputTokens !== null && st.outputTokens >= 0 ? st.outputTokens : null;
    if (has3 && outTok !== null && dec > 0) {
      acc2.outDec += outTok;
      acc2.decOut += dec;
    }
    acc1.model += modelMs ?? 0;
    acc1.modelN += modelMs === null ? 0 : 1;
    if (modelMs !== null && outTok !== null && modelMs > 0) {
      acc2.outMod += outTok;
      acc2.modOut += modelMs;
    }
    acc2.tool += toolMs ?? 0;
    acc2.runs += runs;
  });
  const withCompactions = (timing: SC.SessionContextTiming) =>
    addCompactionTiming(
      timing,
      activePath.filter((e) => e.type === "compaction"),
      records,
      filter,
    );
  if (!acc2.three && acc1.modelN === 0 && acc2.runs === 0)
    return { timing: withCompactions(emptyTiming()), resolveToolDuration };
  const three = acc2.three;
  const num = three ? acc2.outDec : acc2.outMod,
    den = three ? acc2.decOut : acc2.modOut,
    tps = den > 0 ? num / (den / 1000) : null;
  const timing: SC.SessionContextTiming = {
    ...emptyTiming(),
    available: true,
    mode: three ? "3-part" : "2-part",
    totalActiveMs: three ? acc1.ttft + acc1.dec + acc1.model + acc2.tool : acc1.model + acc2.tool,
    ttftMs: three && acc1.ttftN > 0 ? acc1.ttft : null,
    ttftCalls: three ? acc1.ttftN : 0,
    decodeMs: three ? (acc1.decN > 0 ? acc1.dec : null) : acc1.modelN > 0 ? acc1.model : null,
    decodeCalls: three ? acc1.decN : acc1.modelN,
    toolMs: acc2.tool,
    toolRuns: acc2.runs,
    tps,
    tpsBasis: tps === null ? null : three ? "output / decode" : "output / model",
  };
  return { timing: withCompactions(timing), resolveToolDuration };
}
function boundedItemId(prefix: "sys:section:" | "schema:" | "entry:", rawKey: string): string {
  const plain = `${prefix}${rawKey}`;
  const ok =
    plain.length <= MAX_PARAM_LENGTH &&
    !CONTROL_CHAR.test(plain) &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(rawKey) &&
    !rawKey.startsWith("h:");
  if (ok) return plain;
  // Hash raw UTF-16 code units so distinct unpaired surrogates do not collapse to U+FFFD.
  return `${prefix}h:${createHash("sha256").update(Buffer.from(rawKey, "utf16le")).digest("hex")}`;
}
type ItemDesc = SC.SessionContextBrowserItem & { content: string; truncated: boolean };
type RawItem = Omit<ItemDesc, "content" | "truncated" | "lineCount" | "preview" | "hasMoreBody"> & {
  body: string;
  previewSource: string;
};
type PK = SC.SessionContextBrowserItem["previewKind"];
type CCat = SC.ContextCategoryId;
type SysRaw = [string, CCat, number, string, string, number | null, number, string, PK, string?];
/** Single shared builder for sys:/schema:/entry: items used by the browser and the item reader. */
function buildItems(
  active: { path: SessionEntry[]; pathById: EMap },
  walk: {
    stepByEntryId: Map<string, number>;
    matchedToolResultStep: Map<string, number>;
    steps: SC.SessionContextStep[];
    aux: Aux[];
  },
  target: number,
  resolve?: ResolveTool,
): { items: ItemDesc[]; hasSys: boolean } | null {
  const { path, pathById } = active,
    { stepByEntryId: stepBy, matchedToolResultStep: matched, steps } = walk;
  const rev = [...path].reverse();
  const bnd = rev.find((e) => stepBy.get(e.id) === target)?.id ?? rev[0]?.id ?? null;
  if (!bnd) return null;
  let proj: ReturnType<typeof buildSessionProjection>,
    sys: ReturnType<typeof getCurrentSystemMessage>;
  try {
    proj = buildSessionProjection(path, bnd, pathById);
    sys = getCurrentSystemMessage(proj.messages);
  } catch {
    return null;
  }
  const items: ItemDesc[] = [];
  const add = (r: RawItem) => {
    const { body, previewSource, language, ...rest } = r,
      cap = capRawBody(body),
      prev = buildPreview(previewSource);
    items.push({
      ...rest,
      ...(language ? { language } : {}),
      lineCount: countLines(cap.content),
      preview: prev.preview,
      hasMoreBody: prev.hasMoreBody || cap.truncated,
      content: cap.content,
      truncated: cap.truncated,
    });
  };
  if (sys) {
    const st = replaySystemState(path, stepBy, target, steps[target - 1]?.entryId),
      sts = fin(sys.timestamp);
    const raw: SysRaw[] = [],
      base = fmtMsg({ role: "user", content: sys.content }, "body");
    if (base.length > 0) {
      const k = kindOf(base);
      raw.push([
        "sys:base",
        "system",
        st.bs ?? target,
        "section",
        "Base system prompt",
        sts,
        Math.ceil(base.length / 4),
        base,
        k.previewKind,
        k.language,
      ]);
    }
    for (const [name, value] of Object.entries(sys.sections ?? {})) {
      if (!isStr(value)) continue;
      const k = kindOf(value),
        id = boundedItemId("sys:section:", name),
        step = st.sec.get(name)?.step ?? target,
        tk = Math.ceil(value.length / 4);
      raw.push([id, "system", step, "section", name, sts, tk, value, k.previewKind, k.language]);
    }
    for (const tool of sys.toolsAdded ?? []) {
      const name = str(rec(tool).name);
      if (!name) continue;
      const body = js(tool, 2),
        id = boundedItemId("schema:", name),
        step = st.tools.get(name)?.step ?? target,
        tk = Math.ceil((st.tools.get(name)?.v.length ?? body.length) / 4);
      raw.push([id, "schema", step, "schema", name, null, tk, body, "code", "json"]);
    }
    for (const [id, category, step, tag, label, ts, tokN, body, previewKind, language] of raw)
      add({
        id,
        category,
        step,
        tag,
        label,
        timestamp: ts,
        estimatedTokens: tokN,
        ok: true,
        durationMs: null,
        body,
        previewSource: capRawBody(body).content,
        previewKind,
        language,
      });
  }
  for (const pe of proj.entries) {
    const vis = pe.messages
      .map(rec)
      .filter((m) => !(m.role === "bashExecution" && m.excludeFromContext));
    const all = vis.some((m) => m.role !== "system") ? vis.filter((m) => m.role !== "system") : vis;
    if (all.length === 0) continue;
    const p = all[0];
    const blks = blocksOf(p.content);
    let category: SC.ContextCategoryId = "user";
    if (p.role === "assistant") category = "assistant";
    else if (p.role === "toolResult") category = "tool";
    else if (pe.sourceEntry.type === "message" && p.role === "system") category = "system";
    if (category === "system") continue;
    const step = stepBy.get(pe.sourceEntry.id) ?? target;
    const pv = fmtMsg(p, "preview");
    let tag = "user";
    let label = oneLine(pv, 80) || "Message";
    if (pe.sourceEntry.type === "compaction" || p.role === "compactionSummary")
      [tag, label] = ["compact", "Compaction summary"];
    else if (pe.sourceEntry.type === "branch_summary" || p.role === "branchSummary")
      [tag, label] = ["branch", "Branch summary"];
    else if (p.role === "assistant") {
      const tc = blks.find((b) => b.type === "toolCall");
      const th = blks.find((b) => b.type === "thinking");
      if (tc) {
        const n = str(tc.name) ?? "tool";
        const args = js(tc.arguments);
        [tag, label] = [shortToolTag(n), oneLine(args && args !== "{}" ? `${n} ${args}` : n, 80)];
      } else if (blks.some((b) => txtB(b) && b.text.trim()))
        [tag, label] = ["reply", oneLine(pv, 80) || "Assistant reply"];
      else if (th)
        [tag, label] = [
          "thinking",
          oneLine(isStr(th.thinking) ? th.thinking : "", 80) || "Thinking",
        ];
      else [tag, label] = ["reply", "Assistant reply"];
    } else if (p.role === "toolResult")
      [tag, label] = [shortToolTag(str(p.toolName) ?? "tool"), str(p.toolName) ?? "Tool result"];
    else if (p.role === "bashExecution")
      [tag, label] = ["bash", oneLine(str(p.command) ?? "", 80) || "Bash command"];
    else if (p.role === "custom") [tag, label] = ["custom", oneLine(pv, 80) || "Custom message"];
    else if (p.role === "user") [tag, label] = ["user", oneLine(pv, 80) || "User prompt"];
    let durationMs: number | null = null;
    if (category === "assistant") durationMs = steps[step - 1]?.durationMs ?? null;
    else if (p.role === "toolResult") {
      const tid = str(p.toolCallId),
        fb = nonNeg(fin(p.durationMs)),
        mt = matched.get(pe.sourceEntry.id);
      durationMs = tid && mt !== undefined && resolve ? resolve(mt, tid, fb) : fb;
    }
    const previewText = all.map((m) => fmtMsg(m, "preview")).join("\n\n");
    const hasImg = all.some((m) => blocksOf(m.content).some((b) => b.type === "image"));
    const bodyText = hasImg ? all.map((m) => fmtMsg(m, "body")).join("\n\n") : previewText;
    const k = kindOf(bodyText);
    add({
      id: boundedItemId("entry:", pe.sourceEntry.id),
      category,
      step,
      tag,
      label,
      timestamp: fin(p.timestamp) ?? parseTs(p.timestamp) ?? parseTs(pe.sourceEntry.timestamp),
      estimatedTokens: all.reduce((sum2, m) => sum2 + est(m), 0),
      ok: !p.isError,
      durationMs,
      body: bodyText,
      previewSource: previewText,
      previewKind: k.previewKind,
      language: k.language,
    });
  }
  return { items, hasSys: Boolean(sys) };
}
type LB = {
  ok: true;
  es: SessionEntry[];
  by: EMap;
  skp: SNMap;
  hid: string;
  part: boolean;
  last: string | null;
};
type LoadFail = "missing" | "mismatch" | "oversized" | "oversized-line" | "acp-mirror";
type LE = { ok: false; reason: LoadFail; part: boolean; hid?: string | null };
type Loaded = LB | LE;
function loadPi(base: string, file: string, expected: string | null, budget: ByteBudget): Loaded {
  const entries: SessionEntry[] = [],
    byId: EMap = new Map(),
    skp: SNMap = new Map();
  let hid: string | null = null,
    fail: "missing" | "mismatch" | "acp-mirror" | null = null,
    last: string | null = null,
    part = false,
    idx = 0;
  const skip = () => {
    part = true;
  };
  let scan: ReturnType<typeof scanCompleteLines>;
  try {
    scan = scanCompleteLines(
      file,
      yaatLayout(base).root,
      (line) => {
        const i = idx++;
        let raw: unknown;
        try {
          raw = JSON.parse(line) as unknown;
        } catch {
          raw = null;
        }
        if (i === 0) {
          const id = piSessionHeaderId(rec(raw), false);
          fail = !id ? "missing" : expected && id !== expected ? "mismatch" : null;
          if (fail) return false;
          hid = id as string;
          return;
        }
        if (!isRec(raw)) return skip();
        if (raw.type === "message" && isRec(raw.message) && isAcpAssistantMessage(raw.message)) {
          fail = "acp-mirror";
          return false;
        }
        if (str(raw.id) === null) return skip();
        const id = raw.id as string;
        if (byId.has(id)) {
          last = id;
          return skip();
        }
        const parentOk = raw.parentId === null || str(raw.parentId) !== null;
        if (parentOk) last = id;
        let valid = parentOk && str(raw.type) !== null && raw.type !== "session";
        if (valid) {
          if (raw.type === "message") valid = validMsg(raw.message);
          else if (raw.type === "custom_message")
            valid =
              !!str(raw.customType) &&
              typeof raw.display === "boolean" &&
              blkOk(raw.content, userB);
          else if (raw.type === "compaction")
            valid =
              isStr(raw.summary) && (raw.systemMessage == null || validSysMsg(raw.systemMessage));
          else if (raw.type === "context_edit") {
            const t =
              isStr(raw.targetId) && raw.targetId.length > 0 ? byId.get(raw.targetId) : undefined;
            const role = t?.type === "message" ? rec(t.message).role : null;
            valid =
              !!t &&
              (t.type === "custom_message" ||
                role === "user" ||
                role === "assistant" ||
                role === "toolResult") &&
              (raw.replacement === null ||
                (isRec(raw.replacement) &&
                  blkOk(raw.replacement.content, role === "assistant" ? asstB : userB)));
          }
        }
        if (
          raw.type === "compaction" &&
          "firstKeptEntryId" in raw &&
          !isStr(raw.firstKeptEntryId)
        ) {
          delete raw.firstKeptEntryId;
          part = true;
        }
        if (!valid) {
          skp.set(id, isStr(raw.parentId) && raw.parentId ? raw.parentId : null);
          return skip();
        }
        entries.push(raw as unknown as SessionEntry);
        byId.set(id, raw as unknown as SessionEntry);
        skp.delete(id);
      },
      { budget, stopOnOversizedLine: false },
    );
  } catch (err) {
    const ben = ["ENOENT", "ELOOP", "ENOTDIR", "EISDIR"].includes(
      (err as NodeJS.ErrnoException)?.code ?? "",
    );
    const part = idx > 0 || (!ben && !(err instanceof InvalidRegularFile));
    return { ok: false, reason: "missing", part };
  }
  part ||= scan.partial;
  if (fail && fail !== "acp-mirror") return { ok: false, reason: fail, part };
  if (fail) return { ok: false, reason: "acp-mirror", part: false, hid };
  if (scan.budgetExceeded) return { ok: false, reason: "oversized", part: true };
  if (scan.oversized) return { ok: false, reason: "oversized-line", part: true };
  if (scan.incomplete) return { ok: false, reason: "missing", part: true };
  if (!hid) return { ok: false, reason: "missing", part };
  return { ok: true, es: entries, by: byId, skp, hid, part, last };
}
function loadWalk(
  o: Pick<PiContextReadOptions, "baseDir" | "sessionId" | "byteBudget" | "maxSessionBytes"> & {
    sessionFile: string;
  },
) {
  const budget = o.byteBudget ?? createByteBudget(o.maxSessionBytes);
  const loaded = loadPi(o.baseDir, o.sessionFile, o.sessionId, budget);
  if (!loaded.ok) return { ok: false as const, loaded };
  const { es: entries, by: byId, skp: skipped, last: lastId } = loaded;
  const raw: SessionEntry[] = [],
    seen = new Set<string>();
  let cyclic = false,
    missing = false;
  // Bridge over skipped invalid entries, guarded against cycles.
  const bridge = (start: string | null): string | null => {
    const local = new Set<string>();
    let id = start;
    while (id !== null && !byId.has(id) && skipped.has(id)) {
      if (local.has(id) || seen.has(id)) {
        cyclic = true;
        return null;
      }
      local.add(id);
      id = skipped.get(id) ?? null;
    }
    return id;
  };
  const leaf = bridge(lastId ?? entries.at(-1)?.id ?? null);
  let path: SessionEntry[] = [];
  let pathById: EMap = new Map();
  if (leaf !== null && byId.has(leaf)) {
    let entry: SessionEntry | undefined = byId.get(leaf);
    while (entry) {
      if (seen.has(entry.id)) {
        cyclic = true;
        break;
      }
      seen.add(entry.id);
      raw.push(entry);
      const pid = bridge(
        isStr(entry.parentId) && entry.parentId.length > 0 ? entry.parentId : null,
      );
      if (pid !== null && !byId.has(pid)) missing = true;
      entry = pid ? byId.get(pid) : undefined;
    }
    raw.reverse();
    path = raw.map((e, i) => ({
      ...e,
      parentId: i === 0 ? null : raw[i - 1].id,
    })) as SessionEntry[];
    pathById = new Map(path.map((e) => [e.id, e] as const));
  } else missing = leaf !== null || cyclic;
  const active = { path, pathById, cyclic, missingParent: missing };
  return { ok: true as const, loaded, active, walk: walkActivePath(path) };
}
function unavailable(o: PiContextReadOptions, reason: string, part: boolean): PiContextResult {
  return {
    status: "unavailable",
    statusReason: reason,
    sessionKey: o.sessionId ?? null,
    logicalSessionKey: o.sessionId ?? null,
    partial: part,
    model: str(o.model),
    channel: null,
    contextWindow: inferContextWindow(str(o.model), o.contextWindow),
    summary: emptySummary(),
    timing: emptyTiming(),
    timeline: emptyTimeline(),
    browser: null,
  };
}
export function readPiContext(o: PiContextReadOptions): PiContextResult {
  if (!o.sessionFile) return unavailable(o, "No active session transcript yet.", false);
  const lw = loadWalk({ ...o, sessionFile: o.sessionFile });
  if (!lw.ok) {
    if (lw.loaded.reason === "acp-mirror") o.onAcpMirrorDetected?.(lw.loaded.hid ?? null);
    if (lw.loaded.reason === "oversized-line") o.onUnverifiedSource?.();
    const reasons: Record<string, string> = {
      mismatch: "Session transcript header does not match active session.",
      oversized: "Session transcript exceeds inspection size budget.",
      "oversized-line": "Session transcript contains an oversized line and cannot be verified.",
      "acp-mirror": "Session transcript belongs to an ACP session.",
    };
    const reason = reasons[lw.loaded.reason] ?? "Session transcript file is missing or unreadable.";
    return unavailable(o, reason, lw.loaded.part);
  }
  const { loaded, active, walk } = lw;
  const { steps, aux } = walk,
    total = walk.steps.length,
    eid = o.sessionId ?? loaded.hid,
    part = loaded.part || active.cyclic || active.missingParent;
  const tr = applyLifecycleTiming(
    o.baseDir,
    o.workspaceId,
    eid,
    loaded.es,
    active.path,
    steps,
    aux,
  );
  const { timing, resolveToolDuration: resolve } = tr;
  const limit = Number.isFinite(o.limit) && o.limit > 0 ? Math.floor(o.limit) : 60;
  const timeline = o.browserOnly
    ? { ...emptyTimeline(), totalSteps: total }
    : sliceTimelineSteps(steps, o.beforeStep, limit);
  let browser: SC.SessionContextBrowser | null = null;
  if (o.browserOnly || o.beforeStep === undefined || o.step !== undefined) {
    const target = o.step ?? total;
    if (Number.isInteger(target) && target >= 1 && target <= total) {
      const built = buildItems(active, walk, target, resolve);
      if (built) {
        const groups = new Map<CCat, SC.SessionContextCategoryGroup>();
        for (const id of CATEGORY_ORDER)
          groups.set(id, {
            id,
            name: PI_CATEGORY_NAMES[id],
            estimatedTokens: 0,
            recorded: false,
            items: [],
          });
        const grp = (id: CCat) => groups.get(id) as SC.SessionContextCategoryGroup;
        if (built.hasSys) grp("system").recorded = true;
        if (built.hasSys) grp("schema").recorded = true;
        for (const item of built.items) {
          const { content: _c, truncated: _t, ...rest } = item;
          grp(item.category).items.push(rest);
        }
        const ordered = CATEGORY_ORDER.map((id) => grp(id));
        for (const g of ordered) {
          g.estimatedTokens = g.items.reduce((s, x) => s + x.estimatedTokens, 0);
          if (g.id !== "system" && g.id !== "schema") g.recorded = g.items.length > 0;
        }
        const estTotal = ordered.reduce((s, g) => s + g.estimatedTokens, 0),
          measured = steps[target - 1]?.promptTokens ?? null;
        browser = {
          step: target,
          isLive: target === total,
          measuredPromptTokens: measured,
          estimatedTotalTokens: estTotal,
          unestimatedTokens: measured !== null ? Math.max(0, measured - estTotal) : 0,
          categories: ordered,
        };
      }
    } else if (o.step !== undefined) throw new RangeError("Step out of range");
  }
  const model = str(o.model) ?? steps.at(-1)?.model ?? null;
  return {
    status: "ok",
    sessionKey: eid,
    logicalSessionKey: eid,
    partial: part,
    model,
    channel: walk.lastProvider,
    contextWindow: inferContextWindow(model, o.contextWindow),
    summary: walk.summary,
    timing,
    timeline,
    browser,
  };
}
export function readPiContextItem(o: {
  baseDir: string;
  sessionFile: string | null;
  sessionId: string | null;
  itemId: string;
  step?: number;
  maxSessionBytes?: number;
  byteBudget?: ByteBudget;
  onAcpMirrorDetected?: (headerId: string | null) => void;
  onUnverifiedSource?: () => void;
}): SC.SessionContextItemBody | null {
  if (!o.sessionFile || !o.itemId) return null;
  const lw = loadWalk({ ...o, sessionFile: o.sessionFile });
  if (!lw.ok) {
    if (lw.loaded.reason === "acp-mirror") o.onAcpMirrorDetected?.(lw.loaded.hid ?? null);
    return null;
  }
  const { loaded, active, walk } = lw,
    total = walk.steps.length;
  if (o.step !== undefined && (!Number.isInteger(o.step) || o.step < 1 || o.step > total))
    throw new RangeError("Step out of range");
  const target = o.step ?? total;
  if (!Number.isInteger(target) || target < 1 || target > total) return null;
  const d = buildItems(active, walk, target)?.items.find((x) => x.id === o.itemId);
  if (!d) return null;
  return {
    itemId: d.id,
    title: d.label,
    step: d.step,
    category: d.category,
    estimatedTokens: d.estimatedTokens,
    lineCount: d.lineCount,
    truncated: d.truncated,
    source: "pi-session",
    sessionKey: o.sessionId ?? loaded.hid,
    previewKind: d.previewKind,
    ...(d.language ? { language: d.language } : {}),
    content: d.content,
  };
}
