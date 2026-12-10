import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import pilotJson from "../../../service/tests/corpus/anon-pilot.jsonl?raw";
import type { DebugSnapshot } from "../../src/dev/debugSnapshot";
import type { Workspace } from "../../src/domain/client";
import { initFrame, searchReply } from "../fakeSocket";
import {
  box,
  button,
  centerY,
  cleanupSocketApp,
  contentsRange,
  emulateMotion,
  emulateTouch,
  expectNoHorizontalOverflow,
  expectTouchCorners,
  hover,
  get,
  hits as isHitTarget,
  mountSocketApp,
  socketReceiver,
  tapCenter,
  tapPoint,
} from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { jsonReply } from "../helpers/fileFixtures";
import {
  agent,
  message,
  mobileAttention,
  project,
  quotaReading,
  systemStatusFixture,
  workspace,
} from "../helpers/fixtures";
import { stubHealth } from "../helpers/sidebar";
import "../../src/styles.css";

const team = project("team");
const teamAgent = agent("team-agent");
const search = () => page.getByPlaceholder("Search messages…");
const row = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".task-item")].find(
    (item) => item.querySelector(".task-name-text .clip")?.textContent === name,
  );

function teamSession(id: string, fields: Partial<Workspace> = {}) {
  return workspace(id, {
    agents: [teamAgent],
    lastMessageAt: Date.now(),
    projectLink: { projectId: team.id, role: id === team.leadWorkspaceId ? "lead" : "worker" },
    ...fields,
  });
}

function mountTeam(active: string, sessions: Workspace[], projects = [team]) {
  const { view, sock } = mountSocketApp(active, initFrame(sessions, { projects }));
  return { view, sock, ...socketReceiver(sock) };
}

function expectDrawerFits() {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
  expectNoHorizontalOverflow(0, document.body, get(".main-panel"), get(".sidebar"));
}

const inkBox = (node: Node) => contentsRange(node).getBoundingClientRect();

const rectCoords = ({ left, top, width, height }: DOMRect) => [left, top, width, height];

function expectProjectTitleBaseline(header: HTMLElement) {
  // The bottom of a zero-height inline-block marks the text baseline.
  const baselines = [".ws-group-label", ".ws-group-branch"].map((selector) => {
    const probe = document.createElement("span");
    probe.style.cssText = "display:inline-block;width:0;height:0;overflow:hidden";
    get(selector, header).append(probe);
    const { bottom } = box(probe);
    probe.remove();
    return bottom;
  });
  expect(Math.abs(baselines[0] - baselines[1])).toBeLessThanOrEqual(0.5);
}

async function openDrawerByTouch() {
  // The closing shield must clear before another tap can reach the menu.
  await expect.poll(() => document.querySelector(".sidebar-overlay")).toBeNull();
  await tapCenter(get(".mobile-menu-btn"), true);
  await expect.poll(() => Math.round(box(".sidebar").left)).toBe(0);
}

function expectPills(row: HTMLElement, actions: HTMLElement[], count?: HTMLElement) {
  const frame = box(row);
  // Measure the painted marks, then probe the transparent perimeters separately.
  for (const pill of count ? [count, ...actions] : actions) {
    expect([box(pill).height, centerY(box(pill))]).toEqual([18, centerY(frame)]);
    if (count)
      expect(getComputedStyle(pill).backgroundColor).toBe(getComputedStyle(count).backgroundColor);
  }
  let previous: DOMRect | undefined;
  for (const action of actions) {
    const mark = box(action);
    const dx = mark.width / 2 + 4;
    expect(Math.min(mark.left - frame.left, frame.right - mark.right)).toBeGreaterThanOrEqual(4);
    expect(Math.min(mark.top - frame.top, frame.bottom - mark.bottom)).toBeGreaterThanOrEqual(9);
    expect(isHitTarget(action, mark, -dx, -18)).toBe(true);
    expect(isHitTarget(action, mark, dx, 18)).toBe(true);
    for (const y of [frame.top - 0.25, frame.bottom + 0.25]) {
      expect(isHitTarget(action, mark, 0, y - centerY(mark))).toBe(false);
    }
    if (previous) {
      const hit = document.elementFromPoint((previous.right + mark.left) / 2, centerY(mark));
      expect(actions.some((item) => item.contains(hit))).toBe(false);
    }
    previous = mark;
  }
}

let touch = false;
let reducedMotion = false;
beforeEach(() => {
  stubHealth();
});
afterEach(async () => {
  cleanupSocketApp();
  if (touch) await emulateTouch(false);
  if (reducedMotion) await emulateMotion();
  touch = reducedMotion = false;
});

