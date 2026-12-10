import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AsideHub } from "../../src/server/aside-hub";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { WsMessageRouter } from "../../src/server/ws-router";
import type { HostSessionHandle } from "../../src/session/handle";
import { createPiBranchedSession } from "../../src/session/pi-storage";
import type { PromptEnvelope as PE } from "../../src/session/types";
import { yaatLayout } from "../../src/storage/layout";
import { buildAsidePrompt } from "../../src/workspace/aside-context";
import { wireMessage } from "../../src/workspace/summary";
import type { AgentInfo, Message } from "../../src/workspace/types";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { FakeHost, FakeSession } from "./fakes";
import { testDirectory } from "./helpers/temp-directory";
import { workspaceCallbacks, workspaceRegistry } from "./helpers/workspace-fixture";

const TS0 = "2026-01-01T00:00:00.000Z";
const WS_PARENT = "ws-parent";
const ANCHOR = "m-anchor";
const tempDir = testDirectory;
function testMsg(id: string, content: string, ts: number, extra: Partial<Message> = {}): Message {
  return { id, kind: "agent", agentId: null, content, timestamp: ts, status: "done", ...extra };
}
function piMsgEntry(id: string, parentId: string | null, role: string, text: string) {
  const message = { role, content: [{ type: "text", text }] };
  return { type: "message", id, parentId, timestamp: TS0, message };
}
function writePiSessionFile(dir: string, id: string, cwd: string, entries: object[]): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const header = { type: "session", version: 3, id, timestamp: TS0, cwd };
  fs.writeFileSync(file, [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}
function readPiFile(file: string): Array<Record<string, unknown>> {
  const text = fs.readFileSync(file, "utf8").trim();
  return text ? text.split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : [];
}
type AdvisorSpec = NonNullable<Parameters<AsideHub["sendAside"]>[0]["advisors"]>[number];
function advisorSpec(model: string, extra: Partial<AdvisorSpec> = {}): AdvisorSpec {
  return { name: "Claimed", model, avatar: "c", color: "#000", ...extra };
}
const freshOther = () => advisorSpec("mock/other", { carryForward: false });
const thirdSpec = () => advisorSpec("mock/third", { carryForward: false });
type SendAsideOpts = Partial<Parameters<AsideHub["sendAside"]>[0]>;
function sendAside(hub: AsideHub, content: string, opts: SendAsideOpts = {}) {
  return hub.sendAside({ parentWorkspaceId: WS_PARENT, anchorMessageId: ANCHOR, content, ...opts });
}
type ForkFakeSession = FakeSession & { envelopes: PE[] };
type SpecExtra = Partial<AdvisorSpec>;
const MODELS = ["mock/test", "mock/other"].map((id) => ({ id, label: id, backend: "pi" as const }));
const PI_CFG = { backend: "pi" } as never;
const QUIET = { announce: false };
/** Parent whose lead Pi agent is parked at a real JSONL leaf (its anchor reply). */
function makeForkFamily(opts: { uploadsDir?: string } = {}) {
  const instance = tempDir("yaat-aside-fork-instance-");
  const host = new FakeHost();
  const sessions = new Map<string, ForkFakeSession>();
  host.createSession = (id, config) => {
    const session = Object.assign(new FakeSession(config), { envelopes: [] as PE[] });
    (session as unknown as HostSessionHandle).send = (input, hooks) => {
      const envelope = typeof input === "string" ? { inputId: "i", text: input } : input;
      session.envelopes.push(envelope);
      session.isRunning = true;
      const attempt = { inputId: envelope.inputId, generation: 1, startedAt: Date.now() };
      hooks?.onBeforeWrite?.({ ...attempt, beforeLeafId: null, beforeEntryCount: 0 });
      session.emit("user_message_accepted", { inputId: envelope.inputId });
      return Promise.resolve({ disposition: "started" as const });
    };
    sessions.set(id, session);
    return session;
  };
  const hosts = workspaceRegistry(host);
  const registry = new WorkspaceRegistry();
  const idle: Array<Record<string, unknown>> = [];
  const upd: Array<Record<string, unknown>> = [];
  const out: Array<Record<string, unknown>> = [];
  const broadcastUI = vi.fn((frame: unknown) => out.push(frame as Record<string, unknown>));
  const residencyStub = { load: () => true, schedule: vi.fn(), flush: vi.fn(), saveIndex: vi.fn() };
  const callbacks: WorkspaceCallbacks = {
    ...workspaceCallbacks,
    onAgentIdle: (w, a, id) => idle.push({ workspaceId: w, agentId: a, forkableSessionId: id }),
    onAgentUpdated: (_w, a, t) =>
      upd.push({ forkableSessionId: a.forkableSessionId, transient: t }),
  };
  const parentCwd = tempDir("yaat-aside-fork-cwd-");
  const parent = new Workspace(WS_PARENT, "Main", "proj", host.id, parentCwd, hosts, callbacks);
  registry.add(parent);
  const lowCfg = { backend: "pi", effort: "low" } as never;
  const parentAgent = parent.addAgent("Main", "mock/test", "a", "#111", lowCfg, undefined, QUIET);
  const sessionId = "parent-session";
  const seedDir = tempDir("yaat-aside-fork-parent-");
  const seed = [piMsgEntry("u1", null, "user", "q"), piMsgEntry("a1", "u1", "assistant", "a")];
  const sessionFile = writePiSessionFile(seedDir, sessionId, parent.cwd, seed);
  const parentSession = sessions.get(parentAgent.id)!;
  Object.assign(parentSession, { sessionId, sessionFile });
  parent.messages.push(testMsg(ANCHOR, "anchor", 1, { agentId: parentAgent.id }));
  const anchorMsg = parent.findMessage(ANCHOR)!;
  Object.assign(anchorMsg, { status: "done", model: "mock/test" });
  anchorMsg.piForkAnchor = { sessionId, sessionFile, leafId: "a1" };
  const hub = new AsideHub({
    baseDir: instance,
    uploadsDir: opts.uploadsDir ?? tempDir("yaat-aside-fork-uploads-"),
    registry,
    config: () => ({ presets: [] }),
    piConfig: () => ({}),
    models: () => MODELS,
    hostRegistry: hosts,
    residency: residencyStub as never,
    wsHub: { broadcastUI } as never,
    isProjectSealed: () => false,
    makeCallbacks: (id: string) => ({
      ...callbacks,
      onSaveNow: () => void residencyStub.flush(id),
      onPersist: () => void residencyStub.schedule(id),
    }),
    listInfo: (w: Workspace) => w.getInfo(false),
    unarchiveWorkspace: () => true,
  } as never);
  const forkSpec = (e: SpecExtra = {}): AdvisorSpec =>
    advisorSpec("mock/test", { contextMode: "fork", ...e });
  const core = { parent, registry, hosts, host, sessions, parentAgent, hub, instance };
  const rest = { sessionId, sessionFile, parentSession, anchorMsg, forkSpec };
  return { ...core, ...rest, idle, upd, broadcasts: out };
}
type Fam = ReturnType<typeof makeForkFamily>;
const twoSpecs = (f: Fam) => [f.forkSpec(), freshOther()];
type AddReadOnlyAdvisorFn = (aside: Workspace, ...args: never[]) => AgentInfo;
interface ForkHubInternals {
  addReadOnlyAdvisor: AddReadOnlyAdvisorFn;
  deps: { residency: { flush: (id: string, all?: boolean) => void } };
}
const hubInternals = (f: Fam): ForkHubInternals => f.hub as unknown as ForkHubInternals;
const setFlush = (f: Fam, flush: (id: string, all?: boolean) => void) =>
  void (hubInternals(f).deps.residency.flush = flush);
const entryOf = (f: Fam) => f.parent.agents.get(f.parentAgent.id)!;
const forkableOf = (f: Fam) => f.parent.agentInfo(entryOf(f)).forkableSessionId;
const latestReply = (f: Fam) =>
  f.parent.messages.filter((m) => m.agentId === f.parentAgent.id && m.id !== ANCHOR).at(-1)!;
const findAside = (f: Fam) => f.registry.findAsideByAnchor(WS_PARENT, ANCHOR);
/** Record advisor creations/disposals; failOnCall > 0 throws on that creation. */
function trackAdvisors(f: Fam, failOnCall = 0) {
  const ids: string[] = [];
  const destroyed: string[] = [];
  let cap: Workspace | undefined;
  let calls = 0;
  const internals = hubInternals(f);
  const addAdvisor = internals.addReadOnlyAdvisor.bind(f.hub);
  internals.addReadOnlyAdvisor = (aside, ...args) => {
    cap = aside;
    calls += 1;
    if (calls === failOnCall) throw new Error("advisor creation boom");
    const info = addAdvisor(aside, ...args);
    return (ids.push(info.id), info);
  };
  f.host.destroySession = vi.fn((id: string) => (destroyed.push(id), Promise.resolve()));
  return { ids, destroyed, cap: () => cap };
}
function makeAsideRouter(registry: WorkspaceRegistry, hub: AsideHub) {
  const sendJson = vi.fn<(ws: unknown, frame: unknown) => void>();
  const noop = vi.fn();
  const router = new WsMessageRouter({
    uploadsDir: os.tmpdir(),
    registry,
    asideHub: hub as never,
    wsHub: { sendJson, sendError: noop, broadcastError: noop } as never,
    workspaceHub: {
      isProjectSealed: () => false,
      listInfo: (w: Workspace) => w.getInfo(false),
    } as never,
    residency: { load: () => true, flush: vi.fn(), schedule: vi.fn() } as never,
    dispatchAllowed: () => true,
    track: (work: Promise<unknown>) => work,
  } as never);
  return { router, sendJson };
}
async function resultOf(sendJson: { mock: { calls: unknown[][] } }, requestId: string) {
  const isResult = (fr: unknown) =>
    (fr as { type?: string; requestId?: string }).type === "aside_result" &&
    (fr as { type?: string; requestId?: string }).requestId === requestId;
  await vi.waitFor(() => expect(sendJson.mock.calls.some(([, fr]) => isResult(fr))).toBe(true));
  const calls = sendJson.mock.calls;
  return calls.map(([, fr]) => fr as Record<string, unknown>).find((fr) => isResult(fr))!;
}
function frame(router: WsMessageRouter, fields: Record<string, unknown>): void {
  const msg = { parentWorkspaceId: WS_PARENT, anchorMessageId: ANCHOR, ...fields };
  router.handleMessage({} as never, msg);
}
describe("Pi branched sessions for aside forks", () => {
  const linear = () => [
    piMsgEntry("u1", null, "user", "question"),
    piMsgEntry("a1", "u1", "assistant", "answer"),
    piMsgEntry("u2", "a1", "user", "follow-up"),
    piMsgEntry("a2", "u2", "assistant", "second answer"),
  ];
  function branch(entries: object[], leafId: string, cwd = tempDir("yaat-fork-cwd-")) {
    const file = writePiSessionFile(tempDir("yaat-fork-source-"), "src-session", cwd, entries);
    const source = { file, id: "src-session" };
    const targetDir = tempDir("yaat-fork-target-");
    const branched = createPiBranchedSession({ source, cwd, leafId, targetDir });
    return { branched, cwd, records: readPiFile(branched.file) };
  }
  it("linear v3/tree truncation, labels + compaction remap: no parentSession, yaatInheritedEndId set", () => {
    const { branched, records, cwd } = branch(linear(), "a1");
    expect(records[0]).toMatchObject({ type: "session", version: 3, id: branched.id, cwd });
    expect(records[0].parentSession).toBeUndefined();
    expect(records.slice(1).map((r) => r.id)).toEqual(["u1", "a1"]);
    const e2 = linear();
    e2.push(piMsgEntry("u2b", "a1", "user", "q"), piMsgEntry("a2b", "u2b", "assistant", "a"));
    const tree = branch(e2, "a2b");
    expect(tree.records.slice(1).map((r) => r.id)).toEqual(["u1", "a1", "u2b", "a2b"]);
    const E = (t: string, id: string, p: string, extra: object = {}) =>
      Object.assign({ type: t, id, parentId: p }, extra);
    const entries: object[] = [
      piMsgEntry("u1", null, "user", "question"),
      E("label", "lab1", "u1", { targetId: "u1", label: "pinned" }),
      piMsgEntry("k1", "lab1", "assistant", "kept answer"),
      E("compaction", "c1", "k1", { summary: "s", firstKeptEntryId: "lab1", tokensBefore: 10 }),
      piMsgEntry("a2", "c1", "assistant", "after compaction"),
      piMsgEntry("u3", "a2", "user", "later"),
      E("label", "lab2", "u3", { targetId: "u3", label: "later" }),
    ];
    const labeled = branch(entries, "a2");
    const body = labeled.records.slice(1);
    const byId = new Map(body.map((r) => [r.id as string, r]));
    const relabels = body.filter((r) => r.type === "label");
    expect(relabels).toHaveLength(1);
    expect(relabels[0]).toMatchObject({ targetId: "u1", label: "pinned", parentId: "a2" });
    expect(byId.get("k1")?.parentId).toBe("u1");
    expect(byId.get("c1")?.parentId).toBe("k1");
    expect(byId.get("c1")?.firstKeptEntryId).toBe("k1");
  });
  it("fails closed: missing leaf, broken chain and torn files", () => {
    const cwd = tempDir("yaat-fork-cwd-");
    const srcDir = tempDir("yaat-fork-source-");
    const targetDir = tempDir("yaat-fork-target-");
    const file = writePiSessionFile(srcDir, "src-session", cwd, linear());
    const source = { file, id: "src-session" };
    const attempt = (over: Partial<Parameters<typeof createPiBranchedSession>[0]>) => () =>
      createPiBranchedSession({ source, cwd, leafId: "a1", targetDir, ...over });
    expect(attempt({ leafId: "nope" })).toThrow("Pi session entry nope not found");
    const orphan = [piMsgEntry("a1", "ghost", "assistant", "orphan")];
    const broken = writePiSessionFile(srcDir, "broken-session", cwd, orphan);
    expect(attempt({ source: { file: broken, id: "broken-session" } })).toThrow("broken");
    fs.appendFileSync(file, '{"type":"message","id":"parti');
    expect(attempt({ leafId: "a2" })).toThrow("Malformed Pi session JSONL");
  });
});
describe("aside fork creation (happy paths)", () => {
  it("fork materializes branched JSONL with independent effort, no anchor images", async () => {
    const uploads = tempDir("yaat-aside-fork-uploads-");
    fs.writeFileSync(path.join(uploads, "anchor.png"), "not-a-real-png");
    const f = makeForkFamily({ uploadsDir: uploads });
    f.anchorMsg.images = [{ name: "anchor.png", url: "/files/anchor.png" }];
    const { aside } = await sendAside(f.hub, "dig deeper", {
      advisors: [f.forkSpec({ effort: "high" })],
    });
    const [agent] = [...aside.agents.values()];
    const meta = aside.aside!.advisors[agent.info.id];
    const origin = { workspaceId: WS_PARENT, agentId: f.parentAgent.id, messageId: ANCHOR };
    expect(meta.forkedFrom).toEqual(origin);
    const records = readPiFile(agent.session.getState().sessionFile!);
    expect(records[0]).toMatchObject({ type: "session", version: 3, cwd: f.parent.cwd });
    expect(records[0].yaatInheritedEndId).toBe("a1");
    expect(agent.session.getState().config.effort).toBe("high");
    expect(f.sessions.get(agent.info.id)!.envelopes[0].attachmentIds).toBeUndefined();
    expect(wireMessage(f.anchorMsg)).toMatchObject({ forkableSessionId: f.sessionId });
    expect(wireMessage(f.anchorMsg).piForkAnchor).toBeUndefined();
  });
  it("forks an earlier historical Pi reply after later turns and after compaction, truncating at its leaf", async () => {
    const f = makeForkFamily();
    const laterEntries = [
      piMsgEntry("u2", "a1", "user", "later question"),
      piMsgEntry("a2", "u2", "assistant", "later answer"),
      {
        type: "compaction",
        id: "c1",
        parentId: "a2",
        timestamp: TS0,
        summary: "summary",
        firstKeptEntryId: "a2",
        tokensBefore: 100,
      },
      piMsgEntry("u3", "c1", "user", "post-compaction question"),
      piMsgEntry("a3", "u3", "assistant", "post-compaction answer"),
    ];
    fs.appendFileSync(f.sessionFile, laterEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    f.parent.messages.push(
      testMsg("m-later", "later answer", 2, {
        agentId: f.parentAgent.id,
        model: "mock/test",
        piForkAnchor: { sessionId: f.sessionId, sessionFile: f.sessionFile, leafId: "a2" },
      }),
      testMsg("m-post-compact", "post-compaction answer", 3, {
        agentId: f.parentAgent.id,
        model: "mock/test",
        piForkAnchor: { sessionId: f.sessionId, sessionFile: f.sessionFile, leafId: "a3" },
      }),
    );
    const { aside } = await sendAside(f.hub, "check original reply", {
      advisors: [f.forkSpec()],
    });
    const [agent] = [...aside.agents.values()];
    const records = readPiFile(agent.session.getState().sessionFile!);
    expect(records[0].yaatInheritedEndId).toBe("a1");
    expect(records.slice(1).map((r) => r.id)).toEqual(["u1", "a1"]);

    const { aside: afterCompact } = await f.hub.sendAside({
      parentWorkspaceId: WS_PARENT,
      anchorMessageId: "m-post-compact",
      content: "check post-compaction reply",
      advisors: [f.forkSpec()],
    });
    const [postAgent] = [...afterCompact.agents.values()];
    const postRecords = readPiFile(postAgent.session.getState().sessionFile!);
    expect(postRecords[0].yaatInheritedEndId).toBe("a3");
    expect(postRecords.slice(1).map((r) => r.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
      "c1",
      "u3",
      "a3",
    ]);
  });
  it("counts a name-claimed preset model toward the guest pool in AsideHub", async () => {
    const f = makeForkFamily();
    f.parentAgent.name = "Perseus";
    const models = [
      "mock/test",
      "mock/preset-claimed",
      "mock/guest-2",
      "mock/guest-3",
      "mock/guest-4",
    ].map((id) => ({ id, label: id, backend: "pi" as const }));
    const hub = new AsideHub({
      baseDir: f.instance,
      uploadsDir: "/tmp",
      registry: f.registry,
      config: () => ({
        presets: [{ name: "Perseus", avatar: "p", color: "#222", model: "mock/preset-claimed" }],
      }),
      piConfig: () => ({}),
      models: () => models,
      hostRegistry: f.hosts,
      residency: {
        load: () => true,
        schedule: vi.fn(),
        flush: vi.fn(),
        saveIndex: vi.fn(),
      } as never,
      wsHub: { broadcastUI: vi.fn() } as never,
      isProjectSealed: () => false,
      makeCallbacks: () => ({ ...workspaceCallbacks }),
      listInfo: (w: Workspace) => w.getInfo(false),
      unarchiveWorkspace: () => true,
    } as never);
    const { aside } = await sendAside(hub, "first", {
      advisors: [advisorSpec("mock/preset-claimed", { carryForward: false })],
    });
    const [claimed] = [...aside.agents.values()];
    expect(claimed.info.name).not.toBe("Perseus");
    await hub.inviteAdvisor(aside.id, advisorSpec("mock/guest-2", { carryForward: false }));
    await hub.inviteAdvisor(aside.id, advisorSpec("mock/guest-3", { carryForward: false }));
    await expect(
      hub.inviteAdvisor(aside.id, advisorSpec("mock/guest-4", { carryForward: false })),
    ).rejects.toThrow(/Aside guest limit \(3\) reached/);
  });
  it("resolves persona to anchored author for fork, fresh send, and invites", async () => {
    const setup = () => {
      const f = makeForkFamily();
      f.parentAgent.name = "Laffey";
      const al = f.parent.addAgent("Allen", "mock/test", "a.jpg", "#ccc", PI_CFG, undefined, QUIET);
      Object.assign(f.sessions.get(al.id)!, { sessionId: f.sessionId, sessionFile: f.sessionFile });
      f.anchorMsg.agentId = al.id;
      return { f, al };
    };
    const first = (ws: Workspace) => [...ws.agents.values()][0].info;
    const s1 = setup();
    const { aside: a1 } = await sendAside(s1.f.hub, "fork allen", { advisors: [s1.f.forkSpec()] });
    expect(a1.aside!.advisors[first(a1).id].forkedFrom?.agentId).toBe(s1.al.id);
    const s2 = setup();
    const { aside: a2 } = await sendAside(s2.f.hub, "fresh", {
      advisors: [advisorSpec("mock/test")],
    });
    expect(first(a2).name).toBe("Allen");
    const s4 = setup();
    const { aside: a4 } = await sendAside(s4.f.hub, "seed", { advisors: [freshOther()] });
    const { agent: i2 } = await s4.f.hub.inviteAdvisor(a4.id, s4.f.forkSpec());
    expect(a4.aside!.advisors[i2.id].forkedFrom?.agentId).toBe(s4.al.id);
    expect(i2.name).toBe("Allen");
  });
});
type Setup = (f: Fam) => unknown;
type Advisors = (f: Fam) => AdvisorSpec[];
type Check = (f: Fam) => unknown;
type RejectCase = [string, Setup | null, Advisors | null, RegExp | null, Check | null];
describe("aside fork creation (fail-closed)", () => {
  const asUser: Setup = (f) => Object.assign(f.anchorMsg, { kind: "user", agentId: null });
  const asCodex: Setup = (f) => (f.parentSession.getState().config.backend = "codex");
  const noAnchor: Setup = (f) => (f.anchorMsg.piForkAnchor = undefined);
  const replaced: Setup = (f) => (f.parentSession.sessionId = "x");
  const busyAuthor: Setup = (f) => (f.parentSession.isRunning = true);
  const queuedAuthor: Setup = (f) =>
    f.parent.messages.push(
      testMsg("m-q", "queued", 2, {
        kind: "user",
        queuedFor: f.parentAgent.id,
        status: "queued",
      }),
    );
  const missingLeaf: Setup = (f) => {
    f.anchorMsg.piForkAnchor = {
      sessionId: f.sessionId,
      sessionFile: f.sessionFile,
      leafId: "nonexistent",
    };
  };
  const brokenLeaf: Setup = (f) => {
    const entries = [
      piMsgEntry("b1", "ghost", "assistant", "orphan"),
      piMsgEntry("u2", "a1", "user", "valid"),
      piMsgEntry("a2", "u2", "assistant", "valid"),
    ];
    fs.appendFileSync(f.sessionFile, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    f.anchorMsg.piForkAnchor = {
      sessionId: f.sessionId,
      sessionFile: f.sessionFile,
      leafId: "b1",
    };
  };
  const otherModel: Advisors = (f) => [f.forkSpec({ model: "mock/other" })];
  const badMode: Advisors = (f) => [f.forkSpec({ contextMode: "sideways" as never })];
  const specOf = (extra: SpecExtra = {}) => advisorSpec("mock/test", extra);
  const dupFreshFirst: Advisors = () => [specOf(), specOf({ contextMode: "fork" })];
  const dupForkFirst: Advisors = () => [specOf({ contextMode: "fork" }), specOf()];
  const setStaleModel: Setup = (f) => {
    entryOf(f).info.model = "mock/other";
    f.parentSession.setModel("mock/other", "low", false);
  };
  const seedForkSeat: Setup = async (f) => {
    await sendAside(f.hub, "seed", { advisors: [specOf({ carryForward: false })] });
  };
  const routerBadMode: Check = (f) => {
    const { router, sendJson } = makeAsideRouter(f.registry, f.hub);
    const advisor = advisorSpec("mock/test", { contextMode: "sideways" as never });
    frame(router, { type: "aside_send", content: "fork?", advisors: [advisor], requestId: "b1" });
    frame(router, { type: "aside_invite", asideId: "ws-aside-1", advisor, requestId: "b2" });
    const errors = sendJson.mock.calls.map(([, fr]) => (fr as { error?: string }).error);
    expect(errors).toContain("Invalid aside contextMode");
    expect(errors).toContain("Invalid aside_invite payload");
  };
  const forkAdv: Advisors = (f) => [f.forkSpec()];
  const seatKept: Check = (f) => expect(findAside(f)!.agents.size).toBe(1);
  const cases: RejectCase[] = [
    ["user anchor", asUser, null, /user message/, null],
    ["non-Pi author", asCodex, null, /Pi agent/, null],
    ["model mismatch", null, otherModel, /does not match/, null],
    ["stale anchorMsg.model", setStaleModel, otherModel, /anchored reply model mock\/test/, null],
    ["no piForkAnchor", noAnchor, null, /no verified Pi fork/, null],
    ["replaced session", replaced, null, /no longer matches/, null],
    ["missing leafId", missingLeaf, null, /no longer valid/, null],
    ["broken leafId chain", brokenLeaf, null, /no longer valid/, null],
    ["busy author", busyAuthor, null, /busy/, null],
    ["queued for author", queuedAuthor, null, /busy/, null],
    ["invalid contextMode", null, badMode, /Invalid aside contextMode/, null],
    ["repeated model fresh-first", null, dupFreshFirst, /already has a mock\/test advisor/, null],
    ["repeated model fork-first", null, dupForkFirst, /already has a mock\/test advisor/, null],
    ["duplicate seat", seedForkSeat, null, /already has a mock\/test advisor/, seatKept],
    ["router invalid contextMode", null, null, null, routerBadMode],
  ];
  it.each(cases)("rejects fork: %s", async (_label, setup, advisors, error, check) => {
    const f = makeForkFamily();
    await setup?.(f);
    if (error) {
      const pending = sendAside(f.hub, "fork?", { advisors: (advisors ?? forkAdv)(f) });
      await expect(pending).rejects.toThrow(error);
      if (!check) expect(findAside(f)).toBeUndefined();
    }
    await check?.(f);
  });
});
describe("fork-aware aside prompts", () => {
  it("first fork prompt omits anchor context/images, shows peer turns; second is plain", async () => {
    const f = makeForkFamily();
    f.anchorMsg.images = [{ name: "shot.png", url: "/files/shot.png" }];
    const { aside } = await sendAside(f.hub, "seed", { advisors: twoSpecs(f) });
    aside.messages.length = 0;
    const [forkId, peerId] = [...aside.agents.keys()];
    const agents = new Map([...aside.agents.entries()].map(([id, e]) => [id, e.info]));
    const peerTurns = [
      testMsg("u-peer", "peer question", 10, { kind: "user", queuedFor: peerId }),
      testMsg("r-peer", "peer answer", 11, { agentId: peerId, replyTo: "u-peer" }),
    ];
    aside.messages.push(...peerTurns);
    const promptFor = (userText: string) =>
      buildAsidePrompt({
        aside: aside.aside!,
        messages: aside.messages,
        agents,
        targetAgentId: forkId,
        userText,
        carryForwardReply: { content: "stale carry-forward", timestamp: 1 },
      }).prompt;
    const firstForkPrompt = promptFor("fork question");
    expect(firstForkPrompt).toContain(
      `[You are ${agents.get(forkId)!.name}, a forked read-only advisor in this aside; other participants: ${agents.get(peerId)!.name}.]`,
    );
    expect(firstForkPrompt).toContain("Read-only aside fork");
    expect(firstForkPrompt).toContain(
      "the main session may have continued past the anchored message",
    );
    expect(firstForkPrompt).toContain(
      "files on disk and project records reflect current live state",
    );
    expect(firstForkPrompt).not.toContain("[Anchored message context]");
    expect(firstForkPrompt).toContain("[New aside turns since your last reply]");
    const asideMsg = {
      kind: "user",
      queuedFor: forkId,
      aside: { fanout: "f2", index: 0, included: ["u-peer", "r-peer"] },
    } as Partial<Message>;
    aside.messages.push(testMsg("u-fork", "fork question", 12, asideMsg));
    aside.messages.push(
      testMsg("r-fork", "fork answer", 13, { agentId: forkId, replyTo: "u-fork" }),
    );
    expect(promptFor("follow up")).toBe("follow up");
  });
});
describe("aside fork rollback and partial fanout", () => {
  it("mid-batch advisor creation failure removes already-added advisors and their branch file", async () => {
    for (const order of ["fresh-first", "fork-first"] as const) {
      const f = makeForkFamily();
      const { aside } = await sendAside(f.hub, "seed", { advisors: [thirdSpec()] });
      const t = trackAdvisors(f, 2);
      const batch = order === "fresh-first" ? [freshOther(), f.forkSpec()] : twoSpecs(f);
      const pending = sendAside(f.hub, "dig deeper", { advisors: batch });
      await expect(pending).rejects.toThrow("advisor creation boom");
      for (const id of t.ids) {
        expect(aside.agents.has(id)).toBe(false);
        expect(aside.aside!.advisors[id]).toBeUndefined();
        expect(t.destroyed).toContain(id);
      }
      const dir = yaatLayout(f.instance).piSessionDir(aside.id);
      expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    }
  });
  it("later-target save failure returns failedAgentIds through the router", async () => {
    const f = makeForkFamily();
    const t = trackAdvisors(f);
    let failed = false;
    setFlush(f, () => {
      const target1 = t.ids[1];
      if (!failed && target1 && t.cap()?.messages.some((m) => m.queuedFor === target1)) {
        failed = true;
        throw new Error("target 1 save boom");
      }
    });
    const { router, sendJson } = makeAsideRouter(f.registry, f.hub);
    frame(router, { type: "aside_send", content: "dig", advisors: twoSpecs(f), requestId: "p1" });
    const result = await resultOf(sendJson, "p1");
    const aside = findAside(f)!;
    expect(result).toMatchObject({ ok: false, asideId: aside.id, failedAgentIds: [t.ids[1]] });
    expect(result.error).toContain("target 1 save boom");
  });
  it("retryTargetsOnly resends only named advisors despite @mentions and validates targets", async () => {
    const f = makeForkFamily();
    const t = trackAdvisors(f);
    const { aside } = await sendAside(f.hub, "seed", { advisors: twoSpecs(f) });
    const [aId, bId] = t.ids;
    const aSession = f.sessions.get(aId)!;
    const bSession = f.sessions.get(bId)!;
    aSession.isRunning = false;
    bSession.isRunning = false;
    const { router, sendJson } = makeAsideRouter(f.registry, f.hub);
    const aName = aside.agents.get(aId)!.info.name;
    const bName = aside.agents.get(bId)!.info.name;
    const mentionText = `@${aName} @${bName} Review this`;
    frame(router, {
      type: "aside_send",
      content: mentionText,
      targetAgentIds: [bId],
      retryTargetsOnly: true,
      requestId: "r2",
    });
    expect(await resultOf(sendJson, "r2")).toMatchObject({ ok: true, asideId: aside.id });
    expect(bSession.envelopes).toHaveLength(2);
    expect(aSession.envelopes).toHaveLength(1);
    const rejectsWith = (opts: SendAsideOpts, re: RegExp) =>
      expect(sendAside(f.hub, "Review this", opts)).rejects.toThrow(re);
    await rejectsWith({ retryTargetsOnly: true }, /targetAgentIds/);
    await rejectsWith(
      { targetAgentIds: ["missing"], retryTargetsOnly: true },
      /Advisor not found: missing/,
    );
    await rejectsWith(
      { targetAgentIds: [bId], retryTargetsOnly: true, advisors: [thirdSpec()] },
      /Retry targets-only send cannot add new advisors/,
    );
  });
});
describe("forkableSessionId projection", () => {
  it("clears on busy/queued/non-Pi/unloaded/stopped; survives /context + restore/idle", async () => {
    const f = makeForkFamily();
    const pushMsg = (id: string, content: string, ts: number, extra: Partial<Message>) =>
      f.parent.messages.push(testMsg(id, content, ts, { agentId: f.parentAgent.id, ...extra }));
    const pop = () => void f.parent.messages.pop();
    const pushQueued = (id: string) =>
      pushMsg(id, "next please", 22, {
        kind: "user",
        queuedFor: f.parentAgent.id,
        status: "queued",
      });
    const toggle = (apply: () => void, restore: () => void) => {
      apply();
      expect(forkableOf(f)).toBeNull();
      restore();
      expect(forkableOf(f)).toBe(f.sessionId);
    };
    f.parentSession.isRunning = true;
    expect(forkableOf(f)).toBeNull();
    f.parentSession.isRunning = false;
    toggle(() => pushQueued("m-queued"), pop);
    f.parentSession.getState().config.backend = "codex";
    expect(forkableOf(f)).toBeNull();
    f.parentSession.getState().config.backend = "pi";
    expect(forkableOf(f)).toBe(f.sessionId);
    pushMsg("m-context", "/context", 30, { localCommand: true });
    expect(forkableOf(f)).toBe(f.sessionId);
    const restored = Workspace.fromState(f.parent.getState(), f.hosts, { ...workspaceCallbacks });
    expect(restored.agentInfo(restored.agents.get(f.parentAgent.id)!).forkableSessionId).toBe(
      f.sessionId,
    );
    f.parent.unloadMessages();
    expect(forkableOf(f)).toBeNull();
    f.parent.setMessages([f.anchorMsg]);
    const session = f.sessions.get(f.parentAgent.id)!;
    const anchor = { sessionId: f.sessionId, sessionFile: f.sessionFile, leafId: "a1" };
    const resultEvent = (extra: object) => ({ kind: "result", content: "", ...extra });
    await f.parent.sendMessage("hello again", f.parentAgent.id);
    session.emit("event", { kind: "text_delta", content: "hi" });
    session.isRunning = false;
    session.emit("event", resultEvent({ piForkAnchor: anchor }));
    expect(f.idle.at(-1)).toMatchObject({ forkableSessionId: f.sessionId });
    await f.parent.sendMessage("again", f.parentAgent.id);
    session.emit("event", { kind: "text_delta", content: "partial" });
    session.emit("event", resultEvent({ interrupted: true, piForkAnchor: anchor }));
    session.isRunning = false;
    expect(latestReply(f).piForkAnchor).toBeUndefined();
    expect(forkableOf(f)).toBeNull();
  });
  it("cancel_queued and config_applied recompute forkableSessionId", async () => {
    const f = makeForkFamily();
    const queued = testMsg("m-q", "next", 22, {
      kind: "user",
      queuedFor: f.parentAgent.id,
      status: "queued",
    });
    f.parent.messages.push(queued);
    f.parent.cancelQueued("m-q");
    expect(forkableOf(f)).toBe(f.sessionId);
    const session = f.parentSession as unknown as HostSessionHandle;
    session.getAvailableThinkingLevels = () => ["low", "high"];
    let settleRpc!: () => void;
    const rpcSettled = new Promise<void>((r) => (settleRpc = r));
    session.setEffort = (level: string) => {
      f.parentSession.getState().config.effort = level;
      void rpcSettled.then(() => {
        fs.appendFileSync(
          f.sessionFile,
          `{"type":"thinking_level_change","id":"t1","parentId":"a1","timestamp":"${TS0}","thinkingLevel":"${level}"}` +
            "\n",
        );
        f.parentSession.emit("config_applied", undefined);
      });
    };
    f.parent.setAgentEffort(f.parentAgent.id, "high");
    settleRpc();
    await vi.waitFor(() => expect(f.upd.at(-1)).toMatchObject({ forkableSessionId: f.sessionId }));
    expect(forkableOf(f)).toBe(f.sessionId);
  });
});
