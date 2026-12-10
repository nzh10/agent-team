import { connectClient } from "../../service/tests/unit/helpers/seeded-server";
import { DEPLOY_RETRY } from "../../service/src/server/deploy-control";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { pilotServer, pilotModel, sandboxAgent } from "../../service/tests/e2e/pilot-server";
import { PiSession } from "../../service/src/session/pi";
import { PiRpcClient } from "../../service/src/session/pi-rpc";
import type { Server } from "../../service/src/server/server";
import { PiRpcPlayer, type PiFrame } from "../../service/tests/snap/harness";
import { piFrame } from "../../service/tests/snap/pi-wire";
import dialogs from "../../service/tests/unit/fixtures/pi-dialog-inputs.jsonl?raw";
import widgets from "../../service/tests/unit/fixtures/pi-1.6-extension-ui.jsonl?raw";
import { connectHub, reconnectHub, holdHubReply, waitForHubReply } from "./helpers/hub";
import { App } from "../src/App";
import { ProjectStore } from "../../service/src/project/store";
import { historyMessage } from "../../service/tests/unit/helpers/history";
import { CreateProjectDialog } from "../src/workspace/dialogs";
import { selectAgentCommands } from "../src/state/clientStore";
import { ServerClient } from "../src/state/serverClient";
import type { UiDialogRequest } from "../src/domain/client";

const requests = (tape: string) =>
  tape
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s) as PiFrame)
    .filter((f) => f.type === "extension_ui_request");
async function withUi(
  run: (
    hub: ReturnType<typeof connectHub>,
    start: (agent?: string) => Promise<PiRpcPlayer>,
    server: Server,
  ) => Promise<void>,
) {
  const peers: PiRpcPlayer[] = [];
  try {
    await pilotServer(
      (root) => {
        new ProjectStore(root).save({
          schemaVersion: 2,
          id: "history",
          name: "Archive",
          root: null,
          status: "sealed",
          createdAt: 1,
          leadWorkspaceId: "w1",
          lead: { hostId: "local", workspaceId: "w1" },
        });
        return ["w1", "w2"].map((id) => ({
          id,
          name: id,
          project: id,
          cwd: root,
          createdAt: 1,
          hostId: "local",
          messages:
            id === "w1"
              ? [
                  historyMessage("prior", "Prior answer", 1, { agentId: "w1-a" }),
                  historyMessage("unknown", "Unconfirmed input", 2, {
                    kind: "user",
                    agentId: null,
                    status: "outcome_unknown",
                  }),
                ]
              : [],
          ...(id === "w1" && { projectLink: { projectId: "history", role: "lead" as const } }),
          agents: [
            { ...sandboxAgent(root, root, id + "-a"), model: "native/" + id + "-a" },
            { ...sandboxAgent(root, root, id + "-b"), isDefault: false },
          ],
        }));
      },
      async (origin, server) => {
        const hub = connectHub(origin, "w1");
        try {
          await run(
            hub,
            async (agent = "w2-a") => {
              const ws = server["registry"].root("w2")!;
              const dir = join(ws.cwd, agent);
              mkdirSync(dir);
              const player = new PiRpcPlayer(dir, pilotModel, 100, {
                models: [{ provider: "native", id: agent }],
                levels: ["low", "high"],
                commands: [
                  { source: "skill", name: agent },
                  { source: "skill", name: "model" },
                  { source: "extension", name: "goal" },
                ],
              });
              peers.push(player);
              vi.spyOn(PiRpcClient, "spawn").mockImplementationOnce((opts) =>
                player.connect(opts!),
              );
              await (ws.agents.get(agent)!.session as PiSession).ensureStarted();
              return player;
            },
            server,
          );
        } finally {
          cleanup();
          hub.close();
        }
      },
    );
  } finally {
    for (const peer of peers) peer.close();
  }
}

