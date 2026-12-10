import { catalogMatch } from "../../../shared/models";
import * as os from "os";
import * as path from "path";
import {
  AGENT_PRESETS,
  MODEL_OPTIONS,
  effortLevelsForModel,
  type AgentPreset,
} from "../config/presets";
import { resolveWorkspacePath } from "../repo/dirs";
import {
  ModelSelectionError,
  invalidExplicitModel,
  noModelsAvailable,
  selectDefaultModel,
} from "../session/model-selection";
import type { MessageOrigin } from "../workspace/types";
import type { Workspace } from "../workspace/workspace";
import type { ProjectBoard } from "./board";
import type { ProjectHost } from "./host";
import { projectLead, projectMembers } from "./session-view";
import type { Project, ProjectStore } from "./store";
import { selectablePresetNames, type StartSessionArgs } from "./tools";

// A lead asked to start everything at once must not spawn a burst of CLI
// sessions on the user's account: worker tasks go out this far apart.
export const START_SPACING_MS = 15_000;

// Two leads can keep answering each other with nobody watching; past this
// many messages between two projects within the window, message_project is
// refused until it calms down.
const PEER_LIMIT = 6;
const PEER_WINDOW_MS = 10 * 60_000;

export interface ProjectDispatchDeps {
  baseDir: string;
  store: ProjectStore;
  board: ProjectBoard;
  host: ProjectHost;
  requireActive(id: string): Project;
  onQueuedMessage(w: Workspace): void;
  onStopWorker(w: Workspace): void;
}

export class ProjectDispatch {
  // Times handed out by takeStartSlot that are not long past.
  private slots: number[] = [];
  private readonly peerLog = new Map<string, number[]>();
  private readonly timers = new Map<ReturnType<typeof setTimeout>, string>();
  private closed = false;

  constructor(private readonly deps: ProjectDispatchDeps) {}

