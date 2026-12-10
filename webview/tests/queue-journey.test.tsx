import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { assertJourneyCorpus } from "../../scripts/dev/export-anon-corpus";
import { pilotModel, pilotServer, sandboxAgent } from "../../service/tests/e2e/pilot-server";
import { ProjectStore } from "../../service/src/project/store";
import { PiRpcClient } from "../../service/src/session/pi-rpc";
import {
  AppServerPlayer,
  PiRpcPlayer,
  readRecording,
  recordingPath,
} from "../../service/tests/snap/harness";
import { CodexSession } from "../../service/src/session/codex";
import type { RpcMessage } from "../../service/src/session/codex-rpc";
import { savedAgent } from "../../service/tests/unit/helpers/seeded-server";
import { piOps, playPi, queueTape, recordedPrompt } from "../../service/tests/snap/queue-tape";
import { connectHub, reconnectHub } from "./helpers/hub";
import { App } from "../src/App";

it("sends, streams, cancels, switches sessions, resyncs and stops through the Hub", async () => {
  const corpus: unknown = JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, "../../service/tests/corpus/anon-journey.jsonl"),
      "utf8",
    ),
  );
  assertJourneyCorpus(corpus);
  const { first, second, firstResponse, prompt, reply } = queueTape();
  const firstChunk = first.findIndex(
    (entry) =>
      "frame" in entry &&
      (entry.frame.assistantMessageEvent as { type?: string } | undefined)?.type === "text_delta",
  );
  expect(firstChunk).toBeGreaterThan(firstResponse);
  const abort = piOps("interrupt-abort");
  const stopAt = abort.findIndex((entry) => "sent" in entry && entry.sent.type === "abort");
  expect(stopAt).toBeGreaterThan(0);
  const abortPrompt = recordedPrompt(abort[0]);
  let player: PiRpcPlayer | undefined;
  try {
    await pilotServer(
      (root) => {
        player = new PiRpcPlayer(root, pilotModel, 100_000);
        vi.spyOn(PiRpcClient, "spawn").mockImplementation((options) => player!.connect(options!));
        const now = Date.now();
        const project = new ProjectStore(root);
        project.save({
          schemaVersion: 2,
          status: "active",
          id: "queue-journey",
          name: "Journey project",
          root,
          createdAt: now,
          lead: { hostId: "local", workspaceId: "journey-0" },
          leadWorkspaceId: "journey-0",
        });
        return corpus.history.map((kinds, i) => ({
          id: `journey-${i}`,
          name: `Session ${i}`,
          project: "Journey project",
          hostId: "local",
          cwd: root,
          normalizedCwd: root,
          projectLink: { projectId: "queue-journey", role: i === 0 ? "lead" : "worker" },
          createdAt: now,
          agents: [sandboxAgent(root, root, `pilot-agent-${i}`)],
          messages: kinds.map((kind, j) => ({
            id: `history-${i}-${j}`,
            kind,
            agentId: kind === "agent" ? `pilot-agent-${i}` : null,
            status: "done",
            timestamp: now - kinds.length + j,
            content: `History ${i}:${j}`,
          })),
        }));
      },
      async (origin, _server, firstId) => {
        const hub = connectHub(origin, firstId);
        const { sockets, completed, hydrated } = hub;
        let app = render(<App />);
        try {
          // The Hub performs real I/O. Bound the wire wait separately from the DOM
          // assertion so a descheduled worker does not look like a rendering failure.
          const wireWait = { timeout: 4_000, interval: 10 };
          const waitForHydration = (index: number) =>
            expect
              .poll(() => hydrated.has(sockets[index]), {
                ...wireWait,
                message: `expected newest history page on socket ${index + 1}`,
              })
              .toBe(true);
          const messages = () => within(app.container.querySelector(".messages")!);
          const visible = (text: string) =>
            app.findByText(text, { exact: true, selector: ".messages *" });
          const row = (text: string) =>
            messages().getByText(text, { exact: true }).closest<HTMLElement>("[id^=msg-]")!;
          const send = async (text: string) => {
            const input = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
            fireEvent.change(input, { target: { value: text } });
            fireEvent.keyDown(input, { key: "Enter" });
            await visible(text);
            await expect.poll(() => input.value, { interval: 5 }).toBe("");
          };
          const remove = (text: string) => within(row(text)).getByTitle("Remove from queue");
          const state = () =>
            [...app.container.querySelectorAll(".messages [id^=msg-]")].map((row) => ({
              id: row.id,
              body: [...row.querySelectorAll(".message-content")].map((node) => node.textContent),
              badge: row.querySelector(".queued-badge")?.textContent,
              dimmed: row.classList.contains("message-queued"),
              canRemove: !!row.querySelector(".queued-cancel"),
            }));
          await waitForHydration(0);
          await visible("History 0:0");
          await send(prompt(0));
          await playPi(player!, first.slice(0, firstChunk + 1));
          await expect
            .poll(
              () =>
                [...app.container.querySelectorAll(".messages .message[id]")]
                  .at(-1)
                  ?.querySelector(".message-agent .message-content")?.textContent,
              { interval: 10 },
            )
            .toBe("xxxx");
          await send(prompt(1));
          await send(prompt(2));
          expect(row(prompt(2)).classList.contains("message-queued")).toBe(true);
          expect(row(prompt(2)).querySelector(".queued-label")?.textContent).toBe("queued");
          fireEvent.click(remove(prompt(2)));
          await expect.poll(() => messages().queryByText(prompt(2)), { interval: 10 }).toBeNull();
          expect(remove(prompt(1))).toBeTruthy();
          expect(player!.sent.filter(({ type }) => type === "prompt")).toHaveLength(1);
          const pending = state();

          // Reuse the leading real switch burst, assigning sandbox destinations by ordinal;
          // the export intentionally contains no destination or link to the Pi tape.
          const switches = corpus.actions.indexOf("chat.send");
          expect(switches).toBeGreaterThanOrEqual(2);
          const order = Array.from(
            { length: switches - 1 },
            (_, i) => 1 + (i % (corpus.history.length - 1)),
          );
          for (const i of [...order, 0]) {
            fireEvent.click(
              within(app.container.querySelector(".sidebar")!).getByText(
                i === 0 ? "Journey project" : `Session ${i}`,
                {
                  exact: true,
                },
              ),
            );
            await visible(`History ${i}:0`);
          }
          expect(state()).toEqual(pending);

          // A real disconnect followed by a foreground liveness check and a fresh socket.
          await act(() => reconnectHub(sockets[0]));
          await waitForHydration(1);
          expect(sockets).toHaveLength(2);
          expect(state()).toEqual(pending);
          app.unmount();
          app = render(<App />);
          await waitForHydration(2);
          await visible(prompt(1));
          expect(sockets).toHaveLength(3);
          expect(state()).toEqual(pending);

          // Pi stdout replay does not wait for Hub delivery or the React commit.
          await act(async () => {
            await playPi(player!, first.slice(firstChunk + 1));
            await playPi(player!, second);
            await expect
              .poll(() => completed.get(sockets[2])?.has(reply), {
                ...wireWait,
                message: "expected Hub completion for the queued reply on the live socket",
              })
              .toBe(true);
          });
          await visible(reply);
          expect(state().filter(({ canRemove }) => canRemove)).toEqual([]);
          expect(
            player!.sent.filter(({ type }) => type === "prompt").map(({ message }) => message),
          ).toEqual([prompt(0), prompt(1)]);
          player!.finish();
          const settled = state();
          app.unmount();
          app = render(<App />);
          await waitForHydration(3);
          await visible(reply);
          expect(state()).toEqual(settled);

          await send(abortPrompt);
          await playPi(player!, abort.slice(0, stopAt));
          fireEvent.click(await screen.findByRole("button", { name: "Stop Pilot Agent" }));
          await playPi(player!, abort.slice(stopAt));
          await expect
            .poll(() => app.container.querySelector(".messages")?.textContent, { interval: 10 })
            .toContain("interrupted");
          player!.finish();
        } finally {
          app.unmount();
          hub.close();
        }
      },
    );
  } finally {
    player?.close();
  }
}, 15_000);

