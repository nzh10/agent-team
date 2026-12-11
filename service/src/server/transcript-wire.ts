import {
  summarizeHistoryPage,
  toWireEvent,
  toWireStreamEvent,
  wireMessage,
  type WireMessageOptions,
} from "../workspace/summary";
import { readTracePage } from "../../../shared/subagent-trace";
import { appendLog, isLoggedEvent } from "../workspace/state";
import type { ExtensionUiSnapshot, UiDialogRequest } from "../session/types";
import type { HistoryResidency } from "../workspace/history-residency";
import { sidebarHits } from "../workspace/history-service";
import type { Message } from "../workspace/types";
import type { Workspace, WorkspaceCallbacks } from "../workspace/workspace";
import type { WorkspaceRegistry } from "./workspace-registry";

export function newMessageFrame(workspaceId: string, message: Message, opts?: WireMessageOptions) {
  return {
    type: "new_message",
    workspaceId,
    message: wireMessage(message, opts),
    ...(message.status === "queued" && { queued: true }),
  } as const;
}

type StreamArgs = Parameters<WorkspaceCallbacks["onStreamEvent"]>;
export function streamEventFrame(
  ...[workspaceId, message, event, streamAt, retryLabel]: StreamArgs
) {
  return {
    type: "stream_event",
    workspaceId,
    messageId: message.id,
    event: toWireStreamEvent(event, message),
    ...(streamAt != null && { streamAt }),
    ...(retryLabel !== undefined && { retryLabel }),
    ...((streamAt != null || retryLabel !== undefined) && { agentId: message.agentId }),
  } as const;
}

type DoneArgs = Parameters<WorkspaceCallbacks["onMessageDone"]>;
export function messageDoneFrame(
  [workspaceId, messageId, status, content, events, patch]: DoneArgs,
  hasQueuedInput: (workspaceId: string) => boolean | undefined,
) {
  return {
    type: "message_done",
    workspaceId,
    messageId,
    status,
    content,
    events: events?.map(toWireEvent),
    ...patch,
    ...(patch && "queuedFor" in patch && { queued: hasQueuedInput(workspaceId) }),
  } as const;
}

export interface WorkspaceMessagesFrame {
  type: "workspace_messages";
  workspaceId: string;
  messages: Message[];
  hasMore: boolean;
  extensionUi: ExtensionUiSnapshot[];
  pendingDialogs: UiDialogRequest[];
  before: number | null;
  asides?: WorkspaceMessagesFrame[];
}

export function workspaceMessagesFrame(
  workspace: Workspace,
  cursor: unknown,
  requested: unknown,
  asides?: WorkspaceMessagesFrame[],
): WorkspaceMessagesFrame {
  const before = (cursor as number) ?? Infinity;
  const limit =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.min(200, Math.max(0, Math.trunc(requested)))
      : 50;
  const page = summarizeHistoryPage(workspace.getMessages(), before, limit, {
    unreported: workspace.projectLink?.unreported,
  });
  return {
    type: "workspace_messages",
    workspaceId: workspace.id,
    ...page,
    extensionUi: workspace.getExtensionUi(),
    pendingDialogs: workspace.getPendingDialogs(),
    // Echoed so the client can distinguish a prepend from a newest-page resync.
    before: before === Infinity ? null : before,
    ...(asides?.length ? { asides } : undefined),
  };
}

export function messageDetailsFrame(workspaceId: string, message: Message) {
  return {
    type: "message_details",
    workspaceId,
    messageId: message.id,
    events: (message.events ?? []).map(toWireEvent),
  } as const;
}

interface ClientSearchState {
  seq: number;
  inFlight: boolean;
  pending?: { seq: number; query: string; reply: (frame: unknown) => void };
}

export class TranscriptWire {
  private readonly searchState = new WeakMap<object, ClientSearchState>();

  constructor(
    private readonly baseDir: string,
    private readonly registry: WorkspaceRegistry,
    private readonly residency: HistoryResidency,
  ) {}

