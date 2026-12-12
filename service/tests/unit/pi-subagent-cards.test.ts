import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { PiSubagents } from "../../src/session/pi-subagents";
import { childCompletion } from "../../src/session/panel-dispatch";
import type { StreamEvent } from "../../src/session/types";
import { testDirectory } from "./helpers/temp-directory";
import { assistant as acpMessages } from "../snap/agy-slices.json";

const dir = () => testDirectory("pi-card-test-");
const writeStatus = (dir: string, value: object) =>
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(value));
const progress = {
  kind: "step",
  id: "step:0",
  state: "running",
  agent: "tester",
  model: "offline",
  thinking: "high",
  progressText: "Checking",
  activity: { currentTool: "read" },
};
const statusReply = (children: object[], kind = "parallel") => ({
  asyncSnapshot: { runs: [{ id: "run", kind, children }] },
});
const snapshot = statusReply([progress, { ...progress, id: "step:1" }]);
const redacted = "[prompt redacted]";
const jsonl = (...entries: object[]) =>
  entries.map((entry) => JSON.stringify(entry) + "\n").join("");
const assistant = (...content: object[]) => ({
  type: "message",
  message: { role: "assistant", content },
});
const answer = (text: string) => assistant({ type: "text", text });
const header = { type: "session", id: "child-session", version: 3 };
function ownedTranscript(...entries: object[]) {
  const root = fs.realpathSync(dir());
  const owner = path.join(root, "parent.jsonl");
  const folder = path.join(root, "parent");
  fs.mkdirSync(folder);
  const sessionFile = path.join(folder, "session.jsonl");
  fs.writeFileSync(sessionFile, jsonl({ ...header, parentSession: owner }, ...entries));
  return { root, owner, sessionFile };
}

const trace = (events: StreamEvent[]) =>
  events.filter((event) => event.subagent?.events).at(-1)?.subagent?.events;
