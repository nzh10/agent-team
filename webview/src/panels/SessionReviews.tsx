import { useId, useState } from "react";
import type { Workspace } from "../domain/client";
import {
  useConnectionStatus,
  useProject,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";

type Assignment = NonNullable<Workspace["reviewAssignments"]>[number];
type Binding = NonNullable<Assignment["review"]>;

export function SessionReviews({ session }: { session: Workspace }) {
  const { reviewAssignments, pendingReviewItems, projectLink } = session;
  if (!projectLink || (!reviewAssignments?.length && !pendingReviewItems?.length)) return null;

  return (
    <div className="session-reviews">
      {pendingReviewItems?.map(({ reportId, taskIds, issueIds }) => (
        <div key={reportId} className="review-pending" title={reportId}>
          Pending Lead review · {[...taskIds, ...issueIds].join(", ") || reportId}
        </div>
      ))}
      {reviewAssignments?.map((item) => (
        <AssignmentReview
          key={item.assignmentId + "/" + (item.reportId ?? "")}
          session={session}
          projectId={projectLink.projectId}
          item={item}
        />
      ))}
    </div>
  );
}

function AssignmentReview({
  session,
  projectId,
  item,
}: {
  session: Workspace;
  projectId: string;
  item: Assignment;
}) {
  const [open, setOpen] = useState(false);
  const project = useProject(projectId);
  const { connected } = useConnectionStatus();
  const { review } = item;
  const name = useServerSelector(
    (s) => review && s.workspaces.find((w) => w.id === review.sessionId)?.name,
  );
  const editable = connected && project?.status !== "sealed" && session.archivedAt == null;
  const rounds =
    review &&
    (item.round ? `${item.round}/${review.maxRounds}` : `up to ${review.maxRounds} rounds`);
  const label = review
    ? `${review.mode === "code_blind" ? "Code Blind" : "Acceptance"} · ${rounds} · ${name ?? review.sessionId}`
    : "Assign reviewer";
  return (
    <div>
      <button
        type="button"
        className="btn-inline btn-quiet review-toggle"
        aria-expanded={open}
        disabled={!editable}
        onClick={() => setOpen(!open)}
      >
        <Icon name="chevron" />
        <span className="clip" title={label}>
          {label}
        </span>
        <span className="clip" title={item.title}>
          {item.queued && "Queued · "}
          {item.title}
        </span>
      </button>
      {open && editable && (
        <ReviewEditor
          key={JSON.stringify(review)}
          item={item}
          projectId={projectId}
          author={session.id}
          close={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function ReviewEditor({
  item,
  projectId,
  author,
  close,
}: {
  item: Assignment;
  projectId: string;
  author: string;
  close: () => void;
}) {
  const reviewers = useWorkspaces().filter(
    (w) =>
      w.id !== author &&
      w.projectLink?.projectId === projectId &&
      w.projectLink.role === "worker" &&
      !w.projectLink.unreported &&
      w.archivedAt == null,
  );
  const [sessionId, setSessionId] = useState(item.review?.sessionId ?? "");
  const [mode, setMode] = useState<Binding["mode"]>(item.review?.mode ?? "report_challenge");
  const [maxRounds, setRounds] = useState(item.review?.maxRounds ?? 4);
  const unchanged =
    item.review &&
    item.review.sessionId === sessionId &&
    item.review.mode === mode &&
    item.review.maxRounds === maxRounds;
  const fieldId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(review: Binding | null) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("api/project/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          sessionId: author,
          assignmentId: item.assignmentId,
          reportId: item.reportId,
          review,
        }),
      });
      const result = (await response.json()) as { ok?: boolean; error?: string };
      if (!response.ok || !result.ok) throw new Error(result.error || "Could not update review");
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const reviewerOptions = reviewers.map((w) => ({ value: w.id, label: w.name }));
  const modeOptions = [
    { value: "report_challenge" as const, label: "Acceptance" },
    { value: "code_blind" as const, label: "Code Blind" },
  ];
  const roundOptions = Array.from({ length: 10 }, (_, i) => ({
    value: String(i + 1),
    label: String(i + 1),
    disabled: i + 1 < (item.round ?? 1),
  }));
  return (
    <div className="review-editor">
      <div className="review-field">
        <label htmlFor={`${fieldId}-reviewer`}>Reviewer</label>
        <Select
          id={`${fieldId}-reviewer`}
          value={sessionId}
          options={reviewerOptions}
          placeholder={reviewers.length ? "Choose session" : "No reporting sessions available"}
          disabled={busy || reviewers.length === 0}
          onChange={setSessionId}
        />
      </div>
      <div className="review-field">
        <label htmlFor={`${fieldId}-mode`}>Mode</label>
        <Select
          id={`${fieldId}-mode`}
          value={mode}
          options={modeOptions}
          disabled={busy}
          onChange={(next) => {
            const blind = next === "code_blind";
            setMode(blind ? "code_blind" : "report_challenge");
            setRounds(Math.max(item.round ?? 1, blind ? 2 : 4));
          }}
        />
      </div>
      <div className="review-field">
        <label htmlFor={`${fieldId}-rounds`}>Max rounds</label>
        <Select
          id={`${fieldId}-rounds`}
          value={String(maxRounds)}
          options={roundOptions}
          disabled={busy}
          onChange={(next) => setRounds(Number(next))}
        />
      </div>
      {error && <div role="alert">{error}</div>}
      <div className="review-actions">
        {item.review && (
          <button
            type="button"
            className="panel-btn"
            disabled={busy}
            onClick={() => void save(null)}
          >
            Release
          </button>
        )}
        <button
          type="button"
          className="panel-btn"
          disabled={busy || unchanged || !reviewers.some((w) => w.id === sessionId)}
          onClick={() => void save({ sessionId, mode, maxRounds })}
        >
          Save review
        </button>
      </div>
    </div>
  );
}
