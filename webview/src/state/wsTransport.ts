import type { TelemetryAction } from "../../../shared/telemetry";
import {
  isServerWsMessage,
  type ClientWsMessage,
  type ClientWsType,
  type ServerWsMessage,
} from "../../../shared/ws-protocol";
import { productionRoot } from "../ui/builds";
import { configureTelemetry, recordTelemetry } from "../ui/telemetry";
import { initialWorkspaceId } from "./localTailSnapshot";

// A parked mobile page can lose its socket without a close event.
export const PROBE_TIMEOUT_MS = 5_000;
export const HEARTBEAT_MS = 30_000;
export const RECONNECT_DELAY_MS = 2_000;

export function resolveWsUrl(): string {
  const url = new URL(import.meta.env.DEV ? "ws" : ".", productionRoot(location.href));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const workspaceId = initialWorkspaceId();
  if (workspaceId) url.searchParams.set("ws", workspaceId);
  else url.searchParams.set("tail", "1");
  return url.href;
}

type WsTelemetry = { kind: "direct" | "mixed"; action: TelemetryAction } | "caller" | "excluded";

const wsTelemetry: Record<ClientWsType, WsTelemetry> = {
  set_effort: { kind: "direct", action: "agent.effort" },
  set_reporting: { kind: "direct", action: "agent.reporting" },
  aside_send: { kind: "direct", action: "aside.send" },
  aside_invite: { kind: "direct", action: "aside.invite" },
  schedule_create: { kind: "direct", action: "schedule.create" },
  schedule_cancel: { kind: "direct", action: "schedule.cancel" },
  schedule_send_now: { kind: "direct", action: "schedule.send_now" },
  schedule_dismiss: { kind: "direct", action: "schedule.dismiss" },
  ui_dialog_response: { kind: "direct", action: "dialog.respond" },
  rename_project: { kind: "direct", action: "project.rename" },
  archive_project: { kind: "direct", action: "project.archive" },
  seal_project: { kind: "direct", action: "project.seal" },
  unseal_project: { kind: "direct", action: "project.unseal" },
  delete_project: { kind: "direct", action: "project.delete" },
  purge_archived: { kind: "direct", action: "workspace.purge_archived" },
  delete_archived_matches: { kind: "direct", action: "workspace.purge_archived" },
  archive_workspace: { kind: "direct", action: "workspace.archive" },
  unarchive_workspace: { kind: "direct", action: "workspace.restore" },
  cancel_queued: { kind: "direct", action: "chat.cancel_queued" },
  steer_queued: { kind: "direct", action: "chat.steer_queued" },
  abort: { kind: "direct", action: "chat.stop" },
  cancel_subagent: { kind: "direct", action: "chat.stop" },

  interrupt: { kind: "mixed", action: "chat.stop" },
  load_message_details: { kind: "mixed", action: "trace.load_details" },
  refresh_quota: { kind: "mixed", action: "quota.refresh" },

  send_message: "caller",
  load_messages: "caller",
  create_workspace: "caller",
  create_project: "caller",
  add_agent: "caller",
  delete_workspace: "caller",
  remove_agent: "caller",
  clear_context: "caller",
  search: "caller",

  create_chat: "excluded",
  create_chat_with_agent: "excluded",
  rename_chat: "excluded",
  promote_chat: "excluded",
  set_default_agent: "excluded",
  attach_repo: "excluded",
  order_projects: "excluded",
  order_sessions: "excluded",
  visit_workspace: "excluded",
  ping: "excluded",
  mark_seen: "excluded",
  list_dirs: "excluded",
  list_turns: "excluded",
  load_subagent_trace: "excluded",
  recheck_codex_auth: "excluded",
  restart_server: "excluded",
};

function wsTelemetryAction(
  data: ClientWsMessage,
  userIntent?: boolean,
): TelemetryAction | undefined {
  const rule = wsTelemetry[data.type];
  if (rule === "caller" || rule === "excluded" || userIntent === false) return;
  // Only the caller knows which fan-out frame or hydration request represents a gesture.
  if (rule.kind === "mixed" && userIntent !== true) return;
  if (data.type === "refresh_quota" && data.force !== true) return;
  return rule.action;
}

