import type { Workspace, WorkspaceRateLimit } from "../workspace/workspace";

export interface RateLimitRetryDeps {
  workspace: (id: string) => Workspace | undefined;
  loadWorkspace: (w: Workspace) => boolean;
  schedulePersist: (wsId: string) => void;
  takeStartSlot: (earliest?: number) => number;
  onWorkerIdle: (w: Workspace) => void;
}

// Rate-limit recovery policy:
// Keep the original envelope only for an unanswered prompt. After progress,
// a queued input takes over; otherwise retryLast sends one continuation.
// Agents limited in the same window share its reset: their retries take
// start slots like any start. The pause is saved with the agent, so a
// restart schedules the retry again.
export class RateLimitRetryScheduler {
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: RateLimitRetryDeps) {}

  get pendingCount(): number {
    return this.retryTimers.size;
  }

  close(): void {
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
  }

  scheduleRetry(wsId: string, agentId: string, delay: number): void {
    const key = `${wsId}:${agentId}`;
    clearTimeout(this.retryTimers.get(key));
    this.retryTimers.set(
      key,
      setTimeout(
        () => {
          this.retryTimers.delete(key);
          const w = this.deps.workspace(wsId);
          if (!w || !w.isRetryPending(agentId) || w.isArchived) return;
          const remaining = (w.retryDeadline(agentId) ?? 0) - Date.now();
          if (remaining > 0) {
            this.scheduleRetry(wsId, agentId, remaining);
            return;
          }
          // A turn whose output could not be saved does not run; try later.
          if (!this.deps.loadWorkspace(w)) {
            this.scheduleRetry(wsId, agentId, 60_000);
            return;
          }
          if (!w.retryLast(agentId)) w.dequeueNext(agentId);
          this.deps.schedulePersist(wsId);
          this.deps.onWorkerIdle(w);
        },
        Math.min(this.deps.takeStartSlot(Math.max(delay, 1000)), 2_147_483_647),
      ),
    );
  }

  handleRateLimit(wsId: string, agentId: string, info: WorkspaceRateLimit): void {
    const ws = this.deps.workspace(wsId);
    const entry = ws?.agents.get(agentId);
    if (!ws || !entry) return;
    const agentName = entry.info.name;

    const now = Date.now();
    const gemini = info.geminiRetry;
    if (gemini !== undefined) {
      const scheduled = ws.scheduleRateLimitPause(agentId, gemini.at, now, gemini.model);
      if (!scheduled) return;
      ws.postSystemMessage(
        gemini.at > now
          ? `⏳ **${agentName}** is waiting for Gemini quota until ${new Date(gemini.at).toLocaleTimeString()}.`
          : `↻ **${agentName}** is switching Gemini quota pools.`,
      );
      this.deps.schedulePersist(wsId);
      // Workspace's terminal dispatch boundary runs an immediate failover;
      // only a future reset needs a start-slot timer.
      if (gemini.at > now) this.scheduleRetry(wsId, agentId, gemini.at - now);
      return;
    }
    const reset = info.resetsAt ? info.resetsAt * 1000 + 60_000 : 0;
    const strictReset = (info.resetsAt ?? 0) * 1000;
    if (info.turnFinal && (!Number.isFinite(strictReset) || strictReset <= now)) return;
    // Preserve the existing native Codex backoff when its reset is stale or absent.
    const retryAt = reset > now ? reset : now + 31 * 60_000;
    const cap = info.rateLimitType === "seven_day" ? 8 * 86400_000 : 6 * 3600_000;
    const delay = info.turnFinal
      ? strictReset - now
      : Math.min(Math.max(retryAt - now, 60_000), cap);
    const scheduled = ws.scheduleRateLimitPause(agentId, now + delay, now);
    if (!scheduled) return;
    const at = new Date(now + delay).toLocaleTimeString();
    const limit =
      info.rateLimitType === "seven_day"
        ? "weekly"
        : info.rateLimitType === "five_hour"
          ? "5-hour"
          : "usage";
    ws.postSystemMessage(
      scheduled.hasEnvelope
        ? `⏳ **${agentName}** hit the ${limit} limit — auto-retrying at ${at}.`
        : `⏳ **${agentName}** hit the ${limit} limit — it will be told to carry on at ${at}.`,
    );
    this.deps.schedulePersist(wsId);
    this.scheduleRetry(wsId, agentId, delay);
  }

  cancelRetry(wsId: string, agentId: string): void {
    const key = `${wsId}:${agentId}`;
    clearTimeout(this.retryTimers.get(key));
    this.retryTimers.delete(key);
  }

  cancelWorkspace(workspace: Workspace): void {
    for (const agentId of workspace.agents.keys()) this.cancelRetry(workspace.id, agentId);
  }
}
