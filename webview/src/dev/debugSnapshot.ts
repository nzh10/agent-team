// One-tap layout snapshot for debugging rendering on devices we cannot
// attach a debugger to: viewport facts, geometry of the shell elements,
// active-turn layout diagnostics, the CSS variables that drive sizing, and
// the DOM itself (message bodies trimmed, tool payloads stripped). Posted
// to the server, which stores it as a JSON file.

import { readViewportFacts, ViewportFacts } from "../ui/viewportFacts";
import { markToolSummaryDuplicates } from "./auditChatRedundancy";

export interface RectBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface ElementGeometry {
  selector: string;
  rect: RectBox;
  display: string;
  position: string;
  height: string;
  paddingTop: string;
  paddingBottom: string;
  bottom: string;
  overflow: string;
  // Scrollers only: distinguishes "scrolled past the content" from "not
  // painted" when the transcript shows up empty.
  scroll?: { top: number; height: number; client: number };
}

export interface ChipGeometry {
  label: string;
  className: string;
  rect: RectBox;
  row: number;
  overflows: boolean;
}

export interface ActiveTurnDiagnostics {
  id: string | null;
  index: number;
  siblingCount: number;
  trailingSiblings: number;
  rect: RectBox;
  stepGroup?: {
    open: boolean;
    rect: RectBox;
    header?: ElementGeometry;
    liveChip?: ElementGeometry & { text: string };
    summary?: {
      text: string;
      rect: RectBox;
      lineCount: number;
      overflows: boolean;
    };
    toolsStrip?: ElementGeometry & {
      scrollWidth: number;
      clientWidth: number;
      scrollLeft: number;
      fadeStart: boolean;
      fadeEnd: boolean;
      moreText?: string;
    };
    toolChips: ChipGeometry[];
    toolChipsTotal: number;
    toolChipsTruncated: boolean;
    toolChipRowCount: number;
    liveThinking?: ElementGeometry;
  };
  turnFooter?: ElementGeometry & {
    state: "activity" | "thinking" | "waiting" | "quiet";
    text: string;
    liveChip?: ElementGeometry & { text: string };
    activity?: ElementGeometry & { text: string };
  };
}

export interface DebugSnapshot {
  takenAt: string;
  userAgent: string;
  url: string;
  viewport: ViewportFacts;
  window: { innerWidth: number; innerHeight: number; devicePixelRatio: number; scrollY: number };
  cssVars: Record<string, string>;
  elements: ElementGeometry[];
  activeTurn?: ActiveTurnDiagnostics;
  html: string;
}

export const SNAPSHOT_SELECTORS = [
  "html",
  "body",
  "#root",
  ".app",
  ".sidebar",
  ".main-panel",
  ".chat-header",
  ".messages",
  ".messages-content",
  ".input-area",
  ".input-row",
  ".chat-input",
  ".empty-state",
];

const MAX_VISIBLE_ITEMS_IN_HTML = 16;
const MAX_ACTIVE_TURNS_IN_HTML = 2;
const MAX_TOOL_CHIPS = 12;
const MAX_HTML_EVENTS = 12;
const MAX_CHIP_LABEL_CHARS = 48;
const MAX_STATUS_TEXT_CHARS = 80;
const MAX_HTML_THINKING_CHARS = 160;
const MAX_HTML_TEXT_NODE_CHARS = 512;
const MAX_HTML_PRE_CHARS = 1024;
const ROW_TOP_TOLERANCE_PX = 2;

const round = (n: number) => Math.round(n * 10) / 10;

function rectBox(el: Element): RectBox {
  const r = el.getBoundingClientRect();
  return {
    top: round(r.top),
    bottom: round(r.bottom),
    left: round(r.left),
    right: round(r.right),
    width: round(r.width),
    height: round(r.height),
  };
}

function boundedText(el: Element | null | undefined, maxChars: number): string {
  const raw = (el?.textContent ?? "").replace(/\s+/g, " ").trim();
  return raw.length > maxChars ? raw.slice(0, maxChars - 1) + "…" : raw;
}

function geometryOf(el: Element, selector: string): ElementGeometry {
  const cs = getComputedStyle(el);
  const scrolls = cs.overflowY === "auto" || cs.overflowY === "scroll";
  return {
    selector,
    ...(scrolls && {
      scroll: { top: round(el.scrollTop), height: el.scrollHeight, client: el.clientHeight },
    }),
    rect: rectBox(el),
    display: cs.display,
    position: cs.position,
    height: cs.height,
    paddingTop: cs.paddingTop,
    paddingBottom: cs.paddingBottom,
    bottom: cs.bottom,
    overflow: cs.overflow,
  };
}

