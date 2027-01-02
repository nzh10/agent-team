export type PlanStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface PlanStep {
  title: string;
  status: PlanStepStatus;
}

const MAX_PLAN_STEPS = 24;
const MAX_STEP_TITLE_CHARS = 240;

function normalizeStepStatus(raw: unknown): PlanStepStatus | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase()) {
    case "pending":
      return "pending";
    case "in_progress":
    case "in-progress":
      return "in_progress";
    case "done":
    case "completed":
      return "done";
    case "skipped":
      return "skipped";
    case "failed":
      return "failed";
    default:
      return null;
  }
}

export function isUpdateSteps(event: { kind: string; toolName?: string }): boolean {
  return event.kind === "tool_use" && event.toolName === "update_steps";
}

export function parsePlanSteps(raw: unknown): PlanStep[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? (raw as { steps?: unknown }).steps
      : null;
  if (!Array.isArray(list)) return [];
  const steps: PlanStep[] = [];
  for (const item of list) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    if (!item || typeof item !== "object") continue;
    const record = item as { title?: unknown; status?: unknown };
    const title = typeof record.title === "string" ? record.title.trim() : "";
    const status = normalizeStepStatus(record.status);
    if (!title || !status) continue;
    steps.push({
      title:
        title.length > MAX_STEP_TITLE_CHARS
          ? `${title.slice(0, MAX_STEP_TITLE_CHARS - 1)}…`
          : title,
      status,
    });
  }
  return steps;
}

export function parseUpdateStepsContent(content: string | undefined): PlanStep[] {
  if (!content) return [];
  const fenced = /(`{3,})(?:json)?\s*\n([\s\S]*?)\n\1/.exec(content);
  const candidate = (fenced ? fenced[2] : content).trim();
  if (!candidate.startsWith("{") && !candidate.startsWith("[")) return [];
  try {
    return parsePlanSteps(JSON.parse(candidate));
  } catch {
    return [];
  }
}

export function stepsOfEvent(event: {
  kind: string;
  toolName?: string;
  content?: string;
  toolInput?: { steps?: PlanStep[] };
}): PlanStep[] {
  if (!isUpdateSteps(event)) return [];
  if (event.toolInput?.steps?.length) return parsePlanSteps(event.toolInput.steps);
  return parseUpdateStepsContent(event.content);
}

export function latestStepsOf(
  events: readonly {
    kind: string;
    toolName?: string;
    content?: string;
    toolInput?: { steps?: PlanStep[] };
  }[],
): PlanStep[] | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const steps = stepsOfEvent(events[i]);
    if (steps.length > 0) return steps;
  }
  return null;
}
