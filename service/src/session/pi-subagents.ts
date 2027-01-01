import { samePathOrId, relativeUnder } from "../storage/path-identity";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as states from "../../../shared/subagent-status";
import { normalizeSubagentModel } from "../../../shared/models";
const isLive = states.isOutstandingSubagentStatus;
type Status = states.SubagentStatus;
import type { SessionState, StreamEvent, SubAgentInfo } from "./types";
import { optional, readBounded } from "../storage/regular";
import { childContext, childTokens, count, PiChildTrace } from "./pi-subagent-trace";

type Target = NonNullable<SessionState["asyncTasks"]>[number];
type Request = (method: string, params?: object) => Promise<unknown>;
import { childKey } from "./panel-dispatch";
import { row, rows, string, type Row } from "./lf-json";
const text = (v: unknown) => string(v) || undefined;
const DETACHED_SUMMARY = "Detached · running in background";

const human = (v: unknown) => {
  const value = text(v)?.trim();
  return value && value !== "[prompt redacted]" ? value : undefined;
};

type Seed = {
  label?: string;
  agent?: string;
  task?: string;
  context?: ReturnType<typeof childContext>;
};

function launchSeeds(args: Row, toolName?: string): Map<string, Seed> {
  const seeds = new Map<string, Seed>();
  const opts = row(args.options);
  const context = childContext(args.context, opts.context);
  if (context) seeds.set("", { context }); // Custom workflow keys are unknown at launch.
  const set = (id: string, data: Row) =>
    seeds.set(id, {
      label: human(data.label),
      agent: human(data.agent),
      task: human(data.task),
      context: childContext(context, data.context),
    });
  const tasks = rows(args.workflow === "parallel" ? row(args.args).tasks : args.tasks);
  const chain = rows(args.chain ?? opts.chain);
  let index = 0;
  const child = (key: string, data: Row) => {
    set(key, data);
    set(`step:${index++}`, data);
  };
  if (tasks.length) tasks.forEach((task, i) => child(`task-${i + 1}`, task));
  else if (chain.length)
    chain.forEach((step, i) => {
      const parallel = rows(step.parallel);
      if (parallel.length) parallel.forEach((task, j) => child(`step-${i + 1}-${j + 1}`, task));
      else child(`step-${i + 1}`, step);
    });
  else if (
    toolName !== "subagent_workflow" &&
    toolName !== "subagent_resume" &&
    !args.workflow &&
    human(args.agent)
  )
    set("step:0", args);
  return seeds;
}

const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

function splitModelThinking(model?: string): { model?: string; effort?: string } {
  if (!model) return {};
  const colon = model.lastIndexOf(":");
  if (colon <= 0) return { model };
  const suffix = model.slice(colon + 1);
  if (!THINKING_LEVELS.has(suffix)) return { model };
  return { model: model.slice(0, colon), effort: suffix };
}

const key = (run: string, child: string) =>
  `pi:${encodeURIComponent(run)}/${encodeURIComponent(child)}`;

function statusOf(value: unknown) {
  if (value === "pending") return "queued";
  if (value === "complete") return "completed";
  return states.isSubagentStatus(value) ? value : undefined;
}

type Card = {
  info: SubAgentInfo;
  since: number;
  foreground?: { callId: string; run: string; child: string };
  trace?: PiChildTrace;
  label?: string;
  sessionName?: string;
  // True until an authoritative final output arrives (tail snapshots can still be replaced).
  provisional?: boolean;
};

const parentStop = "Stopped with the parent turn (user Stop).";
type ToolOutcome = { userStop?: boolean; isError?: boolean; content?: string };

type CallMode = "ignore" | "launch" | "foreground";
type Run = {
  asyncDir: string;
  callId?: string;
  seeds?: Map<string, Seed>;
  restored?: boolean;
  observedDisk?: boolean;
};
type TerminalHint = { status: Status; output?: string; data: Row };

export class PiSubagents {
  private cards = new Map<string, Card>();
  private runs = new Map<string, Run>();
  private calls = new Map<string, CallMode>();
  private seeds = new Map<string, Map<string, Seed>>();
  private hints = new Map<string, Map<string, TerminalHint>>();
  // Unlike async runners these controls live only in this Pi process.
  private detached = new Map<string, { runId: string; metadataPath?: string }>();
  private active: Map<string, Target>;
  private dirty = false;
  private wantSnapshot = false;
  private wantRecover = false;
  private canTail = false;
  private recoverOwner?: string | null;
  private refreshing?: Promise<void>;
  closed = false;

