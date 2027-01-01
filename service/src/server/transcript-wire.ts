import { agentPreview, userPreview } from "../../../shared/reply-preview";
import { isTurnInput } from "../../../shared/turns";
import { parsePaletteQuery, parseSearchQuery } from "../../../shared/search-query";
import {
  summarizeHistoryAfter,
  summarizeHistoryAround,
  summarizeHistoryPage,
  summarizeMessages,
  toWireEvent,
  toWireStreamEvent,
  wireMessage,
  type WireMessageOptions,
} from "../workspace/summary";
import { readTracePage } from "../../../shared/subagent-trace";
import {
  SEARCH_NOTES_PAGE_SIZE,
  SEARCH_PAGE_SIZE,
  type ClientWsMessage,
  type MessageDoneFrame,
  type ServerWsMessage,
  type TurnDescriptor,
  type WorkspaceMessagesFrame,
} from "../../../shared/ws-protocol";
import type { HistoryPageOptions, HistoryResidency } from "../workspace/history-residency";
import { isEphemeralStreamEvent } from "../workspace/stream-projection";
import type { ProjectManager } from "../project/manager";
import {
  type SearchHitsPage,
  memoryHits,
  noteHits,
  repoHitsPage,
  sidebarHitsPage,
} from "./palette-search";
import type { Message } from "../workspace/types";
import type { Workspace, WorkspaceCallbacks } from "../workspace/workspace";
import type { WorkspaceRegistry } from "./workspace-registry";

export type { WorkspaceMessagesFrame };

export function newMessageFrame(
  workspaceId: string,
  message: Message,
  opts?: WireMessageOptions,
): Extract<ServerWsMessage, { type: "new_message" }> {
  return {
    type: "new_message",
    workspaceId,
    message: wireMessage(message, opts),
    ...(message.status === "queued" && { queued: true }),
  };
}

type StreamArgs = Parameters<WorkspaceCallbacks["onStreamEvent"]>;
export function streamEventFrame(
  ...[workspaceId, message, event, streamAt, retryLabel]: StreamArgs
): Extract<ServerWsMessage, { type: "stream_event" }> {
  return {
    type: "stream_event",
    workspaceId,
    messageId: message.id,
    event: toWireStreamEvent(event, message),
    ...(streamAt != null && { streamAt }),
    ...(retryLabel !== undefined && { retryLabel }),
    ...((streamAt != null || retryLabel !== undefined) && { agentId: message.agentId }),
  };
}

type DoneArgs = Parameters<WorkspaceCallbacks["onMessageDone"]>;
export function messageDoneFrame(
  [workspaceId, messageId, status, content, events, patch]: DoneArgs,
  hasQueuedInput: (workspaceId: string) => boolean | undefined,
): MessageDoneFrame {
  return {
    type: "message_done",
    workspaceId,
    messageId,
    status,
    content,
    events: events?.map(toWireEvent),
    ...patch,
    ...(patch && "queuedFor" in patch && { queued: hasQueuedInput(workspaceId) }),
  };
}

export function workspaceMessagesFrame(
  workspace: Workspace,
  cursor: number | null | undefined,
  requested: number | undefined,
  asides?: WorkspaceMessagesFrame[],
  windowCursor?: { after?: number | null; around?: string | null },
): WorkspaceMessagesFrame {
  const pageOpts = { ...windowCursor, before: cursor, limit: historyPageLimit(requested) };
  const opts = { agents: workspace.agents, unreported: workspace.projectLink?.unreported };
  const all = workspace.getMessages();
  const page = pageOpts.around
    ? summarizeHistoryAround(all, pageOpts.around, pageOpts.limit, opts)
    : pageOpts.after != null
      ? summarizeHistoryAfter(all, pageOpts.after, pageOpts.limit, opts)
      : summarizeHistoryPage(all, cursor ?? Infinity, pageOpts.limit, opts);
  return historyPageFrame(workspace, pageOpts, page, asides);
}

function historyPageLimit(requested?: number): number {
  return typeof requested === "number" && Number.isFinite(requested)
    ? Math.min(200, Math.max(0, Math.trunc(requested)))
    : 50;
}

