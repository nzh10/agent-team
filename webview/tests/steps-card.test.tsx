import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PlanStep } from "../../shared/steps";
import { timelineBlocks } from "../src/chat/events";
import { MessageItem } from "../src/chat/messages";
import { TranscriptChoiceScope, type TranscriptChoices } from "../src/chat/transcriptChoices";
import type { Message, StreamEvent } from "../src/domain/client";
import { agent as makeAgent } from "./helpers/fixtures";

const agent = makeAgent("a1", {
  name: "Laffey",
  model: "gemini-4-neon",
  backend: "pi",
});

function updateStepsEvent(
  id: string,
  steps: PlanStep[],
  opts: { summarized?: boolean } = {},
): StreamEvent {
  if (opts.summarized) {
    return {
      kind: "tool_use",
      toolName: "update_steps",
      toolUseId: id,
      content: "**update_steps**",
      bodyLength: 320,
      resultLength: 9,
      durationMs: 87,
      toolInput: { tool: "update_steps", steps },
    };
  }
  return {
    kind: "tool_use",
    toolName: "update_steps",
    toolUseId: id,
    content: `**update_steps**\n\`\`\`json\n${JSON.stringify({ steps }, null, 2)}\n\`\`\``,
    toolResult: "Completed",
    durationMs: 93,
    backgroundToolActivity: true,
  };
}

function makeMessage(events: StreamEvent[], status: Message["status"] = "streaming"): Message {
  return {
    id: "m1",
    kind: "agent",
    agentId: agent.id,
    content: "Working through the checklist.",
    timestamp: 1_700_000_000_000,
    status,
    events,
  };
}

describe("StepsCard & update_steps integration", () => {
  it("coalesces multiple update_steps calls into one live checklist and hides them from StepBox", () => {
    const first: PlanStep[] = [
      { title: "Inspect layout", status: "in_progress" },
      { title: "Apply fix", status: "pending" },
      { title: "Run tests", status: "pending" },
    ];
    const second: PlanStep[] = [
      { title: "Inspect layout", status: "done" },
      { title: "Apply fix", status: "in_progress" },
      { title: "Run tests", status: "pending" },
    ];
    const readEv: StreamEvent = {
      kind: "tool_use",
      toolName: "Read",
      toolUseId: "r1",
      content: "**Read** `foo.ts`",
      toolResult: "ok",
    };
    const events = [updateStepsEvent("u1", first), readEv, updateStepsEvent("u2", second)];

    // Ordinary StepBox timeline excludes valid update_steps calls and keeps Read.
    const blocks = timelineBlocks(events);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe("steps");
    if (blocks[0].kind === "steps") {
      expect(blocks[0].events.map((e) => e.toolName)).toEqual(["Read"]);
    }

    const choices: TranscriptChoices = new Map();
    const { container, rerender } = render(
      <TranscriptChoiceScope id="m1" choices={choices}>
        <MessageItem msg={makeMessage(events, "streaming")} agents={[agent]} />
      </TranscriptChoiceScope>,
    );

    // Expanded automatically while streaming; shows only the latest snapshot (1/3).
    expect(container.querySelectorAll(".steps-card")).toHaveLength(1);
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(screen.getByText("Inspect layout")).toBeTruthy();
    expect(screen.getByText("Apply fix")).toBeTruthy();
    expect(screen.getByText("Run tests")).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Collapse steps checklist" })
        .getAttribute("aria-expanded"),
    ).toBe("true");

    // When the turn settles, the checklist auto-folds to a compact 1-line summary.
    const finalSteps: PlanStep[] = [
      { title: "Inspect layout", status: "done" },
      { title: "Apply fix", status: "done" },
      { title: "Run tests", status: "done" },
    ];
    rerender(
      <TranscriptChoiceScope id="m1" choices={choices}>
        <MessageItem
          msg={makeMessage([...events, updateStepsEvent("u3", finalSteps)], "done")}
          agents={[agent]}
        />
      </TranscriptChoiceScope>,
    );
    expect(screen.getByText("3/3")).toBeTruthy();
    expect(screen.getByText("All steps done")).toBeTruthy();
    expect(screen.queryByText("Apply fix")).toBeNull();

    // User can re-expand the settled checklist.
    fireEvent.click(screen.getByRole("button", { name: "Expand steps checklist" }));
    expect(screen.getByText("Apply fix")).toBeTruthy();
  });

  it("renders identically from summarized reload events and surfaces skipped/failed states", () => {
    const steps: PlanStep[] = [
      { title: "Download assets", status: "done" },
      { title: "Optional cache warm", status: "skipped" },
      { title: "Verify checksum", status: "failed" },
    ];
    const summarized = makeMessage([updateStepsEvent("u1", steps, { summarized: true })], "done");
    summarized.detail = "summary";

    const { container } = render(
      <TranscriptChoiceScope id="m2" choices={new Map()}>
        <MessageItem msg={summarized} agents={[agent]} />
      </TranscriptChoiceScope>,
    );

    const card = container.querySelector<HTMLElement>(".steps-card")!;
    expect(card.dataset.status).toBe("failed");
    // Skipped step excluded from effective denominator: 1 done / 2 non-skipped.
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.getByText("· 1 failed")).toBeTruthy();
    expect(screen.getByText("Verify checksum")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Expand steps checklist" }));
    const items = [...container.querySelectorAll<HTMLLIElement>(".steps-item")];
    expect(items.map((el) => el.dataset.status)).toEqual(["done", "skipped", "failed"]);
  });

  it("auto-hydrates legacy summarized update_steps events that lack toolInput.steps", () => {
    const truncated: StreamEvent = {
      kind: "tool_use",
      toolName: "update_steps",
      toolUseId: "legacy-1",
      content: "**update_steps**",
      bodyLength: 420,
      resultLength: 9,
      durationMs: 88,
    };
    const msg = makeMessage([truncated], "streaming");
    msg.detail = "summary";
    const onLoadDetails = vi.fn();

    const { container } = render(
      <TranscriptChoiceScope id="m3" choices={new Map()}>
        <MessageItem msg={msg} agents={[agent]} onLoadDetails={onLoadDetails} />
      </TranscriptChoiceScope>,
    );

    expect(onLoadDetails).toHaveBeenCalledTimes(1);
    expect(onLoadDetails).toHaveBeenCalledWith("m1");
    // Truncated update_steps stays hidden from StepBox while hydrating.
    expect(container.querySelector(".step-group")).toBeNull();
  });
});
