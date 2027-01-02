import { z } from "zod";
import type { PanelTool } from "../session/panel-tools";

const nonblank = z.string().refine((value) => value.trim().length > 0, "Must not be blank");
const scheduleInput = z.strictObject({
  action: z.enum(["list", "create", "cancel", "send_now", "dismiss"]),
  id: nonblank.optional().describe("Required for cancel, send_now and dismiss"),
  text: nonblank.optional().describe("Message text, required for create"),
  runAt: z
    .number()
    .int()
    .positive()
    .max(8_640_000_000_000_000)
    .optional()
    .describe("Future Unix time in milliseconds, required for create"),
  agent: nonblank
    .optional()
    .describe("Target agent name or ID in this session (defaults to you); only for create"),
});

type ScheduleInput = z.infer<typeof scheduleInput>;
export type ScheduleAction = ScheduleInput["action"];
export type ScheduleToolArgs = Omit<ScheduleInput, "action">;
export type ScheduleActionArgs = Omit<ScheduleToolArgs, "agent"> & { agentId?: string };

export function scheduleMessageTool(
  invoke: (action: ScheduleAction, args: ScheduleToolArgs) => string | Promise<string>,
): PanelTool {
  return {
    tier: "deferred",
    access: "write",
    name: "schedule_message",
    description:
      "Manage scheduled messages in this session only: list, create a one-time message, cancel, send now, or dismiss by ID.",
    shape: scheduleInput.shape,
    strictArgs: true,
    handler: async (input, signal) => {
      const { action, id, text, runAt, agent } = scheduleInput.parse(input);
      if (signal?.aborted) throw new Error("Turn ended");
      switch (action) {
        case "list":
          if (id !== undefined || text !== undefined || runAt !== undefined || agent !== undefined)
            throw new Error("list takes no other arguments");
          return invoke(action, {});
        case "create":
          if (id !== undefined || text === undefined || runAt === undefined || runAt <= Date.now())
            throw new Error("create requires text and a future runAt, without id");
          return invoke(action, {
            text,
            runAt,
            ...(agent !== undefined && { agent: agent.trim() }),
          });
        default:
          if (id === undefined || text !== undefined || runAt !== undefined || agent !== undefined)
            throw new Error(`${action} requires only id`);
          return invoke(action, { id });
      }
    },
  };
}
