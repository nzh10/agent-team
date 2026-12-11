import { randomUUID } from "node:crypto";
import * as fs from "fs";
import * as path from "path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { WebSocket } from "ws";
import type { AsideAdvisorSpec } from "../../../shared/aside";
import { canRestoreQueuedDraft } from "../../../shared/queued-draft";
import { effortLevelsForModel } from "../config/presets";
import type { ProjectManager } from "../project/manager";
import { providerId } from "../quota/schema";
import { completeDirs, ensureProjectDir, resolveWorkspacePath } from "../repo/dirs";
import { ModelSelectionError } from "../session/model-selection";
import { PRIVATE_FILE_MODE } from "../storage/layout";
import type { HistoryResidency } from "../workspace/history-residency";
import type { ScheduleStore } from "../workspace/schedule-store";
import { wireMessage } from "../workspace/summary";
import type { Message, MessageQuote } from "../workspace/types";
import type { AsideHub } from "./aside-hub";
import { DEPLOY_RETRY } from "./deploy-control";
import type { ModelCatalog } from "./model-discovery";
import type { ServerQuotaService } from "./quota-service";
import type { TranscriptWire } from "./transcript-wire";
import type { WorkspaceHub } from "./workspace-hub";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WsClientHub } from "./ws-hub";

const READ_ONLY_WS_TYPES = new Set([
  "open_workspace",
  "load_messages",
  "load_message_details",
  "load_subagent_trace",
  "search",
  "list_dirs",
  "ping",
  "mark_seen",
]);

const SEALED_BLOCKED_WS_TYPES = new Set([
  "send_message",
  "clear_context",
  "add_agent",
  "remove_agent",
  "set_reporting",
  "delete_workspace",
  "cancel_queued",
  "steer_queued",
  "debug_rate_limit",
  "archive_workspace",
  "unarchive_workspace",
  "cancel_subagent",
  "abort",
  "interrupt",
  "cancel_wakeup",
  "aside_send",
  "aside_invite",
  "aside_promote",
]);

const ASIDE_BLOCKED_WS_TYPES = new Set([
  "send_message",
  "add_agent",
  "remove_agent",
  "rename_workspace",
  "archive_workspace",
  "unarchive_workspace",
  "delete_workspace",
  "clear_context",
  "create_schedule",
  "schedule_create",
  "schedule_cancel",
  "schedule_send_now",
  "schedule_dismiss",
  "set_reporting",
  "mark_seen",
  "steer_queued",
  "cancel_wakeup",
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
      if (!/^[\w.-]+$/.test(filename)) return;
      const url = `${remoteBase}/${filename}`;
      const temporary = `${img.path}.${randomUUID()}.tmp`;
      try {
        // fetch honors [server.proxy] through applyRuntimeEnvironment/setGlobalProxyFromEnv;
        // curl instead read ambient https_proxy regardless of YAAT's configuration.
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        const declaredLength = response.headers.get("content-length");
        if (declaredLength !== null && Number(declaredLength) > REMOTE_IMAGE_LIMIT) {
          await response.body?.cancel();
          throw new Error("Remote image exceeds 50 MiB");
        }
        let size = 0;
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length;
            if (size > REMOTE_IMAGE_LIMIT) {
              callback(new Error("Remote image exceeds 50 MiB"));
              return;
            }
            callback(null, chunk);
          },
        });
        const output = fs.createWriteStream(temporary, {
          flags: "wx",
          mode: PRIVATE_FILE_MODE,
        });
        await pipeline(response.body ?? Readable.from([]), limiter, output);
        fs.renameSync(temporary, img.path);
        console.log(`[fetchRemoteImages] ${url} → ${img.path}`);
      } catch (e) {
        console.error(`[fetchRemoteImages] failed to download ${url}:`, e);
      } finally {
        try {
          fs.rmSync(temporary, { force: true });
        } catch {
          // Download failures remain non-fatal even if temporary cleanup fails.
        }
      }
    }),
  );
}

export interface WsRouterDeps {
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

export class WsMessageRouter {
  private readonly sendOrder = new Map<string, Promise<void>>();

  constructor(private readonly deps: WsRouterDeps) {}

  get pendingSendCount(): number {
    return this.sendOrder.size;
  }

