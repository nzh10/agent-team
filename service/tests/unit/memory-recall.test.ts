import { attributeFeedback } from "../../src/memory/feedback";
import { createServer } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { MemoryService, type MemoryServiceOptions } from "../../src/memory/service";
import type { MessageMemorySummary } from "../../../shared/memory";
import { searchMemories, type QueryVectorMemo } from "../../src/memory/retrieval";
import { cardContentHash } from "../../src/memory/render";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { deferred } from "./helpers/async";
import { testDirectory } from "./helpers/temp-directory";

function setup(onTurnSettled?: MemoryServiceOptions["onTurnSettled"]) {
  const state = {};
  const service = new MemoryService(testDirectory("memory-recall-"), {
    sessionState: () => state,
    onTurnSettled,
  });
  onTestFinished(() => service.close());
  return service;
}

const plan = {
  kind: "plan" as const,
  lastUserTurn: "[Attached files]\nprivate-path\n[Quoted from A]: private quote",
  recentTurns: ["[From the project lead] private work"],
  compacted: false,
  availableTokens: 4096,
};

it("projects scoped Core usage with the same framing, omissions and overflow as live recall", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "fts-only" });
  const core = (id: string, content: string, projectScope?: string) =>
    service.createCard({
      id,
      content,
      projectScope,
      alwaysOnCore: true,
      track: "behavior",
    });
  core("global", "Global guidance");
  core("here", "Local guidance", "p");
  core("elsewhere", "Other guidance", "q");
  core("blocked", "Never show");
  core("receipts", 'source_ids: ["hidden"]');
  core("large", "X".repeat(451));
  service.recall.block("w", "a", "blocked");
  const trace = () => service.recall.trace("w", "a", "p");
  const tools = service.recall.tools(
    "w",
    "a",
    "p",
    () => true,
    () => undefined,
  );
  const { prefix } = (await tools.memory!(plan, "a"))!;
  expect(prefix).toContain("Global guidance");
  expect(prefix).toContain("Local guidance");
  expect(prefix).not.toMatch(/hidden|Other|Never|XXX/);
  const { core: cards, coreUsage } = trace();
  expect(
    cards
      .filter((card) => !coreUsage.overflowIds.includes(card.id))
      .map((card) => card.id)
      .sort(),
  ).toEqual(["global", "here"]);
  expect(coreUsage).toEqual({
    usedChars: prefix.length,
    budgetChars: 500,
    overflowIds: ["large"],
  });
  expect((await tools.memory!({ ...plan, availableTokens: 0 }, "a"))?.prefix).toBe("");
  expect(trace().coreUsage.usedChars).toBe(prefix.length);
  await service.updateSettings({ retrieval: { layout: "off" } });
  expect(trace().coreUsage).toMatchObject({ usedChars: 0, overflowIds: [] });
});

it("keeps the plan's reply owner when an acknowledgement arrives after the next dispatch", async () => {
  const input = { id: "first", replies: ["reply-1"] };
  const state = { turns: { input } };
  const settled = vi.fn<NonNullable<MemoryServiceOptions["onTurnSettled"]>>();
  const service = new MemoryService(testDirectory("memory-owner-"), {
    sessionState: () => state,
    onTurnSettled: settled,
  });
  onTestFinished(() => service.close());
  await service.updateSettings({ embedderMode: "fts-only" });
  service.createCard({
    track: "behavior",
    title: "t".repeat(90),
    content: "Private text",
    alwaysOnCore: true,
  });
  const request = service.recall.tools("w", "a", undefined, () => true).memory!;
  const result = (await request({ ...plan, epoch: "acp" }, "a"))!;
  state.turns.input = { id: "second", replies: [] };
  await request({ kind: "delivered", epoch: "acp", traceId: result.traceId, injected: true }, "a");
  const [, , settle, owner] = settled.mock.calls[0];
  const summary = settle(undefined, "reply-1");
  const row = service.store.db
    .prepare("SELECT * FROM memory_recall_log WHERE trace_id=?")
    .get(result.traceId)!;
  expect(row).toMatchObject({
    workspace_id: "w",
    agent_id: "a",
    epoch: "acp",
    message_id: "first",
    reply_id: "reply-1",
  });
  expect((JSON.parse(String(row.receipts)) as { entries: unknown[] }).entries).toMatchObject([
    { action: "injected", version: 1 },
  ]);
  expect(JSON.stringify(row)).not.toContain("Private text");
  expect(owner).toBe(input);
  expect(summary.entries[0].title).toBe("t".repeat(80));
  expect(JSON.stringify(summary)).not.toContain("Private text");
});

