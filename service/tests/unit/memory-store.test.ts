import { dispatchPanelTool } from "../../src/session/panel-dispatch";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { initializePrivateStorage, yaatLayout } from "../../src/storage/layout";
import { cardContentHash, renderCardForPrompt } from "../../src/memory/render";
import { MemoryConflictError } from "../../src/memory/store";
import { MemoryService } from "../../src/memory/service";
import {
  loadMemorySettings,
  loadStoredMemorySettings,
  resolveChannelBDistillerApiKey,
  resolveExtractTarget,
  resolveOpenAiApiKey,
  resolveSleepSynthesizerApiKey,
  saveMemorySettings,
} from "../../src/memory/settings";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { testDirectory } from "./helpers/temp-directory";

/**
 * Build a minimal, valid ONNX protobuf model (ir_version=8, opset=13):
 * ReduceMean over the sequence axis: float32 input_ids [batch, seq] -> sentence_embedding [batch, 1].
 * Uses raw protobuf wire encoding (zero external protobuf dependency).
 */
function buildMinimalMeanOnnx(): Buffer {
  const varint = (n: number): Buffer => {
    const out: number[] = [];
    let v = n >>> 0;
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(v);
    return Buffer.from(out);
  };
  const fieldVarint = (num: number, val: number) =>
    Buffer.concat([varint((num << 3) | 0), varint(val)]);
  const fieldBytes = (num: number, data: Buffer | string) => {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    return Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]);
  };

  // TensorShapeProto: input [batch, seq], output [batch, 1] via ReduceMean(axes=[1], keepdims=1)
  const inShape = Buffer.concat([
    fieldBytes(1, fieldBytes(2, "batch")),
    fieldBytes(1, fieldBytes(2, "seq")),
  ]);
  const outShape = Buffer.concat([
    fieldBytes(1, fieldBytes(2, "batch")),
    fieldBytes(1, fieldVarint(1, 1)),
  ]);
  const makeTypeProto = (shape: Buffer) =>
    fieldBytes(1, Buffer.concat([fieldVarint(1, 1), fieldBytes(2, shape)]));
  const makeValueInfo = (name: string, shape: Buffer) =>
    Buffer.concat([fieldBytes(1, name), fieldBytes(2, makeTypeProto(shape))]);

  // AttributeProto: name="axes" (1), ints=[1] (8), type=INTS=7 (20)
  const attrAxes = Buffer.concat([fieldBytes(1, "axes"), fieldVarint(8, 1), fieldVarint(20, 7)]);
  // AttributeProto: name="keepdims" (1), i=1 (3), type=INT=2 (20)
  const attrKeepdims = Buffer.concat([
    fieldBytes(1, "keepdims"),
    fieldVarint(3, 1),
    fieldVarint(20, 2),
  ]);

  // NodeProto: input="input_ids", output="sentence_embedding", op_type="ReduceMean", attributes
  const node = Buffer.concat([
    fieldBytes(1, "input_ids"),
    fieldBytes(2, "sentence_embedding"),
    fieldBytes(4, "ReduceMean"),
    fieldBytes(5, attrAxes),
    fieldBytes(5, attrKeepdims),
  ]);

  // GraphProto: node (1), name (2), input (11), output (12)
  const graph = Buffer.concat([
    fieldBytes(1, node),
    fieldBytes(2, "minimal_embed"),
    fieldBytes(11, makeValueInfo("input_ids", inShape)),
    fieldBytes(12, makeValueInfo("sentence_embedding", outShape)),
  ]);

  // OperatorSetIdProto: domain="" (1), version=13 (2)
  const opset = Buffer.concat([fieldBytes(1, ""), fieldVarint(2, 13)]);

  // ModelProto: ir_version=8 (1), graph (7), opset_import (8)
  return Buffer.concat([fieldVarint(1, 8), fieldBytes(7, graph), fieldBytes(8, opset)]);
}

