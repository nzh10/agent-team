import { emptyUsage } from "./fakes";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { Server } from "../../src/server/server";
import {
  closeHistory,
  historyFile,
  historyIndexFile,
  loadWorkspaceMessages,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import { HistoryIndex } from "../../src/workspace/history-index";
import type { WorkspaceState } from "../../src/workspace/types";
import { historyMessage } from "./helpers/history";
import { testDirectory } from "./helpers/temp-directory";

it("loads archived history on cold completion and indexes retained output under the correct sibling", async () => {
  const base = testDirectory("yaat-cold-archive-");
  const workspaceId = "ws-siblings",
    agentId = "agent-siblings",
    runId = "async-run",
    sessionId = "parent";
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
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
  const asyncTasks = steps.map(({ workflowKey }) => ({
    taskId: `pi:${runId}/${workflowKey}`,
    runId,
    asyncDir: base,
  }));
  const owner = historyMessage("owner", "Runner output", Date.now(), {
    agentId,
    events: asyncTasks.map(({ taskId }) => ({
      kind: "subagent_start",
      content: "",
      subagent: { taskId, description: taskId, status: "running" },
    })),
  });
  const state: WorkspaceState = {
    id: workspaceId,
    name: "archive",
    project: "demo",
    hostId: "local",
    cwd: base,
    createdAt: owner.timestamp,
    archivedAt: Date.now(),
    projectLink: { projectId: "old-project", role: "worker" },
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
  saveWorkspace(base, state);
  saveIndex(base, [workspaceId]);
  closeHistory(base);
  const server = new Server(0, base, base);
  try {
    await server.listening;
    await vi.waitFor(() => {
      const saved = loadWorkspaceMessages(base, workspaceId).find((m) => m.id === owner.id);
      const cards = saved?.events
        ?.filter((e) => e.kind === "subagent_start")
        .map((e) => e.subagent);
      expect(cards?.map((c) => [c?.taskId, c?.status, c?.summary, c?.events?.length ?? 0])).toEqual(
        steps.map((step, i) => [
          asyncTasks[i].taskId,
          step.status,
          step.status === "completed" ? step.agent + " final answer" : undefined,
          0,
        ]),
      );
      const ws = server["registry"].root(workspaceId);
      expect(ws?.agents.get(agentId)?.session.runState).toBe("idle");
      expect(ws?.agents.get(agentId)?.session.getState().asyncTasks).toEqual([]);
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