it("batches both views, serves lexical results on timeout, and reuses a late HTTP response", async () => {
  const settled: MessageMemorySummary[] = [];
  const service = setup((_, __, summary) => settled.push(summary()));
  const queries: string[][] = [];
  const received = deferred();
  const release = deferred();
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) => (ms === 1800 ? deadline.signal : timeout(ms)));
  onTestFinished(() => {
    deadlines.mockRestore();
  });
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      queries.push(input);
      received.resolve();
      void release.promise.then(() =>
        res.end(
          JSON.stringify({
            data: input.map((_, i) => ({ embedding: i === 0 ? [1, 0] : [-1, 0] })),
          }),
        ),
      );
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => {
    server.closeAllConnections();
    return closeLoopback(server);
  });
  vi.stubEnv("YAAT_MEMORY_EMBED_API_KEY", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  // Seed cards before enabling the remote embedder so automatic card indexing
  // clears on engine switch and cannot race with query assertions.
  const semantic = service.createCard({ track: "behavior", content: "Amethyst guidance" });
  const lexical = service.createCard({ track: "behavior", content: "violet" });
  await service.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "test",
    },
  });
  service.store.upsertEmbeddingsBatch([
    {
      memoryId: semantic.id,
      modelId: service.embedder.getActiveModelId()!,
      dimensions: 2,
      vector: Float32Array.of(1, 0),
      contentHash: cardContentHash(semantic),
    },
    {
      memoryId: lexical.id,
      modelId: service.embedder.getActiveModelId()!,
      dimensions: 2,
      vector: Float32Array.of(0, 1),
      contentHash: cardContentHash(lexical),
    },
  ]);
  let query: { id: string; recentTurns: string[] } | undefined;
  const tools = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => query,
  );
  const recall = () => tools.memory!(plan, "a");
  expect((await recall())?.tail).toBe("");
  expect(queries).toEqual([]);
  query = { id: "first", recentTurns: ["color", "violet"] };
  const waiting = recall();
  await received.promise;
  expect(deadlines).toHaveBeenCalledWith(1800);
  expect(queries).toEqual([["violet", "color\nviolet"]]);
  deadline.abort();
  deadlines.mockRestore();
  const result = (await waiting)!;
  expect(result.tail).not.toContain(semantic.content);
  expect(result.tail).toContain("violet");
  await tools.memory!(
    {
      kind: "metrics",
      traceId: result.traceId,
      injected: true,
      stablePrefixBytes: null,
      requestBytes: null,
      cacheRead: null,
      uncachedInput: null,
    },
    "a",
  );
  const turn = service.recall.trace("w", "a").turns[0];
  expect(turn.vectorFallback).toBe("timeout");
  expect(Number.isInteger(turn.vectorMs)).toBe(true);
  expect(settled).toMatchObject([
    { active: 1, traceId: result.traceId, fallback: "timeout", vectorMs: turn.vectorMs },
  ]);
  release.resolve();
  const hybrid = (await recall())!;
  expect(hybrid.tail).toContain(semantic.content);
  const log = service.store.db
    .prepare("SELECT * FROM memory_recall_log WHERE trace_id=?")
    .get(hybrid.traceId)!;
  expect(log.receipts).toBeNull();
  const geometry = JSON.parse(String(log.geometry)) as {
    mu_norm_sq: number;
    last_user_turn: { q_dot_mu: number; q_centered_norm: number };
  };
  expect(geometry).toMatchObject({
    mu_norm_sq: 0.5,
    last_user_turn: { q_dot_mu: 0.5 },
    recent_3_turns: { q_dot_mu: -0.5 },
  });
  const hit = (
    JSON.parse(String(log.candidates)) as {
      cardId: string;
      c_dot_mu: number;
      c_centered_norm: number;
      views: { last_user_turn: { vec: number } };
    }[]
  ).find((item: { cardId: string }) => item.cardId === semantic.id)!;
  expect(hit.views).toMatchObject({
    last_user_turn: { vec: 1, fts: 0 },
    recent_3_turns: { vec: -1, fts: 0 },
  });
  const q = geometry.last_user_turn;
  expect(
    (hit.views.last_user_turn.vec - q.q_dot_mu - hit.c_dot_mu + geometry.mu_norm_sq) /
      (q.q_centered_norm * hit.c_centered_norm),
  ).toBeCloseTo(1, 12);
  expect(JSON.stringify(log)).not.toContain("violet");
  service.recall.block("w", "a", semantic.id);
  expect((await recall())?.tail).not.toContain(semantic.content);
  expect(queries).toHaveLength(1);
  query = { id: "next", recentTurns: ["color"] };
  await recall();
  expect(queries).toHaveLength(2);
});

