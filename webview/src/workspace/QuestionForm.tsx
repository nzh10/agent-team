import { useState, type ReactNode } from "react";
import {
  allowsOtherOption,
  validQuestionAnswers,
  type QuestionAnswer,
  type QuestionItem,
} from "../../../shared/questions";
import type { UiDialogRequest } from "../domain/client";
import { formatQuestionDraft, loadQuestionDraft, saveQuestionDraft } from "../state/questionDrafts";
import { CopyButton } from "../ui/CopyButton";

function QuestionField({
  question: q,
  answer,
  change,
}: {
  question: QuestionItem;
  answer: QuestionAnswer;
  change: (a: QuestionAnswer) => void;
}) {
  const choice = q.multiSelect ? "checkbox" : "radio";
  const allowOther = allowsOtherOption(q);
  return (
    <fieldset className="question-field">
      <legend>{q.question}</legend>
      {q.options.map((o) => (
        <label key={o.label} className="dialog-checkbox">
          <input
            type={choice}
            name={q.id}
            checked={answer.selected.includes(o.label)}
            onChange={(e) => {
              if (!q.multiSelect) change({ id: q.id, selected: [o.label] });
              else
                change({
                  ...answer,
                  selected: e.target.checked
                    ? [...answer.selected, o.label]
                    : answer.selected.filter((s) => s !== o.label),
                });
            }}
          />
          <span>
            {o.label}
            {o.description && <small>{o.description}</small>}
          </span>
        </label>
      ))}
      {q.options.length > 0 && allowOther && (
        <label className="dialog-checkbox">
          <input
            type={choice}
            name={q.id}
            checked={answer.other !== undefined}
            onChange={(e) =>
              change({
                ...answer,
                selected: q.multiSelect ? answer.selected : [],
                other: e.target.checked ? "" : undefined,
              })
            }
          />
          Other
        </label>
      )}
      {(!q.options.length || (allowOther && answer.other !== undefined)) && (
        <label className="dialog-field">
          <span>{q.options.length ? "Other response" : "Response"}</span>
          <input
            type={q.isSecret ? "password" : "text"}
            maxLength={4096}
            value={answer.other ?? ""}
            onChange={(e) => change({ ...answer, other: e.target.value })}
          />
        </label>
      )}
    </fieldset>
  );
}

export function QuestionForm({
  dialog,
  disabled,
  expired = false,
  cancel,
  stop,
  submit,
}: {
  dialog: UiDialogRequest;
  disabled: boolean;
  expired?: boolean;
  cancel: ReactNode;
  stop: () => void;
  submit: (answers: QuestionAnswer[]) => void;
}) {
  const [answers, setAnswers] = useState(() => loadQuestionDraft(dialog));
  const questions = dialog.questions ?? [];
  const submitting = disabled && !dialog.cancelling;
  const draftText = expired ? formatQuestionDraft(questions, answers) : "";
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!expired && validQuestionAnswers(questions, answers)) submit(answers);
      }}
    >
      <fieldset disabled={disabled || expired} className="question-fields">
        {questions.map((q, i) => (
          <QuestionField
            key={q.id}
            question={q}
            answer={answers[i]}
            change={(a) => {
              if (expired) return;
              const next = answers.map((v, j) => (i === j ? a : v));
              saveQuestionDraft(dialog, next);
              setAnswers(next);
            }}
          />
        ))}
      </fieldset>
      <div className="dialog-actions">
        <button
          type="button"
          className="btn-secondary question-stop"
          disabled={disabled}
          onClick={stop}
        >
          Stop turn
        </button>
        <div className="dialog-actions-end">
          {draftText && (
            <CopyButton
              className="btn-secondary icon-btn"
              label="Copy draft"
              text={() => draftText}
              source={draftText}
            />
          )}
          {cancel}
          <button
            type="submit"
            className="btn-primary"
            disabled={disabled || expired || !validQuestionAnswers(questions, answers)}
            aria-busy={submitting}
          >
            {submitting ? "Waiting…" : "Submit"}
          </button>
        </div>
      </div>
    </form>
  );
}
