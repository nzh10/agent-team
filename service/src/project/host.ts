import type { QuotaState } from "../../../shared/quota";
import type { ProjectsConfig } from "../config/config";
import type { AgentPreset, ModelOption } from "../config/presets";
import type { ModelDiscoveryIssue } from "../session/model-selection";
import type { HistoryService } from "../workspace/history-service";
import type { Message, ProjectLink } from "../workspace/types";
import type { Workspace } from "../workspace/workspace";
import type { BrokenObjective, Objective } from "./objectives";
import type { ScheduleAction, ScheduleActionArgs } from "./schedule-tool";
import type { Project } from "./store";

// What the manager needs from the server that owns the workspaces.
export interface ProjectHost {
  dispatchAllowed?(): boolean;
  agentScheduleEnabled?(): boolean;
  // The host owns schedule storage, current write admission and agent provenance.
  scheduleAction?(
    w: Workspace,
    action: ScheduleAction,
    args: ScheduleActionArgs,
  ): string | Promise<string>;
  recoveryReady?(): boolean;
  workspaces(): Iterable<Workspace>;
  workspace(id: string): Workspace | undefined;
  asidesOf?(parentWorkspaceId: string): Iterable<Workspace>;
  createWorkspace(name: string, cwd: string, link: ProjectLink): Workspace;
  addAgent(
    workspace: Workspace,
    name: string,
    model: string,
    avatar: string,
    color: string,
    effort?: string,
  ): void;
  isLeadOnline?(project: Project): boolean;
  quotaState?(): QuotaState;
  modelOptions?(): ModelOption[];
  modelDiscoveryIssue?(): ModelDiscoveryIssue | undefined;
  // config.toml's [projects]: lead defaults and whether project_status includes detailed quota.
  projectDefaults?(): ProjectsConfig;
  agentPresets?(): AgentPreset[];
  userLanguage?(): string | undefined;
  // Deletes a workspace without the project bookkeeping of a user delete.
  removeWorkspace(id: string): void;
  // False when the workspace (or any child aside) is still busy.
  isFamilyIdle?(workspace: Workspace): boolean;
  archiveWorkspace(workspace: Workspace): boolean;
  // Unarchives and loads the history; false when it cannot be read.
  restoreWorkspace(workspace: Workspace): boolean;
  loadWorkspace(workspace: Workspace): boolean;
  history: HistoryService;
  persistWorkspace(workspace: Workspace): void;
  // Right away: a shutdown drops pending debounced saves of unloaded
  // (archived) workspaces.
  saveWorkspaceNow(workspace: Workspace): void;
  cancelWorkspaceTimers?(workspace: Workspace): void;
  sealWorkspaceChildren?(workspace: Workspace): Promise<void>;
  // Its name or project link changed.
  workspaceChanged(workspace: Workspace): void;
  onWorkerWaiting?(workspace: Workspace): void;
  onRecoveryExhausted?(workspace: Workspace): void;
  onRecoveredReply?(
    w: Workspace,
    agentId: string,
    reply: Message,
    direct: boolean,
    inputIds: string[],
  ): void;
  onWorkersSettling?(lead: Workspace): void;
  broadcast(msg: unknown): void;
}

export type ProjectInfo = Project & { objectives: Array<Objective | BrokenObjective> };
