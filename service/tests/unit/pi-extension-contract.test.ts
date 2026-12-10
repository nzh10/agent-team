// @module-tag mixed-tier
import { once } from "node:events";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
import {
  convertToLlm,
  createToolSearchExtension,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { piFrames } from "../snap/pi-wire";
import {
  contentText,
  isRetryableAssistantError,
  type AssistantMessage,
  type Message,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import piExtension from "../../src/session/pi-extension";
import piTransientRetry, {
  normalizeTransientBackendError,
} from "../../src/session/pi-transient-retry";
import piBashTimeout from "../../src/session/pi-bash-timeout";
import { ACP } from "../../src/session/acp/auth";
import {
  encodePiPairedPrompt,
  PI_PANEL_CONTEXT_TYPE,
  signPiRecoveryPrompt,
} from "../../src/session/pi-recovery";
import {
  acpCheckpointDetector,
  projectAcpReminders,
} from "../../src/session/acp/checkpoint-reminder";
import { testDirectory } from "./helpers/temp-directory";
import { acpProfileLayout, yaatLayout } from "../../src/storage/layout";
import {
  createPiBranchedSession,
  dispatchAttempt,
  hasPersistedPiReport,
  persistedInput,
} from "../../src/session/pi-storage";
import { verifiesPiSession } from "../../src/usage/workspace-bindings";
import { panelToolset, dispatchPanelTool } from "../../src/session/panel-dispatch";
import {
  leadToolset,
  standaloneToolset,
  workerToolset,
  type PanelApi,
} from "../../src/project/tools";
import { type PanelToolset } from "../../src/session/panel-tools";
import type { Project } from "../../src/project/store";
import { setupProjects } from "./projectHarness";

afterEach(() => {
  vi.unstubAllEnvs();
});
async function fixture(
  child?: "env" | "header",
  agentDir?: string,
  model?: object,
  restored: string[] = [],
  savedSession?: SessionManager,
  bashPath?: string,
  shellPath?: string,
) {
  const frames: ToHost[] = [];
  let peer!: PanelSocket;
  const server = createServer((socket) => {
    peer = new PanelSocket(socket);
    peer.read<ToHost>((op) => frames.push(op));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  for (const [key, value] of Object.entries({
    YAAT_PANEL_PORT: String((server.address() as AddressInfo).port),
    YAAT_PANEL_KEY: "test",
    YAAT_PANEL_TOKEN: "offline",
    PI_SUBAGENT_CHILD: child === "env" ? "1" : undefined,
    PI_CODING_AGENT_DIR: agentDir,
    YAAT_PI_SUBAGENTS_ROOT: undefined,
  }))
    vi.stubEnv(key, value);
  const hooks = new Map<string, (e: object, ctx: object) => unknown>();
  const registered = new Map<
    string,
    { name: string; parameters: object; sourceInfo?: { path: string } }
  >();
  if (bashPath)
    registered.set("bash", { name: "bash", parameters: {}, sourceInfo: { path: bashPath } });
  let active = ["read", ...restored];
  const pi = {
    registerCommand: () => {},
    events: { on: () => () => {} },
    on: (name: string, f: (e: object, ctx: object) => unknown) => hooks.set(name, f),
    getSettings: () => ({ shellPath, shellCommandPrefix: "export YAAT_PREFIX=works" }),
    getAllTools: () => [...registered.values()],
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    registerTool: (t: { name: string; parameters: object }) => registered.set(t.name, t),
  } as unknown as ExtensionAPI;
  await createToolSearchExtension()(pi);
  piExtension(pi);
  const sessionManager = {
    getSessionId: () => "session",
    getSessionFile: () => undefined,
    getHeader: () => ({ parentSession: child === "header" ? "owner" : undefined }),
  };
  const refresh = vi.fn(async (_options: { allowNetwork: boolean }) => {});
  const modelRegistry = {
    getProvider: () => undefined,
    getProviderAuthStatus: () => ({}),
    refresh,
  };
  const ctx = {
    cwd: process.cwd(),
    sessionManager: savedSession ?? sessionManager,
    modelRegistry,
    model,
  };
  const run = (name: string, e = {}, context: object = ctx) => hooks.get(name)!(e, context);
  hooks.get("session_start")?.({}, ctx);
  onTestFinished(async () => {
    hooks.get("session_shutdown")?.({}, ctx);
    peer?.close();
    await once(server.close(), "close");
  });
  if (!child)
    await vi.waitFor(() =>
      expect(frames[0]).toEqual({ kind: "auth", key: "test", token: "offline" }),
    );
  return {
    run,
    pi,
    ctx,
    refresh,
    registered,
    frames,
    active: () => active,
    send: (f: object) => peer.send(f),
    end: () => peer.close(),
  };
}
it("adds the bash default and explains only its actual timeout status", async () => {
  const { run } = await fixture();
  const status = "Command timed out after 60 seconds";
  const background = `${status}. The shell exited with code 7 after 0.2 seconds, but background processes it started kept writing output until the timeout.`;
  const note =
    "YAAT applied its 60s default because no timeout was specified. For longer work, pass timeout explicitly.";
  const result = (text: string, timeout?: number, isError = true) => {
    const input = { command: "fixture", ...(timeout !== undefined && { timeout }) };
    const call = { toolName: "bash", input };
    run("tool_call", call);
    expect(input).toHaveProperty("timeout", timeout ?? 60);
    return run("tool_result", { ...call, isError, content: [{ type: "text", text }] });
  };
  for (const text of [status, `stdout\nstderr\n\n${background}`])
    expect(result(text)).toEqual({ content: [{ type: "text", text: `${text}\n\n${note}` }] });
  for (const timeout of [60, 0, -1]) expect(result(status, timeout)).toBeUndefined();
  expect(result(status, undefined, false)).toBeUndefined();
  for (const end of ["Command exited with code 1", "Command aborted"])
    expect(result(`${status}\n\n${end}`)).toBeUndefined();
});
it.each([
  "fit",
  "other",
  "partial",
  "wire-limit",
  "split-turn",
  "indivisible",
  "tool-span",
  "stop",
  "timeout",
  "failure",
  "no-reduction",
  "retry-fits",
  "retry-blocked",
  "retry-window",
  "manual-window",
  "unpaired-call",
  "custom-retry",
])("handles %s ACP compaction through the extension hook", { tags: ["fast"] }, async (mode) => {
  const dir = testDirectory("yaat-acp-compact-");
  const session = SessionManager.create(dir, dir);
  const provider = mode === "other" ? "offline-other" : "antigravity-acp";
  const model = {
    api: provider,
    provider,
    id: "current",
    reasoning: true,
    contextWindow: mode.endsWith("-window") ? 28_000 : 300_000,
    maxTokens: 4096,
  };
  const { run, ctx } = await fixture("env", dir, model, [], session);
  const first = session.appendMessage({
    role: "user",
    content: mode === "indivisible" ? "🙂".repeat(46_000) : "old request",
    timestamp: 1,
  });
  const fullCut = mode === "split-turn" || mode === "custom-retry";
  const previousSummary = "prior decision " + (fullCut ? "S".repeat(178_400) : "");
  session.appendCompaction(
    previousSummary,
    first,
    500,
    {
      readFiles: ["prior.ts"],
      modifiedFiles: ["changed.ts"],
      yaatAcp: true,
    },
    true,
  );
  const usage = {
    input: 2,
    output: 3,
    cacheRead: 5,
    cacheWrite: 7,
    reasoning: 2,
    totalTokens: 17,
    cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10, totalFromProvider: true },
  };
  const assistant = {
    role: "assistant",
    api: provider,
    provider,
    model: model.id,
    timestamp: 2,
    usage,
  } as const;
  const image = { type: "image", data: "aW1hZ2UtZml4dHVyZQ==", mimeType: "image/png" } as const;
  if (mode === "unpaired-call")
    session.appendMessage({
      ...assistant,
      stopReason: "aborted",
      content: [
        { type: "toolCall", id: "no-result", name: "read", arguments: { path: "artifact.png" } },
      ],
    });
  const history: Message[] = [
    {
      role: "user",
      content: `stale before edit data:image/png;base64,${image.data}`,
      timestamp: 2,
    },
    {
      ...assistant,
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: "read-1",
          name: "read",
          arguments: {
            path: "artifact.png",
            ...(mode === "tool-span" && { extra: "T".repeat(177_000) }),
          },
        },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "read-1",
      toolName: "read",
      isError: false,
      content: [
        {
          type: "text",
          text: "R".repeat(fullCut ? 2 : 4000) + "END RESULT",
        },
        image,
      ],
      timestamp: 2,
    },
  ];
  const priorIds = history.map((message) => session.appendMessage(message));
  const oldText =
    (mode === "indivisible" ? "🙂".repeat(46_000) : "edited request ".repeat(fullCut ? 1 : 100)) +
    `data:image/png;base64,${image.data}`;
  session.appendContextEdit(priorIds[0], { content: oldText });
  const omitted = session.appendCustomMessageEntry("test", "secret omitted context", false);
  session.appendContextEdit(omitted, null);
  const text =
    mode === "fit"
      ? "X".repeat(175_000)
      : fullCut
        ? " /plan".repeat(40)
        : mode === "wire-limit"
          ? " /plan".repeat(20_000)
          : mode.endsWith("-window")
            ? "X".repeat(190_000)
            : "🙂漢".repeat(30_000);
  const prefix: UserMessage = {
    role: "user",
    content: [{ type: "text", text }, image],
    timestamp: 3,
  };
  const prefixId = session.appendMessage(prefix);
  const keptMessages: Message[] = [
    { ...assistant, stopReason: "stop", content: [{ type: "text", text: "retained message" }] },
  ];
  if (mode.startsWith("retry")) {
    keptMessages.push({
      role: "user",
      timestamp: 4,
      content: mode === "retry-blocked" ? "🙂".repeat(46_000) : "continue this request",
    });
  }
  const [kept] = keptMessages.map((message) => session.appendMessage(message));
  session.appendContextEdit(kept, { content: "edited retained message" });
  if (mode === "custom-retry")
    session.appendCustomMessageEntry(PI_PANEL_CONTEXT_TYPE, "next panel request", false);
  const signal = new AbortController();
  const notify = vi.fn();
  const requests: string[] = [];
  const streamSimple = vi.fn(
    (...args: Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>) => {
      const [selected, request, options] = args;
      expect(selected).toBe(model);
      expect(options).toMatchObject({
        cacheRetention: "none",
        reasoning: "high",
      });
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.sessionId).toBeTypeOf("string");
      const user = request.messages.at(-1)!;
      expect(user.role).toBe("user");
      expect(typeof user.content).toBe("string");
      const prompt = contentText(user.content);
      const escaped = prompt.replace(
        /(^|[\s\x1c-\x1f\x85])\/(?=(?:plan|usage|logout)(?:[\s\x1c-\x1f\x85]|$))/giu,
        "$1\u200b/",
      );
      expect(
        Buffer.byteLength(
          `# Pi session instructions\n\n${request.systemPrompt}\n\n---\n\n# Current Pi user request${escaped}`,
        ),
      ).toBeLessThanOrEqual(180_000);
      requests.push(prompt);
      if (mode === "stop") signal.abort();
      const stopReason = mode === "failure" ? "length" : "stop";
      return {
        result: () =>
          mode === "timeout" || mode === "stop"
            ? new Promise(() => {})
            : Promise.resolve<AssistantMessage>({
                ...assistant,
                stopReason,
                content: [
                  {
                    type: "text",
                    text:
                      mode === "no-reduction"
                        ? "no reduction ".repeat(10_000)
                        : "offline checkpoint",
                  },
                ],
              }),
      };
    },
  );
  const preparation = {
    firstKeptEntryId: kept,
    tokensBefore: 140_000,
    previousSummary,
    messagesToSummarize: [{ ...history[0], content: oldText } as UserMessage, ...history.slice(1)],
    turnPrefixMessages: [prefix],
    isSplitTurn: true,
    fileOps: {
      read: new Set(["artifact.png", "uncommitted.ts"]),
      written: new Set<string>(),
      edited: new Set<string>(),
    },
    settings: { enabled: true, reserveTokens: 275_000, keepRecentTokens: 36 },
  };
  const willRetry = mode.startsWith("retry") || mode === "custom-retry";
  const event: SessionBeforeCompactEvent = {
    type: "session_before_compact",
    reason: willRetry ? "overflow" : "manual",
    willRetry,
    preparation,
    branchEntries: session.getBranch(),
    signal: signal.signal,
    customInstructions: "focus tag",
  };
  const before = session.buildSessionProjection().messages;
  let restoreTimeout: (() => void) | undefined;
  if (mode === "timeout") {
    vi.useFakeTimers();
    // Node's AbortSignal.timeout uses an internal timer. Drive it with Vitest's clock.
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("deadline reached", "TimeoutError")), ms);
      return controller.signal;
    });
    restoreTimeout = () => deadline.mockRestore();
  }
  let result: SessionBeforeCompactResult | undefined;
  try {
    const pending = run("session_before_compact", event, {
      ...ctx,
      thinkingLevel: "high",
      modelRegistry: { streamSimple },
      ui: { notify },
    }) as Promise<SessionBeforeCompactResult | undefined>;
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(14 * 60_000);
    result = await pending;
  } finally {
    if (mode === "timeout") {
      restoreTimeout?.();
      vi.useRealTimers();
    }
  }
  if (mode === "fit" || mode === "other") {
    expect(result).toBeUndefined();
    expect(streamSimple).not.toHaveBeenCalled();
    expect(preparation.fileOps.read.has("prior.ts")).toBe(mode === "fit");
    return;
  }
  const errors: Record<string, string> = {
    indivisible: "first indivisible context unit",
    failure: "incomplete summary (length)",
    "no-reduction": "does not reduce",
    "retry-blocked": "cannot safely retry",
    "retry-window": "insufficient model-window headroom",
    timeout: "deadline reached",
  };
  if (mode === "stop" || mode in errors) {
    expect(result).toEqual({ cancel: true });
    expect(streamSimple).toHaveBeenCalledTimes(
      ["indivisible", "retry-blocked"].includes(mode) ? 0 : 1,
    );
    expect(session.buildSessionProjection().messages).toEqual(before);
    if (mode === "stop") expect(notify).not.toHaveBeenCalled();
    else
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(errors[mode]),
        "error",
      );
    return;
  }
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain(previousSummary);
  expect(requests[0]).toContain("edited request");
  expect(requests[0]).not.toMatch(
    /secret omitted context|stale before edit|retained message|aW1hZ2UtZml4dHVyZQ/,
  );
  if (mode === "tool-span") {
    expect(requests[0]).not.toContain("artifact.png");
  } else {
    expect(requests[0]).toContain("[Image from artifact.png; pixels omitted]");
    if (!fullCut) expect(requests[0]).toContain("more characters truncated]");
  }
  if (fullCut) {
    expect(requests[0]).toContain(`[Image from Pi session entry ${prefixId}; pixels omitted]`);
    expect(requests[0]).toContain(text);
  } else expect(requests[0]).not.toContain(text);
  expect(notify).not.toHaveBeenCalled();
  const firstKeptEntryId = mode === "tool-span" ? priorIds[1] : fullCut ? kept : prefixId;
  expect(result?.compaction).toMatchObject({
    firstKeptEntryId,
    tokensBefore: 140_000,
    details: {
      readFiles: mode === "tool-span" ? ["prior.ts"] : ["artifact.png", "prior.ts"],
      modifiedFiles: ["changed.ts"],
      yaatAcp: true,
    },
    usage,
  });
  const checkpoint = result!.compaction!;
  const retained = session.buildSessionProjection().entries;
  const tail = retained.slice(
    retained.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId),
  );
  session.appendCompaction(
    checkpoint.summary,
    checkpoint.firstKeptEntryId,
    checkpoint.tokensBefore,
    checkpoint.details,
    true,
    checkpoint.usage,
  );
  expect(session.buildSessionProjection().entries.slice(1)).toEqual(tail);
  await run("session_compact", { fromExtension: true }, { ...ctx, ui: { notify } });
  if (fullCut) expect(notify).not.toHaveBeenCalled();
  else
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("partially compacted"),
      "info",
    );
});

