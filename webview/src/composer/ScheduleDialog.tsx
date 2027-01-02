import { useId, useState } from "react";
import type { AgentInfo, ScheduleCreateResult } from "../domain/client";
import { Select } from "../ui/Select";
import { DialogFrame } from "../workspace/DialogFrame";
import {
  localOccurrences,
  schedulePreset,
  utcOffset,
  type SchedulePreset,
  type ScheduleTime,
} from "./scheduleTime";

type ScheduleError = { field: "text" | "time" | "form"; message: string };

const QUICK_PRESETS: readonly { pick: Exclude<SchedulePreset, "default">; label: string }[] = [
  { pick: "15m", label: "+15m" },
  { pick: "hour", label: "+1h" },
  { pick: "3h", label: "+3h" },
  { pick: "tomorrow", label: "Tomorrow at 9" },
];

export function ScheduleDialog({
  agents,
  defaultAgentId,
  initialText = "",
  connected,
  onCreate,
  onClose,
}: {
  agents: AgentInfo[];
  defaultAgentId: string;
  initialText?: string;
  connected: boolean;
  onCreate: (text: string, runAt: number, agentId: string) => Promise<ScheduleCreateResult>;
  onClose: () => void;
}) {
  const errorId = useId();
  const [text, setText] = useState(initialText);
  const [when, setWhen] = useState(() => schedulePreset("default"));
  const [agentId, setAgentId] = useState(defaultAgentId);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState<ScheduleError | null>(null);
  const hasInitialText = initialText.trim().length > 0;
  const targetExists = agents.some((agent) => agent.id === agentId);
  const choices = when.pinned === undefined ? localOccurrences(when.wall) : [when.pinned];
  const runAt = choices.length === 1 ? choices[0] : when.occurrence;
  const offset = runAt === undefined ? choices.map(utcOffset).join(" / ") : utcOffset(runAt);
  const selectTime = (value: ScheduleTime) => {
    setWhen(value);
    if (!uncertain) setError(null);
  };

  const submit = async () => {
    if (!connected || pending || uncertain || !targetExists) return;
    if (!text.trim()) {
      setError({ field: "text", message: "Enter a message to schedule." });
      return;
    }
    if (!choices.length) {
      setError({
        field: "time",
        message: "Choose a valid local time. This time does not exist on the selected date.",
      });
      return;
    }
    if (runAt === undefined) {
      setError({
        field: "time",
        message: "This local time occurs twice. Choose the first or second occurrence.",
      });
      return;
    }
    if (runAt <= Date.now()) {
      setError({ field: "time", message: "Choose a date and time in the future." });
      return;
    }
    setError(null);
    setPending(true);
    const result = await onCreate(text.trim(), runAt, agentId);
    setPending(false);
    if (result.kind === "created") onClose();
    else if (result.kind === "unknown") {
      setUncertain(true);
      setError({
        field: "form",
        message: "Could not confirm scheduling. Check scheduled messages before trying again.",
      });
    } else setError({ field: "form", message: result.message });
  };

  return (
    <DialogFrame
      title="Schedule a message"
      className="schedule-dialog"
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label className="dialog-field">
        Message
        <textarea
          data-dialog-focus={!hasInitialText ? "" : undefined}
          rows={4}
          value={text}
          aria-describedby={error?.field === "text" ? errorId : undefined}
          onChange={(e) => {
            setText(e.target.value);
            if (!uncertain) setError(null);
          }}
          required
        />
        {error?.field === "text" && (
          <p id={errorId} role="alert">
            {error.message}
          </p>
        )}
      </label>
      <div className="dialog-field">
        <label className="dialog-field-label" htmlFor={`${errorId}-time`}>
          Local time {offset && <span className="schedule-tz-offset">({offset})</span>}
        </label>
        <input
          id={`${errorId}-time`}
          data-dialog-focus={hasInitialText ? "" : undefined}
          type="datetime-local"
          value={when.wall}
          aria-describedby={error?.field === "time" ? errorId : undefined}
          onChange={(e) => selectTime({ wall: e.target.value })}
          required
        />
        {choices.length > 1 && (
          <div className="schedule-time-options" role="radiogroup" aria-label="Time occurrence">
            {choices.map((instant, i) => (
              <label key={instant}>
                <input
                  type="radio"
                  name={`${errorId}-occurrence`}
                  checked={when.occurrence === instant}
                  onChange={() => selectTime({ wall: when.wall, occurrence: instant })}
                />
                {i === 0 ? "First" : "Second"} ({utcOffset(instant)})
              </label>
            ))}
          </div>
        )}
        <div className="schedule-time-options">
          {QUICK_PRESETS.map(({ pick, label }) => (
            <button
              key={pick}
              type="button"
              className="btn-inline"
              onClick={() => selectTime(schedulePreset(pick))}
            >
              {label}
            </button>
          ))}
        </div>
        {error?.field === "time" && (
          <p id={errorId} role="alert">
            {error.message}
          </p>
        )}
      </div>
      {(agents.length > 1 || !targetExists) && (
        <div className="dialog-field">
          <label className="dialog-field-label" htmlFor={`${errorId}-agent`}>
            Agent
          </label>
          <Select
            id={`${errorId}-agent`}
            value={targetExists ? agentId : ""}
            placeholder={!targetExists ? "Choose an agent" : undefined}
            options={agents.map((agent) => ({ value: agent.id, label: agent.name }))}
            onChange={setAgentId}
          />
        </div>
      )}
      {error?.field === "form" && (
        <p id={errorId} role="alert">
          {error.message}
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
        <button
          type="submit"
          className="btn-primary"
          aria-busy={pending || undefined}
          aria-describedby={error ? errorId : undefined}
          disabled={!connected || pending || uncertain || !targetExists}
        >
          {pending ? "Scheduling…" : "Schedule message"}
        </button>
      </div>
    </DialogFrame>
  );
}
