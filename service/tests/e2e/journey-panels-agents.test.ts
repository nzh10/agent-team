import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { recordUsage } from "../../src/usage/ledger";
import { runDemoJourney } from "./demo-journey-harness";

const options = { viewport: { width: 1280, height: 800 }, timeout: 8_000 };

it("loads saved Usage and opens the seeded workspace from Top sessions", async () => {
  await runDemoJourney(
    "yaat-usage-",
    options,
    async (page, { origin }) => {
      await page.goto(origin);
      for (const reload of [false, true]) {
        if (reload) await page.reload();
        await page.getByRole("button", { name: "Usage", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Usage" });
        await Promise.all([
          page.waitForResponse(
            (res) =>
              new URL(res.url()).pathname === "/api/usage/overview" &&
              new URL(res.url()).searchParams.get("range") === "30d",
          ),
          dialog.getByText("Top sessions", { exact: true }).waitFor(),
        ]);
        const leadRow = dialog.getByRole("button", { name: /agent-team/ });
        await leadRow.waitFor();
        await expect.poll(() => leadRow.textContent()).toContain("166.7K");
        await leadRow.click();
        await dialog.waitFor({ state: "detached" });
        await page.locator(".ws-group-header.active", { hasText: "agent-team" }).waitFor();
        await page.locator(".messages", { hasText: "面板在大屏上太小了" }).waitFor();
      }
    },
    (dir, seed) =>
      recordUsage(dir, {
        source: "acp",
        unit: "inference",
        id: "70",
        sessionId: "offline-acp",
        workspaceId: seed.workspaces.lead,
        timestamp: Date.now() - 1000,
        model: "offline-acceptance-model-high",
        input: 23325,
        cacheRead: 143166,
        cacheWrite: 0,
        output: 207,
        price: { kind: "unpriced", usd: null },
      }),
  );
}, 45_000);

it("recovers from a real missing file linked by the workspace preview", async () => {
  await runDemoJourney(
    "yaat-missing-file-",
    {
      ...options,
      ignoreConsoleError: (message, origin) => {
        const url = message.location().url;
        return (
          url.startsWith(`${origin}/api/file?`) &&
          /[\\/]missing\.ts$/.test(new URL(url).searchParams.get("path") ?? "") &&
          message.text().includes("404")
        );
      },
    },
    async (page, { origin }) => {
      await page.goto(origin);
      await page.locator(".task-item", { hasText: "mobile panels" }).click();
      await page.locator(".messages", { hasText: "sheet 头部已经改好" }).waitFor();
      await page
        .locator("nav.side-rail")
        .getByRole("button", { name: "Files", exact: true })
        .click();
      const panel = page.locator(".files-panel");
      const entry = (name: string) =>
        panel.locator(".dir-entry-name").getByText(name, { exact: true });
      await panel.getByRole("button", { name: /^journey files\// }).click();
      await entry("broken.md").click();
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) => new URL(res.url()).pathname === "/api/file" && res.url().includes("missing.ts"),
        ),
        panel.getByText("missing.ts:2", { exact: true }).press("Enter"),
      ]);
      expect(response.status()).toBe(404);
      await panel.getByText("No such file or directory").waitFor();
      await panel.getByTitle("Parent folder").click();
      await entry("sample.ts").click();
      await expect
        .poll(() => panel.locator(".code-text").textContent())
        .toBe("const recovered = true;\n");
    },
    (_dir, { worktrees }) => {
      const dir = join(worktrees.mobilePanels, "journey files");
      mkdirSync(dir);
      writeFileSync(join(dir, "broken.md"), "Open [missing.ts:2](missing.ts#L2).\n");
      writeFileSync(join(dir, "sample.ts"), "const recovered = true;\n");
    },
  );
}, 45_000);

it("sets both persisted themes before the app bundle and restores the workspace", async () => {
  await runDemoJourney(
    "yaat-theme-",
    { ...options, colorScheme: "light" },
    async (page, { origin }) => {
      const bundle = "**/assets/index-*.js";
      const bootstrap = async (theme: "light" | "dark") => {
        let release!: () => void;
        let requested!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const blocked = new Promise<void>((resolve) => {
          requested = resolve;
        });
        await page.route(bundle, async (route) => {
          requested();
          await held;
          await route.continue();
        });
        try {
          await page.goto(origin, { waitUntil: "commit" });
          await blocked;
          expect(await page.locator("#root .app").count()).toBe(0);
          expect(
            await page.evaluate(() => [
              document.documentElement.dataset.theme,
              document.documentElement.style.colorScheme,
              document.querySelector('meta[name="theme-color"]')?.getAttribute("content"),
            ]),
          ).toEqual([theme, theme, theme === "dark" ? "#141416" : "#f2f2f2"]);
        } finally {
          release();
          await page.unrouteAll({ behavior: "wait" });
        }
      };
      expect(await (await page.request.get(`${origin}/manifest.webmanifest`)).json()).toMatchObject(
        { theme_color: "#f2f2f2" },
      );
      await bootstrap("light");
      await page.locator(".task-item", { hasText: "mobile panels" }).click();
      const chat = page.locator(".messages", { hasText: "sheet 头部已经改好" });
      for (const choice of ["dark", "light"] as const) {
        await chat.waitFor();
        await page.getByRole("button", { name: "Dark theme" }).click();
        await page.emulateMedia({ colorScheme: choice === "dark" ? "light" : "dark" });
        await bootstrap(choice);
        await chat.waitFor();
        expect(await page.locator("html").getAttribute("data-theme")).toBe(choice);
      }
    },
  );
}, 45_000);
