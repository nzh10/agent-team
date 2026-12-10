import type { TracePage, TraceTarget, TraceWindow } from "../../../shared/subagent-trace";
import type { UiDialogAnswer } from "../../../shared/ui-dialog";
import {
  AUTO_RELOAD,
  AUTO_RELOAD_TARGET,
  type AsideAdvisorSpec,
  type AsideResult,
  type CancelQueuedOutcome,
  type Message,
  type MessageQuote,
  type ScheduleAction,
  type ScheduleCreateResult,
  type SendOutcome,
  type StreamEvent,
  type UiDialogRequest,
} from "../domain/client";
import { configureTelemetry, recordTelemetry } from "../ui/telemetry";
import { ClientStore, HIDDEN_FLUSH_MS, type ClientState } from "./clientStore";
import type { LiveNotice } from "./extensionUi";
import { clearQuestionDraft, reconcileQuestionDrafts } from "./questionDrafts";
import {
  AsideResultTracker,
  CancelQueuedTracker,
  ScheduleCreateTracker,
  SendTracker,
  SteerQueuedTracker,
  TraceTracker,
  UNKNOWN_STEER_ERROR,
  steerKey,
} from "./requestTrackers";
import { HEARTBEAT_MS, PROBE_TIMEOUT_MS, WsTransport } from "./wsTransport";

export { HEARTBEAT_MS, HIDDEN_FLUSH_MS, PROBE_TIMEOUT_MS, steerKey };
export type { ClientState, Message, StreamEvent };

export type ServerClientMode = "live" | "replay";

export interface ServerClientOptions {
  mode?: ServerClientMode;
}

function detectMode(): ServerClientMode {
  if (!import.meta.env.DEV || typeof window === "undefined") return "live";
  const params = new URLSearchParams(window.location.search);
  if (params.has("replay")) return "replay";
  return "live";
}

function readHtmlBuildId(): string | null {
  if (typeof document === "undefined") return null;
  const value = document.querySelector('meta[name="yaat-build"]')?.getAttribute("content")?.trim();
  return value || null;
}

export class ServerClient {
  readonly store: ClientStore;
  private readonly mode: ServerClientMode;
  private readonly transport: WsTransport;
  private readonly sendTracker = new SendTracker();
  private readonly cancelTracker = new CancelQueuedTracker();
  private readonly steerTracker: SteerQueuedTracker;
  private readonly scheduleTracker = new ScheduleCreateTracker();
  private readonly asideTracker = new AsideResultTracker();
  private readonly traceTracker = new TraceTracker();
  private readonly htmlBuildId: string | null = readHtmlBuildId();
  private buildId: string | null = this.htmlBuildId;
  private sendReceipt = false;
  // Initial (unpaged) history loads already sent and not yet answered:
  // several owners (jump seek, opened aside card, workspace sync) can ask
  // for the same first page in one commit, and it must go out once.
  private readonly initialLoads = new Set<string>();
  private stopped = true;

  constructor(options: ServerClientOptions = {}) {
    this.mode = options.mode ?? detectMode();
    this.store = new ClientStore({
      retainInactive: this.mode === "live",
      onReconcileQuestionDrafts: reconcileQuestionDrafts,
      onClearQuestionDraft: clearQuestionDraft,
    });
    this.steerTracker = new SteerQueuedTracker((keys) => this.store.setPendingSteers(keys));
    this.transport = new WsTransport({
      onConnecting: () => {
        this.store.setSnapshotReady(false);
        this.failInFlightRequests(UNKNOWN_STEER_ERROR);
      },
      onOpen: (epoch) => {
        this.initialLoads.clear();
        this.store.setConnected(true, epoch);
        this.refreshQuota(false);
      },
      onClose: () => {
        this.failInFlightRequests(UNKNOWN_STEER_ERROR);
        this.store.setConnected(false);
        this.store.setRecheckingCodexAuth(false);
      },
      onFrame: (msg) => this.handleServerMessage(msg),
      onVisible: () => this.refreshQuota(false),
    });
  }