function historyPageFrame(
  workspace: Workspace,
  { around, after, before }: HistoryPageOptions,
  {
    messages,
    hasMore,
    hasNewer,
  }: Pick<WorkspaceMessagesFrame, "messages" | "hasMore" | "hasNewer">,
  asides?: WorkspaceMessagesFrame[],
): WorkspaceMessagesFrame {
  const base = {
    type: "workspace_messages" as const,
    workspaceId: workspace.id,
    extensionUi: workspace.getExtensionUi(),
    pendingDialogs: workspace.getPendingDialogs(),
    ...(asides?.length ? { asides } : undefined),
    messages,
  };
  if (around) return { ...base, hasMore, hasNewer, around };
  if (after != null) return { ...base, hasNewer, after };
  // Echoed so the client can distinguish a prepend from a newest-page resync.
  return before == null || before === Infinity
    ? { ...base, hasMore, hasNewer: false, before: null }
    : { ...base, hasMore, before };
}

export function messageDetailsFrame(
  workspaceId: string,
  message: Message,
): Extract<ServerWsMessage, { type: "message_details" }> {
  return {
    type: "message_details",
    workspaceId,
    messageId: message.id,
    events: (message.events ?? []).map(toWireEvent),
  };
}

type SearchRequest = Extract<ClientWsMessage, { type: "search" }>;

interface ClientSearchState {
  seq: number;
  inFlight: boolean;
  abort?: AbortController;
  pending?: {
    seq: number;
    request: SearchRequest;
    reply: (frame: ServerWsMessage) => void;
  };
}

type TranscriptRequest = Extract<
  ClientWsMessage,
  { type: "load_messages" | "load_message_details" | "load_subagent_trace" }
>;

