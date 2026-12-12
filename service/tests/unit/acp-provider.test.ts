import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testDirectory } from "./helpers/temp-directory";
import { saveToolActivityMode } from "../../src/acp-provider/config";
import { resolveSupervisorEntry } from "../../src/acp-provider/acp/process";
import {
  contextOverflow,
  parseAcpRetry,
  quotaExhaustion,
  ResourceExhaustionTracker,
} from "../../src/acp-provider/acp/quota";
import { decodeSessionState } from "../../src/acp-provider/acp/session-state";
import { completeAntigravityArguments } from "../../src/acp-provider/command-completions";
import antigravityAcpExtension from "../../src/acp-provider/extension";
import { FALLBACK_MODELS, projectModels, PROVIDER_ID } from "../../src/acp-provider/models";
import { identifyAcpRoots } from "../../src/session/acp/process-exit";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("absorbed ACP provider", () => {
  it("keeps the native SDK out of the Pi loader and usable outside the checkout", () => {
    const dist = path.dirname(resolveSupervisorEntry());
    const entry = fs.readFileSync(path.join(dist, "pi-antigravity-acp.mjs"));
    expect(entry.byteLength).toBeLessThan(200_000);
    const name = "pi-antigravity-acp-sdk.mjs";
    expect(entry.includes(name)).toBe(true);
    const dir = testDirectory("acp-sdk-");
    fs.copyFileSync(path.join(dist, name), path.join(dir, name));
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { planToolProjection } from './${name}'; console.log(JSON.stringify(planToolProjection([])))`,
      ],
      { cwd: dir, encoding: "utf8", timeout: 5000 },
    );
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout.trim()).toBe("[]");
  });

  it("requires an explicit native command at the supervisor boundary", () => {
    const result = spawnSync(
      process.execPath,
      [path.resolve("src/acp-provider/acp/supervisor.mjs"), "unused.mjs"],
      { timeout: 5000 },
    );
    expect(result.status).toBe(64);
  });

  it("saves tool activity without copying service permissions into the profile", () => {
    const file = path.join(testDirectory("acp-profile-"), "config.json");
    fs.writeFileSync(file, JSON.stringify({ nativeWorkflows: true }));
    saveToolActivityMode("full", file);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      nativeWorkflows: true,
      toolActivity: "full",
    });
  });

  it("resolves the bundled agy-acp-supervisor.mjs artifact and matches ACP process-tree isolation", () => {
    const supervisor = resolveSupervisorEntry();
    expect(path.basename(supervisor)).toBe("agy-acp-supervisor.mjs");
    expect(fs.existsSync(supervisor)).toBe(true);

    const rows = [
      { pid: 100, parent: 1, group: 100, zombie: false, command: "pi --mode rpc" },
      {
        pid: 200,
        parent: 100,
        group: 200,
        zombie: false,
        command: `${process.execPath} ${supervisor} --command /usr/local/bin/agy acp`,
      },
      {
        pid: 201,
        parent: 100,
        group: 100,
        zombie: false,
        command: `${process.execPath} /other/worker.mjs`,
      },
    ];
    expect([...identifyAcpRoots(rows, 100, { providerDir: path.dirname(supervisor) })]).toEqual([
      200,
    ]);
    expect([...identifyAcpRoots(rows, 100)]).toEqual([200]);
  });

  it("registers only the pruned provider commands and omits retired setup/elicitation/quota hooks", async () => {
    const providers = new Map<string, unknown>();
    const commands = new Map<string, unknown>();
    const tools: string[] = [];
    const busListeners: string[] = [];
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();

    const fakePi = {
      registerProvider: (provider: { id: string }) => providers.set(provider.id, provider),
      registerCommand: (name: string, def: unknown) => commands.set(name, def),
      registerTool: (def: { name: string }) => tools.push(def.name),
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(event, [...(handlers.get(event) ?? []), fn]);
      },
      events: {
        on: (channel: string) => {
          busListeners.push(channel);
          return () => {};
        },
      },
      getActiveTools: () => [],
      getAllTools: () => [],
    };

    antigravityAcpExtension(fakePi as never);

    expect([...providers.keys()]).toEqual([PROVIDER_ID]);
    expect([...commands.keys()]).toEqual(["antigravity-acp", "gemini-acp"]);
    expect(tools).toEqual(["antigravity_acp_permission"]);
    expect(busListeners).toEqual([]);
    expect(completeAntigravityArguments("")?.map((c) => c.value)).toEqual([
      "doctor",
      "permissions",
      "tool-activity",
    ]);
    expect(handlers.has("session_before_compact")).toBe(true);
    expect(handlers.has("session_compact")).toBe(true);
    for (const fn of handlers.get("session_shutdown") ?? []) {
      await fn(
        { reason: "quit" },
        { sessionManager: { getSessionId: () => "test-sid" }, ui: { setStatus: () => {} } },
      );
    }
  });

  it("projects discovered ACP models and tracks 429 retries, quota notices, and context overflow", () => {
    const state = decodeSessionState({
      sessionId: "acp-1",
      models: {
        currentModelId: "gemini-4-carbon-high",
        availableModels: [
          { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
        ],
      },
    });
    const projected = projectModels(state.models?.availableModels ?? []);
    expect(projected[0]).toMatchObject({
      id: "gemini-4-carbon",
      provider: PROVIDER_ID,
      reasoning: true,
    });
    expect(FALLBACK_MODELS.length).toBeGreaterThan(0);

    expect(
      quotaExhaustion(
        "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 2 hours, 30 minutes.",
        Date.UTC(2026, 11, 12, 0, 0, 0),
      ),
    ).toEqual({ resetAt: "2026-12-12T02:30:00.000Z" });
    expect(
      contextOverflow("The input token count exceeds the maximum number of tokens allowed (1000)."),
    ).toContain("Antigravity context overflow:");
    expect(parseAcpRetry("Encountered retryable api error. retrying in 1.5s")).toEqual({
      delayMs: 1500,
    });

    const fired: string[] = [];
    const tracker = new ResourceExhaustionTracker((msg) => fired.push(msg));
    for (let i = 0; i < 3; i++) {
      tracker.noteStderrLine("Error 429, Message: rate limited, Status: RESOURCE_EXHAUSTED");
      tracker.noteStderrLine("Encountered retryable api error. retrying in 2s");
    }
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain("Antigravity quota exceeded");
  });
});
