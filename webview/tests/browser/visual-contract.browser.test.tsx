import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent, type Locator } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { FileOpenContext } from "../../src/ui/fileRef";
import { MdBlock } from "../../src/chat/markdown";
import { BannerItem, EventItem, MessageItem, StepGroup } from "../../src/chat/messages";
import { TranscriptChoiceScope } from "../../src/chat/transcriptChoices";
import { AgentsPanel } from "../../src/panels/AgentsPanel";
import { SidePanel } from "../../src/panels/SidePanel";
import { FilesPanelFallback } from "../../src/shell/WorkspaceView";
import { Sidebar } from "../../src/sidebar/Sidebar";
import { agentNameColor } from "../../src/workspace/agents";
import { initFrame } from "../fakeSocket";
import {
  bounds,
  box,
  centerY,
  cleanupSocketApp,
  contentsRange,
  emulateMotion,
  emulateTouch,
  expectInViewport,
  expectNoHorizontalOverflow,
  expectTouchCorners,
  get,
  hits,
  hover,
  styleOf,
  mountSocketApp,
  socketReceiver,
  tapCenter,
  tapPoint,
  themes,
  useTheme as applyTheme,
} from "../helpers/appBrowserKit";
import { agentsActions } from "../helpers/agentsPanel";
import { nextPaint } from "../helpers/browser";
import { renderTranscript } from "../helpers/transcriptBrowserKit";
import { paintedContrast } from "../helpers/contrast";
import {
  agent,
  geminiPoolQuota,
  message,
  project,
  quotaReading,
  systemStatusFixture,
  workspace,
} from "../helpers/fixtures";
import { sidebarProps, stubHealth } from "../helpers/sidebar";
import "../../src/fonts/sarasa-mono-sc/regular/result.css";
import "../../src/fonts/sarasa-mono-sc/bold/result.css";
import "../../src/styles.css";

const alpha = agent("Alpha", { name: "Alpha", state: "working" });
const beta = agent("Beta", { name: "Beta", isDefault: false, state: "idle", retryPending: true });
const reply = message("reply", { agentId: alpha.id, content: "Review the release notes." });
const session = workspace("visual", { name: "Visual contract", agents: [alpha, beta] });
const trigger = () => page.getByRole("button", { name: "Stop running agents (2)" });
const stopMenu = () => page.getByRole("group", { name: "Stop running turns" });
const no = () => {};

function bootComposer(room = session, row = reply) {
  stubHealth();
  const { sock } = mountSocketApp(room.id, initFrame([room]));
  socketReceiver(sock).historyPage(room.id, [row]);
  return sock;
}

const queuedDraft = (id: string) =>
  message(id, {
    kind: "user",
    agentId: null,
    content: "Restore this draft",
    status: "queued",
    queuedFor: alpha.id,
  });

afterEach(async () => {
  cleanupSocketApp();
  await emulateTouch(false);
  await emulateMotion();
});

function backgrounds(element: Element) {
  const colors: string[] = [];
  for (let layer: Element | null = element; layer; layer = layer.parentElement) {
    colors.unshift(getComputedStyle(layer).backgroundColor);
  }
  return colors;
}

function expectLegible(element: Element, minimum = 4.5, overlay?: string) {
  expect(
    paintedContrast(getComputedStyle(element).color, backgrounds(element).concat(overlay ?? []), {
      opaque: true,
      validateColors: !!overlay,
    }),
    element.textContent ?? "",
  ).toBeGreaterThanOrEqual(minimum);
}

async function tabFrom(control: Locator) {
  (control.element() as HTMLElement).focus();
  await userEvent.tab();
}

function expectVisibleFocus(element: Element) {
  expect(document.activeElement).toBe(element);
  expect(element.matches(":focus-visible")).toBe(true);
  const style = getComputedStyle(element);
  expect(style.outlineStyle).not.toBe("none");
  expect(parseFloat(style.outlineWidth)).toBeGreaterThan(0);
  expect(
    paintedContrast(style.outlineColor, backgrounds(element), { opaque: true }),
  ).toBeGreaterThanOrEqual(3);
}

// These are hittable CSS rectangles, not the size of the painted glyphs.
function expectHittable(element: Element, minimum = 1) {
  const rect = box(element);
  expectInViewport(element);
  expect(Math.min(rect.width, rect.height)).toBeGreaterThanOrEqual(minimum);
  for (const sign of [-1, 1]) expect(hits(element, rect, (sign * rect.width) / 4)).toBe(true);
}

function composerGeometry() {
  return {
    document: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
    transcript: bounds(".messages"),
    input: bounds(".chat-input"),
    stop: bounds(trigger().element()),
  };
}

function expectComposerActionsFit() {
  expectNoHorizontalOverflow(0, document.documentElement, get(".input-row"));
  expectHittable(trigger().element(), 40);
  expectHittable(page.getByRole("button", { name: "Queue", exact: true }).element(), 40);
}

async function expectMenuReachable() {
  await expect.element(stopMenu()).toBeVisible();
  expect(box(stopMenu().element()).bottom).toBeLessThanOrEqual(box(trigger().element()).top);
  for (const action of stopMenu().getByRole("button").elements()) expectHittable(action, 24);
}

async function expectComposerSettled(before: ReturnType<typeof composerGeometry>) {
  // Touch tap holds :active press scale briefly (~150 ms in Blink) and transitions
  // scale back over --motion-press (90 ms); surrounding layout must never shift,
  // and the Stop button must return to its exact resting box once released.
  const immediate = composerGeometry();
  expect({
    document: immediate.document,
    transcript: immediate.transcript,
    input: immediate.input,
  }).toEqual({
    document: before.document,
    transcript: before.transcript,
    input: before.input,
  });
  await expect.poll(() => composerGeometry()).toEqual(before);
}

