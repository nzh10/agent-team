import type { KeyboardEvent, RefObject } from "react";
import type { AsideJumpTarget, Message, Workspace } from "../domain/client";
import { isLatestMessageVisible } from "./jumpLatest";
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

// History lookup stays contiguous and bounded even when its target is missing.
const JUMP_PAGE = 200;
const JUMP_MAX_PAGES = 10;
const NO_MESSAGES: Message[] = [];

type ColdPage = { id: string; epoch: number; pending: boolean };
type PendingJump = {
  wsId: string;
  // Anchor (parent) message: the window anchor and fallback landing row.
  msgId: string;
  asideId?: string;
  asideMessageId?: string;
  pages: number;
  asidePages: number;
  asideWaits: number;
  asideLoadEpoch?: number;
  // Root workspace id the aside was last expanded for; a workspace switch
  // discards the local fold choices, so expansion must repeat after it.
  expandedFor?: string;
  fromSearch: boolean;
};
type TailSlack = ReturnType<typeof attachTranscriptTailSlack>;

export interface TranscriptReadingContext {
  appRef: RefObject<HTMLDivElement | null>;
  activeWsId: string | null;
  activeWs: Workspace | undefined;
  connected: boolean;
  snapshotReady: boolean;
  connectionEpoch: number;
  hasError: boolean;
  loadMessages: (wsId: string, before?: number, pageSize?: number) => boolean;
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
    latestVisible: true,
    highlightMsgId: null as string | null,
    highlightAsideMsgId: null as string | null,
    coldPage: null as ColdPage | null,
    pendingJump: null as PendingJump | null,
    windowRev: 0,
  };
  private sessionId: string | null = null;
  private lastTop = 0;
  private echoTop: number | null = null;
  private prepend: PrependAnchor | null = null;
  private msgCount = 0;
  private wasStreaming = false;
  private committedGeometry: TranscriptWindow["geometry"] | null = null;
  private layoutKey: readonly unknown[] = [];
  private tailSlack: TailSlack | null = null;
  private observer: ResizeObserver | undefined;
  private highlightTimer: ReturnType<typeof setTimeout> | undefined;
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
  };
  cancelPendingJump = () => this.setState({ pendingJump: null });
  dispose() {
    clearTimeout(this.highlightTimer);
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

  private latestVisibleNow() {
    const ws = this.ctx.activeWs;
    const el = this.messagesContainerRef.current;
    return (
      !!el &&
      !!ws?.messagesLoaded &&
      ws.messages.length > 0 &&
      isLatestMessageVisible(el, ws.messages.at(-1)?.id)
    );
  }

  private syncLatest() {
    this.setState({ latestVisible: this.latestVisibleNow() });
  }

  selectWindow() {
    const ws = this.ctx.activeWs;
    const wsId = ws?.id;
    const msgs = ws?.messagesLoaded ? ws.messages : NO_MESSAGES;
    const p = this.prepend;
    const prepend =
      p && p.wsId === wsId && p.firstId !== msgs[0]?.id && !p.position.following
        ? p.position
        : undefined;
    const jump = this.state.pendingJump;
    const jumpId = jump?.wsId === this.ctx.activeWsId ? `msg-${jump.msgId}` : undefined;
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
    if (!el || !ws?.messagesLoaded || this.sessionId !== ws.id) return;
    const pos = rememberReadingPosition(el, following);
    if (!pos.following && pos.id)
      pos.timestamp = ws.messages.find((m) => `msg-${m.id}` === pos.id)?.timestamp;
    this.positions.set(ws.id, pos);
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
    this.setState({ ...patch, latestVisible: this.latestVisibleNow() });
  }

  private pinOffset(el: HTMLElement, following: boolean) {
    this.lastTop = el.scrollTop;
    this.savePosition(following);
    this.setState({ following, latestVisible: this.latestVisibleNow() });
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
    if (!el || !ws || this.sessionId !== ws.id || ws.loadingOlder) return;
    if (el.scrollTop < 80 && ws.hasMore && ws.messages[0]) {
      this.rememberPrepend(ws.id, ws.messages[0].id);
      this.ctx.loadMessages(ws.id, ws.messages[0].timestamp);
    }
  }

  private followTail(el: HTMLElement) {
    if (!this.state.following) return;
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
    if (prev.id !== activeWsId) {
      clearTimeout(this.highlightTimer);
      patch.highlightMsgId = null;
      patch.highlightAsideMsgId = null;
    }
    const needFresh =
      ready && (prev.id !== activeWsId || prev.epoch !== connectionEpoch || !prev.ready);
    // The open workspace dropped its history (archived while in view): fetch again.
    const evicted = connected && prev.id === activeWsId && prev.loaded && !loaded;
    let cold = this.state.coldPage;
    if (activeWsId && (needFresh || evicted)) {
      const sent = this.ctx.loadMessages(activeWsId);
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
        this.pinOffset(host, isAtBottom(host, 1));
      },
    );
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      let prevH = host.clientHeight;
      let prevRange = host.scrollHeight - prevH;
      observer = new ResizeObserver((entries) => {
        const hadSlack = slack.active;
        slack.reconcile();
        const wsId = this.ctx.activeWs?.id;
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
        if (this.sessionId === this.ctx.activeWsId && !this.win.reflowing()) {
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
            nextFollowing = true;
            this.lastTop = host.scrollTop;
            this.savePosition(true);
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
          latestVisible: this.latestVisibleNow(),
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
    this.win.syncMounted(ws?.id, msgs, this.observer);
    const lKey = [ws, this.ctx.connected, this.ctx.snapshotReady, this.win.geometry, msgs];
    if (!sameKey(lKey, this.layoutKey)) {
      this.layoutKey = lKey;
      this.reconcileLayout();
    }
    this.resolvePendingJump();
    const el = this.messagesContainerRef.current;
    if (
      el &&
      ws?.messagesLoaded &&
      this.sessionId === ws.id &&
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
    if (!el || !ws?.messagesLoaded) {
      this.sessionId = null;
      return this.syncLatest();
    }
    const saved = this.positions.get(ws.id) ?? { following: true };
    const oldest = msgs[0];
    // The newest page can be disjoint even if cached history let us restore first.
    if (
      !saved.following &&
      saved.timestamp != null &&
      ws.hasMore &&
      oldest &&
      oldest.timestamp >= saved.timestamp &&
      !this.win.geometry.indexById.has(saved.id ?? "")
    ) {
      this.sessionId = null;
      this.setState({ following: false, latestVisible: this.latestVisibleNow() });
      if (this.ctx.connected && this.ctx.snapshotReady && !ws.loadingOlder)
        this.ctx.loadMessages(ws.id, oldest.timestamp, JUMP_PAGE);
      return;
    }
    const streaming = msgs.some((m) => m.status === "streaming");
    if (this.sessionId !== ws.id) {
      this.sessionId = ws.id;
      this.prepend = null;
      this.win.clearRestore();
      this.msgCount = msgs.length;
      this.wasStreaming = streaming;
      return this.commitScroll(el, saved, false, { following: saved.following });
    }
    const pending = this.win.consumeRestore(ws.id);
    if (pending) {
      this.commitScroll(el, pending.position, true);
      if (pending.backfill) this.loadOlderAtTop();
    }
    const prevCount = this.msgCount;
    const wasStreaming = this.wasStreaming;
    this.msgCount = msgs.length;
    this.wasStreaming = streaming;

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
    this.tailSlack?.finishMotions();
    this.tailSlack?.clear();
    const before = scroller.scrollTop;
    if (opts.focus) el.focus({ preventScroll: true });
    el.scrollIntoView({ behavior: "instant", block: "center" });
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
      highlightMsgId: opts.highlightMsgId,
      highlightAsideMsgId: opts.highlightAsideMsgId,
      following: false,
      latestVisible: this.latestVisibleNow(),
    });
    this.highlightTimer = setTimeout(
      () => this.setState({ highlightMsgId: null, highlightAsideMsgId: null }),
      2000,
    );
  }

  private resolvePendingJump() {
    const jump = this.state.pendingJump;
    if (!jump) return;
    if (this.ctx.activeWsId !== jump.wsId) return this.setState({ pendingJump: null });
    const ws = this.ctx.activeWs;
    if (!ws?.messagesLoaded) return;
    // Aside landing first: only the mounted, expanded turn settles. A turn
    // that exists in loaded messages but is not mounted yet keeps waiting
    // (bounded) while the anchor row mounts; a turn absent from loaded
    // messages pages the aside's own history before any anchor fallback.
    if (jump.asideId && jump.asideMessageId) {
      const scroller = this.messagesContainerRef.current;
      const el = document.getElementById(`aside-msg:${jump.asideMessageId}`);
      const expandedForRoot = jump.expandedFor === jump.wsId;
      if (el && scroller?.contains(el) && expandedForRoot) {
        const anchorEl = document.getElementById(`msg-${jump.msgId}`) ?? undefined;
        return this.settleJump(el, {
          focus: true,
          anchorEl,
          highlightMsgId: null,
          highlightAsideMsgId: jump.asideMessageId,
        });
      }
      const aside = this.asideById(jump.asideId);
      if (!aside) {
        // Fall through to the anchor landing below.
      } else if (!expandedForRoot) {
        this.ctx.expandAside?.(jump.asideId);
        this.setState({ pendingJump: { ...jump, expandedFor: jump.wsId } });
        return;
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
        // The reply exists beyond the bounded lookup: say so instead of
        // silently highlighting the parent anchor as if the jump landed.
        this.ctx.setNotice("That aside reply is older than the jump lookup limit.");
        return this.setState({ pendingJump: null });
      }
      // Exhausted aside history: fall through to the anchor landing below.
    }
    const targetId = `msg-${jump.msgId}`;
    if (this.win.geometry.indexById.has(targetId)) {
      const target = document.getElementById(targetId);
      const scroller = this.messagesContainerRef.current;
      if (!target || !scroller?.contains(target)) return;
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
    if (!ws?.messagesLoaded) return;
    if (!this.ctx.connected || !this.ctx.snapshotReady || ws.loadingOlder) return;
    const oldest = ws.messages[0];
    if (ws.hasMore && oldest && jump.pages < JUMP_MAX_PAGES) {
      this.rememberPrepend(ws.id, oldest.id);
      this.ctx.loadMessages(ws.id, oldest.timestamp, JUMP_PAGE);
      this.setState({ pendingJump: { ...jump, pages: jump.pages + 1 } });
    } else {
      this.setState({ pendingJump: null });
      if (jump.fromSearch) this.ctx.setNotice("That message is no longer in the history.");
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
    const latestVisible = this.latestVisibleNow();
    const echo = this.echoTop;
    this.echoTop = null;
    if (echo === el.scrollTop || this.sessionId !== this.ctx.activeWsId)
      return this.setState({ latestVisible });
    const moved = el.scrollTop !== this.lastTop;
    const upward = el.scrollTop < this.lastTop;
    const hadSlack = this.tailSlack?.active ?? false;
    const wasFollowing = this.state.following;
    if (upward) this.tailSlack?.trim(el.scrollTop);
    const nextFollowing = scrollFollowsTail(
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
    this.setState({ following: nextFollowing, latestVisible });
    if (shifted) return;
    if (moved || wasFollowing !== nextFollowing) this.saveReadingPosition();
    this.loadOlderAtTop();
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
    aside?: { asideId?: string; asideMessageId?: string },
  ) => {
    const el = this.messagesContainerRef.current;
    this.tailSlack?.finishMotions();
    if (el && wsId === this.sessionId && this.tailSlack?.active) {
      this.tailSlack.clear();
      this.commitScroll(el, null, true);
    }
    // Synchronously expand/unfold the target aside (and load it when
    // unloaded) before the pending jump's first layout pass. When the
    // root switch has not committed yet this writes the old workspace's
    // choices; `expandedFor` records the workspace active at expansion,
    // so a mismatch with the root makes the first pass there re-expand.
    if (aside?.asideId) this.ctx.expandAside?.(aside.asideId);
    clearTimeout(this.highlightTimer);
    this.setState({
      highlightMsgId: null,
      highlightAsideMsgId: null,
      pendingJump: {
        wsId,
        msgId,
        asideId: aside?.asideId,
        asideMessageId: aside?.asideMessageId,
        pages: 0,
        asidePages: 0,
        asideWaits: 0,
        expandedFor: aside?.asideId ? (this.ctx.activeWsId ?? undefined) : undefined,
        fromSearch,
      },
    });
  };

  startAsideJump = (target: AsideJumpTarget) => {
    this.startJump(target.rootWorkspaceId, target.messageId, true, {
      asideId: target.asideId,
      asideMessageId: target.asideMessageId,
    });
  };

  jumpToMessageInActiveWs = (msgId: string) => {
    if (this.ctx.activeWsId) this.startJump(this.ctx.activeWsId, msgId, false);
  };

  jumpToLatest = () => {
    const el = this.messagesContainerRef.current;
    if (!el) return;
    this.tailSlack?.finishMotions();
    this.tailSlack?.clear();
    clearTimeout(this.highlightTimer);
    this.echoTop = this.prepend = null;
    this.win.moveTo(this.ctx.activeWs?.id, { following: true });
    el.scrollTop = el.scrollHeight;
    this.lastTop = el.scrollTop;
    if (this.ctx.activeWsId) this.positions.set(this.ctx.activeWsId, { following: true });
    this.setState({
      pendingJump: null,
      highlightMsgId: null,
      highlightAsideMsgId: null,
      following: true,
      latestVisible: true,
    });
  };

  beforeViewportResize = (composerFocused: boolean) => {
    const el = this.messagesContainerRef.current;
    const atTail = this.state.following;
    // The new box can put the old tail out of view. Measure before updating CSS.
    const pin = atTail && (composerFocused || (!!el && el.clientHeight > 0 && isAtBottom(el)));
    return (keyboardChanged: boolean) => {
      if (atTail && composerFocused && el) el.scrollTop = el.scrollHeight;
      if (keyboardChanged) requestAnimationFrame(() => settleScroller(el, pin));
    };
  };

  healReadingViewport = () =>
    healViewport(this.ctx.appRef.current, this.messagesContainerRef.current, this.state.following);

  tabAcrossWindow = (event: KeyboardEvent<HTMLDivElement>) => {
    this.win.tabAcrossWindow(event, this.ctx.activeWs?.id, this.messages);
    this.setState({});
  };
}
