import * as fs from "fs";
import * as path from "path";
import type { WebSocket } from "ws";
import { canRestoreQueuedDraft } from "../../../shared/queued-draft";
import { SESSION_ARCHIVE_BUSY, type AsideResult } from "../../../shared/workspace-types";
import {
  isAdmittedIntentId,
  isClientWsType,
  isRecord,
  parseClientWsMessage,
  type ClientWsMessage,
  type ClientWsType,
} from "../../../shared/ws-protocol";
import { effortLevelsForModel } from "../config/presets";
import type { ProjectManager } from "../project/manager";
import { providerId } from "../quota/schema";
import { completeDirs, ensureProjectDir, resolveWorkspacePath } from "../repo/dirs";
import { ModelSelectionError } from "../session/model-selection";
import { writeAtomicStream } from "../storage/atomic-write";
import type { HistoryResidency } from "../workspace/history-residency";
import type { ScheduleStore } from "../workspace/schedule-store";
import { wireMessage } from "../workspace/summary";
import type { Message } from "../workspace/types";
import type { AsideHub } from "./aside-hub";
import { DEPLOY_RETRY } from "./deploy-control";
import type { ModelCatalog } from "./model-discovery";
import type { ServerQuotaService } from "./quota-service";
import type { TranscriptWire } from "./transcript-wire";
import type { SidebarPreferences } from "./ui-prefs";
import type { WorkspaceHub } from "./workspace-hub";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WsClientHub } from "./ws-hub";

const READ_ONLY_WS_TYPES: ReadonlySet<ClientWsType> = new Set([
  "list_turns",
  "load_messages",
  "load_message_details",
  "load_subagent_trace",
  "search",
  "list_dirs",
  "ping",
  "mark_seen",
]);

const SEALED_BLOCKED_WS_TYPES: ReadonlySet<ClientWsType> = new Set([
  "send_message",
  "clear_context",
  "add_agent",
  "remove_agent",
  "set_default_agent",
  "set_reporting",
  "cancel_queued",
  "steer_queued",
  "archive_workspace",
  "unarchive_workspace",
  "cancel_subagent",
  "abort",
  "interrupt",
  "aside_send",
  "aside_invite",
]);

export const ASIDE_BLOCKED_WS_TYPES: ReadonlySet<ClientWsType> = new Set([
  "send_message",
  "add_agent",
  "remove_agent",
  "set_default_agent",
  "archive_workspace",
  "unarchive_workspace",
  "delete_workspace",
  "clear_context",
  "schedule_create",
  "schedule_cancel",
  "schedule_send_now",
  "schedule_dismiss",
  "set_reporting",
  "mark_seen",
  "steer_queued",
]);

export type RemoteImage = { name: string; url: string; path: string };

const REMOTE_IMAGE_LIMIT = 50 * 1024 * 1024;

export async function fetchRemoteImages(
  remoteBase: string | undefined,
  images: RemoteImage[],
): Promise<void> {
  if (!remoteBase) return;
  await Promise.all(
    images.map(async (img) => {
      const filename = path.basename(img.url);
      if (filename.startsWith(".") || !/^[\w.-]+$/.test(filename)) return;
      const url = `${remoteBase}/${filename}`;
      const signal = AbortSignal.timeout(30_000);
      try {
        // fetch honors [server.proxy] through applyRuntimeEnvironment/setGlobalProxyFromEnv;
        // curl instead read ambient https_proxy regardless of YAAT's configuration.
        const response = await fetch(url, { signal });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        const declaredLength = response.headers.get("content-length");
        if (declaredLength !== null && Number(declaredLength) > REMOTE_IMAGE_LIMIT) {
          await response.body?.cancel();
          throw new Error("Remote image exceeds 50 MiB");
        }
        try {
          await writeAtomicStream(
            path.dirname(img.path),
            response.body ?? [],
            REMOTE_IMAGE_LIMIT,
            path.basename(img.path),
            { signal },
          );
        } finally {
          // An output open failure can happen before the fetch body is consumed.
          if (response.body && !response.body.locked) await response.body.cancel().catch(() => {});
        }
        console.log(`[fetchRemoteImages] ${url} → ${img.path}`);
      } catch (e) {
        console.error(`[fetchRemoteImages] failed to download ${url}:`, e);
      }
    }),
  );
}

