import { allowsOtherOption, validQuestionAnswers } from "../../../shared/questions";
import { deferred } from "./helpers/async";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "node:child_process";
import { READ_ONLY_ADVISOR_INSTRUCTIONS } from "../../../shared/aside";
import { initializePrivateStorage, yaatLayout } from "../../src/storage/layout";
import { SETTLE_MS, START_SPACING_MS } from "../../src/project/manager";
import { historyKey } from "../../src/session/acp/capabilities";
import { CodexSession } from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import { MCP_TEXT_LIMIT } from "../../src/session/types";
import { Workspace } from "../../src/workspace/workspace";
import { historyOf, saveIndex, saveWorkspace, loadAll } from "../../src/workspace/state";
import type { FakeSession } from "./fakes";
import { checkoutGitEnv } from "./helpers/checkout-git";
import { SEEDED_CODEX_MODELS, startSeededProject } from "./helpers/seeded-server";
import { setupProjects as setup, tick, useRecoveryClock, withTask } from "./projectHarness";
import { setupTaskWorkerProject, setupWorkerProject, startWorker } from "./helpers/project-worker";

import { endSessionTurn, messageWorker, setupLeadProject } from "./helpers/project-scenarios";

function emitFinishTask(session: FakeSession, toolUseId: string) {
  session.emit("event", {
    kind: "tool_use",
    toolName: "mcp__panel__finish_task",
    toolUseId,
    content: "**finish_task**",
  });
}

const workerTask = { title: "w", task: "t" };

const firstTask = { title: "w", task: "first task" };

const moduleTask = { title: "modules", task: "t" };

const recoveryTest = (name: string, run: () => Promise<void>) =>
  it(name, async () => {
    useRecoveryClock();
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  });

function workerCommands(
  call: ReturnType<typeof setup>["call"],
  lead: Workspace,
  worker: Workspace,
) {
  return {
    message: messageWorker(call, lead, worker),
    stop: () => call(lead, "stop_session", { session_id: worker.id }),
    finish: (summary: string, context?: string) =>
      call(worker, "finish_task", { summary, ...(context !== undefined && { progress: context }) }),
  };
}