it("keeps the selected agent's commands across another Pi startup and removal", async () =>
  withUi(async (hub, start, server) => {
    await start("w2-b");
    const client = new ServerClient({ mode: "live" });
    client.start();
    try {
      let selectedAgent: string | null = null;
      const state = () => client.getState();
      const commands = () =>
        selectAgentCommands(state(), selectedAgent ? "w2" : null, selectedAgent);
      const names = () => commands().map((c) => c.name);
      await expect.poll(() => state().workspaces.length).toBeGreaterThan(0);
      const global = names();
      selectedAgent = "w2-b";
      const ws = server["registry"].root("w2")!;
      const currentAgent = () =>
        state()
          .workspaces.find((w) => w.id === "w2")
          ?.agents.find((a) => a.id === "w2-a");
      const send = (text: string) => client.sendMessage("w2", text, "w2-a");
      expect(state().models.find((m) => m.id === pilotModel)?.effortLevels).toEqual(["low"]);
      hub.sockets[0].send(
        JSON.stringify({
          type: "add_agent",
          workspaceId: "w2",
          name: "Invalid",
          model: pilotModel,
          effort: "high",
        }),
      );
      await expect.poll(() => state().lastError).toContain("has no effort high");
      await send("/effort");
      await expect.poll(() => ws.messages.at(-1)?.content).toContain("not yet known");
      await send("/model " + pilotModel);
      await send("/effort low");
      await expect.poll(currentAgent).toMatchObject({ effort: "low", effortLevels: ["low"] });
      const native = await start();
      await expect.poll(currentAgent).toMatchObject({ effortLevels: ["low", "high"] });
      await send("/goal status");
      await expect.poll(() => ws.messages.at(-1)?.content).toBe("/goal is disabled.");
      expect(native.sent).toEqual([]);
      await expect.poll(() => state().models.some((m) => m.id === "native/w2-a")).toBe(true);
      expect(names()).toContain("w2-b");
      expect(names()).not.toContain("w2-a");
      selectedAgent = "w2-a";
      expect(commands().map((c) => c.source + ":" + c.name)).toEqual(
        expect.arrayContaining(["panel:model", "skill:model", "skill:w2-a"]),
      );
      expect(commands().some((c) => c.name === "goal" && c.source === "extension")).toBe(false);
      expect(state().models.map((m) => m.id)).toContain("native/w2-b");
      hub.sockets[0].send(
        JSON.stringify({ type: "remove_agent", workspaceId: "w2", agentId: "w2-a" }),
      );
      await expect.poll(names).toEqual(global);
    } finally {
      client.stop();
    }
    const { init } = await connectClient(await server.listening);
    expect(init.commandsByAgent).not.toHaveProperty(["w2", "w2-a"]);
    for (const list of [init.extensionUi, init.pendingDialogs])
      expect(list).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ agentId: "w2-a" })]),
      );
  }));