async function runCodexJourney(
  id: string,
  extra: Partial<Parameters<typeof pilotServer>[0] extends (r: string) => (infer W)[] ? W : never>,
  body: (ctx: {
    player: AppServerPlayer;
    server: Parameters<Parameters<typeof pilotServer>[1]>[1];
    hub: ReturnType<typeof connectHub>;
    app: ReturnType<typeof render>;
    remount: () => ReturnType<typeof render>;
  }) => Promise<void>,
) {
  const player = new AppServerPlayer();
  try {
    CodexSession.hooks = { transport: () => player.connect() };
    await pilotServer(
      (root) => {
        const agent = savedAgent("codex-agent", "Codex", root);
        agent.model = agent.session.config.model = "gpt-6-astra[1m]";
        return [
          {
            id,
            name: id,
            project: id,
            hostId: "local",
            cwd: root,
            createdAt: 1,
            agents: [agent],
            messages: [],
            ...extra,
          },
        ];
      },
      async (origin, server) => {
        const hub = connectHub(origin, id);
        let app = render(<App />);
        const remount = () => {
          app.unmount();
          app = render(<App />);
          return app;
        };
        try {
          await expect.poll(() => hub.hydrated.has(hub.sockets[0])).toBe(true);
          await body({ player, server, hub, app, remount });
          player.close();
        } finally {
          app.unmount();
          hub.close();
        }
      },
    );
  } finally {
    player.close();
    CodexSession.hooks = null;
  }
}

