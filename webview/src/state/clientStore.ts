import {
  DEFAULT_USER,
  type AgentInfo,
  type AgentPreset,
  type CodexAuthState,
  type CommandInfo,
  type CommandsByAgent,
  type DialogClientState,
  type GitInfo,
  type HostInfo,
  type IssueModules,
  type Message,
  type MessageQuote,
  type ModelOption,
  type PrInfo,
  type Project,
  type RunState,
  type SearchHit,
  type StreamEvent,
  type SystemStatus,
  type UiDialogRequest,
  type Workspace,
} from "../domain/client";
import {
  sameAgent,
  type ExtensionUiEvent,
  type ExtensionUiSnapshot,
} from "../../../shared/extension-ui";
import type { QuotaState } from "../../../shared/quota";
import type { UiDialogRequest as WireDialog } from "../../../shared/ui-dialog";
import { emptyUi, receiveUi, withoutOwner, type LiveNotice, type LiveUi } from "./extensionUi";
import {
  applyStreamBatch,
  downgradedMessageIds,
  mergeLatestPage,
  withoutLiveTiming,
  type PendingEvent,
} from "./stream";
import { retainInactiveTranscripts } from "./transcriptRetention";

// Hidden tabs get no animation frames; stream events still need applying.
export const HIDDEN_FLUSH_MS = 1_000;

export interface ClientState {
  connected: boolean;
  snapshotReady: boolean;
  connectionEpoch: number;
  lastError: string | null;
  workspaces: Workspace[];
  asides: Workspace[];
  activeTranscriptId: string | null;
  lastUsedTranscripts: string[];
  workspaceIds: ReadonlySet<string>;
  projects: Project[];
  issues: Record<string, IssueModules>;
  user: typeof DEFAULT_USER;
  presets: AgentPreset[];
  models: ModelOption[];
  codexAuth: CodexAuthState | null;
  recheckingCodexAuth: boolean;
  hosts: HostInfo[];
  archiveAfterDays: number;
  globalCommands: CommandInfo[];
  commandsByAgent: CommandsByAgent;
  quota: QuotaState | null;
  systemStatus: SystemStatus | null;
  searchResults: { query: string; hits: SearchHit[] };
  dirSuggestions: { prefix: string; dirs: string[] };
  extensionUi: LiveUi;
  pendingDialogs: UiDialogRequest[];
  pendingSteers: ReadonlySet<string>;
}

export function selectAgentCommands(
  state: Pick<ClientState, "commandsByAgent" | "globalCommands">,
  workspaceId: string | null | undefined,
  agentId: string | null | undefined,
): CommandInfo[] {
  return workspaceId && agentId
    ? (state.commandsByAgent[workspaceId]?.[agentId] ?? state.globalCommands)
    : state.globalCommands;
}

export interface FlushScheduler {
  isHidden(): boolean;
  scheduleFrame(fn: () => void): () => void;
  scheduleHidden(fn: () => void, ms: number): () => void;
}

function scheduleTimeout(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
}

export const defaultFlushScheduler: FlushScheduler = {
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  scheduleFrame(fn) {
    if (typeof requestAnimationFrame === "undefined") return scheduleTimeout(fn, 0);
    const frame = requestAnimationFrame(fn);
    return () => cancelAnimationFrame(frame);
  },
  scheduleHidden: scheduleTimeout,
};

export interface ClientStoreOptions {
  retainInactive?: boolean;
  scheduler?: FlushScheduler;
  now?: () => number;
  onReconcileQuestionDrafts?: (dialogs: WireDialog[]) => void;
  onClearQuestionDraft?: (dialog: UiDialogRequest) => void;
}

function sameDialog(a: UiDialogRequest, b: WireDialog | Record<string, unknown>): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.agentId === b.agentId &&
    a.processGeneration === b.processGeneration &&
    a.requestId === b.requestId
  );
}

function reconcileDialogs(
  pending: UiDialogRequest[],
  snapshot: WireDialog[],
  epoch?: number,
): UiDialogRequest[] {
  return snapshot.map((dialog) => {
    const previous = pending.find((item) => sameDialog(item, dialog));
    if (!previous) return dialog;
    const { answeredEpoch, draft, rejection } = previous;
    const next = {
      ...dialog,
      draft,
      rejection,
      answeredEpoch: epoch === undefined || epoch === answeredEpoch ? answeredEpoch : undefined,
    };
    return keepRecord(previous, next);
  });
}

function keepList<T>(previous: T[], next: T[]): T[] {
  return previous === next ||
    (previous.length === next.length &&
      previous.every((item, index) => Object.is(item, next[index])))
    ? previous
    : next;
}

function keepSet<T>(previous: ReadonlySet<T>, next: Iterable<T>): ReadonlySet<T> {
  const candidate = new Set(next);
  if (candidate.size === previous.size) {
    let same = true;
    for (const item of candidate) {
      if (!previous.has(item)) {
        same = false;
        break;
      }
    }
    if (same) return previous;
  }
  return candidate;
}

function keepRecord<T extends object>(previous: T, next: T): T {
  if (previous === next) return previous;
  const keys = Object.keys(next) as (keyof T)[];
  return keys.length === Object.keys(previous).length &&
    keys.every((key) => Object.hasOwn(previous, key) && Object.is(previous[key], next[key]))
    ? previous
    : next;
}

function keepUi(previous: LiveUi, next: LiveUi): LiveUi {
  return keepRecord(previous, {
    agents: keepList(previous.agents, next.agents),
    notices: keepList(previous.notices, next.notices),
  });
}