export interface WsRouterDeps {
  uiPrefs: SidebarPreferences;
  uploadsDir: string;
  registry: WorkspaceRegistry;
  asideHub?: AsideHub;
  wsHub: WsClientHub;
  workspaceHub: WorkspaceHub;
  transcript: TranscriptWire;
  residency: HistoryResidency;
  schedules: ScheduleStore;
  projects: ProjectManager;
  catalog: ModelCatalog;
  quotaService: ServerQuotaService;
  dispatchAllowed: () => boolean;
  track: <T>(work: Promise<T>) => Promise<T>;
  fetchRemoteImages: (images: RemoteImage[]) => Promise<void>;
  restartServer: () => Promise<void>;
}

type SendAdmissionResult =
  | { admitted: true; conversational?: boolean }
  | { admitted: false; message: string; retryable?: true };

export class WsMessageRouter {
  private readonly sendOrder = new Map<string, Promise<void>>();
  private readonly inFlightSends = new Map<string, Promise<SendAdmissionResult>>();

  constructor(private readonly deps: WsRouterDeps) {}

  get pendingSendCount(): number {
    return this.sendOrder.size;
  }

  handleMessage(ws: WebSocket, raw: unknown): void {
    const {
      registry,
      wsHub,
      workspaceHub,
      transcript,
      residency,
      schedules,
      projects,
      catalog,
      quotaService,
    } = this.deps;
    if (!isRecord(raw) || typeof raw.type !== "string") {
      return wsHub.sendError(ws, "Invalid message: expected an object with a string type");
    }
    const rawType = raw.type;
    const rawWorkspaceId = typeof raw.workspaceId === "string" ? raw.workspaceId : "";
    const workspace = registry.root(rawWorkspaceId);
    const aside = registry.aside(rawWorkspaceId);
    const anyWorkspace = workspace ?? aside;
    const sealedSubject =
      registry.sealSubject(anyWorkspace) ??
      (typeof raw.parentWorkspaceId === "string"
        ? registry.sealSubject(raw.parentWorkspaceId)
        : undefined) ??
      (typeof raw.asideId === "string" ? registry.sealSubject(raw.asideId) : undefined);

    const asideResult = (payload: AsideResult) => {
      if (typeof raw.requestId === "string") {
        wsHub.sendJson(ws, {
          type: "aside_result",
          requestId: raw.requestId,
          ...payload,
        });
      }
      if (!payload.ok && payload.error && raw.requestId === undefined) {
        wsHub.sendError(ws, payload.error);
      }
    };
    const steerResult = (error?: string) =>
      wsHub.sendJson(ws, {
        type: "steer_queued_result",
        workspaceId: rawWorkspaceId,
        messageId: typeof raw.messageId === "string" ? raw.messageId : "",
        expectedTurnId: typeof raw.expectedTurnId === "string" ? raw.expectedTurnId : "",
        ...(typeof raw.requestId === "string" ? { requestId: raw.requestId } : {}),
        ok: !error,
        ...(error ? { error } : {}),
      });
    const dialogIdentity = () =>
      typeof raw.workspaceId === "string" &&
      typeof raw.agentId === "string" &&
      typeof raw.processGeneration === "number" &&
      typeof raw.requestId === "string"
        ? {
            workspaceId: raw.workspaceId,
            agentId: raw.agentId,
            processGeneration: raw.processGeneration,
            requestId: raw.requestId,
          }
        : undefined;
    const rejectDialog = (reason: string) => {
      const id = dialogIdentity();
      if (id) wsHub.sendJson(ws, { type: "ui_dialog_rejected", ...id, reason });
    };
    const reject = (message: string, retryable = false) =>
      rawType === "steer_queued"
        ? steerResult(message)
        : rawType === "ui_dialog_response"
          ? rejectDialog(message)
          : rawType.startsWith("aside_")
            ? asideResult({ ok: false, error: message })
            : wsHub.sendError(ws, message, { retryable, requestId: raw.requestId });

    if (!isClientWsType(rawType)) {
      if (!this.deps.dispatchAllowed()) return reject(DEPLOY_RETRY, true);
      return wsHub.sendError(ws, `Unknown message type: ${rawType}`);
    }
    const msgType: ClientWsType = rawType;
    if (!this.deps.dispatchAllowed() && !READ_ONLY_WS_TYPES.has(msgType)) {
      return reject(DEPLOY_RETRY, true);
    }
    if (
      sealedSubject &&
      workspaceHub.isProjectSealed(sealedSubject) &&
      SEALED_BLOCKED_WS_TYPES.has(msgType)
    ) {
      return reject("Project is sealed");
    }
    if (
      !READ_ONLY_WS_TYPES.has(msgType) &&
      msgType !== "visit_workspace" &&
      registry.isRelocating(
        sealedSubject?.id || rawWorkspaceId || undefined,
        typeof raw.projectId === "string" ? raw.projectId : undefined,
      )
    )
      return reject("Project attachment in progress", true);
    if (aside && !workspace && ASIDE_BLOCKED_WS_TYPES.has(msgType)) {
      return reject("Operation not supported on aside room");
    }

    const parsed = parseClientWsMessage(raw);
    if (!parsed.ok) {
      if (parsed.silent) return;
      return reject(parsed.error);
    }
    const msg = parsed.message;

    switch (msg.type) {
      case "refresh_quota": {
        let providers: string[] | undefined;
        if (msg.providers !== undefined) {
          providers = [];
          for (const value of msg.providers) {
            const parsedId = providerId.safeParse(value);
            if (!parsedId.success) return wsHub.sendError(ws, "Invalid quota providers");
            if (!providers.includes(parsedId.data)) providers.push(parsedId.data);
          }
        }
        return quotaService.refresh({ force: msg.force === true, providers });
      }
      case "recheck_codex_auth":
        return void catalog.recheckAuth(true);
      case "list_turns":
        return wsHub.sendJson(ws, transcript.listTurns(msg.wsId, msg.reqId));
      case "load_messages":
      case "load_message_details":
      case "load_subagent_trace": {
        const reply = transcript.reply(msg, anyWorkspace);
        return reply ? wsHub.sendJson(ws, reply) : undefined;
      }

      case "schedule_create":
      case "schedule_cancel":
      case "schedule_send_now":
      case "schedule_dismiss": {
        try {
          const result = workspaceHub.manageSchedule(
            workspace,
            msg.type.slice("schedule_".length),
            msg,
            "user",
          );
          if (msg.type === "schedule_create" && result !== true && !Array.isArray(result))
            wsHub.sendJson(ws, {
              type: "schedule_created",
              workspaceId: workspace!.id,
              requestId: msg.requestId,
              id: result.id,
              runAt: result.trigger.runAt,
            });
        } catch (error) {
          reject(errorMessage(error));
        }
        return;
      }

      case "create_chat":
      case "create_chat_with_agent":
        return this.projectAction(ws, () => {
          const chat = workspaceHub.createChat(
            msg.type === "create_chat_with_agent" ? msg : undefined,
          );
          wsHub.sendJson(ws, { type: "chat_created", workspaceId: chat.id });
        });
      case "rename_chat":
        return this.projectAction(ws, () => workspaceHub.renameChat(msg.workspaceId, msg.title));
      case "promote_chat":
        return this.projectAction(ws, () =>
          workspaceHub.promoteChat(msg.workspaceId, msg.primaryAgentId),
        );
      case "attach_repo": {
        const root = resolveWorkspacePath(msg.root);
        if (!root) return reject(`Not a directory: ${msg.root}`);
        return this.projectAction(ws, () => workspaceHub.attachRepo(msg.projectId, root));
      }
      case "order_projects":
      case "order_sessions":
      case "visit_workspace":
        return this.projectAction(ws, () => {
          const { uiPrefs } = this.deps;
          if (msg.type === "visit_workspace") {
            if (!workspace || !uiPrefs.visit(workspace.id)) return;
          } else if (msg.type === "order_sessions") {
            if (!projects.get(msg.projectId)) return;
            uiPrefs.order(
              [...new Set(msg.ids)].filter(
                (id) => registry.root(id)?.projectLink?.projectId === msg.projectId,
              ),
              msg.projectId,
            );
          } else uiPrefs.order([...new Set(msg.ids)].filter((id) => projects.get(id)));
          wsHub.broadcastUI({ type: "ui_prefs", uiPrefs: uiPrefs.snapshot });
        });

      case "create_workspace": {
        const cwd = resolveWorkspacePath(msg.path);
        if (!cwd) return wsHub.sendError(ws, `Not a directory: ${msg.path}`);
        // A workspace is a session of its folder's project (made, with its lead,
        // if the folder has none yet).
        return this.projectAction(ws, () => {
          projects.createSession(msg.name ?? "", cwd, msg.hostId, msg.projectName);
        });
      }

      case "create_project": {
        const pathInput = msg.root;
        if (msg.cwd !== undefined && !resolveWorkspacePath(msg.cwd))
          return wsHub.sendError(ws, `Not a directory: ${msg.cwd}`);
        const dir =
          pathInput === null || pathInput === undefined ? null : ensureProjectDir(pathInput);
        if (dir && "error" in dir) return wsHub.sendError(ws, dir.error);
        const root = dir?.path ?? null;
        return this.projectAction(ws, () => {
          try {
            projects.create(
              msg.name?.trim() || (root ? path.basename(root) : "Untitled project"),
              root,
              msg.model,
            );
          } catch (error) {
            if (dir?.created) {
              try {
                fs.rmdirSync(dir.path);
              } catch {
                // Keep non-empty directories and preserve the original error.
              }
            }
            throw error;
          }
        });
      }

      case "unseal_project":
        return this.projectAction(ws, () => projects.unsealProject(msg.projectId));

      case "seal_project":
        return this.projectAction(ws, async () => {
          await projects.sealProject(msg.projectId, msg.reason);
          workspaceHub.removeProjectRuntimeCaches(msg.projectId);
        });

      case "ui_dialog_response": {
        const { workspaceId, agentId, processGeneration, requestId, value, confirmed, cancelled } =
          msg;
        const identity = { workspaceId, agentId, processGeneration, requestId };
        const result = anyWorkspace?.respondToUiDialog(
          agentId,
          processGeneration,
          requestId,
          {
            requestId,
            answers: msg.answers,
            value,
            confirmed,
            cancelled: cancelled === true,
          },
          "user",
        );
        void Promise.resolve(result ?? "not_found")
          .then((outcome) => {
            if (outcome === "forbidden")
              return rejectDialog("Only the user can answer this question.");
            if (outcome === "invalid") return rejectDialog("Check your answer and try again.");
            if (outcome === "expired")
              wsHub.sendJson(ws, {
                type: "ui_dialog_rejected",
                ...identity,
                expired: true,
                reason: "This request expired before your answer arrived.",
              });
            else if (outcome === "not_found")
              wsHub.sendJson(ws, {
                type: "ui_dialog_resolved",
                ...identity,
                reason: "not_found",
              });
          })
          .catch((error) => rejectDialog(errorMessage(error)));
        return;
      }

      case "rename_project":
        return this.projectAction(ws, () => projects.rename(msg.projectId, msg.name));

      case "delete_project":
        return this.projectAction(ws, () => workspaceHub.deleteProject(msg.projectId));

      case "list_dirs": {
        const prefix = msg.prefix ?? "";
        return wsHub.sendJson(ws, {
          type: "dirs",
          prefix,
          dirs: completeDirs(prefix),
        });
      }

      case "search":
        return transcript.search(ws, msg, (reply) => wsHub.sendJson(ws, reply));

      case "delete_workspace":
        if (msg.sessionOnly && workspace?.projectLink?.role === "lead")
          return reject("This session now leads a project. Use Delete project instead.");
        return this.projectAction(ws, () => workspaceHub.deleteWorkspace(msg.workspaceId));

      case "add_agent": {
        if (!workspace) return wsHub.sendError(ws, "Workspace not found");
        try {
          if (
            msg.effort &&
            effortLevelsForModel(msg.model, catalog.models)?.includes(msg.effort) === false
          )
            return wsHub.sendError(ws, `${msg.model} has no effort ${msg.effort}`);
          workspaceHub.addAgentTo(
            workspace,
            msg.name,
            msg.model,
            msg.avatar,
            msg.color,
            msg.permissionMode,
            msg.effort,
          );
        } catch (e) {
          wsHub.sendError(ws, errorMessage(e));
        }
        return;
      }

      case "set_effort": {
        const { agentId, effort } = msg;
        if (!anyWorkspace) return reject("Workspace not found");
        if (sealedSubject && workspaceHub.isProjectSealed(sealedSubject)) {
          return reject("Project is sealed");
        }
        if (anyWorkspace.isArchived) return reject("Workspace is archived");
        try {
          anyWorkspace.setAgentEffort(agentId, effort);
        } catch (e) {
          return reject(errorMessage(e));
        }
        residency.flush(anyWorkspace.id);
        wsHub.broadcastUI({
          type: "workspace_updated",
          workspace: workspaceHub.listInfo(anyWorkspace),
        });
        return;
      }

      case "set_default_agent":
        return this.projectAction(ws, () =>
          workspaceHub.setDefaultAgent(msg.workspaceId, msg.agentId),
        );

      case "remove_agent": {
        const { workspaceId, agentId } = msg;
        if (!workspace) return;
        if (workspace.agents.has(agentId))
          schedules.invalidate(workspaceId, workspace.agents.size === 1 ? undefined : agentId);
        const wasDefault = workspace.agents.get(agentId)?.info.isDefault;
        const dropped = workspace.removeAgent(agentId);
        if (!dropped) return;
        workspaceHub.applyPanelTools(workspace);
        residency.flush(workspaceId);
        for (const messageId of dropped)
          workspaceHub.broadcastMessageRemoved(workspaceId, messageId);
        wsHub.broadcastUI({ type: "agent_removed", workspaceId, agentId });
        const promoted = wasDefault && workspace.resolveAgent();
        if (promoted) wsHub.broadcastAgentUpdated(workspaceId, workspace.agentInfo(promoted));
        projects.leadAgentsChanged(workspace);
        workspaceHub.wakeDueSchedules(workspace);
        return;
      }

      case "send_message":
        return this.handleSendMessage(ws, msg, reject);

      case "abort":
        if (msg.agentId) anyWorkspace?.abortAgent(msg.agentId);
        else anyWorkspace?.abortAll();
        return;

      // Stop the running turn only; background tasks go on.
      case "interrupt": {
        if (!anyWorkspace) return;
        if (
          msg.requestId !== undefined &&
          !anyWorkspace
            .getPendingDialogs()
            .some(
              (d) =>
                d.agentId === msg.agentId &&
                d.requestId === msg.requestId &&
                d.processGeneration === msg.processGeneration &&
                d.method === "questions",
            )
        )
          return;
        return void this.deps
          .track(
            msg.agentId ? anyWorkspace.interruptAgent(msg.agentId) : anyWorkspace.interruptAll(),
          )
          .catch((e: unknown) => wsHub.sendError(ws, `Stop failed: ${errorMessage(e)}`));
      }

      // A client showed the session: its messages are read on every device
      // and any pending reporting-worker `Review` cue clears permanently.
      case "mark_seen": {
        if (!workspace) return;
        const clearedReview = workspace.clearNeedsReview();
        if (workspace.unseen || clearedReview) {
          workspace.unseen = 0;
          residency.schedule(workspace.id);
        }
        if (clearedReview) projects?.showAwaiting(workspace);
        return wsHub.broadcastUI({ type: "workspace_seen", workspaceId: workspace.id });
      }

      case "archive_workspace":
        if (!workspace || workspace.isArchived) return;
        if (workspace.projectLink?.role === "lead")
          return wsHub.broadcastError("A lead goes with its project: archive the project");
        if (!registry.familyIdle(workspace)) return wsHub.broadcastError(SESSION_ARCHIVE_BUSY);
        return workspaceHub.archive(workspace);

      case "unarchive_workspace": {
        if (
          workspace &&
          workspaceHub.unarchiveWorkspace(workspace) &&
          workspace.projectLink?.role === "lead"
        ) {
          this.projectAction(ws, () => projects.drainInbox(workspace.projectLink!.projectId));
        }
        return;
      }

      case "delete_archived_matches": {
        // Validate the entire confirmation before removing any root. No await between
        // the checks and deletion: a restore or a project change invalidates the set.
        const valid = msg.targets.every(({ workspaceId, projectId, archivedAt }) => {
          const w = registry.root(workspaceId);
          if (!w || w.archivedAt !== archivedAt || w.sealed) return false;
          const link = w.projectLink;
          if (projectId === null) return !link;
          if (link?.role !== "worker" || link.projectId !== projectId) return false;
          const project = projects.get(projectId);
          return project?.status === "active" && project.leadWorkspaceId !== workspaceId;
        });
        if (!valid)
          return reject("Archive changed. Nothing was deleted. Review the matches and try again.");
        return this.projectAction(ws, () => {
          for (const { workspaceId } of msg.targets) void workspaceHub.deleteWorkspace(workspaceId);
        });
      }

      case "purge_archived": {
        // A project goes with its lead; only an explicit delete does that.
        const scope = msg.projectId;
        for (const w of [...registry.roots()]) {
          if (!w.isArchived) continue;
          const link = w.projectLink;
          if ((link?.projectId ?? null) !== scope) continue;
          if (link?.role === "lead") continue;
          void workspaceHub.deleteWorkspace(w.id);
        }
        return;
      }

      case "archive_project":
        return this.projectAction(ws, async () => {
          projects.setArchived(msg.projectId, msg.archived !== false);
          if (msg.archived === false) await projects.drainInbox(msg.projectId);
        });

      case "set_reporting":
        return this.projectAction(ws, () => projects.setReporting(msg.workspaceId, msg.reports));

      case "steer_queued": {
        try {
          const ok =
            workspace && workspace.promoteQueuedToCurrentTurn(msg.messageId, msg.expectedTurnId);
          return steerResult(ok ? undefined : "This message can no longer steer that turn.");
        } catch (e) {
          return steerResult(errorMessage(e));
        }
      }

      case "cancel_queued": {
        const { workspaceId, messageId, requestId } = msg;
        const reply = (cancelled: boolean, queued?: Message) => {
          if (requestId === undefined) return;
          wsHub.sendJson(ws, {
            type: "cancel_queued_result",
            requestId,
            workspaceId,
            messageId,
            cancelled,
            ...(cancelled &&
              queued && {
                message: wireMessage(queued, {
                  agents: anyWorkspace?.agents,
                  unreported: anyWorkspace?.projectLink?.unreported,
                }),
              }),
          });
        };
        if (!anyWorkspace) return reply(false);
        if (!residency.load(anyWorkspace)) return reply(false);
        const queued = anyWorkspace.findMessage(messageId);
        const cancelled = anyWorkspace.cancelQueued(messageId);
        if (cancelled) {
          residency.flush(anyWorkspace.id);
          workspaceHub.broadcastMessageRemoved(anyWorkspace.id, messageId);
          if (!anyWorkspace.aside) {
            workspaceHub.flushPendingLeadTools(anyWorkspace);
            // Removing the queued row can restore the agent's forkable
            // reply; connected browsers must regain it without a fresh
            // snapshot, exactly as agent idle would have told them.
            const affected = queued?.queuedFor
              ? anyWorkspace.agents.get(queued.queuedFor)
              : undefined;
            const targets = affected ? [affected] : [...anyWorkspace.agents.values()];
            for (const entry of targets) {
              wsHub.broadcastAgentUpdated(anyWorkspace.id, anyWorkspace.agentInfo(entry));
            }
          }
        }
        return reply(
          cancelled,
          cancelled && queued && canRestoreQueuedDraft(queued) ? queued : undefined,
        );
      }

      case "cancel_subagent": {
        if (!anyWorkspace) return wsHub.sendError(ws, "Workspace not found");
        const failed = (e: unknown) => wsHub.sendError(ws, errorMessage(e));
        try {
          void this.deps.track(anyWorkspace.cancelSubagent(msg.agentId, msg.taskId)).catch(failed);
        } catch (e) {
          failed(e);
        }
        return;
      }

      case "clear_context": {
        if (workspace && workspace.clearContext(msg.agentId)) {
          residency.flush(workspace.id);
          workspaceHub.flushPendingLeadTools(workspace);
        }
        return;
      }

      case "aside_send": {
        const hub = this.deps.asideHub;
        if (!hub) return asideResult({ ok: false, error: "Aside hub unavailable" });
        const {
          parentWorkspaceId,
          anchorMessageId,
          content,
          advisors,
          targetAgentIds,
          retryTargetsOnly,
          quote,
        } = msg;
        const run = () => {
          // aside_result marks admission (persisted and broadcast into the
          // aside transcript); any later failure during cold backend startup
          // or dispatchPrompt is a delivery error, not a draft rejection.
          let resultSent = false;
          let settleAdmission!: () => void;
          const admitted = new Promise<void>((resolve) => {
            settleAdmission = resolve;
          });
          const sendResult = (res: {
            aside: { id: string; agents: Map<string, { info: { name: string } }> };
            failedAgentIds?: string[];
            failedTargets?: Array<{ agentId: string; error: string }>;
          }) => {
            if (resultSent) return;
            resultSent = true;
            settleAdmission();
            if (res.failedTargets?.length) {
              const failedNames = res.failedTargets
                .map((t) => res.aside.agents.get(t.agentId)?.info.name ?? t.agentId)
                .join(", ");
              return asideResult({
                ok: false,
                asideId: res.aside.id,
                failedAgentIds: res.failedAgentIds,
                error: `Failed to deliver to ${failedNames}: ${res.failedTargets[0].error}`,
              });
            }
            return asideResult({ ok: true, asideId: res.aside.id });
          };
          const send = async () => {
            const missing = this.uploadImages(msg)?.filter((img) => !fs.existsSync(img.path));
            if (missing?.length) await this.deps.fetchRemoteImages(missing);
            if (registry.isRelocating(msg.parentWorkspaceId))
              throw new Error("Project attachment in progress");
            return hub.sendAside({
              images: msg.images,
              files: msg.files,
              parentWorkspaceId,
              anchorMessageId,
              content,
              advisors,
              targetAgentIds,
              ...(retryTargetsOnly ? { retryTargetsOnly: true } : undefined),
              ...(quote ? { quote } : undefined),
              onAdmitted: sendResult,
            });
          };
          const work = send()
            .then(sendResult)
            .catch((e: unknown) => {
              settleAdmission();
              if (resultSent) this.deps.wsHub.sendError(ws, errorMessage(e));
              else asideResult({ ok: false, error: errorMessage(e) });
            });
          void this.deps.track(work);
          return admitted;
        };
        const key = `aside:${parentWorkspaceId}:${anchorMessageId}`;
        const prev = this.sendOrder.get(key);
        const next = prev ? prev.then(run) : run();
        this.sendOrder.set(key, next);
        void next.finally(() => {
          if (this.sendOrder.get(key) === next) this.sendOrder.delete(key);
        });
        return;
      }

      case "aside_invite": {
        const hub = this.deps.asideHub;
        if (!hub) return asideResult({ ok: false, error: "Aside hub unavailable" });
        const targetAsideId = msg.asideId;
        return void this.deps.track(
          hub
            .inviteAdvisor(targetAsideId, msg.advisor)
            .then(({ aside: targetAside, agent }) =>
              asideResult({
                ok: true,
                asideId: targetAside.id,
                newAgentId: agent.id,
                newAgentName: agent.name,
              }),
            )
            .catch((e: unknown) => asideResult({ ok: false, error: errorMessage(e) })),
        );
      }

      case "restart_server":
        return void this.deps.restartServer();

      // Application-level liveness probe: browsers cannot see ws ping/pong
      // frames, so the client sends its own and expects a reply.
      case "ping":
        return wsHub.sendJson(ws, { type: "pong" });

      default: {
        const _exhaustive: never = msg;
        return _exhaustive;
      }
    }
  }