function overlayEnv() {
  vi.stubEnv("AGY_ACP_BIN", "/opt/bin/yaat-agy-acp");
  vi.stubEnv("YAAT_AGY_MCP_TRANSPORT", undefined);
  vi.stubEnv("YAAT_AGY_MCP_TIMEOUT_SECONDS", undefined);
}

it.skipIf(process.platform !== "linux").each(["~/bin/bash", "file:///bin/bash"])(
  "uses the configured shell %s and the long overlay deadline only for ACP at execution time",
  { tags: ["fast"] },
  async (shellPath) => {
    overlayEnv();
    vi.stubEnv("HOME", "/");
    const h = await fixture(
      undefined,
      undefined,
      { provider: "native" },
      ["bash"],
      undefined,
      "builtin:bash",
      shellPath,
    );
    // This is the provenance predicate used by the provider's 150-second clamp.
    expect(
      h.pi.getAllTools().some((t) => t.name === "bash" && t.sourceInfo?.path === "builtin:bash"),
    ).toBe(false);
    const bash = h.registered.get("bash") as unknown as Parameters<ExtensionAPI["registerTool"]>[0];
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      for (const [provider, timeout, expected] of [
        [ACP, 240, 240],
        [ACP, 2000, 1790],
        ["native", 2000, 2000],
        [ACP, undefined, 60],
      ] as const) {
        const args = { command: 'printf %s "$YAAT_PREFIX"', timeout };
        h.run("tool_call", { toolName: "bash", input: args });
        timer.mockClear();
        const ctx = { ...h.ctx, model: { provider } } as unknown as Parameters<
          typeof bash.execute
        >[4];
        const result = await bash.execute("id", args, undefined, undefined, ctx);
        expect(result.content).toContainEqual({ type: "text", text: "works" });
        expect(timer).toHaveBeenCalledWith(expect.any(Function), expected * 1000);
      }
    } finally {
      timer.mockRestore();
    }
  },
);