function applyMessagesPageToWorkspace(
  w: Workspace,
  frame: Record<string, unknown>,
  downgraded: string[],
  epoch: number,
): Workspace {
  const incoming = frame.messages as Message[];
  const hasMore = frame.hasMore as boolean;
  // Set on older-page replies; null/absent on a fetch of the newest page.
  const before = (frame.before as number | null | undefined) ?? null;
  if (before != null) {
    // An older page cannot prepend to a dropped cache or a different cursor.
    if (!w.messagesLoaded || before !== w.messages[0]?.timestamp) return w;
    const existingIds = new Set(w.messages.map((m) => m.id));
    const newMsgs = incoming.filter((m) => !existingIds.has(m.id));
    return {
      ...w,
      messages: newMsgs.length ? [...newMsgs, ...w.messages] : w.messages,
      hasMore,
      loadingOlder: false,
    };
  }
  // The newest page wins where it overlaps even a contiguous live tail.
  const merged = mergeLatestPage(w.messages, incoming);
  // A complete snapshot can prove an older cached row was removed.
  const messages =
    !hasMore && merged.length > incoming.length ? merged.slice(-incoming.length) : merged;
  for (const id of downgradedMessageIds(w.messages, messages)) downgraded.push(id);
  return {
    ...w,
    messages: keepList(w.messages, messages),
    messagesLoaded: true,
    // An unpaged reply stamps this epoch (roots and bundled asides alike),
    // so an open aside waits for its parent instead of refetching standalone.
    messagesEpoch: epoch,
    hasMore: messages.length > incoming.length ? !w.messagesLoaded || w.hasMore : hasMore,
    // A newest-page reply cannot complete a request still targeting the same cursor.
    loadingOlder: !!w.loadingOlder && messages[0]?.timestamp === w.messages[0]?.timestamp,
  };
}

export class ClientStore {
  private state: ClientState = {
    connected: false,
    snapshotReady: false,
    connectionEpoch: 0,
    lastError: null,
    workspaces: [],
    asides: [],
    activeTranscriptId: null,
    lastUsedTranscripts: [],
    workspaceIds: new Set(),
    projects: [],
    issues: {},
    user: DEFAULT_USER,
    presets: [],
    models: [],
    codexAuth: null,
    recheckingCodexAuth: false,
    hosts: [],
    archiveAfterDays: 0,
    globalCommands: [],
    commandsByAgent: {},
    quota: null,
    systemStatus: null,
    searchResults: { query: "", hits: [] },
    dirSuggestions: { prefix: "", dirs: [] },
    extensionUi: emptyUi,
    pendingDialogs: [],
    pendingSteers: new Set(),
  };
  private readonly listeners = new Set<() => void>();
  private readonly options: ClientStoreOptions;
  private readonly scheduler: FlushScheduler;
  private readonly now: () => number;
  private pendingEvents: PendingEvent[] = [];
  private scheduledFlush: { hidden: boolean; cancel: () => void } | undefined;
  private noticeTimer: { expiresAt: number; cancel: () => void } | undefined;

  constructor(options: ClientStoreOptions = {}) {
    this.options = options;
    this.scheduler = options.scheduler ?? defaultFlushScheduler;
    this.now = options.now ?? Date.now;
  }

  getState = (): ClientState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private commit(patch: Partial<ClientState>): void {
    const previous = this.state;
    const next = keepRecord(previous, { ...previous, ...patch });
    if (next === previous) return;
    this.state = next;
    if (next.extensionUi !== previous.extensionUi) this.scheduleNoticeExpiry();
    for (const listener of this.listeners) listener();
  }

  // Workspaces and asides share one inactive-transcript budget: retention
  // runs over the combined collections and splits back by original order.
  private retainBoth(
    workspaces: Workspace[],
    asides: Workspace[],
    activeId = this.state.activeTranscriptId,
    lastUsed = this.state.lastUsedTranscripts,
  ): { workspaces: Workspace[]; asides: Workspace[] } {
    if (this.options.retainInactive === false) return { workspaces, asides };
    const combined = [...workspaces, ...asides];
    const retained = retainInactiveTranscripts(combined, activeId, lastUsed);
    if (retained === combined) return { workspaces, asides };
    return {
      workspaces: keepList(workspaces, retained.slice(0, workspaces.length)),
      asides: keepList(asides, retained.slice(workspaces.length)),
    };
  }

  private mapCollection(
    list: Workspace[],
    id: string,
    apply: (workspace: Workspace) => Workspace,
  ): Workspace[] {
    return keepList(
      list,
      list.map((w) => {
        if (w.id !== id) return w;
        return keepRecord(w, apply(w));
      }),
    );
  }

  private mapWorkspace(
    id: string,
    apply: (workspace: Workspace) => Workspace,
  ): { workspaces: Workspace[]; asides: Workspace[] } {
    const { workspaces, asides } = this.state;
    if (workspaces.some((w) => w.id === id)) {
      return { workspaces: this.mapCollection(workspaces, id, apply), asides };
    }
    if (asides.some((w) => w.id === id)) {
      return { workspaces, asides: this.mapCollection(asides, id, apply) };
    }
    return { workspaces, asides };
  }

  private updateWorkspace(id: string, apply: (workspace: Workspace) => Workspace): void {
    const { workspaces, asides } = this.mapWorkspace(id, apply);
    if (workspaces === this.state.workspaces && asides === this.state.asides) return;
    this.commit(this.retainBoth(workspaces, asides));
  }

