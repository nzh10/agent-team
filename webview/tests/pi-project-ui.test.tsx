import { connectClient } from "../../service/tests/unit/helpers/seeded-server";
import { DEPLOY_RETRY } from "../../service/src/server/deploy-control";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { pilotServer, pilotModel, sandboxAgent } from "../../service/tests/e2e/pilot-server";
import { PiSession } from "../../service/src/session/pi";
import { PiRpcClient } from "../../service/src/session/pi-rpc";
import type { Server } from "../../service/src/server/server";
import { PiRpcPlayer, type PiFrame } from "../../service/tests/snap/harness";
import dialogs from "../../service/tests/unit/fixtures/pi-dialog-inputs.jsonl?raw";
import { connectHub, reconnectHub, holdHubReply, waitForHubReply } from "./helpers/hub";
import { App } from "../src/App";
import { ProjectStore } from "../../service/src/project/store";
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
          messages: [],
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

it(
  "recovers a Pi dialog draft from rejected submissions and reconnect",
  async () =>
    withUi(async (hub, start, server) => {
      const app = render(<App />);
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
      await openDialog(() => native.play(requests(dialogs).find((f) => f.method === "select")!));
      const selection = holdHubReply(hub.sockets.at(-1)!, (f) => f.type === "ui_dialog_resolved");
      fireEvent.click(await app.findByRole("button", { name: "Deny" }));
      const releaseSelection = await selection;
      fireEvent.click(app.getByText("Archive", { selector: ".sidebar *", exact: true }));
      fireEvent.click(app.getByTitle("w2"));
      expect(app.getByRole("button", { name: "Deny", busy: true })).toBeTruthy();
      expect(app.getByRole("button", { name: "Allow", busy: false })).toBeTruthy();
      act(() => releaseSelection());
      await native.expect({ type: "extension_ui_response", id: "recorded-select", value: "Deny" });
      fireEvent.click(app.getByText("Archive", { selector: ".sidebar *", exact: true }));

      const owner = await openDialog(() =>
        native.play(requests(dialogs).find((f) => f.method === "input")!),
      );
      const input = () => app.getByLabelText("Response") as HTMLTextAreaElement;
      const submit = () => fireEvent.click(app.getByText("Submit"));
      fireEvent.change(input(), { target: { value: "draft" } });
      server["runGate"].seal();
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
      server["runGate"].unseal();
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
        id: "recorded-input",
        value: "edited",
      });
    }),
  15000,
);
