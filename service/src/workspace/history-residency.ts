import { HistoryService } from "./history-service";
import {
  closeHistory,
  deleteWorkspaceState,
  historyFile,
  historyIndexFile,
  historyOf,
  loadAll,
  loadWorkspaceMessages,
  saveIndex,
  saveWorkspace,
} from "./state";
import type { Workspace } from "./workspace";

export interface WorkspaceLookup {
  any(id: string): Workspace | undefined;
  roots(): IterableIterator<Workspace>;
  asides(): IterableIterator<Workspace>;
  all(): Workspace[];
  allIds(): string[];
  familyIdle?(workspace: Workspace): boolean;
}

/** Owns the pending save and the save-before-drop boundary for resident histories. */
export class HistoryResidency {
  private readonly timers = new Map<
    string,
    { handle: ReturnType<typeof setTimeout>; retry: boolean }
  >();
  private readonly unavailableIds = new Set<string>();

  readonly searchIndex: HistoryService;

  constructor(
    private readonly baseDir: string,
    private readonly lookup: WorkspaceLookup,
    private readonly reportError: (message: string) => void,
  ) {
    this.searchIndex = new HistoryService(historyIndexFile(baseDir), historyFile(baseDir));
  }

  readStates() {
    return loadAll(this.baseDir);
  }

  settleOnRestore(settle: (workspace: Workspace) => void): void {
    for (const ws of this.lookup.all()) {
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
    this.unavailableIds.delete(id);
    deleteWorkspaceState(this.baseDir, id);
    this.searchIndex.changed(id);
  }

  async close(): Promise<void> {
    await this.searchIndex.close();
    closeHistory(this.baseDir);
  }

  load(ws: Workspace): boolean {
    if (ws.messagesLoaded) return true;
    try {
      ws.setMessages(loadWorkspaceMessages(this.baseDir, ws.id));
      return true;
    } catch (error) {
      // Leave it unloaded; saving an empty array would destroy the unreadable history.
      console.error(`[state] ${ws.id}: history unreadable`, error);
      const reason = error instanceof Error ? error.message : String(error);
      this.reportError(`History of "${ws.name}" could not be read: ${reason}`);
      return false;
    }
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
    try {
      if (saveWorkspace(this.baseDir, ws.getState(), all ? "all" : changed))
        this.searchIndex.changed(id);
    } catch (error) {
      ws.touch(changed);
      throw error;
    }
  }

  private evictArchive(ws: Workspace): void {
    // Archive metadata still needs a save if the history is already unloaded.
    this.flush(ws.id, true);
    ws.unloadMessages();
  }

  archive(ws: Workspace): number {
    ws.abortAll();
    ws.settleForArchive();
    ws.archivedAt = Date.now();
    this.evictArchive(ws);
    return ws.archivedAt;
  }

  unarchive(ws: Workspace): void {
    ws.archivedAt = null;
    this.flush(ws.id);
  }

  sweepArchives(days: number, archive: (ws: Workspace) => void): void {
    if (!days) return;
    const cutoff = Date.now() - days * 86400_000;
    for (const ws of this.lookup.roots()) {
      if (ws.isArchived) {
        // Browsing an archive reloads it; let that history go again when idle.
        if (ws.messagesLoaded && ws.isIdle) this.evictArchive(ws);
        continue;
      }
      if (ws.lastActivityAt > cutoff || ws.projectLink?.role === "lead") continue;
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