  private updateAgent(
    workspaceId: string,
    agentId: string,
    apply: (agent: AgentInfo) => AgentInfo,
  ): void {
    this.updateWorkspace(workspaceId, (w) => ({
      ...w,
      agents: keepList(
        w.agents,
        w.agents.map((a) => (a.id === agentId ? keepRecord(a, apply(a)) : a)),
      ),
    }));
  }

  private enqueueStreamEvent(event: PendingEvent): void {
    this.pendingEvents.push(event);
    const hidden = this.scheduler.isHidden();
    if (this.scheduledFlush?.hidden === hidden) return;
    this.scheduledFlush?.cancel();
    const flush = () => this.flushStreamEvents();
    const cancel = hidden
      ? this.scheduler.scheduleHidden(flush, HIDDEN_FLUSH_MS)
      : this.scheduler.scheduleFrame(flush);
    this.scheduledFlush = { hidden, cancel };
  }

  private applyStreamBatchToCollection(
    list: Workspace[],
    batch: PendingEvent[],
    updates: Map<string, Map<string, Pick<AgentInfo, "lastStreamAt" | "retryLabel">>>,
  ): Workspace[] {
    const next = applyStreamBatch(list, batch).map((w, index) => {
      const previous = list[index];
      const progress = updates.get(w.id);
      if (w === previous && !progress) return w;
      const agents = progress
        ? keepList(
            w.agents,
            w.agents.map((a) => {
              const patch = progress.get(a.id);
              return patch ? keepRecord(a, { ...a, ...patch }) : a;
            }),
          )
        : w.agents;
      return keepRecord(previous, {
        ...w,
        agents,
        messages: keepList(previous.messages, w.messages),
      });
    });
    return keepList(list, next);
  }

  private drainStreamEvents(): { workspaces: Workspace[]; asides: Workspace[] } {
    this.scheduledFlush?.cancel();
    this.scheduledFlush = undefined;
    const batch = this.pendingEvents;
    const { workspaces, asides } = this.state;
    if (batch.length === 0) return { workspaces, asides };
    this.pendingEvents = [];
    type Progress = Pick<AgentInfo, "lastStreamAt" | "retryLabel">;
    const updates = new Map<string, Map<string, Progress>>();
    for (const { wsId, agentId, streamAt, retryLabel } of batch) {
      if (!agentId || (streamAt == null && retryLabel === undefined)) continue;
      let agents = updates.get(wsId);
      if (!agents) updates.set(wsId, (agents = new Map<string, Progress>()));
      const progress = agents.get(agentId) ?? {};
      if (streamAt != null) progress.lastStreamAt = streamAt;
      if (retryLabel !== undefined) progress.retryLabel = retryLabel ?? undefined;
      agents.set(agentId, progress);
    }
    return {
      workspaces: this.applyStreamBatchToCollection(workspaces, batch, updates),
      asides: this.applyStreamBatchToCollection(asides, batch, updates),
    };
  }

  // Snapshot replies already contain earlier stream events. Applying the
  // queued deltas after the snapshot would repeat them.
  flushStreamEvents(): void {
    if (this.pendingEvents.length === 0) return;
    const { workspaces, asides } = this.drainStreamEvents();
    if (workspaces === this.state.workspaces && asides === this.state.asides) return;
    this.commit(this.retainBoth(workspaces, asides));
  }

  setConnected(connected: boolean, epoch = this.state.connectionEpoch): void {
    this.commit({ connected, connectionEpoch: epoch });
  }

  setSnapshotReady(ready: boolean): void {
    this.commit({ snapshotReady: ready });
  }

  setLastError(error: string | null): void {
    this.commit({ lastError: error });
  }

  setRecheckingCodexAuth(rechecking: boolean): void {
    this.commit({ recheckingCodexAuth: rechecking });
  }

  setPendingSteers(keys: ReadonlySet<string>): void {
    const previous = this.state.pendingSteers;
    if (previous.size === keys.size && [...previous].every((key) => keys.has(key))) return;
    this.commit({ pendingSteers: keys });
  }

  setActiveTranscript(workspaceId: string | null): void {
    const { activeTranscriptId, lastUsedTranscripts, workspaceIds } = this.state;
    let lastUsed = lastUsedTranscripts;
    if (workspaceId !== activeTranscriptId) {
      lastUsed = lastUsed.filter((id) => id !== workspaceId && workspaceIds.has(id));
      if (workspaceId !== null) lastUsed.push(workspaceId);
    }
    // Exempt the new reader before retaining the batch, and account for the
    // workspace the reader just left even when there are no queued deltas.
    const drained = this.drainStreamEvents();
    const { workspaces, asides } = this.retainBoth(
      drained.workspaces,
      drained.asides,
      workspaceId,
      lastUsed,
    );
    this.commit({
      activeTranscriptId: workspaceId,
      lastUsedTranscripts: lastUsed,
      workspaces,
      asides,
    });
  }

  markLoadingOlder(workspaceId: string, before: number): void {
    this.updateWorkspace(workspaceId, (w) =>
      w.messagesLoaded && w.messages[0]?.timestamp === before ? { ...w, loadingOlder: true } : w,
    );
  }