it("keeps the local budget and retries only a failed custom embedding view", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "local-onnx" });
  const deadlines = vi.spyOn(AbortSignal, "timeout");
  onTestFinished(() => {
    deadlines.mockRestore();
  });
  const memory = service.recall.tools("w", "a", undefined, () => true).memory!;
  await memory(plan, "a");
  expect(deadlines).toHaveBeenCalledWith(1000);
  const modelId = service.embedder.getActiveModelId()!;
  const card = service.createCard({ track: "behavior", content: "Amethyst guidance" });
  const vector = Float32Array.of(1, 0);
  service.store.upsertEmbeddingsBatch([
    { memoryId: card.id, modelId, dimensions: 2, vector, contentHash: cardContentHash(card) },
  ]);
  const vectorMemo: QueryVectorMemo = new Map();
  const queries: string[] = [];
  const embedder = {
    getActiveModelId: () => modelId,
    embedQuery(text: string) {
      queries.push(text);
      return queries.length === 1
        ? Promise.reject(new Error("offline"))
        : Promise.resolve({ modelId, vector });
    },
  };
  const search = () =>
    searchMemories(
      service.store,
      embedder,
      service.retrieval,
      { lastUserTurn: "violet", recentTurns: ["color", "violet"] },
      { vectorMemo },
    );
  expect((await search()).hits.map((hit) => hit.card.id)).toContain(card.id);
  await search();
  expect(queries).toEqual(["violet", "color\nviolet", "violet"]);
});

it("rechecks inherited blocks after vector I/O across Core, ranked results and explicit history", async () => {
  const service = setup();
  const server = createServer((req, res) => {
    req.resume();
    service.recall.block("w", "a", "source");
    res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  vi.stubEnv("YAAT_MEMORY_EMBED_API_KEY", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { db } = service.store;
  service.createCard({ id: "source", track: "behavior", content: "review source" });
  service.patchCard("source", { status: "archived" });
  const derivative = (id: string, source: string, alwaysOnCore: boolean) => {
    const card = service.createCard({
      id,
      track: "behavior",
      content: `review ${id}`,
      alwaysOnCore,
    });
    db.prepare("UPDATE memories SET origin='synthesized' WHERE id=?").run(id);
    db.prepare(
      "INSERT INTO memory_lineage(memory_id,source_id,relation,created_at) VALUES(?,?,'derived_from',?)",
    ).run(id, source, Date.now());
    return card;
  };
  derivative("pinned", "source", true);
  const next = derivative("ranked", "pinned", false);
  service.createCard({ id: "other", track: "behavior", content: "review unrelated" });
  await service.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "test",
    },
  });
  service.store.upsertEmbeddingsBatch([
    {
      memoryId: next.id,
      modelId: service.embedder.getActiveModelId()!,
      dimensions: 2,
      vector: Float32Array.of(1, 0),
      contentHash: cardContentHash(next),
    },
  ]);
  const tools = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: "one", recentTurns: ["review"] }),
  );
  const recall = () => tools.memory!(plan, "a");
  const result = (await recall())!;
  expect(result.prefix).toBe("");
  expect(result.tail).toContain("unrelated");
  expect(result.tail).not.toContain("ranked");
  expect(service.recall.trace("w", "a")).toMatchObject({ core: [], blockedIds: ["source"] });
  const search = tools.tools.find((t) => t.name === "memory_search")!;
  service.recall.block("w", "a", "source", false);
  const history = await search.handler({ query: "review", include_archive: true });
  expect(history).toContain("unrelated");
  expect(history).not.toMatch(/source|pinned|ranked/);
  service.recall.block("w", "a", "source", false);
  const restored = (await recall())!;
  expect(restored.prefix).toContain("pinned");
  expect(restored.tail).toContain("ranked");
});

it("marks superseded and archived observations obsolete only on explicit history searches", async () => {
  const svc = setup();
  await svc.updateSettings({ embedderMode: "fts-only" });
  for (const status of ["archived", "superseded"] as const) {
    const id = status === "archived" ? "a" : "b";
    svc.createCard({
      id,
      track: "fact",
      content: `Madrid server ${id}`,
      durability: "time_bound",
      sourceSentAt: "2025-01-25T10:00:00Z",
    });
    svc.patchCard(id, { status });
  }
  const search = svc.recall
    .tools("w", "a", undefined, () => true)
    .tools.find((t) => t.name === "memory_search")!;
  expect(await search.handler({ query: "Madrid" })).toBe("No matching memories.");
  const history = await search.handler({ query: "Madrid", include_archive: true });
  expect(history).toContain("[superseded #b v2] Obsolete");
  expect(history).toContain("[archived #a v2] Obsolete");
  expect(history).toContain("2025-01-25 · Temporary");
  expect(history).not.toContain("T10:00");
});

it("uses observation, then source, then creation date for fact recency, not protection edits", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "fts-only" });
  const now = Date.now();
  const old = new Date(now - 365 * 86400000).toISOString();
  const fresh = new Date(now).toISOString();
  for (const card of [
    { id: "range", asOfRange: `2020-01-01 ~ ${old}`, asOf: fresh, sourceSentAt: fresh },
    { id: "date", asOf: old, sourceSentAt: fresh },
    { id: "source", sourceSentAt: old },
    { id: "created" },
  ]) {
    service.createCard({ ...card, track: "fact", content: "Madrid" });
    service.patchCard(card.id, { protected: false });
  }
  service.store.db
    .prepare("UPDATE memories SET created_at=? WHERE id='created'")
    .run(Date.parse(old));
  const { hits } = await service.searchSandbox({ lastUserTurn: "Madrid" });
  expect(hits).toHaveLength(4);
  for (const hit of hits) expect(hit.recencyBoost).toBeCloseTo(0.06 / Math.E, 4);
});

