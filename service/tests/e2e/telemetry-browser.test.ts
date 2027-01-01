import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { TelemetryStore } from "../../src/storage/telemetry";
import { runDemoJourney } from "./demo-journey-harness";

it("does not count opening a chat file link as an explicit Files panel action", async () => {
  await runDemoJourney(
    "yaat-telemetry-",
    { viewport: { width: 1280, height: 800 }, timeout: 10_000 },
    async (page, { origin, seed }) => {
      await page.goto(origin);
      await page.locator(".messages", { hasText: "分成两件事" }).waitFor();
      await page.getByRole("button", { name: "Archived", exact: true }).click();
      await page.getByRole("button", { name: "Open archived parser crash" }).click();
      await page.locator(".messages .file-ref", { hasText: seed.fileLinks[0].label }).click();
      await page.locator(".files-panel .code-view").waitFor();

      await expect
        .poll(
          async () => {
            const response = await fetch(`${origin}/api/telemetry/summary`);
            const report = (await response.json()) as ReturnType<TelemetryStore["summary"]>;
            return report.counts.filter(
              ({ action }) => action === "chat.file_link" || action === "panel.files",
            );
          },
          { timeout: 10_000 },
        )
        .toEqual([{ action: "chat.file_link", layout: "wide", outcome: "trigger", count: 1 }]);
    },
    (dir) => appendFileSync(join(dir, "config.toml"), "\n[telemetry]\nenabled = true\n"),
  );
}, 60_000);

