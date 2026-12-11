import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  IssueStore,
  parseModule,
  serializeModule,
  type IssueModule,
} from "../../src/project/issues";
import type { IssuePatch } from "../../src/project/issue-board";
import { tmpDir } from "./projectHarness";
import { setupLeadProject, withProjectWatchClock } from "./helpers/project-scenarios";

const MODULE: IssueModule = {
  id: "02-hosting",
  title: "Hosting (hosting.cpp)",
  notes: "Host chains mix configurations.\n\nRe-run on a75797dc.",
  objectives: ["service/release-fixes"],
  issues: [
    { id: "10-07#5", state: "accepted", tags: [], text: "One tree per host.", objectives: [] },
  ],
  groups: [
    {
      id: "4.1",
      title: "Config loading",
      notes: "Only some fields are checked.",
      objectives: [],
      issues: [
        {
          id: "09-23#12",
          state: "open",
          evidence: "R",
          tags: ["部分"],
          text: 'a.cpp `-Iconfig_a`; "quoted" """ text\n\nwhere: dependency_graph.cpp:175',
          written: Date.parse("2026-10-06T08:00:00.000Z"),
          commit: "a75797dc1",
          objectives: ["index/hosts"],
        },
        { id: "h3r2#1", state: "decision", tags: [], text: "Edges lost.", objectives: [] },
      ],
    },
  ],
  updatedAt: Date.parse("2026-10-07T08:00:00.000Z"),
};

function itWithIssueWatchClock(name: string, test: () => Promise<void>) {
  it(name, () => withProjectWatchClock(test));
}

describe("issue files", () => {
  it("read back as written, groups and their issues in order", () => {
    const text = serializeModule(MODULE);
    expect(parseModule(MODULE.id, text)).toEqual(MODULE);
    // Open is the default and is not written; the text comes last.
    expect(text).not.toContain('state = "open"');
    expect(text.indexOf("[[groups.issues]]")).toBeGreaterThan(text.indexOf("[[groups]]"));
  });

  it("refuse misspelt keys, bad states and an issue there twice", () => {
    expect(() =>
      parseModule("m", 'title = "x"\n[[issues]]\nid = "a"\ntext = "t"\nstat = "open"'),
    ).toThrow(/unknown key issues\[0\]\.stat/);
    expect(() =>
      parseModule("m", 'title = "x"\n[[issues]]\nid = "a"\ntext = "t"\nstate = "fixed"'),
    ).toThrow(/state must be one of/);
    const twice =
      'title = "x"\n[[issues]]\nid = "a"\ntext = "t"\n[[groups]]\nid = "g"\ntitle = "g"\n[[groups.issues]]\nid = "a"\ntext = "u"';
    expect(() => parseModule("m", twice)).toThrow(/issue a is there twice/);
  });

  it("keep an unreadable file visible and never write over it", () => {
    const dir = tmpDir();
    const store = new IssueStore(dir);
    fs.writeFileSync(path.join(dir, "paths.toml"), 'title = "secret-title"\nnotes = ');
    const listed = store.list();
    expect(listed).toEqual([
      { id: "paths", error: expect.stringMatching(/\(line 2\)$/) as string },
    ]);
    expect("error" in listed[0] ? listed[0].error : "").not.toMatch(/\n|secret-title/);
    expect(() => store.write({ ...MODULE, id: "paths" })).toThrow(/cannot be read/);
    expect(fs.readFileSync(path.join(dir, "paths.toml"), "utf-8")).toBe(
      'title = "secret-title"\nnotes = ',
    );
  });

  it("never hand out a number again, even once its issue is gone", () => {
    const store = new IssueStore(tmpDir());
    const day = new Date(2026, 9, 7);
    expect(store.allocate(["10-07#19", "10-06#40", "F71"], day)).toBe("10-07#20");
    expect(store.allocate([], day)).toBe("10-07#1");
    store.reserve(["10-07#20", "10-07#3", "F71"]);
    expect(store.allocate([], day)).toBe("10-07#21");
    expect(store.allocate([], new Date(2026, 9, 8))).toBe("10-08#1");
  });
});

function issueBoard() {
  const project = setupLeadProject("clice");
  const dir = path.join(project.projectDir, "issues");
  return {
    ...project,
    dir,
    file: (module: string) => path.join(dir, `${module}.toml`),
    writeIssues: (
      ...issues: (Omit<IssuePatch, "state" | "objectives"> & {
        issue_state?: IssuePatch["state"];
        objective_ids?: string[];
      })[]
    ) => project.leadTool("write_issues", { issues }),
  };
}