  constructor(
    private emit: (event: StreamEvent) => void,
    private request: Request,
    targets: Target[] = [],
    private owner: () => string | null = () => null,
  ) {
    this.active = new Map(targets.map((t) => [t.taskId, t]));
    for (const { runId, asyncDir } of targets) this.runs.set(runId, { asyncDir, restored: true });
  }

  start(callId: string, args: Row, toolName?: string) {
    if (toolName === "subagent_workflow" && args.validate === true) {
      this.calls.set(callId, "ignore");
      return;
    }
    if ((!toolName || toolName === "subagent") && args.action != null && args.action !== "resume") {
      this.calls.set(callId, "ignore");
      return;
    }
    const foreground =
      args.async === false || args.foregroundOnly === true || args.clarify === true;
    this.calls.set(callId, foreground ? "foreground" : "launch");
    const seeds = launchSeeds(args, toolName);
    if (seeds.size) this.seeds.set(callId, seeds);
  }

  onAsyncStarted(started: { runId: string; asyncDir: string; toolCallId?: string }) {
    const prev = this.runs.get(started.runId);
    const callId = prev?.callId ?? started.toolCallId;
    const seeds = prev?.seeds ?? (callId ? this.seeds.get(callId) : undefined);
    this.runs.set(started.runId, {
      asyncDir: started.asyncDir,
      callId,
      seeds,
      observedDisk: prev && samePathOrId(prev.asyncDir, started.asyncDir) && prev.observedDisk,
    });
    if (started.toolCallId) this.calls.delete(started.toolCallId);
  }

  onAsyncComplete(completion: { runId: string; results: Row[] }) {
    const byChild = this.hints.get(completion.runId) ?? new Map<string, TerminalHint>();
    for (const [i, item] of completion.results.entries()) {
      if (item.detached === true) continue;
      const status = statusOf(item.status ?? item.state);
      if (!status || isLive(status)) continue;
      const id = childKey(item, count(item.index) ?? i);
      const prev = byChild.get(id);
      const output = text(item.finalOutput ?? item.error);
      byChild.set(id, {
        status,
        output: output ?? prev?.output,
        data: { ...prev?.data, ...item },
      });
    }
    if (byChild.size) this.hints.set(completion.runId, byChild);
  }

  get hasBackgroundWork() {
    return this.active.size > 0 || this.detached.size > 0;
  }

  onForegroundComplete(event: Row) {
    const run = text(event.runId),
      status = statusOf(event.state);
    if (!run || !status || isLive(status)) return;
    // A workflow card uses the outer call and workflow key, but the bus
    // reports the inner single run. A single receipt uses step:index.
    const id =
      Array.from(this.detached).find(([, d]) => d.runId === run)?.[0] ??
      key(run, `step:${count(event.taskIndex) ?? 0}`);
    const card = this.cards.get(id);
    if (!card?.foreground || !isLive(card.info.status)) return;
    const { run: group, child } = card.foreground;
    const meta = foregroundMetadata(this.owner(), run, this.detached.get(id)?.metadataPath);
    this.project(
      group,
      child,
      { ...meta, runId: run, sessionFile: event.sessionFile },
      status,
      text(event.summary),
    );
  }

  endForeground({ processExit = false, userStop = false } = {}) {
    this.calls.clear();
    this.seeds.clear();
    for (const card of this.cards.values()) {
      const { info, foreground } = card;
      if (!foreground || !isLive(info.status)) continue;
      const detached = this.detached.has(info.taskId);
      if (detached && !processExit) continue;
      this.project(
        foreground.run,
        foreground.child,
        {},
        "stopped",
        detached ? "Pi process ended." : userStop ? parentStop : undefined,
      );
    }
  }

  endAsync() {
    this.closed = true;
    const targets = this.targets;
    this.active.clear();
    for (const { taskId } of targets) this.settleMissing(taskId);
  }

  private settleMissing(taskId: string) {
    this.active.delete(taskId);
    const card = this.cards.get(taskId);
    const info: SubAgentInfo = {
      description: "",
      ...card?.info,
      taskId,
      status: "stopped",
      cancellable: false,
    };
    if (info.summary === DETACHED_SUMMARY) delete info.summary;
    this.cards.set(taskId, { ...card, info, since: card?.since ?? Date.now(), trace: undefined });
    this.show("subagent_done", info);
  }

  get targets(): Target[] {
    return [...this.active.values()];
  }

  get tasks() {
    return [...this.cards.values()]
      .filter((c) => isLive(c.info.status))
      .map(({ info, since }) => {
        const { taskId: id, description, status, cancellable } = info;
        return { id, description, status, cancellable, since, type: "local_agent" };
      });
  }

