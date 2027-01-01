import { memo, useEffect, useRef } from "react";
import {
  parseAskQuestionsContent,
  parseAskQuestionsResult,
  SECRET_ANSWER_MASK,
  type QuestionAnswer,
  type QuestionSummaryItem,
} from "../../../shared/questions";
import type { StreamEvent } from "../domain/client";
import { Icon, type IconName } from "../ui/Icon";
import { useTranscriptChoice } from "./transcriptChoices";

const QUESTION_STATUS = {
  pending: { label: "Waiting…", icon: "question" },
  loading: { label: "Loading…", icon: "question" },
  answered: { label: "Answered", icon: "question" },
  cancelled: { label: "Cancelled", icon: "close" },
  timed_out: { label: "Timed out", icon: "clock" },
  stopped: { label: "Stopped", icon: "close" },
  failed: { label: "Failed", icon: "alert" },
  unknown: { label: "Unavailable", icon: "info" },
} satisfies Record<string, { label: string; icon: IconName }>;

function answerSummaryOf(
  questions: readonly QuestionSummaryItem[],
  answers: ReadonlyMap<string, QuestionAnswer>,
  rawAnswers?: readonly QuestionAnswer[],
): string {
  const parts: string[] = [];
  const formatAnswer = (answer: QuestionAnswer, secret?: boolean) => {
    const hasAnswer = answer.selected.length > 0 || answer.other !== undefined;
    if (!hasAnswer) return "";
    if (secret) return SECRET_ANSWER_MASK;
    const chosen = [...answer.selected];
    if (answer.other !== undefined) chosen.push(answer.other);
    return chosen.join(", ");
  };
  if (questions.length > 0) {
    for (const q of questions) {
      const answer = answers.get(q.id);
      if (!answer) continue;
      const text = formatAnswer(answer, q.isSecret);
      if (text) parts.push(text);
    }
  } else if (rawAnswers) {
    for (const answer of rawAnswers) {
      const text = formatAnswer(answer);
      if (text) parts.push(text);
    }
  }
  return parts.join(" · ");
}

export const QuestionsCard = memo(function QuestionsCard({
  ev,
  onLoadDetails,
}: {
  ev: StreamEvent;
  onLoadDetails?: () => void;
}) {
  const questions: QuestionSummaryItem[] = ev.toolInput?.questions?.length
    ? ev.toolInput.questions
    : parseAskQuestionsContent(ev.content);
  const parsedResult = parseAskQuestionsResult(ev.toolResult);
  const failed = !!ev.toolResultIsError;
  const pending = ev.toolResult == null && ev.resultLength == null;
  const bodyTruncated = (ev.bodyLength ?? 0) > (ev.content ?? "").length;
  const resultTruncated = (ev.resultLength ?? 0) > (ev.toolResult ?? "").length;
  const needsDetails =
    (questions.length === 0 && bodyTruncated) ||
    (resultTruncated && !failed && parsedResult == null);
  const status = failed
    ? "failed"
    : pending
      ? "pending"
      : resultTruncated && parsedResult == null
        ? "loading"
        : (parsedResult?.status ?? "unknown");
  const requestedDetails = useRef(false);
  useEffect(() => {
    if (needsDetails && onLoadDetails && !requestedDetails.current) {
      requestedDetails.current = true;
      onLoadDetails();
    }
  }, [needsDetails, onLoadDetails]);

  const [open, setOpen] = useTranscriptChoice<boolean>("questions", false);
  const { label, icon } = QUESTION_STATUS[status];
  const answers = new Map<string, QuestionAnswer>(
    parsedResult?.answers?.map((answer) => [answer.id, answer]),
  );
  const hasSecret = questions.some((q) => q.isSecret);
  const noResponse = status === "cancelled" || status === "timed_out" || status === "stopped";
  const answerSummary =
    status === "answered" ? answerSummaryOf(questions, answers, parsedResult?.answers) : "";
  const canToggle = questions.length > 0 || failed;
  const noun = questions.length === 1 ? "Question" : "Questions";
  const toggleLabel = `${open ? "Collapse" : "Expand"} ${noun.toLowerCase()}`;

  return (
    <div
      className={`questions-card${!open && canToggle ? " questions-folded" : ""}`}
      data-status={status}
    >
      <div
        className={`questions-header${canToggle ? "" : " questions-header-static"}`}
        onClick={canToggle ? () => setOpen(!open) : undefined}
      >
        {canToggle ? (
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
        ) : (
          <span className="trace-header-placeholder" aria-hidden="true" />
        )}
        <span className="questions-status-icon" aria-hidden="true">
          <Icon name={icon} />
        </span>
        <span className="banner-label">{noun}</span>
        {!open && answerSummary ? (
          <span className="questions-summary" title={answerSummary}>
            {answerSummary}
          </span>
        ) : (
          <span className="questions-status">
            {label}
            {status === "pending" && <span className="streaming-dot" aria-hidden="true" />}
          </span>
        )}
      </div>
      {open && (
        <div className="questions-body">
          {failed && ev.toolResult && (
            <div className="action-error">{hasSecret ? "Question failed." : ev.toolResult}</div>
          )}
          {questions.length > 0 ? (
            <ol className="questions-list" role="list">
              {questions.map((q) => {
                const answer = answers.get(q.id);
                const checkClass = q.multiSelect ? "question-check" : "question-check is-radio";
                const secretAnswered =
                  !!q.isSecret &&
                  answer != null &&
                  (answer.selected.length > 0 || answer.other !== undefined);
                return (
                  <li key={q.id} className="question-group">
                    <div className="question-prompt">{q.question}</div>
                    <ul className="question-options" role="list">
                      {q.options.map((o) => {
                        const selected =
                          !q.isSecret && (answer?.selected.includes(o.label) ?? false);
                        const optionState = selected
                          ? " is-selected"
                          : answer
                            ? " is-unselected"
                            : "";
                        return (
                          <li key={o.label} className={`question-option${optionState}`}>
                            <span className={checkClass} aria-hidden="true">
                              {selected && <Icon name="check" />}
                            </span>
                            {answer && !q.isSecret && (
                              <span className="sr-only">
                                {selected ? "Selected: " : "Not selected: "}
                              </span>
                            )}
                            <span className="question-option-label">{o.label}</span>
                          </li>
                        );
                      })}
                      {secretAnswered ? (
                        <li className="question-option is-selected is-other">
                          <span className={checkClass} aria-hidden="true">
                            <Icon name="check" />
                          </span>
                          <span className="sr-only">Selected: </span>
                          <span className="question-option-label">{SECRET_ANSWER_MASK}</span>
                        </li>
                      ) : (
                        answer?.other !== undefined && (
                          <li className="question-option is-selected is-other">
                            <span className={checkClass} aria-hidden="true">
                              <Icon name="check" />
                            </span>
                            <span className="sr-only">Selected: </span>
                            <span className="question-option-label">
                              {q.options.length > 0 ? `Other: ${answer.other}` : answer.other}
                            </span>
                          </li>
                        )
                      )}
                      {q.options.length === 0 && !secretAnswered && answer?.other === undefined && (
                        <li className="question-option is-empty">
                          {noResponse ? "No response" : "Free-text response"}
                        </li>
                      )}
                    </ul>
                  </li>
                );
              })}
            </ol>
          ) : !failed ? (
            <div className="questions-empty">
              {bodyTruncated ? "Loading questions…" : "No questions recorded."}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
});