describe("state/memory.db, retrieval, Channel A import & dual-mode Embedder", () => {
  it("scopes Pi tool results, protects manual cards and keeps forgotten lineage out of recall", async () => {
    const state = {};
    const svc = new MemoryService(testDirectory("memory-tools-"), { sessionState: () => state });
    onTestFinished(() => svc.close());
    await svc.updateSettings({ embedderMode: "fts-only" });
    const set = {
      instructions: "",
      ...svc.recall.tools(
        "chat",
        "a",
        "here",
        () => true,
        () => ({ id: "turn", recentTurns: ["审稿"] }),
      ),
    };
    const call = async (name: string, params: Record<string, unknown>) =>
      dispatchPanelTool(
        set,
        { kind: "call", name, params, callId: "action" },
        new AbortController().signal,
      );
    const search = async (include_archive = false) =>
      (await call("memory_search", { query: "审稿", include_archive }))!.text;
    svc.createCard({
      id: "locked",
      content: "审稿时核对原文",
      track: "behavior",
      alwaysOnCore: true,
    });
    svc.createCard({
      id: "elsewhere",
      content: "审稿其他项目",
      track: "behavior",
      projectScope: "other",
    });
    for (const scopeCondition of ["drafts", "translations"])
      svc.createCard({
        track: "behavior",
        alwaysOnCore: true,
        scopeCondition,
        content: "审稿请附建议",
      });
    svc.createCard({
      track: "behavior",
      alwaysOnCore: true,
      content: '审稿 {"importRecordKey":"receipt-42"}',
    });
    svc.commitImport({
      content: JSON.stringify([
        {
          id: "rule",
          track: "behavior",
          content: "审稿交付候选稿",
          source_ids: ["hidden-receipt"],
        },
      ]),
    });
    svc.commitImport({
      content: JSON.stringify([
        { id: "source_ids", track: "behavior", content: "Use plain language." },
      ]),
    });
    expect(
      (await call("memory_save", { track: "behavior", content: "Use plain language." }))!.text,
    ).not.toContain("source_ids");
    expect(await search()).toContain("候选稿");
    expect(await search()).not.toMatch(/hidden-receipt|source_ids|其他项目|receipt-42/);
    expect(await call("memory_forget", { id: "locked", version: 1 })).toMatchObject({
      isError: true,
    });
    expect(await call("memory_forget", { id: "rule", version: 2 })).toMatchObject({
      isError: true,
    });
    expect(await call("memory_forget", { id: "rule", version: 1 })).toMatchObject({
      isError: false,
    });
    expect(await search()).not.toContain("候选稿");
    expect(await search(true)).toContain("候选稿");
    expect(svc.getCardDetail("rule")).toMatchObject({
      status: "archived",
      lineage: [{ sourceId: "hidden-receipt" }],
    });
    expect(
      await call("memory_save", { track: "fact", content: "审稿", protected: false, id: "locked" }),
    ).toMatchObject({ isError: true });
    expect(await call("memory_save", { track: "behavior", content: "审稿先查引用" })).toMatchObject(
      { isError: false },
    );
    expect(await search()).toContain("先查引用");
    svc.recall.block("chat", "a", "locked");
    expect(await search(true)).not.toContain("核对原文");
    const request = {
      kind: "plan",
      compacted: false,
      availableTokens: 2048,
    } as const;
    const plan = () => set.memory!(request, "a");
    expect((await plan())?.tail).toContain("先查引用");
    expect(JSON.stringify(await plan())).not.toMatch(/候选稿|其他项目|核对原文|hidden-receipt/);
    svc.recall.block("chat", "a", "locked", false);
    await svc.updateSettings({ retrieval: { layout: "prefix" } });
    const joined = await plan();
    expect(joined?.tail).toBe("");
    expect(joined?.prefix).toContain("先查引用");
    expect(joined?.prefix).toContain("核对原文");
    expect(joined?.prefix).toContain("drafts");
    expect(joined?.prefix).toContain("translations");
    expect(joined?.prefix).not.toContain("receipt-42");
    await svc.updateSettings({ retrieval: { layout: "off" } });
    expect(await plan()).toMatchObject({ prefix: "", tail: "" });
  });
  it.each(["tool", "extract"])(
    "deduplicates overlapping saves when %s finishes first",
    async (first) => {
      const state = {};
      const svc = new MemoryService(testDirectory("mem-order-"), { sessionState: () => state });
      onTestFinished(() => svc.close());
      const tool = svc.recall
        .tools("chat", "agent", undefined, () => true)
        .tools.find((t) => t.name === "memory_save")!;
      const content = "I prefer SI units.";
      const save = () => tool.handler({ track: "behavior", content });
      if (first === "tool") await save();
      svc.capture({
        workspaceId: "chat",
        messageId: "msg",
        text: "Remember that " + content,
        timestamp: Date.now(),
        timeZone: "UTC",
      });
      await vi.waitFor(() => expect(svc.store.getWatermark("extract:chat")).toBe("msg"));
      if (first === "extract") await save();
      expect(svc.listCards().cards).toMatchObject([{ content, version: 1 }]);
    },
  );
  it("keeps explicit saves ordered through an unavailable extraction model", async () => {
    const requests: string[] = [];
    const endpoint = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push(body);
        res.writeHead(503).end();
      });
    });
    const port = await listenOnLoopback(endpoint);
    onTestFinished(() => closeLoopback(endpoint));
    vi.stubEnv("YAAT_MEMORY_EXTRACT_BASE_URL", `http://127.0.0.1:${port}/v1`);
    vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", "offline-test");
    vi.stubEnv("YAAT_MEMORY_EXTRACT_API_KEY", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const svc = new MemoryService(testDirectory("mem-extract-"));
    onTestFinished(() => svc.close());
    const source = { workspaceId: "a", timestamp: Date.now(), timeZone: "UTC", projectId: "p" };
    svc.capture({ ...source, messageId: "1", text: "[From the project lead] Remember this." });
    svc.capture({ ...source, messageId: "2", text: "I prefer concise replies." });
    svc.capture({ ...source, messageId: "3", text: "Remember that I prefer plain text." });
    await vi.waitFor(() => expect(svc.store.getWatermark("extract:a")).toBe("3"));
    expect(requests).toHaveLength(1);
    const request = JSON.parse(requests[0]) as {
      model: string;
      messages: { role: string; content: string }[];
    };
    expect(request).toMatchObject({
      model: "offline-test",
      messages: [{ role: "system" }, { role: "user" }],
    });
    expect(request.messages[1].content).toContain("I prefer concise replies.");
    expect(svc.listCards().cards).toMatchObject([
      { content: "I prefer plain text.", projectScope: "p" },
    ]);
    svc.capture({
      ...source,
      messageId: "infra",
      text: "Remember that the production server runs Debian.",
    });
    await vi.waitFor(() => expect(svc.store.getWatermark("extract:a")).toBe("infra"));
    expect(requests).toHaveLength(1);
    expect(svc.listCards().cards).toContainEqual(
      expect.objectContaining({
        content: "the production server runs Debian.",
        track: "fact",
        category: "environment_infra",
        projectScope: "p",
      }),
    );
    await svc.updateSettings({
      shared: { baseUrl: `http://127.0.0.1:${port}/v1` },
      extract: { connection: "shared", mode: "openai-compatible", model: "selected" },
    });
    svc.capture({ ...source, messageId: "4", text: "I prefer metric units." });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(JSON.parse(requests[1])).toMatchObject({ model: "selected" });
    await vi.waitFor(() => expect(svc.getSettings().settings.extract.lastError).toContain("503"));
    expect(svc.getSettings().settings.extract.lastErrorAt).toBeTypeOf("number");
    expect(svc.store.getWatermark("extract:a")).toBe("infra");
  });

  it("creates private 0600 memory.db with recall and feedback tables and repairs permissions", () => {
    const base = testDirectory("mem-schema-");
    const svc = new MemoryService(base);
    onTestFinished(() => svc.close());

    const layout = yaatLayout(base);
    expect(fs.existsSync(layout.memoryFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(layout.memoryFile).mode & 0o777).toBe(0o600);
      fs.chmodSync(layout.memoryFile, 0o644);
      initializePrivateStorage(layout, true);
      expect(fs.statSync(layout.memoryFile).mode & 0o777).toBe(0o600);
    }

    const tables = svc.store.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts_%' ORDER BY name",
      )
      .all()
      .map((r) => String(r.name));
    expect(tables).toEqual([
      "memories",
      "memories_fts",
      "memory_confirmations",
      "memory_embeddings",
      "memory_feedback_events",
      "memory_jobs",
      "memory_lineage",
      "memory_recall_log",
      "memory_watermarks",
    ]);
  });

  it("separates always_on_core from protected and excludes source_ids from prompt renderers", () => {
    const base = testDirectory("mem-flags-");
    const svc = new MemoryService(base);
    onTestFinished(() => svc.close());

    const committed = svc.commitImport({
      content: JSON.stringify([
        {
          id: "CARD-1",
          track: "behavior",
          category: "preference_taste",
          title: "Prefer concise diffs",
          content: "Keep edits minimal and focused.",
          scope_condition: "All TypeScript edits",
          source_ids: ["L1-0001", "L1-0002"],
        },
      ]),
      options: { triggerEmbeddingBackfill: false },
    });
    expect(committed.created).toBe(1);

    const before = svc.getCardDetail("CARD-1")!;
    expect(before.alwaysOnCore).toBe(false);
    expect(before.protected).toBe(false);
    expect(before.lineage.map((e) => e.sourceId)).toEqual(["L1-0001", "L1-0002"]);

    // Model-facing prompt renderer MUST never leak source_ids or import keys!
    const rendered = renderCardForPrompt(before);
    expect(rendered).toContain("Prefer concise diffs");
    expect(rendered).not.toContain("L1-0001");
    expect(rendered).not.toContain("L1-0002");
    expect(rendered).not.toContain("import_record_key");
    expect(before.promptPreview).toBe(rendered);

    // Inline substantive edit bumps version+1 and auto-sets protected=1 WITHOUT setting always_on_core!
    const edited = svc.patchCard("CARD-1", {
      content: "Keep edits minimal, focused, and reversible.",
    })!;
    expect(edited.version).toBe(2);
    expect(edited.protected).toBe(true);
    expect(edited.alwaysOnCore).toBe(false);

    // Re-importing the same key does not silently overwrite a protected card!
    const reimport = svc.commitImport({
      content: JSON.stringify([
        {
          id: "CARD-1",
          track: "behavior",
          category: "preference_taste",
          title: "Prefer concise diffs",
          content: "Overwrite attempt",
          source_ids: ["L1-0001"],
        },
      ]),
      options: { triggerEmbeddingBackfill: false },
    });
    expect(reimport.protectedSkipped).toBe(1);
    expect(svc.getCardDetail("CARD-1")!.content).toBe(
      "Keep edits minimal, focused, and reversible.",
    );
  });

  it("supports JSONL, JSON, and Markdown bulk import with side-effect-free dry-run and idempotent upsert", () => {
    const base = testDirectory("mem-import-");
    const svc = new MemoryService(base);
    onTestFinished(() => svc.close());

    const jsonl = [
      JSON.stringify({
        id: "B-1",
        category: "lesson_antipattern",
        content: "治理短句需要形式化规则。",
        source_ids: ["L1-SHARED", "L1-A"],
      }),
      "{bad json line",
      JSON.stringify({
        id: "B-2",
        category: "preference_taste",
        content: "避免零碎短句堆砌。",
        source_ids: ["L1-SHARED", "L1-B"],
      }),
    ].join("\n");

    const preview = svc.dryRunImport({ content: jsonl });
    expect(preview.detectedFormat).toBe("jsonl");
    expect(preview.validRows).toBe(2);
    expect(preview.invalidRows).toHaveLength(1);
    expect(preview.countsByTrack).toEqual({ fact: 0, behavior: 2 });
    expect(preview.newCount).toBe(2);
    expect(preview.lineageEdgeCount).toBe(4);
    expect(preview.distinctSourceCount).toBe(3);
    expect(preview.missingSourceSentAtCount).toBe(2);
    // Dry-run MUST write nothing!
    expect(svc.getStats().totalCards).toBe(0);

    const first = svc.commitImport({
      content: jsonl,
      options: { triggerEmbeddingBackfill: false },
    });
    expect(first.created).toBe(2);
    expect(first.lineageEdgesRecorded).toBe(4);

    // Re-import is strictly idempotent: 0 duplicates, 0 new rows.
    const second = svc.commitImport({
      content: jsonl,
      options: { triggerEmbeddingBackfill: false },
    });
    expect(second.created).toBe(0);
    expect(second.unchanged).toBe(2);
    expect(second.existingDuplicateCount).toBe(2);
    expect(svc.getStats().totalCards).toBe(2);

    // Both cards share L1-SHARED without collapsing!
    const detail1 = svc.getCardDetail("B-1")!;
    const sharedEdge = detail1.lineage.find((e) => e.sourceId === "L1-SHARED")!;
    expect(sharedEdge.sharedWithIds).toEqual(["B-2"]);

    // Markdown import
    const md = [
      "## Local Workstation Rule",
      "Track: fact",
      "Category: environment_infra",
      "Scope: GPU tasks",
      "Sources: L1-GPU-1",
      "",
      "win4090 is shared with gaming and must not stay locked for daily use.",
    ].join("\n");
    const mdRes = svc.commitImport({ content: md, options: { triggerEmbeddingBackfill: false } });
    expect(mdRes.detectedFormat).toBe("markdown");
    expect(mdRes.created).toBe(1);
    expect(mdRes.countsByTrack.fact).toBe(1);
  });

  it("keeps identical text under distinct explicit keys and scopes separate", () => {
    const svc = new MemoryService(testDirectory("mem-keys-"));
    onTestFinished(() => svc.close());
    const req = {
      content: JSON.stringify(
        ["a", "b"].map((key) => ({
          import_record_key: key,
          track: "fact",
          category: "tools",
          title: "Build",
          content: "Run tests",
          scope_condition: key,
          source_ids: [`source-${key}`],
        })),
      ),
    };
    const preview = svc.dryRunImport(req);
    expect(preview.newCount).toBe(2);
    expect(new Set(preview.sample.map((item) => item.id)).size).toBe(2);
    expect(svc.commitImport(req)).toMatchObject({ created: 2, sample: preview.sample });
    for (const { id, importRecordKey } of preview.sample) {
      expect(svc.getCardDetail(id)).toMatchObject({
        scopeCondition: importRecordKey,
        lineage: [{ sourceId: `source-${importRecordKey}` }],
      });
    }
  });

  it("rejects conflicting ID claims in the same batch and against imported and manual cards", () => {
    const svc = new MemoryService(testDirectory("mem-conflict-"));
    onTestFinished(() => svc.close());
    const first = { id: "card", import_record_key: "a", content: "first", source_ids: ["one"] };
    const other = { id: "card", import_record_key: "b", content: "second", source_ids: ["two"] };
    const manual = svc.createCard({ track: "fact", content: "manual" });
    for (const rows of [[first, other], [other], [{ ...other, id: manual.id }]]) {
      const req = { content: JSON.stringify(rows) };
      const expected = {
        validRows: rows.length - 1,
        invalidRows: [{ reason: `Conflicting identity mapping for id "${rows.at(-1)!.id}"` }],
      };
      expect(svc.dryRunImport(req)).toMatchObject(expected);
      expect(svc.commitImport(req)).toMatchObject({
        ...expected,
        created: rows.length - 1,
        updated: 0,
      });
    }
    const card = svc.getCardDetail("card")!;
    expect(() =>
      svc.store.commitImportedBatch([{ ...card, importRecordKey: "b", sourceIds: ["two"] }]),
    ).toThrow(RangeError);
    expect(svc.getCardDetail("card")).toMatchObject({
      content: "first",
      lineage: [{ sourceId: "one" }],
    });
    expect(svc.getCardDetail(manual.id)).toMatchObject({ content: "manual", lineage: [] });
  });

  it("rejects crossed import identities in preview and commit", () => {
    const svc = new MemoryService(testDirectory("mem-crossed-"));
    onTestFinished(() => svc.close());
    svc.commitImport({
      content: JSON.stringify([
        { id: "A", import_record_key: "a", content: "first" },
        { id: "B", import_record_key: "b", content: "second" },
      ]),
    });
    const a = svc.getCardDetail("A")!;
    const b = svc.getCardDetail("B")!;
    for (const id of ["B", "unused"]) {
      const req = { content: JSON.stringify([{ id, import_record_key: "a", content: "changed" }]) };
      const rejected = {
        validRows: 0,
        invalidRows: [{ reason: `Conflicting identity mapping for id "${id}"` }],
      };
      expect(svc.dryRunImport(req)).toMatchObject(rejected);
      expect(svc.commitImport(req)).toMatchObject({ ...rejected, created: 0, updated: 0 });
      expect(svc.getCardDetail("A")).toEqual(a);
      expect(svc.getCardDetail("B")).toEqual(b);
    }
  });

  it("rolls back the entire direct import batch on a crossed identity", () => {
    const svc = new MemoryService(testDirectory("mem-rollback-"));
    onTestFinished(() => svc.close());
    svc.commitImport({
      content: JSON.stringify([
        { id: "A", import_record_key: "a", content: "first" },
        { id: "B", import_record_key: "b", content: "second" },
      ]),
    });
    const a = svc.getCardDetail("A")!;
    const b = svc.getCardDetail("B")!;
    expect(() =>
      svc.store.commitImportedBatch([
        { ...b, importRecordKey: "b", content: "rollback", sourceIds: ["two"] },
        { ...b, importRecordKey: "a", content: "changed", sourceIds: ["one"] },
      ]),
    ).toThrow(RangeError);
    expect(svc.getCardDetail("A")).toEqual(a);
    expect(svc.getCardDetail("B")).toEqual(b);
  });

  it("rejects a different explicit id before merging duplicate lineage", () => {
    const svc = new MemoryService(testDirectory("mem-crossed-lineage-"));
    onTestFinished(() => svc.close());
    const req = {
      content: JSON.stringify([
        { id: "A", import_record_key: "a", content: "first", source_ids: ["one"] },
        { id: "B", import_record_key: "a", content: "second", source_ids: ["two"] },
      ]),
    };
    const expected = { validRows: 1, invalidRows: [{ row: 2 }], intraBatchDuplicateCount: 0 };
    expect(svc.dryRunImport(req)).toMatchObject({ ...expected, lineageEdgeCount: 1 });
    expect(svc.commitImport(req)).toMatchObject({
      ...expected,
      created: 1,
      lineageEdgesRecorded: 1,
    });
    expect(svc.getCardDetail("A")).toMatchObject({
      content: "first",
      lineage: [{ sourceId: "one" }],
    });
    expect(svc.getCardDetail("B")).toBeNull();
  });

  it("merges unique lineage edges for duplicate import keys", () => {
    const svc = new MemoryService(testDirectory("mem-edges-"));
    onTestFinished(() => svc.close());
    const req = {
      content: JSON.stringify(
        [
          ["one", "shared"],
          ["shared", "two"],
        ].map((source_ids) => ({
          id: "card",
          import_record_key: "k",
          content: "text",
          source_ids,
        })),
      ),
    };
    expect(svc.dryRunImport(req)).toMatchObject({
      intraBatchDuplicateCount: 1,
      lineageEdgeCount: 3,
    });
    expect(svc.commitImport(req)).toMatchObject({ created: 1, lineageEdgesRecorded: 3 });
    expect(
      svc
        .getCardDetail("card")!
        .lineage.map((e) => e.sourceId)
        .sort(),
    ).toEqual(["one", "shared", "two"]);
  });

  it("protects manual edits on reimport unless the edit explicitly opts out", () => {
    const svc = new MemoryService(testDirectory("mem-protect-"));
    onTestFinished(() => svc.close());
    const req = { content: JSON.stringify([{ id: "A", content: "original" }]) };
    svc.commitImport(req);
    expect(svc.getCardDetail("A")?.protected).toBe(false);
    expect(svc.patchCard("A", { content: "edited" })).toMatchObject({
      version: 2,
      protected: true,
      alwaysOnCore: false,
    });
    expect(svc.commitImport(req)).toMatchObject({ protectedSkipped: 1, updated: 0 });
    expect(svc.getCardDetail("A")).toMatchObject({ version: 2, content: "edited" });
    expect(svc.patchCard("A", { content: "edited again", protected: false })?.protected).toBe(
      false,
    );
    expect(svc.commitImport(req)).toMatchObject({ protectedSkipped: 0, updated: 1 });
    expect(svc.getCardDetail("A")?.content).toBe("original");
  });

  it("previews the same import actions and warnings that commit applies", () => {
    const svc = new MemoryService(testDirectory("mem-preview-"));
    onTestFinished(() => svc.close());
    const rows = ["same", "protected", "update", "new"].map((id) => ({ id, content: id }));
    svc.commitImport({ content: JSON.stringify(rows.slice(0, 3)) });
    svc.patchCard("protected", { content: "manual" });
    rows[2].content = "changed";
    const content = JSON.stringify([...rows, { id: "invalid" }]);
    const preview = svc.dryRunImport({ content });
    expect(preview).toMatchObject({
      newCount: 1,
      updateCount: 1,
      unchangedCount: 1,
      protectedSkipCount: 1,
      existingDuplicateCount: 3,
    });
    expect(preview.sample.map((item) => item.action)).toEqual([
      "unchanged",
      "protected_skip",
      "update",
      "create",
    ]);
    expect(preview.warnings).toEqual([
      "4 record(s) have no original message timestamp (the observed date label will be used for display and fact recency).",
      "1 malformed row(s) will be skipped.",
      "1 existing card(s) have changes and will be updated.",
      "1 protected card(s) will be skipped to preserve manual edits.",
      "1 existing card(s) are identical and will be left unchanged.",
    ]);
    expect(svc.commitImport({ content })).toMatchObject({
      ...preview,
      created: 1,
      updated: 1,
      unchanged: 1,
      protectedSkipped: 1,
    });
    const overwrite = { content, options: { overwriteProtected: true } };
    const next = svc.dryRunImport(overwrite);
    expect(next).toMatchObject({
      newCount: 0,
      updateCount: 1,
      unchangedCount: 3,
      protectedSkipCount: 0,
      existingDuplicateCount: 4,
    });
    expect(next.sample[1].action).toBe("update");
    expect(svc.commitImport(overwrite)).toMatchObject({
      ...next,
      created: 0,
      updated: 1,
      unchanged: 3,
      protectedSkipped: 0,
    });
  });

  it("skips oversized first hits and keeps scanning within the character budget", async () => {
    const svc = new MemoryService(testDirectory("mem-budget-"));
    onTestFinished(() => svc.close());
    const large = svc.createCard({ track: "behavior", content: "needle thread ".repeat(30) });
    const small = svc.createCard({ track: "behavior", content: "needle" });
    const query = { mode: "fts", lastUserTurn: "needle thread", minScore: 0 } as const;
    expect((await svc.searchSandbox(query)).hits.map((h) => h.card.id)).toEqual([
      large.id,
      small.id,
    ]);
    const result = await svc.searchSandbox({ ...query, budgetChars: 200 });
    expect(result.hits.map((h) => h.card.id)).toEqual([small.id]);
    expect(result.meta.usedChars).toBeLessThanOrEqual(200);
  });

  it("enforces zero and rejects negative sandbox budgets", async () => {
    const svc = new MemoryService(testDirectory("mem-zero-budget-"));
    onTestFinished(() => svc.close());
    svc.createCard({ track: "behavior", content: "needle" });
    const query = { mode: "fts", lastUserTurn: "needle" } as const;
    expect.soft(await svc.searchSandbox({ ...query, budgetChars: 0 })).toMatchObject({
      hits: [],
      meta: { usedChars: 0 },
    });
    await expect(svc.searchSandbox({ ...query, budgetChars: -10 })).rejects.toThrow(RangeError);
  });

  it("returns no hits when every matching card exceeds the budget", async () => {
    const svc = new MemoryService(testDirectory("mem-no-fit-"));
    onTestFinished(() => svc.close());
    svc.createCard({ track: "behavior", content: "needle ".repeat(40) });
    expect(
      await svc.searchSandbox({ mode: "fts", lastUserTurn: "needle", budgetChars: 200 }),
    ).toMatchObject({ hits: [], meta: { usedChars: 0 } });
  });

  it("refreshes cached vector membership on restore and archive without losing embeddings", async () => {
    const server = http.createServer((_req, res) =>
      res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] })),
    );
    const port = await listenOnLoopback(server);
    onTestFinished(() => closeLoopback(server));
    const svc = new MemoryService(testDirectory("mem-restore-"));
    onTestFinished(() => svc.close());
    await svc.updateSettings({
      embedderMode: "openai-compatible",
      openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test" },
    });
    const topic = svc.createCard({ track: "fact", content: "topic", protected: false });
    const other = svc.createCard({ track: "fact", content: "other" });
    svc.store.upsertEmbeddingsBatch(
      [topic, other].map((card) => ({
        memoryId: card.id,
        modelId: svc.embedder.getActiveModelId()!,
        dimensions: 2,
        vector: card === topic ? Float32Array.of(1, 0) : Float32Array.of(0.8, 0.6),
        contentHash: cardContentHash(card),
      })),
    );
    const search = async () => {
      const result = await svc.searchSandbox({ mode: "vector", lastUserTurn: "topic" });
      expect(result.meta.usedVector).toBe(true);
      return result.hits.map((h) => h.card.id);
    };
    svc.patchCard(topic.id, { status: "archived" });
    expect(await search()).toEqual([other.id]);
    expect(svc.restoreCard(topic.id)).toMatchObject({
      hasActiveEmbedding: true,
      protected: true,
      alwaysOnCore: false,
      supersededBy: null,
    });
    expect((await search())[0]).toBe(topic.id);
    svc.patchCard(topic.id, { status: "archived" });
    expect(await search()).toEqual([other.id]);
  });

  it("does not create a scoped backfill job for already indexed, archived or deleted cards", async () => {
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests++;
      res.end(JSON.stringify({ data: [{ embedding: [1] }] }));
    });
    const port = await listenOnLoopback(server);
    onTestFinished(() => closeLoopback(server));
    const svc = new MemoryService(testDirectory("mem-empty-backfill-"));
    onTestFinished(() => svc.close());
    await svc.updateSettings({
      embedderMode: "openai-compatible",
      openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test" },
    });
    const indexed = svc.createCard({ track: "fact", content: "Indexed" });
    const archived = svc.createCard({ track: "fact", content: "Archived" });
    const deleted = svc.createCard({ track: "fact", content: "Deleted" });
    svc.deleteCard(archived.id);
    svc.deleteCard(deleted.id, true);
    svc.startEmbeddingJob("rebuild");
    await svc.waitForActiveEmbedJob();
    expect(svc.getCardDetail(indexed.id)?.hasActiveEmbedding).toBe(true);
    const jobs = svc.listJobs();
    expect(jobs).toMatchObject([
      { kind: "embed_rebuild", status: "completed", processed: 1, total: 1 },
    ]);
    expect(
      svc.startEmbeddingJob("backfill", { cardIds: [indexed.id, archived.id, deleted.id] }),
    ).toBeNull();
    expect(svc.listJobs()).toEqual(jobs);
    expect(requests).toBe(1);
  });

  it("repairs only matching archive guesses on opt-in reimport and keeps explicit scopes", async () => {
    const dir = testDirectory("memory-project-guess-");
    const before = new MemoryService(dir);
    const original = [
      "guess",
      "explicit",
      "edited",
      "different",
      "missing",
      "mixed",
      "archived",
    ].map((id) => ({ id, content: "Loopflow " + id, source_ids: ["source-" + id] }));
    // Older imports persisted a guessed label exactly like an explicit binding.
    before.commitImport({
      content: JSON.stringify(original.map((row) => ({ ...row, project_scope: "A" }))),
    });
    before.patchCard("edited", { content: "Manual correction" });
    before.deleteCard("archived");
    // Restore the on-disk schema that predates binding provenance.
    before.store.db.exec(
      "ALTER TABLE memories DROP COLUMN scope_unverified; DROP TABLE memory_recall_log; DROP TABLE memory_feedback_events; DROP TABLE memory_confirmations;",
    );
    await before.close();
    const state = {};
    const svc = new MemoryService(dir, { sessionState: () => state });
    onTestFinished(() => svc.close());
    const content = JSON.stringify([
      ...original.map((row) => ({
        ...row,
        ...(row.id !== "missing" && { project_guess: row.id === "different" ? "B" : "A" }),
        ...(row.id === "explicit" && { projectScope: "A" }),
      })),
      { ...original[5], project_scope: "A" },
    ]);
    expect(svc.store.db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    expect(svc.store.db.prepare("SELECT count(*) AS n FROM memory_recall_log").get()?.n).toBe(0);
    const search = () =>
      svc.recall
        .tools("w", "a", undefined, () => true)
        .tools.find((t) => t.name === "memory_search")!
        .handler({ query: "Loopflow" });
    expect(svc.commitImport({ content })).toMatchObject({ updated: 0, projectGuessCount: 1 });
    expect(await search()).not.toContain("Loopflow");
    const req = { content, options: { reconcileProjectGuesses: true } };
    const preview = svc.dryRunImport(req);
    expect(preview).toMatchObject({
      updateCount: 1,
      protectedSkipCount: 1,
      unchangedCount: 5,
      projectGuessCount: 1,
    });
    expect(svc.store.getCard("guess")?.projectScope).toBe("A");
    expect(svc.commitImport(req)).toMatchObject({
      ...preview,
      updated: 1,
      lineageEdgesRecorded: 0,
    });
    expect(svc.getCardDetail("guess")).toMatchObject({
      projectScope: null,
      version: 2,
      lineage: [{ sourceId: "source-guess" }],
    });
    expect(await search()).toContain("Loopflow guess");
    for (const { id } of original.slice(1)) expect(svc.store.getCard(id)?.projectScope).toBe("A");
    expect(svc.store.getCard("edited")).toMatchObject({
      content: "Manual correction",
      protected: true,
    });
    expect(svc.commitImport(req)).toMatchObject({ updated: 0, unchanged: 6, protectedSkipped: 1 });
    // Rebind the repaired card, confirm a same-value explicit scope and
    // create a new explicit card. None can be widened by a future repair.
    const scoped = [original[0], original[1], { id: "new", content: "Loopflow new" }];
    svc.commitImport({
      content: JSON.stringify(scoped.map((row) => ({ ...row, project_scope: "A" }))),
    });
    const repeat = {
      ...req,
      content: JSON.stringify(scoped.map((row) => ({ ...row, project_guess: "A" }))),
    };
    expect(svc.commitImport(repeat)).toMatchObject({ updated: 0, unchanged: 3 });
    for (const { id } of scoped) expect(svc.store.getCard(id)?.projectScope).toBe("A");
    expect(await search()).not.toContain("Loopflow");
  });

  it("persists metadata-only reimports without clearing omitted fields", () => {
    const svc = new MemoryService(testDirectory("mem-meta-"));
    onTestFinished(() => svc.close());
    const commit = (metadata: Record<string, string>) =>
      svc.commitImport({
        content: JSON.stringify([
          { id: "card", import_record_key: "k", content: "text", ...metadata },
        ]),
      });
    commit({});
    const fields = {
      sourceSentAt: "2026-01-01",
      sourceTz: "UTC",
      confidence: "high",
      projectScope: "local",
    };
    for (const [key, value] of Object.entries(fields)) {
      expect(commit({ [key]: value })).toMatchObject({ updated: 1, unchanged: 0 });
    }
    expect(commit({})).toMatchObject({ updated: 0, unchanged: 1 });
    expect(svc.getCardDetail("card")).toMatchObject(fields);
  });

  it("skips stale, archived and deleted cards when committing embeddings", () => {
    const svc = new MemoryService(testDirectory("mem-vectors-"));
    onTestFinished(() => svc.close());
    const cards = ["edited", "archived", "deleted", "current"].map((content) =>
      svc.createCard({ track: "fact", content }),
    );
    svc.patchCard(cards[0].id, { scopeCondition: "new scope" });
    svc.deleteCard(cards[1].id);
    svc.deleteCard(cards[2].id, true);
    svc.store.upsertEmbeddingsBatch(
      cards.map((card) => ({
        memoryId: card.id,
        modelId: "test",
        dimensions: 1,
        vector: Float32Array.of(1),
        contentHash: cardContentHash(card),
      })),
    );
    expect(svc.store.db.prepare("SELECT memory_id FROM memory_embeddings").all()).toEqual([
      { memory_id: cards[3].id },
    ]);
  });

  it("scores Chinese compounds without particle fragments or absent-term IDF", async () => {
    const svc = new MemoryService(testDirectory("mem-terms-"));
    onTestFinished(() => svc.close());
    svc.createCard({ track: "fact", content: "服务器写代码用编辑器，宽带和路由器。" });
    svc.createCard({ track: "fact", content: "我的 你的 样的 我对 我查 和假" });
    const search = async (lastUserTurn: string) =>
      (await svc.searchSandbox({ lastUserTurn, mode: "fts", minScore: 0 })).hits;
    expect
      .soft(await search("服务器写代码用什么编辑器"))
      .toMatchObject([{ matchedTerms: ["服务器", "代码", "编辑器"] }]);
    const hits = await search("帮我查一下我的宽带和路由器");
    expect.soft(hits).toMatchObject([{ matchedTerms: ["宽带", "路由器"] }]);
    expect
      .soft((await search("我对这样的宽带和路由器 xyzunknown"))[0].ftsScore)
      .toBe((await search("宽带 路由器"))[0].ftsScore);
    expect.soft(await search("你的服务器和假设")).toMatchObject([{ matchedTerms: ["服务器"] }]);
  });

  it("keeps literal bigrams and separates verbs from compound objects", async () => {
    const svc = new MemoryService(testDirectory("mem-boundaries-"));
    onTestFinished(() => svc.close());
    svc.createCard({ track: "fact", content: "通用编码，检查宽度，文件大小" });
    const card = svc.createCard({
      track: "fact",
      content: "编辑器，宽带升级，数据库读写分离，读写锁和手写笔，大小写敏感，地点在东西湖",
    });
    for (const [query, term] of [
      ["用编辑器", "编辑器"],
      ["查宽带", "宽带"],
      ["读写", "读写"],
      ["读写锁", "读写锁"],
      ["手写笔", "手写笔"],
      ["查一下读写锁", "读写锁"],
      ["我的手写笔", "手写笔"],
      ["大小写", "大小写"],
      ["东西湖", "东西湖"],
    ]) {
      const { hits } = await svc.searchSandbox({ lastUserTurn: query, mode: "fts" });
      expect.soft(hits).toMatchObject([{ card: { id: card.id }, matchedTerms: [term] }]);
    }
  });

  it("filters Cards by every whitespace-separated literal across fields before paging", () => {
    const svc = new MemoryService(testDirectory("mem-and-"));
    onTestFinished(() => svc.close());
    const card = svc.createCard({ track: "fact", title: "OpenAI 宽带", content: "路由器 KEY" });
    svc.createCard({ track: "fact", content: "OpenAI 宽带" });
    for (const q of ["openai key", " 路由器\t 宽带 "]) {
      expect.soft(svc.listCards({ q })).toMatchObject({ total: 1, cards: [{ id: card.id }] });
      expect.soft(svc.listCards({ q, offset: 1 })).toEqual({ total: 1, cards: [] });
    }
  });

  it("matches 2-char CJK queries offline, supports dual-view interleave, zero-recall suppression, fact-only recency, and budget", async () => {
    const base = testDirectory("mem-retrieval-");
    const svc = new MemoryService(base);
    onTestFinished(() => svc.close());
    await svc.updateSettings({ embedderMode: "fts-only" });

    svc.commitImport({
      content: JSON.stringify([
        {
          id: "C-SHORT-1",
          track: "behavior",
          category: "lesson_antipattern",
          title: "短句治理原则",
          content: "用户要求治理短句时先确认方向，再用形式化规则减少碎短句。",
          as_of: "2024-01-01",
        },
        {
          id: "C-REVIEW-1",
          track: "behavior",
          category: "preference_taste",
          title: "审稿闭环策略",
          content: "多轮自动审稿流程必须把候选稿交给用户裁决，未经确认不开启下一批。",
          as_of: "2026-12-01",
        },
        {
          id: "C-NET-OLD",
          track: "fact",
          category: "environment_infra",
          title: "旧宽带",
          content: "家里使用联通宽带线路配置。",
          as_of: "2022-01-01",
        },
        {
          id: "C-NET-NEW",
          track: "fact",
          category: "environment_infra",
          title: "新宽带",
          content: "家里使用联通宽带线路配置。",
          as_of: "2026-12-20",
        },
        {
          id: "C-ARCHIVED",
          track: "behavior",
          category: "preference_taste",
          title: "已归档短句",
          content: "归档的短句规则不应被召回。",
        },
        {
          id: "C-CORE",
          track: "behavior",
          category: "core_rule",
          title: "核心短句",
          content: "核心规则默认单独走 Core，不占动态槽位。",
          always_on_core: true,
        },
      ]),
      options: { triggerEmbeddingBackfill: false },
    });
    svc.patchCard("C-ARCHIVED", { status: "archived" });

    // Offline 2-char CJK queries (raw SQLite trigram fails on 2-char queries!)
    const q1 = await svc.searchSandbox({ lastUserTurn: "短句" });
    expect(q1.meta.effectiveMode).toBe("fts");
    expect(q1.hits.map((h) => h.card.id)).toEqual(["C-SHORT-1"]);
    expect(q1.hits[0].matchedTerms).toContain("短句");

    const q2 = await svc.searchSandbox({ lastUserTurn: "审稿" });
    expect(q2.hits.map((h) => h.card.id)).toEqual(["C-REVIEW-1"]);

    // Fact recency tie-breaker ranks newer fact ahead of older identical fact
    const q3 = await svc.searchSandbox({ lastUserTurn: "联通" });
    expect(q3.hits.map((h) => h.card.id)).toEqual(["C-NET-NEW", "C-NET-OLD"]);
    expect(q3.hits[0].recencyBoost).toBeGreaterThan(q3.hits[1].recencyBoost);

    // Zero-recall threshold suppresses irrelevant short conversational follow-ups
    for (const filler of ["好的", "ok", "继续", "嗯"]) {
      const res = await svc.searchSandbox({ lastUserTurn: filler });
      expect(res.hits).toEqual([]);
      expect(res.meta.suppressedByThreshold).toBe(true);
    }

    // Dual-view interleaves last_user_turn and recent_3_turns cleanly
    const dual = await svc.searchSandbox({
      lastUserTurn: "审稿",
      recentTurns: ["帮我看看之前关于短句的规范"],
    });
    expect(dual.meta.viewsUsed).toEqual(["last_user_turn", "recent_3_turns"]);
    expect(dual.hits.map((h) => h.card.id)).toContain("C-REVIEW-1");
    expect(dual.hits.map((h) => h.card.id)).toContain("C-SHORT-1");

    // Session-blocked IDs are excluded
    const blocked = await svc.searchSandbox({
      lastUserTurn: "短句",
      sessionBlockedIds: ["C-SHORT-1"],
    });
    expect(blocked.hits).toEqual([]);
  });

  it("runs local ONNX inference, unloads cleanly, and supports OpenAI-compatible rebuild + cancel + FTS fallback", async () => {
    const base = testDirectory("mem-embed-");
    const svc = new MemoryService(base);
    onTestFinished(() => svc.close());

    // 1. Place minimal valid ONNX model in local cache and verify real onnxruntime-node execution
    const modelDir = svc.embedder.localModelDir();
    fs.mkdirSync(path.join(modelDir, "onnx"), { recursive: true });
    fs.writeFileSync(path.join(modelDir, "onnx", "model_quantized.onnx"), buildMinimalMeanOnnx());

    const status = await svc.embedder.checkStatus();
    expect(status.runtimeAvailable).toBe(true);
    expect(status.modelDownloaded).toBe(true);
    expect(status.ready).toBe(true);

    svc.createCard({ track: "behavior", title: "Alpha", content: "alpha test rule" });
    svc.createCard({ track: "fact", title: "Beta", content: "beta test fact" });

    const localJob = svc.startEmbeddingJob("rebuild")!;
    await svc.waitForActiveEmbedJob();
    const doneLocal = svc.getJob(localJob.id)!;
    expect(doneLocal.status).toBe("completed");
    expect(doneLocal.processed).toBe(2);
    expect(svc.getStats().embeddedForActiveModel).toBe(2);

    // Hybrid search uses local ONNX vectors
    const localSearch = await svc.searchSandbox({ lastUserTurn: "alpha test rule" });
    expect(localSearch.meta.usedVector).toBe(true);
    expect(localSearch.hits.length).toBeGreaterThan(0);

    // Unload releases model session cleanly
    const afterUnload = await svc.unloadEmbedder();
    expect(afterUnload.modelLoaded).toBe(false);

    // 2. Switch to OpenAI-compatible loopback mock server: old embeddings MUST NOT mix!
    const embedServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer | string) =>
        chunks.push(typeof c === "string" ? Buffer.from(c) : c),
      );
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string[] };
        const data = body.input.map((text, index) => {
          const v = text.includes("alpha") ? [1, 0, 0, 0] : [0, 1, 0, 0];
          return { index, embedding: v };
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data }));
      });
    });
    const port = await listenOnLoopback(embedServer);
    onTestFinished(() => closeLoopback(embedServer));

    await svc.updateSettings({
      embedderMode: "openai-compatible",
      openaiCompatible: {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "test-embed-v1",
        apiKey: "secret-key-should-never-echo",
      },
    });

    // API key is stored privately (0600) and returned in plaintext to the authenticated owner UI.
    const pubSettings = svc.getSettings().settings;
    expect(pubSettings.openaiCompatible.hasApiKey).toBe(true);
    expect(pubSettings.openaiCompatible.apiKey).toBe("secret-key-should-never-echo");

    // Before rebuild: previous local-onnx embeddings are marked stale and NOT mixed!
    const preRebuildStats = svc.getStats();
    expect(preRebuildStats.embeddedForActiveModel).toBe(0);
    expect(preRebuildStats.staleEmbeddingsOtherModels).toBe(2);

    const oaJob = svc.startEmbeddingJob("rebuild")!;
    await svc.waitForActiveEmbedJob();
    expect(svc.getJob(oaJob.id)!.status).toBe("completed");
    expect(svc.getStats().embeddedForActiveModel).toBe(2);
    expect(svc.getStats().staleEmbeddingsOtherModels).toBe(0);

    const oaSearch = await svc.searchSandbox({ lastUserTurn: "alpha" });
    expect(oaSearch.meta.usedVector).toBe(true);
    expect(oaSearch.hits[0].card.title).toBe("Alpha");

    // Unreachable endpoint falls back gracefully to FTS5-only without throwing!
    await closeLoopback(embedServer);
    const fallbackSearch = await svc.searchSandbox({ lastUserTurn: "alpha" });
    expect(fallbackSearch.meta.usedVector).toBe(false);
    expect(fallbackSearch.meta.effectiveMode).toBe("fts");
    expect(fallbackSearch.hits[0].card.title).toBe("Alpha");
  });

  it("rejects stale card patches and retains protected content on retry", async () => {
    const base = testDirectory("mem-conflict-");
    const svc = new MemoryService(base);
    onTestFinished(() => svc.close());
    const port = await serveMemory(svc);
    svc.commitImport({ content: JSON.stringify([{ id: "A", content: "original" }]) });
    const edited = { version: 2, protected: true, content: "client A", alwaysOnCore: false };
    expect(svc.patchCard("A", { expectedVersion: 1, content: edited.content })).toMatchObject(
      edited,
    );
    const patch = (expectedVersion: unknown) =>
      loopbackRequest(port, "/api/memory/cards/A", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion, alwaysOnCore: true }),
      });
    const stale = await patch(1);
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body.toString())).toEqual({
      error: 'Card "A" was updated elsewhere (expected version 1, current version 2).',
      code: "version_conflict",
      currentVersion: 2,
    });
    expect(() => svc.patchCard("A", { expectedVersion: 1, alwaysOnCore: true })).toThrow(
      MemoryConflictError,
    );
    for (const invalid of [0, -1, 1.5, "2", null]) expect((await patch(invalid)).status).toBe(400);
    expect(svc.getCardDetail("A")).toMatchObject(edited);
    expect((await patch(2)).status).toBe(200);
    expect(svc.getCardDetail("A")).toMatchObject({ ...edited, version: 3, alwaysOnCore: true });
  });

  async function serveMemory(svc: MemoryService) {
    const base = svc.baseDir;
    const handler = new HttpHandler({
      auth: new Auth(() => null),
      webDir: base,
      uploadsDir: path.join(base, "uploads"),
      baseDir: base,
      memory: { baseDir: base, memory: svc },
    });
    const srv = http.createServer((req, res) => handler.handle(req, res));
    const port = await listenOnLoopback(srv);
    onTestFinished(() => closeLoopback(srv));

    return port;
  }

  it("serves /api/memory/* HTTP endpoints cleanly", async () => {
    const base = testDirectory("mem-http-");
    const svc = new MemoryService(base);
    onTestFinished(() => svc.close());
    await svc.updateSettings({ embedderMode: "fts-only" });

    const port = await serveMemory(svc);
    const createRes = await loopbackRequest(port, "/api/memory/cards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        track: "behavior",
        title: "HTTP Rule",
        content: "Always run contract checks.",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = JSON.parse(createRes.body.toString("utf8")) as { id: string };

    const statsRes = await loopbackRequest(port, "/api/memory/stats");
    expect(statsRes.status).toBe(200);
    expect(JSON.parse(statsRes.body.toString("utf8"))).toMatchObject({
      totalCards: 1,
      activeCards: 1,
    });

    const searchRes = await loopbackRequest(port, "/api/memory/sandbox/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lastUserTurn: "contract checks" }),
    });
    expect(searchRes.status).toBe(200);
    const searchData = JSON.parse(searchRes.body.toString("utf8")) as {
      hits: Array<{ card: { id: string } }>;
    };
    expect(searchData.hits[0].card.id).toBe(created.id);
  });
});