  private show(kind: StreamEvent["kind"], subagent: SubAgentInfo, toolUseId?: string) {
    this.emit({ kind, subagent, toolUseId, content: subagent.summary ?? subagent.description });
  }

  private project(
    run: string,
    child: string,
    data: Row,
    status: Status,
    output?: string,
    callId?: string,
    seed?: Seed,
  ) {
    if (this.closed) return;
    const taskId = key(run, child);
    const card = this.cards.get(taskId);
    const previous = card?.info;
    const live = isLive(status);
    if (
      previous &&
      !isLive(previous.status) &&
      (live || !card?.provisional || (!output && data.exitCode == null))
    )
      return;

    const background = this.runs.get(run);
    seed ??= background?.seeds?.get(child) ?? background?.seeds?.get("");
    const label = (data.label !== child ? human(data.label) : undefined) ?? card?.label;
    const sessionName = human(data.sessionName) ?? card?.sessionName;
    const agentType = human(data.agent) ?? previous?.agentType ?? seed?.agent;
    const trace =
      card?.trace ?? (!previous || isLive(previous.status) ? new PiChildTrace() : undefined);
    const updatedTrace = trace?.update(
      this.owner(),
      data,
      !live,
      childContext(seed?.context, data.context, data.resolvedContext),
    );

    // Structured snapshot nodes carry an activity object with tool/usage counters.
    const activity = row(data.activity),
      usage = row(data.usage);
    // Status and JSONL can be published in either order. Both counters are cumulative.
    const complete = (progress: Row) =>
      count(progress.inputTokens) != null && count(progress.outputTokens) != null;
    // Foreground progress starts at zero and can stay there without provider usage.
    // Unlike the disk step counter, that zero needs a measured input/output pair.
    const observed = (value: unknown, allowZero: boolean) =>
      value === 0 && !allowZero ? undefined : count(value);
    const counts = [
      observed(childTokens(usage), usage.turns == null || complete(data) || complete(activity)),
      observed(data.tokens, !!background || complete(data)),
      observed(row(data.tokens).total, !live || complete(data)),
      observed(activity.tokens, complete(activity)),
      observed(trace?.tokens, !live),
    ].filter((n): n is number => n != null);
    const reported = counts.length
      ? Math.max(...counts)
      : count(usage.totalTokens ?? data.totalTokens);
    const prior = previous?.usage?.totalTokens;
    const tokens = reported == null ? prior : Math.max(prior ?? 0, reported);
    const reportedToolUses = count(
      usage.toolUses ?? data.toolUses ?? data.toolCount ?? activity.toolCount,
    );
    const toolUses =
      reportedToolUses != null && trace?.toolUses != null
        ? Math.max(reportedToolUses, trace.toolUses)
        : (reportedToolUses ?? trace?.toolUses);
    const duration = count(data.durationMs ?? activity.durationMs);
    const since = card?.since ?? (count(data.startedAt) || Date.now() - (duration ?? 0));
    const observedMs = Date.now() - since;
    const elapsed =
      duration ??
      (!live && !background && card && observedMs > 0
        ? Math.max(previous?.durationMs ?? 0, observedMs)
        : previous?.durationMs);
    if (!live) this.detached.delete(taskId);
    const detached = this.detached.has(taskId);
    if (status === "failed") {
      const blocker =
        trace?.blocker ??
        [output, text(data.error), trace?.finalText]
          .map((v) => v?.match(/^(?:Supervisor unavailable|Acceptance rejected):[^\n]*/m)?.[0])
          .find(Boolean);
      if (blocker) {
        status = "rejected";
        output = blocker;
      }
    }
    const provisional = !output || output.startsWith("Transcript tail:\n");
    const parsedModel = splitModelThinking(text(data.model) ?? previous?.model);
    const normalizedModel = normalizeSubagentModel(
      parsedModel.model,
      text(data.thinking) ?? parsedModel.effort,
    );

    const priorSummary = previous?.summary === DETACHED_SUMMARY ? undefined : previous?.summary;
    const info: SubAgentInfo = {
      ...previous,
      taskId,
      agentType,
      description:
        label ?? sessionName ?? seed?.label ?? agentType ?? previous?.description ?? "Subagent",
      prompt: seed?.task ?? human(data.task) ?? previous?.prompt,
      model: normalizedModel.model,
      effort: normalizedModel.effort ?? previous?.effort,
      lastTool:
        trace?.lastTool ?? text(activity.currentTool ?? data.currentTool) ?? previous?.lastTool,
      // Running cards stay quiet unless detached into background; supervisor progress
      // updates and transient activity strings must not populate summary (which renders
      // on collapsed running cards and suppresses expanded liveText).
      summary: detached
        ? DETACHED_SUMMARY
        : live
          ? undefined
          : ((provisional ? trace?.finalText : output) ??
            output ??
            text(data.summary) ??
            priorSummary),
      usage:
        tokens == null && toolUses == null && !previous?.usage
          ? undefined
          : {
              totalTokens: tokens,
              toolUses: toolUses ?? previous?.usage?.toolUses ?? 0,
              durationMs: elapsed,
            },
      durationMs: live && background ? undefined : elapsed,
      status,
      cancellable: (!!background || detached) && live,
    };

    const events = live ? updatedTrace : trace?.withoutFinalAnswer(info.summary, updatedTrace);
    const restored = this.active.has(taskId);
    if (background && live)
      this.active.set(taskId, { taskId, asyncDir: background.asyncDir, runId: run });
    else this.active.delete(taskId);

    this.cards.set(taskId, {
      info,
      since,
      foreground: card?.foreground ?? (!background && callId ? { callId, run, child } : undefined),
      label,
      sessionName,
      provisional,
      trace: live || provisional ? trace : undefined,
    });

    if (!previous && !restored)
      this.show("subagent_start", { ...info, status: "running" }, background?.callId ?? callId);
    const changed = JSON.stringify(previous) !== JSON.stringify(info);
    if (events || ((previous || restored) && changed))
      this.show("subagent_enrichment", {
        ...info,
        description: agentType || label || sessionName || seed?.label ? info.description : "",
        events,
      });
    // A settled workflow child can receive its formal output when the group
    // returns. Enrichment already updates the existing terminal card.
    if (changed && (!previous || isLive(previous.status) || previous.status !== status))
      this.show(live ? "subagent_progress" : "subagent_done", info);
  }

