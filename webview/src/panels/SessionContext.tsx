import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import type {
  ContextCategoryId as CatId,
  ContextPreviewKind as PrevKind,
  SessionContextBrowser as Brw,
  SessionContextBrowserItem as BrIt,
  SessionContextEpoch as Epoch,
  SessionContextItemBody as ItBd,
  SessionContextResponse as Resp,
  SessionContextStep as Stp,
} from "../../../shared/session-context";
import type { AgentInfo } from "../domain/client";
import { copyText } from "../ui/clipboard";
import { formatDuration, formatMessageTime, formatRunTime } from "../ui/format";
import { highlightTree } from "../ui/highlight";
import { SegmentedControl } from "../ui/SegmentedControl";
import { PHONE } from "../ui/viewportFacts";
import "./SessionContext.css";

/** The webview-side runtime agent shape (mirrors the service AgentRuntimeInfo). */
export type AgentRuntimeInfo = AgentInfo;

export interface SessionContextProps {
  workspaceId: string;
  connected: boolean;
  agents: readonly AgentRuntimeInfo[];
  maximized: boolean;
}

const CATS: CatId[] = ["system", "schema", "user", "assistant", "tool"];
const CAT_SET = new Set<string>(CATS);
const EVENT_SET = new Set(["compact", "edit", "model"]);
const catCol = (id: CatId) => `var(--cat-${id})`;
// Event badge tuple: [color, soft background, glyph, glyph size, glyph weight].
const EVENT_BADGE = {
  compact: ["var(--error)", "var(--error-soft)", "✂", 9.5, undefined],
  edit: ["var(--warning)", "var(--warning-soft)", "E", 8.5, 700],
  model: ["var(--accent-text)", "var(--accent-soft)", "M", 8.5, 700],
} as const;
const SCOPE_BADGE = {
  compact: { cls: "ctx-sd-delta neg", text: "✂ compaction" },
  edit: { cls: "ctx-sd-delta warn", text: "E context_edit" },
  model: { cls: "ctx-step-match-pill", text: "M model switch" },
} as const;
function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = typeof window !== "undefined" ? window.matchMedia?.(query) : undefined;
      mq?.addEventListener?.("change", cb);
      return () => mq?.removeEventListener?.("change", cb);
    },
    () => typeof window !== "undefined" && window.matchMedia?.(query).matches === true,
    () => false,
  );
}

const HL = 120_000;
const MXL = 2000;
const PT = 24;
const PB = 30;
const MP = 18;
const TL_BASIS: Record<string, string> = {
  "acp-transcript": "Measured prompt · native transcript",
  "acp-usage-fallback": "Measured prompt · ledger fallback",
  pi: "Measured prompt · 5-category stack",
};
const GS = { stroke: "var(--border)", strokeWidth: 1 } as const;
const AX = { fontSize: 9.5, fill: "var(--text-muted)" } as const;
const ACC = "var(--accent-text)";

