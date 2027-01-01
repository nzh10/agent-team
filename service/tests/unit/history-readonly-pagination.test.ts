import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { HistoryDb } from "../../src/workspace/history-db";
import {
  closeHistory,
  historyFile,
  historyOf,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import {
  summarizeHistoryAfter,
  summarizeHistoryAround,
  summarizeHistoryPage,
  summarizeMessages,
} from "../../src/workspace/summary";
import type { Message, WorkspaceState } from "../../src/workspace/types";
import { historyMessage, userMessage } from "./helpers/history";
import { serverDirectories, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

it("matches resident slices in transcript order, including out-of-order timestamps and all cursor ties", () => {
  const db = new HistoryDb(historyFile(testDirectory("history-pages-")));
  try {
    const session = "session";
    db.save(
      session,
      [20, 10, 40, 20, 30, 20, 50, 10].map((ts, i) => userMessage(`m${i}`, `Message ${i}`, ts)),
      "all",
    );
    db.save("other", [userMessage("m0", "Other session", 20)], "all");
    const all = db.load(session);
    db.forget(session);
    const stats = db.cacheStats();
    for (const limit of [0, 1, 2, 3, 4, 20]) {
      expect(db.loadTail(session, limit)).toEqual({
        ...summarizeHistoryPage(all, Infinity, limit),
        hasNewer: false,
      });
      for (const cursor of [0, 10, 20, 25, 50, 60]) {
        expect(db.loadBefore(session, cursor, limit)).toEqual({
          ...summarizeHistoryPage(all, cursor, limit),
          hasNewer: false,
        });
        expect(db.loadAfter(session, cursor, limit)).toEqual({
          ...summarizeHistoryAfter(all, cursor, limit),
          hasMore: false,
        });
      }
      for (const id of [...all.map((m) => m.id), "missing"]) {
        expect(db.loadAround(session, id, limit)).toEqual(summarizeHistoryAround(all, id, limit));
      }
    }
    expect(db.loadTail("missing", 10)).toEqual({ messages: [], hasMore: false, hasNewer: false });
    expect(db.cacheStats()).toEqual(stats);
  } finally {
    db.close();
  }
});

it("serves cold pages, preload, anchored Asides and the turn list without warming or truncating history", async () => {
  const { base, root, web } = serverDirectories("history-cold-server-", (dir) => {
    onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  });
  const now = Date.now();
  const workspaceId = "archive";
  const input = userMessage("input", "First question", now - 5);
  const reply = historyMessage("reply", "First reply", now - 4, {
    replyTo: input.id,
    events: [{ kind: "thinking", content: "Full history detail" }],
  });
  const command = userMessage("command", "/local", now - 3);
  const commandResult = historyMessage("result", "Command result", now - 2, { localCommand: true });
  const last = userMessage("last", "Second question", now - 1);
  const all = [input, reply, command, commandResult, last];
  const asideRows = Array.from({ length: 205 }, (_, i) =>
    userMessage(`aside-${i}`, "Aside", now + i),
  );
  const save = (id: string, messages: Message[], opts: Partial<WorkspaceState> = {}) => {
    saveWorkspace(base, {
      id,
      name: id,
      project: "repo",
      hostId: "local",
      cwd: root,
      agents: [],
      createdAt: now,
      messages,
      ...opts,
    });
  };
  const aside = (anchor: Message) => ({
    parentWorkspaceId: workspaceId,
    anchorMessageId: anchor.id,
    anchor: { messageId: anchor.id, author: "User", content: anchor.content },
    advisors: {},
  });
  save(workspaceId, all, { archivedAt: now });
  save("aside", asideRows, { aside: aside(last) });
  save("archived-aside", [asideRows[0]], { archivedAt: now, aside: aside(reply) });
  closeHistory(base);
  saveIndex(base, [workspaceId, "aside", "archived-aside"]);

  await using running = await startSeededServer(base, web);
  const { server, send, next } = running;
  const ws = server["registry"].root(workspaceId)!;
  const child = server["registry"].aside("aside")!;
  const archivedChild = server["registry"].aside("archived-aside")!;
  child.unloadMessages();
  historyOf(base).forget(child.id);
  const stats = historyOf(base).cacheStats();
  const read = async (opts: object) => {
    send({ type: "load_messages", workspaceId, ...opts });
    return next("workspace_messages");
  };

  const preload = await read({ preload: true, limit: 1 });
  expect(preload).toMatchObject({
    before: null,
    messages: [last],
    hasMore: true,
    hasNewer: false,
    asides: [
      {
        workspaceId: child.id,
        before: null,
        messages: asideRows.slice(-200),
        hasMore: true,
        hasNewer: false,
      },
    ],
  });
  const older = await read({ before: command.timestamp, limit: 1 });
  expect(older).toMatchObject({
    before: command.timestamp,
    messages: summarizeMessages([reply, command]),
    hasMore: true,
  });
  expect(older).not.toHaveProperty("hasNewer");
  expect(older).not.toHaveProperty("asides");
  expect(await read({ around: reply.id, limit: 1 })).toMatchObject({
    around: reply.id,
    messages: summarizeMessages([reply]),
    hasMore: true,
    hasNewer: true,
  });
  const after = await read({ after: commandResult.timestamp, limit: 1 });
  expect(after).toMatchObject({
    after: commandResult.timestamp,
    messages: [commandResult, last],
    hasNewer: false,
  });
  expect(after).not.toHaveProperty("hasMore");

  send({ type: "list_turns", wsId: workspaceId, reqId: "cold-turns" });
  const coldTurns = await next("turns_list");
  expect(coldTurns).toMatchObject({
    wsId: workspaceId,
    reqId: "cold-turns",
    turns: [
      {
        inputId: input.id,
        userPreview: "First question",
        replyId: reply.id,
        agentPreview: "First reply",
        hasAside: true,
      },
      { inputId: last.id, userPreview: "Second question", hasAside: true },
    ],
  });
  for (const room of [ws, child, archivedChild]) {
    expect(room.messagesLoaded).toBe(false);
    expect(room.getMessages()).toEqual([]);
  }
  expect(historyOf(base).cacheStats()).toEqual(stats);

  expect(server["residency"].load(ws)).toBe(true);
  expect(ws.getMessages().map((m) => m.id)).toEqual(all.map((m) => m.id));
  send({ type: "list_turns", wsId: workspaceId, reqId: "resident-turns" });
  expect(await next("turns_list")).toEqual({ ...coldTurns, reqId: "resident-turns" });
  server["residency"].archive(ws, "user");
  expect(ws.messagesLoaded).toBe(false);
  using disk = new DatabaseSync(historyFile(base), { readOnly: true });
  expect(
    disk.prepare("select id from messages where session = ? order by seq").all(workspaceId),
  ).toEqual(all.map(({ id }) => ({ id })));
  expect(historyOf(base).loadMessage(workspaceId, reply.id)).toEqual(reply);
});
