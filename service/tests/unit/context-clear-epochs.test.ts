import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Backend } from "../../src/config/presets";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { yaatLayout } from "../../src/storage/layout";
import type { ContextQuery } from "../../src/usage/context-request";
import { setContextWorkerTestConfig } from "../../src/usage/context-service";
import {
  ContextNotFoundError,
  readSessionContext,
  readSessionContextItem,
} from "../../src/usage/session-context";
import { saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { AgentState, RetiredAgentSession } from "../../src/workspace/types";
import type { SessionState } from "../../src/session/types";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { testDirectory } from "./helpers/temp-directory";

const PI_SID = "11111111-1111-4111-8111-111111111111";
const ACP_SID = "22222222-2222-4222-8222-222222222222";
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const usageState = () => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  turns: 0,
  duration_ms: 0,
});

function liveSession(backend: Backend, model: string): SessionState {
  return {
    sessionId: null,
    sessionFile: null,
    config: { backend, cwd: "/tmp", model },
    usage: usageState(),
  };
}

function retiredEpoch(
  id: string,
  sessionId: string | null,
  sessionFile: string | null,
  extra: Partial<RetiredAgentSession> = {},
): RetiredAgentSession {
  return {
    id,
    backend: "pi",
    model: "m1",
    sessionId,
    sessionFile,
    clearedAt: 123,
    lastPromptTokens: 300,
    ...extra,
  };
}

function seedWorkspace(
  base: string,
  current: SessionState,
  retiredSessions: RetiredAgentSession[],
  model = "m1",
): void {
  const agent: AgentState = {
    id: "a1",
    name: "A",
    model,
    avatar: "A",
    color: "#fff",
    isDefault: true,
    session: current,
    clearCount: 1,
    retiredSessions,
  };
  saveWorkspace(base, {
    id: "ws-epochs",
    name: "Epochs",
    project: "p",
    hostId: "h",
    cwd: base,
    createdAt: 1,
    agents: [agent],
  });
  saveIndex(base, ["ws-epochs"]);
}

function writePiTranscript(base: string): string {
  const file = join(base, "retired-pi.jsonl");
  writeFileSync(
    file,
    jsonl([
      { type: "session", version: 3, id: PI_SID, timestamp: 1, cwd: base },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: 2,
        message: { role: "user", content: "hello retired pi", timestamp: 2 },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: 3,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "retired answer" }],
          api: "x",
          provider: "prov",
          model: "m1",
          stopReason: "stop",
          timestamp: 3,
          usage: {
            input: 100,
            cacheRead: 200,
            cacheWrite: 0,
            output: 10,
            totalTokens: 310,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      },
    ]),
  );
  return file;
}

const readContext = (base: string, extra: Partial<ContextQuery> = {}) =>
  readSessionContext(base, {
    workspaceId: "ws-epochs",
    limit: 60,
    browserOnly: false,
    ...extra,
  });
const readItem = (base: string, itemId: string, epochId?: string, step?: number) =>
  readSessionContextItem(base, {
    workspaceId: "ws-epochs",
    itemId,
    ...(epochId !== undefined ? { epochId } : {}),
    ...(step !== undefined ? { step } : {}),
  });

function seedPiWorkspace(backend: Backend = "pi") {
  const base = testDirectory("context-retired-pi-");
  const file = writePiTranscript(base);
  const retired = retiredEpoch("epoch-pi", PI_SID, file);
  seedWorkspace(base, liveSession(backend, backend === "codex" ? "gpt-current" : "m1"), [retired]);
  return { base, file, retired };
}

const acpRow = (stepIndex: number, type: string, extra: Record<string, unknown>) => ({
  step_index: stepIndex,
  type,
  created_at: new Date(stepIndex * 1000).toISOString(),
  ...extra,
});
const plannerRow = (stepIndex: number, content: string, input: number, cache: number) =>
  acpRow(stepIndex, "PLANNER_RESPONSE", {
    model: "acp-m1",
    input_tokens: input,
    cache_read_tokens: cache,
    output_tokens: 100,
    content,
  });
function acpRows(full: boolean): unknown[] {
  return [
    acpRow(0, "USER_INPUT", {
      content: full ? "FULL RETIRED SENTINEL" : "retired ACP question",
      ...(full ? {} : { truncated_fields: ["content"] }),
    }),
    plannerRow(1, "retired ACP answer", 800, 200),
    acpRow(2, "CHECKPOINT", { content: "retired checkpoint" }),
    plannerRow(3, "after retired checkpoint", 300, 100),
  ];
}

function seedRetiredAcpWorkspace() {
  const base = testDirectory("context-retired-acp-");
  const layout = yaatLayout(base);
  mkdirSync(dirname(layout.acpTranscriptFile(ACP_SID)), { recursive: true });
  writeFileSync(layout.acpTranscriptFile(ACP_SID), jsonl(acpRows(false)));
  writeFileSync(layout.acpFullTranscriptFile(ACP_SID), jsonl(acpRows(true)));
  // A full 256-entry live registry has already evicted this Pi session.
  const liveBindings = Array.from({ length: 256 }, (_, index) => {
    const suffix = String(index).padStart(12, "0");
    return {
      piSessionId: `44444444-4444-4444-8444-${suffix}`,
      acpSessionId: `55555555-5555-4555-8555-${suffix}`,
    };
  });
  mkdirSync(dirname(layout.acpSessionRegistry), { recursive: true });
  writeFileSync(layout.acpSessionRegistry, JSON.stringify(liveBindings));
  const retired = retiredEpoch("epoch-acp", PI_SID, null, {
    model: "antigravity-acp/m1",
    acpSessionIds: [ACP_SID],
    lastPromptTokens: 400,
  });
  seedWorkspace(base, liveSession("codex", "gpt-current"), [retired], "gpt-current");
  return { base, retired };
}