it.each(["light", "dark"])(
  "keeps a narrow desktop sidebar readable and recoverable (%s)",
  async (theme) => {
    await themedViewport(798, 1026, theme);
    vi.stubGlobal("yaatTheme", { get: () => theme, subscribe: () => () => {}, toggle: () => {} });
    const lead = teamSession("lead");
    const workers = [
      teamSession("Isolated session with a long name", {
        awaitsUser: true,
        projectLink: { projectId: team.id, role: "worker", isolated: true },
      }),
      teamSession("Another long session name", { queued: true }),
    ];
    const { receive, sock } = mountTeam(lead.id, [lead, ...workers]);
    const quota = quotaReading(Date.now());
    quota.rows[0].windows.push({ label: "weekly", usedPct: 95 });
    receive({ type: "quota_snapshot", quota });
    receive({ type: "system_status", ...systemStatusFixture });
    await button("Debug tools").click();
    const sidebar = get(".sidebar");
    const handle = page.getByRole("separator", { name: "Workspace sidebar" });
    const drag = (x: number) =>
      userEvent.dragAndDrop(handle, page.elementLocator(sidebar), {
        targetPosition: { x, y: 80 },
        force: true,
      });
    expect(box(sidebar).width).toBe(260);
    const summary = get(".quota-summary");
    expect(summary.innerText).toMatch(/40%[\s\S]*95%/);
    await drag(150);
    expect(box(sidebar).width).toBe(188);
    const actions = [...sidebar.querySelectorAll<HTMLButtonElement>(".sidebar-header button")];
    expect(actions).toHaveLength(6);
    expect(
      actions.every((action) => box(action).top === box(actions[0]).top && isHitTarget(action)),
    ).toBe(true);
    expect(box(search().element()).right).toBeLessThan(box(sidebar).right);
    for (const worker of workers) {
      const item = row(worker.name)!;
      const name = box(get(".task-name-text .clip", item));
      const cue = box(get(".session-attention, .session-silence", item));
      expect(name.width).toBeGreaterThan(12);
      expect(name.right).toBeLessThanOrEqual(cue.left);
      expect(Math.abs(centerY(name) - centerY(cue))).toBeLessThan(2);
    }
    expect(summary.innerText.trim()).toBe("95%");
    await button(/^Codex/).click();
    await expect.element(page.getByText("40% used")).toBeVisible();
    await expect.element(page.getByText("95% used")).toBeVisible();
    await expect.element(page.getByRole("progressbar", { name: "CPU" })).toBeVisible();
    await expect.element(page.getByRole("progressbar", { name: "Mem" })).toBeVisible();
    expect(get(".system-status-grid select")).toBeNull();
    const metrics = [...sidebar.querySelectorAll<HTMLElement>(".status-pct")];
    expect(metrics.map((el) => el.innerText)).toEqual(["10%", "25%"]);
    for (const metric of metrics) {
      const ink = inkBox(metric);
      expect(ink.right).toBeLessThanOrEqual(box(metric.parentElement!).right + 1);
    }
    expect(box(metrics[0]).right).toBe(box(metrics[1]).right);
    await drag(130);
    expect(box(sidebar).width).toBe(0);
    actions[0].focus();
    expect(sidebar.contains(document.activeElement)).toBe(false);
    const menu = button(/^Open workspace menu/);
    await expect.element(menu.getByText("1")).toBeVisible();
    expect(box(get(".icon", menu.element())).right).toBeLessThanOrEqual(
      box(get(".attention-badge", menu.element())).left,
    );
    menu.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(sidebar.contains(document.activeElement)).toBe(true);
    expect(box(sidebar).width).toBe(188);
    handle.element().focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(box(sidebar).width).toBe(0);
    await userEvent.keyboard("{ArrowRight}");
    expect(box(sidebar).width).toBe(188);
    await handle.dblClick();
    expect(box(sidebar).width).toBe(260);
    await userEvent.keyboard("{Enter}");
    receive(initFrame([]));
    await page.viewport(798, 480);
    const emptyMenu = button("Open workspace menu: no background sessions need attention");
    expect(emptyMenu.element().textContent).toBe("");
    await emptyMenu.click();
    expect(box(sidebar).left).toBe(0);
    await page.elementLocator(get(".sidebar-overlay")).click();
    await page.viewport(798, 1026);
    await menu.click();
    expect(box(sidebar).width).toBe(260);
    await drag(150);
    sock.drop();
    const offline = page.getByText("offline", { exact: true });
    await expect.element(offline).toBeVisible();
    expect(inkBox(offline.element()).right).toBeLessThanOrEqual(box(".sidebar-title").right);
  },
);