function harness(
  targets?: ConstructorParameters<typeof PiSubagents>[2],
  owner: string | null = null,
) {
  const events: StreamEvent[] = [];
  const request = vi.fn((method: string, params?: object): Promise<unknown> =>
    Promise.resolve(method === "status" && params ? { text: "retained tail" } : snapshot),
  );
  const cards = new PiSubagents(
    (e) => events.push(e),
    request,
    targets,
    () => owner,
  );
  return { cards, events, request };
}
describe("Pi child cards", () => {
  it("anchors new detached siblings after empty startup and requires proof before retiring them", async () => {
    const { cards, events, request } = harness([], "owner");
    request.mockResolvedValueOnce({ asyncSnapshot: { runs: [] } });
    await cards.recover(null, true);
    expect(request).toHaveBeenCalledExactlyOnceWith("status");

    cards.start("launch", { async: true, tasks: [{ agent: "tester" }, { agent: "tester" }] });
    cards.tool("launch", { runId: "run", asyncDir: dir() }, true);
    await cards.refresh();

    expect(events.filter((e) => e.kind === "subagent_start")).toMatchObject([
      { toolUseId: "launch", subagent: { taskId: "pi:run/step%3A0", cancellable: true } },
      { toolUseId: "launch", subagent: { taskId: "pi:run/step%3A1", cancellable: true } },
    ]);
    await cards.recover("owner");
    for (const reply of [
      { text: "no snapshot" },
      { asyncSnapshot: { runs: [], omitted: { runs: 1 } } },
    ]) {
      request.mockResolvedValueOnce(reply);
      await cards.refresh();
      expect(cards.targets).toHaveLength(2);
    }
    request.mockResolvedValueOnce({ asyncSnapshot: { runs: [] } });
    await cards.refresh();
    expect(cards.targets).toEqual([]);
    expect(events.filter((e) => e.kind === "subagent_done")).toHaveLength(2);
  });

  it("joins out-of-order completions to the seeded sibling and ignores management calls", () => {
    const { cards, events } = harness();
    cards.start("status", { action: "status", agent: "scout", task: "Not a launch" });
    cards.tool("status", { mode: "management", results: [{ task: redacted }] }, true);
    expect(events).toEqual([]);
    cards.start("call", {
      chain: [
        { agent: "scout", task: "Task one" },
        { parallel: [{ agent: "scout", task: "Task two", label: "Second lane" }] },
      ],
    });
    const results = ["step-2-1", "step-1"].map((workflowKey) => ({
      workflowKey,
      task: redacted,
      exitCode: 0,
    }));
    cards.tool("call", { runId: "run", results }, true);
    expect(
      events
        .filter((e) => e.kind === "subagent_done")
        .map((e) => [e.subagent?.description, e.subagent?.prompt]),
    ).toEqual([
      ["Second lane", "Task two"],
      ["scout", "Task one"],
    ]);
  });

  it("follows a late-created native file once, including split UTF-8 and matched tool results", () => {
    const root = fs.realpathSync(dir());
    const parent = path.join(root, "parent.jsonl");
    const folder = path.join(root, "parent", "run", "run-0");
    fs.mkdirSync(folder, { recursive: true });
    const sessionFile = path.join(folder, "session.jsonl");
    const { cards, events } = harness([], parent);
    const update = (data: object = {}) =>
      cards.tool(
        "tool",
        { progress: [{ index: 0, agent: "tester", sessionFile, ...data }] },
        false,
      );
    const current = { currentTool: "grep", currentToolArgs: "preview", currentToolStartedAt: 10 };
    const recentTools = [{ tool: "grep", args: "preview", endMs: 20 }];
    update(current);
    update({ ...current, recentTools });
    update({ recentTools });
    expect(trace(events)).toMatchObject([
      { kind: "tool_use", toolName: "grep", content: "**grep** preview" },
    ]);
    const tool = assistant(
      { type: "thinking", thinking: "Inspect café" },
      { type: "text", text: "Before grep" },
      { type: "toolCall", id: "grep-1", name: "grep", arguments: { pattern: "café", path: "src" } },
    );
    fs.writeFileSync(parent, jsonl({ ...header, id: "parent" }));
    const usage = { input: 11, output: 1, cacheRead: 30, cacheWrite: 1, totalTokens: 43 };
    const bytes = Buffer.from(
      jsonl({ ...header, parentSession: parent }, { ...tool, message: { ...tool.message, usage } }),
    );
    const cut = bytes.indexOf(Buffer.from("é")) + 1;
    fs.writeFileSync(sessionFile, bytes.subarray(0, cut));
    update(); // Linked history is not proof of a fresh context.
    expect(trace(events)?.[0].toolName).toBe("grep");
    update({ context: "fresh" });
    expect(trace(events)).toEqual([]);
    fs.appendFileSync(sessionFile, bytes.subarray(cut));
    update();
    expect(events.at(-1)?.subagent?.usage?.totalTokens).toBe(12);
    const before = events.length;
    update();
    expect(events).toHaveLength(before);
    expect(trace(events)).toMatchObject([
      { kind: "thinking", content: "Inspect café" },
      { kind: "text", content: "Before grep" },
      {
        kind: "tool_use",
        toolName: "grep",
        toolUseId: "grep-1",
        content: "**Grep** `café` in `src`",
      },
    ]);
    fs.appendFileSync(
      sessionFile,
      jsonl(
        {
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "grep-1",
            toolName: "grep",
            content: [{ type: "text", text: "match" }, { type: "image" }],
            isError: true,
          },
        },
        {
          type: "message",
          message: { ...answer("Final answer").message, usage: { input: 2, output: 2 } },
        },
      ),
    );
    update({ tokens: 12, toolCount: 1 }); // The status writer is one message behind JSONL.
    expect(events.at(-1)?.subagent?.usage).toMatchObject({ totalTokens: 16, toolUses: 1 });
    const fresh = harness([], parent);
    fresh.cards.tool(
      "tool",
      { progress: [{ index: 0, agent: "tester", context: "fresh", sessionFile, toolCount: 1 }] },
      false,
    );
    expect(trace(fresh.events)).toEqual(trace(events));
    expect(fresh.events.at(-1)?.subagent?.usage).toEqual(events.at(-1)?.subagent?.usage);
    expect(trace(events)).toHaveLength(3);
    expect(trace(events)?.[2]).toMatchObject({
      toolResult: "match\n[image]",
      toolResultIsError: true,
    });
    cards.tool(
      "tool",
      {
        results: [
          {
            index: 0,
            exitCode: 0,
            finalOutput: "Final answer",
            usage: { input: 13, output: 3, cacheRead: 3, cacheWrite: 1 },
            progressSummary: { toolCount: 1, durationMs: 25 },
          },
        ],
      },
      true,
    );
    expect(events.at(-1)?.subagent).toMatchObject({
      summary: "Final answer",
      status: "completed",
      usage: { totalTokens: 16, toolUses: 1, durationMs: 25 },
    });
    expect(trace(events)?.map((event) => event.content)).not.toContain("Final answer");
  });

  it("does not read symlink, hard-link or foreign session history", () => {
    const root = fs.realpathSync(dir()),
      child = path.join(root, "parent");
    fs.mkdirSync(child);
    const outside = path.join(root, "other.jsonl");
    fs.writeFileSync(outside, jsonl(header, answer("Private text")));
    const hard = path.join(child, "hard.jsonl"),
      linkedDir = path.join(child, "linked"),
      foreign = path.join(child, "foreign.jsonl");
    fs.linkSync(outside, hard);
    fs.symlinkSync(root, linkedDir, process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(foreign, jsonl({ ...header, parentSession: outside }, answer("Private text")));
    for (const sessionFile of [outside, hard, path.join(linkedDir, "other.jsonl"), foreign]) {
      const { cards, events } = harness([], path.join(root, "parent.jsonl"));
      const result = {
        index: 0,
        sessionFile,
        context: "fresh",
        exitCode: 0,
        toolCalls: [{ text: "$ echo preview", expandedText: "$ echo preview" }],
      };
      cards.tool("tool", { results: [result] }, true);
      expect(JSON.stringify(events)).not.toContain("Private text");
      expect(trace(events)).toMatchObject([{ kind: "tool_use", toolName: "bash" }]);
    }
  });

  it("waits for resolved workflow context and measured foreground counters", () => {
    const { owner, sessionFile } = ownedTranscript(
      assistant({ type: "thinking", thinking: "Fresh thought" }),
    );
    const { cards, events } = harness([], owner);
    cards.start("tool", { tasks: [{ agent: "tester", task: "inspect" }] });
    const child = {
      childId: "task-1",
      sessionFile,
      activity: { tokens: 0, toolCount: 1, turnCount: 1 },
    };
    const update = (context: string) =>
      cards.tool("tool", { context, workflowChildren: { children: [child] } }, false);
    update("mixed");
    expect(trace(events)).toBeUndefined();
    expect(events.at(-1)?.subagent?.usage).toEqual({ toolUses: 1, durationMs: 0 });
    update("fresh");
    expect(trace(events)).toMatchObject([{ kind: "thinking", content: "Fresh thought" }]);
    const activity = { ...child.activity, inputTokens: 0, outputTokens: 0 };
    cards.tool(
      "tool",
      { context: "fresh", workflowChildren: { children: [{ ...child, activity }] } },
      false,
    );
    expect(events.at(-1)?.subagent?.usage?.totalTokens).toBe(0);
  });

  it("omits running ACP placeholders and projects the same live count on recovery", async () => {
    const { owner, sessionFile, root } = ownedTranscript({
      type: "message",
      message: acpMessages[0],
    });
    const asyncDir = path.join(root, "run");
    fs.mkdirSync(asyncDir);
    const targets = [{ asyncDir, runId: "run", taskId: "pi:run/step%3A0" }];
    const live = harness(targets, owner);
    for (const total of [0, 3304, 6854]) {
      writeStatus(asyncDir, {
        mode: "single",
        runId: "run",
        sessionId: owner,
        steps: [
          {
            status: "running",
            context: "fresh",
            sessionFile,
            toolCount: 1,
            tokens: { total },
          },
        ],
      });
      const fresh = harness(targets, owner);
      for (const client of [live, fresh]) {
        client.request.mockResolvedValue(statusReply([progress], "single"));
        if (client === live) await client.cards.refresh();
        else await client.cards.recover(owner);
        const usage = client.events.at(-1)?.subagent?.usage;
        expect(usage?.toolUses).toBe(1);
        expect(usage?.totalTokens).toBe(total || undefined);
      }
    }
  });

  it("reports only measured foreground usage and retains its high-water mark", () => {
    const { cards, events } = harness();
    const update = (progress: object) => {
      cards.tool("tool", { progress: [{ index: 0, toolCount: 1, ...progress }] }, false);
      return events.at(-1)?.subagent?.usage;
    };
    expect(update({ tokens: 0, turnCount: 1 })).toEqual({ toolUses: 1, durationMs: 0 });
    expect(update({ tokens: 0, inputTokens: 0, outputTokens: 0 })?.totalTokens).toBe(0);
    expect(update({ usage: { input: 8, output: 4 } })?.totalTokens).toBe(12);
    expect(update({ tokens: 4 })?.totalTokens).toBe(12);
    cards.tool(
      "failed",
      {
        results: [
          {
            index: 0,
            usage: { input: 0, output: 0, turns: 0 },
            progressSummary: { tokens: 0, toolCount: 1 },
            exitCode: 1,
          },
        ],
      },
      true,
    );
    expect(events.at(-1)?.subagent?.usage).toEqual({ toolUses: 1, durationMs: 0 });
  });

  it("keeps a fork preview-only when later observations omit the launch context", () => {
    const { owner, sessionFile } = ownedTranscript(answer("Copied history"));
    const { cards, events } = harness([], owner);
    cards.start("tool", { context: "fork", agent: "tester" });
    cards.tool(
      "tool",
      { progress: [{ sessionFile, recentTools: [{ tool: "read", args: "preview", endMs: 1 }] }] },
      false,
    );
    cards.tool("tool", { results: [{ exitCode: 0, sessionFile }] }, true);
    expect(trace(events)).toMatchObject([{ kind: "tool_use", content: "**read** preview" }]);
    expect(JSON.stringify(events)).not.toContain("Copied history");
  });

  it("joins only an owned workflow child's live telemetry, including during cold recovery", async () => {
    const { root, owner, sessionFile } = ownedTranscript(
      assistant({ type: "thinking", thinking: "Native history" }),
    );
    const asyncDir = path.join(root, "run"),
      childDir = path.join(root, "worker");
    for (const d of [asyncDir, childDir]) fs.mkdirSync(d);
    const step = {
      workflowKey: "step:0",
      label: "Parent label",
      sessionFile,
      runId: "worker",
      status: "running",
    };
    writeStatus(asyncDir, { mode: "workflow", runId: "run", sessionId: owner, steps: [step] });
    const child = {
      mode: "single",
      runId: "worker",
      sessionId: owner,
      parentWorkflowRunId: "run",
      steps: [
        {
          context: "fork",
          sessionFile: "not the workflow session",
          label: "Not the workflow label",
          workflowKey: "wrong-key",
          tokens: 19,
          toolCount: 3,
          recentTools: [{ tool: "grep", args: "preview", endMs: 1 }],
          progressText: "Checking child",
          thinking: "medium",
          model: "child-model",
          durationMs: 29,
        },
      ],
    };
    const target = { asyncDir, runId: "run", taskId: "pi:run/step%3A0" };
    const { cards, events, request } = harness([target], owner);
    request.mockResolvedValue(
      statusReply([{ ...progress, activity: { currentTool: "read", toolCount: 2 } }], "workflow"),
    );
    for (const wrong of [
      { sessionId: "other" },
      { parentWorkflowRunId: "other" },
      { mode: "parallel" },
    ]) {
      writeStatus(childDir, { ...child, ...wrong });
      await cards.refresh();
      expect(events.at(-1)?.subagent?.usage?.totalTokens).toBeUndefined();
      expect(events.at(-1)?.subagent?.usage?.toolUses).toBe(2);
      expect(trace(events)).toBeUndefined();
    }
    writeStatus(childDir, child);
    await cards.refresh();
    const info = events.at(-1)?.subagent;
    expect(info).toMatchObject({
      taskId: target.taskId,
      description: "Parent label",
      model: "child-model",
      effort: "medium",
      summary: "Checking child",
      usage: { totalTokens: 19, toolUses: 3, durationMs: 29 },
    });
    expect(trace(events)).toMatchObject([{ kind: "tool_use", content: "**grep** preview" }]);
    const restored = harness([target], owner);
    await restored.cards.recover(owner);
    expect(trace(restored.events)).toEqual(trace(events));
    expect(restored.events.at(-1)?.subagent?.usage).toEqual(info?.usage);
    const freshStep = { ...child.steps[0], context: "fresh", tokens: 0 };
    writeStatus(childDir, { ...child, steps: [freshStep] });
    const fresh = harness([target], owner);
    await fresh.cards.recover(owner);
    expect(trace(fresh.events)).toMatchObject([{ kind: "thinking", content: "Native history" }]);
    expect(fresh.events.at(-1)?.subagent?.usage?.totalTokens).toBe(0);

    writeStatus(asyncDir, {
      mode: "workflow",
      runId: "run",
      sessionId: owner,
      state: "complete",
      steps: [{ ...step, status: "detached" }],
    });
    const statusFile = path.join(childDir, "status.json");
    const partial = '{"runId":';
    for (const status of [
      partial,
      { ...child, sessionId: "other" },
      { ...child, steps: [] },
      null,
    ]) {
      if (status === null) fs.unlinkSync(statusFile);
      else
        fs.writeFileSync(statusFile, typeof status === "string" ? status : JSON.stringify(status));
      const detached = harness([target], owner);
      await detached.cards.recover(owner);
      expect(detached.cards.targets).toEqual(status === partial ? [target] : []);
      expect(detached.events.map((e) => [e.kind, e.subagent?.status])).toEqual(
        status === partial ? [] : [["subagent_done", "stopped"]],
      );
    }
  });

  it("stops only the verified single runner for a cold workflow child", async () => {
    const root = dir(),
      asyncDir = path.join(root, "workflow"),
      child = path.join(root, "worker"),
      bundle = path.join(root, "bundle");
    for (const d of [asyncDir, child, bundle]) fs.mkdirSync(d);
    fs.writeFileSync(
      path.join(bundle, "control-channel.js"),
      `exports.requestAsyncStop=(dir,payload)=>require('node:fs').writeFileSync(require('node:path').join(dir,'stop'),JSON.stringify(payload));`,
    );
    const disk = {
      runId: "workflow",
      sessionId: "owner",
      mode: "workflow",
      state: "running",
      steps: [{ workflowKey: "selected", runId: "worker", status: "running" }],
    };
    const target = { asyncDir, runId: "workflow", taskId: "pi:workflow/selected" };
    writeStatus(asyncDir, disk);
    const own = {
      runId: "worker",
      mode: "single",
      parentWorkflowRunId: "workflow",
      state: "running",
    };
    writeStatus(child, { ...own, sessionId: "other" });
    const { cards } = harness([target]);
    const stop = () => cards.stop(target.taskId, "owner", root, false);
    await expect(stop()).rejects.toThrow();
    writeStatus(child, { ...own, sessionId: "owner" });
    await stop();
    expect(fs.existsSync(path.join(asyncDir, "stop"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(child, "stop"), "utf8"))).toEqual({
      source: "panel-host-fallback",
    });
  });
  it("recovers owned output and refuses linked output before falling back to a transcript", async () => {
    const asyncDir = dir();
    const target = { runId: "run", asyncDir, taskId: "pi:run/step%3A0" };
    const status = {
      runId: "run",
      sessionId: "owner",
      state: "complete",
      steps: [{ status: "completed", savedOutputPath: "final.md" }],
    };
    fs.writeFileSync(path.join(asyncDir, "final.md"), "cold output");
    for (const override of [{ sessionId: "other" }, { runId: "other" }, { steps: [] }]) {
      writeStatus(asyncDir, { ...status, ...override });
      const { cards, events } = harness([target]);
      await cards.recover("owner");
      expect(cards.targets).toEqual([]);
      expect(cards["runs"].size).toBe(0);
      expect(events.map((e) => [e.kind, e.subagent?.status, e.subagent?.summary])).toEqual([
        ["subagent_done", "stopped", undefined],
      ]);
    }
    writeStatus(asyncDir, status);
    const { cards, events } = harness([target]);
    await cards.recover("owner");
    expect(events.at(-1)).toMatchObject({
      kind: "subagent_done",
      subagent: { summary: "cold output" },
    });
    expect(events.filter((e) => e.kind === "subagent_start")).toHaveLength(0);
    const next = harness([target]);
    const outside = path.join(dir(), "outside.md");
    fs.writeFileSync(outside, "unrelated output");
    fs.linkSync(outside, path.join(asyncDir, "linked.md"));
    status.steps[0] = { status: "running", savedOutputPath: "linked.md" };
    writeStatus(asyncDir, status);
    next.request.mockResolvedValueOnce(statusReply([progress]));
    await next.cards.recover("owner", true);
    expect(next.cards.targets).toEqual([target]);
    await next.cards.recover("owner");
    expect(next.cards.targets).toEqual([]);
    expect(next.events.at(-1)?.subagent).toMatchObject({
      status: "completed",
      summary: "Checking",
    });
    next.request.mockResolvedValueOnce({ asyncSnapshot: { runs: [] } });
    await next.cards.recover("owner", true);
    expect(next.request).toHaveBeenCalledWith("status", {
      id: "run",
      index: 0,
      view: "transcript",
      lines: 500,
    });
    expect(next.events.at(-1)?.subagent?.summary).toBe("Transcript tail:\nretained tail");
  });

  it("defers terminal child projection on disconnect AbortError while finalizing on non-disconnect RPC errors", async () => {
    const { cards, request, events } = harness();
    cards.tool("tool", { runId: "run", asyncDir: dir() }, true);
    await cards.refresh();
    const aborted = Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
      cause: new Error("Panel connection closed"),
    });
    const complete = (id: string, readTail: () => Promise<unknown>) => {
      const reply = statusReply([{ ...progress, id, state: "complete" }]);
      request.mockImplementation((method, params) =>
        method === "status" && params ? readTail() : Promise.resolve(reply),
      );
    };
    complete("step:0", () => Promise.reject(aborted));
    await cards.refresh();
    expect(events.filter((e) => e.kind === "subagent_done")).toEqual([]);
    expect(cards.tasks).toHaveLength(2);
    complete("step:0", () => Promise.resolve({ text: "reconciled tail" }));
    await cards.refresh();
    expect(events.filter((e) => e.kind === "subagent_done")).toMatchObject([
      { subagent: { status: "completed", summary: "Transcript tail:\nreconciled tail" } },
    ]);

    complete("step:1", () => Promise.reject(new Error("Subagents status failed")));
    await cards.refresh();
    expect(events.filter((e) => e.kind === "subagent_done")).toHaveLength(2);
    expect(cards.tasks).toEqual([]);
  });

  it("tracks and stops children beyond the 8-child snapshot cap and serializes recovery with completion", async () => {
    const asyncDir = dir();
    const steps = Array.from({ length: 9 }, (_, i) => ({
      workflowKey: `task-${i + 1}`,
      agent: "worker",
      status: "running",
    }));
    writeStatus(asyncDir, { runId: "run", sessionId: "owner", state: "running", steps });
    const { cards, events, request } = harness([], "owner");
    request.mockImplementation((method: string, params?: object) =>
      Promise.resolve(
        method === "status" && !params
          ? statusReply(
              steps.slice(0, 8).map((s) => ({ ...progress, id: s.workflowKey, state: "running" })),
            )
          : {},
      ),
    );
    cards.start("launch-1", {
      async: true,
      tasks: steps.map((s) => ({ agent: s.agent, task: s.workflowKey })),
    });
    cards.tool("launch-1", { runId: "run", asyncDir }, true);
    await cards.refresh();
    expect(cards.tasks).toHaveLength(9);
    expect(cards.targets.map((t) => t.taskId)).toContain("pi:run/task-9");
    await cards.stop("pi:run/task-9", "owner");
    expect(request).toHaveBeenCalledWith("stop", { id: "run", childId: "task-9" });

    // Parent completion with a status-less success:false sibling and a detached child only closes terminal children.
    const partial = childCompletion({
      runId: "run",
      results: [
        { index: 0, workflowKey: "task-1", success: false },
        { index: 1, workflowKey: "task-2", status: "completed", detached: true },
        { index: 8, workflowKey: "task-9", status: "completed", finalOutput: "ninth done" },
      ],
    });
    expect(partial).toBeTruthy();
    cards.onAsyncComplete(partial!);
    // Later empty completion must not clobber the formal output before projection.
    cards.onAsyncComplete({
      runId: "run",
      results: [{ index: 8, workflowKey: "task-9", status: "completed" }],
    });
    await Promise.all([cards.recover("owner"), cards.refresh()]);
    expect(events.filter((e) => e.kind === "subagent_done")).toMatchObject([
      { subagent: { taskId: "pi:run/task-9", status: "completed", summary: "ninth done" } },
    ]);
    expect(cards.targets).toHaveLength(8);
  });

  it("preserves a formal hint arriving during a sibling tail, keeps live detached recovery, and ignores in-run symlinks", async () => {
    // 1. Formal output arriving for step:1 while step:0 awaits tail() must not be discarded.
    let resolveTail!: (v: unknown) => void;
    const { cards, events, request } = harness();
    request.mockImplementation((method: string, params?: object) => {
      if (method === "status" && params) return new Promise((r) => (resolveTail = r));
      return Promise.resolve(
        statusReply([
          { ...progress, id: "step:0", state: "complete" },
          { ...progress, id: "step:1", state: "running" },
        ]),
      );
    });
    cards.tool("launch", { runId: "run", asyncDir: dir() }, true);
    cards.onAsyncComplete({
      runId: "run",
      results: [{ index: 1, workflowKey: "step:1", status: "completed" }],
    });
    const pending = cards.refresh();
    await vi.waitFor(() => expect(resolveTail).toBeTypeOf("function"));
    cards.onAsyncComplete({
      runId: "run",
      results: [{ index: 1, workflowKey: "step:1", status: "completed", finalOutput: "formal B" }],
    });
    resolveTail({ text: "tail A" });
    await pending;
    expect(
      events
        .filter((e) => e.kind === "subagent_done")
        .map((e) => [e.subagent?.taskId, e.subagent?.summary]),
    ).toEqual([
      ["pi:run/step%3A0", "Transcript tail:\ntail A"],
      ["pi:run/step%3A1", "formal B"],
    ]);

    // 2. Cold recovery checks the detached child's own PID, not a dead parent workflow PID,
    //    and consumes ignored hints for pre-restart siblings without duplicating cards.
    const root = dir(),
      wfDir = path.join(root, "wf"),
      childDir = path.join(root, "child-run");
    fs.mkdirSync(wfDir);
    fs.mkdirSync(childDir);
    writeStatus(wfDir, {
      mode: "workflow",
      runId: "wf",
      sessionId: "owner",
      pid: 2147483647,
      state: "running",
      steps: [
        { workflowKey: "done-before", status: "completed" },
        { workflowKey: "detached-1", runId: "child-run", status: "detached" },
      ],
    });
    writeStatus(childDir, {
      mode: "single",
      runId: "child-run",
      parentWorkflowRunId: "wf",
      sessionId: "owner",
      pid: process.pid,
      state: "running",
      steps: [{ status: "running", progressText: "still alive" }],
    });
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === 2147483647) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      return true;
    });
    try {
      const target = { runId: "wf", asyncDir: wfDir, taskId: "pi:wf/detached-1" };
      const rec = harness([target], "owner");
      rec.cards.onAsyncComplete({
        runId: "wf",
        results: [
          { index: 0, workflowKey: "done-before", status: "completed", finalOutput: "old" },
        ],
      });
      await rec.cards.recover("owner");
      expect(rec.events.filter((e) => e.kind === "subagent_start")).toEqual([]);
      expect(rec.cards.targets).toEqual([target]);
      expect(rec.events.at(-1)?.subagent).toMatchObject({
        taskId: target.taskId,
        status: "running",
        summary: "still alive",
      });
      // Ignored pre-restart sibling hint must be consumed so later refreshes do not retain it.
      expect((rec.cards as unknown as { hints: Map<string, unknown> }).hints.size).toBe(0);
      // Live Stop for a detached workflow step must target the verified child runner, not the parent step.
      await rec.cards.stop(target.taskId, "owner", undefined, true);
      expect(rec.request).toHaveBeenCalledWith("stop", { id: "child-run" });
    } finally {
      killSpy.mockRestore();
    }

    // 3. Explicit foregroundOnly calls do not block unanchored background runs,
    //    and live refresh rejects in-run symlinks in savedOutputPath.
    const symDir = dir();
    const realSub = path.join(symDir, "real");
    fs.mkdirSync(realSub);
    fs.writeFileSync(path.join(realSub, "secret.md"), "in-run secret");
    fs.symlinkSync(
      realSub,
      path.join(symDir, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    writeStatus(symDir, {
      runId: "run",
      sessionId: "owner",
      state: "running",
      steps: [{ workflowKey: "step:0", status: "running", savedOutputPath: "alias/secret.md" }],
    });
    const live = harness([], "owner");
    let snapState = "running";
    live.request.mockImplementation((method: string, params?: object) =>
      Promise.resolve(
        method === "status" && params
          ? { text: "safe tail" }
          : statusReply([{ ...progress, id: "step:0", state: snapState }]),
      ),
    );
    live.cards.start("fg-only", { foregroundOnly: true, agent: "scout" });
    live.cards.onAsyncStarted({ runId: "run", asyncDir: symDir });
    await live.cards.refresh();
    expect(live.cards.targets.map((t) => t.taskId)).toEqual(["pi:run/step%3A0"]);
    snapState = "complete";
    writeStatus(symDir, {
      runId: "run",
      sessionId: "owner",
      state: "complete",
      steps: [{ workflowKey: "step:0", status: "completed", savedOutputPath: "alias/secret.md" }],
    });
    await live.cards.refresh();
    expect(live.events.at(-1)?.subagent?.summary).toBe("Transcript tail:\nsafe tail");
    expect(JSON.stringify(live.events)).not.toContain("in-run secret");

    // 4. Dynamic workflow reactivating from disk alone (even after complete with empty snapshot)
    //    must still project new steps and Stop targets, and transient RPC failure must not drop
    //    later artifact output.
    const dynDir = dir();
    fs.writeFileSync(path.join(dynDir, "step1.md"), "step 1 done");
    writeStatus(dynDir, {
      runId: "dyn",
      sessionId: "owner",
      state: "complete",
      steps: [{ workflowKey: "step-1", status: "completed", savedOutputPath: "step1.md" }],
    });
    const dyn = harness([], "owner");
    dyn.request.mockResolvedValue({ asyncSnapshot: { runs: [] } });
    dyn.cards.tool("dyn-launch", { runId: "dyn", asyncDir: dynDir }, true);
    await dyn.cards.recover("owner");
    await dyn.cards.refresh();
    writeStatus(dynDir, {
      runId: "dyn",
      sessionId: "owner",
      state: "running",
      steps: [
        { workflowKey: "step-1", status: "completed", savedOutputPath: "step1.md" },
        { workflowKey: "step-2", status: "running", progressText: "second stage" },
      ],
    });
    await dyn.cards.refresh();
    expect(dyn.cards.targets.map((t) => t.taskId)).toEqual(["pi:dyn/step-2"]);
    expect(dyn.events.at(-1)?.subagent).toMatchObject({
      taskId: "pi:dyn/step-2",
      status: "running",
      summary: "second stage",
    });

    // Transient snapshot + tail RPC failure before artifact is written must backfill once healthy.
    writeStatus(dynDir, {
      runId: "dyn",
      sessionId: "owner",
      state: "complete",
      steps: [
        { workflowKey: "step-1", status: "completed", savedOutputPath: "step1.md" },
        { workflowKey: "step-2", status: "completed", savedOutputPath: "step2.md" },
      ],
    });
    dyn.request.mockRejectedValueOnce(new Error("transient snapshot failure"));
    dyn.request.mockRejectedValueOnce(new Error("transient tail failure"));
    await dyn.cards.refresh();
    fs.writeFileSync(path.join(dynDir, "step2.md"), "step 2 artifact");
    dyn.request.mockResolvedValue({ asyncSnapshot: { runs: [] } });
    await dyn.cards.refresh();
    expect(dyn.events.at(-1)?.subagent).toMatchObject({
      taskId: "pi:dyn/step-2",
      status: "completed",
      summary: "step 2 artifact",
    });

    // 5. Refresh queued across microtasks right as refreshLoop() drains must not be dropped.
    const drainEvents: StreamEvent[] = [];
    let queued: Promise<void> | undefined;
    let fired = false;
    const drain = new PiSubagents(
      (e) => {
        drainEvents.push(e);
        if (!fired && e.kind === "subagent_progress") {
          fired = true;
          queueMicrotask(() =>
            queueMicrotask(() => {
              drain.onAsyncComplete({
                runId: "run",
                results: [
                  { index: 0, workflowKey: "step:0", status: "completed", finalOutput: "drained" },
                ],
              });
              queued = drain.refresh();
            }),
          );
        }
      },
      () => Promise.resolve(statusReply([progress])),
    );
    drain.tool("launch", { runId: "run", asyncDir: dir() }, true);
    await drain.refresh();
    await vi.waitFor(() => expect(queued).toBeDefined());
    await queued;
    expect(drainEvents.at(-1)?.subagent).toMatchObject({
      taskId: "pi:run/step%3A0",
      status: "completed",
      summary: "drained",
    });
  });

  it("maps foreground execution.status and retires a previously shown card on detached handoff", () => {
    const { cards, events } = harness();
    cards.start("fg", {
      async: false,
      tasks: [{ agent: "a" }, { agent: "b" }, { agent: "c" }, { agent: "d" }],
    });
    cards.tool(
      "fg",
      { runId: "fg-run", progress: [{ index: 0, workflowKey: "task-1", agent: "a" }] },
      false,
    );
    cards.tool(
      "fg",
      {
        runId: "fg-run",
        results: [
          { index: 0, workflowKey: "task-1", exitCode: 0, execution: { status: "detached" } },
          { index: 1, workflowKey: "task-2", exitCode: 1, execution: { status: "paused" } },
          {
            index: 2,
            workflowKey: "task-3",
            exitCode: 0,
            execution: { status: "failed", timedOut: true, error: "timed out" },
          },
          { index: 3, workflowKey: "task-4", exitCode: 0, execution: { status: "detached" } },
        ],
      },
      true,
    );
    expect(cards.tasks).toEqual([]);
    expect(
      events
        .filter((e) => e.kind === "subagent_done")
        .map((e) => [e.subagent?.taskId, e.subagent?.status, e.subagent?.summary]),
    ).toEqual([
      ["pi:fg-run/task-1", "stopped", undefined],
      ["pi:fg-run/task-2", "paused", undefined],
      ["pi:fg-run/task-3", "failed", "timed out"],
    ]);
  });

  it("strips thinking suffix from model when normalizing SubAgentInfo model and effort", () => {
    const { cards, events } = harness();
    cards.tool(
      "call",
      {
        progress: [
          {
            index: 0,
            agent: "tester",
            model: "antigravity-acp/gemini-4-hydrogen:high",
            thinking: "high",
          },
          { index: 1, agent: "tester", model: "antigravity-acp/gemini-4-hydrogen:xhigh" },
          { index: 2, agent: "tester", model: "openrouter/model:free", thinking: "medium" },
        ],
      },
      false,
    );

    const starts = events.filter((e) => e.kind === "subagent_start").map((e) => e.subagent);
    expect(starts).toMatchObject([
      { model: "antigravity-acp/gemini-4-hydrogen", effort: "high" },
      { model: "antigravity-acp/gemini-4-hydrogen", effort: "xhigh" },
      { model: "openrouter/model:free", effort: "medium" },
    ]);
  });
});
