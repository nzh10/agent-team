import { SessionManager } from "@earendil-works/pi-coding-agent";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { replayWithUsage as fixture } from "./usage-replay";
import { CodexObservation } from "../../src/session/codex-observation";
import type { RpcMessage } from "../../src/session/codex-rpc";
import type { UsageObservation } from "../../../shared/usage";
import { syncPi } from "../../src/usage/sync";
import { testDirectory } from "../unit/helpers/temp-directory";
import { codexFrames } from "../unit/fixtures/codex-wire";
import { recordedMessages } from "../unit/helpers/pi-recordings";
import { queryUsage } from "../usage-fixtures";
import { recordUsage } from "../../src/usage/ledger";
import type { readRecording } from "./harness";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

function tokenFrameIndices(rec: ReturnType<typeof readRecording>) {
  return rec.entries.flatMap((entry, index) =>
    "frame" in entry && (entry.frame as RpcMessage).method === "thread/tokenUsage/updated"
      ? [index]
      : [],
  );
}

it("records only terminal Pi responses, with catalog price and native identities", async () => {
  const { usage, result } = await fixture("pi", "tools-bash-edit");
  const sessionId = result.sessions[0].sessionId;
  expect(new Set(usage.map((row) => row.id)).size).toBe(5);
  expect(usage.map((row) => row.toolCalls?.[0]?.name)).toEqual([
    "bash",
    "read",
    "edit",
    "grep",
    undefined,
  ]);
  expect(usage[2]).toMatchObject({
    id: JSON.stringify(["pi", sessionId, "openai-codex", "id-6"]),
    price: { kind: "api-equivalent", usd: 0.0031680000000000007 },
    toolCalls: [{ id: "id-5", name: "edit" }],
  });
  expect(
    (
      await fixture("pi", "extension-ui-dialog", (rec) => {
        for (const entry of rec.entries) {
          const msg =
            "frame" in entry
              ? (
                  entry.frame as {
                    message?: { role?: string; usage?: { cost?: Record<string, unknown> } };
                  }
                ).message
              : undefined;
          if (msg?.role === "assistant" && msg.usage?.cost) delete msg.usage.cost.totalFromProvider;
        }
      })
    ).usage[0].price,
  ).toEqual({
    kind: "api-equivalent",
    usd: 0.004656,
  });
});

it("counts completed Pi replies once across live delivery, abort and a torn entry", async () => {
  const base = testDirectory("pi-usage-");
  const queue = recordedMessages("single-queue-order");
  const users = queue.filter((message) => message.role === "user");
  const [first, second, third] = queue.filter((message) => message.role === "assistant");
  const { usage } = await fixture("pi", "single-queue-order");
  const id = usage[0].sessionId;
  const session = SessionManager.create(base, join(base, "logs/pi-sessions/workspace"), { id });
  const file = session.getSessionFile()!;
  recordUsage(base, usage[0]);
  session.appendMessage(users[0]);
  session.appendMessage(first);
  session.appendMessage(users[1]);
  // Lose the native response ID on disk. Entry identity must still account for this reply.
  const missingId = session.appendMessage({ ...second, responseId: undefined });
  const aborted = recordedMessages("pi-journey-abort-and-failures").find(
    (message) => message.role === "assistant" && message.stopReason === "aborted",
  )!;
  expect(aborted).toMatchObject({
    role: "assistant",
    stopReason: "aborted",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  expect(aborted).not.toHaveProperty("responseId");
  session.appendMessage(aborted);
  session.appendMessage(recordedMessages("antigravity-acp-turn").at(-1)!);
  // Provider ownership alone excludes a row even if it has a native response ID.
  session.appendMessage({ ...first, provider: "antigravity-acp" });
  session.appendMessage(users[2]);
  const cut = statSync(file).size + 20;
  session.appendMessage(third);
  const tail = readFileSync(file).subarray(cut);
  truncateSync(file, cut);
  expect(syncPi(base)).toBe(0);
  const expected = [usage[0].id, JSON.stringify(["entry", id, missingId])];
  expect(queryUsage(base).map((row) => row.id)).toEqual(expected);
  appendFileSync(file, tail);
  expect(syncPi(base)).toBe(0);
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base).map((row) => row.id)).toEqual([...expected, usage[2].id]);
});

it("records each native Codex thread's last sample once, only after native ownership proof", async () => {
  const { usage, result } = await fixture("codex", "tools", (rec) => {
    const indices = tokenFrameIndices(rec);
    // Repeat a recorded root update and deliver a recorded child update before its ownership proof.
    rec.entries.splice(indices[0] + 1, 0, rec.entries[indices[0]], rec.entries[indices[4]]);
  });
  const root = result.sessions[0].sessionId;
  const parent = usage.filter((row) => row.sessionId === root);
  const child = usage.filter((row) => row.sessionId !== root);
  expect(parent).toHaveLength(9);
  expect(child).toHaveLength(6);
  expect(child[0]).toMatchObject({
    sessionId: "01a19c28-846b-7ad0-a7f4-e25b752f34b5",
    model: null,
    channel: "openai_https",
    input: 6989,
    output: 30,
  });
});

