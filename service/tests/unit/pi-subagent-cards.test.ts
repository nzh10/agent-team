import { piFrames } from "../snap/pi-wire";
import { foregroundCompletion } from "../../src/session/panel-dispatch";
import incident from "./fixtures/pi-detached.json";
import acpNativeChild from "./fixtures/pi-acp-native-child.json";
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { StreamProjection } from "../../../shared/stream-projection";
import {
  normalizeEvents,
  projectReplyEvent,
  projectSubagentEvent,
} from "../../src/workspace/stream-projection";
import { toWireEvent } from "../../src/workspace/summary";
import { historyMessage } from "./helpers/history";
import { PiSubagents } from "../../src/session/pi-subagents";
import type { StreamEvent } from "../../src/session/types";
import { testDirectory } from "./helpers/temp-directory";
import { assistant as acpMessages } from "../snap/agy-slices.json";
import { readTracePage } from "../../../shared/subagent-trace";

const dir = () => testDirectory("pi-card-test-");
const writeStatus = (dir: string, value: object) =>
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(value));
const jsonl = (...entries: object[]) =>
  entries.map((entry) => JSON.stringify(entry) + "\n").join("");
const header = { type: "session", id: "child-session", version: 3 };
function ownedTranscript(...entries: object[]) {
  const root = fs.realpathSync(dir());
  const owner = path.join(root, "parent.jsonl");
  const folder = path.join(root, "parent");
  fs.mkdirSync(folder);
  const sessionFile = path.join(folder, "session.jsonl");
  fs.writeFileSync(sessionFile, jsonl({ ...header, parentSession: owner }, ...entries));
  return { root, owner, sessionFile };
}

