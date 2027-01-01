import {
  DEFAULT_USER,
  type AgentInfo,
  type AgentPreset,
  type CodexAuthState,
  type CommandInfo,
  type CommandsByAgent,
  type DialogClientState,
  type ExpiredDialogNotice,
  type QuestionAnswer,
  type HostInfo,
  type IssueModules,
  type Message,
  type ModelOption,
  type Project,
  type SearchHit,
  type SearchScope,
  type SystemStatus,
  type UiDialogRequest,
  type UiDialogResolveReason,
  type Workspace,
} from "../domain/client";
import { FAST_NOTICE_ID, sameAgent } from "../../../shared/extension-ui";
import { summarizeLastPreview } from "../../../shared/peek-summary";
import type { QuotaState } from "../../../shared/quota";
import type { UiDialogRequest as WireDialog } from "../../../shared/ui-dialog";
import type {
  GlobalFastState,
  SessionPreview,
  UiDialogIdentity,
} from "../../../shared/workspace-types";
import type {
  InitFrame,
  MessageDoneFrame,
  ServerWsMessage,
  WorkspaceMessagesFrame,
  WorkspacesArchiveFrame,
} from "../../../shared/ws-protocol";
import { readLocalTailSnapshot } from "./localTailSnapshot";
import { emptyUi, receiveUi, withoutOwner, type LiveNotice, type LiveUi } from "./extensionUi";
import { applyStreamBatch, mergeLatestPage, withoutLiveTiming, type PendingEvent } from "./stream";
import { retainInactiveTranscripts } from "./transcriptRetention";
import { hasQuestionDraftContent } from "./questionDrafts";
import { uiDialogKey } from "./uiDialogs";

const MAX_EXPIRED_DIALOGS = 5;

// Hidden tabs get no animation frames; stream events still need applying.
export const HIDDEN_FLUSH_MS = 1_000;

export interface ClientState {
  connected: boolean;
  snapshotReady: boolean;
  archiveDeferred?: boolean;
  buildId?: string;
  connectionEpoch: number;
  lastError: string | null;
  workspaces: Workspace[];
  asides: Workspace[];
  activeTranscriptId: string | null;
  lastUsedTranscripts: string[];
  workspaceIds: ReadonlySet<string>;
  projects: Project[];
  uiPrefs?: InitFrame["uiPrefs"];
  sessionSearch?: boolean;
  deleteArchivedMatches?: boolean;
  historyWindow?: boolean;
  issues: Record<string, IssueModules>;
  user: typeof DEFAULT_USER;
  presets: AgentPreset[];
  models: ModelOption[];
  codexAuth: CodexAuthState | null;
  recheckingCodexAuth: boolean;
  hosts: HostInfo[];
  globalFast: GlobalFastState | null;
  fastNoticeUntil: number;
  globalCommands: CommandInfo[];
  commandsByAgent: CommandsByAgent;
  quota: QuotaState | null;
  systemStatus: SystemStatus | null;
  searchResults: {
    query: string;
    hits: SearchHit[];
    scope?: SearchScope;
    files?: boolean;
    more?: boolean;
    offset?: number;
  };
  dirSuggestions: { prefix: string; dirs: string[] };
  extensionUi: LiveUi;
  pendingDialogs: UiDialogRequest[];
  recentDialogResolutions: Record<string, UiDialogResolveReason>;
  expiredDialogs: ExpiredDialogNotice[];
  pendingSteers: ReadonlySet<string>;
}

export function selectAgentCommands(
  state: Pick<ClientState, "commandsByAgent" | "globalCommands">,
  workspaceId: string | null | undefined,
  agentId: string | null | undefined,
): CommandInfo[] {
  const backend = workspaceId && agentId && state.commandsByAgent[workspaceId]?.[agentId];
  return backend && backend.length ? [...state.globalCommands, ...backend] : state.globalCommands;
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
  hydrateTailSnapshot?: boolean;
  scheduler?: FlushScheduler;
  now?: () => number;
  onReconcileQuestionDrafts?: (dialogs: WireDialog[], preserved: UiDialogIdentity[]) => void;
  onLoadQuestionDraft?: (dialog: WireDialog) => QuestionAnswer[];
  onClearQuestionDraft?: (dialog: UiDialogIdentity) => void;
}

