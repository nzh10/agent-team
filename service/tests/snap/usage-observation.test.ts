import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { replayWithUsage as fixture } from "./usage-replay";
import type { RpcMessage } from "../../src/session/codex-rpc";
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
  expect((await fixture("pi", "basic-turn")).usage[0].price).toEqual({
    kind: "api-equivalent",
    usd: 0.004776,
  });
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
    input: 6989,
    output: 30,
  });
});

it("keeps stable Codex usage identity across restore", async () => {
  const { usage, result } = await fixture("codex", "resume", (rec) => {
    const indices = tokenFrameIndices(rec);
    // Redeliver the first inference after replay's workspace has rebuilt the session.
    rec.entries.splice(indices[1], 0, rec.entries[indices[0]]);
  });
  expect(result.sessions).toHaveLength(2);
  expect(usage).toHaveLength(4);
  expect(usage[0]).toEqual(usage[1]);
  const baseDir = mkdtempSync(join(tmpdir(), "yaat-codex-usage-"));
  try {
    for (const row of usage) recordUsage(baseDir, row);
    expect(queryUsage(baseDir)).toEqual([usage[0], usage[2], usage[3]]);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});
