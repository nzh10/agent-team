import * as http from "node:http";
import * as path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  ChannelBDryRunResponse,
  ChannelBStatusResponse,
  MemoryCard,
  MemoryJobSummary,
  MemorySettings,
  MemoryStats,
  RetrievalSandboxResponse,
  SleepConflictProposal,
  SleepRunSummary,
  SleepStatusResponse,
} from "../../../shared/memory";
import type { MemoryUsageOverviewResponse, UsageOverviewResponse } from "../../../shared/usage";
import { MemoryService } from "../../src/memory/service";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { initializePrivateStorage, yaatLayout } from "../../src/storage/layout";
import { createMemoryUsageSink } from "../../src/usage/ledger";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { testDirectory } from "./helpers/temp-directory";

async function startMemoryHttpServer(options?: ConstructorParameters<typeof MemoryService>[1]) {
  const dir = testDirectory("yaat-m3-http-");
  initializePrivateStorage(yaatLayout(dir));
  const memory = new MemoryService(dir, {
    usageSink: createMemoryUsageSink(dir),
    ...options,
  });
  const handler = new HttpHandler({
    auth: new Auth(() => null),
    webDir: dir,
    uploadsDir: path.join(dir, "uploads"),
    baseDir: dir,
    memory: { baseDir: dir, memory },
  });
  const server = http.createServer((req, res) => {
    void handler.handle(req, res);
  });
  const port = await listenOnLoopback(server);
  onTestFinished(async () => {
    await closeLoopback(server);
    await memory.close();
  });
  return { dir, memory, port };
}

