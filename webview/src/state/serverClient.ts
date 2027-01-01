import type { MemoryWsEvent } from "../../../shared/memory";
import type { TracePage, TraceTarget, TraceWindow } from "../../../shared/subagent-trace";
import type { UiDialogAnswer } from "../../../shared/ui-dialog";
import type {
  ArchivedTarget,
  ClientWsMessage,
  ServerWsMessage,
  TurnDescriptor,
  WorkspaceMessagesFrame,
} from "../../../shared/ws-protocol";
import {
  type AsideAdvisorSpec,
  type AsideResult,
  type CancelQueuedOutcome,
  type Message,
  type MessageQuote,
  type ScheduleAction,
  type ScheduleCreateResult,
  type SearchScope,
  type SendOutcome,
  type StreamEvent,
  type UiDialogRequest,
  type Workspace,
} from "../domain/client";
import { configureTelemetry, recordTelemetry } from "../ui/telemetry";
import { ClientStore, HIDDEN_FLUSH_MS, type ClientState } from "./clientStore";
import { clearLocalTailSnapshot, writeLocalTailSnapshot } from "./localTailSnapshot";
import type { LiveNotice } from "./extensionUi";
import { clearQuestionDraft, loadQuestionDraft, reconcileQuestionDrafts } from "./questionDrafts";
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
type MessagePeek = (message: Message | undefined, prompt?: Message) => void;

export interface ServerClientOptions {
  mode?: ServerClientMode;
}

