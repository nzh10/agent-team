import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { type AnonCorpus } from "../../../scripts/dev/export-anon-corpus";
import { TRACE_MAX_BYTES, TRACE_MAX_EVENTS } from "../../../shared/subagent-trace";
import { ProjectStore } from "../../src/project/store";
import { PiRpcClient } from "../../src/session/pi-rpc";
import type { Message, WorkspaceState } from "../../src/workspace/types";
import { loadFixture, readRecording, recordingPath, replay } from "../snap/harness";
import { asyncChildTape } from "../snap/async-child-tape";
import { expectEquivalent, stableGeometry, transcriptState } from "./pilot-assertions";
import { pilotBrowser, refreshSession, sandboxAgent, selectSession } from "./pilot-browser";

it("keeps the reading anchor, width and child transcript stable across toggles, switches and reconnect", async () => {
  const corpus = JSON.parse(
    readFileSync(new URL("../corpus/anon-pilot.jsonl", import.meta.url), "utf8"),
  ) as AnonCorpus;
  const name = "pi-subagents-foreground";
  const fixture = await loadFixture("pi", name);
  const projected = await replay("pi", readRecording(recordingPath("pi", name)), fixture);
  // The tape projects through PiSession and Workspace first; the browser loads
  // that result through real persisted history and the production detail fetch.
  const reply = projected.messages.find((m) => m.events?.some((e) => e.kind === "subagent_start"))!;
  const child = reply.events!.find((e) => e.kind === "subagent_start")!.subagent!;
  const cached = corpus.workspaces.at(-1)!.messages[0] as unknown as Message;
  const switches = corpus.telemetry.filter(({ action }) => action === "workspace.switch");

  await pilotBrowser(
    (root) => {
      vi.spyOn(PiRpcClient, "spawn").mockImplementation(() => {
        throw new Error("Unexpected Pi start in archival replay");
      });
      const project = new ProjectStore(root);
      project.save({
        schemaVersion: 2,
        status: "active",
        id: "trace-pilot",
        name: "Trace pilot",
        root,
        createdAt: 1,
        lead: { hostId: "local", workspaceId: "pilot-0" },
        leadWorkspaceId: "pilot-0",
      });
      const directories = new Map<unknown, string>();
      return corpus.workspaces.map(({ metadata, messages }, i) => {
        if (!directories.has(metadata.cwd)) {
          const cwd = join(root, `树 worktree ${directories.size}`);
          mkdirSync(cwd);
          directories.set(metadata.cwd, cwd);
        }
        const cwd = directories.get(metadata.cwd)!;
        const agent = sandboxAgent(root, cwd, `pilot-agent-${i}`);
        const history =
          i === 0
            ? projected.messages
            : i === 1
              ? [
                  {
                    id: "switch-anchor",
                    kind: "user",
                    agentId: null,
                    status: "done",
                    timestamp: 2,
                    content: "Other pilot session",
                  } satisfies Message,
                ]
              : (messages as unknown as Message[]);
        return {
          ...(metadata as unknown as WorkspaceState),
          id: `pilot-${i}`,
          name: i === 0 ? "Trace reader" : i === 1 ? "Switch target" : `Archived ${i}`,
          project: "Trace pilot",
          hostId: "local",
          cwd,
          normalizedCwd: cwd,
          projectLink: { projectId: "trace-pilot", role: i === 0 ? "lead" : "worker" },
          agents: [agent],
          messages: history.map((message) => ({
            ...message,
            agentId: message.agentId ? agent.id : null,
          })),
        };
      });
    },
    async (page, server) => {
      const messages = page.locator(".messages");
      const replyRow = messages.locator(`#msg-${reply.id}`);
      const cards = replyRow.locator(".subagent-item");
      const card = cards.first();
      const openTrace = card.getByRole("button", { name: /^Expand subagent:/ });
      const details = card.locator(
        ":scope > .chat-fold-body > .chat-fold-slice > .subagent-details",
      );
      const closeTrace = details.getByRole("button", { name: "Collapse subagent", exact: true });
      const result = details
        .locator(".subagent-summary")
        .getByText(child.summary!, { exact: true });
      await openTrace.waitFor();
      await page.evaluate("document.fonts.ready.then(() => undefined)");
      const collapsed = await transcriptState(page);
      expect(
        collapsed.rows.flatMap(({ subagents }) => subagents).map(({ status }) => status),
      ).toEqual(["subagent-item subagent-completed", "subagent-item subagent-completed"]);
      const geometry = () => stableGeometry(page, `#msg-${reply.id} .subagent-item`);
      const baseline = await geometry();
      const nodes = () => messages.locator("*").count();
      const collapsedCeiling = await nodes();
      const showTrace = async () => {
        await openTrace.click();
        await result.waitFor();
        expect(await geometry()).toEqual(baseline);
        const window = details.locator(".subagent-trace-page");
        for (const [attribute, limit] of [
          ["entries", TRACE_MAX_EVENTS],
          ["bytes", TRACE_MAX_BYTES],
        ] as const) {
          const count = await window.getAttribute(`data-trace-${attribute}`);
          expect(count).toMatch(/^\d+$/);
          expect(Number(count)).toBeLessThanOrEqual(limit);
        }
        expect(await details.locator("*").count()).toBeLessThanOrEqual(TRACE_MAX_EVENTS * 7 + 32);
        return details.innerText();
      };
      const wasStored = () =>
        server["registry"]
          .root("pilot-0")!
          .getMessages()
          .find((m) => m.id === reply.id)!.events;
      const stored = structuredClone(wasStored());

      const detailText = await showTrace();
      for (const _ of switches.slice(0, 2)) {
        await closeTrace.click();
        await details.waitFor({ state: "detached" });
        expect(await geometry()).toEqual(baseline);
        expect(await nodes()).toBeLessThanOrEqual(collapsedCeiling);
        await selectSession(page, "Switch target");
        await messages.getByText("Other pilot session", { exact: true }).waitFor();
        expect(await messages.locator(".subagent-item").count()).toBe(0);
        await page.locator(".ws-group-project").getByText("Trace pilot", { exact: true }).click();
        await expectEquivalent(page, collapsed);
        expect(await showTrace()).toBe(detailText);
      }

      const reconnect = page.waitForEvent("websocket");
      for (const socket of server["wss"].clients) socket.close(1000, "Pilot reconnect");
      const socket = await reconnect;
      await socket.waitForEvent("framereceived", {
        predicate: ({ payload }) => {
          const frame = JSON.parse(payload.toString()) as { type: string; workspaceId?: string };
          return frame.type === "workspace_messages" && frame.workspaceId === "pilot-0";
        },
        timeout: 6_000,
      });
      await expectEquivalent(page, collapsed);
      await result.waitFor();
      expect(await details.innerText()).toBe(detailText);
      expect(await geometry()).toEqual(baseline);
      await refreshSession(page, () => openTrace.waitFor());
      await expectEquivalent(page, collapsed);
      expect(await details.count()).toBe(0);
      await page.evaluate("document.fonts.ready.then(() => undefined)");
      expect(await showTrace()).toBe(detailText);
      await closeTrace.click();
      expect(wasStored()).toEqual(stored);

      const children = stored!.filter((e) => e.kind === "subagent_start").map((e) => e.subagent!);
      const widths = () =>
        page
          .locator(`.main-panel, .messages, #msg-${reply.id}, #msg-${reply.id} .subagent-item`)
          .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().width));
      const folded = await widths();
      expect(folded).toHaveLength(5);
      expect(folded.every((width) => width > 0)).toBe(true);
      for (const [i, child] of children.entries()) {
        const current = cards.nth(i);
        const toggle = current.locator(".trace-header-toggle").first();
        await toggle.press("Enter");
        await current
          .locator(".subagent-summary")
          .getByText(child.summary!, { exact: true })
          .waitFor();
        expect(await current.locator(".subagent-events .chip-tool").allTextContents()).toHaveLength(
          child.events!.length,
        );
        expect(
          await cards
            .nth(1 - i)
            .locator(".subagent-details")
            .count(),
        ).toBe(0);
        expect(await widths()).toEqual(folded);
        await page.keyboard.press("Tab");
        expect(
          await current.locator(".trace-collapse").evaluate((el) => el === document.activeElement),
        ).toBe(true);
        await page.keyboard.press("Enter");
        await current.locator(".subagent-details").waitFor({ state: "detached" });
        expect(await toggle.evaluate((el) => el === document.activeElement)).toBe(true);
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        expect(await widths()).toEqual(folded);
      }

      await page.locator(".ws-archive-toggle").click();
      const archives = page.locator(".task-item-archived");
      expect(await archives.count()).toBe(3);
      expect(
        new Set(await archives.evaluateAll((rows) => rows.map((row) => row.getAttribute("title"))))
          .size,
      ).toBe(3);
      await selectSession(page, "Archived 4");
      const archived = page.locator(".messages .message-agent");
      await archived.filter({ has: page.locator(".subagent-item") }).waitFor();
      const persisted = server["registry"].root("pilot-4")!.getMessages();
      expect(persisted).toHaveLength(1);
      expect(persisted[0].events?.map(({ kind }) => kind)).toEqual(
        cached.events?.map(({ kind }) => kind),
      );
    },
  );
}, 45_000);

