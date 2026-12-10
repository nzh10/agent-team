import { INTERRUPTED_REPLY_MARKER } from "../../../shared/aside";
import { holdDeadline, isRetryPending } from "../workspace/types";
import type { Project } from "./store";
import type { Workspace } from "../workspace/workspace";

// How the workspace marks a turn cut off (a stop, a restart).
export const INTERRUPTED = INTERRUPTED_REPLY_MARKER;

export function projectMembers(workspaces: Iterable<Workspace>, id: string): Workspace[] {
  return [...workspaces].filter((w) => w.projectLink?.projectId === id);
}

export function sessionState(w: Workspace): string {
  if (w.isArchived) return "archived";
  const agents = [...w.agents.values()];
  const working = agents.some((a) => a.session.isRunning);
  const retries =
    w.projectLink?.role === "worker" ? agents.filter((a) => isRetryPending(a.dispatch.hold)) : [];
  if (retries.length) {
    const next = Math.min(...retries.map((a) => holdDeadline(a.dispatch.hold) ?? Infinity));
    const at = Number.isFinite(next) ? ` at ${new Date(next).toISOString()}` : "";
    return `${working ? "working; " : ""}waiting to retry${at}`;
  }
  if (working) return "working";
  if (agents.some((a) => (a.live.runState ?? a.session.runState) === "waiting")) {
    return "waiting on background tasks";
  }
  return w.messages.some(
    (m) => m.status === "queued" || m.status === "starting" || m.status === "dispatching",
  )
    ? "waiting to start"
    : "idle";
}

export function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

export function projectLead(
  host: { workspace(id: string): Workspace | undefined },
  project?: Project,
): Workspace | undefined {
  return project?.leadWorkspaceId ? host.workspace(project.leadWorkspaceId) : undefined;
}
