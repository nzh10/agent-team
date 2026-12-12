import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { readOnlyEnforcementFor } from "../../../shared/aside";
import { AntigravityRuntime } from "../../src/acp-provider/runtime";
import { AcpSessionStore } from "../../src/acp-provider/acp/session-store";
import { forkOrigin } from "../../src/acp-provider/acp/fork";
import * as home from "../../src/acp-provider/home";
import { FALLBACK_MODELS } from "../../src/acp-provider/models";
import { yaatLayout } from "../../src/storage/layout";
import snap from "../snap/agy-fork.json";
import { testDirectory } from "./helpers/temp-directory";

const parent = snap.chunk.params.sessionId;
const child = snap.fork.result.sessionId;
const cwd = snap.request.params.cwd;
const model = {
  ...FALLBACK_MODELS[0],
  id: snap.fork.result.models.currentModelId,
  reasoning: false,
};
const author = "author";
const advisor = "advisor";
const user = { role: "user" as const, content: "author question", timestamp: 1 };
const question = { role: "user" as const, content: "advisor question", timestamp: 2 };
interface Request {
  id: number;
  method: string;
  params: { sessionId: string; prompt?: unknown };
}
let requests: Request[];
let flags: (string | undefined)[];
let scenario: string;

// Replay through the real SDK, connection, runtime and registry. Only the native
// process is substituted; response ids and session ids follow the live calls.
vi.mock("../../src/acp-provider/acp/process", async (original) => ({
  ...(await original<typeof import("../../src/acp-provider/acp/process")>()),
  AntigravityProcess: class {
    alive = true;
    exited = new Promise(() => {});
    stderrTail = "";
    onStderrLine() {}
    input: ReadableStream<Uint8Array>;
    output: WritableStream<Uint8Array>;
    constructor({ env }: { env: NodeJS.ProcessEnv }) {
      flags.push(env.YAAT_READ_ONLY);
      const pipe = new TransformStream<Uint8Array, Uint8Array>();
      this.input = pipe.readable;
      const writer = pipe.writable.getWriter();
      const send = (frame: unknown) => writer.write(Buffer.from(JSON.stringify(frame) + "\n"));
      this.output = new WritableStream({
        write: async (bytes) => {
          const request = JSON.parse(Buffer.from(bytes).toString()) as Request;
          requests.push(request);
          const { id, method, params } = request;
          switch (method) {
            case "initialize": {
              const result = structuredClone(snap.init.result);
              if (scenario === "unsupported")
                Reflect.deleteProperty(result.agentCapabilities.sessionCapabilities, "fork");
              return send({ ...snap.init, result, id });
            }
            case "session/new":
              return send({
                ...snap.fork,
                id,
                result: { ...snap.fork.result, sessionId: flags.length === 1 ? parent : child },
              });
            case "session/fork":
              return send({ ...(scenario === "rejected" ? snap.error : snap.fork), id });
            case "session/prompt":
              if (scenario === "prompt error" && flags.length === 2)
                return send({ ...snap.error, id });
              await send({
                ...snap.chunk,
                params: { ...snap.chunk.params, sessionId: params.sessionId },
              });
              return send({ ...snap.end, id });
            default:
              throw Error(`Unexpected method ${method}`);
          }
        },
      });
    }
    close() {
      this.alive = false;
      return Promise.resolve();
    }
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  "warm",
  "rejected",
  "unsupported",
  "credential",
  "model",
  "cwd",
  "missing",
  "ambiguous",
  "edited",
  "unsettled",
  "writable",
  "wrong cut",
  "prompt error",
])("Aside fork: %s", async (which) => {
  scenario = which;
  requests = [];
  flags = [];
  const layout = yaatLayout(testDirectory("agy-fork-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.piHomeDir);
  vi.stubEnv("YAAT_READ_ONLY", undefined);
  mkdirSync(layout.acpConversationsDir, { recursive: true });
  mkdirSync(layout.acpProfileDir, { recursive: true });
  using db = new DatabaseSync(join(layout.acpConversationsDir, `${child}.db`));
  db.exec("CREATE TABLE steps(idx INTEGER); CREATE TABLE gen_metadata(idx INTEGER)");
  for (const step of snap.storage.steps) db.prepare("INSERT INTO steps VALUES (?)").run(step);
  for (const idx of snap.storage.gen_metadata)
    db.prepare("INSERT INTO gen_metadata VALUES (?)").run(idx);
  if (which === "wrong cut") db.exec("INSERT INTO steps VALUES (2)");
  vi.spyOn(home, "prepareAgy").mockResolvedValue({
    home: layout.acpGeminiDir,
    credentialId: "agy-cli:test",
    command: "agy",
  });
  const store = new AcpSessionStore();
  const runtime = new AntigravityRuntime(undefined, "yolo", store);
  try {
    runtime.setSessionCwd(author, cwd);
    const answer = await runtime
      .stream(model, { messages: [user] }, { sessionId: author })
      .stream.result();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    if (which !== "unsettled") runtime.settleForkAnchor(author, "leaf", answer);
    const saved = store.get(author)!;
    if (which !== "unsettled")
      expect(saved.anchors?.[0]).toMatchObject({ entryId: "leaf", messageId: "step-1" });
    if (which === "credential") saved.credentialId = "agy-cli:other";
    if (which === "model") saved.acpModelId = "other";
    if (which === "cwd") saved.cwd = "/elsewhere";
    if (which === "missing") delete saved.anchors;
    if (which === "ambiguous") saved.anchors!.push(saved.anchors![0]);
    store.save(saved);
    if (which !== "writable") vi.stubEnv("YAAT_READ_ONLY", "1");
    const header = {
      type: "session",
      version: 3,
      id: advisor,
      cwd,
      timestamp: "",
      yaatForkSourceId: author,
      yaatInheritedEndId: "label",
    } satisfies SessionHeader & Record<string, unknown>;
    const branch: SessionEntry[] = [
      { type: "message", id: "leaf", parentId: null, timestamp: "", message: answer },
      {
        type: "label",
        id: "label",
        parentId: "leaf",
        targetId: "leaf",
        label: "tag",
        timestamp: "",
      },
    ];
    runtime.setSessionCwd(
      advisor,
      cwd,
      forkOrigin({ getHeader: () => header, getBranch: () => branch }),
    );
    const send = () =>
      runtime
        .stream(
          model,
          {
            systemPrompt: "advisor instructions",
            messages: [
              which === "edited" ? { ...user, content: "edited question" } : user,
              answer,
              question,
            ],
          },
          { sessionId: advisor },
        )
        .stream.result();
    if (which === "prompt error") {
      expect((await send()).stopReason).toBe("error");
      expect(JSON.stringify(requests.at(-1)?.params.prompt)).not.toContain("Prior conversation");
    }
    const result = await send();
    expect(result.stopReason, result.errorMessage).toBe("stop");
    const forks = requests.filter((r) => r.method === "session/fork");
    expect(forks).toHaveLength(
      ["warm", "rejected", "wrong cut", "prompt error"].includes(which) ? 1 : 0,
    );
    if (forks.length) expect(forks[0].params).toMatchObject(snap.request.params);
    expect(requests.filter((r) => r.method === "session/new")).toHaveLength(
      which === "warm" ? 1 : 2,
    );
    const prompt = JSON.stringify(requests.at(-1)?.params.prompt);
    expect(prompt).toContain("advisor instructions");
    expect(prompt).toContain("advisor question");
    expect(prompt.includes("Prior conversation")).toBe(which !== "warm");
    expect(prompt.includes(which === "edited" ? "edited question" : "author question")).toBe(
      which !== "warm",
    );
    expect(flags[0]).toBeUndefined();
    expect(flags.slice(1)).toEqual(
      Array(flags.length - 1).fill(which === "writable" ? undefined : "1"),
    );
    expect(readOnlyEnforcementFor(`antigravity-acp/${model.id}`)).toBe("advisory");
    expect(store.get(advisor)?.inheritedThrough).toBe(which === "warm" ? 0 : undefined);
  } finally {
    await runtime.close();
  }
});
