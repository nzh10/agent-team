import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectManager } from "../../src/project/manager";
import { workspaceCallbacks } from "./helpers/workspace-fixture";
import { ReportJournalStore } from "../../src/project/report-journal";
import { localPiBinary } from "../local-pi";
import { Server } from "../../src/server/server";
import { PiSession } from "../../src/session/pi";
import { formatReportMarker } from "../../src/session/types";
import type {
  DispatchAttempt,
  PromptEnvelope,
  SendHooks,
  SendReceipt,
} from "../../src/session/types";
import {
  loadAll,
  saveIndex,
  saveWorkspace,
  loadWorkspaceMessages,
} from "../../src/workspace/state";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { setupProjects, tick } from "./projectHarness";
import { createTaskAndStartWorker } from "./helpers/project-worker";
import { deferred } from "./helpers/async";
import { checkoutGitEnv } from "./helpers/checkout-git";
import { writeJsonl } from "./helpers/subagent-artifacts";

const objective = "core/modules";
const callId = "worker-tool-call-1";

const closeRestoredManagers = new Set<() => void>();
afterEach(() => {
  for (const close of closeRestoredManagers) close();
  closeRestoredManagers.clear();
});

async function reportFixture() {
  const f = setupProjects();
  let manager = f.manager;
  let online = true;
  f.host.isLeadOnline = () => online;
  const save = (w: Workspace) => {
    saveWorkspace(f.base, w.getState(), w.takeChanged());
    saveIndex(f.base, [...f.workspaces.keys()]);
    f.host.history.changed();
  };
  f.host.saveWorkspaceNow = save;
  const { lead, project } = f.create("journal");
  const worker = await createTaskAndStartWorker(f, lead, { title: "worker", task: "implement" });
  const initialInput = worker.lastDelivered()[0].input.id;
  const projectDir = path.join(f.base, "projects", project.id);
  const inboxFile = path.join(projectDir, "inbox.json");
  const journal = () => new ReportJournalStore().load(projectDir);
  const firstReport = () => journal()[0];
  const storedLeadMessage = (id: string) =>
    loadWorkspaceMessages(f.base, lead.id).find((message) => message.id === id);
  const restart = () => {
    for (const w of f.workspaces.values()) void w.dispose();
    f.workspaces.clear();
    manager.close();
    manager = new ProjectManager(f.base, f.host);
    const callbacks = (id: string): WorkspaceCallbacks => ({
      ...workspaceCallbacks,
      onSaveNow: () => save(f.workspaces.get(id)!),
      canDispatch: (w) => manager.get(w.projectLink!.projectId)?.status === "active",
      onReportDeliveryState: (reportId, state, meta) =>
        manager.mirrorReportDelivery(f.workspaces.get(id)!, reportId, state, meta),
    });
    for (const state of loadAll(f.base)) {
      const w = Workspace.fromState(state, f.registry, callbacks(state.id));
      f.workspaces.set(w.id, w);
      for (const entry of w.agents.values()) entry.session.setPanelTools?.(manager.toolsFor(w));
    }
    const leadAfter = f.workspaces.get(lead.id)!;
    const restoredManager = manager;
    return {
      manager: restoredManager,
      lead: leadAfter,
      worker: f.workspaces.get(worker.id)!,
      drain: (dispatch?: boolean) => restoredManager.drainInbox(project.id, dispatch),
      removeLeadAgent: (agentId = leadAfter.resolveAgent()!.info.id) => {
        leadAfter.removeAgent(agentId);
        save(leadAfter);
      },
      addSuccessor: () => {
        leadAfter.addAgent("successor", "test", "", "", { backend: "codex" });
        restoredManager.leadAgentsChanged(leadAfter);
      },
      get session() {
        return f.session(leadAfter);
      },
    };
  };
  const call = (w: Workspace, name: string, args: Record<string, unknown> = {}, id?: string) =>
    f
      .session(w)
      .panelTools!.tools.find((tool) => tool.name === name)!
      .handler(args, undefined, id);
  const finish = (w = worker) =>
    call(w, "finish_task", { summary: "done", progress: "frozen context" }, callId);
  const finishOffline = () => {
    online = false;
    return finish();
  };
  const restartOnline = () => {
    const next = restart();
    online = true;
    return next;
  };
  const stageQueuedReport = async () => {
    await finishOffline();
    const next = restartOnline();
    await next.drain(false);
    return next;
  };
  closeRestoredManagers.add(() => manager.close());
  save(lead);
  save(worker);
  return {
    ...f,
    lead,
    worker,
    project,
    initialInput,
    finishOffline,
    restartOnline,
    stageQueuedReport,
    inboxFile,
    journal,
    firstReport,
    storedLeadMessage,
    storedWorkspace: (w: Workspace) => loadAll(f.base).find((state) => state.id === w.id)!,
    restart,
    call,
    finish,
    save,
  };
}