  // Failed root refresh: advance only the root epoch, leaving the aside's
  // older epoch (and cached messages/loaded state) untouched.
  markRefreshAttempted(workspaceIds: Iterable<string>): void {
    const ids = new Set(workspaceIds);
    if (ids.size === 0) return;
    const epoch = this.state.connectionEpoch;
    const { workspaces, asides } = this.state;
    const nextWorkspaces = keepList(
      workspaces,
      workspaces.map((w) =>
        ids.has(w.id) && w.messagesEpoch !== epoch
          ? keepRecord(w, { ...w, messagesEpoch: epoch })
          : w,
      ),
    );
    if (nextWorkspaces === workspaces) return;
    this.commit(this.retainBoth(nextWorkspaces, asides));
  }

  updateDialog(identity: WireDialog | Record<string, unknown>, patch: DialogClientState): void {
    const { pendingDialogs } = this.state;
    this.commit({
      pendingDialogs: keepList(
        pendingDialogs,
        pendingDialogs.map((dialog) =>
          sameDialog(dialog, identity) ? keepRecord(dialog, { ...dialog, ...patch }) : dialog,
        ),
      ),
    });
  }

  dismissNotice(notice: LiveNotice): void {
    const { extensionUi } = this.state;
    this.commit({
      extensionUi: keepUi(extensionUi, {
        ...extensionUi,
        notices: extensionUi.notices.filter((n) => n !== notice),
      }),
    });
  }

  private scheduleNoticeExpiry(): void {
    const expiresAt = this.state.extensionUi.notices[0]?.expiresAt;
    if (this.noticeTimer?.expiresAt === expiresAt) return;
    this.noticeTimer?.cancel();
    this.noticeTimer = undefined;
    if (expiresAt === undefined) return;
    const cancel = scheduleTimeout(
      () => {
        this.noticeTimer = undefined;
        const now = this.now();
        const { extensionUi } = this.state;
        const notices = keepList(
          extensionUi.notices,
          extensionUi.notices.filter((n) => n.expiresAt > now),
        );
        if (notices === extensionUi.notices) this.scheduleNoticeExpiry();
        else this.commit({ extensionUi: { ...extensionUi, notices } });
      },
      Math.max(0, expiresAt - this.now()),
    );
    this.noticeTimer = { expiresAt, cancel };
  }

