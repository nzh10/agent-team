// @vitest-environment node
import { expect, it } from "vitest";
import {
  archivedFolderLabel,
  archivedWorkspaces,
  groupWorkspaces,
  isGroupExpanded,
} from "../src/sidebar/groups";
import type { Workspace } from "../src/domain/client";
import { agent, project, workspace } from "./helpers/fixtures";

const NOW = 1_800_000_000_000;
const projectRoot = "/repo/clice";
const p = project("p1", { root: projectRoot });
const linked = (id: string, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    cwd: projectRoot,
    projectLink: { projectId: p.id, role: "worker" },
    createdAt: NOW - 1_000,
    ...fields,
  });

it("sorts folder groups and members by creation rather than new activity", () => {
  const groups = groupWorkspaces([
    workspace("old-a", { cwd: "/repo/a", createdAt: 1, lastMessageAt: NOW }),
    workspace("new-b", { cwd: "/repo/b", createdAt: 3 }),
    workspace("new-a", { cwd: "/repo/a", createdAt: 2 }),
  ]);
  expect(groups.map((g) => g.key)).toEqual(["/repo/b", "/repo/a"]);
  expect(groups[1].workspaces.map((w) => w.id)).toEqual(["new-a", "old-a"]);
  expect(groups[1].lastActive).toBe(NOW);
});

it("expands a stale waiting group, but not a sleeping group or an explicitly folded active group", () => {
  const folder = (state: "waiting" | "sleeping") =>
    groupWorkspaces([workspace("w", { agents: [agent("a", { state })] })])[0];
  const waiting = folder("waiting");
  expect(waiting.status).toBe("waiting");
  expect(isGroupExpanded(waiting, {}, NOW)).toBe(true);
  expect(isGroupExpanded(folder("sleeping"), {}, NOW)).toBe(false);
  expect(isGroupExpanded(waiting, { [waiting.key]: false }, NOW, true)).toBe(false);
});

it("keeps archived sessions under their own project or in the separate archive, not among live rows", () => {
  const sessions = [
    linked("live"),
    linked("archived", { archivedAt: NOW }),
    workspace("other", { cwd: "/external", archivedAt: NOW }),
  ];
  const [group] = groupWorkspaces(sessions, [p]);
  expect(group.workspaces.map((w) => w.id)).toEqual(["live"]);
  expect(group.archived.map((w) => w.id)).toEqual(["archived"]);
  expect(archivedWorkspaces(sessions, [p]).map((w) => w.id)).toEqual(["other"]);
});

it("suppresses redundant archive paths without hiding a different folder sharing the prefix", () => {
  for (const cwd of [
    projectRoot,
    `${projectRoot}/nested`,
    `${projectRoot}-wt-1`,
    "/ext/worktrees/clice-wt-2",
  ])
    expect(archivedFolderLabel(linked("w", { cwd }), p)).toBeNull();
  expect(archivedFolderLabel(linked("w", { cwd: `${projectRoot}-next` }), p)).toBe("clice-next");
});
