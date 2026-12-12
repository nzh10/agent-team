import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AsideHub } from "../../src/server/aside-hub";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { WsMessageRouter } from "../../src/server/ws-router";
import type { HostSessionHandle } from "../../src/session/handle";
import { createPiBranchedSession, resolvePiForkLeaf } from "../../src/session/pi-storage";
import type { PromptEnvelope as PE } from "../../src/session/types";
import { yaatLayout } from "../../src/storage/layout";
import {
  buildAsidePrompt,
  formatAsideTranscriptForHandoff,
} from "../../src/workspace/aside-context";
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
function piMsgEntry(
  id: string,
  parentId: string | null,
  role: string,
  text: string,
  extra: { timestamp?: string; stopReason?: string } = {},
) {
  const message = {
    role,
    content: text ? [{ type: "text", text }] : [],
    ...(extra.stopReason ? { stopReason: extra.stopReason } : {}),
  };
  return {
    type: "message",
    id,
    parentId,
    timestamp: extra.timestamp ?? TS0,
    message,
  } as unknown as Parameters<typeof resolvePiForkLeaf>[0][number];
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
  const out: Array<Record<string, unknown>> = [];
  const broadcastUI = vi.fn((frame: unknown) => out.push(frame as Record<string, unknown>));
  const residencyStub = { load: () => true, schedule: vi.fn(), flush: vi.fn(), saveIndex: vi.fn() };
  const callbacks: WorkspaceCallbacks = { ...workspaceCallbacks };
  const parentCwd = tempDir("yaat-aside-fork-cwd-");
  const parent = new Workspace(WS_PARENT, "Main", "proj", host.id, parentCwd, hosts, callbacks);
  registry.add(parent);
  const lowCfg = { backend: "pi", effort: "low" } as never;
  const parentAgent = parent.addAgent("Main", "mock/test", "a", "#111", lowCfg, undefined, QUIET);
  const sessionId = "parent-session";
  const seedDir = tempDir("yaat-aside-fork-parent-");
  const seed = [piMsgEntry("u1", null, "user", "q"), piMsgEntry("a1", "u1", "assistant", "anchor")];
  const sessionFile = writePiSessionFile(seedDir, sessionId, parent.cwd, seed);
  const parentSession = sessions.get(parentAgent.id)!;
  Object.assign(parentSession, { sessionId, sessionFile });
  parent.messages.push(testMsg(ANCHOR, "anchor", 1, { agentId: parentAgent.id }));
  const anchorMsg = parent.findMessage(ANCHOR)!;
  Object.assign(anchorMsg, { status: "done", model: "mock/test" });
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
  return { ...core, ...rest, broadcasts: out };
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
    expect(records[0].yaatForkSourceId).toBe("src-session");
    expect(records.slice(1).map((r) => r.id)).toEqual(["u1", "a1"]);
    const e2 = linear();
    e2.push(piMsgEntry("u2b", "a1", "user", "q"), piMsgEntry("a2b", "u2b", "assistant", "a"));
    expect(branch(e2, "a2").records[0].yaatForkSourceId).toBeUndefined();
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
    // Legacy persisted piForkAnchor on disk is still stripped from wire messages.
    const withLegacy = {
      ...f.anchorMsg,
      piForkAnchor: { sessionId: f.sessionId, sessionFile: f.sessionFile, leafId: "a1" },
    } as Message;
    expect("piForkAnchor" in wireMessage(withLegacy)).toBe(false);
    expect(f.parent.agentInfo(entryOf(f)).backend).toBe("pi");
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
      testMsg("m-later", "later answer", 2, { agentId: f.parentAgent.id, model: "mock/test" }),
      testMsg("m-post-compact", "post-compaction answer", 3, {
        agentId: f.parentAgent.id,
        model: "mock/test",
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
  it("forks unprompted custom_message wakeups, multi-step toolUse replies, duplicate text turns, and replies after a mid-session model switch directly from JSONL", async () => {
    const f = makeForkFamily();
    const t1 = "2026-12-10T06:00:00.000Z";
    const t2 = "2026-12-10T06:10:00.000Z";
    const t3 = "2026-12-10T06:20:00.000Z";
    const extraEntries = [
      // Multi-step reply (toolUse + toolResult + stop)
      piMsgEntry("u2", "a1", "user", "run check", { timestamp: t1 }),
      piMsgEntry("a2-step1", "u2", "assistant", "Running check now.", {
        timestamp: t1,
        stopReason: "toolUse",
      }),
      piMsgEntry("tr2", "a2-step1", "toolResult", "ok", { timestamp: t1 }),
      piMsgEntry("a2-stop", "tr2", "assistant", "All checks passed.", {
        timestamp: t1,
        stopReason: "stop",
      }),
      // Unprompted subagent-notify wakeup (custom_message)
      {
        type: "custom_message",
        id: "cm-wake",
        parentId: "a2-stop",
        timestamp: t2,
        customType: "subagent-notify",
        content: "Background task completed",
      },
      piMsgEntry("a-wake", "cm-wake", "assistant", "Wakeup summary ready.", {
        timestamp: t2,
        stopReason: "stop",
      }),
      // Duplicate identical reply ("OK") twice
      piMsgEntry("u3", "a-wake", "user", "confirm 1", { timestamp: t2 }),
      piMsgEntry("a-ok-1", "u3", "assistant", "OK", { timestamp: t2, stopReason: "stop" }),
      piMsgEntry("u4", "a-ok-1", "user", "confirm 2", { timestamp: t3 }),
      piMsgEntry("a-ok-2", "u4", "assistant", "OK", { timestamp: t3, stopReason: "stop" }),
    ];
    fs.appendFileSync(f.sessionFile, extraEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    f.parent.messages.push(
      testMsg("m-multi", "Running check now.All checks passed.", Date.parse(t1) - 1000, {
        agentId: f.parentAgent.id,
        model: "mock/old-model",
      }),
      testMsg("m-wake", "Wakeup summary ready.", Date.parse(t2) - 1000, {
        agentId: f.parentAgent.id,
      }),
      testMsg("m-ok-1", "OK", Date.parse(t2) - 500, { agentId: f.parentAgent.id }),
      testMsg("m-ok-2", "OK", Date.parse(t3) - 500, { agentId: f.parentAgent.id }),
    );

    // 1. Multi-step reply after model switch (anchorMsg.model !== current agent model) forks cleanly.
    const { aside: multiAside } = await f.hub.sendAside({
      parentWorkspaceId: WS_PARENT,
      anchorMessageId: "m-multi",
      content: "check multi",
      advisors: [f.forkSpec()],
    });
    const [multiAdv] = [...multiAside.agents.values()];
    expect(readPiFile(multiAdv.session.getState().sessionFile!)[0].yaatInheritedEndId).toBe(
      "a2-stop",
    );

    // 2. Unprompted subagent-notify wakeup reply forks cleanly without piForkAnchor.
    const { aside: wakeAside } = await f.hub.sendAside({
      parentWorkspaceId: WS_PARENT,
      anchorMessageId: "m-wake",
      content: "check wake",
      advisors: [f.forkSpec()],
    });
    const [wakeAdv] = [...wakeAside.agents.values()];
    expect(readPiFile(wakeAdv.session.getState().sessionFile!)[0].yaatInheritedEndId).toBe(
      "a-wake",
    );

    // 3. First of two identical "OK" replies resolves to a-ok-1 (not a-ok-2).
    const { aside: ok1Aside } = await f.hub.sendAside({
      parentWorkspaceId: WS_PARENT,
      anchorMessageId: "m-ok-1",
      content: "check first ok",
      advisors: [f.forkSpec()],
    });
    const [ok1Adv] = [...ok1Aside.agents.values()];
    expect(readPiFile(ok1Adv.session.getState().sessionFile!)[0].yaatInheritedEndId).toBe("a-ok-1");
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
    // Primary/lead model still fits in its dedicated 0/1 seat alongside 3 guests (total 4).
    await hub.inviteAdvisor(aside.id, advisorSpec("mock/test", { carryForward: false }));
    expect(aside.agents.size).toBe(4);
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
  const noSession: Setup = (f) => {
    f.parentSession.sessionId = null;
    f.parentSession.sessionFile = null;
  };
  const clearedAfter: Setup = (f) => {
    f.parent.messages.push(
      testMsg("m-clear", "a **Main** context cleared", 2, {
        kind: "system",
        agentId: f.parentAgent.id,
      }),
    );
  };
  const busyAuthor: Setup = (f) => (f.parentSession.isRunning = true);
  const queuedAuthor: Setup = (f) =>
    f.parent.messages.push(
      testMsg("m-q", "queued", 2, {
        kind: "user",
        queuedFor: f.parentAgent.id,
        status: "queued",
      }),
    );
  const missingReplyInJsonl: Setup = (f) => {
    f.anchorMsg.content = "reply not present in jsonl";
  };
  const abortedTurn: Setup = (f) => {
    writePiSessionFile(path.dirname(f.sessionFile), f.sessionId, f.parent.cwd, [
      piMsgEntry("u1", null, "user", "q"),
      piMsgEntry("a1", "u1", "assistant", "anchor", { stopReason: "aborted" }),
    ]);
  };
  const brokenLeaf: Setup = (f) => {
    writePiSessionFile(path.dirname(f.sessionFile), f.sessionId, f.parent.cwd, [
      piMsgEntry("b1", "ghost", "assistant", "anchor"),
    ]);
  };
  const otherModel: Advisors = (f) => [f.forkSpec({ model: "mock/other" })];
  const badMode: Advisors = (f) => [f.forkSpec({ contextMode: "sideways" as never })];
  const specOf = (extra: SpecExtra = {}) => advisorSpec("mock/test", extra);
  const dupFreshFirst: Advisors = () => [specOf(), specOf({ contextMode: "fork" })];
  const dupForkFirst: Advisors = () => [specOf({ contextMode: "fork" }), specOf()];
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
    ["no active Pi session", noSession, null, /active Pi session/, null],
    ["cleared context after anchor", clearedAfter, null, /before context was cleared/, null],
    ["reply missing from JSONL", missingReplyInJsonl, null, /not found in the author's Pi/, null],
    ["aborted turn in JSONL", abortedTurn, null, /not found in the author's Pi/, null],
    ["broken leaf chain", brokenLeaf, null, /broken/, null],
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
  it("emits aside_result immediately on admission without waiting for slow cold session startup", async () => {
    const f = makeForkFamily();
    let releaseSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      const origCreate = f.host.createSession.bind(f.host);
      f.host.createSession = (...args) => {
        const s = origCreate(...args);
        const origSend = s.send.bind(s);
        s.send = async (input, hooks) => {
          resolve();
          await new Promise<void>((done) => {
            releaseSend = done;
          });
          return origSend(input, hooks);
        };
        return s;
      };
    });
    const { router, sendJson } = makeAsideRouter(f.registry, f.hub);
    frame(router, {
      type: "aside_send",
      content: "fast receipt",
      advisors: [advisorSpec("mock/test", { carryForward: false })],
      requestId: "fast-1",
    });
    await sendStarted;
    // aside_result MUST already have arrived while session.send is still blocked on cold startup.
    const result = await resultOf(sendJson, "fast-1");
    expect(result).toMatchObject({ ok: true, asideId: findAside(f)!.id });
    releaseSend();
  });
});
describe("resolvePiForkLeaf", () => {
  it("matches verbatim multi-step stream projection and never inherits a later identical reply", () => {
    const t0 = 1_796_880_000_000;
    const entries = [
      piMsgEntry("u1", null, "user", "q1", { timestamp: new Date(t0).toISOString() }),
      piMsgEntry("a1-1", "u1", "assistant", "Running.", {
        timestamp: new Date(t0 + 1_000).toISOString(),
        stopReason: "toolUse",
      }),
      piMsgEntry("tr1", "a1-1", "toolResult", "done", {
        timestamp: new Date(t0 + 2_000).toISOString(),
      }),
      piMsgEntry("a1-2", "tr1", "assistant", "Done.", {
        timestamp: new Date(t0 + 3_000).toISOString(),
        stopReason: "stop",
      }),
      piMsgEntry("u2", "a1-2", "user", "q2", { timestamp: new Date(t0 + 20_000).toISOString() }),
      piMsgEntry("a2", "u2", "assistant", "Running.Done.", {
        timestamp: new Date(t0 + 22_000).toISOString(),
        stopReason: "stop",
      }),
    ] as never;
    expect(
      resolvePiForkLeaf(
        entries,
        { content: "Running.Done.", timestamp: t0 },
        { nextTurnTimestamp: t0 + 20_000, anchorOrdinal: 0, totalMatchingReplies: 2 },
      ),
    ).toBe("a1-2");
    expect(
      resolvePiForkLeaf(
        entries,
        { content: "Running.Done.", timestamp: t0 + 20_000 },
        { anchorOrdinal: 1, totalMatchingReplies: 2 },
      ),
    ).toBe("a2");
    // Even with a single candidate, reject when it cannot be tied to the anchor timeline.
    const laterOnly = [
      piMsgEntry("u2", null, "user", "q2", { timestamp: new Date(t0 + 60_000).toISOString() }),
      piMsgEntry("a2", "u2", "assistant", "Running.Done.", {
        timestamp: new Date(t0 + 62_000).toISOString(),
        stopReason: "stop",
      }),
    ] as never;
    expect(() =>
      resolvePiForkLeaf(
        laterOnly,
        { content: "Running.Done.", timestamp: t0 },
        { nextTurnTimestamp: t0 + 20_000, anchorOrdinal: 0, totalMatchingReplies: 1 },
      ),
    ).toThrow(/timeline/);
  });

  it("resolves duplicate replies by exact order instead of reply-open time proximity", () => {
    const t0 = 1_796_880_000_000;
    const entries = [
      piMsgEntry("u1", null, "user", "q1", { timestamp: new Date(t0).toISOString() }),
      piMsgEntry("a1", "u1", "assistant", "OK", {
        timestamp: new Date(t0 + 5_000).toISOString(),
        stopReason: "stop",
      }),
      piMsgEntry("u2", "a1", "user", "q2", { timestamp: new Date(t0 + 60_000).toISOString() }),
      piMsgEntry("a2", "u2", "assistant", "OK", {
        timestamp: new Date(t0 + 65_000).toISOString(),
        stopReason: "stop",
      }),
      piMsgEntry("u3", "a2", "user", "q3", { timestamp: new Date(t0 + 66_000).toISOString() }),
      piMsgEntry("a3", "u3", "assistant", "OK", {
        timestamp: new Date(t0 + 96_000).toISOString(),
        stopReason: "stop",
      }),
    ] as never;
    expect(
      resolvePiForkLeaf(
        entries,
        { content: "OK", timestamp: t0 + 66_000 },
        { anchorOrdinal: 2, totalMatchingReplies: 3 },
      ),
    ).toBe("a3");
  });

  it("builds turns strictly along parentId ancestry and rejects sibling branch ambiguity", () => {
    const siblingSame = [
      piMsgEntry("u1", null, "user", "q"),
      piMsgEntry("a1", "u1", "assistant", "OK", { stopReason: "stop" }),
      piMsgEntry("a2", "u1", "assistant", "OK", { stopReason: "stop" }),
    ] as never;
    expect(() =>
      resolvePiForkLeaf(
        siblingSame,
        { content: "OK", timestamp: 1 },
        { anchorOrdinal: 0, totalMatchingReplies: 2 },
      ),
    ).toThrow(/ambiguous/);

    const siblingDistinct = [
      piMsgEntry("u1", null, "user", "q"),
      piMsgEntry("a1", "u1", "assistant", "Branch A", { stopReason: "stop" }),
      piMsgEntry("a2", "u1", "assistant", "Branch B", { stopReason: "stop" }),
    ] as never;
    expect(resolvePiForkLeaf(siblingDistinct, { content: "Branch A", timestamp: 1 })).toBe("a1");
    expect(resolvePiForkLeaf(siblingDistinct, { content: "Branch B", timestamp: 1 })).toBe("a2");
  });

  it("rejects /compact rows, interrupted replies, and hides private Pi file paths on read errors", async () => {
    const f = makeForkFamily();
    const thinkingEntry = {
      type: "message",
      id: "a-think",
      parentId: "a1",
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "internal reasoning" }],
        stopReason: "stop",
      },
    };
    const uThink = piMsgEntry("u-think", "a1", "user", "think only");
    thinkingEntry.parentId = "u-think";
    fs.appendFileSync(
      f.sessionFile,
      [uThink, thinkingEntry].map((e) => JSON.stringify(e)).join("\n") + "\n",
    );

    const thinkMsg = testMsg("m-think", "", 2, {
      agentId: f.parentAgent.id,
      events: [{ kind: "thinking", content: "internal reasoning" }],
    });
    const compactMsg = testMsg("m-compact", "", 3, {
      agentId: f.parentAgent.id,
      events: [{ kind: "compact", content: "Context compacted" }],
    });
    const interruptedMsg = testMsg("m-interrupted", "partial\n\n*\\[interrupted\\]*", 4, {
      agentId: f.parentAgent.id,
    });
    f.parent.messages.push(thinkMsg, compactMsg, interruptedMsg);

    // /compact row must be rejected even though an earlier thinking-only reply exists.
    await expect(
      f.hub.sendAside({
        parentWorkspaceId: WS_PARENT,
        anchorMessageId: "m-compact",
        content: "fork compact?",
        advisors: [f.forkSpec()],
      }),
    ).rejects.toThrow(/completed agent reply/);

    // Interrupted reply with escaped brackets must be rejected server-side.
    await expect(
      f.hub.sendAside({
        parentWorkspaceId: WS_PARENT,
        anchorMessageId: "m-interrupted",
        content: "fork interrupted?",
        advisors: [f.forkSpec()],
      }),
    ).rejects.toThrow(/uninterrupted/);

    // Genuine thinking-only reply still forks cleanly to a-think.
    const { aside: thinkAside } = await f.hub.sendAside({
      parentWorkspaceId: WS_PARENT,
      anchorMessageId: "m-think",
      content: "fork thinking?",
      advisors: [f.forkSpec()],
    });
    const [thinkAdv] = [...thinkAside.agents.values()];
    expect(readPiFile(thinkAdv.session.getState().sessionFile!)[0].yaatInheritedEndId).toBe(
      "a-think",
    );

    // Missing or malformed Pi JSONL must not leak the private filesystem path in the error.
    fs.appendFileSync(f.sessionFile, "{not-json\n");
    const errMalformed = await sendAside(f.hub, "fork malformed?", {
      advisors: [f.forkSpec()],
    }).catch((e: Error) => e.message);
    expect(errMalformed).toContain("missing or unreadable");
    expect(errMalformed).not.toContain(f.sessionFile);
    expect(errMalformed).not.toContain(path.dirname(f.sessionFile));

    fs.rmSync(f.sessionFile);
    const errMissing = await sendAside(f.hub, "fork missing?", {
      advisors: [f.forkSpec()],
    }).catch((e: Error) => e.message);
    expect(errMissing).toContain("missing or unreadable");
    expect(errMissing).not.toContain(f.sessionFile);
  });

  it("wires aside_send quotes from main chat and aside replies into prompt, forwardRef, and queued dispatch", async () => {
    const f = makeForkFamily();
    const t = trackAdvisors(f);
    const { router, sendJson } = makeAsideRouter(f.registry, f.hub);

    // Reject malformed quote payload cleanly via router.
    frame(router, {
      type: "aside_send",
      content: "bad quote",
      advisors: [advisorSpec("mock/test")],
      quote: { messageId: 123 },
      requestId: "q-bad",
    });
    expect(await resultOf(sendJson, "q-bad")).toMatchObject({
      ok: false,
      error: "Invalid aside quote",
    });

    // Quote a parent main-session message into a new aside.
    frame(router, {
      type: "aside_send",
      content: "Check this anchor",
      advisors: [advisorSpec("mock/test")],
      quote: {
        messageId: f.anchorMsg.id,
        workspaceId: WS_PARENT,
        agentId: f.parentAgent.id,
        content: "client-truncated",
      },
      requestId: "q-main",
    });
    const rMain = await resultOf(sendJson, "q-main");
    expect(rMain).toMatchObject({ ok: true });
    const aside = findAside(f)!;
    const [advId] = t.ids;
    const advSession = f.sessions.get(advId)!;
    expect(advSession.envelopes[0].text).toContain(
      `[Quoted from ${f.parentAgent.name} in main session]:\n${f.anchorMsg.content}`,
    );
    const firstUserMsg = aside.messages.find(
      (m) => m.kind === "user" && m.content === "Check this anchor",
    )!;
    expect(firstUserMsg.forwardRef).toMatchObject({
      messageId: f.anchorMsg.id,
      workspaceId: WS_PARENT,
      fromAgent: f.parentAgent.name,
      preview: f.anchorMsg.content,
    });

    // Seed an advisor reply, then quote that reply back inside the same aside.
    advSession.isRunning = false;
    const replyMsg = testMsg("r-adv-1", "Advisor detailed finding", 500, {
      agentId: advId,
      replyTo: firstUserMsg.id,
    });
    aside.messages.push(replyMsg);
    frame(router, {
      type: "aside_send",
      content: "Double-check that part",
      targetAgentIds: [advId],
      quote: {
        messageId: replyMsg.id,
        workspaceId: aside.id,
        asideId: aside.id,
        anchorMessageId: f.anchorMsg.id,
        agentId: advId,
        content: "stale preview",
      },
      requestId: "q-aside",
    });
    expect(await resultOf(sendJson, "q-aside")).toMatchObject({ ok: true, asideId: aside.id });
    expect(advSession.envelopes[1].text).toContain(
      `[Quoted from ${f.parentAgent.name}]:\nAdvisor detailed finding`,
    );
    const secondUserMsg = aside.messages.find(
      (m) => m.kind === "user" && m.content === "Double-check that part",
    )!;
    expect(secondUserMsg.forwardRef).toMatchObject({
      messageId: replyMsg.id,
      workspaceId: aside.id,
      asideId: aside.id,
      anchorMessageId: f.anchorMsg.id,
      fromAgent: f.parentAgent.name,
      preview: "Advisor detailed finding",
    });

    // Queued aside turn keeps `quote` so prepareAsideDispatch rebuilds the full quote block.
    advSession.isRunning = true;
    frame(router, {
      type: "aside_send",
      content: "Queued follow-up",
      targetAgentIds: [advId],
      quote: {
        messageId: replyMsg.id,
        workspaceId: aside.id,
        asideId: aside.id,
        anchorMessageId: f.anchorMsg.id,
        agentId: advId,
        content: "stale preview",
      },
      requestId: "q-queued",
    });
    expect(await resultOf(sendJson, "q-queued")).toMatchObject({ ok: true, asideId: aside.id });
    const queuedUserMsg = aside.messages.find(
      (m) => m.kind === "user" && m.content === "Queued follow-up",
    )!;
    expect(queuedUserMsg.status).toBe("queued");
    expect(queuedUserMsg.quote?.content).toBe("Advisor detailed finding");
    const rebuilt = f.hub.prepareAsideDispatch(aside, queuedUserMsg, {
      inputId: "q-rebuild",
      text: "placeholder",
    });
    expect(rebuilt.text).toContain(
      `[Quoted from ${f.parentAgent.name}]:\nAdvisor detailed finding`,
    );
    expect(rebuilt.text).toContain("Queued follow-up");
    advSession.isRunning = false;

    // Review P1 #1: Full quoted passage (>120 chars) survives immediate & queued settle,
    // is stripped on wire, and reaches later advisors + handoff transcripts intact after reload.
    const longQuote = `${"A".repeat(140)} SENTINEL_BEYOND_120`;
    const longMainMsg = testMsg("m-long", longQuote, 600, { agentId: f.parentAgent.id });
    f.parent.messages.push(longMainMsg);
    frame(router, {
      type: "aside_send",
      content: "Review long quote",
      targetAgentIds: [advId],
      quote: {
        messageId: longMainMsg.id,
        workspaceId: WS_PARENT,
        agentId: f.parentAgent.id,
        content: "short",
      },
      requestId: "q-long-imm",
    });
    expect(await resultOf(sendJson, "q-long-imm")).toMatchObject({ ok: true, asideId: aside.id });
    const longImmMsg = aside.messages.find(
      (m) => m.kind === "user" && m.content === "Review long quote",
    )!;
    expect(longImmMsg.asideQuote?.content).toContain("SENTINEL_BEYOND_120");
    expect("asideQuote" in wireMessage(longImmMsg)).toBe(false);
    // Settle the immediate turn as accepted, simulate persisted reload via JSON round-trip, and invite advisor B.
    longImmMsg.status = "done";
    const reloadedMessages = JSON.parse(JSON.stringify(aside.messages)) as Message[];
    const { agent: advB } = await f.hub.inviteAdvisor(aside.id, advisorSpec("mock/peer-a"));
    const agentMap = new Map<string, AgentInfo>(
      [...aside.agents.entries()].map(([id, entry]) => [id, entry.info]),
    );
    const laterPrompt = buildAsidePrompt({
      aside: aside.aside!,
      messages: reloadedMessages,
      agents: agentMap,
      targetAgentId: advB.id,
      userText: "Your take?",
    });
    expect(laterPrompt.prompt).toContain("SENTINEL_BEYOND_120");
    const handoff = formatAsideTranscriptForHandoff(aside.aside!, reloadedMessages, agentMap);
    expect(handoff).toContain("SENTINEL_BEYOND_120");

    // Queued long quote keeps asideQuote even after settling clears msg.quote.
    advSession.isRunning = true;
    frame(router, {
      type: "aside_send",
      content: "Queued long quote",
      targetAgentIds: [advId],
      quote: {
        messageId: longMainMsg.id,
        workspaceId: WS_PARENT,
        agentId: f.parentAgent.id,
        content: "short",
      },
      requestId: "q-long-q",
    });
    expect(await resultOf(sendJson, "q-long-q")).toMatchObject({ ok: true, asideId: aside.id });
    const longQueuedMsg = aside.messages.find(
      (m) => m.kind === "user" && m.content === "Queued long quote",
    )!;
    expect(longQueuedMsg.status).toBe("queued");
    expect(longQueuedMsg.asideQuote?.content).toContain("SENTINEL_BEYOND_120");
    advSession.isRunning = false;
    delete longQueuedMsg.quote;
    longQueuedMsg.status = "done";
    const postSettleReloaded = JSON.parse(JSON.stringify(aside.messages)) as Message[];
    const postSettlePrompt = buildAsidePrompt({
      aside: aside.aside!,
      messages: postSettleReloaded,
      agents: agentMap,
      targetAgentId: advB.id,
      userText: "After queued settle?",
    });
    expect(postSettlePrompt.prompt).toContain("Queued long quote");
    expect(postSettlePrompt.prompt).toContain("SENTINEL_BEYOND_120");
  });

  it("handles Pi auto-retries, verbatim whitespace branches, O(N) large linear logs, and path-free branch failures", async () => {
    // 1. Native Pi auto-retry inside a multi-step tool-use turn remains forkable.
    const retryEntries = [
      piMsgEntry("u1", null, "user", "check code"),
      piMsgEntry("a-tool", "u1", "assistant", "Checking...", { stopReason: "toolUse" }),
      piMsgEntry("tr1", "a-tool", "toolResult", "ok"),
      piMsgEntry("a-err", "tr1", "assistant", "", { stopReason: "error" }),
      piMsgEntry("a-final", "a-err", "assistant", "Done.", { stopReason: "stop" }),
    ];
    expect(resolvePiForkLeaf(retryEntries, { content: "Checking...Done.", timestamp: 1 })).toBe(
      "a-final",
    );

    // 2. Sibling branches differing only in indentation/line breaks match verbatim (not ambiguous).
    const wsEntries = [
      piMsgEntry("u1", null, "user", "format"),
      piMsgEntry("a-2sp", "u1", "assistant", "def f():\n  return 1", { stopReason: "stop" }),
      piMsgEntry("a-4sp", "u1", "assistant", "def f():\n    return 1", { stopReason: "stop" }),
    ];
    expect(resolvePiForkLeaf(wsEntries, { content: "def f():\n    return 1", timestamp: 1 })).toBe(
      "a-4sp",
    );
    expect(resolvePiForkLeaf(wsEntries, { content: "def f():\n  return 1", timestamp: 1 })).toBe(
      "a-2sp",
    );

    // 3. Large linear history (5,000 turns / 10,000 entries) resolves in O(N) without O(N^2) blowup.
    const largeEntries: ReturnType<typeof piMsgEntry>[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 5000; i++) {
      const uid = `u-${i}`;
      const aid = `a-${i}`;
      largeEntries.push(piMsgEntry(uid, prev, "user", `q ${i}`));
      largeEntries.push(piMsgEntry(aid, uid, "assistant", `answer ${i}`, { stopReason: "stop" }));
      prev = aid;
    }
    const startMs = Date.now();
    expect(resolvePiForkLeaf(largeEntries, { content: "answer 4999", timestamp: 1 })).toBe(
      "a-4999",
    );
    expect(Date.now() - startMs).toBeLessThan(1500);

    // 4. Branch destination filesystem failure returns a path-free error over WebSocket.
    const f = makeForkFamily();
    const layout = yaatLayout(f.instance);
    // Block the pi-sessions parent directory by replacing it with a regular file.
    const piSessionsRoot = path.dirname(layout.piSessionDir("ws-aside-any"));
    fs.rmSync(piSessionsRoot, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(piSessionsRoot), { recursive: true });
    fs.writeFileSync(piSessionsRoot, "not-a-directory");
    const { router, sendJson } = makeAsideRouter(f.registry, f.hub);
    frame(router, {
      type: "aside_send",
      content: "fork blocked",
      advisors: [f.forkSpec()],
      requestId: "fork-blocked",
    });
    const blockedRes = await resultOf(sendJson, "fork-blocked");
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.error).toContain("could not create branched Pi session");
    expect(blockedRes.error).not.toContain(f.instance);
    expect(blockedRes.error).not.toContain(piSessionsRoot);
  });
});