it("filters on inferred categories, normalizes epoch units and separates keyless scopes", () => {
  const svc = new MemoryService(testDirectory("memory-keyless-"));
  onTestFinished(() => svc.close());
  const row = { track: "fact", content: "Use SSH", source_sent_at: 1700000000 };
  const rows = [
    { ...row, project_scope: "A" },
    { ...row, project_scope: "B", source_sent_at: 1700000000000 },
    { ...row, project_scope: "A", scope_condition: "on CI" },
  ];
  const req = {
    content: JSON.stringify([...rows, { id: "L2-ENV-A", content: "system" }]),
    options: { includeCategories: ["user_profile"] },
  };
  const preview = svc.dryRunImport(req);
  expect(preview).toMatchObject({ newCount: 3, filteredOutRows: 1, missingSourceSentAtCount: 0 });
  expect(svc.commitImport(req)).toMatchObject({ created: 3, intraBatchDuplicateCount: 0 });
  for (const item of rows)
    expect(svc.commitImport({ content: JSON.stringify(item) })).toMatchObject({ unchanged: 1 });
  for (const card of svc.listCards().cards)
    expect(card.sourceSentAt).toBe("2023-11-14T22:13:20.000Z");
});

it("recognizes unchanged native exports without granting write authority to ID-only imports", async () => {
  const svc = new MemoryService(testDirectory("memory-export-native-"));
  onTestFinished(() => svc.close());
  await svc.updateSettings({ embedderMode: "fts-only" });
  const manual = svc.createCard({ track: "fact", content: "manual", alwaysOnCore: true });
  svc.store.commitExtraction(
    {
      workspaceId: "one",
      messageId: "source",
      text: "collected",
      timestamp: Date.now(),
      timeZone: "UTC",
    },
    [{ kind: "add", card: { track: "fact", content: "collected" }, preserveInactive: true }],
  );
  for (const id of ["a", "b"])
    svc.createCard({
      id,
      track: "behavior",
      content: "Never deploy without approval. Review logs before deployment.",
      scopeCondition: "Production",
      protected: false,
    });
  svc.sleep.startRun({ tracks: "behavior" });
  await svc.sleep.waitForActiveRun();
  const content = svc.exportCardsJsonl({ status: "active" });
  const rows = content
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { id: string; origin: string });
  expect(rows.map((row) => row.origin).sort()).toEqual(["extracted", "manual", "synthesized"]);
  expect(svc.dryRunImport({ content })).toMatchObject({ unchangedCount: 3, invalidRows: [] });
  expect(svc.commitImport({ content })).toMatchObject({
    unchanged: 3,
    created: 0,
    updated: 0,
    invalidRows: [],
    lineageEdgesRecorded: 0,
  });
  const original = rows.find((row) => row.id === manual.id);
  for (const change of [
    { content: "changed" },
    { import_record_key: "other" },
    { import_record_key: `id:${manual.id}` },
  ]) {
    const result = svc.commitImport({
      content: JSON.stringify({ ...original, ...change }),
      options: { overwriteProtected: true },
    });
    expect(result.invalidRows).toHaveLength(1);
  }
  expect(svc.exportCardsJsonl({ status: "active" })).toBe(content);
});

