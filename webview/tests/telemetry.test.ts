import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TelemetryBatch } from "../../shared/telemetry";
import { configureTelemetry, recordTelemetry } from "../src/ui/telemetry";
import { ServerClient } from "../src/state/serverClient";
import pilot from "../../service/tests/corpus/anon-pilot.jsonl?raw";
import { summarizeMessages } from "../../service/src/workspace/summary";
import type { Message } from "../../service/src/workspace/types";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { workspace } from "./helpers/fixtures";

const post = vi.fn<typeof fetch>();
const ok = new Response(null, { status: 204 });
const json = (i: number) => JSON.parse(post.mock.calls[i][1]!.body as string) as TelemetryBatch;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("fetch", post.mockReset().mockResolvedValue(ok));
});
afterEach(() => {
  configureTelemetry(false);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("counts direct commands and one stop for a multi-agent interrupt without payload data", async ({
  onTestFinished,
}) => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const client = new ServerClient();
  onTestFinished(() => client.stop());
  client.start();
  const socket = FakeSocket.instances.at(-1)!;
  socket.open();
  const corpus = JSON.parse(pilot) as { workspaces: { messages: Message[] }[] };
  const [summary] = summarizeMessages(corpus.workspaces.flatMap((w) => w.messages));
  socket.receive(initFrame([workspace("w")]));
  socket.receive(messagePage("w", [summary]));
  configureTelemetry(true);
  client.setEffort("w", "a", "high");
  client.setReporting("w", true);
  void client.sendAside({ parentWorkspaceId: "w", anchorMessageId: "m", content: "private" });
  void client.inviteAsideAdvisor("w", { model: "model", name: "name", avatar: "", color: "" });
  void client.createSchedule("w", "private", Date.now());
  client.actOnSchedule("schedule_cancel", "w", "s");
  client.actOnSchedule("schedule_send_now", "w", "s");
  client.actOnSchedule("schedule_dismiss", "w", "s");
  client.renameProject("p", "name");
  client.archiveProject("p", true);
  client.sealProject("p");
  client.deleteProject("p");
  client.purgeArchived("p");
  client.interrupt("w", ["a", "b"]);
  expect(socket.frames("interrupt")).toHaveLength(2);
  client.loadMessageDetails("w", summary.id);
  client.refreshQuota(false);
  client.refreshQuota(true);
  void client.sendMessage("w", "private", undefined, undefined, undefined, "composer");
  client.archiveWorkspace("w");
  client.unarchiveWorkspace("w");
  void client.cancelQueued("w", "m");
  client.steerQueued("w", "other", "turn");
  client.abort("w");
  client.cancelSubagent("w", "a", "task");
  await vi.advanceTimersByTimeAsync(5000);
  const events = post.mock.calls.flatMap((_, index) => json(index).events);
  expect(events.map(({ ts: _, ...event }) => event)).toEqual(
    [
      "agent.effort",
      "agent.reporting",
      "aside.send",
      "aside.invite",
      "schedule.create",
      "schedule.cancel",
      "schedule.send_now",
      "schedule.dismiss",
      "project.rename",
      "project.archive",
      "project.seal",
      "project.delete",
      "workspace.purge_archived",
      "chat.stop",
      "trace.load_details",
      "quota.refresh",
      "chat.send",
      "workspace.archive",
      "workspace.restore",
      "chat.cancel_queued",
      "chat.steer_queued",
      "chat.stop",
      "chat.stop",
    ].map((action) => ({ layout: "narrow", outcome: "trigger", action })),
  );
});

it("isolates opt-in memory inspections from other telemetry batches", async () => {
  const popover = { traceId: "reply-trace", view: "popover" } as const;
  const turn = { traceId: "older-trace", view: "turn" } as const;
  const card = { traceId: "older-trace", view: "card", cardId: "plan" } as const;
  recordTelemetry("memory.inspect", "open", popover);
  configureTelemetry(true);
  recordTelemetry("panel.stats");
  for (const detail of [popover, turn, card]) recordTelemetry("memory.inspect", "open", detail);
  await vi.advanceTimersByTimeAsync(5000);
  expect(post).toHaveBeenCalledTimes(2);
  expect(json(0).events.map((event) => event.action)).toEqual(["panel.stats"]);
  expect(json(1).events.map(({ ts: _, ...event }) => event)).toEqual(
    [popover, turn, card].map((memory) => ({
      layout: "narrow",
      action: "memory.inspect",
      outcome: "open",
      memory,
    })),
  );
});