it("converges the live failure and unread badges with a fresh sidebar after resume", async () => {
  await page.viewport(1280, 800);
  const lead = teamSession("lead");
  const failed = teamSession("Resumed", { lastResult: "failed", unread: 0 });
  const unread = teamSession("Unread", { unread: 1, lastResult: "done" });
  const live = mountTeam(lead.id, [lead, failed, unread]);
  const badge = (name: string) => row(name)?.querySelector(".session-attention")?.textContent;
  const running = () => row(failed.name)?.querySelector(".task-status.running");

  expect(badge(failed.name)).toBe("Failed");
  expect(get(".ws-group-attention")).toBeNull();
  live.receive({
    type: "agent_busy",
    workspaceId: failed.id,
    agentId: teamAgent.id,
    streamAt: Date.now(),
  });
  expect(running()).toBeTruthy();
  expect(badge(failed.name)).toBeUndefined();
  live.receive({ type: "workspace_attention", workspaceId: failed.id, unread: 0 });
  live.receive({ type: "agent_idle", workspaceId: failed.id, agentId: teamAgent.id });

  const expectOnlyUnread = () => {
    expect(row(failed.name)).toBeTruthy();
    expect(running()).toBeNull();
    expect(badge(failed.name)).toBeUndefined();
    expect(badge(unread.name)).toBe("1");
    expect(get(".ws-group-attention")).toBeNull();
  };
  expectOnlyUnread();
  live.view.unmount();
  document.getElementById("root")?.remove();
  mountTeam(lead.id, [lead, { ...failed, lastResult: undefined }, unread]);
  expectOnlyUnread();
});

it.each([
  { theme: "light", sealed: false, active: true },
  { theme: "dark", sealed: true, active: false },
  { theme: "dark", sealed: true, active: true },
])(
  "aligns project and branch baselines ($theme, sealed=$sealed, active=$active)",
  async ({ theme, sealed, active }) => {
    await themedViewport(1280, 800, theme);
    const lead = teamSession("lead", {
      git: { branch: "HEAD", dirty: 0, ahead: 0, behind: 0 },
    });
    const loose = workspace("Loose session", { cwd: "/other" });
    mountTeam(
      active ? lead.id : loose.id,
      [lead, loose],
      [{ ...team, name: "yaat", ...(sealed && { status: "sealed" }) }],
    );
    const header = get(".ws-group-header.ws-group-project");
    const label = get(".ws-group-label", header);
    const branch = get(".ws-group-branch", header);
    await document.fonts.ready;

    expect(header.classList.contains("active")).toBe(active);
    expect(branch.textContent).toBe("HEAD");
    expect(inkBox(branch).right).toBeLessThanOrEqual(box(branch).right + 0.5);
    if (sealed) {
      const pill = get(".ws-group-sealed", header);
      expect(box(label).right).toBeLessThan(box(pill).left);
      expect(box(pill).right).toBeLessThan(box(branch).left);
      expect(Math.abs(centerY(box(pill)) - centerY(box(header)))).toBeLessThanOrEqual(1);
    }

    expectProjectTitleBaseline(header);
  },
);