it.each(["codex", "acp"])(
  "reconciles the full acknowledged %s epoch across unrelated turns and restore",
  async (backend) => {
    let state: {
      clearCount: number;
      memoryDelivery?: import("../../src/workspace/types").AgentState["memoryDelivery"];
    } = { clearCount: 0 };
    const settled: MessageMemorySummary[] = [];
    const service = new MemoryService(testDirectory("memory-epoch-"), {
      onTurnSettled: (_, __, summary) => settled.push(summary()),
      sessionState: () => state,
    });
    onTestFinished(() => service.close());
    await service.updateSettings({ embedderMode: "fts-only" });
    for (const id of ["core", "edited", "blocked", "archived", "superseded", "removed"])
      service.createCard({
        id,
        track: "behavior",
        alwaysOnCore: id === "core",
        content: "审稿 " + id,
      });
    let query = "审稿";
    const request = service.recall.tools(
      "w",
      "a",
      undefined,
      () => true,
      () => ({ id: query, recentTurns: [query] }),
    ).memory!;
    const epoch = backend + ":initial";
    async function send(context = epoch, injected = true) {
      const delta = (await request({ ...plan, epoch: context }, "a"))!;
      await request({ kind: "delivered", epoch: context, traceId: delta.traceId, injected }, "a");
      return delta.prefix + delta.tail;
    }
    if (backend === "codex") {
      const core = (await request({ kind: "core" }, "a"))!;
      expect(core.prefix).toContain("[Memory #core v1]");
      await request({ kind: "delivered", epoch, traceId: core.traceId, injected: true }, "a");
      expect(settled).toMatchObject([
        { active: 1, traceId: core.traceId, entries: [{ cardId: "core" }] },
      ]);
    }
    const first = await send();
    expect(first.includes("[Memory #core v1]")).toBe(backend !== "codex");
    expect(settled.at(-1)?.active).toBe(6);
    expect(await send()).toBe("");
    expect(settled.at(-1)).toMatchObject({ active: 6, entries: [] });
    state = structuredClone(state);
    expect(JSON.stringify(state)).not.toContain("审稿");
    query = "unrelated";
    expect(await send()).toBe("");
    service.patchCard("edited", { content: "Use current guidance" });
    service.patchCard("core", { content: "Core correction" });
    service.recall.block("w", "a", "blocked");
    service.patchCard("archived", { status: "archived" });
    service.patchCard("superseded", { status: "superseded" });
    service.deleteCard("removed", true);
    const missed = await send(epoch, false);
    const next = await send();
    expect(next).toBe(missed);
    for (const id of ["edited", "core"])
      expect(next).toContain(`[Memory Override #${id} v2 — ignore previous v1]`);
    for (const id of ["blocked", "archived", "superseded", "removed"])
      expect(next).toContain(`[Memory Revoked #${id} — ignore previous v1]`);
    expect(next).not.toContain("审稿");
    expect(settled.at(-1)?.active).toBe(2);
    expect(settled.at(-1)?.entries.every((e) => !("content" in e) && e.title.length <= 80)).toBe(
      true,
    );
    const changes = service.recall.trace("w", "a").turns[0].entries;
    expect(changes.filter((e) => e.action === "updated")).toHaveLength(2);
    expect(changes.filter((e) => e.action === "revoked")).toHaveLength(4);
    expect(await send()).toBe("");
    const cold = await send(backend + ":replacement");
    expect(cold).toContain("[Memory #core v2]");
    expect(cold).not.toMatch(/Override|Revoked|current guidance/);
    const late = (await request({ ...plan, epoch }, "a"))!;
    state.clearCount++;
    delete state.memoryDelivery;
    await request({ kind: "delivered", epoch, traceId: late.traceId, injected: true }, "a");
    expect(state.memoryDelivery).toBeUndefined();
    expect(service.recall.trace("w", "a").turns).toEqual([]);
  },
);