function attempt(envelope: PromptEnvelope): DispatchAttempt {
  return {
    inputId: envelope.inputId,
    reportId: envelope.reportId,
    generation: 1,
    beforeLeafId: null,
    beforeEntryCount: 0,
    startedAt: 100,
  };
}

describe("Project v2", () => {
  it("keeps null roots separate and exposes versioned notes only to allowed roles", async () => {
    const f = setupProjects();
    const a = f.manager.create("first", null, undefined, f.root);
    const b = f.manager.create("second", null, undefined, f.root);
    const lead = f.workspaces.get(a.leadWorkspaceId!)!;
    const other = f.workspaces.get(b.leadWorkspaceId!)!;
    expect(a).toMatchObject({
      schemaVersion: 2,
      root: null,
      status: "active",
      lead: { hostId: "local", workspaceId: lead.id },
    });
    expect(a.id).not.toBe(b.id);
    expect(f.session(lead).panelTools!.instructions).toContain("no Git repository");
    expect(await f.call(lead, "project_status")).toContain("No Git repository");
    const args = { slug: "design", content: "contents", expected_version: null };
    const written = JSON.parse(await f.call(lead, "write_note", args)) as { version: string };
    expect(written.version).toHaveLength(16);
    expect(await f.call(other, "read_note")).toBe("[]");
    await expect(f.call(lead, "write_note", args)).rejects.toThrow(/version conflict/);
    await expect(f.call(lead, "write_note", { ...args, slug: "../escape" })).rejects.toThrow(
      /slug/,
    );
    await f.call(lead, "start_session", { title: "worker", cwd: ".", task: "read notes" });
    await f.call(lead, "start_session", {
      title: "isolated",
      cwd: ".",
      task: "do not read notes",
      isolated: true,
    });
    const [worker, isolated] = f.workers();
    const names = (w: Workspace) => f.session(w).panelTools!.tools.map((t) => t.name);
    expect(names(worker)).toContain("write_note");
    expect(
      names(isolated).filter((name) => name.endsWith("note") || name.endsWith("notes")),
    ).toEqual([]);
    f.manager.setReporting(worker.id, false);
    expect(names(worker)).toEqual(expect.arrayContaining(["read_note"]));
    expect(names(worker)).not.toContain("write_note");
    await f.manager.sealProject(a.id, "complete");
    await expect(
      f.call(lead, "write_note", { ...args, expected_version: written.version }),
    ).rejects.toThrow(/sealed/);
    expect(await f.call(lead, "read_note", { slug: "design" })).toContain("contents");
  });
});