it.each([
  ["dynamic", "YAAT_AGY_MCP_TRANSPORT", "http"],
  ["invalid transport", "YAAT_AGY_MCP_TRANSPORT", "unknown"],
  ["unconfigured", "AGY_ACP_BIN", undefined],
  ["unknown runtime", "AGY_ACP_BIN", "/opt/bin/other"],
  ["short deadline", "YAAT_AGY_MCP_TIMEOUT_SECONDS", "180"],
  ["invalid deadline", "YAAT_AGY_MCP_TIMEOUT_SECONDS", "1800oops"],
  ["child env", undefined, undefined],
  ["child header", undefined, undefined],
  ["custom bash", undefined, undefined],
  ["inactive bash", undefined, undefined],
  ["read-only", "YAAT_READ_ONLY", "1"],
] as const)(
  "preserves bash provenance and activation for %s",
  { tags: ["fast"] },
  async (mode, key, value) => {
    overlayEnv();
    if (key) vi.stubEnv(key, value);
    const source = mode === "custom bash" ? "custom.ts" : "builtin:bash";
    const active = mode === "inactive bash" || mode === "read-only" ? [] : ["bash"];
    const child = mode === "child env" ? "env" : mode === "child header" ? "header" : undefined;
    const h = await fixture(child, undefined, { provider: ACP }, active, undefined, source);
    expect(h.pi.getAllTools().find((t) => t.name === "bash")?.sourceInfo?.path).toBe(source);
    expect(h.active().includes("bash")).toBe(active.includes("bash"));
  },
);

it(
  "loads the required child bash hook without registering or activating tools",
  { tags: ["fast"] },
  () => {
    const on = vi.fn<(event: string, cb: unknown) => void>();
    // A child may have subagent_command or a read-only loadout. No registry APIs are needed.
    piBashTimeout({ on } as unknown as ExtensionAPI);
    expect(on.mock.calls.map(([name]) => name)).toEqual(["tool_call", "tool_result"]);
  },
);