describe("M3 HTTP routes: Archive Restore, JSONL Export round-trip, Sleep & Channel B", () => {
  it("restores archived and superseded cards via POST /api/memory/cards/:id/restore", async () => {
    const { memory, port } = await startMemoryHttpServer();
    const archivedCard = memory.createCard({
      track: "behavior",
      title: "Concise replies",
      content: "Keep replies concise and direct.",
      protected: false,
    });
    memory.deleteCard(archivedCard.id, false);
    expect(memory.getCardDetail(archivedCard.id)?.status).toBe("archived");

    const winner = memory.createCard({
      track: "fact",
      title: "Primary editor",
      content: "Primary editor: Neovim",
      asOf: "2026-12-01",
      protected: false,
    });
    const stale = memory.createCard({
      track: "fact",
      title: "Primary editor",
      content: "Primary editor: VS Code",
      asOf: "2026-06-01",
      protected: false,
    });
    memory.patchCard(stale.id, { status: "superseded", supersededBy: winner.id });

    const r1 = await loopbackRequest(
      port,
      `/api/memory/cards/${encodeURIComponent(archivedCard.id)}/restore`,
      { method: "POST" },
    );
    expect(r1.status).toBe(200);
    const restored1 = JSON.parse(r1.body.toString("utf8")) as MemoryCard;
    expect(restored1.status).toBe("active");
    expect(restored1.supersededBy).toBeNull();

    const r2 = await loopbackRequest(
      port,
      `/api/memory/cards/${encodeURIComponent(stale.id)}/restore`,
      { method: "POST" },
    );
    expect(r2.status).toBe(200);
    const restored2 = JSON.parse(r2.body.toString("utf8")) as MemoryCard;
    expect(restored2.status).toBe("active");
    expect(restored2.supersededBy).toBeNull();

    const missing = await loopbackRequest(port, "/api/memory/cards/does-not-exist/restore", {
      method: "POST",
    });
    expect(missing.status).toBe(404);
  });

  it("exports JSONL via GET /api/memory/export and round-trips cleanly into a fresh store", async () => {
    const { memory, port } = await startMemoryHttpServer();
    memory.commitImport({
      content: [
        JSON.stringify({
          id: "EXP-1",
          track: "behavior",
          category: "preference_taste",
          title: "Avoid overengineering",
          content: "Ship the minimal runnable workflow first and iterate from real logs.",
          scope_condition: "Workflow design",
          always_on_core: true,
          as_of: "2026-08-01",
          source_ids: ["L1-0258", "L1-0261"],
        }),
        JSON.stringify({
          id: "EXP-2",
          track: "fact",
          category: "environment_infra",
          title: "Build host",
          content: "Linux CI runs on guan-linux.",
          as_of: "2026-12-10",
          source_ids: ["L1-0900"],
        }),
      ].join("\n"),
    });
    const archived = memory.createCard({
      track: "fact",
      title: "Old host",
      content: "Old host was retired.",
      protected: true,
    });
    memory.deleteCard(archived.id, false);
    const staleFact = memory.createCard({
      track: "fact",
      title: "Build host",
      content: "Build host was legacy-box.",
      asOf: "2026-01-01",
      protected: false,
    });
    memory.patchCard(staleFact.id, { status: "superseded", supersededBy: "EXP-2" });
    memory.store.db
      .prepare(
        "INSERT OR IGNORE INTO memory_lineage(memory_id, source_id, relation, created_at) VALUES(?, ?, 'supersedes', ?)",
      )
      .run("EXP-2", staleFact.id, Date.now());

    // Active-only export excludes archived & superseded cards
    const activeRes = await loopbackRequest(port, "/api/memory/export?format=jsonl&status=active");
    expect(activeRes.status).toBe(200);
    expect(activeRes.headers["content-type"]).toContain("application/x-ndjson");
    expect(activeRes.headers["content-disposition"]).toContain("yaat-memories-");
    const activeText = activeRes.body.toString("utf8");
    const activeLines = activeText.trim().split("\n");
    expect(activeLines).toHaveLength(2);

    // All-status export includes archived & superseded cards too
    const allRes = await loopbackRequest(port, "/api/memory/export?format=jsonl&status=all");
    expect(allRes.status).toBe(200);
    const allText = allRes.body.toString("utf8");
    expect(allText.trim().split("\n")).toHaveLength(4);

    // Round-trip FULL status=all JSONL into a brand-new MemoryService via Channel A import
    const dir2 = testDirectory("yaat-m3-roundtrip-");
    initializePrivateStorage(yaatLayout(dir2));
    const memory2 = new MemoryService(dir2);
    onTestFinished(async () => {
      await memory2.close();
    });

    const imported = memory2.commitImport({ content: allText });
    expect(imported.created).toBe(4);
    expect(imported.invalidRows).toHaveLength(0);

    const card1 = memory2.getCardDetail("EXP-1");
    expect(card1).not.toBeNull();
    expect(card1?.alwaysOnCore).toBe(true);
    expect(card1?.scopeCondition).toBe("Workflow design");
    expect(card1?.lineage.map((e) => e.sourceId).sort()).toEqual(["L1-0258", "L1-0261"]);

    const card2 = memory2.getCardDetail("EXP-2");
    expect(card2?.track).toBe("fact");
    expect(card2?.asOf).toBe("2026-12-10");
    expect(card2?.lineage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceId: "L1-0900", relation: "derived_from" }),
        expect.objectContaining({ sourceId: staleFact.id, relation: "supersedes" }),
      ]),
    );

    const restoredArchived = memory2.getCardDetail(archived.id);
    expect(restoredArchived?.status).toBe("archived");
    expect(restoredArchived?.protected).toBe(true);

    const restoredSuperseded = memory2.getCardDetail(staleFact.id);
    expect(restoredSuperseded?.status).toBe("superseded");
    expect(restoredSuperseded?.supersededBy).toBe("EXP-2");
    expect(restoredSuperseded?.version).toBe(2);
  });

  it("handles Sleep dry-run, run, protected conflict resolution + undo, and run undo over HTTP", async () => {
    const { memory, port } = await startMemoryHttpServer();
    await memory.updateSettings({ embedderMode: "fts-only" });
    // Unprotected older fact + newer fact -> auto-supersede
    const oldUnprotected = memory.createCard({
      track: "fact",
      category: "environment_infra",
      title: "Build server",
      content: "Build server: old-box-1",
      asOf: "2026-03-01",
      protected: false,
    });
    memory.createCard({
      track: "fact",
      category: "environment_infra",
      title: "Build server",
      content: "Build server: guan-linux",
      asOf: "2026-12-20",
      protected: false,
    });
    // Protected older fact + newer fact -> must queue conflict proposal
    const oldProtected = memory.createCard({
      track: "fact",
      category: "user_profile",
      title: "Primary editor",
      content: "Primary editor: VS Code",
      asOf: "2026-04-01",
      protected: true,
    });
    memory.createCard({
      track: "fact",
      category: "user_profile",
      title: "Primary editor",
      content: "Primary editor: Neovim",
      asOf: "2026-12-25",
      protected: false,
    });

    const dryRes = await loopbackRequest(port, "/api/memory/sleep/dry-run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tracks: "fact" }),
    });
    expect(dryRes.status).toBe(200);
    const drySummary = JSON.parse(dryRes.body.toString("utf8")) as SleepRunSummary;
    expect(drySummary.dryRun).toBe(true);
    expect(drySummary.factsSuperseded).toBe(1);
    expect(drySummary.conflictsQueued).toBe(1);
    // Dry-run must not mutate DB
    expect(memory.getCardDetail(oldUnprotected.id)?.status).toBe("active");

    const runRes = await loopbackRequest(port, "/api/memory/sleep/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tracks: "fact" }),
    });
    expect(runRes.status).toBe(202);
    const { job } = JSON.parse(runRes.body.toString("utf8")) as { job: MemoryJobSummary };
    await memory.sleep.waitForActiveRun();

    const statusRes = await loopbackRequest(port, "/api/memory/sleep/status");
    expect(statusRes.status).toBe(200);
    const status = JSON.parse(statusRes.body.toString("utf8")) as SleepStatusResponse;
    expect(status.pendingConflicts).toHaveLength(1);
    expect(status.pendingConflicts[0].protectedCardId).toBe(oldProtected.id);
    expect(memory.getCardDetail(oldUnprotected.id)?.status).toBe("superseded");
    expect(memory.getCardDetail(oldProtected.id)?.status).toBe("active");

    // Resolve conflict -> accept, then undo conflict resolution
    const propId = status.pendingConflicts[0].id;
    const resolveRes = await loopbackRequest(
      port,
      `/api/memory/sleep/conflicts/${encodeURIComponent(propId)}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "accept" }),
      },
    );
    expect(resolveRes.status).toBe(200);
    const { proposal: accepted } = JSON.parse(resolveRes.body.toString("utf8")) as {
      proposal: SleepConflictProposal;
    };
    expect(accepted.status).toBe("accepted");
    expect(memory.getCardDetail(oldProtected.id)?.status).toBe("superseded");

    const undoConflictRes = await loopbackRequest(
      port,
      `/api/memory/sleep/conflicts/${encodeURIComponent(propId)}/undo`,
      { method: "POST" },
    );
    expect(undoConflictRes.status).toBe(200);
    expect(memory.getCardDetail(oldProtected.id)?.status).toBe("active");

    // Undo entire Sleep run
    const undoRunRes = await loopbackRequest(
      port,
      `/api/memory/sleep/runs/${encodeURIComponent(job.id)}/undo`,
      { method: "POST" },
    );
    expect(undoRunRes.status).toBe(200);
    expect(memory.getCardDetail(oldUnprotected.id)?.status).toBe("active");
    expect(memory.getCardDetail(oldUnprotected.id)?.supersededBy).toBeNull();
  });

  it("previews Sleep against the same effective budget as live recall", async () => {
    const { memory, port } = await startMemoryHttpServer({
      config: { enabled: true, budget_chars: 200 },
    });
    await memory.updateSettings({ embedderMode: "fts-only" });
    for (const id of ["rule-a", "rule-b"]) {
      memory.createCard({
        id,
        track: "behavior",
        content: "Never deploy without approval. Review logs before deployment.",
        protected: false,
      });
    }
    const preview = async () => {
      const response = await loopbackRequest(port, "/api/memory/sleep/dry-run", { method: "POST" });
      expect(response.status).toBe(200);
      return JSON.parse(response.body.toString("utf8")) as SleepRunSummary;
    };
    expect(await preview()).toMatchObject({ clustersFound: 1, behaviorCardsArchived: 0 });
    await memory.updateSettings({ retrieval: { budgetChars: 2400 } });
    expect(await preview()).toMatchObject({ clustersFound: 1, behaviorCardsArchived: 2 });
  });

  it("handles Channel B dry-run, run, status, and cancel over HTTP", async () => {
    const { memory, port } = await startMemoryHttpServer();
    const mdContent = [
      "## Session Preferences",
      "User: Always prefer minimal runnable workflows instead of speculative abstractions.",
      "---",
      "User: My main workstation runs macOS on Apple Silicon.",
    ].join("\n");

    const dryRes = await loopbackRequest(port, "/api/memory/channel-b/dry-run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceType: "markdown",
        content: mdContent,
        fileName: "notes.md",
      }),
    });
    expect(dryRes.status).toBe(200);
    const preview = JSON.parse(dryRes.body.toString("utf8")) as ChannelBDryRunResponse;
    expect(preview.sourceType).toBe("markdown");
    expect(preview.newChunks).toBeGreaterThanOrEqual(2);

    const runRes = await loopbackRequest(port, "/api/memory/channel-b/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceType: "markdown",
        content: mdContent,
        fileName: "notes.md",
      }),
    });
    expect(runRes.status).toBe(202);
    const { job } = JSON.parse(runRes.body.toString("utf8")) as { job: MemoryJobSummary };
    const finished = await memory.channelB.waitForJob(job.id);
    expect(finished?.status).toBe("completed");

    const statusRes = await loopbackRequest(port, "/api/memory/channel-b/status");
    expect(statusRes.status).toBe(200);
    const status = JSON.parse(statusRes.body.toString("utf8")) as ChannelBStatusResponse;
    expect(status.recentJobs.some((j) => j.id === job.id && j.status === "completed")).toBe(true);

    // Invalid distillerMode must return 400 (never fail open)
    const badModeRes = await loopbackRequest(port, "/api/memory/channel-b/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceType: "markdown",
        content: mdContent,
        distillerMode: "offine",
      }),
    });
    expect(badModeRes.status).toBe(400);
  });
});

it("rejects missing, non-JSON and unknown embedding commands before starting a job", async () => {
  const { memory, port } = await startMemoryHttpServer();
  await memory.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "ready" },
  });
  expect(memory.getSettings().embedder.ready).toBe(true);
  for (const [type, body] of [
    ["", ""],
    ["text/plain", '{"mode":"rebuild"}'],
    ["application/json", "{"],
    ["application/json", "null"],
    ["application/json", "{}"],
    ["application/json", '{"mode":"rebuid"}'],
  ]) {
    const response = await loopbackRequest(port, "/api/memory/embedder/rebuild", {
      method: "POST",
      headers: { "content-type": type },
      body,
    });
    expect(response.status).toBe(400);
  }
  expect(memory.listJobs()).toEqual([]);
});

it("changes project binding independently of indexed text and clears supersession on PATCH restore", async () => {
  const { memory, port } = await startMemoryHttpServer();
  const card = memory.createCard({
    track: "behavior",
    content: "Install locally",
    protected: false,
  });
  memory.patchCard(card.id, { status: "archived", supersededBy: "merged" });
  const patch = async (body: unknown, status = 200) => {
    const response = await loopbackRequest(port, `/api/memory/cards/${card.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(status);
    return JSON.parse(response.body.toString("utf8")) as unknown;
  };
  expect(await patch({ status: "active", projectScope: " project-a " })).toMatchObject({
    status: "active",
    supersededBy: null,
    projectScope: "project-a",
    protected: true,
  });
  await patch({ projectScope: 42 }, 400);
  expect(memory.getCardDetail(card.id)?.projectScope).toBe("project-a");
  expect(await patch({ projectScope: null })).toMatchObject({ projectScope: null });
});