it.each(["light", "dark"])("fits project cues and actions in 190px (%s)", async (theme) => {
  await themedViewport(1280, 800, theme);
  const name = "batch-img-process";
  const retryLabel = "Retrying in 3s (1/3)";
  const lead = teamSession("lead", {
    agents: [{ ...teamAgent, busy: true, retryLabel }],
    git: { branch: "fix/sidebar-attention-clarity", dirty: 1, ahead: 0, behind: 0 },
  });
  const workers = [teamSession("first"), teamSession("second")];
  const folder = workspace("Loose session", { cwd: "/src/image-processing-tools", unread: 3 });
  const { receive } = mountTeam(lead.id, [lead, ...workers, folder], [{ ...team, name }]);
  get(".sidebar").style.width = "190px";
  const header = get(".ws-group-header.active");
  const controls = get(".ws-group-actions", header);
  const archive = get<HTMLButtonElement>(".ws-group-archive", header);
  await expect
    .element(page.elementLocator(archive))
    .toHaveAccessibleName(`Archive ${name} with its sessions`);
  await button(`Fold ${name}`).click();
  expect(get(".ws-group-count", header).textContent).toBe("2");
  expect(get(".session-silence", header).textContent).toBe("Retrying (attempt 1)");
  expect(box(controls).right).toBeLessThanOrEqual(box(header).right);
  await hover(get(".sidebar-header"));
  const folderHeader = get(".ws-group-header:not(.ws-group-project)");
  const folderCue = () => get(".ws-group-attention", folderHeader);
  for (const state of ["rest", "hover", "focus", "touch"]) {
    if (state === "touch") {
      (document.activeElement as HTMLElement).blur();
      touch = true;
      await emulateTouch(true);
      expectTouchCorners(archive, 24, 24);
    }
    if (state === "hover") await hover(folderHeader);
    if (state === "focus") {
      await hover(get(".sidebar-header"));
      get(".ws-group-add", folderHeader).focus();
    }
    expect(folderCue().textContent).toBe("1 unread");
    expect(isHitTarget(folderCue(), inkBox(folderCue()))).toBe(true);
    expect(box(get(".ws-group-label", folderHeader)).width).toBeGreaterThan(40);
    if (state === "hover") await hover(header);
    if (state === "focus") {
      get(".ws-group-toggle", header).focus();
      await userEvent.tab();
      expect(controls.contains(document.activeElement)).toBe(true);
    }
    const update = (ws: Workspace) => receive({ type: "workspace_updated", workspace: ws });
    update({ ...workers[1], unread: 1 });
    for (const [label, summary, fields] of [
      ["Failed", "1 failed, 1 unread", { lastResult: "failed" }],
      ["Your turn", "1 need you, 1 unread", { awaitsUser: true }],
      ["2 need you", "2 need you", { awaitsUser: true }],
    ] as const) {
      update({ ...workers[0], ...fields });
      if (label === "2 need you") update({ ...workers[1], awaitsUser: true });
      const badge = page.getByRole("status", { name: `${name}: ${summary}` }).element();
      expect([badge.textContent, badge.getAttribute("title")]).toEqual([label, summary]);
      const ink = inkBox(badge);
      expect(ink.width).toBeGreaterThan(5);
      expect(ink.left).toBeGreaterThanOrEqual(box(badge).left - 1);
      expect(ink.right).toBeLessThanOrEqual(box(badge).right + 1);
      expect(isHitTarget(badge, ink)).toBe(true);
      expect(box(get(".ws-group-label", header)).width).toBeGreaterThan(40);
    }
    if (state !== "rest") {
      expect(getComputedStyle(archive).opacity).toBe("1");
      expect(isHitTarget(archive)).toBe(true);
      const label = get(".ws-group-label", header);
      expect(label.clientWidth).toBeLessThan(label.scrollWidth);
      const branch = get(".ws-group-branch", header);
      expect(branch.clientWidth).toBeGreaterThan(0);
      expect(branch.clientWidth).toBeLessThan(branch.scrollWidth);
      expect(Math.abs(box(label).width - 3 * box(branch).width)).toBeLessThanOrEqual(1);
      expect(box(get(".ws-group-status", header)).top).toBeGreaterThanOrEqual(box(branch).bottom);
      expect(box(controls).right).toBeLessThanOrEqual(box(header).right);
    }
  }
  const toggle = button("Unfold image-processing-tools").element();
  get(".task-delete", header).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(toggle);
  await userEvent.keyboard("{Enter}");
  expect(folderCue()).toBeNull();
  expect(get(".session-attention", row(folder.name)).textContent).toBe("3");
  await userEvent.keyboard(" ");
  expect(folderCue().textContent).toBe("1 unread");
});

it("shows the expanded lead's full cue beside visible workers", async () => {
  await page.viewport(1280, 800);
  const lead = teamSession("lead");
  const worker = teamSession("worker", { awaitsUser: true });
  const { receive } = mountTeam(worker.id, [lead, worker]);
  const header = get(".ws-group-project");
  get(".sidebar").style.width = "190px";
  for (const selected of [false, true]) {
    if (selected) await page.elementLocator(get(".ws-group-label", header)).click();
    expect(header.classList.contains("active")).toBe(selected);
    for (const [label, fields] of [
      ["1", { unread: 1 }],
      ["Failed", { lastResult: "failed" }],
      ["Your turn", { awaitsUser: true }],
    ] as const) {
      receive({ type: "workspace_updated", workspace: { ...lead, ...fields } });
      const cue = get(".session-attention", header);
      expect(get(".session-attention", row(worker.name))?.textContent).toBe(
        selected ? "Your turn" : undefined,
      );
      if (selected) {
        expect(cue).toBeNull();
        continue;
      }
      if (label === "1")
        expect(box(cue).top).toBeLessThan(box(get(".ws-group-label", header)).bottom);
      const clip = get(".clip", cue);
      expect(clip.textContent).toBe(label);
      const ink = inkBox(clip);
      expect(ink.left).toBeGreaterThanOrEqual(box(cue).left - 1);
      expect(ink.right).toBeLessThanOrEqual(box(cue).right + 1);
      expect(get(".ws-group-attention", header)).toBeNull();
    }
  }
});

