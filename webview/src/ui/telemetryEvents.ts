import type { SyntheticEvent } from "react";
import type { TelemetryAction } from "../../../shared/telemetry";
import { recordTelemetry } from "./telemetry";

const clickActions = [
  "panel.files",
  "panel.diff",
  "panel.agents",
  "panel.stats",
  "panel.close",
  "chat.jump_latest",
  "chat.quote",
  "chat.quote_jump",
  "chat.diagram_preview",
  "sidebar.archive_toggle",
  "trace.step_toggle",
  "trace.subagent_toggle",
  "trace.subagent_page",
  "trace.tool_toggle",
] as const satisfies readonly TelemetryAction[];
type DelegatedAction = (typeof clickActions)[number];

export function telemetryTarget(action: DelegatedAction | undefined) {
  return { "data-telemetry": action };
}

// Match only the nearest action/control. A Cancel button inside a trace
// header, for example, is not a click on the header's toggle.
export function recordTelemetryEvent(event: SyntheticEvent<HTMLElement>): void {
  const { target, currentTarget, type } = event;
  if (type !== "click" || !(target instanceof Element)) return;
  const control = target.closest("[data-telemetry], button, a, input, select, textarea");
  if (!control || !currentTarget.contains(control) || control.matches(":disabled")) return;
  const action = clickActions.find((value) => value === control.getAttribute("data-telemetry"));
  if (action) recordTelemetry(action);
}