  getState = (): ClientState => this.store.getState();

  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  start = (): void => {
    if (!this.stopped) return;
    this.stopped = false;
    // Load dev replay dynamically under import.meta.env.DEV so Vite drops it from production builds.
    if (import.meta.env.DEV && this.mode === "replay") {
      this.store.setConnected(true);
      void import("../dev/replay").then(({ startReplay }) => {
        if (this.stopped) return;
        return startReplay(this.handleServerMessage).catch((e) => console.error("[replay]", e));
      });
      return;
    }
    this.transport.start();
  };

  stop = (): void => {
    this.stopped = true;
    this.transport.stop();
    this.store.dispose();
    this.traceTracker.dispose();
    this.sendTracker.failAll();
    this.cancelTracker.failAll();
    this.steerTracker.failAll();
    this.scheduleTracker.failAll();
    this.asideTracker.failAll();
  };

  private failInFlightRequests(steerError?: string): void {
    this.sendTracker.failAll();
    this.cancelTracker.failAll();
    this.steerTracker.failAll(steerError);
    this.scheduleTracker.failAll();
    this.asideTracker.failAll();
  }

  private send = (data: { type: string; [key: string]: unknown }, userIntent = false): boolean =>
    this.transport.send(data, userIntent);

  handleServerMessage = (msg: Record<string, unknown>): void => {
    const workspaceId = msg.workspaceId as string;
    switch (msg.type) {
      case "init": {
        this.sendReceipt = msg.sendReceipt === true;
        const buildId = typeof msg.buildId === "string" && msg.buildId ? msg.buildId : undefined;
        if (buildId && this.buildId && this.buildId !== buildId && this.htmlBuildId !== buildId) {
          let lastReloadTarget: string | null = null;
          try {
            lastReloadTarget = sessionStorage.getItem(AUTO_RELOAD_TARGET);
          } catch {}
          if (lastReloadTarget !== buildId) {
            // The server was redeployed while we were connected (or a cached
            // HTML shell is stale); pick up the new bundle instead of running
            // stale code against it. Require the loop guard to persist when an
            // HTML buildId is present so blocked storage cannot loop forever.
            let persisted = false;
            try {
              sessionStorage.setItem(AUTO_RELOAD_TARGET, buildId);
              persisted = true;
              sessionStorage.setItem(AUTO_RELOAD, "1");
            } catch {}
            if (persisted || this.htmlBuildId === null) {
              window.location.reload();
              return;
            }
          }
        }
        if (buildId) {
          this.buildId = buildId;
          if (this.htmlBuildId === null || this.htmlBuildId === buildId) {
            try {
              sessionStorage.removeItem(AUTO_RELOAD_TARGET);
            } catch {}
          }
        }
        const config = msg.config as { telemetryEnabled?: boolean };
        configureTelemetry(config.telemetryEnabled === true);
        this.store.applyFrame(msg, this.transport.getEpoch());
        break;
      }

      case "telemetry_config":
        configureTelemetry(msg.telemetryEnabled === true);
        break;

      case "workspace_messages": {
        // Only a first-page reply retires an initial load; a paged (older)
        // reply must not clear a still-pending first page.
        if (!msg.before) this.initialLoads.delete(workspaceId);
        if (Array.isArray(msg.asides)) {
          for (const child of msg.asides as Array<{ workspaceId?: unknown; before?: unknown }>) {
            if (typeof child.workspaceId === "string" && !child.before) {
              this.initialLoads.delete(child.workspaceId);
            }
          }
        }
        const downgraded = this.store.applyFrame(msg)?.downgradedMessageIds;
        if (downgraded?.length && this.transport.isOpen()) {
          const downgradedSet = new Set(downgraded);
          const affectedIds = new Set<string>([workspaceId]);
          if (Array.isArray(msg.asides)) {
            for (const child of msg.asides as Array<{ workspaceId?: unknown }>) {
              if (typeof child.workspaceId === "string") affectedIds.add(child.workspaceId);
            }
          }
          const state = this.store.getState();
          for (const target of [...state.workspaces, ...state.asides]) {
            if (!affectedIds.has(target.id)) continue;
            for (const m of target.messages) {
              if (downgradedSet.has(m.id) && m.detail === "summary") {
                this.send({
                  type: "load_message_details",
                  workspaceId: target.id,
                  messageId: m.id,
                });
              }
            }
          }
        }
        break;
      }

      case "workspace_deleted":
        this.initialLoads.delete(workspaceId);
        this.store.applyFrame(msg);
        break;

      case "aside_created":
        this.store.applyFrame(msg);
        break;

      case "aside_result": {
        const result: AsideResult = {
          ok: msg.ok === true,
          ...(typeof msg.asideId === "string" && { asideId: msg.asideId }),
          ...(typeof msg.newAgentId === "string" && { newAgentId: msg.newAgentId }),
          ...(typeof msg.newAgentName === "string" && { newAgentName: msg.newAgentName }),
          ...(Array.isArray(msg.failedAgentIds) && {
            failedAgentIds: msg.failedAgentIds.filter((id): id is string => typeof id === "string"),
          }),
          ...(typeof msg.error === "string" && { error: msg.error }),
        };
        this.asideTracker.resolve(String(msg.requestId), result);
        break;
      }

      case "subagent_trace_page":
        this.traceTracker.deliver(msg);
        break;

      case "message_removed":
        this.cancelTracker.noteMessageRemoved(workspaceId, msg.messageId as string);
        this.store.applyFrame(msg);
        break;

      case "cancel_queued_result":
        this.cancelTracker.resolve(
          String(msg.requestId),
          msg.cancelled,
          msg.message as Message | undefined,
        );
        break;

      case "steer_queued_result":
        this.steerTracker.resolve(
          workspaceId,
          msg.messageId as string,
          msg.requestId,
          msg.expectedTurnId,
          msg.ok,
          msg.error,
        );
        break;

      case "pong":
        // Answer to a liveness probe; receipt alone clears the timer.
        break;

      case "send_receipt":
        this.sendTracker.accept(String(msg.requestId));
        break;

      case "schedule_created":
        this.scheduleTracker.resolveCreated(String(msg.requestId), msg.runAt as number);
        break;

      case "error":
        if (typeof msg.requestId === "string") {
          this.scheduleTracker.reject(msg.requestId, String(msg.message));
          this.sendTracker.reject(msg.requestId);
          this.cancelTracker.reject(msg.requestId);
          this.steerTracker.rejectByRequestId(msg.requestId);
          this.asideTracker.reject(msg.requestId, String(msg.message));
        } else {
          // An un-correlated error (e.g. unreadable history for a load) must
          // not poison initial-load dedupe for the rest of this socket epoch.
          // A failed root refresh also releases cached open asides waiting
          // on that root's epoch so they can load themselves standalone.
          if (typeof workspaceId === "string" && workspaceId) {
            this.store.markRefreshAttempted([workspaceId]);
            this.initialLoads.delete(workspaceId);
          } else {
            this.store.markRefreshAttempted(this.initialLoads);
            this.initialLoads.clear();
          }
        }
        console.error("[server]", msg.message);
        this.store.setLastError(String(msg.message));
        break;

      default:
        this.store.applyFrame(msg);
    }
  };

