import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import "../../src/styles.css";
import { initFrame } from "../fakeSocket";
import { button, cleanupSocketApp, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { agent, project, workspace } from "../helpers/fixtures";

afterEach(cleanupSocketApp);

it("keeps turn Stop separate from ending background work in Agents", async () => {
  await themedViewport(390, 844, "light");
  const worker = workspace("Parser", {
    agents: [
      agent("one", { name: "Reviewer", state: "working", busy: true }),
      agent("two", {
        name: "Builder",
        backend: "pi",
        state: "waiting",
        backgroundTasks: [
          {
            id: "build",
            type: "local_agent",
            description: "Compile",
            since: Date.now(),
            cancellable: true,
          },
        ],
      }),
      agent("three", {
        name: "Watcher",
        backend: "codex",
        state: "waiting",
        backgroundTasks: [
          {
            id: "watch",
            type: "local_bash",
            description: "Watch files",
            since: Date.now(),
            cancellable: false,
          },
        ],
      }),
    ],
  });
  const { sock } = mountSocketApp(worker.id, initFrame([worker]));
  await button("Agents and sessions").click();
  const panel = page.getByRole("dialog", { name: "Agents" });
  const actions = () => sock.frames("interrupt", "abort", "cancel_subagent");
  await button("Stop Reviewer", panel).click();
  expect(actions()).toEqual([{ type: "interrupt", workspaceId: worker.id, agentId: "one" }]);
  await button("Background task actions", panel).click();
  const end = button("End turns and background tasks", panel);
  await expect.element(end).toBeVisible();
  expect(actions()).toHaveLength(1);
  await end.click();
  expect(actions().slice(1)).toEqual([
    { type: "cancel_subagent", workspaceId: worker.id, agentId: "two", taskId: "build" },
    { type: "abort", workspaceId: worker.id, agentId: "three" },
    { type: "interrupt", workspaceId: worker.id, agentId: "one" },
  ]);
});

it("shows reporting status and consequences before changing a worker’s participation", async () => {
  await themedViewport(390, 844, "light");
  const worker = workspace("Parser", {
    projectLink: { projectId: "p", role: "worker", unreported: true },
    agents: [agent("w")],
  });
  const { sock } = mountSocketApp(worker.id, initFrame([worker], { projects: [project("p")] }));
  await button("Not reporting").click();
  const menu = page.getByRole("group", { name: "Not reporting" });
  await expect.element(menu.getByText("Enables board and issue edits")).toBeVisible();
  expect(sock.frames("set_reporting")).toEqual([]);
  await menu.getByRole("button", { name: /^Report to lead/ }).click();
  expect(sock.frames("set_reporting")).toEqual([
    { type: "set_reporting", workspaceId: worker.id, reports: true },
  ]);
});

it("keeps Lead review out of Needs you and shows independent review requests across reconnect", async () => {
  await themedViewport(1280, 800, "light");
  const lead = workspace("lead", {
    projectLink: { projectId: "p", role: "lead" },
    agents: [agent("l")],
  });
  const worker = workspace("Parser", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("w")],
  });
  const pending = { ...worker, pendingLeadReview: true };
  const both = { ...pending, needsReview: true, awaitsUser: true };
  const boot = (w: typeof worker) =>
    mountSocketApp(lead.id, initFrame([lead, w], { projects: [project("p")] }));
  const { sock } = boot(worker);
  const { receive } = socketReceiver(sock);
  receive({ type: "workspace_updated", workspace: pending });
  await expect.element(page.getByText("Lead review", { exact: true })).toBeVisible();
  expect(button("Needs you").query()).toBeNull();
  receive({ type: "workspace_updated", workspace: both });
  const check = async () => {
    await button("Needs you").click();
    await expect.element(page.getByRole("img", { name: "Waiting for your review" })).toBeVisible();
    await button("Needs you").click();
    await page.getByRole("button", { name: /Sessions, files, code/ }).click();
    const option = page.getByRole("option", { name: /Parser/ });
    await expect.element(option.getByText("Lead review")).toBeVisible();
    await expect
      .element(option.getByRole("img", { name: "Waiting for your review" }))
      .toBeVisible();
  };
  await check();
  cleanupSocketApp();
  boot(both);
  await check();
});

it("pins blocking dialogs without a dismiss button and auto-clears non-blocking cues when opened", async () => {
  await themedViewport(1280, 800, "light");
  const lead = workspace("Lead", {
    projectLink: { projectId: "p", role: "lead" },
    agents: [agent("l")],
  });
  const blocked = workspace("BlockedWorker", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("b")],
    pendingDecision: true,
    awaitsUser: true,
  });
  const review = workspace("ReviewWorker", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("r")],
    needsReview: true,
    awaitsUser: true,
    unread: 1,
  });
  const { sock } = mountSocketApp(
    lead.id,
    initFrame([lead, blocked, review], {
      projects: [project("p")],
      pendingDialogs: [
        {
          workspaceId: blocked.id,
          agentId: "b",
          processGeneration: 1,
          requestId: "req-confirm",
          method: "confirm",
          title: "Continue?",
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          timeoutMs: 60_000,
        },
      ],
    }),
  );
  const { receive } = socketReceiver(sock);

  await button("Needs you").click();
  const popover = page.getByRole("region", { name: "Needs you" });
  // Blocking-dialog-only row has no Dismiss button; Review row retains its Dismiss escape hatch.
  expect(button("Dismiss BlockedWorker", popover).query()).toBeNull();
  await expect.element(button("Dismiss ReviewWorker", popover)).toBeVisible();

  // Opening ReviewWorker jumps to it and auto-clears Review from Needs you.
  await popover
    .getByRole("button", { name: /ReviewWorker/ })
    .first()
    .click();
  await button("Needs you").click();
  await expect.element(popover.getByRole("button", { name: /BlockedWorker/ })).toBeVisible();
  expect(popover.getByRole("button", { name: /ReviewWorker/ }).query()).toBeNull();

  // Switching into BlockedWorker keeps its blocking dialog pinned until resolved.
  await popover.getByRole("button", { name: /BlockedWorker/ }).click();
  await expect.element(button("Needs you")).toBeVisible();

  receive({
    type: "ui_dialog_resolved",
    workspaceId: blocked.id,
    agentId: "b",
    processGeneration: 1,
    requestId: "req-confirm",
    reason: "answered",
  });
  expect(button("Needs you").query()).toBeNull();
});