function labeledGeometry(el: Element, selector: string) {
  return { ...geometryOf(el, selector), text: boundedText(el, MAX_STATUS_TEXT_CHARS) };
}

function rowIndex(rowTops: number[], top: number): number {
  const found = rowTops.findIndex((t) => Math.abs(t - top) <= ROW_TOP_TOLERANCE_PX);
  if (found >= 0) return found;
  rowTops.push(top);
  return rowTops.length - 1;
}

function geometry(selector: string): ElementGeometry | null {
  const el = document.querySelector(selector);
  return el ? geometryOf(el, selector) : null;
}

function directChild(parent: Element, cls: string): Element | null {
  for (const child of parent.children) {
    if (child.classList.contains(cls)) return child;
  }
  return null;
}

function isActiveTurnElement(el: Element): boolean {
  if (!el.classList.contains("message") || el.classList.contains("message-user")) return false;
  const meta = directChild(el, "message-meta");
  const body = directChild(el, "message-body");
  const headerHost = meta ?? body;
  if (headerHost) {
    for (const cls of ["message-status", "compact-header", "message-header"]) {
      const container = directChild(headerHost, cls);
      if (container && directChild(container, "streaming-dot")) return true;
    }
  }
  const footer =
    (body ? directChild(body, "turn-footer") : null) ?? el.querySelector(".turn-footer");
  return footer !== null && !footer.classList.contains("turn-footer-done");
}

function measureLineCount(el: Element): number {
  if (!(el.textContent ?? "").trim()) return 0;
  if (typeof document.createRange === "function") {
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      const lineTops: number[] = [];
      for (const rect of range.getClientRects()) {
        if (rect.width !== 0 || rect.height !== 0) rowIndex(lineTops, rect.top);
      }
      if (lineTops.length > 0) return lineTops.length;
    } catch {
      // jsdom or detached nodes may not support Range.getClientRects.
    }
  }
  return 1;
}

function collectToolChips(chipElements: Element[]) {
  const total = chipElements.length;
  const rowTops: number[] = [];
  const toolChips: ChipGeometry[] = chipElements.slice(-MAX_TOOL_CHIPS).map((chip) => {
    const rect = rectBox(chip);
    return {
      label: boundedText(chip, MAX_CHIP_LABEL_CHARS),
      className: chip.className,
      rect,
      row: rowIndex(rowTops, rect.top),
      overflows: chip.scrollWidth > chip.clientWidth,
    };
  });
  return {
    toolChips,
    toolChipsTotal: total,
    toolChipsTruncated: total > MAX_TOOL_CHIPS,
    toolChipRowCount: rowTops.length,
  };
}

function transcriptItems(scroller: Element): Element[] {
  const contents = directChild(scroller, "messages-content") ?? scroller;
  return [...contents.children].flatMap((c) =>
    c.hasAttribute("data-transcript-row")
      ? [...c.children]
      : c.classList.contains("history-hint") || c.getAttribute("aria-hidden") === "true"
        ? []
        : [c],
  );
}