it("keeps the async child on the settled reply across cancellation, delayed trace and reconnect", async () => {
  let tape: ReturnType<typeof asyncChildTape> | undefined;
  try {
    await pilotBrowser(
      (root) => {
        tape = asyncChildTape(root, "x".repeat(38));
        return [
          {
            id: "async",
            name: "Children",
            project: "Children",
            hostId: "local",
            cwd: root,
            createdAt: 1,
            agents: [
              sandboxAgent(root, root),
              { ...sandboxAgent(root, root, "bob"), name: "Bob", isDefault: false },
            ],
            messages: [],
          },
        ];
      },
      async (page, server) => {
        await page.setViewportSize({ width: 320, height: 800 });
        const input = page.locator("textarea.chat-input");
        await input.fill(tape!.prompt);
        await input.press("Enter");
        await tape!.start();
        const owner = page.locator(".messages .message-agent").first();
        const cards = owner.locator(".subagent-item");
        const alpha = cards.first(),
          beta = cards.nth(1);
        const header = alpha.locator(".subagent-header");
        const cancel = header.getByTitle("Cancel this subagent");
        await cancel.waitFor();
        expect(await header.locator(".subagent-model").innerText()).toBe("opus 5.5");
        const geometry = await header.evaluate((el) => {
          const button = el.querySelector(".btn-cancel-subagent")!.getBoundingClientRect();
          return [
            Math.abs(button.right - el.getBoundingClientRect().right),
            button.left - el.querySelector(".streaming-dot")!.getBoundingClientRect().right,
            el.scrollWidth - el.clientWidth,
          ];
        });
        expect(geometry[0]).toBeLessThanOrEqual(1);
        expect(geometry[1]).toBeLessThanOrEqual(10);
        expect(geometry[2]).toBeLessThanOrEqual(1);
        await cancel.click();
        await expect.poll(() => tape!.player.stops).toEqual([{ id: "run-1", childId: "task-1" }]);
        await tape!.finish(true);
        await alpha.locator(".subagent-status-icon[title=completed]").waitFor();
        expect(await cancel.count()).toBe(0);
        await alpha.getByRole("button", { name: /^Expand subagent/ }).click();
        await alpha.locator('[data-trace-entries="0"]').waitFor();
        await alpha.getByText("1 tools", { exact: true }).waitFor();
        await beta.getByRole("button", { name: /^Expand subagent/ }).click();
        await beta.getByText("0 tokens, 2 tools", { exact: true }).waitFor();
        tape!.writeTrace(false);
        tape!.complete();
        const text = alpha.locator(".event-text .event-content");
        await text.waitFor();
        const detail = await text.innerText();
        expect(detail).toBe("x".repeat(32));
        const reopened = page.waitForEvent("websocket");
        for (const socket of server["wss"].clients) socket.close();
        const socket = await reopened;
        await socket.waitForEvent("framereceived", {
          predicate: ({ payload }) =>
            (JSON.parse(payload.toString()) as { type: string }).type === "subagent_trace_page",
        });
        expect(await text.allTextContents()).toEqual([detail]);
        expect(await beta.locator(".event-text").count()).toBe(0);
        expect(await page.locator(".message-agent").last().locator(".subagent-item").count()).toBe(
          0,
        );
        await page.setViewportSize({ width: 360, height: 760 });
        const raw = readFileSync(
          new URL("../unit/fixtures/pi-1.6-extension-ui.jsonl", import.meta.url),
          "utf8",
        );
        const frames = raw
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as import("../snap/fixture").PiFrame);
        const [above, below, clear] = frames.filter((f) => f.method === "setWidget");
        const player = tape!.player;
        player.play(above);
        const widget = page.locator(".extension-widget");
        await widget.waitFor();
        expect(await widget.textContent()).toBe("<b>not HTML</b>\nline two");
        expect(await widget.locator("*").count()).toBe(0);
        expect(
          await page.locator('[data-placement="aboveEditor"] section > strong').innerText(),
        ).toBe("Pilot Agent");
        expect(await page.getByRole("region", { name: "Bob extension UI" }).count()).toBe(0);
        player.play(below);
        const moved = page.locator('[data-placement="belowEditor"] .extension-widget');
        await moved.waitFor();
        expect(await moved.innerText()).toBe("moved");
        expect(
          await moved.evaluate(
            (el) =>
              el.getBoundingClientRect().top >
              document.querySelector(".input-row")!.getBoundingClientRect().bottom,
          ),
        ).toBe(true);
        player.play(frames.find((f) => f.notifyType === "warning")!);
        const dismiss = page.getByRole("button", { name: "Dismiss notification" });
        await dismiss.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        expect(await dismiss.evaluate((el) => el === document.activeElement)).toBe(true);
        await page.keyboard.press("Enter");
        await dismiss.waitFor({ state: "detached" });
        player.play(clear);
        await widget.waitFor({ state: "detached" });
        tape!.player.finish();
      },
    );
  } finally {
    tape?.player.close();
  }
}, 45000);