function fmtTok(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return `${parseFloat((n / 1e9).toFixed(2))}B`;
  if (a >= 1e6) return `${parseFloat((n / 1e6).toFixed(1))}M`;
  if (a >= 1e3) return `${parseFloat((n / 1e3).toFixed(1))}k`;
  return String(Math.round(n));
}
function fmtDelta(n: number | null): string {
  return n === null ? "—" : n > 0 ? `+${fmtTok(n)}` : fmtTok(n);
}
function fmtClock(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function fmtEpochLabel(epoch: Epoch): string {
  if (epoch.current) return "Current context";
  if (epoch.clearedAt === null) return "Before clear · —";
  const at = new Date(epoch.clearedAt);
  const now = new Date();
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  const clock = fmtClock(epoch.clearedAt);
  const day = at.toLocaleDateString([], { month: "short", day: "numeric" });
  return `Before clear · ${sameDay ? clock : `${day}, ${clock}`}`;
}
function fmtEpochLabels(epochs: readonly Epoch[]): string[] {
  const labels = epochs.map(fmtEpochLabel);
  return labels.map((label, index) => {
    if (epochs[index]?.current || labels.indexOf(label) === labels.lastIndexOf(label)) return label;
    const ordinal = labels.slice(0, index).filter((other) => other === label).length + 1;
    return `${label} · ${ordinal}`;
  });
}
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
function pctText(v: number, d: number): string | null {
  return d <= 0 ? null : `${((v / d) * 100).toFixed(1)}%`;
}
function diffCls(line: string): string {
  if (line.startsWith("@@")) return " ctx-diff-hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) return " ctx-diff-add";
  if (line.startsWith("-") && !line.startsWith("---")) return " ctx-diff-del";
  return /^(diff |---|\+\+\+|index )/.test(line) ? " ctx-diff-hdr" : "";
}
const HL_ALIAS = new Map<string, string>([
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["html", "xml"],
  ["toml", "ini"],
]);

function CodeLines({ text, kind, language }: { text: string; kind: PrevKind; language?: string }) {
  const rawLines = useMemo(() => (text ? text.split("\n", MXL + 1) : []), [text]);
  const exceeds = rawLines.length > MXL;
  const highlighted = useMemo((): ReactNode[] | null => {
    if (exceeds || text.length > HL) return null;
    const rawLang = kind === "diff" ? "diff" : language;
    const lang = rawLang ? (HL_ALIAS.get(rawLang) ?? rawLang) : undefined;
    if (!lang) return null;
    return rawLines.map((line) => {
      const tree = highlightTree(lang, line);
      return tree ? (toJsxRuntime(tree, { Fragment, jsx, jsxs }) as ReactNode) : line;
    });
  }, [text, kind, language, rawLines, exceeds]);
  if (exceeds) return <pre className="ctx-code-box ctx-code-plain">{text}</pre>;
  return (
    <div className="ctx-code-box hljs">
      {rawLines.map((line, i) => (
        <div key={i} className={`ctx-code-line${kind === "diff" ? diffCls(line) : ""}`}>
          <span className="ctx-code-ln">{i + 1}</span>
          <span className="ctx-code-text">{highlighted ? highlighted[i] : line || " "}</span>
        </div>
      ))}
    </div>
  );
}

interface RawSt {
  item: BrIt;
  step: number;
  body: ItBd | null;
  loading: boolean;
  error: string | null;
  sourceChanged?: boolean;
}
type SelSt = { step: number | null; turn: number | null; org: number | null };

function scrTo(el: HTMLElement, left: number) {
  const red =
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (typeof el.scrollTo === "function") el.scrollTo({ left, behavior: red ? "auto" : "smooth" });
  else el.scrollLeft = left;
}
function trackX(i: number, n: number, cw: number): number {
  return 4 + i * ((Math.max(cw || 600, n * MP + 8) - 8) / n);
}
// T: centered-baseline SVG text. R: plain SVG rect (w/h/f/o short props).
function T(p: React.SVGProps<SVGTextElement>) {
  return <text dominantBaseline="central" textAnchor="middle" {...p} />;
}
type RP = {
  w: number;
  h: number;
  f?: string;
  o?: number;
  cls?: string;
} & React.SVGProps<SVGRectElement>;
function R({ w, h, f, o, cls, ...p }: RP) {
  return <rect width={w} height={h} fill={f} opacity={o} className={cls} {...p} />;
}
function C(p: React.SVGProps<SVGCircleElement>) {
  return (
    <circle
      cx={46}
      cy={46}
      r={38}
      fill="none"
      strokeWidth={8.5}
      transform="rotate(-90 46 46)"
      {...p}
    />
  );
}
type CtlRef = { current: AbortController | null };
function startCtl(r: CtlRef): AbortController {
  r.current?.abort();
  const ctl = new AbortController();
  r.current = ctl;
  return ctl;
}
function stopCtl(r: CtlRef) {
  r.current?.abort();
  r.current = null;
}
type AxisP = { w: number; x: number; a: "start" | "end"; h: number; ls: string[] };
function Axis({ w, x, a, h, ls }: AxisP) {
  const ph = h - PT - PB;
  return (
    <svg className="ctx-tl-axis" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      {ls.map((l, i) => (
        <T key={i} x={x} y={PT + ph * (1 - i / 2)} textAnchor={a} {...AX}>
          {l}
        </T>
      ))}
    </svg>
  );
}

// One structural guard per payload: fields the UI renders, step/category
// shapes, browser/item structure, and status/source enums. Range checks stay
// at call sites (initial/step reject vs. load-older session-changed differ).
const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isStr = (v: unknown): v is string => typeof v === "string";
const numOrNull = (v: unknown): boolean => v === null || isNum(v);
const strOrNull = (v: unknown): boolean => v === null || isStr(v);
const optStrOrNull = (v: unknown): boolean => v === undefined || strOrNull(v);
const fields = (r: Record<string, unknown>, ks: readonly string[], ok: (v: unknown) => boolean) =>
  ks.every((k) => ok(r[k]));
const STATUS_SET = new Set(["ok", "fallback", "unavailable"]);
const SOURCE_SET = new Set(["pi", "acp-transcript", "acp-usage-fallback", "codex", "none"]);
const PREVIEW_SET = new Set(["text", "diff", "code"]);
const ITEM_SRC_SET = new Set(["pi-session", "acp-transcript-full", "acp-transcript"]);
const STEP_NUMNULL = ["timestamp", "promptTokens", "deltaTokens", "durationMs"];
const STEP_STR = ["userSummary", "toolSummary", "replySummary"];
const outOfRange = (steps: readonly Stp[], total: number) =>
  steps.some((s, i) => s.step < 1 || s.step > total || (i > 0 && s.step <= steps[i - 1].step));

function validResp(b: unknown): b is Resp {
  if (!isRec(b)) return false;
  const { timeline: tl, summary: sm, timing: tm, browser: br } = b;
  if (!isRec(tl) || !isRec(sm) || !isRec(tm)) return false;
  if (!Array.isArray(b.agents) || !Array.isArray(tl.steps)) return false;
  if (!STATUS_SET.has(b.status as string) || !SOURCE_SET.has(b.sourceKind as string)) return false;
  if (!isBool(b.partial) || !(b.statusReason === undefined || isStr(b.statusReason))) return false;
  if (!fields(b, ["sessionKey", "logicalSessionKey"], optStrOrNull)) return false;
  if (!isInt(b.clearCount) || b.clearCount < 0 || !isStr(b.selectedEpochId)) return false;
  if (!b.selectedEpochId || !Array.isArray(b.epochs)) return false;
  if (!isInt(b.retiredSessionsLimit) || b.retiredSessionsLimit < 0) return false;
  if (
    !b.epochs.every(
      (epoch) =>
        isRec(epoch) &&
        isStr(epoch.id) &&
        epoch.id.length > 0 &&
        isBool(epoch.current) &&
        (epoch.backend === "pi" || epoch.backend === "codex") &&
        strOrNull(epoch.model) &&
        numOrNull(epoch.clearedAt) &&
        numOrNull(epoch.lastPromptTokens),
    )
  )
    return false;
  if (!isInt(tl.totalSteps) || tl.totalSteps < 0 || !isBool(tl.hasOlder)) return false;
  if (!isNum(tl.olderCount) || !(tl.nextBeforeStep === null || isInt(tl.nextBeforeStep)))
    return false;
  for (const s of tl.steps) {
    if (!isRec(s) || !isInt(s.step) || !(s.turn === null || isInt(s.turn))) return false;
    if (!fields(s, STEP_NUMNULL, numOrNull) || !fields(s, STEP_STR, isStr)) return false;
    if (!strOrNull(s.toolName) || !isNum(s.unestimatedTokens)) return false;
    if (!(s.event === null || EVENT_SET.has(s.event as string))) return false;
    if (!Array.isArray(s.categories)) return false;
    if (!s.categories.every((c) => isRec(c) && isNum(c.tokens))) return false;
  }
  if (!isBool(tm.available) || !["3-part", "2-part", "none"].includes(tm.mode as string))
    return false;
  if (!numOrNull(tm.compactionMs) || !isInt(tm.compactionRuns) || tm.compactionRuns < 0)
    return false;
  if (br === null) return true;
  if (!isRec(br) || !isInt(br.step) || br.step < 1 || !isBool(br.isLive)) return false;
  if (!numOrNull(br.measuredPromptTokens)) return false;
  if (!fields(br, ["estimatedTotalTokens", "unestimatedTokens"], isNum)) return false;
  return (
    Array.isArray(br.categories) &&
    br.categories.every(
      (c) =>
        isRec(c) &&
        CAT_SET.has(c.id as string) &&
        isStr(c.name) &&
        isNum(c.estimatedTokens) &&
        isBool(c.recorded) &&
        Array.isArray(c.items) &&
        c.items.every(
          (it) =>
            isRec(it) &&
            isStr(it.label) &&
            isStr(it.tag) &&
            isStr(it.preview) &&
            isNum(it.estimatedTokens),
        ),
    )
  );
}

function validItem(b: unknown): b is ItBd {
  if (!isRec(b) || !isStr(b.itemId) || !b.itemId.length) return false;
  if (!isStr(b.title) || !isStr(b.content) || !isNum(b.step)) return false;
  if (!CAT_SET.has(b.category as string)) return false;
  if (!fields(b, ["estimatedTokens", "lineCount"], isNum) || !isBool(b.truncated)) return false;
  return (
    ITEM_SRC_SET.has(b.source as string) &&
    PREVIEW_SET.has(b.previewKind as string) &&
    (b.language === undefined || isStr(b.language)) &&
    optStrOrNull(b.sessionKey)
  );
}

// Shared fetch+validate; a 400 step_out_of_range surfaces as STEP_OUT_OF_RANGE
// so callers can offer Refresh (not Retry).
async function fetchResp(url: string, signal: AbortSignal, item = false): Promise<Resp | ItBd> {
  const r = await fetch(url, { signal, cache: "no-store" });
  if (!r.ok) {
    if (r.status === 400) {
      try {
        const b: unknown = await r.json();
        if (isRec(b) && (b.code === "step_out_of_range" || b.error === "Step out of range"))
          throw new Error("STEP_OUT_OF_RANGE");
      } catch (e) {
        if (e instanceof Error && e.message === "STEP_OUT_OF_RANGE") throw e;
      }
    }
    throw new Error(`HTTP ${r.status}`);
  }
  const b: unknown = await r.json();
  if (item ? validItem(b) : validResp(b)) return b as Resp | ItBd;
  throw new Error(item ? "Invalid item payload" : "Invalid snapshot payload");
}

type Idn = Pick<Resp, "sourceKind" | "sessionKey" | "logicalSessionKey">;
const idOf = ({ sourceKind, sessionKey, logicalSessionKey }: Idn): Idn => ({
  sourceKind,
  sessionKey,
  logicalSessionKey,
});
const neKey = (v: string | null | undefined): string | null =>
  typeof v === "string" && v.length > 0 ? v : null;
function keyMismatch(exp: string | null | undefined, inc: string | null | undefined): boolean {
  return neKey(exp) !== null ? inc !== exp : neKey(inc) !== null;
}
function sameSession(prev: Idn, b: Resp): boolean {
  const pi = neKey(prev.logicalSessionKey) ?? neKey(prev.sessionKey);
  const ni = neKey(b.logicalSessionKey) ?? neKey(b.sessionKey);
  if (pi && ni) return pi === ni;
  if (pi && (b.logicalSessionKey === null || b.sessionKey === null)) return b.partial;
  if (!pi && ni) return false;
  return (
    b.partial ||
    b.sourceKind === prev.sourceKind ||
    (prev.sourceKind === "acp-transcript" &&
      (b.sourceKind === "pi" || b.sourceKind === "acp-usage-fallback"))
  );
}

// Snapshot range/browser consistency for initial (want=undefined, with the
// working-browser preservation check) and per-step loads.
function snapErr(body: Resp, work: Idn | null, want?: number): string | null {
  const steps = body.timeline.steps;
  if (outOfRange(steps, body.timeline.totalSteps)) return "Invalid snapshot payload";
  if (want !== undefined) {
    if (!body.browser) return "Snapshot unavailable";
    const bs = body.browser.step;
    return bs === want && bs <= body.timeline.totalSteps ? null : "Snapshot step mismatch";
  }
  const last = steps.at(-1)?.step ?? null;
  if (
    (body.status === "ok" || body.status === "fallback") &&
    body.timeline.totalSteps > 0 &&
    last === null
  )
    return "Snapshot unavailable";
  if (work && (body.partial || body.status === "unavailable") && sameSession(work, body))
    return "Snapshot unavailable";
  if (body.status === "ok" && body.browser && body.browser.step !== last)
    return "Snapshot step mismatch";
  if (body.status === "ok" && !body.browser && last !== null && !body.partial)
    return "Snapshot unavailable";
  return null;
}

function SecHead({ t, s, r, sc }: { t: string; s?: ReactNode; r?: ReactNode; sc?: string }) {
  const ttl = <span className="ctx-sec-title">{t}</span>;
  return (
    <div className="ctx-sec-head">
      {s ? (
        <div className="ctx-sec-title-group">
          {ttl}
          <span className={sc ?? "ctx-sec-sub ctx-tnum"}>{s}</span>
        </div>
      ) : (
        ttl
      )}
      {r}
    </div>
  );
}
type BtnP = { c: ReactNode; onClick: () => void; d?: boolean; cls?: string };
function Btn({ c, onClick, d, cls }: BtnP) {
  return (
    <button type="button" className={cls ?? "panel-btn"} disabled={d} onClick={onClick}>
      {c}
    </button>
  );
}
function Note({ role, children }: { role?: "alert" | "status"; children: ReactNode }) {
  return (
    <div className="ctx-browser-note" role={role}>
      {children}
    </div>
  );
}
function ErrBar(p: { msg: string; action: string; onAction: () => void; cls?: string }) {
  return (
    <div className={p.cls ?? "ctx-browser-note"} role="alert">
      <span>{p.msg}</span>
      <Btn c={p.action} onClick={p.onAction} />
    </div>
  );
}

type Buck = { name: string; ms: number; color: string; sub: string };
type TopP = { sm: Resp["summary"]; tm: Resp["timing"]; showT: boolean; cw: number | null };
const CB = { fontSize: 12, fill: "var(--text-strong)", fontWeight: 700 } as const;
const CT = { fontSize: 9, fill: "var(--text-muted)" } as const;
function TopCards({ sm, tm, showT, cw }: TopP) {
  const hitPct = sm.cacheHitRate != null ? `${(sm.cacheHitRate * 100).toFixed(1)}%` : null;
  const heroSuf =
    cw == null
      ? ""
      : sm.livePromptTokens != null
        ? ` / ${fmtTok(cw)} (${pctText(sm.livePromptTokens, cw) ?? "—"})`
        : ` / ${fmtTok(cw)}`;
  const seg = (v: number, c: string, l: string) => ({ v, c, t: `${l}: ${fmtTok(v)}` });
  const segs = [
    seg(sm.cumulativeInput, "var(--usage-input)", "Uncached input"),
    seg(sm.cumulativeCacheRead, "var(--usage-cacheRead)", "Cache read"),
    ...(sm.cumulativeCacheWrite > 0
      ? [seg(sm.cumulativeCacheWrite, "var(--usage-cacheWrite)", "Cache write")]
      : []),
    seg(sm.cumulativeOutput, "var(--usage-output)", "Output"),
  ];
  const pk = sm.peakPromptTokens !== null ? fmtTok(sm.peakPromptTokens) : "—";
  const pkS =
    sm.peakPromptTokens !== null && cw != null
      ? `${pctText(sm.peakPromptTokens, cw) ?? "—"} window`
      : "—";
  const evTxt = `${sm.compactionCount} ✂ · ${sm.contextEditCount} E`;
  const evSub =
    sm.compactionCount > 0 ? "compacted" : sm.contextEditCount > 0 ? "pruned" : "clean run";
  const uo = fmtTok(sm.cumulativeInput + sm.cumulativeCacheWrite + sm.cumulativeOutput);
  const tiles = [
    ["var(--usage-cacheRead)", "Cache read", fmtTok(sm.cumulativeCacheRead), hitPct ?? "—"],
    ["var(--usage-input)", "Uncached + Out", uo, `${fmtTok(sm.cumulativeOutput)} out`],
    ["var(--cat-tool)", "Peak prompt", pk, pkS],
    ["var(--error)", "Context events", evTxt, evSub, "ctx-tile-sub"],
  ] as const;
  const bk = (name: string, ms: number, color: string, calls?: number, unit?: string): Buck => {
    const sub = unit ? `${formatDuration(ms)} · ${calls} ${unit}` : formatDuration(ms);
    return { name, ms, color, sub };
  };
  const bucks: Buck[] = [];
  const compactionMs =
    tm.compactionRuns > 0 && (tm.compactionMs ?? 0) > 0 ? (tm.compactionMs ?? 0) : 0;
  if (tm.mode === "3-part") {
    if (tm.ttftMs !== null)
      bucks.push(bk("TTFT", tm.ttftMs, "var(--timing-ttft)", tm.ttftCalls, "calls"));
    if (tm.decodeMs !== null)
      bucks.push(bk("Model (Decode)", tm.decodeMs, "var(--timing-model)", tm.decodeCalls, "calls"));
    const uns = Math.max(
      0,
      tm.totalActiveMs - (tm.ttftMs ?? 0) - (tm.decodeMs ?? 0) - tm.toolMs - compactionMs,
    );
    if (uns > 0) bucks.push(bk("Model (unsplit)", uns, "var(--cat-unest)"));
  } else if (tm.mode === "2-part" && tm.decodeMs !== null) {
    bucks.push(bk("Model", tm.decodeMs, "var(--timing-model)", tm.decodeCalls, "calls"));
  }
  bucks.push(bk("Tool runs", tm.toolMs, "var(--timing-tool)", tm.toolRuns, "runs"));
  if (compactionMs > 0)
    bucks.push(
      bk(
        "Compaction",
        compactionMs,
        "var(--timing-compaction)",
        tm.compactionRuns,
        tm.compactionRuns === 1 ? "run" : "runs",
      ),
    );
  const tCalls = tm.mode === "3-part" ? tm.ttftCalls || tm.decodeCalls : tm.decodeCalls;
  const dTot = tm.totalActiveMs;
  const durLabel = formatDuration(dTot);
  const durFont = durLabel.length <= 5 ? 12 : durLabel.length <= 7 ? 10.5 : 9.5;
  const circ = 2 * Math.PI * 38;
  let off = 0;
  const arcs = bucks.map((b) => {
    const len = dTot > 0 ? (b.ms / dTot) * circ : 0;
    const arc = { b, len, off };
    off += len;
    return arc;
  });
  const donut = (
    <svg width={92} height={92} viewBox="0 0 92 92" role="img" aria-label="Active time breakdown">
      <C stroke="var(--border)" strokeWidth={8.5} />
      {arcs.map((a, i) => {
        const d = `${a.len.toFixed(1)} ${(circ - a.len).toFixed(1)}`;
        const o2 = (-a.off).toFixed(1);
        return (
          <C
            key={i}
            data-bucket={a.b.name}
            stroke={a.b.color}
            strokeDasharray={d}
            strokeDashoffset={o2}
          />
        );
      })}
      <T x={46} y={41.5} {...CB} fontSize={durFont}>
        {durLabel}
      </T>
      <T x={46} y={54.5} {...CT}>
        Active
      </T>
    </svg>
  );
  return (
    <div className="ctx-split ctx-top">
      <section className="ctx-pane" aria-label="Session tokens">
        <SecHead
          t="Session Tokens"
          s={
            <>
              {sm.totalSteps} steps{showT ? ` · ${sm.totalTurns} turns` : ""}
            </>
          }
          r={hitPct && <span className="ctx-sec-sub ctx-tnum">Cache hit {hitPct}</span>}
        />
        <div className="ctx-hero">
          <div>
            <span className="ctx-hero-num ctx-tnum">{fmtTok(sm.cumulativeTotal)}</span>
            <span className="ctx-hero-cap ctx-tnum">cumulative total</span>
          </div>
          <div className="ctx-hero-right ctx-tnum">
            <strong>{sm.livePromptTokens !== null ? fmtTok(sm.livePromptTokens) : "—"}</strong>
            {heroSuf}
          </div>
        </div>
        <div className="ctx-meter" aria-hidden="true">
          {sm.cumulativeTotal > 0 &&
            segs.map(({ v, c, t }) => (
              <span
                key={t}
                className="ctx-meter-seg"
                style={{ width: `${(v / sm.cumulativeTotal) * 100}%`, background: c }}
                title={t}
              />
            ))}
        </div>
        <div className="ctx-tile-strip">
          {tiles.map(([c, n, v, s, cls]) => (
            <div key={n} className="ctx-tile" style={{ borderLeftColor: c }}>
              <span className="ctx-tile-name">{n}</span>
              <span className="ctx-tile-val ctx-tnum">{v}</span>
              <span className={cls ?? "ctx-tile-sub ctx-tnum"}>{s}</span>
            </div>
          ))}
        </div>
      </section>
      <section className="ctx-pane" aria-label="Timing stats">
        <SecHead
          t="Timing Stats"
          s={
            tm.available
              ? `Observed · ${tCalls} calls · ${tm.toolRuns} tools`
              : "Observed timing unavailable"
          }
          r={
            <span
              className="ctx-sec-sub ctx-tnum ctx-tps"
              title={tm.tpsBasis ? `Basis: ${tm.tpsBasis}` : undefined}
            >
              {tm.tps !== null ? `TPS ${Math.round(tm.tps)} tok/s` : "TPS —"}
            </span>
          }
        />
        {!tm.available ? (
          <div className="ctx-honest-empty">
            <span>No observed timing for this session.</span>
            <span>Prompt &amp; context breakdown remain available below.</span>
          </div>
        ) : (
          <div className="ctx-timing-wrap">
            <div className="ctx-timing-mid">
              <div className="ctx-donut-box">{donut}</div>
              <div className="ctx-timing-grid">
                {bucks.map((b) => (
                  <div key={b.name} className="ctx-tg-row">
                    <span className="ctx-tg-dot" style={{ background: b.color }} />
                    <span className="ctx-tg-name" title={b.name}>
                      {b.name}
                    </span>
                    <span className="ctx-tg-sub ctx-tnum" title={b.sub}>
                      {b.sub}
                    </span>
                    <span className="ctx-tg-pct ctx-tnum">{pctText(b.ms, dTot) ?? "—"}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

const INIT_FL = {
  loading: true,
  ldErr: null as string | null,
  ldOld: false,
  oldErr: null as string | null,
  oldChg: false,
  failTgt: null as number | null,
  brLd: false,
  brErr: null as string | null,
  brChg: false,
  tick: 0,
};

export function SessionContext({ workspaceId, connected, agents, maximized }: SessionContextProps) {
  const [agentId, setAgentId] = useState<string | null>(null);
  const [prev, setPrev] = useState({ connected, agents, reloadTick: 0 });
  const stale = agentId !== null && !agents.some((a) => a.id === agentId);
  const defId = agents.find((a) => a.isDefault)?.id ?? agents[0]?.id ?? null;
  const insp = stale ? defId : (agentId ?? defId);
  if (prev.connected !== connected || prev.agents !== agents) {
    const pa = insp !== null ? prev.agents.find((a) => a.id === insp) : undefined;
    const ca = insp !== null ? agents.find((a) => a.id === insp) : undefined;
    const refresh = connected && (!prev.connected || Boolean(pa?.busy && ca && !ca.busy));
    setPrev({ connected, agents, reloadTick: prev.reloadTick + (refresh ? 1 : 0) });
  }
  if (stale) setAgentId(null);
  const effAgent = stale ? null : agentId;
  const effAgentR = useRef<string | null>(null);
  effAgentR.current = effAgent;

  const [data, setData] = useState<Resp | null>(null);
  const [browser, setBrowser] = useState<Brw | null>(null);
  const [fl, setFl] = useState(INIT_FL);
  const setF = (pt: Partial<typeof INIT_FL>) => setFl((p) => ({ ...p, ...pt }));
  const [sel, setSel] = useState<SelSt>({ step: null, turn: null, org: null });
  const [showDur, setShowDur] = useState(true);
  const [expId, setExpId] = useState<string | null>(null);
  const [openCats, setOpenCats] = useState<string[]>(["tool"]);
  const [tSearch, setTSearch] = useState("");
  const [tSort, setTSort] = useState<"size" | "time">("size");
  const [raw, setRaw] = useState<RawSt | null>(null);
  const [copied, setCopied] = useState(false);
  const [tip, setTip] = useState<{ step: number; left: number } | null>(null);
  const failTgtR = useRef<number | null>(null);
  const failOwnR = useRef<"step" | "it" | null>(null);
  const scrR = useRef<HTMLDivElement>(null);
  const wrapR = useRef<HTMLDivElement>(null);
  const isPhone = useMedia(PHONE);
  const desktopMax = maximized && !isPhone;
  const [tlBox, setTlBox] = useState({ scrollW: 0, wrapH: 0 });
  const brCache = useRef(new Map<number, Brw>());
  const workR = useRef<Idn | null>(null);
  const lastResR = useRef<string | null>(null);
  const lastRunR = useRef({ ws: "", tick: -1, reload: -1, epoch: "current" });
  const genR = useRef(0);
  const prevKey = useRef<string | null>(null);
  const stepReq = useRef(0);
  const stepAb = useRef<AbortController | null>(null);
  const olderAb = useRef<AbortController | null>(null);
  const olderReq = useRef(0);
  const revOwn = useRef<"step" | "it" | null>(null);
  const rawAb = useRef<AbortController | null>(null);
  const copyTm = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendOld = useRef<{ left: number; width: number } | null>(null);
  const pendRev = useRef<number | null>(null);
  const stepsR = useRef<readonly Stp[]>([]);
  const initR = useRef(false);
  const ctxUrl = useCallback(
    (params: readonly (readonly [string, string])[], item = false) => {
      const qs = params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
      const base = `api/workspaces/${encodeURIComponent(workspaceId)}/context${item ? "/item" : ""}`;
      return qs ? `${base}?${qs}` : base;
    },
    [workspaceId],
  );
  const resAgent = effAgent ?? defId;
  const epochScope = `${workspaceId}:${resAgent ?? ""}`;
  const [epochChoice, setEpochChoice] = useState({ scope: "", id: "current" });
  const selectedEpochId = epochChoice.scope === epochScope ? epochChoice.id : "current";
  const epochParams: readonly (readonly [string, string])[] =
    selectedEpochId === "current" ? [] : [["epochId", selectedEpochId]];
  function changeAgent(next: string) {
    setAgentId(next);
    setEpochChoice({ scope: `${workspaceId}:${next}`, id: "current" });
  }
  const effId =
    effAgent ??
    (data?.selectedAgentId && agents.some((a) => a.id === data.selectedAgentId)
      ? data.selectedAgentId
      : defId);
  const aParams: readonly (readonly [string, string])[] = effId ? [["agentId", effId]] : [];
  const reqParams: readonly (readonly [string, string])[] = [...aParams, ...epochParams];

  function abortSecondary() {
    stopCtl(olderAb);
    stopCtl(stepAb);
    stopCtl(rawAb);
  }
  function clearFail() {
    failTgtR.current = null;
    failOwnR.current = null;
    setF({ failTgt: null, oldErr: null, oldChg: false });
  }
  function resetPending() {
    clearFail();
    setF({ ldOld: false, brLd: false, brErr: null, brChg: false });
    pendOld.current = null;
    pendRev.current = null;
  }

  useEffect(() => {
    const lr = lastRunR.current;
    if (lr.ws !== workspaceId) lastResR.current = null;
    // Agents list emptied and restored to the already-loaded default: keep the
    // current snapshot (and any raw viewer) instead of resetting and refetching.
    if (
      effAgentR.current === null &&
      resAgent !== null &&
      resAgent === lastResR.current &&
      lr.ws === workspaceId &&
      lr.tick === fl.tick &&
      lr.reload === prev.reloadTick &&
      lr.epoch === selectedEpochId
    )
      return;
    lastRunR.current = {
      ws: workspaceId,
      tick: fl.tick,
      reload: prev.reloadTick,
      epoch: selectedEpochId,
    };
    const g = ++genR.current;
    const ctl = new AbortController();
    abortSecondary();
    setRaw((p) => (p?.loading ? null : p));
    stepReq.current += 1;
    const key = `${workspaceId}:${resAgent ?? ""}:${selectedEpochId}`;
    if (prevKey.current !== null && prevKey.current !== key) {
      setData(null);
      setBrowser(null);
      workR.current = null;
      setRaw(null);
      brCache.current.clear();
      initR.current = false;
    }
    prevKey.current = key;
    setF({ loading: true, ldErr: null });
    resetPending();
    void (async () => {
      try {
        const url = ctxUrl([
          ...(resAgent ? ([["agentId", resAgent]] as const) : []),
          ...(selectedEpochId === "current" ? [] : ([["epochId", selectedEpochId]] as const)),
        ]);
        const body = (await fetchResp(url, ctl.signal)) as Resp;
        if (g !== genR.current || ctl.signal.aborted) return;
        const err = snapErr(body, workR.current);
        if (err) throw new Error(err);
        lastResR.current = body.selectedAgentId ?? resAgent;
        brCache.current.clear();
        stepReq.current += 1;
        olderReq.current += 1;
        abortSecondary();
        revOwn.current = null;
        resetPending();
        initR.current = false;
        setData(body);
        setBrowser(body.browser);
        workR.current = body.browser ? idOf(body) : null;
        if (body.browser) brCache.current.set(body.browser.step, body.browser);
        const initStep = body.browser?.step ?? body.timeline.steps.at(-1)?.step ?? null;
        setSel({ step: initStep, turn: null, org: null });
        setExpId(null);
        setRaw(null);
        setTSearch("");
        const oc = body.browser?.categories.some((c) => c.id === "tool")
          ? ["tool"]
          : body.browser?.categories[0]
            ? [body.browser.categories[0].id]
            : [];
        setOpenCats(oc);
      } catch (e) {
        if (g === genR.current && !ctl.signal.aborted) {
          if (selectedEpochId !== "current" && errText(e) === "HTTP 404") {
            // Another tab can evict a listed epoch. Return to Current so Retry
            // and the epoch picker cannot strand the panel on the stale ID.
            setEpochChoice({ scope: `${workspaceId}:${resAgent ?? ""}`, id: "current" });
          } else setF({ ldErr: errText(e) });
        }
      } finally {
        if (g === genR.current && !ctl.signal.aborted) setF({ loading: false });
      }
    })();
    return () => {
      ctl.abort();
      abortSecondary();
    };
  }, [workspaceId, resAgent, selectedEpochId, fl.tick, prev.reloadTick, ctxUrl]);

  const bump = () => setFl((p) => ({ ...p, tick: p.tick + 1 }));
  const steps = useMemo(() => data?.timeline.steps ?? [], [data?.timeline.steps]);
  stepsR.current = steps;

  useLayoutEffect(() => {
    const el = scrR.current;
    if (!el) return;
    if (data && !initR.current) {
      initR.current = true;
      el.scrollLeft = el.scrollWidth;
      return;
    }
    const rev = pendRev.current;
    if (rev !== null) {
      const idx = steps.findIndex((s) => s.step === rev);
      if (idx >= 0) {
        pendRev.current = null;
        pendOld.current = null;
        scrTo(el, Math.max(0, trackX(idx, steps.length, el.clientWidth) - el.clientWidth / 2));
        return;
      }
    }
    const pend = pendOld.current;
    if (pend) {
      el.scrollLeft = pend.left + (el.scrollWidth - pend.width);
      pendOld.current = null;
    }
  }, [steps, data]);

  useEffect(() => {
    const el = scrR.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [data]);

  useEffect(
    () => () => {
      clearTimeout(copyTm.current);
      abortSecondary();
    },
    [],
  );

  useLayoutEffect(() => {
    const scr = scrR.current;
    const wrap = desktopMax ? wrapR.current : null;
    if (!scr && !wrap) return;
    const measure = () => {
      const scrollW = scr ? Math.round(scr.clientWidth) : 0;
      const wrapH = wrap ? Math.round(wrap.clientHeight) : 0;
      setTlBox((prev) =>
        prev.scrollW === scrollW && prev.wrapH === wrapH ? prev : { scrollW, wrapH },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    if (scr) ro.observe(scr);
    if (wrap) ro.observe(wrap);
    return () => ro.disconnect();
  }, [data, desktopMax]);

  const viewW = tlBox.scrollW || scrR.current?.clientWidth || 600;
  const lastSt = steps.at(-1) ?? null;
  const selNum = sel.step ?? browser?.step ?? lastSt?.step ?? null;
  const selIdx = steps.findIndex((s) => s.step === selNum);
  const selRow: Stp | null = selIdx >= 0 ? steps[selIdx] : lastSt;
  const showDurEff = showDur && Boolean(data?.timing.available);
  const baseH = showDurEff ? 228 : 194;
  // In desktop maximized mode `.ctx-tl-wrap` flexes to fill the exact space left after
  // SecHead, legend, and pane padding (`flex: 1; min-height: 0; overflow: hidden`), so
  // sizing the chart to `wrapH` leaves only the pane's bottom padding with no feedback loop.
  const chartH = desktopMax && tlBox.wrapH > 0 ? Math.max(180, tlBox.wrapH) : baseH;
  const ch = chartH;
  const plotH = chartH - PT - PB;
  const base = PT + plotH;
  const maxP = Math.max(1000, ...steps.map((s) => s.promptTokens ?? 0));
  const maxDur = Math.max(5, ...steps.map((s) => (s.durationMs ? s.durationMs / 1000 : 0)));
  const innerW = Math.max(viewW, steps.length * MP + 8);
  const colW = steps.length ? (innerW - 8) / steps.length : innerW;
  const bw = Math.min(34, Math.max(8, colW * 0.7));
  const showT = data?.sourceKind !== "acp-usage-fallback";
  const tSpans: { turn: number; start: number; end: number }[] = [];
  if (showT) {
    steps.forEach((s, i) => {
      if (s.turn === null) return;
      const sp = tSpans.at(-1);
      if (sp && sp.turn === s.turn) sp.end = i;
      else tSpans.push({ turn: s.turn, start: i, end: i });
    });
  }
  const actTurn = showT ? (sel.turn ?? selRow?.turn ?? null) : null;
  const actSpan = actTurn !== null ? (tSpans.find((sp) => sp.turn === actTurn) ?? null) : null;
  const hasSch = steps.some((s) => s.categories.some((c) => c.id === "schema"));

  function scrStepIntoView(sn: number) {
    const el = scrR.current;
    const cur = stepsR.current;
    if (!el || cur.length === 0) return;
    const idx = cur.findIndex((s) => s.step === sn);
    if (idx < 0) return;
    const x = trackX(idx, cur.length, el.clientWidth);
    const w = Math.max(el.clientWidth || 600, cur.length * MP + 8);
    if (x < el.scrollLeft || x + (w - 8) / cur.length > el.scrollLeft + el.clientWidth) {
      scrTo(el, Math.max(0, x - el.clientWidth / 2));
    }
  }

  function cancelPend(own?: "step" | "it") {
    if (own === undefined || (failTgtR.current !== null && failOwnR.current === own)) clearFail();
    if (own !== undefined && revOwn.current !== own) return;
    pendRev.current = null;
    if (revOwn.current !== null) {
      stopCtl(olderAb);
      revOwn.current = null;
      olderReq.current += 1;
      setF({ ldOld: false });
    }
  }

  function loadOlder(tgt?: number, own: "step" | "it" = "it") {
    const tl = data?.timeline;
    if (!tl?.hasOlder || tl.nextBeforeStep === null) return;
    if (tgt === undefined && fl.ldOld) return;
    const expSrc = data?.sourceKind;
    const expKey = data?.sessionKey;
    const expFirst = tl.steps[0]?.step ?? tl.loadedRange?.firstStep ?? null;
    const expLast = tl.steps.at(-1)?.step ?? tl.loadedRange?.lastStep ?? null;
    clearFail();
    const g = genR.current;
    const rq = ++olderReq.current;
    revOwn.current = tgt !== undefined ? own : null;
    const ctl = startCtl(olderAb);
    const isCur = () => g === genR.current && rq === olderReq.current && !ctl.signal.aborted;
    pendOld.current = null;
    if (tgt !== undefined) pendRev.current = tgt;
    setF({ ldOld: true });
    void (async () => {
      try {
        let cur: number | null = tl.nextBeforeStep;
        let hm = tl.hasOlder;
        const coll: Stp[] = [];
        let latTl = tl;
        let maxObs = Math.max(tl.totalSteps, expLast ?? 0);
        while (hm && cur !== null) {
          const lim = tgt !== undefined ? Math.min(200, Math.max(60, cur - tgt)) : 60;
          const url = ctxUrl([...reqParams, ["beforeStep", String(cur)], ["limit", String(lim)]]);
          const body = (await fetchResp(url, ctl.signal)) as Resp;
          if (!isCur()) return;
          const reqCur = cur;
          const pg = body.timeline.steps;
          const chg = [
            body.sourceKind !== expSrc,
            body.status === "unavailable",
            keyMismatch(expKey, body.sessionKey),
            body.timeline.totalSteps < maxObs,
            body.timeline.totalSteps > 0 && pg.length === 0,
            expFirst !== null && pg.some((s) => s.step >= expFirst),
            pg.some((s) => s.step >= reqCur),
            outOfRange(pg, body.timeline.totalSteps),
          ].some(Boolean);
          if (chg) {
            pendOld.current = null;
            pendRev.current = null;
            clearFail();
            setF({ oldChg: true, oldErr: "Session source changed — refresh to reload" });
            return;
          }
          coll.unshift(...pg);
          latTl = body.timeline;
          maxObs = Math.max(maxObs, body.timeline.totalSteps);
          hm = body.timeline.hasOlder;
          cur = body.timeline.nextBeforeStep;
          if (cur === null || cur >= reqCur) break;
          if (tgt === undefined || pg.some((s) => s.step <= tgt) || pg.length === 0) break;
        }
        if (!isCur()) return;
        // Capture scroll just before prepending to preserve in-flight scrolling.
        if (tgt === undefined && pendRev.current === null) {
          const el = scrR.current;
          pendOld.current = el ? { left: el.scrollLeft, width: el.scrollWidth } : null;
        }
        setData((p) => {
          if (!p) return p;
          const seen = new Set(p.timeline.steps.map((s) => s.step));
          const m = [...coll.filter((s) => !seen.has(s.step)), ...p.timeline.steps];
          const lr = m.length ? { firstStep: m[0].step, lastStep: m.at(-1)!.step } : null;
          return { ...p, timeline: { ...latTl, steps: m, loadedRange: lr } };
        });
      } catch (e) {
        if (isCur()) {
          pendOld.current = null;
          pendRev.current = null;
          failTgtR.current = tgt ?? null;
          failOwnR.current = tgt !== undefined ? own : null;
          setF({ failTgt: tgt ?? null, oldErr: errText(e) });
        }
      } finally {
        if (isCur()) {
          revOwn.current = null;
          setF({ ldOld: false });
        }
      }
    })();
  }

  function revealStep(sn: number, own: "step" | "it") {
    if (steps.some((s) => s.step === sn)) scrStepIntoView(sn);
    else if (data?.timeline.hasOlder) {
      if (own === "it" && olderAb.current !== null && revOwn.current === "step") return;
      loadOlder(sn, own);
    }
  }

  function selectStep(sn: number, tb: number | null = null) {
    const rq = ++stepReq.current;
    stopCtl(stepAb);
    setSel({ step: sn, turn: tb, org: null });
    stopCtl(rawAb);
    setRaw(null);
    setTip(null);
    setF({ brChg: false });
    cancelPend();
    revealStep(sn, "step");
    if (data?.status === "fallback") {
      setBrowser(null);
      setF({ brLd: false, brErr: null });
      return;
    }
    const hit = brCache.current.get(sn);
    if (hit) {
      setExpId(null);
      if (workR.current === null && data) workR.current = idOf(data);
      setBrowser(hit);
      setF({ brLd: false, brErr: null });
      return;
    }
    const g = genR.current;
    const expSrc = data?.sourceKind;
    const expKey = data?.sessionKey;
    const ctl = startCtl(stepAb);
    setF({ brLd: true, brErr: null });
    void (async () => {
      try {
        const url = ctxUrl([...reqParams, ["step", String(sn)], ["browserOnly", "1"]]);
        const body = (await fetchResp(url, ctl.signal)) as Resp;
        if (g !== genR.current || rq !== stepReq.current || ctl.signal.aborted) return;
        if ((expSrc && body.sourceKind !== expSrc) || keyMismatch(expKey, body.sessionKey)) {
          setF({ brChg: true, brErr: "Session source changed — refresh to reload" });
          return;
        }
        const err = snapErr(body, null, sn);
        if (err) throw new Error(err);
        const br = body.browser;
        if (!br) return;
        brCache.current.set(sn, br);
        stopCtl(rawAb);
        setRaw(null);
        cancelPend("it");
        setSel((p) => ({ ...p, org: null }));
        setExpId(null);
        workR.current = idOf(body);
        setBrowser(br);
        if (stepsR.current.some((s) => s.step === sn)) scrStepIntoView(sn);
      } catch (e) {
        if (g !== genR.current || rq !== stepReq.current || ctl.signal.aborted) return;
        if (errText(e) === "STEP_OUT_OF_RANGE") {
          setF({ brChg: true, brErr: "Step is no longer in this session — refresh to reload" });
        } else setF({ brErr: errText(e) });
      } finally {
        if (g === genR.current && rq === stepReq.current) setF({ brLd: false });
      }
    })();
  }

  function toggleItem(it: BrIt) {
    cancelPend("it");
    if (expId === it.id) {
      setExpId(null);
      if (sel.org === it.step) setSel((p) => ({ ...p, org: null }));
      return;
    }
    setExpId(it.id);
    setOpenCats((p) => (p.includes(it.category) ? p : [...p, it.category]));
    setSel((p) => ({ ...p, org: it.step }));
    revealStep(it.step, "it");
  }

  function toggleCat(g: Brw["categories"][number]) {
    const open = openCats.includes(g.id);
    if (open && expId && g.items.some((i) => i.id === expId)) {
      cancelPend("it");
      setExpId(null);
      setSel((p) => ({ ...p, org: null }));
    }
    setOpenCats((p) => (open ? p.filter((c) => c !== g.id) : [...p, g.id]));
  }

  function openRaw(it: BrIt, stepOvr?: number) {
    const ctl = startCtl(rawAb);
    const g = genR.current;
    const expKey = data?.sessionKey;
    const tgt = stepOvr ?? browser?.step ?? selNum ?? it.step;
    setCopied(false);
    setRaw({ item: it, step: tgt, body: null, loading: true, error: null, sourceChanged: false });
    const patch = (pt: Partial<RawSt>) =>
      setRaw((p) => (p && p.item.id === it.id ? { ...p, ...pt } : p));
    const fail = (error: string, sourceChanged: boolean) =>
      patch({ body: null, loading: false, error, sourceChanged });
    void (async () => {
      try {
        const url = ctxUrl([...reqParams, ["itemId", it.id], ["step", String(tgt)]], true);
        const body = (await fetchResp(url, ctl.signal, true)) as ItBd;
        if (g !== genR.current || ctl.signal.aborted) return;
        if (body.itemId !== it.id) throw new Error("Item response mismatch");
        if (keyMismatch(expKey, body.sessionKey)) {
          fail("Session source changed — refresh to reload", true);
          return;
        }
        patch({ body, loading: false, error: null, sourceChanged: false });
      } catch (e) {
        if (g !== genR.current || ctl.signal.aborted) return;
        if (errText(e) === "STEP_OUT_OF_RANGE")
          fail("Step is no longer in this session — refresh to reload", true);
        else fail(errText(e), false);
      }
    })();
  }

  function copyRaw() {
    if (!raw?.body) return;
    void copyText(raw.body.content).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(copyTm.current);
      copyTm.current = setTimeout(() => setCopied(false), 1200);
    });
  }
  function backRaw() {
    stopCtl(rawAb);
    setRaw(null);
  }
  function retryRaw() {
    if (!raw) return;
    if (raw.sourceChanged) bump();
    else openRaw(raw.item, raw.step);
  }
  function showTip(s: Stp, e: React.MouseEvent<SVGRectElement>) {
    const w = wrapR.current;
    if (!w) return;
    const wr = w.getBoundingClientRect();
    const er = e.currentTarget.getBoundingClientRect();
    const left = Math.min(
      Math.max(48, er.left - wr.left + er.width / 2 - 95),
      Math.max(48, wr.width - 196),
    );
    setTip({ step: s.step, left });
  }
  function onTlKey(e: React.KeyboardEvent<HTMLDivElement>) {
    if (!steps.length) return;
    const cur = selIdx >= 0 ? selIdx : steps.length - 1;
    const d = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : null;
    const nx =
      d !== null ? cur + d : e.key === "Home" ? 0 : e.key === "End" ? steps.length - 1 : null;
    if (nx === null) return;
    e.preventDefault();
    const t = steps[Math.max(0, Math.min(steps.length - 1, nx))];
    if (t) selectStep(t.step);
  }

  const swOpts = agents.map((a) => {
    const m = data?.agents?.find((d) => d.id === a.id);
    const title = m ? `${m.backend} / ${m.model}` : a.model || undefined;
    return { id: a.id, name: a.name, title };
  });
  const swVal =
    [effAgent, data?.selectedAgentId].find((id) => id && swOpts.some((o) => o.id === id)) ??
    defId ??
    swOpts[0]?.id ??
    "";
  const modelMeta = data ? [data.model, data.channel].filter(Boolean).join(" · ") : "";
  const retiredCount = data?.epochs.filter((epoch) => !epoch.current).length ?? 0;
  const epochLabels = data ? fmtEpochLabels(data.epochs) : [];
  const clearCapped =
    data !== null &&
    (data.clearCount > data.retiredSessionsLimit ||
      (data.retiredSessionsLimit > 0 && retiredCount >= data.retiredSessionsLimit));
  const clearTitle = data
    ? clearCapped
      ? `${data.clearCount} context clears; only the ${data.retiredSessionsLimit} most recent retired epochs are retained.`
      : `${data.clearCount} context clears; counts below belong only to the selected epoch.`
    : "";
  const statusPill = data
    ? [data.partial ? "Partial" : null, data.status === "fallback" ? "Fallback" : null]
        .filter(Boolean)
        .join(" · ")
    : "";
  const sm = data?.summary ?? null;
  const tm = data?.timing ?? null;
  const effBr = browser ?? data?.browser ?? null;
  const scStep: Stp | null = effBr ? (steps.find((s) => s.step === effBr.step) ?? null) : selRow;
  const liveStep = !effBr?.isLive ? lastSt : null;
  const tlBasis = data?.timeline.hasOlder
    ? `Showing latest ${steps.length} of ${data.timeline.totalSteps} steps`
    : (TL_BASIS[data?.sourceKind ?? ""] ?? "Measured prompt");
  const durPts = steps
    .map((s, i) =>
      s.durationMs === null
        ? null
        : `${(4 + (i + 0.5) * colW).toFixed(1)},${(base - (s.durationMs / 1000 / maxDur) * plotH).toFixed(1)}`,
    )
    .filter(Boolean)
    .join(" ");
  const bandX = actSpan ? 4 + actSpan.start * colW : 0;
  const bandW = actSpan ? (actSpan.end - actSpan.start + 1) * colW : 0;
  const legendItems: [string, string][] = steps.some((s) => s.categories.some((c) => c.tokens > 0))
    ? [
        ["var(--cat-system)", hasSch ? "System" : "Host"],
        ...(hasSch ? ([["var(--cat-schema)", "Schemas"]] as [string, string][]) : []),
        ["var(--cat-user)", "User"],
        ["var(--cat-assistant)", "Assistant"],
        ["var(--cat-tool)", "Tool"],
        ["var(--cat-unest)", "Unest."],
      ]
    : [["var(--usage-input)", "Measured prompt"]];
  const tipStep = tip ? (steps.find((s) => s.step === tip.step) ?? null) : null;
  const tipRows: [string, string][] = tipStep
    ? [
        ["Measured prompt", tipStep.promptTokens !== null ? fmtTok(tipStep.promptTokens) : "—"],
        ["Net delta", fmtDelta(tipStep.deltaTokens)],
        [
          "Duration",
          tm?.available && tipStep.durationMs !== null ? formatRunTime(tipStep.durationMs) : "—",
        ],
      ]
    : [];
  function retryMain() {
    if (fl.oldChg) bump();
    else if (fl.oldErr) loadOlder(fl.failTgt ?? undefined, failOwnR.current ?? "it");
    else bump();
  }
  function retryBr() {
    if (fl.brChg) bump();
    else if (selNum !== null) selectStep(selNum, sel.turn);
  }
  const mainErrMsg = fl.oldErr
    ? `Could not load older steps: ${fl.oldErr}`
    : `Could not load session context: ${fl.ldErr}`;
  const brMsg = `Could not load step: ${fl.brErr}`;
  const unavailTxt = data?.statusReason ?? "Session context is unavailable for this agent.";

  const gridEls = [0, 0.5, 1].map((t) => {
    const y = base - plotH * t;
    return <line key={t} x1={0} x2={innerW} y1={y} y2={y} {...GS} />;
  });
  const barEls = steps.map((s, i) => {
    const cx = 4 + (i + 0.5) * colW;
    const x = cx - bw / 2;
    const pr = s.promptTokens ?? 0;
    const th = pr > 0 ? Math.max(2, (pr / maxP) * plotH) : 2;
    const isSel = s.step === selNum;
    const isOrg = sel.org !== null && s.step === sel.org;
    const op = isSel || isOrg ? 1 : 0.84;
    const byId = new Map(s.categories.map((c) => [c.id, c.tokens]));
    const unCol = s.categories.length === 0 && pr > 0 ? "var(--usage-input)" : "var(--cat-unest)";
    const parts: { id: string; tk: number; f: string }[] = CATS.map((id) => ({
      id,
      tk: byId.get(id) ?? 0,
      f: catCol(id),
    })).filter((p) => p.tk > 0);
    if (s.unestimatedTokens > 0) parts.push({ id: "unest", tk: s.unestimatedTokens, f: unCol });
    let yc = base;
    const bd = s.event ? EVENT_BADGE[s.event] : null;
    const dist = sel.org !== null && selNum !== null && sel.org !== selNum;
    const solid = isOrg || (isSel && !dist);
    const pw = s.step >= 100 ? 28 : 24;
    const py = Math.max(3, base - th - 17);
    const pf = solid ? ACC : "var(--bg-primary)";
    const tf = solid ? "var(--bg-primary)" : ACC;
    return (
      <Fragment key={`${s.step}-${i}`}>
        {parts.map((p) => {
          const h = pr > 0 ? Math.max(0.8, (p.tk / pr) * th) : 0;
          yc -= h;
          return <R key={p.id} x={x} y={yc} w={bw} h={h} f={p.f} o={op} />;
        })}
        {parts.length === 0 && <R x={x} y={base - th} w={bw} h={th} f={unCol} o={op} rx={1.5} />}
        {bd && (
          <g>
            <line
              x1={cx}
              y1={PT - 6}
              x2={cx}
              y2={base}
              stroke={bd[0]}
              strokeWidth={1.15}
              strokeDasharray="3 2"
            />
            <R x={cx - 8} y={3} w={16} h={15} rx={4} f={bd[1]} stroke={bd[0]} strokeWidth={0.9} />
            <T x={cx} y={10.5} fontSize={bd[3]} fill={bd[0]} fontWeight={bd[4]}>
              {bd[2]}
            </T>
          </g>
        )}
        {solid && (
          <R
            cls={isOrg ? "ctx-tl-origin-ring" : undefined}
            x={x - 1.5}
            y={base - th - 1.5}
            w={bw + 3}
            h={th + 3}
            f="none"
            stroke={ACC}
            strokeWidth={1.8}
            rx={3}
          />
        )}
        {(isOrg || isSel) && (
          <g>
            <R x={cx - pw / 2} y={py} w={pw} h={14} rx={3.5} f={pf} stroke={ACC} />
            <T x={cx} y={py + 7} fontSize={8.5} fill={tf} fontWeight={700}>
              S{s.step}
            </T>
          </g>
        )}
        <rect
          data-step={s.step}
          x={4 + i * colW}
          y={PT}
          width={colW}
          height={plotH}
          fill="transparent"
          className="ctx-tl-hit"
          onClick={() => selectStep(s.step)}
          onMouseLeave={() => setTip(null)}
          onMouseEnter={(e) => showTip(s, e)}
        />
      </Fragment>
    );
  });

  let turnLr = -Infinity;
  const turnEls = tSpans.map((sp, si) => {
    const x1 = 4 + sp.start * colW + 1.5;
    const w = Math.max(4, (sp.end - sp.start + 1) * colW - 3);
    const es = steps[sp.end];
    const nw = `T${sp.turn}`.length * 6.2 + 6;
    const show =
      si === tSpans.length - 1 ||
      selRow?.turn === sp.turn ||
      (w >= nw && x1 + w / 2 - nw / 2 > turnLr + 4);
    if (show) turnLr = x1 + w / 2 + nw / 2;
    const pick = () => {
      if (es) selectStep(es.step, sel.turn === sp.turn ? null : sp.turn);
    };
    return (
      <g
        key={`turn-${sp.turn}-${sp.start}`}
        className={`ctx-tl-turn-pill${selRow?.turn === sp.turn ? " active" : ""}`}
        onClick={pick}
      >
        <R x={x1} y={ch - 21} w={w} h={15} rx={3} f="var(--bg-tertiary)" stroke="var(--border)" />
        {show && (
          <T x={x1 + w / 2} y={ch - 13.5} fontSize={9.5} fill="var(--text-secondary)">
            T{sp.turn}
          </T>
        )}
      </g>
    );
  });

  const tipEl =
    tipStep && tip ? (
      <div className="ctx-tip ctx-tnum" style={{ left: tip.left, top: 8 }}>
        <div className="ctx-tip-head">
          <span>
            {showT && tipStep.turn !== null
              ? `Turn ${tipStep.turn} · Step ${tipStep.step}`
              : `Step ${tipStep.step}`}
          </span>
          <span>{tipStep.timestamp !== null ? formatMessageTime(tipStep.timestamp) : "—"}</span>
        </div>
        {tipRows.map(([l, v]) => (
          <div key={l} className="ctx-tip-row">
            <span>{l}</span>
            <strong>{v}</strong>
          </div>
        ))}
      </div>
    ) : null;
  const scCw = data?.contextWindow;
  const scDen = effBr ? (scCw ?? effBr.estimatedTotalTokens + effBr.unestimatedTokens) : 0;
  const scTitle = effBr
    ? `${effBr.isLive ? (selectedEpochId === "current" ? "Live · " : "Final · ") : ""}${scStep && showT && scStep.turn !== null ? `Turn ${scStep.turn} · ` : ""}Step ${scStep?.step ?? effBr.step}`
    : "";
  const scMain = !effBr
    ? "—"
    : effBr.measuredPromptTokens !== null
      ? fmtTok(effBr.measuredPromptTokens)
      : scStep?.promptTokens != null
        ? fmtTok(scStep.promptTokens)
        : "—";
  const scSuf =
    effBr && scCw != null && effBr.measuredPromptTokens !== null
      ? ` / ${fmtTok(scCw)} tokens · ${pctText(effBr.measuredPromptTokens, scCw) ?? "—"}`
      : "";
  const scopeRows: [string, ReactNode][] = scStep
    ? [
        ["User", scStep.userSummary || "—"],
        [
          "Tool",
          <>
            {scStep.toolName ? <code>{scStep.toolName} </code> : null}
            {scStep.toolSummary || "—"}
          </>,
        ],
        ["Reply", scStep.replySummary || "—"],
      ]
    : [];
  const durTxt = scStep?.durationMs != null ? formatRunTime(scStep.durationMs) : "—";
  const timeTxt = scStep?.timestamp != null ? formatMessageTime(scStep.timestamp) : "";
  const deltaCls = `ctx-sd-delta ctx-tnum${scStep?.deltaTokens == null ? "" : scStep.deltaTokens < 0 ? " neg" : " pos"}`;
  const unestSt = {
    width: `${scDen > 0 ? ((effBr?.unestimatedTokens ?? 0) / scDen) * 100 : 0}%`,
    background: "var(--cat-unest)",
  };
  const scopeEl = effBr ? (
    <div className="ctx-scope-box">
      <div className="ctx-sd-head">
        <span className="ctx-sd-title">{scTitle}</span>
        {scStep && <span className={deltaCls}>Δ {fmtDelta(scStep.deltaTokens)}</span>}
        <span className="ctx-sd-dur ctx-tnum">{durTxt}</span>
        {scStep?.event && (
          <span className={SCOPE_BADGE[scStep.event].cls}>{SCOPE_BADGE[scStep.event].text}</span>
        )}
        <span className="ctx-sd-time ctx-tnum">{timeTxt}</span>
      </div>
      <div className="ctx-scope-gauge">
        <div className="ctx-scope-gauge-row ctx-tnum">
          <span>
            <strong>{scMain}</strong>
            {scSuf}
          </span>
          <span>{`Est. ≈ ${fmtTok(effBr.estimatedTotalTokens)} + ${fmtTok(effBr.unestimatedTokens)} unest.`}</span>
        </div>
        <div className="ctx-scope-meter" aria-hidden="true">
          {effBr.categories.map((c) => {
            const st = {
              width: `${scDen > 0 ? (c.estimatedTokens / scDen) * 100 : 0}%`,
              background: catCol(c.id),
            };
            return (
              <span key={c.id} style={st} title={`${c.name}: ≈ ${fmtTok(c.estimatedTokens)}`} />
            );
          })}
          {effBr.unestimatedTokens > 0 && (
            <span
              style={unestSt}
              title={`Unestimated remainder: ${fmtTok(effBr.unestimatedTokens)}`}
            />
          )}
          <span className="ctx-scope-meter-free" title="Free context window" />
        </div>
      </div>
      {scStep && (
        <div className="ctx-sd-grid">
          {scopeRows.map(([k, v]) => (
            <Fragment key={k}>
              <span className="ctx-sd-k">{k}</span>
              <span className="ctx-sd-v">{v}</span>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  ) : null;

  const catEls = effBr
    ? effBr.categories.map((g) => {
        const open = openCats.includes(g.id);
        let its = g.items;
        if (g.id === "tool") {
          const q = tSearch.trim().toLowerCase();
          if (q)
            its = its.filter(
              (i) => i.label.toLowerCase().includes(q) || i.tag.toLowerCase().includes(q),
            );
          its = [...its].sort((a, b) =>
            tSort === "size"
              ? b.estimatedTokens - a.estimatedTokens || b.step - a.step
              : b.step - a.step,
          );
        }
        const pct =
          effBr.estimatedTotalTokens > 0
            ? `${Math.round((g.estimatedTokens / effBr.estimatedTotalTokens) * 100)}%`
            : "0%";
        return (
          <div key={g.id} className={`ctx-acc-group${open ? " open" : ""}`}>
            <button
              type="button"
              className="ctx-acc-trigger"
              aria-expanded={open}
              onClick={() => toggleCat(g)}
            >
              <span className="ctx-acc-chev">▶</span>
              <span className="ctx-acc-dot" style={{ background: catCol(g.id) }} />
              <span className="ctx-acc-title">{g.name}</span>
              <span className="ctx-acc-count ctx-tnum">{g.items.length}</span>
              <span className="ctx-acc-right ctx-tnum">
                <strong>≈ {fmtTok(g.estimatedTokens)}</strong>
                <span>{pct}</span>
              </span>
            </button>
            {open && (
              <div className="ctx-acc-body">
                {!g.recorded && g.items.length === 0 ? (
                  <Note>Not recorded</Note>
                ) : (
                  <>
                    {g.id === "tool" && (
                      <div className="ctx-browser-toolbar">
                        <input
                          className="ctx-browser-search"
                          type="text"
                          placeholder="Filter by tool or arguments…"
                          value={tSearch}
                          onChange={(e) => setTSearch(e.target.value)}
                          aria-label="Filter by tool or arguments"
                        />
                        <Btn
                          cls="bp-chip"
                          c={tSort === "size" ? "Largest ↓" : "Newest ↓"}
                          onClick={() => setTSort((v) => (v === "size" ? "time" : "size"))}
                        />
                      </div>
                    )}
                    <div className="ctx-item-rows">
                      {its.map((it) => {
                        const exp = expId === it.id;
                        const isM = it.step === effBr.step && (exp || !effBr.isLive);
                        const timeTxt = it.timestamp !== null ? fmtClock(it.timestamp) : "";
                        const inspect = () => selectStep(it.step);
                        const openR = () => openRaw(it);
                        const inTxt = `Inspect @ S${it.step}`;
                        const openTxt = "Open raw viewer ↗";
                        return (
                          <div key={it.id} className={`ctx-item-row${exp ? " expanded" : ""}`}>
                            <button
                              type="button"
                              className="ctx-item-btn"
                              aria-expanded={exp}
                              onClick={() => toggleItem(it)}
                            >
                              <span className="ctx-item-chev">{exp ? "▼" : "▶"}</span>
                              <span className="ctx-tool-pill">
                                {!it.ok && <span className="ctx-err-dot" />}
                                {it.tag}
                              </span>
                              <span className="ctx-item-label" title={it.label}>
                                {isM && <span className="ctx-step-match-pill">S{it.step}</span>}{" "}
                                {it.label}
                              </span>
                              <span className="ctx-item-time ctx-tnum">{timeTxt}</span>
                              <span
                                className={`ctx-item-tok ctx-tnum${it.estimatedTokens >= 5000 ? " heavy" : ""}`}
                              >
                                ≈ {fmtTok(it.estimatedTokens)}
                              </span>
                            </button>
                            {exp && (
                              <div className="ctx-item-preview">
                                <div className="ctx-prev-meta ctx-tnum">
                                  <span className={it.ok ? "ctx-prev-ok" : "ctx-prev-err"}>
                                    {it.ok ? "● OK" : "● Error"}
                                  </span>
                                  <span>
                                    {`Step ${it.step}${it.timestamp !== null ? ` · ${formatMessageTime(it.timestamp)}` : ""} · ${it.lineCount} lines${it.durationMs !== null ? ` · ${formatRunTime(it.durationMs)}` : ""}`}
                                  </span>
                                  <span className="ctx-prev-actions">
                                    {it.step !== effBr.step && (
                                      <Btn cls="ctx-prev-inspect" c={inTxt} onClick={inspect} />
                                    )}
                                    <Btn cls="ctx-prev-open" c={openTxt} onClick={openR} />
                                  </span>
                                </div>
                                <CodeLines
                                  text={it.preview}
                                  kind={it.previewKind}
                                  language={it.language}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {its.length === 0 && (
                        <Note>
                          {tSearch.trim()
                            ? "No items match the filter."
                            : `No items at Step ${effBr.step}`}
                        </Note>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })
    : null;

  const rawMeta = raw
    ? raw.body
      ? `Step ${raw.body.step} · ${raw.body.lineCount} lines · ≈ ${fmtTok(raw.body.estimatedTokens)} tokens${raw.body.truncated ? " · truncated" : ""}`
      : `Step ${raw.item.step} · ${raw.item.lineCount} lines · ≈ ${fmtTok(raw.item.estimatedTokens)} tokens`
    : "";
  const rawMsg = `Could not load raw item: ${raw?.error}`;
  const rawEl = raw ? (
    <div className="ctx-raw-view">
      <div className="ctx-sec-head ctx-raw-head">
        <div className="ctx-sec-title-group ctx-raw-title-group">
          <Btn c="← Back to browser" onClick={backRaw} />
          <span className="ctx-sec-title ctx-raw-title">{raw.body?.title ?? raw.item.label}</span>
        </div>
        <Btn c={copied ? "Copied" : "Copy"} onClick={copyRaw} d={!raw.body} />
      </div>
      <div className="ctx-sec-sub ctx-tnum ctx-raw-meta">{rawMeta}</div>
      {raw.loading && <Note role="status">Loading raw item…</Note>}
      {raw.error && (
        <ErrBar msg={rawMsg} action={raw.sourceChanged ? "Refresh" : "Retry"} onAction={retryRaw} />
      )}
      {raw.body && (
        <CodeLines
          text={raw.body.content}
          kind={raw.body.previewKind}
          language={raw.body.language}
        />
      )}
    </div>
  ) : null;
  const axL = [0, 0.5, 1].map((t) => fmtTok(maxP * t));
  const axR = [0, 0.5, 1].map((t) => `${Math.round(maxDur * t)}s`);
  const olderTxt = fl.ldOld ? "Loading…" : `← Load older (${data?.timeline.olderCount ?? 0})`;
  const loadAll = () => {
    pendRev.current = null;
    loadOlder(undefined);
  };
  const toggleDur = () => setShowDur((v) => !v);
  const tlActions = (
    <div className="ctx-tl-actions">
      {data?.timeline.hasOlder && (
        <Btn cls="bp-chip ctx-lazy-btn" d={fl.ldOld} c={olderTxt} onClick={loadAll} />
      )}
      {tm?.available && (
        <button type="button" className="bp-chip" aria-pressed={showDur} onClick={toggleDur}>
          Duration
        </button>
      )}
    </div>
  );
  const hintTxt = showT && tSpans.length > 0 ? "← / → · click bar or T-pill" : "← / → · click bar";
  const legendEl = (
    <div className="ctx-tl-legend">
      {legendItems.map(([c, l]) => (
        <span key={l}>
          <span className="ctx-leg-swatch" style={{ background: c }} />
          {l}
        </span>
      ))}
      <span>
        <span className="ctx-leg-e">E</span> edit
      </span>
      <span>
        <span className="ctx-leg-compact">✂</span> compact
      </span>
      <span>
        <span className="ctx-leg-model">M</span> model switch
      </span>
      <span className="ctx-tl-legend-hint">{hintTxt}</span>
    </div>
  );
  const backLive = liveStep ? (
    <Btn
      cls="bp-chip ctx-back-live"
      c={selectedEpochId === "current" ? "Back to live" : "Back to final step"}
      onClick={() => selectStep(liveStep.step)}
    />
  ) : null;

  return (
    <div className={`ctx-root${maximized ? " ctx-root-max" : ""}`}>
      <div className="ctx-toolbar">
        {swOpts.length > 1 && (
          <SegmentedControl
            label="Workspace agent"
            value={swVal}
            options={swOpts.map((o) => ({ value: o.id, label: o.name, title: o.title }))}
            onChange={changeAgent}
          />
        )}
        {data && data.epochs.length > 1 && (
          <select
            className="fp-roots ctx-epoch-select"
            aria-label="Context epoch"
            title={clearCapped ? clearTitle : "Select current or retired context"}
            value={selectedEpochId}
            onChange={(event) => setEpochChoice({ scope: epochScope, id: event.target.value })}
          >
            {data.epochs.map((epoch, index) => (
              <option key={epoch.id} value={epoch.id}>
                {epochLabels[index]}
              </option>
            ))}
          </select>
        )}
        {data && data.clearCount > 0 && (
          <span
            className="ctx-toolbar-meta ctx-clear-count"
            aria-label={clearTitle}
            title={clearTitle}
          >
            Cleared {data.clearCount}×{clearCapped ? ` · recent ${data.retiredSessionsLimit}` : ""}
          </span>
        )}
        {modelMeta && <span className="ctx-toolbar-meta">{modelMeta}</span>}
        {statusPill && <span className="ctx-status-pill">{statusPill}</span>}
        {fl.brLd && <span className="ctx-toolbar-meta">Loading step…</span>}
        <Btn cls="panel-btn ctx-toolbar-refresh" c="Refresh" d={fl.loading} onClick={bump} />
      </div>
      {data && (fl.ldErr || fl.oldErr) && (
        <ErrBar
          cls="ctx-inline-error"
          msg={mainErrMsg}
          action={fl.oldChg ? "Refresh" : "Retry"}
          onAction={retryMain}
        />
      )}
      {data?.status === "fallback" && (
        <div className="ctx-fallback-banner" role="status">
          {data.statusReason ?? "Ledger fallback: per-item transcript breakdown unavailable."}
        </div>
      )}
      {!data && fl.loading && (
        <div className="ctx-empty" role="status">
          Loading session context…
        </div>
      )}
      {!data && !fl.loading && fl.ldErr && (
        <div className="ctx-empty">
          <p role="alert">Could not load session context: {fl.ldErr}</p>
          <Btn c="Retry" onClick={bump} />
        </div>
      )}
      {data?.status === "unavailable" && (
        <div className="ctx-empty">
          <p>{unavailTxt}</p>
        </div>
      )}
      {data && data.status !== "unavailable" && sm && tm && (
        <>
          <TopCards sm={sm} tm={tm} showT={showT} cw={data.contextWindow} />
          <div className="ctx-split ctx-bottom">
            <section className="ctx-pane ctx-timeline-pane" aria-label="Context timeline">
              <SecHead t="Context Timeline" s={tlBasis} sc="ctx-sec-sub" r={tlActions} />
              <div className="ctx-tl-wrap" ref={wrapR} onMouseLeave={() => setTip(null)}>
                <div className="ctx-tl-viewport" style={{ height: chartH }}>
                  <Axis w={46} x={40} a="end" h={ch} ls={axL} />
                  <div
                    className="ctx-tl-scroll"
                    ref={scrR}
                    tabIndex={0}
                    role="region"
                    aria-label="Context timeline"
                    onKeyDown={onTlKey}
                  >
                    <svg
                      role="img"
                      aria-label="Measured prompt tokens across session steps"
                      width={Math.round(innerW)}
                      height={chartH}
                      viewBox={`0 0 ${Math.round(innerW)} ${chartH}`}
                    >
                      {actSpan && (
                        <R
                          cls="ctx-tl-band-glide"
                          x={bandX}
                          y={PT - 3}
                          w={bandW}
                          h={plotH + 6}
                          f="var(--accent-soft)"
                          o={sel.turn !== null ? 0.6 : 0.28}
                          rx={4}
                        />
                      )}
                      {selIdx >= 0 && (
                        <R
                          cls="ctx-tl-band-glide"
                          x={4 + selIdx * colW + colW * 0.02}
                          y={PT - 2}
                          w={colW * 0.96}
                          h={plotH + 4}
                          f="var(--bg-active)"
                          o={0.95}
                          rx={3}
                        />
                      )}
                      {gridEls}
                      {barEls}
                      {showDur &&
                        tm.available &&
                        (
                          [
                            [2.4, "var(--bg-primary)", undefined],
                            [1.2, "var(--text-muted)", 0.86],
                          ] as const
                        ).map(([sw, st, op]) => (
                          <polyline
                            key={st}
                            points={durPts}
                            fill="none"
                            stroke={st}
                            strokeWidth={sw}
                            opacity={op}
                            strokeLinejoin="round"
                          />
                        ))}
                      {turnEls}
                    </svg>
                  </div>
                  {showDur && tm.available && <Axis w={34} x={6} a="start" h={ch} ls={axR} />}
                </div>
                {tipEl}
              </div>
              {legendEl}
            </section>
            <section className="ctx-pane ctx-browser-pane" aria-label="Context browser">
              {fl.brErr && (
                <ErrBar msg={brMsg} action={fl.brChg ? "Refresh" : "Retry"} onAction={retryBr} />
              )}
              {raw ? (
                rawEl
              ) : data.status === "fallback" ? (
                <>
                  <SecHead t="Context Browser" />
                  <Note>Per-item transcript breakdown is unavailable in ledger fallback mode.</Note>
                </>
              ) : effBr ? (
                <>
                  <SecHead t="Context Browser" r={backLive} />
                  {scopeEl}
                  <div className="ctx-acc-list">{catEls}</div>
                </>
              ) : (
                <>
                  <SecHead t="Context Browser" />
                  <Note>No browser snapshot for this session yet.</Note>
                </>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