it("withdraws a hard-deleted card when a replacement reuses its ID and version", async () => {
  const service = setup();
  const { memory } = service.recall.tools("w", "a", undefined, () => true);
  const epoch = "codex:one";
  const seed = { id: "style", track: "behavior" as const, alwaysOnCore: true };
  service.createCard({ ...seed, content: "Short" });
  const first = (await memory!({ ...plan, epoch }, "a"))!;
  await memory!({ kind: "delivered", epoch, traceId: first.traceId, injected: true }, "a");
  service.deleteCard("style", true);
  service.createCard({ ...seed, content: "Detailed" });
  const next = (await memory!({ ...plan, epoch }, "a"))!;
  expect(next.prefix + next.tail).toContain("Memory Revoked #style");
  expect(next.prefix + next.tail).toContain("Detailed");
  await memory!({ kind: "delivered", epoch, traceId: next.traceId, injected: true }, "a");
  const idle = (await memory!({ ...plan, epoch }, "a"))!;
  expect(idle.prefix + idle.tail).toBe("");
  await memory!({ kind: "delivered", epoch, traceId: idle.traceId, injected: true }, "a");
  service.recall.block("w", "a", "style");
  const revoke = (await memory!({ ...plan, epoch }, "a"))!;
  expect(revoke.prefix + revoke.tail).toContain("Memory Revoked #style");
  expect(revoke.prefix + revoke.tail).not.toMatch(/Short|Detailed/);
  await memory!({ kind: "delivered", epoch, traceId: revoke.traceId, injected: true }, "a");
  expect(service.recall.trace("w", "a").turns[0].entries).toMatchObject([
    { action: "revoked", cardId: "style", version: 1, title: "Detailed", content: "Detailed" },
  ]);
});

it("persists carried: 0 on a cold turn injecting more than 12 cards despite display truncation", async () => {
  const settled: MessageMemorySummary[] = [];
  const service = setup((_ws, _agent, summary) => settled.push(summary()));
  await service.updateSettings({
    embedderMode: "fts-only",
    retrieval: { maxCards: 15, budgetChars: 8000, minScoreFts: 0.01 },
  });
  for (let i = 1; i <= 13; i++) {
    service.createCard({
      id: `card-${i}`,
      track: "fact",
      title: `Checklist ${i}`,
      content: `Checklist item ${i} for deployment alpha.`,
    });
  }
  const { memory } = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({
      id: "turn-1",
      recentTurns: ["deployment alpha checklist"],
    }),
  );
  const p = (await memory!({ kind: "plan", compacted: false, availableTokens: 8000 }, "a"))!;
  await memory!(
    {
      kind: "metrics",
      traceId: p.traceId,
      injected: true,
      requestBytes: null,
      stablePrefixBytes: null,
      cacheRead: null,
      uncachedInput: null,
    },
    "a",
  );
  expect(settled.at(-1)).toMatchObject({
    active: 13,
    carried: 0,
  });
  expect(settled.at(-1)?.entries).toHaveLength(12);
});

it("derives safe recall titles and revokes matching and replaced cards after restart", async () => {
  const state: {
    clearCount: number;
    memoryDelivery?: import("../../src/workspace/types").AgentState["memoryDelivery"];
  } = { clearCount: 0 };
  const settled: MessageMemorySummary[] = [];
  const service = new MemoryService(testDirectory("memory-derived-title-"), {
    onTurnSettled: (_, __, summary) => settled.push(summary()),
    sessionState: () => state,
  });
  onTestFinished(() => service.close());
  await service.updateSettings({
    embedderMode: "fts-only",
    retrieval: { maxCards: 10, budgetChars: 4000, minScoreFts: 0.01 },
  });
  service.createCard({
    id: "L1-0001",
    track: "behavior",
    title: "",
    content:
      "在自用工具服务 HarborFlow（C# 同栈维护前后端）上，用户坚持 graph-first：前端任何功能在后端都由统一图引擎执行，并且必须保持契约一致。",
  });
  service.createCard({
    id: "ALMA-S0001",
    track: "behavior",
    title: "",
    content: "## **Trigger:** Keep `main` linear via rebase.\nNever force-push shared history.",
  });
  service.createCard({
    id: "L1-CRED",
    track: "fact",
    title: "",
    content: "Legacy note mentioning HarborFlow api_key = sk_live_1234567890abcdef",
  });
  service.createCard({
    id: "L1-MD-CRED",
    track: "fact",
    title: "",
    content: "**password**: example123 for HarborFlow",
  });
  service.createCard({
    id: "reuse-id",
    track: "behavior",
    title: "",
    content: "Original card body",
    alwaysOnCore: true,
  });
  const { memory } = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: "q1", recentTurns: ["HarborFlow main rebase"] }),
  );
  const epoch = "acp:derived";
  const first = (await memory!({ ...plan, epoch }, "a"))!;
  await memory!({ kind: "delivered", epoch, traceId: first.traceId, injected: true }, "a");
  const byId = new Map(settled.at(-1)!.entries.map((e) => [e.cardId, e]));
  expect(byId.get("L1-0001")?.title).toBe(
    "在自用工具服务 HarborFlow（C# 同栈维护前后端）上，用户坚持 graph-first",
  );
  expect(byId.get("ALMA-S0001")?.title).toBe("Keep main linear via rebase");
  expect(byId.get("L1-CRED")?.title).toBe("");
  expect(byId.get("L1-MD-CRED")?.title).toBe("");
  expect(byId.get("reuse-id")?.action).toBe("injected");
  expect(JSON.stringify(settled.at(-1))).not.toMatch(/sk_live_|example123/);

  // Hard-delete and reimport a different card reusing the same ID and version, oversized for Core
  // so only the "Replaced in library" revocation lands after restart (empty trace history).
  service.deleteCard("reuse-id", true);
  service.createCard({
    id: "reuse-id",
    track: "behavior",
    title: "Unrelated replacement title",
    content: "Z".repeat(520),
    alwaysOnCore: true,
  });
  // Even after a restart (empty in-memory trace history), blocking a delivered card
  // still derives its clean label for the revocation entry.
  const restarted = new MemoryService(service.baseDir, {
    onTurnSettled: (_, __, summary) => settled.push(summary()),
    sessionState: () => state,
  });
  onTestFinished(() => restarted.close());
  restarted.recall.block("w", "a", "ALMA-S0001");
  const nextTools = restarted.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: "q2", recentTurns: ["unrelated"] }),
  );
  const second = (await nextTools.memory!({ ...plan, epoch }, "a"))!;
  await nextTools.memory!(
    { kind: "delivered", epoch, traceId: second.traceId, injected: true },
    "a",
  );
  const revocations = [...(settled.at(-1)?.entries ?? [])].sort((a, b) =>
    a.cardId.localeCompare(b.cardId),
  );
  expect(revocations).toEqual([
    {
      traceId: second.traceId,
      cardId: "ALMA-S0001",
      version: 1,
      title: "Keep main linear via rebase",
      action: "revoked",
    },
    { traceId: second.traceId, cardId: "reuse-id", version: 1, title: "", action: "revoked" },
  ]);
  expect(JSON.stringify(settled.at(-1))).not.toContain("Unrelated replacement title");
});

