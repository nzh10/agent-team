import { expect, it, vi } from "vitest";
import { leadToolset, workerToolset, type PanelApi } from "../../src/project/tools";
import type { Project } from "../../src/project/store";
import { validateNoteSlug } from "../../src/project/notes";
import { dispatchPanelTool, panelToolset } from "../../src/session/panel-dispatch";
import type { PanelToolset } from "../../src/session/panel-tools";

const project = { id: "p", name: "Project", root: "/repo" } as Project;
const history = ["search_history", "read_entry", "query_history"];
const writes = ["write_issues", "write_issue_group", "write_note"];
const reporting = ["ask_questions", "finish_task", "report_progress", "current_task"];
const reads = ["list_issues", "read_issue", "read_note"];
const worker = (api: PanelApi, isolated = false, unreported = false) =>
  workerToolset(api, "w", project, "notes", isolated, unreported);

it("publishes exactly the role-scoped eager and deferred catalogs", () => {
  const api = {} as PanelApi;
  function catalog(set: PanelToolset, core: string[], deferred: string[]) {
    const wire = panelToolset(1, set);
    for (const [tier, names] of [
      ["core", core],
      ["deferred", deferred],
    ] as const) {
      expect(
        wire.tools
          .filter((t) => t.tier === tier)
          .map((t) => t.name)
          .sort(),
      ).toEqual([...names].sort());
    }
  }
  catalog(
    leadToolset(api, project, "notes", []),
    [
      "ask_questions",
      "project_status",
      "start_session",
      "manage_session",
      "stop_session",
      "read_session",
      "read_board",
      "write_objective",
      "write_item",
      "delete_objective",
      "close_issues",
      ...reads,
    ],
    [...writes, ...history, "list_projects", "message_project"],
  );
  catalog(
    worker(api),
    [...reporting, ...reads],
    [
      "project_status",
      "read_session",
      "read_board",
      "write_objective",
      "write_item",
      "close_issues",
      ...writes,
      ...history,
    ],
  );
  catalog(worker(api, true), reporting, []);
  catalog(
    worker(api, false, true),
    ["ask_questions", "project_status", "read_session", "read_board", ...reads],
    history,
  );
  expect(worker(api, true, true).tools.some((t) => t.name === "read_note")).toBe(false);
});

