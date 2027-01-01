import { HistoryService } from "./history-service";
import { findTurnPrompt } from "../../../shared/peek-summary";
import {
  closeHistory,
  deleteWorkspaceState,
  historyFile,
  historyIndexFile,
  historyOf,
  loadAll,
  loadWorkspaceMessage,
  loadWorkspaceMessages,
  prepareLoadedMessage,
  saveIndex,
  saveWorkspace,
} from "./state";
import { normalizeEvents } from "./stream-projection";
import { summarizeMessages } from "./summary";
import type { HistoryPage } from "./history-db";
import type { AgentEntry, Message } from "./types";
import type { Workspace } from "./workspace";

// Live Pi foreground children are process-local and never written to asyncTasks.
function activeTasks(entry: AgentEntry) {
  const { session } = entry;
  return new Set([
    ...(session.getState().asyncTasks ?? []).map((task) => task.taskId),
    ...(session.backgroundTaskList ?? []).map((task) => task.id),
  ]);
}

function activeTasksForWorkspace(ws: Workspace): Map<string, ReadonlySet<string>> {
  return new Map([...ws.agents].map(([id, entry]) => [id, activeTasks(entry)]));
}

function pinnedReplyIds(ws: Workspace): Set<string> {
  return new Set(ws.pendingTurnFailures().map((failure) => failure.replyId));
}

export interface WorkspaceLookup {
  any(id: string): Workspace | undefined;
  roots(): IterableIterator<Workspace>;
  asides(): IterableIterator<Workspace>;
  all(): Workspace[];
  allIds(): string[];
  familyIdle?(workspace: Workspace): boolean;
}

export interface HistoryPageOptions {
  before?: number | null;
  after?: number | null;
  around?: string | null;
  limit: number;
}

/** Owns the pending save and the save-before-drop boundary for resident histories. */
export class HistoryResidency {
  private readonly timers = new Map<
    string,
    { handle: ReturnType<typeof setTimeout>; retry: boolean }
  >();
  private readonly unavailableIds = new Set<string>();

  readonly searchIndex: HistoryService;

  get pendingSaveCount(): number {
    return this.timers.size;
  }

  constructor(
    private readonly baseDir: string,
    private readonly lookup: WorkspaceLookup,
    private readonly reportError: (message: string) => void,
    private readonly onLoaded?: (workspace: Workspace) => void,
  ) {
    this.searchIndex = new HistoryService(historyIndexFile(baseDir), historyFile(baseDir));
  }

  readStates() {
    return loadAll(
      this.baseDir,
      (id, error) => {
        this.preserveUnavailable(id);
        console.error(`[state] ${id}: workspace metadata unreadable`, error);
      },
      { summarize: true },
    );
  }

  settleOnRestore(settle: (workspace: Workspace) => void): void {
    for (const ws of this.lookup.all()) {
      if (ws.sealed) continue;
      if (!ws.messagesLoaded && !historyOf(this.baseDir).hasUnfinishedDispatch(ws.id)) continue;
      if (this.load(ws)) settle(ws);
      if (ws.isArchived && ws.messagesLoaded) this.evictArchive(ws);
    }
  }

  remove(id: string): void {
    this.removeState(id);
    this.saveIndex();
  }

  /** Deletes disk state without rewriting the index; callers save it once. */
  removeState(id: string): void {
    try {
      deleteWorkspaceState(this.baseDir, id);
    } catch (error) {
      this.preserveUnavailable(id);
      throw error;
    }
    this.unavailableIds.delete(id);
    this.searchIndex.changed(id);
  }

  async close(): Promise<void> {
    // Teardown events can arrive after flushAll; never write a disposed workspace.
    for (const id of this.timers.keys()) this.cancel(id);
    await this.searchIndex.close();
    closeHistory(this.baseDir);
  }

