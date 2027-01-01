import { writeFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { expect, it, vi } from "vitest";
import type { WorkspaceMessagesFrame, WorkspacesArchiveFrame } from "../../../shared/ws-protocol";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { WorkspaceState } from "../../src/workspace/types";
import { userMessage } from "./helpers/history";
import { savedAgent, startSeededServer, watchClient } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

const T0 = Date.now() - 60_000;

type Seed = Pick<WorkspaceState, "id"> & Partial<WorkspaceState>;

function start(states: Seed[]) {
  const base = testDirectory("yaat-two-phase-init-");
  writeFileSync(join(base, "config.toml"), "[pi]\nenabled = false\n");
  for (const state of states) {
    saveWorkspace(base, {
      name: state.id,
      project: "repo",
      hostId: "local",
      cwd: base,
      agents: [savedAgent(`agent-${state.id}`, "Assistant", base)],
      createdAt: T0,
      messages: [],
      ...state,
    });
  }
  saveIndex(
    base,
    states.map((w) => w.id),
  );
  closeHistory(base);
  return startSeededServer(base);
}

const aside = (id: string, parentWorkspaceId: string, archivedAt?: number): Seed => ({
  id,
  archivedAt,
  aside: {
    parentWorkspaceId,
    anchorMessageId: "anchor",
    anchor: { messageId: "anchor", author: "User", content: "Anchor" },
    advisors: {},
  },
});

const ids = (workspaces: ReadonlyArray<{ id: string }> | undefined) => workspaces?.map((w) => w.id);

it("WorkspaceHub partitions the init and deferred archive directories without omissions", async () => {
  await using run = await start([
    { id: "active" },
    { id: "requested", archivedAt: T0 },
    { id: "deferred", archivedAt: T0 },
    aside("active-aside", "active"),
    aside("requested-active-aside", "requested"),
    aside("requested-archived-aside", "requested", T0),
    aside("deferred-active-aside", "deferred"),
    aside("deferred-archived-aside", "deferred", T0),
    aside("active-parent-archived-aside", "active", T0),
  ]);
  const hub = run.server["workspaceHub"];
  const init = hub.initPayload("test", false, "requested");
  expect(init.archiveDeferred).toBe(true);
  expect(ids(init.workspaces)).toEqual(["active", "requested"]);
  expect(ids(init.asides)).toEqual(["active-aside", "requested-active-aside"]);

  const archive = hub.archivedDirectoryPayload("requested");
  expect(archive?.type).toBe("workspaces_archive");
  expect(ids(archive?.workspaces)).toEqual(["deferred"]);
  expect(ids(archive?.asides)).toEqual([
    "requested-archived-aside",
    "deferred-active-aside",
    "deferred-archived-aside",
    "active-parent-archived-aside",
  ]);
});

it("WorkspaceHub omits archiveDeferred with no archived entries", async () => {
  await using run = await start([{ id: "active" }, aside("active-aside", "active")]);
  expect(run.init).not.toHaveProperty("archiveDeferred");
  expect(run.server["workspaceHub"].archivedDirectoryPayload()).toBeNull();
});

const history = (id: string, offset: number) =>
  Array.from({ length: 20 }, (_, i) => userMessage(`${id}-${i}`, `Message ${i}`, T0 + offset + i));

it.each([
  ["/?ws=archived", "archived"],
  ["/ws?ws=older", "older"],
  ["/ws?ws=missing", "newest-active"],
  ["/ws?tail=1", "newest-active"],
  ["/ws", undefined],
] as const)(
  "sends init, optional transcript tail, and deferred archive on %s",
  async (route, target) => {
    await using run = await start([
      { id: "older", createdAt: T0 + 25, messages: history("older", 25) },
      { id: "newest-active", messages: history("newest-active", 50) },
      { id: "sealed", createdAt: T0 + 100, sealed: true },
      { id: "archived", createdAt: T0 + 200, archivedAt: T0, messages: history("archived", 200) },
      { id: "other-archive", archivedAt: T0 },
    ]);
    const socket = new WebSocket(`ws://127.0.0.1:${run.port}${route}`);
    try {
      const { frames } = await watchClient(socket);
      await vi.waitFor(
        () => expect(frames.some((f) => f.type === "workspaces_archive")).toBe(true),
        { timeout: 3000 },
      );
      const immediateTypes = ["init", ...(target ? ["workspace_messages"] : []), "system_status"];
      expect(frames.slice(0, immediateTypes.length).map((f) => f.type)).toEqual(immediateTypes);
      expect(frames.filter((f) => f.type === "workspace_messages")).toHaveLength(target ? 1 : 0);
      expect(frames[0]).toMatchObject({
        archiveDeferred: true,
        ...(target ? { tailPiggybacked: true } : {}),
      });
      if (!target) expect(frames[0]).not.toHaveProperty("tailPiggybacked");
      if (target) {
        const tail = frames[1] as unknown as WorkspaceMessagesFrame;
        expect(tail.workspaceId).toBe(target);
        expect(tail.messages.map((m) => m.id)).toEqual(
          Array.from({ length: 15 }, (_, i) => `${target}-${i + 5}`),
        );
      }
      const archive = frames
        .slice(immediateTypes.length)
        .find((f) => f.type === "workspaces_archive") as unknown as WorkspacesArchiveFrame;
      expect(ids(archive.workspaces)).toEqual(
        target === "archived" ? ["other-archive"] : ["archived", "other-archive"],
      );
    } finally {
      socket.terminate();
    }
  },
);

it("still sends an empty workspaces_archive completion frame if the last deferred archive disappears before setImmediate", async () => {
  await using run = await start([{ id: "active" }, { id: "vanishing", archivedAt: T0 }]);
  const hub = run.server["workspaceHub"];
  const spy = vi.spyOn(hub, "archivedDirectoryPayload").mockReturnValueOnce(null);
  const socket = new WebSocket(`ws://127.0.0.1:${run.port}/ws?ws=active`);
  try {
    const { frames } = await watchClient(socket);
    await vi.waitFor(() => expect(frames.some((f) => f.type === "workspaces_archive")).toBe(true), {
      timeout: 3000,
    });
    const archive = frames.find(
      (f) => f.type === "workspaces_archive",
    ) as unknown as WorkspacesArchiveFrame;
    expect(archive).toEqual({ type: "workspaces_archive", workspaces: [], asides: [] });
  } finally {
    spy.mockRestore();
    socket.terminate();
  }
});