it(
  "routes native dialogs, carries drafts across reconnect and retires widget ownership",
  async () =>
    withUi(async (hub, start, server) => {
      const app = render(<App />);
      await app.findByText("Prior answer");
      expect(app.container.querySelector<HTMLTextAreaElement>(".chat-input")?.disabled).toBe(true);
      expect(app.container.querySelector(".delivery-outcome-unknown")?.textContent).toMatch(
        /may still process this message.*Check for a reply/i,
      );
      const create = vi.fn();
      const form = render(<CreateProjectDialog onCreate={create} onClose={() => {}} />);
      fireEvent.change(form.getByLabelText("Name"), { target: { value: "Research" } });
      expect(create).not.toHaveBeenCalled();
      fireEvent.click(form.getByLabelText("Create without a Git repository"));
      fireEvent.click(form.getByRole("button", { name: "Create project" }));
      expect(create).toHaveBeenCalledExactlyOnceWith("Research", null);
      form.unmount();

      const native = await start();
      const observer = await connectClient(await server.listening);
      const nextDialog = async () =>
        (await observer.next("ui_dialog_request")).dialog as UiDialogRequest;
      const openDialog = async (play: () => void) => {
        const socket = hub.sockets.at(-1)!;
        const request = nextDialog();
        await act(async () => {
          const delivered = waitForHubReply(
            socket,
            (frame) =>
              frame.type === "ui_dialog_request" &&
              (frame.dialog as UiDialogRequest).agentId === "w2-a",
            "Pi dialog for w2-a",
          );
          await Promise.all([request, delivered, Promise.resolve().then(play)]);
        });
        fireEvent.click(app.getByRole("button", { name: "Open session" }));
        return request;
      };
      for (const choice of ["Allow", "Deny", "Cancel"]) {
        const frame = requests(dialogs).find((f) => f.method === "select")!;
        native.play(requests(widgets).find((f) => f.method === "setStatus")!);
        const owner = await openDialog(() => {
          native.play(frame);
          native.play(frame);
        });
        const modal = within(await app.findByRole("dialog", { name: "Permission needed" }));
        const button = modal.getByRole<HTMLButtonElement>("button", { name: choice });
        const socket = hub.sockets.at(-1)!;
        const expectSnapshot = (snapshot: Record<string, unknown>) => {
          expect(snapshot.pendingDialogs).toEqual([owner]);
          expect(snapshot.extensionUi).toContainEqual(
            expect.objectContaining({
              workspaceId: owner.workspaceId,
              agentId: owner.agentId,
              processGeneration: owner.processGeneration,
              statuses: [{ key: "progress", text: "ready" }],
            }),
          );
        };
        if (choice === "Allow") expectSnapshot((await connectClient(await server.listening)).init);
        observer.send({ type: "open_workspace", workspaceId: owner.workspaceId });
        expectSnapshot(await observer.next("workspace_messages"));
        const invalid = holdHubReply(socket, (f) => f.type === "ui_dialog_rejected");
        socket.send(
          JSON.stringify({ ...owner, type: "ui_dialog_response", value: "invalid option" }),
        );
        (await invalid)();
        expect(observer.all("ui_dialog_rejected")).toEqual([]);
        const identity = {
          workspaceId: owner.workspaceId,
          agentId: owner.agentId,
          processGeneration: owner.processGeneration,
          requestId: owner.requestId,
        };
        for (const mismatch of [
          { workspaceId: "w1" },
          { agentId: "w2-b" },
          { processGeneration: owner.processGeneration - 1 },
        ])
          socket.send(
            JSON.stringify({
              type: "ui_dialog_response",
              ...identity,
              ...mismatch,
              cancelled: true,
            }),
          );
        const barrier = holdHubReply(socket, (f) => f.type === "pong");
        socket.send(JSON.stringify({ type: "ping" }));
        (await barrier)();
        expect(button.isConnected).toBe(true);
        fireEvent.click(button);
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
        observer.send({
          ...identity,
          type: "ui_dialog_response",
          ...(choice === "Cancel" ? { cancelled: true } : { value: choice }),
        });
        expect(await observer.next("ui_dialog_resolved")).toMatchObject({
          requestId: owner.requestId,
        });
        await expect
          .poll(() => app.queryByRole("dialog", { name: "Permission needed" }))
          .toBeNull();
        await native.expect({
          type: "extension_ui_response",
          id: frame.id,
          ...(choice === "Cancel" ? { cancelled: true } : { value: choice }),
        });
        native.finish();
        fireEvent.click(app.getByText("Archive", { selector: ".sidebar *", exact: true }));
      }
      for (const method of ["input", "editor"]) {
        const owner = await openDialog(() =>
          native.play(requests(dialogs).find((f) => f.method === method)!),
        );
        const input = () => app.getByLabelText("Response") as HTMLTextAreaElement;
        const submit = () => fireEvent.click(app.getByText("Submit"));
        fireEvent.change(input(), { target: { value: "draft" } });
        Object.assign(server, { deploy: { sealed: true } });
        const socket = hub.sockets.at(-1)!;
        const reject = holdHubReply(socket, (f) => f.type === "ui_dialog_rejected");
        submit();
        const release = await reject;
        socket.send(
          JSON.stringify({
            ...owner,
            type: "ui_dialog_response",
            processGeneration: owner.processGeneration - 1,
          }),
        );
        const barrier = holdHubReply(socket, (f) => f.type === "pong");
        socket.send(JSON.stringify({ type: "ping" }));
        (await barrier)();
        expect(input().disabled).toBe(true);
        release();
        await expect.poll(() => input().disabled).toBe(false);
        await app.findByText(DEPLOY_RETRY);
        fireEvent.change(input(), { target: { value: "edited" } });
        // Admission fails but this client loses the rejection in flight.
        const lost = holdHubReply(socket, (f) => f.type === "ui_dialog_rejected");
        submit();
        await lost;
        Object.assign(server, { deploy: undefined });
        fireEvent.click(app.getByText("Archive", { selector: ".sidebar *", exact: true }));
        expect(app.queryByLabelText("Response")).toBeNull();
        fireEvent.click(app.getByTitle("w2"));
        expect(input().disabled).toBe(true);
        expect(input().value).toBe("edited");
        await reconnectHub(socket);
        await expect.poll(() => input().disabled).toBe(false);
        expect(input().value).toBe("edited");
        const replacement = hub.sockets.at(-1)!;
        const missed = holdHubReply(replacement, (f) => f.type === "ui_dialog_resolved");
        submit();
        await missed;
        expect(input().disabled).toBe(true);
        await reconnectHub(replacement);
        await expect.poll(() => app.queryByRole("dialog")).toBeNull();
        await native.expect({
          type: "extension_ui_response",
          id: "recorded-" + method,
          value: "edited",
        });
        fireEvent.click(app.getByText("Archive", { selector: ".sidebar *", exact: true }));
      }
      const confirm = piFrame("extension_ui_request");
      expect(confirm.method).toBe("confirm");
      native.play(confirm);
      const owner = await nextDialog();
      observer.send({ ...owner, type: "ui_dialog_response", value: "wrong" });
      expect((await observer.next("ui_dialog_rejected")).reason).toBe(
        "Check your answer and try again.",
      );
      observer.send({ ...owner, type: "ui_dialog_response", confirmed: true });
      await native.expect({ type: "extension_ui_response", id: confirm.id, confirmed: true });
      fireEvent.click(app.getByTitle("w2"));
      const frames = requests(widgets);
      const [above, below] = frames.filter((f) => f.method === "setWidget");
      native.play(below);
      expect(
        (await app.findByText("moved")).closest('[data-placement="belowEditor"]'),
      ).toBeTruthy();
      native.play(above);
      await app.findByText("<b>not HTML</b>", { exact: false });
      expect(app.container.querySelector(".extension-widget b")).toBeNull();
      const held = holdHubReply(hub.sockets.at(-1)!, (f) => f.type === "extension_ui");
      native.play(frames.find((f) => f.method === "setStatus")!);
      const stale = await held;
      native.close();
      await expect.poll(() => app.container.querySelector(".extension-widget")).toBeNull();
      act(() => stale());
      expect(app.queryByText("ready")).toBeNull();
    }),
  15000,
);