  handleMessage(ws: WebSocket, msg: Record<string, unknown>): void {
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
    const workspaceId = msg.workspaceId as string;
    const workspace = registry.root(workspaceId);
    const aside = registry.aside(workspaceId);
    const anyWorkspace = workspace ?? aside;
    const sealedSubject =
      registry.sealSubject(anyWorkspace) ??
      (typeof msg.parentWorkspaceId === "string"
        ? registry.sealSubject(msg.parentWorkspaceId)
        : undefined) ??
      (typeof msg.asideId === "string" ? registry.sealSubject(msg.asideId) : undefined);
    const asideResult = (payload: {
      ok: boolean;
      asideId?: string;
      failedAgentIds?: string[];
      newAgentId?: string;
      newAgentName?: string;
      error?: string;
    }) => {
      if (msg.requestId !== undefined) {
        wsHub.sendJson(ws, {
          type: "aside_result",
          requestId: msg.requestId,
          ...payload,
        });
      }
      if (!payload.ok && payload.error && msg.requestId === undefined) {
        wsHub.sendError(ws, payload.error);
      }
    };
    const steerResult = (error?: string) =>
      wsHub.sendJson(ws, {
        type: "steer_queued_result",
        workspaceId: msg.workspaceId,
        messageId: msg.messageId,
        expectedTurnId: msg.expectedTurnId,
        requestId: msg.requestId,
        ok: !error,
        ...(error && { error }),
      });
    const dialogIdentity = () => ({
      workspaceId: msg.workspaceId,
      agentId: msg.agentId,
      processGeneration: msg.processGeneration,
      requestId: msg.requestId,
    });
    const rejectDialog = (reason: string) =>
      wsHub.sendJson(ws, { type: "ui_dialog_rejected", ...dialogIdentity(), reason });
    const reject = (message: string, retryable = false) =>
      msg.type === "steer_queued"
        ? steerResult(message)
        : msg.type === "ui_dialog_response"
          ? rejectDialog(message)
          : String(msg.type).startsWith("aside_")
            ? asideResult({ ok: false, error: message })
            : wsHub.sendError(ws, message, { retryable, requestId: msg.requestId });
    if (!this.deps.dispatchAllowed() && !READ_ONLY_WS_TYPES.has(String(msg.type))) {
      return reject(DEPLOY_RETRY, true);
    }
    if (
      sealedSubject &&
      workspaceHub.isProjectSealed(sealedSubject) &&
      SEALED_BLOCKED_WS_TYPES.has(String(msg.type))
    ) {
      return reject("Project is sealed");
    }
    if (aside && !workspace && ASIDE_BLOCKED_WS_TYPES.has(String(msg.type))) {
      return reject("Operation not supported on aside room");
    }
    switch (msg.type) {
      case "refresh_quota": {
        let providers: string[] | undefined;
        if (msg.providers !== undefined) {
          if (!Array.isArray(msg.providers) || msg.providers.length > 32)
            return wsHub.sendError(ws, "Invalid quota providers");
          providers = [];
          for (const value of msg.providers) {
            const parsed = providerId.safeParse(value);
            if (!parsed.success) return wsHub.sendError(ws, "Invalid quota providers");
            if (!providers.includes(parsed.data)) providers.push(parsed.data);
          }
        }
        return quotaService.refresh({ force: msg.force === true, providers });
      }
      case "recheck_codex_auth":
        return void catalog.recheckAuth(true);
      case "open_workspace": {
        const reply = transcript.reply(msg, workspace);
        return reply ? wsHub.sendJson(ws, reply) : undefined;
      }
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

      case "create_workspace": {
        const { name, hostId, projectName } = msg;
        const pathInput = msg.path as string;
        const cwd = resolveWorkspacePath(pathInput ?? "");
        if (!cwd) return wsHub.sendError(ws, `Not a directory: ${pathInput}`);
        // A workspace is a session of its folder's project (made, with its lead,
        // if the folder has none yet).
        return this.projectAction(ws, () => {
          const project = projects.ensureFor(cwd, projectName as string | undefined);
          workspaceHub.makeWorkspace(name as string, cwd, hostId as string | undefined, {
            projectId: project.id,
            role: "worker",
            unreported: true,
          });
        });
      }

      case "create_project": {
        const { name } = msg;
        const pathInput = msg.root === undefined ? msg.path : msg.root;
        const { model, cwd: cwdInput } = msg;
        if (cwdInput !== undefined && typeof cwdInput !== "string")
          return wsHub.sendError(ws, "Invalid cwd: expected a directory path");
        const cwd = cwdInput === undefined ? undefined : resolveWorkspacePath(cwdInput);
        if (cwdInput !== undefined && !cwd)
          return wsHub.sendError(ws, `Not a directory: ${cwdInput}`);
        if (pathInput !== null && typeof pathInput !== "string")
          return wsHub.sendError(ws, "Invalid project root: expected a directory path");
        const dir = pathInput === null ? null : ensureProjectDir(pathInput);
        if (dir && "error" in dir) return wsHub.sendError(ws, dir.error);
        const root = dir?.path ?? null;
        return this.projectAction(ws, () => {
          try {
            projects.create(
              (name as string)?.trim() || (root ? path.basename(root) : "Untitled project"),
              root,
              model as string | undefined,
              cwd ?? undefined,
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

      case "seal_project":
        return this.projectAction(ws, async () => {
          const id = msg.projectId as string;
          await projects.sealProject(id, msg.reason as string | undefined);
          workspaceHub.removeProjectRuntimeCaches(id);
        });

      case "ui_dialog_response": {
        const { agentId, processGeneration, requestId, value, confirmed, cancelled } = msg;
        if (
          typeof agentId !== "string" ||
          typeof processGeneration !== "number" ||
          typeof requestId !== "string"
        )
          return;
        const result = anyWorkspace?.respondToUiDialog(agentId, processGeneration, requestId, {
          requestId,
          answers: Array.isArray(msg.answers) ? msg.answers : undefined,
          value: typeof value === "string" ? value : undefined,
          confirmed: typeof confirmed === "boolean" ? confirmed : undefined,
          cancelled: cancelled === true,
        });
        void Promise.resolve(result ?? "not_found")
          .then((outcome) => {
            if (outcome === "invalid") rejectDialog("Check your answer and try again.");
            if (outcome === "not_found")
              wsHub.sendJson(ws, { type: "ui_dialog_resolved", ...dialogIdentity() });
          })
          .catch((error) => rejectDialog(errorMessage(error)));
        return;
      }

      case "rename_project":
        return this.projectAction(ws, () =>
          projects.rename(msg.projectId as string, msg.name as string),
        );

      case "delete_project":
        return this.projectAction(ws, () => projects.delete(msg.projectId as string));

      case "list_dirs":
        return wsHub.sendJson(ws, {
          type: "dirs",
          prefix: msg.prefix,
          dirs: completeDirs((msg.prefix as string) ?? ""),
        });

      case "search":
        return transcript.search(ws, (msg.query as string) ?? "", (reply) =>
          wsHub.sendJson(ws, reply),
        );

      case "delete_workspace":
        return workspaceHub.deleteWorkspace(msg.workspaceId as string);

      case "add_agent": {
        const { name, avatar, color, permissionMode } = msg;
        const model = msg.model as string;
        const effort = (msg.effort as string | undefined) || undefined;
        if (!workspace) return wsHub.sendError(ws, "Workspace not found");
        try {
          if (effort && effortLevelsForModel(model, catalog.models)?.includes(effort) === false)
            return wsHub.sendError(ws, `${model} has no effort ${effort}`);
          workspaceHub.addAgentTo(
            workspace,
            name as string,
            model,
            avatar as string,
            color as string,
            permissionMode as string | undefined,
            effort,
          );
        } catch (e) {
          wsHub.sendError(ws, errorMessage(e));
        }
        return;
      }

      case "set_effort": {
        const agentId = msg.agentId;
        const effort = msg.effort;
        const fail = (message: string) => {
          if (typeof msg.requestId === "string") {
            wsHub.sendJson(ws, {
              type: "set_effort_result",
              workspaceId,
              agentId: typeof agentId === "string" ? agentId : undefined,
              effort: typeof effort === "string" ? effort : undefined,
              requestId: msg.requestId,
              ok: false,
              error: message,
            });
          } else {
            wsHub.sendError(ws, message);
          }
        };
        if (!anyWorkspace) return fail("Workspace not found");
        if (typeof agentId !== "string" || typeof effort !== "string" || !effort.trim()) {
          return fail("Invalid set_effort payload");
        }
        if (sealedSubject && workspaceHub.isProjectSealed(sealedSubject)) {
          return fail("Project is sealed");
        }
        if (anyWorkspace.isArchived) return fail("Workspace is archived");
        if (anyWorkspace.aside?.promoted) {
          return fail("Aside is frozen after handoff promotion");
        }
        try {
          anyWorkspace.setAgentEffort(agentId, effort);
        } catch (e) {
          return fail(errorMessage(e));
        }
        residency.flush(anyWorkspace.id);
        wsHub.broadcastUI({
          type: "workspace_updated",
          workspace: workspaceHub.listInfo(anyWorkspace),
        });
        if (typeof msg.requestId === "string") {
          wsHub.sendJson(ws, {
            type: "set_effort_result",
            workspaceId: anyWorkspace.id,
            agentId,
            effort: anyWorkspace.agents.get(agentId)?.session.getState().config.effort ?? effort,
            requestId: msg.requestId,
            ok: true,
          });
        }
        return;
      }

      case "remove_agent": {
        const workspaceId = msg.workspaceId as string;
        const agentId = msg.agentId as string;
        if (!workspace) return;
        if (workspace.agents.has(agentId))
          schedules.invalidate(workspaceId, workspace.agents.size === 1 ? undefined : agentId);
        const dropped = workspace.removeAgent(agentId);
        if (!dropped) return;
        for (const child of registry.childrenOf(workspace.id)) {
          if (child.aside?.promoted?.agentId !== agentId) continue;
          child.aside.promoted = undefined;
          residency.flush(child.id);
          wsHub.broadcastUI({
            type: "workspace_updated",
            workspace: workspaceHub.listInfo(child),
          });
        }
        residency.flush(workspaceId);
        for (const messageId of dropped)
          wsHub.broadcastMessageRemoved(workspaceId, messageId, workspace.hasQueuedInput);
        wsHub.broadcastUI({ type: "agent_removed", workspaceId, agentId });
        projects.leadAgentsChanged(workspace);
        workspaceHub.wakeDueSchedules(workspace);
        return;
      }

      case "send_message":
        return this.handleSendMessage(ws, msg, reject);

      case "abort":
        if (msg.agentId) anyWorkspace?.abortAgent(msg.agentId as string);
        else anyWorkspace?.abortAll();
        return;

      // Stop the running turn only; background tasks and wake-ups go on.
      case "interrupt": {
        const agentId = msg.agentId as string | undefined;
        if (!anyWorkspace) return;
        if (
          msg.requestId !== undefined &&
          !anyWorkspace
            .getPendingDialogs()
            .some(
              (d) =>
                d.agentId === agentId &&
                d.requestId === msg.requestId &&
                d.processGeneration === msg.processGeneration &&
                d.method === "questions",
            )
        )
          return;
        return void this.deps
          .track(agentId ? anyWorkspace.interruptAgent(agentId) : anyWorkspace.interruptAll())
          .catch((e: unknown) => wsHub.sendError(ws, `Stop failed: ${errorMessage(e)}`));
      }

      case "cancel_wakeup": {
        const refused = workspace
          ? workspace.cancelWake(msg.agentId as string)
          : "No wake-up to cancel";
        if (refused) wsHub.sendError(ws, refused);
        return;
      }

      // A client showed the session: its messages are read on every device.
      case "mark_seen": {
        if (!workspace) return;
        if (workspace.unseen) {
          workspace.unseen = 0;
          residency.schedule(workspace.id);
        }
        return wsHub.broadcastUI({ type: "workspace_seen", workspaceId: workspace.id });
      }

      case "archive_workspace":
        if (!workspace || workspace.isArchived) return;
        if (workspace.projectLink?.role === "lead")
          return wsHub.broadcastError("A lead goes with its project: archive the project");
        if (!registry.familyIdle(workspace)) return wsHub.broadcastError("Workspace is still busy");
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

      case "purge_archived": {
        // One project's archived sessions, those in no project (null), or
        // every one (no projectId). A project goes with its lead: only an
        // explicit delete does that.
        const scope = msg.projectId as string | null | undefined;
        for (const w of [...registry.roots()]) {
          if (!w.isArchived) continue;
          const link = w.projectLink && projects.get(w.projectLink.projectId) && w.projectLink;
          if (scope === null && link) continue;
          if (scope && link?.projectId !== scope) continue;
          if (link?.role === "lead") continue;
          workspaceHub.deleteWorkspace(w.id);
        }
        return;
      }

      case "archive_project":
        return this.projectAction(ws, async () => {
          const id = msg.projectId as string;
          projects.setArchived(id, msg.archived !== false);
          if (msg.archived === false) await projects.drainInbox(id);
        });

      case "set_reporting":
        return this.projectAction(ws, () =>
          projects.setReporting(msg.workspaceId as string, msg.reports === true),
        );

      case "steer_queued": {
        const { messageId, expectedTurnId } = msg;
        try {
          const ok =
            workspace &&
            typeof messageId === "string" &&
            typeof expectedTurnId === "string" &&
            workspace.promoteQueuedToCurrentTurn(messageId, expectedTurnId);
          return steerResult(ok ? undefined : "This message can no longer steer that turn.");
        } catch (e) {
          return steerResult(errorMessage(e));
        }
      }

      case "cancel_queued": {
        const messageId = msg.messageId as string;
        const reply = (cancelled: boolean, queued?: Message) => {
          if (typeof msg.requestId !== "string") return;
          wsHub.sendJson(ws, {
            type: "cancel_queued_result",
            requestId: msg.requestId,
            workspaceId: msg.workspaceId,
            messageId,
            cancelled,
            ...(cancelled &&
              queued && {
                message: wireMessage(queued, { unreported: anyWorkspace?.projectLink?.unreported }),
              }),
          });
        };
        if (!anyWorkspace) return reply(false);
        if (!residency.load(anyWorkspace)) return reply(false);
        const queued = anyWorkspace.findMessage(messageId);
        const cancelled = anyWorkspace.cancelQueued(messageId);
        if (cancelled) {
          residency.flush(anyWorkspace.id);
          wsHub.broadcastMessageRemoved(anyWorkspace.id, messageId, anyWorkspace.hasQueuedInput);
          if (anyWorkspace.aside) {
            wsHub.broadcastUI({
              type: "workspace_updated",
              workspace: workspaceHub.listInfo(anyWorkspace),
            });
          } else {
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

      case "debug_rate_limit": {
        if (process.env.AGENT_TEAM_DEBUG !== "1") return;
        const entry = workspace?.agents.get(msg.agentId as string);
        entry?.session.simulateRateLimit?.({
          rateLimitType: msg.rateLimitType as string | undefined,
          resetsAt: msg.resetsAt as number | undefined,
        });
        return;
      }

      case "cancel_subagent": {
        if (!anyWorkspace) return wsHub.sendError(ws, "Workspace not found");
        const failed = (e: unknown) => wsHub.sendError(ws, errorMessage(e));
        try {
          void this.deps
            .track(anyWorkspace.cancelSubagent(msg.agentId as string, msg.taskId as string))
            .catch(failed);
        } catch (e) {
          failed(e);
        }
        return;
      }

      case "clear_context": {
        if (workspace && workspace.clearContext(msg.agentId as string)) {
          residency.flush(workspace.id);
          workspaceHub.flushPendingLeadTools(workspace);
        }
        return;
      }

      case "aside_send": {
        const hub = this.deps.asideHub;
        if (!hub) return asideResult({ ok: false, error: "Aside hub unavailable" });
        const parentWorkspaceId = msg.parentWorkspaceId;
        const anchorMessageId = msg.anchorMessageId;
        const content = msg.content;
        if (
          typeof parentWorkspaceId !== "string" ||
          typeof anchorMessageId !== "string" ||
          typeof content !== "string"
        ) {
          return asideResult({ ok: false, error: "Invalid aside_send payload" });
        }
        const advisors = Array.isArray(msg.advisors)
          ? (msg.advisors as AsideAdvisorSpec[])
          : undefined;
        if (
          advisors?.some(
            (s) =>
              s?.contextMode !== undefined && s.contextMode !== "fresh" && s.contextMode !== "fork",
          )
        ) {
          return asideResult({ ok: false, error: "Invalid aside contextMode" });
        }
        const targetAgentIds = Array.isArray(msg.targetAgentIds)
          ? msg.targetAgentIds.filter((v): v is string => typeof v === "string")
          : undefined;
        const retryTargetsOnly = msg.retryTargetsOnly === true;
        let quote: MessageQuote | undefined;
        if (msg.quote !== undefined) {
          const raw = msg.quote;
          if (
            !raw ||
            typeof raw !== "object" ||
            !("messageId" in raw) ||
            typeof raw.messageId !== "string" ||
            !("content" in raw) ||
            typeof raw.content !== "string"
          ) {
            return asideResult({ ok: false, error: "Invalid aside quote" });
          }
          const q = raw as Partial<MessageQuote>;
          quote = {
            ...q,
            messageId: raw.messageId,
            agentId: typeof q.agentId === "string" ? q.agentId : null,
            content: raw.content,
          };
        }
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
          const work = hub
            .sendAside({
              parentWorkspaceId,
              anchorMessageId,
              content,
              advisors,
              targetAgentIds,
              ...(retryTargetsOnly ? { retryTargetsOnly: true } : undefined),
              ...(quote ? { quote } : undefined),
              onAdmitted: sendResult,
            })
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
        const targetAsideId =
          typeof msg.asideId === "string"
            ? msg.asideId
            : typeof msg.workspaceId === "string"
              ? msg.workspaceId
              : "";
        const advisor = msg.advisor as AsideAdvisorSpec | undefined;
        if (
          !targetAsideId ||
          !advisor ||
          typeof advisor.name !== "string" ||
          typeof advisor.model !== "string" ||
          (advisor.contextMode !== undefined &&
            advisor.contextMode !== "fresh" &&
            advisor.contextMode !== "fork")
        ) {
          return asideResult({ ok: false, error: "Invalid aside_invite payload" });
        }
        return void this.deps.track(
          hub
            .inviteAdvisor(targetAsideId, advisor)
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

      case "aside_promote": {
        const hub = this.deps.asideHub;
        if (!hub) return asideResult({ ok: false, error: "Aside hub unavailable" });
        const targetAsideId =
          typeof msg.asideId === "string"
            ? msg.asideId
            : typeof msg.workspaceId === "string"
              ? msg.workspaceId
              : "";
        const agentId = typeof msg.agentId === "string" ? msg.agentId : "";
        if (!targetAsideId || !agentId) {
          return asideResult({ ok: false, error: "Invalid aside_promote payload" });
        }
        return void this.deps.track(
          hub
            .promoteAdvisor(targetAsideId, agentId)
            .then(({ aside: targetAside, newAgent }) =>
              asideResult({
                ok: true,
                asideId: targetAside.id,
                newAgentId: newAgent.id,
                newAgentName: newAgent.name,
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

      default:
        wsHub.sendError(ws, `Unknown message type: ${String(msg.type)}`);
    }
  }

  private handleSendMessage(
    ws: WebSocket,
    msg: Record<string, unknown>,
    reject: (message: string, retryable?: boolean) => void,
  ): void {
    const quote = msg.quote as MessageQuote | undefined;
    // send_receipt marks admission (persisted and broadcast into the transcript);
    // any later failure during dispatchPrompt is a delivery error, not a draft rejection.
    let receiptSent = false;
    let settleAdmission!: () => void;
    const admitted = new Promise<void>((resolve) => {
      settleAdmission = resolve;
    });
    const sendReceipt = () => {
      if (receiptSent) return;
      receiptSent = true;
      settleAdmission();
      if (typeof msg.requestId === "string")
        this.deps.wsHub.sendJson(ws, { type: "send_receipt", requestId: msg.requestId });
    };
    let images: RemoteImage[] | undefined;
    try {
      const rawImages = msg.images as Array<{ name: string; url: string }> | undefined;
      if (rawImages !== undefined && !Array.isArray(rawImages)) throw new Error("Invalid images");
      images = rawImages?.map((img) => ({
        name: img.name,
        url: img.url,
        path: path.join(this.deps.uploadsDir, path.basename(img.url)),
      }));
    } catch (error) {
      return reject(errorMessage(error));
    }
    const send = async () => {
      try {
        await this.deps.workspaceHub.sendMessage(
          msg.workspaceId as string,
          msg.content as string,
          msg.target as string | undefined,
          images,
          quote,
          sendReceipt,
        );
        sendReceipt();
      } catch (error) {
        settleAdmission();
        if (receiptSent) this.deps.wsHub.sendError(ws, errorMessage(error));
        else reject(errorMessage(error));
      }
    };
    // Sends keep their order even when one waits on an image download.
    const wsId = msg.workspaceId as string;
    const missing = images?.filter((img) => !fs.existsSync(img.path)) ?? [];
    const prev = this.sendOrder.get(wsId);
    if (!prev && missing.length === 0) return void this.deps.track(send());
    const next = (prev ?? Promise.resolve())
      .then(() => (missing.length ? this.deps.fetchRemoteImages(missing) : undefined))
      .then(() => {
        void this.deps.track(send());
        return admitted;
      })
      .catch((error: unknown) => {
        settleAdmission();
        reject(String(error));
      });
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