it("preserves updated entries ahead of overflow revocations and resolves titles on in-place omit revokes", async () => {
  const settled: MessageMemorySummary[] = [];
  const service = setup((_, __, summary) => settled.push(summary()));
  await service.updateSettings({
    embedderMode: "fts-only",
    retrieval: { maxCards: 30, budgetChars: 12000, minScoreFts: 0.01 },
  });
  for (let i = 1; i <= 24; i++) {
    service.createCard({
      id: `L1-${String(i).padStart(4, "0")}`,
      track: "behavior",
      title: "",
      content: `alpha rule ${i} ${"detail ".repeat(40)}`,
    });
  }
  const { memory } = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: "q1", recentTurns: ["alpha rule"] }),
  );
  const epoch = "acp:batch";
  const first = (await memory!({ ...plan, epoch, availableTokens: 16000 }, "a"))!;
  await memory!({ kind: "delivered", epoch, traceId: first.traceId, injected: true }, "a");
  expect(settled.at(-1)?.active).toBe(24);

  // Batch-update all 24 cards from blank-title v1 to titled v2 and tighten the recall budget
  // so only 5 fit as `updated` while the other 19 overflow into "Replacement omitted" revocations.
  for (let i = 1; i <= 24; i++) {
    const id = `L1-${String(i).padStart(4, "0")}`;
    service.patchCard(id, {
      title: `规范标题 ${i}`,
      content: `updated rule ${i} ${"payload ".repeat(48)}`,
    });
  }
  await service.updateSettings({
    retrieval: { maxCards: 30, budgetChars: 2400, minScoreFts: 0.01 },
  });
  const second = (await memory!({ ...plan, epoch, availableTokens: 16000 }, "a"))!;
  await memory!({ kind: "delivered", epoch, traceId: second.traceId, injected: true }, "a");
  const summary = settled.at(-1)!;
  const updated = summary.entries.filter((e) => e.action === "updated");
  const revoked = summary.entries.filter((e) => e.action === "revoked");
  expect(summary.active).toBe(5);
  expect(summary.entries).toHaveLength(12);
  expect(updated).toHaveLength(5);
  expect(revoked).toHaveLength(7);
  expect(updated.every((e) => e.title.startsWith("规范标题 "))).toBe(true);
  expect(revoked.every((e) => e.title.startsWith("规范标题 "))).toBe(true);
});

it("refills framed slots with fresh cards and abstains at zero marginal value", async () => {
  const service = setup();
  await service.updateSettings({
    embedderMode: "fts-only",
    retrieval: { maxCards: 1, budgetChars: 200 },
  });
  const add = (id: string, text: string) =>
    service.createCard({ id, track: "behavior", content: text });
  add("oversize", "quartz ".repeat(24));
  add("first", "quartz guide");
  add("second", "quartz mapping instructions");
  const memory = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: "q", recentTurns: ["quartz"] }),
  ).memory!;
  const next = async () => {
    const p = (await memory({ ...plan, epoch: "thread" }, "a"))!;
    await memory({ kind: "delivered", epoch: "thread", traceId: p.traceId, injected: true }, "a");
    return p.tail;
  };
  expect(await next()).toContain("#first");
  expect(await next()).toContain("#second");
  await service.updateSettings({ retrieval: { mmrLambda: 0 } });
  add("third", "quartz");
  expect(await next()).toBe("");
});