it("runs cold-start Channel B, auto-index, Sleep, batched recall, extract, and isolated Memory usage accounting", async () => {
  const { memory, port } = await startMemoryHttpServer();
  const chatPrompts: string[] = [];
  const embedBatches: string[][] = [];
  const vectorFor = (text: string): number[] => {
    if (/preview|预览|deploy|部署|发布/i.test(text)) return [0.99, 0.14, 0, 0];
    if (/yubikey|硬件|签名/i.test(text)) return [0, 0, 1, 0];
    return [0, 0, 0, 1];
  };
  const provider = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw) as {
        input?: string[];
        messages?: Array<{ role: string; content: string }>;
      };
      if (req.url === "/v1/embeddings") {
        const inputs = body.input ?? [];
        embedBatches.push(inputs);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            model: "text-embedding-3-large",
            data: inputs.map((text, index) => ({
              object: "embedding",
              index,
              embedding: vectorFor(text),
            })),
            usage: { prompt_tokens: inputs.length * 12, total_tokens: inputs.length * 12 },
          }),
        );
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const system = body.messages?.[0]?.content ?? "";
        const user = body.messages?.[1]?.content ?? "";
        chatPrompts.push(user);
        const parsed = (() => {
          try {
            return JSON.parse(user) as unknown;
          } catch {
            return null;
          }
        })();
        const latestText = Array.isArray(parsed)
          ? String((parsed.at(-1) as { text?: string } | undefined)?.text ?? "")
          : user;
        let content: unknown;
        if (system.includes("Review a cluster of related Behavior memories")) {
          content = {
            keep: [],
            redundancies: [],
            syntheses: [
              {
                sources: ["1", "2"],
                title: "部署前隔离预览检查",
                content: [
                  "Trigger: 部署或发布改动前",
                  "Bad B: 直接跳过隔离预览校验就发布合入",
                  "Good A: 每次部署前必须先做隔离预览校验，发布前先走隔离预览检查再合入",
                  "Why: 避免未验证界面与路由直接上线",
                  "Boundary: 部署发布流程",
                ].join("\n"),
              },
            ],
          };
        } else if (system.includes("Compare the proposed memory")) {
          content = { decision: "unrelated" };
        } else if (latestText.includes("YubiKey")) {
          // Recorded DeepSeek shape: null scopeCondition, empty asOf, omitted track with valid category.
          content = {
            operations: [
              {
                operation: "add",
                card: {
                  category: "environment_infra",
                  title: "YubiKey 硬件签名",
                  content: "密钥：YubiKey 5C NFC 用于 Git 提交签名。",
                  scopeCondition: null,
                  durability: "stable",
                  asOf: "",
                },
              },
            ],
          };
        } else if (latestText.includes("部署前必须做预览校验")) {
          content = {
            operations: [
              {
                operation: "add",
                card: {
                  track: "behavior",
                  category: "preference_taste",
                  title: "部署前预览校验",
                  content: "每次部署前必须先做隔离预览校验。",
                  scopeCondition: "部署发布流程",
                  durability: "stable",
                  asOf: null,
                },
              },
            ],
          };
        } else if (latestText.includes("发布前先走隔离预览检查")) {
          content = {
            operations: [
              {
                operation: "add",
                card: {
                  track: "behavior",
                  category: "preference_taste",
                  title: "发布前隔离预览",
                  content: "发布前先走隔离预览检查再合入。",
                  scopeCondition: "部署发布流程",
                  durability: "stable",
                  asOf: null,
                },
              },
            ],
          };
        } else if (latestText.includes("非法分类样本")) {
          // Recorded DeepSeek failure shape: custom non-enum category must be rejected AFTER billing usage.
          content = {
            operations: [
              {
                operation: "add",
                card: {
                  track: "fact",
                  category: "project_architecture",
                  title: "非法分类",
                  content: "项目架构使用自定义非枚举分类。",
                  scopeCondition: "",
                  durability: "stable",
                  asOf: null,
                },
              },
            ],
          };
        } else if (latestText.includes("统一使用中文汇报")) {
          content = {
            operations: [
              {
                operation: "add",
                card: {
                  track: "behavior",
                  category: "preference_taste",
                  title: "中文汇报偏好",
                  content: "聊天回复统一使用简体中文汇报。",
                  scopeCondition: "",
                  durability: "stable",
                  asOf: null,
                },
              },
            ],
          };
        } else {
          content = { operations: [] };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-cold-start",
            model: "deepseek-chat",
            choices: [
              { index: 0, message: { role: "assistant", content: JSON.stringify(content) } },
            ],
            usage: {
              prompt_tokens: 150,
              completion_tokens: 45,
              total_tokens: 195,
              prompt_cache_hit_tokens: 50,
              prompt_cache_miss_tokens: 100,
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });
  const providerPort = await listenOnLoopback(provider);
  onTestFinished(() => closeLoopback(provider));
  const baseUrl = `http://127.0.0.1:${providerPort}/v1`;

  // 1. Configure shared endpoint + plaintext API key + remote roles.
  const patchRes = await loopbackRequest(port, "/api/memory/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      shared: { baseUrl, apiKey: "sk-cold-start-plain" },
      embedderMode: "openai-compatible",
      openaiCompatible: { model: "text-embedding-3-large", dimensions: 4 },
      extract: { mode: "openai-compatible", model: "deepseek-chat" },
      sleep: { synthesizer: { mode: "openai-compatible", model: "deepseek-chat" } },
      channelB: { distiller: { mode: "openai-compatible", model: "deepseek-chat" } },
    }),
  });
  expect(patchRes.status).toBe(200);
  const settingsGet = await loopbackRequest(port, "/api/memory/settings");
  expect(
    (JSON.parse(settingsGet.body.toString("utf8")) as { settings: MemorySettings }).settings.shared
      .apiKey,
  ).toBe("sk-cold-start-plain");

  // 2. Cold-start Channel B with multiline cred block, YubiKey prose, two close behaviors, and one bad-category draft.
  const archive = [
    "User: 通过下面的账户密码来看\nops_admin\nS3cretP@ss99!",
    "User: 密钥：YubiKey 5C NFC 用于 Git 提交签名。",
    "User: 请记住我的长期规则：每次部署前必须做预览校验。",
    "User: 另外长期习惯是发布前先走隔离预览检查再合入。",
    "User: 记录一条非法分类样本用于验证部分失败。",
  ].join("\n\n");
  const chbStart = await loopbackRequest(port, "/api/memory/channel-b/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceType: "markdown", content: archive, fileName: "cold-start.md" }),
  });
  expect(chbStart.status).toBe(202);
  const chbJob = (JSON.parse(chbStart.body.toString("utf8")) as { job: MemoryJobSummary }).job;
  const chbDone = await memory.channelB.waitForJob(chbJob.id);
  expect(chbDone?.status).toBe("completed");
  expect(chbDone?.failed).toBe(1);
  expect(chbDone?.detail.cardsCreated).toBe(3);
  // Multiline plaintext credential chunk must NEVER leave the machine.
  expect(chatPrompts.some((p) => p.includes("S3cretP@ss99"))).toBe(false);

  // Automatic remote embedding must cover all 3 Channel B cards without manual backfill.
  await vi.waitFor(async () => {
    const statsRes = await loopbackRequest(port, "/api/memory/stats");
    const stats = JSON.parse(statsRes.body.toString("utf8")) as MemoryStats;
    expect(stats.activeCards).toBe(3);
    expect(stats.embeddedForActiveModel).toBe(3);
    expect(stats.pendingEmbeddings).toBe(0);
  });

  // 3. Sleep local preview -> paid draft -> apply -> automatic embedding of synthesized card.
  const previewRes = await loopbackRequest(port, "/api/memory/sleep/dry-run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(previewRes.status).toBe(200);
  const preview = JSON.parse(previewRes.body.toString("utf8")) as SleepRunSummary;
  expect(preview.unindexedBehaviors ?? 0).toBe(0);
  expect(preview.clustersFound).toBe(1);
  expect(preview.nearMiss).toBeDefined();

  const draftRes = await loopbackRequest(port, "/api/memory/sleep/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reviewOnly: true }),
  });
  expect(draftRes.status).toBe(202);
  const draftJob = (JSON.parse(draftRes.body.toString("utf8")) as { job: MemoryJobSummary }).job;
  await memory.sleep.waitForActiveRun();
  const sleepStatus1 = JSON.parse(
    (await loopbackRequest(port, "/api/memory/sleep/status")).body.toString("utf8"),
  ) as SleepStatusResponse;
  const draftSummary = sleepStatus1.history.find((h) => h.jobId === draftJob.id);
  expect(draftSummary?.planId).toBe(draftJob.id);

  const applyRes = await loopbackRequest(port, "/api/memory/sleep/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ planId: draftSummary!.planId }),
  });
  expect(applyRes.status).toBe(202);
  await memory.sleep.waitForActiveRun();
  await vi.waitFor(async () => {
    const stats = JSON.parse(
      (await loopbackRequest(port, "/api/memory/stats")).body.toString("utf8"),
    ) as MemoryStats;
    expect(stats.activeCards).toBe(2); // 1 YubiKey fact + 1 synthesized behavior
    expect(stats.embeddedForActiveModel).toBe(2);
    expect(stats.pendingEmbeddings).toBe(0);
  });

  // 4. Batched multi-view remote recall (1 POST for 2 distinct query views) + online extract.
  const batchesBeforeRecall = embedBatches.length;
  const searchRes = await loopbackRequest(port, "/api/memory/sandbox/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      lastUserTurn: "部署前需要跑预览检查吗",
      recentTurns: ["先确认发布流程", "部署前需要跑预览检查吗"],
    }),
  });
  expect(searchRes.status).toBe(200);
  const searchBody = JSON.parse(searchRes.body.toString("utf8")) as RetrievalSandboxResponse;
  expect(searchBody.hits.length).toBeGreaterThan(0);
  expect(embedBatches.length - batchesBeforeRecall).toBe(1);
  expect(embedBatches.at(-1)?.length).toBe(2);

  memory.capture({
    workspaceId: "ws-cold-start",
    messageId: "msg-extract-1",
    timestamp: Date.now(),
    timeZone: "Asia/Shanghai",
    text: "以后聊天回复请统一使用中文汇报。",
  });
  await vi.waitFor(async () => {
    const stats = JSON.parse(
      (await loopbackRequest(port, "/api/memory/stats")).body.toString("utf8"),
    ) as MemoryStats;
    expect(stats.activeCards).toBe(3);
    expect(stats.embeddedForActiveModel).toBe(3);
  });

  // 5. Usage ledger: Memory tab has all roles (including failed bad-category Channel B call); Chat tab stays clean.
  const memUsageRes = await loopbackRequest(port, "/api/usage/memory?range=24h&granularity=hour");
  expect(memUsageRes.status).toBe(200);
  const memUsage = JSON.parse(memUsageRes.body.toString("utf8")) as MemoryUsageOverviewResponse;
  const roles = new Set(memUsage.byRole.map((r) => r.role));
  expect(roles).toEqual(
    new Set(["channel_b", "sleep", "extract", "embed_index", "embed_query", "resolution"]),
  );
  // Channel B made 4 paid chat calls (3 valid + 1 invalid category) — all 4 billed before validation.
  const chbUsage = memUsage.byRole.find((r) => r.role === "channel_b");
  expect(chbUsage).toMatchObject({
    channel: "127.0.0.1",
    model: "deepseek-chat",
    calls: 4,
    input: 400,
    cacheRead: 200,
    output: 180,
  });

  const chatUsageRes = await loopbackRequest(
    port,
    "/api/usage/overview?range=24h&granularity=hour",
  );
  expect(chatUsageRes.status).toBe(200);
  const chatUsage = JSON.parse(chatUsageRes.body.toString("utf8")) as UsageOverviewResponse;
  expect(chatUsage.count).toBe(0);
  expect(chatUsage.input + chatUsage.cacheRead + chatUsage.cacheWrite + chatUsage.output).toBe(0);
  expect(chatUsage.availableChannels).toEqual([]);
});