  load(ws: Workspace): boolean {
    if (ws.messagesLoaded) return true;
    try {
      const activeTasks = activeTasksForWorkspace(ws);
      const pinnedIds = pinnedReplyIds(ws);
      ws.setMessages(
        loadWorkspaceMessages(this.baseDir, ws.id, (msg) =>
          prepareLoadedMessage(msg, activeTasks, pinnedIds),
        ),
      );
    } catch (error) {
      // Leave it unloaded; saving an empty array would destroy the unreadable history.
      this.reportUnreadableHistory(ws, error);
      return false;
    }
    this.onLoaded?.(ws);
    return true;
  }

  readPage(
    ws: Workspace,
    { before, after, around, limit }: HistoryPageOptions,
  ): HistoryPage | undefined {
    try {
      const history = historyOf(this.baseDir);
      const page = around
        ? history.loadAround(ws.id, around, limit)
        : after != null
          ? history.loadAfter(ws.id, after, limit)
          : before != null
            ? history.loadBefore(ws.id, before, limit)
            : history.loadTail(ws.id, limit);
      const activeTasks = activeTasksForWorkspace(ws);
      const pinnedIds = pinnedReplyIds(ws);
      return {
        ...page,
        messages: summarizeMessages(
          page.messages.map((msg) => prepareLoadedMessage(msg, activeTasks, pinnedIds)),
          { agents: ws.agents, unreported: ws.projectLink?.unreported },
        ),
      };
    } catch (error) {
      this.reportUnreadableHistory(ws, error);
      return undefined;
    }
  }

  // The turn list consumes the full transcript but does not need it to be resident.
  readTranscript<T>(ws: Workspace, project: (messages: Iterable<Message>) => T): T | undefined {
    if (ws.messagesLoaded) return project(ws.getMessages());
    try {
      return project(historyOf(this.baseDir).readMessages(ws.id));
    } catch (error) {
      this.reportUnreadableHistory(ws, error);
      return undefined;
    }
  }

  private reportUnreadableHistory(ws: Workspace, error: unknown): void {
    console.error(`[state] ${ws.id}: history unreadable`, error);
    const reason = error instanceof Error ? error.message : String(error);
    this.reportError(`History of "${ws.name}" could not be read: ${reason}`);
  }

  // Previewing a search hit must not make the entire archive resident.
  peekMessages(ws: Workspace, messageId: string): Message[] {
    if (ws.messagesLoaded) {
      const messages = ws.getMessages();
      const index = messages.findIndex((m) => m.id === messageId);
      const message = messages[index];
      if (!message) return [];
      const prompt = message.kind === "agent" && findTurnPrompt(messages, index);
      return prompt ? [prompt, message] : [message];
    }
    const message = this.readFullMessage(ws, messageId);
    if (!message) return [];
    if (message.kind !== "agent") return [message];
    try {
      const history = historyOf(this.baseDir);
      const input = message.replyTo
        ? history.loadMessage(ws.id, message.replyTo)
        : history.loadPreviousUser(ws.id, messageId);
      if (input && findTurnPrompt([input, message], 1)) return [input, message];
    } catch (error) {
      console.error(`[state] ${ws.id}: prompt of ${messageId} unreadable`, error);
    }
    return [message];
  }

  // Point-read one authoritative full message from history.db when the resident
  // copy is a read-only summary or the workspace is an unloaded archive.
  readFullMessage(ws: Workspace, messageId: string): Message | undefined {
    if (ws.messagesLoaded) {
      const existing = ws.findMessage(messageId);
      if (!existing) return undefined;
      if (existing.detail !== "summary") return existing;
    }
    try {
      const full = loadWorkspaceMessage(this.baseDir, ws.id, messageId);
      if (!full) return undefined;
      if (full.events) {
        const entry = full.agentId ? ws.agents.get(full.agentId) : undefined;
        const active = entry ? activeTasks(entry) : undefined;
        normalizeEvents(full.events, active);
      }
      return full;
    } catch (error) {
      console.error(`[state] ${ws.id}: message ${messageId} unreadable`, error);
      const reason = error instanceof Error ? error.message : String(error);
      this.reportError(`History of "${ws.name}" could not be read: ${reason}`);
      return undefined;
    }
  }