it("does not deliver a card moved to another project while planning", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "fts-only" });
  const card = service.createCard({ track: "behavior", content: "quartz guide" });
  const memory = service.recall.tools(
    "w",
    "a",
    "project",
    () => true,
    () => ({ id: "q", recentTurns: ["quartz"] }),
  ).memory!;
  const pending = memory(plan, "a");
  service.patchCard(card.id, { projectScope: "other", content: "private guide" });
  expect((await pending)?.tail).not.toContain("private guide");
});

it("keeps Core when a joined section separator exceeds the request", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "fts-only", retrieval: { layout: "tail" } });
  service.createCard({ track: "behavior", content: "x", alwaysOnCore: true });
  service.createCard({ track: "behavior", content: "quartzyyy" });
  const memory = service.recall.tools(
    "w",
    "a",
    "project",
    () => true,
    () => ({ id: "q", recentTurns: ["quartzyyy"] }),
  ).memory!;
  const p = (await memory({ ...plan, availableTokens: 42 }, "a"))!;
  expect(p.tail).toContain("Core memory");
  expect(p.tail).not.toContain("quartzyyy");
});

it("keeps a smaller cold selection when reclaiming a delivered slot", async () => {
  const service = setup();
  await service.updateSettings({
    embedderMode: "fts-only",
    retrieval: { mmrLambda: 1, maxCards: 2, budgetChars: 210 },
  });
  const put = (id: string, content: string) =>
    service.createCard({ id, track: "behavior", content });
  put("a", "prior " + "ruby ".repeat(8));
  put("b", "ruby ".repeat(8) + "x".repeat(56));
  put("c", "ruby " + "y".repeat(38));
  let query = "prior";
  const memory = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: query, recentTurns: [query] }),
  ).memory!;
  const prior = (await memory({ ...plan, epoch: "warm" }, "a"))!;
  await memory({ kind: "delivered", epoch: "warm", traceId: prior.traceId, injected: true }, "a");
  query = "ruby";
  const cold = (await memory({ ...plan, epoch: "cold" }, "a"))!;
  expect(cold.tail).toContain("#a");
  expect(cold.tail).toContain("#c");
  const warm = (await memory({ ...plan, epoch: "warm" }, "a"))!;
  expect(warm.tail).toContain("#c");
  expect(warm.tail).not.toContain("#a");
});

it("attributes feedback against the prior decision and keeps negative context out of recent turns", async () => {
  const service = setup((_w, _a, settle) => {
    settle(undefined, "reply");
  });
  await service.updateSettings({ embedderMode: "fts-only" });
  const card = service.createCard({ track: "behavior", content: "violet release instructions" });
  const prior = {
    workspaceId: "w",
    agentId: "a",
    messageId: "first",
    text: "violet",
    timestamp: Date.now(),
    timeZone: "UTC",
  };
  const query = { id: prior.messageId, recentTurns: [prior.text], messageIds: [prior.messageId] };
  const memory = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => query,
  ).memory!;
  const source = { ...prior, messageId: "feedback", text: "Why did you forget violet and quartz?" };
  const signal = {
    signal: "missed_recall" as const,
    subject: "violet",
    confidence: 0.83,
    evidence: source.text,
  };
  const attribute = (subject = "violet") =>
    attributeFeedback(service.store, source, prior, { ...signal, subject })!;
  const decide = async (injected: boolean) => {
    const result = (await memory(plan, "a"))!;
    await memory(
      {
        kind: "metrics",
        traceId: result.traceId,
        injected,
        requestBytes: null,
        stablePrefixBytes: null,
        cacheRead: null,
        uncachedInput: null,
      },
      "a",
    );
    return result.traceId;
  };
  await decide(false);
  expect(attribute()).toMatchObject({ layer: "delivery", cardId: card.id });
  query.recentTurns = ["other"];
  await decide(false);
  expect(attribute("quartz").layer).toBe("capture");
  expect(attribute().layer).toBe("recall");
  query.recentTurns = ["violet"];
  const traceId = await decide(true);
  const event = attribute();
  expect(event).toMatchObject({
    source: "extract",
    layer: "execution",
    traceId,
    replyId: "reply",
    feedbackMessageId: "feedback",
    confidence: 0.83,
  });
  service.store.commitExtraction(source, [], event);
  query.id = "next";
  query.recentTurns = ["violet", source.text, "proceed"];
  query.messageIds = ["first", "feedback", "next"];
  expect((await memory(plan, "a"))?.tail).toBe("");
  expect(
    service.store.db
      .prepare("SELECT count(*) n FROM memory_feedback_events WHERE kind IS NULL")
      .get()?.n,
  ).toBe(1);
  expect(service.recall.trace("w", "a").blockedIds).toEqual([]);
});

