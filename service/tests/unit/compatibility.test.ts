import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { testDirectory } from "./helpers/temp-directory";
import * as path from "node:path";
import { LocalHost } from "../../src/session/host";
import { PiSession } from "../../src/session/pi";
import type { SessionConfig, SessionState } from "../../src/session/types";
import { mergeLocalCommands } from "../../src/server/commands";
import { Server } from "../../src/server/server";
import { emptyUsage, FakeHost } from "./fakes";
import { createWorkspace } from "./helpers/workspace-fixture";
import {
  closeHistory,
  loadWorkspaceMessages,
  readWorkspaceMetadata,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import type { Message, WorkspaceState } from "../../src/workspace/types";
import { yaatLayout } from "../../src/storage/layout";
import type { WorkspaceRegistry } from "../../src/server/workspace-registry";

function state(backend: string | undefined): SessionState {
  return {
    sessionId: `historic-${backend}`,
    config: {
      cwd: "/historic",
      backend: backend as SessionConfig["backend"],
      model: "historic-model",
      goal: "retained history",
    },
    usage: { ...emptyUsage },
  };
}

function serverDirs() {
  const base = testDirectory("compatibility-server-");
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

describe("backend validation", () => {
  it.each(["claude", "cursor", "agy", "removed-backend", "unknown", undefined])(
    "rejects %s on both create and restore",
    (backend) => {
      const host = new LocalHost("local", "Local");
      expect(() => host.createSession("agent", state(backend).config)).toThrow(
        /cannot create new sessions/,
      );
      expect(() => host.restoreSession("agent", state(backend))).toThrow(
        /cannot create new sessions/,
      );
    },
  );

  it("creates and restores an active Pi backend", async () => {
    const host = new LocalHost("local", "Local");
    expect(host.createSession("pi-new", { cwd: "/tmp", backend: "pi" })).toBeInstanceOf(PiSession);
    const restored = host.restoreSession("pi-saved", state("pi"));
    expect(restored).toBeInstanceOf(PiSession);
    expect(restored.sessionId).toBe("historic-pi");
    await host.close();
  });
});

describe("server and command compatibility", () => {
  it("isolates an unsupported workspace without discarding its durable state", async () => {
    const { base, web } = serverDirs();
    const history: Message[] = [
      { id: "m-old", kind: "user", agentId: null, content: "keep", timestamp: 1, status: "done" },
    ];
    const retired: WorkspaceState = {
      id: "ws-retired",
      name: "Retired",
      project: "",
      hostId: "local",
      cwd: base,
      agents: [
        {
          id: "old",
          name: "Old",
          model: "historic-model",
          avatar: "",
          color: "",
          isDefault: true,
          session: state("claude"),
        },
      ],
      messages: history,
      createdAt: 1,
      archivedAt: 1,
    };
    const asideHistory: Message[] = [
      {
        id: "m-aside",
        kind: "user",
        agentId: null,
        content: "keep aside",
        timestamp: 2,
        status: "done",
      },
    ];
    const retiredAside: WorkspaceState = {
      id: "ws-retired-aside",
      name: "Retired Aside",
      project: "",
      hostId: "local",
      cwd: base,
      agents: [{ ...retired.agents[0], id: "aside-pi", name: "Indomitable", session: state("pi") }],
      messages: asideHistory,
      createdAt: 2,
      aside: {
        parentWorkspaceId: retired.id,
        anchorMessageId: "m-old",
        anchor: { messageId: "m-old", author: "You", content: "keep" },
        advisors: {},
      },
    };
    const healthy: WorkspaceState = {
      ...retired,
      id: "ws-pi",
      name: "Healthy Pi",
      agents: [{ ...retired.agents[0], id: "pi", name: "Pi", session: state("pi") }],
      messages: [],
      archivedAt: null,
    };
    saveWorkspace(base, retired);
    saveWorkspace(base, retiredAside);
    saveWorkspace(base, healthy);
    saveIndex(base, [retired.id, retiredAside.id, healthy.id]);
    closeHistory(base);
    const metadataFile = yaatLayout(base).workspaceMetadataFile(retired.id);
    const metadata = fs.readFileSync(metadataFile, "utf8");
    const asideMetadataFile = yaatLayout(base).workspaceMetadataFile(retiredAside.id);
    const asideMetadata = fs.readFileSync(asideMetadataFile, "utf8");
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = new Server(0, base, web);
    try {
      await server.listening;
      const { registry } = server as unknown as { registry: WorkspaceRegistry };
      expect(registry.root(healthy.id)).toBeDefined();
      expect(registry.any(retired.id)).toBeUndefined();
      expect(registry.any(retiredAside.id)).toBeUndefined();
      expect(errors).toHaveBeenCalledWith(
        '[state] ws-retired: backend "claude" is unsupported; workspace not restored',
      );
      expect(errors).toHaveBeenCalledWith(
        '[state] ws-retired-aside: parent workspace "ws-retired" is unsupported; aside not restored',
      );
      await server.close();
      expect(fs.readFileSync(metadataFile, "utf8")).toBe(metadata);
      expect(fs.readFileSync(asideMetadataFile, "utf8")).toBe(asideMetadata);
      expect([...readWorkspaceMetadata(base)].map((workspace) => workspace.id).sort()).toEqual([
        healthy.id,
        retired.id,
        retiredAside.id,
      ]);
      expect(loadWorkspaceMessages(base, retired.id)).toEqual(history);
      expect(loadWorkspaceMessages(base, retiredAside.id)).toEqual(asideHistory);
    } finally {
      await server.close();
      closeHistory(base);
    }
  });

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
