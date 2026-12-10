import { act, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import {
  archivedFolderLabel,
  archivedWorkspaces,
  groupWorkspaces,
  isGroupExpanded,
} from "../src/sidebar/groups";
import { SidebarPane } from "../src/shell/SidebarPane";
import { Sidebar } from "../src/sidebar/Sidebar";
import { workspaceStatus } from "../src/sidebar/workspaceStatus";
import { ServerClient } from "../src/state/serverClient";
import { ServerProvider } from "../src/state/serverContext";
import type { Workspace } from "../src/domain/client";
import { FakeSocket, initFrame } from "./fakeSocket";
import { agent, project, workspace } from "./helpers/fixtures";
import { sidebarProps } from "./helpers/sidebar";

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

it("ranks workspace and group status as working > waiting > sleeping > aside > idle", () => {
  const asideBusy = new Set(["w"]);
  expect(workspaceStatus(workspace("w", { archivedAt: NOW }), asideBusy)).toBe("idle");
  expect(workspaceStatus(workspace("w", { agents: [agent("a", { busy: true })] }), asideBusy)).toBe(
    "working",
  );
  expect(
    workspaceStatus(workspace("w", { agents: [agent("a", { state: "waiting" })] }), asideBusy),
  ).toBe("waiting");
  expect(
    workspaceStatus(workspace("w", { agents: [agent("a", { state: "sleeping" })] }), asideBusy),
  ).toBe("sleeping");
  expect(workspaceStatus(workspace("w"), asideBusy)).toBe("aside");
  expect(workspaceStatus(workspace("w"))).toBe("idle");

  const stale = workspace("aside-parent", { cwd: "/repo/aside", createdAt: 1, lastMessageAt: 1 });
  const [asideOnly] = groupWorkspaces([stale], [], new Set([stale.id]));
  expect(asideOnly.status).toBe("aside");
  expect(asideOnly.running).toBe(true);
  expect(isGroupExpanded(asideOnly, {}, NOW)).toBe(true);

  const sleeping = workspace("sleep", {
    cwd: "/repo/aside",
    agents: [agent("a", { state: "sleeping" })],
  });
  const [withSleeping] = groupWorkspaces([stale, sleeping], [], new Set([stale.id]));
  expect(withSleeping.status).toBe("sleeping");

  const waiting = workspace("wait", {
    cwd: "/repo/aside",
    agents: [agent("a", { state: "waiting" })],
  });
  const [withWaiting] = groupWorkspaces([stale, sleeping, waiting], [], new Set([stale.id]));
  expect(withWaiting.status).toBe("waiting");

  const working = workspace("work", {
    cwd: "/repo/aside",
    agents: [agent("a", { busy: true })],
  });
  const [withWorking] = groupWorkspaces(
    [stale, sleeping, waiting, working],
    [],
    new Set([stale.id]),
  );
  expect(withWorking.status).toBe("working");
});

it("renders the aside indicator on busy-aside rows and collapsed groups while hiding archive", () => {
  const busyParent = workspace("busy-parent", {
    name: "Busy aside parent",
    cwd: "/repo/one",
    createdAt: NOW - 1_000,
  });
  const idlePeer = workspace("idle-peer", {
    name: "Idle peer",
    cwd: "/repo/one",
    createdAt: NOW - 2_000,
  });
  const collapsedParent = workspace("collapsed-parent", {
    name: "Collapsed aside parent",
    cwd: "/repo/two",
    createdAt: NOW - 3_000,
  });
  const asideBusyIds = new Set([busyParent.id, collapsedParent.id]);
  const { container } = render(
    createElement(
      Sidebar,
      sidebarProps({
        workspaces: [busyParent, idlePeer, collapsedParent],
        asideBusyIds,
        groupOverrides: { "/repo/two": false },
        now: NOW,
        onArchiveWorkspace: vi.fn(),
      }),
    ),
  );

  const busyRow = screen.getByText("Busy aside parent").closest<HTMLElement>(".task-item")!;
  expect(busyRow.querySelector(".task-status.aside")).not.toBeNull();
  expect(busyRow.classList.contains("task-item-active")).toBe(false);
  expect(within(busyRow).queryByRole("button", { name: "Archive session" })).toBeNull();

  const idleRow = screen.getByText("Idle peer").closest<HTMLElement>(".task-item")!;
  expect(idleRow.querySelector(".task-status.idle")).not.toBeNull();
  expect(within(idleRow).getByRole("button", { name: "Archive session" })).toBeTruthy();

  const collapsedHeader = Array.from(
    container.querySelectorAll<HTMLElement>(".ws-group-header"),
  ).find((el) => el.textContent?.includes("two"))!;
  expect(collapsedHeader.querySelector(".task-status.aside")).not.toBeNull();
});

it("hides Archive when a sleeping parent has a busy aside or when a child aside is queued-only", () => {
  const sleepingParent = workspace("sleep-parent", {
    name: "Sleeping parent",
    cwd: "/repo/one",
    agents: [agent("a", { state: "sleeping" })],
  });
  render(
    createElement(
      Sidebar,
      sidebarProps({
        workspaces: [sleepingParent],
        asideBusyIds: new Set([sleepingParent.id]),
        now: NOW,
        onArchiveWorkspace: vi.fn(),
      }),
    ),
  );
  const sleepingRow = screen.getByText("Sleeping parent").closest<HTMLElement>(".task-item")!;
  expect(sleepingRow.querySelector(".task-status.sleeping")).not.toBeNull();
  expect(within(sleepingRow).queryByRole("button", { name: "Archive session" })).toBeNull();

  // Queued-only (non-busy) child aside through SidebarPane must still flag the parent and hide Archive.
  const queuedParent = workspace("queued-parent", {
    name: "Queued aside parent",
    cwd: "/repo/queued",
  });
  const queuedAside = workspace("aside-queued", {
    name: "Queued aside",
    cwd: "/repo/queued",
    queued: true,
    aside: {
      parentWorkspaceId: queuedParent.id,
      anchorMessageId: "m1",
      anchor: { messageId: "m1", author: "You", content: "hi" },
      advisors: {},
      turnCount: 0,
      latestPreview: "",
      advisoryReadOnly: false,
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  const client = new ServerClient();
  client.start();
  const socket = FakeSocket.instances.at(-1)!;
  act(() => {
    socket.open();
    socket.receive(initFrame([queuedParent], { asides: [queuedAside] }));
  });
  const noop = () => {};
  const { unmount } = render(
    createElement(ServerProvider, {
      client,
      children: createElement(SidebarPane, {
        activeWsId: null,
        sidebarOpen: true,
        onSelect: noop,
        onDelete: noop,
        onDeleteProject: noop,
        onJump: noop,
        onCreate: noop,
        onCreateProject: noop,
        onReplayDemo: noop,
        onPurgeArchived: noop,
        onDebugSnapshot: () => Promise.resolve(""),
      }),
    }),
  );
  const queuedRow = screen.getByText("Queued aside parent").closest<HTMLElement>(".task-item")!;
  expect(queuedRow.querySelector(".task-status.aside")).not.toBeNull();
  expect(within(queuedRow).queryByRole("button", { name: "Archive session" })).toBeNull();
  unmount();
  client.stop();
  vi.unstubAllGlobals();
});
