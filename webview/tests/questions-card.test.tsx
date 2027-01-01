import { fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { expect, it, vi } from "vitest";
import type { QuestionAnswer, QuestionSummaryItem } from "../../shared/questions";
import { timelineBlocks } from "../src/chat/events";
import { QuestionsCard } from "../src/chat/QuestionsCard";
import { StepTimeline } from "../src/chat/StepTimeline";
import type { StreamEvent } from "../src/domain/client";

const single: QuestionSummaryItem = {
  id: "mode",
  question: "Which mode?",
  options: [{ label: "Quick" }, { label: "Careful" }],
};
const multi: QuestionSummaryItem = {
  id: "checks",
  question: "Which checks?",
  options: [{ label: "Tests" }, { label: "Types" }, { label: "Lint" }],
  multiSelect: true,
};
const freeText: QuestionSummaryItem = { id: "notes", question: "Any notes?", options: [] };
const ask: StreamEvent = { kind: "tool_use", toolName: "mcp__panel__ask_questions", content: "" };

function answered(...answers: QuestionAnswer[]) {
  return JSON.stringify({ status: "answered", answers });
}

function option(label: string) {
  return screen.getByText(label).closest("li")!;
}

function expand() {
  fireEvent.click(screen.getByRole("button", { name: /^Expand question/ }));
}

it("keeps QuestionsCard between timeline steps through waiting, answering, and review", async () => {
  const before = { kind: "thinking", content: "Consider alternatives" };
  const after = { kind: "tool_use", toolName: "Read", content: "**Read**" };
  const pending: StreamEvent = {
    ...ask,
    toolInput: { tool: "ask_questions", questions: [single, multi] },
  };
  const timeline = (ev: StreamEvent) => (
    <StepTimeline blocks={timelineBlocks([before, ev, after])} />
  );
  const { rerender } = render(timeline(pending));
  const header = await screen.findByText("Questions", { exact: true });
  const toggle = screen.getByRole("button", { name: "Expand questions" });
  expect(
    screen
      .getAllByRole("button", { name: /^Expand (steps|questions)$/ })
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual(["Expand steps", "Expand questions", "Expand steps"]);
  expect(screen.getByText("Waiting…")).toBeTruthy();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText(single.question)).toBeNull();

  rerender(
    timeline({
      ...pending,
      toolResult: answered(
        { id: multi.id, selected: ["Tests", "Types"], other: "Smoke check" },
        { id: single.id, selected: ["Quick"] },
      ),
    }),
  );
  const summary = "Quick · Tests, Types, Smoke check";
  expect(screen.queryByText("Waiting…")).toBeNull();
  expect(screen.getByText(summary)).toBeTruthy();
  expect(screen.queryByText(single.question)).toBeNull();

  fireEvent.click(toggle);
  expect(
    screen.getByRole("button", { name: "Collapse questions" }).getAttribute("aria-expanded"),
  ).toBe("true");
  expect(screen.getByText("Answered")).toBeTruthy();
  expect(screen.getByText(single.question)).toBeTruthy();
  expect(screen.getByText(multi.question)).toBeTruthy();
  for (const label of ["Quick", "Tests", "Types", "Other: Smoke check"]) {
    expect(option(label).textContent).toBe(`Selected: ${label}`);
  }
  for (const label of ["Careful", "Lint"]) {
    expect(option(label).textContent).toBe(`Not selected: ${label}`);
  }

  fireEvent.click(header);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText(single.question)).toBeNull();
  expect(screen.getByText(summary)).toBeTruthy();
});

it("masks secret free-text answers in both folded summary and expanded checklist", () => {
  const secret: QuestionSummaryItem = {
    id: "api_key",
    question: "API key",
    options: [],
    isSecret: true,
  };
  const { container } = render(
    <QuestionsCard
      ev={{
        ...ask,
        content: `**ask_questions**\n\`\`\`json\n${JSON.stringify({ questions: [secret] })}\n\`\`\``,
        toolResult: answered({ id: secret.id, selected: [], other: "sk-live-very-secret" }),
      }}
    />,
  );
  expect(container.textContent).not.toContain("sk-live-very-secret");
  expect(container.querySelector(".questions-summary")?.textContent).toBe("••••••••");

  expand();
  expect(container.textContent).not.toContain("sk-live-very-secret");
  expect(option("••••••••").classList.contains("is-selected")).toBe(true);
  expect(screen.queryByText(/Other:/)).toBeNull();
});

