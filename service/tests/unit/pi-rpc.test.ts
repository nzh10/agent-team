import { inspectPiAcpProfile } from "../../src/session/acp/auth";
import {
  prepareControlledPiAgentHome,
  type PrepareControlledPiAgentHomeOptions,
} from "../../../scripts/dev/fixtures/pi-test-home";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as processPollDelay } from "node:timers/promises";
import * as fs from "node:fs";
import { piFrame, piFrames } from "../snap/pi-wire";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PI_SUBAGENTS_CONFIG,
  DEFAULT_SUBAGENT_TOOL_DESCRIPTION,
  discoverLocalPiPackages,
  resolveBundledAcpEntry,
  type PiPackageEntry,
} from "../../src/session/pi-agent-home";
import { LfJsonLineDecoder, MAX_FRAME_BYTES, PiRpcClient } from "../../src/session/pi-rpc";
import { PiSession } from "../../src/session/pi";
import {
  createPiWireTransport,
  openPiSession,
  piPanelConnection,
  piReadyReport,
} from "./helpers/pi-wire-harness";
import { testDirectory } from "./helpers/temp-directory";
import { deferred } from "./helpers/async";

vi.mock("node:timers/promises", { spy: true });

function recordingClient() {
  const writes: Buffer[] = [];
  const { stdin, stdout, emit } = createPiWireTransport({
    write(chunk, _encoding, callback) {
      writes.push(Buffer.from(chunk as Uint8Array));
      callback();
    },
  });
  const client = new PiRpcClient({ stdin, stdout }, { requestTimeoutMs: 2_000 });
  return { client, stdout, emit, writes };
}

function capturedResponse(command: "get_session_stats" | "prompt" | "steer", id: string) {
  return { ...piFrame("response", { command }), id };
}

const pngImages = () => [{ type: "image" as const, data: "AAAA", mimeType: "image/png" }];