  callbacks(
    broadcast: (frame: unknown) => void,
  ): Pick<
    WorkspaceCallbacks,
    "onNewMessage" | "onStreamEvent" | "onMessageDone" | "onUnhandled" | "onAttention"
  > {
    return {
      onNewMessage: (wsId, message) =>
        broadcast(
          newMessageFrame(wsId, message, {
            unreported: this.registry.any(wsId)?.projectLink?.unreported,
          }),
        ),
      onAttention: (workspaceId, unread, lastResult) => {
        broadcast({ type: "workspace_attention", workspaceId, unread, lastResult });
        if (lastResult === undefined) this.residency.schedule(workspaceId);
      },
      onStreamEvent: (...args) => {
        const [wsId, message, event] = args;
        if (isLoggedEvent(event)) {
          appendLog(this.baseDir, wsId, { timestamp: Date.now(), messageId: message.id, event });
        }
        broadcast(streamEventFrame(...args));
        // A finished message changed later: its turn will not save it.
        if (message.status !== "streaming") this.residency.schedule(wsId);
      },
      onMessageDone: (...args) => {
        broadcast(messageDoneFrame(args, (id) => this.registry.any(id)?.hasQueuedInput));
        this.residency.schedule(args[0]);
      },
      onUnhandled: (wsId, agentId, unhandled) => {
        appendLog(this.baseDir, wsId, { timestamp: Date.now(), agentId, unhandled });
      },
    };
  }

  reply(msg: Record<string, unknown>, workspace: Workspace | undefined) {
    if (msg.type === "load_subagent_trace") {
      if (typeof msg.requestId !== "number" || !Number.isSafeInteger(msg.requestId)) return;
      const message =
        workspace && this.residency.load(workspace) && typeof msg.messageId === "string"
          ? workspace.findMessage(msg.messageId)
          : undefined;
      return readTracePage(
        msg.requestId,
        message?.events,
        typeof msg.taskId === "string" ? msg.taskId : "",
        msg,
      );
    }
    if (!workspace || !this.residency.load(workspace)) return;
    if (msg.type === "load_message_details") {
      const message = workspace.findMessage(msg.messageId as string);
      return message && messageDetailsFrame(workspace.id, message);
    }
    const frame = workspaceMessagesFrame(workspace, msg.before, msg.limit);
    if (!workspace.aside && this.registry.asideCount > 0) {
      const anchorIds = new Set(frame.messages.map((m) => m.id));
      const asideFrames: WorkspaceMessagesFrame[] = [];
      for (const child of this.registry.childrenOf(workspace.id)) {
        if (!child.aside || !anchorIds.has(child.aside.anchorMessageId)) {
          continue;
        }
        const isStreaming =
          [...child.agents.values()].some((a) => a.session.isRunning) ||
          child.messages.some((m) => m.status === "streaming");
        if (child.isArchived && !isStreaming) {
          continue;
        }
        if (!this.residency.load(child)) continue;
        asideFrames.push(workspaceMessagesFrame(child, null, 200));
      }
      if (asideFrames.length) {
        return { ...frame, asides: asideFrames };
      }
    }
    return frame;
  }

  search(client: object, query: string, reply: (frame: unknown) => void): void {
    let state = this.searchState.get(client);
    if (!state) {
      state = { seq: 0, inFlight: false };
      this.searchState.set(client, state);
    }
    const seq = ++state.seq;
    if (!query.trim()) {
      state.pending = undefined;
      if (!state.inFlight) this.searchState.delete(client);
      try {
        reply({ type: "search_results", query, hits: [] });
      } catch {}
      return;
    }
    if (state.inFlight) {
      state.pending = { seq, query, reply };
      return;
    }
    this.runSearch(client, state, seq, query, reply);
  }

  clearSearch(client: object): void {
    const state = this.searchState.get(client);
    if (!state) return;
    state.seq++;
    state.pending = undefined;
    this.searchState.delete(client);
  }

  private runSearch(
    client: object,
    state: ClientSearchState,
    seq: number,
    query: string,
    reply: (frame: unknown) => void,
  ): void {
    state.inFlight = true;
    const sessions = [...this.registry.roots()].map(({ id, name }) => ({ id, name }));
    void sidebarHits(this.residency.searchIndex, query, sessions, 50)
      .catch((error: unknown) => {
        console.error("[search]", error);
        return [];
      })
      .then((hits) => {
        if (state.seq === seq) reply({ type: "search_results", query, hits });
      })
      .catch(() => {})
      .finally(() => {
        const next = state.pending;
        state.pending = undefined;
        if (next && state.seq === next.seq) {
          this.runSearch(client, state, next.seq, next.query, next.reply);
        } else {
          state.inFlight = false;
          if (!state.pending && this.searchState.get(client) === state) {
            this.searchState.delete(client);
          }
        }
      });
  }
}