  demoteCommitted(ws: Workspace): void {
    if (!ws.messagesLoaded || this.timers.has(ws.id) || ws.hasChanges()) return;
    const db = historyOf(this.baseDir);
    ws.demoteCommittedMessages((id) => db.hasWritten(ws.id, id));
  }

  schedule(id: string): void {
    const pending = this.timers.get(id);
    if (pending && !pending.retry) return;
    this.cancel(id);
    this.armSave(id, false);
  }

  private armSave(id: string, retry: boolean): void {
    const handle = setTimeout(
      () => {
        try {
          this.flush(id);
        } catch (error) {
          console.error(`[state] ${id}: not saved, trying again`, error);
          this.armSave(id, true);
        }
      },
      retry ? 5500 : 500,
    );
    this.timers.set(id, { handle, retry });
  }

  cancel(id: string): void {
    clearTimeout(this.timers.get(id)?.handle);
    this.timers.delete(id);
  }

  flush(id: string, all = false): void {
    this.cancel(id);
    const ws = this.lookup.any(id);
    if (!ws) return;
    const changed = ws.takeChanged();
    if (ws.messagesLoaded) {
      for (const msgId of changed) {
        if (ws.findMessage(msgId)?.detail === "summary") {
          throw new Error(`Refusing to save mutated summary message: ${msgId}`);
        }
      }
    }
    try {
      if (saveWorkspace(this.baseDir, ws.getState(), all ? "all" : changed))
        this.searchIndex.changed(id);
    } catch (error) {
      ws.touch(changed);
      throw error;
    }
    if (ws.messagesLoaded) ws.demoteCommittedMessages();
  }

  private evictArchive(ws: Workspace): void {
    // Archive metadata still needs a save if the history is already unloaded.
    this.flush(ws.id, true);
    ws.unloadMessages();
    historyOf(this.baseDir).forget(ws.id);
  }

  archive(ws: Workspace, by: "user" | "lead" = "user"): number {
    ws.abortAll(by);
    ws.settleForArchive();
    ws.archivedAt = Date.now();
    this.evictArchive(ws);
    return ws.archivedAt;
  }

  unarchive(ws: Workspace): void {
    ws.archivedAt = null;
    // Refresh activity on explicit restore so the next hourly sweep does not
    // immediately re-archive an old session before the user interacts with it.
    ws.lastActivityAt = Math.max(ws.lastActivityAt, Date.now());
    this.flush(ws.id);
  }

  sweepArchives(
    days: number,
    archive: (ws: Workspace) => void,
    canArchive?: (ws: Workspace) => boolean,
  ): void {
    if (days <= 0) return;
    const cutoff = Date.now() - days * 86400_000;
    for (const ws of this.lookup.roots()) {
      if (ws.isArchived) {
        // Browsing an archive reloads it; let that history go again when idle.
        if (ws.messagesLoaded && ws.isIdle) this.evictArchive(ws);
        continue;
      }
      if (ws.lastActivityAt > cutoff || ws.projectLink?.role === "lead") continue;
      if (ws.hasPendingDialogs) continue;
      if (canArchive && !canArchive(ws)) continue;
      if (this.lookup.familyIdle ? this.lookup.familyIdle(ws) : ws.isIdle) archive(ws);
    }
    for (const ws of this.lookup.asides()) {
      if (ws.isArchived && ws.messagesLoaded && ws.isIdle) this.evictArchive(ws);
    }
  }

  preserveUnavailable(id: string): void {
    this.unavailableIds.add(id);
  }

  saveIndex(): void {
    // Rejected workspaces have no registry entry, but their on-disk state stays recoverable.
    saveIndex(this.baseDir, [...new Set([...this.lookup.allIds(), ...this.unavailableIds])]);
  }

  flushAll(): void {
    for (const id of this.timers.keys()) this.cancel(id);
    for (const ws of this.lookup.all()) {
      if (!ws.messagesLoaded) continue;
      try {
        this.flush(ws.id, true);
      } catch (error) {
        console.error(`[state] ${ws.id}: not saved`, error);
      }
    }
    this.saveIndex();
  }
}
