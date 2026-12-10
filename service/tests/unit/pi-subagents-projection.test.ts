import { emptyUsage } from "./fakes";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { Server } from "../../src/server/server";
import { LocalHost } from "../../src/session/host";
import type { PiSession } from "../../src/session/pi";
import { sessionState } from "../../src/project/session-view";
import { ClientStore } from "../../../webview/src/state/clientStore";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import {
  closeHistory,
  historyFile,
  historyIndexFile,
  loadWorkspaceMessages,
  readWorkspaceMetadata,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import { HistoryIndex } from "../../src/workspace/history-index";
import type { WorkspaceState } from "../../src/workspace/types";
import { historyMessage } from "./helpers/history";
import { testDirectory } from "./helpers/temp-directory";

const workspaceId = "ws-siblings",
  agentId = "agent-siblings",
  runId = "async-run",
  sessionId = "parent";

function seedWorkspace(base: string, keys: string[], archived = false) {
  const asyncTasks = keys.map((key) => ({ taskId: `pi:${runId}/${key}`, runId, asyncDir: base }));
  if (archived)
    asyncTasks.push({
      taskId: "pi:lost/gone",
      runId: "lost",
      asyncDir: path.join(base, "missing"),
    });
  const owner = historyMessage("owner", "Runner output", Date.now(), {
    agentId,
    events: asyncTasks.map(({ taskId }) => ({
      kind: "subagent_start",
      content: "",
      subagent: { taskId, description: taskId, status: "running", cancellable: true },
    })),
  });
  const state: WorkspaceState = {
    id: workspaceId,
    name: "subagents",
    project: "demo",
    hostId: "local",
    cwd: base,
    createdAt: owner.timestamp,
    archivedAt: archived ? Date.now() : null,
    ...(archived && { projectLink: { projectId: "old-project", role: "worker" } }),
    agents: [
      {
        id: agentId,
        name: "Pi",
        model: "test/model",
        avatar: "",
        color: "",
        isDefault: true,
        session: {
          sessionId,
          config: { cwd: base, backend: "pi" },
          usage: { ...emptyUsage },
          asyncTasks,
        },
      },
    ],
    messages: [owner],
  };
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  saveWorkspace(base, state);
  saveIndex(base, [workspaceId]);
  closeHistory(base);
  return { owner, asyncTasks };
}

it("reconciles missing and completed children in unopened archives and indexes retained output", async () => {
  const base = testDirectory("yaat-cold-archive-");
  const steps = [
    ...["alpha", "beta"].map((workflowKey) => ({
      childId: "",
      workflowKey,
      agent: workflowKey,
      status: "completed",
      savedOutputPath: workflowKey + ".md",
    })),
    { childId: "", workflowKey: "gamma", agent: "gamma", status: "stopped" },
  ];
  for (const step of steps) {
    if ("savedOutputPath" in step && step.savedOutputPath)
      fs.writeFileSync(path.join(base, step.savedOutputPath), step.agent + " final answer");
  }
  fs.writeFileSync(path.join(base, "status.json"), JSON.stringify({ sessionId, runId, steps }));
  const { owner, asyncTasks } = seedWorkspace(
    base,
    steps.map((step) => step.workflowKey),
    true,
  );
  const server = new Server(0, base, base);
  try {
    await server.listening;
    await vi.waitFor(() => {
      const saved = loadWorkspaceMessages(base, workspaceId).find((m) => m.id === owner.id);
      const cards = saved?.events
        ?.filter((e) => e.kind === "subagent_start")
        .map((e) => e.subagent);
      expect(cards?.map((c) => [c?.taskId, c?.status, c?.summary, c?.events?.length ?? 0])).toEqual(
        [
          ...steps.map((step, i) => [
            asyncTasks[i].taskId,
            step.status,
            step.status === "completed" ? step.agent + " final answer" : undefined,
            0,
          ]),
          ["pi:lost/gone", "stopped", undefined, 0],
        ],
      );
      expect(saved?.events?.at(-1)).toMatchObject({
        kind: "subagent_done",
        subagent: { taskId: "pi:lost/gone", status: "stopped" },
      });
      const ws = server["registry"].root(workspaceId)!;
      expect(ws.getInfo(false).agents[0].state).toBe("idle");
      expect(ws.deployBusy).toBe(false);
      expect([...readWorkspaceMetadata(base)][0].agents[0].session.asyncTasks).toEqual([]);
    });
  } finally {
    await server.close();
    closeHistory(base);
  }
  const index = new HistoryIndex(historyIndexFile(base), historyFile(base));
  try {
    expect(index.sync(5000)).toBe(true);
    for (const [i, step] of steps.entries()) {
      if (step.status !== "completed") continue;
      const terms = [step.agent + " final answer"];
      const { hits } = index.search({ terms, kinds: ["said"], depth: "subagents", limit: 10 });
      expect(hits.map((h) => h.subagentTaskId)).toEqual([asyncTasks[i].taskId]);
    }
  } finally {
    index.close();
  }
});

it("keeps the connected browser and a fresh page in sync when async status disappears", async () => {
  const base = testDirectory("yaat-live-async-recovery-");
  seedWorkspace(base, ["gone"]);
  const statusFile = path.join(base, "status.json");
  fs.writeFileSync(statusFile, '{"runId":');
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
  await using client = await startSeededServer(base);
  const open = (connection: Awaited<ReturnType<typeof connectClient>>) => {
    connection.send({ type: "open_workspace", workspaceId });
    return connection.next("workspace_messages");
  };
  expect((await open(client)).messages).toMatchObject([
    { events: [{ kind: "subagent_start", subagent: { status: "running" } }] },
  ]);
  const ws = client.server["registry"].root(workspaceId)!;
  const session = ws.agents.get(agentId)!.session as PiSession;
  expect(sessionState(ws)).toBe("waiting on background tasks");
  fs.unlinkSync(statusFile);
  await session["children"].recover(sessionId);
  expect(await client.next("agent_state")).toMatchObject({ agentId, state: "idle" });
  expect(sessionState(ws)).toBe("idle");

  const fresh = await open(await connectClient(client.port));
  const store = new ClientStore({ retainInactive: false });
  try {
    for (const frame of client.frames) store.applyFrame(frame);
    store.flushStreamEvents();
    const projected = store.getState().workspaces[0];
    expect(projected.messages).toEqual(fresh.messages);
    expect(projected.agents[0]).toMatchObject({ state: "idle", backgroundTasks: [] });
    expect(client.all("stream_event").map((frame) => frame.event)).toMatchObject([
      { kind: "subagent_done", subagent: { status: "stopped" } },
    ]);
  } finally {
    store.dispose();
  }
});
