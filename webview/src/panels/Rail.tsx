import type { GitInfo, PrInfo } from "../domain/client";
import { GitBar, PrBadge } from "../workspace/GitBar";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import { ActionMenu } from "../ui/ActionMenu";
import { Icon, type IconName } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";

export interface RailItem {
  id: string;
  label: string;
  icon: IconName;
  active: boolean;
  // Opens a page over everything rather than a panel beside the chat.
  page?: boolean;
  quiet?: boolean;
  telemetry?: Parameters<typeof telemetryTarget>[0];
  onClick: () => void;
}

function panelButton(item: RailItem, showLabel: boolean) {
  const props = {
    "aria-pressed": item.active,
    onClick: item.onClick,
    ...telemetryTarget(item.telemetry),
  };
  return showLabel ? (
    <button
      key={item.id}
      type="button"
      className="btn-inline btn-quiet"
      aria-label={item.label}
      title={item.label}
      {...props}
    >
      <Icon name={item.icon} />
      <span className="clip">{item.label}</span>
    </button>
  ) : (
    <button
      key={item.id}
      type="button"
      className={`rail-btn${item.page ? " rail-page" : ""}${item.quiet ? " rail-btn-quiet" : ""}`}
      aria-label={item.label}
      title={item.label}
      {...props}
    >
      <Icon name={item.icon} />
    </button>
  );
}

export function Rail({
  items,
  className,
  git,
  pr,
}: {
  items: RailItem[];
  className: "side-rail" | "header-rail";
  git?: GitInfo | null;
  pr?: PrInfo | null;
}) {
  const phone = useMedia(PHONE);
  // Unmount the phone menu on rotation, even if its popover was open.
  if (phone !== (className === "header-rail")) return null;
  const changes = phone && git?.branch ? items.find((item) => item.id === "changes") : null;
  return (
    <nav className={className} aria-label="Panels">
      {!phone && items.map((item) => panelButton(item, false))}
      {changes && git && (
        <button
          type="button"
          className="rail-branch"
          aria-label={changes.label}
          aria-description={git.branch ?? undefined}
          aria-pressed={changes.active}
          title={changes.label}
          {...telemetryTarget(changes.telemetry)}
          onClick={changes.onClick}
        >
          <GitBar git={git} pr={null} />
        </button>
      )}
      {phone && (
        <ActionMenu label="More panels" triggerClass="rail-btn" listClass="rail-actions">
          {items.map((item) => panelButton(item, true))}
          {pr && (
            <div className="rail-git">
              <PrBadge pr={pr} />
            </div>
          )}
        </ActionMenu>
      )}
    </nav>
  );
}