  setActiveTranscript = (workspaceId: string | null): void => {
    this.store.setActiveTranscript(workspaceId);
  };

  dismissNotice = (notice: LiveNotice): void => {
    this.store.dismissNotice(notice);
  };

  showError = (error: string | null): void => {
    this.store.setLastError(error);
  };

  clearError = (): void => {
    this.store.setLastError(null);
  };

  refreshQuota = (force = true, providers?: readonly string[]): boolean =>
    this.send(
      {
        type: "refresh_quota",
        force,
        ...(providers ? { providers: [...providers] } : {}),
      },
      force,
    );

  recheckCodexAuth = (): void => {
    if (!this.send({ type: "recheck_codex_auth" })) return;
    this.store.setRecheckingCodexAuth(true);
  };

  createWorkspace = (name: string, path: string, hostId?: string, projectName?: string): boolean =>
    this.send({ type: "create_workspace", name, path, hostId, projectName });

  createProject = (name: string, root: string | null): boolean =>
    this.send({ type: "create_project", name, root });

  renameProject = (projectId: string, name: string): boolean =>
    this.send({ type: "rename_project", projectId, name });

  sealProject = (projectId: string, reason?: string): boolean =>
    this.send({ type: "seal_project", projectId, reason });

  deleteProject = (projectId: string): boolean => this.send({ type: "delete_project", projectId });

