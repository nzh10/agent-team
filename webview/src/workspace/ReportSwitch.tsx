import type { ProjectLink } from "../domain/client";
import { ActionMenu } from "../ui/ActionMenu";
import { Icon } from "../ui/Icon";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";

type ReportingProps = {
  link?: ProjectLink;
  onSet: (reports: boolean) => void;
};

export function ReportingAction({ link, onSet }: ReportingProps) {
  if (link?.role !== "worker") return null;
  const enable = !!link.unreported;
  const action = enable ? "Report to lead" : "Stop reporting";
  return (
    <button type="button" className="reporting-action" onClick={() => onSet(enable)}>
      <span>
        {action}
        <small>
          {enable
            ? link.isolated
              ? "Reporting limits access to the assigned task"
              : "Enables board and issue edits"
            : "Cancels pending assignments, retries and reviews"}
        </small>
      </span>
    </button>
  );
}

export function ReportingMenu({ link, onSet }: ReportingProps) {
  const phone = useMedia(PHONE);
  if (link?.role !== "worker") return null;
  const label = link.unreported ? "Not reporting" : "Reports to lead";
  const visible = phone ? (link.unreported ? "No report" : "Report") : label;
  return (
    <ActionMenu
      label={label}
      triggerClass={`btn-inline btn-quiet ws-report-btn${link.unreported ? "" : " is-reporting"}`}
      triggerContent={
        <>
          {visible}
          <Icon name="chevronDown" />
        </>
      }
      listClass="reporting-menu"
    >
      <ReportingAction link={link} onSet={onSet} />
    </ActionMenu>
  );
}

export function ReportSwitch({ link, onSet }: ReportingProps) {
  if (link?.role !== "worker") return null;
  const reports = !link.unreported;
  return (
    <button
      className="report-switch"
      aria-pressed={reports}
      title={
        reports
          ? "Stop reporting and cancel pending lead assignments, retries and reviews"
          : "Report to the lead and accept assignments"
      }
      onClick={() => onSet(!reports)}
    >
      {reports ? "Reports to lead" : "Not reporting"}
    </button>
  );
}
