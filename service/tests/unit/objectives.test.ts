import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { ObjectiveStore, parse, serialize, type Objective } from "../../src/project/objectives";
import { setupProjects as setup, tmpDir as tmp } from "./projectHarness";

import type { ItemPatch, ObjectivePatch } from "../../src/project/tools";
import { setupLeadProject, withProjectWatchClock } from "./helpers/project-scenarios";

const objective = (id: string, over: Partial<Objective> = {}): Objective => ({
  id,
  area: id.split("/")[0],
  title: id,
  goal: "g",
  status: "active",
  priority: "normal",
  dependsOn: [],
  tasks: [],
  decisions: [],
  sessions: [],
  updatedAt: Date.parse("2026-09-29T01:02:03Z"),
  ...over,
});

describe("objective files", () => {
  it("round-trip every field, multi-line text included", () => {
    const o = objective("core/modules", {
      title: 'Modules "C++20"',
      goal: 'line one\nline """two""" with \\ and a closing "',
      status: "later",
      priority: "low",
      reason: "after the index",
      context: "ctx\twith a tab\r\nand a CR",
      contextWritten: Date.parse("2026-10-13T04:00:00Z"),
      contextCommit: "6974365ab",
      dependsOn: ["index/format"],
      tasks: [{ id: "t1", text: "a\nb", state: "doing", session: "ws-1" }],
      decisions: [
        { id: "d1", question: "which std?", outcome: "C++20" },
        { id: "d2", question: "open one" },
      ],
      sessions: ["ws-1"],
      notes: "n",
    });
    expect(parse("core/modules", serialize(o))).toEqual(o);
  });

  it("read hand-written files with defaults and report what is wrong", () => {
    expect(parse("a/b", 'title = "t"\ngoal = "g"\n', 5)).toMatchObject({
      status: "active",
      priority: "normal",
      tasks: [],
      updatedAt: 5,
    });
    for (const [extra, error] of [
      ["", "missing goal"],
      ['goal = "g"\nstatus = "soon"', "status must be one of"],
      ['goal = "g"\ncontext_written = "yesterday"', "context_written must be a date"],
      ['goal = "g"\n[[tasks]]\ntext = "x"\nstate = "maybe"', "tasks[0].state"],
    ])
      expect(() => parse("a/b", `title = "t"\n${extra}\n`)).toThrow(error);
  });

  it("list broken files without ever writing over them", () => {
    const store = new ObjectiveStore(tmp());
    store.write(objective("core/a"));
    const file = path.join(store.dir, "core", "b.toml");
    fs.writeFileSync(file, 'title = "secret-title"\ngoal = ');
    const listed = store.list();
    expect(listed.map((o) => o.id)).toEqual(["core/a", "core/b"]);
    expect(listed[1]).toMatchObject({
      id: "core/b",
      error: expect.stringMatching(/\(line 2\)$/) as string,
    });
    expect("error" in listed[1] ? listed[1].error : "").not.toMatch(/\n|secret-title/);
    expect(() => store.write(objective("core/b"))).toThrow("fix the file first");
    expect(fs.readFileSync(file, "utf-8")).toBe('title = "secret-title"\ngoal = ');
    expect(() => store.get("core/b")).toThrow("cannot be read");
  });
});