async function narrowStop() {
  expect(matchMedia("(hover: none)").matches).toBe(true);
  const sock = bootComposer();
  const input = page.elementLocator(get(".chat-input"));
  await input.fill("One line");
  expectComposerActionsFit();
  const singleLine = composerGeometry();
  await input.fill("First line\nSecond line\nThird line");
  const before = composerGeometry();
  expect(before.input.height).toBeGreaterThan(singleLine.input.height);
  expect(before.stop.y + before.stop.height).toBe(singleLine.stop.y + singleLine.stop.height);
  expectComposerActionsFit();

  socketReceiver(sock).receive({ type: "error", message: "A long error message ".repeat(16) });
  const { left, right, bottom } = box(".error-toast");
  expect(left).toBeGreaterThanOrEqual(16);
  expect(left).toBeCloseTo(innerWidth - right);
  expect(bottom).toBeLessThan(box(".input-area").top);
  expectComposerActionsFit();
  get(".error-toast").click();

  await tapCenter(trigger().element(), true);
  await expectMenuReachable();
  await expectComposerSettled(before);
  await tapCenter(input.element(), true);
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(sock.frames("interrupt")).toEqual([]);

  await expect.element(input).toHaveFocus();
  await userEvent.tab();
  await expect.element(trigger()).toHaveFocus();
  await userEvent.keyboard("{Enter}{ArrowDown}");
  await expect.element(stopMenu().getByRole("button", { name: "Stop Alpha" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger()).toHaveFocus();
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(sock.frames("interrupt")).toEqual([]);

  await tapCenter(trigger().element(), true);
  await expectMenuReachable();
  await tapCenter(stopMenu().getByRole("button", { name: "Stop Beta" }).element(), true);
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(sock.frames("interrupt")).toEqual([
    { type: "interrupt", workspaceId: session.id, agentId: beta.id },
  ]);
  await expectComposerSettled(before);
  expectComposerActionsFit();
}

async function compactCardStop() {
  const stop = vi.fn();
  render(
    <div style={{ width: "min(350px, 100%)", height: 200, overflowY: "auto" }}>
      <div style={{ height: 400 }} />
      <AgentsPanel
        sessions={[session]}
        project={undefined}
        activeWsId={null}
        connected
        models={[]}
        overview
        actions={agentsActions({ onStop: stop }, () => no)}
      />
    </div>,
  );
  const card = page.getByRole("region", { name: session.name });
  const button = card.getByRole("button", { name: "Stop", exact: true });
  button.element().scrollIntoView({ block: "center" });
  const action = box(button.element());
  const section = box(card.element());
  expect(action.top).toBeGreaterThan(section.top);
  expect(action.bottom).toBeLessThan(section.bottom);
  expectHittable(button.element(), 40);
  await tapCenter(button.element(), true);
  expect(stop.mock.calls).toEqual([[session.id]]);
}

async function desktopStop() {
  const sock = bootComposer();
  const before = composerGeometry();
  await trigger().hover();
  await expectMenuReachable();
  const action = stopMenu().getByRole("button", { name: "Stop Beta" });
  await action.hover();
  await expect.element(action).toBeVisible();
  await page.elementLocator(get(".chat-input")).hover();
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(composerGeometry()).toEqual(before);

  await trigger().click();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(stopMenu().getByRole("button", { name: "Stop all (2)" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(sock.frames("interrupt")).toEqual(
    [alpha, beta].map(({ id }) => ({
      type: "interrupt",
      workspaceId: session.id,
      agentId: id,
    })),
  );
}

// DOM ranges describe text layout, not where the glyphs are painted.
async function inkRows(element: Element, insetRows = 0) {
  const base64 = await page.elementLocator(element).screenshot({ save: false, scale: "css" });
  const image = new Image();
  image.src = `data:image/png;base64,${base64}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  // Compare against the unpainted left edge; omit the badge border when present.
  const edge = insetRows * image.width * 4;
  const rows = new Set<number>();
  for (let i = edge; i < data.length - edge; i += 4) {
    if ([0, 1, 2].some((c) => Math.abs(data[i + c] - data[edge + c]) >= 28))
      rows.add(Math.floor(i / (4 * image.width)));
  }
  expect(rows.size).toBeGreaterThan(0);
  return { first: Math.min(...rows), last: Math.max(...rows), cropHeight: image.height };
}

async function quoteAlignment(theme: (typeof themes)[number]) {
  bootComposer();
  await expect.element(page.getByText(reply.content, { exact: true })).toBeVisible();
  const row = get(`#msg-${reply.id}`);
  const author = get(".message-author", row);
  expectLegible(author);
  // A jump highlight paints a translucent layer behind the same custom profile name.
  expectLegible(author, 4.5, styleOf(row).getPropertyValue("--bg-highlight").trim());
  await page.elementLocator(row).hover();
  await page.elementLocator(get(".btn-quote", row)).click();
  const preview = page.getByRole("button", { name: /Jump to quoted message from Alpha/ });
  const remove = page.elementLocator(get(".quote-bar-close"));
  await expect.element(preview).toBeVisible();
  const text = get(".quote-bar-preview");
  if (theme === "light") {
    expect(await document.fonts.load('12px "Sarasa Mono SC"', reply.content)).not.toHaveLength(0);
    await document.fonts.ready;
    const strip = get(".quote-bar");
    // The boxes align exactly. Chromium on Linux and Windows paints the close
    // glyph one row lower at the bottom, with a one-row difference at the top.
    expect(box(text).top).toBe(box(remove.element()).top);
    expect(box(text).height).toBe(box(remove.element()).height);
    expect(centerY(box(text))).toBe(centerY(box(strip)));
    const previewInk = await inkRows(text);
    const removeInk = await inkRows(remove.element());
    expect(removeInk.cropHeight).toBe(previewInk.cropHeight);
    expect([0, 1]).toContain(removeInk.first - previewInk.first);
    expect(removeInk.last - previewInk.last).toBe(1);
  }
  expectHittable(preview.element());
  expectHittable(remove.element());
  expectLegible(text);
  await remove.hover();
  await nextPaint();
  expectLegible(text);
  (remove.element() as HTMLElement).focus();
  await userEvent.tab({ shift: true });
  expectVisibleFocus(preview.element());
  expectLegible(text);
  await userEvent.tab();
  expectVisibleFocus(remove.element());
}

async function queuedConflictGeometry() {
  await emulateMotion("no-preference");
  const queued = queuedDraft("queued-visual");
  const queuedSession = workspace("queued-visual-session", {
    name: "Queued restore",
    agents: [alpha],
  });
  const sock = bootComposer(queuedSession, queued);
  const input = page.elementLocator(get(".chat-input"));
  await input.fill("Current composer draft");
  const row = get(`#msg-${queued.id}`);
  const badge = get(".queued-badge", row);
  const header = get(".message-header", row);
  const label = get(".queued-label", row);
  const time = get(".message-time", row);
  const confirmElement = get(".queued-confirm-action", row);
  const glyph = get(".queued-confirm-glyph", confirmElement);
  const removeElement = get(".queued-cancel:not(.queued-confirm-action)", row);
  const geometry = () => ({
    badge: bounds(badge),
    header: bounds(header),
    time: bounds(time),
    confirmWidth: box(confirmElement).width,
  });
  const expectExpanded = (rest: ReturnType<typeof geometry>) => {
    const { badge, header, time, confirmWidth } = geometry();
    expect(confirmWidth).toBe(18);
    expect(badge.width).toBeCloseTo(rest.badge.width + 18);
    expect({ ...badge, width: rest.badge.width }).toEqual(rest.badge);
    expect(header).toEqual(rest.header);
    expect(time.x).toBeCloseTo(rest.time.x + 18);
    expect([time.y, time.height]).toEqual([rest.time.y, rest.time.height]);
  };
  const rest = geometry();
  // Element boxes prove that no invisible 18px action slot remains at rest.
  expect(rest.confirmWidth).toBe(0);
  expect(styleOf(confirmElement).pointerEvents).toBe("none");
  expect(styleOf(glyph).opacity).toBe("0");
  expect(rest.badge.height).toBe(17);
  expect(rest.badge.width).toBeCloseTo(box(label).width + box(removeElement).width + 10);
  expect(box(removeElement).left).toBeCloseTo(box(label).right);
  expect(getComputedStyle(get(".message-queued")).opacity).toBe("1");
  const transitionProperties: string[] = [];
  badge.addEventListener("transitionrun", (transition) =>
    transitionProperties.push(transition.propertyName),
  );
  const remove = page.getByRole("button", { name: "Remove from queue" });
  const confirm = page.getByRole("button", {
    name: "Cancel queued message and replace composer draft",
  });
  const openConflict = async () => {
    await userEvent.keyboard("{Enter}");
    await expect.element(confirm).toBeVisible();
  };
  remove.element().focus();
  await openConflict();
  // Focus moves immediately; the button's outline must not fade with its glyph.
  expectVisibleFocus(confirm.element());
  expect(getComputedStyle(confirmElement).opacity).toBe("1");
  await expect.poll(() => box(confirmElement).width).toBe(18);
  const expandedHit = box(confirmElement);
  expect(
    confirmElement.contains(
      document.elementFromPoint(expandedHit.left + expandedHit.width / 2, expandedHit.top - 2),
    ),
  ).toBe(true);
  expect(label.textContent).toBe("!");
  expectExpanded(rest);
  expect(transitionProperties).toEqual(expect.arrayContaining(["width", "opacity"]));
  await expect.poll(() => styleOf(glyph).opacity).toBe("1");
  expectVisibleFocus(confirm.element());
  expectLegible(label);
  expectLegible(confirm.element());
  const escapeConflict = async (animated = true) => {
    await userEvent.keyboard("{Escape}");
    await expect.element(remove).toBeVisible();
    if (animated) await expect.poll(() => box(confirmElement).width).toBe(0);
    expect(geometry()).toEqual(rest);
    expectVisibleFocus(remove.element());
  };
  await escapeConflict();
  await openConflict();
  await expect.poll(() => box(confirmElement).width).toBe(18);
  await input.click();
  await escapeConflict();

  await emulateMotion("reduce");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  transitionProperties.length = 0;
  await openConflict();
  expect([confirmElement, glyph].map((element) => styleOf(element).transitionDuration)).toEqual([
    "0s",
    "0s",
  ]);
  expect(badge.getAnimations({ subtree: true })).toHaveLength(0);
  expectExpanded(rest);
  await escapeConflict(false);
  expect(transitionProperties).toEqual([]);
  expect(sock.frames("cancel_queued")).toEqual([]);
}

async function uncertainDeliveryGeometry() {
  const report = message("uncertain", {
    kind: "user",
    agentId: null,
    status: "outcome_unknown",
    from: { workspaceId: "worker", role: "worker", name: "A very long worker name ".repeat(5) },
    content: "Finished",
  });
  bootComposer(session, report);
  await document.fonts.ready;
  const row = get("#msg-uncertain");
  const header = get(".message-header", row);
  const label = get(".delivery-inline", header);
  const note = get(".delivery-outcome-unknown", row);
  expect(label.textContent).toBe("Unconfirmed");
  expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
  expectNoHorizontalOverflow(0, row, header, note);
  expectLegible(note);
  expect(styleOf(note).borderTopWidth).toBe("0px");
  expect(styleOf(note).backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(box(note).top).toBeGreaterThanOrEqual(box(header).bottom);
}

async function queuedSteerGeometry() {
  const queued = { ...queuedDraft("queued-steer-visual"), canPromote: true };
  const room = { ...session, agents: [{ ...alpha, steerTurnId: "turn" }] };
  const sock = bootComposer(room, queued);
  await document.fonts.ready;
  const badge = get(".queued-badge");
  const row = get(`#msg-${queued.id}`);
  const steer = page.getByRole("button", { name: "Send into current turn" });
  const remove = page.getByRole("button", { name: "Remove from queue" });
  expect(box(badge).height).toBe(17);
  const arrow = steer.element();
  const cross = remove.element();
  const slot = bounds(arrow);
  const crossAtRest = bounds(cross);
  const gap = (box(arrow).right + box(cross).left) / 2;
  expect(arrow.getAttribute("title")).toBe("Send into current turn");
  const inkCenter = async (button: Element) => {
    const { first, last } = await inkRows(button, 2);
    return (first + last) / 2;
  };
  expect(Math.abs((await inkCenter(arrow)) - (await inkCenter(cross)))).toBeLessThanOrEqual(1);
  expect(box(arrow).right).toBeLessThan(box(cross).left);
  for (const y of [box(arrow).top - 2, centerY(box(arrow))]) {
    expect(document.elementFromPoint(gap, y)?.closest("button")).toBeFalsy();
  }
  expectNoHorizontalOverflow(0, row, get(".message-header", row));
  for (const part of [get(".queued-label"), steer.element(), remove.element()]) expectLegible(part);
  for (const button of [arrow, cross]) {
    expectHittable(button);
    const rect = box(button);
    expect(rect.width).toBeGreaterThanOrEqual(matchMedia("(pointer: coarse)").matches ? 24 : 18);
    // Probe a 24px tall target without reaching into the message text below the header.
    for (const x of [rect.left + 0.25, rect.right - 0.25])
      for (const y of [rect.top - 4.75, rect.bottom + 1.75])
        expect(button.contains(document.elementFromPoint(x, y))).toBe(true);
  }
  remove.element().focus();
  await userEvent.tab({ shift: true });
  expectVisibleFocus(steer.element());
  if (!matchMedia("(hover: none)").matches) {
    const restColor = styleOf(arrow).color;
    await steer.hover();
    const steerHover = styleOf(arrow).color;
    expect(steerHover).not.toBe(restColor);
    expectLegible(arrow);
    await remove.hover();
    expect(styleOf(cross).color).not.toBe(restColor);
    expect(styleOf(cross).color).not.toBe(steerHover);
  }
  await page.elementLocator(get(".chat-input")).fill("Current draft");
  await remove.click();
  await expect.element(steer).not.toBeInTheDocument();
  const check = get(".queued-confirm-action", badge);
  expect(document.activeElement).toBe(check);
  expect(bounds(check)).toEqual(slot);
  expect(bounds(cross)).toEqual(crossAtRest);
  await userEvent.keyboard("{Escape}");
  await expect.element(steer).toBeVisible();
  expect(sock.frames("steer_queued", "cancel_queued")).toEqual([]);
}

async function queuedNarrowConflictGeometry() {
  const queued = queuedDraft("queued-narrow-visual");
  render(
    <div className="messages" style={{ width: 280 }}>
      <MessageItem
        msg={queued}
        agents={[alpha]}
        user={{ name: "WWWWWWWW", avatar: "" }}
        composerHasDraft={() => true}
        onCancelQueued={() => {}}
      />
    </div>,
  );
  await document.fonts.ready;
  const row = get(`#msg-${queued.id}`);
  const header = get(".message-header", row);
  const author = get(".user-author", row);
  const badge = get(".queued-badge", row);
  const time = get(".message-time", row);
  const remove = page.getByRole("button", { name: "Remove from queue" });
  const rect = () => ({
    header: box(header).height,
    authorWidth: box(author).width,
    badgeX: box(badge).x,
    timeX: box(time).x,
    timeY: box(time).y,
  });
  // An asymmetric split makes the two deltas distinct on every platform's fonts.
  const spare = 5;
  header.style.width = "max-content";
  header.style.width = `${box(header).width + spare}px`;
  const rest = rect();
  expect(author.scrollWidth).toBe(author.clientWidth);

  (remove.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const confirm = page.getByRole("button", {
    name: "Cancel queued message and replace composer draft",
  });
  await expect.element(confirm).toBeVisible();
  await expect.poll(() => box(confirm.element()).width).toBe(18);
  const expanded = rect();
  expect(expanded.header).toBe(rest.header);
  expect(expanded.timeY).toBe(rest.timeY);
  // The timestamp takes the spare width; the author gives up the rest of the slot.
  expect(expanded.timeX).toBeCloseTo(rest.timeX + spare);
  expect(expanded.badgeX).toBeCloseTo(rest.badgeX - (18 - spare));
  expect(expanded.authorWidth).toBeCloseTo(rest.authorWidth - (18 - spare));
  expect(author.scrollWidth).toBeGreaterThan(author.clientWidth);
}

async function bashTimeoutMetadata() {
  const { container } = render(
    tool("bash", " timeout 10s\n" + fence("npm test", "bash"), { durationMs: 1200 }),
  );
  await document.fonts.ready;
  const time = get(".event-time", container);
  const timeout = get(".event-timeout", container);
  expect(box(timeout).left).toBeGreaterThanOrEqual(box(time).right);
  expect(centerY(box(timeout))).toBe(centerY(box(time)));
  expect(getComputedStyle(timeout).fontVariantNumeric).toBe("tabular-nums");
  expectLegible(time);
  expectLegible(timeout);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
}

function transcriptPalette() {
  const { container } = render(
    <div className="message-content">
      <span>Agent name</span>
    </div>,
  );
  const name = get("span", container);
  const tokens = getComputedStyle(document.documentElement);
  const token = (name: string) => tokens.getPropertyValue(`--${name}`).trim();
  const ratio = (fg: string, ...bg: string[]) =>
    paintedContrast(fg, bg, { opaque: true, validateColors: true });
  for (const color of ["#ffffff", "#000000", "#528bff"]) {
    name.style.color = agentNameColor(color);
    for (const surface of ["bg-primary", "bg-secondary", "bg-tertiary", "bg-elevated"]) {
      expect(
        ratio(getComputedStyle(name).color, token(surface)),
        `${color} on ${surface}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
  for (const [foreground, surface, tint] of [
    ["syntax-keyword", "bg-tertiary", "error-soft"],
    ["text-muted", "bg-tertiary", "accent-soft"],
    ["error", "bg-primary", "error-soft"],
  ])
    expect(
      ratio(token(foreground), token(surface), token(tint)),
      foreground,
    ).toBeGreaterThanOrEqual(4.5);
}

async function activeSidebar() {
  stubHealth();
  const active = workspace("review", { name: "Review", awaitsUser: true });
  const next = workspace("Next session", { awaitsUser: true });
  const archive = vi.fn();
  render(
    <div style={{ width: 260 }}>
      <Sidebar
        {...sidebarProps({
          workspaces: [active, next],
          activeWsId: active.id,
          onArchiveWorkspace: archive,
        })}
      />
    </div>,
  );
  const cue = page.getByText("Your turn", { exact: true }).element();
  const current = get(".task-item.active");
  expect(current.querySelector(".session-attention")).toBeNull();
  const neighbor = page.getByText(next.name, { exact: true }).element();
  const activeTitle = page.getByText(active.name, { exact: true }).element();
  const action = page.elementLocator(current).getByRole("button", { name: "Archive session" });
  const rowGeometry = () => [box(current).height, box(cue).top, box(neighbor).top];
  const rest = rowGeometry();
  expectLegible(activeTitle, document.documentElement.dataset.theme === "light" ? 3 : 4.5);
  expectLegible(cue);
  await page.elementLocator(current).hover();
  await expect.element(action).toBeVisible();
  await action.hover();
  expectHittable(action.element());
  expectLegible(action.element());
  expectLegible(cue);
  expect(rowGeometry()).toEqual(rest);
  await action.click();
  expect(archive.mock.calls).toEqual([[active.id]]);
}

async function disabledPin() {
  const pin = vi.fn();
  render(
    <SidePanel
      title="Files"
      pinned={false}
      maximized={false}
      inset={230}
      width={null}
      onPin={pin}
      onMaximize={no}
      onClose={no}
      onWidth={no}
    >
      Repository files
    </SidePanel>,
  );
  const maximize = page.getByRole("button", { name: "Maximise over the chat" });
  const close = page.getByRole("button", { name: "Close Files" });
  const enabled = page.getByRole("button", { name: "Pin beside the chat", exact: true });

  const iconContrast = (control: Locator) => {
    const el = control.element();
    const { color, opacity } = getComputedStyle(el);
    return paintedContrast(
      `color-mix(in srgb, ${color} ${Number(opacity) * 100}%, transparent)`,
      backgrounds(el),
      { opaque: true },
    );
  };
  await expect.element(enabled).toBeEnabled();
  const enabledContrast = iconContrast(enabled);
  expect(enabledContrast).toBeGreaterThanOrEqual(3);
  await tabFrom(maximize);
  await expect.element(enabled).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(pin).toHaveBeenCalledOnce();

  await page.viewport(840, 800);
  const disabled = page.getByRole("button", { name: "Too narrow to pin beside the chat" });
  await expect.element(disabled).toBeDisabled();
  const disabledContrast = iconContrast(disabled);
  expect(disabledContrast).toBeLessThan(enabledContrast);
  await disabled.hover();
  expect(iconContrast(disabled)).toBe(disabledContrast);
  await tabFrom(maximize);
  await expect.element(close).toHaveFocus();
  await disabled.click({ force: true });
  expect(pin).toHaveBeenCalledOnce();
}

async function geminiPoolRowGeometry() {
  stubHealth();
  const now = Date.now();
  const { sock } = mountSocketApp(
    session.id,
    initFrame([session], { quota: geminiPoolQuota(now, "antigravity-acp", false) }),
  );
  if (innerWidth < 768) {
    await page.getByRole("button", { name: /^Open workspace menu/ }).click();
    await expect.poll(() => box(".sidebar").left).toBe(0);
  }
  await document.fonts.ready;
  const acp = page.getByRole("button", { name: /^Agy: Gemini/ });
  const ultra = page.getByRole("button", { name: /^Ultra\b/ });
  const measure = (row: Element) => [box(row).left, box(row).top, box(row).width, box(row).height];
  const initialRows = [measure(acp.element()), measure(ultra.element())];
  const checkRows = async (active: Locator, inactive: Locator, ultraStatus: string) => {
    await expect.element(ultra.getByText(ultraStatus)).toBeVisible();
    expect(get(".quota-name", ultra.element()).textContent).toBe("Ultra");
    const activeName = styleOf(get(".quota-name", active.element()));
    expect(activeName.textDecorationLine).toBe("underline");
    expect(activeName.textDecorationStyle).toBe("solid");
    expect(activeName.textDecorationThickness).toBe("1px");
    expect(activeName.textDecorationColor).toBe(activeName.color);
    expect(styleOf(get(".quota-name", inactive.element())).textDecorationLine).toBe("none");
    expect([measure(acp.element()), measure(ultra.element())]).toEqual(initialRows);
    for (const row of [acp, ultra]) {
      expect(row.element().querySelector(".quota-badge")).toBeNull();
      // Check that both painted labels and the summary fit in the existing row boxes.
      for (const el of row.element().querySelectorAll<HTMLElement>(".quota-name, .quota-summary")) {
        expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
      }
      for (const el of row.element().querySelectorAll(".quota-name, .quota-detail-meta")) {
        expectLegible(el);
      }
    }
  };
  await checkRows(acp, ultra, "Not available");
  socketReceiver(sock).receive({
    type: "quota_snapshot",
    quota: geminiPoolQuota(now, "google-ai-ultra"),
  });
  await checkRows(ultra, acp, "Ready");
}

async function sidebarRevealGeometry() {
  await emulateMotion("no-preference");
  stubHealth();
  const drawer = (connected: boolean) => (
    <div className="sidebar sidebar-open" style={{ width: 280, height: "100dvh" }}>
      <Sidebar
        {...sidebarProps({
          connected,
          onCreateProject: no,
          systemStatus: systemStatusFixture,
          quota: quotaReading(Date.now()),
        })}
      />
    </div>
  );
  vi.stubGlobal("yaatTheme", {
    get: () => document.documentElement.dataset.theme,
    subscribe: () => no,
    toggle: no,
  });
  const view = render(drawer(true));
  if (innerWidth < 768) {
    await document.fonts.ready;
    for (const connected of [false, true]) {
      view.rerender(drawer(connected));
      const title = contentsRange(get(".sidebar-title")).getBoundingClientRect();
      const buttons = view.container.querySelectorAll(".sidebar-actions button");
      expect(buttons).toHaveLength(6);
      expect(box(buttons[0]).left - title.right).toBeGreaterThanOrEqual(8);
      for (const button of buttons) {
        expect([box(button).top, box(button).width]).toEqual([box(buttons[0]).top, 32]);
        expectHittable(button, 32);
      }
    }
  }
  const sidebar = get(".sidebar");
  const strip = get(".sidebar-debug-strip");
  const resources = get(".system-resources");
  const details = get(".quota-details");
  const quotaPanel = get(".quota-panel");
  const debug = page.getByRole("button", { name: "Debug tools", exact: true });
  const quota = page.getByRole("button", { name: /^Codex/ });
  const capture = page.getByRole("button", { name: "Capture debug snapshot" });
  const detailText = page.getByText("40% used", { exact: true });
  const transitions: TransitionEvent[] = [];
  sidebar.addEventListener("transitionrun", (event) => transitions.push(event));
  const grids = () =>
    transitions.filter((e) => e.propertyName === "grid-template-rows").map((e) => e.target);
  const settle = async (...elements: Element[]) => {
    await nextPaint();
    await Promise.all(
      elements.flatMap((element) =>
        element.getAnimations().map((animation) => animation.finished.catch(() => undefined)),
      ),
    );
  };
  const disclosures = [strip, resources, details];
  const toggleBoth = async () => {
    for (const control of [debug, quota]) await control.click();
  };
  const expectDisclosure = (open: boolean, ...elements: HTMLElement[]) => {
    for (const element of elements) {
      const height = expect(box(element).height, element.className);
      if (open) height.toBeGreaterThan(0);
      else height.toBe(0);
      expect(element.getAttribute("aria-hidden")).toBe(String(!open));
      expect(element.hasAttribute("inert")).toBe(!open);
    }
  };
  expectDisclosure(false, ...disclosures);
  expect(getComputedStyle(quotaPanel).scrollbarGutter).toBe("stable");
  const quotaWidth = quotaPanel.clientWidth;
  await tabFrom(debug);
  expect(document.activeElement).toBe(get(".search-bar input"));
  await debug.click();
  await settle(strip, resources);
  expectDisclosure(true, strip, resources);
  await expect.element(capture).toBeVisible();
  expect(grids()).toContain(strip);
  expect(grids()).toContain(resources);
  await quota.click();
  await settle(details);
  expectDisclosure(true, details);
  await expect.element(detailText).toBeVisible();
  expect(grids()).toContain(details);
  expectLegible(get(".quota-details-content"));
  expect(quotaPanel.clientWidth).toBe(quotaWidth);

  await toggleBoth();
  await settle(...disclosures);
  expectDisclosure(false, ...disclosures);
  await expect.element(capture).not.toBeInTheDocument();
  expect(getComputedStyle(details).opacity).toBe("0");
  await tabFrom(debug);
  expect(document.activeElement).toBe(get(".search-bar input"));
  expectNoHorizontalOverflow(0, document.documentElement, sidebar, quotaPanel);

  await emulateMotion("reduce");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  transitions.length = 0;
  await toggleBoth();
  await nextPaint();
  expectDisclosure(true, ...disclosures);
  for (const element of disclosures) {
    expect(getComputedStyle(element).transitionDuration).toBe("0s");
    expect(element.getAnimations()).toHaveLength(0);
  }
  const action = capture.element();
  const rest = box(action);
  const frame = window.frameElement!.getBoundingClientRect();
  const pointer = {
    x: frame.x + (((rest.left + rest.right) / 2) * frame.width) / innerWidth,
    y: frame.y + (centerY(rest) * frame.height) / innerHeight,
    button: "left" as const,
    clickCount: 1,
  };
  const session = cdp();
  await session.send("Input.dispatchMouseEvent", { type: "mousePressed", ...pointer });
  try {
    expect(action.matches(":active")).toBe(true);
    expect(box(action).width).toBe(rest.width);
  } finally {
    // Release outside the control so the gesture does not trigger a capture.
    await session.send("Input.dispatchMouseEvent", {
      ...pointer,
      type: "mouseReleased",
      x: 0,
      y: 0,
    });
  }
  await toggleBoth();
  expectDisclosure(false, ...disclosures);
  expect(transitions).toHaveLength(0);
}

async function reducedMotion() {
  const retry = "Rate limit reached. Retrying shortly.";
  const thought = "Checked the release notes.";
  const { container } = renderTranscript(
    <TranscriptChoiceScope id="release-notes">
      <div className="message message-highlight">
        <div className="message-content">
          <BannerItem ev={{ kind: "retry", content: retry }} />
          <StepGroup group={{ step: 0, events: [{ kind: "thinking", content: thought }] }} />
        </div>
      </div>
    </TranscriptChoiceScope>,
    { height: "100dvh" },
  );
  const status = page.getByText(retry, { exact: false });
  const disclosure = page.getByRole("button", { expanded: false });
  await emulateMotion("no-preference");
  // A live effect is the positive control: the media override must change motion.
  expect(
    container
      .getAnimations({ subtree: true })
      .some((animation) => animation.effect?.getTiming().iterations === Infinity),
  ).toBe(true);
  const resting = bounds(disclosure.element());
  await emulateMotion("reduce");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  await expect.element(status).toBeVisible();
  expectLegible(status.element());
  expect(container.getAnimations({ subtree: true })).toHaveLength(0);
  const motionStarted = vi.fn();
  container.addEventListener("animationstart", motionStarted);
  container.addEventListener("transitionrun", motionStarted);
  expectHittable(disclosure.element());
  await disclosure.click();
  const expanded = page.getByRole("button", { expanded: true });
  await expect.element(page.getByText(thought)).toBeVisible();
  expectHittable(expanded.element());
  expect(bounds(expanded.element())).toEqual(resting);
  expect(container.getAnimations({ subtree: true })).toHaveLength(0);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(thought)).not.toBeInTheDocument();
  await expect.element(status).toBeVisible();
  await nextPaint();
  expect(motionStarted).not.toHaveBeenCalled();
}

const fence = (code: string, lang = "") => `\`\`\`${lang}\n${code}\n\`\`\``;
const tool = (toolName: string, body: string, timing?: { durationMs: number }) => (
  <EventItem ev={{ kind: "tool_use", toolName, content: `**${toolName}**${body}`, ...timing }} />
);
const summary = (name: string, path: string) => tool(name, ` \`${path}\``);
const msg = (kind: "agent" | "system", content: string) => (
  <MessageItem msg={message(kind, { kind, content })} agents={[]} />
);
const readPath = "/src/example.ts";
const command = "printf '%s' 'a one-line command'";
const codeLine = "One line of message code";
const diagram = fence("digraph { a -> b }", "dot");
const copyButton = (root: ParentNode) => get(".copy-btn", root);
const renderCopyMessage = (children: ReactNode) =>
  render(
    <div className="message" style={{ display: "block" }}>
      {children}
    </div>,
  ).container;

function compactCopy(button: HTMLElement, surface: HTMLElement) {
  const mark = box(button);
  const frame = box(surface);
  const insets = [mark.top - frame.top, frame.bottom - mark.bottom];
  // Measure the painted border box and the real hit tree independently.
  expect([mark.width, mark.height]).toEqual([28, 22]);
  expect(styleOf(button)).toMatchObject({ opacity: "1", borderTopWidth: "1px" });
  expect(Math.min(...insets)).toBeGreaterThan(0);
  expect(Math.abs(insets[0] - insets[1])).toBeLessThanOrEqual(2);
  expect(frame.right - mark.right).toBeGreaterThanOrEqual(5);
  expect(mark.left).toBeGreaterThan(frame.left);
  expectTouchCorners(button, 36, 32);
  return mark;
}

async function touchCopy() {
  expect(matchMedia("(hover: none) and (pointer: coarse)").matches).toBe(true);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const container = renderCopyMessage(
    <>
      {summary("Read", readPath)}
      {tool("Bash", `\n${fence(command, "bash")}`)}
      {msg("agent", `${fence(codeLine)}\n\n${diagram}`)}
      {msg("system", fence("System code"))}
    </>,
  );
  await document.fonts.ready;
  const blocks = [...container.querySelectorAll<HTMLElement>(".event-summary-line, .code-block")];
  const expected = [readPath, command, codeLine, "digraph { a -> b }", "System code"];
  expect(blocks).toHaveLength(expected.length);
  for (const [i, block] of blocks.entries()) {
    const surface = get("pre", block) ?? block;
    const text = get("code", surface);
    const toggle = get(".diagram-toggle", block);
    if (toggle) compactCopy(toggle, surface);
    const mark = compactCopy(copyButton(block), surface);
    expect(contentsRange(text).getBoundingClientRect().right).toBeLessThan(mark.left - 4);
    const css = styleOf(surface);
    const oneLine = (["Top", "Bottom"] as const).reduce(
      (px, side) => px + parseFloat(css[`padding${side}`]) + parseFloat(css[`border${side}Width`]),
      parseFloat(css.lineHeight),
    );
    expect(Math.abs(box(surface).height - oneLine)).toBeLessThanOrEqual(1);
    write.mockClear();
    await tapPoint({ x: mark.left - 2, y: centerY(mark) });
    await expect.poll(() => write.mock.calls).toEqual([[expected[i]]]);
  }
  const whole = get(".message-actions .btn-copy-message", container);
  expect(getComputedStyle(whole, "::after").content).toBe("none");
  write.mockClear();
  await tapCenter(whole, true);
  await expect.poll(() => write.mock.calls[0]?.[0]).toContain(codeLine);
}

async function wrappedImageCopy() {
  const open = vi.fn();
  const path = `/captures/${"a".repeat(88)}.png`;
  const container = renderCopyMessage(
    <FileOpenContext value={open}>{summary("ViewImage", path)}</FileOpenContext>,
  );
  await document.fonts.ready;
  const ref = get('.event-summary-line code[role="button"]', container);
  const [first, ...lines] = contentsRange(ref).getClientRects();
  const second = lines.find((rect) => rect.width > 0 && rect.top > first.top)!;
  const point = { x: second.right - 2, y: second.top + 2 };
  expect(point.x).toBeLessThan(box(copyButton(container)).left - 4);
  expect(ref.contains(document.elementFromPoint(point.x, point.y))).toBe(true);
  await tapPoint(point);
  expect(open).toHaveBeenCalledExactlyOnceWith(path, { literalPath: true });
}

async function desktopCopy() {
  await emulateMotion("reduce"); // Do not depend on background-tab animation scheduling.
  expect(matchMedia("(hover: hover)").matches).toBe(true);
  const container = renderCopyMessage(
    <>
      <button type="button">Before copy</button>
      {summary("Read", readPath)}
      <div className="message-content">
        <MdBlock>{diagram}</MdBlock>
      </div>
    </>,
  );
  const before = get("button", container);
  const blocks = container.querySelectorAll(".event-summary-line, .code-block--diagram");
  expect(blocks).toHaveLength(2);
  await hover(before);
  for (const block of blocks) {
    const copy = copyButton(block);
    expect([
      styleOf(copy).opacity,
      getComputedStyle(copy, "::after").content,
      box(copy).width,
    ]).toEqual(["0", "none", 27]);
    await hover(get("code", block));
    await expect.poll(() => styleOf(copy).opacity, { message: block.className }).toBe("1");
  }
  await hover(before);
  before.focus();
  for (const block of blocks) {
    const copy = copyButton(block);
    await userEvent.tab();
    expectVisibleFocus(copy);
    await expect.poll(() => styleOf(copy).opacity).toBe("1");
  }
}

async function stickyCopy() {
  const line = `const value = '${"long code ".repeat(32)}';`;
  const sources = [
    fence(line, "ts"),
    fence(Array(50).fill(line).join("\n"), "ts"),
    diagram,
    fence(`digraph { ${Array.from({ length: 30 }, (_, i) => i).join(" -> ")} }`, "dot"),
  ];
  const { container } = renderTranscript(
    <div className="message-content" style={{ flex: "none", paddingBlock: 300 }}>
      <MdBlock>{sources.join("\n\n")}</MdBlock>
    </div>,
    { height: 270 },
  );
  const scroller = get(".messages", container);
  for (const block of container.querySelectorAll(".code-block")) {
    const toggle = get(".diagram-toggle", block);
    checkSurface(block, get("pre", block));
    if (toggle) {
      toggle.click();
      await expect.poll(() => get(".diagram-preview:has(svg)", block)).toBeTruthy();
      checkSurface(block, get(".diagram-preview", block));
    }
  }
  function checkSurface(block: Element, surface: HTMLElement) {
    const actions = get(".code-block-actions, .copy-btn", block);
    surface.scrollLeft = 140;
    if (!block.matches(".code-block--diagram")) expect(surface.scrollLeft).toBe(140);
    const { top, height } = box(surface);
    const start = scroller.scrollTop + top - box(scroller).top;
    const stickyTop =
      (matchMedia("(hover: none)").matches ? 5 : 0) + parseFloat(styleOf(scroller).paddingTop);
    for (const offset of [0, height / 2, height - 12, height + 40]) {
      scroller.scrollTop = start + offset;
      const mark = box(actions);
      expect(mark.bottom).toBeLessThanOrEqual(box(surface).bottom);
      if (height > 100 && offset === height / 2) {
        expect(mark.top - box(scroller).top).toBe(stickyTop);
        expect(mark.right).toBeLessThan(box(surface).right);
        expect(hits(copyButton(block))).toBe(true);
      }
    }
  }
}

function mountHeader(sealed: boolean, short = true, role: "lead" | "worker" = "worker") {
  const branch = short ? "main" : "feat/codex-0.172-models";
  const pr = { number: 123, url: "https://example.test/pull/123", title: "Long PR title" };
  const room = workspace("mobile", {
    name: short ? "yaat · lead" : "A long session title with several words",
    project: "yaat",
    agents: [alpha, ...Array.from({ length: 4 }, (_, i) => agent(String(i)))],
    git: { branch, dirty: short ? 0 : 11, ahead: short ? 0 : 2, behind: short ? 0 : 4 },
    pr: short ? undefined : { ...pr, state: "open", draft: false, checks: "success" },
    projectLink: { projectId: "p", role },
  });
  stubHealth();
  const p = project("p", { status: sealed ? "sealed" : "active" });
  mountSocketApp(room.id, initFrame([room], { projects: [p] }));
  return get(".panel-header");
}

function checkRail(header: HTMLElement, short: boolean) {
  const rail = get(".header-rail", header);
  const branch = get(".ws-info-branch", header);
  const buttons = [...rail.querySelectorAll(".rail-btn")];
  expect(buttons).toHaveLength(5);
  expect(buttons[4]).toHaveAccessibleName("Session context");
  let right = box(branch).right;
  for (const button of buttons) {
    const mark = box(button);
    expect(mark.top).toBe(box(rail).top);
    expect(mark.left).toBeGreaterThanOrEqual(right);
    expect(mark.height).toBeGreaterThanOrEqual(40);
    expectHittable(button, 36);
    right = mark.right;
  }
  if (short) return;
  const name = get(".ws-branch-name", branch);
  expect(styleOf(name).textOverflow).toBe("ellipsis");
  expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
  expect(name.clientWidth).toBeGreaterThan(0);
  const badges = [...branch.querySelectorAll(".git-badge")];
  expect(badges.map((badge) => badge.textContent)).toEqual(["●11", "↑2", "↓4"]);
  for (const badge of badges) expect(box(badge).right).toBeLessThanOrEqual(box(branch).right);
  const pr = get(".pr-card", header);
  expect(get(".pr-number", pr).textContent).toBe("#123");
  expect(box(get(".pr-checks-success", pr)).width).toBeGreaterThan(0);
  expect(box(pr).left).toBeGreaterThanOrEqual(box(branch).right);
  expect(box(pr).right).toBeLessThanOrEqual(box(rail).left);
}

async function mobileRail() {
  const theme = document.documentElement.dataset.theme!;
  for (const sealed of [false, true]) {
    const heights = [];
    for (const short of [true, false]) {
      const header = mountHeader(sealed, short, short !== sealed ? "lead" : "worker");
      await document.fonts.ready;
      checkRail(header, short);
      const label = get(".agents-chip-label", header);
      const title = get(".panel-title", header);
      expect(title.clientWidth).toBeGreaterThanOrEqual(60);
      expectNoHorizontalOverflow(0, get(".panel-header-top", header));
      if (short && innerWidth === 402) {
        expect(title.scrollWidth).toBe(title.clientWidth);
        expect(label.textContent).toBe("5 agents 1 working");
        expect(label.scrollWidth).toBe(label.clientWidth);
      }
      if (sealed) {
        const banner = get(".sealed-banner", header);
        expect(styleOf(get(".sealed-badge", header)).display).toBe("none");
        expect(banner.textContent).toContain("read-only");
        expect(box(banner).top).toBeGreaterThanOrEqual(box(get(".header-rail", header)).bottom);
      }
      heights.push(box(header).height);
      cleanupSocketApp();
      applyTheme(theme);
    }
    expect(heights[0]).toBe(heights[1]);
  }
}

function desktopRail() {
  mountHeader(true);
  expect(box(".panel-header .sealed-badge").height).toBeGreaterThan(0);
  expect(styleOf(get(".header-rail")).display).toBe("none");
  expect(box(".side-rail").width).toBeGreaterThan(0);
}

async function scheduleGeometry() {
  const now = Date.now();
  const date = now - 60_000;
  const upcoming = now + 30 * 60_000;
  const later = now + 90 * 60_000;
  const pendingRoom = {
    ...session,
    schedules: [
      {
        id: "soon",
        workspaceId: session.id,
        text: "Check CI status after rebase.",
        trigger: { kind: "once" as const, runAt: upcoming },
        createdAt: date,
        createdBy: "user" as const,
        status: "scheduled" as const,
        triggerId: "check-ci",
      },
      {
        id: "later",
        workspaceId: session.id,
        text: "Post release summary.",
        trigger: { kind: "once" as const, runAt: later },
        createdAt: date,
        createdBy: "agent" as const,
        status: "scheduled" as const,
        triggerId: "release-summary",
      },
    ],
  };
  const sock = bootComposer(pendingRoom);
  socketReceiver(sock).historyPage(session.id, [
    message("sched-fired", {
      kind: "user",
      agentId: null,
      content: "Check CI status after rebase.",
      triggerId: "check-ci",
    }),
    message("sched-reply", {
      kind: "agent",
      agentId: alpha.id,
      content: "Scheduled the follow-up.",
      events: [
        {
          kind: "tool_use",
          toolName: "mcp__panel__schedule_message",
          toolUseId: "t-sched",
          toolInput: { tool: "schedule_message", scheduleAction: "create", runAt: upcoming },
          content: "**schedule_message** Schedule message\n\n> Check CI status after rebase.",
          toolResult: JSON.stringify({ id: "soon", status: "scheduled" }),
        },
      ],
    }),
  ]);
  const hitMin = innerWidth <= 768 ? 40 : 32;

  // Transcript schedule banner and fired user header badge stay legible and aligned without overflow.
  const firedRow = get("#msg-sched-fired");
  const firedAuthor = get(".user-author", firedRow);
  expect(box(firedAuthor).width).toBeGreaterThan(0);
  expect(firedAuthor.scrollWidth).toBeLessThanOrEqual(firedAuthor.clientWidth);
  const firedBadge = get(".message-scheduled", firedRow);
  expectLegible(firedBadge);
  const banner = get(".banner-schedule");
  expectNoHorizontalOverflow(1, banner);
  expectLegible(get(".banner-label", banner));
  expectLegible(get(".schedule-banner-time", banner));

  // Composer clock entry and purple next-time trigger fit without overflow.
  const clockBtn = page.getByRole("button", { name: "Schedule a message" }).element();
  expectHittable(clockBtn, innerWidth <= 768 ? 40 : 36);
  const pendingTrigger = get(".composer-schedule-trigger");
  expect(pendingTrigger.className).not.toContain("has-missed");
  expectLegible(get(".composer-schedule-time", pendingTrigger));
  expectLegible(get(".composer-schedule-count", pendingTrigger));
  expectNoHorizontalOverflow(0, document.documentElement, get(".input-row"));

  // Switch to missed state: error styling takes priority over purple.
  socketReceiver(sock).receive({
    type: "workspace_updated",
    workspace: {
      ...session,
      schedules: [
        {
          id: "missed",
          workspaceId: session.id,
          text: "Follow up on the release notes.",
          trigger: { kind: "once", runAt: date },
          createdAt: date - 60_000,
          createdBy: "user",
          status: "missed",
          triggerId: "release-follow-up",
        },
      ],
    },
  });
  const edge = page.getByRole("button", { name: "1 unsent" });
  expectLegible(edge.element());
  await edge.click();
  const panel = page.getByRole("group", { name: "Scheduled messages" }).element();
  // Measure rendered boxes: the list fits above the editor without covering it.
  expectInViewport(panel);
  expect(box(panel).bottom).toBeLessThanOrEqual(box(".input-row").top);
  expectNoHorizontalOverflow(1, panel);
  expectLegible(get(".attention-missed", panel));
  expectHittable(page.getByRole("button", { name: "Send now" }).element(), hitMin);
  await userEvent.keyboard("{Escape}");
  expect(document.activeElement).toBe(edge.element());
  await page.elementLocator(get(".chat-input")).fill("/schedule");
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Message", { exact: true }).fill("Follow up");
  // Measure settled hit boxes, not the dialog's animated entrance scale.
  await Promise.all(
    page
      .getByRole("dialog")
      .element()
      .getAnimations()
      .map((a) => a.finished),
  );
  const presets = ["+15m", "+1h", "+3h", "Tomorrow at 9"].map((name) =>
    page.getByRole("button", { name }).element(),
  );
  for (const preset of presets) {
    expectLegible(preset);
    expectHittable(preset, hitMin);
  }
  // All four quick-time presets share one horizontal row.
  const firstTop = box(presets[0]).top;
  for (const preset of presets.slice(1))
    expect(Math.abs(box(preset).top - firstTop)).toBeLessThanOrEqual(2);
  await page.getByLabelText(/^Local time/).fill("2000-01-01T10:00");
  await page.getByRole("button", { name: "Schedule message" }).click();
  const alert = page.getByRole("alert").element();
  expectLegible(alert);
  expect(getComputedStyle(alert).marginBottom).toBe("0px");
  await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  try {
    await page.getByLabelText(/^Local time/).fill("2030-11-03T01:30");
    const second = page.getByRole("radio", { name: "Second (UTC−5)" });
    await second.click();
    expectInViewport(second.element());
    expectLegible(second.element().closest("label")!);
  } finally {
    await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "" });
  }
}

async function filesFallbackGeometry() {
  const desktopMode = window.innerWidth > 768;
  const hitMin = desktopMode ? 24 : 40;
  const onClose = vi.fn();
  const onRetry = vi.fn();
  const frame = (failed: boolean) => (
    <div className="app">
      <SidePanel
        title="Files"
        subtitle="clice"
        kind="wide"
        pinned
        maximized={false}
        inset={desktopMode ? 260 : 0}
        width={desktopMode ? 520 : null}
        flush
        onPin={no}
        onMaximize={no}
        onClose={onClose}
        onWidth={no}
      >
        <FilesPanelFallback failed={failed} retry={onRetry} />
      </SidePanel>
    </div>
  );
  const view = render(frame(false));
  const aside = page.getByRole("complementary", { name: "Files" }).element();
  const status = page.getByRole("status").element();
  expectInViewport(status);
  expectNoHorizontalOverflow(0, aside);
  expectLegible(status);
  expect(styleOf(status).backgroundColor).toBe("rgba(0, 0, 0, 0)");

  view.rerender(frame(true));
  const alert = page.getByRole("alert").element();
  const retryLocator = page.getByRole("button", { name: "Retry" });
  const retry = retryLocator.element();
  expectInViewport(alert);
  expectInViewport(retry);
  expectNoHorizontalOverflow(0, aside);
  expectLegible(alert);
  expectLegible(retry);
  expectHittable(retry, hitMin);
  // Visible Retry text aligns optically with the error text above it while staying inside the panel.
  expect(
    Math.abs(
      contentsRange(retry).getBoundingClientRect().left -
        contentsRange(alert).getBoundingClientRect().left,
    ),
  ).toBeLessThanOrEqual(1.5);
  expect(box(retry).left).toBeGreaterThanOrEqual(box(aside).left);

  if (desktopMode) {
    await hover(retry);
    await expect.poll(() => styleOf(retry).borderTopColor).not.toBe("rgba(0, 0, 0, 0)");
    expectLegible(retry);
  }

  await tabFrom(page.getByRole("button", { name: "Close Files" }));
  expectVisibleFocus(retry);
  await userEvent.keyboard("{Enter}");
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(aside);
  view.rerender(frame(false));
  await userEvent.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
}

type Theme = (typeof themes)[number];
type Viewport = { width: number; height?: number; touch?: boolean };
const desktop = { width: 1280 };
const phone = { width: 390, height: 844, touch: true };
const compact = { ...phone, height: 800 };
const copyPhone = { ...phone, width: 402, height: 674 };

type Probe = () => void | Promise<void>;
function specimen(surface: string, run: Probe, theme: Theme, viewport: Viewport) {
  return { surface, run, theme, ...viewport };
}
function bothWidths(surface: string, run: Probe, theme: Theme) {
  return [desktop, phone].map((viewport) => specimen(surface, run, theme, viewport));
}

const specimens = [
  ...themes.flatMap((theme) => [
    specimen("single-line touch copy", touchCopy, theme, copyPhone),
    specimen("desktop copy hover and focus", desktopCopy, theme, desktop),
    ...[360, 402].map((width) =>
      specimen("single-row header rail", mobileRail, theme, { ...copyPhone, width }),
    ),
    specimen("composer quote text and focus", () => quoteAlignment(theme), theme, {
      width: 1200,
      height: 640,
    }),
    ...bothWidths("queued draft conflict geometry and focus", queuedConflictGeometry, theme),
    ...bothWidths("unconfirmed report attached to its row", uncertainDeliveryGeometry, theme),
    ...bothWidths("queued Steer geometry and contrast", queuedSteerGeometry, theme),
    ...bothWidths("scheduled messages popover", scheduleGeometry, theme),
    specimen(
      "queued narrow draft conflict without header reflow",
      queuedNarrowConflictGeometry,
      theme,
      phone,
    ),
    ...bothWidths("Bash timeout inline metadata", bashTimeoutMetadata, theme),
    specimen("transcript name and text palette", transcriptPalette, theme, desktop),
    specimen("active sidebar cue and action", activeSidebar, theme, desktop),
    ...bothWidths("sidebar disclosure motion and access", sidebarRevealGeometry, theme),
    ...bothWidths("sidebar Gemini pool row geometry and contrast", geminiPoolRowGeometry, theme),
    specimen("companion Pin enabled and disabled", disabledPin, theme, { width: 1000 }),
    ...bothWidths("Files panel lazy fallback loading and error", filesFallbackGeometry, theme),
  ]),
  specimen("tablet touch copy", touchCopy, "light", { ...copyPhone, width: 1024, height: 768 }),
  specimen("wrapped image path", wrappedImageCopy, "dark", { ...copyPhone, width: 360 }),
  ...bothWidths("sticky code and diagram controls", stickyCopy, "dark"),
  specimen("desktop sealed header", desktopRail, "dark", desktop),
  specimen("transcript status and disclosure in reduced motion", reducedMotion, "dark", compact),
  ...[390, 320].map((width) =>
    specimen("composer Stop with touch and keyboard", narrowStop, "light", { ...phone, width }),
  ),
  specimen("collapsed Agents card Stop after scrolling", compactCardStop, "dark", compact),
  specimen("composer Stop hover and keyboard", desktopStop, "dark", desktop),
];

it.each(specimens)(
  "$surface at $width px in $theme",
  async ({ width, height = 800, theme, touch, run }) => {
    await page.viewport(width, height);
    applyTheme(theme);
    if (touch) await emulateTouch(true);
    await run();
  },
);

it("keeps transcript attachment bounds on desktop and compact viewports", async () => {
  const images = [
    [960, 480],
    [480, 960],
  ].map(([width, height]) => ({
    name: `Attachment ${width}`,
    url: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`)}`,
  }));
  const row = message("attachment", { kind: "user", agentId: null, images });
  const { container } = render(<MessageItem msg={row} agents={[]} />);
  const attachments = [...container.querySelectorAll<HTMLImageElement>(".msg-images img")];
  await Promise.all(attachments.map((image) => image.decode()));
  for (const [width, height, maxWidth, maxHeight] of [
    [1280, 844, 300, 200],
    [390, 844, 200, 150],
    [1280, 480, 200, 150],
  ]) {
    await page.viewport(width, height);
    expect(attachments.map((image) => [box(image).width, box(image).height])).toEqual([
      [maxWidth, maxWidth / 2],
      [maxHeight / 2, maxHeight],
    ]);
  }
});