function sameDialog(a: UiDialogIdentity, b: UiDialogIdentity): boolean {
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
    const { answeredEpoch, draft, rejection, expired } = previous;
    const sameEpoch = epoch === undefined || epoch === answeredEpoch;
    const next = {
      ...dialog,
      draft,
      rejection,
      expired,
      answeredEpoch: sameEpoch ? answeredEpoch : undefined,
      answeredOption: sameEpoch ? previous.answeredOption : undefined,
      cancelling: previous.cancelling,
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

// Only the authoritative tail can change the speaker. A history page may
// be detached or omit the prompt paired with the latest reply.
function previewPatch(frame: SessionPreview, fallback?: Message): SessionPreview {
  if (frame.lastExchange !== undefined) {
    return { lastExchange: frame.lastExchange, lastPreview: frame.lastPreview };
  }
  const lastPreview = fallback && summarizeLastPreview([fallback]);
  return lastPreview ? { lastPreview } : {};
}

function previewFromPage(current: SessionPreview, messages: Message[]) {
  return current.lastExchange === undefined
    ? (summarizeLastPreview(messages) ?? current.lastPreview)
    : current.lastPreview;
}

function previewFromSnapshot(next: SessionPreview, prior: SessionPreview) {
  return next.lastExchange === undefined
    ? (next.lastPreview ?? prior.lastPreview)
    : next.lastPreview;
}

function applyMessagesPageToWorkspace(
  w: Workspace,
  frame: WorkspaceMessagesFrame,
  epoch: number,
): Workspace {
  const incoming = frame.messages;
  const hasMore = Boolean(frame.hasMore);
  const around = frame.around ?? null;
  if (around != null) {
    // Reject stale or cancelled anchored jumps so late replies never overwrite
    // the user's current transcript window.
    if (w.loadingAround !== around) return w;
    // Missing target: leave the current transcript intact so the reader can notify.
    if (incoming.length === 0)
      return { ...w, loadingOlder: false, loadingNewer: false, loadingAround: undefined };
    const hasNewer = Boolean(frame.hasNewer);
    return {
      ...w,
      messages: keepList(w.messages, incoming),
      messagesLoaded: true,
      ...(hasNewer ? {} : { messagesEpoch: epoch }),
      hasMore,
      hasNewer,
      loadingOlder: false,
      loadingNewer: false,
      loadingAround: undefined,
    };
  }
  const after = frame.after ?? null;
  if (after != null) {
    if (!w.messagesLoaded || !w.hasNewer || after !== w.messages.at(-1)?.timestamp) return w;
    const existingIds = new Set(w.messages.map((m) => m.id));
    const newMsgs = incoming.filter((m) => !existingIds.has(m.id));
    const hasNewer = Boolean(frame.hasNewer);
    return {
      ...w,
      messages: newMsgs.length ? [...w.messages, ...newMsgs] : w.messages,
      ...(hasNewer ? {} : { messagesEpoch: epoch }),
      hasNewer,
      loadingNewer: false,
    };
  }
  // Set on older-page replies; null/absent on a fetch of the newest page.
  const before = frame.before ?? null;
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
  // Replace a provisional disk snapshot or a detached historical slice, rather
  // than splicing non-authoritative rows or disjoint windows onto the live tail.
  if (w.hasNewer || w.messagesEpoch === -1) {
    return {
      ...w,
      messages: keepList(w.messages, incoming),
      messagesLoaded: true,
      messagesEpoch: epoch,
      lastPreview: previewFromPage(w, incoming),
      hasMore,
      hasNewer: false,
      loadingOlder: false,
      loadingNewer: false,
    };
  }
  // The newest page wins where it overlaps even a contiguous live tail.
  const merged = mergeLatestPage(w.messages, incoming);
  // A complete snapshot can prove an older cached row was removed.
  const messages =
    !hasMore && merged.length > incoming.length ? merged.slice(-incoming.length) : merged;
  return {
    ...w,
    messages: keepList(w.messages, messages),
    messagesLoaded: true,
    // An unpaged reply stamps this epoch (roots and bundled asides alike),
    // so an open aside waits for its parent instead of refetching standalone.
    messagesEpoch: epoch,
    lastPreview: previewFromPage(w, messages),
    hasMore: messages.length > incoming.length ? !w.messagesLoaded || w.hasMore : hasMore,
    hasNewer: false,
    // A newest-page reply cannot complete a request still targeting the same cursor.
    loadingOlder: !!w.loadingOlder && messages[0]?.timestamp === w.messages[0]?.timestamp,
    loadingNewer: false,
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
    globalFast: null,
    fastNoticeUntil: 0,
    globalCommands: [],
    commandsByAgent: {},
    quota: null,
    systemStatus: null,
    searchResults: { query: "", hits: [] },
    dirSuggestions: { prefix: "", dirs: [] },
    extensionUi: emptyUi,
    pendingDialogs: [],
    recentDialogResolutions: {},
    expiredDialogs: [],
    pendingSteers: new Set(),
  };
  private readonly listeners = new Set<() => void>();
  private readonly options: ClientStoreOptions;
  private readonly scheduler: FlushScheduler;
  private readonly now: () => number;
  private pendingEvents: PendingEvent[] = [];
  private scheduledFlush: { hidden: boolean; cancel: () => void } | undefined;
  private noticeTimer: { expiresAt: number; cancel: () => void } | undefined;

  private readonly deletedWhileArchiveDeferred = new Set<string>();

  constructor(options: ClientStoreOptions = {}) {
    this.options = options;
    this.scheduler = options.scheduler ?? defaultFlushScheduler;
    this.now = options.now ?? Date.now;
    const seed = options.hydrateTailSnapshot === false ? undefined : readLocalTailSnapshot();
    if (seed) {
      this.state.workspaces = [seed];
      this.state.workspaceIds = new Set([seed.id]);
    }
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

  clearProvisionalSnapshot(): void {
    if (this.state.snapshotReady || this.state.workspaces.length === 0) return;
    this.commit({
      workspaces: [],
      asides: [],
      workspaceIds: new Set(),
      activeTranscriptId: null,
      lastUsedTranscripts: [],
    });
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

  markLoadingNewer(workspaceId: string, after: number): void {
    this.updateWorkspace(workspaceId, (w) =>
      w.messagesLoaded && w.hasNewer && w.messages.at(-1)?.timestamp === after
        ? { ...w, loadingNewer: true }
        : w,
    );
  }

  markLoadingAround(workspaceId: string, around: string): void {
    this.updateWorkspace(workspaceId, (w) => ({ ...w, loadingAround: around }));
  }

  cancelLoadingAround(workspaceId: string): void {
    this.updateWorkspace(workspaceId, (w) =>
      w.loadingAround !== undefined ? { ...w, loadingAround: undefined } : w,
    );
  }

  clearLoadingHistory(workspaceIds?: Iterable<string>): void {
    const ids = workspaceIds ? new Set(workspaceIds) : null;
    const clear = (list: Workspace[]) =>
      keepList(
        list,
        list.map((w) =>
          (!ids || ids.has(w.id)) && (w.loadingOlder || w.loadingNewer || w.loadingAround)
            ? keepRecord(w, {
                ...w,
                loadingOlder: false,
                loadingNewer: false,
                loadingAround: undefined,
              })
            : w,
        ),
      );
    this.commit({
      workspaces: clear(this.state.workspaces),
      asides: clear(this.state.asides),
    });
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
        ids.has(w.id) && w.messagesEpoch !== epoch && w.messagesEpoch !== -1
          ? keepRecord(w, { ...w, messagesEpoch: epoch })
          : w,
      ),
    );
    if (nextWorkspaces === workspaces) return;
    this.commit(this.retainBoth(nextWorkspaces, asides));
  }

  dismissExpiredDialog(key: string): void {
    const { expiredDialogs } = this.state;
    const entry = expiredDialogs.find((e) => e.key === key);
    if (!entry) return;
    this.options.onClearQuestionDraft?.(entry.identity);
    this.commit({ expiredDialogs: expiredDialogs.filter((e) => e !== entry) });
  }

  // A refreshed snapshot may be the first evidence that an expired request has closed.
  private closedDrafts(live: readonly UiDialogIdentity[]) {
    let expired = this.state.expiredDialogs;
    for (const d of this.state.pendingDialogs) {
      if ((d.expired || d.expiresAt <= this.now()) && !live.some((item) => sameDialog(d, item)))
        expired = this.preserveDraft(
          d,
          d.rejection ?? "This request is no longer active.",
          expired,
        );
    }
    return expired;
  }

  private preserveDraft(
    dialog: UiDialogRequest,
    reason: string,
    expiredDialogs = this.state.expiredDialogs,
  ) {
    const { workspaceId, agentId, processGeneration, requestId, title, questions } = dialog;
    const identity = { workspaceId, agentId, processGeneration, requestId };
    const key = uiDialogKey(identity);
    const draft = questions && this.options.onLoadQuestionDraft?.(dialog);
    const textDraft = dialog.draft;
    if (
      !hasQuestionDraftContent(draft) &&
      !textDraft?.trim() &&
      (dialog.answeredEpoch === undefined || dialog.cancelling)
    ) {
      this.options.onClearQuestionDraft?.(identity);
      return expiredDialogs;
    }
    const next = [
      ...expiredDialogs,
      { key, identity, workspaceId, title, questions, draft, textDraft, reason },
    ];
    if (next.length > MAX_EXPIRED_DIALOGS) {
      const evicted = next.shift()!;
      this.options.onClearQuestionDraft?.(evicted.identity);
    }
    return next;
  }

  updateDialog(identity: UiDialogIdentity, patch: DialogClientState): void {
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

  applyFrame(msg: ServerWsMessage, epoch?: number): void {
    switch (msg.type) {
      case "init":
        this.applyInit(msg, epoch);
        break;

      case "workspaces_archive":
        return this.applyWorkspacesArchive(msg);

      case "ui_prefs":
        this.commit({ uiPrefs: msg.uiPrefs });
        break;

      case "workspace_updated": {
        const info = msg.workspace;
        this.flushStreamEvents();
        const isAside = !!info.aside || this.state.asides.some((w) => w.id === info.id);
        const merge = (w: Workspace) => ({
          ...info,
          lastPreview: previewFromSnapshot(info, w),
          messages: w.messages,
          messagesLoaded: w.messagesLoaded,
          messagesEpoch: w.messagesEpoch,
          hasMore: w.hasMore,
          hasNewer: w.hasNewer,
          loadingOlder: w.loadingOlder,
          loadingNewer: w.loadingNewer,
          loadingAround: w.loadingAround,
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
        } else if (this.state.archiveDeferred && !this.state.workspaceIds.has(info.id)) {
          this.commit({
            ...this.retainBoth([...this.state.workspaces, info], this.state.asides),
            workspaceIds: new Set([...this.state.workspaceIds, info.id]),
          });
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

      case "workspace_attention":
        this.updateWorkspace(msg.workspaceId, (w) => ({
          ...w,
          unread: msg.unread,
          lastResult: msg.lastResult,
        }));
        break;

      case "workspace_seen":
        this.updateWorkspace(msg.workspaceId, (w) => ({
          ...w,
          unread: 0,
          needsReview: undefined,
          needsReviewId: undefined,
          awaitsUser: w.pendingDecision ? true : undefined,
        }));
        break;

      case "project_deleted": {
        const { projectId } = msg;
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
        const { projectId, modules } = msg;
        const { issues } = this.state;
        this.commit({ issues: keepRecord(issues, { ...issues, [projectId]: modules }) });
        break;
      }

      case "project_updated": {
        const { project } = msg;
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

      case "agent_commands_update": {
        const { workspaceId, agentId, commands } = msg;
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

      case "identities_update":
        this.commit({
          user: keepRecord(this.state.user, msg.user),
          presets: keepList(this.state.presets, msg.presets),
        });
        break;

      case "models_update":
        this.commit({ models: keepList(this.state.models, msg.models) });
        break;

      case "codex_auth_update":
        this.commit({ codexAuth: msg.codexAuth ?? null, recheckingCodexAuth: false });
        break;

      case "extension_ui": {
        const { extensionUi, activeTranscriptId } = this.state;
        const { workspaceId, change } = msg.event;
        this.commit({
          ...(workspaceId === activeTranscriptId &&
            change.kind === "notify" &&
            change.id === FAST_NOTICE_ID && { fastNoticeUntil: 0 }),
          extensionUi: keepUi(extensionUi, receiveUi(extensionUi, msg.event, this.now())),
        });
        break;
      }

      case "ui_dialog_request": {
        const { dialog } = msg;
        const { pendingDialogs } = this.state;
        if (pendingDialogs.some((d) => sameDialog(d, dialog))) break;
        this.commit({ pendingDialogs: [...pendingDialogs, dialog] });
        break;
      }

      case "ui_dialog_rejected": {
        this.updateDialog(msg, {
          answeredEpoch: undefined,
          answeredOption: undefined,
          cancelling: undefined,
          rejection: msg.reason,
          expired: msg.expired,
        });
        // A synchronous timeout broadcast can precede the sender's rejection.
        if (msg.expired && this.state.expiredDialogs.some((e) => sameDialog(e.identity, msg))) {
          this.commit({
            expiredDialogs: this.state.expiredDialogs.map((e) =>
              sameDialog(e.identity, msg) ? { ...e, reason: msg.reason } : e,
            ),
          });
        }
        break;
      }

      case "ui_dialog_resolved": {
        const identity = msg.dialog ?? msg;
        const { pendingDialogs } = this.state;
        const dialog = pendingDialogs.find((d) => sameDialog(d, identity));
        const { reason } = msg;
        let expiredDialogs = this.state.expiredDialogs;
        if (!reason || reason === "answered" || reason === "cancelled") {
          this.options.onClearQuestionDraft?.(identity);
        } else if (dialog) {
          expiredDialogs = this.preserveDraft(
            dialog,
            reason === "timed_out"
              ? "This request timed out."
              : reason === "stopped"
                ? "The turn stopped."
                : (dialog.rejection ?? "This request is no longer active."),
          );
        }
        let recentDialogResolutions = this.state.recentDialogResolutions;
        if (reason) {
          const nextEntries = Object.entries(recentDialogResolutions).filter(
            ([id]) => id !== identity.requestId,
          );
          nextEntries.push([identity.requestId, reason]);
          recentDialogResolutions = Object.fromEntries(nextEntries.slice(-32));
        }
        this.commit({
          pendingDialogs: dialog ? pendingDialogs.filter((d) => d !== dialog) : pendingDialogs,
          recentDialogResolutions,
          expiredDialogs,
        });
        break;
      }

      case "workspace_messages":
        return this.applyWorkspaceMessages(msg);

      case "workspace_created": {
        const ws = msg.workspace;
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
        const incoming = msg.aside;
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
        this.applyWorkspaceDeleted(msg.workspaceId);
        break;

      case "agent_added":
        this.updateWorkspace(msg.workspaceId, (w) => ({ ...w, agents: [...w.agents, msg.agent] }));
        break;

      case "agent_updated": {
        const { workspaceId, agent } = msg;
        this.flushStreamEvents();
        this.updateAgent(workspaceId, agent.id, (a) => ({
          ...a,
          ...agent,
          context: agent.context,
          steerTurnId: agent.steerTurnId,
          lastStreamAt: agent.lastStreamAt,
          compacting: agent.compacting,
          retryLabel: agent.retryLabel,
          turnProgress: agent.turnProgress ?? undefined,
        }));
        break;
      }

      case "agent_removed":
        this.applyAgentRemoved(msg.workspaceId, msg.agentId);
        break;

      case "new_message":
        this.flushStreamEvents();
        this.updateWorkspace(msg.workspaceId, (w) => {
          const messages = w.hasNewer ? w.messages : [...w.messages, msg.message];
          return {
            ...w,
            // Never splice live tail messages onto a detached historical slice.
            messages,
            ...previewPatch(msg, msg.message),
            lastMessageAt: Math.max(w.lastMessageAt ?? w.createdAt, msg.message.timestamp),
            queued: msg.queued ?? w.queued,
          };
        });
        break;

      case "stream_event":
        if (!msg.event) break;
        this.enqueueStreamEvent({
          wsId: msg.workspaceId,
          messageId: msg.messageId,
          event: msg.event,
          agentId: msg.agentId ?? undefined,
          streamAt: msg.streamAt,
          retryLabel: msg.retryLabel,
        });
        break;

      case "message_done":
        this.applyMessageDone(msg);
        break;

      case "agent_busy":
        this.flushStreamEvents();
        this.updateAgent(msg.workspaceId, msg.agentId, (a) => ({
          ...a,
          busy: true,
          canSwitchBackend: false,
          lastStreamAt: msg.streamAt,
          retryLabel: undefined,
        }));
        break;

      case "agent_idle":
        this.flushStreamEvents();
        this.updateAgent(msg.workspaceId, msg.agentId, (a) => ({
          ...a,
          busy: false,
          compacting: undefined,
          lastStreamAt: undefined,
          retryLabel: undefined,
          turnProgress: undefined,
        }));
        break;

      case "agent_activity":
        this.updateAgent(msg.workspaceId, msg.agentId, (a) => ({
          ...a,
          activity: msg.activity ?? null,
        }));
        break;

      case "workspace_archived":
        // The server dropped the history; forget ours so reopening reloads.
        this.updateWorkspace(msg.workspaceId, (w) => ({
          ...w,
          archivedAt: msg.archivedAt,
          agents: keepList(
            w.agents,
            w.agents.map((a) => keepRecord(a, { ...a, context: undefined })),
          ),
          messages: keepList(w.messages, []),
          messagesLoaded: false,
          hasMore: false,
          hasNewer: false,
          loadingOlder: false,
          loadingNewer: false,
          loadingAround: undefined,
        }));
        break;

      case "workspace_unarchived":
        this.updateWorkspace(msg.workspaceId, (w) => ({
          ...w,
          ...previewPatch(msg),
          archivedAt: null,
        }));
        break;

      case "message_details":
        this.flushStreamEvents();
        this.updateWorkspace(msg.workspaceId, (w) => {
          const index = w.messages.findIndex((m) => m.id === msg.messageId);
          if (index < 0) return w;
          const current = w.messages[index];
          const message = keepRecord(current, {
            ...current,
            events: msg.events,
            detail: undefined,
          });
          if (message === current) return w;
          const messages = w.messages.slice();
          messages[index] = message;
          return { ...w, messages };
        });
        break;

      case "workspace_git_update":
        this.updateWorkspace(msg.workspaceId, (w) => ({
          ...w,
          git: msg.git ?? null,
          pr: msg.pr ?? null,
        }));
        break;

      case "agent_state":
        this.updateAgent(msg.workspaceId, msg.agentId, (a) => ({ ...a, state: msg.state }));
        break;

      case "message_removed":
        this.flushStreamEvents();
        this.updateWorkspace(msg.workspaceId, (w) => ({
          ...w,
          ...previewPatch(msg),
          queued: msg.queued ?? w.queued,
          messages: keepList(
            w.messages,
            w.messages.filter((m) => m.id !== msg.messageId),
          ),
        }));
        break;

      case "search_results": {
        const { searchResults } = this.state;
        const sameQuery =
          msg.query === searchResults.query &&
          msg.files === searchResults.files &&
          msg.scope?.workspaceId === searchResults.scope?.workspaceId &&
          msg.scope?.agentId === searchResults.scope?.agentId;
        const isAppend = typeof msg.offset === "number" && msg.offset > 0 && sameQuery;
        let nextHits: SearchHit[];
        if (isAppend) {
          const keyOf = (h: SearchHit) =>
            `${h.kind ?? "said"}\0${h.workspaceId}\0${h.messageId}\0${h.path ?? ""}\0${h.line ?? ""}\0${h.targetId ?? ""}`;
          const seen = new Set(searchResults.hits.map(keyOf));
          const merged = [...searchResults.hits];
          for (const hit of msg.hits) {
            const k = keyOf(hit);
            if (!seen.has(k)) {
              seen.add(k);
              merged.push(hit);
            }
          }
          nextHits = merged;
        } else {
          nextHits = keepList(searchResults.hits, msg.hits);
        }
        this.commit({
          searchResults: keepRecord(searchResults, {
            query: msg.query,
            scope: msg.scope,
            files: msg.files,
            more: msg.more,
            offset: msg.offset ?? 0,
            hits: nextHits,
          }),
        });
        break;
      }

      case "dirs": {
        const { dirSuggestions } = this.state;
        this.commit({
          dirSuggestions: keepRecord(dirSuggestions, {
            prefix: msg.prefix,
            dirs: keepList(dirSuggestions.dirs, msg.dirs),
          }),
        });
        break;
      }

      case "quota_snapshot":
        this.commit({ quota: msg.quota });
        break;

      case "system_status": {
        const { extensionUi } = this.state;
        // An explicit command can confirm an unchanged deadline. Natural expiry
        // also supersedes a local toast, but an ordinary heartbeat must not.
        const announceFast =
          msg.fastCommand || msg.globalFast?.until !== this.state.globalFast?.until;
        this.commit({
          ...(announceFast && {
            extensionUi: keepUi(extensionUi, {
              ...extensionUi,
              notices: extensionUi.notices.filter((notice) => notice.id !== FAST_NOTICE_ID),
            }),
          }),
          globalFast: msg.globalFast ?? null,
          fastNoticeUntil: announceFast ? this.now() + 5000 : this.state.fastNoticeUntil,
          systemStatus: {
            osName: msg.osName,
            osArch: msg.osArch,
            cpuModel: msg.cpuModel,
            cpuCores: msg.cpuCores,
            cpuUsage: msg.cpuUsage,
            memTotal: msg.memTotal,
            memUsed: msg.memUsed,
            uptime: msg.uptime,
            hostname: msg.hostname,
          },
        });
        break;
      }
    }
  }

  private applyInit(msg: InitFrame, epoch?: number): void {
    this.flushStreamEvents();
    const { workspaces: previous, asides: previousAsides, pendingDialogs, hosts } = this.state;
    this.deletedWhileArchiveDeferred.clear();
    const incoming: Workspace[] = (msg.workspaces ?? []).filter((w) => !w.aside);
    const incomingAsides: Workspace[] = (msg.asides ?? []).filter((w) => !!w.aside);
    const freshEpoch = epoch ?? this.state.connectionEpoch;
    const merge = (next: Workspace[], prior: Workspace[]) => {
      const cached = new Map(prior.map((w) => [w.id, w]));
      return next.map((w) => {
        const old = cached.get(w.id);
        if (w.messagesLoaded) return { ...w, messagesEpoch: freshEpoch };
        return old?.messagesLoaded
          ? keepRecord(old, {
              ...w,
              lastPreview: previewFromSnapshot(w, old),
              messages: old.messages,
              messagesLoaded: true,
              messagesEpoch: old.messagesEpoch,
              hasMore: old.hasMore,
              hasNewer: old.hasNewer,
            })
          : w;
      });
    };
    const workspaces = merge(incoming, previous);
    const asides = merge(incomingAsides, previousAsides);
    const { config } = msg;
    const dialogs = msg.pendingDialogs ?? [];
    const expiredDialogs = this.closedDrafts(dialogs);
    this.options.onReconcileQuestionDrafts?.(
      dialogs,
      expiredDialogs.map((e) => e.identity),
    );
    this.commit({
      ...this.retainBoth(keepList(previous, workspaces), keepList(previousAsides, asides)),
      workspaceIds: keepSet(
        this.state.workspaceIds,
        workspaces.map((w) => w.id),
      ),
      user: config.user ?? DEFAULT_USER,
      presets: config.presets ?? [],
      models: msg.models,
      codexAuth: msg.codexAuth ?? null,
      recheckingCodexAuth: false,
      globalFast: msg.globalFast ?? null,
      fastNoticeUntil: 0,
      globalCommands: msg.globalCommands ?? [],
      commandsByAgent: msg.commandsByAgent ?? {},
      extensionUi: {
        agents: msg.extensionUi ?? [],
        notices: [],
      },
      pendingDialogs: keepList(pendingDialogs, reconcileDialogs(pendingDialogs, dialogs, epoch)),
      expiredDialogs,
      hosts: msg.hosts || hosts,
      projects: msg.projects ?? [],
      uiPrefs: msg.uiPrefs,
      sessionSearch: msg.sessionSearch === true,
      deleteArchivedMatches: msg.deleteArchivedMatches === true,
      historyWindow: msg.historyWindow === true,
      issues: msg.issues ?? {},
      quota: msg.quota ?? null,
      snapshotReady: true,
      archiveDeferred: msg.archiveDeferred === true,
      buildId: msg.buildId,
    });
  }

  private applyWorkspacesArchive(msg: WorkspacesArchiveFrame): void {
    const { workspaces, asides, workspaceIds } = this.state;
    const present = new Set([...workspaceIds, ...asides.map((w) => w.id)]);
    const addMissing = (current: Workspace[], incoming: Workspace[], isAside: boolean) => {
      const added = incoming.filter((w) => {
        if (
          !!w.aside !== isAside ||
          present.has(w.id) ||
          this.deletedWhileArchiveDeferred.has(w.id) ||
          (w.aside && this.deletedWhileArchiveDeferred.has(w.aside.parentWorkspaceId))
        )
          return false;
        present.add(w.id);
        return true;
      });
      return added.length ? [...current, ...added] : current;
    };
    const nextWorkspaces = addMissing(workspaces, msg.workspaces, false);
    const nextAsides = addMissing(asides, msg.asides ?? [], true);
    this.deletedWhileArchiveDeferred.clear();
    this.commit({
      ...this.retainBoth(nextWorkspaces, nextAsides),
      workspaceIds:
        nextWorkspaces === workspaces ? workspaceIds : new Set(nextWorkspaces.map((w) => w.id)),
      archiveDeferred: false,
    });
  }

  private applyWorkspaceDeleted(workspaceId: string): void {
    if (this.state.archiveDeferred) this.deletedWhileArchiveDeferred.add(workspaceId);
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

  private applyWorkspaceMessages(msg: WorkspaceMessagesFrame): void {
    this.flushStreamEvents();
    const bundledAsides = Array.isArray(msg.asides) ? msg.asides : [];
    const allFrames: WorkspaceMessagesFrame[] = [msg, ...bundledAsides];

    let nextExtensionUi = this.state.extensionUi;
    let nextDialogs = this.state.pendingDialogs;
    for (const frame of allFrames) {
      const frameWsId = frame.workspaceId;
      if (Array.isArray(frame.extensionUi)) {
        const agents = frame.extensionUi;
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
        nextDialogs = keepList(nextDialogs, [
          ...nextDialogs.filter((d) => d.workspaceId !== frameWsId),
          ...reconcileDialogs(this.state.pendingDialogs, frame.pendingDialogs),
        ]);
      }
    }

    const patch: Partial<ClientState> = {};
    if (nextExtensionUi !== this.state.extensionUi) patch.extensionUi = nextExtensionUi;
    if (nextDialogs !== this.state.pendingDialogs) {
      patch.pendingDialogs = nextDialogs;
      patch.expiredDialogs = this.closedDrafts(nextDialogs);
    }

    const frameById = new Map<string, WorkspaceMessagesFrame>();
    for (const frame of allFrames) {
      frameById.set(frame.workspaceId, frame);
    }

    const { workspaces, asides } = this.state;
    const epoch = this.state.connectionEpoch;
    const nextWorkspaces = keepList(
      workspaces,
      workspaces.map((w) => {
        const frame = frameById.get(w.id);
        if (!frame) return w;
        return keepRecord(w, applyMessagesPageToWorkspace(w, frame, epoch));
      }),
    );
    const nextAsides = keepList(
      asides,
      asides.map((a) => {
        const frame = frameById.get(a.id);
        if (!frame) return a;
        return keepRecord(a, applyMessagesPageToWorkspace(a, frame, epoch));
      }),
    );

    const retainedBoth = this.retainBoth(nextWorkspaces, nextAsides);
    if (retainedBoth.workspaces !== workspaces) patch.workspaces = retainedBoth.workspaces;
    if (retainedBoth.asides !== asides) patch.asides = retainedBoth.asides;
    this.commit(patch);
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

  private applyMessageDone(msg: MessageDoneFrame): void {
    const { workspaceId, messageId, status, content, events, context, effort, thinking } = msg;
    const pendingDelivery =
      status === "starting" || status === "dispatching" ? msg.pendingDelivery : undefined;
    this.flushStreamEvents();
    this.updateWorkspace(workspaceId, (w) => {
      const nextMessages = keepList(
        w.messages,
        w.messages.map((m) =>
          m.id !== messageId
            ? m
            : keepRecord(m, {
                ...(status === "streaming" ? m : withoutLiveTiming(m)),
                status,
                ...(msg.completedAt !== undefined && { completedAt: msg.completedAt }),
                ...(msg.fast !== undefined && { fast: msg.fast || undefined }),
                content,
                ...("to" in msg && { to: msg.to ?? undefined }),
                ...("queuedFor" in msg && {
                  queuedFor: msg.queuedFor ?? undefined,
                  canPromote: msg.canPromote === true || undefined,
                }),
                ...("steering" in msg && { steering: msg.steering === true || undefined }),
                ...("quote" in msg && { quote: msg.quote ?? undefined }),
                ...("aside" in msg && { aside: msg.aside }),
                ...(msg.interrupted !== undefined && { interrupted: msg.interrupted }),
                ...(m.kind === "user" && { pendingDelivery }),
                ...(events && { events }),
                ...(context !== undefined && { context }),
                ...(msg.memory && { memory: msg.memory }),
                ...(effort && { effort }),
                ...(thinking && { thinking }),
              }),
        ),
      );
      const doneMsg = nextMessages.find((m) => m.id === messageId);
      return {
        ...w,
        queued: msg.queued ?? w.queued,
        messages: nextMessages,
        ...previewPatch(msg, w.hasNewer ? undefined : doneMsg),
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