  private uploadImages(msg: Extract<ClientWsMessage, { type: "send_message" | "aside_send" }>) {
    return msg.images?.map(({ name, url }) => ({
      name,
      url,
      path: path.join(this.deps.uploadsDir, path.basename(url)),
    }));
  }

  private handleSendMessage(
    ws: WebSocket,
    msg: Extract<ClientWsMessage, { type: "send_message" }>,
    reject: (message: string, retryable?: boolean) => void,
  ): void {
    const { workspaceId: wsId, requestId } = msg;
    const { workspaceHub, wsHub } = this.deps;
    const intentId = isAdmittedIntentId(requestId) ? requestId : undefined;
    const intentKey = intentId ? `${wsId}\0${intentId}` : undefined;
    const reply = (conversational?: boolean) => {
      if (requestId !== undefined) {
        wsHub.sendJson(ws, {
          type: "send_receipt",
          requestId,
          ...(conversational && { conversational: true }),
        });
      }
    };

    if (intentId) {
      const prior = workspaceHub.getRequestAdmission(wsId, intentId);
      if (prior !== undefined) return reply(prior);
    }
    const existing = intentKey ? this.inFlightSends.get(intentKey) : undefined;
    if (existing) {
      void this.deps.track(
        existing.then((result) => {
          // Attachment or a seal can start while this socket is awaiting the first send.
          const block = workspaceHub.sendBlock(wsId);
          if (block) reject(block.message, block.retryable);
          else if (result.admitted) reply(result.conversational);
          else reject(result.message, result.retryable);
        }),
      );
      return;
    }

    // After admission, a dispatch error cannot undo the receipt or reject the draft.
    let receiptSent = false;
    let finish!: (result: SendAdmissionResult) => void;
    const admitted = new Promise<SendAdmissionResult>((resolve) => {
      finish = resolve;
    });
    if (intentKey) this.inFlightSends.set(intentKey, admitted);
    const settleAdmission = (result: SendAdmissionResult) => {
      if (intentKey && this.inFlightSends.get(intentKey) === admitted) {
        this.inFlightSends.delete(intentKey);
      }
      finish(result);
    };
    const sendReceipt = (conversational?: boolean) => {
      if (receiptSent) return;
      receiptSent = true;
      settleAdmission({ admitted: true, conversational });
      reply(conversational);
    };
    const failAdmission = (message: string, retryable?: true) => {
      settleAdmission({ admitted: false, message, retryable });
      reject(message, retryable);
    };
    const images = this.uploadImages(msg);
    const send = async () => {
      const block = workspaceHub.sendBlock(wsId);
      if (block) return failAdmission(block.message, block.retryable);
      try {
        await workspaceHub.sendMessage(
          wsId,
          msg.content,
          msg.target,
          images,
          msg.quote,
          sendReceipt,
          msg.files?.map(({ name, url }) => {
            const file = path.join(this.deps.uploadsDir, path.basename(url));
            if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile())
              throw new Error("Uploaded file is unavailable");
            return { name, url, path: file };
          }),
          intentId,
          msg.authoredStart !== undefined && msg.sourceTz
            ? { text: msg.content.slice(msg.authoredStart), timeZone: msg.sourceTz }
            : undefined,
        );
        sendReceipt();
      } catch (error) {
        if (receiptSent) wsHub.sendError(ws, errorMessage(error));
        else {
          const blocked = workspaceHub.sendBlock(wsId);
          failAdmission(blocked?.message ?? errorMessage(error), blocked?.retryable);
        }
      }
    };
    // Sends keep their order even when one waits on an image download.
    const missing = images?.filter((img) => !fs.existsSync(img.path)) ?? [];
    const prev = this.sendOrder.get(wsId);
    if (!prev && missing.length === 0) return void this.deps.track(send());
    const next = (prev ?? Promise.resolve())
      .then(() => (missing.length ? this.deps.fetchRemoteImages(missing) : undefined))
      .then(async () => {
        void this.deps.track(send());
        await admitted;
      })
      .catch((error: unknown) => failAdmission(String(error)));
    this.sendOrder.set(wsId, next);
    void next.finally(() => {
      if (this.sendOrder.get(wsId) === next) this.sendOrder.delete(wsId);
    });
  }

  private projectAction(ws: WebSocket, action: () => unknown): void {
    const sendError = (error: unknown) =>
      this.deps.wsHub.sendError(
        ws,
        errorMessage(error),
        error instanceof ModelSelectionError ? { issue: error.issue } : undefined,
      );
    try {
      const result = action();
      if (result instanceof Promise) void this.deps.track(result).catch(sendError);
    } catch (error) {
      sendError(error);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
