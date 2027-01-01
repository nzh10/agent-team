import { memo, useContext } from "react";
import { Icon, type IconName } from "../ui/Icon";
import { formatScheduleTime } from "../ui/format";
import type { StreamEvent } from "../domain/client";
import { MdBlock } from "./markdown";
import { useTranscriptChoice } from "./transcriptChoices";

// Banners that carry a whole prompt (a wake-up's text, a scheduled
// wake-up's instructions, a skill's body) start folded to their first line.
const FOLDING_LEVELS = new Set(["wakeup", "schedule", "skill"]);
const FOLD_OVER_CHARS = 160;
const BANNER_LABEL: Record<string, string> = {
  wakeup: "Woke up",
  schedule: "Scheduled",
  skill: "Skill",
  error: "Error",
};

export function bannerFirstLine(content: string): string {
  const line = (content ?? "").split("\n").find((l) => l.trim()) ?? "";
  const plain = line.replace(/[*_`#>]/g, "").trim();
  return plain.length > FOLD_OVER_CHARS ? plain.slice(0, FOLD_OVER_CHARS - 1) + "…" : plain;
}

export function bannerFolds(level: string, content: string): boolean {
  if (!FOLDING_LEVELS.has(level)) return false;
  const text = content ?? "";
  return text.trim().includes("\n") || text.length > FOLD_OVER_CHARS;
}

// Inline status line: compaction, CLI notices, API retries. Rendered as a
// sibling of the step box so it is visible without expanding anything.
export const BannerItem = memo(function BannerItem({
  ev,
  onLoadDetails,
}: {
  ev: StreamEvent;
  // Summary pages cap banner bodies; opening one fetches the full message.
  onLoadDetails?: () => void;
}) {
  const [open, setOpen] = useTranscriptChoice<boolean>("banner", false);
  const level =
    ev.kind === "compact"
      ? "compact"
      : ev.kind === "retry"
        ? "retry"
        : ev.kind === "error"
          ? "error"
          : (ev.level ?? "notice");
  const truncated = (ev.contentLength ?? 0) > (ev.content ?? "").length;
  const icon: IconName =
    ev.kind === "compact"
      ? "compact"
      : ev.kind === "retry"
        ? "refresh"
        : level === "wakeup" || level === "schedule"
          ? "clock"
          : level === "skill"
            ? "sparkles"
            : level === "warning" || level === "error"
              ? "alert"
              : "info";
  const folds = bannerFolds(level, ev.content);
  const label = BANNER_LABEL[level];
  return (
    <div
      className={`banner banner-${level}${folds && !open ? " banner-folded" : ""}`}
      data-kind={ev.kind}
    >
      <span className="banner-icon">
        <Icon name={icon} />
      </span>
      <div className="banner-text">
        {label && <span className="banner-label">{label}</span>}
        {folds && !open ? (
          <span className="banner-first-line">{bannerFirstLine(ev.content)}</span>
        ) : ev.kind === "notice" || ev.kind === "error" ? (
          <MdBlock>{ev.content}</MdBlock>
        ) : (
          ev.content
        )}
      </div>
      {(folds || truncated) && (
        <button
          type="button"
          className="btn-inline btn-quiet banner-toggle"
          aria-expanded={open}
          onClick={() => {
            if (!open) onLoadDetails?.();
            setOpen((v) => !v);
          }}
        >
          {open ? "less" : "more"}
        </button>
      )}
    </div>
  );
});

import { SessionLinkContext, type SessionLinks } from "./sessionLinks";
export { SessionLinkContext, type SessionLinks };

const ACTION_LABEL: Record<string, { pending: string; failed: string; done: string }> = {
  start_session: { pending: "Starting session…", failed: "Start failed", done: "New session" },
  manage_session: {
    pending: "Updating session…",
    failed: "Session update failed",
    done: "Session update",
  },
  message: { pending: "Sending…", failed: "Send failed", done: "Message" },
  archive: { pending: "Archiving…", failed: "Archive failed", done: "Archived" },
  message_project: {
    pending: "Messaging project…",
    failed: "Project message failed",
    done: "Message to project",
  },
  stop_session: { pending: "Stopping…", failed: "Stop failed", done: "Stopped" },
  report_progress: {
    pending: "Reporting to lead…",
    failed: "Report failed",
    done: "Progress to lead",
  },
  finish_task: {
    pending: "Finishing task…",
    failed: "Couldn’t finish task",
    done: "Task finished",
  },
};

// A panel call as the panel renders it (session/types.ts formatPanelTool): the
// line after the tool's name (a title, an id), then the quoted text (a
// task, a message, a report).
function actionParts(content: string): { head: string; quote: string } {
  const lines = (content ?? "").split("\n");
  const head = lines[0]
    .replace(/^\*\*[^*]+\*\*\s*/, "")
    .replace(/`([^`]*)`/g, "$1")
    .trim();
  const quote = lines
    .filter((l) => l.startsWith(">"))
    .map((l) => l.replace(/^> ?/, ""))
    .join("\n");
  return { head, quote };
}

// A panel call that changed something elsewhere, as a line of its own:
// what was done, to whom (the session opens on a click), the first line of
// what was sent, and whether it failed.
export const PanelActionItem = memo(function PanelActionItem({
  ev,
  action,
  onLoadDetails,
}: {
  ev: StreamEvent;
  action: string;
  onLoadDetails?: () => void;
}) {
  const [open, setOpen] = useTranscriptChoice<boolean>("action", false);
  const links = useContext(SessionLinkContext);
  const { head, quote } = actionParts(ev.content);
  const failed = !!ev.toolResultIsError;
  const result = ev.toolResult ?? "";
  const pending = ev.toolResult == null && ev.resultLength == null;
  // A summary page cut the text or the answer: expanding fetches them.
  const partial =
    (ev.resultLength ?? 0) > result.length || (ev.bodyLength ?? 0) > (ev.content ?? "").length;
  const session = /\b(ws-[\w-]+)/.exec(failed ? head : `${head} ${result}`)?.[1];
  const project = /\b(proj-[\w-]+)/.exec(head)?.[1];
  // The name as it is now; else as the answer quotes it ('Sent to
  // "modules".'); else a new session's title ("title in folder").
  const cut = head.lastIndexOf(" in ");
  const target =
    links.nameOf?.(session ?? project ?? "") ??
    ((!failed && /"([^"]+)"/.exec(result)?.[1]) ||
      (action === "start_session" && cut > 0 ? head.slice(0, cut) : head));
  // Only archive has an explicit action marker. Silent updates have no message to display.
  const operation =
    action === "manage_session"
      ? head.startsWith("archive ")
        ? "archive"
        : quote
          ? "message"
          : "manage_session"
      : action;
  const label = ACTION_LABEL[operation];
  const preview = bannerFirstLine(quote);
  return (
    <div
      className={`banner banner-action${open ? "" : " banner-folded"}${failed ? " banner-failed" : ""}${pending ? " banner-pending" : ""}`}
      data-action={action}
    >
      <span className="banner-icon">
        <Icon name={failed ? "alert" : "diamond"} />
      </span>
      <div className="banner-text">
        <span className="banner-label">
          {label?.[failed ? "failed" : pending ? "pending" : "done"] ?? action}
        </span>
        {target &&
          (session && links.open ? (
            <button
              className="action-target"
              title="Open that session"
              onClick={() => links.open!(session)}
            >
              {target}
            </button>
          ) : (
            <span className="action-target">{target}</span>
          ))}
        {open ? (
          <>
            {quote && <MdBlock>{quote}</MdBlock>}
            {result && (
              <div className={`action-result${failed ? " action-error" : ""}`}>{result}</div>
            )}
          </>
        ) : failed ? (
          <span className="clip action-error">{bannerFirstLine(result)}</span>
        ) : (
          preview && <span className="banner-first-line">{preview}</span>
        )}
      </div>
      {(quote || result || partial) && (
        <button
          type="button"
          className="btn-inline btn-quiet banner-toggle"
          aria-expanded={open}
          onClick={() => {
            if (!open) onLoadDetails?.();
            setOpen((v) => !v);
          }}
        >
          {open ? "less" : "more"}
        </button>
      )}
    </div>
  );
});

// A schedule_message(action: "create") call, elevated into the reading stream
// using the .banner-schedule primitive with browser-local time formatting.
export const ScheduleBannerItem = memo(function ScheduleBannerItem({
  ev,
  onLoadDetails,
}: {
  ev: StreamEvent;
  onLoadDetails?: () => void;
}) {
  const [open, setOpen] = useTranscriptChoice<boolean>("schedule", false);
  const { quote } = actionParts(ev.content);
  const runAt = ev.toolInput?.runAt;
  const date = typeof runAt === "number" && Number.isFinite(runAt) ? new Date(runAt) : null;
  const validDate = date && Number.isFinite(date.getTime()) ? date : null;
  const failed = !!ev.toolResultIsError;
  const result = ev.toolResult ?? "";
  const pending = ev.toolResult == null && ev.resultLength == null;
  const truncated =
    (ev.bodyLength ?? 0) > (ev.content ?? "").length ||
    (failed && (ev.resultLength ?? 0) > result.length);
  const folds = bannerFolds("schedule", quote);
  const canToggle = folds || truncated || (failed && (!!quote || bannerFolds("schedule", result)));
  const isFolded = !open && canToggle;

  return (
    <div
      className={`banner banner-schedule${isFolded ? " banner-folded" : ""}${failed ? " banner-failed" : ""}${pending ? " banner-pending" : ""}`}
      data-kind="tool_use"
      data-action="schedule_message"
    >
      <span className="banner-icon">
        <Icon name={failed ? "alert" : "clock"} />
      </span>
      <div className="banner-text">
        <span className="banner-label">
          {failed ? "Scheduling failed" : pending ? "Scheduling…" : "Scheduled"}
        </span>
        {validDate && (
          <time className="schedule-banner-time" dateTime={validDate.toISOString()}>
            {formatScheduleTime(validDate.getTime())}
          </time>
        )}
        {failed ? (
          isFolded ? (
            result && <span className="clip action-error">{bannerFirstLine(result)}</span>
          ) : open ? (
            <>
              {quote && (
                <blockquote>
                  <MdBlock>{quote}</MdBlock>
                </blockquote>
              )}
              {result && <div className="action-result">{result}</div>}
            </>
          ) : (
            result && <span className="action-error">{result}</span>
          )
        ) : isFolded ? (
          quote && <span className="banner-first-line">{bannerFirstLine(quote)}</span>
        ) : (
          quote && (
            <blockquote>
              <MdBlock>{quote}</MdBlock>
            </blockquote>
          )
        )}
      </div>
      {canToggle && (
        <button
          type="button"
          className="btn-inline btn-quiet banner-toggle"
          aria-expanded={open}
          onClick={() => {
            if (!open) onLoadDetails?.();
            setOpen((v) => !v);
          }}
        >
          {open ? "less" : "more"}
        </button>
      )}
    </div>
  );
});
