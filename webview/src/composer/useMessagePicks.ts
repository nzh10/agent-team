import { useState, useRef, useCallback, useEffect, useLayoutEffect, useEffectEvent } from "react";
import {
  listenToPreviews,
  refreshPreviewInk,
  type PreviewListener,
} from "../media/previewSelection";
import type { Workspace } from "../domain/client";
import { bindInkGestures, inkShortcut, type InkShortcut } from "../ui/inkGestures";
import {
  endpointExcerpt,
  resolveOffsetAtPoint,
  snapToGrapheme,
  wordRangeAt,
} from "../ui/textGeometry";
import { promoteSelectionLayers } from "../ui/selectionOverlay";
import type { TranscriptReader } from "../viewport/transcriptReader";
import { usePickJump } from "./usePickJump";
import type { ComposerDraftStore } from "./draftStore";
import {
  applyTextHighlight,
  buildBlockPick,
  buildTextPick,
  buildWholeMessagePick,
  movePick,
  buildPreviewPick,
  resolveDomPath,
  resolveMediaPickTarget,
  resolvePickTarget,
  type Intent,
  type PickItem,
} from "./multiSelect";
import {
  buildTextIndex,
  findMessageRow,
  rowAsideId,
  rowMessageId,
  MESSAGE_ROW,
  hitTestPaintedInk,
  INK_EXCLUDED_SELECTOR,
  paintInkLayers,
  restoreTextAnchor,
  type InkOverlayItem,
  type PaintedHit,
  type TextIndex,
} from "./textInk";
import type { ViewportRect } from "./regionTypes";
import { capturePageRegion } from "./regionCapture";

const DRAG_EXCLUDED_SELECTOR =
  ".aside-turn-header, .message-header, .compact-header, .step-header, .subagent-header, .steps-header, .questions-header, .banner-toggle, .history-hint";

function isPickableDragTarget(target: Element | null): Element | null {
  if (!target) return null;
  if (
    target.closest(INK_EXCLUDED_SELECTOR) ||
    target.closest(DRAG_EXCLUDED_SELECTOR) ||
    target.closest("summary")
  ) {
    return null;
  }
  const msgEl = target.closest(MESSAGE_ROW);
  return msgEl && msgEl.querySelector(".message-content, .msg-images") ? msgEl : null;
}

interface LiveStroke {
  messageId: string;
  msgEl: Element;
  index: TextIndex;
  anchorOffset: number;
  start: number;
  end: number;
  intent: Intent;
}