export function collectActiveTurn(root: ParentNode = document): ActiveTurnDiagnostics | undefined {
  let match: { el: Element; index: number; siblingCount: number } | null = null;
  for (const list of root.querySelectorAll(".messages")) {
    const items = transcriptItems(list);
    for (let i = 0; i < items.length; i++) {
      if (isActiveTurnElement(items[i])) {
        match = { el: items[i], index: i, siblingCount: items.length };
      }
    }
  }
  if (!match) return undefined;

  const { el: activeTurn, index, siblingCount } = match;
  const diag: ActiveTurnDiagnostics = {
    id: activeTurn.getAttribute("id"),
    index,
    siblingCount,
    trailingSiblings: siblingCount - 1 - index,
    rect: rectBox(activeTurn),
  };

  const stepGroups = activeTurn.querySelectorAll(".step-group");
  const trailingStep = stepGroups.length > 0 ? stepGroups[stepGroups.length - 1] : null;
  if (trailingStep) {
    const open = trailingStep.classList.contains("open");
    const headerEl =
      directChild(trailingStep, "step-header") ?? trailingStep.querySelector(".step-header");
    const liveChipEl = headerEl?.querySelector(".chip-live");
    const summaryEl = headerEl?.querySelector(".step-summary") ?? null;
    const stripEl = headerEl?.querySelector(".step-tools") ?? null;
    const moreEl = stripEl?.querySelector(".step-tools-more") ?? null;
    const rawChips =
      !open && stripEl
        ? [...stripEl.querySelectorAll(".event-chip")]
        : open
          ? [
              ...trailingStep.querySelectorAll(
                ".events-list .event-tool_use .event-row .event-chip",
              ),
            ]
          : [];
    const liveThinkingEl = trailingStep.querySelector(".live-thinking");

    diag.stepGroup = {
      open,
      rect: rectBox(trailingStep),
      ...(headerEl && { header: geometryOf(headerEl, ".step-header") }),
      ...(liveChipEl && { liveChip: labeledGeometry(liveChipEl, ".step-header .chip-live") }),
      ...(summaryEl && {
        summary: {
          text: boundedText(summaryEl, MAX_STATUS_TEXT_CHARS),
          rect: rectBox(summaryEl),
          lineCount: measureLineCount(summaryEl),
          overflows: summaryEl.scrollWidth > summaryEl.clientWidth,
        },
      }),
      ...(stripEl && {
        toolsStrip: {
          ...geometryOf(stripEl, ".step-tools"),
          scrollWidth: stripEl.scrollWidth,
          clientWidth: stripEl.clientWidth,
          scrollLeft: round(stripEl.scrollLeft),
          fadeStart: stripEl.hasAttribute("data-fade-start"),
          fadeEnd: stripEl.hasAttribute("data-fade-end"),
          ...(moreEl && { moreText: boundedText(moreEl, 16) }),
        },
      }),
      ...collectToolChips(rawChips),
      ...(liveThinkingEl && { liveThinking: geometryOf(liveThinkingEl, ".live-thinking") }),
    };
  }

  const body = directChild(activeTurn, "message-body");
  const footerEl =
    (body ? directChild(body, "turn-footer") : null) ?? activeTurn.querySelector(".turn-footer");
  if (footerEl && !footerEl.classList.contains("turn-footer-done")) {
    const activityEl = footerEl.querySelector(".turn-activity");
    const liveChipEl = footerEl.querySelector(".chip-live");
    const text = boundedText(footerEl, MAX_STATUS_TEXT_CHARS);
    const state: NonNullable<ActiveTurnDiagnostics["turnFooter"]>["state"] =
      liveChipEl || (activityEl && /^Thinking\b/.test(text))
        ? "thinking"
        : activityEl
          ? "activity"
          : text
            ? "waiting"
            : "quiet";
    diag.turnFooter = {
      ...geometryOf(footerEl, ".turn-footer"),
      state,
      text,
      ...(liveChipEl && { liveChip: labeledGeometry(liveChipEl, ".turn-footer .chip-live") }),
      ...(activityEl && { activity: labeledGeometry(activityEl, ".turn-footer .turn-activity") }),
    };
  }

  return diag;
}

const TOOL_PAYLOAD_SELECTOR = [
  ".event-tool_use .event-content",
  ".event-tool_use .event-summary-line",
  ".event-tool_use .event-result",
  ".event-tool_result .event-content",
  ".event-tool_result .event-result",
  ".banner-action .banner-text > :not(.banner-label):not(.action-target)",
  ".banner-wakeup .banner-text",
  ".subagent-prompt",
  ".subagent-summary",
  ".subagent-events .event-content",
  ".subagent-events .banner-text",
].join(", ");

