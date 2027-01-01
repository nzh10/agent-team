import { useCallback, useEffect, useState, type ComponentType } from "react";
import type { TranscriptMessagesProps } from "./TranscriptMessages";

type TranscriptComponent = ComponentType<TranscriptMessagesProps>;

let loaded: TranscriptComponent | null = null;
let inflight: Promise<TranscriptComponent> | null = null;

// Start loading the transcript + markdown bundle in parallel with the initial
// WebSocket handshake and history fetch so formatted rows paint on the first
// frame without blocking shell boot.
export function preloadTranscriptMessages(): Promise<TranscriptComponent> {
  if (loaded) return Promise.resolve(loaded);
  inflight ??= import("./TranscriptMessages").then(
    ({ TranscriptMessages }) => {
      loaded = TranscriptMessages;
      return TranscriptMessages;
    },
    (error: unknown) => {
      inflight = null;
      throw error;
    },
  );
  return inflight;
}

export function useTranscriptMessages(needed: boolean) {
  const [Component, setComponent] = useState<TranscriptComponent | null>(() => loaded);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (Component || !needed) return;
    let active = true;
    setFailed(false);
    void preloadTranscriptMessages().then(
      (Resolved) => {
        if (active) setComponent(() => Resolved);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [Component, needed, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { Component, failed, retry };
}