  applyFrame(
    msg: Record<string, unknown>,
    epoch?: number,
  ): { downgradedMessageIds: string[] } | void {
    const workspaceId = msg.workspaceId as string;
    const agentId = msg.agentId as string;
    switch (msg.type) {
      case "init":
        this.applyInit(msg, epoch);
        break;

      case "workspace_updated": {
        const info = msg.workspace as Workspace;
        this.flushStreamEvents();
        const isAside = !!info.aside || this.state.asides.some((w) => w.id === info.id);
        const merge = (w: Workspace) => ({
          ...info,
          messages: w.messages,
          messagesLoaded: w.messagesLoaded,
          messagesEpoch: w.messagesEpoch,
          hasMore: w.hasMore,
          loadingOlder: w.loadingOlder,
        });
        if (isAside) {
          const asides =
            info.aside && !this.state.asides.some((w) => w.id === info.id)
              ? [
                  ...this.state.asides,
                  {
                    ...info,
                    messages: [],
                    messagesLoaded: false,
                    messagesEpoch: undefined,
                    hasMore: false,
                    loadingOlder: false,
                  },
                ]
              : this.mapCollection(this.state.asides, info.id, merge);
          this.commit(this.retainBoth(this.state.workspaces, asides));
        } else {
          this.commit(
            this.retainBoth(
              this.mapCollection(this.state.workspaces, info.id, merge),
              this.state.asides,
            ),
          );
        }
        break;
      }

      case "workspace_attention": {
        const unread = msg.unread as number;
        const lastResult = msg.lastResult as Workspace["lastResult"];
        this.updateWorkspace(workspaceId, (w) => ({ ...w, unread, lastResult }));
        break;
      }

      case "workspace_seen":
        this.updateWorkspace(workspaceId, (w) => ({ ...w, unread: 0 }));
        break;

      case "project_deleted": {
        const projectId = msg.projectId as string;
        const { projects, issues } = this.state;
        const next = { ...issues };
        delete next[projectId];
        this.commit({
          projects: keepList(
            projects,
            projects.filter((p) => p.id !== projectId),
          ),
          issues: keepRecord(issues, next),
        });
        break;
      }

      case "project_issues": {
        const projectId = msg.projectId as string;
        const modules = msg.modules as IssueModules;
        const { issues } = this.state;
        this.commit({ issues: keepRecord(issues, { ...issues, [projectId]: modules }) });
        break;
      }

      case "project_updated": {
        const project = msg.project as Project;
        const { projects } = this.state;
        this.commit({
          projects: projects.some((p) => p.id === project.id)
            ? keepList(
                projects,
                projects.map((p) => (p.id === project.id ? project : p)),
              )
            : [...projects, project],
        });
        break;
      }

      case "hosts_update": {
        const hosts = msg.hosts as HostInfo[];
        this.commit({ hosts: keepList(this.state.hosts, hosts) });
        break;
      }

      case "commands_update": {
        // Older servers have one global command list.
        const commands = msg.commands as CommandInfo[];
        this.commit({ globalCommands: keepList(this.state.globalCommands, commands) });
        break;
      }

      case "agent_commands_update": {
        const commands = msg.commands as CommandInfo[];
        const { commandsByAgent } = this.state;
        const previous = commandsByAgent[workspaceId]?.[agentId];
        if (previous && keepList(previous, commands) === previous) break;
        this.commit({
          commandsByAgent: {
            ...commandsByAgent,
            [workspaceId]: { ...commandsByAgent[workspaceId], [agentId]: commands },
          },
        });
        break;
      }

      case "identities_update": {
        const user = msg.user as typeof DEFAULT_USER;
        const presets = msg.presets as AgentPreset[];
        this.commit({
          user: keepRecord(this.state.user, user),
          presets: keepList(this.state.presets, presets),
        });
        break;
      }

      case "models_update": {
        const models = msg.models as ModelOption[];
        this.commit({ models: keepList(this.state.models, models) });
        break;
      }

      case "codex_auth_update": {
        const codexAuth = (msg.codexAuth as CodexAuthState | undefined) ?? null;
        this.commit({ codexAuth, recheckingCodexAuth: false });
        break;
      }

      case "extension_ui": {
        const event = msg.event as ExtensionUiEvent;
        const { extensionUi } = this.state;
        this.commit({
          extensionUi: keepUi(extensionUi, receiveUi(extensionUi, event, this.now())),
        });
        break;
      }

      case "ui_dialog_request": {
        const dialog = msg.dialog as UiDialogRequest;
        const { pendingDialogs } = this.state;
        if (pendingDialogs.some((d) => sameDialog(d, dialog))) break;
        this.commit({ pendingDialogs: [...pendingDialogs, dialog] });
        break;
      }

      case "ui_dialog_rejected":
        this.updateDialog(msg, { answeredEpoch: undefined, rejection: String(msg.reason) });
        break;

      case "ui_dialog_resolved": {
        // Current servers replay the request; accepting the identity fields
        // directly also makes resolution tolerant of older broadcasts.
        const dialog = (msg.dialog ?? msg) as UiDialogRequest;
        this.options.onClearQuestionDraft?.(dialog);
        const { pendingDialogs } = this.state;
        this.commit({
          pendingDialogs: keepList(
            pendingDialogs,
            pendingDialogs.filter((d) => !sameDialog(d, dialog)),
          ),
        });
        break;
      }

      case "workspace_messages":
        return { downgradedMessageIds: this.applyWorkspaceMessages(msg) };

      case "workspace_created": {
        const ws = msg.workspace as Workspace;
        if (ws.aside) break;
        this.flushStreamEvents();
        const { workspaces, workspaceIds } = this.state;
        this.commit({
          ...this.retainBoth([...workspaces, ws], this.state.asides),
          workspaceIds: new Set([...workspaceIds, ws.id]),
        });
        break;
      }

      case "aside_created": {
        const incoming = msg.aside as Workspace | undefined;
        if (!incoming?.aside) break;
        this.flushStreamEvents();
        const { asides } = this.state;
        const existing = asides.find((a) => a.id === incoming.id);
        const nextAside: Workspace = existing
          ? keepRecord(existing, {
              ...incoming,
              messages: existing.messages,
              messagesLoaded: existing.messagesLoaded,
              messagesEpoch: existing.messagesEpoch,
              hasMore: existing.hasMore,
              loadingOlder: existing.loadingOlder,
            })
          : {
              ...incoming,
              messages: incoming.messages ?? [],
              messagesLoaded: true,
              messagesEpoch: this.state.connectionEpoch,
              hasMore: false,
              loadingOlder: false,
            };
        const nextList = existing
          ? asides.map((a) => (a.id === incoming.id ? nextAside : a))
          : [...asides, nextAside];
        this.commit(this.retainBoth(this.state.workspaces, keepList(asides, nextList)));
        break;
      }

      case "workspace_deleted":
        this.applyWorkspaceDeleted(workspaceId);
        break;

      case "agent_added": {
        const agent = msg.agent as AgentInfo;
        this.updateWorkspace(workspaceId, (w) => ({ ...w, agents: [...w.agents, agent] }));
        break;
      }

      case "agent_updated": {
        const agent = msg.agent as AgentInfo;
        this.flushStreamEvents();
        this.updateAgent(workspaceId, agent.id, (a) => ({
          ...a,
          ...agent,
          context: agent.context,
          steerTurnId: agent.steerTurnId,
          lastStreamAt: agent.lastStreamAt,
          compacting: agent.compacting,
          retryLabel: agent.retryLabel,
          // agent_info always carries forkableSessionId (null included); frames
          // omitting it keep ours, except a model change invalidates the session.
          forkableSessionId:
            "forkableSessionId" in agent
              ? (agent.forkableSessionId ?? null)
              : agent.model !== a.model
                ? null
                : a.forkableSessionId,
        }));
        break;
      }

      case "agent_removed":
        this.applyAgentRemoved(workspaceId, agentId);
        break;

      case "new_message": {
        const message = msg.message as Message;
        const queued = msg.queued as boolean | undefined;
        this.flushStreamEvents();
        this.updateWorkspace(workspaceId, (w) => {
          // Queue/new agent rows invalidate the fork anchor now (matching a
          // fresh snapshot); local command replies do not advance the session.
          const forkTarget = message.queuedFor ?? message.agentId ?? undefined;
          const localCommand = Boolean(message.localCommand);
          return {
            ...w,
            messages: [...w.messages, message],
            lastMessageAt: Math.max(w.lastMessageAt ?? w.createdAt, message.timestamp),
            queued: queued ?? w.queued,
            ...(forkTarget &&
              !localCommand &&
              w.agents.some((a) => a.id === forkTarget && a.forkableSessionId) && {
                agents: keepList(
                  w.agents,
                  w.agents.map((a) =>
                    a.id === forkTarget && a.forkableSessionId
                      ? keepRecord(a, { ...a, forkableSessionId: null })
                      : a,
                  ),
                ),
              }),
          };
        });
        break;
      }

      case "stream_event":
        if (!msg.event) break;
        this.enqueueStreamEvent({
          wsId: workspaceId,
          messageId: msg.messageId as string,
          event: msg.event as StreamEvent,
          agentId: msg.agentId as string | undefined,
          streamAt: msg.streamAt as number | undefined,
          retryLabel: msg.retryLabel as string | null | undefined,
        });
        break;

      case "message_done":
        this.applyMessageDone(workspaceId, msg);
        break;

      case "agent_busy": {
        const streamAt = msg.streamAt as number | undefined;
        this.flushStreamEvents();
        this.updateAgent(workspaceId, agentId, (a) => ({
          ...a,
          busy: true,
          canSwitchBackend: false,
          lastStreamAt: streamAt,
          retryLabel: undefined,
          forkableSessionId: null,
        }));
        break;
      }

      case "agent_idle":
        this.flushStreamEvents();
        this.updateAgent(workspaceId, agentId, (a) => ({
          ...a,
          busy: false,
          compacting: undefined,
          lastStreamAt: undefined,
          retryLabel: undefined,
          // The idle frame carries the server forkable session id, so we match
          // a fresh snapshot even when no agent_updated follows.
          forkableSessionId:
            "forkableSessionId" in msg
              ? ((msg.forkableSessionId as string | null | undefined) ?? null)
              : a.forkableSessionId,
        }));
        break;

      case "agent_activity": {
        const activity = (msg.activity as string | null) ?? null;
        this.updateAgent(workspaceId, agentId, (a) => ({ ...a, activity }));
        break;
      }

      case "workspace_archived": {
        const archivedAt = msg.archivedAt as number;
        // The server dropped the history; forget ours so reopening reloads.
        this.updateWorkspace(workspaceId, (w) => ({
          ...w,
          archivedAt,
          agents: keepList(
            w.agents,
            w.agents.map((a) =>
              keepRecord(a, { ...a, context: undefined, forkableSessionId: null }),
            ),
          ),
          messages: keepList(w.messages, []),
          messagesLoaded: false,
          hasMore: false,
          loadingOlder: false,
        }));
        break;
      }

      case "workspace_unarchived":
        this.updateWorkspace(workspaceId, (w) => ({ ...w, archivedAt: null }));
        break;

      case "message_details": {
        const messageId = msg.messageId as string;
        const events = msg.events as StreamEvent[];
        this.flushStreamEvents();
        this.updateWorkspace(workspaceId, (w) => {
          const index = w.messages.findIndex((m) => m.id === messageId);
          if (index < 0) return w;
          const current = w.messages[index];
          const message = keepRecord(current, { ...current, events, detail: undefined });
          if (message === current) return w;
          const messages = w.messages.slice();
          messages[index] = message;
          return { ...w, messages };
        });
        break;
      }

      case "workspace_git_update": {
        const git = (msg.git as GitInfo | null) ?? null;
        const pr = (msg.pr as PrInfo | null) ?? null;
        this.updateWorkspace(workspaceId, (w) => ({ ...w, git, pr }));
        break;
      }

      case "agent_state": {
        const state = msg.state as RunState;
        this.updateAgent(workspaceId, agentId, (a) => ({
          ...a,
          state,
          ...(state !== "idle" && { forkableSessionId: null }),
        }));
        break;
      }

      case "message_removed": {
        const messageId = msg.messageId as string;
        const queued = msg.queued as boolean | undefined;
        this.flushStreamEvents();
        this.updateWorkspace(workspaceId, (w) => ({
          ...w,
          queued: queued ?? w.queued,
          messages: keepList(
            w.messages,
            w.messages.filter((m) => m.id !== messageId),
          ),
        }));
        break;
      }

      case "search_results": {
        const query = msg.query as string;
        const hits = msg.hits as SearchHit[];
        const { searchResults } = this.state;
        this.commit({
          searchResults: keepRecord(searchResults, {
            query,
            hits: keepList(searchResults.hits, hits),
          }),
        });
        break;
      }

      case "dirs": {
        const prefix = msg.prefix as string;
        const dirs = msg.dirs as string[];
        const { dirSuggestions } = this.state;
        this.commit({
          dirSuggestions: keepRecord(dirSuggestions, {
            prefix,
            dirs: keepList(dirSuggestions.dirs, dirs),
          }),
        });
        break;
      }

      case "quota_snapshot": {
        const quota = msg.quota as QuotaState;
        this.commit({ quota });
        break;
      }

      case "system_status":
        this.commit({
          systemStatus: {
            osName: msg.osName as string,
            osArch: msg.osArch as string,
            cpuModel: msg.cpuModel as string,
            cpuCores: msg.cpuCores as number,
            cpuUsage: msg.cpuUsage as number,
            memTotal: msg.memTotal as number,
            memUsed: msg.memUsed as number,
            uptime: msg.uptime as number,
            hostname: msg.hostname as string,
          },
        });
        break;
    }
  }

