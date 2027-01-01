import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import "../../src/styles.css";
import { initFrame } from "../fakeSocket";
import { button, cleanupSocketApp, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { agent, message, workspace } from "../helpers/fixtures";

afterEach(cleanupSocketApp);

it.each([
  [1280, 800, "light"],
  [390, 844, "dark"],
] as const)(
  "opens reply context and grouped memory sections on a %ipx %ipx %s viewport",
  async (width, height, theme) => {
    await themedViewport(width, height, theme);
    const ws = workspace("Recall", {
      agents: [agent("a"), agent("b", { name: "Reviewer", isDefault: false })],
    });
    const summaryRequests: string[] = [];
    const feedback: unknown[] = [];
    const fetchReal = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const value = input instanceof Request ? input.url : String(input);
      const url = new URL(value, location.href);
      if (url.pathname === "/api/memory/feedback" && init?.method === "POST") {
        if (typeof init.body !== "string") throw new Error("Expected JSON feedback");
        feedback.push(JSON.parse(init.body));
        return Promise.resolve(
          feedback.length === 1
            ? Response.json({ error: "Could not save feedback." }, { status: 503 })
            : Response.json({ ok: true }),
        );
      }
      if (!url.pathname.endsWith("/api/memory/session-summary")) return fetchReal(input, init);
      const agentId = url.searchParams.get("agentId")!;
      summaryRequests.push(agentId);
      return Promise.resolve(
        Response.json({
          workspaceId: ws.id,
          workspaceName: ws.name,
          selectedAgentId: agentId,
          agents: [],
          archived: false,
          memoryEnabled: false,
        }),
      );
    });
    const { sock } = mountSocketApp(ws.id, initFrame([ws]));
    const receive = socketReceiver(sock);
    receive.historyPage(ws.id, [
      message("question", { kind: "user", content: "Review the release plan." }),
      message("reply", {
        agentId: "b",
        context: { tokens: 50_000, window: 500_000, estimated: true },
        content: "I found one change to make.",
        memory: {
          traceId: "trace-review",
          active: 3,
          entries: [
            { cardId: "checklist", version: 1, title: "Release checklist", action: "injected" },
            {
              cardId: "plan",
              version: 2,
              title: "Release plan",
              action: "updated",
              traceId: "trace-plan",
            },
            { cardId: "old", version: 1, title: "Old plan", action: "revoked" },
          ],
          fallback: "timeout",
          vectorMs: 1800,
        },
      }),
    ]);
    const chip = button(
      "Context estimate: 50,000 / 500,000 tokens (estimated), Active memories: 3, text search only",
    );
    await expect.element(chip).toHaveTextContent("10% / 500k3");
    const popover = page.getByRole("dialog", { name: "Reply context and memory" });
    await chip.click();
    await expect.element(popover.getByText(/50.000 \/ 500.000 tokens/)).toBeVisible();
    await expect.element(popover.getByText("est.", { exact: true })).toBeVisible();
    await expect.element(popover.getByText("10%", { exact: true })).toBeVisible();
    for (const label of [
      "Memory",
      "3 active",
      "Added this turn",
      "Release checklist",
      "Updated this turn",
      "Release plan",
      "v2",
      "Carried from earlier",
      "1 card",
      "Removed this turn",
      "Old plan",
    ]) {
      await expect.element(popover.getByText(label, { exact: true })).toBeVisible();
    }
    await expect
      .element(popover.getByText(/Text search only — semantic search timed out \(1800\s+ms\)\./))
      .toBeVisible();
    expect(popover.element().textContent).not.toMatch(/\b(?:injected|revoked)\b|Untitled memory/);
    await expect.element(popover).toHaveFocus();
    const panel = popover.element();
    const item = button("Feedback on Release plan", popover);
    await item.click();
    await expect.element(item).toHaveAttribute("aria-expanded", "true");
    await expect.element(button("Block in session", popover)).toBeVisible();
    const irrelevant = button("Not relevant here", popover);
    await expect.element(irrelevant).toBeVisible();
    await button("More feedback", popover).click();
    for (const code of ["Wrong content", "Wrong scope", "Outdated", "Helpful"]) {
      await expect.element(button(code, popover)).toBeVisible();
    }
    await irrelevant.click();
    await expect.element(popover.getByRole("alert")).toHaveTextContent("Could not save feedback.");
    await irrelevant.click();
    await expect.element(popover.getByText("Recorded · Not relevant here")).toBeVisible();
    await expect.element(item).toHaveFocus();
    await button("Feedback on Release checklist", popover).click();
    await button("Block in session", popover).click();
    await expect.element(popover.getByText("Blocked in this session")).toBeVisible();
    const report = {
      traceId: "trace-plan",
      replyId: "reply",
      cardId: "plan",
      version: 2,
      kind: "irrelevant_here",
    };
    expect(feedback).toEqual([
      report,
      report,
      {
        traceId: "trace-review",
        replyId: "reply",
        cardId: "checklist",
        version: 1,
        kind: "session_block",
      },
    ]);
    await userEvent.keyboard("{Escape}");
    expect(panel.matches(":popover-open")).toBe(false);
    await expect.element(chip).toHaveFocus();

    await chip.click();
    await expect.element(popover).toHaveFocus();
    await page.getByText("Review the release plan.", { exact: true }).click();
    expect(panel.matches(":popover-open")).toBe(false);
    expect(summaryRequests).toEqual([]);

    await chip.click();
    await button("Open Memory", popover).click();
    expect(panel.matches(":popover-open")).toBe(false);
    await expect.element(button("Close Memory")).toBeVisible();
    await expect.poll(() => summaryRequests.at(-1)).toBe("b");
  },
);