it("records mobile quick switching, ranked results and unsuccessful action searches", async () => {
  await runDemoJourney(
    "yaat-telemetry-search-",
    { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timeout: 10_000 },
    async (page, { origin, seed }) => {
      await page.goto(origin + "/?ws=" + seed.workspaces.solo);
      await page.locator(".messages").first().waitFor();
      const open = page.locator(".mobile-menu-btn");
      const input = page.getByRole("combobox");
      await open.tap();
      const first = page.locator(".palette-quick strong").first();
      const title = await first.innerText();

      await page.locator(".palette-peek button").first().tap();
      await input.waitFor({ state: "hidden" });
      await open.tap();
      await page.getByRole("button", { name: "Actions", exact: true }).tap();
      await input.fill("没有这条命令");
      await page.getByText("No results", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Close palette" }).tap();
      await open.tap();
      // Both halves of the latest exchange match. Peek suppresses the duplicate.
      await input.fill("mobile OR sheet");
      const row = page.getByRole("option").filter({ hasText: "mobile panels" }).first();
      // The total mounts only once results match the query. Narrow layouts hide the count.
      await page.locator(".palette-count").waitFor({ state: "attached" });
      expect(await page.locator(".palette-peek").isVisible()).toBe(false);
      await row.tap();
      await expect
        .poll(
          async () => {
            const response = await fetch(origin + "/api/telemetry/summary");
            const report = (await response.json()) as ReturnType<TelemetryStore["summary"]>;
            return report.searches
              .filter((s) => s.outcome === "cancel" || s.outcome === "activate")
              .map((entry) => ({
                ...entry,
                first: entry.top?.[0],
                previewShown: !!entry.preview,
                timed: typeof entry.ready_ms === "number",
              }))
              .reverse();
          },
          { timeout: 10_000 },
        )
        .toMatchObject([
          {
            layout: "narrow",
            mode: "home",
            query: "",
            via: "peek",
            preview: { title, rank: 1 },
            selected: { kind: "session", title, rank: 1 },
          },
          { mode: "Actions", query: "没有这条命令", results: 0, outcome: "cancel", top: [] },
          {
            mode: "All",
            query: "mobile OR sheet",
            previewShown: false,
            via: "row",
            timed: true,
            first: { title: "mobile panels", rank: 1 },
            selected: { kind: "session", title: "mobile panels", rank: 1 },
          },
        ]);
      await open.tap();
      await page.locator(".palette-status").tap();
      await page.getByRole("dialog", { name: "Usage", exact: true }).waitFor();
    },
    (dir) => appendFileSync(join(dir, "config.toml"), "\n[telemetry]\nenabled = true\n"),
  );
}, 60_000);

it("reads and reuses a remote answer without moving the active draft or transcript", async () => {
  await runDemoJourney(
    "yaat-palette-reader-",
    {
      viewport: { width: 1280, height: 800 },
      timeout: 8000,
      permissions: ["clipboard-read", "clipboard-write"],
      reducedMotion: "reduce",
    },
    async (page, { origin, seed }) => {
      await page.goto(origin + "/?ws=" + seed.workspaces.lead);
      const draft = page.locator("textarea.chat-input");
      await page.locator(".messages", { hasText: "分成两件事" }).waitFor();
      await draft.fill("Keep my draft");
      const scroll = () =>
        page
          .locator(".messages")
          .first()
          .evaluate((el) => el.scrollTop);
      await page
        .locator(".messages")
        .first()
        .evaluate((el) => {
          el.scrollTop = 0;
        });
      const before = await scroll();
      const url = page.url();
      const reader = page.getByRole("region", { name: "Result preview" });
      const search = async () => {
        await page.keyboard.press("Control+k");
        await page.getByRole("combobox").fill("sheet");
        await page
          .getByRole("option", { name: /截图对比过/ })
          .first()
          .click();
        await reader.getByText(/头部按钮至少/).waitFor();
        await reader.getByRole("button", { name: "Next match" }).click();
        expect(await reader.locator("mark.current").innerText()).toBe("sheet");
      };
      await search();
      // A real pointer crosses several other results en route to the action bar.
      const copy = reader.getByRole("button", { name: "Copy", exact: true });
      await page
        .getByRole("option", { name: /截图对比过/ })
        .first()
        .hover();
      const bounds = await copy.boundingBox();
      if (!bounds) throw new Error("Copy not visible");
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, {
        steps: 30,
      });
      expect(await reader.innerText()).toContain("截图对比过");
      await copy.click();
      await reader.getByRole("button", { name: "Copied" }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("两个面板共用");
      await page.keyboard.press("Escape");
      await reader.waitFor({ state: "detached" });
      expect(page.url()).toBe(url);
      expect(await scroll()).toBe(before);
      expect(await draft.inputValue()).toBe("Keep my draft");
      await search();
      await reader.getByRole("button", { name: "Quote to current session" }).click();
      await page.locator(".quote-bar", { hasText: "截图对比过" }).waitFor();
      expect(page.url()).toBe(url);
      expect(await draft.inputValue()).toBe("Keep my draft");
      await expect
        .poll(
          async () => {
            const report = (await (
              await fetch(origin + "/api/telemetry/summary")
            ).json()) as ReturnType<TelemetryStore["summary"]>;
            return report.searches.filter((s) => s.outcome === "activate").map((s) => s.via);
          },
          { timeout: 10000 },
        )
        .toEqual(["quote", "copy"]);
      await page.keyboard.press("Control+k");
      await page.getByRole("combobox").fill("新建会话");
      await page.getByRole("option", { name: "New Session" }).waitFor();
      await page.keyboard.press("Enter");
      const create = page.getByRole("dialog", { name: "New Session" });
      expect(await create.getByLabel("Directory path").inputValue()).toBe(seed.repo);
    },
    (dir) => appendFileSync(join(dir, "config.toml"), "\n[telemetry]\nenabled = true\n"),
  );
}, 60000);

it("answers status queries in place and quotes an active memory with its scope", async () => {
  await runDemoJourney(
    "yaat-search-info-",
    { viewport: { width: 1280, height: 800 }, timeout: 8000, reducedMotion: "reduce" },
    async (page, { origin, seed, server }) => {
      server["quota"].accept({
        provider: "demo-quota",
        observedAt: Date.now(),
        availability: "available",
        groups: [{ name: "Demo", windows: [{ label: "5H", usedPct: 25 }] }],
      });
      server["memory"]!.store.createCard({
        track: "fact",
        content: "Aster notes",
        projectScope: "build-tools",
        scopeCondition: "For local builds",
        durability: "temporary",
      });
      await page.goto(origin + "/?ws=" + seed.workspaces.lead);
      const draft = page.locator("textarea.chat-input");
      await draft.fill("Keep this");
      await page.keyboard.press("Control+k");
      const input = page.getByRole("combobox");
      const reader = page.getByRole("region", { name: "Result preview" });
      await input.fill("额度");
      await reader.getByText("Quota", { exact: true }).waitFor();
      await reader
        .getByText(/% left/)
        .first()
        .waitFor();
      await input.fill("usage");
      await reader.getByText(/Today · .* tokens/).waitFor();
      await input.fill("@agent-team");
      await page.getByText(/pending tasks · .*open issues/).waitFor();
      await input.fill("Aster");
      await reader.getByRole("button", { name: "Open Memory", exact: true }).waitFor();
      await reader.getByText(/For local builds/).waitFor();
      expect.soft(await reader.innerText()).toContain("build-tools");
      await reader.getByRole("button", { name: "Quote to current session" }).click();
      expect.soft(await draft.inputValue()).toContain("build-tools");
      expect(await draft.inputValue()).toMatch(
        /^Keep this[\s\S]*Memory[\s\S]*Aster notes[\s\S]*For local builds/,
      );
    },
    (dir) => appendFileSync(join(dir, "config.toml"), "\n[memory]\nenabled = true\n"),
  );
}, 60000);

it("refreshes a held preview when the dialog reconnects", async () => {
  await runDemoJourney(
    "yaat-search-reconnect-",
    { viewport: { width: 1280, height: 800 }, timeout: 8000, reducedMotion: "reduce" },
    async (page, { origin, seed, server }) => {
      const previews: string[] = [];
      page.on("websocket", (ws) =>
        ws.on("framesent", ({ payload }) => {
          if (typeof payload === "string" && payload.includes('"peek":true'))
            previews.push(payload);
        }),
      );
      await page.goto(origin + "/?ws=" + seed.workspaces.lead);
      await page.locator("textarea.chat-input").fill("Unsent");
      await page.keyboard.press("Control+k");
      await page.getByRole("combobox").fill("截图对比过");
      const reader = page.getByRole("region", { name: "Result preview" });
      await reader.getByText(/头部按钮至少/).waitFor();
      expect(previews).toHaveLength(1);
      server["wsHub"].terminateAll();
      await expect.poll(() => previews.length, { timeout: 8000 }).toBe(2);
      expect(previews[1]).toEqual(previews[0]);
      await reader.getByText(/头部按钮至少/).waitFor();
    },
  );
}, 60000);
