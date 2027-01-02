import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ScheduledMessage } from "../../../shared/schedule";
import { ProjectManager } from "../../src/project/manager";
import { scheduleMessageTool } from "../../src/project/schedule-tool";
import { WorkspaceHub, type WorkspaceHubDeps } from "../../src/server/workspace-hub";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { HostRegistry } from "../../src/session/host";
import { ScheduleStore } from "../../src/workspace/schedule-store";
import { Workspace } from "../../src/workspace/workspace";
import { FakeHost } from "./fakes";
import { workspaceCallbacks } from "./helpers/workspace-fixture";

type AgentScheduledMessage = ScheduledMessage & { agentName?: string };

const FUTURE = () => Date.now() + 60_000;

function setupMultiAgentSchedule() {
  const dir = mkdtempSync(join(tmpdir(), "yaat-schedule-tool-"));
  const hostRegistry = new HostRegistry();
  hostRegistry.register(new FakeHost());
  const registry = new WorkspaceRegistry();
  let now = Date.now();
  const schedules = new ScheduleStore(dir, { now: () => now, onWake: () => {} });
  const workspace = new Workspace("ws-multi", "Multi", "repo", "local", dir, hostRegistry, {
    ...workspaceCallbacks,
    schedules,
  });
  registry.add(workspace);

  const hub = new WorkspaceHub({
    baseDir: dir,
    registry,
    dispatchAllowed: () => true,
    residency: { load: () => true, schedule: () => {} },
    config: () => ({ workspace: { agent_schedule: true }, user: {}, presets: [] }),
    hostRegistry,
    projects: () => projects,
    schedules,
  } as unknown as WorkspaceHubDeps);
  const projects = new ProjectManager(dir, hub.projectHost());

  onTestFinished(async () => {
    schedules.close();
    projects.close();
    await workspace.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });

  const addAgent = (name: string) =>
    workspace.addAgent(name, "gpt-6.2-sol", name[0], "#8AB4F8", { backend: "codex" });

  const callTool = async <T = AgentScheduledMessage>(
    callerAgentId: string | undefined,
    input: Record<string, unknown>,
  ): Promise<T> => {
    const tool = projects
      .toolsFor(workspace, callerAgentId)
      .tools.find((t) => t.name === "schedule_message");
    if (!tool) throw new Error("schedule_message tool missing");
    return JSON.parse(await tool.handler(input)) as T;
  };

  return {
    workspace,
    schedules,
    addAgent,
    callTool,
    setNow: (ms: number) => {
      now = ms;
    },
    getNow: () => now,
  };
}