describe("issue tools", () => {
  async function withModule() {
    const env = issueBoard();
    await env.leadTool("write_issue_group", { module: "hosting", title: "Hosting" });
    await env.leadTool("write_issue_group", {
      module: "hosting",
      group: "chain",
      title: "Host chains",
      notes: "One scan mixes configurations.",
    });
    await env.leadTool("write_issue_group", { module: "paths", title: "Paths" });
    return env;
  }

  it("create issues in a group with the next id, and list them under it", async () => {
    const { writeIssues, leadTool } = await withModule();
    const created = await writeIssues(
      {
        module: "hosting",
        group: "chain",
        evidence: "R",
        tags: ["回归"],
        text: "Wrong host for b.cpp",
      },
      { id: "h3r2#1", module: "hosting", group: "chain", text: "Edges lost" },
      { module: "hosting", text: "Not a defect?", issue_state: "decision" },
    );
    expect(created).toMatch(
      /^Created \d\d-\d\d#1 in hosting\/chain\.\nCreated h3r2#1 in hosting\/chain\.\nCreated \d\d-\d\d#2 in hosting\.$/,
    );
    const list = await leadTool("list_issues");
    expect(list).toContain("2 open, 1 to decide, 0 accepted, in 2 modules.");
    expect(list).toContain("## hosting — Hosting");
    expect(list).toContain("### hosting/chain Host chains — One scan mixes configurations.");
    expect(list).toMatch(/- \d\d-\d\d#1 \[R, 回归\] Wrong host for b\.cpp/);
    expect(list).toMatch(/- \d\d-\d\d#2 \[decision\] Not a defect\?/);
    expect(await leadTool("list_issues", { issue_states: ["decision"] })).not.toContain("h3r2#1");
    expect(await leadTool("list_issues", { query: "EDGES" })).toContain("h3r2#1");
  });

  it("change an issue where it is, move it to another module, and refuse a bad batch whole", async () => {
    const { writeIssues, leadTool, file: moduleFile } = await withModule();
    await writeIssues(
      { id: "a#1", module: "hosting", group: "chain", text: "first" },
      { id: "a#2", module: "hosting", group: "chain", text: "second" },
    );
    const first = await leadTool("read_issue", { id: "a#1" });
    expect(first).toContain(`written today (${new Date().toISOString().slice(0, 10)}, UTC)`);
    await writeIssues({ id: "a#1", evidence: "V", text: "first, probed" });
    const file = moduleFile("hosting");
    const text = fs.readFileSync(file, "utf-8");
    expect(text.indexOf('"a#1"')).toBeLessThan(text.indexOf('"a#2"'));
    expect(text).toContain('evidence = "V"');

    expect(await writeIssues({ id: "a#2", module: "paths" })).toBe("Updated a#2. Moved to paths.");
    expect(await leadTool("read_issue", { id: "a#2" })).toContain("in paths — Paths");

    const before = fs.readFileSync(file, "utf-8");
    await expect(
      writeIssues({ id: "a#1", text: "changed" }, { id: "a#3", module: "nowhere", text: "x" }),
    ).rejects.toThrow(/issues\[1\]: No module nowhere \(there are: hosting, paths\)/);
    await expect(writeIssues({ id: "a#1", text: "x".repeat(1001) })).rejects.toThrow(
      "over the 1000 the board takes",
    );
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
  });

  it("close fixed issues by deleting them, their text in the result", async () => {
    const { writeIssues, leadTool } = await withModule();
    await writeIssues({ id: "x#1", module: "paths", text: "Bad path" });
    await expect(leadTool("close_issues", { ids: ["x#1"], fixed_by: "" })).rejects.toThrow(
      /what fixed them/,
    );
    const closed = await leadTool("close_issues", { ids: ["x#1"], fixed_by: "PR #787" });
    expect(closed).toBe("Closed x#1: PR #787.\n\nx#1 [open] in paths\nBad path");
    await expect(leadTool("read_issue", { id: "x#1" })).rejects.toThrow(/No issue x#1/);
    await expect(leadTool("close_issues", { ids: ["x#1"], fixed_by: "PR #787" })).rejects.toThrow(
      /No issue x#1/,
    );
  });

  it("show an objective's linked issues, its own and its group's, in the board tools", async () => {
    const { writeIssues, leadTool } = await withModule();
    await leadTool("write_objective", {
      objective_id: "index/hosts",
      title: "Hosts",
      goal: "Right host",
    });
    await leadTool("write_issue_group", {
      module: "hosting",
      group: "chain",
      objective_ids: ["index/hosts"],
    });
    await writeIssues(
      { id: "b#1", module: "hosting", group: "chain", text: "Wrong host" },
      {
        id: "b#2",
        module: "paths",
        text: "Case-insensitive paths",
        objective_ids: ["index/hosts"],
      },
      {
        id: "b#3",
        module: "paths",
        text: "Symlinks",
        issue_state: "accepted",
        objective_ids: ["index/hosts"],
      },
      { id: "b#4", module: "paths", text: "Unrelated" },
    );
    expect(await leadTool("read_board")).toContain("tasks 0/0, 2 open issues");
    const read = await leadTool("read_board", { objective_id: "index/hosts" });
    expect(read).toContain("list_issues with issue_states");
    expect(read).toContain("issues:\n- b#1 Wrong host\n- b#2 Case-insensitive paths\n(1 accepted");
    expect(await leadTool("list_issues", { objective_id: "index/hosts" })).not.toContain("b#4");
    expect(await leadTool("read_issue", { id: "b#1" })).toContain(
      "objectives: index/hosts (active) Hosts",
    );
    expect(await writeIssues({ id: "b#4", objective_ids: ["index/nope"] })).toBe(
      "Updated b#4.\nNot objectives (yet): index/nope.",
    );
  });

  it("only remove an empty group or module", async () => {
    const { writeIssues, leadTool } = await withModule();
    await writeIssues({ id: "c#1", module: "hosting", group: "chain", text: "t" });
    await expect(
      leadTool("write_issue_group", { module: "hosting", group: "chain", remove: true }),
    ).rejects.toThrow(/still has 1 issues/);
    await leadTool("close_issues", { ids: ["c#1"], fixed_by: "PR #1" });
    expect(
      await leadTool("write_issue_group", { module: "hosting", group: "chain", remove: true }),
    ).toBe("Removed group hosting/chain.");
    expect(await leadTool("write_issue_group", { module: "hosting", remove: true })).toBe(
      "Removed module hosting.",
    );
    await expect(writeIssues({ module: "nope", text: "t" })).rejects.toThrow(/No module nope/);
  });

  it("refuse to write around an unreadable file or an issue in two modules", async () => {
    const { writeIssues, leadTool, dir } = await withModule();
    await writeIssues({ id: "d#1", module: "paths", text: "t" });
    fs.writeFileSync(
      path.join(dir, "other.toml"),
      'title = "Other"\n[[issues]]\nid = "d#1"\ntext = "copy"\n',
    );
    await expect(writeIssues({ id: "d#1", text: "u" })).rejects.toThrow(/in more than one place/);
    fs.writeFileSync(path.join(dir, "other.toml"), "title = ");
    await expect(writeIssues({ id: "d#1", text: "u" })).rejects.toThrow(
      /Unreadable issue files: other\.toml/,
    );
    expect(await leadTool("list_issues")).toContain("- other.toml UNREADABLE");
  });

  itWithIssueWatchClock(
    "send the clients a project's issues when the tools or a hand edit change them",
    async () => {
      const { writeIssues, frames, file: moduleFile, manager } = await withModule();
      const pid = manager.list()[0].id;
      frames.splice(0);
      await writeIssues({ id: "e#1", module: "paths", text: "t" });
      const sent = frames.filter((f) => f.type === "project_issues");
      expect(sent).toHaveLength(1);
      expect(sent[0].projectId).toBe(pid);
      expect(frames.some((f) => f.type === "project_updated")).toBe(false);
      expect(Object.keys(manager.issueSets())).toEqual([pid]);

      frames.splice(0);
      const file = moduleFile("paths");
      fs.writeFileSync(
        file,
        fs.readFileSync(file, "utf-8").replace('text = "t"', 'text = "by hand"'),
      );
      await vi.advanceTimersByTimeAsync(250);
      const edited = frames.find((f) => f.type === "project_issues") as { modules: IssueModule[] };
      expect(edited.modules.find((m) => m.id === "paths")!.issues[0].text).toBe("by hand");
    },
  );
});

describe("issue edge cases from review", () => {
  async function board() {
    const env = issueBoard();
    await env.leadTool("write_issue_group", { module: "a", title: "A" });
    await env.leadTool("write_issue_group", { module: "b", title: "B" });
    return env;
  }
  const today = () => {
    const d = new Date();
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  // The second module file written fails, as a full disk would.
  function failSecondWrite() {
    const proto = IssueStore.prototype as unknown as {
      put: (this: unknown, file: string, text: string) => void;
    };
    const put = proto.put;
    let n = 0;
    proto.put = function (this: unknown, file: string, text: string) {
      if (file.endsWith(".toml") && ++n === 2) throw new Error("ENOSPC");
      put.call(this, file, text);
    };
    return () => void (proto.put = put);
  }

  it("lose no issue when a write fails halfway, swapping two between modules", async () => {
    const { writeIssues, dir } = await board();
    await writeIssues({ id: "x#1", module: "a", text: "t" }, { id: "y#1", module: "b", text: "t" });
    for (const order of [
      [
        { id: "x#1", module: "b" },
        { id: "y#1", module: "a" },
      ],
      [{ id: "x#1", module: "b" }],
    ]) {
      const restore = failSecondWrite();
      try {
        await expect(writeIssues(...order)).rejects.toThrow(/ENOSPC/);
      } finally {
        restore();
      }
      const files = ["a", "b"].map((m) => fs.readFileSync(path.join(dir, `${m}.toml`), "utf-8"));
      for (const id of ["x#1", "y#1"]) {
        expect(files.some((t) => t.includes(`"${id}"`))).toBe(true);
      }
    }
  });

  it("never give a number twice: not one named later in the batch, nor a closed one, nor one a refused batch took", async () => {
    const { writeIssues, leadTool } = await board();
    const d = today();
    const made = await writeIssues(
      { module: "a", text: "A" },
      { id: `${d}#1`, module: "a", text: "B" },
    );
    expect(made).toBe(`Created ${d}#2 in a.\nCreated ${d}#1 in a.`);
    await leadTool("close_issues", { ids: [`${d}#2`, `${d}#1`], fixed_by: "PR #1" });
    await expect(
      writeIssues({ module: "a", text: "x" }, { module: "nope", text: "y" }),
    ).rejects.toThrow(/No module nope/);
    expect(await writeIssues({ module: "a", text: "C" })).toBe(`Created ${d}#3 in a.`);
  });

  it("still read the good modules beside an unreadable one, and say there is one", async () => {
    const { writeIssues, leadTool, dir } = await board();
    await writeIssues({ id: "g#1", module: "a", text: "good" });
    fs.writeFileSync(path.join(dir, "c.toml"), "title = ");
    expect(await leadTool("read_issue", { id: "g#1" })).toContain("good");
    await expect(leadTool("list_issues", { module: "c" })).rejects.toThrow(
      /c\.toml cannot be read/,
    );
    expect(await leadTool("project_status")).toMatch(/## Issues\n.*1 unreadable/);
  });

  it("never list an issue under the wrong group once the listing is cut", async () => {
    const { writeIssues, leadTool } = await board();
    await leadTool("write_issue_group", {
      module: "b",
      group: "g",
      title: "G",
      notes: "n".repeat(200),
    });
    // Lines of 139 characters: the group's line (212) is the first that does
    // not fit, the short issue line after it would.
    const long = "x".repeat(130);
    await writeIssues(
      ...Array.from({ length: 427 }, (_, i) => ({
        id: `l#${1000 + i}`,
        module: "a",
        text: long,
      })),
      { id: "z#1", module: "b", group: "g", text: "z" },
    );
    const list = await leadTool("list_issues");
    expect(list.includes("- z#1 ") && !list.includes("### b/g")).toBe(false);
  });

  it("never fail a client's connect over an issues path that is a file", () => {
    const env = setupLeadProject("x");
    const { projectDir } = env;
    fs.writeFileSync(path.join(projectDir, "issues"), "");
    expect(() => env.manager.issueSets()).not.toThrow();
  });

  itWithIssueWatchClock("watch a new project's issues from the start", async () => {
    const env = setupLeadProject("x");
    const { projectDir } = env;
    const dir = path.join(projectDir, "issues");
    await vi.advanceTimersByTimeAsync(250);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "c.toml"), 'title = "C"\n');
    await vi.advanceTimersByTimeAsync(250);
    expect(env.frames.some((f) => f.type === "project_issues")).toBe(true);
  });
});