  private applyInit(msg: Record<string, unknown>, epoch?: number): void {
    this.flushStreamEvents();
    const { workspaces: previous, asides: previousAsides, pendingDialogs, hosts } = this.state;
    const incoming = ((msg.workspaces as Workspace[] | undefined) ?? []).filter((w) => !w.aside);
    const incomingAsides = ((msg.asides as Workspace[] | undefined) ?? []).filter((w) => !!w.aside);
    const prevMap = new Map(previous.map((w) => [w.id, w]));
    const workspaces =
      previous.length === 0
        ? incoming
        : incoming.map((w) => {
            const existing = prevMap.get(w.id);
            return existing?.messagesLoaded
              ? keepRecord(existing, {
                  ...w,
                  messages: existing.messages,
                  messagesLoaded: true,
                  hasMore: existing.hasMore,
                })
              : w;
          });
    const prevAsideMap = new Map(previousAsides.map((a) => [a.id, a]));
    const freshEpoch = epoch ?? this.state.connectionEpoch;
    const asides =
      previousAsides.length === 0
        ? incomingAsides.map((a) =>
            // A first snapshot already carrying history is fresh as of this
            // epoch; cached history kept across reconnect keeps its older stamp.
            a.messagesLoaded ? { ...a, messagesEpoch: freshEpoch } : a,
          )
        : incomingAsides.map((a) => {
            const existing = prevAsideMap.get(a.id);
            return existing?.messagesLoaded
              ? keepRecord(existing, {
                  ...a,
                  messages: existing.messages,
                  messagesLoaded: true,
                  messagesEpoch: existing.messagesEpoch,
                  hasMore: existing.hasMore,
                })
              : a;
          });
    const config = msg.config as {
      presets?: AgentPreset[];
      user?: typeof DEFAULT_USER;
      models: ModelOption[];
      codexAuth?: CodexAuthState;
      commands?: CommandInfo[];
      archiveAfterDays?: number;
    };
    const dialogs = (msg.pendingDialogs as WireDialog[] | undefined) ?? [];
    this.options.onReconcileQuestionDrafts?.(dialogs);
    this.commit({
      ...this.retainBoth(keepList(previous, workspaces), keepList(previousAsides, asides)),
      workspaceIds: keepSet(
        this.state.workspaceIds,
        workspaces.map((w) => w.id),
      ),
      user: config.user ?? DEFAULT_USER,
      presets: config.presets ?? [],
      models: config.models,
      codexAuth: (msg.codexAuth as CodexAuthState | undefined) ?? config.codexAuth ?? null,
      recheckingCodexAuth: false,
      archiveAfterDays: config.archiveAfterDays ?? 0,
      globalCommands: (msg.commands as CommandInfo[] | undefined) ?? config.commands ?? [],
      commandsByAgent: (msg.commandsByAgent as CommandsByAgent | undefined) ?? {},
      extensionUi: {
        agents: (msg.extensionUi as ExtensionUiSnapshot[] | undefined) ?? [],
        notices: [],
      },
      pendingDialogs: keepList(pendingDialogs, reconcileDialogs(pendingDialogs, dialogs, epoch)),
      hosts: (msg.hosts as HostInfo[] | undefined) || hosts,
      projects: (msg.projects as Project[] | undefined) ?? [],
      issues: (msg.issues as Record<string, IssueModules> | undefined) ?? {},
      quota: (msg.quota as QuotaState | undefined) ?? null,
      snapshotReady: true,
    });
  }