export function useMessagePicks(
  activeWs: Workspace,
  store: ComposerDraftStore,
  annotations: PickItem[],
  messagesContainerRef: React.RefObject<HTMLDivElement | null>,
  asides: readonly Workspace[],
  onJumpToMark?: TranscriptReader["jumpToMark"],
) {
  const draftKey = store.getSnapshot().target?.key;
  const sources = useRef(new Map<string, Workspace>());
  sources.current = new Map([activeWs, ...asides].map((ws) => [ws.id, ws]));

  const rowFor = useCallback(
    (item: PickItem) =>
      item.previewId
        ? null
        : findMessageRow(
            item.messageId,
            item.sourceWsId === activeWs.id ? undefined : item.sourceWsId,
          ),
    [activeWs.id],
  );
  const sourceFor = useCallback(
    (row: Element) => sources.current.get(rowAsideId(row) ?? activeWs.id),
    [activeWs.id],
  );

  const [tool, setTool] = useState<"pen" | "box" | "typing" | null>(null);
  const pickMode = tool !== null;
  const typing = tool === "typing";
  const boxArmed = tool === "box";
  const [activeIntent, setActiveIntent] = useState<Intent>("ask");
  const [undoStack, setUndoStack] = useState<PickItem[][]>([]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [adjustEdge, setAdjustEdge] = useState<"start" | "end" | null>(null);
  const [liveExcerpt, setLiveExcerpt] = useState<string | null>(null);
  const [pickTrayOpen, setPickTrayOpen] = useState(false);
  const activeIntentRef = useRef(activeIntent);
  activeIntentRef.current = activeIntent;
  const editingKeyRef = useRef(editingKey);
  editingKeyRef.current = editingKey;
  const adjustEdgeRef = useRef(adjustEdge);
  adjustEdgeRef.current = adjustEdge;
  const liveStrokeRef = useRef<LiveStroke | null>(null);
  const generation = useRef(0);
  const [pendingBoxes, setPendingBoxes] = useState(0);
  const discardPendingBoxes = useCallback(() => {
    generation.current++;
    setPendingBoxes(0);
  }, []);
  const paintedHitsRef = useRef<PaintedHit[]>([]);
  const rafPaintRef = useRef<number | null>(null);
  const blurActiveInput = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
      active.blur();
    }
    window.getSelection()?.removeAllRanges();
  }, []);

  const commitPicks = useCallback(
    (updater: (prev: PickItem[]) => PickItem[]) => {
      const { target, annotations: prev } = store.getSnapshot();
      if (!target || target.key !== draftKey) return;
      const next = updater(prev);
      if (next === prev) return;
      setUndoStack((stack) => [...stack.slice(-24), prev]);
      store.attachAnnotations(target.key, next);
    },
    [draftKey, store],
  );

  const edit = useCallback((key: string | null) => {
    setEditingKey(key);
    setAdjustEdge(null);
  }, []);
  const commitText = useCallback(
    (item: PickItem, index?: TextIndex | null, replaceKey?: string) => {
      commitPicks((prev) => {
        const result = applyTextHighlight(prev, item, index, replaceKey);
        if (replaceKey && editingKeyRef.current === replaceKey) setEditingKey(result.key);
        return result.picks;
      });
    },
    [commitPicks],
  );

  const paintNow = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    if (!pickMode) {
      paintedHitsRef.current = paintInkLayers(container, [], resolveDomPath);
      return;
    }
    const items: InkOverlayItem[] = store.getSnapshot().annotations.map((p) => ({
      key: p.key,
      message: p.region?.viewportRect ? null : rowFor(p),
      messageId: p.messageId,
      intent: p.intent,
      anchor: p.anchor,
      blockPath: p.blockPath,
      regionRect: p.region?.messageRect,
      wholeMessage: p.kind === "message",
      editing: p.key === editingKeyRef.current,
      dimmed: editingKeyRef.current !== null && p.key !== editingKeyRef.current,
    }));
    const live = liveStrokeRef.current;
    if (live && live.end > live.start) {
      items.push({
        key: "__live__",
        message: live.msgEl,
        messageId: live.messageId,
        intent: live.intent,
        anchor: {
          messageId: live.messageId,
          start: live.start,
          end: live.end,
          exact: live.index.text.slice(live.start, live.end),
          prefix: live.index.text.slice(Math.max(0, live.start - 24), live.start),
          suffix: live.index.text.slice(live.end, Math.min(live.index.text.length, live.end + 24)),
        },
        live: true,
      });
    }
    paintedHitsRef.current = paintInkLayers(container, items, resolveDomPath);
  }, [messagesContainerRef, pickMode, rowFor, store]);

  const schedulePaint = useCallback(() => {
    if (rafPaintRef.current != null) return;
    rafPaintRef.current = requestAnimationFrame(() => {
      rafPaintRef.current = null;
      paintNow();
    });
  }, [paintNow]);

  const clearLiveStroke = useCallback(() => {
    liveStrokeRef.current = null;
    setLiveExcerpt(null);
    schedulePaint();
  }, [schedulePaint]);

  const switchTool = useCallback(
    (next: typeof tool) => {
      if (next === "pen" || next === "box") blurActiveInput();
      edit(null);
      setPickTrayOpen(false);
      setTool(next);
    },
    [blurActiveInput, edit],
  );
  const toggleBoxArmed = useCallback(
    () => switchTool(boxArmed ? "pen" : "box"),
    [boxArmed, switchTool],
  );
  const startTyping = useCallback(() => switchTool("typing"), [switchTool]);
  const choosePen = (intent: Intent) => {
    if (typing) switchTool("pen");
    setActiveIntent(intent);
  };
  const exitPickMode = useCallback(() => {
    liveStrokeRef.current = null;
    setUndoStack([]);
    setLiveExcerpt(null);
    switchTool(null);
  }, [switchTool]);
  const activate = useCallback(
    (mode: "pen" | "box" | "toggle") => {
      if (pickMode && mode === "toggle") return exitPickMode();
      if (pickMode) promoteSelectionLayers();
      else setUndoStack([]);
      switchTool(mode === "box" ? "box" : "pen");
    },
    [pickMode, exitPickMode, switchTool],
  );
  const enterPickMode = useCallback(() => activate("pen"), [activate]);
  useLayoutEffect(() => {
    discardPendingBoxes();
    exitPickMode();
  }, [draftKey, discardPendingBoxes, exitPickMode]);

  useLayoutEffect(() => {
    const list = messagesContainerRef.current;
    if (!list || !pickMode) return;
    list.classList.add("has-pick-ink");
    return () => {
      list.classList.remove("has-pick-ink");
      paintInkLayers(list, []);
    };
  }, [messagesContainerRef, pickMode]);
  useLayoutEffect(() => {
    if (!pickMode) return;
    const list = messagesContainerRef.current;
    list?.classList.toggle("is-pick-mode", !typing);
    const input = store.textareaRef.current;
    const focus = () => {
      if (!editingKeyRef.current && !liveStrokeRef.current) setTool("typing");
    };
    input?.addEventListener("focus", focus);
    return () => {
      list?.classList.remove("is-pick-mode");
      input?.removeEventListener("focus", focus);
    };
  }, [pickMode, store, typing, messagesContainerRef]);

  useLayoutEffect(() => {
    paintNow();
  }, [paintNow, pickMode, annotations, editingKey, activeWs.messages, asides]);

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!pickMode || !container) return;

    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => schedulePaint()) : null;
    if (ro) {
      ro.observe(container);
      for (const msg of container.querySelectorAll(MESSAGE_ROW)) ro.observe(msg);
    }

    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            for (const rec of records) {
              const t = rec.target;
              if (t instanceof Element && t.closest(".ink-layer")) continue;
              if (
                rec.type === "childList" &&
                [...rec.addedNodes, ...rec.removedNodes].every(
                  (n) => n instanceof Element && n.matches(".ink-layer"),
                )
              )
                continue;
              schedulePaint();
              break;
            }
          })
        : null;
    mo?.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributeFilter: ["inert"],
    });

    const onNestedScroll = () => schedulePaint();
    container.addEventListener("scroll", onNestedScroll, true);
    window.addEventListener("resize", schedulePaint);
    window.addEventListener("orientationchange", schedulePaint);
    const fonts = document.fonts;
    fonts?.addEventListener?.("loadingdone", schedulePaint);
    void fonts?.ready?.then(() => schedulePaint());

    return () => {
      ro?.disconnect();
      mo?.disconnect();
      container.removeEventListener("scroll", onNestedScroll, true);
      window.removeEventListener("resize", schedulePaint);
      window.removeEventListener("orientationchange", schedulePaint);
      fonts?.removeEventListener?.("loadingdone", schedulePaint);
      if (rafPaintRef.current != null) {
        cancelAnimationFrame(rafPaintRef.current);
        rafPaintRef.current = null;
      }
    };
  }, [pickMode, messagesContainerRef, schedulePaint, activeWs.messages.length]);

  const computeRange = (
    index: TextIndex,
    anchorOffset: number,
    headOffset: number,
  ): { start: number; end: number } => {
    const rawStart = snapToGrapheme(index.text, Math.min(anchorOffset, headOffset));
    const rawEnd = snapToGrapheme(index.text, Math.max(anchorOffset, headOffset));
    const aWord = wordRangeAt(index.text, anchorOffset);
    const bWord = wordRangeAt(index.text, headOffset);
    // Always expand outward to include touched word boundaries; never shrink inward mid-drag.
    const start = Math.min(
      rawStart,
      aWord ? aWord.start : rawStart,
      bWord ? bWord.start : rawStart,
    );
    const end = Math.max(rawEnd, aWord ? aWord.end : rawEnd, bWord ? bWord.end : rawEnd);
    return { start, end };
  };

  const commitLiveStroke = useCallback(() => {
    const live = liveStrokeRef.current;
    liveStrokeRef.current = null;
    setLiveExcerpt(null);
    if (!live || live.end <= live.start) {
      schedulePaint();
      return;
    }
    const ws = sourceFor(live.msgEl);
    const msg = ws?.messages.find((m) => m.id === live.messageId);
    if (!ws || !msg) {
      schedulePaint();
      return;
    }
    const item = buildTextPick(msg, ws, live.index, live.start, live.end, live.intent);
    if (!item) {
      schedulePaint();
      return;
    }
    edit(null);
    commitText(item, live.index);
  }, [commitText, edit, schedulePaint, sourceFor]);

  const adjustEditedBoundary = useCallback(
    (msgEl: Element, x: number, y: number, target: Element | null) => {
      const key = editingKeyRef.current;
      const edge = adjustEdgeRef.current;
      if (!key || !edge) return false;
      const current = store.getSnapshot().annotations.find((p) => p.key === key);
      if (!current?.anchor) return false;
      const msgId = rowMessageId(msgEl);
      if (msgEl !== rowFor(current)) return false;
      const ws = sourceFor(msgEl);
      const msg = ws?.messages.find((m) => m.id === msgId);
      if (!ws || !msg) return false;
      const index = buildTextIndex(msgEl);
      if (!index) return false;
      const restored = restoreTextAnchor(index, current.anchor);
      if (!restored) return false;

      let offset = resolveOffsetAtPoint(index, x, y)?.offset ?? null;
      if (offset == null && target) {
        const run = index.runs.find((r) => target.contains(r.node));
        if (run) offset = edge === "start" ? run.start : run.end;
      }
      if (offset == null) return false;

      let nextStart = restored.start;
      let nextEnd = restored.end;
      if (edge === "start") {
        nextStart = Math.min(offset, nextEnd - 1);
      } else {
        nextEnd = Math.max(offset, nextStart + 1);
      }
      if (nextEnd <= nextStart) return false;
      const updated = buildTextPick(msg, ws, index, nextStart, nextEnd, current.intent);
      if (!updated) return false;
      commitText(updated, index, key);
      return true;
    },
    [commitText, rowFor, sourceFor, store],
  );

  const handleTapOnContent = useCallback(
    (target: Element, x: number, y: number) => {
      const msgEl = target.closest(MESSAGE_ROW);
      if (!msgEl) return false;
      if (target.closest(INK_EXCLUDED_SELECTOR) || target.closest("summary")) return false;
      const msgId = rowMessageId(msgEl);
      const ws = sourceFor(msgEl);
      const msg = ws?.messages.find((m) => m.id === msgId);
      if (!ws || !msg) return false;

      if (editingKeyRef.current && adjustEdgeRef.current) {
        if (adjustEditedBoundary(msgEl, x, y, target)) return true;
      }

      const hit = hitTestPaintedInk(paintedHitsRef.current, x, y);
      if (hit) {
        edit(hit.key);
        return true;
      }

      if (editingKeyRef.current) {
        edit(null);
        return true;
      }

      const mediaTarget = resolveMediaPickTarget(target, msgEl);
      if (mediaTarget) {
        const item = buildBlockPick(msg, ws, mediaTarget, activeIntentRef.current);
        const existing = store.getSnapshot().annotations.find((p) => p.key === item.key);
        if (existing) {
          edit(existing.key);
          return true;
        }
        commitPicks((prev) => [...prev, item]);
        return true;
      }

      const index = buildTextIndex(msgEl);
      if (!index || !index.text.trim()) return false;
      const pt = resolveOffsetAtPoint(index, x, y);
      let range: { start: number; end: number } | null = null;
      if (pt) {
        range = wordRangeAt(index.text, pt.offset);
      } else {
        // Fallback when layout rects are unavailable (e.g. jsdom synthetic click).
        const resolved = resolvePickTarget(target, msgEl);
        const host = resolved?.element ?? target;
        const matchingRuns = index.runs.filter((r) => host.contains(r.node));
        if (matchingRuns.length > 0) {
          const first = matchingRuns[0];
          const last = matchingRuns[matchingRuns.length - 1];
          range = { start: first.start, end: last.end };
        }
      }
      if (!range || range.end <= range.start) return false;
      const blockPath = resolvePickTarget(target, msgEl)?.blockPath ?? null;
      const item = buildTextPick(
        msg,
        ws,
        index,
        range.start,
        range.end,
        activeIntentRef.current,
        blockPath,
      );
      if (!item) return false;
      commitText(item, index);
      return true;
    },
    [adjustEditedBoundary, commitPicks, commitText, edit, sourceFor, store],
  );

  const cancelGesture = useRef<(() => void) | null>(null);
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (tool !== "pen" || !container) return;
    const events = new AbortController();
    const { signal } = events;
    let handledAt = 0;
    const updateStrokeAt = (x: number, y: number) => {
      const live = liveStrokeRef.current;
      if (!live) return;
      const msgRect = live.msgEl.getBoundingClientRect();
      let offset: number | null = null;
      if (msgRect.height > 0 && y < msgRect.top) {
        offset = 0;
      } else if (msgRect.height > 0 && y > msgRect.bottom) {
        offset = live.index.text.length;
      } else {
        offset = resolveOffsetAtPoint(live.index, x, y)?.offset ?? null;
      }
      if (offset == null) return;
      const { start, end } = computeRange(live.index, live.anchorOffset, offset);
      live.start = start;
      live.end = end;
      const nextExcerpt = endpointExcerpt(live.index.text, offset);
      setLiveExcerpt((prev) => (prev === nextExcerpt ? prev : nextExcerpt));
      schedulePaint();
    };

    const beginLiveStroke = (msgEl: Element, x: number, y: number): boolean => {
      const index = buildTextIndex(msgEl);
      if (!index) return false;
      const pt = resolveOffsetAtPoint(index, x, y);
      if (!pt) return false;
      const word = wordRangeAt(index.text, pt.offset);
      const start = word ? word.start : pt.offset;
      const end = word ? word.end : Math.min(index.text.length, pt.offset + 1);
      liveStrokeRef.current = {
        messageId: index.messageId,
        msgEl,
        index,
        anchorOffset: pt.offset,
        start,
        end,
        intent: activeIntentRef.current,
      };
      setLiveExcerpt(endpointExcerpt(index.text, end));
      schedulePaint();
      return true;
    };

    cancelGesture.current = bindInkGestures(
      container,
      {
        hit: isPickableDragTarget,
        tap(_row, target, x, y) {
          if (
            target.closest(".message-content, .msg-images") ||
            hitTestPaintedInk(paintedHitsRef.current, x, y)
          ) {
            handledAt = Date.now();
            handleTapOnContent(target, x, y);
          }
        },
        begin: beginLiveStroke,
        move: updateStrokeAt,
        finish() {
          handledAt = Date.now();
          commitLiveStroke();
        },
        cancel: clearLiveStroke,
      },
      signal,
    );
    const onClickCapture = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      if (
        target.closest(
          ".step-header, .trace-header-toggle, .step-rail-skip, .subagent-header, .steps-header, .questions-header, .banner-toggle, .history-hint",
        )
      )
        return;
      const inContent = target.closest(".message-content, .msg-images");
      if (!inContent) {
        if (target.closest(".message-avatar-btn, .from-author")) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      // If pointerup/touchend didn't precede this click (e.g. keyboard or synthetic click), handle tap now.
      if (Date.now() - handledAt > 350) {
        handleTapOnContent(target, e.clientX, e.clientY);
      }
    };

    const preventNativeSelection = (e: Event) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(".message-content, .msg-images")) e.preventDefault();
    };

    container.addEventListener("click", onClickCapture, { capture: true, signal });
    for (const type of ["selectstart", "contextmenu", "dragstart"])
      container.addEventListener(type, preventNativeSelection, { signal });
    return () => {
      events.abort();
      cancelGesture.current = null;
    };
  }, [
    tool,
    messagesContainerRef,
    schedulePaint,
    commitLiveStroke,
    clearLiveStroke,
    handleTapOnContent,
  ]);
  const handleUndo = useCallback(() => {
    const prev = undoStack.at(-1);
    if (!prev || !draftKey || store.getSnapshot().target?.key !== draftKey) return;
    store.attachAnnotations(draftKey, prev);
    setUndoStack(undoStack.slice(0, -1));
    edit(null);
    if (prev.length === 0) setPickTrayOpen(false);
  }, [draftKey, store, undoStack, edit]);

  const runShortcut = useEffectEvent((key: InkShortcut) => {
    if (key === "Escape") {
      if (boxArmed) switchTool("pen");
      else if (liveStrokeRef.current) cancelGesture.current?.();
      else if (adjustEdge) setAdjustEdge(null);
      else if (editingKey) edit(null);
      else if (pickTrayOpen) setPickTrayOpen(false);
      else exitPickMode();
    } else if (key === "undo") handleUndo();
    else if (key === "b") toggleBoxArmed();
    else setActiveIntent(({ 1: "ask", 2: "adopt", 3: "fix" } as const)[key]);
  });
  useEffect(() => {
    if (!pickMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const key = inkShortcut(event);
      if (!key) return;
      // While docked, text input and its own menus take keyboard precedence.
      if (
        typing &&
        (key !== "Escape" ||
          document.querySelector('[aria-modal="true"]') ||
          (!pickTrayOpen &&
            document.querySelector(
              ".input-area :is(.command-popup, .mention-popup, .stop-popover, .schedule-popover), .pen-tools-popup",
            )))
      )
        return;
      const target = event.target;
      if (
        key !== "Escape" &&
        key !== "undo" &&
        target instanceof Element &&
        !target.closest(".pick-shell, .page-box-layer, [data-box-capture-trigger]") &&
        target.closest(
          'button, a[href], summary, [tabindex="0"], [role="button"], [role="menuitem"]',
        )
      )
        return;
      event.preventDefault();
      if (key === "Escape") event.stopImmediatePropagation();
      runShortcut(key);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pickMode, typing, pickTrayOpen]);

  const inkFor = useEffectEvent<PreviewListener["ink"]>((id) => {
    const picks = annotations
      .filter((p) => p.previewId === id && p.anchor)
      .map((p) => ({
        key: p.key,
        start: p.anchor!.start,
        end: p.anchor!.end,
        intent: p.intent,
      }));
    const own = picks.some((p) => p.key === editingKey);
    return {
      picking: !typing,
      active: tool === "pen",
      intent: activeIntent,
      editingKey: own ? editingKey : editingKey ? "other" : null,
      adjustEdge: own ? adjustEdge : null,
      picks,
    };
  });
  const onPreview = useEffectEvent<PreviewListener["action"]>((frame, action) => {
    if (typing) return;
    if (action.type === "shortcut") return runShortcut(action.key);
    if (boxArmed) return;
    if (action.type === "live") return setLiveExcerpt(action.excerpt || null);
    if (action.type === "edit") {
      if (
        action.key === null ||
        annotations.some((p) => p.previewId === frame.id && p.key === action.key)
      )
        edit(action.key);
      return;
    }
    const current =
      adjustEdge && annotations.find((p) => p.previewId === frame.id && p.key === editingKey);
    commitText(
      buildPreviewPick(frame, action, current ? current.intent : activeIntent),
      null,
      current ? current.key : undefined,
    );
    if (!current) edit(null);
    else setAdjustEdge(null);
  });
  useLayoutEffect(() => {
    if (pickMode) return listenToPreviews({ ink: inkFor, action: onPreview });
  }, [pickMode]);
  useLayoutEffect(() => {
    if (pickMode) refreshPreviewInk();
  }, [annotations, adjustEdge, activeIntent, tool, editingKey, pickMode]);

  const handleRecolorPick = useCallback(
    (key: string, intent: Intent) => {
      const item = store.getSnapshot().annotations.find((p) => p.key === key);
      if (!item || item.intent === intent) return;
      const updated = { ...item, intent };
      if (!item.anchor)
        return commitPicks((prev) => prev.map((p) => (p.key === key ? updated : p)));
      const row = rowFor(item);
      commitText(updated, row ? buildTextIndex(row) : null, key);
    },
    [store, commitPicks, commitText, rowFor],
  );
  const handleRemoveDraftPick = useCallback(
    (key: string) => {
      commitPicks((prev) => {
        const remaining = prev.filter((p) => p.key !== key);
        if (!remaining.length) setPickTrayOpen(false);
        return remaining;
      });
      if (editingKeyRef.current === key) edit(null);
    },
    [commitPicks, edit],
  );

  const handleMoveDraftPick = useCallback(
    (index: number, delta: -1 | 1) => {
      commitPicks((prev) => movePick(prev, index, delta));
    },
    [commitPicks],
  );

  const handleClearDraftPicks = useCallback(() => {
    discardPendingBoxes();
    commitPicks(() => []);
    edit(null);
    setPickTrayOpen(false);
  }, [commitPicks, discardPendingBoxes, edit]);

  const handleExpandPick = useCallback(
    (item: PickItem, scope: "block" | "message") => {
      const ws = item.sourceWsId && sources.current.get(item.sourceWsId);
      if (!ws) return;
      const msg = ws.messages.find((m) => m.id === item.messageId);
      if (!msg) return;
      let expanded: PickItem;
      if (scope === "message") expanded = buildWholeMessagePick(msg, ws, item.intent);
      else {
        const row = rowFor(item);
        if (!row || !item.blockPath) return;
        const target = resolveDomPath(row, item.blockPath);
        const block = target && resolvePickTarget(target, row);
        if (!block) return;
        expanded = buildBlockPick(msg, ws, block, item.intent);
      }
      commitPicks((prev) =>
        prev.filter((p) => p.key !== expanded.key).map((p) => (p.key === item.key ? expanded : p)),
      );
      if (editingKeyRef.current === item.key) edit(expanded.key);
    },
    [commitPicks, edit, rowFor],
  );

  const editingPick = editingKey ? (annotations.find((p) => p.key === editingKey) ?? null) : null;
  const jump = usePickJump(messagesContainerRef, activeWs.id, editingPick, onJumpToMark);
  const handleEditPagePick = useCallback(
    (key: string) => {
      edit(key);
      setPickTrayOpen(false);
    },
    [edit],
  );
  const handleJumpToPick = useCallback(
    (pick: PickItem) => {
      switchTool("pen");
      handleEditPagePick(pick.key);
      jump(pick);
    },
    [jump, handleEditPagePick, switchTool],
  );
  const handleCaptureBox = useCallback(
    async (box: ViewportRect) => {
      const appRoot = document.querySelector(".app") ?? document.body;
      const epoch = generation.current;
      // Pointer-up commits the box. Reopening the toolbar while an image is
      // decoding can start another crop before the first one settles.
      setPendingBoxes((n) => n + 1);
      try {
        const item = await capturePageRegion(
          box,
          appRoot,
          activeIntentRef.current,
          activeWs.agents,
          activeWs.messages,
          activeWs.id,
          asides,
        );
        if (!item || epoch !== generation.current) return;
        commitPicks((prev) => [...prev, item]);
      } finally {
        if (epoch === generation.current) setPendingBoxes((n) => n - 1);
      }
    },
    [activeWs, asides, commitPicks],
  );

  return {
    pickMode,
    typing,
    startTyping,
    activeIntent,
    setActiveIntent: choosePen,
    boxArmed,
    toggleBoxArmed,
    handleCaptureBox,
    editingPick,
    edit,
    adjustEdge,
    setAdjustEdge,
    liveExcerpt,
    canUndo: undoStack.length > 0,
    handleUndo,
    pickTrayOpen,
    setPickTrayOpen,
    enterPickMode,
    pendingBox: pendingBoxes > 0,
    activate,
    exitPickMode,
    handleRecolorPick,
    handleRemoveDraftPick,
    handleMoveDraftPick,
    handleClearDraftPicks,
    handleExpandPick,
    handleEditPagePick,
    handleJumpToPick,
  };
}
