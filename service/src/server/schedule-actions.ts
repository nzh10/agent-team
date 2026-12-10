import type { ScheduleStore } from "../workspace/schedule-store";
import type { Workspace } from "../workspace/workspace";

export function scheduleAction(
  store: ScheduleStore,
  workspace: Workspace,
  action: string,
  args: { id?: unknown; agentId?: unknown; runAt?: unknown; text?: unknown },
  createdBy: "user" | "agent",
) {
  const { id: wsId } = workspace;
  if (workspace.isArchived) throw new Error("Archived workspace cannot manage schedules");
  switch (action) {
    case "list":
      return store.list(wsId);
    case "create": {
      const { agentId, text, runAt } = args;
      if (agentId !== undefined && (typeof agentId !== "string" || !workspace.agents.has(agentId)))
        throw new Error("Schedule target agent not found");
      const target = workspace.resolveAgent(agentId);
      if (!target) throw new Error("A schedule needs a writable agent");
      if (typeof runAt !== "number" || typeof text !== "string")
        throw new Error("Expected a message and a future time");
      return store.create({
        workspaceId: wsId,
        agentId,
        text,
        trigger: { kind: "once", runAt },
        createdBy,
      });
    }
    case "cancel":
    case "send_now":
    case "dismiss": {
      if (typeof args.id !== "string") throw new Error("Expected a schedule ID");
      const result =
        action === "cancel"
          ? store.cancel(wsId, args.id)
          : action === "dismiss"
            ? store.dismiss(wsId, args.id)
            : store.sendNow(wsId, args.id);
      if (!result) throw new Error("Schedule is no longer available for this action");
      return result;
    }
    default:
      throw new Error("Unknown schedule action");
  }
}