const tools = (label: string): PanelToolset => ({
  instructions: "panel",
  tools: [
    {
      tier: "core" as const,
      access: "write" as const,
      name: "finish_task",
      description: "Finish",
      shape: { summary: z.string().describe(label) },
      handler: () => Promise.resolve("done"),
    },
  ],
});
it("updates same-name schemas, ignores older versions, and reactivates current tools only on reconnect", async () => {
  const h = await fixture();
  h.send(panelToolset(1, tools("old")));
  await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
  h.send(panelToolset(3, tools("new")));
  h.send(panelToolset(2, null));
  await vi.waitFor(() =>
    expect(JSON.stringify(h.registered.get("finish_task")?.parameters)).toContain('"new"'),
  );
  const attempts = () => h.frames.filter((f) => f.kind === "auth").length;
  expect(attempts()).toBe(1);
  h.end();
  await vi.waitFor(() => expect(h.active()).toEqual(["read"]));
  await vi.waitFor(() => expect(attempts()).toBe(2));
  h.send(panelToolset(3, tools("new")));
  await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
  h.send({ kind: "auth_error", code: "unauthorized" });
  await vi.waitFor(() => expect(h.active()).toEqual(["read"]));
  await new Promise((done) => setTimeout(done, 350));
  expect(attempts()).toBe(2);
});
const responses = {
  api: "openai-responses",
  compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
};
it(
  "loads deferred tools through Pi search, retains them across turns and hides revoked grants",
  { tags: ["fast"] },
  async () => {
    const h = await fixture(undefined, undefined, responses);
    const set = workerToolset({} as PanelApi, "w", { id: "p", name: "P" } as Project, "/tmp/notes");
    const frame = panelToolset(1, set);
    expect(frame.tools.find((t) => t.name === "query_history")?.tier).toBe("deferred");
    h.send(frame);
    await vi.waitFor(() => expect(h.active()).toContain("tool_search"));
    expect(h.active()).not.toContain("query_history");
    expect(h.registered.get("query_history")).toMatchObject({
      exposure: "deferred",
      annotations: { readOnlyHint: true },
    });
    expect(h.registered.get("ask_questions")).toMatchObject({ exposure: "model-only" });
    expect(h.registered.get("finish_task")).toMatchObject({ annotations: { readOnlyHint: false } });
    const search = h.registered.get("tool_search") as unknown as {
      execute(
        id: string,
        args: { query: string; limit: number },
      ): Promise<{ details: { loaded: string[] } }>;
    };
    expect(
      (await search.execute("s", { query: "query_history", limit: 1 })).details.loaded,
    ).toEqual(["query_history"]);
    const options = { selectedTools: h.active(), sections: {} };
    await h.run("before_agent_start", { systemPromptOptions: options });
    expect(options.selectedTools).toContain("query_history");
    h.end();
    await vi.waitFor(() => expect(h.frames.filter((f) => f.kind === "auth")).toHaveLength(2));
    expect(h.registered.get("query_history")).toMatchObject({ exposure: "hidden" });
    expect(h.active()).not.toContain("tool_search");
    h.send(frame);
    await vi.waitFor(() => expect(h.active()).toContain("query_history"));
    h.send(panelToolset(2, standaloneToolset()));
    await vi.waitFor(() =>
      expect(h.registered.get("query_history")).toMatchObject({ exposure: "hidden" }),
    );
    expect(h.active()).not.toContain("query_history");
    expect(h.active()).not.toContain("tool_search");
    expect(
      (await search.execute("s", { query: "query_history", limit: 1 })).details.loaded,
    ).toEqual([]);
    h.send({ ...frame, version: 3 });
    await vi.waitFor(() =>
      expect(h.registered.get("query_history")).toMatchObject({ exposure: "deferred" }),
    );
    expect(h.active()).not.toContain("query_history");
  },
);
it.each([
  ["anthropic-messages", "supportsMidConvoToolChanges", true, true],
  ["anthropic-messages", "supportsMidConvoToolAdditions", true, false],
  ["openai-completions", "supportsMidConvoToolAdditions", true, true],
  ["openai-completions", "supportsAdditionalTools", true, false],
  ["openai-responses", "supportsToolSearch", true, true],
  ["azure-openai-responses", "supportsAdditionalTools", true, true],
  ["openai-codex-responses", "supportsToolSearch", true, true],
  ["openai-responses", "supportsAdditionalTools", false, false],
  ["unknown", "supportsToolSearch", true, false],
] as const)(
  "selects the correct exposure for %s with %s and mid-conversation system messages %s",
  { tags: ["fast"] },
  async (api, flag, system, defer) => {
    const h = await fixture(undefined, undefined, {
      api,
      compat: { [flag]: true, supportsMidConvoSystemMessages: system },
    });
    h.send(
      panelToolset(
        1,
        workerToolset({} as PanelApi, "w", { id: "p", name: "P" } as Project, "/tmp/notes"),
      ),
    );
    await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
    expect(h.active().includes("query_history")).toBe(!defer);
  },
);
it(
  "clears eager fallback from the base selection when switching models",
  { tags: ["fast"] },
  async () => {
    const h = await fixture();
    h.send(
      panelToolset(
        1,
        workerToolset({} as PanelApi, "w", { id: "p", name: "P" } as Project, "/tmp/notes"),
      ),
    );
    await vi.waitFor(() => expect(h.active()).toContain("query_history"));
    for (let i = 0; i < 2; i++) {
      const options = { selectedTools: [...h.active()], sections: {} };
      await h.run(
        "before_agent_start",
        { systemPromptOptions: options },
        { ...h.ctx, model: responses },
      );
      expect(options.selectedTools).not.toContain("query_history");
      expect(h.active()).not.toContain("query_history");
    }
  },
);
it(
  "drops automatic core selections on role demotion and retains search activations",
  { tags: ["fast"] },
  async () => {
    const h = await fixture(undefined, undefined, responses);
    const frame = (version: number, unreported: boolean) =>
      panelToolset(
        version,
        workerToolset(
          {} as PanelApi,
          "w",
          { id: "p", name: "P" } as Project,
          "notes",
          false,
          unreported,
        ),
      );
    h.send(frame(1, true));
    await vi.waitFor(() => expect(h.active()).toContain("read_board"));
    h.send(frame(2, false));
    await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
    for (const name of ["read_board", "read_session", "project_status"])
      expect(h.active()).not.toContain(name);
    const search = h.registered.get("tool_search") as unknown as {
      execute(id: string, params: { query: string; limit: number }): Promise<unknown>;
    };
    await search.execute("s", { query: "read_board", limit: 1 });
    expect(h.active()).toContain("read_board");
    h.send(frame(3, true));
    await vi.waitFor(() => expect(h.active()).not.toContain("finish_task"));
    h.send(frame(4, false));
    await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
    expect(h.active()).toContain("read_board");
    expect(h.active()).not.toContain("read_session");
  },
);
it.each([false, true])(
  "restores the previous search selection (%s) on model fallback",
  { tags: ["fast"] },
  async (initial) => {
    const h = await fixture(undefined, undefined, responses, initial ? ["tool_search"] : []);
    h.send(
      panelToolset(
        1,
        workerToolset({} as PanelApi, "w", { id: "p", name: "P" } as Project, "notes"),
      ),
    );
    await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
    expect(h.active()).toContain("tool_search");
    const options = { selectedTools: [...h.active()], sections: {} };
    await h.run(
      "before_agent_start",
      { systemPromptOptions: options },
      { ...h.ctx, model: undefined },
    );
    expect(h.active().includes("tool_search")).toBe(initial);
    expect(options.selectedTools.includes("tool_search")).toBe(initial);
    expect(options.selectedTools).toContain("query_history");
  },
);
it("preserves a restored Pi selection when the panel registers", { tags: ["fast"] }, async () => {
  const h = await fixture(undefined, undefined, responses, ["query_history"]);
  h.send(
    panelToolset(
      1,
      workerToolset({} as PanelApi, "w", { id: "p", name: "P" } as Project, "/tmp/notes"),
    ),
  );
  await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
  expect(h.active()).toContain("query_history");
});
it.each(["env", "header"] as const)("never connects from a child marked by %s", async (child) => {
  const connect = vi.spyOn(PanelSocket, "connect");
  try {
    await fixture(child);
    expect(connect).not.toHaveBeenCalled();
  } finally {
    connect.mockRestore();
  }
});
it(
  "starts a real branched Pi session: header has no parentSession, verifies, auths and readies",
  { tags: ["fast"] },
  async () => {
    const dir = testDirectory("yaat-pi-branched-");
    const sourceFile = join(dir, "source.jsonl");
    const entry = (id: string, parentId: string | null, role: string, text: string) => ({
      type: "message",
      id,
      parentId,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role, content: [{ type: "text", text }] },
    });
    writeFileSync(
      sourceFile,
      [
        {
          type: "session",
          version: 3,
          id: "source-session",
          timestamp: "2026-01-01T00:00:00.000Z",
          cwd: dir,
        },
        entry("u1", null, "user", "question"),
        entry("a1", "u1", "assistant", "answer"),
      ]
        .map((record) => JSON.stringify(record))
        .join("\n") + "\n",
    );
    const branched = createPiBranchedSession({
      source: { file: sourceFile, id: "source-session" },
      cwd: dir,
      leafId: "a1",
      targetDir: join(dir, "branched"),
    });
    const header = JSON.parse(readFileSync(branched.file, "utf8").split("\n")[0]) as Record<
      string,
      unknown
    >;
    expect(header).toMatchObject({
      type: "session",
      version: 3,
      id: branched.id,
      cwd: dir,
      yaatInheritedEndId: "a1",
    });
    expect(header).not.toHaveProperty("parentSession");
    expect(verifiesPiSession(branched.file, branched.id)).toBe(true);
    // Open the branched file through Pi's real SessionManager rather than a
    // stub header: it must expose the inherited history, and its real
    // getHeader() (no parentSession child marker) must let the extension
    // connect/auth and complete ready on the toolset frame.
    const session = SessionManager.open(branched.file);
    expect(session.getSessionId()).toBe(branched.id);
    expect(session.getHeader()).toMatchObject({
      id: branched.id,
      yaatInheritedEndId: "a1",
    });
    expect(session.getHeader()).not.toHaveProperty("parentSession");
    const inherited = session.buildSessionContext().messages;
    expect(inherited).toHaveLength(2);
    expect(inherited[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "question" }],
    });
    expect(inherited[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
    });
    const h = await fixture(undefined, undefined, undefined, [], session);
    expect(h.frames[0]).toEqual({ kind: "auth", key: "test", token: "offline" });
    h.send(panelToolset(1, tools("branched")));
    await vi.waitFor(() => expect(h.frames.some((frame) => frame.kind === "ready")).toBe(true));
    // Round-trip through the real manager: appending a new message must
    // preserve the fork header (including yaatInheritedEndId) on disk.
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "follow-up" }],
      timestamp: 2,
    });
    const diskHeader = JSON.parse(readFileSync(branched.file, "utf8").split("\n")[0]) as Record<
      string,
      unknown
    >;
    expect(diskHeader).toMatchObject({ id: branched.id, yaatInheritedEndId: "a1" });
    expect(diskHeader).not.toHaveProperty("parentSession");
  },
);
it("sends cancel for a running Pi tool and rejects pending calls on disconnect", async () => {
  const h = await fixture();
  h.send(panelToolset(1, tools("worker")));
  await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
  const { execute } = h.registered.get("finish_task") as unknown as {
    execute: (callId: string, params: object, signal?: AbortSignal) => Promise<unknown>;
  };
  const stop = new AbortController();
  const stopped = expect(execute("a", {}, stop.signal)).rejects.toThrow();
  const lost = expect(execute("b", {})).rejects.toThrow();
  await vi.waitFor(() => expect(h.frames.filter((f) => f.kind === "call")).toHaveLength(2));
  const first = h.frames.find((f) => f.kind === "call");
  stop.abort();
  await stopped;
  await vi.waitFor(() =>
    expect(h.frames).toContainEqual({ kind: "cancel", id: first?.kind === "call" && first.id }),
  );
  h.end();
  await lost;
});
it("applies standalone instructions to native Pi and ACP with the session question tool", async () => {
  const h = await fixture();
  const set = standaloneToolset("Icelandic");
  h.send(panelToolset(1, set));
  const options = { selectedTools: ["read"], sections: {} as Record<string, string> };
  const before = (provider: string) =>
    h.run("before_agent_start", { systemPromptOptions: options }, { model: { provider } });
  await vi.waitFor(async () => {
    await before("native");
    expect(options.sections.agent_team_panel).toBe(set.instructions);
  });
  expect(h.registered.has("ask_questions")).toBe(true);
  expect(h.active()).toEqual(["read", "ask_questions"]);

  h.send(panelToolset(2, tools("worker")));
  await vi.waitFor(() => expect(h.active()).toEqual(["read", "finish_task"]));
  h.send(panelToolset(3, set));
  await vi.waitFor(() => expect(h.active()).toEqual(["read", "ask_questions"]));
  await before("antigravity-acp");
  expect(options.selectedTools).toEqual(["read", "ask_questions"]);
  expect(options.sections.agent_team_panel).toBe(set.instructions);
  expect(options.sections.provider_panel).toContain("MUST NOT call `ask_question`");
  expect(options.sections.provider_panel).toContain("pi_ask_questions on the pi-bridge MCP server");
  expect(
    await dispatchPanelTool(
      set,
      { kind: "call", name: "finish_task", params: { summary: "done" }, callId: "one" },
      new AbortController().signal,
    ),
  ).toBeUndefined();
});
it("refreshes the registry offline on file changes and preserves paired context across a custom wake", async () => {
  const dir = testDirectory("yaat-pi-fingerprint-");
  const auth = join(dir, "auth.json");
  writeFileSync(auth, "{}");
  const h = await fixture(undefined, dir);
  const text = encodePiPairedPrompt(
    { userText: "user", panelContext: "context", reportId: "r" },
    "offline",
  );
  h.run("input", { source: "rpc", text });
  const before = (messageType: string, prompt: string) =>
    h.run("before_agent_start", {
      messageType,
      prompt,
      systemPromptOptions: { selectedTools: [], sections: {} },
    });
  expect(await before("custom", "wake")).toBeUndefined();
  expect(h.refresh).not.toHaveBeenCalled();

  writeFileSync(auth, '{"fixture":true}');
  let release!: () => void;
  h.refresh.mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)));
  const result = before("user", "user") as Promise<unknown>;
  const finished = vi.fn();
  void result.then(finished);
  await Promise.resolve();
  expect(h.refresh).toHaveBeenCalledExactlyOnceWith({ allowNetwork: false });
  expect(finished).not.toHaveBeenCalled();
  h.run("input", { source: "rpc", text: "queued input during refresh" });
  release();
  expect(await result).toMatchObject({
    message: { content: "context", details: { reportId: "r" } },
  });
  expect(await before("user", "user")).toBeUndefined();
  expect(h.refresh).toHaveBeenCalledTimes(1);

  const models = join(dir, "models.json");
  h.refresh.mockRejectedValueOnce(new Error("transient"));
  writeFileSync(models, "{");
  await before("user", "user");
  await before("user", "user");
  expect(h.refresh).toHaveBeenCalledTimes(2);
  writeFileSync(models, '{"providers":{}}');
  await before("user", "user");
  expect(h.refresh.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ allowNetwork: false }]));
});
it("projects string content and strips only the private binding when a section is removed", () => {
  const text = "# YAAT session instructions (reminder)\n\nrole\n\n---\n\n";
  const marker = { acpSessionId: "old", checkpoints: 1, text };
  const section = "<agent_team_panel>\nrole\n</agent_team_panel>";
  const system = {
    role: "system" as const,
    content: "",
    timestamp: 0,
    sections: { agent_team_panel: section },
  };
  const user = { role: "user" as const, content: "request", timestamp: 0, yaatAcpReminder: marker };
  projectAcpReminders([system, user], () => "old");
  expect(user.content).toBe(text + "request");
  expect(user).not.toHaveProperty("yaatAcpReminder");
  const custom = {
    role: "custom" as const,
    customType: PI_PANEL_CONTEXT_TYPE,
    display: true,
    content: "report",
    timestamp: 0,
    details: { reportId: "report", yaatAcpReminder: marker },
  };
  projectAcpReminders(
    [system, { ...system, sections: { agent_team_panel: null } }, custom],
    () => "old",
  );
  expect(custom.content).toBe("report");
  expect(custom.details).toEqual({ reportId: "report" });
});

