import { memo } from "react";
import type { PlanStep, PlanStepStatus } from "../../../shared/steps";
import { Icon } from "../ui/Icon";
import { useTranscriptChoice } from "./transcriptChoices";

const STEP_STATUS_SR: Record<PlanStepStatus, string> = {
  done: "Done: ",
  in_progress: "In progress: ",
  pending: "Pending: ",
  skipped: "Skipped: ",
  failed: "Failed: ",
};

function cardStatusOf(
  steps: readonly PlanStep[],
  streaming: boolean,
): "failed" | "done" | "active" | "pending" {
  if (steps.some((s) => s.status === "failed")) return "failed";
  const allFinished = steps.every((s) => s.status === "done" || s.status === "skipped");
  if (allFinished && steps.some((s) => s.status === "done")) return "done";
  if (streaming || steps.some((s) => s.status === "in_progress")) return "active";
  return "pending";
}

function collapsedSummaryOf(steps: readonly PlanStep[], allDone: boolean): string {
  const active = steps.find((s) => s.status === "in_progress");
  if (active) return active.title;
  const failed = steps.find((s) => s.status === "failed");
  if (failed) return failed.title;
  if (allDone) return "All steps done";
  const next = steps.find((s) => s.status === "pending");
  if (next) return next.title;
  return steps.at(-1)?.title ?? "";
}

export const StepsCard = memo(function StepsCard({
  steps,
  streaming = false,
}: {
  steps: readonly PlanStep[];
  streaming?: boolean;
}) {
  const [open, setOpen] = useTranscriptChoice<boolean>("checklist", streaming);
  if (steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "done").length;
  const failedCount = steps.filter((s) => s.status === "failed").length;
  const skippedCount = steps.filter((s) => s.status === "skipped").length;
  const effectiveTotal = Math.max(1, steps.length - skippedCount);
  const status = cardStatusOf(steps, streaming);
  const allDone = status === "done";
  const summary = collapsedSummaryOf(steps, allDone);
  const toggleLabel = open ? "Collapse steps checklist" : "Expand steps checklist";

  return (
    <div
      className={`steps-card${open ? "" : " steps-folded"}${streaming ? " is-live" : ""}`}
      data-status={status}
    >
      <div className="steps-header" onClick={() => setOpen(!open)}>
        <button
          type="button"
          className="events-toggle trace-header-toggle"
          aria-expanded={open}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={(e) => {
            e.stopPropagation();
            setOpen(!open);
          }}
        >
          <Icon name="chevron" />
        </button>
        <span className="steps-status-icon" aria-hidden="true">
          <Icon name={status === "done" ? "check" : status === "failed" ? "alert" : "outline"} />
        </span>
        <span className="banner-label">Steps</span>
        <span className="steps-progress tnum">
          {doneCount}/{effectiveTotal}
        </span>
        {failedCount > 0 && <span className="steps-failed-count tnum">· {failedCount} failed</span>}
        {!open && summary && (
          <span className="steps-summary" title={summary}>
            {summary}
          </span>
        )}
      </div>
      {open && (
        <ol className="steps-list" role="list">
          {steps.map((step, i) => (
            <li key={`${i}:${step.title}`} className="steps-item" data-status={step.status}>
              <span className="steps-marker" aria-hidden="true">
                {step.status === "done" && <Icon name="check" />}
                {step.status === "failed" && <Icon name="close" />}
                {step.status === "skipped" && <Icon name="minus" />}
                {step.status === "in_progress" && <span className="steps-pulse-dot" />}
              </span>
              <span className="sr-only">{STEP_STATUS_SR[step.status]}</span>
              <span className="steps-item-title">{step.title}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
});