  private hasPendingAsyncLaunch(): boolean {
    for (const mode of this.calls.values()) if (mode === "launch") return true;
    return false;
  }

  private clearHint(runId: string, childId: string, expected: TerminalHint) {
    const byChild = this.hints.get(runId);
    if (!byChild || byChild.get(childId) !== expected) return;
    byChild.delete(childId);
    if (!byChild.size) this.hints.delete(runId);
  }

  private settleCall(callId: string, outcome?: ToolOutcome, seeds?: Map<string, Seed>) {
    // pi-subagents throws on foreground tool errors (finalizeToolResult), so Pi emits
    // tool_execution_end with details: {}. Settle any live foreground cards bound to this call.
    const status: Status = outcome?.isError && !outcome.userStop ? "failed" : "stopped";
    const output = outcome?.userStop ? parentStop : text(outcome?.content)?.trim();
    for (const card of this.cards.values()) {
      const fg = card.foreground;
      if (fg?.callId !== callId || !isLive(card.info.status) || card.info.cancellable) continue;
      this.project(
        fg.run,
        fg.child,
        {},
        status,
        output,
        callId,
        seeds?.get(fg.child) ?? seeds?.get(""),
      );
      const settled = this.cards.get(card.info.taskId);
      if (settled) settled.trace = undefined;
    }
  }