it("keeps running indexing visible on reconnect even after newer imports fill job history", () => {
  const svc = new MemoryService(testDirectory("memory-job-history-"));
  onTestFinished(() => svc.close());
  const active = svc.store.createJob("embed_backfill", 100);
  for (let n = 0; n < 21; n++)
    svc.commitImport({ content: JSON.stringify([{ id: `row-${n}`, content: `Note ${n}` }]) });
  expect(svc.listJobs().map((job) => job.id)).toContain(active.id);
});

it("marks orphaned jobs interrupted on service startup without replaying paused work", async () => {
  const dir = testDirectory("memory-restart-");
  const before = new MemoryService(dir);
  const jobs = (["embed_rebuild", "embed_backfill", "channel_b", "sleep"] as const).map((kind) =>
    before.store.createJob(kind, 5, { stage: "scanning" }),
  );
  const paused = before.store.createJob("channel_b", 10);
  before.store.updateJob(paused.id, { status: "paused", processed: 1 });
  await before.close();
  const after = new MemoryService(dir);
  onTestFinished(() => after.close());
  for (const job of jobs) {
    const interrupted = after.getJob(job.id);
    expect(interrupted).toMatchObject({ status: "interrupted", processed: 0 });
    expect(interrupted?.finishedAt).toBeTypeOf("number");
  }
  expect(after.getJob(paused.id)).toMatchObject({
    status: "paused",
    processed: 1,
    finishedAt: null,
  });
  expect(after.sleep.getStatus().history[0]).toMatchObject({
    status: "interrupted",
    stage: "interrupted",
  });
  expect(after.listJobs()).toHaveLength(5);
});

