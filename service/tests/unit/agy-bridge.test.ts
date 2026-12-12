import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createServer, type RequestListener } from "node:http";
import { Script } from "node:vm";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { PiMcpBridge } from "../../src/acp-provider/mcp/bridge";
import { transformToolsList } from "../../src/acp-provider/mcp/gateway";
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
const common = [
  "bash",
  "grep",
  "read",
  "edit",
  "write",
  "contact_supervisor",
  "bg_wait",
  "subagent_supervisor",
  "schedule_message",
  "subagent",
];
const history = ["search_history", "read_entry", "query_history"];

it.each([
  {
    role: "lead",
    names: [
      "start_session",
      "write_item",
      "write_issues",
      "write_issue_group",
      "write_note",
      ...history,
      "list_projects",
      "message_project",
    ],
    eager: ["start_session", "write_item"],
  },
  {
    role: "reporting worker",
    names: [
      "finish_task",
      "project_status",
      "read_session",
      "read_board",
      "write_objective",
      "write_item",
      "close_issues",
      "write_issues",
      "write_issue_group",
      "write_note",
      ...history,
    ],
    eager: ["subagent", "finish_task"],
  },
  {
    role: "isolated reporting worker",
    names: ["report_progress"],
    eager: ["subagent", "report_progress"],
  },
  {
    role: "unreported",
    names: ["project_status", "read_board", ...history],
    eager: ["project_status", "read_board"],
  },
  {
    role: "unknown",
    names: ["read_board", "write_item", ...history],
    eager: ["read_board", "write_item", ...history],
  },
])("stdio gateway preserves the exact $role catalog policy", ({ names, eager }) => {
  const tools = [...common, ...names].map(tool);
  const pruned = ["read", "edit", "write", "contact_supervisor"].map((name) => `pi_${name}`);
  const expected = ["bash", "grep", ...eager].map(tool);
  const parent = transformToolsList(tools, false);
  expect(parent.tools.slice(0, -1)).toEqual(expected);
  expect(parent.tools.at(-1)?.name).toBe(gateway);
  expect([...parent.folded.keys()]).toEqual(
    tools
      .map(({ name }) => name)
      .filter(
        (name) => !pruned.includes(name) && !expected.some((candidate) => candidate.name === name),
      ),
  );
  const child = transformToolsList(tools, true);
  expect(child.tools).toEqual([
    ...expected.slice(0, 2),
    tool("contact_supervisor"),
    ...expected.slice(2),
    parent.tools.at(-1),
  ]);
});

let stdioJs: string;
let hookJs: string;
let hookScript: Script;
beforeAll(async () => {
  const compile = async (entry: string, format: "esm" | "cjs") =>
    (
      await build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        platform: "node",
        format,
        packages: "external",
      })
    ).outputFiles[0].text;
  [stdioJs, hookJs] = await Promise.all([
    compile("src/acp-provider/mcp/stdio.ts", "esm"),
    compile("src/acp-provider/acp/hook.ts", "cjs"),
  ]);
  hookScript = new Script(hookJs);
});

function runHook(input: string, readOnly: boolean): unknown {
  let output = "";
  hookScript.runInNewContext({
    require: (module: string) => {
      expect(module).toBe("node:fs");
      return {
        readFileSync: (fd: number) => {
          expect(fd).toBe(0);
          return input;
        },
      };
    },
    process: {
      env: { YAAT_READ_ONLY: readOnly ? "1" : "0" },
      stdout: {
        write: (text: string) => {
          output += text;
        },
      },
    },
  });
  return JSON.parse(output) as unknown;
}

function hookDecision(name: string, readOnly = false) {
  return runHook(JSON.stringify({ toolCall: { name } }), readOnly);
}

