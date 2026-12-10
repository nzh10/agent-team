// Real child-process entry point with isolated home, config, and data.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { once } from "node:events";
import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { connectClient } from "./helpers/seeded-server";
import {
  closeLoopback,
  listenOnLoopback,
  loginForm,
  sessionCookie,
} from "./helpers/http-test-scenarios";
import { loopbackRequest, type RequestOptions } from "./helpers/loopback-request";
import type { Message, WorkspaceState } from "../../src/workspace/types";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";

const ROOT = path.resolve(__dirname, "../../..");
// node with tsx's loader (its "." export), not the tsx CLI: a SIGKILL to the
// CLI leaves the node it starts running, one leaked server per test run.
const TSX_LOADER = pathToFileURL(path.join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;

let base: string;
let child: ChildProcess;
let port: number;
let remote: http.Server;
let cookie: string;

async function request(pathname: string, opts?: RequestOptions) {
  const { status, headers, body } = await loopbackRequest(port, pathname, opts);
  return { status, headers, body: body.toString() };
}

function authenticatedRequest(pathname: string, options: RequestOptions = {}) {
  return request(pathname, { ...options, headers: { Cookie: cookie, ...options.headers } });
}

async function connect() {
  const client = await connectClient(port, cookie);
  const { send, next } = client;
  const historyPage = (limit: unknown, before?: number) => {
    send({ type: "load_messages", workspaceId: "ws-h", before, limit });
    return next("workspace_messages");
  };
  const addAgent = (model: string, effort: string) =>
    send({
      type: "add_agent",
      workspaceId: "ws-h",
      name: "G",
      model,
      avatar: "",
      color: "",
      effort,
    });
  return { ...client, historyPage, addAgent };
}

// 7 messages; each prompt shares its millisecond with the reply after it.
const HISTORY: Message[] = [0, 1, 2, 3, 4, 5, 6].map((i) => ({
  id: `m${i}`,
  kind: i % 2 ? "agent" : "user",
  agentId: i % 2 ? "a" : null,
  content: `c${i}`,
  timestamp: 1000 + Math.floor(i / 2),
  status: "done",
}));

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-server-"));
  const home = path.join(base, "home");
  const authDir = path.join(home, ".codex");
  const web = path.join(base, "web");
  for (const dir of [authDir, path.join(web, "icons"), path.join(web, "assets")])
    fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(authDir, "auth.json"), '{"OPENAI_API_KEY":"sk-test"}');
  for (const [file, body] of Object.entries({
    "index.html": "<html>app</html>",
    "secret.jsonl": "private transcript",
    "icons/icon.png": "png",
    "assets/KaTeX_Main-Regular-abc123.ttf": "ttf",
  }))
    fs.writeFileSync(path.join(web, file), body);

  remote = http.createServer((req, res) => {
    const delay = req.url?.includes("slow") ? 400 : 0;
    setTimeout(() => res.end(`remote:${req.url}`), delay);
  });
  const remotePort = await listenOnLoopback(remote);

  fs.writeFileSync(
    path.join(base, "config.toml"),
    `[server]
remote_uploads_url = "http://127.0.0.1:${remotePort}/up"
[auth]
username = "u"
password = "p"
session_secret = "s"
[hosts.local]
label = "Local"
type = "local"
[pi]
enabled = false
`,
  );
  const state: WorkspaceState = {
    id: "ws-h",
    name: "h",
    project: "p",
    hostId: "local",
    cwd: base,
    agents: [],
    createdAt: 1,
    messages: HISTORY,
    attention: { unread: 3, lastResult: "done", awaitsUser: false },
  };
  saveWorkspace(base, state);
  saveIndex(base, ["ws-h"]);
  closeHistory(base);

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: authDir,
    ...(process.platform === "win32" && {
      SystemRoot: process.env.SystemRoot,
      TEMP: os.tmpdir(),
      TMP: os.tmpdir(),
      LOCALAPPDATA: home,
      APPDATA: home,
    }),
    AGENT_TEAM_PORT: "0",
    AGENT_TEAM_HOST: "127.0.0.1",
    AGENT_TEAM_BASE_DIR: base,
    AGENT_TEAM_WEB_DIR: web,
  };
  child = spawn(
    process.execPath,
    ["--import", TSX_LOADER, path.join(ROOT, "service/src/index.ts")],
    {
      env,
      cwd: base,
    },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 20000);
    child.stdout!.on("data", (d: Buffer) => {
      const listening = /listening on http:\/\/[^:]+:(\d+)/.exec(d.toString());
      if (listening) {
        port = Number(listening[1]);
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });

  cookie = sessionCookie((await request("/login", loginForm)).headers);
}, 30000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "close");
    child.kill("SIGKILL");
    await closed;
  }
  if (remote) await closeLoopback(remote);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