it("omits Carried and notes hidden additions when 13 cold-injected cards are truncated to 12", async () => {
  await themedViewport(1280, 800, "light");
  const ws = workspace("Cold", { agents: [agent("a")] });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  const receive = socketReceiver(sock);
  receive.historyPage(ws.id, [
    message("q", { kind: "user", content: "Check all rules." }),
    message("r", {
      agentId: "a",
      context: { tokens: 10_000, window: 200_000 },
      content: "Applied all 13 rules.",
      memory: {
        traceId: "trace-cold-13",
        active: 13,
        carried: 0,
        entries: Array.from({ length: 12 }, (_, idx) => ({
          cardId: `c-${idx + 1}`,
          version: 1,
          title: `Rule ${idx + 1}`,
          action: "injected" as const,
        })),
      },
    }),
  ]);
  const chip = button("Context: 10,000 / 200,000 tokens (exact), Active memories: 13");
  await expect.element(chip).toHaveTextContent("5% / 200k13");
  await chip.click();
  const popover = page.getByRole("dialog", { name: "Reply context and memory" });
  await expect.element(popover.getByText("13 active", { exact: true })).toBeVisible();
  await expect.element(popover.getByText("Added this turn", { exact: true })).toBeVisible();
  await expect
    .element(popover.getByText("+1 more applied this turn", { exact: true }))
    .toBeVisible();
  expect(popover.element().textContent).not.toContain("Carried from earlier");
});

it("falls back to calm card IDs for legacy blank-title entries and shows steady carried state across live and reload", async () => {
  await themedViewport(1280, 800, "light");
  const ws = workspace("Legacy", { agents: [agent("a")] });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  const receive = socketReceiver(sock);
  const liveMemory = {
    traceId: "trace-live",
    active: 80,
    carried: 79,
    entries: [
      { cardId: "L1-0001", version: 1, title: "", action: "injected" as const },
      { cardId: "ALMA-S0001", version: 1, title: "", action: "revoked" as const },
    ],
  };
  receive.historyPage(ws.id, [
    message("q1", { kind: "user", content: "Status?" }),
    message("r1", {
      agentId: "a",
      status: "streaming",
      context: { tokens: 409_476, window: 450_000, estimated: true },
      content: "Working…",
    }),
  ]);
  receive.receive({
    type: "message_done",
    workspaceId: ws.id,
    messageId: "r1",
    status: "done",
    content: "Ready.",
    context: { tokens: 409_476, window: 450_000, estimated: true },
    memory: liveMemory,
  });

  const chip = button(
    "Context estimate: 409,476 / 450,000 tokens (estimated), Active memories: 80",
  );
  await chip.click();
  const popover = page.getByRole("dialog", { name: "Reply context and memory" });
  await expect.element(popover.getByText("#L1-0001", { exact: true })).toBeVisible();
  await expect.element(popover.getByText("#ALMA-S0001", { exact: true })).toBeVisible();
  await expect.element(popover.getByText("79 cards", { exact: true })).toBeVisible();
  expect(popover.element().textContent).not.toContain("Untitled memory");
  const liveSnapshot = popover.element().textContent;
  await userEvent.keyboard("{Escape}");

  // Reopen / reconnect with the same persisted history payload and a carried-only turn.
  receive.historyPage(ws.id, [
    message("q1", { kind: "user", content: "Status?" }),
    message("r1", {
      agentId: "a",
      context: { tokens: 409_476, window: 450_000, estimated: true },
      content: "Ready.",
      memory: liveMemory,
    }),
    message("q2", { kind: "user", content: "Next?" }),
    message("r2", {
      agentId: "a",
      context: { tokens: 412_000, window: 450_000, estimated: true },
      content: "Still steady.",
      memory: {
        traceId: "trace-steady",
        active: 80,
        carried: 80,
        entries: [],
      },
    }),
  ]);
  await chip.click();
  await expect.element(popover.getByText("#L1-0001", { exact: true })).toBeVisible();
  expect(popover.element().textContent).toBe(liveSnapshot);
  await userEvent.keyboard("{Escape}");

  const steadyChip = button(
    "Context estimate: 412,000 / 450,000 tokens (estimated), Active memories: 80",
  );
  await steadyChip.click();
  await expect.element(popover.getByText("80 active", { exact: true })).toBeVisible();
  await expect.element(popover.getByText("Carried from earlier", { exact: true })).toBeVisible();
  await expect.element(popover.getByText("80 cards", { exact: true })).toBeVisible();
  await expect
    .element(popover.getByText("No memory changes this turn.", { exact: true }))
    .toBeVisible();
});