it("hook enforces normal denies, a strict read-only allowlist, and fails closed on malformed input", () => {
  const deny = (result: unknown) => {
    expect(result).toHaveProperty("decision", "deny");
    expect(typeof (result as { reason?: unknown }).reason).toBe("string");
  };
  const actual: unknown = JSON.parse(
    execFileSync(process.execPath, ["-e", hookJs], {
      input: '{"toolCall":{"name":"run_command"}}',
      encoding: "utf8",
      env: { ...process.env, YAAT_READ_ONLY: "0" },
    }),
  );
  deny(actual);
  for (const name of ["run_command", "ask_question", "swarm", "run_workflow", "schedule"]) {
    deny(hookDecision(name));
    deny(hookDecision(name, true));
  }
  for (const name of [
    "read_file",
    "search_web",
    "list_resources",
    "read_resource",
    "mcp_pi-bridge_pi_read_note",
  ]) {
    expect(hookDecision(name, true)).toEqual({ decision: "allow" });
  }
  for (const name of ["mcp_other_read_file", "write_file", "read_file_extra"]) {
    expect(hookDecision(name)).toEqual({ decision: "allow" });
    deny(hookDecision(name, true));
  }
  for (const input of ["not json", "{}", '{"toolCall":{"name":7}}', '{"toolCall":{"name":" "}}']) {
    deny(runHook(input, false));
  }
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

  async function connect(url = "", token = "") {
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

  it("initializes unbound, exposes no tools and rejects calls", async () => {
    const mcp = await connect();
    await expect(mcp.ping()).resolves.toEqual({});
    await expect(mcp.listTools()).resolves.toEqual({ tools: [] });
    await expect(mcp.callTool({ name: gateway })).rejects.toThrow("Pi MCP bridge is unbound");
  });

  it("uses the PiMcpBridge descriptor and returns its schema-validated tool result", async () => {
    const bridge = new PiMcpBridge({
      tools: [
        {
          name: "search_history",
          description: "Search",
          parameters: Type.Object({ query: Type.String() }),
        },
      ],
      onCall: ({ name, arguments: args }) =>
        Promise.resolve({ content: [{ type: "text", text: JSON.stringify([name, args]) }] }),
    });
    try {
      const env = await bridge.start();
      if (!env) throw new Error("missing Pi MCP bridge descriptor");
      const mcp = await connect(env.YAAT_MCP_BRIDGE_URL, env.YAAT_MCP_BRIDGE_TOKEN);
      expect((await mcp.listTools()).tools.map(({ name }) => name)).toEqual(["pi_search_history"]);
      await expect(
        mcp.callTool({ name: "pi_search_history", arguments: { query: "offline" } }),
      ).resolves.toEqual({
        content: [{ type: "text", text: '["search_history",{"query":"offline"}]' }],
      });
    } finally {
      await bridge.close();
    }
  });

  it("relays authenticated JSON and SSE, describes and calls folded tools, and aborts pending requests", async () => {
    const changes = deferred();
    const cancelled = deferred<string>();
    const disconnected = deferred();
    const progressReceived = deferred();
    let pendingId: string | undefined;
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
          requestId: string;
        };
      };
      const reply = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
      if (request.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" }).end(reply({ tools }));
      } else if (request.method === "notifications/cancelled") {
        res.writeHead(202).end();
        cancelled.resolve(request.params.requestId);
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
          pendingId = request.id;
          res.once("close", () => disconnected.resolve());
          changes.resolve();
        } else {
          await progressReceived.promise;
          res.end(`data: ${reply({ content: [{ type: "text", text: "done ✓" }] })}\r\n\r\n`);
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
    ).resolves.toEqual({ content: [{ type: "text", text: "done ✓" }] });
    expect(updates).toEqual([{ progress: 1 }]);
    await expect(
      mcp.callTool({ name: gateway, arguments: { action: "call", tool: "read" } }),
    ).resolves.toMatchObject({ isError: true });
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
    await expect(cancelled.promise).resolves.toBe(pendingId);
    await disconnected.promise;
    expect(calls).toEqual([
      { name: "pi_write_item", arguments: { tasks: ["one"] } },
      { name: "pi_bash", arguments: { hold: true } },
    ]);
    expect(authorization).toEqual(Array(5).fill("Bearer test-token"));
  });
});