  archiveProject = (projectId: string, archived: boolean): boolean =>
    this.send({ type: "archive_project", projectId, archived });

  // One project's archived sessions, or (null) those in no project.
  purgeArchived = (projectId: string | null): boolean =>
    this.send({ type: "purge_archived", projectId });

  deleteWorkspace = (workspaceId: string): boolean =>
    this.send({ type: "delete_workspace", workspaceId });

  markSeen = (workspaceId: string): boolean => this.send({ type: "mark_seen", workspaceId });

  archiveWorkspace = (workspaceId: string): boolean =>
    this.send({ type: "archive_workspace", workspaceId }, true);

  unarchiveWorkspace = (workspaceId: string): boolean =>
    this.send({ type: "unarchive_workspace", workspaceId }, true);

  setReporting = (workspaceId: string, reports: boolean): boolean =>
    this.send({ type: "set_reporting", workspaceId, reports });

  setEffort = (workspaceId: string, agentId: string, effort: string): boolean =>
    this.send({ type: "set_effort", workspaceId, agentId, effort }, true);

  cancelQueued = (workspaceId: string, messageId: string): Promise<CancelQueuedOutcome> => {
    const requestId = this.cancelTracker.nextId();
    return new Promise<CancelQueuedOutcome>((resolve) => {
      this.cancelTracker.track(requestId, workspaceId, messageId, resolve);
      if (!this.send({ type: "cancel_queued", workspaceId, messageId, requestId }, true)) {
        this.cancelTracker.resolve(requestId, undefined);
      }
    });
  };

  steerQueued = (workspaceId: string, messageId: string, expectedTurnId: string): void => {
    if (this.steerTracker.has(workspaceId, messageId)) return;
    const requestId = this.steerTracker.nextId();
    this.steerTracker.track(workspaceId, messageId, expectedTurnId, requestId, (error) => {
      if (error) this.store.setLastError(error);
    });
    if (
      !this.send({ type: "steer_queued", workspaceId, messageId, expectedTurnId, requestId }, true)
    ) {
      this.steerTracker.resolve(
        workspaceId,
        messageId,
        requestId,
        expectedTurnId,
        false,
        "Not connected. The steer request was not sent.",
      );
    }
  };

  isSteerPending = (workspaceId: string, messageId: string): boolean =>
    this.store.getState().pendingSteers.has(steerKey(workspaceId, messageId));

  createSchedule = (
    workspaceId: string,
    text: string,
    runAt: number,
    agentId?: string,
  ): Promise<ScheduleCreateResult> => {
    const requestId = this.scheduleTracker.nextId();
    return new Promise<ScheduleCreateResult>((resolve) => {
      this.scheduleTracker.track(requestId, resolve);
      if (!this.send({ type: "schedule_create", workspaceId, text, runAt, agentId, requestId })) {
        this.scheduleTracker.reject(requestId, "Not connected. Reconnect and try again.");
      }
    });
  };

  actOnSchedule = (type: ScheduleAction, workspaceId: string, id: string): boolean =>
    this.send({ type, workspaceId, id });