it("records Codex 0.177.3 subagent model and channel without clobbering on completion", async () => {
  const childId = "00000000-0000-4000-8000-000000000004";
  const { usage } = await fixture("codex", "session-lifecycle", (rec) => {
    const sampleIdx = rec.entries.findIndex(
      (e) =>
        "frame" in e &&
        (e.frame as RpcMessage).method === "thread/tokenUsage/updated" &&
        ((e.frame as RpcMessage).params as { threadId?: string })?.threadId === childId,
    );
    const doneIdx = rec.entries.findIndex(
      (e) =>
        "frame" in e &&
        (e.frame as RpcMessage).method === "item/completed" &&
        ((e.frame as RpcMessage).params as { item?: { type?: string; kind?: string } })?.item
          ?.type === "subAgentActivity" &&
        ((e.frame as RpcMessage).params as { item?: { kind?: string } })?.item?.kind ===
          "completed",
    );
    const clone = structuredClone(rec.entries[sampleIdx]) as { t: number; frame: RpcMessage };
    const tu = (clone.frame.params as { tokenUsage: { total: { totalTokens: number } } })
      .tokenUsage;
    tu.total.totalTokens += 250;
    rec.entries.splice(doneIdx + 1, 0, { ...clone, t: rec.entries[doneIdx].t + 1 });
  });
  const childRows = usage.filter((row) => row.sessionId === childId);
  expect(childRows).toHaveLength(3);
  for (const row of childRows) {
    expect(row).toMatchObject({ sessionId: childId, model: "gpt-6.3-astra", channel: "openai" });
  }
});

it("tracks distinct-model and nested Codex subagents without fabricating absent models", () => {
  const recorded: UsageObservation[] = [];
  const obs = new CodexObservation(
    { cwd: "/tmp" },
    { recordUsage: (row) => recorded.push(row) },
    () => true,
  );
  // Rebind the recorded launch and usage samples to a local tree. The tape
  // has one child, so parentage and the different model are test inputs.
  const frames = codexFrames("session-lifecycle");
  const [start, finish] = frames.filter(
    (f) => f.method === "item/started" && f.params.item?.type === "subAgentActivity",
  );
  const sample = frames.find((f) => f.method === "thread/tokenUsage/updated")!;
  const [root, child, grandKnown, grandUnknown] = ["root", "child", "named", "unnamed"];
  obs.openThread({ threadId: root, model: "gpt-6.3-astra", modelProvider: "openai" }, null);
  const attach = (parent: string, agentThreadId: string, model: string | null, frame = start) => {
    const item = frame.params.item;
    if (item?.type !== "subAgentActivity") throw new Error("Missing recorded child activity");
    const params = { ...frame.params, threadId: parent, item: { ...item, agentThreadId, model } };
    obs.observeUsage(frame.method, params, parent, params.item, true, undefined, undefined);
  };
  attach(root, child, "gpt-6-luna");
  attach(child, grandKnown, "gpt-6.3-astra");
  attach(child, grandUnknown, null);
  attach(root, child, null, finish);
  for (const threadId of [child, grandKnown, grandUnknown]) {
    const params = { ...sample.params, threadId };
    obs.observeUsage(sample.method, params, threadId, undefined, false, undefined, undefined);
  }

  expect(recorded).toEqual([
    expect.objectContaining({ sessionId: child, model: "gpt-6-luna", channel: "openai" }),
    expect.objectContaining({ sessionId: grandKnown, model: "gpt-6.3-astra", channel: "openai" }),
    expect.objectContaining({ sessionId: grandUnknown, model: null, channel: "openai" }),
  ]);
});

it("keeps stable Codex usage identity across restore", async () => {
  const { usage, result } = await fixture("codex", "session-lifecycle");
  expect(result.sessions).toHaveLength(2);
  // Codex re-emits the prior turn's tokenUsage checkpoint upon thread/resume after restart.
  const counts = new Map<string, number>();
  for (const row of usage) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  const redeliveredId = [...counts.entries()].find(([, count]) => count > 1)?.[0];
  expect(redeliveredId).toBeDefined();
  const pair = usage.filter((row) => row.id === redeliveredId);
  expect(pair).toHaveLength(2);
  expect(pair[1]).toMatchObject({
    id: pair[0].id,
    source: pair[0].source,
    sessionId: pair[0].sessionId,
    turnId: pair[0].turnId,
    input: pair[0].input,
    cacheRead: pair[0].cacheRead,
    cacheWrite: pair[0].cacheWrite,
    output: pair[0].output,
  });

  const baseDir = mkdtempSync(join(tmpdir(), "yaat-codex-usage-"));
  try {
    for (const row of usage) recordUsage(baseDir, row);
    const stored = queryUsage(baseDir);
    expect(stored).toHaveLength(counts.size);
    const matches = stored.filter((row) => row.id === redeliveredId);
    expect(matches).toHaveLength(1);
    const { price, ...rest } = matches[0];
    const { price: _unpriced, ...expected } = pair[0];
    expect(rest).toEqual(expected);
    expect(price.kind).toBe("api-equivalent");
    expect(typeof price.usd).toBe("number");
  } finally {
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