  private applyWorkspaceDeleted(workspaceId: string): void {
    const { workspaces, asides, workspaceIds, commandsByAgent, extensionUi, pendingDialogs } =
      this.state;
    const nextWorkspaces = keepList(
      workspaces,
      workspaces.filter((w) => w.id !== workspaceId),
    );
    const removedAsideIds = new Set(
      asides
        .filter((a) => a.id === workspaceId || a.aside?.parentWorkspaceId === workspaceId)
        .map((a) => a.id),
    );
    const nextAsides = keepList(
      asides,
      asides.filter((a) => !removedAsideIds.has(a.id)),
    );
    const removedIds = new Set([workspaceId, ...removedAsideIds]);
    const commands = { ...commandsByAgent };
    for (const id of removedIds) delete commands[id];
    let nextUi = extensionUi;
    for (const id of removedIds) nextUi = withoutOwner(nextUi, id);
    this.commit({
      ...this.retainBoth(nextWorkspaces, nextAsides),
      workspaceIds:
        nextWorkspaces === workspaces ? workspaceIds : new Set(nextWorkspaces.map((w) => w.id)),
      commandsByAgent: keepRecord(commandsByAgent, commands),
      extensionUi: keepUi(extensionUi, nextUi),
      pendingDialogs: keepList(
        pendingDialogs,
        pendingDialogs.filter((d) => !removedIds.has(d.workspaceId)),
      ),
    });
  }