export class TranscriptWire {
  private readonly searchState = new WeakMap<object, ClientSearchState>();

  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly residency: HistoryResidency,
    private readonly projects?: () => ProjectManager,
    private readonly memory?: import("../memory/store").MemoryStore,
  ) {}

  callbacks(
    broadcast: (frame: ServerWsMessage) => void,
  ): Pick<WorkspaceCallbacks, "onNewMessage" | "onStreamEvent" | "onMessageDone" | "onAttention"> {
    return {
      onNewMessage: (wsId, message) => {
        const workspace = this.registry.any(wsId);
        broadcast({
          ...newMessageFrame(wsId, message, {
            agents: workspace?.agents,
            unreported: workspace?.projectLink?.unreported,
          }),
          ...this.registry.root(wsId)?.getSessionPreview(),
        });
      },
      onAttention: (workspaceId, unread, lastResult) => {
        broadcast({ type: "workspace_attention", workspaceId, unread, lastResult });
        if (lastResult === undefined) this.residency.schedule(workspaceId);
      },
      onStreamEvent: (...args) => {
        const [wsId, message, event] = args;
        broadcast(streamEventFrame(...args));
        // A finished message changed later: its turn will not save it.
        if (message.status !== "streaming" && !isEphemeralStreamEvent(event))
          this.residency.schedule(wsId);
      },
      onMessageDone: (...args) => {
        // A late completion can refer to a row outside the current turn.
        // Publish the same tail as a reconnect, regardless of the changed row.
        broadcast({
          ...messageDoneFrame(args, (id) => this.registry.any(id)?.hasQueuedInput),
          ...this.registry.root(args[0])?.getSessionPreview(),
        });
        this.residency.schedule(args[0]);
      },
    };
  }

  listTurns(wsId: string, reqId: string): ServerWsMessage {
    const workspace = this.registry.root(wsId);
    const anchors = new Set(
      this.registry.childrenOf(wsId).map((child) => child.aside?.anchorMessageId),
    );
    const turns =
      workspace &&
      this.residency.readTranscript(workspace, (messages) => {
        const inputs: TurnDescriptor[] = [];
        const replies = new Map<
          string,
          Pick<TurnDescriptor, "replyId" | "replyTimestamp" | "agentId" | "agentPreview">
        >();
        // Keep one row of lookahead for legacy local commands, not the full transcript.
        let previous: Message | undefined;
        const record = (message: Message, next?: Message) => {
          if (isTurnInput(message, next)) {
            const from = message.from;
            inputs.push({
              inputId: message.id,
              timestamp: message.timestamp,
              senderName: from?.name,
              senderRole: !from
                ? "user"
                : from.role === "peer"
                  ? from.chat
                    ? "chat"
                    : "lead"
                  : from.role === "panel"
                    ? undefined
                    : from.role,
              userPreview: userPreview(message),
            });
          } else if (message.kind === "agent" && !message.localCommand && message.replyTo) {
            replies.set(message.replyTo, {
              replyId: message.id,
              replyTimestamp: message.timestamp,
              agentId: message.agentId ?? undefined,
              agentPreview: agentPreview(message),
            });
          }
        };
        for (const message of messages) {
          if (previous) record(previous, message);
          previous = message;
        }
        if (previous) record(previous);
        return inputs.map((input) => {
          const reply = replies.get(input.inputId);
          return {
            ...input,
            ...reply,
            hasAside:
              anchors.has(input.inputId) || (!!reply?.replyId && anchors.has(reply.replyId)),
          };
        });
      });
    return { type: "turns_list", wsId, reqId, turns: turns ?? [] };
  }

  reply(msg: TranscriptRequest, workspace: Workspace | undefined): ServerWsMessage | undefined {
    if (msg.type === "load_subagent_trace") {
      const message = workspace
        ? this.residency.readFullMessage(workspace, msg.messageId)
        : undefined;
      return readTracePage(msg.requestId, message?.events, msg.taskId, msg);
    }
    if (msg.type === "load_messages" && msg.peek && msg.around) {
      return {
        type: "workspace_messages",
        workspaceId: msg.workspaceId,
        peek: true,
        around: msg.around,
        messages: workspace
          ? summarizeMessages(this.residency.peekMessages(workspace, msg.around))
          : [],
      };
    }
    if (!workspace) return;
    if (msg.type === "load_message_details") {
      const message = this.residency.readFullMessage(workspace, msg.messageId);
      return message && messageDetailsFrame(workspace.id, message);
    }
    const frame = this.readFrame(workspace, msg);
    if (!frame) return;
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
        const childFrame = this.readFrame(child, { limit: 200 });
        if (childFrame) asideFrames.push(childFrame);
      }
      if (asideFrames.length) {
        return { ...frame, asides: asideFrames };
      }
    }
    return frame;
  }

  private readFrame(
    workspace: Workspace,
    { before, after, around, limit }: Omit<HistoryPageOptions, "limit"> & { limit?: number },
  ): WorkspaceMessagesFrame | undefined {
    if (workspace.messagesLoaded) {
      return workspaceMessagesFrame(workspace, before, limit, undefined, { after, around });
    }
    const opts = { before, after, around, limit: historyPageLimit(limit) };
    const page = this.residency.readPage(workspace, opts);
    return page && historyPageFrame(workspace, opts, page);
  }

  search(client: object, request: SearchRequest, reply: (frame: ServerWsMessage) => void): void {
    const { query = "" } = request;
    let state = this.searchState.get(client);
    if (!state) {
      state = { seq: 0, inFlight: false };
      this.searchState.set(client, state);
    }
    const seq = ++state.seq;
    state.abort?.abort();
    if (!request.scope && !query.trim()) {
      state.pending = undefined;
      if (!state.inFlight) this.searchState.delete(client);
      try {
        reply({ type: "search_results", query, hits: [] });
      } catch {}
      return;
    }
    if (state.inFlight) {
      state.pending = { seq, request, reply };
      return;
    }
    this.runSearch(client, state, seq, request, reply);
  }

  clearSearch(client: object): void {
    const state = this.searchState.get(client);
    if (!state) return;
    state.seq++;
    state.abort?.abort();
    state.pending = undefined;
    this.searchState.delete(client);
  }

  private runSearch(
    client: object,
    state: ClientSearchState,
    seq: number,
    {
      query = "",
      palette = false,
      scope: session,
      files = false,
      activeProjectId,
      offset = 0,
    }: SearchRequest,
    reply: (frame: ServerWsMessage) => void,
  ): void {
    state.inFlight = true;
    state.abort = new AbortController();
    const manager = palette && !session ? this.projects?.() : undefined;
    const scope = manager && parsePaletteQuery(query, manager.listMetadata());
    const meta = {
      ...(session && { scope: session }),
      ...(palette && { files }),
      ...(offset > 0 && { offset }),
    };
    const finish = () => {
      const next = state.pending;
      state.pending = undefined;
      if (next && state.seq === next.seq) {
        this.runSearch(client, state, next.seq, next.request, next.reply);
      } else {
        state.inFlight = false;
        if (!state.pending && this.searchState.get(client) === state) {
          this.searchState.delete(client);
        }
      }
    };
    if (files) {
      const done = scope
        ? repoHitsPage(scope, state.abort.signal, { activeProjectId, offset }).catch(() => ({
            hits: [],
            more: false,
          }))
        : Promise.resolve({ hits: [], more: false });
      void done
        .then((page) => {
          if (state.seq === seq)
            reply({
              type: "search_results",
              query,
              hits: page.hits,
              more: page.more,
              ...meta,
            });
        })
        .catch(() => {})
        .finally(finish);
      return;
    }
    const candidates = (
      session ? [this.registry.any(session.workspaceId)] : this.registry.all()
    ).filter((w): w is Workspace => !!w);
    const scopedWorkspaces = candidates.filter((workspace) => {
      const parent = workspace.aside && this.registry.root(workspace.aside.parentWorkspaceId);
      const link = workspace.aside ? parent?.projectLink : workspace.projectLink;
      return !scope || scope.includesSession(link?.projectId);
    });
    const sessions = scopedWorkspaces.map((workspace) => {
      const parent = workspace.aside && this.registry.root(workspace.aside.parentWorkspaceId);
      return {
        id: workspace.id,
        name: workspace.aside ? `${parent?.name ?? workspace.name} · Aside` : workspace.name,
        projectId: (parent || workspace).projectLink?.projectId,
        aside: !!workspace.aside,
      };
    });
    const effectiveQuery = scope?.query ?? query;
    const parsed = parseSearchQuery(effectiveQuery);
    let author: { role?: "user" | "agent"; agentIds?: string[] } | undefined;
    if (parsed.authors.length > 0 && !session?.agentId) {
      const needles = parsed.authors.map((a) => a.toLowerCase());
      if (needles.some((a) => a === "user" || a === "me")) {
        author = { role: "user" };
      } else {
        const exact = new Set<string>();
        const prefix = new Set<string>();
        for (const ws of scopedWorkspaces) {
          for (const agent of ws.agents.values()) {
            const lower = agent.info.name.toLowerCase();
            if (needles.some((n) => lower === n)) exact.add(agent.info.id);
            else if (needles.some((n) => lower.startsWith(n))) prefix.add(agent.info.id);
          }
        }
        author = { agentIds: [...(exact.size > 0 ? exact : prefix)] };
      }
    }
    // The palette advances by a history page; notes contribute a smaller page
    // of their own without advancing the search by the number of visible rows.
    const noteOffset = Math.floor(offset / SEARCH_PAGE_SIZE) * SEARCH_NOTES_PAGE_SIZE;
    const notes =
      manager && scope?.projects.some((p) => p.leadWorkspaceId) && !author
        ? noteHits(manager, scope, state.abort.signal, noteOffset).catch(() => ({
            hits: [],
            more: false,
          }))
        : undefined;
    void sidebarHitsPage(this.residency.searchIndex, effectiveQuery, sessions, SEARCH_PAGE_SIZE, {
      palette,
      projectScoped: !!scope?.prefix,
      session,
      author,
      offset,
    })
      .catch((error: unknown): SearchHitsPage => {
        console.error("[search]", error);
        return { hits: [], more: false };
      })
      .then(async ({ hits, more }) => {
        if (state.seq !== seq) return;
        if (
          this.memory &&
          palette &&
          !session &&
          !author &&
          !scope?.chats &&
          parsed.clauses.length
        ) {
          try {
            const cards = memoryHits(
              this.memory,
              parsed,
              scope?.prefix ? scope.projects.map((p) => p.id) : undefined,
              noteOffset,
            );
            hits.push(...cards.hits);
            more ||= cards.more;
          } catch (error) {
            console.error("[memory] Palette search unavailable", error);
          }
        }
        if (!notes) {
          reply({ type: "search_results", query, hits, more, ...meta });
          return;
        }
        // The initial history results may render early, but the palette cannot
        // advance until both sources have contributed to the page.
        if (offset === 0 && hits.length) reply({ type: "search_results", query, hits, ...meta });
        const notePage = await notes;
        if (state.seq === seq)
          reply({
            type: "search_results",
            query,
            hits: [...hits, ...notePage.hits],
            more: more || notePage.more,
            ...meta,
          });
      })
      .catch(() => {})
      .finally(finish);
  }
}