  tool(callId: string, value: unknown, done: boolean, outcome?: ToolOutcome) {
    const mode = this.calls.get(callId);
    const seeds = this.seeds.get(callId);
    if (done) {
      this.calls.delete(callId);
      this.seeds.delete(callId);
    }
    if (mode === "ignore") return;

    const details = row(value);
    if (details.mode === "management") {
      if (done) this.settleCall(callId, outcome, seeds);
      return;
    }

    const run = text(details.runId) ?? text(details.asyncId) ?? callId;
    const asyncDir = text(details.asyncDir);
    if (asyncDir) {
      const prev = this.runs.get(run);
      this.calls.delete(callId);
      this.runs.set(run, {
        asyncDir,
        callId: prev?.callId ?? callId,
        seeds: prev?.seeds ?? seeds,
        observedDisk: prev && samePathOrId(prev.asyncDir, asyncDir) && prev.observedDisk,
      });
      return void this.refresh();
    }

    // A non-async update proves this call is foreground; unblock any unanchored background run.
    if (mode === "launch") {
      if (!done) this.calls.set(callId, "foreground");
      if (!this.hasPendingAsyncLaunch() && (this.runs.size || this.hints.size)) {
        void this.refresh();
      }
    }

    if (this.runs.has(run)) return;

    const progress = rows(details.progress);
    const workflow = rows(row(details.workflowChildren).children);
    const results = rows(details.results);
    const children = new Map<string, Row>();
    const merge = (item: Row, i: number) => {
      const index = count(item.index) ?? i;
      const id = childKey(item, index);
      const earlier = children.get(id);
      children.set(id, {
        ...earlier,
        ...row(item.progressSummary),
        ...row(item.progress),
        ...item,
        context: childContext(
          earlier?.context,
          row(item.progress).context,
          item.context,
          item.resolvedContext,
          details.context,
        ),
      });
    };

    if (workflow.length) workflow.forEach(merge);
    else progress.forEach(merge);
    results.forEach(merge);
    for (const entry of rows(row(details.workflow).trace)) {
      if (entry.operation !== "run") continue;
      const child = children.get(text(entry.key) ?? "");
      if (!child || child.runId !== entry.runId) continue;
      if (count(entry.durationMs) != null) child.durationMs = entry.durationMs;
      if (text(entry.error)) child.error = entry.error;
    }

    for (const [child, data] of children) {
      const exec = row(data.execution);
      const execStatus = text(exec.status);
      const output = text(data.finalOutput) ?? text(data.error) ?? text(exec.error);
      if (execStatus === "detached" || data.detached === true || data.state === "detached") {
        const id = key(run, child),
          existing = this.cards.get(id);
        if (existing && !isLive(existing.info.status)) continue;
        this.detached.set(id, {
          runId: text(data.runId) ?? run,
          metadataPath: text(row(data.artifactPaths).metadataPath),
        });
        this.project(
          run,
          child,
          data,
          "running",
          undefined,
          callId,
          seeds?.get(child) ?? seeds?.get(""),
        );
        continue;
      }
      const mapped = statusOf(execStatus) ?? statusOf(data.status) ?? statusOf(data.state);
      const fallback = data.stopped
        ? "stopped"
        : data.timedOut || exec.timedOut
          ? "failed"
          : data.exitCode === 0
            ? "completed"
            : data.exitCode != null || text(data.error ?? exec.error)
              ? "failed"
              : undefined;
      // A workflow reports each child's settlement before the group returns.
      const status =
        mapped && !isLive(mapped) && (done || workflow.length)
          ? mapped
          : done
            ? fallback
            : mapped === "queued"
              ? "queued"
              : "running";
      if (!status) continue;
      const stopped =
        outcome?.userStop &&
        (status === "stopped" || (status === "failed" && output === "This operation was aborted"));
      this.project(
        run,
        child,
        data,
        stopped ? "stopped" : status,
        stopped ? parentStop : done || status === "failed" ? output : undefined,
        callId,
        seeds?.get(child) ?? seeds?.get(""),
      );
    }
    if (done) this.settleCall(callId, outcome, seeds);
  }

  refresh(): Promise<void> {
    this.wantSnapshot = true;
    this.canTail = true;
    return this.schedule();
  }

  recover(owner: string | null, connected = false): Promise<void> {
    this.wantRecover = true;
    if (connected) {
      this.wantSnapshot = true;
      this.canTail = true;
    }
    this.recoverOwner = owner;
    return this.schedule();
  }

  private schedule(): Promise<void> {
    this.dirty = true;
    // An empty recovery can finish synchronously, so publish the promise before draining.
    return (this.refreshing ??= Promise.resolve().then(() => this.refreshLoop()));
  }

  private async refreshLoop() {
    try {
      while (!this.closed && this.dirty) {
        const wantSnapshot = this.wantSnapshot;
        const wantRecover = this.wantRecover;
        const canTail = this.canTail;
        const owner = this.recoverOwner !== undefined ? this.recoverOwner : this.owner();
        this.dirty = false;
        this.wantSnapshot = false;
        this.wantRecover = false;
        this.canTail = false;
        this.recoverOwner = undefined;

        const reply = wantSnapshot ? await this.request("status").catch(() => null) : null;
        const snapshot = row(row(reply).asyncSnapshot);
        const hasSnapshot = Array.isArray(snapshot.runs);
        const fullRunList = hasSnapshot && !row(snapshot.omitted).runs;
        const snapshotRuns = new Map<string, Row>();
        for (const root of rows(snapshot.runs)) {
          const id = text(root.id);
          if (id) snapshotRuns.set(id, root);
        }
        for (const runId of this.runs.keys()) {
          if (this.closed) return;
          await this.syncRun(runId, snapshotRuns.get(runId), owner, {
            wantSnapshot,
            hasSnapshot,
            fullRunList,
            wantRecover,
            canTail,
          });
        }
      }
    } finally {
      this.refreshing = undefined;
    }
  }

