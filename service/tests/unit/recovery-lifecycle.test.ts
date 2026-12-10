import { afterEach, expect, it, vi } from "vitest";
import { START_SPACING_MS } from "../../src/project/manager";
import { Server } from "../../src/server/server";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import type { Workspace } from "../../src/workspace/workspace";
import { failNetwork, setupProjects, useRecoveryClock } from "./projectHarness";

// The real registry over the harness workspaces: partial registry fakes
// drift from WorkspaceRegistry (as the old `workspaces` mock did).
function registryOf(workspaces: ReadonlyMap<string, Workspace>): WorkspaceRegistry {
  const registry = new WorkspaceRegistry();
  for (const workspace of workspaces.values()) registry.add(workspace);
  return registry;
}

async function waitingLead() {
  useRecoveryClock();
  const h = setupProjects();
  const { lead, project } = h.create("recovery lifecycle");
  const session = h.session(lead);
  await lead.sendMessage("start work");
  failNetwork(session);
  const outage = lead.leadOutage!;
  expect(outage.phase).toBe("waiting");
  return { ...h, project, lead, outage, session };
}

afterEach(() => vi.useRealTimers());

it("defers a due recovery behind the deploy seal without shortening the window", async () => {
  const { host, outage, session } = await waitingLead();
  const { deadline, next } = outage;
  host.dispatchAllowed = () => false;
  await vi.advanceTimersByTimeAsync(next - Date.now() + 1);
  expect(outage).toMatchObject({ phase: "waiting", attempts: 0, deadline });
  expect(session.sent).toEqual(["start work"]);
  host.dispatchAllowed = () => true;
  await vi.advanceTimersByTimeAsync(START_SPACING_MS + 1000);
  expect(outage).toMatchObject({ phase: "sending", attempts: 1, deadline });
});

it("still reaches the original cutoff when dispatch never reopens", async () => {
  const { host, outage, session } = await waitingLead();
  host.dispatchAllowed = () => false;
  vi.advanceTimersByTime(outage.deadline - Date.now());
  expect(outage).toMatchObject({ phase: "held", attempts: 0 });
  expect(session.sent).toEqual(["start work"]);
});

it("server close cancels recovery before waiting for deploy retirement", async () => {
  const { base, host, lead, manager, outage, saved, session, workspaces } = await waitingLead();
  const count = saved.length;
  let finishRetirement!: () => void;
  const retiring = new Promise<void>((resolve) => (finishRetirement = resolve));
  const socket = { close: (done: () => void) => done() };
  const server = {
    baseDir: base,
    closing: false,
    deploy: { close: () => retiring },
    git: { pending: undefined },
    catalog: { close: () => {} },
    residency: { close: () => {} },
    hostRegistry: { getAll: () => [] },
    httpServer: socket,
    projects: manager,
    quota: { stop: () => {} },
    restored: true,
    retries: { close: () => {} },
    schedules: { close: vi.fn() },
    telemetry: { close: () => {} },
    wsHub: { stopHeartbeat: () => {}, terminateAll: () => {} },
    registry: registryOf(workspaces),
    wss: socket,
  };
  host.dispatchAllowed = () => !server.closing;
  const closing = (Server.prototype as unknown as { closeOnce(): Promise<void> }).closeOnce.call(
    server,
  );
  try {
    expect(server.schedules.close).toHaveBeenCalledOnce();
    manager.recovery.restore(lead);
    await vi.advanceTimersByTimeAsync(outage.deadline - Date.now());
    expect(outage).toMatchObject({ phase: "waiting", attempts: 0 });
    expect(saved).toHaveLength(count);
    expect(session.sent).toEqual(["start work"]);
  } finally {
    finishRetirement();
    await closing;
  }
});

it("deleting the project cancels recovery and never saves the removed lead", async () => {
  const { lead, manager, outage, project, saved, session, workspaces } = await waitingLead();
  manager.delete(project.id);
  expect(workspaces.has(lead.id)).toBe(false);
  const count = saved.length;
  await vi.advanceTimersByTimeAsync(outage.deadline - Date.now());
  expect(outage).toMatchObject({ phase: "waiting", attempts: 0 });
  expect(saved).toHaveLength(count);
  expect(session.sent).toEqual(["start work"]);
});

it("sealing the project holds recovery before sealing its workspace, not at the next wake", async () => {
  const { lead, manager, outage, project, saved, session } = await waitingLead();
  const seal = lead.seal.bind(lead);
  lead.seal = async () => {
    expect(outage).toMatchObject({ phase: "held", attempts: 0 });
    expect(lead.isNetworkWaiting(outage.agentId)).toBe(false);
    await seal();
  };
  await manager.sealProject(project.id);
  const count = saved.length;
  await vi.advanceTimersByTimeAsync(outage.deadline - Date.now());
  expect(saved).toHaveLength(count);
  expect(session.sent).toEqual(["start work"]);
});

it("does not arm an overdue restored wake until the server finishes inbox restoration", async () => {
  const { host, lead, manager, outage, restart, workspaces } = await waitingLead();
  manager.recovery.cancel(lead);
  vi.setSystemTime(outage.next + 1);
  const restored = restart(lead);
  const dispatch = vi.spyOn(restored, "startRecovery");
  let finishInbox!: () => void;
  const inbox = new Promise<void>((resolve) => (finishInbox = resolve));
  const drain = vi.spyOn(manager, "drainInbox").mockReturnValueOnce(inbox);
  const restore = vi.spyOn(manager.recovery, "restore");
  const server = {
    closing: false,
    recoveryReady: false,
    projects: manager,
    registry: registryOf(workspaces),
    isProjectSealed: () => false,
  };
  host.recoveryReady = () => server.recoveryReady;
  const startup = (
    Server.prototype as unknown as { resumeRestoredWork(): Promise<void> }
  ).resumeRestoredWork.call(server);

  expect(drain).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(restore).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  finishInbox();
  await startup;
  expect(restore).toHaveBeenCalledWith(restored);
  await vi.advanceTimersByTimeAsync(restored.leadOutage!.next - Date.now() + 1);
  expect(dispatch).toHaveBeenCalledOnce();
});