it("keeps the drawer badge through native mobile reading, peeking and resolving", async () => {
  await page.viewport(390, 844);
  touch = true;
  await emulateTouch(true);
  expect(matchMedia("(hover: none)").matches).toBe(true);
  const consoleError = vi.spyOn(console, "error");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  localStorage.setItem("wsGroupOverrides", JSON.stringify({ "project:p1": false }));
  const { active, waiting, unread, workspaces, projects } = mobileAttention(Date.now());
  const { sock, receive, historyPage } = mountTeam(active.id, workspaces, projects);
  historyPage(active.id, [], { hasMore: false });

  const menu = get<HTMLButtonElement>(".panel-header .mobile-menu-btn");
  const expectBadge = async (count: number) => {
    const name = count
      ? `Open workspace menu: ${count} background session${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} attention, 1 your turn${count === 2 ? ", 1 unread" : ""}`
      : "Open workspace menu: no background sessions need attention";
    await expect.element(page.elementLocator(menu)).toHaveAccessibleName(name);
    const badge = menu.querySelector(".attention-badge");
    if (count) {
      expect(badge?.textContent).toBe(String(count));
      expect(badge?.classList.contains("attention-badge-your-turn")).toBe(true);
    } else expect(badge).toBeNull();
    expectDrawerFits();
  };
  const tapRow = async (name: string) => {
    await expect.poll(() => row(name)).toBeTruthy();
    await tapCenter(row(name)!, true);
  };

  // An authoritative read on another device clears a background badge, too.
  await expectBadge(2);
  receive({ type: "workspace_seen", workspaceId: unread.id });
  await expectBadge(1);
  receive({ type: "workspace_updated", workspace: { ...waiting, awaitsUser: false } });
  await expectBadge(0);
  receive({ type: "workspace_updated", workspace: waiting });
  receive({ type: "workspace_attention", workspaceId: unread.id, unread: unread.unread });
  // Eight unread messages still count as just one session.
  await expectBadge(2);
  await openDrawerByTouch();
  await expectBadge(2);
  const unfold = button("Unfold Project");
  await expect.element(unfold).toHaveAttribute("aria-expanded", "false");
  expect(row(unread.name)).toBeUndefined();
  await expect
    .element(page.getByRole("status", { name: "Project: 1 need you, 1 unread" }))
    .toBeVisible();
  await tapCenter(unfold.element(), true);
  await tapRow(unread.name);
  historyPage(unread.id, [], { hasMore: false });
  const seen = { type: "mark_seen", workspaceId: unread.id };
  await expect.poll(() => sock.frames()).toContainEqual(seen);
  receive({ type: "workspace_seen", workspaceId: unread.id });
  await expectBadge(1);

  // Selecting B excludes it from the count but cannot resolve it.
  await openDrawerByTouch();
  await tapRow(waiting.name);
  await expectBadge(0);
  await openDrawerByTouch();
  const selected = row(waiting.name)!;
  expect(selected.classList.contains("active")).toBe(true);
  const yourTurn = get(".session-attention", selected);
  expect(yourTurn).toBeNull();
  expect(isHitTarget(get(".task-delete", selected))).toBe(true);
  await tapRow(active.name);
  await expectBadge(1);
  receive({ type: "workspace_updated", workspace: { ...waiting, lastResult: "failed" } });
  expect(menu.querySelector(".attention-badge-failed")).toBeTruthy();
  receive({ type: "workspace_updated", workspace: { ...waiting, awaitsUser: false } });
  await expectBadge(0);
  expect(consoleError).not.toHaveBeenCalled();
});

it.each(["light", "dark"])(
  "separates mobile drawer row taps from compact action pills (%s)",
  async (theme) => {
    await themedViewport(402, 674, theme);
    touch = true;
    await emulateTouch(true);
    expect(matchMedia("(hover: none) and (pointer: coarse)").matches).toBe(true);
    const lead = teamSession("lead", {
      git: { branch: "HEAD", dirty: 0, ahead: 0, behind: 0 },
    });
    const baseCreated = Date.now();
    const workers = ["Perseus", "Shorekeeper", "Third", "Fourth"].map((id, i) =>
      teamSession(id, {
        createdAt: baseCreated - i * 1000,
        ...(i === 2 && { lastResult: "done" }),
      }),
    );
    const [first, second, third, fourth] = workers;
    const archived = teamSession("Archived worker", { archivedAt: Date.now() });
    localStorage.setItem("wsGroupOverrides", JSON.stringify({ "project:team": false }));
    const { sock, historyPage } = mountTeam(lead.id, [lead, ...workers, archived]);
    historyPage(lead.id, []);
    await openDrawerByTouch();
    await document.fonts.ready;
    const header = get(".ws-group-header.active.current");
    expect(box(header).height).toBeGreaterThanOrEqual(38);
    expectProjectTitleBaseline(header);
    const count = get(".ws-group-count", header);
    const actions = [".ws-group-add", ".ws-group-archive", ".task-delete"].map((sel) =>
      get(sel, header),
    );
    expect(count.textContent).toBe("4");
    expectPills(header, actions, count);

    const unfold = button("Unfold Project").element();
    expect(box(unfold).right).toBeLessThan(box(get(".ws-group-label", header)).left);
    await tapCenter(unfold, true);
    const top = row(first.name)!;
    const bottom = row(second.name)!;
    const items = [...document.querySelectorAll<HTMLElement>(".ws-group-items > .task-item")];
    expect(items.map((el) => el.querySelector(".task-name-text .clip")?.textContent)).toEqual([
      first.name,
      second.name,
      third.name,
      fourth.name,
    ]);
    for (const item of items) expect(box(item).height).toBeGreaterThanOrEqual(38);
    expect(box(top).top).toBeGreaterThanOrEqual(box(header).bottom);
    expect(box(bottom).top - box(top).bottom).toBeGreaterThanOrEqual(2);
    expect(box(".ws-archive-toggle").height).toBeGreaterThanOrEqual(36);
    expect(box(".ws-archive-toggle").top).toBeGreaterThanOrEqual(box(bottom).bottom);
    await tapCenter(get(".ws-archive-toggle"), true);
    const archivedRow = row(archived.name)!;
    const archivedCenter = (selector: string) => centerY(box(get(selector, archivedRow)));
    expect(
      Math.abs(archivedCenter(".task-status") - archivedCenter(".task-name")),
    ).toBeLessThanOrEqual(2);
    await tapCenter(get(".ws-archive-toggle"), true);
    actions.at(-1)!.focus();
    await userEvent.tab();
    const inactiveArchive = get(".task-archive", top);
    expect(document.activeElement).toBe(inactiveArchive);
    expectPills(top, [inactiveArchive, get(".task-delete", top)]);
    inactiveArchive.blur();

    const tapRowEdge = async (item: HTMLElement, edge: "bottom" | "top", right = false) => {
      const rect = box(item);
      const point = {
        x: right ? rect.right - 19 : rect.left + 35,
        y: rect[edge] + (edge === "top" ? 4 : -4),
      };
      const hit = document.elementFromPoint(point.x, point.y);
      expect(item.contains(hit)).toBe(true);
      expect(hit?.closest("button")).toBeNull();
      await tapPoint(point);
    };
    const expectActiveSession = ({ name, project }: Workspace) =>
      expect
        .element(page.elementLocator(get(".panel-title")))
        .toHaveTextContent(`${name} — ${project}`);
    await tapRowEdge(top, "bottom", true);
    await expectActiveSession(first);
    historyPage(first.id, []);
    await openDrawerByTouch();
    expect(top.classList.contains("active")).toBe(true);
    expectPills(top, [get(".task-archive", top), get(".task-delete", top)]);
    await tapRowEdge(bottom, "top");
    await expectActiveSession(second);
    expect(sock.frames("archive_workspace", "delete_workspace")).toEqual([]);
    expect(document.querySelector(".dialog")).toBeNull();
    expectDrawerFits();
  },
);

