import { expect, it, vi } from "vitest";
import type { ProjectHost } from "../../src/project/manager";
import { dispatchPanelTool, panelToolset } from "../../src/session/panel-dispatch";
import { setupProjects } from "./projectHarness";

it("adds no prompt or tool by default and grants all actions only in the calling workspace", async () => {
  const { manager, host, create, restart } = setupProjects();
  const { lead } = create("schedule");
  const schedule = vi.fn<NonNullable<ProjectHost["scheduleAction"]>>(() => "ok");
  host.scheduleAction = schedule;
  const baseline = manager.toolsFor(lead);
  expect(baseline.tools.map(({ name }) => name)).not.toContain("schedule_message");

  let enabled = true;
  let writable = true;
  host.agentScheduleEnabled = () => enabled;
  host.dispatchAllowed = () => writable;
  const set = manager.toolsFor(lead);
  expect(set.instructions).toBe(baseline.instructions);
  expect(set.tools.map(({ name }) => name)).toEqual([
    ...baseline.tools.map(({ name }) => name),
    "schedule_message",
  ]);
  expect(panelToolset(1, set).tools.at(-1)).toMatchObject({
    tier: "deferred",
    schema: { additionalProperties: false },
  });
  const call = (params: unknown, signal = new AbortController().signal) =>
    dispatchPanelTool(set, { kind: "call", name: "schedule_message", callId: "1", params }, signal);
  const runAt = Date.now() + 60_000;
  for (const input of [
    { action: "other" },
    { action: "list", id: "one" },
    { action: "create", runAt },
    { action: "create", text: "  ", runAt },
    { action: "create", text: "follow up", runAt: 1 },
    { action: "create", text: "follow up", runAt, createdBy: "user" },
    { action: "cancel", id: "one", workspaceId: "elsewhere" },
    { action: "send_now", id: 1 },
    { action: "dismiss" },
  ])
    expect(await call(input)).toMatchObject({ isError: true });
  expect(await call({ action: "list" }, AbortSignal.abort())).toMatchObject({ isError: true });
  expect(schedule).not.toHaveBeenCalled();

  for (const [action, args] of [
    ["list", {}],
    ["create", { text: "follow up", runAt }],
    ["cancel", { id: "one" }],
    ["send_now", { id: "one" }],
    ["dismiss", { id: "one" }],
  ] as const) {
    expect(await call({ action, ...args })).toEqual({ text: "ok", isError: false });
    expect(schedule).toHaveBeenLastCalledWith(lead, action, args);
  }
  schedule.mockClear();

  enabled = false;
  expect(await call({ action: "list" })).toMatchObject({ isError: true, text: /disabled/ });
  enabled = true;
  writable = false;
  expect(await call({ action: "list" })).toMatchObject({ isError: true, text: /handoff/ });
  writable = true;
  lead.archivedAt = Date.now();
  expect(await call({ action: "list" })).toMatchObject({
    isError: true,
    text: /no longer accepts/,
  });
  lead.archivedAt = null;
  restart(lead);
  expect(await call({ action: "list" })).toMatchObject({
    isError: true,
    text: /no longer accepts/,
  });
  expect(schedule).not.toHaveBeenCalled();
});
