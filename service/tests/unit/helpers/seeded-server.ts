import { onTestFinished, vi } from "vitest";
import { Server } from "../../../src/server/server";
import { frameOfType, type Frame } from "./workspace-test-frames";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import WebSocket from "ws";
import { emptyUsage } from "../fakes";
import type { AgentState } from "../../../src/workspace/types";

export function serverDirectories(prefix: string, register: (base: string) => void) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  register(base);
  const root = path.join(base, "repo");
  const web = path.join(base, "web");
  const home = path.join(base, "home");
  for (const dir of [root, web, home]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(web, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  process.env.HOME = home;
  return { base, root, web };
}

export function savedAgent(id: string, name: string, cwd: string): AgentState {
  const model = "gpt-6-astra";
  return {
    id,
    name,
    model,
    avatar: "A",
    color: "#fff",
    isDefault: true,
    session: {
      sessionId: null,
      config: { cwd, backend: "codex", model },
      usage: { ...emptyUsage },
    },
  };
}

export async function watchClient(
  socket: WebSocket,
  until?: (ready: () => boolean, what: string) => Promise<void>,
) {
  const frames: Frame[] = [];
  socket.on("message", (raw: Buffer) => frames.push(JSON.parse(raw.toString()) as Frame));
  await once(socket, "open");
  if (until) await until(() => frames.some(frameOfType("init")), "init");
  const send = (message: object) => socket.send(JSON.stringify(message));
  return { frames, send };
}

export async function connectClient(port: number, cookie?: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
  onTestFinished(() => socket.terminate());
  const { frames, send } = await watchClient(socket);
  const all = (type: string) => frames.filter(frameOfType(type));
  const consumed = new Map<string, number>();
  const next = async (type: string, timeout = 3000) => {
    const index = consumed.get(type) ?? 0;
    const frame = await vi.waitFor(
      () => {
        const match = all(type)[index];
        if (!match) throw new Error(`No ${type} frame at index ${index}`);
        return match;
      },
      { timeout },
    );
    consumed.set(type, index + 1);
    return frame;
  };
  const init = await next("init");
  return { socket, frames, send, all, next, init };
}

export async function startSeededServer(base: string, web = base) {
  const server = new Server(0, base, web);
  try {
    const port = await server.listening;
    const client = await connectClient(port);
    const stop = async () => {
      client.socket.terminate();
      await server.close();
    };
    return { server, port, stop, [Symbol.asyncDispose]: stop, ...client };
  } catch (error) {
    await server.close();
    throw error;
  }
}