function checkpointFiles(dir: string, session: SessionManager) {
  const { acpSessionRegistry, acpTranscriptFile } = acpProfileLayout(dir);
  const id = "12345678-abcd-1234-1234-123456789abc";
  const file = acpTranscriptFile(id);
  mkdirSync(dirname(file), { recursive: true });
  const bind = (acpSessionId: string) =>
    writeFileSync(
      acpSessionRegistry,
      JSON.stringify([{ piSessionId: session.getSessionId(), acpSessionId }]),
    );
  bind(id);
  return { file, bind };
}

it("applies private project instructions to native Pi and the resumed ACP checkpoint request", async () => {
  const { base, manager, create } = setupProjects();
  const { project, lead } = create("project");
  const file = join(yaatLayout(base).projectDir(project.id), "AGENTS.md");
  const directive = "Private project directive";
  writeFileSync(file, directive);
  const set = manager.toolsFor(lead);

  const native = await fixture();
  native.send(panelToolset(1, set));
  const nativeOptions = { selectedTools: ["read"], sections: {} as Record<string, string> };
  await vi.waitFor(async () => {
    await native.run("before_agent_start", { systemPromptOptions: nativeOptions });
    expect(nativeOptions.sections.agent_team_panel).toContain(directive);
  });

  const home = testDirectory("yaat-acp-project-");
  const initial = SessionManager.create(lead.cwd, home);
  const user = (text: string): UserMessage => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1,
  });
  initial.appendMessage(user("previous request"));
  const { file: checkpoint } = checkpointFiles(home, initial);
  writeFileSync(checkpoint, '{"type":"CHECKPOINT"}\n');
  const session = SessionManager.open(initial.getSessionFile()!);
  const h = await fixture(undefined, home, { provider: "antigravity-acp" }, [], session);
  h.send(panelToolset(1, set));
  const options = { selectedTools: ["read"], sections: {} as Record<string, string> };
  const prompt = "continuing request";
  const before = (value: string) =>
    h.run("before_agent_start", {
      messageType: "user",
      prompt: value,
      systemPromptOptions: options,
    });
  await vi.waitFor(async () => {
    await before(prompt);
    expect(options.sections.agent_team_panel).toContain(directive);
  });
  const { message } = h.run("message_end", { message: user(prompt) }) as { message: UserMessage };
  session.appendMessage(message);
  const sections = Object.fromEntries(
    Object.entries(options.sections).map(([k, v]) => [k, `<${k}>\n${v}\n</${k}>`]),
  );
  const context = [
    { role: "system" as const, timestamp: 0, content: "", sections },
    ...structuredClone(session.buildSessionContext().messages),
  ];
  h.run("context_with_system", { messages: context });
  expect(convertToLlm(context).at(-1)?.content).toMatchObject([
    { type: "text", text: expect.stringContaining(directive) as unknown },
    { type: "text", text: prompt },
  ]);
  await before("later request");
  expect(h.run("message_end", { message: user("later request") })).toBeUndefined();
});

