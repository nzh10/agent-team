import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TurnFooter } from "../src/chat/TurnStatus";
import type { Message } from "../src/domain/client";
import { formatFullDateTime } from "../src/ui/format";
import { message, streamEvent } from "./helpers/fixtures";

const now = new Date(2026, 1, 10, 12).getTime();
const advance = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

function footer(msg: Message, activity?: string, compacting?: boolean) {
  return (
    <TurnFooter
      msg={msg}
      streaming={msg.status === "streaming"}
      detailEvents={msg.events ?? []}
      activity={activity}
      compacting={compacting}
    />
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});

afterEach(() => vi.useRealTimers());

it("follows a streaming turn through calm phases, >=30s plain-text escalation, silent gaps, and trailing prose", () => {
  const msg = message("streaming", { status: "streaming" });
  const { container, rerender } = render(footer({ ...msg, liveThinkingSince: now }));
  const shimmer = () => container.querySelector(".turn-footer .turn-shimmer");
  const status = () => container.querySelector(".turn-footer");
  expect(shimmer()?.textContent).toBe("Thinking");
  advance(29_999);
  expect(shimmer()?.textContent).toBe("Thinking");
  advance(1);
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("Thinking 30s");
  advance(35_000);
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("Thinking 1m 5s");

  const toolsStarted = Date.now();
  const events = [
    streamEvent("tool_use", { toolName: "read", startedAt: toolsStarted - 40_000 }),
    streamEvent("tool_use", { toolName: "bash", startedAt: toolsStarted }),
    streamEvent("tool_use", { toolName: "write", startedAt: toolsStarted + 1, durationMs: 10 }),
  ];
  advance(11);
  rerender(footer({ ...msg, events }));
  expect(shimmer()?.textContent).toBe("Running");
  advance(30_000 - 11);
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("Bash 30s");
  advance(14_000);
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("Bash 44s");
  const unnamed = streamEvent("tool_use", { startedAt: Date.now() });
  rerender(footer({ ...msg, events: [...events, unnamed] }));
  expect(shimmer()?.textContent).toBe("Working");

  advance(1200);
  const finishedTools = [...events, unnamed].map((ev) => ({
    ...ev,
    durationMs: ev.durationMs ?? Date.now() - ev.startedAt!,
    toolResult: "ok",
    contentOffset: 0,
  }));
  rerender(footer({ ...msg, waitingSince: Date.now(), events: finishedTools }));
  expect(shimmer()?.textContent).toBe("Thinking");
  advance(30_000);
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("Thinking 30s");
  advance(30_000);
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("No new events for 60s");
  const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
  advance(500);
  expect(timeoutSpy).not.toHaveBeenCalled();
  expect(status()?.textContent).toBe("No new events for 60s");
  advance(500);
  expect(status()?.textContent).toBe("No new events for 61s");
  expect(timeoutSpy).toHaveBeenCalledTimes(1);
  expect(timeoutSpy.mock.calls[0]?.[1]).toBe(1000);
  timeoutSpy.mockRestore();

  rerender(
    footer({
      ...msg,
      content: "Here is what I found in the file.",
      waitingSince: Date.now(),
      events: finishedTools,
    }),
  );
  expect(status()).toBeNull();
  advance(59_999);
  expect(status()).toBeNull();
  advance(1);
  expect(status()?.textContent).toBe("No new events for 60s");
});