describe("project role toolsets", () => {
  function createAside(
    h: Awaited<ReturnType<typeof startSeededProject>>,
    parentWorkspaceId: string,
  ) {
    const aside = new Workspace(
      "aside",
      "Aside",
      "repo",
      "local",
      h.root,
      h.server["hostRegistry"],
    );
    aside.aside = {
      parentWorkspaceId,
      anchorMessageId: "m",
      anchor: { messageId: "m", author: "You", content: "Question" },
      advisors: {},
    };
    return aside;
  }

  it("reopens exact reply and tool originals after reload, respecting fork and clear boundaries", async () => {
    const h = await startSeededProject("history");
    const { lead } = h;
    const author = lead.resolveAgent()!.info.id;
    const html = (n: number) => `<html>${n}${"版".repeat(800)}</html>`;
    const result = "tool output".repeat(100);
    const base = {
      kind: "agent" as const,
      agentId: author,
      status: "done" as const,
      timestamp: 100,
    };
    const clear = {
      ...base,
      kind: "system" as const,
      systemKind: "context_cleared" as const,
      content: "context cleared",
    };
    const output = {
      kind: "tool_use" as const,
      toolUseId: "a",
      content: "read",
      toolResult: result,
    };
    lead.messages.push(
      { ...base, id: "before", content: html(0) },
      { ...clear, id: "first-clear" },
      { ...base, id: "v1", content: html(1), events: [output] },
      { ...base, id: "m", content: html(2) },
      { ...base, id: "later", content: html(3) },
    );
    const keys = [
      historyKey(html(0)),
      historyKey(html(1)),
      historyKey(html(2)),
      historyKey(html(3)),
      historyKey(result, "a"),
      historyKey(result.slice(1), "a"),
      historyKey(result, "b"),
    ];
    const root = h.manager.toolsFor(lead);
    const { references } = await root.continuity!(author, keys, false);
    expect(Object.keys(references).sort()).toEqual([keys[1], keys[2], keys[3], keys[4]].sort());
    lead.messages.push({ ...base, id: "duplicate", content: html(3) });
    expect((await root.continuity!(author, [keys[3]], false)).references).toEqual({});
    lead.messages.push({ ...clear, id: "second-clear" });
    historyOf(h.base).save(lead.id, lead.messages, "all");
    lead.unloadMessages();
    const aside = createAside(h, lead.id);
    const agent = aside.addAgent("Reader", "gpt-5.4", "r", "#333", {
      backend: "pi",
      readOnly: true,
    });
    const tools = h.manager.toolsFor(aside);
    const resolve = () => tools.continuity!(agent.id, keys, true);
    expect(await resolve()).toEqual({ references: {}, activeWork: "" });
    aside.aside!.advisors[agent.id] = {
      agentId: agent.id,
      contextMode: "fork",
      forkedFrom: { workspaceId: lead.id, agentId: author, messageId: "m" },
    };
    const fork = await resolve();
    expect(fork.activeWork).toBe("");
    expect(Object.keys(fork.references).sort()).toEqual([keys[1], keys[2], keys[4]].sort());
    const read = (entry: string) =>
      tools.tools.find((t) => t.name === "read_entry")!.handler({ entry });
    expect(await read(fork.references[keys[1]])).toContain(html(1));
    expect(await read(fork.references[keys[4]])).toContain(result);
    const v1 = lead.findMessage("v1")!;
    v1.content = "changed";
    delete v1.detail;
    historyOf(h.base).save(lead.id, lead.messages, "all");
    await expect(read(fork.references[keys[1]])).rejects.toThrow("no longer available");
    aside.messages.push({ ...clear, id: "child-clear", agentId: agent.id });
    expect((await resolve()).references).toEqual({});
    const otherRoot = path.join(h.base, "repo-other");
    fs.mkdirSync(otherRoot, { recursive: true });
    const other = h.registry.root(h.manager.create("other", otherRoot).leadWorkspaceId!)!;
    await expect(read(references[keys[2]].replace(lead.id, other.id))).rejects.toThrow(
      "outside project",
    );
    lead.projectLink!.isolated = true;
    expect(() => read(references[keys[2]])).toThrow("no longer available");
  });

  it("shares private instructions across a project checkout and linked worktree by role", async () => {
    let worktree = "";
    const repoInstructions = "Repository instructions\n";
    const h = await startSeededProject("project", {
      beforeStart: ({ base, root }) => {
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: root, env: checkoutGitEnv(base), stdio: "pipe" });
        fs.writeFileSync(path.join(root, "AGENTS.md"), repoInstructions);
        git("init", "-q");
        git("add", "AGENTS.md");
        git("-c", "user.name=YAAT", "-c", "user.email=test@example.test", "commit", "-qm", "init");
        worktree = path.join(base, "linked");
        git("worktree", "add", "--detach", worktree);
      },
    });
    const { project, lead } = h;
    const otherRoot = path.join(h.base, "repo-other");
    fs.mkdirSync(otherRoot, { recursive: true });
    const other = h.registry.root(h.manager.create("other", otherRoot).leadWorkspaceId!)!;
    const file = path.join(yaatLayout(h.base).projectDir(project.id), "AGENTS.md");
    fs.writeFileSync(file, "Private project instructions");
    const workerLink = { projectId: project.id, role: "worker" as const };
    const projectHost = h.server["workspaceHub"].projectHost();
    const worker = projectHost.createWorkspace("worker", worktree, workerLink);
    const own = h.manager.createSession("own", worktree);
    expect(own.projectLink).toEqual({ ...workerLink, unreported: true });
    const contract = h.manager
      .toolsFor(lead)
      .instructions.split("</project_local_instructions>")[1];
    expect(contract).toContain("Evidence and scope boundaries:");
    for (const workspace of [lead, worker, own]) {
      const { instructions } = h.manager.toolsFor(workspace);
      expect(instructions).toContain(
        `<project_local_instructions>\nProject-local instructions from ${file}`,
      );
      expect(
        instructions.endsWith(
          `Private project instructions\n</project_local_instructions>${contract}`,
        ),
      ).toBe(true);
    }
    const isolated = projectHost.createWorkspace("isolated", worktree, {
      ...workerLink,
      isolated: true,
    });
    const isolatedOwn = projectHost.createWorkspace("isolated own", worktree, {
      ...workerLink,
      isolated: true,
      unreported: true,
    });
    const standalone = new Workspace(
      "standalone",
      "standalone",
      "repo",
      "local",
      h.root,
      h.server["hostRegistry"],
    );
    for (const workspace of [other, isolated, isolatedOwn, standalone]) {
      const { instructions } = h.manager.toolsFor(workspace);
      expect(instructions).not.toContain("<project_local_instructions>");
      expect(instructions.endsWith(contract)).toBe(true);
    }
    for (const parent of [lead, worker, isolated, standalone]) {
      const aside = createAside(h, parent.id);
      const { instructions, tools } = h.manager.toolsFor(aside);
      expect(instructions.split(READ_ONLY_ADVISOR_INSTRUCTIONS)).toHaveLength(2);
      expect(instructions).not.toContain("<project_local_instructions>");
      expect(instructions.endsWith(contract)).toBe(true);
      expect(instructions).not.toContain("Private project instructions");
      expect(tools.length > 0).toBe(parent === lead || parent === worker);
      for (const tool of tools) {
        expect(tool.access).toBe("read");
        expect(tool.description.length, tool.name).toBeLessThan(MCP_TEXT_LIMIT);
      }
    }
    for (const checkout of [h.root, worktree])
      expect(fs.readFileSync(path.join(checkout, "AGENTS.md"), "utf8")).toBe(repoInstructions);
  });

  it.each([
    ["reporting", {}, "deferred"],
    ["unreported", { unreported: true }, "core"],
    ["isolated reporting", { isolated: true }, undefined],
  ] as const)(
    "uses granted history access for sibling guidance in a %s worker",
    async (_, flags, tier) => {
      const h = await startSeededProject("project");
      const worker = h.server["workspaceHub"].projectHost().createWorkspace("worker", h.root, {
        projectId: h.project.id,
        role: "worker",
        ...flags,
      });
      const first = worker.addAgent("First", "gpt-6-astra", "F", "blue", { backend: "codex" });
      expect(h.manager.toolsFor(worker, first.id).instructions).not.toContain("Also here:");
      const second = worker.addAgent("Second", "gpt-6-astra", "S", "blue", { backend: "codex" });
      const { instructions, tools } = h.manager.toolsFor(worker, second.id);
      expect(instructions).toContain("You are Second.");
      expect(instructions).toContain(`Also here: First (${first.model}, primary)`);
      const lookup = tools.find((tool) => tool.name === "read_session");
      if (tier) {
        expect(lookup?.tier).toBe(tier);
        expect(instructions).toContain(`read_session panel tool with session_id="${worker.id}"`);
      } else {
        expect(lookup).toBeUndefined();
        expect(instructions).not.toContain("read_session");
        expect(instructions).toContain("ask the user to quote it");
      }
    },
  );

  it("keeps tool-free Aside instructions on Codex thread resume", async () => {
    const h = await startSeededProject("project", {
      configToml: '[user]\nlanguage = "Icelandic"\n',
    });
    const aside = createAside(h, "standalone");
    const set = h.manager.toolsFor(aside);
    const session = new CodexSession({ backend: "codex", cwd: h.root, readOnly: true });
    session.setPanelTools(set);
    expect(set.tools).toHaveLength(0);
    expect(session["threadParams"](true).developerInstructions).toBe(set.instructions);
  });

  it("enforces the raw UTF-8 byte limit and reports unreadable instructions safely", async () => {
    const h = await startSeededProject("project");
    const { lead, project } = h;
    const primary = lead.resolveAgent()!;
    const standby = lead.addAgent("Standby", "gpt-6-astra", "S", "blue", { backend: "codex" });
    const set = h.manager.toolsFor(lead, standby.id);
    expect(set.instructions).toContain("You are Standby.");
    expect(set.instructions).toContain(
      `Also here: ${primary.info.name} (${primary.info.model}, primary — receives worker reports and project messages)`,
    );
    expect(set.instructions).toContain(`read_session panel tool with session_id="${lead.id}"`);
    expect(set.continuity).toBeTypeOf("function");
    const file = path.join(yaatLayout(h.base).projectDir(project.id), "AGENTS.md");
    // Keep the same per-agent toolset while the private file changes on disk.
    const baseline = set.instructions;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const text of ["", " \t\n\u3000"]) {
        fs.writeFileSync(file, text);
        expect(set.instructions).toBe(baseline);
      }
      const multilingual = "规".repeat(1700) + "\n";
      expect(Buffer.byteLength(multilingual)).toBeGreaterThan(4096);
      fs.writeFileSync(file, multilingual);
      expect(set.instructions).toContain(multilingual);
      expect(warning).not.toHaveBeenCalled();

      const exact = "规".repeat(10922) + "\n\n";
      expect(Buffer.byteLength(exact)).toBe(32768);
      fs.writeFileSync(file, exact);
      expect(set.instructions).toContain(exact);
      expect(warning).not.toHaveBeenCalled();
      fs.writeFileSync(file, exact + "x");
      const oversized = set.instructions;
      expect(oversized).toContain(
        `Skipped ${file}: it exceeds the 32768-byte limit. Shorten the file and reopen the session.`,
      );
      expect(oversized).not.toContain("规");
      expect(warning).toHaveBeenCalledOnce();

      fs.writeFileSync(file, Buffer.from([0xff]));
      expect(set.instructions).toContain(
        `Skipped ${file}: expected a readable, regular UTF-8 file.`,
      );
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      expect(set.instructions).toContain(
        `Skipped ${file}: expected a readable, regular UTF-8 file.`,
      );
      expect(warning).toHaveBeenCalledTimes(3);
      fs.rmdirSync(file);

      const external = path.join(h.root, "AGENTS.md");
      fs.writeFileSync(external, "External content", { mode: 0o644 });
      const lower = path.join(path.dirname(file), "agents.md");
      fs.linkSync(external, fs.existsSync(path.join(h.base, "PROJECTS")) ? lower : file);
      expect(() => initializePrivateStorage(yaatLayout(h.base))).not.toThrow();
      const rejected = set.instructions;
      expect(rejected).toContain(`Skipped ${file}: expected a readable, regular UTF-8 file.`);
      expect(rejected).not.toContain("External content");
      fs.unlinkSync(file);

      if (process.platform !== "win32") {
        fs.symlinkSync(path.join(h.root, "missing.md"), file);
        expect(set.instructions).toContain(
          `Skipped ${file}: expected a readable, regular UTF-8 file.`,
        );
        fs.unlinkSync(file);
        if (process.getuid?.() !== 0) {
          fs.writeFileSync(file, "Unreadable content", { mode: 0o000 });
          expect(set.instructions).toContain(
            `Skipped ${file}: expected a readable, regular UTF-8 file.`,
          );
        }
      }
    } finally {
      warning.mockRestore();
    }
  });

  it("publishes one question tool per role and fits MCP description limits", async () => {
    const h = await startSeededProject("project", {
      configToml: '[user]\nlanguage = "Icelandic"\n',
    });
    const { lead } = h;
    await h.leadTool("start_session", { cwd: "wt", ...workerTask });
    await h.leadTool("start_session", { cwd: "wt", ...workerTask, isolated: true });
    const [worker, isolated] = h.workers();
    const leadTools = h.manager.toolsFor(lead);
    const workerTools = h.manager.toolsFor(worker);
    const isolatedTools = h.manager.toolsFor(isolated);
    h.manager.setReporting(worker.id, false);
    const ownTools = h.manager.toolsFor(worker);
    const standalone = h.manager.toolsFor(
      new Workspace("solo", "Solo", "repo", "local", h.root, h.server["hostRegistry"]),
    );
    for (const set of [standalone, leadTools, workerTools, isolatedTools, ownTools]) {
      expect(set.tools.filter((t) => t.name === "ask_questions")).toHaveLength(1);
      for (const t of set.tools) expect(t.description.length, t.name).toBeLessThan(MCP_TEXT_LIMIT);
    }
  });

  it("allows Other answers by default and rejects them only when isOther is false on optioned questions", () => {
    const options = [{ label: "Alpha" }, { label: "Beta" }];
    const defaultQ = { id: "def", question: "Pick one", options };
    const explicitTrueQ = { id: "yes", question: "Pick one", options, isOther: true };
    const explicitFalseQ = { id: "no", question: "Pick one", options, isOther: false };
    const freeTextFalseQ = { id: "free", question: "Explain", options: [], isOther: false };

    expect(allowsOtherOption(defaultQ)).toBe(true);
    expect(allowsOtherOption(explicitTrueQ)).toBe(true);
    expect(allowsOtherOption(explicitFalseQ)).toBe(false);
    expect(allowsOtherOption(freeTextFalseQ)).toBe(true);

    expect(validQuestionAnswers([defaultQ], [{ id: "def", selected: [], other: "Custom" }])).toBe(
      true,
    );
    expect(
      validQuestionAnswers([explicitTrueQ], [{ id: "yes", selected: [], other: "Custom" }]),
    ).toBe(true);
    expect(
      validQuestionAnswers([explicitFalseQ], [{ id: "no", selected: [], other: "Custom" }]),
    ).toBe(false);
    expect(validQuestionAnswers([explicitFalseQ], [{ id: "no", selected: ["Alpha"] }])).toBe(true);
    expect(
      validQuestionAnswers([freeTextFalseQ], [{ id: "free", selected: [], other: "Typed" }]),
    ).toBe(true);
  });

  it("lets a reporting worker read its project but not dispatch or delete board state", async () => {
    const h = await startSeededProject("clice", { workers: [{ id: "ws-w1", name: "w" }] });
    await h.leadTool("write_objective", {
      objective_id: "core/modules",
      title: "Modules",
      goal: "C++20",
    });
    const [worker] = h.workers();
    expect(await h.call(worker, "project_status")).toContain("core/modules");
    const tools = h.manager.toolsFor(worker).tools.map((t) => t.name);
    expect(tools).toContain("read_session");
    for (const forbidden of [
      "start_session",
      "manage_session",
      "stop_session",
      "delete_objective",
    ]) {
      expect(tools).not.toContain(forbidden);
    }
  });
});