// The DOM with message bodies cut down: layout matters, transcripts and tool
// payloads don't. Explicitly retains the active turn even when newer queued or
// system items follow it.
export function trimmedHtml(maxMessages = 3): string {
  const clone = document.documentElement.cloneNode(true) as HTMLElement;
  for (const field of clone.querySelectorAll('input[type="password"], input[type="hidden"]'))
    field.remove();
  for (const block of clone.querySelectorAll("[data-code-source]"))
    block.removeAttribute("data-code-source");
  for (const frame of clone.querySelectorAll("iframe")) {
    frame.removeAttribute("src");
    frame.removeAttribute("srcdoc");
  }
  for (const link of clone.querySelectorAll('a[href*="html-preview/"]'))
    link.removeAttribute("href");
  const liveLists = document.querySelectorAll(".messages");
  for (const [index, list] of [...clone.querySelectorAll(".messages")].entries()) {
    const items = transcriptItems(list);
    const live = liveLists[index];
    const viewport = live.getBoundingClientRect();
    const keep = new Set<Element>(items.slice(Math.max(0, items.length - maxMessages)));
    // Use the live scrollport before removing any rows from the cloned tree.
    if (viewport.height > 0) {
      let visible = 0;
      for (const [i, row] of transcriptItems(live).entries()) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom > viewport.top && rect.top < viewport.bottom) {
          // Both item arrays flatten the same transcript wrappers in DOM order.
          keep.add(items[i]);
          if (++visible === MAX_VISIBLE_ITEMS_IN_HTML) break;
        }
      }
    }
    for (const active of items.filter(isActiveTurnElement).slice(-MAX_ACTIVE_TURNS_IN_HTML)) {
      keep.add(active);
    }
    for (const item of items) {
      if (!keep.has(item)) {
        const row = item.parentElement;
        item.remove();
        if (row?.hasAttribute("data-transcript-row") && row.childElementCount === 0) {
          row.remove();
        }
      }
    }
  }
  for (const list of clone.querySelectorAll(".events-list")) {
    const events = [...list.children];
    if (events.length > MAX_HTML_EVENTS) {
      const keep = new Set<Element>(events.slice(-MAX_HTML_EVENTS));
      for (const ev of events) {
        if (ev.classList.contains("live-thinking")) keep.add(ev);
      }
      for (const ev of events) {
        if (!keep.has(ev)) ev.remove();
      }
    }
  }
  markToolSummaryDuplicates(clone);
  for (const payload of clone.querySelectorAll(TOOL_PAYLOAD_SELECTOR)) {
    payload.replaceChildren();
    payload.setAttribute("data-trimmed", "payload");
  }
  for (const thinking of clone.querySelectorAll(
    ".event-thinking .event-content, .live-thinking .event-content",
  )) {
    const text = (thinking.textContent ?? "").trim();
    if (text.length > MAX_HTML_THINKING_CHARS) {
      thinking.textContent = text.slice(0, MAX_HTML_THINKING_CHARS - 1) + "…";
    }
  }
  for (const s of clone.querySelectorAll("script")) s.remove();
  const preChars = new WeakMap<Element, number>();
  const emptySpans = new Set<Element>();
  const root = clone.querySelector("body") ?? clone;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement;
    if (parent?.closest("style, script")) continue;
    const pre = parent?.closest("pre");
    if (!pre) {
      if (node.data.length > MAX_HTML_TEXT_NODE_CHARS) {
        node.data = node.data.slice(0, MAX_HTML_TEXT_NODE_CHARS - 1) + "…";
      }
      continue;
    }
    const used = preChars.get(pre) ?? 0;
    if (used >= MAX_HTML_PRE_CHARS) {
      node.data = "";
      pre.setAttribute("data-trimmed", "text");
    } else {
      const keep = Math.min(MAX_HTML_TEXT_NODE_CHARS, MAX_HTML_PRE_CHARS - used);
      if (node.data.length > keep) {
        node.data = node.data.slice(0, keep - 1) + "…";
        pre.setAttribute("data-trimmed", "text");
      }
      preChars.set(pre, used + node.data.length);
    }
    if (parent?.tagName === "SPAN" && !parent.textContent && parent.childElementCount === 0) {
      emptySpans.add(parent);
    }
  }
  for (const span of emptySpans) span.remove();
  return "<!doctype html>\n" + clone.outerHTML;
}

// First and last real transcript entries, skipping spacers and sentinels.
function transcriptBoundaryGeometry(): ElementGeometry[] {
  const list = document.querySelector(".messages");
  if (!list) return [];
  const items = transcriptItems(list);
  if (items.length === 0) return [];
  return [
    geometryOf(items[0], ".messages :first-transcript-item"),
    geometryOf(items[items.length - 1], ".messages :last-transcript-item"),
  ];
}

export function collectSnapshot(): DebugSnapshot {
  const rootStyle = document.documentElement.style;
  const cssVars: Record<string, string> = {};
  for (const name of ["--app-height", "--app-offset"]) {
    cssVars[name] = rootStyle.getPropertyValue(name) || "(unset)";
  }
  const activeTurn = collectActiveTurn();
  return {
    takenAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    url: window.location.href,
    viewport: readViewportFacts(),
    window: {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      scrollY: window.scrollY,
    },
    cssVars,
    elements: [
      ...SNAPSHOT_SELECTORS.map(geometry).filter((g): g is ElementGeometry => !!g),
      ...transcriptBoundaryGeometry(),
    ],
    ...(activeTurn && { activeTurn }),
    html: trimmedHtml(),
  };
}

export async function uploadSnapshot(snap: DebugSnapshot = collectSnapshot()): Promise<string> {
  const res = await fetch("debug/snapshot", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(snap),
  });
  if (!res.ok) throw new Error(`snapshot upload failed: ${res.status}`);
  const data = (await res.json()) as { path: string };
  return data.path;
}
