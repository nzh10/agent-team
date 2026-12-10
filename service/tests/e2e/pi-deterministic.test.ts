import acpQuestion from "../unit/fixtures/acp-panel-question.json";
import { connectClient } from "../unit/helpers/seeded-server";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { json } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { verifyPortClosed } from "../../../scripts/dev/browser-harness";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import { expect, it, onTestFinished, vi } from "vitest";
import { prepareScenarioWidgets } from "../../../scripts/dev/fixtures/pi-scenario-widgets";
import { trackAcceptanceProcesses } from "../../../scripts/dev/capture-child";
import {
  TRACE_MAX_BYTES,
  TRACE_MAX_EVENTS,
  traceBytes,
  type TracePage,
} from "../../../shared/subagent-trace";
import { lsofBinary } from "../lsof";
import type { ProjectManager } from "../../src/project/manager";
import { ReportJournalStore } from "../../src/project/report-journal";
import type { Project } from "../../src/project/store";
import { Server } from "../../src/server/server";
import { LocalHost } from "../../src/session/host";
import { PanelBridge } from "../../src/session/panel-bridge";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { PiSession } from "../../src/session/pi";
import {
  discoverLocalPiPackages,
  prepareControlledPiAgentHome as prepareManagedPiHome,
} from "../../src/session/pi-agent-home";
import { encodePiPairedPrompt } from "../../src/session/pi-recovery";
import { prepareControlledPiAgentHome } from "../../../scripts/dev/fixtures/pi-test-home";
import type { StreamEvent, UiDialogRequest } from "../../src/session/types";
import { HistoryService } from "../../src/workspace/history-service";
import { historyFile, historyIndexFile } from "../../src/workspace/state";
import type { Message, WorkspaceInfo } from "../../src/workspace/types";
import type { Workspace } from "../../src/workspace/workspace";
import { localPiBinary, localPiSdkAnchor } from "../local-pi";

const model = "pi-e2e/scenario";
const markerA = "e2ealphaneedle";
const markerB = "e2ebetaneedle";
const foregroundA = "e2eforegroundalpha";
const foregroundB = "e2eforegroundbeta";
const note = { slug: "design", content: "pi-e2e note body", expected_version: null };