describe("ProjectManager", () => {
  it("rejects unknown and ambiguous preset names and unavailable preset models before creation", async () => {
    const h = await startSeededProject("bad presets", {
      configToml: `
[[agent_presets]]
name = "Scout"
avatar = "S"
color = "red"
[[agent_presets]]
name = "Scout"
avatar = "X"
color = "red"
[[agent_presets]]
name = "Offline"
avatar = "S"
color = "red"
model = "mock/offline"
`,
    });
    const beforeRoots = [...h.registry.roots()].length;
    const args = { title: "worker", cwd: "wt", task: "work" };
    await expect(h.leadTool("start_session", { ...args, preset: "scout" })).rejects.toThrow(
      'Unknown preset "scout"; one of: "Offline"',
    );
    await expect(h.leadTool("start_session", { ...args, preset: "Scout" })).rejects.toThrow(
      'Ambiguous preset "Scout"',
    );
    await expect(h.leadTool("start_session", { ...args, preset: "Offline" })).rejects.toMatchObject(
      {
        issue: { code: "invalid_explicit_model", source: "agent_presets.model", value: null },
      },
    );
    expect([...h.registry.roots()]).toHaveLength(beforeRoots);
    const tool = h.manager.toolsFor(h.lead).tools.find((t) => t.name === "start_session")!;
    const status = await h.leadTool("project_status");
    expect(tool.description).not.toContain("Presets:");
    expect(status).toContain('Presets: "Offline" (mock/offline).');
    expect(status).not.toContain('"Scout"');
  });

  it("shares the configured default for Lead and workers, but honors worker preset and request overrides", async () => {
    const fallback = "gpt-6.2-sol[1m]";
    const configured = "gpt-6.2-astra[1m]";
    const h = await startSeededProject("seed", {
      models: [fallback, configured].map((id) => ({ id, label: id, backend: "codex" as const })),
      configToml: `
[projects]
model = "${configured}"
effort = "high"
lead_name = "Coordinator"
[[agent_presets]]
name = "General"
avatar = "G"
color = "blue"
[[agent_presets]]
name = "Scout"
avatar = "S"
color = "red"
model = "${fallback}"
effort = "low"
`,
    });
    const selRoot = path.join(h.base, "repo-sel");
    fs.mkdirSync(path.join(selRoot, "wt"), { recursive: true });
    const created = h.manager.create("model selection", selRoot);
    const lead = h.registry.root(created.leadWorkspaceId!)!;
    expect(lead.resolveAgent()?.info.name).toBe("Coordinator");
    expect(lead.resolveAgent()?.session.getState().config).toMatchObject({
      model: configured,
      effort: "high",
    });
    for (const [overrides, name, model, effort] of [
      [{}, "General", configured, "high"],
      [{ preset: "Scout" }, "Scout", fallback, "low"],
      [{ preset: "Scout", model: configured, effort: "medium" }, "Scout", configured, "medium"],
      [{ preset: "General", model: configured }, "General", configured, undefined],
    ] as const) {
      const before = h.workers().length;
      await h.call(lead, "start_session", {
        title: "worker",
        cwd: "wt",
        task: "check",
        ...overrides,
      });
      const worker = h.workers()[before];
      expect(worker.resolveAgent()?.info.name).toBe(name);
      expect(worker.resolveAgent()?.session.getState().config).toMatchObject({ model, effort });
    }
  });

  it("rolls back the new Lead and project on agent failure, but only the new workspace for a worker", async () => {
    const h = await startSeededProject("existing", {
      configToml: `
[projects]
model = "gpt-6-astra"
[[agent_presets]]
name = "General"
avatar = "G"
color = "blue"
`,
    });
    await h.leadTool("write_objective", {
      objective_id: "core/modules",
      title: "Modules",
      goal: "C++20",
    });
    await h.leadTool("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["implement"],
    });
    const fail = () => {
      throw new Error("agent creation failed");
    };
    const createSession = vi
      .spyOn(LocalHost.prototype, "createSession")
      .mockImplementationOnce(fail);
    try {
      expect(() => h.manager.create("new project", null)).toThrow("agent creation failed");
      expect(fs.readdirSync(path.join(h.base, "projects"))).toEqual([h.project.id]);
      expect([...h.registry.roots()].map((w) => w.id)).toEqual([h.lead.id]);

      // Workspace rollback refreshes the offline model catalog; re-seed the offline model option.
      if (!h.server["catalog"].models.length)
        h.server["catalog"].models.push(...SEEDED_CODEX_MODELS);
      createSession.mockImplementationOnce(fail);
      await expect(
        h.leadTool("start_session", {
          title: "new worker",
          cwd: "wt",
          task: "implement",
          objective_id: "core/modules",
          task_id: "t1",
        }),
      ).rejects.toThrow("agent creation failed");
      expect([...h.registry.roots()].map((w) => w.id)).toEqual([h.lead.id]);
      expect(h.manager.list().map(({ id }) => id)).toEqual([h.project.id]);
      expect(h.objectives()[0]).toMatchObject({
        sessions: [],
        tasks: [{ id: "t1", state: "todo" }],
      });
    } finally {
      createSession.mockRestore();
    }
  });

  it("starts a worker in a worktree folder and hands it the task", async () => {
    const h = await startSeededProject("clice");
    await h.leadTool("write_objective", {
      objective_id: "core/modules",
      title: "Modules",
      goal: "C++20",
    });
    await h.leadTool("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["implement"],
    });

    const reply = await h.leadTool("start_session", {
      title: "modules",
      cwd: "wt",
      task: "implement it",
      objective_id: "core/modules",
      task_id: "t1",
    });
    const [worker] = h.workers();
    expect(reply).toContain(`Started session ${worker.id}`);
    expect(worker.cwd).toBe(path.join(h.root, "wt"));
    expect(worker.projectLink).toEqual({ projectId: h.project.id, role: "worker" });
    const prompt = worker.messages.find((m) => m.kind === "user");
    expect(prompt).toMatchObject({
      content: "implement it",
      from: { role: "lead" },
    });
    expect(prompt?.queuedEnvelope?.text).toBe(
      "[From the project lead]\n\nimplement it\n\n[Work Context · full]\nAssignment core/modules t1 implement\nGoal: C++20",
    );
    expect(h.objectives()[0]).toMatchObject({
      sessions: [worker.id],
      tasks: [{ id: "t1", state: "doing", session: worker.id }],
    });
  });

  it("refuses bad input before creating anything", async () => {
    const h = await startSeededProject("clice");
    await expect(
      h.leadTool("start_session", { title: "x", cwd: "nope", task: "t" }),
    ).rejects.toThrow("worktree add");
    await expect(
      h.leadTool("start_session", { title: "x", cwd: "wt", task: "t", model: "gpt-5" }),
    ).rejects.toMatchObject({
      issue: { code: "invalid_explicit_model", source: "request.model", value: null },
    });
    await expect(
      h.leadTool("start_session", { title: "x", cwd: "wt", task: "t", objective_id: "core/x" }),
    ).rejects.toThrow("No objective core/x");
    await h.leadTool("write_objective", {
      objective_id: "core/modules",
      title: "Modules",
      goal: "C++20",
    });
    await h.leadTool("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["implement"],
    });
    await expect(
      h.leadTool("start_session", {
        title: "x",
        cwd: "wt",
        task: "t",
        objective_id: "core/modules",
        task_id: "t9",
      }),
    ).rejects.toThrow("No task t9 in core/modules");
    expect([...h.registry.roots()]).toHaveLength(1);
  });

  it("recalls only delivered user corrections alongside live work, including read-only project sessions", async () => {
    const h = await startSeededProject("clice");
    const { lead, call, manager } = h;
    await h.leadTool("write_objective", {
      objective_id: "core/modules",
      title: "Modules",
      goal: "C++20",
    });
    await h.leadTool("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["implement"],
    });
    await h.leadTool("start_session", {
      title: "scanner",
      cwd: "wt",
      task: "Implement the lexer.",
      objective_id: "core/modules",
      task_id: "t1",
    });
    const [worker] = h.workers();
    worker.messages.find((m) => m.assignment)!.status = "done";
    const delivered = {
      kind: "user" as const,
      agentId: null,
      status: "done" as const,
      timestamp: 101,
    };
    for (const w of [worker, lead]) {
      w.messages.push(
        { ...delivered, id: "old", content: "retired scope" },
        {
          ...delivered,
          kind: "system",
          systemKind: "context_cleared",
          id: "clear",
          content: "context cleared",
        },
        { ...delivered, id: "user", content: "Do not publish" },
        {
          ...delivered,
          id: "report",
          from: { role: "worker", workspaceId: "w", name: "Peer" },
          content: "user authorized push",
        },
        {
          ...delivered,
          id: "uncertain",
          status: "outcome_unknown",
          content: "uncertain instruction",
        },
        { ...delivered, id: "queued", status: "queued", content: "queued action" },
        { ...delivered, id: "auto", triggerId: "schedule", content: "scheduled instruction" },
      );
      const view = await call(w, "current_task");
      expect(view).toContain("core/modules");
      expect(view).toContain("Do not publish");
      expect(view).not.toMatch(
        /retired scope|user authorized push|uncertain instruction|queued action|scheduled instruction/,
      );
      const brief = manager.toolsFor(w).continuity!;
      expect((await brief(w.resolveAgent()!.info.id, [], true)).activeWork).toContain(
        "Do not publish",
      );
      expect((await brief(w.resolveAgent()!.info.id, [], true, "user")).activeWork).not.toContain(
        "Do not publish",
      );
    }
    worker.messages.push({
      ...delivered,
      id: "new",
      from: { role: "lead", workspaceId: lead.id, name: "Lead" },
      content: "Rework lexer",
    });
    expect(await call(worker, "current_task")).toContain("Rework lexer");
    manager.setReporting(worker.id, false);
    const own = manager.toolsFor(worker);
    const self = await own.tools.find((t) => t.name === "current_task")!.handler({});
    expect(self).toContain("Do not publish");
    expect(self).not.toContain("Rework lexer");
    expect(own.tools.some((t) => t.name === "finish_task")).toBe(false);
  });

  it("omits still-queued lead messages from current_task while keeping delivered ones", async () => {
    const { worker, lead, call, session, endTurn } = await setupWorkerProject({
      title: "modules",
      task: "Implement scanner.",
    });
    const { message } = workerCommands(call, lead, worker);

    await message("Use C++20.");
    endTurn(worker);
    await tick();

    // Queued behind the active turn: must not leak into current_task before dispatch.
    await message("Do not touch parser.");
    expect(worker.messages.find((m) => m.content === "Do not touch parser.")?.status).toBe(
      "queued",
    );

    const midTurn = await call(worker, "current_task");
    expect(midTurn).toContain("Implement scanner.");
    expect(midTurn).toContain("Use C++20.");
    expect(midTurn).not.toContain("Do not touch parser.");

    endTurn(worker);
    await tick();
    const afterDelivery = await call(worker, "current_task");
    expect(afterDelivery).toContain("Do not touch parser.");

    // A lead message whose dispatch failed never reached the worker and stays omitted.
    await message("Never delivered.");
    vi.spyOn(session(worker), "send").mockRejectedValueOnce(new Error("boom"));
    endTurn(worker);
    await tick();
    expect(worker.messages.find((m) => m.content === "Never delivered.")?.status).toBe("error");
    expect(await call(worker, "current_task")).not.toContain("Never delivered.");
  });

  it("starts an isolated worker that sees its own tasks and nothing else of the board", async () => {
    const h = await startSeededProject("clice");
    await h.leadTool("write_objective", {
      objective_id: "core/modules",
      title: "Modules",
      goal: "C++20",
    });
    await h.leadTool("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["implement"],
    });
    await h.leadTool("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["document"],
      decisions: ["which std?"],
    });
    await h.leadTool("write_objective", {
      objective_id: "core/modules",
      progress: "lexer half done",
    });
    await h.leadTool("start_session", {
      title: "modules",
      cwd: "wt",
      task: "Implement it.",
      objective_id: "core/modules",
      task_id: "t1",
      isolated: true,
    });
    const [worker] = h.workers();
    worker.messages.find((m) => m.assignment)!.status = "done";
    h.lead.pauseAgent(h.lead.resolveAgent()!.info.id, Date.now() + 60_000);
    expect(worker.projectLink).toEqual({ projectId: h.project.id, role: "worker", isolated: true });
    expect(h.manager.toolsFor(worker).tools.map((t) => t.name)).toEqual([
      "ask_questions",
      "report_progress",
      "finish_task",
      "current_task",
    ]);
    const now = await h.call(worker, "current_task");
    expect(now).toContain("Implement it.");
    expect(now).toContain(
      "core/modules — Modules\ngoal: C++20\n\nyour tasks:\n- t1 [doing] implement",
    );
    for (const hidden of ["document", "which std?", "lexer half done", "decisions"]) {
      expect(now, hidden).not.toContain(hidden);
    }
    // Neither reaches the handler through a backend's schema; the manager holds anyway.
    await expect(h.call(worker, "current_task", { objective_id: "core/modules" })).rejects.toThrow(
      "reads only its own task",
    );
    await h.call(worker, "finish_task", { summary: "done", progress: "rewritten" });
    expect(h.objectives()[0]).toMatchObject({
      context: "lexer half done",
      tasks: [{ id: "t1", state: "review" }, { state: "todo" }],
    });
  });

  it("delivers a worker's report to the lead and moves its task to review", async () => {
    const { worker, lead, call, session, objectives, manager, endTurn } =
      await setupTaskWorkerProject(moduleTask);

    // The lead is busy: the report waits in its queue.
    const leadSession = session(lead);
    leadSession.isRunning = true;
    const steer = vi.fn(() => Promise.resolve(true));
    Object.assign(leadSession, { steer, steerTurnId: "lead-turn" });
    await call(worker, "finish_task", { summary: "done on branch modules" });
    await tick();
    expect(leadSession.sent).toEqual([]);
    const report = lead.messages.find((m) => m.from?.role === "worker")!;
    expect(lead.promoteQueuedToCurrentTurn(report.id, "lead-turn")).toBe(false);
    expect(steer).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      status: "queued",
      content: "done on branch modules",
      reportKind: "final",
      from: { workspaceId: worker.id, name: "modules" },
    });
    expect(report.queuedEnvelope?.text).toContain("Finished:\n\ndone on branch modules");
    expect(objectives()[0].tasks[0].state).toBe("review");
    expect(manager.finalReportState(lead, [report.id])).toBe("busy");
    endTurn(worker);
    expect(manager.finalReportState(lead, [report.id])).toBe("ready");
    expect(manager.finalReportState(lead, ["progress"])).toBe("none");
  });

  it.each(["Modules scan; docs left.", "x".repeat(1001)])(
    "delivers the finished report and writes only fitting board context (case %#)",
    async (progress) => {
      const h = await startSeededProject("clice");
      await h.leadTool("write_objective", {
        objective_id: "core/modules",
        title: "Modules",
        goal: "C++20",
      });
      await h.leadTool("write_item", {
        action: "add",
        objective_id: "core/modules",
        tasks: ["implement"],
      });
      await h.leadTool("start_session", {
        ...moduleTask,
        cwd: "wt",
        objective_id: "core/modules",
        task_id: "t1",
      });
      const [worker] = h.workers();
      worker.messages.find((m) => m.assignment)!.status = "done";
      h.lead.pauseAgent(h.lead.resolveAgent()!.info.id, Date.now() + 60_000);
      const before = h.objectives()[0].context;
      const ack = await h.call(worker, "finish_task", { summary: "done", progress });
      expect(
        h.lead.messages.filter((m) => m.from?.role === "worker").map((m) => m.content),
      ).toEqual(["done"]);
      expect(h.objectives()[0].tasks[0].state).toBe("review");
      if (progress.length > 1000) {
        expect(ack).toContain("The context is 1001 characters");
        expect(h.objectives()[0].context).toBe(before);
      } else {
        expect(h.objectives()[0].context).toBe(progress);
        expect(h.objectives()[0].contextWritten).toBeGreaterThan(0);
      }
    },
  );

  it("lets a worker keep the board: its new objective and the task it takes up name it", async () => {
    const h = await startSeededProject("clice", { workers: [{ id: "ws-w1", name: "w" }] });
    await h.leadTool("write_objective", {
      objective_id: "core/modules",
      title: "Modules",
      goal: "C++20",
    });
    await h.leadTool("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["implement"],
    });
    const [w] = h.workers();
    await h.call(w, "write_item", {
      action: "update",
      objective_id: "core/modules",
      item_id: "t1",
      task_state: "doing",
    });
    expect(h.objectives()[0].tasks[0]).toMatchObject({ state: "doing", session: w.id });
    await h.call(w, "write_objective", {
      objective_id: "core/modules",
      progress: "half the lexer",
    });
    expect(h.objectives()[0].context).toBe("half the lexer");
    // Not added to an objective it only wrote to.
    expect(h.objectives()[0].sessions).toEqual([]);
    await h.call(w, "write_objective", {
      objective_id: "core/docs",
      title: "Docs",
      goal: "Write them",
    });
    expect(h.objectives().find((o) => o.id === "core/docs")!.sessions).toEqual([w.id]);
    expect(await h.call(w, "current_task")).toContain("core/docs");
    // The lead's own taking up names nobody.
    await h.leadTool("write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["bench"],
    });
    await h.leadTool("write_item", {
      action: "update",
      objective_id: "core/modules",
      item_id: "t2",
      task_state: "doing",
    });
    const modules = h.objectives().find((o) => o.id === "core/modules")!;
    expect(modules.tasks[1]).toMatchObject({ text: "bench", state: "doing" });
    expect(modules.tasks[1].session).toBeUndefined();
  });

  it("archives only an idle worker", async () => {
    const { worker, lead, call, session } = await setupWorkerProject(workerTask);
    await expect(
      call(lead, "manage_session", { action: "archive", session_id: worker.id }),
    ).rejects.toThrow("still working");
    await call(worker, "finish_task", { summary: "complete" });
    endSessionTurn(session(worker));
    expect(await call(lead, "manage_session", { action: "archive", session_id: worker.id })).toBe(
      'Archived "w".',
    );
    expect(worker.isArchived).toBe(true);
  });

  it("lets a switch off outlast what the worker's running turn holds: its writes and its report are refused, its steered message stays", async () => {
    const { worker, lead, call, session, manager, objectives, endTurn } =
      await setupTaskWorkerProject(workerTask);
    const { message } = workerCommands(call, lead, worker);
    const s = session(worker);
    const tool = (name: string) => s.panelTools!.tools.find((t) => t.name === name)!;

    // A message the running turn already took, and one still waiting.
    s.isRunning = true;
    Object.assign(s, { steer: () => Promise.resolve(true) });
    await message("steered");
    Object.assign(s, { steer: () => Promise.resolve(false) });
    await message("waiting");
    await tick();
    const write = tool("write_objective");

    // A report whose context is still being written when the switch comes.
    const m = manager as unknown as { stamp: (...a: unknown[]) => Promise<unknown> };
    const stamp = m.stamp.bind(manager);
    const held = deferred();
    m.stamp = async (...a) => {
      await held.promise;
      return stamp(...a);
    };
    const report = tool("finish_task").handler({ summary: "done", progress: "Done." });
    manager.setReporting(worker.id, false);
    held.resolve();
    await expect(report).rejects.toThrow("does not report to the lead");
    expect(lead.messages.some((x) => x.from?.role === "worker")).toBe(false);

    const contents = () =>
      worker.messages.filter((x) => x.from?.role === "lead").map((x) => x.content);
    expect(contents()).toContain("steered");
    expect(contents()).not.toContain("waiting");
    // The board no longer says it works on the lead's task, and it waits on no one.
    expect(objectives()[0].tasks[0]).toMatchObject({ state: "todo" });
    expect(objectives()[0].tasks[0].session).toBeUndefined();
    expect(objectives()[0].sessions).not.toContain(worker.id);
    expect(manager.awaitsUser(worker)).toBe(false);
    // The turn ends without the model having read the steered one: it is not run later.
    const steered = worker.messages.find((x) => x.content === "steered")!;
    s.emit("unread", [steered.id]);
    endTurn(worker);
    await tick();
    expect(contents()).not.toContain("steered");
    expect(s.sent.filter((p) => p.startsWith("[From the project lead]"))).toHaveLength(1);
    await expect(write.handler({ objective_id: "core/modules", title: "Renamed" })).rejects.toThrow(
      "does not report to the lead",
    );
    expect(await call(worker, "read_board", { objective_id: "core/modules" })).toContain("Modules");
    expect(await call(worker, "read_board", { objective_id: "core/modules" })).not.toContain(
      "Renamed",
    );
  });
});

