import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  isJSONRPCErrorResponse,
  isJSONRPCResultResponse,
  JSONRPCMessageSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  McpError,
  ProgressNotificationSchema,
  type ProgressNotification,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { PACKAGE_VERSION } from "../constants";
import { resolveGatewayCall, transformToolsList } from "./gateway";

function bridgeTarget() {
  const token = process.env.YAAT_MCP_BRIDGE_TOKEN;
  const url = URL.parse(process.env.YAAT_MCP_BRIDGE_URL ?? "");
  if (
    !token ||
    url?.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password
  ) {
    return undefined;
  }
  return {
    url,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
  };
}

async function* readEvents(stream: IncomingMessage): AsyncGenerator<unknown> {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let data: string[] = [];
  try {
    for await (const line of lines) {
      if (line === "") {
        if (data.length) {
          let message: unknown;
          try {
            message = JSON.parse(data.join("\n"));
          } catch {
            /* skip invalid SSE events */
          }
          data = [];
          if (message !== undefined) yield message;
        }
      } else if (line === "data" || line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /u, ""));
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function run(): Promise<void> {
  const target = bridgeTarget();
  const isSubagentChild = process.env.PI_SUBAGENT_CHILD === "1";
  const shutdown = new AbortController();
  const server = new Server(
    { name: "pi-bridge", version: PACKAGE_VERSION },
    { capabilities: { tools: {} } },
  );
  let folded: Map<string, Tool> | undefined;

  const post = (message: Record<string, unknown>, signal: AbortSignal) => {
    if (!target) throw new McpError(-32000, "Pi MCP bridge is unbound");
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
    return new Promise<IncomingMessage>((resolve, reject) => {
      // Pi uses loopback. Do not inherit a proxy or fetch's 300s idle deadline.
      const req = httpRequest(
        target.url,
        {
          agent: false,
          timeout: 0,
          method: "POST",
          headers: { ...target.headers, "content-length": body.length },
          signal,
        },
        resolve,
      );
      req.once("error", reject);
      req.end(body);
    });
  };

  async function request(
    method: "tools/list" | "tools/call",
    params: Record<string, unknown>,
    signal: AbortSignal,
    onProgress?: (notification: ProgressNotification) => Promise<void>,
  ): Promise<unknown> {
    signal.throwIfAborted();
    const id = randomUUID();
    const cancel = () => {
      void post({ method: "notifications/cancelled", params: { requestId: id } }, shutdown.signal)
        .then((response) => {
          response.on("error", () => undefined);
          response.resume();
        })
        .catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    const match = async (value: unknown) => {
      const message = JSONRPCMessageSchema.safeParse(value);
      if (!message.success) return undefined;
      if (isJSONRPCResultResponse(message.data) || isJSONRPCErrorResponse(message.data)) {
        return message.data.id === id ? message.data : undefined;
      }
      if (onProgress) {
        const progress = ProgressNotificationSchema.safeParse(message.data);
        if (progress.success) await onProgress(progress.data);
      }
      return undefined;
    };
    try {
      let response: IncomingMessage;
      try {
        response = await post({ id, method, params }, signal);
      } catch (error) {
        if (error instanceof McpError) throw error;
        throw new McpError(-32000, "Pi MCP bridge request failed");
      }
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.destroy();
        throw new McpError(-32000, `Pi MCP bridge HTTP ${status}`);
      }
      const outcome = (reply: NonNullable<Awaited<ReturnType<typeof match>>>) => {
        if ("error" in reply) throw Object.assign(new Error(reply.error.message), reply.error);
        return reply.result;
      };
      const contentType = response.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
      if (contentType === "text/event-stream") {
        for await (const event of readEvents(response)) {
          const reply = await match(event);
          if (reply) return outcome(reply);
        }
      } else {
        const reply = await match(await json(response));
        if (reply) return outcome(reply);
      }
      throw new McpError(-32000, "Pi MCP bridge returned no matching response");
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  async function listCatalog(params: Record<string, unknown>, signal: AbortSignal) {
    const result = ListToolsResultSchema.parse(await request("tools/list", params, signal));
    return { result, ...transformToolsList(result.tools, isSubagentChild) };
  }

  server.setRequestHandler(ListToolsRequestSchema, async ({ params }, { signal }) => {
    if (!target) return { tools: [] };
    const catalog = await listCatalog(params ?? {}, signal);
    folded = catalog.folded;
    return { ...catalog.result, tools: catalog.tools };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    if (!target) throw new McpError(-32000, "Pi MCP bridge is unbound");
    if (params.name === "pi_panel_tool") {
      if (!folded) {
        const catalog = await listCatalog({}, extra.signal);
        folded ??= catalog.folded;
      }
      const call = resolveGatewayCall(params, folded);
      if ("result" in call) return call.result;
      params = call.params;
    }
    const result = await request("tools/call", params, extra.signal, extra.sendNotification);
    return CallToolResultSchema.parse(result);
  });
  const close = () => {
    shutdown.abort();
    void server.close();
  };
  process.stdin.once("end", close);
  process.stdout.once("error", close);
  await server.connect(new StdioServerTransport());
}

void run().catch(() => {
  process.stderr.write("Failed to start YAAT Pi MCP stdio bridge\n");
  process.exitCode = 1;
});
