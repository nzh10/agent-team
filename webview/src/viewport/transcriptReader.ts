import type { SearchHits } from "./searchHits";
import { revealMark, type ScrollMark } from "./revealMark";

type SearchHitsCtor = typeof import("./searchHits").SearchHits;
let searchHitsCtor: SearchHitsCtor | null = null;
let searchHitsLoading: Promise<SearchHitsCtor> | null = null;
function loadSearchHits(): Promise<SearchHitsCtor> {
  if (searchHitsCtor) return Promise.resolve(searchHitsCtor);
  searchHitsLoading ??= import("./searchHits").then(
    ({ SearchHits }) => {
      searchHitsCtor = SearchHits;
      return SearchHits;
    },
    (error: unknown) => {
      searchHitsLoading = null;
      throw error;
    },
  );
  return searchHitsLoading;
}
import type { KeyboardEvent, RefObject } from "react";
import { projectAsideDisplayItems } from "../domain/client";
import type { AsideJumpTarget, Message, Workspace } from "../domain/client";
import { isTranscriptTailAhead } from "./jumpLatest";
import {
  classifyResizeAction,
  readingAnchorElement,
  rememberReadingPosition,
  restoreReadingPosition,
  scrollFollowsTail,
  type PrependAnchor,
  type ReadingPosition,
} from "./readingAnchor";
import { attachTranscriptTailSlack, watchForwardTranscriptScroll } from "./transcriptTailSlack";
import { sameKey, TranscriptWindow } from "./transcriptWindow";
import { healViewport, isAtBottom, settleScroller } from "./viewportHeal";

// History lookup stays contiguous and bounded on older servers without `around`.
const JUMP_PAGE = 200;
const JUMP_MAX_PAGES = 10;
const AROUND_PAGE = 60;
const BACKFILL_TARGET = 50;
const NO_MESSAGES: Message[] = [];

type ColdPage = { id: string; epoch: number; pending: boolean };
export interface JumpProgress {
  label?: string;
  loaded: number;
  around: boolean;
}
type PendingJump = {
  wsId: string;
  // Anchor (parent) message: the window anchor and fallback landing row.
  msgId: string;
  asideId?: string;
  asideMessageId?: string;
  pages: number;
  aroundRequested?: boolean;
  asidePages: number;
  asideWaits: number;
  asideLoadEpoch?: number;
  asideExpanded?: boolean;
  fromSearch: boolean;
  turn?: { quote?: (message: Message) => void; advisorId?: string; label?: string };
  query?: string;
  mark?: ScrollMark;
};
type TailSlack = ReturnType<typeof attachTranscriptTailSlack>;

export interface TranscriptReadingContext {
  appRef: RefObject<HTMLDivElement | null>;
  activeWsId: string | null;
  activeWs: Workspace | undefined;
  connected: boolean;
  snapshotReady: boolean;
  connectionEpoch: number;
  historyWindow?: boolean;
  hasError: boolean;
  // False while the lazy transcript renderer chunk is still loading for a
  // non-empty workspace so layout reconciliation waits for real DOM rows.
  rendererReady?: boolean;
  refreshPending?: (wsId: string) => boolean;
  loadMessages: (wsId: string, before?: number, pageSize?: number) => boolean;
  loadMessagesAfter?: (wsId: string, after: number, pageSize?: number) => boolean;
  loadMessagesAround?: (wsId: string, around: string, pageSize?: number) => boolean;
  cancelLoadingAround?: (wsId: string) => void;
  peekMessage?: (
    wsId: string,
    msgId: string,
    onResult: (msg: Message | undefined) => void,
  ) => () => void;
  setNotice: (notice: string) => void;
  // Aside targets live outside the root transcript: the shell owns their
  // local fold choices and the aside records, the reader owns the seek.
  getAside?: (asideId: string) => Workspace | undefined;
  expandAside?: (asideId: string) => void;
  asides?: readonly Workspace[];
}

// Arbitrates per-workspace reading anchors, tail-following, history paging,
// jump-to-message seek, tail-slack, and the unified ResizeObserver.
export class TranscriptReader {
  readonly messagesContainerRef: RefObject<HTMLDivElement | null> = { current: null };
  private readonly listeners = new Set<() => void>();
  private readonly positions = new Map<string, ReadingPosition>();
  private readonly win = new TranscriptWindow(this.messagesContainerRef);
  private state = {
    following: true,
    latestTailAhead: false,
    highlightMsgId: null as string | null,
    highlightAsideMsgId: null as string | null,
    coldPage: null as ColdPage | null,
    pendingJump: null as PendingJump | null,
    search: null as { index: number; count: number; target: PendingJump } | null,
    windowRev: 0,
  };
  private sessionId: string | null = null;
  private lastTop = 0;
  private echoTop: number | null = null;
  private prepend: PrependAnchor | null = null;
  private msgCount = 0;
  private wasStreaming = false;
  private wasDetached = false;
  private restoreAroundTried = new Map<string, string>();
  private committedGeometry: TranscriptWindow["geometry"] | null = null;
  private layoutKey: readonly unknown[] = [];
  private tailSlack: TailSlack | null = null;
  private observer: ResizeObserver | undefined;
  private hits?: SearchHits;
  private pendingSearchJump: PendingJump | null = null;
  private cancelPeek: (() => void) | null = null;
  private highlightTimer: ReturnType<typeof setTimeout> | undefined;
  private cancelIdleBackfill?: () => void;
  private backfillAttempted = false;
  private loadSync = { id: null as string | null, epoch: -1, ready: false, loaded: true };