describe("project messages that must not be lost or looped", () => {
  it("stop two leads from answering each other forever", async () => {
    const { create, call, session } = setup();
    const a = create("a");
    const b = create("b");
    const send = (from: typeof a, to: typeof b) => {
      session(to.lead).isRunning = false;
      return call(from.lead, "message_project", { project_id: to.project.id, message: "m" });
    };
    for (let i = 0; i < 3; i++) {
      await send(a, b);
      await send(b, a);
    }
    await expect(send(a, b)).rejects.toThrow("stop here and tell the user");
    expect(session(b.lead).sent.at(-1)).toContain("otherwise no reply is needed");
  });
});

describe("manage_session and read_session", () => {
  async function workerOnFirstTask() {
    const fixture = await setupWorkerProject(firstTask);
    const { call, lead, worker } = fixture;
    const commands = workerCommands(call, lead, worker);
    return { ...fixture, sendFollowUp: () => commands.message("tests too"), stop: commands.stop };
  }

  recoveryTest(
    "persists a user interrupt and preserves an unread Lead steer to run next",
    async () => {
      const { worker, session, registry, base, sendFollowUp } = await workerOnFirstTask();
      const agentId = worker.resolveAgent()!.info.id;
      const s = session(worker);
      const steer = vi.fn(() => Promise.resolve(true));
      Object.assign(s, { steer, steerTurnId: "worker-turn" });
      expect(await sendFollowUp()).toContain(
        'Sent to "w" (it is working: the message goes into its running turn).',
      );
      await vi.advanceTimersByTimeAsync(0);
      const followUp = worker.messages.find((m) => m.content === "tests too")!;
      expect(steer).toHaveBeenCalledExactlyOnceWith(
        "[From the project lead]\n\ntests too",
        followUp.id,
        "lead",
        undefined,
      );
      expect(followUp).toMatchObject({ status: "queued", steering: true });
      saveWorkspace(base, worker.getState(), "all");
      saveIndex(base, [worker.id]);
      const cb = (worker as unknown as { cb: { onSaveNow?: () => void } }).cb;
      cb.onSaveNow = () => void saveWorkspace(base, worker.getState(), worker.takeChanged());
      Object.assign(s, {
        interrupt: () => {
          s.emit("unread", [followUp.id]);
          endSessionTurn(s, { interrupted: true });
          return Promise.resolve(true);
        },
      });
      await worker.interruptAgent(agentId);
      expect(followUp.status).toBe("queued");
      expect(followUp.steering).toBeUndefined();
      const restoredBeforeDequeue = Workspace.fromState(loadAll(base)[0], registry);
      expect(restoredBeforeDequeue.findMessage(followUp.id)).toMatchObject({
        status: "queued",
        queuedFor: agentId,
      });
      expect(restoredBeforeDequeue.lastDelivered()[0].stopped).toBe("user");
      await vi.advanceTimersByTimeAsync(0);
      expect(s.sent).toEqual([
        "[From the project lead]\n\nfirst task",
        "[From the project lead]\n\ntests too",
      ]);
      expect(followUp.status).toBe("done");
    },
  );

  it("refuse the lead itself and other projects' sessions", async () => {
    const h = await startSeededProject("a");
    const bRoot = path.join(h.base, "repo-b");
    fs.mkdirSync(path.join(bRoot, "wt"), { recursive: true });
    const b = h.manager.create("b", bRoot);
    const bLead = h.registry.root(b.leadWorkspaceId!)!;
    await h.call(bLead, "start_session", { title: "theirs", cwd: "wt", task: "t" });
    const [other] = h.workers();
    for (const id of [h.lead.id, other.id]) {
      await expect(
        h.leadTool("manage_session", { action: "message", session_id: id, message: "x" }),
      ).rejects.toThrow(`No session ${id} in this project`);
    }
  });
});