it("holds phase transitions across sub-second tool bursts and escalates long subagents to plain text", () => {
  const msg = message("burst", { status: "streaming" });
  const { container, rerender } = render(footer({ ...msg, liveThinkingSince: now }));
  const shimmer = () => container.querySelector(".turn-footer .turn-shimmer");
  const status = () => container.querySelector(".turn-footer");
  expect(shimmer()?.textContent).toBe("Thinking");

  // After holding Thinking >= 1.2s, a bash call triggers Running immediately.
  advance(1500);
  const bashStart = Date.now();
  const runningBash = streamEvent("tool_use", { toolName: "bash", startedAt: bashStart });
  rerender(footer({ ...msg, events: [runningBash] }));
  expect(shimmer()?.textContent).toBe("Running");

  // Bash finishes in 40ms and thinking resumes: Running stays steady instead of flashing.
  advance(40);
  const doneBash = { ...runningBash, durationMs: 40, toolResult: "ok" };
  rerender(footer({ ...msg, liveThinkingSince: Date.now(), events: [doneBash] }));
  expect(shimmer()?.textContent).toBe("Running");

  // A rapid 20ms read inside the same dwell window also does not flicker.
  advance(200);
  const quickRead = streamEvent("tool_use", { toolName: "read", startedAt: Date.now() });
  rerender(footer({ ...msg, events: [doneBash, quickRead] }));
  expect(shimmer()?.textContent).toBe("Running");
  advance(20);
  const doneRead = { ...quickRead, durationMs: 20, toolResult: "ok" };
  rerender(footer({ ...msg, liveThinkingSince: Date.now(), events: [doneBash, doneRead] }));
  expect(shimmer()?.textContent).toBe("Running");

  // Once the 1.2s dwell elapses, it settles calmly back to Thinking.
  advance(940);
  expect(shimmer()?.textContent).toBe("Thinking");

  // A foreground subagent enters Delegating, then becomes plain-text "Subagent 30s" at 30s.
  advance(1200);
  const subStart = Date.now();
  const subCall = streamEvent("tool_use", {
    toolName: "mcp__pi-bridge__pi_subagent",
    startedAt: subStart,
  });
  rerender(footer({ ...msg, events: [doneBash, doneRead, subCall] }));
  expect(shimmer()?.textContent).toBe("Delegating");
  advance(29_999);
  expect(shimmer()?.textContent).toBe("Delegating");
  advance(1);
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("Subagent 30s");
});

it("prioritizes activity on an overdue turn and suppresses the stall during other work", () => {
  const overdue = message("priority", {
    status: "streaming",
    content: "Drafting reply…",
    waitingSince: now - 60_000,
  });
  const msg = {
    ...overdue,
    liveThinkingSince: now - 30_000,
    events: [streamEvent("tool_use", { toolName: "bash", startedAt: now })],
  };
  const { container, rerender } = render(footer(msg, "Compacting…"));
  const shimmer = () => container.querySelector(".turn-footer .turn-shimmer");
  const status = () => container.querySelector(".turn-footer");
  expect(shimmer()?.textContent).toBe("Compacting…");
  rerender(footer(msg));
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("Thinking 30s");
  rerender(footer({ ...overdue, events: msg.events }));
  expect(shimmer()?.textContent).toBe("Running");
  rerender(footer(overdue));
  expect(shimmer()).toBeNull();
  expect(status()?.textContent).toBe("No new events for 60s");

  rerender(footer(overdue, undefined, true));
  expect(status()).toBeNull();
  rerender(footer({ ...overdue, events: [streamEvent("retry")] }));
  expect(status()).toBeNull();
  rerender(
    footer({
      ...overdue,
      events: [
        streamEvent("subagent_start", {
          subagent: { taskId: "child", description: "working", status: "running" },
        }),
      ],
    }),
  );
  expect(status()).toBeNull();
});

it.each(["done", "error", "outcome_unknown"] as const)(
  "shows Worked for duration for %s without any activity shimmer",
  (status) => {
    const start = new Date(2026, 1, 9, 12, 0, 0).getTime();
    const completedAt = start + 102_000;
    const msg = message("finished", {
      status,
      timestamp: start,
      completedAt,
      events: [streamEvent("thinking", { startedAt: completedAt + 60_000 })],
    });
    const { container } = render(footer(msg, "Compacting…"));
    const el = container.querySelector(".turn-footer-done .turn-finished-time");
    expect(el?.textContent).toBe("Worked for 1m 42s");
    expect(el?.getAttribute("title")).toBe(
      `${formatFullDateTime(start)} → ${formatFullDateTime(completedAt)}`,
    );
    expect(container.querySelector(".turn-shimmer")).toBeNull();
  },
);

it("falls back to legacy event span or summed durations, and omits empty legacy turns", () => {
  const msg = message("legacy", {
    timestamp: now,
    events: [
      streamEvent("tool_use", { startedAt: now + 90_000, durationMs: 150_000 }),
      streamEvent("thinking", { startedAt: now + 120_000 }),
      streamEvent("thinking", { startedAt: now + 60_000, durationMs: Infinity }),
      streamEvent("thinking", { startedAt: NaN }),
    ],
  });
  const { container, rerender } = render(footer(msg));
  const el = () => container.querySelector(".turn-finished-time");
  expect(el()?.textContent).toBe("Worked for 4m 0s");
  rerender(
    footer({
      ...msg,
      events: [
        streamEvent("thinking", { durationMs: 4_200 }),
        streamEvent("tool_use", { durationMs: 12_000 }),
      ],
    }),
  );
  expect(el()?.textContent).toBe("Worked for 16s");
  rerender(footer({ ...msg, timestamp: now, events: [] }));
  expect(el()).toBeNull();
});