async function flushWrites(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("LfJsonLineDecoder", () => {
  it("splits only LF/CRLF and preserves Unicode even across byte boundaries", () => {
    const decoder = new LfJsonLineDecoder();
    const text = "前\u2028中\u2029後🙂";
    const input = Buffer.from(`${JSON.stringify({ text })}\r\n\n{"a":1}\n`);
    expect([...input].flatMap((byte) => decoder.push(Buffer.from([byte])))).toEqual([
      { text },
      { a: 1 },
    ]);
  });

  it.each([2, MAX_FRAME_BYTES])(
    "rejects oversized frames and stops decoding at byte cap %s",
    (limit) => {
      const decoder = new LfJsonLineDecoder(limit);
      const data = limit === 2 ? Buffer.from("🙂\n") : Buffer.alloc(limit + 1, 32);
      const oversized = { code: "frame_too_large" };
      expect(() => decoder.push(data)).toThrow(expect.objectContaining(oversized));
      expect(() => decoder.push("\n")).toThrow(expect.objectContaining(oversized));
    },
  );

  it("reports a non-whitespace incomplete tail frame at EOF", () => {
    const decoder = new LfJsonLineDecoder();
    decoder.push('{"id":1}');
    expect(() => decoder.end()).toThrow(expect.objectContaining({ code: "incomplete_tail_frame" }));
  });
});

describe("PiRpcClient", () => {
  it.each(["silent", "compacting", "ended", "abort"] as const)(
    "bounds an unacknowledged prompt (%s)",
    async (state) => {
      vi.useFakeTimers();
      const { client, emit } = recordingClient();
      try {
        const receipt = expect(client.input("prompt", "test")).rejects.toThrow(
          "Pi RPC prompt timed out",
        );
        await vi.advanceTimersByTimeAsync(1);
        if (state !== "silent") emit(piFrame("compaction_start"));
        if (state === "ended" || state === "abort") {
          await vi.advanceTimersByTimeAsync(31_000);
          if (state === "ended") emit(piFrame("compaction_end"));
          else {
            const stopped = client.call("abort");
            await vi.advanceTimersByTimeAsync(1);
            emit({ ...piFrame("response", { command: "abort" }), id: "req-2" });
            await stopped;
          }
        }
        await vi.advanceTimersByTimeAsync(state === "compacting" ? 900_000 : 2000);
        await receipt;
      } finally {
        vi.useRealTimers();
        await client.shutdown();
      }
    },
  );

  it.each(["", "-v2"])(
    "decodes widget inspection, busy completion and a separate wake (%s)",
    async (version) => {
      const frames = piFrames("messages/subagents-widgets" + version);
      const start = frames.findIndex((f) => f.widgetKey === "subagent-inspect");
      expect(start).toBeGreaterThan(0);
      const [reply, clear, ack, ...tail] = frames.slice(start);
      const { client, stdout, emit, writes } = recordingClient();
      const trace: typeof frames = [];
      client.on("event", (f: typeof reply) => trace.push(f));
      try {
        const inspection = client.input(
          "prompt",
          "/subagents-inspect-rpc fixture-request fixture-run step:0 --lines 2",
        );
        await flushWrites();
        emit(reply, clear, { ...ack, id: (JSON.parse(writes[0].toString()) as { id: string }).id });
        await expect(inspection).resolves.toEqual({ disposition: "handled" });
        const payload = (frame: typeof reply, prefix: string) => {
          const [line] = frame.widgetLines as string[];
          expect(line.startsWith(prefix)).toBe(true);
          return JSON.parse(line.slice(prefix.length)) as unknown;
        };
        expect(payload(trace[0], "PI_SUBAGENT_INSPECT_JSON:")).toMatchObject({
          kind: "pi-subagents.inspect-reply",
          version: 1,
          requestId: "fixture-request",
          asyncId: "fixture-run",
          childId: "step:0",
          status: "running",
          label: "child-1",
          messages: [{ role: "user", kind: "text" }],
        });
        expect(trace[1]).toMatchObject({ method: "setWidget", widgetKey: "subagent-inspect" });
        expect(trace[1]).not.toHaveProperty("widgetLines");
        emit(...tail.filter((f) => f.type !== "response"));
        const lifecycle = trace.slice(2).map((f) => f.message?.customType ?? f.widgetKey ?? f.type);
        expect(lifecycle).toEqual([
          "agent_start",
          "subagent-async",
          "agent_end",
          "agent_settled",
          "agent_start",
          "subagent-notify",
          "agent_end",
          "agent_settled",
        ]);
        expect(payload(trace[3], "PI_SUBAGENT_ASYNC_JSON:")).toMatchObject({
          runs: [
            {
              id: "fixture-run",
              state: "complete",
              children: [
                { id: "child-1", state: "complete" },
                { id: "child-2", state: "complete" },
              ],
            },
          ],
        });
        expect(trace[7].message?.details).toMatchObject({
          runs: [{ runId: version ? "fixture-wake-run" : "fixture-run" }],
        });
      } finally {
        stdout.end();
      }
    },
  );

  it("matches out-of-order responses and drains concurrent stdout messages synchronously", async () => {
    const { client, stdout, emit, writes } = recordingClient();
    const first = client.input("prompt", "one");
    const second = client.call("get_session_stats");
    await flushWrites();
    const ids = writes.map((bytes) => (JSON.parse(bytes.toString()) as { id: string }).id);
    expect(ids).toEqual(["req-1", "req-2"]);

    let firstSettled = false;
    void first.finally(() => {
      firstSettled = true;
    });
    const stats = capturedResponse("get_session_stats", "req-2");
    emit(stats);
    await expect(second).resolves.toEqual(stats.data);
    expect(firstSettled).toBe(false);

    const prompt = capturedResponse("prompt", "req-1");
    const settled = piFrame("agent_settled");
    const events: unknown[] = [];
    client.on("event", (e) => events.push(e));
    emit(prompt, settled);
    expect(events).toEqual([settled]);
    await expect(first).resolves.toEqual(prompt.data);
    stdout.end();
  });

  it("writes a steer and its images only after the durable hook, returning admission not delivery", async () => {
    const { client, stdout, emit, writes } = recordingClient();
    const before = () => expect(writes).toHaveLength(0);
    const result = client.input("steer", "follow", { images: pngImages(), onBeforeWrite: before });
    await flushWrites();
    expect(JSON.parse(writes[0].toString())).toEqual({
      type: "steer",
      id: "req-1",
      message: "follow",
      images: pngImages(),
    });
    emit(capturedResponse("steer", "req-1"));
    await expect(result).resolves.toEqual({ disposition: "queued" });
    stdout.end();
  });

  it.each([undefined, new Error("stdin failed")])(
    "wakes a backpressured call and queued response on stdin closure (%s)",
    async (error) => {
      const { stdin, stdout } = createPiWireTransport({ highWaterMark: 1, write: () => {} });
      const client = new PiRpcClient({ stdin, stdout });
      const pending = client.call("get_state");
      await flushWrites();
      const queued = client.sendExtensionUIResponse({
        type: "extension_ui_response",
        id: "dialog",
        cancelled: true,
      });
      stdin.destroy(error);
      await expect(pending).rejects.toThrow(error?.message ?? "stdin closed");
      await expect(queued).rejects.toThrow(error?.message ?? "stdin closed");
      stdout.end();
    },
  );
});

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

describe("Pi RPC process-tree shutdown", () => {
  const expectExited = (pid: number) => {
    if (process.platform === "win32") {
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      return;
    }
    // POSIX can still list an exited orphan as a zombie.
    const rows = execFileSync("ps", ["-axo", "pid=,stat="], { encoding: "utf8", timeout: 1000 });
    expect(rows).not.toMatch(new RegExp(`^ *${pid} +[^Z\\s]`, "m"));
  };

  const readTreePids = (cwd: string) =>
    [0, 1, 2, 3].map((role) => Number(fs.readFileSync(path.join(cwd, `role-${role}.pid`), "utf8")));

  it("disposes PiSession with an attached ACP child tree and leaves zero residual PIDs", async () => {
    const cwd = testDirectory("pi-acp-dispose-"),
      file = path.join(cwd, "fake-pi-acp.cjs");
    // Role 0 answers Pi startup RPC while keeping three levels of attached descendants alive.
    // Ignoring stdin EOF and SIGTERM makes dispose exercise tree shutdown, not ACP discovery.
    fs.writeFileSync(
      file,
      `const fs=require('node:fs'),child=require('node:child_process'),rl=require('node:readline'),role=Number(process.argv[2]);
      fs.writeFileSync('role-'+role+'.pid.tmp',String(process.pid));fs.renameSync('role-'+role+'.pid.tmp','role-'+role+'.pid');
      process.on('SIGTERM',()=>{});
      if(role<3){const next=child.spawn(process.execPath,[__filename,String(role+1)],{stdio:'ignore'});next.unref();}
      if(role===0){
        const replies=JSON.parse(fs.readFileSync('startup.json','utf8'));
        rl.createInterface({input:process.stdin}).on('line',line=>{
          if(!line.trim())return;
          const m=JSON.parse(line);
          if(replies[m.type])process.stdout.write(JSON.stringify({...replies[m.type],id:m.id})+'\\n');
        });
      }
      setInterval(()=>{if(!fs.existsSync(__dirname))process.exit(1);},100);
      setTimeout(()=>process.exit(1),20000);`,
    );
    let peer: ReturnType<typeof piPanelConnection> | undefined;
    const session = new PiSession(
      { backend: "pi", cwd, dataDir: cwd, piAgentDir: cwd, piBridgeExtensionPath: "fixture" },
      {
        readyTimeoutMs: 5_000,
        rpcFactory: (opts) => {
          const { sessionId, startup } = openPiSession(
            opts,
            cwd,
            { provider: "antigravity-acp", id: "offline" },
            [{ provider: "antigravity-acp", id: "offline", contextWindow: 100_000 }],
            [{ name: "antigravity-acp", source: "extension" }],
            ["low", "high"],
          );
          fs.writeFileSync(
            path.join(cwd, "startup.json"),
            JSON.stringify(Object.fromEntries(startup)),
          );
          peer = piPanelConnection(opts);
          peer.read((frame) => {
            if (frame.kind === "toolset")
              peer?.send({ kind: "ready", report: piReadyReport(sessionId) });
          });
          const proc = spawn(process.execPath, [file, "0"], {
            cwd,
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "ignore"],
          });
          return new PiRpcClient({ child: proc, stdin: proc.stdin, stdout: proc.stdout });
        },
      },
    );
    let pids: number[] = [];
    try {
      await session.ensureStarted();
      pids = await vi.waitFor(() => readTreePids(cwd), { timeout: 5000 });
      await session.dispose();
      for (const pid of pids) await vi.waitFor(() => expectExited(pid), { timeout: 3000 });
    } finally {
      peer?.close();
      await session.dispose().catch(() => {});
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  }, 20000);
  it("shuts down the spawned process tree, releasing the port held by its child", async () => {
    const dir = testDirectory("pi-rpc-tree-");
    const worker = path.join(dir, "worker.cjs"),
      parent = path.join(dir, "parent.cjs");
    fs.writeFileSync(
      worker,
      `const server=require("node:net").createServer();server.listen(0,"127.0.0.1",()=>process.send(server.address().port));`,
    );
    fs.writeFileSync(
      parent,
      `const child=require("node:child_process").fork(${JSON.stringify(worker)},[],{stdio:["ignore","ignore","ignore","ipc"]});child.on("message",port=>console.log(JSON.stringify({type:"ready",port})));process.on('SIGTERM',()=>{});process.stdin.resume();setInterval(()=>{},1000);`,
    );
    const proc = spawn(process.execPath, [parent], {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new PiRpcClient({ child: proc, stdin: proc.stdin, stdout: proc.stdout });
    try {
      const [ready] = (await once(client, "event", { signal: AbortSignal.timeout(5000) })) as [
        { port: number },
      ];
      expect(ready.port).toBeGreaterThan(0);
      await client.shutdown(1800);
      expect(proc.exitCode ?? proc.signalCode).not.toBeNull();
      await vi.waitFor(
        async () => {
          const probe = createServer();
          try {
            await new Promise<void>((resolve, reject) =>
              probe.once("error", reject).listen(ready.port, "127.0.0.1", resolve),
            );
          } finally {
            probe.close();
          }
        },
        { timeout: 3000 },
      );
    } finally {
      await client.shutdown(1000);
    }
  });

  const spawnSupervisorTree = (
    cwd: string,
    opts: { withRunner?: boolean; detachLeaf?: boolean } = {},
  ) => {
    const providerDir = path.join(cwd, "custom provider pkg");
    const sup = path.join(providerDir, "src", "acp", "supervisor.mjs");
    const wrapper = path.join(cwd, "custom bin", "my-wrapper.mjs");
    const worker = path.join(cwd, "tree-role.cjs");
    fs.mkdirSync(path.dirname(sup), { recursive: true });
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    // EOF lets the wrapper exit, then the supervisor and Pi. The leaf stays alive until released.
    // On Windows, detach the leaf so it survives the wrapper's job closing.
    fs.writeFileSync(
      worker,
      `const fs=require('node:fs'),cp=require('node:child_process'),role=process.argv[2];
      const mark=(n)=>{fs.writeFileSync(n+'.pid.tmp',String(process.pid));fs.renameSync(n+'.pid.tmp',n+'.pid');};
      const wait=(f,done)=>{setInterval(()=>{if(!fs.existsSync(__dirname))process.exit(1);if(!fs.existsSync(f))return;if(done)fs.writeFileSync(done,'');process.exit(0);},20);setTimeout(()=>process.exit(1),20000);};
      const go=(args,detached)=>cp.spawn(process.execPath,args,{cwd:__dirname,detached,stdio:'ignore'});
      const exitWith=(child)=>child.once('exit',code=>process.exit(code??1));
      mark(role);
      if(role==='pi'){
        exitWith(go([${JSON.stringify(sup)},'--command',${JSON.stringify(wrapper)}],true));
        if(${String(!!opts.withRunner)})go([__filename,'runner'],true).unref();
        process.stdin.resume().once('end',()=>fs.writeFileSync('eof',''));
        setTimeout(()=>process.exit(1),20000);
      }else if(role==='sup'){exitWith(go([${JSON.stringify(wrapper)}],true));}
      else if(role==='wrapper'){go([__filename,'leaf'],${String(!!opts.detachLeaf)}||process.platform==='win32').unref();wait('eof');}
      else if(role==='leaf'){wait('release','finished');}
      else if(role==='runner'){go([${JSON.stringify(sup)},'--command',${JSON.stringify(wrapper)},'--nested'],true).unref();wait('release-runner');}
      else if(role==='nested-sup'){wait('release-runner');}`,
    );
    fs.writeFileSync(
      sup,
      `import { createRequire } from 'node:module';
      process.argv.splice(2, process.argv.length, process.argv.includes('--nested') ? 'nested-sup' : 'sup');
      createRequire(import.meta.url)(${JSON.stringify(worker)});`,
    );
    fs.writeFileSync(
      wrapper,
      `import { createRequire } from 'node:module';
      process.argv.splice(2, process.argv.length, 'wrapper');
      createRequire(import.meta.url)(${JSON.stringify(worker)});`,
    );
    const proc = spawn(process.execPath, [worker, "pi"], { cwd, detached: true, stdio: "pipe" });
    const rpc = new PiRpcClient({ child: proc, stdin: proc.stdin, stdout: proc.stdout });
    const pidOf = (name: string) => Number(fs.readFileSync(path.join(cwd, `${name}.pid`), "utf8"));
    return { proc, rpc, pidOf, target: { providerDir, binary: wrapper } };
  };

  it("isolates a detached ACP supervisor tree with custom paths while leaving an unrelated detached runner intact", async () => {
    const cwd = testDirectory("pi-acp-supervisor-exit-");
    const { proc, rpc, pidOf, target } = spawnSupervisorTree(cwd, { withRunner: true });
    let acpPids: number[] = [],
      runnerPids: number[] = [],
      isolated: Promise<void> | undefined;
    try {
      acpPids = await vi.waitFor(() => ["pi", "sup", "wrapper", "leaf"].map(pidOf), {
        timeout: 5000,
      });
      runnerPids = await vi.waitFor(() => ["runner", "nested-sup"].map(pidOf), { timeout: 5000 });
      const polled = deferred();
      const { setTimeout: realDelay } =
        await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
      vi.mocked(processPollDelay).mockImplementationOnce((...a) => {
        polled.resolve();
        return realDelay(...a);
      });
      const exited = once(proc, "exit");
      isolated = rpc
        .isolateAcp(target)
        .then(() => expect(fs.existsSync(path.join(cwd, "finished"))).toBe(true));
      void isolated.catch(() => {});
      expect(await exited).toEqual([0, null]);
      // Once Pi exits, the supervisor and wrapper have exited too. The poll still sees the leaf.
      await Promise.race([polled.promise, isolated]);
      expect(process.kill(acpPids[3], 0)).toBe(true);
      expect(await Promise.race([isolated, Promise.resolve("pending")])).toBe("pending");
      fs.writeFileSync(path.join(cwd, "release"), "");
      await isolated;
      for (const pid of acpPids) expectExited(pid);
      for (const pid of runnerPids) expect(process.kill(pid, 0)).toBe(true);
    } finally {
      vi.mocked(processPollDelay).mockReset();
      fs.writeFileSync(path.join(cwd, "release"), "");
      fs.writeFileSync(path.join(cwd, "release-runner"), "");
      await isolated?.catch(() => {});
      await rpc.shutdown();
      for (const pid of [...acpPids, ...runnerPids])
        await vi.waitFor(() => expectExited(pid), { timeout: 3000 });
    }
  }, 20000);

  it("fails closed when a detached descendant in the ACP supervisor tree refuses to exit", async () => {
    const cwd = testDirectory("pi-acp-supervisor-stuck-");
    const { rpc, pidOf, target } = spawnSupervisorTree(cwd, { detachLeaf: true });
    let acpPids: number[] = [];
    try {
      acpPids = await vi.waitFor(() => ["pi", "sup", "wrapper", "leaf"].map(pidOf), {
        timeout: 5000,
      });
      await expect(rpc.isolateAcp({ ...target, timeoutMs: 500 })).rejects.toThrow(
        "ACP process tree still running",
      );
      expect(process.kill(acpPids[3], 0)).toBe(true);
    } finally {
      fs.writeFileSync(path.join(cwd, "release"), "");
      await rpc.shutdown();
      for (const pid of acpPids) await vi.waitFor(() => expectExited(pid), { timeout: 3000 });
    }
  }, 20000);
});

describe("prepareControlledPiAgentHome", () => {
  const providerSource = "npm:pi-antigravity-acp-provider";
  const subagentsSource = "npm:pi-subagents";
  const providerEntry = "extensions/index.ts";
  const acpProfile = "antigravity-acp-provider/config.json";

  function writeExtension(root: string, relative: string): string {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "export {};\n");
    return fs.realpathSync.native(file);
  }

  function writePackages(sourceAgentDir: string, ...packages: PiPackageEntry[]): void {
    fs.writeFileSync(path.join(sourceAgentDir, "settings.json"), JSON.stringify({ packages }));
  }

  function source() {
    const root = testDirectory("pi-agent-source-");
    const sourceAgentDir = path.join(root, "agent");
    const provider = path.join(sourceAgentDir, "npm/node_modules", providerSource.slice(4));
    writeExtension(provider, providerEntry);
    const subagents = path.join(sourceAgentDir, "npm/node_modules", subagentsSource.slice(4));
    writeExtension(subagents, "extensions/index.ts");
    writePackages(sourceAgentDir, subagentsSource, providerSource);
    const entry = resolveBundledAcpEntry()!;
    const runtime = (options?: Partial<PrepareControlledPiAgentHomeOptions>) =>
      prepareControlledPiAgentHome({ mode: "runtime", sourceAgentDir, dataDir: root, ...options });
    return { root, sourceAgentDir, provider, subagents, entry, runtime };
  }

  it("strips ambient and renamed host ACP providers, loads the bundled entry, and honors package and entry exclusions", () => {
    const { root, provider, subagents, entry, sourceAgentDir, runtime } = source();
    const hostSettingsBefore = fs.readFileSync(path.join(sourceAgentDir, "settings.json"), "utf8");
    const first = runtime();
    expect(first.resolvedPackages.piAntigravityEntryPath).toBe(entry);
    expect(JSON.parse(fs.readFileSync(first.settingsPath, "utf8"))).toMatchObject({
      packages: [fs.realpathSync.native(subagents)],
    });
    expect(fs.readFileSync(path.join(sourceAgentDir, "settings.json"), "utf8")).toBe(
      hostSettingsBefore,
    );

    const alias = path.join(root, "provider-alias");
    fs.renameSync(provider, alias);
    fs.writeFileSync(
      path.join(alias, "package.json"),
      JSON.stringify({
        name: "pi-antigravity-acp-provider",
        pi: { extensions: ["extensions/*.ts"] },
      }),
    );
    writePackages(sourceAgentDir, subagentsSource, alias, { source: alias });
    const aliased = runtime();
    expect(aliased.resolvedPackages.piAntigravityEntryPath).toBe(entry);
    expect(JSON.parse(fs.readFileSync(aliased.settingsPath, "utf8"))).toMatchObject({
      packages: [fs.realpathSync.native(subagents)],
    });
    expect(
      runtime({ excludePackages: ["pi-antigravity-acp-provider"] }).resolvedPackages
        .piAntigravityEntryPath,
    ).toBeUndefined();
    expect(
      runtime({ excludePackages: ["npm:pi-antigravity-acp-provider"] }).resolvedPackages
        .piAntigravityEntryPath,
    ).toBeUndefined();

    const subagentsReal = fs.realpathSync.native(subagents);
    const subagentsEntry = fs.realpathSync.native(path.join(subagents, "extensions/index.ts"));
    for (const [extensions, accepted] of [
      [["extensions/*.ts"], true],
      [["extensions/*.ts", "!index.ts"], false],
      [["!index.ts", "+./extensions/index.ts"], true],
      [["extensions"], false],
      [["extensions/**"], true],
      [["+./extensions/index.ts", `-${subagentsEntry}`], false],
      [[], false],
    ] as const) {
      writePackages(sourceAgentDir, subagentsReal, {
        source: subagentsReal,
        extensions: [...extensions],
      });
      expect(discoverLocalPiPackages(sourceAgentDir).piSubagentsRoot).toBe(
        accepted ? subagentsReal : undefined,
      );
    }
    writePackages(sourceAgentDir, {
      source: subagentsReal,
      autoload: false,
      extensions: ["+extensions/index.ts", "!index.ts"],
    });
    expect(discoverLocalPiPackages(sourceAgentDir).piSubagentsRoot).toBeUndefined();
    writePackages(sourceAgentDir, { source: subagentsSource, extensions: [] });
    expect(runtime().resolvedPackages.piSubagentsRoot).toBeUndefined();
  });

  it("uses extension-folder ignore rules and fails closed for a nonmatching repeated-star glob", () => {
    const { sourceAgentDir } = source();
    const root = path.join(sourceAgentDir, "npm/node_modules", subagentsSource.slice(4));
    const extensions = path.join(root, "extensions");
    fs.unlinkSync(path.join(extensions, "index.ts"));
    writeExtension(root, "extensions/worker/child.ts");
    fs.writeFileSync(
      path.join(extensions, "worker/package.json"),
      JSON.stringify({
        pi: { extensions: ["./child.ts"] },
      }),
    );
    fs.writeFileSync(path.join(extensions, ".gitignore"), "worker/\n");
    writePackages(sourceAgentDir, subagentsSource);
    expect(discoverLocalPiPackages(sourceAgentDir).piSubagentsRoot).toBeUndefined();
    fs.writeFileSync(path.join(extensions, ".ignore"), "!worker/\n");
    expect(discoverLocalPiPackages(sourceAgentDir).piSubagentsRoot).toBe(
      fs.realpathSync.native(root),
    );
    writeExtension(root, `extensions/${"a".repeat(32)}.ts`);
    writePackages(sourceAgentDir, {
      source: subagentsSource,
      extensions: [`extensions/${"*a".repeat(16)}Z.ts`],
    });
    expect(discoverLocalPiPackages(sourceAgentDir).piSubagentsRoot).toBeUndefined();
  });

  it("seeds zero-config pi-subagents defaults, shallow-merges host overrides without mutating host symlinks, and seeds fallback tool descriptions", () => {
    const { sourceAgentDir, runtime } = source();
    const initial = runtime();
    const managedSubagentCfg = path.join(initial.piAgentDir, "extensions/subagent/config.json");
    const managedToolDesc = path.join(initial.piAgentDir, "subagent-tool-description.md");

    expect(fs.lstatSync(managedSubagentCfg).isFile()).toBe(true);
    expect(JSON.parse(fs.readFileSync(managedSubagentCfg, "utf8"))).toEqual(
      DEFAULT_PI_SUBAGENTS_CONFIG,
    );
    expect(fs.lstatSync(managedToolDesc).isFile()).toBe(true);
    expect(fs.readFileSync(managedToolDesc, "utf8")).toBe(DEFAULT_SUBAGENT_TOOL_DESCRIPTION);

    const hostSubagentCfg = path.join(sourceAgentDir, "extensions/subagent/config.json");
    fs.mkdirSync(path.dirname(hostSubagentCfg), { recursive: true });
    const hostConfigText = JSON.stringify({ asyncByDefault: false, waitTool: true });
    fs.writeFileSync(hostSubagentCfg, hostConfigText);
    if (process.platform !== "win32") {
      fs.unlinkSync(managedSubagentCfg);
      fs.symlinkSync(hostSubagentCfg, managedSubagentCfg);
    }

    const hostToolDesc = path.join(sourceAgentDir, "subagent-tool-description.md");
    fs.writeFileSync(hostToolDesc, "Custom host subagent policy\n");

    runtime();
    expect(fs.lstatSync(managedSubagentCfg).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(managedSubagentCfg).isFile()).toBe(true);
    expect(JSON.parse(fs.readFileSync(managedSubagentCfg, "utf8"))).toEqual({
      ...DEFAULT_PI_SUBAGENTS_CONFIG,
      asyncByDefault: false,
      waitTool: true,
    });
    expect(fs.readFileSync(hostSubagentCfg, "utf8")).toBe(hostConfigText);

    if (process.platform !== "win32") {
      expect(fs.lstatSync(managedToolDesc).isSymbolicLink()).toBe(true);
    }
    expect(fs.readFileSync(managedToolDesc, "utf8")).toBe("Custom host subagent policy\n");
  });

  it("merges valid native tool IDs once, repairs malformed lists, and avoids redundant rewrites", () => {
    const { runtime } = source();
    const { piAgentDir } = runtime();
    const file = path.join(piAgentDir, acpProfile);
    const profile = (disabledTools: unknown) => ({
      permissions: "yolo",
      runtimeUpdates: "manual",
      disabledTools,
      extra: 42,
    });
    for (const [before, after] of [
      [
        ["other", "other"],
        ["other", "run_command"],
      ],
      [
        ["run_command", "other", "run_command"],
        ["run_command", "other"],
      ],
      [["other", 42], ["run_command"]],
      ["invalid", ["run_command"]],
    ] as const) {
      const old = JSON.stringify(profile(before));
      fs.writeFileSync(file, old);
      expect(inspectPiAcpProfile(piAgentDir).status).toBe("valid");
      expect(fs.readFileSync(file, "utf8")).toBe(old);
      runtime();
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(profile(after));
      const unchanged = JSON.stringify(profile(after));
      fs.writeFileSync(file, unchanged); // Detect even an equivalent atomic rewrite.
      runtime();
      expect(fs.readFileSync(file, "utf8")).toBe(unchanged);
    }
  });

  it("quarantines invalid ACP configuration without mutating it or disabling pi-subagents", () => {
    const { runtime, entry, sourceAgentDir } = source();
    const standalone = path.join(sourceAgentDir, acpProfile);
    fs.mkdirSync(path.dirname(standalone));
    fs.writeFileSync(standalone, '{"runtimeUpdates":"automatic"}');
    const initial = runtime({ piAcp: { permissions: "auto_edit", runtime_updates: "notify" } });
    const profile = path.join(initial.piAgentDir, acpProfile);
    expect(JSON.parse(fs.readFileSync(profile, "utf8"))).toMatchObject({
      permissions: "auto_edit",
      runtimeUpdates: "notify",
    });
    expect(fs.readFileSync(standalone, "utf8")).toBe('{"runtimeUpdates":"automatic"}');
    for (const invalid of ["{", "[]", '{"permissions":"unexpected"}']) {
      fs.writeFileSync(profile, invalid);
      const broken = runtime();
      expect(broken.providerError).toContain(profile);
      expect(broken.resolvedPackages.piAntigravityEntryPath).toBeUndefined();
      expect(broken.resolvedPackages.piSubagentsRoot).toBe(
        initial.resolvedPackages.piSubagentsRoot,
      );
      expect(fs.readFileSync(profile, "utf8")).toBe(invalid);
    }
    fs.writeFileSync(profile, '{"permissions":"default"}');
    expect(runtime().resolvedPackages.piAntigravityEntryPath).toBe(entry);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "inspects a read-only ACP profile without mutating it and hardens the runtime directory",
    () => {
      const { runtime } = source();
      const { piAgentDir } = runtime();
      const profile = inspectPiAcpProfile(piAgentDir);
      const directory = path.dirname(profile.path);
      fs.chmodSync(directory, 0o500);
      try {
        const policy = { permissions: "default" } as const;
        expect(inspectPiAcpProfile(piAgentDir).status).toBe("valid");
        expect(inspectPiAcpProfile(piAgentDir, policy).status).toBe("invalid");
        expect(fs.statSync(directory).mode & 0o777).toBe(0o500);
        expect(runtime({ piAcp: policy }).providerError).toBeUndefined();
        expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
      } finally {
        fs.chmodSync(directory, 0o700);
      }
    },
  );

  it.for([
    { kind: "hard link", link: fs.linkSync },
    { kind: "symlink", link: fs.symlinkSync },
  ])("rejects a managed ACP profile $kind", ({ kind, link }, { skip }) => {
    // Creating a file symlink on Windows requires a privilege unavailable on some hosts.
    if (kind === "symlink" && process.platform === "win32") skip();
    const { root, runtime } = source();
    const { piAgentDir } = runtime();
    const profile = path.join(piAgentDir, acpProfile);
    const outside = path.join(root, "outside.json");
    fs.writeFileSync(outside, "{}");
    fs.unlinkSync(profile);
    link(outside, profile);
    expect(inspectPiAcpProfile(piAgentDir)).toMatchObject({
      status: "invalid",
      reason: "not a regular file",
    });
    if (kind === "hard link" && process.platform !== "win32")
      expect(runtime).toThrow("hard-linked private entry");
    else expect(runtime().resolvedPackages.piAntigravityEntryPath).toBeUndefined();
    expect(fs.readFileSync(outside, "utf8")).toBe("{}");
    const stat = fs.lstatSync(profile);
    if (kind === "symlink") expect(stat.isSymbolicLink()).toBe(true);
    else expect(stat.nlink).toBe(2);
  });

  it("maps first host login and refresh while refusing to replace a separate managed ACP store", () => {
    const { runtime, sourceAgentDir } = source();
    const relative = "antigravity-acp-provider/gemini/antigravity-acp/acp_token.json";
    const host = path.join(sourceAgentDir, relative);
    fs.mkdirSync(path.dirname(host), { recursive: true });
    fs.writeFileSync(host, '{"refresh_token":"first"}');
    const { piAgentDir } = runtime();
    const managed = path.join(piAgentDir, relative);
    expect(fs.realpathSync(managed)).toBe(fs.realpathSync(host));
    fs.writeFileSync(host + ".new", '{"refresh_token":"next"}');
    fs.renameSync(host + ".new", host);
    expect(fs.readFileSync(managed, "utf8")).toBe('{"refresh_token":"next"}');
    fs.unlinkSync(path.join(piAgentDir, "antigravity-acp-provider/gemini"));
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.copyFileSync(host, managed);
    const conflict = runtime();
    expect(conflict.providerError).toContain("move the managed gemini directory");
    expect(conflict.resolvedPackages.piAntigravityEntryPath).toBeUndefined();
    expect(fs.readFileSync(managed, "utf8")).toBe('{"refresh_token":"next"}');
  });

  it.each(["test-synthetic", "test-copied-creds"] as const)(
    "isolates %s from host configuration and ACP login",
    (mode) => {
      const { root, sourceAgentDir } = source();
      const sourceGeminiDir = path.join(root, "gemini");
      fs.mkdirSync(sourceGeminiDir);
      const acpStore = path.join(sourceAgentDir, "antigravity-acp-provider/gemini");
      fs.mkdirSync(acpStore, { recursive: true });
      fs.writeFileSync(path.join(sourceAgentDir, "auth.json"), '{"token":"fake"}');
      fs.writeFileSync(path.join(sourceGeminiDir, "oauth_creds.json"), '{"access":"fake"}');
      fs.writeFileSync(
        path.join(sourceAgentDir, "settings.json"),
        JSON.stringify({
          packages: [],
          retry: { enabled: true },
          httpProxy: "host-only",
        }),
      );
      const home = prepareControlledPiAgentHome({
        mode,
        sourceAgentDir,
        sourceGeminiDir,
        isolateGeminiHome: true,
      });
      temporaryDirectories.push(home.piAgentDir, home.geminiHome!, home.env.PI_SUBAGENTS_TEMP_ROOT);
      expect(home.env.PI_OFFLINE).toBe("1");
      expect(JSON.parse(fs.readFileSync(home.settingsPath, "utf8"))).not.toHaveProperty(
        "httpProxy",
      );
      expect(fs.existsSync(path.join(home.piAgentDir, "antigravity-acp-provider/gemini"))).toBe(
        false,
      );
      const auth = path.join(home.piAgentDir, "auth.json");
      expect(JSON.parse(fs.readFileSync(auth, "utf8"))).toEqual(
        mode === "test-synthetic" ? {} : { token: "fake" },
      );
      const oauth = path.join(home.geminiHome!, "oauth_creds.json");
      if (mode === "test-copied-creds") {
        expect(JSON.parse(fs.readFileSync(oauth, "utf8"))).toEqual({ access: "fake" });
        for (const file of [auth, oauth]) {
          const stat = fs.lstatSync(file);
          expect(stat.isFile()).toBe(true);
          if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(0o600);
        }
      } else expect(fs.existsSync(oauth)).toBe(false);
    },
  );
});