it("opens a collapsed group's session from search and uploads a snapshot only on explicit capture", async () => {
  await page.viewport(1280, 800);
  const savedPath = "fixture-snapshot.json";
  const fetch = vi.fn((url: string, _options?: RequestInit) =>
    jsonReply(url === "debug/snapshot" ? { path: savedPath } : { issues: [] }),
  );
  vi.stubGlobal("fetch", fetch);
  const uploads = () => fetch.mock.calls.filter(([url]) => url === "debug/snapshot");
  const lead = teamSession("lead");
  const worker = teamSession("Parser worker");
  const { sock, receive, historyPage } = mountTeam(lead.id, [lead, worker]);
  historyPage(lead.id, [], { hasMore: false });

  await button("Fold Project").click();
  expect(row(worker.name)).toBeUndefined();

  const query = "parser";
  const target = message("parser-hit", {
    content: "The parser regression is fixed.",
    agentId: teamAgent.id,
  });
  await search().click();
  await cdp().send("Input.imeSetComposition", { text: "par", selectionStart: 3, selectionEnd: 3 });
  await expect.element(search()).toHaveValue("par");
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(sock.frames("search")).toEqual([]);
  await cdp().send("Input.insertText", { text: query });
  await expect.poll(() => sock.frames("search")).toEqual([{ type: "search", query }]);
  receive(searchReply(query, worker, target));
  await page.elementLocator(get(".search-results")).getByText(target.content).click();
  await expect
    .poll(() => sock.frames())
    .toContainEqual(expect.objectContaining({ type: "load_messages", workspaceId: worker.id }));
  historyPage(worker.id, [target], { hasMore: false });
  await expect.element(search()).toHaveValue(query);
  await expect.element(page.elementLocator(get(".search-results"))).toBeVisible();
  await expect
    .poll(() => document.querySelector(".message-highlight")?.textContent)
    .toContain(target.content);
  await button("Clear search").click();
  await expect.element(search()).toHaveValue("");
  expect(document.querySelector(".search-results")).toBeNull();
  await expect.element(page.elementLocator(row(worker.name)!)).toBeVisible();

  const composer = get(".chat-input");
  await page.elementLocator(composer).click();
  const before = rectCoords(box(".main-panel"));
  const debug = button("Debug tools");
  await expect.element(debug).toHaveAttribute("aria-expanded", "false");
  expect(uploads()).toHaveLength(0);
  await debug.click();
  await expect.element(debug).toHaveAttribute("aria-expanded", "true");
  const capture = button("Capture debug snapshot");
  await expect.element(capture).toBeVisible();
  expect(document.activeElement).toBe(composer);
  expect(rectCoords(box(".main-panel"))).toEqual(before);
  expect(uploads()).toHaveLength(0);

  await capture.click();
  await expect.element(page.getByText("Snapshot saved", { exact: true })).toBeVisible();
  expect(uploads()).toHaveLength(1);
  const [, request] = uploads()[0];
  expect(request?.method).toBe("POST");
  if (typeof request?.body !== "string") throw new Error("Expected JSON snapshot body");
  const snapshot = JSON.parse(request.body) as DebugSnapshot;
  expect(snapshot.window.innerWidth).toBe(1280);
  expect(snapshot.elements.find(({ selector }) => selector === ".sidebar")?.rect.width).toBe(
    box(".sidebar").width,
  );
  await expect.element(page.getByText(`Snapshot saved: ${savedPath}`)).toBeVisible();
  expectDrawerFits();
});

