import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { mergeSubagentInfo } from "../../../shared/stream-projection";
import { PiSubagents } from "../../src/session/pi-subagents";
import type { StreamEvent } from "../../src/session/types";
import status from "./fixtures/pi-subagent-progress-leak.json";
import { testDirectory } from "./helpers/temp-directory";

it("PiSubagents.recover does not expose a supervisor progress update as a running summary", async () => {
  // Masked production pi-subagents v3 status.json captured after the async worker
  // called contact_supervisor with reason: progress_update.
  const asyncDir = testDirectory("pi-subagent-progress-");
  const owner = join(asyncDir, status.sessionId);
  // Preserve a live runner during replay without relying on the recorded OS PID.
  writeFileSync(
    join(asyncDir, "status.json"),
    JSON.stringify({ ...status, sessionId: owner, pid: process.pid }),
  );
  const events: StreamEvent[] = [];
  const cards = new PiSubagents(
    (event) => events.push(event),
    () => {
      throw new Error("Unexpected live child request");
    },
    [{ asyncDir, runId: status.runId, taskId: `pi:${status.runId}/step%3A0` }],
    () => owner,
  );
  await cards.recover(owner);

  const progressEvent = events.find((event) => event.kind === "subagent_progress");
  expect(progressEvent?.subagent?.status).toBe("running");
  expect(progressEvent?.subagent?.summary).toBeUndefined();
});

it("PiSubagents keeps live activity/summary strings off running cards and clears detached handoff cues on settlement", async () => {
  const asyncDir = testDirectory("pi-subagent-live-summary-");
  const owner = join(asyncDir, status.sessionId);
  writeFileSync(
    join(asyncDir, "status.json"),
    JSON.stringify({
      ...status,
      sessionId: owner,
      pid: process.pid,
      steps: [
        {
          ...status.steps[0],
          progressText: "Working on step 1",
          summary: "Transient live summary",
          activity: "Running git status",
        },
      ],
    }),
  );
  const events: StreamEvent[] = [];
  const cards = new PiSubagents(
    (event) => events.push(event),
    () => {
      throw new Error("Unexpected live child request");
    },
    [{ asyncDir, runId: status.runId, taskId: `pi:${status.runId}/step%3A0` }],
    () => owner,
  );
  await cards.recover(owner);
  expect(events.filter((e) => e.subagent?.summary != null)).toEqual([]);

  // Detached handoff cue survives while running, but clears on settlement with no final output.
  const settled = mergeSubagentInfo(
    {
      taskId: "pi:run/step%3A0",
      description: "worker",
      status: "running",
      summary: "Detached · running in background",
    },
    {
      taskId: "pi:run/step%3A0",
      description: "worker",
      status: "stopped",
    },
  );
  expect(settled.summary).toBeUndefined();
});
