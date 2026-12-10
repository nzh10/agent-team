import * as fs from "node:fs";
import { expect, vi } from "vitest";
import type { CcpaOperation } from "../../../src/acp-proxy/limit-evidence";
import type { CcpaProxy } from "../../../src/acp-proxy/proxy";
import { PiProviderAdapter } from "../../../src/session/acp/adapter";
import { PanelBridge } from "../../../src/session/panel-bridge";
import type { PanelToolsetFrame } from "../../../src/session/panel-dispatch";
import { PiRpcClient, type PiRpcSpawnOptions } from "../../../src/session/pi-rpc";
import { PiSession, type PiSessionOptions } from "../../../src/session/pi";
import type { SessionConfig, SessionState, StreamEvent } from "../../../src/session/types";
import {
  createPiWireTransport,
  piRpcResponse,
  fakePiChild,
  openPiSession,
  piPanelConnection,
  piReadyReport,
} from "./pi-wire-harness";
import {
  piTestConfig,
  type piSessionTestFiles,
  type PiTestRequest as Frame,
} from "./pi-test-scenarios";

export type PiHarnessOverrides = {
  config?: Partial<SessionConfig>;
  options?: Partial<PiSessionOptions>;
  state?: (config: SessionConfig) => SessionState;
  disposition?: string;
  delayedQuota?: boolean;
  requiredExtensionsRegistered?: boolean;
  retire?: { trailing?: object; code?: number };
  holdPromptReply?: boolean;
  // Withhold the automatic response for this RPC command until the test
  // releases it via clients[i].respond(frame) (startup race tests).
  holdCommand?: string;
  startupModel?: { provider: string; id: string };
  models?: Array<{
    provider: string;
    id: string;
    contextWindow?: number;
    reasoning?: boolean;
    thinkingLevelMap?: Partial<Record<string, string | null>>;
  }>;
};

export function privateAcpRoute(url = "http://127.0.0.1:12345", publicUrl = url) {
  const registerSession = vi.fn<CcpaProxy["registerSession"]>(() => ({ url, dispose: vi.fn() }));
  return {
    provider: new PiProviderAdapter({ url: publicUrl, registerSession }),
    registerSession,
    observe: (operation: CcpaOperation) => registerSession.mock.lastCall![0](operation)!,
    monitor: () => registerSession.mock.lastCall?.[1],
  };
}

