import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import type { Message } from "../domain/client";
import { TranscriptReader, type TranscriptReadingContext } from "./transcriptReader";
import { useVisualViewport } from "./useVisualViewport";

const NO_MESSAGES: Message[] = [];
const JUMP_CANCEL_INPUTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

export function useTranscriptReading(
  props: TranscriptReadingContext & {
    textareaRef: RefObject<HTMLTextAreaElement | null>;
    setActiveTranscript: (workspaceId: string | null) => void;
  },
) {
  const {
    textareaRef,
    setActiveTranscript,
    activeWsId,
    activeWs,
    connected,
    snapshotReady,
    connectionEpoch,
    hasError,
  } = props;
  const activeLoaded = !activeWs || !!activeWs.messagesLoaded;
  const transcriptMessages = activeWs?.messages ?? NO_MESSAGES;

  const readerRef = useRef<TranscriptReader | null>(null);
  readerRef.current ??= new TranscriptReader(props);
  const reader = readerRef.current;
  reader.syncContext(props);

  const snapshot = useSyncExternalStore(reader.subscribe, reader.getSnapshot);
  const transcript = reader.selectWindow();

  useVisualViewport(textareaRef, reader.beforeViewportResize, reader.healReadingViewport);

  useLayoutEffect(() => setActiveTranscript(activeWsId), [activeWsId, setActiveTranscript]);

  useLayoutEffect(() => {
    reader.syncHistoryLoading();
  }, [
    reader,
    activeWsId,
    activeLoaded,
    connected,
    snapshotReady,
    connectionEpoch,
    hasError,
    transcriptMessages.length,
  ]);

  useLayoutEffect(() => reader.attachHost(), [reader, activeWs?.id]);

  // Aside pages arrive on the aside workspace, not the root transcript;
  // including the aside set re-runs resolution when a pending aside jump's
  // loaded messages (or loading flags) change.
  const jumpAsides = props.asides;
  useLayoutEffect(() => {
    reader.onLayoutCommit();
  }, [
    reader,
    activeWsId,
    activeWs,
    connected,
    snapshotReady,
    hasError,
    props.rendererReady,
    transcriptMessages,
    transcript.geometry,
    transcript.indices,
    transcript.range.start,
    transcript.range.end,
    snapshot.pendingJump,
    jumpAsides,
  ]);

  // A paged lookup may outlive the click. Fresh input belongs to the reader.
  useEffect(() => {
    if (!snapshot.pendingJump) return;
    const cancel = (event: Event) => {
      // Trackpad inertia from browsing the rail can outlive the click.
      if (
        event.type === "wheel" &&
        event.target instanceof Element &&
        event.target.closest(".time-machine")
      )
        return;
      reader.cancelPendingJump();
    };
    for (const type of JUMP_CANCEL_INPUTS)
      window.addEventListener(type, cancel, { capture: true, passive: true });
    return () => {
      for (const type of JUMP_CANCEL_INPUTS) window.removeEventListener(type, cancel, true);
    };
  }, [reader, snapshot.pendingJump]);

  useEffect(() => {
    if (!snapshot.search) return;
    const dismiss = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.isComposing &&
        !event.defaultPrevented &&
        !document.querySelector('[aria-modal="true"],dialog[open]')
      )
        reader.dismissSearch();
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [reader, snapshot.search]);
  useEffect(() => () => reader.dispose(), [reader]);

  const jumpProgress =
    snapshot.pendingJump && (snapshot.pendingJump.pages > 0 || snapshot.pendingJump.aroundRequested)
      ? {
          label: snapshot.pendingJump.turn?.label,
          loaded: transcriptMessages.length,
          around: !!snapshot.pendingJump.aroundRequested,
        }
      : null;

  return {
    activeLoaded,
    coldPage: snapshot.coldPage,
    messagesContainerRef: reader.messagesContainerRef,
    transcriptMessages,
    transcript,
    following: snapshot.following,
    isFollowingTail: reader.isFollowingTail,
    showJumpToLatest: !snapshot.following && snapshot.latestTailAhead,
    pendingJump: !!snapshot.pendingJump,
    jumpProgress,
    cancelPendingJump: reader.cancelPendingJump,
    clearPendingPeek: reader.clearPendingPeek,
    highlightMsgId: snapshot.highlightMsgId,
    highlightAsideMsgId: snapshot.highlightAsideMsgId,
    onStartingRow: reader.onStartingRow,
    onMessagesScrollTrack: reader.onMessagesScrollTrack,
    searchTarget: snapshot.pendingJump ?? snapshot.search?.target,
    search: snapshot.search,
    stepSearch: reader.stepSearch,
    dismissSearch: reader.dismissSearch,
    startJump: reader.startJump,
    startAsideJump: reader.startAsideJump,
    jumpToMessageInActiveWs: reader.jumpToMessageInActiveWs,
    jumpToMark: reader.jumpToMark,
    jumpToLatest: reader.jumpToLatest,
    saveReadingPosition: reader.saveReadingPosition,
    forgetReadingPosition: reader.forgetReadingPosition,
  };
}