  private async syncRun(
    runId: string,
    snapRoot: Row | undefined,
    owner: string | null,
    mode: {
      wantSnapshot: boolean;
      hasSnapshot: boolean;
      fullRunList: boolean;
      wantRecover: boolean;
      canTail: boolean;
    },
  ) {
    const run = this.runs.get(runId);
    if (!run) return;
    const probe = this.diskRun(runId, run.asyncDir, owner);
    const disk = probe === "missing" ? undefined : probe;
    if (disk) run.observedDisk = true;
    const runHints = this.hints.get(runId);
    const snapshotAbsent = mode.fullRunList && !snapRoot;
    const reconcile = mode.wantRecover || snapshotAbsent;
    const diskState = statusOf(disk?.status.state);
    const terminalRun = diskState && !isLive(diskState) ? diskState : undefined;

    type Entry = { index: number; step?: Row; node?: Row; hint?: TerminalHint };
    const children = new Map<string, Entry>();
    if (disk) {
      for (const [id, item] of disk.steps) children.set(id, item);
    }
    for (const [index, node] of rows(snapRoot?.children).entries()) {
      const id = text(node.id);
      if (node.kind !== "step" || !id) continue;
      const prev = children.get(id);
      children.set(id, { index: prev?.index ?? index, step: prev?.step, node });
    }
    if (runHints) {
      for (const [id, hint] of runHints) {
        const prev = children.get(id);
        children.set(id, {
          index: prev?.index ?? count(hint.data.index) ?? children.size,
          step: prev?.step,
          node: prev?.node,
          hint,
        });
      }
    }

    for (const [id, { index, step, node, hint: initialHint }] of children) {
      const taskId = key(runId, id);
      const card = this.cards.get(taskId);
      const isExisting = !!card || this.active.has(taskId);
      if (!isExisting && !run.callId && this.hasPendingAsyncLaunch()) continue;

      // Re-read the live hint in case a newer completion arrived while awaiting an earlier sibling's tail.
      const hint = this.hints.get(runId)?.get(id) ?? initialHint;
      const reportedStep = statusOf(step?.status);
      const stepStatus =
        step?.status === "detached" || step?.detached === true
          ? reportedStep
          : ((reconcile && terminalRun && isLive(reportedStep) ? terminalRun : reportedStep) ??
            (step?.status == null ? diskState : undefined));
      let status = hint?.status ?? statusOf(node?.state) ?? stepStatus;
      const diskSettled = reconcile && stepStatus && !isLive(stepStatus) && !isLive(status);
      if (!status) continue;
      if (run.restored && !run.callId && !isExisting && (!mode.wantSnapshot || !isLive(status))) {
        if (hint && !isLive(status)) this.clearHint(runId, id, hint);
        continue;
      }

      let output = hint?.output ?? text(step?.error) ?? text(hint?.data.error);
      const pid =
        step?.runnerPid !== undefined
          ? step.runnerPid
          : (disk?.status.pid ?? disk?.status.runnerPid);
      if (mode.wantRecover && isLive(status) && disk && runnerExited(pid)) {
        status = "failed";
        output ??= "Subagent runner exited";
      }

      if (!isLive(status)) {
        const settled = !!card && !isLive(card.info.status);
        if (settled && !card.provisional) {
          if (hint) this.clearHint(runId, id, hint);
          continue;
        }
        if (!hint && status !== "stopped" && !output) {
          output = artifact(
            run.asyncDir,
            step?.savedOutputPath ?? row(step?.artifactPaths).outputPath,
          );
          const needsTail = !settled || !card.info.summary?.startsWith("Transcript tail:\n");
          if (!output && needsTail && mode.canTail) {
            const tail = await this.tail(runId, index);
            if (this.closed) return;
            if (tail === null && !diskSettled) continue;
            output = tail ?? undefined;
          }
          if (!output && (settled || (!mode.hasSnapshot && !diskSettled))) continue;
        } else if (settled && !output) {
          if (hint) this.clearHint(runId, id, hint);
          continue;
        }
      }

      this.project(
        runId,
        id,
        {
          ...hint?.data,
          ...node,
          ...step,
          agent: step?.agent ?? node?.agent ?? hint?.data.agent,
          label: step?.label ?? node?.label,
          context: childContext(node?.context, step?.context, hint?.data.context),
        },
        status,
        output,
      );
      if (hint && !isLive(status)) this.clearHint(runId, id, hint);
    }

    if (!reconcile || this.runs.get(runId) !== run) return;
    // A bounded snapshot cannot disprove an unseen child of a run it still lists.
    const missingRun =
      probe === "missing" && !snapRoot && (run.restored || run.observedDisk || snapshotAbsent);
    if (!missingRun && !disk) return;
    const seenTasks = new Set(
      [...children.keys(), ...(this.hints.get(runId)?.keys() ?? [])].map((id) => key(runId, id)),
    );
    let evicted = false;
    for (const target of this.active.values()) {
      if (target.runId !== runId || seenTasks.has(target.taskId)) continue;
      this.settleMissing(target.taskId);
      evicted = true;
    }
    // Keep runs with evidence of siblings not yet projected, including detached workflow steps.
    if (
      evicted &&
      !snapRoot &&
      ![...(disk?.steps.values() ?? [])].some(
        ({ step }) => step.status === "detached" || isLive(statusOf(step.status) ?? diskState),
      ) &&
      !this.hints.has(runId) &&
      !this.targets.some((target) => target.runId === runId)
    )
      this.runs.delete(runId);
  }