export function piHarness(
  { tempDir, cleanup }: ReturnType<typeof piSessionTestFiles>,
  override: PiHarnessOverrides = {},
) {
  const dir = tempDir();
  const cfg = {
    ...piTestConfig(dir, "workspace", "agent"),
    piBridgeExtensionPath: "fixture",
    ...override.config,
  };
  const state = override.state?.(cfg);
  const panel = new PanelBridge();
  cleanup.push(() => panel.close());
  const register = vi.spyOn(panel, "registerSession");
  const toolsets: PanelToolsetFrame[] = [];
  const clients: {
    rpc: PiRpcClient;
    peer: ReturnType<typeof piPanelConnection>;
    wire: Frame[];
    event: (frame: object) => void;
    respond: (frame: Frame, data?: unknown, success?: boolean) => void;
    end: ReturnType<typeof vi.fn>;
    sessionFile: string;
    disconnect: () => void;
  }[] = [];
  const disposition = override.disposition ?? "started";
  const factory = vi.fn((opts: PiRpcSpawnOptions) => {
    expect(register).toHaveBeenCalledTimes(clients.length + 1);
    expect(opts.env?.YAAT_PANEL_TOKEN).toMatch(/^[a-f\d]{64}$/);
    let model = override.startupModel ?? { provider: "mock", id: "test" };
    let thinkingLevel = "low";
    const { sessionFile, sessionId, startup } = openPiSession(
      opts,
      dir,
      model,
      override.models ?? [{ provider: "mock", id: "test", contextWindow: 100 }],
      ["quota", "antigravity-acp", "gemini-acp"].map((name) => ({ name, source: "extension" })),
      ["low", "high"],
    );
    const peer = piPanelConnection(opts);
    peer.read((frame) => {
      if (frame.kind === "toolset") {
        toolsets.push(frame);
        const report = piReadyReport(sessionId);
        report.requiredExtensionsRegistered = override.requiredExtensionsRegistered ?? true;
        peer.send({ kind: "ready", report });
      } else if (frame.kind === "call_reply") peer.resolve(frame);
    });
    cleanup.push(() => peer.close());
    const wire: Frame[] = [];
    const {
      stdin,
      stdout,
      emit: event,
    } = createPiWireTransport({
      write(chunk: Buffer, _, callback) {
        const frame = JSON.parse(chunk.toString()) as Frame;
        wire.push(frame);
        const boot = startup.get(frame.type);
        if (boot)
          event({
            ...boot,
            id: frame.id,
            ...(frame.type === "get_state" && { data: { ...boot.data, model, thinkingLevel } }),
          });
        else if (frame.type === "set_model") {
          model = { provider: String(frame.provider), id: String(frame.modelId) };
          thinkingLevel = "low";
          if (frame.type !== override.holdCommand) respond(frame, model);
        } else if (frame.type === "set_thinking_level") {
          thinkingLevel = String(frame.level);
          if (frame.type !== override.holdCommand) respond(frame);
        } else if (frame.type === "prompt") {
          if (!override.holdPromptReply && override.delayedQuota && frame.message === "/quota")
            setTimeout(() => respond(frame, { disposition }), 31000);
          else if (!override.holdPromptReply)
            respond(frame, { disposition }, disposition !== "rejected");
        } else if (
          frame.type !== "compact" &&
          frame.type !== "steer" &&
          frame.type !== override.holdCommand
        )
          respond(
            frame,
            frame.type === "get_session_stats"
              ? {
                  tokens: { input: 99, output: 7 },
                  cost: 3,
                  contextUsage: { tokens: null, contextWindow: 100 },
                }
              : undefined,
          );
        callback();
      },
    });
    function respond(frame: Frame, data?: unknown, success = true) {
      event(piRpcResponse(frame, data, success ? undefined : "preflight denied"));
    }
    const retired = override.retire && fakePiChild(stdout);
    const end = vi.fn(() => {
      if (!retired) return void stdout.end();
      stdin.emit("close"); // Writable EOF can precede trailing stdout on OS pipes.
      retired.exit(override.retire?.code ?? 0, () => {
        if (override.retire?.trailing) event(override.retire.trailing);
      });
    });
    stdin.on("finish", end);
    const rpc = new PiRpcClient(
      { stdin, stdout, child: retired?.child },
      { requestTimeoutMs: 800 },
    );
    const play = (f: object) => {
      const frame = f as { type: string; message?: { role: string; content: unknown } };
      if (frame.type === "message_end" && frame.message?.role === "user") {
        const prompt = [...wire].reverse().find((c) => c.type === "prompt");
        if (prompt)
          fs.appendFileSync(
            sessionFile,
            JSON.stringify({
              type: "message",
              message: { role: "user", content: frame.message.content ?? prompt.message },
            }) + "\n",
          );
      }
      event(f);
    };
    const disconnect = () => stdout.destroy(new Error("transport closed"));
    clients.push({ rpc, peer, event: play, wire, respond, end, sessionFile, disconnect });
    return rpc;
  });
  const options = {
    panel,
    rpcFactory: factory,
    readyTimeoutMs: 500,
    ...override.options,
  };
  const session = state ? PiSession.fromState(state, options) : new PiSession(cfg, options);
  cleanup.push(() => session.dispose());
  const done = vi.fn<(event: StreamEvent) => void>();
  session.on("done", done);
  const emit = (frame: object) => clients[0].event(frame);
  return { dir, state, session, register, factory, clients, emit, done, toolsets };
}