  loadMessageDetails = (workspaceId: string, messageId: string): boolean =>
    this.send({ type: "load_message_details", workspaceId, messageId }, true);

  abort = (workspaceId: string, agentId?: string): boolean =>
    this.send({ type: "abort", workspaceId, agentId }, true);

  // A stop intent may fan out to several running turns; tasks and wake-ups go on.
  interrupt = (workspaceId: string, agentIds?: string[], dialog?: UiDialogRequest): void => {
    for (const [i, agentId] of (agentIds ?? [undefined]).entries()) {
      this.send(
        {
          type: "interrupt",
          workspaceId,
          agentId,
          ...(dialog && {
            requestId: dialog.requestId,
            processGeneration: dialog.processGeneration,
          }),
        },
        i === 0,
      );
    }
  };

  addAgent = (
    workspaceId: string,
    name: string,
    model: string,
    avatar: string,
    color: string,
    effort?: string,
  ): boolean => this.send({ type: "add_agent", workspaceId, name, model, avatar, color, effort });

  removeAgent = (workspaceId: string, agentId: string): boolean =>
    this.send({ type: "remove_agent", workspaceId, agentId });

  cancelWakeup = (workspaceId: string, agentId: string): boolean =>
    this.send({ type: "cancel_wakeup", workspaceId, agentId }, true);

  clearContext = (workspaceId: string, agentId: string): boolean =>
    this.send({ type: "clear_context", workspaceId, agentId });

  searchServer = (query: string): boolean => this.send({ type: "search", query });

  listDirs = (prefix: string): boolean => this.send({ type: "list_dirs", prefix });

  setUiDialogDraft = (dialog: UiDialogRequest, draft: string): void => {
    this.store.updateDialog(dialog, { draft });
  };

  respondUiDialog = (dialog: UiDialogRequest, answer: UiDialogAnswer): boolean => {
    if (dialog.answeredEpoch !== undefined) return false;
    const sent = this.send({
      type: "ui_dialog_response",
      workspaceId: dialog.workspaceId,
      agentId: dialog.agentId,
      processGeneration: dialog.processGeneration,
      requestId: dialog.requestId,
      ...answer,
    });
    if (sent) {
      this.store.updateDialog(dialog, {
        answeredEpoch: this.transport.getEpoch(),
        rejection: undefined,
      });
    }
    return sent;
  };

  loadMessages = (wsId: string, before?: number, pageSize?: number): boolean => {
    // Small screens get smaller first pages; scrolling back fetches more.
    const limit =
      pageSize ??
      (before != null ? 50 : typeof window !== "undefined" && window.innerWidth < 768 ? 25 : 50);
    if (before == null) {
      if (this.initialLoads.has(wsId)) return true;
      const sentInitial = this.send({ type: "load_messages", workspaceId: wsId, before, limit });
      if (sentInitial) this.initialLoads.add(wsId);
      return sentInitial;
    }
    const requested = this.send({ type: "load_messages", workspaceId: wsId, before, limit });
    if (requested) {
      recordTelemetry("chat.history_page");
      this.store.markLoadingOlder(wsId, before);
    }
    return requested;
  };

  // An open trace can refetch as new events arrive. Its toggle is tracked
  // at the UI, not here at the effect-driven request.
  requestSubagentTrace = (
    target: TraceTarget,
    window: TraceWindow,
    receive: (page: TracePage) => void,
  ): (() => void) => {
    const id = this.traceTracker.nextId();
    const cancel = this.traceTracker.track(id, receive);
    if (target.workspaceId === "replay-demo") {
      void import("../dev/replayFixture").then(({ demoTracePage }) =>
        this.handleServerMessage({ ...demoTracePage(id, target, window) }),
      );
    } else if (!this.send({ type: "load_subagent_trace", ...target, ...window, requestId: id })) {
      cancel();
    }
    return cancel;
  };

