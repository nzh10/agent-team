import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { findPackageJSON } from "node:module";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  parseSessionEntries,
  type JsonAgentSessionEvent,
  type RpcExtensionUIRequest,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { PanelBridge } from "../../src/session/panel-bridge";
import { manifest } from "../../src/session/pi-package-entry";
import { encodePiPairedPrompt } from "../../src/session/pi-recovery";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { acpProfileLayout } from "../../src/storage/layout";
import { testDirectory } from "../unit/helpers/temp-directory";

const run = promisify(execFile);
const repo = path.resolve(__dirname, "../../..");

it(
  "loads the staged extension, persists paired input and handles oversized ACP compaction over RPC",
  { timeout: 25_000 },
  async () => {
    const packageJSON = findPackageJSON("@earendil-works/pi-coding-agent", __filename);
    if (!packageJSON) throw new Error("The pinned Pi package is missing");
    const piPackage = path.dirname(packageJSON);
    const bin = manifest(piPackage).bin?.pi;
    if (!bin) throw new Error("The pinned Pi package has no CLI entry");
    const dir = testDirectory("yaat-staged-pi-");
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({
        compaction: { enabled: false, reserveTokens: 275_000, keepRecentTokens: 36 },
        retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, maxAgentDelayMs: 50 },
      }),
    );
    const bridge = new PanelBridge();
    try {
      const built = path.join(dir, "build");
      await run(process.execPath, ["esbuild.mjs"], {
        cwd: path.join(repo, "service"),
        env: { ...process.env, YAAT_BUILD_OUT_DIR: built },
      });
      for (const file of [
        "server.js",
        "pi-extension.mjs",
        "pi-bash-timeout.mjs",
        "pi-transient-retry.mjs",
      ]) {
        const output = path.join(built, file);
        const map = JSON.parse(fs.readFileSync(`${output}.map`, "utf8")) as { sources: string[] };
        expect(map.sources.join("\n")).not.toMatch(/\/pi-(?:ai|coding-agent)\//);
        const code = fs.readFileSync(output, "utf8");
        const importsPi = /(?:require\(|import\(|from\s+)["']@earendil-works\/pi-coding-agent/.test(
          code,
        );
        expect(importsPi).toBe(file === "pi-extension.mjs");
        if (file === "server.js") {
          expect(code).not.toMatch(
            /(?:require\(|import\(|from\s+)["']@earendil-works\/pi-(?:ai|coding-agent)/,
          );
        }
        if (file.endsWith(".mjs")) fs.renameSync(output, path.join(dir, file));
      }
      const bundle = path.join(dir, "pi-extension.mjs");
      const fixture = path.join(dir, "provider.ts");
      const begun = path.join(dir, "provider-begun");
      const requests = path.join(dir, "provider-requests.jsonl");
      fs.writeFileSync(
        fixture,
        `
      import { appendFileSync, writeFileSync, readFileSync } from "node:fs";
      import { contentText, createAssistantMessageEventStream, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
      export default function(pi) {
        let manager;
        let transientRetryAttempts = 0;
        pi.on("session_start", (_, ctx) => {
          manager=ctx.sessionManager;
          const toolsOut = process.env.YAAT_FIXTURE_TOOLS_OUT;
          if (toolsOut) {
            try {
              writeFileSync(toolsOut, JSON.stringify({
                active: pi.getActiveTools(),
                all: pi.getAllTools().map(t => ({name: t.name, source: t.sourceInfo?.source ?? null, path: t.sourceInfo?.path ?? null})),
              }));
            } catch {}
          }
          pi.events.on("subagents:rpc:v1:request", ({requestId, method}) => {
            const data = method === "ping" ? {session:{sessionId:ctx.sessionManager.getSessionId()}} : "bus-ok";
            pi.events.emit("subagents:rpc:v1:reply:" + requestId, {success:true, data});
          });
        });
        pi.registerProvider("antigravity-acp", {
          api: "antigravity-acp", apiKey: "fixture", baseUrl: "http://127.0.0.1",
          models: [{id:"offline", name:"offline", reasoning:false, input:["text"],
            cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:300000,maxTokens:4096}],
          streamSimple(model, {messages}) {
            const systemPrompt = getCurrentSystemPrompt(messages);
            const users = messages.filter(m => m.role === "user").map(m => contentText(m.content));
            const text = users.at(-1) ?? "";
            const summary = /^(Write a context checkpoint|You are a context summarization assistant)/.test(systemPrompt);
            const fallback = systemPrompt.startsWith("Write a context checkpoint");
            const escaped = text.replace(${/(^|[\s\x1c-\x1f\x85])\/(?=(?:plan|usage|logout)(?:[\s\x1c-\x1f\x85]|$))/giu}, ${JSON.stringify("$1\u200b/")});
            const bytes = Buffer.byteLength("# Pi session instructions\\n\\n" + systemPrompt + "\\n\\n---\\n\\n# Current Pi user request" + escaped);
            const bashSource = pi.getAllTools().find(t => t.name === 'bash')?.sourceInfo?.path;
            appendFileSync(${JSON.stringify(requests)}, JSON.stringify({bashSource, systemPrompt, users, summary, fallback, bytes}) + '\\n');
            if (!summary && !messages.some(m=>m.role==='toolResult')) {
              writeFileSync(${JSON.stringify(begun)}, readFileSync(manager.getSessionFile()));
              pi.events.emit('subagent:async-complete',{runId:'demo',results:[{agent:'tester',output:'connected answer',status:'completed'}]});
            }
            const longTurn = !summary && text.startsWith("oversized request");
            const tool = !summary && !longTurn && messages.some(m => m.toolsAdded?.some(t => t.name === "finish_task")) &&
              !messages.some(m => m.role === "toolResult");
            const transient = !summary && text === "transient backend retry";
            const transientFailure = transient && ++transientRetryAttempts === 1;
            const fail = summary && text.includes("return incomplete summary");
            const content = transientFailure ? []
              : tool ? [{type:"toolCall", id:"call-1", name:"finish_task", arguments:{text:"offline called"}}]
              : [{type:"text", text:transient ? "offline retry ok" : fail ? "partial output" : summary ? "offline history" : longTurn ? "kept response ".repeat(20) : "offline reply"}];
            const message = {role:"assistant", api:model.api, provider:model.provider, model:model.id, content,
              ...(transientFailure ? {errorMessage:"The backend is temporarily unavailable. Please retry."} : {}),
              stopReason:transientFailure ? "error" : summary && bytes > 180000 ? "error" : fail ? "length" : tool ? "toolUse" : "stop", timestamp:Date.now(),
              usage:{input:summary ? 3 : 0,output:summary ? 5 : 0,cacheRead:0,cacheWrite:0,totalTokens:longTurn ? 140000 : summary ? 8 : 0,
                cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
            const stream = createAssistantMessageEventStream();
            stream.push({type:"start",partial:message});
            if (message.stopReason === "error") stream.push({type:"error",reason:"error",error:message});
            else stream.push({type:"done",reason:message.stopReason,message});
            stream.end();
            return stream;
          }
        });
      }`,
      );
      const requiredChild = path.join(dir, "required-child");
      fs.mkdirSync(path.join(dir, "bundle"));
      fs.writeFileSync(
        path.join(dir, "bundle/required-child-extensions.js"),
        `
      exports.registerRequiredChildExtensions = ({sessionId, extensions}) => {
        require("node:fs").writeFileSync(${JSON.stringify(requiredChild)}, JSON.stringify({sessionId, extensions}));
        return {dispose() {}};
      };`,
      );
      const { port } = await bridge.listen();
      const completion = vi.fn();
      const handler = vi.fn(({ text }: Record<string, unknown>) => Promise.resolve(String(text)));
      const toolsetReady = vi.fn();
      let instructions = "Offline panel tools";
      const token = bridge.registerSession({
        sessionKey: "staged",
        onTools: toolsetReady,
        getToolset: () => ({
          instructions,
          tools: [
            {
              tier: "core" as const,
              access: "write" as const,
              name: "finish_task",
              shape: { text: z.string() },
              description: "Finish",
              handler,
            },
          ],
        }),
        onOp: (event) => {
          if (event.kind === "jobs_changed" && event.completion) completion(event.completion);
        },
      });
      const spawnPi = (ext: string, sessionDir: string, extraEnv: Record<string, string>) =>
        PiRpcClient.spawn({
          binary: process.execPath,
          cwd: dir,
          requestTimeoutMs: 5000,
          args: [
            path.join(piPackage, bin),
            "--mode",
            "rpc",
            "--offline",
            "--no-extensions",
            "--no-context-files",
            "--no-mcp",
            "--session-dir",
            path.join(dir, sessionDir),
            "--model",
            "antigravity-acp/offline",
            "-e",
            ext,
            "-e",
            fixture,
          ],
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: dir,
            USERPROFILE: dir,
            XDG_CONFIG_HOME: dir,
            PI_CODING_AGENT_DIR: dir,
            PI_OFFLINE: "1",
            ...extraEnv,
          },
        });
      const rpc = spawnPi(bundle, "sessions", {
        AGY_ACP_BIN: path.join(dir, "yaat-agy-acp"), // The fixture provider never spawns it.
        YAAT_PANEL_PORT: String(port),
        YAAT_PANEL_KEY: "staged",
        YAAT_PANEL_TOKEN: token,
        YAAT_PI_SUBAGENTS_ROOT: dir,
        YAAT_PI_ANTIGRAVITY_ENTRY: fixture,
      });
      const settled = vi.fn();
      const compactions: Extract<JsonAgentSessionEvent, { type: "compaction_end" }>[] = [];
      const retryStarts: Extract<JsonAgentSessionEvent, { type: "auto_retry_start" }>[] = [];
      const notifications: Extract<RpcExtensionUIRequest, { method: "notify" }>[] = [];
      rpc.on("event", (event: JsonAgentSessionEvent | RpcExtensionUIRequest) => {
        if (event.type === "agent_settled") settled();
        else if (event.type === "compaction_end") compactions.push(event);
        else if (event.type === "auto_retry_start") retryStarts.push(event);
        else if (event.type === "extension_ui_request" && event.method === "notify")
          notifications.push(event);
      });
      try {
        const ready = await bridge.waitForReady("staged", 6000);
        expect(ready.ownerToolNames).toEqual(["finish_task"]);
        expect(ready.subagentsSessionId).toBeTruthy();
        expect(ready.requiredExtensionsRegistered).toBe(true);
        expect(JSON.parse(fs.readFileSync(requiredChild, "utf8"))).toEqual({
          sessionId: ready.subagentsSessionId,
          extensions: [
            {
              id: "yaat-bash-timeout",
              path: fs.realpathSync(path.join(dir, "pi-bash-timeout.mjs")),
            },
            {
              id: "yaat-transient-retry",
              path: fs.realpathSync(path.join(dir, "pi-transient-retry.mjs")),
            },
            { id: "antigravity-acp", path: fs.realpathSync(fixture) },
          ],
        });
        expect(await bridge.request("staged", { kind: "subagents", method: "status" })).toBe(
          "bus-ok",
        );
        expect((await rpc.call("get_commands")).commands.map(({ name }) => name)).toContain(
          "quota",
        );
        const { sessionId: piSessionId } = await rpc.call("get_state");
        const { acpSessionRegistry, acpTranscriptFile } = acpProfileLayout(dir);
        const acpSessionId = randomUUID();
        const tape = acpTranscriptFile(acpSessionId);
        fs.mkdirSync(path.dirname(tape), { recursive: true });
        fs.writeFileSync(acpSessionRegistry, JSON.stringify([{ piSessionId, acpSessionId }]));
        fs.writeFileSync(tape, '{"type":"CHECKPOINT"}\n');
        const prompt = encodePiPairedPrompt(
          { userText: "human request", panelContext: "worker context", reportId: "report-1" },
          token,
        );
        await rpc.input("prompt", prompt);
        await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 5000 });
        const stored = fs.readFileSync(begun, "utf8");
        expect(stored).toContain("human request");
        expect(stored).not.toContain("[yaat-paired-prompt]");
        const projected = () =>
          fs
            .readFileSync(requests, "utf8")
            .trimEnd()
            .split("\n")
            .map(
              (line) =>
                JSON.parse(line) as {
                  bashSource: string;
                  systemPrompt: string;
                  users: string[];
                  summary: boolean;
                  fallback: boolean;
                  bytes: number;
                },
            );
        const [first, toolContinuation] = projected();
        expect(first.bashSource).toBe(process.platform === "linux" ? bundle : "builtin:bash");
        expect(first.users).toEqual([
          "human request",
          expect.stringMatching(/Offline panel tools[\s\S]*worker context$/),
        ]);
        expect(toolContinuation.users).toEqual(first.users);
        const { messages } = await rpc.call("get_messages");
        expect(messages.find((m) => m.role === "user")).toMatchObject({
          content: [{ type: "text", text: "human request" }],
        });
        expect(messages.find((m) => m.role === "custom")).toMatchObject({
          content: "worker context",
          details: { reportId: "report-1", yaatAcpReminder: { checkpoints: 1 } },
        });
        expect(handler).toHaveBeenCalledWith(
          { text: "offline called" },
          expect.any(AbortSignal),
          "call-1",
          undefined,
        );
        expect(completion).toHaveBeenCalledWith({
          runId: "demo",
          results: [
            {
              agent: "tester",
              index: 0,
              workflowKey: "step:0",
              status: "completed",
              finalOutput: "connected answer",
            },
          ],
        });
        instructions = "Updated panel tools";
        bridge.notifyToolsetChanged("staged");
        await vi.waitFor(() => expect(toolsetReady).toHaveBeenCalledTimes(2));
        await rpc.input("prompt", "new request");
        await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
        // ACP would only update the registry after seeing this request.
        const rebuilt = projected().at(-1)!;
        expect(rebuilt.systemPrompt).toContain(
          "<agent_team_panel>\nUpdated panel tools\n</agent_team_panel>",
        );
        expect(rebuilt.users).toEqual(["human request", "worker context", "new request"]);

        const oversized = "oversized request " + "漢🙂".repeat(38_000);
        await rpc.input("prompt", oversized);
        await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(3));
        const { sessionFile } = await rpc.call("get_state");
        const native = () => fs.readFileSync(sessionFile!, "utf8");
        const before = native();
        const lookups = () => projected().filter(({ summary }) => summary);
        await expect(
          rpc.call("compact", { customInstructions: "return incomplete summary" }),
        ).rejects.toThrow("Compaction cancelled");
        expect(native()).toBe(before);
        // A failed single-prefix summary must not persist a checkpoint.
        const failed = lookups();
        expect(failed).toHaveLength(1);
        expect(failed.every(({ bytes, fallback }) => fallback && bytes <= 180_000)).toBe(true);
        expect(compactions).toMatchObject([{ reason: "manual", aborted: true }]);
        expect(notifications).toContainEqual(
          expect.objectContaining({
            notifyType: "error",
            message: "Antigravity compaction failed: incomplete summary (length)",
          }),
        );

        await rpc.call("set_auto_compaction", { enabled: true });
        await rpc.input("prompt", "continue after compaction");
        await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(4));
        const nativeEntries = parseSessionEntries(native());
        const entries = nativeEntries.filter((entry) => entry.type === "compaction");
        expect(entries).toHaveLength(1);
        const retained = nativeEntries.find(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            JSON.stringify(entry.message.content).includes(oversized),
        );
        expect(retained).toBeDefined();
        if (!retained || retained.type !== "message")
          throw new Error("Missing retained user entry");
        expect(entries[0]).toMatchObject({
          fromHook: true,
          firstKeptEntryId: retained.id,
          summary: "offline history",
          usage: { input: 3, output: 5, totalTokens: 8 },
        });
        expect((await rpc.call("get_messages")).messages).toContainEqual(retained.message);
        expect(notifications).toContainEqual(
          expect.objectContaining({
            notifyType: "info",
            message:
              "Antigravity partially compacted the history; the remaining context was kept unchanged.",
          }),
        );
        expect(compactions).toMatchObject([
          { reason: "manual", aborted: true },
          { reason: "threshold", aborted: false },
          // Pi checked the threshold again. The next indivisible unit was still too large.
          { reason: "threshold", aborted: true, willRetry: false },
        ]);
        const automatic = lookups().slice(failed.length);
        expect(automatic).toHaveLength(1);
        expect(automatic[0].users[0]).toContain("worker context");
        expect(automatic[0].users[0]).not.toContain("oversized request");
        expect(automatic.every(({ bytes, fallback }) => fallback && bytes <= 180_000)).toBe(true);

        await rpc.input("prompt", "transient backend retry");
        await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(5), { timeout: 5000 });
        expect(retryStarts).toHaveLength(1);
        expect(retryStarts[0]).toMatchObject({ attempt: 1, maxAttempts: 2 });
        expect(retryStarts[0].errorMessage).toContain(
          "The backend is temporarily unavailable. Please retry.",
        );
        expect(
          projected().filter(({ users }) => users.at(-1) === "transient backend retry"),
        ).toHaveLength(2);
        const { messages: retryMessages } = await rpc.call("get_messages");
        expect(JSON.stringify(retryMessages)).toContain("offline retry ok");
      } finally {
        await rpc.shutdown();
      }

      const standaloneToolsOut = path.join(dir, "standalone-tools.json");
      const standalone = spawnPi(path.join(dir, "pi-transient-retry.mjs"), "standalone-sessions", {
        YAAT_FIXTURE_TOOLS_OUT: standaloneToolsOut,
      });
      const standaloneSettled = vi.fn();
      const standaloneErrors: unknown[] = [];
      const standaloneRetries: Extract<JsonAgentSessionEvent, { type: "auto_retry_start" }>[] = [];
      standalone.on("event", (event: JsonAgentSessionEvent | { type: "extension_error" }) => {
        if (event.type === "agent_settled") standaloneSettled();
        else if (event.type === "extension_error") standaloneErrors.push(event);
        else if (event.type === "auto_retry_start") standaloneRetries.push(event);
      });
      try {
        await vi.waitFor(() => expect(fs.existsSync(standaloneToolsOut)).toBe(true), {
          timeout: 5000,
        });
        const tools = JSON.parse(fs.readFileSync(standaloneToolsOut, "utf8")) as {
          active: string[];
          all: { name: string; source: string | null }[];
        };
        expect(tools.all.every(({ source }) => source === "builtin")).toBe(true);
        expect(new Set(tools.active)).toEqual(new Set(["read", "bash", "edit", "write"]));
        await standalone.input("prompt", "transient backend retry");
        await vi.waitFor(() => expect(standaloneSettled).toHaveBeenCalledOnce(), { timeout: 5000 });
        expect(standaloneErrors).toEqual([]);
        expect(standaloneRetries).toMatchObject([{ attempt: 1, maxAttempts: 2 }]);
        expect(JSON.stringify((await standalone.call("get_messages")).messages)).toContain(
          "offline retry ok",
        );
      } finally {
        await standalone.shutdown();
      }
    } finally {
      await bridge.close();
    }
  },
);