function writeScenario(file: string, gates: string) {
  const sdk = createRequire(localPiSdkAnchor!)
    .resolve.paths("@earendil-works/pi-ai")
    ?.map((dir) => path.join(dir, "@earendil-works/pi-ai", "package.json"))
    .find((file) => fs.existsSync(file));
  if (!sdk) throw new Error("The Pi installation does not contain @earendil-works/pi-ai");
  const pkg = JSON.parse(fs.readFileSync(sdk, "utf8")) as { exports: { ".": { import: string } } };
  const piAi = pathToFileURL(path.resolve(path.dirname(sdk), pkg.exports["."].import)).href;
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import path from "node:path";
import { createAssistantMessageEventStream } from ${JSON.stringify(piAi)};

const gates = ${JSON.stringify(gates)};
const modelId = ${JSON.stringify(model)};
const note = ${JSON.stringify(note)};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const call = (name, args) => ({ name, args });
const holdParent = async (signal) => {
  fs.writeFileSync(path.join(gates, "parent-started"), "");
  const deadline = Date.now() + 45000;
  while (!signal?.aborted && !fs.existsSync(path.join(gates, "parent-release")) && Date.now() < deadline) await pause(30);
};
export default function (pi) {
  pi.registerTool({name:"hold_fixture",label:"Hold",description:"Wait for the offline test gate",parameters:{type:"object",properties:{gate:{type:"string"}},required:["gate"]},async execute(_id,{gate},signal){
    if(!["foregrounda","reconcilea"].includes(gate)) throw Error("Unexpected fixture gate");
    const deadline=Date.now()+45000;
    while(!signal?.aborted && !fs.existsSync(path.join(gates,gate)) && Date.now()<deadline) await pause(30);
    return {content:[{type:"text",text:"gate released"}],details:{}};
  }});
  let selected;
  pi.on("tool_result", ({toolName, input, content, isError}) => {
    if (toolName !== "bash") return;
    if (pi.getCommands().some(({name}) => name === "quota") || pi.getAllTools().some(({name}) => name === "write_objective"))
      throw Error("The foreground child loaded the YAAT panel extension");
    fs.appendFileSync(path.join(gates, "child-bash"), JSON.stringify([input.timeout, isError, content[0].text]) + "\\n");
  });
  pi.on("before_agent_start", async (event, ctx) => {
    const dialog = /pi-e2e-dialog-(click|timeout)/.exec(event.prompt)?.[1];
    if (dialog) selected = await ctx.ui.select(dialog, ["red", "blue"], { timeout: dialog === "click" ? 5000 : 400 });
  });
  pi.registerProvider("pi-e2e", {
    baseUrl: "http://127.0.0.1", apiKey: "fixture", api: "pi-e2e-api",
    models: [{ id: "scenario", name: "Pi E2E", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      void Promise.resolve().then(async () => {
        const messages = context.messages;
        const text = (m) => typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\\n");
        // Pi can append user-role subagent notices after a real prompt in the same model call.
        // Do not hide that prompt, or replay it on a later notice-only wakeup.
        const completed = messages.findLastIndex((m) => m.role === "assistant" && m.stopReason === "stop");
        const last = messages.findLastIndex((m, i) => i > completed && m.role === "user" && !text(m).startsWith("<pi_subagents_notice "));
        const prompt = last < 0 ? "" : text(messages[last]);
        const count = messages.slice(last + 1).filter((m) => m.role === "toolResult").length;
        const child = /pi-e2e-child:(\\w+):(\\w+)/.exec(prompt);
        let step;
        let reply = "pi-e2e-ready";
        if (child) {
          const [, gate, marker] = child;
          const seenFile = path.join(gates, "seen-" + gate);
          if (!count) fs.appendFileSync(seenFile, marker + "\\n");
          if ((gate === "foregrounda" || gate === "reconcilea") && count === 0) {
            step = call("hold_fixture", { gate });
          } else if (gate === "foregroundb" && count < 2) {
            step = call("bash", count ? {command:"printf partial; sleep 5", timeout:1} : {command:"printf ok"});
          } else {
            const deadline = Date.now() + 45000;
            if (gate === "Bunknown") pi.sendMessage({customType:"steer-test-notice",content:"background-notice-survived",display:true}, { triggerTurn:true });
            while (!options?.signal?.aborted && !fs.existsSync(path.join(gates, gate)) && Date.now() < deadline) await pause(30);
            reply = fs.existsSync(path.join(gates, gate)) ? marker : "gate-not-released";
          }
        } else if (prompt === "pi-e2e-hold-parent") {
          await holdParent(options?.signal);
          reply = "pi-e2e-parent-released";
        } else if (messages.some((m) => text(m).includes("background-notice-survived")) && !fs.existsSync(path.join(gates,"notice-received"))) {
          fs.writeFileSync(path.join(gates,"notice-received"), "");
        } else if (prompt.includes("pi-e2e-lead-plan")) {
          const steps = [call("write_objective", {objective_id:"pi-e2e/suite", title:"Pi E2E", goal:"run scenario"}),
            call("write_item", { action: "add", objective_id:"pi-e2e/suite", tasks:["exercise Pi Worker"]}),
            call("start_session", {title:"Pi Worker", cwd:".", task:"pi-e2e-worker-notes", model:modelId, objective_id:"pi-e2e/suite", task_id:"t1"})];
          step = steps[count]; reply = "pi-e2e-lead-planned";
        } else if (prompt.includes("pi-e2e-worker-notes")) {
          const steps = [call("write_note", note), call("read_note", {slug:note.slug}), call("read_note", {}),
            call("write_note", {...note, content:"stale write"})];
          step = steps[count]; reply = "pi-e2e-worker-noted";
        } else if (prompt.includes("pi-e2e-finish")) {
          if (!count) step = call("finish_task", {summary:"pi-e2e-worker-report", progress:"reviewed by scenario"});
          reply = "pi-e2e-worker-finished";
        } else if (prompt.includes("pi-e2e-worker-report")) {
          reply = "pi-e2e-lead-acknowledged";
        } else if (prompt.includes("pi-e2e-question")) {
          if (!count) step = call(${JSON.stringify(acpQuestion.name)},${JSON.stringify(acpQuestion.arguments)});
          else reply = "pi-e2e-answer:" + text(messages.at(-1));
        } else if (prompt.includes("pi-e2e-dialog-")) {
          reply = "pi-e2e-selected:" + (selected ?? "cancelled");
        } else if (prompt.includes("pi-e2e-launch:")) {
          const mode = /pi-e2e-launch:(\\w+)/.exec(prompt)[1];
          const task = (suffix, marker) => ({ agent: "pi-e2e-child", task: "pi-e2e-child:" + mode + suffix + ":" + marker, model:modelId });
          if (!count) {
            const pair = mode === "foreground"
              ? [${JSON.stringify(foregroundA)}, ${JSON.stringify(foregroundB)}]
              : mode === "reconcile"
                ? [${JSON.stringify(markerA)}, ${JSON.stringify(markerB)}]
                : ["e2e" + mode + "alpha", "e2e" + mode + "beta"];
            const args = mode === "foreground" ? { async:false, tasks:[task("a", pair[0]), task("b", pair[1])] } :
              { async:true, tasks:[task("a", pair[0]), task("b", pair[1])] };
            step = call("subagent", args);
          }
          else if (mode === "journey") await holdParent(options?.signal);
          reply = "pi-e2e-launch-returned:" + mode;
        }
        const content = step ? [{type:"toolCall", id:crypto.randomUUID(), name:step.name, arguments:step.args}] : [{type:"text", text:reply}];
        const message = {role:"assistant", content, api:model.api, provider:model.provider, model:model.id,
          usage:{ input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
          stopReason:step ? "toolUse" : "stop", timestamp:Date.now()};
        stream.push({type:"start", partial:message});
        stream.push({type:"done", reason:message.stopReason, message});
        stream.end();
      });
      return stream;
    },
  });
}
`,
  );
}

interface Frame extends Partial<Pick<TracePage, "revision" | "prompt" | "result" | "unavailable">> {
  type: string;
  workspaceId?: string;
  workspace?: WorkspaceInfo;
  project?: Project & { objectives: Array<{ tasks: Array<{ state: string }> }> };
  dialog?: UiDialogRequest;
  requestId?: string | number;
  messageId?: string;
  steering?: boolean;
  taskId?: string;
  events?: StreamEvent[];
  event?: StreamEvent;
  state?: string;
  status?: string;
  content?: string;
  message?: { id: string; content?: string; status?: string };
  messages?: Message[];
  models?: Array<{ id: string }>;
}

function listeningPorts() {
  try {
    return execFileSync(
      lsofBinary(),
      ["-nP", "-a", "-p", String(process.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"],
      { encoding: "utf8", timeout: 1000 },
    )
      .split("\n")
      .flatMap((line) => (/^n.*:(\d+)$/.test(line) ? [Number(line.split(":").at(-1))] : []));
  } catch (error) {
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

const subagents = localPiBinary && discoverLocalPiPackages().piSubagentsRoot;

it.skipIf(!process.env.CI && !process.env.PI_BINARY && !subagents)(
  "runs a deterministic scenario against real WebSocket, Pi RPC and pi-subagents",
  runDeterministicPiScenario,
  180_000,
);

it.skipIf(!process.env.CI && !process.env.PI_BINARY && !subagents)(
  "refreshes auth in the running managed Pi and keeps excluded package resources out",
  async () => {
    if (!localPiBinary || !subagents)
      throw new Error("This offline regression requires Pi and pi-subagents");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yaat-pi-auth-refresh-")));
    const processes: PiRpcClient[] = [];
    const bridge = new PanelBridge();
    const childRequests: string[] = [];
    const pairedRequests: string[] = [];
    const respond = async (req: IncomingMessage, res: ServerResponse) => {
      const body = (await json(req)) as { model: string; messages: { role: string }[] };
      if (req.url !== "/v1/chat/completions" || !["parent", "grok-4.7"].includes(body.model)) {
        res.writeHead(400).end("Unexpected fixture request");
        return;
      }
      const child = body.model === "grok-4.7";
      if (child) childRequests.push(req.headers.authorization ?? "missing");
      else pairedRequests.push(JSON.stringify(body.messages));
      const launch = !child && body.messages.at(-1)?.role !== "tool";
      const delta = launch
        ? {
            tool_calls: [
              {
                index: 0,
                id: crypto.randomUUID(),
                type: "function",
                function: {
                  name: "subagent",
                  arguments: JSON.stringify({
                    agent: "fixture-child",
                    task: "Reply once",
                    async: false,
                  }),
                },
              },
            ],
          }
        : { content: child ? "local child completed" : "parent finished" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: launch ? "tool_calls" : "stop" }],
        })}\n\ndata: [DONE]\n\n`,
      );
    };
    const api = createServer((req, res) => {
      void respond(req, res).catch(() => res.destroy());
    });
    onTestFinished(async () => {
      try {
        await Promise.all(processes.map((rpc) => rpc.shutdown()));
      } finally {
        await bridge.close();
        api.closeAllConnections();
        await new Promise<void>((resolve) => api.close(() => resolve()));
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
    await once(api.listen(0, "127.0.0.1"), "listening");
    const address = api.address();
    if (!address || typeof address === "string") throw new Error("No loopback address");
    const host = path.join(root, "host");
    const excluded = path.join(root, "fixture-excluded");
    const write = (file: string, value: string | object) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), {
        mode: 0o600,
      });
    };
    write(path.join(excluded, "package.json"), { name: "fixture-excluded", version: "1.0.0" });
    write(
      path.join(excluded, "extensions/leaked.ts"),
      `export default pi => pi.registerCommand("leaked-extension", { handler() {} });`,
    );
    write(
      path.join(excluded, "skills/leaked-skill/SKILL.md"),
      "---\nname: leaked-skill\ndescription: Test skill\n---\nSkill body\n",
    );
    write(path.join(excluded, "prompts/leaked-prompt.md"), "Prompt body\n");
    write(path.join(host, "settings.json"), {
      packages: [subagents, excluded],
      retry: { enabled: false },
      defaultProvider: "fixture",
      defaultModel: "parent",
    });
    write(
      path.join(host, "agents/fixture-child.md"),
      "---\nname: fixture-child\ndescription: Offline child\nmodel: xai/grok-4.7\n---\nReply once.\n",
    );
    write(path.join(host, "auth.json"), {});
    write(path.join(host, "models-store.json"), {});
    const endpoint = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions" };
    write(path.join(host, "models.json"), {
      providers: {
        fixture: { ...endpoint, apiKey: "fixture-parent", models: [{ id: "parent" }] },
        xai: { ...endpoint, models: [{ id: "grok-4.7" }] },
      },
    });
    const spawn = (agentDir: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) => {
      const rpc = PiRpcClient.spawn({
        binary: localPiBinary,
        cwd: root,
        args: ["--mode", "rpc", "--no-session", "--no-context-files", "--no-mcp", ...args],
        requestTimeoutMs: 10_000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          XDG_CONFIG_HOME: root,
          TMPDIR: root,
          PI_SUBAGENTS_TEMP_ROOT: root,
          PI_CODING_AGENT_DIR: agentDir,
          PI_OFFLINE: "1",
          ...env,
        },
      });
      processes.push(rpc);
      return rpc;
    };
    const commandNames = async (rpc: PiRpcClient) =>
      (await rpc.call("get_commands")).commands.map(({ name }) => name);
    const excludedCommands = ["leaked-extension", "skill:leaked-skill", "leaked-prompt"];
    // Positive control: Pi loads all three resources when given the host settings.
    const control = spawn(host);
    expect(await commandNames(control)).toEqual(expect.arrayContaining(excludedCommands));
    await control.shutdown();
    processes.pop();

    const home = prepareManagedPiHome(
      { piExcludePackages: ["fixture-excluded"] },
      path.join(root, "instance"),
      host,
    );
    for (const name of ["auth.json", "models.json"])
      expect(fs.readlinkSync(path.join(home.piAgentDir, name))).toBe(path.join(host, name));
    expect(fs.lstatSync(home.settingsPath).isFile()).toBe(true);
    const store = path.join(home.piAgentDir, "models-store.json");
    expect(fs.lstatSync(store).isFile()).toBe(true);
    const { port } = await bridge.listen();
    const key = "refresh";
    const token = bridge.registerSession({ sessionKey: key, getToolset: () => null });
    const bundle = path.resolve(__dirname, "../../../dist/pi-extension.mjs");
    const rpc = spawn(home.piAgentDir, ["-e", bundle], {
      ...home.env,
      YAAT_PANEL_PORT: String(port),
      YAAT_PANEL_KEY: key,
      YAAT_PANEL_TOKEN: token,
    });
    await bridge.waitForReady(key, 8000);
    const commands = await commandNames(rpc);
    for (const name of excludedCommands) expect(commands).not.toContain(name);
    let settled = 0;
    rpc.on("event", (event: { type: string }) => {
      if (event.type === "agent_settled") settled++;
    });
    const send = async (prompt: string) => {
      const next = settled + 1;
      await rpc.input("prompt", prompt);
      await vi.waitFor(() => expect(settled).toBe(next), { timeout: 15_000 });
      return (await rpc.call("get_messages")).messages
        .filter((m) => m.role === "toolResult")
        .at(-1);
    };
    const before = await send("Launch before login");
    expect(before).toMatchObject({ isError: true });
    expect(JSON.stringify(before?.content)).toContain("Unknown subagent model 'xai/grok-4.7'");
    expect(childRequests).toEqual([]);
    write(path.join(host, "auth.json"), { xai: { type: "api_key", key: "fixture-xai" } });
    const after = await send(
      encodePiPairedPrompt(
        {
          userText: "Launch after login",
          panelContext: "paired offline context",
          reportId: "refresh",
        },
        token,
      ),
    );
    expect(after).toMatchObject({ isError: false });
    expect(JSON.stringify(after?.content)).toContain("local child completed");
    expect(childRequests).toEqual(["Bearer fixture-xai"]);
    expect(pairedRequests.some((messages) => messages.includes("paired offline context"))).toBe(
      true,
    );
    expect(fs.readFileSync(store, "utf8")).toBe("{}");
  },
  45_000,
);