it("keeps a late Codex command result on its original reply through a steer and reconnect", async () => {
  const tape = readRecording(recordingPath("codex", "steer-late-command"));
  const id = "codex-journey";
  await runCodexJourney(
    id,
    { name: "Steer journey", project: "Steer journey" },
    async ({ player, hub, app, remount }) => {
      const input = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
      const send = async (text: string) => {
        await expect.poll(() => input.value).toBe("");
        fireEvent.change(input, { target: { value: text } });
        fireEvent.keyDown(input, { key: "Enter" });
      };
      const waiting = "Wait for the next turn";
      const row = async (text: string) =>
        within((await app.findByText(text, { exact: true })).closest<HTMLElement>("[id^=msg-]")!);
      let promoted = "";
      let read = false;
      for (const entry of tape.entries) {
        if ("step" in entry && entry.step.op === "send") {
          if (entry.step.i > 0) {
            await send(waiting);
            promoted = entry.step.text;
          }
          await send(entry.step.text);
        } else if ("sent" in entry) {
          const write = entry.sent as RpcMessage;
          if (write.method === "turn/steer")
            fireEvent.click(
              await (await row(promoted)).findByRole("button", { name: "Send into current turn" }),
            );
          await player.expect(write, "Hub steer", 4000);
        } else if ("frame" in entry) {
          const frame = entry.frame as RpcMessage;
          const item = (frame.params as { item?: { type: string; clientId?: string } } | undefined)
            ?.item;
          if (frame.method === "item/completed" && item?.type === "commandExecution")
            expect(read).toBe(true);
          if (frame.method === "item/started" && item?.clientId) {
            read = true;
            const handed = await row(promoted);
            await handed.findByText("steering");
            const readOnly = (entry: Awaited<ReturnType<typeof row>>) => {
              expect(entry.queryByTitle("Remove from queue")).toBeNull();
              expect(entry.queryByRole("button", { name: "Send into current turn" })).toBeNull();
              expect(entry.queryByText("Sending…")).toBeNull();
            };
            readOnly(handed);
            await reconnectHub(hub.sockets[0]);
            await expect.poll(() => hub.hydrated.has(hub.sockets[1]), { timeout: 4000 }).toBe(true);
            const restored = await row(promoted);
            await restored.findByText("steering");
            readOnly(restored);
          }
          player.play(frame);
          if (frame.method === "item/started" && item?.clientId) {
            fireEvent.click((await row(waiting)).getByTitle("Remove from queue"));
            await expect.poll(() => app.queryByText(waiting, { exact: true })).toBeNull();
          }
        }
      }
      player.finish();
      let current = app;
      for (const connected of [true, false]) {
        if (!connected) current = remount();
        await current.findByText("apricot plum", { selector: ".message-content *" });
        const [original, reply] = current.container.querySelectorAll<HTMLElement>(
          ".messages .message-agent",
        );
        expect(reply.querySelector(".step-header")).toBeNull();
        fireEvent.click(original.querySelector(".step-header")!);
        const result = await within(original).findByRole("button", { name: /^Result/ });
        fireEvent.click(result);
        await within(original).findByText("apricot", { exact: true });
      }
      const socket = hub.sockets.at(-1)!;
      for (const content of ["/effort high", "/fast on", "Next prompt"])
        socket.send(JSON.stringify({ type: "send_message", workspaceId: id, content }));
      const writes = (method: string) =>
        player.sent.filter((m) => m.method === method).map((m) => m.params);
      await expect
        .poll(() => writes("turn/start"), { timeout: 4000 })
        .toMatchObject([
          { model: "gpt-6-astra", serviceTier: "default", summary: "detailed" },
          { model: "gpt-6-astra", effort: "high", serviceTier: "priority" },
        ]);
      expect(writes("turn/start")[0]).not.toHaveProperty("effort");
      expect(writes("thread/start")).toMatchObject([
        {
          model: "gpt-6-astra",
          serviceTier: "default",
          sandbox: "danger-full-access",
          approvalPolicy: "never",
          config: { model_context_window: 872000 },
        },
      ]);
      expect(writes("initialize")).toHaveLength(1);
    },
  );
});