  constructor(private ctx: TranscriptReadingContext) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = () => this.state;
  syncContext(ctx: TranscriptReadingContext) {
    this.ctx = ctx;
  }
  isFollowingTail = () => this.state.following;
  forgetReadingPosition = (id: string) => {
    this.positions.delete(id);
    this.restoreAroundTried.delete(id);
  };
  clearPendingPeek = () => {
    this.cancelPeek?.();
    this.cancelPeek = null;
  };
  cancelPendingJump = () => {
    this.pendingSearchJump = null;
    this.clearPendingPeek();
    const jump = this.state.pendingJump;
    if (jump?.aroundRequested) this.ctx.cancelLoadingAround?.(jump.wsId);
    this.setState({ pendingJump: null });
  };
  dismissSearch = () => {
    this.pendingSearchJump = null;
    this.hits?.dispose();
    this.hits = undefined;
    if (this.state.pendingJump?.query) this.cancelPendingJump();
    if (this.state.search)
      this.setState({ search: null, highlightMsgId: null, highlightAsideMsgId: null });
  };
  stepSearch = (delta: number) => {
    const host = this.messagesContainerRef.current;
    if (!host || !this.hits?.target.isConnected) return;
    if (this.hits.center(host, delta)) this.commitScroll(host, null, true, { following: false });
  };
  dispose() {
    this.pendingSearchJump = null;
    this.clearPendingPeek();
    this.hits?.dispose();
    clearTimeout(this.highlightTimer);
    this.cancelIdleBackfill?.();
    this.cancelIdleBackfill = undefined;
  }

  private setState(patch: Partial<typeof this.state>) {
    const nextPatch = { ...patch, windowRev: this.win.rev };
    const keys = Object.keys(nextPatch) as (keyof typeof this.state)[];
    if (!keys.some((k) => !Object.is(this.state[k], nextPatch[k]))) return;
    this.state = { ...this.state, ...nextPatch };
    for (const fn of this.listeners) fn();
  }

  private get messages(): readonly Message[] {
    return this.ctx.activeWs?.messages ?? NO_MESSAGES;
  }

  private rowsReady(ws: Workspace | undefined = this.ctx.activeWs): ws is Workspace {
    return !!ws?.messagesLoaded && (ws.messages.length === 0 || (this.ctx.rendererReady ?? true));
  }

  private latestTailAheadNow() {
    const ws = this.ctx.activeWs;
    if (ws?.hasNewer) return true;
    const el = this.messagesContainerRef.current;
    const tail = this.win.contentRef.current?.lastElementChild;
    const latest = this.rowsReady(ws) && ws.messages.at(-1);
    return !!(el && tail && latest && isTranscriptTailAhead(el, tail, latest.id));
  }

  private syncLatest() {
    this.setState({ latestTailAhead: this.latestTailAheadNow() });
  }

  selectWindow() {
    const ws = this.ctx.activeWs;
    const wsId = ws?.id;
    const msgs = this.rowsReady(ws) ? ws.messages : NO_MESSAGES;
    const p = this.prepend;
    const prepend =
      p && p.wsId === wsId && p.firstId !== msgs[0]?.id && !p.position.following
        ? p.position
        : undefined;
    const jump = this.state.pendingJump;
    const jumpId =
      !jump?.turn?.quote && jump?.wsId === this.ctx.activeWsId ? `msg-${jump.msgId}` : undefined;
    this.win.select(wsId, msgs, jumpId, prepend, wsId ? this.positions.get(wsId) : undefined);
    return {
      content: this.win.contentRef,
      geometry: this.win.geometry,
      indices: this.win.indices,
      range: this.win.range,
      tabAcrossWindow: this.tabAcrossWindow,
    };
  }

  saveReadingPosition = () => this.savePosition();

  private savePosition(following = this.state.following) {
    const ws = this.ctx.activeWs;
    const el = this.messagesContainerRef.current;
    if (!el || !this.rowsReady(ws) || this.sessionId !== ws.id) return;
    const pos = rememberReadingPosition(el, following);
    if (!pos.following && pos.id)
      pos.timestamp = ws.messages.find((m) => `msg-${m.id}` === pos.id)?.timestamp;
    this.positions.set(ws.id, pos);
    this.restoreAroundTried.delete(ws.id);
  }

  private commitScroll(
    el: HTMLElement,
    pos: ReadingPosition | null,
    save: boolean,
    patch?: Partial<typeof this.state>,
  ) {
    if (pos) restoreReadingPosition(el, pos);
    this.echoTop = this.lastTop = el.scrollTop;
    if (save) this.savePosition(patch?.following ?? this.state.following);
    this.setState({ ...patch, latestTailAhead: this.latestTailAheadNow() });
  }

  private pinOffset(el: HTMLElement, following: boolean) {
    if (el.scrollTop !== this.lastTop) this.echoTop = el.scrollTop;
    this.lastTop = el.scrollTop;
    this.savePosition(following);
    this.setState({ following, latestTailAhead: this.latestTailAheadNow() });
  }