async function runDeterministicPiScenario() {
  if (!localPiBinary)
    throw new Error("Pi E2E requires the pi binary (@earendil-works/pi-coding-agent) on PATH");
  if (!subagents) throw new Error("Pi E2E requires a local pi-subagents installation");
  const bridgeExtension = fs.realpathSync(
    path.resolve(__dirname, "../../../dist/pi-extension.mjs"),
  );
  const basePorts = listeningPorts();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yaat-pi-e2e-")));
  const home = prepareControlledPiAgentHome({
    mode: "test-synthetic",
    sourceAgentDir: root,
    packages: [subagents],
  });
  const dirs = [root, home.piAgentDir, home.geminiHome!, home.env.PI_SUBAGENTS_TEMP_ROOT];
  const tracker = trackAcceptanceProcesses(dirs);
  const ports = new Set<number>();
  let server: Server | undefined;
  let ws: WebSocket | undefined;
  const searches = new Map<string, string>();
  let searchSession = "";
  const failures: unknown[] = [];
  let jobsChanged = 0;
  let muteJobsChanged = false;
  let disconnect: (() => void) | undefined;
  const captureDir = process.env.PI_CAPTURE_SCENARIO;
  const captureKind = captureDir && process.env.PI_CAPTURE_KIND;
  const capturePanel = (entry: object) => {
    if (captureDir)
      fs.appendFileSync(
        path.join(captureDir, "panel.ndjson"),
        JSON.stringify({ at: Date.now(), ...entry }) + "\n",
        {
          mode: 0o600,
        },
      );
  };
  const collectFailure = async (run: () => unknown) => {
    try {
      await run();
    } catch (error) {
      failures.push(error);
    }
  };
  try {
    const data = path.join(root, "data");
    const plain = path.join(root, "plain");
    const repo = path.join(root, "repo");
    const gates = path.join(root, "gates");
    for (const dir of [data, plain, repo, gates]) fs.mkdirSync(dir);
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    execFileSync("git", ["init", "-q", repo], { env: { ...process.env, HOME: root } });
    const extension = path.join(home.piAgentDir, "extensions", "scenario.ts");
    fs.mkdirSync(path.dirname(extension));
    writeScenario(extension, gates);
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write(
      path.join(home.piAgentDir, "extensions/subagent/config.json"),
      JSON.stringify({
        asyncByDefault: false,
        disabledFeatures: ["workflow-scripts"],
        toolActivation: "eager",
      }),
    );
    write(
      home.settingsPath,
      JSON.stringify({
        packages: [subagents],
        defaultProvider: "pi-e2e",
        defaultModel: "scenario",
        defaultProjectTrust: "always",
        enabledModels: [model],
      }),
    );
    write(
      path.join(home.piAgentDir, "agents/pi-e2e-child.md"),
      `---\nname: pi-e2e-child\ndescription: Deterministic Pi test child\nextensions: ${extension}\ntools: read, hold_fixture, bash\n---\nFollow the acceptance scenario.\n`,
    );
    write(
      path.join(data, "config.toml"),
      `[pi]\noffline = true\npackages = [${JSON.stringify(subagents)}]\n[projects]\nmodel = "${model}"\n`,
    );
    const spawn = PiRpcClient.spawn.bind(PiRpcClient);
    vi.spyOn(PiRpcClient, "spawn").mockImplementation((options) => {
      const rpc = spawn({
        ...options,
        env: {
          ...options?.env,
          ...home.env,
          HOME: root,
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_DATA_HOME: path.join(root, "share"),
          XDG_STATE_HOME: path.join(root, "state"),
          TMPDIR: root,
        },
      });
      const emit = rpc.emit.bind(rpc);
      // A missed native notice must not hide completion when the v1 status is fetched.
      vi.spyOn(rpc, "emit").mockImplementation((name, ...args: unknown[]) => {
        const event = args[0] as { message?: { customType?: string } } | undefined;
        if (muteJobsChanged && name === "event" && event?.message?.customType === "subagent-notify")
          return true;
        return emit(name, ...args);
      });
      rpc.on("stderr", (text: string) => {
        if (!text.startsWith("Warning: No project session found with id")) console.error(text);
      });
      expect(options?.args).toContain(bridgeExtension);
      rpc.on("event", (event: { type?: string; toolName?: string }) => {
        if (captureDir && event.toolName === "subagent") capturePanel({ frame: event });
        if (event.type === "extension_error") console.error(event);
      });
      return rpc;
    });
    const isolate = {
      piBinary: localPiBinary,
      piArgs: ["-e", extension],
      piAgentDir: home.piAgentDir,
      piBridgeExtensionPath: bridgeExtension,
    };
    // The production LocalHost constructs every PiSession; inject only the test home.
    // Preserve the actual receiver when calling the original methods below.
    // oxlint-disable-next-line typescript/unbound-method
    const discover = LocalHost.prototype.discoverPiModels;
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockImplementation(function (
      this: LocalHost,
      config,
    ) {
      return discover.call(this, { ...config, ...isolate });
    });
    // oxlint-disable-next-line typescript/unbound-method
    const create = LocalHost.prototype.createSession;
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(function (
      this: LocalHost,
      id,
      config,
    ) {
      expect(config.backend).toBe("pi");
      return create.call(this, id, { ...config, ...isolate });
    });
    // Observe socket connections and RPC operations; keep the extension real.
    let panelConnections = 0;
    // oxlint-disable-next-line typescript/unbound-method -- The wrapper calls with the actual bridge receiver.
    const listen = PanelBridge.prototype.listen;
    vi.spyOn(PanelBridge.prototype, "listen").mockImplementation(async function (
      this: PanelBridge,
    ) {
      const address = await listen.call(this);
      this["server"].on("connection", () => panelConnections++);
      ports.add(address.port);
      return address;
    });
    // oxlint-disable-next-line typescript/unbound-method -- The wrapper calls with the actual bridge receiver.
    const register = PanelBridge.prototype.registerSession;
    vi.spyOn(PanelBridge.prototype, "registerSession").mockImplementation(function (
      this: PanelBridge,
      options,
    ) {
      return register.call(this, {
        ...options,
        onOp: (op) => {
          if (op.kind === "jobs_changed") {
            capturePanel(op);
            jobsChanged++;
            if (muteJobsChanged && op.completion) {
              const peer = this["routes"].get(options.sessionKey)?.peer;
              disconnect = () => peer?.close();
              return;
            }
          }
          return options.onOp?.(op);
        },
      });
    });
    const request = vi.spyOn(PanelBridge.prototype, "request");
    const requestsSince = (since: number, method: string) =>
      request.mock.calls.flatMap(([, call], index) =>
        index >= since && call.kind === "subagents" && call.method === method ? [index] : [],
      );
    const isExpectedDisconnect = (reason: unknown): boolean => {
      if (!(reason instanceof Error)) return false;
      if (/^Panel connection (closed|unavailable)$/.test(reason.message)) return true;
      return reason.name === "AbortError" && isExpectedDisconnect(reason.cause);
    };
    const statusSince = async (since: number, allowDisconnect = false) => {
      const settled = await Promise.allSettled(
        requestsSince(since, "status").map(
          (index) => request.mock.results[index].value as Promise<unknown>,
        ),
      );
      const replies: unknown[] = [];
      for (const entry of settled) {
        if (entry.status === "fulfilled") replies.push(entry.value);
        else if (!allowDisconnect || !isExpectedDisconnect(entry.reason)) throw entry.reason;
      }
      expect(replies).toContainEqual(
        expect.objectContaining({
          asyncSnapshot: expect.objectContaining({
            kind: "pi-subagents.async-status-snapshot",
            version: 1,
          }) as unknown,
        }),
      );
      for (const result of replies) capturePanel({ kind: "status", result });
    };
    server = new Server(0, data, data);
    const port = await server.listening;
    ports.add(port);
    const frames: Frame[] = [];
    const connect = async () => {
      if (ws) {
        ws.close();
        await once(ws, "close");
      }
      ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.on("message", (raw: Buffer) => frames.push(JSON.parse(raw.toString()) as Frame));
      await once(ws, "open");
    };
    const wire = (payload: object) => ws!.send(JSON.stringify(payload));
    const seen = (
      type: string,
      predicate: (frame: Frame) => boolean = () => true,
      since = 0,
      label = type,
    ) =>
      vi.waitFor(
        () => {
          const frame = frames.slice(since).find((f) => f.type === type && predicate(f));
          if (!frame)
            throw new Error(
              `Missing ${label}; recent ${type} frames: ${JSON.stringify(frames.filter((f) => f.type === type).slice(-5)).slice(-2000)}`,
            );
          return frame;
        },
        { timeout: 20_000, interval: 25 },
      );
    const open = (workspaceId: string) => {
      const since = frames.length;
      wire({ type: "open_workspace", workspaceId });
      return seen("workspace_messages", (f) => f.workspaceId === workspaceId, since);
    };
    const freshPage = async (id: string) => {
      await connect();
      return open(id);
    };
    await connect();
    expect((await seen("init")).models?.map((entry) => entry.id)).toContain(model);
    const createProject = async (name: string, cwd: string, root: string | null) => {
      wire({ type: "create_project", name, root, cwd, model });
      const { project } = await seen("project_updated", (f) => f.project?.name === name);
      expect(project?.root).toBe(root);
      return project!;
    };
    const plainProject = await createProject("Plain Pi E2E", plain, null);
    const gitProject = await createProject("Git Pi E2E", repo, repo);
    const lead = (searchSession = plainProject.leadWorkspaceId!);
    const internal = server as unknown as {
      registry: { root(id: string): Workspace | undefined; roots(): IterableIterator<Workspace> };
      projects: ProjectManager;
    };
    const workspace = (id: string) => internal.registry.root(id)!;
    const session = (id: string) => workspace(id).resolveAgent()!.session as PiSession;
    const prompt = (id: string, content: string) =>
      wire({ type: "send_message", workspaceId: id, content });
    const done = (id: string, content: string) =>
      seen(
        "message_done",
        (f) => f.workspaceId === id && f.content?.includes(content) === true,
        0,
        content,
      );
    prompt(gitProject.leadWorkspaceId!, "pi-e2e-git-ready");
    await done(gitProject.leadWorkspaceId!, "pi-e2e-ready");
    prompt(lead, "pi-e2e-lead-plan");
    await done(lead, "pi-e2e-lead-planned");
    const worker = [...internal.registry.roots()].find(
      (w) => w.projectLink?.projectId === plainProject.id && w.projectLink.role === "worker",
    )!.id;
    await done(worker, "pi-e2e-worker-noted");
    const results = frames
      .filter((f) => f.workspaceId === worker && f.event?.kind === "tool_result")
      .map((f) => f.event!);
    const writes = results.filter((r) => r.toolName?.includes("write_note"));
    expect(writes.map(({ isError }) => isError)).toEqual([false, true]);
    expect(writes[0].content).toMatch(/[a-f0-9]{16}/);
    expect(writes[1].content).toMatch(/version conflict/i);
    const reads = results.filter((r) => r.toolName?.includes("read_note"));
    expect(reads).toHaveLength(2);
    expect(reads[0].content).toContain(note.content);
    expect(reads[1].content).toContain(note.slug);
    await seen(
      "workspace_updated",
      (f) => f.workspace?.id === worker && f.workspace.awaitsUser === true,
    );
    async function checkDialogs() {
      for (const kind of ["click", "timeout"]) {
        const offset = frames.length;
        const piResolution = once(session(lead), "ui_dialog_resolved");
        prompt(lead, `pi-e2e-dialog-${kind}`);
        const dialog = (await seen("ui_dialog_request", (f) => f.dialog?.title === kind, offset))
          .dialog!;
        expect(dialog.options).toEqual(["red", "blue"]);
        await seen(
          "workspace_updated",
          (f) => f.workspace?.id === lead && f.workspace.awaitsUser === true,
          offset,
        );
        if (kind === "click") wire({ type: "ui_dialog_response", ...dialog, value: "blue" });
        await seen("ui_dialog_resolved", (f) => f.requestId === dialog.requestId, offset);
        expect(await piResolution).toEqual([
          expect.objectContaining({ requestId: dialog.requestId, cancelled: kind === "timeout" }),
        ]);
        await done(lead, `pi-e2e-selected:${kind === "click" ? "blue" : "cancelled"}`);
        expect(session(lead).pendingUiDialogs).toEqual([]);
      }
    }
    await checkDialogs();
    for (const outcome of ["cancel", "stop", "submit"]) {
      const offset = frames.length;
      prompt(lead, "pi-e2e-question");
      const { dialog } = await seen(
        "ui_dialog_request",
        (f) => f.dialog?.method === "questions",
        offset,
      );
      const second = await connectClient(port);
      expect(second.init.pendingDialogs).toContainEqual(dialog);
      const answer = {
        type: "ui_dialog_response",
        ...dialog,
        answers: [{ id: "q", selected: ["A"] }],
      };
      if (outcome === "cancel") wire({ ...answer, cancelled: true });
      else if (outcome === "stop") wire({ type: "interrupt", ...dialog });
      else {
        second.send(answer);
        wire(answer);
      }
      expect(await second.next("ui_dialog_resolved")).toMatchObject({
        requestId: dialog!.requestId,
      });
      second.send(answer);
      second.socket.close();
      await seen("ui_dialog_resolved", (f) => f.requestId === dialog!.requestId, offset);
      if (outcome === "cancel") await done(lead, 'pi-e2e-answer:{"status":"cancelled"');
      else if (outcome === "submit") await done(lead, 'pi-e2e-answer:{"status":"answered"');
      else await vi.waitFor(() => expect(session(lead).isRunning).toBe(false));
    }
    const openGate = (...names: string[]) => {
      for (const name of names) fs.writeFileSync(path.join(gates, name), "");
    };
    const waitForFiles = (names: string[], timeout?: number) =>
      vi.waitFor(
        () => {
          for (const name of names) expect(fs.existsSync(path.join(gates, name)), name).toBe(true);
        },
        timeout === undefined ? undefined : { timeout },
      );
    const replyDone = (content: string, since: number) =>
      seen("message_done", (f) => f.workspaceId === lead && f.content === content, since, content);
    async function checkSteerAndAbort() {
      for (const outcome of ["delivered", "preclaim", "unknown"]) {
        const since = frames.length;
        const before = session(lead).usage.turns;
        const initial = `pi-e2e-child:A${outcome}:initial`;
        prompt(lead, initial);
        await waitForFiles([`seen-A${outcome}`], 8000);
        const state = session(lead).getState();
        const [header, ...native] = fs.readFileSync(state.sessionFile!, "utf8").trim().split("\n");
        expect(JSON.parse(header)).toMatchObject({ type: "session", id: state.sessionId });
        expect(
          native.some((line) => {
            const { message } = JSON.parse(line) as {
              message?: { role: string; content: unknown };
            };
            return message?.role === "user" && JSON.stringify(message.content).includes(initial);
          }),
        ).toBe(true);
        const queue = async (content: string) => {
          prompt(lead, content);
          const { message } = await seen(
            "new_message",
            (f) => f.message?.content === content && f.message.status === "queued",
            since,
          );
          expect(message).toMatchObject({ canPromote: true });
          return message!.id;
        };
        const earlier =
          outcome === "unknown" ? undefined : await queue(`pi-e2e-child:C${outcome}:thirdreply`);
        const pending = await queue(`pi-e2e-child:B${outcome}:reply${outcome}`);
        const turnId = session(lead).steerTurnId;
        if (!turnId) throw new Error("Pi turn did not advertise promotion");
        expect((await freshPage(lead)).messages).toContainEqual(
          expect.objectContaining({ id: pending, status: "queued", canPromote: true }),
        );
        const ws = workspace(lead);
        expect(ws.getState().messages?.find((m) => m.id === pending)).not.toHaveProperty(
          "canPromote",
        );
        const promotion = {
          workspaceId: lead,
          messageId: pending,
          expectedTurnId: turnId,
          requestId: outcome,
        };
        wire({ type: "steer_queued", ...promotion });
        expect(
          await seen("steer_queued_result", (f) => f.requestId === outcome, since),
        ).toMatchObject({ ...promotion, ok: true });
        expect(ws.findMessage(pending)?.steering).toBe(true);
        const interrupt = () => wire({ type: "interrupt", workspaceId: lead });
        if (outcome === "preclaim") {
          interrupt();
          await waitForFiles(["seen-Cpreclaim"], 8000);
          const returned = await seen(
            "message_done",
            (f) => f.messageId === pending && f.status === "queued" && f.steering === false,
            since,
          );
          expect(returned).toMatchObject({ canPromote: true });
          expect((await freshPage(lead)).messages?.find((m) => m.id === pending)).toMatchObject({
            status: "queued",
            canPromote: true,
          });
          wire({ type: "steer_queued", ...promotion, requestId: "stale" });
          expect(
            await seen("steer_queued_result", (f) => f.requestId === "stale", since),
          ).toMatchObject({ ok: false });
          expect(fs.existsSync(path.join(gates, "seen-Bpreclaim"))).toBe(false);
          openGate("Cpreclaim");
        } else openGate(`A${outcome}`);
        await waitForFiles([`seen-B${outcome}`], 8000);
        if (outcome === "unknown") {
          interrupt();
          await seen(
            "message_done",
            (f) => f.messageId === pending && f.status === "outcome_unknown",
            since,
          );
          expect((await freshPage(lead)).messages).toContainEqual(
            expect.objectContaining({ id: pending, status: "outcome_unknown" }),
          );
          prompt(lead, "check retained notices");
          await waitForFiles(["notice-received"], 8000);
          await vi.waitFor(() => expect(session(lead).isRunning).toBe(false));
        } else {
          if (outcome === "delivered") expect(ws.findMessage(earlier!)?.status).toBe("queued");
          openGate(`B${outcome}`);
          if (outcome === "delivered") {
            await waitForFiles(["seen-Cdelivered"], 8000);
            openGate("Cdelivered");
          }
          await replyDone(`reply${outcome}`, since);
          await replyDone("thirdreply", since);
          expect(session(lead).usage.turns - before).toBe(outcome === "preclaim" ? 3 : 2);
        }
        expect(fs.readFileSync(path.join(gates, `seen-B${outcome}`), "utf8").trim()).toBe(
          `reply${outcome}`,
        );
      }
    }
    await checkSteerAndAbort();
    const childDone = (since: number, taskId: string) =>
      frames
        .slice(since)
        .some(({ event }) => event?.kind === "subagent_done" && event.subagent?.taskId === taskId);
    const children = (f: Frame, kind: string) => f.workspaceId === lead && f.event?.kind === kind;
    const child = async (kind: string, since: number, taskId?: string) =>
      (
        await seen(
          "stream_event",
          (f) => children(f, kind) && (!taskId || f.event?.subagent?.taskId === taskId),
          since,
        )
      ).event!.subagent!;
    const siblings = async (since: number) => {
      const first = await child("subagent_start", since);
      const second = await seen(
        "stream_event",
        (f) =>
          f.workspaceId === lead &&
          f.event?.kind === "subagent_start" &&
          f.event.subagent?.taskId !== first.taskId,
        since,
      );
      return [first, second.event!.subagent!].sort((a, b) => a.taskId.localeCompare(b.taskId));
    };
    const childToolSummary = async (taskId: string, since: number) => {
      const frame = await seen(
        "stream_event",
        (f) =>
          children(f, "subagent_enrichment") &&
          f.event?.subagent?.taskId === taskId &&
          f.event.subagent.lastTool?.includes("hold_fixture") === true,
        since,
      );
      expect(frame.event!.subagent!.transcriptRevision).toBeGreaterThan(0);
      expect(frame.event!.subagent).not.toHaveProperty("_innerEvent");
      expect(frame.event!.subagent).not.toHaveProperty("events");
    };
    const childTrace = async (taskId: string, since: number) => {
      const owner = frames
        .slice(since)
        .find((f) => f.event?.kind === "subagent_start" && f.event.subagent?.taskId === taskId);
      const requestedAt = frames.length;
      wire({
        type: "load_subagent_trace",
        requestId: requestedAt,
        workspaceId: lead,
        messageId: owner?.messageId,
        taskId,
      });
      const reply = await seen(
        "subagent_trace_page",
        (f) => f.requestId === requestedAt,
        requestedAt,
      );
      expect(reply.unavailable).toBeUndefined();
      expect(reply.events!.length).toBeLessThanOrEqual(TRACE_MAX_EVENTS);
      expect(traceBytes(reply)).toBeLessThanOrEqual(TRACE_MAX_BYTES);
      return reply;
    };
    const childResult = async (taskId: string, since: number) => {
      const { result } = await childTrace(taskId, since);
      // Missing completion notices recover via the native status transcript tail.
      return result?.split("\n").at(-1)?.trim();
    };
    async function checkForegroundChildren() {
      const connections = panelConnections;
      const offset = frames.length;
      prompt(lead, "pi-e2e-launch:foreground");
      const [a, b] = await siblings(offset);
      await childToolSummary(a.taskId, offset);
      const activeTrace = await childTrace(a.taskId, offset);
      expect(activeTrace.prompt).toContain(foregroundA);
      expect(childDone(offset, a.taskId)).toBe(false);
      openGate("foregrounda", "foregroundb");
      await done(lead, "pi-e2e-launch-returned:foreground");
      const bash = fs.readFileSync(path.join(gates, "child-bash"), "utf8").trimEnd().split("\n");
      expect(bash.map((line) => JSON.parse(line) as unknown)).toEqual([
        [60, false, "ok"],
        [1, true, "partial\n\nCommand timed out after 1 seconds"],
      ]);
      expect(panelConnections).toBe(connections);
      for (const [taskId, marker] of [
        [a.taskId, foregroundA],
        [b.taskId, foregroundB],
      ]) {
        expect((await child("subagent_done", offset, taskId)).status).toBe("completed");
        const completedTrace = await childTrace(taskId, offset);
        expect(completedTrace.result?.split("\n").at(-1)?.trim()).toBe(marker);
        if (taskId === a.taskId)
          expect(completedTrace.revision).toBeGreaterThan(activeTrace.revision!);
        searches.set(marker, taskId);
      }
    }
    await checkForegroundChildren();

    async function checkDetachedChildren() {
      const leadSession = session(lead);
      const modes =
        captureKind === "widgets" ? ["busy", "widgetwake"] : ["reconcile", "rpcstop", "journey"];
      for (const mode of modes) {
        const beforeLaunch = request.mock.calls.length;
        const offset = frames.length;
        prompt(lead, `pi-e2e-launch:${mode}`);
        const [a, b] = await siblings(offset);
        expect(a.taskId).not.toBe(b.taskId);
        if (mode !== "journey") {
          await done(lead, `pi-e2e-launch-returned:${mode}`);
          await seen("agent_state", (f) => f.workspaceId === lead && f.state === "waiting", offset);
        }
        expect(leadSession.backgroundTaskList).toHaveLength(2);
        await waitForFiles([`seen-${mode}a`, `seen-${mode}b`], 15000);
        const widgets = await prepareScenarioWidgets(captureKind, leadSession, a.taskId, mode);
        const calls = request.mock.calls.length;
        if (mode === "reconcile") {
          await childToolSummary(a.taskId, offset);
          expect((await childTrace(a.taskId, offset)).prompt).toContain(markerA);
          expect(childDone(offset, a.taskId)).toBe(false);
          await statusSince(beforeLaunch);
          const baseline = jobsChanged;
          muteJobsChanged = true;
          try {
            openGate(`${mode}a`, `${mode}b`);
            await vi.waitFor(() => expect(jobsChanged).toBeGreaterThan(baseline), {
              timeout: 15000,
            });
            await vi.waitFor(
              () => {
                disconnect?.();
                disconnect = undefined;
                expect(childDone(offset, a.taskId) && childDone(offset, b.taskId)).toBe(true);
              },
              { timeout: 15000, interval: 150 },
            );
            await statusSince(calls, true);
          } finally {
            muteJobsChanged = false;
          }
          searches.set(markerA, a.taskId);
          searches.set(markerB, b.taskId);
        } else if (mode === "rpcstop") {
          wire({
            type: "cancel_subagent",
            workspaceId: lead,
            agentId: workspace(lead).resolveAgent()!.info.id,
            taskId: a.taskId,
          });
          await vi.waitFor(() => expect(requestsSince(calls, "stop")).toHaveLength(1));
          const [stop] = requestsSince(calls, "stop");
          expect(request.mock.calls[stop][1]).toMatchObject({
            params: { childId: decodeURIComponent(a.taskId.split("/").at(-1)!) },
          });
          expect((await child("subagent_done", offset, a.taskId)).status).toBe("stopped");
          expect(fs.existsSync(path.join(gates, `${mode}a`)), "Stop did not release the gate").toBe(
            false,
          );
          expect(leadSession.backgroundTaskList).toEqual([
            expect.objectContaining({ id: b.taskId }),
          ]);
          openGate(`${mode}b`);
        } else if (mode === "widgetwake") {
          openGate(`${mode}a`, `${mode}b`);
        } else {
          if (captureKind === "scenario") {
            const [statusCall] = requestsSince(beforeLaunch, "status");
            const [key] = request.mock.calls[statusCall];
            const panel = request.mock.contexts[statusCall] as PanelBridge;
            const status = { kind: "subagents", method: "status" } as const;
            for (const _ of [0, 1])
              capturePanel({ kind: "status", result: await panel.request(key, status) });
          }
          if (mode === "busy") prompt(lead, "pi-e2e-hold-parent");
          await waitForFiles(["parent-started"]);
          const jobsBeforeRelease = jobsChanged;
          const callsBeforeRelease = request.mock.calls.length;
          openGate(`${mode}a`, `${mode}b`);
          expect((await child("subagent_done", offset, a.taskId)).status).toBe("completed");
          expect((await child("subagent_done", offset, b.taskId)).status).toBe("completed");
          expect(jobsChanged).toBeGreaterThan(jobsBeforeRelease);
          await statusSince(callsBeforeRelease);
          expect(leadSession.runState).toBe("working");
          await widgets?.complete();
          openGate("parent-release");
          await done(
            lead,
            mode === "journey" ? "pi-e2e-launch-returned:journey" : "pi-e2e-parent-released",
          );
          if (mode === "journey") {
            prompt(lead, "pi-e2e-continue");
            await done(lead, "pi-e2e-ready");
          }
        }
        await widgets?.settled();
        const finalA = await child("subagent_done", offset, a.taskId);
        const finalB = await child("subagent_done", offset, b.taskId);
        expect(finalA.status).toBe(mode === "rpcstop" ? "stopped" : "completed");
        expect(finalB.status).toBe("completed");
        await seen("agent_state", (f) => f.workspaceId === lead && f.state === "idle", offset);
        expect(leadSession.backgroundTaskList).toEqual([]);
        const expectedB = mode === "reconcile" ? markerB : `e2e${mode}beta`;
        expect(await childResult(b.taskId, offset), `${mode} sibling B transcript`).toBe(expectedB);
        if (mode === "reconcile")
          expect(await childResult(a.taskId, offset), "reconcile sibling A transcript").toBe(
            markerA,
          );

        if (mode === "reconcile") {
          const { messages } = await freshPage(lead);
          const cards = messages!
            .flatMap((m) => m.events ?? [])
            .filter((e) => e.kind === "subagent_start");
          for (const { taskId, status } of [finalA, finalB])
            expect(cards.find((card) => card.subagent?.taskId === taskId)?.subagent?.status).toBe(
              status,
            );
          expect(await childResult(b.taskId, offset)).toBe(expectedB);
        }
      }
    }
    await checkDetachedChildren();

    async function checkReportAndSeal() {
      const tool = (id: string, name: string) =>
        internal.projects.toolsFor(workspace(id)).tools.find((t) => t.name === name)!.handler;
      // A Lead follow-up still enters the busy Pi worker at its boundary, without a manual click.
      const turns = session(worker).usage.turns;
      if (captureKind === "scenario") prompt(worker, "pi-e2e-finish");
      else {
        prompt(worker, "pi-e2e-child:workerfinish:ready");
        await waitForFiles(["seen-workerfinish"], 8000);
        await tool(
          lead,
          "manage_session",
        )({ action: "message", session_id: worker, message: "pi-e2e-finish" });
        openGate("workerfinish");
      }
      await done(worker, "pi-e2e-worker-finished");
      expect(session(worker).usage.turns).toBe(turns + 1);
      await done(lead, "pi-e2e-lead-acknowledged");
      await seen(
        "project_updated",
        (f) =>
          f.project?.id === plainProject.id &&
          f.project.objectives[0]?.tasks[0]?.state === "review",
      );
      const directory = path.join(data, "projects", plainProject.id);
      const inbox = path.join(directory, "inbox.json");
      await vi.waitFor(() => {
        expect(new ReportJournalStore().load(directory)).toMatchObject([
          { boardState: "applied", leadDelivery: { state: "settled" } },
        ]);
      });
      expect(fs.readFileSync(inbox, "utf8")).not.toContain("pi-e2e-worker-report");
      expect(internal.projects.awaitsUser(workspace(lead))).toBe(false);
      expect(internal.projects.awaitsUser(workspace(worker))).toBe(false);
      const staleWrite = tool(lead, "write_note");
      const search = tool(lead, "search_history");
      await vi.waitFor(
        async () => {
          expect(await search({ query: foregroundA, depth: "subagents", session: lead })).toContain(
            foregroundA,
          );
        },
        { timeout: 5000 },
      );
      wire({ type: "seal_project", projectId: plainProject.id, reason: "Pi E2E complete" });
      const sealed = (
        await seen(
          "project_updated",
          (f) => f.project?.id === plainProject.id && f.project.status === "sealed",
        )
      ).project!;
      expect(sealed.objectives[0].tasks[0].state).toBe("review");
      const inboxFrozen = fs.readFileSync(inbox, "utf8");
      await expect(staleWrite(note)).rejects.toThrow(/sealed/i);
      expect(fs.readFileSync(inbox, "utf8")).toBe(inboxFrozen);
      expect(await tool(lead, "read_note")({ slug: note.slug })).toContain(note.content);
      expect((await open(lead)).messages?.length).toBeGreaterThan(0);
    }
    await checkReportAndSeal();

    const gitLead = gitProject.leadWorkspaceId!;
    const offset = frames.length;
    prompt(gitLead, "pi-e2e-launch:shutdown");
    await done(gitLead, "pi-e2e-launch-returned:shutdown");
    await seen("agent_state", (f) => f.workspaceId === gitLead && f.state === "waiting", offset);
    expect(session(gitLead).backgroundTaskList).toHaveLength(2);
  } catch (error) {
    failures.push(error);
  } finally {
    const started = Date.now();
    await collectFailure(() => tracker.capture());
    ws?.terminate();
    await collectFailure(() => server?.close());
    await collectFailure(async () => {
      expect(await tracker.release(started + 10_000)).toEqual([]);
      expect(tracker.observed().length).toBeGreaterThan(0);
      expect(ports.size).toBe(2);
      for (const port of ports)
        expect(await verifyPortClosed(port), `Port ${port} closed`).toBe(true);
      expect(listeningPorts().sort()).toEqual(basePorts.sort());
    });
    await collectFailure(async () => {
      const data = path.join(root, "data");
      const offline = new HistoryService(historyIndexFile(data), historyFile(data));
      try {
        for (const [marker, taskId] of searches)
          await collectFailure(async () => {
            const hits = (
              await offline.search({
                terms: [marker],
                kinds: ["said"],
                sessions: [searchSession],
                depth: "subagents",
                limit: 30,
              })
            ).hits;
            expect(hits.length, `offline child marker ${marker}`).toBeGreaterThan(0);
            expect(
              hits.every((hit) => hit.subagentTaskId === taskId),
              `offline sibling attribution for ${marker}`,
            ).toBe(true);
          });
      } finally {
        await offline.close();
      }
    });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of dirs)
      await collectFailure(() => {
        fs.rmSync(dir, { recursive: true, force: true });
        expect(fs.existsSync(dir)).toBe(false);
      });
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Pi E2E scenario or cleanup failed");
  }
}