it("promotes, cancels, and preserves a queued Lead message across Stop on a recorded Codex tape", async () => {
  const tape = readRecording(recordingPath("codex", "steer-interrupt"));
  const id = "worker-stop-journey";
  await runCodexJourney(
    id,
    { projectLink: { projectId: "stop-proj", role: "worker" } },
    async ({ player, server, hub, app }) => {
      const input = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
      const ws = server["registry"].root(id)!;
      const leadOrigin = { workspaceId: "lead-ws", name: "Lead", role: "lead" as const };
      const row = async (text: string) =>
        within((await app.findByText(text, { exact: true })).closest<HTMLElement>("[id^=msg-]")!);
      let leadText = "";
      for (const entry of tape.entries) {
        if ("step" in entry && entry.step.op === "send" && !entry.step.requeued) {
          if (entry.step.i === 0) {
            fireEvent.change(input, { target: { value: entry.step.text } });
            fireEvent.keyDown(input, { key: "Enter" });
            await expect.poll(() => input.value).toBe("");
          } else {
            leadText = entry.step.text;
            fireEvent.change(input, { target: { value: "Earlier user note" } });
            fireEvent.keyDown(input, { key: "Enter" });
            await expect.poll(() => input.value).toBe("");
            expect(ws.deliver(leadText, leadOrigin, `[From the project lead]\n\n${leadText}`)).toBe(
              "queued",
            );
            expect(
              ws.deliver("Discard me", leadOrigin, "[From the project lead]\n\nDiscard me"),
            ).toBe("queued");
            const checkAffordances = async () => {
              const target = await row(leadText);
              await target.findByRole("button", { name: "Send into current turn" });
              expect(target.getByTitle("Remove from queue")).toBeTruthy();
            };
            await checkAffordances();
            await reconnectHub(hub.sockets[0]);
            await expect.poll(() => hub.hydrated.has(hub.sockets[1]), { timeout: 4000 }).toBe(true);
            await checkAffordances();
            fireEvent.change(input, { target: { value: "local draft" } });
            fireEvent.click((await row("Discard me")).getByTitle("Remove from queue"));
            await expect.poll(() => app.queryByText("Discard me")).toBeNull();
            expect(input.value).toBe("local draft");
            ws.cancelQueued(ws.messages.find((m) => m.content === "Earlier user note")!.id);
          }
        } else if ("step" in entry && entry.step.op === "interrupt") {
          fireEvent.click(await screen.findByRole("button", { name: "Stop Codex" }));
        } else if ("sent" in entry) {
          const write = entry.sent as RpcMessage;
          if (write.method === "turn/steer") {
            fireEvent.click(
              await (await row(leadText)).findByRole("button", { name: "Send into current turn" }),
            );
            await (await row(leadText)).findByText("steering");
            expect(input.value).toBe("local draft");
          }
          await player.expect(write, `Hub ${write.method ?? "write"}`, 4000);
        } else if ("frame" in entry) {
          player.play(entry.frame as RpcMessage);
        }
      }
      player.finish();
      await app.findByText(/banana/i, { selector: ".message-content *" });
      const starts = player.sent.filter((m) => m.method === "turn/start");
      expect(starts).toHaveLength(2);
      expect((starts[1].params as { input: Array<{ text: string }> }).input[0].text).toBe(
        `[From the project lead]\n\n${leadText}`,
      );
      expect(ws.messages.find((m) => m.content === leadText)?.status).toBe("done");
    },
  );
});
