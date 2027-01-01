export const PANEL_MIN_WIDTH = 264;
// The chat beside (or under) a panel keeps at least this much.
export const MIN_CHAT_WIDTH = 360;
// Less than this beside a pinned panel, and the composer's Send is covered.
export const MIN_DOCKED_CHAT = 280;

// Use the same proportional target for the panel and the chat's reservation.
// Percentages resolve against the workspace below the header, excluding the rail.
export function panelWidth(kind: "list" | "wide", width: number | null) {
  const auto = kind === "wide" ? "clamp(460px, 43%, 1040px)" : "clamp(340px, 28%, 520px)";
  const preferred = width === null ? auto : `${width}px`;
  return `clamp(${PANEL_MIN_WIDTH}px, ${preferred}, 100% - ${MIN_CHAT_WIDTH}px - 2 * var(--float-inset))`;
}

export function PanelSpinner({ label }: { label: string }) {
  return <span className="spinner panel-spinner" role="status" aria-label={label} />;
}
