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
    for (const type of JUMP_CANCEL_INPUTS)
      window.addEventListener(type, reader.cancelPendingJump, { capture: true, passive: true });
    return () => {
      for (const type of JUMP_CANCEL_INPUTS)
        window.removeEventListener(type, reader.cancelPendingJump, true);
    };
  }, [reader, snapshot.pendingJump]);

  useEffect(() => () => reader.dispose(), [reader]);

  return {
    activeLoaded,
    coldPage: snapshot.coldPage,
    messagesContainerRef: reader.messagesContainerRef,
    transcriptMessages,
    transcript,
    following: snapshot.following,
    isFollowingTail: reader.isFollowingTail,
    latestVisible: snapshot.latestVisible,
    highlightMsgId: snapshot.highlightMsgId,
    highlightAsideMsgId: snapshot.highlightAsideMsgId,
    onStartingRow: reader.onStartingRow,
    onMessagesScrollTrack: reader.onMessagesScrollTrack,
    startJump: reader.startJump,
    startAsideJump: reader.startAsideJump,
    jumpToMessageInActiveWs: reader.jumpToMessageInActiveWs,
    jumpToLatest: reader.jumpToLatest,
    saveReadingPosition: reader.saveReadingPosition,
    forgetReadingPosition: reader.forgetReadingPosition,
  };
}