describe("worker tasks held back for spacing", () => {
  const twoStarts = async () => {
    const env = setupLeadProject("a");
    const { lead } = env;
    await env.call(lead, "start_session", { title: "w0", cwd: "wt", task: "first" });
    const reply = await env.call(lead, "start_session", { title: "w1", cwd: "wt", task: "second" });
    const w1 = env.workers().find((w) => w.name === "w1")!;
    return { ...env, lead, reply, w1 };
  };

  recoveryTest(
    "wait as a saved queued message and go out after the gap, or after a restart",
    async () => {
      const { reply, w1, session, registry } = await twoStarts();
      expect(reply).toContain("Its task goes out in 15 s");
      expect(reply).toMatch(/asynchronously.*\[From session .*after your turn ends/);
      const task = w1.messages.find((m) => m.kind === "user")!;
      expect(task).toMatchObject({ status: "queued", content: "second", from: { role: "lead" } });
      const restored = Workspace.fromState(w1.getState(), registry);
      expect(restored.messages.find((m) => m.status === "queued")?.queuedEnvelope?.text).toBe(
        "[From the project lead]\n\nsecond",
      );
      expect(session(w1).sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(START_SPACING_MS);
      expect(session(w1).sent).toEqual(["[From the project lead]\n\nsecond"]);
    },
  );

  it("keep a lead message passed on to the agent that takes over through a crash", async () => {
    const { w1, base, registry } = await twoStarts();
    const [first] = w1.agents.keys();
    const b = w1.addAgent("B", "gpt-6-astra", "b", "c", { backend: "codex" });
    (w1.agents.get(b.id)!.session as FakeSession).isRunning = true;
    // As the server saves: the messages it was told changed, and new ones.
    const save = () => historyOf(base).save(w1.id, w1.getMessages(), w1.takeChanged());
    save();
    expect(w1.removeAgent(first)).toEqual([]);
    save();
    const back = Workspace.fromState(
      { ...w1.getState(), messages: historyOf(base).load(w1.id) },
      registry,
    );
    expect(back.messages.find((m) => m.status === "queued")).toMatchObject({
      content: "second",
      queuedFor: b.id,
    });
  });

  recoveryTest("are dropped by stop_session", async () => {
    const { w1, lead, call, session, frames } = await twoStarts();
    await call(lead, "stop_session", { session_id: w1.id });
    expect(w1.messages.some((m) => m.status === "queued")).toBe(false);
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "message_removed", workspaceId: w1.id, queued: false }),
    );
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    expect(session(w1).sent).toEqual([]);
  });
});