  private rememberPrepend(wsId: string, firstId: string) {
    const el = this.messagesContainerRef.current;
    if (!el) return;
    this.prepend = {
      wsId,
      firstId,
      height: el.scrollHeight,
      top: el.scrollTop,
      position: rememberReadingPosition(el, false),
    };
  }

  private loadOlderAtTop() {
    const el = this.messagesContainerRef.current;
    const ws = this.ctx.activeWs;
    if (
      !el ||
      !ws ||
      this.sessionId !== ws.id ||
      ws.loadingOlder ||
      ws.loadingAround ||
      ws.messagesEpoch === -1
    )
      return;
    if (el.scrollTop < 640 && ws.hasMore && ws.messages[0]) {
      this.rememberPrepend(ws.id, ws.messages[0].id);
      this.ctx.loadMessages(ws.id, ws.messages[0].timestamp);
    }
  }

  private loadNewerAtBottom() {
    const el = this.messagesContainerRef.current;
    const ws = this.ctx.activeWs;
    if (!el || !ws || this.sessionId !== ws.id || !ws.hasNewer || ws.loadingNewer) return;
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
    const newest = ws.messages.at(-1);
    if (remaining < 480 && newest) {
      this.ctx.loadMessagesAfter?.(ws.id, newest.timestamp);
    }
  }

  private followTail(el: HTMLElement) {
    if (!this.state.following || this.ctx.activeWs?.hasNewer) return;
    // Native scrolling updates scrollTop before the scroll event arrives; never undo upward moves.
    if (el.scrollTop < this.lastTop && !isAtBottom(el, 1)) {
      this.savePosition(false);
      this.setState({ following: false });
    } else {
      el.scrollTop = el.scrollHeight;
      this.lastTop = el.scrollTop;
    }
  }

  syncHistoryLoading() {
    const { activeWsId, activeWs, connected, snapshotReady, connectionEpoch, hasError } = this.ctx;
    const loaded = !activeWs || !!activeWs.messagesLoaded;
    const prev = this.loadSync;
    const ready = connected && snapshotReady;
    this.loadSync = { id: activeWsId, epoch: connectionEpoch, ready, loaded };
    const patch: Partial<typeof this.state> = {};
    if (prev.id !== activeWsId || prev.epoch !== connectionEpoch || !ready) {
      this.cancelIdleBackfill?.();
      this.cancelIdleBackfill = undefined;
      this.backfillAttempted = false;
    }
    if (prev.id !== activeWsId) {
      this.clearPendingPeek();
      if (this.state.pendingJump?.aroundRequested) {
        this.ctx.cancelLoadingAround?.(this.state.pendingJump.wsId);
        patch.pendingJump = null;
      }
      this.hits?.dispose();
      this.hits = undefined;
      patch.search = null;
      clearTimeout(this.highlightTimer);
      patch.highlightMsgId = null;
      patch.highlightAsideMsgId = null;
    }
    const needFresh =
      ready && (prev.id !== activeWsId || prev.epoch !== connectionEpoch || !prev.ready);
    // The open workspace dropped its history (archived while in view): fetch again.
    const evicted = connected && prev.id === activeWsId && prev.loaded && !loaded;
    let cold = this.state.coldPage;
    const freshTail = loaded && activeWs?.messagesEpoch === connectionEpoch && !activeWs.hasNewer;
    if (activeWsId && activeWs?.id === activeWsId && ((needFresh && !freshTail) || evicted)) {
      const limit = typeof window !== "undefined" && window.innerWidth < 768 ? 12 : 15;
      const sent = this.ctx.loadMessages(activeWsId, undefined, limit);
      if (activeWs?.id === activeWsId && !activeWs.messagesLoaded && !activeWs.messages.length)
        cold = { id: activeWsId, epoch: connectionEpoch, pending: sent };
    }
    if (cold) {
      if (loaded || this.messages.length || !connected) cold = null;
      else if (hasError && cold.pending) cold = { ...cold, pending: false };
    }
    patch.coldPage = cold;
    this.setState(patch);
  }

  private idleBackfillEligible(ws: Workspace | undefined): ws is Workspace {
    return (
      this.rowsReady(ws) &&
      ws.id === this.sessionId &&
      this.ctx.connected &&
      this.ctx.snapshotReady &&
      ws.messagesEpoch === this.ctx.connectionEpoch &&
      !!ws.hasMore &&
      !ws.hasNewer &&
      !ws.loadingOlder &&
      !ws.loadingAround &&
      !this.state.pendingJump &&
      ws.messages.length > 0 &&
      ws.messages.length < BACKFILL_TARGET
    );
  }