describe("Report outbox crash boundaries", () => {
  it("1: no ACK or dirty board before the first journal commit; same callId can retry", async () => {
    const f = await reportFixture();
    const append = vi.spyOn(ReportJournalStore.prototype, "append").mockImplementationOnce(() => {
      throw new Error("crash before rename");
    });
    try {
      await expect(f.finish()).rejects.toThrow("before rename");
      expect(fs.existsSync(f.inboxFile)).toBe(false);
      expect(f.objectives()[0].tasks[0].state).toBe("doing");
      expect(f.worker.lastDelivered()[0].answered).toBe(false);
      await f.finishOffline();
      await f.finish();
      expect(f.journal()).toHaveLength(1);
      expect(f.firstReport().callId).toBe(callId);
    } finally {
      append.mockRestore();
    }
  });

  it("2: journal alone survives an offline ACK and replays without the worker retrying", async () => {
    const f = await reportFixture();
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: f.worker.cwd,
        env: checkoutGitEnv(f.base),
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    const commit = (message: string) => {
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        message,
      );
      return git("rev-parse", "--short=9", "HEAD");
    };
    const reportCommit = commit("before report");
    await expect(f.finishOffline()).resolves.toContain("offline");
    expect(f.firstReport()).toMatchObject({
      boardState: "pending",
      leadDelivery: { state: "pending" },
    });
    expect(f.objectives()[0].tasks[0].state).toBe("doing");
    expect(commit("after report")).not.toBe(reportCommit);
    const next = f.restartOnline();
    await next.drain();
    expect(f.firstReport()).toMatchObject({
      boardState: "applied",
      leadDelivery: { state: "sent_to_pi" },
    });
    expect(next.manager.list()[0].objectives[0]).toMatchObject({
      context: "frozen context",
      contextCommit: reportCommit,
      contextWritten: f.firstReport().createdAt,
      tasks: [{ state: "review" }],
    });
    expect(next.worker.lastDelivered()[0].answered).toBe(true);
    expect(next.session.sent).toHaveLength(1);
  });

  it("3: replay after board mutation does not consume later tasks, contexts, or lead inputs", async () => {
    const f = await reportFixture();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const update = vi
      .spyOn(ReportJournalStore.prototype, "updateBoardState")
      .mockImplementationOnce(() => {
        throw new Error("crash after board writes");
      });
    try {
      await f.finish();
      expect(f.firstReport().boardState).toBe("pending");
      expect(f.worker.lastDelivered()[0]).toMatchObject({ answered: true });
      expect(f.objectives()[0].tasks[0].state).toBe("review");
      await f.call(f.lead, "write_item", {
        action: "add",
        objective_id: objective,
        tasks: ["new task"],
      });
      await f.call(f.worker, "write_item", {
        action: "update",
        objective_id: objective,
        item_id: "t2",
        task_state: "doing",
      });
      expect(f.objectives()[0].tasks[1].session).toBe(f.worker.id);
      await f.call(f.lead, "write_objective", { objective_id: objective, progress: "new context" });
      f.endTurn(f.worker);
      f.worker.deliver(
        "new input",
        { workspaceId: f.lead.id, name: "lead", role: "lead" },
        "new input",
      );
      await Promise.resolve();
      f.save(f.worker);
      const next = f.restart();
      await next.drain();
      expect(next.worker.lastDelivered()[0]).toMatchObject({
        input: { content: "new input" },
        answered: false,
      });
      expect(next.manager.list()[0].objectives[0]).toMatchObject({
        context: "new context",
        tasks: [{ state: "review" }, { state: "doing" }],
      });
      expect(next.session.sent).toHaveLength(1);
    } finally {
      update.mockRestore();
      quiet.mockRestore();
    }
  });

  it("uses the durable queue when the journal mirror of enqueue was lost", async () => {
    const f = await reportFixture();
    await f.finishOffline();
    const next = f.restartOnline();
    const update = vi
      .spyOn(ReportJournalStore.prototype, "updateLeadDelivery")
      .mockImplementationOnce(() => {
        throw new Error("crash after history enqueue");
      });
    try {
      await expect(next.drain(false)).rejects.toThrow("crash after history enqueue");
    } finally {
      update.mockRestore();
    }
    const pending = f.firstReport();
    expect(pending.leadDelivery.state).toBe("pending");
    expect(f.storedLeadMessage(pending.leadMessageId)?.status).toBe("queued");
    const recovered = f.restart();
    await recovered.drain();
    await recovered.drain();
    expect(recovered.lead.messages.filter((m) => m.id === pending.leadMessageId)).toHaveLength(1);
    expect(recovered.session.sent).toHaveLength(1);
  });

  it("lets a successor send once after verified rejection, never after an uncertain write", async () => {
    for (const outcome of ["rejected", "lost rejection mirror", "uncertain"]) {
      const rejected = outcome !== "uncertain";
      const f = await reportFixture();
      const before = await f.stageQueuedReport();
      const report = f.firstReport();
      const receipt = deferred<SendReceipt>();
      Object.assign(before.session, {
        send: (envelope: PromptEnvelope, hooks: SendHooks) => {
          hooks.onBeforeWrite?.(attempt(envelope));
          return receipt.promise;
        },
      });
      const oldAgent = before.lead.resolveAgent()!.info.id;
      before.lead.dequeueNext(oldAgent);
      expect(f.firstReport().leadDelivery.state).toBe("dispatching");
      before.removeLeadAgent(oldAgent);
      if (rejected) {
        // Lose just the next journal mirror; the queue still flushes the rejection to SQLite.
        const lostMirror = outcome === "lost rejection mirror";
        if (lostMirror)
          vi.spyOn(before.manager, "mirrorReportDelivery").mockImplementationOnce(() => {});
        receipt.resolve({ disposition: "rejected", retryable: true });
        await vi.waitFor(() =>
          expect(f.storedLeadMessage(report.leadMessageId)?.status).toBe("queued"),
        );
        expect(f.firstReport().leadDelivery.state).toBe(lostMirror ? "dispatching" : "enqueued");
      }
      const after = f.restart();
      after.addSuccessor();
      await vi.waitFor(() =>
        expect(after.lead.findMessage(report.leadMessageId)?.status).toBe(
          rejected ? "done" : "outcome_unknown",
        ),
      );
      expect(after.session.sent).toHaveLength(rejected ? 1 : 0);
    }
  });

  it("does not drain a stale queue row when the durable journal already records an uncertain outcome", async () => {
    const f = await reportFixture();
    await f.stageQueuedReport();
    const report = f.firstReport();
    const journal = new ReportJournalStore();
    journal.load(path.dirname(f.inboxFile));
    journal.updateLeadDelivery(report.reportId, { state: "outcome_unknown" });
    const after = f.restart();
    await after.drain();
    expect(after.session.sent).toHaveLength(0);
    expect(after.lead.findMessage(report.leadMessageId)?.status).toBe("outcome_unknown");
  });

  it("does not let recovery of a removed Lead settle the successor's in-flight dispatch", async () => {
    const f = await reportFixture();
    const { lead, manager, session } = await f.stageQueuedReport();
    const report = f.firstReport();
    const original = lead.resolveAgent()!.info.id;
    let receipt!: ReturnType<typeof deferred<SendReceipt>>;
    let stopped!: ReturnType<typeof deferred<void>>;
    vi.spyOn(f.registry.get("local")!, "destroySession").mockImplementationOnce(() => {
      stopped = deferred();
      return stopped.promise;
    });
    Object.assign(session, {
      send(envelope: PromptEnvelope, hooks: SendHooks) {
        hooks.onBeforeWrite?.(attempt(envelope));
        receipt = deferred<SendReceipt>();
        return receipt.promise;
      },
    });
    const successor = lead.addAgent("successor", "test", "", "", { backend: "codex" });
    const started = deferred<void>();
    Object.assign(lead.agents.get(successor.id)!.session, {
      send(envelope: PromptEnvelope, hooks: SendHooks) {
        hooks.onBeforeWrite?.(attempt(envelope));
        started.resolve();
        return new Promise<SendReceipt>(() => {});
      },
    });
    lead.dequeueNext(original);
    lead.removeAgent(original);
    f.save(lead);
    const recovering = manager.drainInbox(f.project.id);
    await tick();
    receipt.resolve({ disposition: "rejected" });
    await started.promise;
    stopped.resolve();
    await recovering;
    expect(lead.findMessage(report.leadMessageId)).toMatchObject({
      status: "dispatching",
      queuedFor: successor.id,
    });
    expect(f.firstReport().leadDelivery.state).toBe("dispatching");
  });

  it("leaves the next report queued if the Lead goes offline during inbox recovery", async () => {
    const f = await reportFixture();
    await f.finishOffline();
    await f.call(f.worker, "report_progress", { text: "later report" });
    const before = f.restartOnline();
    await before.drain(false);
    const [first, later] = f.journal();
    Object.assign(before.session, {
      send(envelope: PromptEnvelope, hooks: SendHooks) {
        hooks.onBeforeWrite?.(attempt(envelope));
        return new Promise<SendReceipt>(() => {});
      },
    });
    before.lead.dequeueNext(before.lead.resolveAgent()!.info.id);
    const next = f.restart();
    const started = deferred();
    const release = deferred();
    const recover = next.lead.recoverDispatchingReport.bind(next.lead);
    const probe = vi
      .spyOn(next.lead, "recoverDispatchingReport")
      .mockImplementationOnce(async (...args) => {
        started.resolve();
        await release.promise;
        await recover(...args);
      });
    const draining = next.drain();
    await Promise.race([started.promise, draining]);
    f.host.isLeadOnline = () => false;
    release.resolve();
    await draining;
    expect(probe).toHaveBeenCalledOnce();
    expect(next.lead.findMessage(first.leadMessageId)?.status).toBe("outcome_unknown");
    expect(next.lead.findMessage(later.leadMessageId)?.status).toBe("queued");
    expect(next.session.sent).toEqual([]);

    f.host.isLeadOnline = () => true;
    await next.drain();
    expect(next.session.sent).toEqual([expect.stringContaining("later report")]);
  });

  it("does not replay a durable write claim when the inbox mirror was lost", async () => {
    const f = await reportFixture();
    const next = await f.stageQueuedReport();
    const report = f.firstReport();
    const msg = next.lead.findMessage(report.leadMessageId)!;
    const update = vi
      .spyOn(ReportJournalStore.prototype, "updateLeadDelivery")
      .mockImplementationOnce(() => {
        throw new Error("crash before inbox mirror");
      });
    const write = vi.fn();
    Object.assign(next.session, {
      send: async (envelope: PromptEnvelope, hooks: SendHooks) => {
        try {
          hooks.onBeforeWrite?.(attempt(envelope));
          write();
        } catch {
          // The process is lost before it can report a receipt or error.
        }
        return new Promise<SendReceipt>(() => {});
      },
    });
    next.lead.dequeueNext(msg.queuedFor!);
    update.mockRestore();
    expect(write).not.toHaveBeenCalled();
    expect(f.storedLeadMessage(msg.id)?.status).toBe("dispatching");
    expect(f.firstReport().leadDelivery.state).toBe("enqueued");
    const recovered = f.restart();
    await recovered.drain();
    expect(f.firstReport().leadDelivery.state).toBe("outcome_unknown");
    expect(f.storedLeadMessage(msg.id)?.status).toBe("outcome_unknown");
    expect(recovered.session.sent).toEqual([]);
  });

  it.skipIf(!localPiBinary).each(["unique marker", "handled extension"])(
    "5b/5c: actual Pi recovery of a first %s",
    async (kind) => {
      const f = await reportFixture();
      const host = f.registry.get("local")!;
      const restore = host.restoreSession.bind(host);
      const live: PiSession[] = [];
      let server: Server | undefined;
      const wrap = vi.spyOn(host, "restoreSession").mockImplementation((agentId, state) => {
        if (state.config.backend !== "pi") return restore(agentId, state);
        const pi = PiSession.fromState(state);
        live.push(pi);
        return pi;
      });
      try {
        const positive = kind === "unique marker";
        const staged = await f.stageQueuedReport();
        const report = f.firstReport();
        const home = path.join(f.base, "pi-home");
        const sessions = path.join(f.base, "logs", "pi-sessions");
        fs.mkdirSync(home);
        fs.mkdirSync(sessions, { recursive: true });
        fs.writeFileSync(path.join(home, "settings.json"), '{"packages":[]}');
        const count = path.join(f.base, "input-side-effect");
        const extension = path.join(f.base, "consume.mjs");
        fs.writeFileSync(
          extension,
          `import fs from "node:fs";
export default (pi) => {
  pi.on("input", (event) => {
    if (!event.text.includes("[agent-team:report:")) return;
    fs.appendFileSync(${JSON.stringify(count)}, "handled\\n");
    return { action: "handled" };
  });
};`,
        );
        const state = staged.lead.getState();
        const agent = state.agents[0].session;
        agent.config = {
          ...agent.config,
          backend: "pi",
          model: undefined,
          piBinary: localPiBinary,
          piAgentDir: home,
          piSessionDir: sessions,
          piArgs: ["-e", extension],
        };
        if (positive) {
          agent.sessionId = randomUUID();
          const file = path.join(sessions, "first.jsonl");
          const timestamp = new Date().toISOString();
          const msg = state.messages!.find((message) => message.id === report.leadMessageId)!;
          msg.status = "dispatching";
          msg.dispatchAttempt = {
            ...attempt(msg.queuedEnvelope!),
            piSession: { file, id: agent.sessionId },
          };
          agent.sessionFile = file;
          writeJsonl(file, [
            {
              type: "session",
              version: 3,
              id: agent.sessionId,
              timestamp,
              cwd: staged.lead.normalizedCwd,
            },
            {
              type: "message",
              id: "first-leaf",
              parentId: null,
              timestamp,
              message: {
                role: "user",
                content: [{ type: "text", text: formatReportMarker(report.reportId) }],
                timestamp: Date.now(),
              },
            },
          ]);
        }
        saveWorkspace(f.base, state);
        if (!positive) {
          const running = f.restart();
          const sawReceipt = deferred<string | undefined>();
          const pi = live.at(-1)!;
          const send = pi.send.bind(pi);
          vi.spyOn(pi, "send").mockImplementation(async (envelope, hooks) => {
            try {
              const receipt = await send(envelope, hooks);
              sawReceipt.resolve(receipt.disposition);
            } catch (error) {
              sawReceipt.reject(error as Error);
              throw error;
            }
            // Model loss of the Hub before it can record the real handled receipt.
            return new Promise(() => {});
          });
          const timer = setTimeout(() => sawReceipt.reject(new Error("receipt timed out")), 15_000);
          try {
            const [, disposition] = await Promise.all([running.drain(), sawReceipt.promise]);
            expect(disposition).toBe("handled");
          } finally {
            clearTimeout(timer);
          }
          expect(f.firstReport().leadDelivery.state).toBe("dispatching");
          expect(fs.readFileSync(count, "utf8")).toBe("handled\n");
          await pi.dispose();
        }
        const before = f.storedWorkspace(staged.lead);
        const sessionBefore = before.agents[0].session;
        expect(sessionBefore.sessionId).toBeTruthy();
        expect(before.messages!.some((m) => m.status === "queued")).toBe(false);
        fs.writeFileSync(path.join(f.base, "config.toml"), "[pi]\nenabled = false\n");
        const send = vi.spyOn(PiSession.prototype, "send");
        server = new Server(0, f.base, f.base);
        await server.listening;
        expect(send).not.toHaveBeenCalled();
        send.mockRestore();
        const recovered = server["registry"].root(staged.lead.id)!;
        const pi = recovered.resolveAgent()!.session as PiSession;
        expect(pi.sessionId).toBe(sessionBefore.sessionId);
        expect(f.firstReport().leadDelivery.state).toBe(
          positive ? "sent_to_pi" : "outcome_unknown",
        );
        expect(recovered.findMessage(report.leadMessageId)?.status).toBe(
          positive ? "done" : "outcome_unknown",
        );
        if (positive) {
          const expected = {
            sessionFile: path.join(sessions, "first.jsonl"),
            sessionId: sessionBefore.sessionId,
          };
          expect(pi.getState()).toMatchObject(expected);
          expect(f.storedWorkspace(recovered).agents[0].session).toMatchObject(expected);
        } else expect(fs.readFileSync(count, "utf8")).toBe("handled\n");
      } finally {
        wrap.mockRestore();
        await server?.close();
        await Promise.allSettled(live.map((pi) => pi.dispose()));
      }
    },
    30_000,
  );

  it("preserves a preflight failure after restart without retrying it", async () => {
    const f = await reportFixture();
    await f.finishOffline();
    const next = f.restartOnline();
    const send = vi.spyOn(next.session, "send").mockRejectedValue(new Error("preflight failure"));
    await next.drain();
    await vi.waitFor(() => expect(f.firstReport().leadDelivery.state).toBe("error"));
    expect(send).toHaveBeenCalledOnce();
    const recovered = f.restart();
    await recovered.drain();
    expect(recovered.session.sent).toEqual([]);
    expect(recovered.lead.findMessage(f.firstReport().leadMessageId)?.status).toBe("error");
  });

  it("6: persists the seal fence before stopping sessions and rejects concurrent new board writes and reports", async () => {
    const f = await reportFixture();
    const next = f.restart();
    const blocked = deferred<void>();
    const destroy = vi
      .spyOn(f.registry.get("local")!, "destroySession")
      .mockReturnValueOnce(blocked.promise);
    const seal = next.manager.sealProject(f.project.id, "done");
    const board = expect(
      f.call(next.lead, "write_objective", { objective_id: objective, progress: "late" }),
    ).rejects.toThrow(/sealed/);
    const report = expect(f.finish(next.worker)).rejects.toThrow(/sealed/);
    await vi.waitFor(() => expect(next.manager.get(f.project.id)?.status).toBe("sealed"));
    const manifest = path.join(path.dirname(f.inboxFile), "project.json");
    expect(JSON.parse(fs.readFileSync(manifest, "utf8"))).toMatchObject({
      status: "sealed",
      sealedReason: "done",
    });
    blocked.resolve();
    await Promise.all([seal, board, report]);
    destroy.mockRestore();
    expect(fs.existsSync(f.inboxFile)).toBe(false);
  });
});
