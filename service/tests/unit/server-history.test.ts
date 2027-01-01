import { execFileSync } from "node:child_process";
import * as os from "node:os";
import { decodeMessageBody } from "../../src/workspace/history-db";
import { repoHitsPage } from "../../src/server/palette-search";
// Real Server and history.db, with offline sessions.
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import * as fs from "fs";
import * as path from "node:path";
import {
  connectClient,
  savedAgent,
  serverDirectories,
  startSeededServer,
} from "./helpers/seeded-server";
import { createHash } from "crypto";
import { DatabaseSync } from "node:sqlite";
import type { Message, MessageQuote, WorkspaceState } from "../../src/workspace/types";
import { historyKey } from "../../src/session/acp/capabilities";
import { historyReferences, readHistoryPart } from "../../src/project/history-references";
import { yaatLayout } from "../../src/storage/layout";
import { ProjectStore } from "../../src/project/store";

import type { StreamEvent } from "../../src/session/types";
import { LocalHost } from "../../src/session/host";
import { closeHistory, historyFile, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { FakeSession } from "./fakes";
import { historyMessage, userMessage } from "./helpers/history";
import { initialWorkspace, workspaceFrame, type Frame } from "./helpers/workspace-test-frames";

beforeEach(() => {
  for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"])
    vi.stubEnv(key, undefined);
});

function useFakeSessions() {
  vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(
    (_id, config) => new FakeSession(config),
  );
  vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation(
    (_id, state) => new FakeSession(state.config),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// Recent, or the sweep at start archives them.
const T0 = Date.now() - 60_000;
const msg = (id: string, content: string, offset: number, over: Partial<Message> = {}) =>
  historyMessage(id, content, T0 + offset, { agentId: "a-1", ...over });
const userMsg = (id: string, content: string, offset: number) =>
  userMessage(id, content, T0 + offset);

function seed(workspaces: Array<{ state: WorkspaceState; messages: Message[] }>) {
  const home = process.env.HOME;
  const { base, root, web } = serverDirectories("agent-team-server-history-", (dir) => {
    onTestFinished(() => {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
  });
  for (const { state, messages } of workspaces)
    saveWorkspace(base, { ...state, cwd: root, messages });
  closeHistory(base);
  saveIndex(
    base,
    workspaces.map(({ state }) => state.id),
  );
  return { base, root, web };
}

const ws = (id: string, messages: Message[], archivedAt: number | null = null) => ({
  state: {
    id,
    name: id,
    project: "repo",
    hostId: "local",
    cwd: "",
    agents: [savedAgent("a-1", "A", "")],
    createdAt: T0,
    archivedAt,
  } as WorkspaceState,
  messages,
});

async function start({ base, web }: { base: string; web: string }) {
  const running = await startSeededServer(base, web);
  const { server, send, next, frames } = running;
  const search = async (query: string) => {
    send({ type: "search", query });
    const result = await next("search_results");
    expect(result.query).toBe(query);
    const hits = result.hits as { workspaceId: string; messageId: string }[];
    return hits.map((h) => `${h.workspaceId}/${h.messageId}`);
  };
  const live = (id = "ws-a") => server["registry"].root(id)!;
  const session = (id?: string) => live(id).agents.get("a-1")!.session as FakeSession;
  const open = (workspaceId = "ws-a") => send({ type: "load_messages", workspaceId });
  const messages = async () => (await next("workspace_messages")).messages as Message[];
  const wait = (matches: (frame: Frame) => boolean, after = 0) =>
    vi.waitFor(
      () => {
        const frame = frames.slice(after).find(matches);
        if (!frame) throw new Error("Missing expected server frame");
        return frame;
      },
      { timeout: 3000 },
    );
  return { ...running, search, live, session, open, messages, wait };
}

const initialAgent = (frames: Frame[], workspaceId: string) =>
  initialWorkspace(frames, workspaceId).agents[0];

function rows(base: string, session: string): Message[] {
  using db = new DatabaseSync(historyFile(base), { readOnly: true });
  return db
    .prepare("select body from messages where session = ? order by seq")
    .all(session)
    .map(({ body }) => JSON.parse(decodeMessageBody(body as string | Uint8Array)) as Message);
}

// Bypass save() to reproduce a streaming or torn row left on disk.
function insertSavedRow(base: string, message: Message, body: string, seq: number) {
  using db = new DatabaseSync(historyFile(base));
  const hash = createHash("sha1").update(body).digest("base64");
  db.prepare("insert into messages values ('ws-a', ?, ?, ?, ?, ?, ?, ?)").run(
    message.id,
    seq,
    message.timestamp,
    message.kind,
    message.status,
    hash,
    body,
  );
}

const occupancy = { tokens: 96_000, window: 1_000_000 };
const firstTurn = [userMsg("u1", "first", 1000), msg("a1", "reply", 1001, { context: occupancy })];

const sourceReply = "First line\nSecond line";
const messageId = "quoted";
const quotedPrompt = (from: string) => `[Quoted from ${from}]:\n${sourceReply}\n\nFollow up`;
const quoteRef = (fromAgent: string, fromAvatar: string, workspaceId?: string) => ({
  messageId,
  preview: sourceReply,
  fromAgent,
  fromAvatar,
  ...(workspaceId && { workspaceId }),
});

type Running = Awaited<ReturnType<typeof start>>;
async function sendQuote({ send, next }: Running, overrides: Partial<MessageQuote>) {
  const quote = { messageId, agentId: "a-1", content: sourceReply, ...overrides };
  send({ type: "send_message", workspaceId: "ws-a", content: "Follow up", quote });
  return (await next("new_message")).message as Message;
}

function seedMemory(workspaces: ReturnType<typeof ws>[]) {
  const fixture = seed(workspaces);
  fs.appendFileSync(yaatLayout(fixture.base).configFile, "\n[memory]\nenabled = true\n");
  return fixture;
}

it("searches only active local memory cards in All and honors terms and exclusions", async () => {
  await using running = await start(seedMemory([ws("ws-a", firstTurn)]));
  const store = running.server["memory"]!.store;
  const card = store.createCard({
    track: "fact",
    content: "Matrix diagonal",
    scopeCondition: "矩阵",
    durability: "temporary",
  });
  const gone = store.createCard({ track: "fact", content: "Matrix retired 矩阵" });
  store.patchCard(gone.id, { status: "archived" });
  store.createCard({ track: "fact", content: "Matrix excluded 矩阵" });
  running.send({ type: "search", palette: true, query: "Matrix 矩阵 -excluded" });
  expect((await running.next("search_results")).hits).toMatchObject([
    {
      kind: "memory",
      targetId: card.id,
      memory: {
        content: card.content,
        scopeCondition: "矩阵",
        track: "fact",
        durability: "temporary",
      },
    },
  ]);
  running.send({ type: "search", palette: true, query: "Matrix", scope: { workspaceId: "ws-a" } });
  expect((await running.next("search_results")).hits).toEqual([]);
});

it("keeps token summaries available without opening memory or capturing queued input by default", async () => {
  useFakeSessions();
  const chat = ws("ws-a", firstTurn);
  const model = "openai-codex/gpt-6-astra";
  chat.state.agents[0].model = model;
  Object.assign(chat.state.agents[0].session.config, { backend: "pi", model });
  const empty = ws("empty", []);
  empty.state.agents = [];
  const fixture = seed([chat, empty]);
  const layout = yaatLayout(fixture.base);
  await using running = await start(fixture);
  const url = `http://127.0.0.1:${running.port}/api/memory/`;
  for (const [route, method] of [
    ["stats", "GET"],
    ["embedder/download", "POST"],
    ["sessions/ws-a/trace", "GET"],
  ]) {
    const res = await fetch(url + route, { method });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Memory is disabled in config", disabled: true });
  }
  const summary = async (id: string): Promise<unknown> => {
    const response = await fetch(url + "session-summary?workspaceId=" + id);
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await summary("ws-a")).toMatchObject({
    memoryEnabled: false,
    selectedAgentId: "a-1",
    agents: [{ agentId: "a-1", liveContext: occupancy }],
  });
  expect(await summary("empty")).toMatchObject({
    memoryEnabled: false,
    selectedAgentId: null,
    agents: [],
  });
  const session = running.session();
  expect(session.panelTools).toBeDefined();
  expect(session.panelTools?.memory).toBeUndefined();
  expect(session.panelTools?.tools.filter((tool) => tool.name.startsWith("memory_")) ?? []).toEqual(
    [],
  );
  const delivered = "Remember that I prefer short reviews.";
  running.send({
    type: "send_message",
    workspaceId: "ws-a",
    content: delivered,
    authoredStart: 0,
    sourceTz: "UTC",
  });
  await running.next("new_message");
  await vi.waitFor(() => expect(session.sent).toEqual([delivered]));
  const content = "Remember that I prefer blue.";
  running.send({
    type: "send_message",
    workspaceId: "ws-a",
    content,
    authoredStart: 0,
    sourceTz: "UTC",
  });
  await running.wait((f) => f.type === "new_message" && (f.message as Message).content === content);
  const draft = running.live().messages.find((message) => message.content === content);
  expect(draft).toMatchObject({ content, status: "queued" });
  expect(draft).not.toHaveProperty("pendingSubmission");
  expect(fs.existsSync(layout.memoryFile)).toBe(false);
  expect(fs.existsSync(layout.memorySettingsFile)).toBe(false);
});

it("ignores unavailable memory storage when explicitly disabled", async () => {
  const fixture = seed([ws("ws-a", [])]);
  const layout = yaatLayout(fixture.base);
  fs.appendFileSync(layout.configFile, "\n[memory]\nenabled = false\n");
  fs.mkdirSync(layout.memoryFile, { recursive: true });
  fs.mkdirSync(layout.memorySettingsFile);
  await using running = await start(fixture);
  expect(running.live().id).toBe("ws-a");
});

it("applies TOML retrieval defaults on restart without copying them into saved settings", async () => {
  const fixture = seedMemory([ws("ws-a", [])]);
  const layout = yaatLayout(fixture.base);
  {
    await using running = await start(fixture);
    await running.server["memory"]!.updateSettings({
      embedderMode: "fts-only",
      retrieval: { maxCards: 4 },
    });
  }
  fs.appendFileSync(
    layout.configFile,
    "max_cards=2\nbudget_chars=500\nmin_score=0\nmmr_lambda=0.6\nfact_recency_half_life_days=30\n",
  );
  {
    await using running = await start(fixture);
    const url = `http://127.0.0.1:${running.port}/api/memory/`;
    expect(await (await fetch(url + "session-summary?workspaceId=ws-a")).json()).toMatchObject({
      memoryEnabled: true,
    });
    const memory = running.server["memory"]!;
    const updated = await memory.updateSettings({ retrieval: { layout: "prefix" } });
    expect(updated.settings.retrieval).toMatchObject({
      maxCards: 2,
      budgetChars: 500,
      minScoreHybrid: 0,
      minScoreFts: 0,
      mmrLambda: 0.6,
      factRecencyHalfLifeDays: 30,
      layout: "prefix",
    });
    expect(JSON.parse(fs.readFileSync(layout.memorySettingsFile, "utf8"))).toMatchObject({
      retrieval: { maxCards: 4 },
    });
    const asOf = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    memory.createCard({ track: "fact", content: "Blue wallpaper", asOf });
    const search = await memory.searchSandbox({ lastUserTurn: "wallpaper" });
    expect(search.meta).toMatchObject({ maxCards: 2, budgetChars: 500 });
    // The date has day precision, so the card is 30 to 31 days old.
    expect(search.hits[0].recencyBoost).toBeLessThanOrEqual(0.03);
    expect(search.hits[0].recencyBoost).toBeGreaterThan(0.029);
    await memory.updateSettings({ retrieval: { maxCards: 1 } });
    expect(memory.getSettings().settings.retrieval.maxCards).toBe(1);
  }
  await using running = await start(fixture);
  expect(running.server["memory"]!.getSettings().settings.retrieval.maxCards).toBe(2);
});

it("preserves owner memory access across same-session switches to and from ACP", async () => {
  useFakeSessions();
  const chat = ws("ws-a", []);
  const model = "antigravity-acp/gemini-3-pro";
  const agent = chat.state.agents[0];
  agent.model = model;
  Object.assign(agent.session.config, { backend: "pi", model });
  await using running = await start(seedMemory([chat]));
  const session = running.session();
  expect(session.getState().config.backend).toBe("pi");
  session.setModel("openai-codex/gpt-6-astra", undefined, false);
  const tool = session.projectTool("memory_search");
  expect(tool).toBeDefined();
  expect(await tool.handler({ query: "blue" })).toBe("No matching memories.");
  session.setModel(model, undefined, false);
  running.server["memory"]!.createCard({ track: "behavior", content: "Use blue ink" });
  expect(await tool.handler({ query: "blue" })).toContain("Use blue ink");
});

it("keeps a block local to the same workspace agent across server restore", async () => {
  const epoch = "codex:retained";
  const plan = { kind: "plan", compacted: false, availableTokens: 2048, epoch } as const;
  const fixture = seedMemory([ws("ws-a", []), ws("ws-b", [])]);
  {
    await using running = await start(fixture);
    const memory = running.server["memory"]!;
    memory.createCard({
      id: "core",
      alwaysOnCore: true,
      track: "behavior",
      content: "Keep changes small.",
    });
    const request = running.server["projects"].toolsFor(running.live(), "a-1").memory!;
    const first = await request(plan, "a-1");
    expect(first?.prefix).toContain("Keep changes small.");
    await request({ kind: "delivered", traceId: first!.traceId, epoch, injected: true }, "a-1");
    memory.recall.block("ws-a", "a-1", "core");
  }
  await using running = await start(fixture);
  const memory = running.server["memory"]!;
  const request = running.server["projects"].toolsFor(running.live(), "a-1").memory!;
  expect((await request(plan, "a-1"))?.tail).toContain(
    "[Memory Revoked #core — ignore previous v1]",
  );
  expect(memory.recall.trace("ws-a", "a-1")).toMatchObject({ blockedIds: ["core"], core: [] });
  expect(memory.recall.trace("ws-b", "a-1")).toMatchObject({
    blockedIds: [],
    core: [{ id: "core", version: 1 }],
  });
});

it.each(["pi", "codex"])(
  "keeps cancelled drafts out of extraction and the %s memory plan",
  async (backend) => {
    useFakeSessions();
    vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", undefined);
    const chat = ws("ws-a", []);
    const model = backend === "pi" ? "openai-codex/gpt-6-astra" : "gpt-6-astra";
    chat.state.agents[0].model = model;
    Object.assign(chat.state.agents[0].session.config, { backend, model });
    await using running = await start(seedMemory([chat]));
    const memory = running.server["memory"]!;
    const session = running.session();
    const submit = async (content: string) => {
      const after = running.frames.length;
      running.send({
        type: "send_message",
        workspaceId: "ws-a",
        content,
        authoredStart: 0,
        sourceTz: "UTC",
      });
      const frame = await running.wait(
        (f) => f.type === "new_message" && (f.message as Message).content === content,
        after,
      );
      return frame.message as Message;
    };
    session.isRunning = true;
    const draft = await submit("Remember that my preferred color is red.");
    expect(draft.status).toBe("queued");
    expect(draft).not.toHaveProperty("pendingSubmission");
    running.send({
      type: "cancel_queued",
      workspaceId: "ws-a",
      messageId: draft.id,
      requestId: "cancel",
    });
    expect(await running.next("cancel_queued_result")).toMatchObject({ cancelled: true });
    expect.soft(memory.store.getWatermark("extract:ws-a")).toBeNull();
    session.isRunning = false;
    const blue = await submit("Remember that my preferred color is blue.");
    await vi.waitFor(() => expect(memory.store.getWatermark("extract:ws-a")).toBe(blue.id));
    expect(session.sent).toEqual([blue.content]);
    expect
      .soft(memory.listCards().cards.map((c) => c.content))
      .toEqual(["my preferred color is blue."]);
    const plan = await session.panelTools!.memory!(
      {
        kind: "plan",
        compacted: false,
        availableTokens: 2048,
      },
      "a-1",
    );
    expect(plan?.tail).toContain("blue");
    expect(plan?.tail).not.toContain("red.");
  },
);

it("extracts only delivered composer prose and advances a per-session cursor on abstention", async () => {
  useFakeSessions();
  vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", undefined);
  await using running = await start(seedMemory([ws("ws-a", [])]));
  const memory = running.server["memory"]!;
  const prefix = "> Remember that I prefer red.\n\n";
  const submit = async (text: string) => {
    running.session().isRunning = false;
    const after = running.frames.length;
    running.send({
      type: "send_message",
      workspaceId: "ws-a",
      content: prefix + text,
      authoredStart: prefix.length,
      sourceTz: "Asia/Shanghai",
      quote: { messageId, agentId: "a-1", content: "Remember that I prefer blue." },
    });
    const frame = await running.wait(
      (f) =>
        f.type === "new_message" &&
        (f.message as Message).kind === "user" &&
        (f.message as Message).content === prefix + text,
      after,
    );
    const msg = frame.message as Message;
    await vi.waitFor(() => expect(memory.store.getWatermark("extract:ws-a")).toBe(msg.id));
    return msg;
  };
  const first = await submit("@A 请记住：以后用中文回答");
  const [card] = memory.listCards().cards;
  expect(memory.getCardDetail(card.id)).toMatchObject({
    content: "以后用中文回答",
    origin: "extracted",
    protected: false,
    alwaysOnCore: false,
    sourceSentAt: new Date(first.timestamp).toISOString(),
    sourceTz: "Asia/Shanghai",
    lineage: [{ sourceId: `ws-a/${first.id}` }],
  });
  memory.patchCard(card.id, { protected: true });
  await submit("请记住：以后用中文回答");
  await submit("> Remember that I prefer green.");
  await submit("Review this.");
  expect(memory.listCards().cards).toMatchObject([{ id: card.id, protected: true }]);
  expect(memory.store.getWatermark("extract:ws-b")).toBeNull();
});

it("keeps archived cross-session provenance and display author across queued dispatch and reload", async () => {
  useFakeSessions();
  const quoted = msg(messageId, sourceReply, 1000);
  const source = ws("ws-b", [quoted], 5);
  source.state.name = 'Source\r\n"session"';
  Object.assign(source.state.agents[0], { name: "Source Preset", avatar: "🤖" });
  const fixture = seed([ws("ws-a", []), source]);
  const cwd = path.join(fixture.root, "worktree");
  fs.mkdirSync(cwd);
  const project = new ProjectStore(fixture.base).create("Source\u0085Project", fixture.root);
  source.state.projectLink = { projectId: project.id, role: "worker" };
  saveWorkspace(fixture.base, { ...source.state, cwd });
  const forwardRef = quoteRef("Source Preset", "🤖", "ws-b");
  const from = `another session "Source \\"session\\"" (project: Source Project, cwd: ${cwd} branch)`;
  const prompt = quotedPrompt(from);
  let inputId: string;
  {
    await using running = await start(fixture);
    const archived = running.live("ws-b");
    expect(archived.messagesLoaded).toBe(false);
    expect(running.live().cwd).toBe(fixture.root);
    archived.cwd += "\u2029branch";
    const session = running.session();
    session.isRunning = true;
    const live = await sendQuote(running, { workspaceId: "ws-b" });
    expect(live).toMatchObject({ status: "queued", forwardRef });
    inputId = live.id;
    const saved = rows(fixture.base, "ws-a").find((m) => m.id === inputId);
    expect(saved?.queuedEnvelope?.text).toBe(prompt);
    expect(archived.messagesLoaded).toBe(false);
    expect(session.sent).toEqual([]);
  }
  await using fresh = await start(fixture);
  await vi.waitFor(() => expect(fresh.session().sent).toEqual([prompt]));
  fresh.open();
  const sent = (await fresh.messages()).find((m) => m.id === inputId);
  expect(sent).toMatchObject({ status: "done", forwardRef });
});

it("separates quote provenance from the author for standalone, missing and local sources", async () => {
  useFakeSessions();
  const source = ws("ws-b", []);
  source.state.agents[0].name = "B";
  const quoted = msg(messageId, sourceReply, 1000);
  await using running = await start(seed([ws("ws-a", [quoted]), source]));
  running.session().isRunning = true;
  const known = { workspaceId: "ws-b" };
  const standby = `another session "ws-b" (cwd: ${running.live("ws-b").cwd})`;
  const from = { workspaceId: "lead", name: "L", role: "lead" } as const;
  const missing = { workspaceId: "ws-deleted\nspoof" };
  const cases: [Partial<MessageQuote>, string, string, string][] = [
    [known, standby, "B", "A"],
    [{ ...known, agentId: "removed" }, standby, "ws-b", "◆"],
    [{ ...known, agentId: null }, standby, "User", "👤"],
    [{ ...known, agentId: null, from }, standby, "Lead", "◆"],
    [missing, "another session (ws-deleted spoof)", "Another session", "◆"],
    [{ agentId: "stale" }, "A", "A", "A"],
    [{ workspaceId: "ws-a" }, "A", "A", "A"],
  ];
  for (const [quote, provenance, author, avatar] of cases) {
    const live = await sendQuote(running, quote);
    const source = quote.workspaceId === "ws-a" ? undefined : quote.workspaceId;
    expect(live.forwardRef).toStrictEqual(quoteRef(author, avatar, source));
    const saved = running.live().findMessage(live.id);
    expect(saved?.queuedEnvelope?.text).toBe(quotedPrompt(provenance));
  }
});

describe("a real server saving histories", () => {
  it("persists a cleared failure after external resumption", async () => {
    useFakeSessions();
    const w = ws("ws-a", [userMsg("u1", "previous turn", 1000)]);
    w.state.attention = { unread: 1, lastResult: "failed", awaitsUser: false };
    const fixture = seed([w]);
    {
      await using server = await start(fixture);
      const session = server.session();
      session.isRunning = true;
      session.emit("event", { kind: "text_delta", content: "resuming externally" });
      const update = await server.wait(workspaceFrame("workspace_attention", "ws-a"));
      expect(update.unread).toBe(1);
      expect(update).not.toHaveProperty("lastResult");
    }
    await using fresh = await start(fixture);
    const restored = initialWorkspace(fresh.frames, "ws-a");
    expect(restored).toMatchObject({ unread: 1 });
    expect(restored).not.toHaveProperty("lastResult");
  });

  it("routes late enrichment to an unloaded owner and restores the authoritative trace", async () => {
    useFakeSessions();
    const owner = { workspaceId: "ws-a", messageId: "owner", taskId: "child" };
    const { workspaceId, messageId, taskId } = owner;
    const toolUseId = "tool";
    const seeded = seed([
      ws(workspaceId, [
        msg(messageId, "before after", 1000, {
          events: [{ kind: "tool_use", content: "call", toolUseId, contentOffset: 6 }],
        }),
      ]),
    ]);
    const card = { taskId, description: "review" };
    const events: StreamEvent[] = [{ kind: "text", content: "authoritative child output" }];
    const metadata = {
      model: "provider/model",
      effort: "high",
      durationMs: 500,
      summary: "final summary",
    };
    const shape = { ...metadata, taskId, transcriptRevision: 3, eventCount: 1 };
    {
      await using server = await start(seeded);
      const { frames } = server;
      const workspace = server.live(workspaceId);
      const session = server.session(workspaceId);
      const emit = (kind: StreamEvent["kind"], subagent?: StreamEvent["subagent"], extra = {}) =>
        session.emit("event", { kind, content: "", subagent, ...extra });
      emit("text_delta", undefined, { content: "Unrelated current turn" });
      emit("subagent_start", { ...card, status: "queued" }, { toolUseId });
      emit("subagent_progress", { ...card, status: "running" });
      expect(workspace.messages[0].events?.[1].subagent?.status).toBe("running");
      const stale = [{ kind: "text", content: "stale" }] as const;
      emit("subagent_done", { ...card, status: "partial", events: [...stale] });
      emit("result");
      emit("subagent_enrichment", { ...card, durationMs: 300 });
      workspace.unloadMessages();
      emit("subagent_enrichment", { ...card, ...metadata, events });
      const revision = (f: Frame) =>
        (f.event as StreamEvent | undefined)?.subagent?.transcriptRevision;
      const last = await server.wait((f) => f.type === "stream_event" && revision(f) === 3);
      const children = frames.filter(
        (f) => f.type === "stream_event" && (f.event as StreamEvent).kind.startsWith("subagent_"),
      );
      const stages = ["start", "progress", "done", "enrichment", "enrichment"];
      expect(children.map((f) => f.messageId)).toEqual(stages.map(() => messageId));
      expect(children.map((f) => (f.event as StreamEvent).kind)).toEqual(
        stages.map((stage) => `subagent_${stage}`),
      );
      expect(children[0].event).toMatchObject({ contentOffset: 6 });
      expect(children[3].event).toMatchObject({
        subagent: { transcriptRevision: 2, durationMs: 300 },
      });
      const finalCard = (last.event as StreamEvent).subagent;
      expect(finalCard).toMatchObject(shape);
      expect(finalCard).not.toHaveProperty("events");
    }
    await using server = await start(seeded);
    const { send, next, open, messages } = server;
    open(workspaceId);
    send({ type: "load_message_details", workspaceId, messageId });
    send({ type: "load_subagent_trace", requestId: 17, limit: 1, ...owner });
    const reply = (await messages()).find((m) => m.id === messageId)!;
    const details = (await next("message_details")).events as StreamEvent[];
    for (const projection of [reply.events!, details]) {
      expect(projection.map((e) => e.kind)).toEqual([
        "tool_use",
        "subagent_start",
        "subagent_done",
      ]);
      for (const { subagent } of projection.slice(1))
        expect(subagent).toMatchObject({ ...card, ...shape, status: "partial" });
    }
    const trace = await next("subagent_trace_page");
    expect(trace).toMatchObject({ events, requestId: 17, totalEvents: 1, revision: 3 });
  });

  it("identifies the author of a search hit from an unloaded session", async () => {
    const room = ws("ws-a", [msg("answer", "needle", 1, { agentId: "a-2" })], 5);
    room.state.agents.push({ ...savedAgent("a-2", "A", ""), isDefault: false });
    await using server = await start(seed([room]));
    server.send({ type: "search", query: "needle", palette: true });
    const frame = await server.next("search_results");
    expect(frame.hits).toMatchObject([{ messageId: "answer", agentId: "a-2" }]);
  });

  it("writes and indexes a turn a restart cut short on startup", async () => {
    const seeded = seed([
      ws("ws-a", [userMsg("u1", "hello", 1000)]),
      ws("ws-b", [msg("b1", "a narwhal in the archive", 900)], 5),
    ]);
    const { base } = seeded;
    const cut = msg("a1", "half an answer about quokkas", 1001, { status: "streaming" });
    insertSavedRow(base, cut, JSON.stringify(cut), 2);
    await using server = await start(seeded);
    const saved = rows(base, "ws-a").find((m) => m.id === "a1")!;
    expect(saved).toMatchObject({
      status: "done",
      content: "half an answer about quokkas\n\n*\\[interrupted\\]*",
    });
    expect(await server.search("quokkas")).toEqual(["ws-a/a1"]);
    expect(await server.search("NARWHAL")).toEqual(["ws-b/b1"]);
  });

  it("never saves an empty history over one it could not read", async () => {
    const seeded = seed([ws("ws-a", [msg("a1", "kept", 1000)])]);
    const { base } = seeded;
    insertSavedRow(base, msg("a2", "", 2000), '{"id":"a2","cont', 99);
    await (await start(seeded)).stop();
    using saved = new DatabaseSync(historyFile(base), { readOnly: true });
    expect(
      saved.prepare("select id from messages where session = 'ws-a' order by seq").all(),
    ).toEqual([{ id: "a1" }, { id: "a2" }]);
  });

  it("refuses to clear while working; clearing while waiting converges with a fresh client", async () => {
    useFakeSessions();
    await using server = await start(seed([ws("ws-a", firstTurn)]));
    const { port, frames, send, live, wait } = server;
    const workspace = live();
    const session = server.session();
    expect(initialAgent(frames, "ws-a").context).toEqual(occupancy);
    session.isRunning = true;
    expect(workspace.clearContext("a-1")).toBe(false);
    expect(workspace.getInfo(false).agents[0].context).toEqual(occupancy);
    session.isRunning = false;
    session.emit("runState", "waiting");
    expect(workspace.isIdle).toBe(false);
    const update = workspaceFrame("agent_updated", "ws-a");
    await wait((f) => update(f) && (f.agent as { state?: string }).state === "waiting");
    const before = frames.length;
    send({ type: "clear_context", workspaceId: "ws-a", agentId: "a-1" });
    const cleared = await wait(update, before);
    expect(cleared.agent).toMatchObject({ state: "waiting", busy: false });
    expect(cleared.agent).not.toHaveProperty("context");
    const note = await wait(workspaceFrame("new_message", "ws-a"), before);
    expect(note.message).not.toHaveProperty("context");
    expect(initialAgent((await connectClient(port)).frames, "ws-a")).toEqual(cleared.agent);
  });

  it("previews the full reply and its own input in one frame without loading an archive", async () => {
    const answer = "long answer ".repeat(1500);
    const history = [
      userMsg("u1", "original", 1000),
      userMsg("u2", "another question", 1001),
      msg("a1", answer, 1002, { replyTo: "u1" }),
      msg("a2", "unlinked", 1003),
      msg("a3", "missing input", 1004, { replyTo: "missing" }),
    ];
    await using server = await start(seed([ws("ws-a", history), ws("old", history, T0)]));
    for (const workspaceId of ["old", "ws-a"]) {
      const peek = async (around: string) => {
        server.send({ type: "load_messages", workspaceId, around, peek: true, limit: 1 });
        const frame = await server.next("workspace_messages");
        expect(frame).toMatchObject({ workspaceId, around, peek: true });
        return frame.messages as Message[];
      };
      expect(await peek("a1")).toMatchObject([
        { id: "u1", content: "original" },
        { id: "a1", content: answer },
      ]);
      expect((await peek("a2")).map((m) => m.id)).toEqual(["u2", "a2"]);
      expect((await peek("a3")).map((m) => m.id)).toEqual(["a3"]);
      expect((await peek("u2")).map((m) => m.id)).toEqual(["u2"]);
      expect(await peek("gone")).toEqual([]);
    }
    expect(server.live("old").messagesLoaded).toBe(false);
  });

  it("pages anchored windows via around/after without loading intermediate history", async () => {
    const all: Message[] = [];
    for (let i = 0; i < 60; i++) {
      // Include a timestamp tie between user and assistant on turn 15.
      const ts = i === 15 ? 5000 : 1000 + i * 2;
      all.push(userMsg(`u${i}`, `Question ${i}`, ts));
      all.push(msg(`a${i}`, `Answer ${i}`, i === 15 ? 5000 : ts + 1, { replyTo: `u${i}` }));
    }
    await using server = await start(seed([ws("ws-a", all)]));
    const { frames, send, next } = server;
    const init = frames.find((f) => f.type === "init");
    expect(init?.historyWindow).toBe(true);

    // Jump directly around turn 10 with a 10-message window.
    send({ type: "load_messages", workspaceId: "ws-a", around: "u10", limit: 10 });
    const centered = await next("workspace_messages");
    const centeredMsgs = centered.messages as Message[];
    expect(centered.around).toBe("u10");
    expect(centered.hasMore).toBe(true);
    expect(centered.hasNewer).toBe(true);
    expect(centeredMsgs).toHaveLength(10);
    expect(centeredMsgs.map((m) => m.id)).toContain("u10");

    // Page forward past the timestamp tie at turn 15.
    const lastTs = centeredMsgs.at(-1)!.timestamp;
    send({ type: "load_messages", workspaceId: "ws-a", after: lastTs, limit: 20 });
    const forward = await next("workspace_messages");
    const forwardMsgs = forward.messages as Message[];
    expect(forward.after).toBe(lastTs);
    expect(forward.hasNewer).toBe(true);
    expect(forwardMsgs.map((m) => m.id)).toContain("u15");
    expect(forwardMsgs.map((m) => m.id)).toContain("a15");

    // Page forward to the live tail clears hasNewer.
    const tailAfter = all[all.length - 6].timestamp;
    send({ type: "load_messages", workspaceId: "ws-a", after: tailAfter, limit: 20 });
    const toTail = await next("workspace_messages");
    expect(toTail.hasNewer).toBe(false);
    expect((toTail.messages as Message[]).at(-1)?.id).toBe("a59");
  });

  it("includes lastPreview across restart", async () => {
    const fixture = seed([
      ws("ws-a", [
        userMsg("u1", "Check memory usage", 1000),
        msg("a1", "Memory looks clean.", 1001),
      ]),
      ws("waiting", [
        msg("old", "Earlier answer", 1100),
        userMsg("latest", "One more question", 1101),
      ]),
    ]);
    await using server = await start(fixture);
    expect(initialWorkspace(server.frames, "ws-a")).toMatchObject({
      messages: [],
      lastPreview: "Memory looks clean.",
      lastExchange: {
        kind: "agent",
        id: "a1",
        agentId: "a-1",
        prompt: { id: "u1", text: "Check memory usage" },
      },
    });
    expect(initialWorkspace(server.frames, "waiting")).toMatchObject({
      messages: [],
      lastPreview: "One more question",
      lastExchange: { kind: "user", id: "latest" },
    });
  });

  it("separates local_bash from subagents in init turnProgress", async () => {
    useFakeSessions();
    const fixture = seed([
      ws("ws-a", [
        userMsg("u1", "Check memory usage", 1000),
        msg("a1", "Memory looks clean.", 1001),
      ]),
    ]);
    await using server = await start(fixture);
    const session = server.session("ws-a");
    Object.assign(session, {
      backgroundTaskList: [
        { id: "bg-1", type: "local_bash", description: "npm test", since: Date.now() },
        { id: "sa-2", type: "local_agent", description: "scout", since: Date.now() },
      ],
    });
    session.emit("runState", "waiting");
    const waitingClient = await connectClient(server.port);
    expect(initialWorkspace(waitingClient.frames, "ws-a").agents[0].turnProgress).toMatchObject({
      subagentCount: 1,
      subagentLabel: "scout",
      backgroundCount: 1,
      backgroundLabel: "npm test",
    });
  });

  it("ranks active-project and boundary file hits before the 20-hit cap, honors OR/-exclude/from:, and paginates deterministically", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yaat-palette-rank-"));
    onTestFinished(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const makeProj = (id: string, name: string, files: string[]) => {
      const root = path.join(tmp, id);
      fs.mkdirSync(root, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: root });
      for (const rel of files) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, "hello\n");
      }
      return { id, name, root, leadWorkspaceId: `ws-${id}`, createdAt: 1 };
    };
    const projA = makeProj(
      "a",
      "Noisy A",
      Array.from({ length: 16 }, (_, i) => `primitives/f-${i}.ts`),
    );
    const projB = makeProj(
      "b",
      "Noisy B",
      Array.from({ length: 16 }, (_, i) => `commitments/i-${i}.ts`),
    );
    const active = makeProj("active", "Active", ["MIT-LICENSE.md", "primitives/other.ts"]);
    fs.writeFileSync(
      path.join(active.root, "code.ts"),
      [
        "needle skip 1",
        "needle skip 2",
        "needle skip 3",
        "needle skip 4",
        "needle valid 5",
        `needle ${"x".repeat(220)} skip-far`,
      ].join("\n") + "\n",
    );
    const projects = [projA, projB, active];
    const run = async (query: string) =>
      (
        await repoHitsPage({ projects, query }, new AbortController().signal, {
          activeProjectId: "active",
        })
      ).hits;

    // Active-project basename match beats 32 mid-word directory hits before the 20-hit cap.
    const mitFiles = (await run("MIT")).filter((h) => h.kind === "file");
    expect(mitFiles).toHaveLength(20);
    expect(mitFiles[0]).toMatchObject({ projectId: "active", path: "MIT-LICENSE.md" });

    // OR evaluates all clauses; code -exclude runs on full lines; from: suppresses repo hits.
    expect((await run("nonexistent OR MIT-LICENSE")).some((h) => h.path === "MIT-LICENSE.md")).toBe(
      true,
    );
    expect((await run("needle -skip")).filter((h) => h.kind === "code").map((h) => h.line)).toEqual(
      [5],
    );
    expect(
      (await run("code.ts valid")).filter((h) => h.kind === "code").map((h) => h.line),
    ).toEqual([5]);
    expect(await run("from:Laffey MIT")).toEqual([]);

    // Reversed project input order still produces identical pagination order.
    const key = (h: { projectId?: string; path?: string; line?: number }) =>
      `${h.projectId}:${h.path}:${h.line}`;
    const fwd = await repoHitsPage(
      { projects: [projA, projB], query: "hello" },
      new AbortController().signal,
    );
    const rev = await repoHitsPage(
      { projects: [projB, projA], query: "hello" },
      new AbortController().signal,
    );
    expect(fwd.hits.map(key)).toEqual(rev.hits.map(key));
  });

  it("returns file and code matches past the 200th result of one repository", async () => {
    const { root } = seed([]);
    execFileSync("git", ["init", "-q"], { cwd: root });
    const filenames = Array.from({ length: 221 }, (_, i) => `needle-${100 + i}.txt`);
    for (const name of filenames) fs.writeFileSync(path.join(root, name), "");
    fs.writeFileSync(
      path.join(root, "code.txt"),
      "needle" +
        "x".repeat(1_100_000) +
        "\n" +
        "needle\n".repeat(220) +
        "x".repeat(450) +
        " needle\n",
    );
    const projects = [{ id: "repo", name: "Repo", root, leadWorkspaceId: "ws", createdAt: 1 }];
    for (const offset of [180, 200, 220, 240]) {
      const page = await repoHitsPage({ projects, query: "needle" }, new AbortController().signal, {
        offset,
      });
      const expected = filenames.slice(offset, offset + 20);
      expect(page.more, `offset ${offset}`).toBe(offset + 20 < filenames.length);
      expect(page.hits.filter((h) => h.kind === "file").map((h) => h.path)).toEqual(expected);
      expect(page.hits.filter((h) => h.kind === "code").map((h) => [h.path, h.line])).toEqual(
        expected.map((_, i) => ["code.txt", offset + i + 2]),
      );
    }
  });

  it("supersedes pending searches and continues note-only results past the first page", async () => {
    const lead = ws("ws-lead", []);
    const fixture = seed([lead]);
    const store = new ProjectStore(fixture.base);
    const project = store.create("Core Library", fixture.root);
    store.save({ ...project, lead: { hostId: "local", workspaceId: lead.state.id } });
    saveWorkspace(fixture.base, {
      ...lead.state,
      cwd: fixture.root,
      projectLink: { projectId: project.id, role: "lead" },
    });
    for (let i = 0; i < 24; i++)
      fs.writeFileSync(path.join(store.notesDir(project.id), `note-${i}.md`), "design module");
    execFileSync("git", ["init", "-q"], { cwd: fixture.root });
    fs.writeFileSync(path.join(fixture.root, "modules.txt"), "notes");
    await using running = await start(fixture);
    const wire = running.server["transcript"];
    const client = {};
    const responses: unknown[] = [];
    // Submit synchronously so the second request always arrives during the first scan.
    const search = (query: string, files = false) =>
      wire.search(client, { type: "search", query, palette: true, files }, (reply) =>
        responses.push(reply),
      );
    search("design");
    search("modules.txt", true);
    await vi.waitFor(() =>
      expect(responses).toMatchObject([
        { query: "modules.txt", hits: [{ kind: "file", path: "modules.txt" }] },
      ]),
    );
    responses.length = 0;
    search("modules.txt", true);
    const query = "@“Core Library” “design module”。";
    search(query);
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    expect(responses).toMatchObject([
      { query, hits: Array(20).fill({ kind: "note" }), more: true },
    ]);
    running.send({ type: "search", query, palette: true, offset: 50 });
    const second = await running.next("search_results");
    expect(second).toMatchObject({
      query,
      offset: 50,
      hits: Array(4).fill({ kind: "note" }),
      more: false,
    });
    const slugs = (hits: unknown) => (hits as { targetId: string }[]).map((h) => h.targetId);
    expect([...slugs((responses[0] as Frame).hits), ...slugs(second.hits)].sort()).toEqual(
      Array.from({ length: 24 }, (_, i) => `note-${i}`).sort(),
    );
    running.send({ type: "search", query, palette: true, offset: 50_050 });
    expect(await running.next("search_results")).toMatchObject({
      offset: 50_050,
      hits: [],
      more: false,
    });
  });

  it("supports Google AND, -exclude, from:author, and multi-term snippets in palette search", async () => {
    const room = ws(
      "ws-a",
      [
        userMsg("u-1", "请检查 MIT 授权并对比 --force 行为", 1000),
        msg(
          "a-laffey-both",
          "第一段：MIT 协议检查通过。\n中间很多其他内容。\n结尾：矩阵计算已收敛。",
          1001,
          { agentId: "a-1" },
        ),
        msg("a-laffey-bad", "MIT 矩阵但是包含 bad 噪声", 1002, { agentId: "a-1" }),
        msg("a-allen", "MIT 矩阵结果来自另一个模型", 1003, { agentId: "a-2" }),
      ],
      5,
    );
    room.state.agents[0].name = "Laffey";
    room.state.agents.push({ ...savedAgent("a-2", "Allen", ""), isDefault: false });
    await using server = await start(seed([room]));

    // 1. Explicit uppercase AND matches both terms (without requiring literal "and") and surfaces both in snippet.
    server.send({ type: "search", query: "MIT AND 矩阵 -bad", palette: true });
    const andFrame = await server.next("search_results");
    const andIds = (andFrame.hits as Array<{ messageId: string }>).map((h) => h.messageId);
    expect(andIds).toEqual(["a-allen", "a-laffey-both"]);
    const splitHit = (andFrame.hits as Array<{ messageId: string; snippet: string }>).find(
      (h) => h.messageId === "a-laffey-both",
    )!;
    expect(splitHit.snippet).toContain("MIT");
    expect(splitHit.snippet).toContain("矩阵");

    // 2. from:Laffey filters by agent name; from:user filters user turns; --force stays literal.
    server.send({ type: "search", query: "from:Laffey MIT AND 矩阵 -bad", palette: true });
    const fromLaffey = await server.next("search_results");
    expect((fromLaffey.hits as Array<{ messageId: string }>).map((h) => h.messageId)).toEqual([
      "a-laffey-both",
    ]);

    server.send({ type: "search", query: "from:user --force", palette: true });
    const fromUser = await server.next("search_results");
    expect((fromUser.hits as Array<{ messageId: string }>).map((h) => h.messageId)).toEqual([
      "u-1",
    ]);
  });

  it("offers palette continuation only once history and notes have both contributed", async () => {
    const msgs = Array.from({ length: 65 }, (_, i) =>
      msg(`m-${i}`, `包含高频字的消息 的 编号 ${i}`, 1000 + i),
    );
    const room = ws("ws-page", msgs, 5);
    const fixture = seed([room]);
    const store = new ProjectStore(fixture.base);
    const project = store.create("Core Library", fixture.root);
    store.save({ ...project, lead: { hostId: "local", workspaceId: room.state.id } });
    fs.writeFileSync(path.join(store.notesDir(project.id), "design.md"), "项目的设计");
    await using server = await start(fixture);

    server.send({ type: "search", query: "的", palette: true });
    const preview = await server.next("search_results");
    expect(preview.hits).toHaveLength(50);
    expect(preview.more).toBeUndefined();
    const page1 = await server.next("search_results");
    expect(page1.hits).toHaveLength(51);
    expect((page1.hits as unknown[]).at(-1)).toMatchObject({ kind: "note", targetId: "design" });
    expect(page1.more).toBe(true);
    expect(page1.offset).toBeUndefined();

    server.send({ type: "search", query: "的", palette: true, offset: 50 });
    const page2 = await server.next("search_results");
    expect((page2.hits as unknown[]).length).toBe(15);
    expect(page2.more).toBe(false);
    expect(page2.offset).toBe(50);

    const ids1 = new Set((page1.hits as Array<{ messageId: string }>).map((h) => h.messageId));
    const ids2 = (page2.hits as Array<{ messageId: string }>).map((h) => h.messageId);
    expect(ids2.every((id) => !ids1.has(id))).toBe(true);
  });

  it("keeps committed histories summarized in RAM, serves point-read details without waking archives, and preserves full rows across restarts", async () => {
    const activeToolOut = "A".repeat(4000);
    const archivedToolOut = "B".repeat(3000);
    const childEvents: StreamEvent[] = [{ kind: "text", content: "archived child detail" }];
    const activeReply = msg("a-rich", "final answer", 1001, {
      events: [
        {
          kind: "tool_use",
          toolName: "Bash",
          toolUseId: "t-active",
          content: "**Bash**\n```bash\ncat big.log\n```",
          toolResult: activeToolOut,
        },
        { kind: "thinking", content: "deep thoughts".repeat(100) },
      ],
    });
    const archivedReply = msg("arch-rich", "archived answer", 900, {
      events: [
        {
          kind: "tool_use",
          toolName: "Read",
          toolUseId: "t-arch",
          content: "**Read**\nfile.ts",
          toolResult: archivedToolOut,
        },
        {
          kind: "subagent_start",
          content: "",
          subagent: {
            taskId: "sub-arch",
            description: "scout",
            status: "completed",
            events: childEvents,
          },
        },
        {
          kind: "subagent_done",
          content: "",
          subagent: {
            taskId: "sub-arch",
            description: "scout",
            status: "completed",
            eventCount: 1,
          },
        },
      ],
    });
    const fixture = seed([
      ws("ws-a", [userMsg("u-1", "hi", 1000), activeReply]),
      ws("ws-arch", [archivedReply], 5),
    ]);

    {
      await using server = await start(fixture);
      const activeWs = server.live("ws-a");
      const archivedWs = server.live("ws-arch");

      // Active workspace loads committed messages as read-only summaries; archived stays unloaded.
      const resident = activeWs.findMessage("a-rich")!;
      expect(resident.detail).toBe("summary");
      expect(resident.events?.[0]).toMatchObject({ resultLength: activeToolOut.length });
      expect(resident.events?.[0]).not.toHaveProperty("toolResult");
      expect(archivedWs.messagesLoaded).toBe(false);

      // load_message_details point-reads full events from history.db without mutating summary residency.
      server.send({ type: "load_message_details", workspaceId: "ws-a", messageId: "a-rich" });
      const activeDetails = await server.next("message_details");
      expect((activeDetails.events as StreamEvent[])[0].toolResult).toBe(activeToolOut);
      expect(activeWs.findMessage("a-rich")?.detail).toBe("summary");

      // Archived detail & subagent trace point-read directly without waking the archived workspace.
      server.send({ type: "load_message_details", workspaceId: "ws-arch", messageId: "arch-rich" });
      const archDetails = await server.next("message_details");
      expect((archDetails.events as StreamEvent[])[0].toolResult).toBe(archivedToolOut);
      server.send({
        type: "load_subagent_trace",
        requestId: 41,
        workspaceId: "ws-arch",
        messageId: "arch-rich",
        taskId: "sub-arch",
        limit: 5,
      });
      const archTrace = await server.next("subagent_trace_page");
      expect(archTrace).toMatchObject({ requestId: 41, events: childEvents, totalEvents: 1 });
      expect(archivedWs.messagesLoaded).toBe(false);

      // ACP history references and readHistoryPart resolve both resident content and summarized tool outputs.
      const host = server.server["workspaceHub"].projectHost();
      const contentKey = historyKey("final answer");
      const toolKey = historyKey(activeToolOut, "t-active");
      expect(historyReferences(host, activeWs, "a-1", [contentKey, toolKey])).toEqual({
        [contentKey]: `ws-a/a-rich/${contentKey}`,
        [toolKey]: `ws-a/a-rich/${toolKey}`,
      });
      expect(
        readHistoryPart(activeWs, "a-rich", toolKey, (w, id) => host.readFullMessage?.(w, id)),
      ).toBe(activeToolOut);
      expect(activeWs.findMessage("a-rich")?.detail).toBe("summary");

      // Direct reference read on an unloaded archive point-reads without waking the archive.
      const archToolKey = historyKey(archivedToolOut, "t-arch");
      expect(
        readHistoryPart(archivedWs, "arch-rich", archToolKey, (w, id) =>
          host.readFullMessage?.(w, id),
        ),
      ).toBe(archivedToolOut);
      expect(archivedWs.messagesLoaded).toBe(false);

      // Shutdown flushAll() must never overwrite full rows on disk with resident summaries.
      server.server["residency"].flushAll();
    }

    expect(rows(fixture.base, "ws-a").find((m) => m.id === "a-rich")?.events?.[0].toolResult).toBe(
      activeToolOut,
    );
    expect(
      rows(fixture.base, "ws-arch").find((m) => m.id === "arch-rich")?.events?.[0].toolResult,
    ).toBe(archivedToolOut);
  });

  it("pins full events across async contextPending and hydrates before late tool_result mutations", async () => {
    useFakeSessions();
    const initialOut = "original-tool-output-".repeat(20);
    const lateOut = "updated-late-tool-output-".repeat(20);
    const fixture = seed([
      ws("ws-a", [
        msg("a-old", "old reply", 900, {
          events: [
            {
              kind: "tool_use",
              toolName: "Bash",
              toolUseId: "t-old",
              content: "**Bash**\necho old",
              toolResult: initialOut,
            },
            { kind: "thinking", content: "preserve-this-thinking" },
          ],
        }),
      ]),
    ]);

    await using server = await start(fixture);
    const workspace = server.live("ws-a");
    const session = server.session("ws-a");

    // 1. Late tool_result targeting a summarized message hydrates full events before mutating & saving.
    expect(workspace.findMessage("a-old")?.detail).toBe("summary");
    session.emit("event", { kind: "tool_result", toolUseId: "t-old", content: lateOut });
    server.server["residency"].flush("ws-a");
    expect(workspace.findMessage("a-old")?.detail).toBe("summary");
    const savedOld = rows(fixture.base, "ws-a").find((m) => m.id === "a-old")!;
    expect(savedOld.events?.[0].toolResult).toBe(lateOut);
    expect(savedOld.events?.[1].content).toBe("preserve-this-thinking");

    // 2. Async contextPending keeps the finished message full across flush so message_done emits full events.
    let resolveContext!: (usage: { tokens: number; window: number } | null) => void;
    const contextPending = new Promise<{ tokens: number; window: number } | null>((resolve) => {
      resolveContext = resolve;
    });
    const beforeFrames = server.frames.length;
    session.emit("event", { kind: "thinking", content: "full-turn-thinking" });
    session.emit("event", {
      kind: "tool_use",
      toolName: "Read",
      toolUseId: "t-live",
      content: "**Read**\nsrc/app.ts",
    });
    session.emit("event", { kind: "tool_result", toolUseId: "t-live", content: "live-file-body" });
    session.emit("event", { kind: "text_delta", content: "Done." });
    session.emit("event", { kind: "result", content: "", context: null }, { contextPending });
    const liveReply = workspace.messages.at(-1)!;
    server.server["residency"].flush("ws-a");
    // Pinned full while contextPending is still unresolved.
    expect(workspace.findMessage(liveReply.id)?.detail).toBeUndefined();

    resolveContext({ tokens: 42_000, window: 200_000 });
    const doneFrame = await server.wait(
      (f) =>
        f.type === "message_done" &&
        f.messageId === liveReply.id &&
        (f.context as { tokens?: number } | undefined)?.tokens === 42_000,
      beforeFrames,
    );
    // The follow-up message_done frame carries full events, never summarized ones.
    expect(doneFrame).toMatchObject({
      lastPreview: "Done.",
      lastExchange: { kind: "agent", id: liveReply.id, agentId: liveReply.agentId },
    });
    const doneEvents = doneFrame.events as StreamEvent[];
    expect(doneEvents[0].content).toBe("full-turn-thinking");
    expect(doneEvents[1].toolResult).toBe("live-file-body");

    // After flush commits the updated context, the message demotes cleanly to summary.
    server.server["residency"].flush("ws-a");
    expect(workspace.findMessage(liveReply.id)?.detail).toBe("summary");
    const savedLive = rows(fixture.base, "ws-a").find((m) => m.id === liveReply.id)!;
    expect(savedLive.context).toEqual({ tokens: 42_000, window: 200_000 });
    expect(savedLive.events?.[1].toolResult).toBe("live-file-body");

    // 3. If hydrating a known summarized owner fails during a newer turn, do not attribute the
    // late tool_result to the active reply.
    const residencySpy = vi
      .spyOn(server.server["residency"], "readFullMessage")
      .mockReturnValue(undefined);
    try {
      session.emit("event", { kind: "text_delta", content: "New turn reply" });
      const newerReply = workspace.messages.at(-1)!;
      expect(newerReply.id).not.toBe("a-old");
      session.emit("event", {
        kind: "tool_result",
        toolUseId: "t-old",
        content: "must-not-leak-into-new-turn",
      });
      expect(newerReply.events).toEqual([]);
      expect(workspace.findMessage("a-old")?.detail).toBe("summary");
    } finally {
      residencySpy.mockRestore();
    }
  });
});