it("keeps one private shared credential, independent role opt-ins and destination-bound overrides", () => {
  vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", undefined);
  vi.stubEnv("MEMORY_SHARED_TOKEN", "env-secret");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const dir = testDirectory("memory-connections-");
  const file = yaatLayout(dir).memorySettingsFile;
  const defaults = loadMemorySettings(dir);
  expect(defaults.shared).toEqual({
    baseUrl: "",
    apiKey: "",
    apiKeyEnv: "",
    hasApiKey: false,
  });
  const shared = {
    baseUrl: "https://first.invalid/v1",
    apiKey: "shared-secret",
    apiKeyEnv: "MEMORY_SHARED_TOKEN",
  };
  const settings = saveMemorySettings(dir, {
    shared,
    openaiCompatible: { connection: "shared", model: "embed" },
  });
  for (const role of [settings.sleep.synthesizer, settings.channelB.distiller, settings.extract]) {
    expect(role).toMatchObject({
      mode: "offline",
      connection: "shared",
      baseUrl: shared.baseUrl,
      apiKey: shared.apiKey,
      hasApiKey: true,
    });
  }
  expect(settings.extract.source).toBe("settings");
  expect(JSON.stringify(settings)).not.toContain("env-secret");
  expect(fs.readFileSync(file, "utf8").split(shared.apiKey)).toHaveLength(2);
  if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  saveMemorySettings(dir, {
    sleep: { synthesizer: { mode: "openai-compatible", model: "sleep" } },
    channelB: { distiller: { connection: "custom", baseUrl: "https://other.invalid/v1" } },
  });
  const stored = loadStoredMemorySettings(dir);
  expect(resolveOpenAiApiKey(stored)).toBe(shared.apiKey);
  expect(resolveSleepSynthesizerApiKey(stored)).toBe(shared.apiKey);
  expect(resolveChannelBDistillerApiKey(stored)).toBeNull();
  const moved = "https://new.invalid/v1";
  expect(saveMemorySettings(dir, { shared: { baseUrl: moved } }).shared).toMatchObject({
    baseUrl: moved,
    apiKey: shared.apiKey,
    apiKeyEnv: shared.apiKeyEnv,
    hasApiKey: true,
  });
  saveMemorySettings(dir, { shared: { apiKey: "", baseUrl: "https://first.invalid/v2" } });
  expect(resolveOpenAiApiKey(loadStoredMemorySettings(dir))).toBe("env-secret");
  expect(
    saveMemorySettings(dir, { shared: { baseUrl: moved, apiKeyEnv: "" } }).shared,
  ).toMatchObject({
    apiKey: "",
    hasApiKey: false,
    apiKeyEnv: "",
  });
  saveMemorySettings(dir, {
    shared: { apiKey: "new-secret" },
    extract: { connection: "shared", mode: "openai-compatible", model: "classification" },
  });
  expect(resolveExtractTarget(dir)).toEqual({
    mode: "openai-compatible",
    model: "classification",
    baseUrl: moved,
    apiKey: "new-secret",
  });
  saveMemorySettings(dir, { extract: { connection: "custom" } });
  expect(resolveExtractTarget(dir)).toMatchObject({ apiKey: null, baseUrl: "" });
});