type PilotMetadata = Pick<Workspace, "archivedAt" | "createdAt"> & {
  projectLink: NonNullable<Workspace["projectLink"]>;
};

function archivePilotSessions() {
  // Keep the pilot's active/archive split and lead/worker topology. Repeat just
  // the archive slice to make the same list cross the native scroll boundary.
  const { workspaces } = JSON.parse(pilotJson) as { workspaces: { metadata: PilotMetadata }[] };
  return workspaces.flatMap(({ metadata }, i) =>
    Array.from({ length: metadata.archivedAt == null ? 1 : 12 }, (_, copy) =>
      teamSession(metadata.projectLink.role === "lead" ? "lead" : `Pilot ${i}-${copy}`, {
        createdAt: metadata.createdAt,
        archivedAt: metadata.archivedAt,
        projectLink: { ...metadata.projectLink, projectId: team.id },
      }),
    ),
  );
}

it("keeps the archive label and scroll width anchored when a native drawer list overflows", async () => {
  await page.viewport(1280, 650);
  reducedMotion = true;
  await emulateMotion("reduce");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  const sessions = archivePilotSessions();
  const { receive } = mountTeam("lead", sessions);
  receive({
    type: "agent_busy",
    workspaceId: "lead",
    agentId: teamAgent.id,
    streamAt: Date.now(),
  });
  expect(get(".ws-group-header.active .task-status.running").getAnimations()).toHaveLength(0);
  const list = get(".task-list");
  if (list.offsetWidth > list.clientWidth) expect(list.offsetWidth - list.clientWidth).toBe(8);
  const toggle = button(/^Archived\b/);
  const archive = toggle.element();
  const label = toggle.getByText("Archived", { exact: true });
  const mark = get(".events-toggle", archive);
  const renderedLabel = () => inkBox(label.element());
  const labelBefore = rectCoords(renderedLabel());
  const caretBefore = getComputedStyle(mark).transform;
  const widthBefore = list.clientWidth;
  expect(list.scrollHeight).toBe(list.clientHeight);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");

  await label.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  const archivedRows = [...list.querySelectorAll<HTMLElement>(".task-item-archived")];
  expect(archivedRows).toHaveLength(sessions.filter((ws) => ws.archivedAt != null).length);
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  expect(list.clientWidth).toBe(widthBefore);
  expect(rectCoords(renderedLabel())).toEqual(labelBefore);
  expect(isHitTarget(archive, renderedLabel())).toBe(true);
  expect(getComputedStyle(mark).transform).not.toBe(caretBefore);
  expect(mark.getAnimations()).toHaveLength(0);
  expectDrawerFits();

  // Send a platform wheel event, not a scripted scrollTop assignment.
  const frame = window.frameElement!.getBoundingClientRect();
  const actionBtn = get(".sidebar-header button");
  const btnBox = box(actionBtn);
  const btnPoint = {
    x: frame.x + ((btnBox.left + btnBox.width / 2) * frame.width) / innerWidth,
    y: frame.y + ((btnBox.top + btnBox.height / 2) * frame.height) / innerHeight,
    button: "left" as const,
    clickCount: 1,
  };
  await cdp().send("Input.dispatchMouseEvent", { type: "mousePressed", ...btnPoint });
  expect(box(actionBtn).width).toBe(btnBox.width);
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    ...btnPoint,
    x: 0,
    y: 0,
  });
  const listBox = box(list);
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: frame.x + ((listBox.left + listBox.width / 2) * frame.width) / innerWidth,
    y: frame.y + ((listBox.top + listBox.height / 2) * frame.height) / innerHeight,
    deltaX: 0,
    deltaY: list.scrollHeight,
  });
  const last = archivedRows.at(-1)!;
  await expect.poll(() => isHitTarget(last)).toBe(true);
  expect(list.scrollTop).toBeGreaterThan(0);
  expect(document.scrollingElement?.scrollTop).toBe(0);

  await label.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  expect(list.scrollHeight).toBe(list.clientHeight);
  expect(list.clientWidth).toBe(widthBefore);
  expect(rectCoords(renderedLabel())).toEqual(labelBefore);
});

