import { Toast } from "../ui/Toast";
import { Icon } from "../ui/Icon";
import type { VoiceRecorderController } from "./useVoiceRecorder";

import "./VoiceBar.css";

export function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function VoiceBar({
  voice,
  targetBusy,
  sendDisabled,
  onEnterPickMode,
}: {
  voice: VoiceRecorderController;
  targetBusy?: boolean;
  sendDisabled?: boolean;
  onEnterPickMode?: () => void;
}) {
  if (voice.phase === "idle" && !voice.requesting) return null;

  if (voice.requesting || voice.phase === "transcribing") {
    return (
      <div
        data-ui-busy=""
        className="voice-bar voice-bar-transcribing"
        role="status"
        aria-live="polite"
      >
        <span className="spinner" aria-hidden="true" />
        <span className="voice-status">
          {voice.requesting
            ? "Waiting for microphone…"
            : voice.finishMode === "send"
              ? "Transcribing & sending…"
              : "Transcribing…"}
        </span>
        <span className="voice-spacer" />
        <button
          type="button"
          className="voice-btn voice-btn-cancel"
          onClick={voice.cancel}
          title={voice.requesting ? "Cancel microphone request" : "Cancel transcription"}
        >
          <Icon name="close" />
          <span>Cancel</span>
        </button>
      </div>
    );
  }

  return (
    <div
      data-ui-busy=""
      className="voice-bar voice-bar-recording"
      role="region"
      aria-label="Voice recording"
    >
      <button
        type="button"
        className="voice-btn voice-btn-cancel"
        onClick={voice.cancel}
        title="Cancel recording"
        aria-label="Cancel recording"
      >
        <Icon name="close" />
        <span className="voice-btn-label">Cancel</span>
      </button>
      <div className="voice-live">
        <span className="voice-dot" aria-hidden="true" />
        <span className="voice-timer">{formatElapsed(voice.elapsedSec)}</span>
        <span className="voice-meter" aria-hidden="true">
          {voice.levels.map((level, i) => (
            <span
              key={i}
              className="voice-meter-bar"
              style={{ transform: `scaleY(${(0.16 + 0.84 * level).toFixed(2)})` }}
            />
          ))}
        </span>
      </div>
      <div className="voice-actions">
        {onEnterPickMode && (
          <button
            type="button"
            className="voice-btn voice-btn-pen"
            onClick={onEnterPickMode}
            title="Highlight while recording"
            aria-label="Pick"
          >
            <Icon name="pen" />
          </button>
        )}
        <button
          type="button"
          className="voice-btn voice-btn-done"
          onClick={() => voice.finish("draft")}
          title="Transcribe into draft"
        >
          <Icon name="check" />
          <span className="voice-btn-label">Draft</span>
        </button>
        <button
          type="button"
          className="voice-btn voice-btn-send"
          disabled={sendDisabled}
          onClick={() => voice.finish("send")}
          title={targetBusy ? "Transcribe and queue message" : "Transcribe and send immediately"}
          aria-label={targetBusy ? "Queue" : "Send"}
        >
          <Icon name="up" />
          <span className="voice-btn-label">{targetBusy ? "Queue" : "Send"}</span>
        </button>
      </div>
    </div>
  );
}

export function VoiceErrorBanner({ voice }: { voice: VoiceRecorderController }) {
  if (!voice.error) return null;
  return (
    <div data-ui-busy={voice.canRetry ? "" : undefined} className="voice-error-bar">
      <Toast title={voice.error} tone={voice.canRetry ? "error" : "warning"} role="alert">
        {voice.canRetry && (
          <button type="button" className="voice-error-retry" onClick={voice.retry}>
            Retry
          </button>
        )}
        <button
          type="button"
          className="voice-error-close"
          onClick={voice.dismissError}
          aria-label="Dismiss voice error"
          title="Dismiss voice error"
        >
          <Icon name="close" />
        </button>
      </Toast>
    </div>
  );
}