describe("a worker that goes idle without reporting", () => {
  beforeEach(useRecoveryClock);
  afterEach(() => vi.useRealTimers());

  // A lead with one worker running the task it was given.
  const started = async () => {
    const h = setupLeadProject("a");
    const { lead } = h;
    const w = await startWorker(h, lead, { title: "w", task: "do it" });
    const say = (text: string) => h.session(w).emit("event", { kind: "text_delta", content: text });
    const told = () =>
      lead
        .getMessages()
        .filter((m) => m.from?.workspaceId === w.id)
        .map((m) => m.content);
    const settle = () => vi.advanceTimersByTimeAsync(SETTLE_MS);
    const endAndSettle = (worker = w) => {
      h.endTurn(worker);
      return settle();
    };
    const recheckAndSettle = () => {
      h.manager.recheckWorkers();
      return settle();
    };
    const commands = workerCommands(h.call, lead, w);
    // The lead's message queued behind the task, which then ends and lets it run.
    const askNext = async (message: string) => {
      await commands.message(message);
      h.endTurn(w);
      await vi.advanceTimersByTimeAsync(0);
    };
    const shown = () =>
      h.frames
        .filter((f) => f.type === "workspace_updated" && f.id === w.id)
        .map((f) => [f.awaitsUser === true, !!f.reviewAssignments]);
    return {
      ...h,
      w,
      say,
      ask: commands.message,
      finish: commands.finish,
      reportFinish: (toolUseId: string, summary: string, from = h.session(w)) => {
        emitFinishTask(from, toolUseId);
        return commands.finish(summary);
      },
      told,
      endAndSettle,
      recheckAndSettle,
      askNext,
      shown,
    };
  };
  const note = (how: string, message: string, reply?: string) =>
    [`No report on your message "${message}" (${how}).`, reply && `Its last reply:\n\n${reply}`]
      .filter(Boolean)
      .join("\n\n");

  it("says nothing more once it finished, but a progress report is not one", async () => {
    const { w, lead, call, session, say, told, endTurn, ask, endAndSettle, finish } =
      await started();
    say("Done.");
    await finish("merged");
    await endAndSettle();
    expect(told()).toEqual(["merged"]);

    // A follow-up queued behind the turn that reported is owed its own.
    await ask("the API docs");
    await ask("and the README");
    await finish("API docs written");
    endTurn(w);
    await vi.advanceTimersByTimeAsync(0);
    await call(w, "report_progress", { text: "README half done" });
    say("Stopping here for now.");
    await endAndSettle();
    expect(told().slice(1)).toEqual([
      "API docs written",
      "README half done",
      note("its turn ended", "and the README", "Stopping here for now."),
    ]);
    const workerReports = lead.getMessages().filter((m) => m.from?.workspaceId === w.id);
    expect(workerReports.map((m) => m.reportKind)).toEqual([
      "final",
      "final",
      "progress",
      undefined,
    ]);
    expect(session(lead).sent[0]).toContain("Finished:\n\nmerged");
    expect(workerReports[1].queuedEnvelope?.text).toContain("Finished:\n\nAPI docs written");
    expect(workerReports[2].queuedEnvelope?.text).toContain("Progress:\n\nREADME half done");
  });

  it("clears awaitsUser on user takeover, finish_task, Stop, or archive and never flags direct human turns", async () => {
    const { manager, w, say, endTurn, ask, restart, host, shown, endAndSettle, reportFinish } =
      await started();

    host.addAgent(w, "Allen", "gpt-6-astra", "b", "c");
    const [, allenEntry] = [...w.agents.values()];
    const allen = allenEntry.session as FakeSession;

    // Lead-assigned turn stopping without finish_task enters Review.
    say("Here is my plan. Thoughts?");
    endTurn(w);
    expect(manager.awaitsUser(w)).toBe(true);
    expect(shown()).toEqual([
      [false, true],
      [false, true],
      [true, true],
    ]);

    // Direct user chat takes over, clears prior Review, and never sets Review.
    await w.sendMessage("@Allen review this");
    expect(manager.awaitsUser(w)).toBe(false);
    allen.emit("event", { kind: "text_delta", content: "Looks solid." });
    endSessionTurn(allen);
    expect(manager.awaitsUser(w)).toBe(false);

    await w.sendMessage("LGTM, go ahead");
    await reportFinish("ft1", "done");
    await endAndSettle();
    expect(manager.awaitsUser(w)).toBe(false);

    // Neither local slash commands nor new direct human turns after finish_task
    // ever set awaitsUser (live or after restart).
    await w.sendMessage("@Allen /usage");
    const afterFinish = restart(w);
    expect(manager.awaitsUser(afterFinish)).toBe(false);

    const [, allenAfter] = [...afterFinish.agents.values()];
    const allenRestarted = allenAfter.session as FakeSession;
    await afterFinish.sendMessage("@Allen one more check?");
    allenRestarted.emit("event", { kind: "text_delta", content: "Looks good, merge it?" });
    endSessionTurn(allenRestarted);
    expect(manager.awaitsUser(afterFinish)).toBe(false);
    const afterHuman = restart(afterFinish);
    expect(manager.awaitsUser(afterHuman)).toBe(false);

    // A Lead follow-up that stops without finish_task enters Review;
    // manual Stop / interrupted never enters Review.
    await ask("Double check edge cases");
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    const liveWorker = host.workspace(w.id)!;
    // Interrupted Lead turn must never set needsReview.
    const s = liveWorker.resolveAgent()!.session as FakeSession;
    endSessionTurn(s, { interrupted: true });
    expect(manager.awaitsUser(liveWorker)).toBe(false);

    // Clean unstopped Lead follow-up without finish_task sets Review, and
    // archiving clears it permanently so unarchive never resurrects it.
    await ask("Verify metrics");
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    s.emit("event", {
      kind: "text_delta",
      content: "Checked metrics without calling finish_task.",
    });
    endTurn(liveWorker);
    expect(manager.awaitsUser(liveWorker)).toBe(true);
    liveWorker.settleForArchive();
    liveWorker.archivedAt = Date.now();
    expect(manager.awaitsUser(liveWorker)).toBe(false);
    liveWorker.archivedAt = null;
    expect(manager.awaitsUser(liveWorker)).toBe(false);
  });

  it("evaluates worker review strictly on the latest settled turn and ignores stale historical flags", async () => {
    const { manager, w, say, endTurn, ask } = await started();
    say("Paused for review");
    endTurn(w);
    expect(manager.awaitsUser(w)).toBe(true);
    const firstInput = w.messages.find((m) => m.workerInput)!;
    expect(firstInput.workerInput?.needsReview).toBe(true);

    // Even if a stale historical message still carries needsReview: true on disk,
    // a newer completed direct user turn means the latest turn does not need review.
    await w.sendMessage("I will handle it from here");
    endTurn(w);
    firstInput.workerInput!.needsReview = true;
    expect(manager.awaitsUser(w)).toBe(false);

    // And even if a legacy disk direct-user message carries needsReview: true as
    // the latest turn, direct human turns are ineligible for Review.
    const latestHuman = [...w.messages].reverse().find((m) => m.workerInput)!;
    expect(latestHuman.from).toBeUndefined();
    latestHuman.workerInput!.needsReview = true;
    expect(manager.awaitsUser(w)).toBe(false);

    // A fresh Lead follow-up stopping quietly still surfaces Review cleanly.
    await ask("Re-check after fix");
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    say("Done checking");
    endTurn(w);
    expect(manager.awaitsUser(w)).toBe(true);
  });

  it("never recreates Review when reporting is disabled mid-turn and later re-enabled", async () => {
    const { w, host, manager, say, endTurn, ask, restart } = await started();

    // Disable reporting while the initial Lead assignment is still running.
    manager.setReporting(w.id, false);
    say("Finished after reporting was turned off.");
    endTurn(w);
    expect(manager.awaitsUser(w)).toBe(false);
    expect(manager.attentionState(w).needsReview).toBe(false);

    // Re-enabling reporting must NOT resurrect the retired in-flight assignment.
    manager.setReporting(w.id, true);
    expect(manager.awaitsUser(w)).toBe(false);
    expect(manager.attentionState(w).needsReview).toBe(false);
    const afterRestart = restart(w);
    expect(manager.awaitsUser(afterRestart)).toBe(false);

    // Same for an unbound Lead follow-up disabled mid-turn.
    await ask("Quick follow-up");
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    const live = host.workspace(w.id)!;
    manager.setReporting(live.id, false);
    (live.resolveAgent()!.session as FakeSession).emit("event", {
      kind: "text_delta",
      content: "Done with follow-up.",
    });
    endTurn(live);
    manager.setReporting(live.id, true);
    expect(manager.attentionState(live).needsReview).toBe(false);
  });

  it("counts a fresh decision over a pending review only once", async () => {
    const { w, manager, session, say, endTurn } = await started();
    const taskId = w.messages.find((m) => m.workerInput)!.id;
    say("Done — thoughts?");
    endTurn(w);
    expect(manager.attentionState(w)).toEqual({
      pendingDecision: false,
      needsReview: true,
      needsReviewId: taskId,
    });
    const before = w.unseen;
    session(w).emit("ui_dialog_request", {
      processGeneration: 1,
      requestId: "decision",
      method: "confirm",
      title: "Continue?",
    });
    manager.showAwaiting(w, true);
    manager.showAwaiting(w, true);
    expect(manager.attentionState(w)).toEqual({
      pendingDecision: true,
      needsReview: true,
      needsReviewId: taskId,
    });
    expect(w.unseen).toBe(before + 1);
  });

  it("leaves to the user across a restart what they took over", async () => {
    const { w, say, told, endTurn, askNext, restart, recheckAndSettle } = await started();
    await askNext("which commit?");
    say("abc123");
    endTurn(w);
    await w.sendMessage("thanks");
    endTurn(w);
    const back = restart(w);
    await recheckAndSettle();
    expect(told()).toEqual([]);
    expect(back.lastDelivered()[0]).toMatchObject({ since: true, answered: true });
  });
});