it.each([
  { placement: "centered", height: 800, paddingCount: 2, padding: "\n\nLine three" },
  { placement: "off-center", height: 600, paddingCount: 3, padding: "" },
])(
  "discloses 12 removals and keeps the expanded $placement popover in view",
  async ({ placement, height, paddingCount, padding }) => {
    await themedViewport(1280, height, "light");
    const ws = workspace("Revocations", { agents: [agent("a")] });
    const { sock } = mountSocketApp(ws.id, initFrame([ws]));
    const receive = socketReceiver(sock);
    const entries = Array.from({ length: 12 }, (_, idx) => ({
      cardId: `rev-${idx + 1}`,
      version: 1,
      title: `Revoked guidance rule ${idx + 1} with enough prose to wrap across lines cleanly`,
      action: "revoked" as const,
    }));
    receive.historyPage(ws.id, [
      ...Array.from({ length: paddingCount }, (_, idx) =>
        message(`pad-${idx}`, {
          kind: idx % 2 === 0 ? "user" : "agent",
          agentId: idx % 2 === 0 ? null : "a",
          content: `Padding message ${idx + 1}\n\nLine two${padding}`,
        }),
      ),
      message("revoked-reply", {
        agentId: "a",
        context: { tokens: 120_000, window: 200_000 },
        content: "Revoked all superseded cards.",
        memory: {
          traceId: "trace-revoked-12",
          active: 0,
          carried: 0,
          fallback: "unavailable",
          entries,
        },
      }),
    ]);
    const chip = button(
      "Context: 120,000 / 200,000 tokens (exact), Active memories: 0, text search only",
    );
    await chip.click();
    const popover = page.getByRole("dialog", { name: "Reply context and memory" });
    const removedToggle = button("Removed this turn 12", popover);
    await expect.element(removedToggle).toHaveAttribute("aria-expanded", "false");
    await expect
      .element(popover.getByText("Showing up to 12 changes", { exact: true }))
      .toBeVisible();
    await removedToggle.click();
    await expect.element(removedToggle).toHaveAttribute("aria-expanded", "true");
    const firstEntry = popover.getByText(entries[0].title, { exact: true });
    await expect.element(firstEntry).toBeVisible();
    const openBtn = button("Open Memory", popover);
    await expect.element(openBtn).toBeVisible();

    const chipRect = chip.element().getBoundingClientRect();
    const popRect = popover.element().getBoundingClientRect();
    const btnRect = openBtn.element().getBoundingClientRect();
    const body = popover.element().querySelector(".rc-memory-body")!;
    const roomAbove = chipRect.top;
    const roomBelow = window.innerHeight - chipRect.bottom;
    const fullHeight = popRect.height + body.scrollHeight - body.clientHeight;
    // Neither side fits the unscrolled list; the capped popover fits both sides only when centered.
    expect(Math.max(roomAbove, roomBelow)).toBeLessThan(fullHeight);
    if (placement === "centered") {
      expect(Math.min(roomAbove, roomBelow)).toBeGreaterThanOrEqual(popRect.height);
    } else {
      expect(roomBelow).toBeLessThan(popRect.height);
      expect(roomAbove).toBeGreaterThanOrEqual(popRect.height);
      expect(popRect.bottom).toBeLessThanOrEqual(chipRect.top + 1);
      expect(firstEntry.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        body.getBoundingClientRect().bottom + 1,
      );
    }
    expect(popRect.top).toBeGreaterThanOrEqual(0);
    expect(popRect.bottom).toBeLessThanOrEqual(window.innerHeight + 1);
    expect(btnRect.top).toBeGreaterThanOrEqual(popRect.top - 1);
    expect(btnRect.bottom).toBeLessThanOrEqual(popRect.bottom + 1);
  },
);