it("counts only complete native checkpoint records across reads", () => {
  const dir = testDirectory("acp-cursor-");
  const session = SessionManager.create(dir, dir);
  const { file } = checkpointFiles(dir, session);
  const detector = acpCheckpointDetector(dir);
  const count = () => detector(session, { agent_team_panel: "role" })?.checkpoints;
  expect(count()).toBeUndefined();
  writeFileSync(file, '{"type":"message","text":"CHECKPOINT"}\n{"type":"CHECKPOINT"\n');
  appendFileSync(file, `{"padding":"${"é".repeat(34000)}","type":"CHECKPOINT"}`);
  expect(count()).toBeUndefined();
  appendFileSync(file, "\n");
  expect(count()).toBe(1);
  expect(count()).toBe(1);
});

it("restores the same checkpointed image request after reload and rebinds a superseded report", async () => {
  const dir = testDirectory("yaat-acp-checkpoint-");
  let session = SessionManager.create(dir, dir),
    hooks = await fixture(undefined, dir);
  const { file, bind } = checkpointFiles(dir, session);
  const checkpoint = '{"type":"CHECKPOINT"}\n';
  writeFileSync(file, checkpoint);
  const text = "identical request",
    provider = "antigravity-acp";
  const image = { type: "image", mimeType: "image/png", data: "AA==" } as const;
  const user = (value: string) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text: value }, image],
    timestamp: 1,
  });
  const options = { selectedTools: [], sections: {} as Record<string, string> };
  const ctx = () => ({ sessionManager: session, model: { provider } });
  const before = (prompt = text, model = provider) =>
    hooks.run(
      "before_agent_start",
      { messageType: "user", prompt, systemPromptOptions: options },
      { ...ctx(), model: { provider: model } },
    );
  const end = (message: UserMessage) =>
    (hooks.run("message_end", { message }) as { message: UserMessage } | undefined)?.message;
  const project = (model = provider) => {
    const messages = structuredClone(session.buildSessionContext().messages);
    const result = hooks.run("context", { messages }, ctx()) as
      { messages: typeof messages } | undefined;
    const sections = Object.fromEntries(
      Object.entries(options.sections).map(([k, v]) => [k, `<${k}>\n${v}\n</${k}>`]),
    );
    const copy = [
      { role: "system" as const, timestamp: 0, content: "", sections },
      ...(result?.messages ?? messages),
    ];
    hooks.run("context_with_system", { messages: copy }, { ...ctx(), model: { provider: model } });
    return convertToLlm(copy).flatMap((m) => (m.role === "user" ? [m.content] : []));
  };
  const native = { id: session.getSessionId(), file: session.getSessionFile()! };
  const receipt = dispatchAttempt({ inputId: "manual", text }, 0, native, dir);
  await before(text, "openai-codex");
  expect(end(user(text))).toBeUndefined();
  await before();
  hooks.run("agent_settled", { aborted: true });
  expect(end(user(text))).toBeUndefined();
  await before();
  const ordinary = end(user(text))!;
  expect(ordinary).toMatchObject({
    content: user(text).content,
    yaatAcpReminder: { checkpoints: 1 },
  });
  session.appendMessage(ordinary);
  expect(persistedInput(receipt, dir, text)).toBe(true);
  await before();
  expect(end(user(text))).toBeUndefined();
  session.appendMessage(user(text));
  const baseline = project();
  expect(baseline).toEqual([
    [
      { type: "text", text: expect.stringContaining("MUST NOT call `ask_question`") as unknown },
      ...user(text).content,
    ],
    user(text).content,
  ]);
  session = SessionManager.open(native.file);
  hooks = await fixture(undefined, dir);
  await before();
  expect(end(user(text))).toBeUndefined();
  expect(JSON.stringify(project())).toBe(JSON.stringify(baseline));

  hooks.send(panelToolset(1, { instructions: "replacement role", tools: [] }));
  await vi.waitFor(async () => {
    await before();
    expect(options.sections.agent_team_panel).toBe("replacement role");
  });
  const staleHistory = [user(text).content, user(text).content];
  expect(project()).toEqual(staleHistory);
  appendFileSync(file, checkpoint);
  const signed = (id: string, supersedes: string[]) =>
    signPiRecoveryPrompt(
      {
        inputId: id,
        text: id,
        recovery: { outageId: "outage", supersedes },
      },
      "offline",
    );
  const failed = signed("failed", []);
  await before(failed);
  const failedInput = end(user(failed))!;
  expect(failedInput).toMatchObject({ yaatAcpReminder: { checkpoints: 2 } });
  session.appendMessage(failedInput);
  const failure = piFrames("messages/retry-failed").find(
    (f) => f.type === "message_end" && f.message?.stopReason === "error",
  );
  session.appendMessage(failure!.message as unknown as AssistantMessage);

  const retry = signed("recovered", ["failed"]);
  const pair = { userText: retry, panelContext: "worker reports", reportId: "report-1" };
  hooks.run("input", { source: "rpc", text: encodePiPairedPrompt(pair, "offline") });
  const { message } = (await before(retry)) as {
    message: { customType: string; content: string; display: boolean; details: unknown };
  };
  expect(message).toMatchObject({
    customType: PI_PANEL_CONTEXT_TYPE,
    details: { yaatAcpReminder: { checkpoints: 2 } },
  });
  const report = dispatchAttempt(
    { inputId: "report", text: "recovered", reportId: pair.reportId },
    1,
    native,
    dir,
  );
  const recovered = end(user(retry))!;
  expect(recovered).not.toHaveProperty("yaatAcpReminder");
  session.appendMessage(recovered);
  session.appendCustomMessageEntry(
    message.customType,
    message.content,
    message.display,
    message.details,
  );
  expect(hasPersistedPiReport(report, dir)).toBe(true);
  const projected = project();
  expect(projected.slice(0, -1)).toEqual([...staleHistory, user("recovered").content]);
  expect(projected.at(-1)).toEqual([
    {
      type: "text",
      text: expect.stringMatching(/replacement role[\s\S]*worker reports$/) as unknown,
    },
  ]);
  session = SessionManager.open(native.file);
  expect(acpCheckpointDetector(dir)(session, options.sections)).toBeUndefined();
  expect(project()).toEqual(projected);
  const bare = [
    ...staleHistory,
    user("recovered").content,
    [{ type: "text", text: pair.panelContext }],
  ];
  expect(project("openai-codex")).toEqual(bare);
  bind("abcdef00-abcd-1234-1234-123456789abc");
  expect(project()).toEqual(bare);
});
it.each([
  ["antigravity-acp", "antigravity-acp", "1", true],
  ["antigravity-acp", "antigravity-acp", undefined, false],
  ["openai-codex", "openai-codex", undefined, true],
  ["virtual", "antigravity-acp", undefined, false],
  ["antigravity-acp", "openai-codex", undefined, true],
] as const)(
  "gates boundary requests for %s routed to %s with ACP flag %s",
  { tags: ["fast"] },
  async (selected, provider, flag, expected) => {
    vi.stubEnv("YAAT_PI_ACP_BOUNDARY_STEER", flag);
    const h = await fixture();
    h.send(panelToolset(1, tools("steer")));
    await vi.waitFor(() => expect(h.frames.some((frame) => frame.kind === "ready")).toBe(true));
    const steer = h.run(
      "turn_end",
      {
        outcome: "completed",
        context: { pendingMessages: [] },
        message: { role: "assistant", provider },
      },
      { model: { provider: selected } },
    );
    if (expected) {
      await vi.waitFor(() => expect(h.frames.find((f) => f.kind === "steer")).toBeDefined());
      const request = h.frames.find((f) => f.kind === "steer")!;
      h.send({ kind: "call_reply", id: request.id });
    }
    await steer;
    expect(h.frames.filter((f) => f.kind === "steer")).toHaveLength(expected ? 1 : 0);
  },
);

