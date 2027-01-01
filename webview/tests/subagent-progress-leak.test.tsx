import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { assert, expect, it } from "vitest";
import { PiSubagents } from "../../service/src/session/pi-subagents";
import type { StreamEvent } from "../../service/src/session/types";
import status from "../../service/tests/unit/fixtures/pi-subagent-progress-leak.json";
import { testDirectory } from "../../service/tests/unit/helpers/temp-directory";
import { SubAgentItem } from "../src/chat/TimelineCards";

it("SubAgentItem keeps supervisor progress out of a collapsed running card", async () => {
  const asyncDir = testDirectory("pi-subagent-progress-ui-");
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
  assert(progressEvent, "Expected a recovered subagent_progress event");
  const { container, getByRole } = render(<SubAgentItem ev={progressEvent} />);
  expect(getByRole("img", { name: "running" })).toBeTruthy();
  expect(getByRole("button", { name: /^Expand subagent:/ }).getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(container.querySelector(".subagent-summary")).toBeNull();
});