export interface WsTransportHandlers {
  onConnecting?: () => void;
  onOpen: (epoch: number, tailWorkspaceId: string | null) => void;
  onClose: () => void;
  onFrame: (msg: ServerWsMessage) => void;
  onVisible?: () => void;
}

export class WsTransport {
  private ws: WebSocket | null = null;
  private epoch = 0;
  private stopped = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private probeTimer: ReturnType<typeof setTimeout> | undefined;
  private probeWaiters: Array<() => void> = [];
  private heartbeatInterval: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly handlers: WsTransportHandlers) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    if (this.stopped) return;
    document.addEventListener("visibilitychange", this.onVisible);
    // Back/forward cache restores and network changes bypass visibilitychange.
    window.addEventListener("pageshow", this.onVisible);
    window.addEventListener("online", this.onVisible);
    this.heartbeatInterval = setInterval(() => {
      if (document.visibilityState === "visible") this.probe();
    }, HEARTBEAT_MS);
  }

  stop(): void {
    this.stopped = true;
    configureTelemetry(false);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = undefined;
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("pageshow", this.onVisible);
    window.removeEventListener("online", this.onVisible);
    // Detached first, or its onclose could schedule a reconnect.
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.settleProbe();
  }

  send(data: ClientWsMessage, userIntent?: boolean): boolean {
    const action = wsTelemetryAction(data, userIntent);
    if (action) recordTelemetry(action);
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(data));
    return true;
  }

  getEpoch(): number {
    return this.epoch;
  }

  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  isProbing(): boolean {
    return this.probeTimer !== undefined;
  }

  waitForProbe(): Promise<void> {
    if (this.probeTimer === undefined) return Promise.resolve();
    return new Promise<void>((wake) => this.probeWaiters.push(wake));
  }

  probe(): void {
    if (this.stopped) return;
    const ws = this.ws;
    if (!ws) {
      // Between attempts: skip the rest of the back-off.
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
      const attempt = this.connect();
      if (attempt) this.watchSocket(attempt, true);
      return;
    }
    if (this.probeTimer !== undefined) return;
    const state: number = ws.readyState;
    const connecting = state === WebSocket.CONNECTING;
    if (!connecting && state !== WebSocket.OPEN) return;
    if (!connecting) ws.send(JSON.stringify({ type: "ping" }));
    this.watchSocket(ws, connecting);
  }

  private readonly onVisible = (): void => {
    if (document.visibilityState !== "visible") return;
    this.handlers.onVisible?.();
    this.probe();
  };

  private settleProbe(): void {
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    const waiters = this.probeWaiters;
    this.probeWaiters = [];
    for (const wake of waiters) wake();
  }

  // Any frame proves liveness; a watched connection attempt can also pass
  // by opening. Otherwise watch the replacement under the same deadline.
  private watchSocket(sock: WebSocket, attempt: boolean): void {
    this.probeTimer = setTimeout(() => {
      const dead = this.ws === sock && !(attempt && sock.readyState === WebSocket.OPEN);
      if (dead) {
        this.ws = null;
        sock.close();
        this.handlers.onClose();
      }
      this.settleProbe();
      if (dead && !this.stopped && !this.ws) {
        const replacement = this.connect();
        if (replacement) this.watchSocket(replacement, true);
      }
    }, PROBE_TIMEOUT_MS);
  }

  private connect(): WebSocket | null {
    configureTelemetry(false);
    this.handlers.onConnecting?.();
    if (this.stopped) return null;
    const url = resolveWsUrl();
    const tailWorkspaceId = new URL(url).searchParams.get("ws");
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.handlers.onOpen(++this.epoch, tailWorkspaceId);
    };
    ws.onclose = () => {
      // A socket already replaced by a failed probe must not reconnect again.
      if (this.ws !== ws) return;
      configureTelemetry(false);
      this.ws = null;
      this.settleProbe();
      this.handlers.onClose();
      if (!this.stopped && !this.ws) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          this.connect();
        }, RECONNECT_DELAY_MS);
      }
    };
    ws.onerror = () => ws.close();
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.settleProbe();
      if (typeof e.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(e.data);
      } catch {
        return;
      }
      if (isServerWsMessage(parsed)) this.handlers.onFrame(parsed);
    };
    return ws;
  }
}