it.each([
  ["cancelled", "Cancelled"],
  ["timed_out", "Timed out"],
  ["stopped", "Stopped"],
])(
  "renders the %s outcome folded by default and shows no response when expanded",
  (status, label) => {
    const { container } = render(
      <QuestionsCard
        ev={{
          ...ask,
          toolInput: { tool: "ask_questions", questions: [freeText] },
          toolResult: JSON.stringify({ status }),
        }}
      />,
    );
    expect(screen.getByText(label)).toBeTruthy();
    expect(container.querySelector(".questions-list")).toBeNull();
    expand();
    expect(screen.getByText("No response")).toBeTruthy();
  },
);

it("renders the tool error for a failed question card and hides raw error text for secrets", () => {
  const { container, rerender } = render(
    <QuestionsCard ev={{ ...ask, toolResultIsError: true, toolResult: "Questions unavailable" }} />,
  );
  expect(screen.getByText("Failed")).toBeTruthy();
  expand();
  expect(container.querySelector(".action-error")?.textContent).toBe("Questions unavailable");
  expect(screen.queryByText("No questions recorded.")).toBeNull();

  rerender(
    <QuestionsCard
      ev={{
        ...ask,
        toolInput: {
          tool: "ask_questions",
          questions: [{ ...single, isSecret: true }],
        },
        toolResultIsError: true,
        toolResult: "leaked-secret-token",
      }}
    />,
  );
  expect(container.textContent).not.toContain("leaked-secret-token");
  expect(container.querySelector(".action-error")?.textContent).toBe("Question failed.");
});

it("masks secret option selections and exposes screen-reader selection labels on normal options", () => {
  const secretWithOptions: QuestionSummaryItem = {
    id: "env",
    question: "Which secret env?",
    options: [{ label: "ProdKey" }, { label: "StagingKey" }],
    isSecret: true,
  };
  const { container } = render(
    <QuestionsCard
      ev={{
        ...ask,
        toolInput: { tool: "ask_questions", questions: [single, secretWithOptions] },
        toolResult: answered(
          { id: single.id, selected: ["Quick"] },
          { id: secretWithOptions.id, selected: ["ProdKey"] },
        ),
      }}
    />,
  );
  expect(container.querySelector(".questions-summary")?.textContent).toBe("Quick · ••••••••");
  expect(container.textContent).not.toContain("ProdKey");

  expand();
  expect(option("Quick").textContent).toContain("Selected: Quick");
  expect(option("Careful").textContent).toContain("Not selected: Careful");
  expect(option("ProdKey").classList.contains("is-selected")).toBe(false);
  expect(option("ProdKey").querySelector(".question-check svg")).toBeNull();
  expect(screen.getByText("••••••••")).toBeTruthy();
  expect(container.querySelectorAll(".is-selected")).toHaveLength(2);
});

it("hydrates truncated results and legacy question bodies independently under StrictMode", () => {
  const card = (ev: StreamEvent, onLoadDetails: () => void) => (
    <StrictMode>
      <QuestionsCard ev={ev} onLoadDetails={onLoadDetails} />
    </StrictMode>
  );
  const loadResult = vi.fn();
  const truncated: StreamEvent = {
    ...ask,
    toolInput: { tool: "ask_questions", questions: [single] },
    toolResult: '{"status":"answered","answers":[…',
    resultLength: 9000,
  };
  const result = render(card(truncated, loadResult));
  expect(screen.getByText("Loading…")).toBeTruthy();
  expect(loadResult).toHaveBeenCalledTimes(1);
  result.rerender(card({ ...truncated, toolResult: "not json", resultLength: 8 }, loadResult));
  expect(screen.getByText("Unavailable")).toBeTruthy();
  expect(screen.queryByText("Answered")).toBeNull();
  result.unmount();

  const loadBody = vi.fn();
  const nextLoadBody = vi.fn();
  const legacy = { ...ask, content: "**ask_questions**", bodyLength: 400 };
  const body = render(card(legacy, loadBody));
  expect(loadBody).toHaveBeenCalledTimes(1);
  body.rerender(card(legacy, nextLoadBody));
  expect(nextLoadBody).not.toHaveBeenCalled();
  body.rerender(card({ ...ask, content: JSON.stringify({ questions: [freeText] }) }, nextLoadBody));
  expect(screen.queryByText(freeText.question)).toBeNull();
  expand();
  expect(screen.getByText(freeText.question)).toBeTruthy();
  expect(screen.getByText("Free-text response")).toBeTruthy();
});