it("isolates an invalid Extract environment URL and lets settings opt out", async () => {
  vi.stubEnv("YAAT_MEMORY_EXTRACT_BASE_URL", "https://user:secret@extract.invalid/v1?key=secret");
  vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", "classifier");
  vi.stubEnv("YAAT_MEMORY_EXTRACT_API_KEY", "env-secret");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const dir = testDirectory("memory-invalid-extract-");
  const svc = new MemoryService(dir);
  onTestFinished(() => svc.close());
  const { extract } = svc.getSettings().settings;
  expect(extract).toMatchObject({
    source: "environment",
    mode: "openai-compatible",
    baseUrl: "",
  });
  expect(extract.lastError).toContain("YAAT_MEMORY_EXTRACT_BASE_URL");
  svc.capture({
    workspaceId: "chat",
    messageId: "msg",
    text: "I prefer concise replies.",
    timestamp: Date.now(),
    timeZone: "UTC",
  });
  const { settings } = await svc.updateSettings({
    shared: { baseUrl: "https://shared.invalid/v1" },
    retrieval: { maxCards: 3 },
  });
  expect(svc.store.getWatermark("extract:chat")).toBeNull();
  expect(settings.extract.lastError).toContain("YAAT_MEMORY_EXTRACT_BASE_URL");
  expect(settings.retrieval.maxCards).toBe(3);
  expect(JSON.stringify(settings)).not.toMatch(/secret|memory-settings\.json/);
  expect(fs.readFileSync(yaatLayout(dir).memorySettingsFile, "utf8")).not.toContain("extract");
  expect(() => resolveExtractTarget(dir)).toThrow(/YAAT_MEMORY_EXTRACT_BASE_URL/);
  const edited = saveMemorySettings(testDirectory("memory-incomplete-"), {
    extract: { model: "other" },
  });
  expect(edited.extract.lastError).toContain("endpoint or model is missing");
  await svc.updateSettings({ extract: { mode: "offline" } });
  expect(svc.getSettings().settings.extract).toMatchObject({
    source: "settings",
    mode: "offline",
    lastError: null,
  });
});