it("keeps the user's latest task searchable when it mentions outdated dependencies", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "fts-only" });
  service.createCard({
    track: "behavior",
    content: "For outdated dependencies use the internal catalog",
  });
  const memory = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: "q", recentTurns: ["Check outdated dependencies using our usual command"] }),
  ).memory!;
  expect((await memory(plan, "a"))?.tail).toContain("internal catalog");
});

it("keeps the newly injected version visible when Pi retires the previous version", async () => {
  const summaries: MessageMemorySummary[] = [];
  const service = setup((_w, _a, settle) => summaries.push(settle()));
  await service.updateSettings({ embedderMode: "fts-only" });
  const card = service.createCard({ track: "behavior", content: "ruby one" });
  const memory = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: "q", recentTurns: ["ruby"] }),
  ).memory!;
  const send = async () => {
    const result = (await memory(plan, "a"))!;
    await memory(
      {
        kind: "metrics",
        traceId: result.traceId,
        injected: true,
        requestBytes: null,
        stablePrefixBytes: null,
        cacheRead: null,
        uncachedInput: null,
      },
      "a",
    );
  };
  await send();
  service.patchCard(card.id, { content: "ruby two" });
  await send();
  expect(summaries.at(-1)).toMatchObject({
    active: 1,
    entries: [{ cardId: card.id, version: 2, action: "injected" }],
  });
});

it.each(["edit", "core", "revoke"] as const)(
  "reserves survivors in the capacity left after %s",
  async (scenario) => {
    const service = setup();
    await service.updateSettings({ embedderMode: "fts-only", retrieval: { layout: "tail" } });
    const add = (id: string, content: string, alwaysOnCore = false) =>
      service.createCard({ id, track: "behavior", content, alwaysOnCore });
    // Rank delivered > large > small. After mandatory context, the two
    // smaller cards fit together but large can only fit on its own.
    const edit = scenario === "edit";
    add("delivered", ("prior " + "ruby ".repeat(10)).padEnd(edit ? 800 : 175, "d"));
    if (scenario !== "core") add("change", "prior instruction");
    let query = "prior";
    const memory = service.recall.tools(
      "w",
      "a",
      undefined,
      () => true,
      () => ({ id: query, recentTurns: [query] }),
    ).memory!;
    const epoch = "warm";
    const first = (await memory({ ...plan, epoch }, "a"))!;
    expect(first.tail).toContain("#delivered");
    if (scenario !== "core") expect(first.tail).toContain("#change");
    await memory({ kind: "delivered", epoch, traceId: first.traceId, injected: true }, "a");
    if (edit) service.patchCard("change", { content: "u".repeat(950) });
    if (scenario === "core") add("core", "x".repeat(230), true);
    if (scenario === "revoke") service.deleteCard("change");
    add("large", "ruby ".repeat(5).padEnd(edit ? 1200 : 280, "b"));
    add("small", "ruby ".padEnd(edit ? 450 : 100, "s"));
    query = "ruby";
    const availableTokens = edit ? 4096 : scenario === "core" ? 260 : 202;
    const warm = (await memory({ ...plan, epoch, availableTokens }, "a"))!;
    expect(warm.tail).toContain(
      edit ? "Override #change" : scenario === "core" ? "#core" : "Revoked #change",
    );
    expect(warm.tail).toContain("#small");
    expect(warm.tail).not.toContain("#large");
    expect(warm.tail).not.toContain("#delivered");
  },
);

it("retains both recent-view matches when the latest view only matches a delivered card", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "fts-only" });
  const add = (id: string, content: string) =>
    service.createCard({ id, track: "behavior", content });
  add("delivered", "quartz");
  const shared = "preserve all deployment checks before switching environments";
  add("one", "cobalt migration " + shared);
  add("two", "cobalt " + shared);
  for (let i = 0; i < 12; i++) add("other-" + i, "unrelated behavior for task number " + i);
  const recentTurns = ["quartz"];
  const memory = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: recentTurns.join(), recentTurns }),
  ).memory!;
  const epoch = "warm";
  const first = (await memory({ ...plan, epoch }, "a"))!;
  expect(first.tail).toContain("#delivered");
  await memory({ kind: "delivered", epoch, traceId: first.traceId, injected: true }, "a");
  recentTurns.unshift("cobalt migration");
  const cold = (await memory({ ...plan, epoch: "cold" }, "a"))!;
  expect(cold.tail).toContain("#delivered");
  expect(cold.tail).toContain("#one");
  expect(cold.tail).toContain("#two");
  const warm = (await memory({ ...plan, epoch }, "a"))!;
  expect(warm.tail).toContain("#one");
  expect(warm.tail).toContain("#two");
  expect(warm.tail).not.toContain("#delivered");
});
