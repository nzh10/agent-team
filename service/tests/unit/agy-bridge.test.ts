import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import { createServer, type RequestListener } from "node:http";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  BASH_BATCH_MAX_COMMANDS,
  BASH_TIMEOUT_CAP_SECONDS,
  PI_BASH_MAX_TIMEOUT_SECONDS,
  PiMcpBridge,
  piToolFingerprint,
  planToolProjection,
  type PiToolInvocation,
} from "../../src/acp-provider/mcp/bridge";
import type { Project } from "../../src/project/store";
import { leadToolset, type PanelApi } from "../../src/project/tools";
import { panelToolset } from "../../src/session/panel-dispatch";
import { deferred } from "./helpers/async";

const tool = (name: string): Tool => ({
  name: `pi_${name}`,
  description: `${name} description\nMore detail.`,
  inputSchema: {
    type: "object",
    properties: { tasks: { type: "array", items: { type: ["string", "null"] } } },
  },
});
const gateway = "pi_panel_tool";
let stdioJs: string;
beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: ["src/acp-provider/mcp/stdio.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
  });
  stdioJs = outputFiles[0].text;
});

describe("agy MCP stdio entrypoint", () => {
  let client: Client | undefined;
  let http: ReturnType<typeof createServer> | undefined;
  afterEach(async () => {
    await client?.close();
    if (http) {
      const server = http;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    client = http = undefined;
  });

  async function connect(url: string, token: string) {
    client = new Client({ name: "offline-agy", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--input-type=module", "-e", stdioJs],
        env: { YAAT_MCP_BRIDGE_URL: url, YAAT_MCP_BRIDGE_TOKEN: token, PI_SUBAGENT_CHILD: "0" },
      }),
    );
    return client;
  }

  it("projects all panel tool schemas without omissions and accepts null-padded optional calls", async () => {
    const set = leadToolset(
      {} as PanelApi,
      { id: "p", name: "P", root: "/repo" } as Project,
      "n",
      [],
    );
    const wire = panelToolset(1, set);
    const forwarded: string[] = [];
    const ok = { content: [{ type: "text" as const, text: "ok" }] };
    const bridge = new PiMcpBridge({
      tools: wire.tools.map(({ name, description, schema }) => ({
        name,
        description,
        parameters: schema,
      })),
      onCall: ({ name }) => {
        forwarded.push(name);
        return Promise.resolve(ok);
      },
    });
    try {
      const env = await bridge.start();
      if (!env) throw new Error("missing Pi MCP bridge descriptor");
      expect(bridge.omissions).toEqual([]);
      const mcp = await connect(env.YAAT_MCP_BRIDGE_URL, env.YAAT_MCP_BRIDGE_TOKEN);
      const listed = (await mcp.listTools()).tools;
      expect(listed.find((t) => t.name === gateway)?.description).toContain(
        "pi_write_issues(issues: object[])",
      );
      // ACP projection adds Gemini preamble guidance on pi_ask_questions without mutating shared questions.ts.
      const sharedAskDesc = wire.tools.find((t) => t.name === "ask_questions")?.description ?? "";
      expect(sharedAskDesc).not.toContain("prose preamble");
      expect(listed.find((t) => t.name === "pi_ask_questions")?.description).toContain(
        "Prefer calling this tool directly with no prose preamble",
      );
      expect(listed.find((t) => t.name === "pi_manage_session")?.description).not.toContain(
        "prose preamble",
      );
      const invoke = (name: string, args: Record<string, unknown>) =>
        mcp.callTool({ name, arguments: args });
      const archive = { action: "archive", session_id: "w", message: null };
      await expect(invoke("pi_manage_session", archive)).resolves.toEqual(ok);
      await expect(invoke("pi_read_note", { slug: null })).resolves.toEqual(ok);
      await expect(
        invoke(gateway, {
          action: "call",
          tool: "write_issues",
          arguments: { issues: [{ module: "m", text: "bug", issue_state: null, tags: null }] },
        }),
      ).resolves.toEqual(ok);
      await expect(
        invoke("pi_manage_session", { ...archive, session_id: null }),
      ).resolves.toMatchObject({ isError: true });
      await expect(invoke("pi_read_note", { slug: null, extra: null })).resolves.toMatchObject({
        isError: true,
      });
      expect(forwarded).toEqual(["manage_session", "read_note", "write_issues"]);
    } finally {
      await bridge.close();
    }
  });

  it("relays authenticated JSON and SSE, describes and calls folded tools, and aborts pending requests", async () => {
    const output = "done \u2028✓\u2029";
    const changes = deferred();
    const disconnected = deferred();
    const progressReceived = deferred();
    const authorization: Array<string | undefined> = [];
    const calls: Array<{ name: string; arguments: unknown }> = [];
    const tools = ["bash", "finish_task", "write_item", "subagent"].map(tool);
    const serve: (...args: Parameters<RequestListener>) => Promise<void> = async (req, res) => {
      authorization.push(req.headers.authorization);
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) raw += String(chunk);
      const request = JSON.parse(raw) as {
        id: string;
        method: string;
        params: {
          name: string;
          arguments: { hold?: boolean };
          _meta?: { progressToken?: string | number };
        };
      };
      const reply = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
      if (request.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" }).end(reply({ tools }));
      } else if (request.method !== "tools/call") {
        res.writeHead(400).end();
      } else {
        const { name, arguments: args, _meta } = request.params;
        calls.push({ name, arguments: args });
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(": priming\r\n\r\n");
        if (_meta) {
          res.write(
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: _meta.progressToken, progress: 1 } })}\n\n`,
          );
        }
        if (args?.hold) {
          res.once("close", () => disconnected.resolve());
          changes.resolve();
        } else {
          const event = reply({ content: [{ type: "text", text: output }] });
          const comma = event.indexOf(",") + 1;
          res.write(`data: ${event.slice(0, comma)}\r`);
          await progressReceived.promise;
          const tail = Buffer.from(`\ndata: ${event.slice(comma)}\r\r`);
          const split = tail.indexOf("✓") + 1;
          res.write(tail.subarray(0, split));
          res.end(tail.subarray(split));
        }
      }
    };
    http = createServer((req, res) => {
      void serve(req, res).catch(() => res.destroy());
    });
    const server = http;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address == null || typeof address === "string") throw new Error("missing test endpoint");
    const mcp = await connect(`http://127.0.0.1:${address.port}/mcp`, "test-token");
    // The first describe has to probe the upstream catalog before any list from agy.
    const description = await mcp.callTool({
      name: gateway,
      arguments: { action: "describe", tool: "write_item" },
    });
    expect(JSON.stringify(description)).toContain("pi_write_item(tasks?: (string | null)[])");
    const listed = (await mcp.listTools()).tools;
    expect(listed.slice(0, -1)).toEqual([tools[0], tools[1], tools[3]]);
    expect(listed.at(-1)?.name).toBe(gateway);
    expect(listed.at(-1)?.description).toContain("pi_write_item(tasks?: (string | null)[])");
    const onprogress = (progress: unknown) => {
      updates.push(progress);
      progressReceived.resolve();
    };
    const updates: unknown[] = [];
    await expect(
      mcp.callTool(
        {
          name: gateway,
          arguments: { action: "call", tool: "write_item", arguments: { tasks: ["one"] } },
        },
        CallToolResultSchema,
        { onprogress },
      ),
    ).resolves.toEqual({ content: [{ type: "text", text: output }] });
    expect(updates).toEqual([{ progress: 1 }]);
    await expect(
      mcp.callTool({ name: gateway, arguments: { action: "call", tool: "read" } }),
    ).resolves.toMatchObject({ isError: true });
    for (const name of ["pi_read", "pi_edit", "pi_write", "pi_contact_supervisor"]) {
      await expect(mcp.callTool({ name })).resolves.toMatchObject({ isError: true });
    }
    const stop = new AbortController();
    const result = mcp.callTool(
      { name: "pi_bash", arguments: { hold: true } },
      CallToolResultSchema,
      { signal: stop.signal },
    );
    const rejected = expect(result).rejects.toThrow();
    await changes.promise;
    stop.abort();
    await rejected;
    await disconnected.promise;
    await mcp.close();
    expect(calls).toEqual([
      { name: "pi_write_item", arguments: { tasks: ["one"] } },
      { name: "pi_bash", arguments: { hold: true } },
    ]);
    expect(authorization).toEqual(Array(4).fill("Bearer test-token"));
  });
});