  private scheduleIdleBackfill() {
    if (
      this.cancelIdleBackfill ||
      this.backfillAttempted ||
      !this.idleBackfillEligible(this.ctx.activeWs)
    )
      return;
    const backfill = () => {
      this.cancelIdleBackfill = undefined;
      const ws = this.ctx.activeWs;
      if (!this.idleBackfillEligible(ws)) return;
      this.backfillAttempted = true;
      const first = ws.messages[0];
      this.rememberPrepend(ws.id, first.id);
      if (!this.ctx.loadMessages(ws.id, first.timestamp, BACKFILL_TARGET - ws.messages.length))
        this.prepend = null;
    };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(backfill);
      this.cancelIdleBackfill = () => cancelIdleCallback(id);
    } else {
      const id = setTimeout(backfill, 250);
      this.cancelIdleBackfill = () => clearTimeout(id);
    }
  }

  attachHost(): () => void {
    const host = this.messagesContainerRef.current;
    const list = this.win.contentRef.current;
    if (!host || !list) return () => {};
    const slack = attachTranscriptTailSlack(host, list, () => {
      if (this.sessionId === this.ctx.activeWsId) this.pinOffset(host, false);
    });
    this.tailSlack = slack;
    const unwatch = watchForwardTranscriptScroll(
      host,
      () =>
        this.sessionId === this.ctx.activeWsId &&
        (slack.active || (!this.state.following && isAtBottom(host, 1))),
      () => {
        slack.clear();
        this.pinOffset(host, !this.ctx.activeWs?.hasNewer && isAtBottom(host, 1));
      },
    );
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      let prevH = host.clientHeight;
      let prevRange = host.scrollHeight - prevH;
      observer = new ResizeObserver((entries) => {
        const hadSlack = slack.active;
        slack.reconcile();
        // Measure provisional pages but don't turn their spacer into a new
        // reading request while backfill is still locating the saved row.
        const wsId = this.sessionId === this.ctx.activeWs?.id ? this.sessionId : undefined;
        this.win.observeResize(
          host,
          list,
          entries,
          wsId,
          this.messages,
          wsId ? this.positions.get(wsId) : undefined,
        );
        const nextH = host.clientHeight;
        const nextRange = host.scrollHeight - nextH;
        let nextFollowing: boolean | undefined;
        const reflowing = this.win.reflowing();
        if (this.sessionId === this.ctx.activeWsId && reflowing) {
          const saved = this.positions.get(this.sessionId ?? "");
          // Width reflow moves mounted rows before the window's React commit.
          // Restore the current DOM now, then repeat after new-width spacers commit.
          if (
            !this.state.following &&
            !slack.pending &&
            Math.abs(host.scrollTop - this.lastTop) < 1 &&
            saved?.following === false &&
            readingAnchorElement(host, saved.id)
          ) {
            restoreReadingPosition(host, saved);
            this.echoTop = this.lastTop = host.scrollTop;
          }
        } else if (this.sessionId === this.ctx.activeWsId) {
          const action = classifyResizeAction(
            this.state.following,
            hadSlack,
            slack.pending,
            prevH,
            nextH,
            prevRange,
            nextRange,
            host.scrollTop,
            this.lastTop,
          );
          if (action === "reattach-bottom") {
            // A resize can reach the bottom of a historical slice, not the live tail.
            if (!this.ctx.activeWs?.hasNewer) {
              nextFollowing = true;
              this.lastTop = host.scrollTop;
              this.savePosition(true);
            }
          } else if (action === "pin-bottom") host.scrollTop = host.scrollHeight;
          else if (action === "restore-anchor") {
            const saved = this.positions.get(this.sessionId ?? "");
            if (saved?.following === false && readingAnchorElement(host, saved.id)) {
              restoreReadingPosition(host, saved);
              this.lastTop = host.scrollTop;
            }
          }
        }
        this.setState({
          ...(nextFollowing !== undefined && { following: nextFollowing }),
          latestTailAhead: this.latestTailAheadNow(),
        });
        prevH = nextH;
        prevRange = nextRange;
      });
      observer.observe(host);
      observer.observe(list);
      this.observer = observer;
      this.win.resetRowObserver();
    }
    return () => {
      unwatch();
      slack.dispose();
      this.tailSlack = null;
      observer?.disconnect();
      this.observer = undefined;
      this.win.resetRowObserver();
    };
  }

  onLayoutCommit() {
    const ws = this.ctx.activeWs;
    const msgs = this.messages;
    const ready = this.rowsReady(ws);
    this.win.syncMounted(ws?.id, msgs, this.observer);
    const lKey = [ws, this.ctx.connected, this.ctx.snapshotReady, ready, this.win.geometry, msgs];
    if (!sameKey(lKey, this.layoutKey)) {
      this.layoutKey = lKey;
      this.reconcileLayout();
    }
    if (this.hits && !this.hits.target.isConnected) this.dismissSearch();
    this.resolvePendingJump();
    this.scheduleIdleBackfill();
    const el = this.messagesContainerRef.current;
    if (
      el &&
      ready &&
      this.sessionId === ws.id &&
      // A pending jump pins the target window. Tracking the old viewport
      // would request the tail again on every render while history loads.
      !this.state.pendingJump &&
      this.win.track(el, ws.id, msgs, this.state.following)
    )
      this.setState({});
  }

  private reconcileLayout() {
    this.tailSlack?.reconcile();
    const geometryChanged =
      this.committedGeometry !== null && this.committedGeometry !== this.win.geometry;
    this.committedGeometry = this.win.geometry;
    const ws = this.ctx.activeWs;
    const msgs = this.messages;
    const el = this.messagesContainerRef.current;
    if (!el || !this.rowsReady(ws)) {
      this.sessionId = null;
      return this.syncLatest();
    }
    let saved = this.positions.get(ws.id) ?? { following: true };
    const oldest = msgs[0];
    // The newest page can be disjoint even if cached history let us restore first.
    if (
      !this.state.pendingJump &&
      !saved.following &&
      saved.timestamp != null &&
      ws.hasMore &&
      oldest &&
      oldest.timestamp >= saved.timestamp &&
      !this.win.geometry.indexById.has(saved.id ?? "")
    ) {
      const savedMsgId = saved.id?.startsWith("msg-") ? saved.id.slice(4) : undefined;
      if (savedMsgId && this.restoreAroundTried.get(ws.id) === savedMsgId && !ws.loadingAround) {
        // Anchored restore already returned empty (message gone); fall back to tail instead of looping.
        this.restoreAroundTried.delete(ws.id);
        this.positions.delete(ws.id);
        saved = { following: true };
      } else {
        this.sessionId = null;
        this.setState({ following: false, latestTailAhead: this.latestTailAheadNow() });
        if (this.ctx.connected && this.ctx.snapshotReady && !ws.loadingOlder && !ws.loadingAround) {
          if (this.ctx.historyWindow && this.ctx.loadMessagesAround && savedMsgId) {
            this.restoreAroundTried.set(ws.id, savedMsgId);
            this.ctx.loadMessagesAround(ws.id, savedMsgId, AROUND_PAGE);
          } else {
            this.ctx.loadMessages(ws.id, oldest.timestamp, JUMP_PAGE);
          }
        }
        return;
      }
    }
    if (!saved.following && saved.id && this.win.geometry.indexById.has(saved.id)) {
      this.restoreAroundTried.delete(ws.id);
    }
    const streaming = msgs.some((m) => m.status === "streaming");
    const detached = !!ws.hasNewer;
    if (this.sessionId !== ws.id) {
      this.sessionId = ws.id;
      this.prepend = null;
      this.win.clearRestore();
      this.msgCount = msgs.length;
      this.wasStreaming = streaming;
      this.wasDetached = detached;
      return this.commitScroll(el, saved, false, { following: !detached && saved.following });
    }
    const pending = this.win.consumeRestore(ws.id);
    if (pending) {
      this.commitScroll(el, pending.position, true);
      if (pending.backfill) this.loadOlderAtTop();
    }
    const prevCount = this.msgCount;
    const wasStreaming = this.wasStreaming;
    const wasDetached = this.wasDetached;
    this.msgCount = msgs.length;
    this.wasStreaming = streaming;
    this.wasDetached = detached;

    const anchor = this.prepend;
    if (anchor?.wsId === ws.id && msgs[0]?.id !== anchor.firstId) {
      this.prepend = null;
      const pos = anchor.position;
      // Relative coordinates include any compensation performed by the browser.
      if (!pos.following && pos.id && readingAnchorElement(el, pos.id)) {
        restoreReadingPosition(el, pos);
        // Carry the measured anchor into the follow-up commit as spacers settle.
        this.win.moveTo(ws.id, pos);
      } else {
        el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
      }
      return this.commitScroll(el, null, true);
    }
    if (
      geometryChanged &&
      !pending &&
      !this.state.following &&
      !this.tailSlack?.pending &&
      !saved.following &&
      Math.abs(el.scrollTop - this.lastTop) < 1 &&
      readingAnchorElement(el, saved.id)
    ) {
      // A refreshed page can change spacer estimates without resizing the viewport.
      this.commitScroll(el, saved, true);
    }
    if (wasDetached && !detached && this.state.following) {
      return this.commitScroll(el, { following: true }, true);
    }
    if (msgs.length > prevCount || streaming || wasStreaming) this.followTail(el);
    this.syncLatest();
  }

  private asideById(asideId: string): Workspace | undefined {
    return this.ctx.getAside?.(asideId) ?? this.ctx.asides?.find((a) => a.id === asideId);
  }

  // Land on `el` (a root message row, or an aside turn inside the anchor
  // row). The window keeps the anchor row mounted either way, so an aside
  // landing restores through the anchor message alignment, not the turn's.
  private settleJump(
    el: HTMLElement,
    opts: {
      focus: boolean;
      anchorEl?: HTMLElement;
      highlightMsgId: string | null;
      highlightAsideMsgId: string | null;
    },
  ) {
    const ws = this.ctx.activeWs;
    const scroller = this.messagesContainerRef.current;
    if (!ws || !scroller?.contains(el)) return;
    const jump = this.state.pendingJump;
    const wantsHits = !!jump?.query && (!jump.asideId || !!opts.highlightAsideMsgId);
    if (wantsHits && !searchHitsCtor) {
      if (this.pendingSearchJump !== jump) {
        this.pendingSearchJump = jump;
        void loadSearchHits().then(
          () => {
            if (this.pendingSearchJump === jump) {
              this.pendingSearchJump = null;
              if (this.state.pendingJump === jump) this.setState({ pendingJump: { ...jump } });
            }
          },
          () => {
            if (this.pendingSearchJump === jump) {
              this.pendingSearchJump = null;
              if (this.state.pendingJump === jump) {
                this.ctx.setNotice("Could not load search highlights.");
                this.setState({ pendingJump: { ...jump, query: undefined } });
              }
            }
          },
        );
      }
      return;
    }
    this.pendingSearchJump = null;
    this.tailSlack?.finishMotions();
    this.tailSlack?.clear();
    const before = scroller.scrollTop;
    if (opts.focus) el.focus({ preventScroll: true });
    if (wantsHits && searchHitsCtor) {
      this.hits = new searchHitsCtor(
        el,
        jump.query!,
        (index, count) => this.setState({ search: { index, count, target: jump } }),
        this.dismissSearch,
      );
    }
    if (!this.hits?.center(scroller)) el.scrollIntoView({ behavior: "instant", block: "center" });
    const after = scroller.scrollTop;
    this.lastTop = after;
    const anchorEl = opts.anchorEl ?? el;
    // Keep the target and its measured alignment when the next window replaces the jump window.
    this.win.moveTo(ws.id, {
      following: false,
      id: anchorEl.id,
      offset: anchorEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      top: after,
    });
    this.savePosition(false);
    if (after !== before) this.echoTop = after;
    this.setState({
      pendingJump: null,
      highlightMsgId: jump?.mark ? null : opts.highlightMsgId,
      highlightAsideMsgId: jump?.mark ? null : opts.highlightAsideMsgId,
      following: false,
      latestTailAhead: this.latestTailAheadNow(),
    });
    // A newly mounted row already jumped instantly. Correct its alignment in
    // the same motion, before spacer reconciliation can interrupt a smooth scroll.
    if (jump?.mark) revealMark(scroller, jump.mark, "instant");
    else if (!this.hits)
      this.highlightTimer = setTimeout(
        () => this.setState({ highlightMsgId: null, highlightAsideMsgId: null }),
        2000,
      );
  }

  private resolvePendingJump() {
    const jump = this.state.pendingJump;
    if (!jump) return;
    if (this.ctx.activeWsId !== jump.wsId) return this.cancelPendingJump();
    const ws = this.ctx.activeWs;
    if (!this.rowsReady(ws)) return;
    // Wait for the destination workspace before writing its earlier-turn fold.
    if (jump.asideId && !jump.asideExpanded && this.asideById(jump.asideId)) {
      this.ctx.expandAside?.(jump.asideId);
      this.setState({ pendingJump: { ...jump, asideExpanded: true } });
      return;
    }
    // A cold sidebar knows which advisor is busy before its parent page
    // supplies the actual reply. Wait for that bundle before fetching separately.
    const advisorId = jump.turn?.advisorId;
    if (advisorId && jump.asideId && !jump.asideMessageId) {
      const aside = this.asideById(jump.asideId);
      if (aside && aside.messagesEpoch === this.ctx.connectionEpoch) {
        const reply = aside.messages.find(
          (m) => m.agentId === advisorId && m.status === "streaming",
        );
        if (reply) return this.setState({ pendingJump: { ...jump, asideMessageId: reply.id } });
      } else if (
        aside &&
        this.ctx.connected &&
        this.win.geometry.indexById.has("msg-" + jump.msgId)
      ) {
        if (this.ctx.refreshPending?.(ws.id) || this.ctx.refreshPending?.(aside.id)) return;
        if (jump.asideLoadEpoch !== this.ctx.connectionEpoch && this.ctx.loadMessages(aside.id)) {
          return this.setState({
            pendingJump: { ...jump, asideLoadEpoch: this.ctx.connectionEpoch },
          });
        }
      }
    }
    // Aside landing first: only the mounted, expanded turn settles. A turn
    // that exists in loaded messages but is not mounted yet keeps waiting
    // (bounded) while the anchor row mounts; a turn absent from loaded
    // messages pages the aside's own history before any anchor fallback.
    if (jump.asideId && jump.asideMessageId) {
      const scroller = this.messagesContainerRef.current;
      const aside = this.asideById(jump.asideId);
      let turnId = jump.asideMessageId;
      if (aside?.messages.some((m) => m.id === turnId && m.kind === "user" && m.aside?.fanout)) {
        const group = projectAsideDisplayItems(aside.messages).find(
          (item) => item.kind === "user" && item.inputs.some((m) => m.id === turnId),
        );
        if (group?.kind === "user") turnId = group.primary.id;
      }
      const el = document.getElementById(`aside-msg:${turnId}`);
      if (el && scroller?.contains(el) && jump.asideExpanded) {
        const anchorEl = document.getElementById(`msg-${jump.msgId}`) ?? undefined;
        return this.settleJump(el, {
          focus: true,
          anchorEl,
          highlightMsgId: null,
          highlightAsideMsgId: turnId,
        });
      }
      if (!aside) {
        // Fall through to the anchor landing below.
      } else if (!aside.messagesLoaded) {
        if (!this.ctx.connected || !this.ctx.snapshotReady) return;
        if (jump.asideLoadEpoch !== this.ctx.connectionEpoch && this.ctx.loadMessages(aside.id)) {
          this.setState({
            pendingJump: { ...jump, asideLoadEpoch: this.ctx.connectionEpoch },
          });
        }
        return;
      } else if (aside.loadingOlder) {
        return;
      } else if (aside.messages.some((m) => m.id === jump.asideMessageId)) {
        if (jump.asideWaits < 3 && this.win.geometry.indexById.has(`msg-${jump.msgId}`)) {
          this.setState({ pendingJump: { ...jump, asideWaits: jump.asideWaits + 1 } });
          return;
        }
        if (!this.win.geometry.indexById.has(`msg-${jump.msgId}`)) return this.pageRootJump(jump);
        // Loaded but never mounted: fall through to the anchor landing.
      } else if (aside.hasMore && aside.messages[0] && jump.asidePages < JUMP_MAX_PAGES) {
        if (!this.ctx.connected || !this.ctx.snapshotReady) return;
        if (this.ctx.loadMessages(aside.id, aside.messages[0].timestamp, JUMP_PAGE)) {
          this.setState({ pendingJump: { ...jump, asidePages: jump.asidePages + 1 } });
        }
        return;
      } else if (aside.hasMore && jump.asidePages >= JUMP_MAX_PAGES) {
        // Stopping early cannot establish whether the reply still exists.
        this.ctx.setNotice("Couldn’t reach this older Aside reply.");
        return this.setState({ pendingJump: null });
      }
      // Exhausted aside history: fall through to the anchor landing below.
    }
    const targetId = `msg-${jump.msgId}`;
    const index = this.win.geometry.indexById.get(targetId);
    if (index !== undefined) {
      // Paging a quote needs the original body, not a mounted row or a scroll.
      if (jump.turn?.quote) {
        jump.turn.quote(ws.messages[index]);
        return this.setState({ pendingJump: null });
      }
      const target = document.getElementById(targetId);
      const scroller = this.messagesContainerRef.current;
      if (!target || !scroller?.contains(target)) return;
      if (jump.turn && jump.asideId) {
        const header = target.parentElement?.querySelector<HTMLElement>(".aside-card-header");
        if (header)
          return this.settleJump(header, {
            anchorEl: target,
            focus: false,
            highlightMsgId: null,
            highlightAsideMsgId: null,
          });
      }
      return this.settleJump(target, {
        focus: !jump.fromSearch,
        highlightMsgId: jump.msgId,
        highlightAsideMsgId: null,
      });
    }
    return this.pageRootJump(jump);
  }

  private pageRootJump(jump: PendingJump) {
    const ws = this.ctx.activeWs;
    if (!this.rowsReady(ws)) return;
    if (!this.ctx.connected || !this.ctx.snapshotReady || ws.loadingOlder || ws.loadingAround)
      return;
    // Anchored window jump: one O(1) round-trip centered on the target without pulling
    // thousands of intermediate messages into browser memory.
    if (this.ctx.historyWindow && this.ctx.loadMessagesAround && !jump.turn?.quote) {
      if (jump.aroundRequested) {
        if (!this.ctx.refreshPending?.(ws.id)) {
          this.setState({ pendingJump: null });
          if (jump.fromSearch || jump.turn)
            this.ctx.setNotice("That message is no longer in the history.");
        }
        return;
      }
      if (!this.ctx.loadMessagesAround(ws.id, jump.msgId, AROUND_PAGE)) {
        this.ctx.setNotice("Could not load older messages.");
        return this.cancelPendingJump();
      }
      this.setState({ pendingJump: { ...jump, aroundRequested: true } });
      return;
    }
    const oldest = ws.messages[0];
    if (ws.hasMore && oldest && jump.pages < JUMP_MAX_PAGES) {
      this.rememberPrepend(ws.id, oldest.id);
      if (!this.ctx.loadMessages(ws.id, oldest.timestamp, JUMP_PAGE)) {
        this.prepend = null;
        this.ctx.setNotice("Could not load older messages.");
        return this.cancelPendingJump();
      }
      this.setState({ pendingJump: { ...jump, pages: jump.pages + 1 } });
    } else if (!this.ctx.refreshPending?.(ws.id)) {
      this.setState({ pendingJump: null });
      if (jump.fromSearch || jump.turn)
        this.ctx.setNotice(
          ws.hasMore
            ? "Couldn’t reach this older message."
            : "That message is no longer in the history.",
        );
    }
  }

  onMessagesScrollTrack = () => {
    const el = this.messagesContainerRef.current;
    if (!el) return;
    // Rewrapping a tall row can clamp scrollTop; its width observer restores the reader.
    if (
      !this.state.following &&
      el.scrollTop < this.lastTop &&
      isAtBottom(el, 1) &&
      this.win.reflowing()
    )
      return;
    if (this.prepend?.wsId === this.ctx.activeWsId) {
      this.prepend.height = el.scrollHeight;
      this.prepend.top = el.scrollTop;
      this.prepend.position = rememberReadingPosition(el, false);
    }
    const echo = this.echoTop;
    this.echoTop = null;
    if (echo === el.scrollTop || this.sessionId !== this.ctx.activeWsId) return this.syncLatest();
    const moved = el.scrollTop !== this.lastTop;
    const upward = el.scrollTop < this.lastTop;
    const hadSlack = this.tailSlack?.active ?? false;
    const wasFollowing = this.state.following;
    if (upward) this.tailSlack?.trim(el.scrollTop);
    const nextFollowing =
      this.ctx.activeWs?.hasNewer || (this.tailSlack?.pending && !wasFollowing)
        ? false
        : scrollFollowsTail(
            wasFollowing,
            el.scrollTop,
            this.lastTop,
            el.scrollHeight - el.scrollTop - el.clientHeight,
            isAtBottom(el, 1),
            hadSlack,
          );
    this.lastTop = el.scrollTop;
    // Commit the visible window before reading an anchor from a spacer.
    const shifted = this.win.track(el, this.ctx.activeWs?.id, this.messages, nextFollowing, true);
    this.setState({ following: nextFollowing, latestTailAhead: this.latestTailAheadNow() });
    if (shifted) return;
    if (moved || wasFollowing !== nextFollowing) this.saveReadingPosition();
    this.loadOlderAtTop();
    this.loadNewerAtBottom();
  };

  // A starting row can grow the tail without adding a message.
  onStartingRow = (row: HTMLDivElement | null) => {
    const el = this.messagesContainerRef.current;
    if (row && el) this.followTail(el);
    this.syncLatest();
  };

  startJump = (
    wsId: string,
    msgId: string,
    fromSearch: boolean,
    options?: Pick<PendingJump, "asideId" | "asideMessageId" | "query" | "turn" | "mark">,
  ) => {
    this.clearPendingPeek();
    if (
      options?.turn?.quote &&
      !options.asideId &&
      this.ctx.historyWindow &&
      this.ctx.peekMessage
    ) {
      const loaded =
        this.ctx.activeWs?.id === wsId
          ? this.ctx.activeWs.messages.find((m) => m.id === msgId)
          : undefined;
      if (loaded) {
        options.turn.quote(loaded);
        return;
      }
      const quote = options.turn.quote;
      this.cancelPeek = this.ctx.peekMessage(wsId, msgId, (found) => {
        this.cancelPeek = null;
        if (found && this.ctx.activeWsId === wsId) quote(found);
      });
      return;
    }
    const el = this.messagesContainerRef.current;
    this.tailSlack?.finishMotions();
    if (el && wsId === this.sessionId && this.tailSlack?.active) {
      this.tailSlack.clear();
      this.commitScroll(el, null, true);
    }
    this.dismissSearch();
    if (options?.query) void loadSearchHits().catch(() => {});
    // For same-workspace jumps, reveal the target before the first layout pass.
    const asideId = options?.asideId;
    const asideExpanded = !!asideId && this.ctx.activeWsId === wsId;
    if (asideExpanded) this.ctx.expandAside?.(asideId);
    clearTimeout(this.highlightTimer);
    this.setState({
      highlightMsgId: null,
      highlightAsideMsgId: null,
      pendingJump: {
        wsId,
        msgId,
        ...options,
        pages: 0,
        asidePages: 0,
        asideWaits: 0,
        asideExpanded,
        fromSearch,
      },
    });
  };

  startAsideJump = (target: AsideJumpTarget, query?: string) => {
    this.startJump(target.rootWorkspaceId, target.messageId, true, {
      asideId: target.asideId,
      query,
      asideMessageId: target.asideMessageId,
    });
  };

  jumpToMark = (messageId: string, asideId: string | undefined, mark: ScrollMark) => {
    const host = this.messagesContainerRef.current;
    const wsId = this.ctx.activeWsId;
    if (!host || !wsId) return;
    const row = document.getElementById(asideId ? `aside-msg:${messageId}` : `msg-${messageId}`);
    if (row && host.contains(row)) {
      this.cancelPendingJump();
      this.setState({ following: false });
      return revealMark(host, mark);
    }
    const anchor = asideId ? this.asideById(asideId)?.aside?.anchorMessageId : messageId;
    if (!anchor) return;
    this.startJump(wsId, anchor, false, {
      mark,
      asideId,
      asideMessageId: asideId ? messageId : undefined,
    });
    mark.signal.addEventListener(
      "abort",
      () => {
        if (this.state.pendingJump?.mark === mark) this.cancelPendingJump();
      },
      { once: true },
    );
  };

  jumpToMessageInActiveWs = (msgId: string) => {
    if (this.ctx.activeWsId) this.startJump(this.ctx.activeWsId, msgId, false);
  };

  jumpToLatest = () => {
    this.clearPendingPeek();
    this.dismissSearch();
    const ws = this.ctx.activeWs;
    if (ws) this.ctx.cancelLoadingAround?.(ws.id);
    const el = this.messagesContainerRef.current;
    if (!el) return;
    this.tailSlack?.finishMotions();
    this.tailSlack?.clear();
    clearTimeout(this.highlightTimer);
    this.echoTop = this.prepend = null;
    if (ws?.hasNewer) {
      // Drop the detached historical slice and fetch the authoritative live tail.
      this.win.moveTo(ws.id, { following: true });
      this.positions.set(ws.id, { following: true });
      this.ctx.loadMessages(ws.id);
      this.setState({
        pendingJump: null,
        highlightMsgId: null,
        highlightAsideMsgId: null,
        following: true,
        latestTailAhead: true,
      });
      return;
    }
    this.win.moveTo(ws?.id, { following: true });
    el.scrollTop = el.scrollHeight;
    this.lastTop = el.scrollTop;
    if (this.ctx.activeWsId) this.positions.set(this.ctx.activeWsId, { following: true });
    this.setState({
      pendingJump: null,
      highlightMsgId: null,
      highlightAsideMsgId: null,
      following: true,
      latestTailAhead: false,
    });
  };

  beforeViewportResize = (composerFocused: boolean) => {
    const el = this.messagesContainerRef.current;
    const atTail = this.state.following;
    // The new box can put the old tail out of view. Measure before updating CSS.
    const pin = atTail && (composerFocused || (!!el && el.clientHeight > 0 && isAtBottom(el)));
    return (settleKeyboard: boolean) => {
      if (atTail && composerFocused && el) el.scrollTop = el.scrollHeight;
      if (settleKeyboard) requestAnimationFrame(() => settleScroller(el, pin));
    };
  };

  healReadingViewport = () =>
    healViewport(this.ctx.appRef.current, this.messagesContainerRef.current, this.state.following);

  tabAcrossWindow = (event: KeyboardEvent<HTMLDivElement>) => {
    this.win.tabAcrossWindow(event, this.ctx.activeWs?.id, this.messages);
    this.setState({});
  };
}