  cancelSubagent = (wsId: string, agentId: string, taskId: string): void => {
    if (wsId === "replay-demo") {
      // Demo workspace exists only client-side; emulate the stop locally.
      recordTelemetry("chat.stop");
      void import("../dev/replayFixture").then(({ cancelDemoSubagent }) =>
        cancelDemoSubagent(this.handleServerMessage, taskId),
      );
      return;
    }
    this.send({ type: "cancel_subagent", workspaceId: wsId, agentId, taskId }, true);
  };

  // Plays the synthetic rendering-review fixture through the same dispatch
  // path as live server frames. Returns the demo workspace id.
  startReplayDemo = (): string => {
    void import("../dev/replayFixture").then(({ startDemoReplay }) =>
      startDemoReplay(this.handleServerMessage).catch((e) => console.error("[replay-demo]", e)),
    );
    return "replay-demo";
  };

  // Resolves to whether the message went out; the caller keeps the draft
  // otherwise. A socket under probe may be dead (the phone just woke up),
  // so a send waits for the verdict rather than writing into it.
  sendMessage = async (
    wsId: string,
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string }>,
    quote?: MessageQuote,
    source?: "composer",
  ): Promise<SendOutcome> => {
    if (this.transport.isProbing()) await this.transport.waitForProbe();
    const data = { type: "send_message", workspaceId: wsId, content, target, images, quote };
    if (source === "composer") {
      const origin = quote?.workspaceId;
      recordTelemetry(
        !origin ? "chat.send" : origin === wsId ? "chat.send_quote_same" : "chat.send_quote_cross",
      );
    }
    const outcome = !this.sendReceipt
      ? this.send(data)
        ? "unknown"
        : "not_sent"
      : await new Promise<SendOutcome>((resolve) => {
          const requestId = this.sendTracker.nextId();
          this.sendTracker.track(requestId, resolve);
          if (!this.send({ ...data, requestId })) {
            this.sendTracker.notSent(requestId);
          }
        });
    if (outcome === "unknown") {
      this.store.setLastError(
        "Delivery is unconfirmed. Check the conversation before sending again.",
      );
    } else if (outcome === "not_sent") {
      this.store.setLastError("Not connected: the message was not sent. You can retry.");
    }
    return outcome;
  };

  private requestAside = (
    payload: { type: string; [key: string]: unknown },
    userIntent = true,
  ): Promise<AsideResult> => {
    const requestId = this.asideTracker.nextId();
    return new Promise<AsideResult>((resolve) => {
      this.asideTracker.track(requestId, resolve);
      if (!this.send({ ...payload, requestId }, userIntent)) {
        this.asideTracker.reject(requestId, "Not connected. Reconnect and try again.");
      }
    });
  };

  sendAside = async (params: {
    parentWorkspaceId: string;
    anchorMessageId: string;
    content: string;
    advisors?: AsideAdvisorSpec[];
    targetAgentIds?: string[];
    retryTargetsOnly?: boolean;
    quote?: MessageQuote;
  }): Promise<AsideResult> => {
    if (this.transport.isProbing()) await this.transport.waitForProbe();
    return this.requestAside({
      type: "aside_send",
      parentWorkspaceId: params.parentWorkspaceId,
      anchorMessageId: params.anchorMessageId,
      content: params.content,
      ...(params.advisors?.length ? { advisors: params.advisors } : {}),
      ...(params.targetAgentIds?.length ? { targetAgentIds: params.targetAgentIds } : {}),
      ...(params.retryTargetsOnly ? { retryTargetsOnly: true } : {}),
      ...(params.quote ? { quote: params.quote } : {}),
    });
  };

  inviteAsideAdvisor = (asideId: string, advisor: AsideAdvisorSpec): Promise<AsideResult> =>
    this.requestAside({ type: "aside_invite", asideId, advisor });

  promoteAsideAdvisor = (asideId: string, agentId: string): Promise<AsideResult> =>
    this.requestAside({ type: "aside_promote", asideId, agentId });
}