it("does not reserve hidden action space when a narrow desktop row's Quiet badge receives focus", async () => {
  await page.viewport(720, 640);
  expect(matchMedia("(hover: hover)").matches).toBe(true);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const lead = teamSession("lead");
  const worker = teamSession("Quiet worker", {
    agents: [{ ...teamAgent, busy: true, lastStreamAt: now - 120_000 }],
  });
  mountTeam(lead.id, [lead, worker]);
  await tapCenter(get(".mobile-menu-btn"), true);
  await expect.poll(() => box(".sidebar").left).toBe(0);
  await hover(get(".sidebar-header"));
  const quietRow = row(worker.name)!;
  const quiet = get(".session-silence-quiet", quietRow);
  const actions = get(".task-hover", quietRow);
  const right = box(quiet).right;
  quiet.focus();
  expect(document.activeElement).toBe(quiet);
  expect(getComputedStyle(actions).position).toBe("absolute");
  expect(getComputedStyle(actions).opacity).toBe("0");
  expect(box(quiet).right).toBe(right);
});

it("keeps Quiet and the archive action reachable on a selected row by hover and keyboard", async () => {
  await page.viewport(1280, 800);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const namedTeam = { ...team, name: "very-long-project-name-for-narrow-sidebar-regression" };
  const lead = teamSession("lead", {
    agents: [{ ...teamAgent, busy: true, lastStreamAt: now - 120_000 }],
  });
  const worker = teamSession("Very long worker name beside its actions");
  const { sock } = mountTeam(lead.id, [lead, worker], [namedTeam]);
  const sidebar = get(".sidebar");
  const width = sidebar.style.width;
  sidebar.style.width = "190px";
  const header = get(".ws-group-project");
  const quiet = get(".session-silence-quiet", header);
  const controls = get(".ws-group-actions", header);
  const headerHeight = box(header).height;
  await hover(header);
  await expect.poll(() => getComputedStyle(controls).opacity).toBe("1");
  const quietText = inkBox(quiet);
  expect(quietText.right).toBeLessThanOrEqual(box(controls).left + 1);
  expect(isHitTarget(quiet, quietText)).toBe(true);
  expect(box(header).height).toBe(headerHeight);

  await hover(get(".sidebar-header"));
  get(".ws-group-toggle", header).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(quiet);
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toHaveTextContent("No new events for 120s");
  expect(box(tooltip.element()).right).toBeLessThanOrEqual(box(".sidebar").right);
  await userEvent.keyboard("{Escape}");
  await expect.element(tooltip).not.toBeInTheDocument();

  sidebar.style.width = width;
  await page.elementLocator(row(worker.name)!).click();
  const selected = row(worker.name)!;
  expect(selected.classList.contains("active")).toBe(true);
  const archive = page.elementLocator(selected).getByRole("button", { name: "Archive session" });
  await expect.poll(() => isHitTarget(archive.element())).toBe(true);
  await archive.click();
  expect(sock.frames()).toContainEqual({ type: "archive_workspace", workspaceId: worker.id });
  await nextPaint();
  expectDrawerFits();
});

it("keeps the aside status dot visually distinct from idle on both inactive and selected rows under reduced motion", async () => {
  await themedViewport(1280, 800, "dark");
  await emulateMotion("reduce");
  const busyParent = workspace("aside-busy-ws", {
    name: "Aside active",
    cwd: "/repo/a",
    agents: [agent("a1")],
  });
  const idlePeer = workspace("idle-ws", {
    name: "Idle peer",
    cwd: "/repo/a",
    agents: [agent("a2")],
  });
  const busyAside = workspace("ws-aside-1", {
    cwd: "/repo/a",
    agents: [agent("adv1", { busy: true })],
    aside: {
      parentWorkspaceId: busyParent.id,
      anchorMessageId: "m1",
      anchor: { messageId: "m1", author: "a1", content: "Anchor" },
      advisors: {},
      turnCount: 1,
      latestPreview: "",
      advisoryReadOnly: false,
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });
  mountSocketApp(idlePeer.id, initFrame([busyParent, idlePeer], { asides: [busyAside] }));
  await nextPaint();

  // Inactive aside-busy row vs active idle row, then flip selection to check active aside-busy vs inactive idle.
  const asideDotInactive = get(".task-status.aside", row("Aside active"));
  const idleDotActive = get(".task-status.idle", row("Idle peer"));
  expect(getComputedStyle(asideDotInactive).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(getComputedStyle(idleDotActive).backgroundColor).toBe("rgba(0, 0, 0, 0)");

  await page.elementLocator(row("Aside active")!).click();
  await nextPaint();
  const asideDotActive = get(".task-status.aside", row("Aside active"));
  expect(row("Aside active")!.classList.contains("active")).toBe(true);
  expect(getComputedStyle(asideDotActive).backgroundColor).not.toBe(
    getComputedStyle(idleDotActive).backgroundColor,
  );
});