it("preserves Sleep deadlines across offline connection and clustering edits, but retimes online targets", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const svc = new MemoryService(testDirectory("memory-schedule-"));
  onTestFinished(() => svc.close());
  const due = () => svc.sleep.getStatus().nextScheduledAt;
  const cadence = 2 * 3_600_000;
  await svc.updateSettings({ sleep: { enabled: true, cadenceHours: 2 } });
  const first = Date.now() + cadence;
  expect(due()).toBe(first);
  vi.setSystemTime(Date.now() + 15_000);
  await svc.updateSettings({ shared: { baseUrl: "https://one.invalid/v1" } });
  expect(due()).toBe(first);
  await svc.updateSettings({ sleep: { maxClusterSize: 7 } });
  expect(due()).toBe(first);
  await svc.updateSettings({ sleep: { synthesizer: { mode: "openai-compatible" } } });
  expect(due()).toBeNull();
  await svc.updateSettings({ sleep: { synthesizer: { model: "sleep" } } });
  expect(due()).toBe(Date.now() + cadence);
  vi.setSystemTime(Date.now() + 15_000);
  await svc.updateSettings({ shared: { baseUrl: "https://two.invalid/v1" } });
  expect(due()).toBe(Date.now() + cadence);
});

it("keeps the displayed Extract destination and opt-in on a model-only edit of the environment target", () => {
  const dir = testDirectory("memory-env-model-");
  vi.stubEnv("YAAT_MEMORY_EXTRACT_BASE_URL", "https://extract.invalid/v1");
  vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", "old");
  vi.stubEnv("YAAT_MEMORY_EXTRACT_API_KEY", "env-only");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  saveMemorySettings(dir, { shared: { baseUrl: "https://shared.invalid/v1" } });
  saveMemorySettings(dir, { extract: { model: "edited" } });
  expect(resolveExtractTarget(dir)).toEqual({
    mode: "openai-compatible",
    model: "edited",
    baseUrl: "https://extract.invalid/v1",
    apiKey: "env-only",
  });
  expect(fs.readFileSync(yaatLayout(dir).memorySettingsFile, "utf8")).not.toContain("env-only");
});