it("compares original schema annotations without following cycles", () => {
  const metadata: Record<string, unknown> = {};
  metadata.self = metadata;
  const declaration = {
    name: "read",
    description: "Read",
    parameters: Type.Object({}, { default: metadata }),
  };
  expect(() => piToolFingerprint([declaration])).not.toThrow();
  const catalog = (example: string) =>
    piToolFingerprint([{ ...declaration, parameters: Type.Object({}, { examples: [example] }) }]);
  expect(catalog("first")).not.toBe(catalog("second"));
});

describe("pi_bash parallel commands bridge", () => {
  const bashTool = {
    name: "bash",
    description: "Execute a bash command.",
    parameters: Type.Object(
      {
        command: Type.String({ description: "Bash command to execute" }),
        timeout: Type.Optional(Type.Number({ description: "Timeout in seconds" })),
      },
      { additionalProperties: false },
    ),
  };

  async function withBridgeClient(
    bridge: PiMcpBridge,
    run: (mcp: Client) => Promise<void>,
  ): Promise<void> {
    const env = await bridge.start();
    if (!env) throw new Error("missing Pi MCP bridge descriptor");
    const mcp = new Client({ name: "bash-batch-test", version: "1" });
    try {
      await mcp.connect(
        new StreamableHTTPClientTransport(new URL(env.YAAT_MCP_BRIDGE_URL), {
          requestInit: { headers: { Authorization: `Bearer ${env.YAAT_MCP_BRIDGE_TOKEN}` } },
        }),
      );
      await run(mcp);
    } finally {
      await mcp.close();
      await bridge.close();
    }
  }

  it("projects commands only for builtin bash and keeps piToolFingerprint in parity", async () => {
    const isBuiltin = (name: string) => name === "bash";
    const isNotBuiltin = () => false;

    const builtinBridge = new PiMcpBridge({
      tools: [bashTool],
      onCall: () => Promise.resolve({ content: [{ type: "text", text: "ok" }] }),
      isBuiltinTool: isBuiltin,
    });
    const customBridge = new PiMcpBridge({
      tools: [bashTool],
      onCall: () => Promise.resolve({ content: [{ type: "text", text: "ok" }] }),
      isBuiltinTool: isNotBuiltin,
    });

    expect(builtinBridge.fingerprint).toBe(piToolFingerprint([bashTool], isBuiltin));
    expect(customBridge.fingerprint).toBe(piToolFingerprint([bashTool], isNotBuiltin));
    expect(customBridge.fingerprint).toBe(piToolFingerprint([bashTool]));
    expect(builtinBridge.fingerprint).not.toBe(customBridge.fingerprint);
    expect(planToolProjection([bashTool], isBuiltin)).toEqual([]);

    await withBridgeClient(builtinBridge, async (mcp) => {
      const listed = (await mcp.listTools()).tools.find((t) => t.name === "pi_bash");
      expect(listed?.description).toContain(
        "Use command for one command or commands for independent commands in parallel. Results are returned in input order.",
      );
      expect(listed?.inputSchema).not.toHaveProperty("required");
      expect(listed?.inputSchema).not.toHaveProperty("oneOf");
      expect(listed?.inputSchema).not.toHaveProperty("anyOf");
      expect(listed?.inputSchema.properties).toMatchObject({
        command: { type: "string" },
        timeout: { type: "number" },
        commands: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: BASH_BATCH_MAX_COMMANDS,
          description: "Independent commands run in parallel. Results in input order.",
        },
      });
    });

    const extraRequiredTool = {
      name: "bash",
      description: "Run bash.",
      parameters: Type.Object({
        command: Type.String(),
        cwd: Type.String(),
      }),
    };
    const extraReqBridge = new PiMcpBridge({
      tools: [extraRequiredTool],
      onCall: () => Promise.resolve({ content: [{ type: "text", text: "ok" }] }),
      isBuiltinTool: isBuiltin,
    });
    await withBridgeClient(extraReqBridge, async (mcp) => {
      const listed = (await mcp.listTools()).tools.find((t) => t.name === "pi_bash");
      expect(listed?.inputSchema.required).toEqual(["cwd"]);
    });

    let customCalls = 0;
    const overriddenBridge = new PiMcpBridge({
      tools: [bashTool],
      onCall: () => {
        customCalls += 1;
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
      },
      onBatchCall: () => {
        customCalls += 1;
        return Promise.resolve([{ content: [{ type: "text", text: "ok" }] }]);
      },
      isBuiltinTool: isNotBuiltin,
    });
    await withBridgeClient(overriddenBridge, async (mcp) => {
      const listed = (await mcp.listTools()).tools.find((t) => t.name === "pi_bash");
      expect(listed?.description).toBe(bashTool.description);
      expect(listed?.inputSchema.required).toEqual(["command"]);
      expect(listed?.inputSchema.properties).not.toHaveProperty("commands");
      await expect(
        mcp.callTool({ name: "pi_bash", arguments: { commands: ["echo hi"] } }),
      ).resolves.toMatchObject({ isError: true });
    });
    expect(customCalls).toBe(0);
  });

  it("rejects all invalid builtin pi_bash batch payloads before executing any command", async () => {
    const executed: PiToolInvocation[] = [];
    const bridge = new PiMcpBridge({
      tools: [bashTool],
      onCall: (inv) => {
        executed.push(inv);
        return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
      },
      onBatchCall: (invs) => {
        executed.push(...invs);
        return Promise.resolve(invs.map(() => ({ content: [{ type: "text", text: "ok" }] })));
      },
      isBuiltinTool: (name) => name === "bash",
    });

    const invalidPayloads: Array<Record<string, unknown>> = [
      { command: "echo 1", commands: ["echo 2"] },
      {},
      { timeout: 10 },
      { commands: "echo 1" },
      { commands: [] },
      { commands: Array.from({ length: BASH_BATCH_MAX_COMMANDS + 1 }, (_, i) => `echo ${i}`) },
      { commands: ["echo ok", ""] },
      { commands: ["echo ok", "   \t\n "] },
      { commands: ["echo ok", 42] },
      { commands: ["echo ok", "echo two"], timeout: "fast" },
      { commands: ["echo ok"], unexpected: true },
    ];

    await withBridgeClient(bridge, async (mcp) => {
      for (const args of invalidPayloads) {
        const res = await mcp.callTool({ name: "pi_bash", arguments: args });
        expect(res, JSON.stringify(args)).toMatchObject({ isError: true });
      }
    });
    expect(executed).toEqual([]);
  });

  it("keeps single-command pi_bash behavior and timeout cap unchanged", async () => {
    const singleCalls: PiToolInvocation[] = [];
    let batchCalls = 0;
    const bridge = new PiMcpBridge({
      tools: [bashTool],
      onCall: (inv) => {
        singleCalls.push(inv);
        return Promise.resolve({
          content: [{ type: "text", text: `ran:${String(inv.arguments.command)}` }],
        });
      },
      onBatchCall: () => {
        batchCalls += 1;
        return Promise.resolve([]);
      },
      isBuiltinTool: (name) => name === "bash",
    });

    await withBridgeClient(bridge, async (mcp) => {
      await expect(
        mcp.callTool({ name: "pi_bash", arguments: { command: "pwd", timeout: 30 } }),
      ).resolves.toEqual({ content: [{ type: "text", text: "ran:pwd" }] });

      const capped = CallToolResultSchema.parse(
        await mcp.callTool({
          name: "pi_bash",
          arguments: { command: "long", timeout: BASH_TIMEOUT_CAP_SECONDS + 25 },
        }),
      );
      expect(capped.isError).toBeUndefined();
      expect(capped.content).toHaveLength(2);
      expect(capped.content[0]?.type).toBe("text");
      expect(capped.content[0]?.type === "text" ? capped.content[0].text : "").toContain(
        `timeout ${BASH_TIMEOUT_CAP_SECONDS + 25} s lowered to ${BASH_TIMEOUT_CAP_SECONDS} s`,
      );
      expect(capped.content[1]).toEqual({ type: "text", text: "ran:long" });

      // Above Pi's max timeout passes through unchanged so Pi rejects it directly.
      const overflowTimeout = PI_BASH_MAX_TIMEOUT_SECONDS + 10;
      await mcp.callTool({
        name: "pi_bash",
        arguments: { command: "too-big", timeout: overflowTimeout },
      });
    });

    expect(batchCalls).toBe(0);
    expect(singleCalls.map((c) => c.arguments)).toEqual([
      { command: "pwd", timeout: 30 },
      { command: "long", timeout: BASH_TIMEOUT_CAP_SECONDS },
      { command: "too-big", timeout: PI_BASH_MAX_TIMEOUT_SECONDS + 10 },
    ]);
  });

  it("fans out commands in parallel, formats summary-first output in input order, handles partial/total failure, timeout cap note, and single progress keepalive", async () => {
    // 1. Out-of-order completion via onCall fallback + single parent progress keepalive
    const d0 = deferred<CallToolResult>();
    const d1 = deferred<CallToolResult>();
    const d2 = deferred<CallToolResult>();
    const gates = [d0, d1, d2];
    const started: PiToolInvocation[] = [];
    const fallbackBridge = new PiMcpBridge({
      tools: [bashTool],
      progressKeepaliveMs: 15,
      onCall: (inv) => {
        const idx = started.length;
        started.push(inv);
        return gates[idx].promise;
      },
      isBuiltinTool: (name) => name === "bash",
    });

    await withBridgeClient(fallbackBridge, async (mcp) => {
      const progressEvents: unknown[] = [];
      const twoProgress = deferred();
      const pending = mcp.callTool(
        {
          name: "pi_bash",
          arguments: {
            commands: ["echo one", "echo two", "echo three"],
            timeout: BASH_TIMEOUT_CAP_SECONDS + 60,
          },
        },
        CallToolResultSchema,
        {
          onprogress: (p) => {
            progressEvents.push(p);
            if (progressEvents.length >= 2) twoProgress.resolve();
          },
        },
      );
      await twoProgress.promise;
      // Resolve completely out of order: #3, #1, #2 (with #2 failing and #3 including an image).
      d2.resolve({
        content: [
          { type: "text", text: "third-ok" },
          { type: "image", data: "aW1n", mimeType: "image/png" },
        ],
      });
      d0.resolve({ content: [{ type: "text", text: "first-ok" }] });
      d1.resolve({ content: [{ type: "text", text: "second-err" }], isError: true });

      const result = CallToolResultSchema.parse(await pending);
      expect(result.isError).toBe(false);
      expect(result.content).toHaveLength(2);
      const firstBlock = result.content[0];
      const text = firstBlock?.type === "text" ? firstBlock.text : "";
      expect(text).toBe(
        [
          "3 commands completed, 1 failed.",
          `Bridge note: timeout ${BASH_TIMEOUT_CAP_SECONDS + 60} s lowered to ${BASH_TIMEOUT_CAP_SECONDS} s per command, because Antigravity ends a tool call after ${BASH_TIMEOUT_CAP_SECONDS + 10} s. Run longer work in the background with a log file and read it back.`,
          "[1] OK (8 bytes)",
          "[2] FAILED (10 bytes)",
          "[3] OK (8 bytes)",
          "",
          "--- [1] ---",
          "first-ok",
          "",
          "--- [2] ---",
          "second-err",
          "",
          "--- [3] ---",
          "third-ok",
        ].join("\n"),
      );
      expect(result.content[1]).toEqual({ type: "image", data: "aW1n", mimeType: "image/png" });
      expect(progressEvents.slice(0, 2)).toEqual([
        { progress: 0, message: "Waiting for Pi tool execution" },
        { progress: 1, message: "Waiting for Pi tool execution" },
      ]);
    });
    expect(started.map((c) => c.arguments)).toEqual([
      { command: "echo one", timeout: BASH_TIMEOUT_CAP_SECONDS },
      { command: "echo two", timeout: BASH_TIMEOUT_CAP_SECONDS },
      { command: "echo three", timeout: BASH_TIMEOUT_CAP_SECONDS },
    ]);

    // 2. All-success vs all-failed via onBatchCall
    let mode: "ok" | "all-fail" = "ok";
    const batchBridge = new PiMcpBridge({
      tools: [bashTool],
      onCall: () => {
        throw new Error("should use onBatchCall");
      },
      onBatchCall: (invs) =>
        Promise.resolve(
          invs.map((inv) =>
            mode === "ok"
              ? { content: [{ type: "text", text: `ok:${String(inv.arguments.command)}` }] }
              : {
                  content: [{ type: "text", text: `fail:${String(inv.arguments.command)}` }],
                  isError: true,
                },
          ),
        ),
      isBuiltinTool: (name) => name === "bash",
    });

    await withBridgeClient(batchBridge, async (mcp) => {
      const okRes = CallToolResultSchema.parse(
        await mcp.callTool(
          { name: "pi_bash", arguments: { commands: ["a", "b"] } },
          CallToolResultSchema,
        ),
      );
      expect(okRes.isError).toBe(false);
      expect(okRes.content[0]).toEqual({
        type: "text",
        text: [
          "2 commands completed.",
          "[1] OK (4 bytes)",
          "[2] OK (4 bytes)",
          "",
          "--- [1] ---",
          "ok:a",
          "",
          "--- [2] ---",
          "ok:b",
        ].join("\n"),
      });

      mode = "all-fail";
      const failRes = CallToolResultSchema.parse(
        await mcp.callTool(
          { name: "pi_bash", arguments: { commands: ["a", "b"] } },
          CallToolResultSchema,
        ),
      );
      expect(failRes.isError).toBe(true);
      expect(failRes.content[0]).toEqual({
        type: "text",
        text: [
          "2 commands completed, 2 failed.",
          "[1] FAILED (6 bytes)",
          "[2] FAILED (6 bytes)",
          "",
          "--- [1] ---",
          "fail:a",
          "",
          "--- [2] ---",
          "fail:b",
        ].join("\n"),
      });
    });
  });
});