  private applyWorkspaceMessages(msg: Record<string, unknown>): string[] {
    this.flushStreamEvents();
    const bundledAsides = Array.isArray(msg.asides)
      ? (msg.asides as Record<string, unknown>[])
      : [];
    const allFrames = [msg, ...bundledAsides];

    let nextExtensionUi = this.state.extensionUi;
    let nextDialogs = this.state.pendingDialogs;
    for (const frame of allFrames) {
      const frameWsId = frame.workspaceId as string;
      if (Array.isArray(frame.extensionUi)) {
        const agents = frame.extensionUi as ExtensionUiSnapshot[];
        nextExtensionUi = keepUi(nextExtensionUi, {
          agents: [...nextExtensionUi.agents.filter((a) => a.workspaceId !== frameWsId), ...agents],
          notices: nextExtensionUi.notices.filter(
            (n) =>
              n.workspaceId !== frameWsId ||
              agents.some((a) => sameAgent(n, a) && n.processGeneration === a.processGeneration),
          ),
        });
      }
      if (Array.isArray(frame.pendingDialogs)) {
        const dialogs = frame.pendingDialogs as WireDialog[];
        nextDialogs = keepList(nextDialogs, [
          ...nextDialogs.filter((d) => d.workspaceId !== frameWsId),
          ...reconcileDialogs(this.state.pendingDialogs, dialogs),
        ]);
      }
    }

    const patch: Partial<ClientState> = {};
    if (nextExtensionUi !== this.state.extensionUi) patch.extensionUi = nextExtensionUi;
    if (nextDialogs !== this.state.pendingDialogs) patch.pendingDialogs = nextDialogs;

    const frameById = new Map<string, Record<string, unknown>>();
    for (const frame of allFrames) {
      if (typeof frame.workspaceId === "string") {
        frameById.set(frame.workspaceId, frame);
      }
    }

    const downgraded: string[] = [];
    const { workspaces, asides } = this.state;
    const epoch = this.state.connectionEpoch;
    const nextWorkspaces = keepList(
      workspaces,
      workspaces.map((w) => {
        const frame = frameById.get(w.id);
        if (!frame) return w;
        return keepRecord(w, applyMessagesPageToWorkspace(w, frame, downgraded, epoch));
      }),
    );
    const nextAsides = keepList(
      asides,
      asides.map((a) => {
        const frame = frameById.get(a.id);
        if (!frame) return a;
        return keepRecord(a, applyMessagesPageToWorkspace(a, frame, downgraded, epoch));
      }),
    );

    const retainedBoth = this.retainBoth(nextWorkspaces, nextAsides);
    if (retainedBoth.workspaces !== workspaces) patch.workspaces = retainedBoth.workspaces;
    if (retainedBoth.asides !== asides) patch.asides = retainedBoth.asides;
    this.commit(patch);
    return downgraded;
  }

  private applyAgentRemoved(workspaceId: string, agentId: string): void {
    const { commandsByAgent, extensionUi, pendingDialogs } = this.state;
    let commands = commandsByAgent;
    if (commandsByAgent[workspaceId]?.[agentId]) {
      const agents = { ...commandsByAgent[workspaceId] };
      delete agents[agentId];
      commands = { ...commandsByAgent };
      if (Object.keys(agents).length > 0) commands[workspaceId] = agents;
      else delete commands[workspaceId];
    }
    const mapped = this.mapWorkspace(workspaceId, (w) => ({
      ...w,
      agents: keepList(
        w.agents,
        w.agents.filter((a) => a.id !== agentId),
      ),
    }));
    this.commit({
      ...this.retainBoth(mapped.workspaces, mapped.asides),
      commandsByAgent: commands,
      extensionUi: keepUi(extensionUi, withoutOwner(extensionUi, workspaceId, agentId)),
      pendingDialogs: keepList(
        pendingDialogs,
        pendingDialogs.filter((d) => d.workspaceId !== workspaceId || d.agentId !== agentId),
      ),
    });
  }

  private applyMessageDone(workspaceId: string, msg: Record<string, unknown>): void {
    const { messageId, status, content, events, context, effort, thinking } = msg as Pick<
      Message,
      "status" | "content" | "events" | "context" | "effort" | "thinking"
    > & { messageId: string };
    const pendingDelivery =
      status === "starting" || status === "dispatching"
        ? (msg.pendingDelivery as Message["pendingDelivery"])
        : undefined;
    this.flushStreamEvents();
    const queuedFor = "queuedFor" in msg ? (msg.queuedFor as string | null) : null;
    this.updateWorkspace(workspaceId, (w) => {
      // A local command reply (e.g. /context) does not advance the session,
      // so it must not clear the previous fork anchor, matching the server.
      const stored = w.messages.find((m) => m.id === messageId);
      const localCommand = Boolean(msg.localCommand) || Boolean(stored?.localCommand);
      const queueClearsForkable =
        !!queuedFor &&
        !localCommand &&
        (status === "queued" || status === "starting" || status === "dispatching");
      return {
        ...w,
        queued: (msg.queued as boolean | undefined) ?? w.queued,
        ...(queueClearsForkable &&
          w.agents.some((a) => a.id === queuedFor && a.forkableSessionId) && {
            agents: keepList(
              w.agents,
              w.agents.map((a) =>
                a.id === queuedFor && a.forkableSessionId
                  ? keepRecord(a, { ...a, forkableSessionId: null })
                  : a,
              ),
            ),
          }),
        messages: keepList(
          w.messages,
          w.messages.map((m) =>
            m.id !== messageId
              ? m
              : keepRecord(m, {
                  ...withoutLiveTiming(m),
                  status,
                  content,
                  ...("queuedFor" in msg && {
                    queuedFor: (msg.queuedFor as string | null) ?? undefined,
                    canPromote: msg.canPromote === true || undefined,
                  }),
                  ...("steering" in msg && { steering: msg.steering === true || undefined }),
                  ...("quote" in msg && {
                    quote: (msg.quote as MessageQuote | null) ?? undefined,
                  }),
                  ...("aside" in msg && { aside: msg.aside as Message["aside"] }),
                  ...("forkableSessionId" in msg && {
                    forkableSessionId:
                      (msg.forkableSessionId as string | null | undefined) ?? undefined,
                  }),
                  ...(m.kind === "user" && { pendingDelivery }),
                  ...(events && { events }),
                  ...(context !== undefined && { context }),
                  ...(effort && { effort }),
                  ...(thinking && { thinking }),
                }),
          ),
        ),
      };
    });
  }

  dispose(): void {
    this.scheduledFlush?.cancel();
    this.scheduledFlush = undefined;
    this.pendingEvents = [];
    this.noticeTimer?.cancel();
    this.noticeTimer = undefined;
  }
}
