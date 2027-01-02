import { act } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { initFrame } from "../fakeSocket";
import { agent, project, workspace } from "../helpers/fixtures";
import {
  box,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(cleanupSocketApp);

function mountProjects(
  sidebarWidth?: number,
  chatAgents = [agent("a5", { name: "Laffey", isDefault: true })],
) {
  if (sidebarWidth !== undefined) {
    localStorage.setItem("sidebarWidth", String(sidebarWidth));
  }
  const lead1 = workspace("ws-lead-1", {
    name: "yaat · lead",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a1", { name: "Lead", isDefault: true, busy: true, state: "working" })],
    projectLink: { projectId: "p1", role: "lead" },
    git: { branch: "feat/sidebar-actions", dirty: 0, ahead: 0, behind: 0 },
  });
  const worker1 = workspace("ws-worker-1", {
    name: "UI governance",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a2", { name: "Worker", isDefault: true })],
    projectLink: { projectId: "p1", role: "worker" },
  });
  const lead2 = workspace("ws-lead-2", {
    name: "other · lead",
    project: "other-proj",
    cwd: "/repo/other",
    agents: [agent("a3", { name: "Lead", isDefault: true })],
    projectLink: { projectId: "p2", role: "lead" },
  });
  const worker2 = workspace("ws-worker-2", {
    name: "Background work",
    project: "other-proj",
    cwd: "/repo/other",
    agents: [agent("a4", { name: "Worker", isDefault: true })],
    projectLink: { projectId: "p2", role: "worker" },
  });
  const chat = workspace("ws-chat-1", {
    name: "gj75 gj76 check",
    project: "scratch",
    cwd: "/tmp/scratch",
    agents: chatAgents,
  });
  const projects = [
    project("p1", { name: "yaat", root: "/repo/yaat" }),
    project("p2", { name: "other-proj", root: "/repo/other" }),
  ];
  return mountSocketApp(lead1.id, initFrame([lead1, worker1, lead2, worker2, chat], { projects }));
}

it("dismisses the offline test-push explanation when the socket opens", async () => {
  await themedViewport(1280, 800, "light");
  const { sock } = mountSocketApp();
  await page.getByRole("button", { name: /^Debug tools/ }).click();
  const send = page.getByRole("button", { name: "Send test push" });
  const details = page.getByRole("group", { name: "Send test push" });
  // Compare the same expanded strip on both sides of the action.
  await Promise.all(
    get(".sidebar-debug-strip")
      .getAnimations()
      .map((a) => a.finished),
  );
  const top = box(".search-bar").top;
  await send.click();
  await expect.element(details).toHaveTextContent("Push service offline");
  expect(box(".search-bar").top).toBe(top);
  act(() => sock.open());
  await expect.element(details).not.toBeInTheDocument();
  await expect.element(send).toHaveAttribute("title", "Send test push");
});

it("can start the first project from the Projects heading beside Chats", async () => {
  await themedViewport(1280, 800, "light");
  mountSocketApp(undefined, initFrame([]));
  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const projects = sidebar.getByRole("heading", { name: /^Projects/ });
  await projects.getByRole("button", { name: "New project" }).click();
  await expect.element(page.getByRole("dialog", { name: "New Project" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(sidebar.getByRole("button", { name: "New chat" })).toBeVisible();
});

it("keeps new session and Peek accessible beside the project menu at 256px", async () => {
  await themedViewport(1280, 800, "light");
  mountProjects();

  expect(get("#workspace-sidebar").offsetWidth).toBe(256);

  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const currentHeader = get('[data-focus-project="p1"] .ws-group-header');
  const projectAction = sidebar.getByRole("button", { name: "New project", exact: true });
  await expect.element(projectAction).toBeVisible();
  expect(sidebar.getByRole("button", { name: "New session", exact: true }).elements()).toHaveLength(
    0,
  );
  const avatar = get('[data-focus-project="p1"] .agent-stack');
  const avatarRightBefore = avatar.offsetLeft + avatar.offsetWidth;
  await sidebar.getByText("yaat", { exact: true }).hover();

  const toggle = sidebar.getByTitle("Actions for yaat");
  await expect.element(toggle).toBeVisible();
  await expect.element(sidebar.getByTitle("New session in yaat")).toBeVisible();
  expect(currentHeader.querySelector('[aria-label="Delete project"]')).toBeNull();
  await toggle.click();
  await expect
    .element(page.getByRole("button", { name: "Archive project and sessions" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Delete project", exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(toggle).toHaveFocus();

  // Avatar stays anchored at the right edge; project title stays clearly readable.
  expect(avatar.offsetLeft + avatar.offsetWidth).toBe(avatarRightBefore);
  expect(box('[data-focus-project="p1"] .ws-group-label').width).toBeGreaterThan(20);

  // Other project row swaps out its status count for direct inline actions on hover.
  const otherHeader = get('[data-focus-project="p2"] .ws-group-header');
  const otherStatus = otherHeader.querySelector<HTMLElement>(".ws-group-status")!;
  expect(getComputedStyle(otherStatus).display).not.toBe("none");

  await sidebar.getByText("other-proj", { exact: true }).hover();
  expect(getComputedStyle(otherStatus).display).toBe("none");
  await expect.element(sidebar.getByTitle("Actions for other-proj")).toBeVisible();
  await expect.element(sidebar.getByTitle("New session in other-proj")).toBeVisible();
  await expect
    .element(sidebar.getByRole("button", { name: "Peek other-proj", exact: true }))
    .toBeVisible();

  // Direct single click on New session opens the new-session dialog without an intermediate menu.
  await sidebar.getByTitle("New session in other-proj").click();
  const dialog = page.getByRole("dialog", { name: "New Session" });
  await expect.element(dialog).toBeVisible();
  await expect
    .element(dialog.getByRole("combobox", { name: "Directory path" }))
    .toHaveValue("/repo/other");
});

it("deletes a sealed project through its lead without offering session deletion", async () => {
  await themedViewport(1280, 800, "light");
  const lead = workspace("lead", {
    agents: [agent("a")],
    projectLink: { projectId: "p1", role: "lead" },
  });
  const worker = workspace("worker", { projectLink: { projectId: "p1", role: "worker" } });
  const sealed = project("p1", { name: "History", status: "sealed" });
  const { sock } = mountSocketApp(lead.id, initFrame([lead, worker], { projects: [sealed] }));
  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  await sidebar.getByText("History", { exact: true }).hover();
  await sidebar.getByTitle("Actions for History").click();
  const menu = page.getByRole("region", { name: "Actions for History" });
  await expect.element(menu).toBeVisible();
  expect(menu.getByRole("button", { name: "Delete session" }).elements()).toHaveLength(0);
  await menu.getByRole("button", { name: "Delete project", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Delete project History?" });
  await expect.element(confirm).toBeVisible();
  expect(sock.frames("delete_project", "delete_workspace")).toEqual([]);
  await confirm.getByRole("button", { name: "Delete project", exact: true }).click();
  expect(sock.frames("delete_project", "delete_workspace")).toEqual([
    { type: "delete_project", projectId: "p1" },
  ]);
});

it("keeps direct project actions usable at minimum 200px desktop sidebar width by yielding branch text", async () => {
  await themedViewport(1280, 800, "light");
  mountProjects(200);

  expect(get("#workspace-sidebar").offsetWidth).toBe(200);

  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const currentHeader = get('[data-focus-project="p1"] .ws-group-header');
  const branch = currentHeader.querySelector<HTMLElement>(".ws-group-branch")!;
  expect(getComputedStyle(branch).display).not.toBe("none");

  await sidebar.getByText("yaat", { exact: true }).hover();
  expect(getComputedStyle(branch).display).toBe("none");
  await expect.element(sidebar.getByTitle("Actions for yaat")).toBeVisible();
  await expect.element(sidebar.getByTitle("New session in yaat")).toBeVisible();
  await sidebar.getByTitle("Actions for yaat").click();
  await expect
    .element(page.getByRole("button", { name: "Archive project and sessions" }))
    .toBeVisible();
  expect(box('[data-focus-project="p1"] .ws-group-label').width).toBeGreaterThan(20);
});

it("dismisses a chat deletion when the same session becomes a project lead", async () => {
  await themedViewport(1280, 800, "light");
  const chat = workspace("Research", { agents: [agent("writer")] });
  const { sock } = mountSocketApp(chat.id, initFrame([chat]));
  await page.getByText("Research", { exact: true }).first().hover();
  await page.getByTitle("Actions for Research").click();
  await page.getByRole("button", { name: "Delete chat", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Delete Research?" });
  await expect.element(confirmation).toBeVisible();
  const lead = workspace(chat.id, { ...chat, projectLink: { role: "lead", projectId: "p" } });
  socketReceiver(sock).receive(
    initFrame([lead], { projects: [project("p", { leadWorkspaceId: lead.id })] }),
  );
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(sock.frames("delete_workspace", "delete_project")).toEqual([]);
});

it("confirms chat promotion in an anchored popover beside the sidebar before sending promote_chat", async () => {
  await themedViewport(1280, 800, "light");
  const { sock } = mountProjects();
  const sidebar = page.elementLocator(get("#workspace-sidebar"));

  await sidebar.getByText("gj75 gj76 check", { exact: true }).hover();
  const trigger = sidebar.getByTitle("Actions for gj75 gj76 check");
  const promote = page.getByRole("button", { name: "Promote to project…" });
  await expect.element(trigger).toBeVisible();
  await trigger.click();
  await promote.click();

  // Clicking Promote does NOT immediately fire promote_chat; it opens an anchored popover right of the sidebar.
  expect(sock.frames("promote_chat")).toHaveLength(0);
  const dialog = page.getByRole("dialog", { name: "Promote gj75 gj76 check to project" });
  await expect.element(dialog).toBeVisible();
  await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
  expect(document.activeElement?.textContent).toBe("Cancel");
  expect(dialog.getByRole("combobox").elements()).toHaveLength(0);

  const sidebarRect = box("#workspace-sidebar");
  const popoverRect = box(".promote-popover");
  const triggerRect = box(trigger.element());
  expect(popoverRect.left).toBeGreaterThanOrEqual(sidebarRect.right);
  expect(Math.abs(popoverRect.top - triggerRect.top)).toBeLessThan(80);

  // Escape dismisses without promoting and restores focus to the trigger.
  await userEvent.keyboard("{Escape}");
  expect(dialog.elements()).toHaveLength(0);
  expect(sock.frames("promote_chat")).toHaveLength(0);
  await expect.element(trigger).toHaveFocus();

  // Reopen and confirm via the Promote button; sends promote_chat once without selecting the chat row.
  await trigger.click();
  await promote.click();
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Promote", exact: true }).click();
  expect(dialog.elements()).toHaveLength(0);
  expect(sock.frames("promote_chat")).toEqual([{ type: "promote_chat", workspaceId: "ws-chat-1" }]);
  expect(localStorage.getItem("activeWsId")).toBe("ws-lead-1");
});

it.each([true, false])(
  "promotes a multi-agent Chat with a primary picker (has default: %s)",
  async (hasDefault) => {
    await themedViewport(1280, 800, "light");
    const { sock } = mountProjects(undefined, [
      agent("a5", { name: "Laffey", isDefault: false }),
      agent("a6", { name: "Ayanami", isDefault: hasDefault }),
      agent("a7", { name: "Javelin", isDefault: false }),
    ]);
    const sidebar = page.elementLocator(get("#workspace-sidebar"));
    await sidebar.getByText("gj75 gj76 check", { exact: true }).hover();
    await sidebar.getByTitle("Actions for gj75 gj76 check").click();
    await page.getByRole("button", { name: "Promote to project…" }).click();
    const dialog = page.getByRole("dialog", { name: "Promote gj75 gj76 check to project" });
    const picker = dialog.getByRole("combobox", { name: "Primary Lead" });
    await expect.element(picker).toHaveTextContent(hasDefault ? "Ayanami" : "Laffey");
    await expect.element(picker).toHaveFocus();
    await expect.element(dialog.getByText(/This can’t be undone/)).toBeVisible();
    if (hasDefault) {
      await picker.click();
      await page.getByRole("option", { name: "Javelin", exact: true }).click();
    }
    expect(sock.frames("promote_chat")).toHaveLength(0);
    await dialog.getByRole("button", { name: "Promote", exact: true }).click();
    expect(sock.frames("promote_chat")).toEqual([
      {
        type: "promote_chat",
        workspaceId: "ws-chat-1",
        primaryAgentId: hasDefault ? "a7" : "a5",
      },
    ]);
  },
);

it("keeps isolated, unreported, and combined worker role icons visible in narrow 216px sidebar and Agents panel", async () => {
  const ISOLATED_LABEL =
    "Isolated — sees only its own task: none of the board, notes, issues or other sessions";
  const UNREPORTED_LABEL = "Not reporting to lead";
  const COMBINED_LABEL = "Isolated and not reporting to lead — sees only its own task";

  await themedViewport(1280, 800, "dark");
  localStorage.setItem("sidebarWidth", "216");

  const lead = workspace("ws-role-lead", {
    name: "Coordinator",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-lead", { name: "Lead", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "lead" },
  });
  const normal = workspace("ws-role-normal", {
    name: "Normal worker",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-normal", { name: "Worker", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "worker" },
  });
  const isolated = workspace("ws-role-iso", {
    name: "Isolated worker",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-iso", { name: "Iso", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "worker", isolated: true },
  });
  const unreported = workspace("ws-role-unrep", {
    name: "Unreported worker",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-unrep", { name: "Own", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "worker", unreported: true },
  });
  const combined = workspace("ws-role-both", {
    name: "Isolated private",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-both", { name: "Both", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "worker", isolated: true, unreported: true },
  });
  const proj = project("p-roles", { name: "yaat", root: "/repo/yaat" });

  mountSocketApp(
    lead.id,
    initFrame([lead, normal, isolated, unreported, combined], { projects: [proj] }),
  );

  // Confirm sidebar is strictly inside @container sidebar (max-width: 228px).
  expect(get("#workspace-sidebar").offsetWidth).toBe(216);

  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const normalRow = [...document.querySelectorAll<HTMLElement>(".task-item")].find((el) =>
    el.textContent?.includes("Normal worker"),
  )!;
  expect(normalRow.querySelector(".task-role-tag")).toBeNull();

  for (const label of [ISOLATED_LABEL, UNREPORTED_LABEL, COMBINED_LABEL]) {
    const icon = sidebar.getByRole("img", { name: label });
    await expect.element(icon).toBeVisible();
  }
  expect(sidebar.getByText("isolated", { exact: true }).query()).toBeNull();

  // Agents panel overview shows Lead text unchanged, normal blank, and all 3 icons.
  await page.getByRole("button", { name: "Agents and sessions" }).click();
  const panel = page.getByRole("dialog", { name: "Agents" });
  const leadRegion = panel.getByRole("region", { name: "Coordinator" });
  await expect.element(leadRegion.getByText("lead", { exact: true })).toBeVisible();
  expect(
    panel.getByRole("region", { name: "Normal worker" }).element().querySelector(".task-role-tag"),
  ).toBeNull();
  for (const label of [ISOLATED_LABEL, UNREPORTED_LABEL, COMBINED_LABEL]) {
    await expect.element(panel.getByRole("img", { name: label })).toBeVisible();
  }

  // Opening a worker detail shows its role icon inside .ap-header-actions.
  await sidebar.getByText("Isolated private", { exact: true }).click();
  await page.getByRole("button", { name: "Agents and sessions" }).click();
  const detailPanel = page.getByRole("dialog", { name: "Agents" });
  await expect.element(detailPanel.getByRole("img", { name: COMBINED_LABEL })).toBeVisible();
  expect(get(".ap-header-actions .task-role-icon")).not.toBeNull();
});

it("shows archived selections, follows active worker and chat switches, and keeps Archive rows aligned", async () => {
  await themedViewport(1280, 800, "light");
  const now = Date.now();
  const root = "/repo/yaat";
  const archivedRoot = "/repo/old";
  const proj = project("p-arch", {
    name: "yaat-ui-polish",
    leadWorkspaceId: "ws-lead",
    root,
  });
  const archProj = project("p-old", {
    name: "archived-legacy-project",
    leadWorkspaceId: "ws-old-lead",
    root: archivedRoot,
    archivedAt: now - 3 * 86400_000,
  });
  const lead = workspace("ws-lead", {
    name: proj.name,
    cwd: root,
    projectLink: { projectId: proj.id, role: "lead" },
  });
  const oldLead = workspace("ws-old-lead", {
    name: archProj.name,
    cwd: archivedRoot,
    projectLink: { projectId: archProj.id, role: "lead" },
    archivedAt: archProj.archivedAt,
  });
  const worker = (id: string, name: string) =>
    workspace(id, { name, cwd: root, projectLink: { projectId: proj.id, role: "worker" } });
  const w1 = worker("ws-w1", "Worker Alpha");
  const w2 = worker("ws-w2", "Worker Beta");
  const c1 = workspace("ws-c1", { name: "Chat Alpha", cwd: "/tmp/c1" });
  const c2 = workspace("ws-c2", { name: "Chat Beta", cwd: "/tmp/c2" });
  const archSession = {
    ...worker("ws-as1", "Investigate archive row right padding and truncation"),
    archivedAt: now - 30 * 60_000,
    lastMessageAt: now - 30 * 60_000,
  };
  const archChat = workspace("ws-ac1", {
    name: "Old archived chat",
    cwd: "/tmp/old-chat",
    archivedAt: now - 29 * 60_000,
    lastMessageAt: now - 29 * 60_000,
  });
  const snapshot = initFrame([lead, oldLead, w1, w2, c1, c2, archSession, archChat], {
    projects: [proj, archProj],
  });

  // Archive rows open Peek, so each archived selection is entered through a fresh mount.
  mountSocketApp(archChat.id, snapshot);
  const archivedChat = get(".task-item.task-item-archived.active");
  expect(archivedChat.getAttribute("title")).toMatch(/^Archived · .+ · \/tmp\/old-chat$/);
  const chatRow = page.elementLocator(archivedChat);
  const chatIcon = page.elementLocator(get(".task-archived-icon", archivedChat));
  await chatRow.getByText(archChat.name, { exact: true }).hover();
  const restoreChat = chatRow.getByRole("button", { name: "Restore session", exact: true });
  await expect.element(restoreChat).toBeVisible();
  await expect.element(chatIcon).toBeVisible();
  expect(box(chatIcon.element()).right).toBeLessThan(box(restoreChat.element()).left);
  await chatRow.getByTitle(`Actions for ${archChat.name}`).click();
  await expect
    .element(page.getByRole("region", { name: `Actions for ${archChat.name}` }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");

  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  await sidebar.getByText(w1.name, { exact: true }).click();
  for (const { name } of [w2, c1, c2]) {
    const title = sidebar.getByText(name, { exact: true });
    await title.click();
    const row = title.element().closest(".task-item")!;
    await expect
      .poll(
        () => {
          const pill = document.querySelector(".sidebar-active-pill");
          if (!pill || !row.matches(".active")) return Infinity;
          const selected = box(row);
          const indicator = box(pill);
          return Math.max(
            ...(["top", "right", "bottom", "left"] as const).map((edge) =>
              Math.abs(indicator[edge] - selected[edge]),
            ),
          );
        },
        { message: `active indicator covers ${name}` },
      )
      .toBeLessThanOrEqual(1);
  }

  await sidebar.getByRole("button", { name: /Archived/i }).click();
  await page.getByRole("button", { name: /^All/ }).click();
  const projectTab = page.getByTitle(`Archived sessions in ${proj.name}`).getByText(proj.name);
  await expect.element(projectTab).toBeVisible();
  const name = projectTab.element();
  expect(name.scrollWidth - name.clientWidth, "project tab text overflow").toBeLessThanOrEqual(1);

  const entries = [
    page.getByRole("button", { name: archProj.name, exact: true }),
    page.getByRole("button", { name: `Open archived ${archChat.name}`, exact: true }),
    page.getByRole("button", { name: `Open archived ${archSession.name}`, exact: true }),
  ];
  for (const entry of entries) {
    await expect.element(entry).toBeVisible();
    await expect
      .poll(() => entry.element().checkVisibility({ contentVisibilityAuto: true }))
      .toBe(true);
  }
  const rightGaps = entries.map((entry) => {
    const button = entry.element();
    return box(button.closest(".archive-row")!).right - box(button).right;
  });
  expect(
    Math.max(...rightGaps) - Math.min(...rightGaps),
    `idle row right gaps: ${rightGaps.join(", ")}`,
  ).toBeLessThanOrEqual(1);

  const session = entries[2];
  const sessionRow = session.element().closest(".archive-row")!;
  const heightBefore = box(sessionRow).height;
  await session.hover();
  const restore = page.getByRole("button", { name: `Restore ${archSession.name}`, exact: true });
  const remove = page.getByRole("button", {
    name: `Delete archived ${archSession.name}`,
    exact: true,
  });
  for (const control of [restore, remove]) {
    await expect.element(control).toBeVisible();
    await expect
      .poll(() => {
        const button = control.element();
        const { x, y, width, height } = box(button);
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })
      .toBe(true);
  }
  expect(box(session.element()).right).toBeLessThanOrEqual(box(restore.element()).left);
  expect(box(restore.element()).right).toBeLessThanOrEqual(box(remove.element()).left);
  expect(
    Math.abs(box(sessionRow).height - heightBefore),
    "hover row height delta",
  ).toBeLessThanOrEqual(1);

  cleanupSocketApp();
  document.documentElement.dataset.theme = "light";
  mountSocketApp(archSession.id, snapshot);
  const archivedWorker = get(
    `[data-focus-project="${proj.id}"] .task-item.task-item-archived.active`,
  );
  expect(archivedWorker.getAttribute("title")).toMatch(/^Archived · .+ · \/repo\/yaat$/);
  await expect
    .element(page.elementLocator(get(".task-archived-icon", archivedWorker)))
    .toBeVisible();
});