it(
  "ignores Pi rate-limit evidence for ACP even when ACP boundary steering is enabled",
  { tags: ["fast"] },
  async () => {
    vi.stubEnv("YAAT_PI_ACP_BOUNDARY_STEER", "1");
    const h = await fixture();
    h.run("after_provider_response", { status: 429, headers: { "retry-after": "60" } });
    expect(
      h.run("message_end", {
        message: {
          role: "assistant",
          provider: "antigravity-acp",
          stopReason: "error",
          errorMessage: "429 too many requests",
        },
      }),
    ).toBeUndefined();
  },
);

it(
  "carries an exact Ultra allowance reset, not a per-minute hint",
  { tags: ["fast"] },
  async () => {
    const h = await fixture();
    const model = { provider: "google-ai-ultra", id: "gemini-4-neon", api: "google-interactions" };
    const at = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(at * 1000);
    const fail = (errorMessage: string, id = model.id) =>
      h.run("message_end", {
        message: { ...model, model: id, role: "assistant", stopReason: "error", errorMessage },
      });
    const http429 = (seconds: number) =>
      h.run(
        "after_provider_response",
        { status: 429, headers: { "retry-after": String(seconds) } },
        { model },
      );
    const allowance =
      "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 2h 2m. Learn more: https://ai.dev/connect";
    http429(7301);
    expect(fail(allowance)).toMatchObject({ message: { yaatLimitReset: at + 7301 } });
    expect(fail(allowance)).toBeUndefined();
    http429(7301);
    expect(fail(allowance, "gemini-4-carbon")).toBeUndefined();
    http429(30);
    expect(fail("429 Rate limit exceeded (requests per minute)")).toBeUndefined();
  },
);