  private diskRun(runId: string, dir: string, owner: string | null) {
    if (!dir || !owner || !path.isAbsolute(dir)) return;
    return readAsyncDisk(() => {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory()) return stat.isFile() ? ("missing" as const) : undefined;
      const status = ownedStatus(dir, runId, owner);
      if (!Array.isArray(status.steps)) return;
      const summary = new Map(
        rows(row(status.workflowChildren).children).map((child, i) => [childKey(child, i), child]),
      );
      const steps = new Map<string, { index: number; step: Row }>();
      rows(status.steps).forEach((step, index) => {
        const id = childKey(step, index);
        const meta = summary.get(id);
        const live = liveStep(
          dir,
          status,
          { ...meta, ...step, context: childContext(meta?.context, step.context) },
          owner,
        );
        if (live !== "missing") steps.set(id, { index, step: live });
      });
      return { status, steps };
    });
  }

  private async tail(id: string, index: number): Promise<string | null | undefined> {
    const params = { id, index, view: "transcript", lines: 500 };
    try {
      const reply = row(await this.request("status", params));
      return typeof reply.text === "string" ? `Transcript tail:\n${reply.text}` : undefined;
    } catch (error) {
      return isDisconnectError(error) ? null : undefined;
    }
  }

  async stop(taskId: string, owner: string | null, root?: string, live = true) {
    const foreground = this.detached.get(taskId);
    if (foreground && live) return this.request("interrupt", { id: foreground.runId });
    const target = this.active.get(taskId);
    if (!target) throw new Error("Subagent is not cancellable");
    if (live) {
      // A detached workflow step lives in its own single runner; parent child-scoped stop rejects it.
      const detached = optional(() => {
        const { disk, step } = ownedStep(target, owner);
        if (disk.mode !== "workflow" || (step?.status !== "detached" && step?.detached !== true))
          return;
        const child = ownedWorkflowChild(target.asyncDir, target.runId, step.runId, owner);
        return isLive(statusOf(child.disk.state)) ? String(child.disk.runId) : undefined;
      });
      if (detached) return this.request("stop", { id: detached });
      return this.request("stop", { id: target.runId, childId: childOf(target) });
    }
    if (!root) throw new Error("Child stop unavailable");
    const { index, step, child, disk } = ownedStep(target, owner);
    let dir = target.asyncDir,
      scope: { targetIndex?: number; childId?: string } = {};
    if (disk.mode === "workflow") {
      if (step?.status !== "detached" && !isLive(statusOf(step?.status)))
        throw Error("Child is not running");
      const child = ownedWorkflowChild(dir, target.runId, step.runId, owner);
      if (!isLive(statusOf(child.disk.state))) throw Error("Invalid workflow child");
      dir = child.dir;
    } else {
      if (![disk.state, step?.status].every((v) => isLive(statusOf(v))))
        throw Error("Child is not running");
      scope = { targetIndex: index, childId: child };
    }
    const channel = pathToFileURL(path.join(root, "bundle/control-channel.js"));
    const payload = { ...scope, source: "panel-host-fallback" };
    type Stop = (dir: string, request: typeof payload) => string;
    const { requestAsyncStop } = (await import(channel.href)) as { requestAsyncStop: Stop };
    requestAsyncStop(dir, payload);
  }
}

const childOf = (t: Target) => decodeURIComponent(t.taskId.slice(key(t.runId, "").length));

function isDisconnectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (/^Panel connection (closed|unavailable)$/.test(error.message)) return true;
  return error.name === "AbortError" && isDisconnectError(error.cause);
}

class AsyncOwnerMismatch extends Error {}

function readAsyncDisk<T>(read: () => T) {
  return optional(read, (error) =>
    error instanceof AsyncOwnerMismatch || error.code === "ENOENT" || error.code === "ENOTDIR"
      ? ("missing" as const)
      : undefined,
  );
}