describe("server auth", () => {
  it("serves icons publicly but not files reached through them", async () => {
    const icon = await request("/icons/icon.png");
    expect(icon.status).toBe(200);
    expect(icon.headers["cache-control"]).toBe("public, max-age=86400");
    for (const p of [
      "/icons/..%2fsecret.jsonl",
      "/icons/../secret.jsonl",
      "/icons/%2e%2e/index.html",
    ]) {
      const res = await request(p);
      expect(res.status, p).toBe(302);
      expect(res.body).not.toContain("private");
    }
  });

  it("caches content-hashed assets for good, fonts included", async () => {
    const font = await authenticatedRequest("/assets/KaTeX_Main-Regular-abc123.ttf");
    expect(font.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(font.headers["content-type"]).toBe("font/ttf");
  });
});

describe("file preview", () => {
  const get = async (query: string) => {
    const res = await authenticatedRequest(`/api/file?${query}`);
    return { status: res.status, body: JSON.parse(res.body) as Record<string, unknown> };
  };

  beforeAll(() => {
    fs.mkdirSync(path.join(base, "notes"));
    fs.writeFileSync(path.join(base, "notes", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(base, "notes", "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
    fs.writeFileSync(path.join(base, "notes", "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(base, "notes", "page.html"), "<script>alert(1)</script>");
    fs.writeFileSync(path.join(base, "notes", "big.log"), "x".repeat(1024 * 1024 + 10));
  });

  it.each([
    ["a.ts", { kind: "text", content: "export const a = 1;\n", truncated: false }],
    ["pic.png", { kind: "image" }],
    ["blob.bin", { kind: "binary" }],
    ["big.log", { kind: "text", truncated: true, size: 1024 * 1024 + 10 }],
  ])("classifies a workspace-relative preview of %s", async (file, expected) => {
    const { status, body } = await get(`ws=ws-h&path=notes/${file}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ ...expected, path: path.join(base, "notes", file) });
    if (file === "big.log") expect((body.content as string).length).toBe(1024 * 1024);
  });

  it("serves raw bytes, sandboxed so a previewed page cannot script the app", async () => {
    const page = await authenticatedRequest("/api/file/raw?ws=ws-h&path=notes/page.html");
    expect(page.headers["content-security-policy"]).toBe("sandbox");
  });

  it("reports a missing workspace-relative file", async () => {
    expect((await get("ws=ws-h&path=notes/nope.txt")).status).toBe(404);
  });
});

describe("server websocket", () => {
  it("survives a malformed frame from an authenticated client", async () => {
    await new Promise<void>((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1", () => {
        s.write(
          "GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            `Cookie: ${cookie}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      s.once("data", (d: Buffer) => {
        if (!d.toString().startsWith("HTTP/1.1 101")) reject(new Error(d.toString()));
        // Masked text frame whose payload is invalid UTF-8.
        s.write(Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0xff]));
        s.on("close", () => resolve());
      });
    });
    expect((await authenticatedRequest("/")).status).toBe(200);
    expect(child.exitCode).toBeNull();
  });

  it("returns no history rows for a zero limit, including timestamp ties", async () => {
    const { historyPage } = await connect();
    for (const [before, limit, hasMore] of [
      [undefined, 0, true],
      [1002, 0, true],
      [1002, -1, true],
      [1, -1, false],
    ] as const) {
      expect(await historyPage(limit, before)).toMatchObject({ messages: [], hasMore });
    }
    const page = await historyPage("bad");
    expect(page.hasMore).toBe(false);
    expect((page.messages as Message[]).map(({ id }) => id)).toContain("m0");
  });

  it("pages back through history without skipping same-millisecond messages", async () => {
    const { historyPage } = await connect();
    // Ties do not consume the strict older-row budget or make hasMore true.
    for (const [cursor, ids, hasMore] of [
      [1002, ["m3", "m4", "m5"], true],
      [1000, ["m0", "m1"], false],
    ] as const) {
      const page = await historyPage(1, cursor);
      expect(page).toMatchObject({ before: cursor, hasMore });
      expect((page.messages as Message[]).map((m) => m.id)).toEqual(ids);
    }
    const seen: Message[] = [];
    let before: number | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await historyPage(2, before);
      const known = new Set(seen.map((m) => m.id));
      seen.unshift(...(page.messages as Message[]).filter((m) => !known.has(m.id)));
      if (!page.hasMore) break;
      before = seen[0].timestamp;
    }
    expect(seen.map((m) => m.id)).toEqual(HISTORY.map((m) => m.id));
  });

  it("downloads allowed images safely without letting a later send overtake them", async () => {
    const { next, send } = await connect();
    const uploads = path.join(base, "state", "uploads");
    const refused = "$(touch pwned).png";
    send({
      type: "send_message",
      workspaceId: "ws-h",
      content: "@first look at this",
      images: [
        { name: "slow", url: "uploads/slow.png" },
        { name: "rejected", url: `uploads/${refused}` },
      ],
    });
    send({ type: "send_message", workspaceId: "ws-h", content: "@second then fix it" });
    expect([(await next("error")).message, (await next("error")).message]).toEqual([
      "Agent not found: first",
      "Agent not found: second",
    ]);
    expect(fs.readFileSync(path.join(uploads, "slow.png"), "utf8")).toBe("remote:/up/slow.png");
    expect(fs.existsSync(path.join(base, "pwned"))).toBe(false);
    expect(fs.existsSync(path.join(uploads, refused))).toBe(false);
  });

  it("reads a session on every client once one of them shows it", async () => {
    const [phone, desk] = await Promise.all([connect(), connect()]);
    const unread = (init: Record<string, unknown>) =>
      (init.workspaces as Array<{ id: string; unread: number }>).find((w) => w.id === "ws-h")!
        .unread;
    expect(unread(phone.init)).toBeGreaterThan(0);
    phone.send({ type: "mark_seen", workspaceId: "ws-h" });
    expect(await desk.next("workspace_seen")).toEqual({
      type: "workspace_seen",
      workspaceId: "ws-h",
    });
    await phone.next("workspace_seen");
    const later = await connect();
    expect(unread(later.init)).toBe(0);
  });

  it("rejects unsupported effort and advertises the accepted Codex levels", async () => {
    const { next, addAgent } = await connect();
    addAgent("gpt-5.5", "max");
    expect((await next("error")).message).toBe("gpt-5.5 has no effort max");
    addAgent("gpt-6.2-sol[1m]", "high");
    expect((await next("agent_added")).agent).toMatchObject({
      name: "G",
      effort: "high",
      effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    });
  });

  it("makes a new workspace a session of its folder's project, bringing the project once", async () => {
    const { next, send, init } = await connect();
    expect(init.codexAuth).toMatchObject({ authenticated: true });
    const folder = path.join(base, "fresh");
    fs.mkdirSync(folder, { recursive: true });
    send({ type: "create_workspace", name: "first", path: folder });
    const lead = (await next("workspace_created")).workspace as Record<string, unknown>;
    expect((await next("agent_added")).agent).toMatchObject({
      name: "Lead",
      model: "gpt-6.2-sol[1m]",
    });
    const project = (await next("project_updated")).project as Record<string, unknown>;
    const first = (await next("workspace_created")).workspace as Record<string, unknown>;
    expect(lead).toMatchObject({ name: "fresh · lead", projectLink: { role: "lead" } });
    expect(project).toMatchObject({ name: "fresh", root: folder, leadWorkspaceId: lead.id });
    expect(fs.existsSync(path.join(base, "projects", String(project.id), "notes"))).toBe(true);
    // The user's own session: it does not report to the lead until switched on.
    expect(first).toMatchObject({
      name: "first",
      cwd: folder,
      projectLink: { projectId: project.id, role: "worker", unreported: true },
    });
    send({ type: "set_reporting", workspaceId: first.id, reports: true });
    const on = (await next("workspace_updated")).workspace as Record<string, unknown>;
    expect(on).toMatchObject({ id: first.id, projectLink: { role: "worker" } });
    expect((on.projectLink as Record<string, unknown>).unreported).toBeUndefined();
    send({ type: "set_reporting", workspaceId: lead.id, reports: false });
    expect((await next("error")).message).toMatch(/report to its lead/);
    send({ type: "create_workspace", name: "second", path: folder, projectName: "X" });
    const second = (await next("workspace_created")).workspace;
    expect((await connect()).init.projects).toContainEqual({ ...project, objectives: [] });
    expect(second).toMatchObject({
      name: "second",
      projectLink: { projectId: project.id, role: "worker" },
    });
  });
});