  get timerCount(): number {
    return this.timers.size;
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers.keys()) clearTimeout(t);
    this.timers.clear();
  }

  cancelTimer(timer: ReturnType<typeof setTimeout>): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  cancelProjectTimers(projectId: string): void {
    for (const [timer, owner] of this.timers) {
      if (owner !== projectId) continue;
      clearTimeout(timer);
      this.timers.delete(timer);
    }
  }

  // A throw in a timer would take the server down.
  later(projectId: string, ms: number, fn: () => void): ReturnType<typeof setTimeout> | undefined {
    if (this.closed || this.deps.store.get(projectId)?.status !== "active") return undefined;
    const t = setTimeout(() => {
      this.timers.delete(t);
      try {
        if (this.deps.store.get(projectId)?.status === "active") fn();
      } catch (e) {
        console.error("[projects]", e);
      }
    }, ms);
    this.timers.set(t, projectId);
    return t;
  }

  assertDispatchAllowed(): void {
    if (this.deps.host.dispatchAllowed?.() === false)
      throw new Error("Deployment is sealing this server. Retry shortly.");
  }

  modelCatalog() {
    const options = this.deps.host.modelOptions?.();
    const models = (options ?? MODEL_OPTIONS).map((model) => model.id);
    const config = this.deps.host.projectDefaults?.();
    return { options, models, config, defaultModel: selectDefaultModel(models, config?.model) };
  }

  // Lead and worker launch share catalog validation, but a worker can take
  // its explicit model from a named preset (and gets that error source).
  resolveModel(requestModel?: string, presetModel?: string) {
    const { options, models, config, defaultModel } = this.modelCatalog();
    const explicit = requestModel ?? presetModel;
    if (explicit !== undefined && !catalogMatch(models, explicit)) {
      throw invalidExplicitModel(
        requestModel !== undefined ? "request.model" : "agent_presets.model",
      );
    }
    const model = explicit ?? defaultModel;
    if (model === undefined) {
      const issue = this.deps.host.modelDiscoveryIssue?.();
      throw issue ? new ModelSelectionError(issue) : noModelsAvailable();
    }
    const levels = effortLevelsForModel(model, options);
    const configuredEffort = config?.effort;
    const defaultEffort =
      model &&
      model === config?.model &&
      configuredEffort &&
      levels?.includes(configuredEffort) !== false
        ? configuredEffort
        : undefined;
    return { model, levels, defaultEffort };
  }

  agentPresets(): AgentPreset[] {
    return this.deps.host.agentPresets?.() ?? AGENT_PRESETS;
  }

  // The first time `earliest` ms from now or later that is START_SPACING_MS
  // clear of every other start: worker tasks, the lead's messages that wake
  // a worker, rate-limit retries and a restart's queued messages each take
  // one, so no two sessions start together. Returns its delay.
  takeStartSlot(earliest = 0): number {
    const now = Date.now();
    this.slots = this.slots.filter((t) => t > now - START_SPACING_MS).sort((a, b) => a - b);
    let at = now + earliest;
    for (const t of this.slots) {
      if (at <= t - START_SPACING_MS) break;
      if (at < t + START_SPACING_MS) at = t + START_SPACING_MS;
    }
    this.slots.push(at);
    return at - now;
  }

  // `text` is what the panel shows, `prompt` what the model reads. Throws
  // when the target cannot take it, so the tool reports the failure.
  deliver(
    target: Workspace,
    text: string,
    from: MessageOrigin,
    prompt: string,
  ): "sent" | "queued" | "steered" {
    this.assertDispatchAllowed();
    if (target.agents.size === 0) throw new Error(`"${target.name}" has no agent`);
    if (!this.deps.host.restoreWorkspace(target))
      throw new Error(`"${target.name}" cannot be loaded`);
    const outcome = target.deliver(text, from, prompt);
    this.deps.host.persistWorkspace(target);
    return outcome;
  }

  private deliverFromLead(projectId: string, target: Workspace, text: string) {
    const delay = this.spaceStart(target);
    const lead = projectLead(this.deps.host, this.deps.store.get(projectId));
    const outcome = this.deliver(
      target,
      text,
      { workspaceId: lead?.id ?? "", name: "lead", role: "lead" },
      `[From the project lead]\n\n${text}`,
    );
    return { delay, outcome };
  }

  // A lead's message that starts a worker's turn goes out spaced from the
  // others: it waits as a queued message (saved, shown, ahead of any
  // follow-up) behind a pause on the worker's agent; after a restart the
  // server's spaced dequeue sends it. Returns the wait.
  private spaceStart(w: Workspace): number {
    const agent = w.resolveAgent();
    const now = Date.now();
    if (!agent || w.isAgentOccupied(agent.info.id, now)) return 0;
    const delay = this.takeStartSlot();
    if (delay > 0) {
      const agentId = agent.info.id;
      w.pauseAgent(agentId, now + delay);
      this.later(w.projectLink!.projectId, delay, () => {
        if (this.deps.host.workspace(w.id) === w) w.endPause(agentId);
      });
    }
    return delay;
  }

  private workerPreset(
    projectId: string,
    presets: AgentPreset[],
    model: string,
    effort?: string,
  ): AgentPreset {
    const modelMatches = presets.filter((p) => p.model === model);
    let candidates = effort === undefined ? [] : modelMatches.filter((p) => p.effort === effort);
    if (!candidates.length) candidates = modelMatches;
    if (!candidates.length) candidates = presets.filter((p) => !p.model);
    if (!candidates.length) candidates = AGENT_PRESETS;
    if (candidates.length === 1) return candidates[0];

    const workers = projectMembers(this.deps.host.workspaces(), projectId).filter(
      (w) => w.projectLink?.role === "worker",
    );
    const identities = workers.map((w) => w.resolveAgent()?.info);
    let picked = candidates[0];
    let fewest = Infinity;
    for (const candidate of candidates) {
      const count = identities.filter(
        (info) => info?.name === candidate.name && info.avatar === candidate.avatar,
      ).length;
      if (count < fewest) {
        picked = candidate;
        fewest = count;
      }
    }
    return picked;
  }

  // A session the lead may send work to, stop or archive.
  private managed(projectId: string, sessionId: string): Workspace {
    this.deps.requireActive(projectId);
    const w = this.deps.host.workspace(sessionId);
    if (!w || w.projectLink?.projectId !== projectId || w.projectLink.role !== "worker") {
      throw new Error(`No session ${sessionId} in this project`);
    }
    if (w.projectLink.unreported) throw new Error(unreportedError(w));
    return w;
  }

  startSession(projectId: string, a: StartSessionArgs): string {
    this.assertDispatchAllowed();
    const project = this.deps.store.require(projectId);
    const input =
      a.cwd === "~" || a.cwd.startsWith("~/") ? path.join(os.homedir(), a.cwd.slice(1)) : a.cwd;
    const lead = projectLead(this.deps.host, project);
    const cwd = resolveWorkspacePath(
      path.resolve(project.root ?? lead?.cwd ?? this.deps.baseDir, input),
    );
    if (!cwd) {
      throw new Error(
        `Not a directory: ${a.cwd}. Create it first${project.root ? ` (a worktree: git -C ${project.root} worktree add <path> -b <branch>)` : ""}.`,
      );
    }
    const presets = this.agentPresets();
    const matches = a.preset === undefined ? [] : presets.filter((p) => p.name === a.preset);
    const [chosen] = matches;
    if (a.preset !== undefined && !chosen) {
      const names = selectablePresetNames(presets.map((p) => p.name));
      throw new Error(`Unknown preset ${JSON.stringify(a.preset)}; one of: ${names || "(none)"}`);
    }
    if (matches.length > 1)
      throw new Error(
        `Ambiguous preset ${JSON.stringify(a.preset)}; ${matches.length} presets have this name`,
      );
    const { model, levels, defaultEffort } = this.resolveModel(a.model, chosen?.model);
    if (a.effort && levels && !levels.includes(a.effort)) {
      throw new Error(
        levels.length
          ? `${model} has no effort ${a.effort}; one of: ${levels.join(", ")}`
          : `${model} takes no effort level`,
      );
    }
    const objective = a.objectiveId
      ? this.deps.board.requireObjective(projectId, a.objectiveId)
      : undefined;
    if (objective?.archived) throw new Error(`${objective.id} is in the archive: read-only`);
    if (objective?.status === "dropped") {
      throw new Error(`${objective.id} is dropped: make it active first`);
    }
    if (a.taskId && !objective) throw new Error("task_id needs objective_id");
    if (a.taskId && !objective!.tasks.some((t) => t.id === a.taskId)) {
      throw new Error(`No task ${a.taskId} in ${objective!.id}`);
    }

    // A named preset's effort prevails over the project default; a model
    // override with a preset does not implicitly inherit the project's effort.
    let effort: string | undefined;
    if (a.effort != null) {
      effort = a.effort;
    } else {
      if (chosen?.effort !== undefined) {
        if (levels?.includes(chosen.effort)) effort = chosen.effort;
      } else if (!chosen || a.model === undefined) {
        effort = defaultEffort;
      }
    }
    const preset = chosen ?? this.workerPreset(projectId, presets, model, effort);
    const w = this.deps.host.createWorkspace(a.title, cwd, {
      projectId,
      role: "worker",
      ...(a.isolated && { isolated: true }),
    });
    try {
      this.deps.host.addAgent(w, preset.name, model, preset.avatar, preset.color, effort);
    } catch (e) {
      this.deps.host.removeWorkspace(w.id);
      throw e;
    }
    if (objective) {
      this.deps.board.saveObjective(projectId, {
        ...objective,
        sessions: [...objective.sessions, w.id],
        tasks: objective.tasks.map((t) =>
          t.id === a.taskId
            ? { ...t, session: w.id, state: t.state === "todo" ? ("doing" as const) : t.state }
            : t,
        ),
      });
    }
    const { delay } = this.deliverFromLead(projectId, w, a.task);
    const started = `Started session ${w.id} ("${a.title}") in ${cwd} on ${model}.`;
    return delay === 0
      ? started
      : `${started} Its task goes out in ${Math.ceil(delay / 1000)} s: starts are spaced out.`;
  }

  messageSession(projectId: string, sessionId: string, text: string): string {
    this.assertDispatchAllowed();
    const w = this.managed(projectId, sessionId);
    // A real dialog blocks new messages; the inferred “Your turn” badge does not.
    if (w.hasPendingDialogs) throw new Error(`"${w.name}" is waiting for the user in a dialog`);
    const { delay, outcome } = this.deliverFromLead(projectId, w, text);
    // A queued follow-up clears “Your turn” before the agent starts its next turn.
    if (outcome === "queued") this.deps.onQueuedMessage(w);
    if (delay > 0) {
      return `Sent to "${w.name}"; it goes out in ${Math.ceil(delay / 1000)} s: starts are spaced out.`;
    }
    const note =
      outcome === "queued"
        ? " (queued: it is busy)"
        : outcome === "steered"
          ? " (it is working: the message goes into its running turn)"
          : "";
    return `Sent to "${w.name}"${note}.`;
  }

  stopSession(projectId: string, sessionId: string): string {
    const w = this.managed(projectId, sessionId);
    this.deps.onStopWorker(w);
    w.abortAll("lead");
    this.deps.host.persistWorkspace(w);
    return `Stopped "${w.name}".`;
  }

  archiveSession(projectId: string, sessionId: string): string {
    const w = this.managed(projectId, sessionId);
    if (w.isArchived) return `"${w.name}" is already archived.`;
    if (!this.deps.host.archiveWorkspace(w)) {
      throw new Error(`"${w.name}" is still working or has queued messages; stop it first`);
    }
    return `Archived "${w.name}".`;
  }

  messageProject(projectId: string, targetId: string, text: string): string {
    this.assertDispatchAllowed();
    if (targetId === projectId)
      throw new Error("That is this project; use manage_session with action message");
    const self = this.deps.requireActive(projectId);
    const other = this.deps.requireActive(targetId);
    const lead = projectLead(this.deps.host, other);
    if (!lead) throw new Error(`Project "${other.name}" has no lead`);
    const pair = [projectId, targetId].sort().join(" ");
    const now = Date.now();
    const recent = (this.peerLog.get(pair) ?? []).filter((t) => now - t < PEER_WINDOW_MS);
    if (recent.length >= PEER_LIMIT) {
      throw new Error(
        `${recent.length} messages with "${other.name}" in the last ${PEER_WINDOW_MS / 60_000} minutes; stop here and tell the user`,
      );
    }
    this.deliver(
      lead,
      text,
      {
        workspaceId: projectLead(this.deps.host, self)?.id ?? "",
        name: self.name,
        role: "peer",
        projectId,
      },
      `[From the lead of project "${self.name}" (${projectId}). If they ask for something, answer with message_project; otherwise no reply is needed.]\n\n${text}`,
    );
    this.peerLog.set(pair, [...recent, now]);
    return `Sent to the lead of "${other.name}". An answer, if any, arrives later as a message from that project.`;
  }
}

function unreportedError(w: Workspace): string {
  return `"${w.name}" does not report to the lead: it is the user's own session, not yours to message, stop or archive`;
}