describe("scheduleMessageTool schema and argument validation", () => {
  it("accepts create with or without agent and trims agent", async () => {
    const invoke = vi.fn(() => "ok");
    const tool = scheduleMessageTool(invoke);
    const runAt = FUTURE();

    await expect(tool.handler({ action: "create", text: "Ping", runAt })).resolves.toBe("ok");
    expect(invoke).toHaveBeenLastCalledWith("create", { text: "Ping", runAt });

    await expect(
      tool.handler({ action: "create", text: "Ping", runAt, agent: "  Beta  " }),
    ).resolves.toBe("ok");
    expect(invoke).toHaveBeenLastCalledWith("create", { text: "Ping", runAt, agent: "Beta" });
  });

  it("rejects blank agent and rejects agent on non-create actions", async () => {
    const invoke = vi.fn(() => "ok");
    const tool = scheduleMessageTool(invoke);
    const runAt = FUTURE();

    await expect(
      tool.handler({ action: "create", text: "Ping", runAt, agent: "" }),
    ).rejects.toThrow("Must not be blank");
    await expect(
      tool.handler({ action: "create", text: "Ping", runAt, agent: "   " }),
    ).rejects.toThrow("Must not be blank");

    await expect(tool.handler({ action: "list", agent: "Beta" })).rejects.toThrow(
      "list takes no other arguments",
    );
    for (const action of ["cancel", "send_now", "dismiss"] as const) {
      await expect(tool.handler({ action, id: "sched-1", agent: "Beta" })).rejects.toThrow(
        `${action} requires only id`,
      );
    }
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("schedule_message target-agent resolution and agentName projection", () => {
  it("pins omitted agent to the calling non-default agent instead of the default agent", async () => {
    const { workspace, schedules, addAgent, callTool, setNow, getNow } = setupMultiAgentSchedule();
    const alpha = addAgent("Alpha");
    const beta = addAgent("Beta");
    const runAt = getNow() + 10_000;

    const created = await callTool(beta.id, {
      action: "create",
      text: "Check my build",
      runAt,
    });
    expect(created).toMatchObject({
      workspaceId: workspace.id,
      agentId: beta.id,
      agentName: "Beta",
      text: "Check my build",
      createdBy: "agent",
    });

    const stored = schedules.list(workspace.id);
    expect(stored).toHaveLength(1);
    expect(stored[0].agentId).toBe(beta.id);
    expect("agentName" in stored[0]).toBe(false);

    setNow(runAt);
    expect(schedules.claim(workspace.id, alpha.id, alpha.id)).toBeUndefined();
    expect(schedules.claim(workspace.id, beta.id, alpha.id)?.id).toBe(created.id);
  });

  it("resolves explicit agent by unique name or exact ID, preferring exact ID over display name", async () => {
    const { addAgent, callTool, getNow } = setupMultiAgentSchedule();
    const alpha = addAgent("Alpha");
    const beta = addAgent("Beta");
    const tricky = addAgent(beta.id);
    const runAt = getNow() + 10_000;

    const byName = await callTool(alpha.id, {
      action: "create",
      text: "For Alpha",
      runAt,
      agent: "Alpha",
    });
    expect(byName).toMatchObject({ agentId: alpha.id, agentName: "Alpha" });

    const byId = await callTool(alpha.id, {
      action: "create",
      text: "Exact ID beats name",
      runAt: runAt + 1,
      agent: beta.id,
    });
    expect(byId).toMatchObject({ agentId: beta.id, agentName: "Beta" });
    expect(byId.agentId).not.toBe(tricky.id);

    const byTrickyId = await callTool(alpha.id, {
      action: "create",
      text: "For tricky by ID",
      runAt: runAt + 2,
      agent: tricky.id,
    });
    expect(byTrickyId).toMatchObject({ agentId: tricky.id, agentName: beta.id });
  });

  it("rejects unknown agent targets and ambiguous display names with matching IDs", async () => {
    const { workspace, schedules, addAgent, callTool, getNow } = setupMultiAgentSchedule();
    const alpha = addAgent("Alpha");
    const twinA = addAgent("Twin");
    const twinB = addAgent("Twin");
    const runAt = getNow() + 10_000;

    await expect(
      callTool(alpha.id, { action: "create", text: "Hello", runAt, agent: "Ghost" }),
    ).rejects.toThrow("Schedule target agent not found: Ghost");

    await expect(
      callTool(alpha.id, { action: "create", text: "Hello", runAt, agent: "Twin" }),
    ).rejects.toThrow(
      `Multiple agents named "Twin" in this session; specify an agent ID instead (${twinA.id}, ${twinB.id})`,
    );

    expect(schedules.list(workspace.id)).toEqual([]);

    const disambiguated = await callTool(alpha.id, {
      action: "create",
      text: "For second twin",
      runAt,
      agent: twinB.id,
    });
    expect(disambiguated).toMatchObject({ agentId: twinB.id, agentName: "Twin" });
  });

  it("enriches list responses with agentName without mutating stored records", async () => {
    const { workspace, schedules, addAgent, callTool, getNow } = setupMultiAgentSchedule();
    const alpha = addAgent("Alpha");
    const beta = addAgent("Beta");
    const runAt = getNow() + 10_000;

    const unset = schedules.create({
      workspaceId: workspace.id,
      text: "Default route",
      trigger: { kind: "once", runAt },
      createdBy: "user",
    });
    const pinned = schedules.create({
      workspaceId: workspace.id,
      agentId: beta.id,
      text: "Pinned to Beta",
      trigger: { kind: "once", runAt: runAt + 1 },
      createdBy: "user",
    });
    const orphaned = schedules.create({
      workspaceId: workspace.id,
      agentId: "agent-removed",
      text: "Removed target",
      trigger: { kind: "once", runAt: runAt + 2 },
      createdBy: "user",
    });

    const listed = await callTool<AgentScheduledMessage[]>(alpha.id, { action: "list" });
    expect(listed.map(({ id, agentId, agentName }) => ({ id, agentId, agentName }))).toEqual([
      { id: unset.id, agentId: undefined, agentName: "Alpha" },
      { id: pinned.id, agentId: beta.id, agentName: "Beta" },
      { id: orphaned.id, agentId: "agent-removed", agentName: undefined },
    ]);

    for (const stored of schedules.list(workspace.id)) {
      expect("agentName" in stored).toBe(false);
    }

    const cancelled = await callTool(alpha.id, { action: "cancel", id: pinned.id });
    expect(cancelled.status).toBe("cancelled");
  });
});