it("keeps native rate-limit evidence on its own failed response", { tags: ["fast"] }, async () => {
  const h = await fixture();
  const at = Math.floor(Date.now() / 1000) + 300;
  const error = (errorMessage: string) =>
    (
      h.run("message_end", {
        message: { role: "assistant", stopReason: "error", errorMessage },
      }) as { message: { yaatLimitReset: number } } | undefined
    )?.message.yaatLimitReset;
  h.run("after_provider_response", { status: 429, headers: { "retry-after": "60" } });
  expect(error("403 forbidden")).toBeUndefined();
  h.run("provider_stream_event", {
    data: {
      type: "error",
      error: { code: "usage_limit_reached", resets_at: at, message: "spent" },
    },
  });
  expect(error("spent")).toBe(at);
  expect(error("spent")).toBeUndefined();
});
it("advertises strict Gemini-compatible schemas for each role but validates the original enum at execution", async () => {
  const api = {} as PanelApi;
  const project = { id: "p", name: "Project", root: "/tmp" } as Project;
  const sets = [
    leadToolset(api, project, "/tmp/notes", []),
    workerToolset(api, "w", project, "/tmp/notes", false, false),
    workerToolset(api, "w", project, "/tmp/notes", true, true),
  ];
  for (const set of sets) {
    const wire = panelToolset(1, set);
    expect(wire.tools.map((t) => t.name)).toEqual(set.tools.map((t) => t.name));
    for (const { schema } of wire.tools) {
      expect(schema.additionalProperties).toBe(false);
      expect(JSON.stringify(schema)).not.toMatch(/"enum":\[[^\]]*""/);
    }
  }
  const handler = vi.fn(() => Promise.resolve("ok"));
  const tool = {
    tier: "core" as const,
    access: "write" as const,
    name: "limited",
    description: "limited",
    shape: { evidence: z.enum(["R", ""]).optional() },
    handler,
  };
  const set = { instructions: "", tools: [tool] };
  const call = {
    kind: "call" as const,
    callId: "one",
    name: "limited",
    params: { evidence: "no" },
  };
  expect(await dispatchPanelTool(set, call, new AbortController().signal)).toMatchObject({
    isError: true,
  });
  expect(handler).not.toHaveBeenCalled();
});

it("rejects unknown fields in write_issues patches before applying any of them", async () => {
  const writeIssues = vi.fn(() => Promise.resolve("ok"));
  const project = { id: "p", name: "Project" } as Project;
  const tools = leadToolset({ writeIssues } as unknown as PanelApi, project, "/tmp/notes", []);
  const issue = { module: "host", text: "Missing status" };
  const call = (issues: object[]) =>
    dispatchPanelTool(
      tools,
      { kind: "call", callId: "one", name: "write_issues", params: { issues } },
      new AbortController().signal,
    );
  expect(await call([issue, { ...issue, unknown: true }])).toMatchObject({ isError: true });
  expect(writeIssues).not.toHaveBeenCalled();
  expect(await call([{ ...issue, id: "", group: "", evidence: "" }])).toEqual({
    text: "ok",
    isError: false,
  });
  expect(writeIssues).toHaveBeenCalledWith("p", [{ ...issue, group: "", evidence: "" }], undefined);
});

it(
  "normalizes only missed transient backend-unavailable errors via a pure message_end hook",
  { tags: ["fast"] },
  () => {
    const mk = (errorMessage: string, stopReason = "error") =>
      ({ role: "assistant", content: [], stopReason, errorMessage }) as unknown as AssistantMessage;
    for (const text of [
      "The backend is temporarily unavailable. Please retry.",
      "Upstream error: The backend is temporarily unavailable.",
      "backend_unavailable: try again shortly",
      '{"code":"backend_unavailable","message":"try again shortly"}',
      "JSON error injected into SSE stream",
    ]) {
      const msg = mk(text);
      expect(isRetryableAssistantError(msg)).toBe(false);
      const next = normalizeTransientBackendError(msg);
      expect(next?.errorMessage).toBe(`${text} (service temporarily unavailable)`);
      expect(isRetryableAssistantError(next!)).toBe(true);
    }
    for (const text of [
      "",
      "The service is temporarily unavailable. Please retry.",
      "503 backend_unavailable",
      "temporarily unavailable",
      "account temporarily unavailable",
      "model temporarily unavailable. Please retry.",
      "Invalid request: backend_unavailable is not a valid model",
      "backend_unavailable: out of budget",
      "backend_unavailable: available balance is zero",
      "401 Unauthorized: backend temporarily unavailable",
      "404 backend_unavailable",
      "insufficient_quota: backend_unavailable",
      "input exceeds the context window: backend_unavailable",
    ])
      expect(normalizeTransientBackendError(mk(text))).toBeUndefined();
    expect(
      normalizeTransientBackendError(mk("The backend is temporarily unavailable.", "stop")),
    ).toBeUndefined();
    expect(
      normalizeTransientBackendError({
        role: "user",
        errorMessage: "backend_unavailable: x",
      }),
    ).toBeUndefined();

    const hooks: [string, (e: { message: AssistantMessage }) => unknown][] = [];
    const registerTool = vi.fn();
    const registerCommand = vi.fn();
    piTransientRetry({
      on: (name: string, fn: (e: { message: AssistantMessage }) => unknown) =>
        hooks.push([name, fn]),
      registerTool,
      registerCommand,
    } as unknown as ExtensionAPI);
    expect(hooks.map(([n]) => n)).toEqual(["message_end"]);
    expect(registerTool).not.toHaveBeenCalled();
    expect(registerCommand).not.toHaveBeenCalled();
    expect(
      hooks[0][1]({ message: mk("The backend is temporarily unavailable. Please retry.") }),
    ).toMatchObject({
      message: {
        errorMessage:
          "The backend is temporarily unavailable. Please retry. (service temporarily unavailable)",
      },
    });
  },
);