function detectMode(): ServerClientMode {
  if (!import.meta.env.DEV || typeof window === "undefined") return "live";
  const params = new URLSearchParams(window.location.search);
  if (params.has("replay")) return "replay";
  return "live";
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
  private readonly wantedDetails = new Map<string, Set<string>>();
  // Initial (unpaged) history loads already sent and not yet answered:
  // several owners (jump seek, opened aside card, workspace sync) can ask
  // for the same first page in one commit, and it must go out once.
  private readonly initialLoads = new Set<string>();
  private readonly aroundLoads = new Map<string, Array<"preload" | "adopted" | "stale">>();
  private preloadedAround?: WorkspaceMessagesFrame;
  private handshakeTail?: {
    workspaceId: string | null;
    queued: Map<string, { limit: number; preload?: true }>;
  };
  private unsubscribeSnapshot?: () => void;
  private snapshotTimer?: ReturnType<typeof setTimeout>;
  private snapshotWorkspace?: Workspace;
  private readonly messagePeeks = new Map<string, MessagePeek[]>();
  private stopped = true;
  private tabCue?: { title: string; icon: HTMLLinkElement };
  private turnSequence = 0;
  private turnRequest?: { wsId: string; reqId: string; receive: (turns: TurnDescriptor[]) => void };

  constructor(options: ServerClientOptions = {}) {
    this.mode = options.mode ?? detectMode();
    this.store = new ClientStore({
      retainInactive: this.mode === "live",
      hydrateTailSnapshot: this.mode === "live",
      onReconcileQuestionDrafts: reconcileQuestionDrafts,
      onClearQuestionDraft: clearQuestionDraft,
      onLoadQuestionDraft: loadQuestionDraft,
    });
    this.steerTracker = new SteerQueuedTracker((keys) => this.store.setPendingSteers(keys));
    this.transport = new WsTransport({
      onConnecting: () => {
        this.store.setSnapshotReady(false);
        this.failInFlightRequests(UNKNOWN_STEER_ERROR);
      },
      onOpen: (epoch, workspaceId) => {
        this.handshakeTail = { workspaceId, queued: new Map() };
        this.initialLoads.clear();
        this.messagePeeks.clear();
        this.store.setConnected(true, epoch);
        this.refreshQuota(false);
      },
      onClose: () => {
        this.clearHistoryRequests();
        this.messagePeeks.clear();
        this.store.clearLoadingHistory();
        this.failInFlightRequests(UNKNOWN_STEER_ERROR);
        this.store.setConnected(false);
        this.store.setRecheckingCodexAuth(false);
      },
      onFrame: (msg) => this.handleServerMessage(msg),
      onVisible: () => {
        this.clearTabCue();
        this.refreshQuota(false);
      },
    });
  }

  private readonly memoryListeners = new Set<(event: MemoryWsEvent) => void>();

  getState = (): ClientState => this.store.getState();

  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  subscribeMemoryEvents = (listener: (event: MemoryWsEvent) => void): (() => void) => {
    this.memoryListeners.add(listener);
    return () => {
      this.memoryListeners.delete(listener);
    };
  };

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
    if (this.mode === "live" && !new URLSearchParams(location.search).has("replay")) {
      this.unsubscribeSnapshot = this.store.subscribe(this.scheduleTailSnapshot);
      document.addEventListener("visibilitychange", this.onSnapshotVisibility);
    }
    this.transport.start();
  };

  private clearTabCue() {
    if (!this.tabCue) return;
    document.title = this.tabCue.title;
    this.tabCue.icon.remove();
    this.tabCue = undefined;
  }

  stop = (): void => {
    this.stopped = true;
    this.clearTabCue();
    this.turnRequest = undefined;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = undefined;
    document.removeEventListener("visibilitychange", this.onSnapshotVisibility);
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = undefined;
    this.snapshotWorkspace = undefined;
    this.clearHistoryRequests();
    this.transport.stop();
    this.store.dispose();
    this.traceTracker.dispose();
    this.sendTracker.failAll();
    this.cancelTracker.failAll();
    this.steerTracker.failAll();
    this.scheduleTracker.failAll();
    this.asideTracker.failAll();
  };

  private activeSnapshot(): Workspace | undefined {
    const { workspaces, activeTranscriptId, snapshotReady, connectionEpoch } = this.getState();
    if (!snapshotReady) return;
    return workspaces.find(
      (w) =>
        w.id === activeTranscriptId &&
        w.messagesLoaded &&
        !w.hasNewer &&
        w.messagesEpoch === connectionEpoch,
    );
  }

  private readonly scheduleTailSnapshot = () => {
    const workspace = this.activeSnapshot();
    if (workspace === this.snapshotWorkspace) return;
    this.snapshotWorkspace = workspace;
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = workspace ? setTimeout(this.persistTailSnapshot, 500) : undefined;
  };

  private readonly persistTailSnapshot = () => {
    if (this.snapshotTimer === undefined) return;
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = undefined;
    if (this.snapshotWorkspace) writeLocalTailSnapshot(this.snapshotWorkspace);
  };

  private readonly onSnapshotVisibility = () => {
    if (document.visibilityState !== "hidden") return;
    this.store.flushStreamEvents();
    this.persistTailSnapshot();
  };

  private clearHistoryRequests(): void {
    this.handshakeTail = undefined;
    this.initialLoads.clear();
    this.aroundLoads.clear();
    this.preloadedAround = undefined;
  }

  clearProvisionalSnapshot = (): void => {
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = undefined;
    this.snapshotWorkspace = undefined;
    clearLocalTailSnapshot();
    this.store.clearProvisionalSnapshot();
  };

  private readonly finishHandshakeTail = () => {
    const handshake = this.handshakeTail;
    this.handshakeTail = undefined;
    for (const [wsId, { limit, preload }] of handshake?.queued ?? []) {
      if (!this.hasFreshTail(wsId)) this.requestTail(wsId, limit, preload);
    }
  };

  private hasFreshTail(wsId: string): boolean {
    const { workspaces, asides, connectionEpoch } = this.getState();
    const ws = workspaces.find((w) => w.id === wsId) ?? asides.find((w) => w.id === wsId);
    return !!ws?.messagesLoaded && !ws.hasNewer && ws.messagesEpoch === connectionEpoch;
  }

  private failInFlightRequests(steerError?: string): void {
    this.sendTracker.markDisconnected();
    this.cancelTracker.failAll();
    this.steerTracker.failAll(steerError);
    this.turnRequest = undefined;
    this.scheduleTracker.failAll();
    this.asideTracker.failAll();
  }

  private send = (data: ClientWsMessage, userIntent?: boolean): boolean =>
    this.transport.send(data, userIntent);

  handleServerMessage = (msg: ServerWsMessage): void => {
    switch (msg.type) {
      case "init": {
        configureTelemetry(msg.config?.telemetryEnabled === true);
        this.store.applyFrame(msg, this.transport.getEpoch());
        // When the server promises a piggybacked tail right behind init, hold
        // queued reads until either that tail or system_status arrives (no
        // fixed timer that slow 4G links could race). Otherwise release now.
        if (this.handshakeTail && !msg.tailPiggybacked) this.finishHandshakeTail();
        this.sendTracker.reconcileInit(msg.admittedRequestIds);
        const { workspaces, asides } = this.store.getState();
        const ids = new Set([...workspaces, ...asides].map((w) => w.id));
        for (const id of this.wantedDetails.keys()) if (!ids.has(id)) this.wantedDetails.delete(id);
        break;
      }

      case "system_status":
        this.finishHandshakeTail();
        this.store.applyFrame(msg);
        break;

      case "workspaces_archive":
        this.store.applyFrame(msg);
        break;

      case "telemetry_config":
        configureTelemetry(msg.telemetryEnabled === true);
        break;

      case "memory_event":
        for (const listener of this.memoryListeners) listener(msg.event);
        break;

      case "turns_list": {
        const request = this.turnRequest;
        if (request && request.wsId === msg.wsId && request.reqId === msg.reqId) {
          this.turnRequest = undefined;
          request.receive(msg.turns);
        }
        break;
      }
      case "workspace_messages": {
        const { workspaceId } = msg;
        // Never let a canceled preview satisfy a concurrent transcript jump to the same row.
        if (msg.peek) {
          const peekKey = `${workspaceId}\0${msg.around}`;
          const callbacks = this.messagePeeks.get(peekKey);
          if (callbacks) {
            this.messagePeeks.delete(peekKey);
            for (const cb of callbacks) cb(msg.messages.at(-1), msg.messages.at(-2));
          }
          break;
        }
        if (msg.around) {
          const key = `${workspaceId}\0${msg.around}`;
          const queue = this.aroundLoads.get(key);
          const state = queue?.shift();
          if (queue && queue.length === 0) this.aroundLoads.delete(key);
          if (state === "stale") break;
          if (state === "preload") {
            this.preloadedAround = msg;
            break;
          }
        }
        // Only a first-page reply retires an initial load; a paged (older/newer/around)
        // reply must not clear a still-pending first page.
        if (msg.before == null && msg.after == null && msg.around == null) {
          this.initialLoads.delete(workspaceId);
          this.handshakeTail?.queued.delete(workspaceId);
        }
        if (Array.isArray(msg.asides)) {
          for (const child of msg.asides) {
            if (child.before == null && child.after == null && child.around == null) {
              this.initialLoads.delete(child.workspaceId);
              this.handshakeTail?.queued.delete(child.workspaceId);
            }
          }
        }
        this.store.applyFrame(msg);
        const { workspaces, asides } = this.store.getState();
        for (const message of msg.messages) this.sendTracker.reconcileMessage(workspaceId, message);
        for (const page of [msg, ...(msg.asides ?? [])]) {
          const wanted = this.wantedDetails.get(page.workspaceId);
          if (!wanted?.size) continue;
          const target =
            workspaces.find((w) => w.id === page.workspaceId) ??
            asides.find((w) => w.id === page.workspaceId);
          for (const m of target?.messages ?? []) {
            if (m.detail === "summary" && wanted.has(m.id))
              this.send({
                type: "load_message_details",
                workspaceId: page.workspaceId,
                messageId: m.id,
              });
          }
        }
        break;
      }

      case "workspace_updated":
        this.invalidateAroundPreloads(msg.workspace.id);
        if (msg.attentionTitle && document.visibilityState === "hidden") {
          if (!this.tabCue) {
            const icon = document.createElement("link");
            icon.rel = "icon";
            icon.href =
              'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="%23e5a02a"/></svg>';
            document.head.append(icon);
            this.tabCue = { title: document.title, icon };
          }
          document.title = `• ${msg.attentionTitle}`;
        }
        this.store.applyFrame(msg);
        break;

      case "workspace_deleted":
        this.clearAroundPreloads(msg.workspaceId);
        this.wantedDetails.delete(msg.workspaceId);
        this.initialLoads.delete(msg.workspaceId);
        this.store.applyFrame(msg);
        break;

      case "aside_created":
        if (msg.aside.aside?.parentWorkspaceId) {
          this.invalidateAroundPreloads(msg.aside.aside.parentWorkspaceId);
        }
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

      case "new_message":
        this.invalidateAroundPreloads(msg.workspaceId);
        this.store.applyFrame(msg);
        this.sendTracker.reconcileMessage(msg.workspaceId, msg.message);
        break;

      case "stream_event":
      case "message_done":
      case "message_details":
      case "workspace_archived":
      case "workspace_unarchived":
        this.invalidateAroundPreloads(msg.workspaceId);
        this.store.applyFrame(msg);
        break;

      case "message_removed":
        this.invalidateAroundPreloads(msg.workspaceId);
        this.cancelTracker.noteMessageRemoved(msg.workspaceId, msg.messageId);
        this.store.applyFrame(msg);
        break;

      case "cancel_queued_result":
        this.cancelTracker.resolve(String(msg.requestId), msg.cancelled, msg.message);
        break;

      case "steer_queued_result":
        this.steerTracker.resolve(
          msg.workspaceId,
          msg.messageId,
          msg.requestId,
          msg.expectedTurnId,
          msg.ok,
          msg.error,
        );
        break;

      case "pong":
        // Answer to a liveness probe; receipt alone clears the timer.
        break;

      case "chat_created":
        this.onChatCreated?.(msg.workspaceId);
        break;
      case "send_receipt":
        this.sendTracker.accept(String(msg.requestId), msg.conversational);
        break;

      case "schedule_created":
        this.scheduleTracker.resolveCreated(String(msg.requestId), msg.runAt);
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
          if (typeof msg.workspaceId === "string" && msg.workspaceId) {
            this.clearAroundPreloads(msg.workspaceId);
            this.store.markRefreshAttempted([msg.workspaceId]);
            this.store.clearLoadingHistory([msg.workspaceId]);
            this.initialLoads.delete(msg.workspaceId);
          } else {
            this.aroundLoads.clear();
            this.preloadedAround = undefined;
            this.store.markRefreshAttempted(this.initialLoads);
            this.store.clearLoadingHistory();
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
    // Transcript choices reset when the reader switches rooms.
    this.wantedDetails.clear();
    this.store.setActiveTranscript(workspaceId);
  };

  dismissExpiredDialog = (key: string): void => {
    this.store.dismissExpiredDialog(key);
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

  refreshQuota = (force = true): boolean => this.send({ type: "refresh_quota", force }, force);

  recheckCodexAuth = (): void => {
    if (!this.send({ type: "recheck_codex_auth" })) return;
    this.store.setRecheckingCodexAuth(true);
  };

  onChatCreated?: (id: string) => void;
  createChat = (
    name: string,
    model: string,
    avatar: string,
    color: string,
    effort?: string,
    title?: string,
  ) => {
    if (!this.send({ type: "create_chat_with_agent", name, model, avatar, color, effort, title }))
      this.store.setLastError("Not connected. Reconnect to start a chat.");
  };
  renameChat = (workspaceId: string, title: string) => {
    if (!this.send({ type: "rename_chat", workspaceId, title }))
      this.store.setLastError("Not connected. Reconnect to rename a chat.");
  };
  promoteChat = (workspaceId: string, primaryAgentId?: string) =>
    this.send({ type: "promote_chat", workspaceId, primaryAgentId });
  attachRepo = (projectId: string, root: string) =>
    this.send({ type: "attach_repo", projectId, root });
  orderProjects = (ids: string[]) => this.send({ type: "order_projects", ids });
  orderSessions = (projectId: string, ids: string[]) =>
    this.send({ type: "order_sessions", projectId, ids });
  visitWorkspace = (workspaceId: string) =>
    this.send({ type: "visit_workspace", workspaceId }, false);

  createWorkspace = (name: string, path: string, hostId?: string, projectName?: string): boolean =>
    this.send({ type: "create_workspace", name, path, hostId, projectName });

  createProject = (name: string, root: string | null): boolean =>
    this.send({ type: "create_project", name, root });

  renameProject = (projectId: string, name: string): boolean =>
    this.send({ type: "rename_project", projectId, name });

  sealProject = (projectId: string, reason?: string): boolean =>
    this.send({ type: "seal_project", projectId, reason });

  unsealProject = (projectId: string): boolean => this.send({ type: "unseal_project", projectId });

  deleteProject = (projectId: string): boolean => this.send({ type: "delete_project", projectId });

  archiveProject = (projectId: string, archived: boolean): boolean =>
    this.send({ type: "archive_project", projectId, archived });

  // One project's archived sessions, or (null) those in no project.
  purgeArchived = (projectId: string | null): boolean =>
    this.send({ type: "purge_archived", projectId });

  deleteArchivedMatches = (targets: ArchivedTarget[]): void => {
    // Old servers ignore extra fields on purge_archived and would delete the whole scope.
    const state = this.getState();
    if (
      !state.snapshotReady ||
      !state.deleteArchivedMatches ||
      !this.send({ type: "delete_archived_matches", targets })
    )
      this.showError("Could not send the archive deletion request.");
  };

  deleteWorkspace = (workspaceId: string): boolean =>
    this.send({ type: "delete_workspace", workspaceId, sessionOnly: true });

  markSeen = (workspaceId: string): boolean => this.send({ type: "mark_seen", workspaceId });

  archiveWorkspace = (workspaceId: string): boolean =>
    this.send({ type: "archive_workspace", workspaceId });

  unarchiveWorkspace = (workspaceId: string): boolean =>
    this.send({ type: "unarchive_workspace", workspaceId });

  setReporting = (workspaceId: string, reports: boolean): boolean =>
    this.send({ type: "set_reporting", workspaceId, reports });

  setEffort = (workspaceId: string, agentId: string, effort: string): boolean =>
    this.send({ type: "set_effort", workspaceId, agentId, effort });

  cancelQueued = (workspaceId: string, messageId: string): Promise<CancelQueuedOutcome> => {
    const requestId = this.cancelTracker.nextId();
    return new Promise<CancelQueuedOutcome>((resolve) => {
      this.cancelTracker.track(requestId, workspaceId, messageId, resolve);
      if (!this.send({ type: "cancel_queued", workspaceId, messageId, requestId })) {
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
    if (!this.send({ type: "steer_queued", workspaceId, messageId, expectedTurnId, requestId })) {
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

  loadMessageDetails = (workspaceId: string, messageId: string): boolean => {
    let wanted = this.wantedDetails.get(workspaceId);
    if (!wanted) this.wantedDetails.set(workspaceId, (wanted = new Set()));
    wanted.add(messageId);
    const { workspaces, asides } = this.store.getState();
    const target =
      workspaces.find((w) => w.id === workspaceId) ?? asides.find((w) => w.id === workspaceId);
    if (target?.messages.find((m) => m.id === messageId)?.detail !== "summary") return true;
    return this.send({ type: "load_message_details", workspaceId, messageId }, true);
  };
  refreshPending = (id: string) =>
    this.initialLoads.has(id) || !!this.handshakeTail?.queued.has(id);

  abort = (workspaceId: string, agentId?: string): boolean =>
    this.send({ type: "abort", workspaceId, agentId });

  // A stop intent may fan out to several running turns; background tasks go on.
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

  setDefaultAgent = (workspaceId: string, agentId: string): boolean =>
    this.send({ type: "set_default_agent", workspaceId, agentId });

  clearContext = (workspaceId: string, agentId: string): boolean =>
    this.send({ type: "clear_context", workspaceId, agentId });

  searchServer = (
    query: string,
    scope?: SearchScope,
    files?: boolean,
    activeProjectId?: string,
    offset?: number,
  ): boolean =>
    this.send({
      type: "search",
      query,
      scope,
      palette: true,
      ...(files && { files: true }),
      ...(activeProjectId && { activeProjectId }),
      ...(offset && offset > 0 ? { offset } : {}),
    });

  listDirs = (prefix: string): boolean => this.send({ type: "list_dirs", prefix });

  setUiDialogDraft = (dialog: UiDialogRequest, draft: string): void => {
    this.store.updateDialog(dialog, { draft });
  };

  respondUiDialog = (
    dialog: UiDialogRequest,
    answer: UiDialogAnswer,
    optionIndex?: number,
  ): boolean => {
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
        answeredOption: optionIndex,
        cancelling: answer.cancelled,
        rejection: undefined,
      });
    }
    return sent;
  };

  listTurns = (wsId: string, receive: (turns: TurnDescriptor[]) => void) => {
    const reqId = String(++this.turnSequence);
    this.turnRequest = { wsId, reqId, receive };
    if (!this.send({ type: "list_turns", wsId, reqId })) this.turnRequest = undefined;
    return () => {
      if (this.turnRequest?.reqId === reqId) this.turnRequest = undefined;
    };
  };

  loadMessages = (wsId: string, before?: number, pageSize?: number): boolean => {
    const limit =
      pageSize ??
      (before != null ? 50 : typeof window !== "undefined" && window.innerWidth < 768 ? 12 : 15);
    if (before == null) return this.requestTail(wsId, limit);
    const requested = this.send({ type: "load_messages", workspaceId: wsId, before, limit });
    if (requested) {
      recordTelemetry("chat.history_page");
      this.store.markLoadingOlder(wsId, before);
    }
    return requested;
  };

  private requestTail(wsId: string, limit: number, preload?: true): boolean {
    const handshake = this.handshakeTail;
    if (handshake && (handshake.workspaceId == null || handshake.workspaceId === wsId)) {
      if (!preload || !handshake.queued.has(wsId)) handshake.queued.set(wsId, { limit, preload });
      return true;
    }
    if (this.initialLoads.has(wsId)) return true;
    const sent = this.send({ type: "load_messages", workspaceId: wsId, limit, preload });
    if (sent) this.initialLoads.add(wsId);
    return sent;
  }

  preloadTail = (wsId: string, limit = 15): boolean =>
    this.hasFreshTail(wsId) || this.requestTail(wsId, limit, true);

  loadMessagesAfter = (wsId: string, after: number, pageSize = 50): boolean => {
    const requested = this.send({
      type: "load_messages",
      workspaceId: wsId,
      after,
      limit: pageSize,
    });
    if (requested) {
      recordTelemetry("chat.history_page");
      this.store.markLoadingNewer(wsId, after);
    }
    return requested;
  };

  private clearAroundPreloads(wsId: string): void {
    for (const key of this.aroundLoads.keys()) {
      if (key.startsWith(`${wsId}\0`)) this.aroundLoads.delete(key);
    }
    if (this.preloadedAround?.workspaceId === wsId) this.preloadedAround = undefined;
  }

  private invalidateAroundPreloads(wsId: string): void {
    const parentId = this.getState().asides.find((a) => a.id === wsId)?.aside?.parentWorkspaceId;
    const targets = parentId ? [wsId, parentId] : [wsId];
    for (const [key, queue] of this.aroundLoads.entries()) {
      if (!targets.some((id) => key.startsWith(`${id}\0`))) continue;
      for (let i = 0; i < queue.length; i++) {
        if (queue[i] === "preload") queue[i] = "stale";
      }
    }
    if (
      this.preloadedAround &&
      (targets.includes(this.preloadedAround.workspaceId) ||
        this.preloadedAround.asides?.some((a) => a.workspaceId === wsId))
    ) {
      this.preloadedAround = undefined;
    }
  }

  private requestAround(wsId: string, around: string, limit: number, preload?: true): boolean {
    const key = `${wsId}\0${around}`;
    const cached = this.preloadedAround;
    if (cached?.workspaceId === wsId && cached.around === around) {
      if (!preload) {
        this.preloadedAround = undefined;
        recordTelemetry("chat.history_page");
        this.store.markLoadingAround(wsId, around);
        const { workspaces, asides } = this.getState();
        const workspace =
          workspaces.find((w) => w.id === wsId) ?? asides.find((w) => w.id === wsId);
        // A held search row can outlive its read. Adopt the transcript window,
        // not old dialog/extension snapshots that may have since been closed.
        const historyOnly = (page: WorkspaceMessagesFrame): WorkspaceMessagesFrame => ({
          ...page,
          extensionUi: undefined,
          pendingDialogs: undefined,
        });
        this.handleServerMessage({
          ...historyOnly(cached),
          hasNewer:
            cached.hasNewer ||
            (workspace?.lastMessageAt ?? 0) > (cached.messages.at(-1)?.timestamp ?? Infinity),
          asides: cached.asides?.map(historyOnly),
        });
      }
      return true;
    }
    const queue = this.aroundLoads.get(key);
    const tail = queue?.at(-1);
    if (tail === undefined || tail === "stale") {
      if (!this.send({ type: "load_messages", workspaceId: wsId, around, limit, preload }))
        return false;
      const next = preload ? "preload" : "adopted";
      if (queue) queue.push(next);
      else this.aroundLoads.set(key, [next]);
      if (!preload) recordTelemetry("chat.history_page");
    } else if (!preload && tail === "preload") {
      queue![queue!.length - 1] = "adopted";
      recordTelemetry("chat.history_page");
    }
    if (!preload) this.store.markLoadingAround(wsId, around);
    return true;
  }

  preloadAround = (wsId: string, messageId: string, limit = 25): boolean => {
    if (!this.getState().historyWindow) return false;
    return this.requestAround(wsId, messageId, limit, true);
  };

  loadMessagesAround = (wsId: string, around: string, pageSize = 60): boolean =>
    this.requestAround(wsId, around, pageSize);

  cancelLoadingAround = (wsId: string): void => {
    this.store.cancelLoadingAround(wsId);
  };

  // Fetch a cold message and its triggering input without moving the transcript window.
  peekMessage = (wsId: string, messageId: string, receive: MessagePeek): (() => void) => {
    const key = `${wsId}\0${messageId}`;
    const existing = this.messagePeeks.get(key);
    if (existing) {
      existing.push(receive);
    } else {
      const requested = this.send({
        type: "load_messages",
        workspaceId: wsId,
        around: messageId,
        peek: true,
        limit: 1,
      });
      if (!requested) return () => {};
      this.messagePeeks.set(key, [receive]);
    }
    return () => {
      const list = this.messagePeeks.get(key);
      if (!list) return;
      const idx = list.indexOf(receive);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) this.messagePeeks.delete(key);
    };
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
    this.send({ type: "cancel_subagent", workspaceId: wsId, agentId, taskId });
  };

  // The lazy replay deletes and then creates its workspace on separate frames.
  // Selecting before creation would trigger the missing-workspace fallback.
  startReplayDemo = (onCreated: (id: string) => void): void => {
    void import("../dev/replayFixture")
      .then(({ startDemoReplay, DEMO_WS_ID }) =>
        startDemoReplay((frame) => {
          this.handleServerMessage(frame);
          if (frame.type === "workspace_created" && frame.workspace.id === DEMO_WS_ID)
            onCreated(DEMO_WS_ID);
        }),
      )
      .catch((e) => console.error("[replay-demo]", e));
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
    files?: Message["files"],
    onConversation?: () => void,
    authoredStart?: number,
  ): Promise<SendOutcome> => {
    if (this.transport.isProbing()) await this.transport.waitForProbe();
    const data: Extract<ClientWsMessage, { type: "send_message" }> = {
      type: "send_message",
      workspaceId: wsId,
      content,
      target,
      images,
      files,
      quote,
      ...(authoredStart !== undefined && {
        authoredStart,
        sourceTz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    };
    if (source === "composer") {
      const origin = quote?.workspaceId;
      recordTelemetry(
        !origin ? "chat.send" : origin === wsId ? "chat.send_quote_same" : "chat.send_quote_cross",
      );
    }
    const outcome = await new Promise<SendOutcome>((resolve) => {
      const requestId = this.sendTracker.nextId();
      this.sendTracker.track(requestId, wsId, (result, conversational) => {
        resolve(result);
        if (conversational && source === "composer") onConversation?.();
      });
      if (!this.send({ ...data, requestId })) {
        this.sendTracker.notSent(requestId);
      }
    });
    if (outcome === "unknown") {
      this.store.setLastError("Delivery unconfirmed\nCheck the conversation before sending again.");
    } else if (outcome === "not_sent") {
      this.store.setLastError("Message not sent\nReconnect and try again.");
    }
    return outcome;
  };

  private requestAside = (
    payload:
      | Omit<Extract<ClientWsMessage, { type: "aside_send" }>, "requestId">
      | Omit<Extract<ClientWsMessage, { type: "aside_invite" }>, "requestId">,
  ): Promise<AsideResult> => {
    const requestId = this.asideTracker.nextId();
    return new Promise<AsideResult>((resolve) => {
      this.asideTracker.track(requestId, resolve);
      if (!this.send({ ...payload, requestId })) {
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
    images?: Message["images"];
    files?: Message["files"];
    quote?: MessageQuote;
  }): Promise<AsideResult> => {
    if (this.transport.isProbing()) await this.transport.waitForProbe();
    return this.requestAside({
      type: "aside_send",
      parentWorkspaceId: params.parentWorkspaceId,
      anchorMessageId: params.anchorMessageId,
      content: params.content,
      images: params.images,
      files: params.files,
      ...(params.advisors?.length ? { advisors: params.advisors } : {}),
      ...(params.targetAgentIds?.length ? { targetAgentIds: params.targetAgentIds } : {}),
      ...(params.retryTargetsOnly ? { retryTargetsOnly: true } : {}),
      ...(params.quote ? { quote: params.quote } : {}),
    });
  };

  inviteAsideAdvisor = (asideId: string, advisor: AsideAdvisorSpec): Promise<AsideResult> =>
    this.requestAside({ type: "aside_invite", asideId, advisor });
}