it("collapses large Removed batches on legacy and mixed active-first summaries until expanded", async () => {
  await themedViewport(1280, 800, "light");
  const ws = workspace("BatchRevoke", { agents: [agent("a")] });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  const receive = socketReceiver(sock);
  receive.historyPage(ws.id, [
    message("q-legacy", { kind: "user", content: "Legacy batch?" }),
    message("r-legacy", {
      agentId: "a",
      context: { tokens: 188_701, window: 450_000, estimated: true },
      content: "Legacy batch done.",
      memory: {
        traceId: "trace-legacy-batch",
        active: 10,
        carried: 5,
        entries: Array.from({ length: 12 }, (_, idx) => ({
          cardId: `L1-${3288 + idx}`,
          version: 1,
          title: "",
          action: "revoked" as const,
        })),
      },
    }),
    message("q-mixed", { kind: "user", content: "Active-first batch?" }),
    message("r-mixed", {
      agentId: "a",
      context: { tokens: 190_000, window: 450_000, estimated: true },
      content: "Active-first batch done.",
      memory: {
        traceId: "trace-active-first",
        active: 10,
        carried: 5,
        entries: [
          ...Array.from({ length: 5 }, (_, idx) => ({
            cardId: `U-${idx + 1}`,
            version: 2,
            title: `已更新规范 ${idx + 1}`,
            action: "updated" as const,
          })),
          ...Array.from({ length: 7 }, (_, idx) => ({
            cardId: `R-${idx + 1}`,
            version: 1,
            title: `已移除旧规范 ${idx + 1}`,
            action: "revoked" as const,
          })),
        ],
      },
    }),
  ]);

  // 1. Legacy 12-blank-revoked shape: Applied this turn + Carried visible, Removed collapsed.
  const legacyChip = button(
    "Context estimate: 188,701 / 450,000 tokens (estimated), Active memories: 10",
  );
  await legacyChip.click();
  const popover = page.getByRole("dialog", { name: "Reply context and memory" });
  await expect.element(popover.getByText("Applied this turn", { exact: true })).toBeVisible();
  await expect.element(popover.getByText("Carried from earlier", { exact: true })).toBeVisible();
  expect(popover.element().textContent).not.toContain("#L1-3288");
  const legacyToggle = button("Removed this turn 12", popover);
  await expect.element(legacyToggle).toHaveAttribute("aria-expanded", "false");
  await legacyToggle.click();
  await expect.element(legacyToggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(popover.getByText("#L1-3288", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(popover).not.toBeInTheDocument();

  // 2. Active-first 5 updated + 7 revoked shape: all 5 updated visible immediately, 7 removed collapsed.
  const mixedChip = button(
    "Context estimate: 190,000 / 450,000 tokens (estimated), Active memories: 10",
  );
  await mixedChip.click();
  await expect.element(popover.getByText("Updated this turn", { exact: true })).toBeVisible();
  await expect.element(popover.getByText("已更新规范 1", { exact: true })).toBeVisible();
  await expect.element(popover.getByText("已更新规范 5", { exact: true })).toBeVisible();
  expect(popover.element().textContent).not.toContain("已移除旧规范 1");
  const mixedToggle = button("Removed this turn 7", popover);
  await expect.element(mixedToggle).toHaveAttribute("aria-expanded", "false");
  await mixedToggle.click();
  await expect.element(popover.getByText("已移除旧规范 1", { exact: true })).toBeVisible();
});