describe("the lead's objective tools", () => {
  async function withObjective() {
    const project = setupLeadProject("clice");
    await project.leadTool("write_objective", { objective_id: "a/x", title: "x", goal: "g" });
    return {
      ...project,
      readObjective: () => project.leadTool("read_board", { objective_id: "a/x" }),
      patchObjective: (
        patch: Omit<ObjectivePatch, "id" | "dependsOn" | "context"> & {
          depends_on?: string[];
          progress?: string;
        },
      ) => project.leadTool("write_objective", { objective_id: "a/x", ...patch }),
      addItems: (items: { tasks?: string[]; decisions?: string[] }) =>
        project.leadTool("write_item", { action: "add", objective_id: "a/x", ...items }),
      updateItem: (itemId: string, { state: task_state, ...patch }: ItemPatch) =>
        project.leadTool("write_item", {
          action: "update",
          objective_id: "a/x",
          item_id: itemId,
          task_state,
          ...patch,
        }),
    };
  }

  it("create, patch and list objectives with what blocks them", async () => {
    const { leadTool, objectives } = setupLeadProject("clice");
    await leadTool("write_objective", {
      objective_id: "index/format",
      title: "Format",
      goal: "v2",
    });
    await expect(
      leadTool("write_objective", { objective_id: "core/x", title: "x" }),
    ).rejects.toThrow("give it a title and a goal");
    expect(
      await leadTool("write_objective", {
        objective_id: "core/modules",
        title: "Modules",
        goal: "C++20 modules",
        priority: "high",
        depends_on: ["index/format", "core/later"],
      }),
    ).toContain("Not objectives (yet): core/later");
    await leadTool("write_objective", {
      objective_id: "core/modules",
      status: "later",
      reason: "wait",
    });
    expect(objectives().find((o) => o.id === "core/modules")).toMatchObject({
      title: "Modules",
      status: "later",
      reason: "wait",
      priority: "high",
    });
    expect(await leadTool("read_board")).toContain("blocked by index/format");
    expect(await leadTool("read_board", { status: "later" })).toContain("core/modules");
    expect(await leadTool("read_board", { area: "index" })).not.toContain("core/");
  });

  it("refuse a dependency cycle", async () => {
    const { lead, call, patchObjective } = await withObjective();
    await call(lead, "write_objective", {
      objective_id: "a/y",
      title: "y",
      goal: "g",
      depends_on: ["a/x"],
    });
    await expect(patchObjective({ depends_on: ["a/y"] })).rejects.toThrow(
      "dependency cycle: a/x → a/y → a/x",
    );
  });

  it("add and settle tasks and decisions", async () => {
    const { objectives, readObjective, addItems, updateItem } = await withObjective();
    await addItems({ tasks: ["one", "two"], decisions: ["q?"] });
    await addItems({ tasks: ["three"] });
    expect(await updateItem("t2", { state: "done" })).toBe(
      "Updated a/x t2. Remaining todo: t1, t3.",
    );
    expect(await updateItem("d1", { outcome: "yes" })).toBe("Updated a/x d1.");
    await expect(updateItem("d1", { state: "done" })).rejects.toThrow("settle it with an outcome");
    await expect(updateItem("t9", { state: "done" })).rejects.toThrow("No item t9 in a/x");
    const [o] = objectives();
    expect(o.tasks.map((t) => t.state)).toEqual(["todo", "done", "todo"]);
    expect(o.decisions).toEqual([{ id: "d1", question: "q?", outcome: "yes" }]);
    await updateItem("d1", { outcome: "" });
    expect(objectives()[0].decisions[0].outcome).toBeUndefined();
    expect(await readObjective()).toContain(
      "tasks:\n- t1 [todo] one\n- t2 [done] two\n- t3 [todo] three\n\ndecisions:\n- d1 open: q?",
    );
    expect(await updateItem("t1", { state: "done" })).toBe("Updated a/x t1. Remaining todo: t3.");
    expect(await updateItem("t3", { state: "done" })).toBe("Updated a/x t3.");
  });

  it("keeps a dropped objective as its title and reason, without accepting a done state", async () => {
    const { leadTool, objectives } = setupLeadProject("clice");
    await leadTool("write_objective", { objective_id: "build/cmake", title: "CMake", goal: "g" });
    await leadTool("write_item", {
      action: "add",
      objective_id: "build/cmake",
      tasks: ["presets"],
    });
    await expect(
      leadTool("write_objective", { objective_id: "build/cmake", status: "dropped" }),
    ).rejects.toThrow("Say why build/cmake is dropped");
    await leadTool("write_objective", {
      objective_id: "build/cmake",
      status: "dropped",
      reason: "Bazel builds clice",
    });
    expect(objectives()[0]).toMatchObject({
      title: "CMake",
      goal: "",
      reason: "Bazel builds clice",
      tasks: [],
    });
    await expect(
      leadTool("write_objective", { objective_id: "build/cmake", status: "active" }),
    ).rejects.toThrow("give it a goal");
    await expect(
      leadTool("write_objective", { objective_id: "build/cmake", status: "done" }),
    ).rejects.toThrow("is deleted, not marked done: delete_objective");
  });

  it("refuse board text over its limit, and a task over one line", async () => {
    const { readObjective, patchObjective, addItems, updateItem } = await withObjective();
    await expect(patchObjective({ progress: "x".repeat(1001) })).rejects.toThrow(
      "The context is 1001 characters, over the 1000 the board takes.",
    );
    await expect(patchObjective({ notes: "x".repeat(501) })).rejects.toThrow(
      "links to design docs",
    );
    await expect(addItems({ tasks: ["one\ntwo"] })).rejects.toThrow("A task is one line");
    await expect(addItems({ tasks: ["x".repeat(201)] })).rejects.toThrow(
      "The task is 201 characters",
    );
    await expect(addItems({ decisions: ["x".repeat(301)] })).rejects.toThrow(
      "A question is 301 characters",
    );
    await addItems({ tasks: ["one"], decisions: ["q?"] });
    await expect(updateItem("d1", { outcome: "y".repeat(301) })).rejects.toThrow(
      "The outcome is 301 characters",
    );
    // Text already longer, written by hand, still reads.
    expect(await readObjective()).toContain("- t1 [todo] one");
  });

  it("say how old a context is: when it was written, at which commit, and how many came since", async () => {
    const { create, call, root, objectives } = setup();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.email=a@b", "-c", "user.name=a", ...args], {
        stdio: "ignore",
      });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "one");
    const head = () =>
      execFileSync("git", ["-C", root, "rev-parse", "--short=9", "HEAD"], {
        encoding: "utf-8",
      }).trim();
    const { lead } = create("clice");
    await call(lead, "write_objective", {
      objective_id: "a/x",
      title: "x",
      goal: "g",
      progress: "lexer",
    });
    const at = head();
    const today = new Date().toISOString().slice(0, 10);
    expect(await call(lead, "read_board", { objective_id: "a/x" })).toContain(
      `context (written today (${today}, UTC) at ${at}, 0 commits since):\nlexer`,
    );
    git("commit", "-q", "--allow-empty", "-m", "two");
    expect(await call(lead, "read_board", { objective_id: "a/x" })).toContain(
      `at ${at}, 1 commit since):`,
    );
    // Written on a branch HEAD does not have: its commit, no count.
    git("switch", "-q", "-c", "side");
    git("commit", "-q", "--allow-empty", "-m", "side");
    await call(lead, "write_objective", { objective_id: "a/x", progress: "on a branch" });
    const side = head();
    git("switch", "-q", "main");
    expect(await call(lead, "read_board", { objective_id: "a/x" })).toContain(
      `at ${side}):\non a branch`,
    );
    // Clearing the context clears its date.
    await call(lead, "write_objective", { objective_id: "a/x", progress: "" });
    expect(objectives()[0].contextWritten).toBeUndefined();
    expect(objectives()[0].contextCommit).toBeUndefined();
  });

  it("read an archived objective, refuse to write it, and delete it", async () => {
    const { lead, call, objectives, projectDir } = setupLeadProject("clice");
    const dir = path.join(projectDir, "objectives", "_archive", "a");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "old.toml"), 'title = "old"\ngoal = "g"\nstatus = "done"\n');
    expect(objectives()[0]).toMatchObject({ id: "a/old", archived: true });
    expect(await call(lead, "read_board", { archived: true })).toContain("a/old [done");
    expect(await call(lead, "read_board", { objective_id: "a/old" })).toContain(
      "status: done (archived)",
    );
    await expect(
      call(lead, "write_objective", { objective_id: "a/old", progress: "x" }),
    ).rejects.toThrow("a/old is in the archive");
    for (const [tool, args] of [
      ["write_item", { action: "add", objective_id: "a/old", tasks: ["x"] }],
      ["write_item", { action: "update", objective_id: "a/old", item_id: "t1", remove: true }],
      ["start_session", { title: "w", cwd: "wt", task: "t", objective_id: "a/old" }],
    ] as const) {
      await expect(call(lead, tool, args), tool).rejects.toThrow(/in the archive|No item/);
    }
    const file = path.join(dir, "old.toml");
    expect(fs.readFileSync(file, "utf-8")).toBe('title = "old"\ngoal = "g"\nstatus = "done"\n');
    // Deleting what an archived one depends on leaves the archive as it is.
    fs.writeFileSync(file, 'title = "old"\ngoal = "g"\nstatus = "done"\ndepends_on = ["a/x"]\n');
    await call(lead, "write_objective", { objective_id: "a/x", title: "x", goal: "g" });
    expect(await call(lead, "delete_objective", { objective_id: "a/x" })).toMatch(
      /^Deleted a\/x\.\n\n/,
    );
    expect(fs.readFileSync(file, "utf-8")).toContain('depends_on = ["a/x"]');
    await call(lead, "delete_objective", { objective_id: "a/old" });
    expect(objectives()).toEqual([]);
  });

  it("does not bring back a project deleted while a write waited for git", async () => {
    const { lead, project, manager, projectDir } = setupLeadProject("clice");
    const writeObjective = manager
      .toolsFor(lead)
      .tools.find((t) => t.name === "write_objective")!.handler;
    const write = writeObjective({ objective_id: "a/x", title: "x", goal: "g", progress: "c" });
    // Enter the project lock and reach the Git lookup before deleting the project.
    await Promise.resolve();
    manager.delete(project.id);
    await expect(write).rejects.toThrow(`No project ${project.id}`);
    await expect(
      writeObjective({ objective_id: "core/late", title: "late", goal: "g" }),
    ).rejects.toThrow(`No project ${project.id}`);
    expect(fs.existsSync(projectDir)).toBe(false);
  });

  it("delete an objective and take it out of what depended on it", async () => {
    const { lead, call, objectives, frames } = await withObjective();
    await call(lead, "write_objective", {
      objective_id: "a/y",
      title: "y",
      goal: "g",
      depends_on: ["a/x"],
    });
    await call(lead, "write_issue_group", { module: "m", title: "M", objective_ids: ["a/x"] });
    await call(lead, "write_issues", {
      issues: [{ id: "i#1", module: "m", text: "t", objective_ids: ["a/x", "a/y"] }],
    });
    // What it said comes back, so the history keeps it.
    const before = frames.length;
    expect(await call(lead, "delete_objective", { objective_id: "a/x" })).toMatch(
      /^Deleted a\/x\. Taken out of the depends_on of a\/y\. Taken out of 2 issue links\.\n\na\/x — x\n/,
    );
    expect(objectives().map((o) => [o.id, o.dependsOn])).toEqual([["a/y", []]]);
    expect(frames.slice(before).filter((f) => f.type === "project_updated")).toMatchObject([
      { project: { objectives: [{ id: "a/y", dependsOn: [] }] } },
    ]);
    expect(await call(lead, "read_issue", { id: "i#1" })).toContain("objectives: a/y (active) y");
  });

  it("broadcast the board when a file is edited by hand", async () => {
    await withProjectWatchClock(async () => {
      const { frames, manager, projectDir } = setupLeadProject("clice");
      const dir = path.join(projectDir, "objectives", "core");
      fs.mkdirSync(dir, { recursive: true });
      manager.list();
      await vi.advanceTimersByTimeAsync(250);
      fs.writeFileSync(path.join(dir, "hand.toml"), 'title = "by hand"\ngoal = "g"\n');
      await vi.advanceTimersByTimeAsync(250);
      const seen = frames.some(
        (f) =>
          f.type === "project_updated" &&
          (f.project as { objectives: Array<{ id: string }> }).objectives.some(
            (o) => o.id === "core/hand",
          ),
      );
      expect(seen).toBe(true);
      manager.close();
    });
  });
});
