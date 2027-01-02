import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { testDirectory } from "./helpers/temp-directory";
import { deferred } from "./helpers/async";
import { stubAgy } from "../agy-stub";
import {
  isRetryableAssistantError,
  normalizeContext,
  type AssistantMessage,
  type Context,
  type Message,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk/unstable";
import type { AntigravityAcpConnection } from "../../src/acp-provider/acp/connection";
import { mapSessionUpdate } from "../../src/acp-provider/acp/events";
import { AntigravityProcess, resolveSupervisorEntry } from "../../src/acp-provider/acp/process";
import { ACP_PROTOCOL_VERSION, ACP_SDK_VERSION } from "../../src/acp-provider/primitives/constants";
import { loadConfig } from "../../src/acp-provider/primitives/config";
import { AntigravityAcpError, redact } from "../../src/acp-provider/primitives/errors";
import {
  acpRetryStatus,
  contextOverflow,
  isHardQuotaError,
  parseAcpRetry,
  quotaExhaustion,
  ResourceExhaustionTracker,
} from "../../src/acp-provider/acp/quota";
import { decodeSessionState } from "../../src/acp-provider/acp/session-state";
import {
  costRatesFor,
  FALLBACK_MODELS,
  projectModels,
  PROVIDER_ID,
  resolveAcpModelId,
  restoreModels,
} from "../../src/acp-provider/primitives/models";
import {
  AntigravityRuntime,
  missingSession,
  type AntigravityConnectionFactory,
} from "../../src/acp-provider/runtime";
import { quotaFromPrompt } from "../../src/acp-provider/status";

it("projects sanitized native retry status until progress or prompt disposal", () => {
  const statuses: Array<string | undefined> = [];
  const exhausted: string[] = [];
  const retry =
    "I1210 14:03:41.126281 112132 machine_generate.go:597] Run: attempt 1 failed (request failed: stream idle timeout (5m0s): context deadline exceeded), retrying in 4s";
  const eof =
    'I1210 14:22:15.786070 114224 machine_generate.go:597] Run: attempt 2 failed (request failed: Post "https://example.invalid/private?value=sensitive": EOF), retrying in 5.236609016s';
  const tracker = new ResourceExhaustionTracker(
    (error) => exhausted.push(error),
    (status) => statuses.push(status),
  );
  expect(
    acpRetryStatus("I1210 14:21:30.403 http_helpers.go:818] URL: https://example.invalid"),
  ).toBeUndefined();
  expect(
    acpRetryStatus("Run: attempt 1 failed (429 RESOURCE_EXHAUSTED), retrying in 4s"),
  ).toBeUndefined();
  tracker.noteStderrLine(retry);
  tracker.noteStderrLine(retry);
  tracker.noteProgress();
  tracker.noteStderrLine(eof);
  tracker.dispose();
  tracker.noteStderrLine(retry);
  expect(statuses).toEqual([
    "Antigravity retry #1 in 4s · stream idle timeout",
    undefined,
    "Antigravity retry #2 in 5s · connection closed",
    undefined,
  ]);
  expect(exhausted).toEqual([]);
  expect(tracker.retryCount).toBe(0);
});

describe("absorbed ACP provider", () => {
  it("reports ACP SDK metadata from service/package.json and the protocol version used at initialize", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(ACP_SDK_VERSION).toBe(manifest.dependencies["@agentclientprotocol/sdk"]);
    expect(ACP_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
    const dist = path.dirname(resolveSupervisorEntry());
    const entry = fs.readFileSync(path.join(dist, "pi-antigravity-acp.mjs"), "utf8");
    expect(entry).toContain(`"@agentclientprotocol/sdk":"${ACP_SDK_VERSION}"`);
  });

  it("keeps the native SDK out of the Pi loader and usable outside the checkout", () => {
    const dist = path.dirname(resolveSupervisorEntry());
    const entry = fs.readFileSync(path.join(dist, "pi-antigravity-acp.mjs"));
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

  it("resolves only Helium variants from the offline and discovered catalogs", () => {
    const efforts = ["low", "medium", "high", "xhigh"] as const;
    const discovered = projectModels(
      efforts.map((effort) => ({ modelId: `gemini-helium-${effort}`, name: "Gemini Helium" })),
    );
    expect(discovered).toHaveLength(1);
    const helium = FALLBACK_MODELS.find((model) => model.id === "gemini-helium")!;
    for (const model of [helium, discovered[0]]) {
      expect(model).toMatchObject({
        id: "gemini-helium",
        name: "Gemini Helium",
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
      for (const effort of efforts) {
        expect(resolveAcpModelId(model, effort)).toBe(`gemini-helium-${effort}`);
      }
    }
    const hydrogen = FALLBACK_MODELS.find((model) => model.id === "gemini-4-hydrogen")!;
    expect(resolveAcpModelId({ ...hydrogen, id: helium.id }, "xhigh")).toBe(helium.id);
  });

  it("projects Antigravity Claude Opus 5.5 and Sonnet 5.5 effort variants into canonical models and restores persisted catalogs", () => {
    const upstream = [
      { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
      { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
      { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
      { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
      { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
      { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
    ];
    const projected = projectModels(upstream);
    expect(projected.map((m) => [m.id, m.name, m.reasoning])).toEqual([
      ["claude-opus-5-5", "Claude Opus 5.5", true],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5", true],
    ]);
    const [opus, sonnet] = projected;
    expect(opus.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "claude-opus-5-5-low",
      medium: "claude-opus-5-5-medium",
      high: "claude-opus-5-5-high",
      xhigh: null,
      max: null,
    });
    expect(opus.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
    expect(sonnet.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "claude-sonnet-5-5-low",
      medium: "claude-sonnet-5-5-medium",
      high: "claude-sonnet-5-5-high",
      xhigh: null,
      max: null,
    });

    for (const [model, base] of [
      [opus, "claude-opus-5-5"],
      [sonnet, "claude-sonnet-5-5"],
    ] as const) {
      expect(resolveAcpModelId(model, "low")).toBe(`${base}-low`);
      expect(resolveAcpModelId(model, "medium")).toBe(`${base}-medium`);
      expect(resolveAcpModelId(model, "high")).toBe(`${base}-high`);
      expect(resolveAcpModelId(model, undefined)).toBe(`${base}-medium`);
      expect(resolveAcpModelId(model, "minimal")).toBe(`${base}-low`);
      expect(resolveAcpModelId(model, "xhigh")).toBe(`${base}-high`);
    }
    // Cross-family stale thinkingLevelMap must not leak Opus variants onto Sonnet.
    expect(resolveAcpModelId({ ...opus, id: sonnet.id }, "high")).toBe(sonnet.id);

    // Round-trip restore of the canonical persisted catalog preserves exact variants & rates.
    expect(restoreModels(projected)).toEqual(projected);

    // Offline restore of a pre-fix persisted catalog (where Claude variants were saved as
    // separate reasoning:false models) collapses them into canonical reasoning models.
    const legacyStored = upstream.map(({ modelId, name }) => ({
      id: modelId,
      name,
      api: PROVIDER_ID,
      provider: PROVIDER_ID,
      reasoning: false,
    }));
    expect(restoreModels(legacyStored)).toEqual(projected);
  });

  it("groups non-parenthesized effort variants by ID base while keeping parenthesized special variants together", () => {
    const nonParenthesized = [
      { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 Low" },
      { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 Medium" },
      { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 High" },
    ];
    const projected = projectModels(nonParenthesized);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "claude-opus-5-5-low",
        medium: "claude-opus-5-5-medium",
        high: "claude-opus-5-5-high",
        xhigh: null,
        max: null,
      },
    });
    expect(
      restoreModels(
        nonParenthesized.map(({ modelId, name }) => ({
          id: modelId,
          name,
          api: PROVIDER_ID,
          provider: PROVIDER_ID,
          reasoning: false,
        })),
      ),
    ).toEqual(projected);

    const specialVariant = projectModels([
      { modelId: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)" },
      { modelId: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)" },
    ]);
    expect(specialVariant).toHaveLength(1);
    expect(specialVariant[0]).toMatchObject({
      id: "gemini-3.1-pro",
      name: "Gemini 3.1 Pro",
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "gemini-3.1-pro-low",
        medium: null,
        high: "gemini-pro-agent",
        xhigh: null,
        max: null,
      },
    });
  });

  it("projects discovered ACP models and tracks 429 retries, quota notices, and context overflow", () => {
    const state = decodeSessionState({
      sessionId: "acp-1",
      models: {
        currentModelId: "gemini-4-carbon-high",
        availableModels: [
          { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
        ],
      },
    });
    const projected = projectModels(state.models?.availableModels ?? []);
    expect(projected[0]).toMatchObject({
      id: "gemini-4-carbon",
      provider: PROVIDER_ID,
      reasoning: true,
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
    });
    expect(projected[1]).toMatchObject({
      id: "gemini-4-neon-medium",
      reasoning: true,
      cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
      thinkingLevelMap: { low: null, medium: "gemini-4-neon-medium", high: null },
    });
    for (const [id, input, output, cacheRead, cacheWrite] of [
      ["gemini-4-hydrogen-xhigh", 1.5, 7.5, 0.075, 0],
      ["gemini-2.5-flash-lite", 0.1, 0.4, 0.01, 0],
      ["claude-opus-5-5", 4, 20, 0.2, 5],
      ["gemini-4-argon", 0, 0, 0, 0],
    ] as const) {
      expect(costRatesFor(id)).toEqual({ input, output, cacheRead, cacheWrite });
    }
    expect(FALLBACK_MODELS.map(({ id }) => id)).not.toContain("gemini-4-argon");
    expect(FALLBACK_MODELS[0]?.id).toBe("gemini-3.8-flash");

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

  it("classifies third-party quota exhaustion as non-retryable without structured metadata", () => {
    expect(isHardQuotaError("rate limit exceeded")).toBe(false);
    for (const notice of [
      "third-party quota reached",
      "Error 429, Message: third-party quota reached, Status: , Details: []",
      "5-hour third-party usage limit reached",
    ]) {
      expect(quotaExhaustion(notice)).toEqual({});
    }
    expect(
      acpRetryStatus("Run: attempt 1 failed (third-party quota reached), retrying in 4s"),
    ).toBeUndefined();

    const track = (lines: string[]) => {
      const events: Array<{ msg: string; hard?: boolean }> = [];
      const tracker = new ResourceExhaustionTracker((msg, hard) => events.push({ msg, hard }));
      for (const line of lines) tracker.noteStderrLine(line);
      return events;
    };

    // Multi-line 429 without Status: RESOURCE_EXHAUSTED fires immediately on retry #1.
    const multiLine = track([
      "Error 429, Message: third-party quota reached, Status: , Details: []",
      "Encountered retryable api error. retrying in 2s",
    ]);
    expect(multiLine).toHaveLength(1);
    expect(multiLine[0].hard).toBe(true);
    expect(multiLine[0].msg).toContain("Antigravity quota exceeded");
    expect(
      isRetryableAssistantError({
        role: "assistant",
        stopReason: "error",
        errorMessage: multiLine[0].msg,
      } as AssistantMessage),
    ).toBe(false);

    // Single-line agy retry log with embedded 429 fires immediately; non-429 does not.
    const singleLine = track([
      "Encountered retryable api error. retrying in 2s. Error: Error 429, Message: 5-hour third-party usage limit reached, Status: , Details: []",
    ]);
    expect(singleLine).toHaveLength(1);
    expect(singleLine[0].hard).toBe(true);
    expect(singleLine[0].msg).toContain("Antigravity quota exceeded");
    expect(
      track([
        "Encountered retryable api error. retrying in 2s. Error: Error 500, Message: prompt quoted third-party quota reached, Status: INTERNAL",
      ]),
    ).toEqual([]);
  });

  it("matches -32002 missing-session errors by data.sessionId or exact agy 1.6.4 message", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const other = "99999999-9999-4999-8999-999999999999";
    const wrap = (cause: unknown, code: "protocol" | "auth" = "protocol") =>
      new AntigravityAcpError(code, "rpc", { cause });

    for (const [error, expected] of [
      [wrap(new RequestError(-32002, `Session not found: ${id}`)), true],
      [wrap(new RequestError(-32002, `Session not found: ${other}`)), false],
      [
        wrap(
          new RequestError(
            -32002,
            `Session not found: ${id} belongs to another app (app data dir "/other") and cannot be loaded or resumed here`,
          ),
        ),
        false,
      ],
      [wrap(new RequestError(-32002, `Session not found: ${id}`, {})), true],
      [wrap(new RequestError(-32002, "Resource not found", { sessionId: id })), true],
      [wrap(new RequestError(-32002, `Session not found: ${id}`, { sessionId: other })), false],
      [wrap(new RequestError(-32603, `Session not found: ${id}`)), false],
      [wrap(new RequestError(-32002, `Session not found: ${id}`), "auth"), false],
    ] as const) {
      expect(missingSession(error, id)).toBe(expected);
    }
  });

  it("filters zero-usage usage_update frames and allows contextWindow up to 1_048_576 while keeping 450_000 default", () => {
    expect(FALLBACK_MODELS[0]?.contextWindow).toBe(450_000);

    expect(
      mapSessionUpdate({
        sessionId: "acp-1",
        update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 },
      }),
    ).toEqual([]);
    expect(
      mapSessionUpdate({
        sessionId: "acp-1",
        update: { sessionUpdate: "usage_update", used: 12_345, size: 1_048_576 },
      }),
    ).toEqual([{ type: "usage", used: 12_345 }]);
    expect(
      mapSessionUpdate({
        sessionId: "acp-1",
        update: { sessionUpdate: "usage_update", used: 0, size: 0 },
      }),
    ).toEqual([]);

    const dir = testDirectory("acp-config-");
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify({ contextWindow: 1_048_576 }));
    expect(loadConfig(file).contextWindow).toBe(1_048_576);
    expect(loadConfig(file).excludedBuiltinSkills).toEqual([
      "antigravity_guide",
      "conversations",
      "run-workflow",
      "swarm_monitor",
      "swarm_pane",
    ]);
    fs.writeFileSync(file, JSON.stringify({ nativeWorkflows: true }));
    expect(loadConfig(file).excludedBuiltinSkills).toEqual([
      "antigravity_guide",
      "conversations",
      "swarm_monitor",
      "swarm_pane",
    ]);
    fs.writeFileSync(
      file,
      JSON.stringify({ nativeWorkflows: true, disabledTools: ["run_workflow"] }),
    );
    expect(loadConfig(file).excludedBuiltinSkills).toContain("run-workflow");
    vi.stubEnv("YAAT_ACP_EXCLUDE_BUILTIN_SKILLS", JSON.stringify([]));
    try {
      expect(loadConfig(file).excludedBuiltinSkills).toEqual([]);
      vi.stubEnv(
        "YAAT_ACP_EXCLUDE_BUILTIN_SKILLS",
        JSON.stringify(["antigravity_guide", "../bad"]),
      );
      expect(loadConfig(file).excludedBuiltinSkills).toEqual(["antigravity_guide"]);
    } finally {
      vi.unstubAllEnvs();
    }
    fs.writeFileSync(file, JSON.stringify({ contextWindow: 1_048_577 }));
    expect(() => loadConfig(file)).toThrow(/1048576/);
  });

  it("omits out-of-range or non-finite numeric quota reset timestamps without throwing", () => {
    const prompt = (quota: Record<string, unknown>) =>
      quotaFromPrompt({ stopReason: "end_turn", _meta: { quota } });

    expect(prompt({ remaining: 5, resetTimestamp: 1_700_000_000 })).toEqual({
      remaining: 5,
      resetAt: "2023-11-14T22:13:20.000Z",
    });
    expect(prompt({ remaining: 5, resetTimestamp: 1_700_000_000_000 })).toEqual({
      remaining: 5,
      resetAt: "2023-11-14T22:13:20.000Z",
    });
    expect(prompt({ remaining: 5, resetAt: "2026-12-26T00:00:00Z" })).toEqual({
      remaining: 5,
      resetAt: "2026-12-26T00:00:00Z",
    });

    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1e16,
      -1e16,
      9e15,
      -9e12,
    ]) {
      expect(prompt({ remaining: 5, resetTimestamp: invalid })).toEqual({ remaining: 5 });
      expect(prompt({ resetTimestamp: invalid })).toBeUndefined();
    }
  });

  it("assembles bounded stderr lines before redacting split secrets, overlong lines, and tail truncation", async () => {
    const secret = "LEAK_SPLIT_SUFFIX_987654";
    const overlongSecret = "OVERLONG_TAIL_SECRET_1234";
    const untermSecret = "UNTERM_BEARER_567890";
    const chunks = [
      "Authorization: Bearer partOne",
      `${secret}\ntoken=sk-123456789012`,
      "TAIL_SK_LEAK\n",
      `cookie: ${"x".repeat(3000)}`,
      `${"y".repeat(1500)}${overlongSecret}`,
      "\n",
      `old-${"a".repeat(3000)}\nnew-${"b".repeat(2000)}\n`,
      `Authorization: Bearer ${untermSecret}`,
    ];
    const dir = testDirectory("acp-stderr-");
    const script = [
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      `const chunks = ${JSON.stringify(chunks)};`,
      "let i = 0;",
      "const emit = () => process.stderr.write(chunks[i++]);",
      "emit();",
      "rl.on('line', (line) => { if (line === 'done') process.exit(0); if (i < chunks.length) emit(); });",
    ].join("\n");

    const proc = new AntigravityProcess({
      cwd: dir,
      nativeCli: { command: process.execPath, args: ["-e", script] },
      env: process.env,
    });
    const lines: string[] = [];
    proc.onStderrLine((line) => lines.push(line));
    let received = 0;
    const waiters = new Set<() => void>();
    proc.child.stderr.on("data", (chunk: string) => {
      received += chunk.length;
      for (const wake of [...waiters]) wake();
    });
    const waitBytes = (target: number) =>
      received >= target
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const check = () => {
              if (received >= target) {
                waiters.delete(check);
                resolve();
              }
            };
            waiters.add(check);
          });

    try {
      let target = 0;
      for (let i = 0; i < chunks.length; i++) {
        target += chunks[i].length;
        if (i > 0) proc.child.stdin.write("next\n");
        await waitBytes(target);
        if (i === 0) expect(proc.stderrTail).not.toContain("partOne");
        if (i === 1) expect(proc.stderrTail).not.toContain("sk-123456789012");
        if (i === 4) {
          expect(proc.stderrTail).toContain("[truncated overlong stderr line]");
          expect(proc.stderrTail).not.toContain(overlongSecret);
        }
      }
      const ended = new Promise<void>((resolve) => {
        proc.child.stderr.once("end", () => resolve());
      });
      proc.child.stdin.write("done\n");
      const exit = await proc.exited;
      await ended;
      expect(exit.code).toBe(0);

      expect(lines).toEqual([
        "Authorization: Bearer <redacted>",
        "token=<redacted>",
        "[truncated overlong stderr line]",
        `old-${"a".repeat(3000)}`,
        `new-${"b".repeat(2000)}`,
      ]);
      const combined = lines.join("\n") + "\n" + proc.stderrTail + "\n" + exit.stderrTail;
      for (const leaked of ["partOne", secret, "TAIL_SK_LEAK", overlongSecret, untermSecret]) {
        expect(combined).not.toContain(leaked);
      }
      expect(exit.stderrTail).not.toContain("old-");
      expect(exit.stderrTail).toContain(`new-${"b".repeat(2000)}`);
      expect(proc.stderrTail).toBe(`new-${"b".repeat(2000)}\nAuthorization: Bearer <redacted>`);
    } finally {
      await proc.close();
    }

    const longHead = redact(`head-${"h".repeat(4085)}sk-1234567890abcdef`);
    expect(longHead).toHaveLength(4_096);
    expect(longHead).toBe(`head-${"h".repeat(4085)}<redac`);
    expect(longHead).not.toContain("sk-123");
  });
});

describe("ACP runtime pi_bash batch dispatch and fingerprint parity", () => {
  const model = { ...FALLBACK_MODELS[0], reasoning: false };
  const bashTool = {
    name: "bash",
    description: "Execute a bash command.",
    parameters: Type.Object({
      command: Type.String(),
      timeout: Type.Optional(Type.Number()),
    }),
  };

  async function callBridgeTool(
    env: NodeJS.ProcessEnv,
    name: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const client = new Client({ name: "acp-peer", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(env.YAAT_MCP_BRIDGE_URL!), {
      requestInit: { headers: { Authorization: `Bearer ${env.YAAT_MCP_BRIDGE_TOKEN!}` } },
    });
    await client.connect(transport);
    try {
      return CallToolResultSchema.parse(
        await client.callTool({ name, arguments: args }, CallToolResultSchema),
      );
    } finally {
      await client.close();
    }
  }

  async function listBridgeTools(env: NodeJS.ProcessEnv) {
    const client = new Client({ name: "acp-peer", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(env.YAAT_MCP_BRIDGE_URL!), {
      requestInit: { headers: { Authorization: `Bearer ${env.YAAT_MCP_BRIDGE_TOKEN!}` } },
    });
    await client.connect(transport);
    try {
      return (await client.listTools()).tools;
    } finally {
      await client.close();
    }
  }

  function createHarness(
    onPrompt: (ctx: {
      env: NodeJS.ProcessEnv;
      sessionId: string;
      signal?: AbortSignal;
      onUpdate: NonNullable<Parameters<AntigravityConnectionFactory>[0]["handlers"]>["onUpdate"];
      cancelled: Promise<void>;
    }) => Promise<{ stopReason: "end_turn" | "cancelled" }>,
    options?: { throwOnHoldAttempt?: number },
  ) {
    const dir = testDirectory("acp-bash-runtime-");
    const env = stubAgy(dir);
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(dir, "pi-home"));
    vi.stubEnv("YAAT_AGY_BIN", env.YAAT_AGY_BIN);
    vi.stubEnv("GEMINI_API_KEY", env.GEMINI_API_KEY);

    let sessionSeq = 0;
    let holdCount = 0;
    let holdAttempts = 0;
    let cancelCount = 0;
    const envs: NodeJS.ProcessEnv[] = [];

    const factory: AntigravityConnectionFactory = (connOpts) => {
      envs.push(connOpts.env);
      const exited = deferred<{
        code: number | null;
        signal: NodeJS.Signals | null;
        stderrTail: string;
      }>();
      let closed = false;
      let alive = true;
      let currentCancelled = deferred<void>();
      const sessionId = `acp-sess-${++sessionSeq}`;
      const state = {
        models: {
          currentModelId: model.id,
          availableModels: [{ modelId: model.id, name: model.name }],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select" as const,
            currentValue: model.id,
            options: [{ value: model.id, name: model.name }],
          },
        ],
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Default" }],
        },
      };

      const fake = {
        get closed() {
          return closed;
        },
        process: {
          get alive() {
            return alive;
          },
          pid: 4000 + sessionSeq,
          generation: 1,
          ignoredStdoutNoiseLines: 0,
          stderrTail: "",
          exited: exited.promise,
        },
        diagnosticsPath: undefined,
        initialize: () => Promise.resolve({ protocolVersion: 1, agentCapabilities: {} }),
        newSession: () => Promise.resolve({ sessionId, ...state }),
        getSessionState: () => state,
        getObservedContextSize: () => undefined,
        bindingReady: () => undefined,
        holdPromptWatchdog: () => {
          holdAttempts += 1;
          if (options?.throwOnHoldAttempt === holdAttempts) {
            throw new Error("simulated watchdog registration failure");
          }
          holdCount += 1;
          let released = false;
          return () => {
            if (released) return;
            released = true;
            holdCount -= 1;
          };
        },
        prompt: async (_req: unknown, signal?: AbortSignal) => {
          currentCancelled = deferred<void>();
          const onAbort = () => {
            cancelCount += 1;
            currentCancelled.resolve();
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
          try {
            return await onPrompt({
              env: connOpts.env,
              sessionId,
              signal,
              onUpdate: connOpts.handlers?.onUpdate,
              cancelled: currentCancelled.promise,
            });
          } finally {
            signal?.removeEventListener("abort", onAbort);
          }
        },
        cancel: () => {
          cancelCount += 1;
          currentCancelled.resolve();
          return Promise.resolve();
        },
        close: () => {
          if (!closed) {
            closed = true;
            alive = false;
            exited.resolve({ code: 0, signal: null, stderrTail: "" });
          }
          return Promise.resolve();
        },
      };
      return fake as unknown as AntigravityAcpConnection;
    };

    const runtime = new AntigravityRuntime(factory, "yolo");
    const cleanup = async () => {
      await runtime.close();
      vi.unstubAllEnvs();
    };
    return {
      runtime,
      cleanup,
      getSessionCount: () => sessionSeq,
      getHoldCount: () => holdCount,
      getCancelCount: () => cancelCount,
      envs,
    };
  }

  it("keeps fingerprint parity across turns and replayContinuation without spurious rebinds", async () => {
    const harness = createHarness(async ({ sessionId, onUpdate }) => {
      await onUpdate?.({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "done" },
        },
      });
      return { stopReason: "end_turn" };
    });

    try {
      let builtin = true;
      harness.runtime.setSessionBuiltinTools("s-fp", (name) => builtin && name === "bash");

      const ctx1: Context = {
        systemPrompt: "sys",
        tools: [bashTool],
        messages: [{ role: "user", content: "turn 1", timestamp: 1 }],
      };
      const r1 = await harness.runtime.stream(model, ctx1, { sessionId: "s-fp" }).stream.result();
      expect(r1.stopReason, r1.errorMessage).toBe("stop");
      expect(harness.getSessionCount()).toBe(1);
      const tools1 = await listBridgeTools(harness.envs[0]);
      expect(tools1.find((t) => t.name === "pi_bash")?.inputSchema.properties).toHaveProperty(
        "commands",
      );

      // replayContinuation must match binding.toolFingerprint with the same builtin predicate.
      const projected = normalizeContext({
        systemPrompt: "sys",
        tools: [bashTool],
        messages: [...ctx1.messages, r1],
      }).messages;
      await expect(
        harness.runtime.replayContinuation("s-fp", model, model.id, projected),
      ).resolves.toMatchObject({ unseenStart: 2 });

      // Turn 2 with identical builtin bash reuses the warm binding (zero rebinds).
      const ctx2: Context = {
        systemPrompt: "sys",
        tools: [bashTool],
        messages: [...ctx1.messages, r1, { role: "user", content: "turn 2", timestamp: 2 }],
      };
      const r2 = await harness.runtime.stream(model, ctx2, { sessionId: "s-fp" }).stream.result();
      expect(r2.stopReason).toBe("stop");
      expect(harness.getSessionCount()).toBe(1);

      // When bash is overridden by a non-builtin tool, Turn 3 detects the fingerprint change and rebinds.
      builtin = false;
      const ctx3: Context = {
        systemPrompt: "sys",
        tools: [bashTool],
        messages: [...ctx2.messages, r2, { role: "user", content: "turn 3", timestamp: 3 }],
      };
      const r3 = await harness.runtime.stream(model, ctx3, { sessionId: "s-fp" }).stream.result();
      expect(r3.stopReason).toBe("stop");
      expect(harness.getSessionCount()).toBe(2);
      const tools2 = await listBridgeTools(harness.envs[1]);
      expect(tools2.find((t) => t.name === "pi_bash")?.inputSchema.properties).not.toHaveProperty(
        "commands",
      );
    } finally {
      await harness.cleanup();
    }
  });

  it("flushes parallel pi_bash batch in one synchronous assistant slice and returns out-of-order results in input order", async () => {
    let observedBatchResult: CallToolResult | undefined;
    const harness = createHarness(async ({ env, sessionId, onUpdate }) => {
      observedBatchResult = await callBridgeTool(env, "pi_bash", {
        commands: ["echo alpha", "false", "echo gamma"],
      });
      await onUpdate?.({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "all handled" },
        },
      });
      return { stopReason: "end_turn" };
    });

    try {
      harness.runtime.setSessionBuiltinTools("s-batch", (name) => name === "bash");
      const userMsg: Message = { role: "user", content: "run batch", timestamp: 1 };
      const writer = harness.runtime.stream(
        model,
        { systemPrompt: "sys", tools: [bashTool], messages: [userMsg] },
        { sessionId: "s-batch" },
      );
      let macrotaskRanAfterLastToolCall = false;
      let flushedSynchronously = false;
      for await (const event of writer.stream) {
        if (event.type === "toolcall_end" && event.toolCall.arguments.command === "echo gamma") {
          setImmediate(() => {
            macrotaskRanAfterLastToolCall = true;
          });
        }
        if (event.type === "done") {
          flushedSynchronously = !macrotaskRanAfterLastToolCall;
        }
      }
      const firstSlice = await writer.stream.result();

      expect(flushedSynchronously).toBe(true);
      expect(firstSlice.stopReason).toBe("toolUse");
      const toolCalls = firstSlice.content.filter((b): b is ToolCall => b.type === "toolCall");
      expect(toolCalls.map((c) => [c.name, c.arguments])).toEqual([
        ["bash", { command: "echo alpha" }],
        ["bash", { command: "false" }],
        ["bash", { command: "echo gamma" }],
      ]);
      expect(harness.getHoldCount()).toBe(3);

      // Deliver tool results out of order: #3, #2 (error), #1.
      const continuation = await harness.runtime
        .stream(
          model,
          {
            systemPrompt: "sys",
            tools: [bashTool],
            messages: [
              userMsg,
              firstSlice,
              {
                role: "toolResult",
                toolCallId: toolCalls[2].id,
                toolName: "bash",
                content: [{ type: "text", text: "gamma-out" }],
                isError: false,
                timestamp: 2,
              },
              {
                role: "toolResult",
                toolCallId: toolCalls[1].id,
                toolName: "bash",
                content: [{ type: "text", text: "exit 1" }],
                isError: true,
                timestamp: 3,
              },
              {
                role: "toolResult",
                toolCallId: toolCalls[0].id,
                toolName: "bash",
                content: [{ type: "text", text: "alpha-out" }],
                isError: false,
                timestamp: 4,
              },
            ],
          },
          { sessionId: "s-batch" },
        )
        .stream.result();

      expect(continuation.stopReason).toBe("stop");
      expect(harness.getHoldCount()).toBe(0);
      expect(observedBatchResult?.isError).toBe(false);
      expect(observedBatchResult?.content[0]).toEqual({
        type: "text",
        text: [
          "3 commands completed, 1 failed.",
          "[1] OK (9 bytes)",
          "[2] FAILED (6 bytes)",
          "[3] OK (9 bytes)",
          "",
          "--- [1] ---",
          "alpha-out",
          "",
          "--- [2] ---",
          "exit 1",
          "",
          "--- [3] ---",
          "gamma-out",
        ].join("\n"),
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("rolls back pendingTools and watchdog holds cleanly when batch registration throws mid-loop", async () => {
    let observedBatchResult: CallToolResult | undefined;
    const harness = createHarness(
      async ({ env, sessionId, onUpdate }) => {
        observedBatchResult = await callBridgeTool(env, "pi_bash", {
          commands: ["cmd-1", "cmd-2", "cmd-3"],
        });
        await onUpdate?.({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "recovered" },
          },
        });
        return { stopReason: "end_turn" };
      },
      { throwOnHoldAttempt: 2 },
    );

    try {
      harness.runtime.setSessionBuiltinTools("s-rollback", (name) => name === "bash");
      const finalMsg = await harness.runtime
        .stream(
          model,
          {
            systemPrompt: "sys",
            tools: [bashTool],
            messages: [{ role: "user", content: "trigger rollback", timestamp: 1 }],
          },
          { sessionId: "s-rollback" },
        )
        .stream.result();

      expect(finalMsg.stopReason).toBe("stop");
      expect(finalMsg.content.some((b) => b.type === "toolCall")).toBe(false);
      expect(harness.getHoldCount()).toBe(0);
      expect((await harness.runtime.snapshot()).processes[0]?.waitingForTools).toBe(0);
      expect(observedBatchResult?.isError).toBe(true);
      expect(
        observedBatchResult?.content[0]?.type === "text" ? observedBatchResult.content[0].text : "",
      ).toContain("3 commands completed, 3 failed.");
    } finally {
      await harness.cleanup();
    }
  });

  it("cancels parked batch invocations and releases watchdog holds cleanly on turn abort", async () => {
    const batchDone = deferred<CallToolResult>();
    const harness = createHarness(async ({ env, cancelled }) => {
      const result = await callBridgeTool(env, "pi_bash", {
        commands: ["sleep 10", "sleep 20"],
      });
      batchDone.resolve(result);
      await cancelled;
      return { stopReason: "cancelled" };
    });

    try {
      harness.runtime.setSessionBuiltinTools("s-abort", (name) => name === "bash");
      const abort = new AbortController();
      const firstSlice = await harness.runtime
        .stream(
          model,
          {
            systemPrompt: "sys",
            tools: [bashTool],
            messages: [{ role: "user", content: "run and abort", timestamp: 1 }],
          },
          { sessionId: "s-abort", signal: abort.signal },
        )
        .stream.result();

      expect(firstSlice.stopReason).toBe("toolUse");
      expect(harness.getHoldCount()).toBe(2);
      expect((await harness.runtime.snapshot()).processes[0]?.waitingForTools).toBe(2);

      abort.abort();
      const result = await batchDone.promise;
      expect(result.isError).toBe(true);
      expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain(
        "Pi turn was aborted before returning the tool result",
      );
      expect(harness.getHoldCount()).toBe(0);
      expect((await harness.runtime.snapshot()).processes[0]?.waitingForTools).toBe(0);
      expect(harness.getCancelCount()).toBe(1);
    } finally {
      await harness.cleanup();
    }
  });
});