function ownedStatus(dir: string, id: string, owner: string | null) {
  const file = path.join(dir, "status.json");
  const { bytes } = readBounded(file, 1024 * 1024, "Oversized async status");
  const status = row(JSON.parse(bytes.toString()));
  if (typeof status.sessionId !== "string" || typeof status.runId !== "string")
    throw new Error("Missing async run identity");
  if (!owner || !samePathOrId(status.sessionId, owner) || status.runId !== id)
    throw new AsyncOwnerMismatch("Async run owner mismatch");
  return status;
}

function ownedWorkflowChild(
  workflowDir: string,
  run: string,
  childId: unknown,
  owner: string | null,
) {
  const id = text(childId);
  if (!id || !/^[\w-]+$/.test(id)) throw Error("Invalid workflow child");
  const dir = path.join(path.dirname(workflowDir), id);
  if (!fs.lstatSync(dir).isDirectory()) throw Error("Invalid workflow child directory");
  const disk = ownedStatus(dir, id, owner);
  if (disk.mode !== "single" || disk.parentWorkflowRunId !== run)
    throw new AsyncOwnerMismatch("Invalid workflow child");
  return { dir, disk };
}

function liveStep(dir: string, disk: Row, step: Row, owner: string | null): Row | "missing" {
  if (disk.mode !== "workflow" || !step.runId) return step;
  const detached = step.status === "detached" || step.detached === true;
  const child = readAsyncDisk(
    () => ownedWorkflowChild(dir, String(disk.runId), step.runId, owner).disk,
  );
  if (child === "missing") return detached ? child : step;
  if (!child || !Array.isArray(child.steps)) return step;
  const steps = rows(child.steps);
  if (detached && !steps.length) return "missing";
  if (steps.length !== 1) return step;
  const live = steps[0];
  // Keep identity, lifecycle and artifact paths on the workflow step unless detached.
  const merged = { ...step };
  for (const field of [
    "tokens",
    "recentTools",
    "toolCount",
    "currentTool",
    "currentToolArgs",
    "currentToolStartedAt",
    "model",
    "thinking",
    "durationMs",
  ]) {
    if (live[field] != null) merged[field] = live[field];
  }
  if (detached) {
    merged.detached = true;
    merged.status = live.status ?? child.state;
    if (live.error != null) merged.error = live.error;
    merged.runnerPid = child.pid ?? child.runnerPid ?? null;
  }
  merged.context = childContext(step.context, child.context, live.context);
  merged.sessionFile ??= live.sessionFile;
  return merged;
}

function ownedStep(target: Target, owner: string | null) {
  const disk = ownedStatus(target.asyncDir, target.runId, owner);
  const steps = rows(disk.steps),
    ids = steps.map(childKey);
  const child = childOf(target),
    index = ids.indexOf(child);
  if (index < 0 || ids.lastIndexOf(child) !== index) throw Error("Missing or ambiguous child");
  return { disk, child, index, step: steps[index] };
}

// `kill(pid, 0)` returning EPERM means a live process exists; only ESRCH proves absence.
function runnerExited(pid: unknown) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 2) return false;
  return (
    optional(
      () => process.kill(pid, 0),
      (e) => e.code,
    ) === "ESRCH"
  );
}

function artifact(dir: string, name: unknown): string | undefined {
  if (typeof name !== "string") return;
  return optional(() => {
    const root = fs.realpathSync.native(dir);
    const candidate = path.resolve(root, name);
    const relative = relativeUnder(root, candidate);
    if (!relative) return;
    let cur = root;
    for (const seg of relative.split(path.sep)) {
      cur = path.join(cur, seg);
      if (fs.lstatSync(cur).isSymbolicLink()) return;
    }
    const { bytes, truncated } = readBounded(cur, 120 * 1024);
    return bytes.toString() + (truncated ? "\n[output truncated]" : "");
  });
}

// The foreground-complete bus event carries output and the child file, but
// no counters. The receipt points at metadata rewritten on actual exit.
function foregroundMetadata(owner: string | null, run: string, file?: string) {
  if (!owner || !file || !path.isAbsolute(owner)) return;
  const dir = path.join(path.dirname(owner), "subagent-artifacts");
  if (path.dirname(file) !== dir) return;
  return optional(() => {
    const meta = row(
      JSON.parse(
        readBounded(file, 1024 * 1024, "Oversized subagent metadata", dir).bytes.toString(),
      ),
    );
    if (meta.runId !== run || meta.exitCode === -2) return;
    return { durationMs: meta.durationMs, toolCount: meta.toolCount, usage: meta.usage };
  });
}