function call(set: PanelToolset, name: string, params: object) {
  return dispatchPanelTool(
    set,
    { kind: "call", name, params, callId: "test" },
    new AbortController().signal,
  );
}
it("enforces board scope at declaration, dispatch and handler boundaries", async () => {
  const readObjective = vi.fn(() => Promise.resolve("full"));
  const api = { readObjective, listObjectives: () => "list" } as unknown as PanelApi;
  const set = worker(api);
  const read = set.tools.find((t) => t.name === "read_board")!;
  expect(read.shape).not.toHaveProperty("objective_id");
  await expect(read.handler({ objective_id: "a/b" })).rejects.toThrow(/permitted/);
  expect(await call(set, "read_board", { objective_id: "a/b" })).toMatchObject({ isError: true });
  expect(await call(set, "read_board", { archived: true })).toMatchObject({ text: "list" });
  for (const broad of [leadToolset(api, project, "notes", []), worker(api, false, true)]) {
    for (const filter of [{ area: "a" }, { status: "active" }, { archived: false }]) {
      expect(await call(broad, "read_board", { objective_id: "a/b", ...filter })).toMatchObject({
        isError: true,
      });
    }
    expect(await call(broad, "read_board", { objective_id: "a/b" })).toMatchObject({
      text: "full",
    });
  }
  expect(readObjective).toHaveBeenCalledTimes(2);
});
it("rejects mismatched action fields before running an operation", async () => {
  const operation = vi.fn(() => "ok");
  const api = {
    messageSession: operation,
    archiveSession: operation,
    addItems: operation,
    updateItem: operation,
  } as unknown as PanelApi;
  const set = leadToolset(api, project, "notes", []);
  for (const params of [{ action: "message" }, { action: "archive", message: "" }]) {
    expect(await call(set, "manage_session", { session_id: "w", ...params })).toMatchObject({
      isError: true,
    });
  }
  for (const params of [
    { action: "update" },
    { action: "update", item_id: "t1", tasks: [] },
    { action: "update", item_id: "d1", decisions: [] },
    ...[
      { item_id: "t1" },
      { text: "" },
      { task_state: "todo" },
      { outcome: "" },
      { remove: false },
    ].map((p) => ({ action: "add", ...p })),
  ]) {
    expect(await call(set, "write_item", { objective_id: "a/b", ...params })).toMatchObject({
      isError: true,
    });
  }
  expect(operation).not.toHaveBeenCalled();
});
it("lists or reads notes with a portable schema and enforces full slug validation on the host", async () => {
  const api = {
    listNotes: () => [],
    readNote: (_id: string, slug: string) => ({ slug: validateNoteSlug(slug) }),
  } as unknown as PanelApi;
  const set = worker(api);
  const wire = panelToolset(1, set);
  for (const name of ["read_note", "write_note"]) {
    expect(wire.tools.find((t) => t.name === name)?.schema).toMatchObject({
      properties: { slug: { pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$" } },
    });
  }
  expect(await call(set, "read_note", {})).toMatchObject({ text: "[]" });
  expect(await call(set, "read_note", { slug: "design" })).toMatchObject({
    text: '{"slug":"design"}',
  });
  for (const slug of ["a..b", "a.Md"]) {
    const result = await call(set, "read_note", { slug });
    expect(result?.isError).toBe(true);
    expect(result?.text).toContain("Bad note slug");
  }
});
it("keeps dispatch declarations static while publishing model, preset and dispatch choices in status", async () => {
  const api = {
    projectStatus: (_id: string, dispatch?: string) => Promise.resolve(`${dispatch}\nBoard`),
  } as unknown as PanelApi;
  const first = leadToolset(api, project, "notes", ["one"]);
  const second = leadToolset(
    api,
    { ...project, root: null },
    "notes",
    ["two"],
    [{ name: "Scout", model: "two", when_to_use: "Research" }],
  );
  const start = (set: PanelToolset) =>
    panelToolset(1, set).tools.find((t) => t.name === "start_session");
  expect(start(first)).toEqual(start(second));
  const status = await call(second, "project_status", {});
  for (const detail of [
    "Board",
    "- two (effort unknown)",
    'Presets: "Scout" (two)',
    'Dispatch hints: "Scout": Research',
  ])
    expect(status?.text).toContain(detail);
});

it("rejects retired history arguments and translates session and message filters", async () => {
  const searchHistory = vi.fn(() => Promise.resolve("hits"));
  const set = worker({ searchHistory } as unknown as PanelApi);
  for (const params of [{ level: "subagents" }, { session: "s" }, { message: "m" }]) {
    expect(await call(set, "search_history", params)).toMatchObject({ isError: true });
  }
  expect(
    await call(set, "search_history", {
      session_id: "s",
      message_id: "m",
      depth: "subagents",
      context: 1,
    }),
  ).toMatchObject({ text: "hits" });
  expect(searchHistory).toHaveBeenCalledExactlyOnceWith(
    "p",
    expect.objectContaining({ session: "s", message: "m", depth: "subagents", context: 1 }),
  );
});

it("pre-authorizes reporting workers for pi-subagents and guides lead slice framing", () => {
  const api = {} as PanelApi;
  const reportingWorker = worker(api);
  const isolatedWorker = worker(api, true);
  const unreported = worker(api, false, true);
  const lead = leadToolset(api, project, "notes", []);
  for (const set of [reportingWorker, isolatedWorker]) {
    expect(set.instructions).toContain("pre-authorized to delegate via pi-subagents");
    expect(set.instructions).toContain("disjoint file ownership or worktree: true");
  }
  expect(unreported.instructions).not.toContain("pre-authorized to delegate via pi-subagents");
  expect(lead.instructions).toContain("independent file groups/surfaces as clear slices");
});