it("migrates legacy custom roles without sharing keys or persisting an environment Extract opt-in", () => {
  const dir = testDirectory("memory-legacy-");
  const layout = yaatLayout(dir);
  fs.mkdirSync(layout.stateDir, { recursive: true });
  const old = {
    embedderMode: "openai-compatible",
    openaiCompatible: {
      baseUrl: "https://embed.invalid/v1",
      apiKey: "index-secret",
      model: "index",
    },
    sleep: {
      synthesizer: {
        baseUrl: "https://sleep.invalid/v1",
        apiKey: "sleep-secret",
        model: "sleep",
        mode: "openai-compatible",
      },
    },
  };
  fs.writeFileSync(layout.memorySettingsFile, JSON.stringify(old));
  vi.stubEnv("YAAT_MEMORY_EXTRACT_BASE_URL", "https://extract.invalid/v1/");
  vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", "extract");
  vi.stubEnv("YAAT_MEMORY_EXTRACT_API_KEY", "extract-secret");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const settings = saveMemorySettings(dir, { retrieval: { maxCards: 3 } });
  expect(settings.openaiCompatible).toMatchObject({ connection: "custom", model: "index" });
  expect(settings.sleep.synthesizer).toMatchObject({
    connection: "custom",
    mode: "openai-compatible",
    model: "sleep",
  });
  expect(settings.shared.hasApiKey).toBe(false);
  expect(settings.extract).toMatchObject({
    source: "environment",
    apiKey: "",
    hasApiKey: true,
  });
  const stored = loadStoredMemorySettings(dir);
  expect(resolveSleepSynthesizerApiKey(stored)).toBe("sleep-secret");
  expect(resolveOpenAiApiKey(stored)).toBe("index-secret");
  expect(resolveChannelBDistillerApiKey(stored)).toBeNull();
  expect(resolveExtractTarget(dir)).toEqual({
    mode: "openai-compatible",
    model: "extract",
    baseUrl: "https://extract.invalid/v1",
    apiKey: "extract-secret",
  });
  expect(fs.readFileSync(layout.memorySettingsFile, "utf8")).not.toContain("extract");
  saveMemorySettings(dir, { extract: { mode: "offline" } });
  saveMemorySettings(dir, { retrieval: { maxCards: 5 } });
  expect(resolveExtractTarget(dir)).toMatchObject({ mode: "offline", apiKey: null });
});
