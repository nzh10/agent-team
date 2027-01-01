import { useState } from "react";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { PeekRow, type ActivityRowsProps } from "./PeekRow";

const loadPeekRows = () => import("./AgentPeekRows");
const PEEK_DEFAULT_ROWS = 3;

export function PeekRows({ rows, ...actions }: ActivityRowsProps) {
  const [expanded, setExpanded] = useState(false);
  // Cap by visible destination entries (not portrait groups) so merged Asides
  // of the same model never blow past the 3-entry budget on mobile or desktop.
  const totalEntries = rows.reduce((sum, row) => sum + row.details.length, 0);
  const hiddenCount = expanded ? 0 : Math.max(0, totalEntries - PEEK_DEFAULT_ROWS);
  let remaining = totalEntries - hiddenCount;
  const displayedRows = [];
  for (const row of rows) {
    if (!remaining) break;
    const details = row.details.slice(0, remaining);
    displayedRows.push({ ...row, details });
    remaining -= details.length;
  }
  const instant = displayedRows.map(({ sessionId, agent, details }) => (
    <div key={sessionId + "/" + agent.id} className="activity-agent">
      {details.map((detail, i) => (
        <PeekRow detail={detail} key={detail.advisor?.asideId ?? i} first={i === 0} {...actions} />
      ))}
    </div>
  ));
  const needsActivity = displayedRows.some(({ details }) =>
    details.some(
      ({ ring, agent, session }) =>
        ring !== "idle" ||
        session.lastExchange === undefined ||
        agent.goal ||
        agent.activity ||
        (!actions.searchHitIds &&
          (session.reviewAssignments?.length || session.pendingReviewItems?.length)),
    ),
  );
  return (
    <>
      {needsActivity ? (
        <LazyOverlay
          loader={loadPeekRows}
          properties={{ rows: displayedRows, ...actions }}
          loading={instant}
          error={(retry) => (
            <button type="button" className="activity-more-rows" onClick={retry}>
              Retry preview
            </button>
          )}
        />
      ) : (
        instant
      )}
      {hiddenCount > 0 && (
        <button
          type="button"
          className="activity-more-rows"
          onClick={(e) => {
            e.stopPropagation();
            setExpanded(true);
          }}
        >
          Show {hiddenCount} more
        </button>
      )}
    </>
  );
}