function harness(
  targets?: ConstructorParameters<typeof PiSubagents>[2],
  owner: string | null = null,
) {
  const events: StreamEvent[] = [];
  const cards = new PiSubagents(
    (e) => events.push(e),
    () => {
      throw new Error("Unexpected live child request");
    },
    targets,
    () => owner,
  );
  return { cards, events };
}
describe("Pi child cards", () => {
  it("projects foreground workflow traces and settled siblings before the group returns", () => {
    // Masked workflow receipt and child JSONL split at the UI snapshot.
    // pi-subagents 0.91 projected the live summary offline from the launch
    // metadata and completed runs. The receipt supplies the final state.
    const root = fs.realpathSync(dir());
    const owner = path.join(root, "parent.jsonl");
    const file = path.join(__dirname, "fixtures/pi-foreground.json.gz");
    const tape = JSON.parse(gunzipSync(fs.readFileSync(file)).toString(), (k, v: unknown) =>
      k === "sessionFile" ? path.join(root, "parent", String(v)) : v,
    ) as {
      args: Record<string, unknown>;
      live: unknown;
      terminal: { results: { sessionFile: string; finalOutput: string }[] };
      sessions: { header: object; before: object[]; after: object[] }[];
    };
    const write = (complete: boolean) =>
      tape.sessions.forEach(({ header, before, after }, i) => {
        const { sessionFile } = tape.terminal.results[i];
        if (complete) fs.appendFileSync(sessionFile, jsonl(...after));
        else {
          fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
          fs.writeFileSync(sessionFile, jsonl({ ...header, parentSession: owner }, ...before));
        }
      });
    const live = harness([], owner),
      replay = harness([], owner);
    for (const { cards } of [live, replay]) cards.start("tool", tape.args);
    write(false);
    live.cards.tool("tool", tape.live, false);
    expect.soft(live.cards.tasks.map((t) => t.id)).toEqual(["pi:group/task-1", "pi:group/task-2"]);
    expect
      .soft(
        live.events.flatMap((e) =>
          e.subagent?.events ? [e.subagent.events.filter((t) => t.toolResult).length] : [],
        ),
      )
      .toEqual([26, 27, 24, 5]);
    write(true);
    for (const { cards, events } of [live, replay]) {
      cards.tool("tool", tape.terminal, true);
      const msg = historyMessage("reply", "");
      const client = new StreamProjection<StreamEvent>({ content: "" });
      for (const event of events) {
        const projected =
          event.kind === "subagent_start"
            ? projectReplyEvent([msg], msg, event).projected
            : projectSubagentEvent(msg, event);
        if (projected) client.fold(toWireEvent(projected));
      }
      const saved = msg.events!.map(toWireEvent);
      expect(client.events).toEqual(saved);
      const cardsByTask = saved.filter((e) => e.kind === "subagent_start").map((e) => e.subagent!);
      expect
        .soft(cardsByTask.map((c) => [c.status, c.eventCount, c.usage?.toolUses, c.durationMs]))
        .toEqual([
          ["completed", 78, 43, 597416],
          ["completed", 73, 42, 614540],
          ["completed", 42, 24, 320088],
          ["completed", 5, 5, 36814],
        ]);
      expect(cardsByTask.map((c) => c.summary)).toEqual(
        tape.terminal.results.map((r) => r.finalOutput),
      );
      expect(saved.filter((e) => e.kind === "subagent_done")).toHaveLength(4);
    }
  });

  it("omits unmeasured ACP token counts on recovery", async () => {
    const { owner, sessionFile, root } = ownedTranscript({
      type: "message",
      message: acpMessages[0],
    });
    const asyncDir = path.join(root, "run");
    fs.mkdirSync(asyncDir);
    const targets = [{ asyncDir, runId: "run", taskId: "pi:run/step%3A0" }];
    writeStatus(asyncDir, {
      mode: "single",
      runId: "run",
      sessionId: owner,
      steps: [
        { status: "running", context: "fresh", sessionFile, toolCount: 1, tokens: { total: 0 } },
      ],
    });
    const { cards, events } = harness(targets, owner);
    await cards.recover(owner);
    expect(events.at(-1)?.subagent?.usage).toMatchObject({ toolUses: 1, totalTokens: undefined });
  });

  it("replays recorded ACP child nativeActivity file blocks as tool_use without leaking thinking", async () => {
    const root = fs.realpathSync(dir());
    const owner = path.join(root, "parent.jsonl");
    const sessionFile = path.join(root, "parent", "run", "run-0", "session.jsonl");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const child = structuredClone(acpNativeChild.child);
    (child[0] as { parentSession: string }).parentSession = owner;
    fs.writeFileSync(sessionFile, jsonl(...child));

    const asyncDir = path.join(root, "run");
    fs.mkdirSync(asyncDir);
    const status = structuredClone(acpNativeChild.status);
    status.sessionId = owner;
    status.sessionFile = sessionFile;
    status.steps[0].sessionFile = sessionFile;
    writeStatus(asyncDir, status);

    const targets = [{ asyncDir, runId: "run", taskId: "pi:run/step%3A0" }];
    const { cards, events } = harness(targets, owner);
    await cards.recover(owner);

    const msg = historyMessage("reply", "");
    const startEvent: StreamEvent = {
      kind: "subagent_start",
      content: "",
      subagent: { taskId: "pi:run/step%3A0", description: "scout task", status: "running" },
    };
    msg.events = [startEvent];
    const client = new StreamProjection<StreamEvent>({ content: "" });
    client.fold(toWireEvent(startEvent));
    for (const event of events) {
      const projected = projectSubagentEvent(msg, event);
      if (projected) client.fold(toWireEvent(projected));
    }
    expect(client.events).toEqual(msg.events.map(toWireEvent));

    const terminal = events.at(-1)?.subagent;
    expect(terminal).toMatchObject({
      status: "completed",
      model: "antigravity-acp/gemini-helium",
      effort: "high",
      lastTool: "Write",
      summary: "Final summary.",
      durationMs: 169173,
      usage: { totalTokens: 103183, toolUses: 15, durationMs: 169173 },
    });

    const page = readTracePage(1, msg.events, "pi:run/step%3A0", {});
    expect(page.totalEvents).toBe(22);
    const thinkings = page.events.filter((e) => e.kind === "thinking");
    expect(thinkings.map((e) => e.content)).toEqual([
      "thinking-1",
      "thinking-2",
      "thinking-3",
      "thinking-4",
      "thinking-5",
      "thinking-6",
      "thinking-7",
    ]);
    const nativeTools = page.events.filter(
      (e) => e.kind === "tool_use" && (e.toolName === "Read" || e.toolName === "Write"),
    );
    expect(nativeTools.map((e) => [e.toolName, e.content])).toEqual([
      ["Read", "**Read** `/tmp/shot-1`"],
      ["Read", "**Read** `/tmp/shot-2`"],
      ["Read", "**Read** `/tmp/shot-3`"],
      ["Read", "**Read** `/tmp/shot-4`"],
      ["Read", "**Read** `/tmp/shot-5`"],
      ["Read", "**Read** `/tmp/shot-6`"],
      ["Write", "**Write** `/tmp/report-1`"],
    ]);
    const bashTools = page.events.filter((e) => e.kind === "tool_use" && e.toolName === "bash");
    expect(bashTools).toHaveLength(8);
    expect(bashTools.filter((e) => e.failed)).toHaveLength(2);
    expect(page.events.some((e) => e.kind === "text")).toBe(false);

    // Higher runner-reported toolCount (e.g. past MAX_EVENTS or non-file tools) is preserved.
    const higher = structuredClone(status);
    higher.toolCount = 20;
    higher.steps[0].toolCount = 20;
    writeStatus(asyncDir, higher);
    const second = harness(targets, owner);
    await second.cards.recover(owner);
    expect(second.events.at(-1)?.subagent?.usage?.toolUses).toBe(20);
  });

  it("recovers owned output and refuses linked output on disk", async () => {
    const asyncDir = dir();
    const target = { runId: "run", asyncDir, taskId: "pi:run/step%3A0" };
    const status = {
      runId: "run",
      sessionId: "owner",
      state: "complete",
      steps: [{ status: "completed", savedOutputPath: "final.md" }],
    };
    fs.writeFileSync(path.join(asyncDir, "final.md"), "cold output");
    for (const override of [{ sessionId: "other" }, { runId: "other" }, { steps: [] }]) {
      writeStatus(asyncDir, { ...status, ...override });
      const { cards, events } = harness([target]);
      await cards.recover("owner");
      expect(cards.targets).toEqual([]);
      expect(events.map((e) => [e.kind, e.subagent?.status, e.subagent?.summary])).toEqual([
        ["subagent_done", "stopped", undefined],
      ]);
    }
    const root = fs.realpathSync.native(asyncDir);
    const alias = path.join(path.dirname(root), path.basename(root).toUpperCase());
    const saved = fs.existsSync(alias) ? alias : root;
    const owner = path.join(root, "parent.jsonl");
    fs.writeFileSync(owner, "");
    writeStatus(asyncDir, {
      ...status,
      sessionId: path.join(saved, "parent.jsonl"),
      steps: [{ status: "completed", savedOutputPath: path.join(saved, "final.md") }],
    });
    const { cards, events } = harness([target]);
    await cards.recover(owner);
    expect(events.at(-1)).toMatchObject({
      kind: "subagent_done",
      subagent: { summary: "cold output" },
    });
    expect(events.filter((e) => e.kind === "subagent_start")).toHaveLength(0);
    const next = harness([target]);
    const outside = path.join(dir(), "outside.md");
    fs.writeFileSync(outside, "unrelated output");
    fs.linkSync(outside, path.join(asyncDir, "linked.md"));
    status.steps[0] = { status: "running", savedOutputPath: "linked.md" };
    writeStatus(asyncDir, {
      ...status,
      state: "running",
      steps: [{ ...status.steps[0], progressText: "Checking" }],
    });
    await next.cards.recover("owner");
    expect(next.cards.targets).toEqual([target]);
    expect(next.events.at(-1)?.subagent?.summary).toBeUndefined();
    writeStatus(asyncDir, status);
    await next.cards.recover("owner");
    expect(next.cards.targets).toEqual([]);
    expect(next.events.at(-1)?.subagent).toMatchObject({
      status: "completed",
      summary: undefined,
    });
    expect(JSON.stringify(next.events)).not.toContain("unrelated output");
    expect(JSON.stringify(next.events)).not.toContain("Checking");
  });

  it("keeps the detached receipt live and reads final counters from the owned run", () => {
    const { receipt, meta, child } = structuredClone(incident);
    const root = fs.realpathSync(dir());
    const owner = path.join(root, "parent.jsonl");
    const sessionFile = path.join(root, "parent", "run", "run-0", "session.jsonl");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const artifacts = path.join(root, "subagent-artifacts");
    fs.mkdirSync(artifacts);
    const paths = receipt.results[0].artifactPaths;
    paths.metadataPath = path.join(artifacts, paths.metadataPath);
    const { cards, events } = harness([], owner);
    cards.tool("tool", receipt, true);
    cards.endForeground();
    expect(cards.tasks).toMatchObject([{ status: "running", cancellable: true }]);
    expect(events.filter((e) => e.kind === "subagent_progress").at(-1)?.subagent).toMatchObject({
      status: "running",
      summary: "Detached · running in background",
    });
    const restored = structuredClone(events.filter((e) => e.kind === "subagent_start"));
    normalizeEvents(restored, new Set());
    expect(restored[0].subagent?.status).toBe("stopped");
    expect(restored[0].subagent).toMatchObject({
      summary: "Stopped on restart.",
      cancellable: false,
    });
    fs.writeFileSync(sessionFile, jsonl(...child));
    fs.writeFileSync(paths.metadataPath, JSON.stringify(meta));
    const rows = fs
      .readFileSync(path.join(__dirname, "../snap/pi/pi-journey-collaboration.jsonl"), "utf8")
      .trim()
      .split("\n");
    const bus = rows
      .map((line) =>
        foregroundCompletion(
          (JSON.parse(line) as { panel?: { foreground: unknown } }).panel?.foreground,
        ),
      )
      .find(Boolean);
    expect(bus).toBeDefined();
    cards.onForegroundComplete({ ...bus, runId: receipt.runId, sessionFile });
    expect(events.at(-1)?.subagent).toMatchObject({
      status: "completed",
      durationMs: 772523,
      usage: { toolUses: 58, totalTokens: 192773 },
    });
    expect(
      events.some((e) => e.subagent?.events?.filter((t) => t.kind === "tool_use").length === 58),
    ).toBe(true);

    // Outputless settlement of a detached child clears the live handoff cue across projection.
    const quiet = harness([], owner);
    quiet.cards.tool("tool", receipt, true);
    quiet.cards.endForeground();
    quiet.cards.onForegroundComplete({ runId: receipt.runId, state: "stopped" });
    const done = quiet.events.filter((e) => e.kind === "subagent_done").at(-1);
    expect(done?.subagent).toMatchObject({ status: "stopped", summary: undefined });
    const projected = new StreamProjection<StreamEvent>({ content: "" });
    for (const ev of quiet.events) projected.fold(ev);
    expect(projected.events.find((e) => e.kind === "subagent_start")?.subagent).toMatchObject({
      status: "stopped",
      summary: undefined,
    });
  });
  it("shows the supervisor blocker on the affected rejected child", () => {
    const { owner, sessionFile } = ownedTranscript();
    fs.writeFileSync(sessionFile, jsonl(...incident.blocked));
    const { cards, events } = harness([], owner);
    const faultFrames = piFrames("pi-journey-abort-and-failures");
    const rejectCall = faultFrames.find(
      (frame) =>
        frame.type === "tool_execution_start" &&
        frame.toolName === "subagent" &&
        Boolean(
          (frame.args as { options?: { acceptance?: unknown } } | undefined)?.options?.acceptance,
        ),
    );
    expect(rejectCall?.toolCallId).toBeTruthy();
    for (const frame of faultFrames) {
      if (frame.toolCallId !== rejectCall!.toolCallId || !frame.partialResult) continue;
      const { details } = frame.partialResult as {
        details: { workflowChildren: { children: { sessionFile: string }[] } };
      };
      details.workflowChildren.children[0].sessionFile = sessionFile;
      cards.tool(String(frame.toolCallId), details, false);
    }
    expect(
      events.filter((e) => e.kind === "subagent_done").map((e) => e.subagent?.summary),
    ).toEqual([
      incident.blocked[1].message!.content[0].text,
      expect.stringContaining("Acceptance rejected"),
    ]);
  });
});
