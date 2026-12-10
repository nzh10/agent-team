import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { testDirectory } from "./helpers/temp-directory";
import * as path from "node:path";
import { LocalHost } from "../../src/session/host";
import { ReadOnlyLegacySession } from "../../src/session/legacy";
import { PiSession } from "../../src/session/pi";
import type { AnyBackend } from "../../src/config/presets";
import type { SessionState } from "../../src/session/types";
import { mergeLocalCommands } from "../../src/server/commands";
import { Server } from "../../src/server/server";
import { FakeHost } from "./fakes";
import { createWorkspace } from "./helpers/workspace-fixture";

const usage = {
  input_tokens: 12,
  output_tokens: 34,
  cache_read_tokens: 5,
  cache_creation_tokens: 6,
  turns: 7,
  duration_ms: 890,
};

function state(backend: string): SessionState {
  return {
    sessionId: `historic-${backend}`,
    config: {
      cwd: "/historic",
      backend: backend as AnyBackend,
      model: "historic-model",
      goal: "retained history",
    },
    usage: { ...usage },
  };
}

function serverDirs() {
  const base = testDirectory("legacy-server-");
  const web = path.join(base, "web");
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  return { base, web };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("../../src/config/codex-binary");
  vi.resetModules();
});

describe("read-only legacy restoration", () => {
  it.each(["claude", "cursor", "agy", "removed-backend"])(
    "restores %s without fallback and rejects sends",
    async (backend) => {
      const host = new LocalHost("local", "Local");
      const historic = state(backend);
      const session = host.restoreSession("agent", historic);
      expect(session).toBeInstanceOf(ReadOnlyLegacySession);
      expect(session.isRunning).toBe(false);
      expect(session.runState).toBe("idle");
      expect(session.canSteer).toBe(false);
      expect(session.getState()).toBe(historic);
      expect(session.getState().config.goal).toBe("retained history");
      expect(session.usage).toEqual(usage);
      await expect(session.send("must not run")).rejects.toThrow(
        `Legacy backend "${backend}" is read-only`,
      );
      session.abort();
      await session.dispose?.();
      expect(session.getState()).toBe(historic);
    },
  );

  it("never silently creates a removed or unknown backend", async () => {
    const host = new LocalHost("local", "Local");
    for (const backend of ["claude", "cursor", "agy", "unknown", undefined]) {
      expect(() =>
        host.createSession("agent", { cwd: "/tmp", backend: backend as AnyBackend }),
      ).toThrow(/cannot create new sessions/);
    }
    expect(host.createSession("pi-new", { cwd: "/tmp", backend: "pi" })).toBeInstanceOf(PiSession);
    const restored = host.restoreSession("pi-saved", state("pi"));
    expect(restored).toBeInstanceOf(PiSession);
    expect(restored.sessionId).toBe("historic-pi");
    await host.close();
  });
});

describe("Legacy backend compatibility", () => {
  it("starts normally and exposes no Codex models without the Codex CLI", async () => {
    vi.doMock("../../src/config/codex-binary", () => ({
      codexBinary: () => {
        throw new Error("Codex CLI unavailable");
      },
    }));
    const { MODEL_OPTIONS } = await import("../../src/config/presets");
    expect(MODEL_OPTIONS).toEqual([]);
    const { Server: DegradedServer } = await import("../../src/server/server");
    const { base, web } = serverDirs();
    const server = new DegradedServer(0, base, web);
    await server.listening;
    await server.close();
  });

  it("disables /goal in both command discovery and Workspace", async () => {
    expect(mergeLocalCommands([]).some((command) => command.name === "goal")).toBe(false);
    expect(
      mergeLocalCommands([{ name: "goal", description: "legacy", argumentHint: "" }]).some(
        (command) => command.name === "goal",
      ),
    ).toBe(false);
    const host = new FakeHost();
    const { ws } = createWorkspace(host, {}, "gpt-6-astra");
    await ws.sendMessage("/goal finish everything");
    expect(host.lastSession?.sent).toEqual([]);
    expect(host.lastSession?.getState().config.goal).toBeUndefined();
    expect(ws.messages.at(-1)?.content).toContain("/goal is disabled");
    await ws.dispose();
  });

  it("disables macOS restart without restart_command and closes asynchronously", async () => {
    const { base, web } = serverDirs();
    const server = new Server(0, base, web);
    await server.listening;
    const close = vi.spyOn(server, "close");
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    try {
      await (server as unknown as { restartServer(): Promise<void> }).restartServer();
    } finally {
      platform.mockRestore();
    }
    expect(close).not.toHaveBeenCalled();
    const { httpServer } = server as unknown as { httpServer: { listening: boolean } };
    expect(httpServer.listening).toBe(true);

    const closing = server.close();
    expect(closing).toBeInstanceOf(Promise);
    await closing;
    expect(close).toHaveBeenCalledTimes(1);
    expect(httpServer.listening).toBe(false);
  });
});
