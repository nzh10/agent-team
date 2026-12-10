import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { replayWithUsage } from "./usage-replay";
import { readLifecycle } from "../../src/session/lifecycle";
import { type readRecording, type Backend } from "./harness";

type RecordedNotification = { method: string; params: Record<string, unknown> };

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

async function fixture(
  backend: Backend,
  name: string,
  modify?: (recording: ReturnType<typeof readRecording>) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "yaat-lifecycle-"));
  try {
    const replayed = await replayWithUsage(backend, name, modify, dir);
    const rows = readLifecycle(dir, "ws");
    return { rows, ...replayed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("joins Pi lifecycle steps to recorded terminal inference and tool identities", async () => {
  const { rows, usage } = await fixture("pi", "tools-bash-edit");
  const model = rows.filter((row) => row.kind === "model");
  expect(model.map(({ marker }) => marker)).toEqual(
    usage.flatMap(() => ["stepStart", "firstDelta", "stepEnd"]),
  );
  expect(new Set(rows.map(({ turnId }) => turnId)).size).toBe(1);
  for (const [index, sample] of usage.entries()) {
    const [start, first, end] = model.slice(index * 3, index * 3 + 3);
    expect(start.trigger).toBe(index === 0 ? "user" : "continuation");
    expect(first.stepId).toBe(start.stepId);
    expect(end).toMatchObject({ stepId: start.stepId, inferenceId: sample.id });
    for (const call of sample.toolCalls ?? [])
      expect(rows.filter((row) => row.toolCallId === call.id).map(({ marker }) => marker)).toEqual([
        "toolStart",
        "toolResult",
      ]);
  }
});

it("measures ACP streaming without inventing usage and keeps Pi compaction in the original retry turn", async () => {
  const acp = await fixture("pi", "antigravity-acp-turn");
  expect(acp.usage).toEqual([]);
  expect(
    acp.rows.map(({ marker }) => marker).filter((marker) => marker === "firstDelta"),
  ).toHaveLength(2);
  expect(acp.rows.some((row) => row.inferenceId || row.promptTokens !== undefined)).toBe(false);
  const retry = await fixture("pi", "compaction-and-retry");
  expect(retry.usage).toHaveLength(1);
  expect(new Set(retry.rows.map(({ turnId }) => turnId)).size).toBe(1);
  expect(retry.rows.filter(({ kind }) => kind === "compaction")).toHaveLength(1);
  expect(
    retry.rows
      .filter(({ kind, marker }) => kind === "model" && marker === "stepStart")
      .map(({ trigger }) => trigger),
  ).toEqual(["user", "retry"]);
});

it("records Codex usage and lifecycle compaction/tool markers by source, thread, turn and step ID", async () => {
  const { rows, usage } = await fixture("codex", "resume");
  const inferred = rows.filter(({ inferenceId }) => inferenceId);
  expect(inferred.map(({ inferenceId }) => inferenceId)).toEqual(usage.map(({ id }) => id));
  expect(inferred.map(({ promptTokens }) => promptTokens)).toEqual(
    usage.map(({ input, cacheRead, cacheWrite }) => input + cacheRead + cacheWrite),
  );
  const projectedItems = rows.filter(
    ({ marker }) => marker === "toolStart" || marker === "compaction",
  );
  expect(projectedItems.some(({ marker }) => marker === "compaction")).toBe(true);
});

it("does not record a read on steer acknowledgement; late Codex results keep their original turn", async () => {
  const { rows } = await fixture("codex", "steer-interrupt");
  const input = rows.filter(({ kind }) => kind === "user");
  expect(input.map(({ trigger }) => trigger)).toEqual(["user", "user"]);
  expect(input[0].turnId).not.toBe(input[1].turnId);
  const lateCommand = rows.filter(({ toolCallId }) => toolCallId?.endsWith("yKqd6L"));
  expect(lateCommand.map(({ marker }) => marker)).toEqual(["toolStart", "toolResult"]);
  expect(lateCommand[1].at).toBeGreaterThan(input[1].at);
  expect(lateCommand[1].turnId).toBe(input[0].turnId);
});

it("keeps a promoted Codex input outcome unknown when the connection closes before its read", async () => {
  const { rows, result } = await fixture("codex", "steer", (rec) => {
    const write = rec.entries.findIndex(
      (e) => "sent" in e && (e.sent as { method?: string }).method === "turn/steer",
    );
    // Reuse the recorded close, but lose the connection before the native read.
    rec.entries = [...rec.entries.slice(0, write + 1), rec.entries.at(-1)!];
  });
  expect(rows.filter((row) => row.kind === "user")).toHaveLength(1);
  expect(result.messages.filter((m) => m.kind === "user").map((m) => m.status)).toEqual([
    "done",
    "outcome_unknown",
  ]);
  expect(result.sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
});

it("records a tagged Codex steer in the original turn, then one first delta for the response", async () => {
  const { rows, rec } = await fixture("codex", "steer");
  const input = rows.filter(({ kind }) => kind === "user");
  expect(input.map(({ trigger }) => trigger)).toEqual(["user", "user"]);
  expect(input[0].turnId).toBe(input[1].turnId);
  const start = Date.parse(rec.header.recordedAt) - rec.entries.at(-1)!.t;
  expect(input[1].at).toBe(start + 18036);
  const firstDeltas = rows.filter(({ marker }) => marker === "firstDelta");
  expect(firstDeltas).toEqual([expect.objectContaining({ at: start + 23464 })]);
  expect(
    rows.filter(({ stepId }) => stepId === firstDeltas[0].stepId).map(({ marker }) => marker),
  ).toEqual(["stepStart", "firstDelta", "stepEnd"]);
});

it("correlates both recorded Codex child turns without joining them to the parent", async () => {
  const { rows, usage, result } = await fixture("codex", "tools");
  const parent = result.sessions[0].sessionId;
  const childSamples = usage.filter(({ sessionId }) => sessionId !== parent);
  expect(childSamples).toHaveLength(6);
  expect(new Set(childSamples.map(({ turnId }) => turnId)).size).toBe(2);
  const childSteps = rows.filter((row) => row.sessionId !== parent && row.inferenceId);
  expect(childSteps.map(({ inferenceId }) => inferenceId)).toEqual(
    childSamples.map(({ id }) => id),
  );
  for (const [index, sample] of childSamples.entries())
    expect(childSteps[index]).toMatchObject({ sessionId: sample.sessionId, turnId: sample.turnId });
});

it("does not close the current Codex child step with a late usage sample from its previous turn", async () => {
  const childId = "01a19c28-846b-7ad0-a7f4-e25b752f34b5";
  const { rows, usage } = await fixture("codex", "tools", (rec) => {
    const indices = rec.entries.flatMap((entry, index) => {
      const frame = "frame" in entry ? (entry.frame as RecordedNotification) : undefined;
      return frame?.method === "thread/tokenUsage/updated" && frame.params?.threadId === childId
        ? [index]
        : [];
    });
    expect(indices).toHaveLength(6);
    // Redeliver the old turn's first sample for the first time, when the newer turn already
    // has a started output step. The recorded wire frame (including its turn ID) is unchanged.
    const destination = indices.at(-1)!;
    const old = rec.entries[indices[0]];
    rec.entries.splice(destination, 0, { ...old, t: rec.entries[destination].t });
    rec.entries.splice(indices[0], 1);
  });
  const samples = usage.filter(({ sessionId }) => sessionId === childId);
  const [late, current] = samples.slice(-2);
  expect(late.turnId).not.toBe(current.turnId);
  const childRows = rows.filter(({ sessionId }) => sessionId === childId);
  expect(childRows.find(({ inferenceId }) => inferenceId === late.id)).toMatchObject({
    turnId: late.turnId,
    stepId: late.id,
    marker: "stepEnd",
  });
  const currentStep = childRows.find(
    ({ turnId, marker }) => turnId === current.turnId && marker === "stepStart",
  )!;
  expect(
    childRows.find(({ stepId, marker }) => stepId === currentStep.stepId && marker === "stepEnd")
      ?.inferenceId,
  ).toBe(current.id);
});
