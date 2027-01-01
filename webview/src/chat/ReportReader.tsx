import type { Message } from "../domain/client";
import { SessionLinkContext } from "./sessionLinks";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { Icon } from "../ui/Icon";
import { useTranscriptChoice } from "./transcriptChoices";
import "./report.css";

type Report = { text: string; workerName: string };

function ReportBody({ url, showAuthor }: { url: string; showAuthor?: boolean }) {
  const [report, setReport] = useState<Report | null>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = (await response.json()) as Report;
        if (!controller.signal.aborted) setReport(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setReport(null);
      });
    return () => controller.abort();
  }, [url]);
  return (
    <span className="journal-body">
      {report ? (
        <>
          {showAuthor && <strong>{report.workerName}</strong>}
          <span>{report.text}</span>
        </>
      ) : (
        <span role="status">{report === null ? "Report unavailable" : "Loading report…"}</span>
      )}
    </span>
  );
}

export function ReportReader({
  projectId,
  reportId,
  label,
  children,
  showAuthor,
}: {
  projectId: string;
  reportId: string;
  label: string;
  children?: ReactNode;
  showAuthor?: boolean;
}) {
  const url =
    "api/project/report?" +
    new URLSearchParams({ project: projectId, report: reportId }).toString();
  const [open, setOpen] = useTranscriptChoice<boolean>(url, false);
  return (
    <>
      <button
        type="button"
        className="btn-inline btn-quiet journal-toggle"
        title={reportId}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="chevron" />
        {label}
      </button>
      {children}
      {open && <ReportBody key={url} url={url} showAuthor={showAuthor} />}
    </>
  );
}

export default function ReviewHandoff({
  proxy,
  failed,
}: {
  proxy: NonNullable<Message["reviewProxy"]>;
  failed: boolean;
}) {
  const { open, nameOf } = useContext(SessionLinkContext);
  const jump = open && (!nameOf || nameOf(proxy.workerId)) && (
    <button type="button" className="btn-inline btn-quiet" onClick={() => open(proxy.workerId)}>
      Open session <Icon name="external" />
    </button>
  );
  return (
    <div className="message-content review-handoff">
      {failed && <span>Delivery failed</span>}
      {proxy.role === "reviewer" && <span>Rework requested</span>}
      {proxy.reportId ? (
        <ReportReader
          projectId={proxy.projectId}
          reportId={proxy.reportId}
          label={proxy.role === "reviewer" ? "Review findings" : "Author report"}
        >
          {jump}
        </ReportReader>
      ) : (
        <>
          <span>First round · Author report hidden</span>
          {jump}
        </>
      )}
    </div>
  );
}
