// Exercise the seeded Demo and the client Replay Demo against a real loopback
// server and the production bundle. Usage: npm run bench:demo -- [--json] [--rebuild]

import { strictEqual } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import type { Browser, Locator } from "playwright";
import type { Server } from "../../service/src/server/server";
import { loadWorkspaceMessages } from "../../service/src/workspace/state";
import {
  browserViewport,
  ensureWebviewBuilt,
  launchChromium,
  loopbackOrigin,
  mb,
  onShutdownSignal,
  openProfilePage,
  removeTempDir,
  round,
  sampleCdpMemory,
  startLoopbackServer,
  verifyPortClosed,
} from "./browser-harness";
import { isScriptMain } from "./script-paths.mjs";
import { seedDemo } from "./seed-demo";

export interface DemoSuiteOptions {
  afterSeed?: (instance: ReturnType<typeof seedDemo>) => void;
  rebuildWebview?: boolean;
  switchRounds?: number;
  quiet?: boolean;
}

export type ServerMemorySample = ReturnType<typeof sampleServerMemory>;
export type DemoSuiteResult = Awaited<ReturnType<typeof runDemoBrowserSuite>>;
export type DemoBenchmarkMetrics = DemoSuiteResult["metrics"];
export type ReplayBenchmarkStats = DemoBenchmarkMetrics["replay"];

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function sampleServerMemory() {
  const mem = process.memoryUsage();
  return { rssMb: mb(mem.rss), heapUsedMb: mb(mem.heapUsed), heapTotalMb: mb(mem.heapTotal) };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Demo E2E assertion failed: ${message}`);
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let activeTeardown: (() => Promise<void>) | null = null;

export async function runDemoBrowserSuite(options: DemoSuiteOptions = {}) {
  ensureWebviewBuilt(options.rebuildWebview, options.quiet);
  const suiteStarted = performance.now();

  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "yaat-demo-e2e-")));
  let server: Server | undefined;
  let port: number | undefined;
  let browser: Browser | undefined;
  let portClosed = false;

  let teardownPromise: Promise<void> | null = null;
  const teardown = (): Promise<void> => {
    if (teardownPromise) return teardownPromise;
    teardownPromise = (async () => {
      for (const resource of [browser, server])
        if (resource) await withTimeout(resource.close(), 10_000).catch(() => {});
      if (port !== undefined) {
        portClosed = await verifyPortClosed(port);
      }
      removeTempDir(tmpDir);
    })();
    return teardownPromise;
  };
  activeTeardown = teardown;

  const run = async () => {
    const tSeed = performance.now();
    const seeded = seedDemo(tmpDir, { quiet: true, writeConfig: true });
    const seedMs = round(performance.now() - tSeed);
    options.afterSeed?.(seeded);

    const tServer = performance.now();
    server = await startLoopbackServer(tmpDir);
    port = await server.listening;
    const serverStartMs = round(performance.now() - tServer);

    browser = await launchChromium();
    const context = await browser.newContext({
      viewport: browserViewport,
      permissions: ["clipboard-read", "clipboard-write"],
      colorScheme: "light",
    });
    const { page, cdp, consoleErrors, pageErrors } = await openProfilePage(context);

    const journeysVerified: string[] = [];
    const visible = (locator: Locator, timeout = 5_000) => locator.waitFor({ timeout });
    const hidden = (locator: Locator, timeout = 5_000) =>
      locator.waitFor({ state: "hidden", timeout });
    const panel = page.getByRole("complementary", { name: /^(Files|Changes)$/ });
    const files = panel.locator(".files-panel");
    const closeSidePanel = () => panel.getByRole("button", { name: /^Close / }).click();
    const lead = page.locator(".ws-group-project .ws-group-label", { hasText: "agent-team" });
    const worker = (name: string) => page.locator(".task-item", { hasText: name });
    const transcript = (marker: string) =>
      visible(page.locator(".messages", { hasText: marker }), 10_000);

    // ---- Journey 1: Initial hydration, sidebar tree, git indicators, archives, search ----
    const tHydrate = performance.now();
    await page.goto(`${loopbackOrigin(port)}/?debug=1&demoPace=raf`, {
      waitUntil: "domcontentloaded",
    });
    await visible(lead, 15_000);
    await visible(worker("mobile panels"), 10_000);
    await visible(page.locator(".system-status-grid"), 10_000);
    await visible(page.locator(".quota-panel"), 10_000);
    const hydrationMs = round(performance.now() - tHydrate);

    for (const name of ["mobile panels", "wake-up time", "readme"]) {
      assert(await worker(name).isVisible(), `Sidebar should list worker "${name}"`);
    }

    await page.locator(".search-bar").click();
    const suggestions = page.getByRole("option");
    await visible(suggestions.filter({ hasText: "基本准确，两处过时" }));
    const preview = page.getByRole("region", { name: "Result preview" });
    await visible(preview.getByText("README 里的部署一节还准确吗？"));
    await page.keyboard.press("ArrowDown");
    await visible(preview.getByText(/唤醒时间用 CLI/));
    await page.keyboard.press("Escape");
    await transcript("分成两件事");

    const archive = page.getByRole("button", { name: "Archived", exact: true });
    await archive.click();
    const archiveFilter = page.getByRole("searchbox", { name: "Filter archive" });
    const routes = page.getByRole("button", { name: "Open archived file routes" });
    const archivedPast = page.getByRole("button", { name: "Open archived parser crash" });
    const deleteAll = page.getByRole("button", {
      name: "Delete all archived sessions in agent-team",
    });
    await visible(routes);
    await archiveFilter.fill("parser");
    await hidden(routes);
    await hidden(deleteAll);
    await hidden(page.getByRole("button", { name: "Close archived", exact: true }));
    await page.getByRole("button", { name: "Clear filter" }).click();
    await visible(routes);
    strictEqual(await archiveFilter.inputValue(), "");
    await deleteAll.click();
    const purge = page.getByRole("dialog", { name: "Delete archived sessions in agent-team?" });
    await visible(purge.getByRole("button", { name: "Delete 2 sessions" }));
    await purge.getByRole("button", { name: "Cancel" }).click();
    await archive.click();
    await archiveFilter.fill("parser");
    const deleteMatch = page.getByRole("button", { name: "Delete 1 match…", exact: true });
    await deleteMatch.click();
    const filtered = page.getByRole("dialog", { name: "Delete 1 archived session?" });
    await visible(filtered.getByText(/“parser” in agent-team/));
    await filtered.getByRole("button", { name: "Cancel" }).click();
    await archive.click();
    await visible(archivedPast);
    await archiveFilter.fill("routes");
    await hidden(archivedPast);
    await deleteMatch.click();
    await visible(filtered.getByText(/“routes” in agent-team/));
    await filtered.getByRole("button", { name: "Delete 1 match", exact: true }).click();
    await archive.click();
    await visible(archiveFilter);
    await hidden(routes);
    await visible(archivedPast);
    await archivedPast.click();
    await transcript("TemplateResolver::resolve");
    await visible(worker("parser crash"));

    for (const { label, file, line } of seeded.fileLinks) {
      const [response] = await Promise.all([
        page.waitForResponse(
          (r) => {
            const url = new URL(r.url());
            return (
              url.pathname === "/api/file" &&
              r.request().method() === "GET" &&
              url.searchParams.get("ws") === seeded.workspaces.past &&
              path.normalize(url.searchParams.get("path") ?? "") === file
            );
          },
          { timeout: 10_000 },
        ),
        page.locator(".messages .file-ref", { hasText: label }).click({ timeout: 5_000 }),
      ]);
      assert(response.ok(), `File preview returned ${response.status()} for ${label}`);
      const marker = fs.readFileSync(file, "utf8").split("\n")[line - 1];
      const code = files.locator(".code-text", { hasText: marker });
      await code.waitFor();
      assert(
        (await code.textContent())?.split("\n")[line - 1] === marker,
        `Missing ${label} target line`,
      );
      await files.locator(".code-view .code-mark").waitFor();
      await closeSidePanel();
    }
    journeysVerified.push("archived-reply-file-links");

    // Search from the lead so opening an archived hit must switch transcripts.
    await lead.click();
    await transcript("分成两件事");
    await page.locator(".search-bar").click();
    const searchInput = page.getByRole("combobox", { name: "Sessions, files, code…" });
    const query = "TemplateResolver";
    await searchInput.fill(query);
    const searchHit = page.getByRole("option").filter({ hasText: "parser crash" }).first();
    await visible(searchHit.getByRole("img", { name: "Ayanami" }), 10_000);
    await searchHit.click({ timeout: 10_000 });
    await page.keyboard.press("Enter");
    await transcript("TemplateResolver::resolve");
    await hidden(searchInput);
    await page.waitForFunction((needle) => {
      const current = CSS.highlights.get("search-current")?.values().next().value;
      return current instanceof Range && current.toString() === needle;
    }, query);
    await hidden(searchHit);
    await lead.click();
    await transcript("分成两件事");
    await hidden(worker("parser crash"));
    journeysVerified.push("hydration-sidebar-archive-search");

    // ---- Journey 2: Workspace switching latency + message history rendering ----
    const switchTargets = [
      { target: worker("mobile panels"), marker: "sheet 头部已经改好" },
      { target: worker("wake-up time"), marker: "noteSchedule" },
      { target: worker("readme"), marker: "deploy-deferred.sh" },
      { target: lead, marker: "分成两件事" },
    ];
    const workspaceSwitchSamplesMs: number[] = [];
    const switchRounds = options.switchRounds ?? 2;
    for (let r = 0; r < switchRounds; r++) {
      for (const { target, marker } of switchTargets) {
        const t0 = performance.now();
        await target.click();
        await transcript(marker);
        workspaceSwitchSamplesMs.push(round(performance.now() - t0));
      }
    }

    // Verify rich message elements on lead (file link, tool calls, subagent card).
    assert(
      (await page.locator(".messages .file-ref").count()) > 0,
      "Lead workspace should render clickable file reference links",
    );
    assert(
      await page
        .locator(".messages", { hasText: "Find where the wake-up time is computed" })
        .isVisible(),
      "Lead workspace should render Explore subagent card",
    );

    // Row actions target the chosen worker. Only opening Changes should leave the lead.
    const mobile = worker("mobile panels");
    const actionsForMobile = mobile.getByRole("button", { name: "Actions for mobile panels" });
    await mobile.click({ button: "right" });
    await page.getByRole("button", { name: "Search in session", exact: true }).click();
    await visible(
      page.getByRole("button", { name: "Choose session" }).filter({ hasText: "mobile panels" }),
    );
    await searchInput.fill("44px");
    await visible(page.getByRole("option").filter({ hasText: "44px" }).first());
    await page.keyboard.press("Escape");
    await mobile.hover();
    await actionsForMobile.click();
    await page.getByRole("button", { name: "Copy session link" }).click();
    const rowMenu = page.getByRole("region", { name: "Actions for mobile panels" });
    await visible(rowMenu.getByRole("button", { name: "Copied", exact: true }));
    const copied = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    strictEqual(copied.href, `${loopbackOrigin(port)}/?ws=${seeded.workspaces.mobile}`);
    await transcript("分成两件事");
    await rowMenu.getByRole("button", { name: "View changes", exact: true }).click();
    await visible(files.filter({ hasText: "styles.css" }), 10000);
    await closeSidePanel();

    // Verify markdown table, code block, git branch/dirty bar.
    await visible(page.getByRole("cell", { name: "目录行高", exact: true }), 10_000);
    await visible(page.locator(".ws-info-branch", { hasText: "ui/mobile-panels" }), 10_000);
    // Wait for dirty count (modified styles.css + untracked NOTES.md = 2) from real GitScanner.
    await visible(page.locator(".ws-info-branch .git-dirty"), 10_000);

    const workerReply = page.locator(".message-agent", { hasText: "sheet 头部已经改好" });
    const actions = workerReply.locator(".message-actions");
    const messageCopy = actions
      .locator(".btn-quote + .btn-copy-message")
      .and(actions.getByRole("button", { name: "Copy message", exact: true }));
    const clipboard = async () =>
      (await page.evaluate<string>("navigator.clipboard.readText()")).replaceAll("\r\n", "\n");
    const raw = loadWorkspaceMessages(tmpDir, seeded.workspaces.mobile).find((msg) =>
      msg.content.startsWith("sheet 头部已经改好"),
    )?.content;
    const quote = actions.getByRole("button", { name: "Quote this message" });
    const checkDesktopControl = async (host: Locator, button: Locator, previous: Locator) => {
      await host.hover();
      await page.mouse.move(0, 0);
      await previous.focus();
      await page.keyboard.press("Tab");
      await button.and(page.locator(":focus-visible")).waitFor();
    };
    const checkMessageCopy = () => checkDesktopControl(workerReply, messageCopy, quote);
    await checkMessageCopy();
    await page.keyboard.press("Enter");
    await actions.getByRole("button", { name: "Copied", exact: true }).waitFor();
    assert(raw && (await clipboard()) === raw, "Message Copy should preserve raw markdown");

    const copyFrom = async (host: Locator, expected: string, name = "Copy") => {
      await host.getByRole("button", { name, exact: true }).click();
      await host.getByRole("button", { name: "Copied", exact: true }).waitFor();
      strictEqual(await clipboard(), expected);
    };
    const command = "npx vitest run tests/agents-panel.test.tsx tests/files-panel.test.tsx";
    await copyFrom(workerReply.locator(".code-block", { hasText: command }), command);
    const steps = workerReply.locator(".step-group", {
      has: page.getByText("Bash", { exact: true }),
    });
    await steps.getByRole("button", { name: "Expand steps" }).click();
    await steps
      .locator(".trace-collapse-footer")
      .getByRole("button", { name: "Collapse steps" })
      .press("Enter");
    await steps.getByRole("button", { name: "Expand steps" }).and(page.locator(":focus")).waitFor();

    await steps.locator(".trace-collapse-footer").waitFor({ state: "detached" });

    const checkDiagrams = async (touch = false) => {
      for (const [language, renderer, label] of [
        ["mermaid", "mermaid", "Preview"],
        ["dot", "graphviz", "SidePanel"],
      ]) {
        const code = workerReply.locator(`pre:has(code.language-${language})`);
        const block = code.locator("..");
        const preview = block.locator(`:scope > .diagram-preview--${renderer}`);
        const toggle = block.getByRole("button", { name: "Preview diagram", pressed: false });
        const copy = block.getByRole("button", { name: "Copy", exact: true });
        await code.waitFor();
        const source = (await code.textContent())!;
        strictEqual(await code.getAttribute("hidden"), null);
        strictEqual(await toggle.textContent(), "");
        strictEqual(await toggle.getAttribute("title"), "Preview diagram");
        if (touch) {
          await toggle.click();
        } else {
          await checkDesktopControl(block, toggle, copy);
          await page.keyboard.press("Enter");
        }
        await preview.locator("svg text", { hasText: label }).waitFor();
        await code.and(block.locator("pre[hidden]")).waitFor({ state: "attached" });
        const show = block.getByRole("button", { name: "Show code", pressed: true });
        await copyFrom(block, source.replace(/\r?\n$/, ""));
        await show.click();
        await block.locator(":scope > .diagram-preview").waitFor({ state: "detached" });
        await code.waitFor();
        strictEqual(await code.getAttribute("hidden"), null);
        strictEqual(await code.textContent(), source, `${language} restored source`);
      }
    };
    await checkDiagrams();

    const selectTheme = async (name: "Light" | "Dark") => {
      await page.getByRole("button", { name: "Appearance", exact: true }).click();
      const theme = page.getByRole("group", { name: "Theme" });
      await theme.getByRole("button", { name, exact: true }).click();
      await theme.getByRole("button", { name, pressed: true }).waitFor();
      await page.keyboard.press("Escape");
    };
    await selectTheme("Dark");
    await checkMessageCopy();
    await selectTheme("Light");
    strictEqual(await page.locator("html").getAttribute("data-theme"), "light");
    await workerReply.waitFor();

    // Check wake-up time branch + ahead indicator from real GitScanner.
    await worker("wake-up time").click();
    await visible(page.locator(".ws-info-branch", { hasText: "fix/wake-time" }), 10_000);
    await visible(page.locator(".ws-info-branch .git-ahead"), 10_000);
    journeysVerified.push("workspace-switch-history-git-indicators");

    // ---- Journey 3: Side panels (Files, Preview, Git Changes Diff, Agents/Tasks) ----
    await worker("mobile panels").click();
    await visible(workerReply, 10_000);

    // Files browser + preview.
    await page.locator('nav.side-rail button[aria-label="Files"]').click();
    const packageFile = files.locator(".dir-entry", { hasText: "package.json" });
    await packageFile.click({ timeout: 10_000 });
    await visible(files.locator("pre.code-text"), 10_000);

    await worker("wake-up time").click();
    await packageFile.waitFor();
    await worker("mobile panels").click();
    await visible(files.locator("pre.code-text"), 10_000);
    assert(
      (await files.innerText()).includes("package.json"),
      "Expected the restored package.json preview",
    );

    await copyFrom(files, path.join(seeded.worktrees.mobilePanels, "package.json"), "Copy path");

    // The Files panel remembers its last path across rail switches.
    await files.getByTitle("Parent folder").click();

    // A binary change and a nested change in the scratch worktree keep folder
    // disclosure observable while navigating between a diff and Files.
    fs.appendFileSync(
      path.join(seeded.worktrees.mobilePanels, "docs", "ARCHITECTURE.md"),
      "\nDemo change\n",
    );
    const binary = "webview/public/icons/icon-192.png";
    fs.unlinkSync(path.join(seeded.worktrees.mobilePanels, binary));
    await files.getByTitle("Changes against the base branch").click();
    assert(
      (await files.getByTitle(binary, { exact: true }).innerText()).includes("binary"),
      "Deleted binary file lost its label",
    );
    await visible(files.filter({ hasText: "styles.css" }), 10_000);
    await visible(files.filter({ hasText: "NOTES.md" }), 10_000);
    const folder = files.getByTitle("docs", { exact: true });
    await folder.click();
    await files.getByTitle("docs/ARCHITECTURE.md").waitFor({ state: "detached" });
    await files.locator(".change-entry", { hasText: "styles.css" }).click();
    await visible(files.filter({ hasText: "sheet header: 44px touch targets" }), 10_000);

    await files.getByTitle("All changes").click();
    strictEqual(await folder.getAttribute("aria-expanded"), "false");
    await files.getByTitle("Files", { exact: true }).click();
    await files.getByTitle("Changes against the base branch").click();
    strictEqual(await folder.getAttribute("aria-expanded"), "false");
    await files.getByTitle("NOTES.md", { exact: true }).click();
    await files.locator(".diff-add", { hasText: "# Mobile panels" }).waitFor();
    await files.getByTitle("All changes").click();
    await files.getByTitle("Files", { exact: true }).click();
    await packageFile.waitFor();
    const fresh = "Fresh on-disk Demo change";
    fs.writeFileSync(path.join(seeded.worktrees.mobilePanels, "fresh.txt"), `${fresh}\n`);
    await page.getByRole("button", { name: "Changes", exact: true }).click();
    await files.getByTitle("fresh.txt", { exact: true }).click();
    await files.locator(".diff-add", { hasText: fresh }).waitFor();
    await copyFrom(
      files,
      path.join(seeded.worktrees.mobilePanels, "fresh.txt").split(path.sep).join("/"),
      "Copy path",
    );

    await files.getByTitle("Open the file").click();
    await visible(
      page
        .getByRole("complementary", { name: "Files", exact: true })
        .locator(".code-text", { hasText: fresh }),
      10_000,
    );
    await page.getByRole("button", { name: "Changes", exact: true }).click();
    const wakeDiff = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname.endsWith("/api/diff") && url.searchParams.get("ws") === seeded.workspaces.wake
      );
    });
    await worker("wake-up time").click();
    strictEqual((await wakeDiff).ok(), true);

    // Agents panel from Lead (project overview: sessions, models, effort, context, quota/system).
    await lead.click();
    await page.getByRole("button", { name: "Agents and sessions" }).click();
    const agents = page.getByRole("dialog", { name: "Agents", exact: true });
    await visible(agents, 10_000);
    const mobileCard = agents.getByRole("region", { name: "mobile panels", exact: true });
    await visible(mobileCard);
    await mobileCard.getByRole("button", { name: "Unfold mobile panels" }).click();
    await visible(mobileCard.getByRole("combobox", { name: /'s model$/ }));
    await agents.getByRole("button", { name: "Close Agents" }).click();
    await visible(panel);
    await closeSidePanel();
    await hidden(panel);
    journeysVerified.push("side-panels-files-diff-agents");

    // ---- Journey 4: Board view (Objectives graph, detail drawer, Issues, Notes) ----
    const tBoard = performance.now();
    await page.getByRole("button", { name: "Objectives of agent-team", exact: true }).click();
    const board = page.getByRole("dialog", { name: /^agent-team (objectives|issues|notes)$/ });
    const card = (name: string) => board.locator(".bp-card", { hasText: name });
    const phoneCard = card("Panels on phones");
    await visible(phoneCard, 10_000);
    const boardOpenMs = round(performance.now() - tBoard);

    const boardButton = (group: string, name: string | RegExp) =>
      board.getByRole("group", { name: group, exact: true }).getByRole("button", { name });
    await boardButton("View", "Dependencies").click();
    await visible(board.locator("svg").first());
    await visible(board.locator(".bp-node", { hasText: "Preview deploys per branch" }));

    await boardButton("View", "List").click();
    const active = boardButton("Status", /^Active\b/);
    await active.click();
    await visible(card("Search in the Files panel"));
    await hidden(phoneCard);
    await active.click();
    await phoneCard.click();
    const phoneDetail = board.getByRole("complementary", { name: "Panels on phones", exact: true });
    await visible(phoneDetail.getByText("44px touch targets in the sheet header"));
    await visible(phoneDetail.getByText("Swipe down to close the sheet?"));
    await phoneDetail.getByRole("button", { name: "Close details" }).click();

    await boardButton("Show", /^Issues/).click();
    const row = (id: string) => board.locator(".bi-row", { hasText: id });
    await visible(row("04-12#1"));
    await visible(row("04-12#2"));
    const openIssues = boardButton("State", /^Open/);
    await openIssues.click();
    await hidden(row("04-12#1"));
    await openIssues.click();
    await row("04-12#1").click();
    await visible(board.getByRole("complementary", { name: "Issue 04-12#1" }));

    await boardButton("Show", /^Notes\b/).click();
    await board.getByRole("treeitem", { name: "architecture.md" }).click();
    await visible(board.getByRole("heading", { name: "Architecture Notes" }));
    await board.getByRole("treeitem", { name: "mobile-spec.md" }).click();
    await visible(board.getByRole("heading", { name: "Mobile Panels Spec" }));
    await board.getByRole("button", { name: "Close", exact: true }).click();
    await hidden(board);
    journeysVerified.push("board-objectives-graph-issues-notes");

    // ---- Journey 5: Workspace 🎬 Replay Demo — Desktop (1280x800) & Mobile (390x844) ----
    const clientBeforeReplay = await sampleCdpMemory(cdp);
    const serverBeforeReplay = sampleServerMemory();

    await page.getByRole("button", { name: "Replay demo", exact: true }).click();

    await page.waitForURL((url) => url.searchParams.get("ws") === "replay-demo", {
      timeout: 10_000,
    });

    // Wait for all replay frames to finish streaming through the live client pipeline.
    await page.waitForFunction("Boolean(window.__yaatDemoReplay?.done)", undefined, {
      timeout: 30_000,
    });

    const rawReplay = await page.evaluate<{
      totalFrames: number;
      dispatchedFrames: number;
      durationMs: number;
      framesPerSec: number;
      p50CommitMs: number;
      p95CommitMs: number;
      maxCommitMs: number;
    } | null>(
      "window.__yaatDemoReplay && (({ totalFrames, dispatchedFrames, durationMs, framesPerSec, p50CommitMs, p95CommitMs, maxCommitMs }) => ({ totalFrames, dispatchedFrames, durationMs, framesPerSec, p50CommitMs, p95CommitMs, maxCommitMs }))(window.__yaatDemoReplay)",
    );
    assert(
      rawReplay && rawReplay.dispatchedFrames === rawReplay.totalFrames,
      "Replay did not finish all frames",
    );
    const replayStats = {
      ...rawReplay,
      durationMs: round(rawReplay.durationMs, 2),
      framesPerSec: round(rawReplay.framesPerSec, 1),
      p50CommitMs: round(rawReplay.p50CommitMs, 2),
      p95CommitMs: round(rawReplay.p95CommitMs, 2),
      maxCommitMs: round(rawReplay.maxCommitMs, 2),
    };

    // Standalone replay sessions live in the archive shelf.
    const oldExperiment = page.getByRole("button", { name: "Open archived old-experiment" });
    await archive.click({ timeout: 5_000 });
    await visible(oldExperiment);
    await hidden(archivedPast);
    await page
      .getByRole("group", { name: "Archive type" })
      .getByRole("button", { name: /^All / })
      .click();
    await visible(archivedPast);
    await archive.click({ timeout: 5_000 });
    await hidden(oldExperiment);

    for (const marker of [
      "Markdown torture test",
      "多智能体编排面板",
      "session expired — message ends in the error state",
      "The fixtures cover the waiting, thinking, and tool phases.",
    ]) {
      await visible(page.locator(".messages", { hasText: marker }));
    }

    // Exercise subagent Cancel on the still-running "Watch CI for regressions" subagent.
    const running = page.locator(".subagent-item", { hasText: "Watch CI for regressions" });
    const cancelBtn = running.getByRole("button", { name: "Cancel", exact: true });
    await visible(cancelBtn);
    await cancelBtn.click();
    await hidden(cancelBtn);
    await running.getByTitle("stopped", { exact: true }).waitFor();
    await running.and(page.locator(".subagent-stopped")).waitFor();
    await page
      .locator("#msg-demo-layout-turn")
      .getByText(/The fixtures cover the waiting, thinking, and tool phases/)
      .waitFor();
    await page.getByRole("button", { name: /^Jump to quoted message from Demo:/ }).click();
    await page.locator("#msg-demo-msg-1.message-highlight").waitFor();

    const clientAfterReplay = await sampleCdpMemory(cdp);
    const serverAfterReplay = sampleServerMemory();

    // Mobile viewport check (390x844): Replay Demo + mobile sidebar drawer + seeded worker.
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneSearch = page.getByRole("button", { name: /^Search and switch/ });
    await visible(phoneSearch);
    await phoneSearch.click();
    await page
      .getByRole("dialog", { name: "Command palette" })
      .getByRole("button", { name: "Workspaces", exact: true })
      .click();
    await visible(page.locator(".sidebar-title", { hasText: "Workspaces" }));
    await worker("mobile panels").click();
    await visible(workerReply, 10_000);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    assert(await page.evaluate('matchMedia("(hover: none)").matches'), "Expected touch controls");
    await checkDiagrams(true);

    const phonePanels = page.getByRole("navigation", { name: "Panels" });
    await phonePanels
      .getByRole("button", { name: "Changes", exact: true })
      .filter({ hasText: "ui/mobile-panels" })
      .click();
    await visible(files.filter({ hasText: "styles.css" }), 10_000);
    await closeSidePanel();
    await phonePanels.getByRole("button", { name: "More panels" }).click();
    const more = phonePanels.getByRole("group", { name: "More panels" });
    await visible(more.getByRole("button", { name: "Objectives of agent-team" }));
    await more.getByRole("button", { name: "Files", exact: true }).click();
    await visible(page.getByRole("complementary", { name: "Files", exact: true }));
    await closeSidePanel();
    journeysVerified.push("replay-demo-cancel-desktop-and-mobile");
    return {
      metrics: {
        seedMs,
        serverStartMs,
        hydrationMs,
        workspaceSwitchSamplesMs,
        workspaceSwitchP50Ms: round(percentile(workspaceSwitchSamplesMs, 50)),
        workspaceSwitchP95Ms: round(percentile(workspaceSwitchSamplesMs, 95)),
        workspaceSwitchMaxMs: round(Math.max(0, ...workspaceSwitchSamplesMs)),
        boardOpenMs,
        replay: replayStats,
        clientBeforeReplay,
        clientAfterReplay,
        clientHeapDeltaMb: round(clientAfterReplay.jsHeapUsedMb - clientBeforeReplay.jsHeapUsedMb),
        clientDomNodesDelta: clientAfterReplay.domNodes - clientBeforeReplay.domNodes,
        serverBeforeReplay,
        serverAfterReplay,
      },
      consoleErrors,
      pageErrors,
      journeysVerified,
    };
  };

  let outcome;
  try {
    outcome = await run();
  } finally {
    await teardown();
    if (activeTeardown === teardown) activeTeardown = null;
  }
  return {
    ...outcome,
    metrics: { ...outcome.metrics, totalDurationMs: round(performance.now() - suiteStarted) },
    portClosed,
  };
}

export function formatBenchmarkTable(result: DemoSuiteResult): string {
  const m = result.metrics;
  const rows: Array<[string, string]> = [
    ["Demo seed (git clone + worktrees + board)", `${m.seedMs.toFixed(1)} ms`],
    ["Server boot (real Server + HostRegistry)", `${m.serverStartMs.toFixed(1)} ms`],
    ["Initial hydration / ready latency", `${m.hydrationMs.toFixed(1)} ms`],
    [
      `Workspace switch p50 / p95 / max (n=${m.workspaceSwitchSamplesMs.length})`,
      `${m.workspaceSwitchP50Ms.toFixed(1)} / ${m.workspaceSwitchP95Ms.toFixed(1)} / ${m.workspaceSwitchMaxMs.toFixed(1)} ms`,
    ],
    ["Board view open latency", `${m.boardOpenMs.toFixed(1)} ms`],
    [
      `Replay Demo throughput (${m.replay.dispatchedFrames} frames)`,
      `${m.replay.framesPerSec.toFixed(1)} frames/s (${m.replay.durationMs.toFixed(1)} ms)`,
    ],
    [
      "Replay Demo frame commit p50 / p95 / max",
      `${m.replay.p50CommitMs.toFixed(1)} / ${m.replay.p95CommitMs.toFixed(1)} / ${m.replay.maxCommitMs.toFixed(1)} ms`,
    ],
    [
      "Client JS Heap used (before -> after)",
      `${m.clientBeforeReplay.jsHeapUsedMb.toFixed(2)} -> ${m.clientAfterReplay.jsHeapUsedMb.toFixed(2)} MB (Δ ${m.clientHeapDeltaMb >= 0 ? "+" : ""}${m.clientHeapDeltaMb.toFixed(2)} MB)`,
    ],
    [
      "Client DOM nodes (before -> after)",
      `${m.clientBeforeReplay.domNodes} -> ${m.clientAfterReplay.domNodes} (Δ ${m.clientDomNodesDelta >= 0 ? "+" : ""}${m.clientDomNodesDelta})`,
    ],
    [
      "Server RSS / Heap (active demo)",
      `${m.serverAfterReplay.rssMb.toFixed(2)} MB RSS / ${m.serverAfterReplay.heapUsedMb.toFixed(2)} MB Heap`,
    ],
    [
      "Console errors / Page errors",
      `${result.consoleErrors.length} / ${result.pageErrors.length}`,
    ],
    ["Total end-to-end suite duration", `${(m.totalDurationMs / 1000).toFixed(2)} s`],
  ];
  const labelWidth = Math.max(...rows.map(([k]) => k.length));
  const valueWidth = Math.max(...rows.map(([, v]) => v.length));
  const sep = `+-${"-".repeat(labelWidth)}-+-${"-".repeat(valueWidth)}-+`;
  const lines = [
    sep,
    `| ${"YAAT Demo E2E + Performance Benchmark".padEnd(labelWidth)} | ${"Measured".padEnd(valueWidth)} |`,
    sep,
    ...rows.map(([k, v]) => `| ${k.padEnd(labelWidth)} | ${v.padEnd(valueWidth)} |`),
    sep,
  ];
  return lines.join("\n");
}

if (isScriptMain("bench-demo.ts")) {
  const jsonOnly = process.argv.includes("--json");
  const rebuildWebview = process.argv.includes("--rebuild");
  const rawLog = console.log.bind(console);
  if (jsonOnly) {
    console.log = (...args: unknown[]) => console.error(...args);
  }
  let exiting = false;
  onShutdownSignal((sig) => {
    if (exiting) return;
    exiting = true;
    const code = sig === "SIGINT" ? 130 : 143;
    const finish = () => process.exit(code);
    if (activeTeardown) {
      void activeTeardown().finally(finish);
    } else {
      finish();
    }
  });

  runDemoBrowserSuite({ rebuildWebview, quiet: jsonOnly })
    .then((result) => {
      if (jsonOnly) {
        rawLog(JSON.stringify(result, null, 2));
      } else {
        rawLog(formatBenchmarkTable(result));
        rawLog("\nJSON summary:");
        rawLog(JSON.stringify(result.metrics));
      }
      if (result.consoleErrors.length > 0 || result.pageErrors.length > 0 || !result.portClosed) {
        console.error("Demo benchmark finished with errors:", {
          consoleErrors: result.consoleErrors,
          pageErrors: result.pageErrors,
          portClosed: result.portClosed,
        });
        process.exit(1);
      }
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