describe("Session Context clear epochs", () => {
  it("keeps metadata on an empty current epoch and reads the retired Pi transcript and item", () => {
    const { base, file } = seedPiWorkspace();
    const current = readContext(base);
    expect(current).toMatchObject({
      status: "unavailable",
      sourceKind: "pi",
      clearCount: 1,
      selectedEpochId: "current",
      retiredSessionsLimit: 15,
      summary: { compactionCount: 0, contextEditCount: 0 },
    });
    expect(current.epochs).toEqual([
      {
        id: "current",
        current: true,
        backend: "pi",
        model: "m1",
        clearedAt: null,
        lastPromptTokens: null,
      },
      {
        id: "epoch-pi",
        current: false,
        backend: "pi",
        model: "m1",
        clearedAt: 123,
        lastPromptTokens: 300,
      },
    ]);

    const retired = readContext(base, { epochId: "epoch-pi" });
    expect(retired).toMatchObject({
      status: "ok",
      sourceKind: "pi",
      clearCount: 1,
      selectedEpochId: "epoch-pi",
      model: "m1",
      summary: { livePromptTokens: 300, compactionCount: 0, contextEditCount: 0 },
    });
    expect(retired.epochs).toEqual(current.epochs);
    expect(retired.timeline.steps.map((step) => step.entryId)).toEqual(["a1"]);
    expect(JSON.stringify(retired)).not.toContain(file);
    expect(readItem(base, "entry:u1", "epoch-pi")).toMatchObject({
      itemId: "entry:u1",
      source: "pi-session",
      content: "hello retired pi",
    });
    expect(() => readContext(base, { epochId: "epoch-unknown" })).toThrow(ContextNotFoundError);
    expect(() => readItem(base, "entry:u1", "epoch-unknown")).toThrow(ContextNotFoundError);
  });

  it("uses frozen ACP bindings after registry eviction even when the current backend is Codex", () => {
    const { base } = seedRetiredAcpWorkspace();
    const current = readContext(base);
    expect(current).toMatchObject({
      status: "unavailable",
      sourceKind: "codex",
      clearCount: 1,
      selectedEpochId: "current",
      retiredSessionsLimit: 15,
    });
    expect(current.epochs).toEqual([
      {
        id: "current",
        current: true,
        backend: "codex",
        model: "gpt-current",
        clearedAt: null,
        lastPromptTokens: null,
      },
      {
        id: "epoch-acp",
        current: false,
        backend: "pi",
        model: "antigravity-acp/m1",
        clearedAt: 123,
        lastPromptTokens: 400,
      },
    ]);

    const retired = readContext(base, { epochId: "epoch-acp" });
    expect(retired).toMatchObject({
      status: "ok",
      sourceKind: "acp-transcript",
      selectedEpochId: "epoch-acp",
      model: "antigravity-acp/m1",
      clearCount: 1,
      summary: { livePromptTokens: 400, compactionCount: 1, contextEditCount: 0 },
    });
    expect(retired.timeline.steps.map((step) => step.promptTokens)).toEqual([1000, 400]);
    expect(readItem(base, "acp:0", "epoch-acp", 1)).toMatchObject({
      itemId: "acp:0",
      source: "acp-transcript-full",
      content: "FULL RETIRED SENTINEL",
    });
    expect(readItem(base, "acp:0", undefined, 1)).toBeNull();
  });

  it("routes valid epochIds through HTTP and rejects path-like or unknown IDs", async () => {
    const { base } = seedPiWorkspace();
    const handler = new HttpHandler(
      new Auth(() => null),
      base,
      join(base, "uploads"),
      base,
      (id) => (id === "ws-epochs" ? base : undefined),
    );
    const server = createServer((req, res) => handler.handle(req, res));
    const port = await listenOnLoopback(server);
    setContextWorkerTestConfig({ allowInline: true });
    try {
      const valid = await loopbackRequest(
        port,
        "/api/workspaces/ws-epochs/context?epochId=epoch-pi",
        undefined,
        false,
      );
      expect(valid.status).toBe(200);
      expect(JSON.parse(valid.body.toString())).toMatchObject({
        selectedEpochId: "epoch-pi",
        clearCount: 1,
      });
      for (const epochId of ["/tmp/session.jsonl", "../session.jsonl", "epoch.pi"]) {
        const encoded = encodeURIComponent(epochId);
        expect(
          (
            await loopbackRequest(
              port,
              `/api/workspaces/ws-epochs/context?epochId=${encoded}`,
              undefined,
              false,
            )
          ).status,
        ).toBe(400);
        expect(
          (
            await loopbackRequest(
              port,
              `/api/workspaces/ws-epochs/context/item?itemId=entry%3Au1&epochId=${encoded}`,
              undefined,
              false,
            )
          ).status,
        ).toBe(400);
      }
      expect(
        (
          await loopbackRequest(
            port,
            "/api/workspaces/ws-epochs/context?epochId=epoch-unknown",
            undefined,
            false,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await loopbackRequest(
            port,
            "/api/workspaces/ws-epochs/context/item?itemId=entry%3Au1&epochId=epoch-unknown",
            undefined,
            false,
          )
        ).status,
      ).toBe(404);
    } finally {
      setContextWorkerTestConfig(null);
      await closeLoopback(server);
    }
  });
});