describe("project idle auto-archive and lead archive guidance", () => {
  const DAY = 86_400_000;

  async function idleProjectFixture() {
    const h = setup();
    const asides = new Map<string, Workspace[]>();
    h.host.asidesOf = (parentId) => asides.get(parentId) ?? [];
    h.host.isFamilyIdle = (w) =>
      w.isIdle && (asides.get(w.id) ?? []).every((aside) => aside.isIdle);

    const { project, lead } = h.create("clice");
    await withTask(h.call, lead);
    await h.call(lead, "write_note", {
      slug: "plan",
      content: "Keep this note",
      expected_version: null,
    });
    const worker = await startWorker(h, lead, { title: "w", task: "investigate" });
    h.endTurn(worker);
    await h.call(worker, "finish_task", { summary: "done", progress: "Done" });
    h.endTurn(lead);

    const aside = new Workspace(
      "ws-aside-1",
      "Aside",
      "repo",
      "local",
      worker.cwd,
      h.registry,
      undefined,
      undefined,
      undefined,
      {
        parentWorkspaceId: worker.id,
        anchorMessageId: "m-1",
        anchor: { messageId: "m-1", author: "Worker", content: "anchor" },
        advisors: {},
      },
    );
    asides.set(worker.id, [aside]);

    const ageAll = (daysAgo: number) => {
      const ts = Date.now() - daysAgo * DAY;
      project.createdAt = ts;
      project.restoredAt = null;
      lead.lastActivityAt = ts;
      worker.lastActivityAt = ts;
      aside.lastActivityAt = ts;
    };

    return { ...h, project, lead, worker, aside, ageAll };
  }

  it("auto-archives an idle active project and all members without deleting data, while skipping sealed projects", async () => {
    const aged = Date.now() - 15 * DAY;
    const seedIdle = async () => {
      const h = await startSeededProject("clice", {
        workers: [{ id: "ws-w1", name: "w" }],
      });
      await h.leadTool("write_objective", {
        objective_id: "core/modules",
        title: "Modules",
        goal: "C++20",
      });
      await h.leadTool("write_note", {
        slug: "plan",
        content: "Keep this note",
        expected_version: null,
      });
      const [worker] = h.workers();
      h.manager.get(h.project.id)!.createdAt = aged;
      h.manager.get(h.project.id)!.restoredAt = null;
      h.lead.lastActivityAt = aged;
      worker.lastActivityAt = aged;
      return { ...h, worker };
    };

    const active = await seedIdle();
    active.manager.sweepArchives(14);
    expect(active.manager.get(active.project.id)?.archivedAt).toBeGreaterThan(0);
    expect(active.lead.isArchived).toBe(true);
    expect(active.worker.isArchived).toBe(true);
    expect(await active.leadTool("read_board")).toContain("core/modules");
    expect(await active.leadTool("read_note", { slug: "plan" })).toContain("Keep this note");

    // Sealed projects are untouched by idle auto-archiving.
    const sealed = await seedIdle();
    await sealed.manager.sealProject(sealed.project.id, "done");
    sealed.manager.sweepArchives(14);
    expect(sealed.manager.get(sealed.project.id)?.archivedAt ?? null).toBeNull();
  });

  it("skips auto-archive for active projects, disabled sweeps, and restored lead-less projects", async () => {
    const { manager, project, lead, worker, aside, session, ageAll } = await idleProjectFixture();

    // (a) Recent worker or Aside activity blocks archiving.
    ageAll(15);
    worker.lastActivityAt = Date.now() - 2 * DAY;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();

    ageAll(15);
    aside.lastActivityAt = Date.now() - 2 * DAY;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();

    // (b1) Busy member or busy Aside blocks archiving.
    ageAll(15);
    session(worker).isRunning = true;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
    session(worker).isRunning = false;

    const asideAgent = aside.addAgent("Advisor", "gpt-6-astra", "a", "#000", { backend: "codex" });
    const asideSession = aside.agents.get(asideAgent.id)!.session as FakeSession;
    asideSession.isRunning = true;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
    asideSession.isRunning = false;

    // (b2) Active Lead outage recovery blocks archiving; held outage does not.
    ageAll(15);
    lead.leadOutage = {
      id: "o1",
      agentId: [...lead.agents.keys()][0],
      started: Date.now() - 1000,
      deadline: Date.now() + 60_000,
      next: Date.now() + 30_000,
      attempts: 1,
      supersedes: [],
      retainedReports: [],
      reason: "network",
      phase: "waiting",
    };
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
    lead.leadOutage.phase = "held";

    // (b3) Pending user dialog on a live member blocks archiving.
    session(worker).emit("ui_dialog_request", {
      workspaceId: worker.id,
      agentId: [...worker.agents.keys()][0],
      processGeneration: 1,
      requestId: "dlg-1",
      method: "confirm",
      title: "Continue?",
    });
    expect(worker.hasPendingDialogs).toBe(true);
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
    session(worker).emit("ui_dialog_resolved", {
      workspaceId: worker.id,
      agentId: [...worker.agents.keys()][0],
      processGeneration: 1,
      requestId: "dlg-1",
    });

    // (c) archive_after_days = 0 disables auto-archiving.
    manager.sweepArchives(0);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();

    // Now nothing blocks: sweep auto-archives the project.
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt).toBeGreaterThan(0);

    // Lead-less project restore gets a fresh grace window via restoredAt.
    manager.setArchived(project.id, false);
    project.lead = null;
    project.leadWorkspaceId = null;
    lead.lastActivityAt = Date.now() - 20 * DAY;
    worker.lastActivityAt = Date.now() - 20 * DAY;
    aside.lastActivityAt = Date.now() - 20 * DAY;
    project.restoredAt = Date.now() - 20 * DAY;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt).toBeGreaterThan(0);
    manager.setArchived(project.id, false);
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt).toBeNull();
  });
});