it("ties all feedback to acknowledged card versions and blocks only on a session block", async () => {
  const state = {};
  const { memory, port } = await startMemoryHttpServer({
    sessionState: () => state,
    onTurnSettled: (_w, _a, settle) => {
      settle(undefined, "reply");
    },
  });
  await memory.updateSettings({ embedderMode: "fts-only" });
  const card = memory.createCard({ track: "behavior", content: "Use quartzyyy" });
  const query = { id: "input", recentTurns: ["quartzyyy"], messageIds: ["input"] };
  const request = memory.recall.tools(
    "room",
    "owner",
    "project",
    () => true,
    () => query,
  ).memory!;
  const plan = { kind: "plan" as const, compacted: false, availableTokens: 5000 };
  const { traceId } = (await request(plan, "owner"))!;
  const post = (kind: string, version = 1) =>
    loopbackRequest(port, "/api/memory/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ traceId, replyId: "reply", cardId: card.id, version, kind }),
    });
  expect((await post("helpful")).status).toBe(400);
  await request(
    {
      kind: "metrics",
      traceId,
      injected: true,
      requestBytes: null,
      stablePrefixBytes: null,
      cacheRead: null,
      uncachedInput: null,
    },
    "owner",
  );
  expect((await post("helpful", 2)).status).toBe(400);
  expect((await post("unknown")).status).toBe(400);
  const kinds = [
    "irrelevant_here",
    "wrong_content",
    "wrong_scope",
    "outdated",
    "helpful",
    "session_block",
  ];
  for (const kind of kinds) {
    expect(memory.recall.trace("room", "owner").blockedIds).toEqual([]);
    expect((await post(kind)).status).toBe(200);
    if (kind === "irrelevant_here") {
      query.recentTurns.push("carry on");
      query.messageIds.push("next");
      query.id = "next";
      expect((await request(plan, "owner"))?.tail).toBe("");
      query.recentTurns.push("quartzyyy");
      query.messageIds.push("another");
      query.id = "another";
      expect((await request(plan, "owner"))?.tail).toContain("quartzyyy");
    }
  }
  expect(memory.recall.trace("room", "owner").blockedIds).toEqual([card.id]);
  expect((await request(plan, "owner"))?.tail).toBe("");
  const rows = memory.store.db.prepare("SELECT * FROM memory_feedback_events ORDER BY id").all();
  expect(rows.map((row) => row.kind)).toEqual(kinds);
  expect(rows[0]).toMatchObject({
    workspace_id: "room",
    agent_id: "owner",
    message_id: "input",
    reply_id: "reply",
    project_id: "project",
    source: "explicit",
    confidence: 1,
    trace_id: traceId,
    version: card.version,
  });
  memory.recall.block("room", "owner", card.id, false);
  memory.deleteCard(card.id, true);
  const replacement = memory.createCard({
    id: card.id,
    track: "behavior",
    content: "Different card",
  });
  expect(replacement.version).toBe(card.version);
  expect((await post("session_block")).status).toBe(400);
  expect(memory.recall.trace("room", "owner").blockedIds).toEqual([]);
});
