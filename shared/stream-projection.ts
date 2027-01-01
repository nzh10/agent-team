import type { StreamEvent, SubAgentInfo } from "./stream-events";
import { isOutstandingSubagentStatus } from "./subagent-status";

export const RETRY_PROGRESS_KINDS = new Set([
  "text_delta",
  "thinking_delta",
  "thinking",
  "tool_use",
  "subagent_start",
]);

export function clearsRetry(event: StreamEvent): boolean {
  return (
    RETRY_PROGRESS_KINDS.has(event.kind) ||
    event.kind === "error" ||
    event.kind === "result" ||
    (event.kind === "retry" && !event.content)
  );
}

export const SUBAGENT_KINDS = new Set([
  "subagent_start",
  "subagent_progress",
  "subagent_done",
  "subagent_enrichment",
]);
export const isSubagentEvent = (e: StreamEvent): boolean => SUBAGENT_KINDS.has(e.kind);
export const isTerminalSubagent = (e: StreamEvent): boolean =>
  e.kind === "subagent_done" ||
  (e.subagent?.status != null && !isOutstandingSubagentStatus(e.subagent.status));

export const toolCallFor = (id: string) => (e: StreamEvent) =>
  e.kind === "tool_use" && e.toolUseId === id;
export const subagentEventFor = (kind: string, taskId: string | undefined) => (e: StreamEvent) =>
  !!taskId && e.kind === kind && e.subagent?.taskId === taskId;
export const subagentSummaryFor = (taskId: string) => (e: StreamEvent) =>
  (e.kind === "subagent_start" || e.kind === "subagent_done") && e.subagent?.taskId === taskId;

export function findSubagentEvent(
  events: readonly StreamEvent[],
  kind: "subagent_start" | "subagent_progress",
  taskId: string,
): number {
  return events.findIndex(subagentEventFor(kind, taskId));
}

function fieldsMatch<T extends object, F extends object>(base: T, fields: F): boolean {
  return Object.keys(fields).every((key) =>
    Object.is(base[key as keyof T], fields[key as keyof F]),
  );
}

function sameFields<T extends object>(a: T, b: T): boolean {
  return fieldsMatch(a, b) && fieldsMatch(b, a);
}

function withFields<T extends object, F extends Partial<T>>(base: T, fields: F): T {
  return fieldsMatch(base, fields) ? base : { ...base, ...fields };
}

export function mergeSubagentInfo(
  prev: SubAgentInfo | undefined,
  next: SubAgentInfo,
): SubAgentInfo {
  if (!prev) return next;
  // Wire lifecycle frames are sparse; zero is a valid reported count.
  return {
    ...prev,
    ...next,
    description: prev.description || next.description,
    agentType: next.agentType ?? prev.agentType,
    model: next.model ?? prev.model,
    effort: next.effort ?? prev.effort,
    taskType: next.taskType ?? prev.taskType,
    lastTool: next.lastTool ?? prev.lastTool,
    summary:
      next.summary ??
      (isOutstandingSubagentStatus(prev.status) && !isOutstandingSubagentStatus(next.status)
        ? undefined
        : prev.summary),
    eventCount: next.eventCount ?? prev.eventCount,
    transcriptRevision: next.transcriptRevision ?? prev.transcriptRevision,
  };
}

export function mergeToolResult<E extends StreamEvent>(
  call: E,
  result: Pick<StreamEvent, "content" | "isMarkdown" | "isError" | "durationMs">,
): E {
  const fields = {
    toolResult: result.content,
    ...(result.isMarkdown && { toolResultIsMarkdown: true }),
    ...(result.isError && { toolResultIsError: true }),
    ...(result.durationMs != null && { durationMs: result.durationMs }),
  };
  if (call.liveOutput === undefined && fieldsMatch(call, fields)) return call;
  const { liveOutput: _live, ...rest } = call;
  return { ...(rest as E), ...fields };
}

export function attachToolResult<E extends StreamEvent>(events: readonly E[], result: E) {
  if (result.kind !== "tool_result" || !result.toolUseId) return;
  const index = events.findIndex(toolCallFor(result.toolUseId));
  if (index >= 0) return { index, event: mergeToolResult(events[index], result) };
}

export function attachToolProgress<E extends StreamEvent>(events: readonly E[], progress: E) {
  if (progress.kind !== "tool_progress" || !progress.toolUseId) return;
  const index = events.findIndex(toolCallFor(progress.toolUseId));
  if (index < 0) return;
  const call = events[index];
  if (call.toolResult != null || call.resultLength != null) return;
  if (call.liveOutput === progress.content) return;
  return { index, event: { ...call, liveOutput: progress.content } };
}

export function executionFields(patch?: SubAgentInfo): Partial<SubAgentInfo> {
  return {
    ...(patch?.model != null && { model: patch.model }),
    ...(patch?.effort != null && { effort: patch.effort }),
    ...(patch?.lastTool != null && { lastTool: patch.lastTool }),
  };
}

export function finishSubagentInfo<S extends SubAgentInfo>(
  prev: S,
  patch: SubAgentInfo | undefined,
  fields: Partial<S>,
): S {
  const subagent = { ...prev, ...fields };
  const status =
    patch?.status ?? (isOutstandingSubagentStatus(prev.status) ? undefined : prev.status);
  if (status == null) {
    delete subagent.status;
  } else {
    subagent.status = status;
  }
  const usage = patch?.usage ?? prev.usage;
  if (usage == null) {
    delete subagent.usage;
  } else {
    subagent.usage = usage;
  }
  delete subagent.liveText;
  return subagent;
}

interface StreamFields<E> {
  content: string;
  events?: E[];
  context?: StreamEvent["context"];
}

type SubagentFields<E extends StreamEvent> = Partial<NonNullable<E["subagent"]>>;

/** One identified message or trace. Clone its event array only at the first write. */
export class StreamProjection<E extends StreamEvent> {
  private draft?: E[];
  private content: string;
  private context: StreamEvent["context"];
  private noRetry = false;

  constructor(
    private readonly initial: Omit<StreamFields<E>, "events"> & { events?: readonly E[] },
  ) {
    this.content = initial.content;
    this.context = initial.context;
  }

  get events(): readonly E[] {
    return this.draft ?? this.initial.events ?? [];
  }

  changes(): Partial<StreamFields<E>> | undefined {
    const contentChanged = this.content !== this.initial.content;
    const contextChanged = this.context !== this.initial.context;
    const base = this.initial.events;
    const eventsChanged =
      this.draft &&
      (this.draft.length !== (base?.length ?? 0) || this.draft.some((e, i) => e !== base?.[i]));
    if (!eventsChanged && !contentChanged && !contextChanged) return;
    return {
      ...(eventsChanged && { events: this.draft }),
      ...(contentChanged && { content: this.content }),
      ...(contextChanged && { context: this.context }),
    };
  }

  private edit(): E[] {
    return (this.draft ??= [...this.events]);
  }

  append(event: E): void {
    if (event.kind === "retry") this.noRetry = false;
    this.edit().push(event);
  }

  replace(index: number, event: E): void {
    const orig = this.initial.events?.[index];
    const next = orig && sameFields(orig, event) ? orig : event;
    if (next.kind === "retry") this.noRetry = false;
    if (this.events[index] !== next) this.edit()[index] = next;
  }

  clearRetry(): boolean {
    if (this.noRetry) return false;
    let i = this.events.findIndex((e) => e.kind === "retry");
    this.noRetry = true;
    if (i < 0) return false;
    const draft = this.edit();
    while (i < draft.length) {
      if (draft[i].kind === "retry") {
        draft.splice(i, 1);
      } else {
        i++;
      }
    }
    return true;
  }

  attachToolResult(result: E): boolean {
    const attached = attachToolResult(this.events, result);
    if (!attached) return false;
    this.replace(attached.index, attached.event);
    return true;
  }

  attachToolProgress(progress: E): boolean {
    const attached = attachToolProgress(this.events, progress);
    if (!attached) return false;
    this.replace(attached.index, attached.event);
    return true;
  }

  updateSubagent(index: number, subagent: NonNullable<E["subagent"]>): void {
    const row = this.events[index];
    const prev = row.subagent;
    if (
      !prev ||
      !sameFields(prev, subagent) ||
      Object.hasOwn(prev, "status") !== Object.hasOwn(subagent, "status")
    ) {
      this.replace(index, { ...row, subagent });
    }
  }

  storeSubagentProgress(event: E): void {
    const index = this.events.findIndex(
      subagentEventFor("subagent_progress", event.subagent?.taskId),
    );
    if (index < 0) {
      this.append(event);
    } else {
      this.replace(index, event);
    }
  }

  appendSubagentDone(event: E): void {
    const index = this.events.findIndex(
      subagentEventFor("subagent_progress", event.subagent?.taskId),
    );
    if (index >= 0) this.edit().splice(index, 1);
    this.append(event);
  }

  private foldSubagentProgress(event: E, patch: SubAgentInfo): void {
    const index = findSubagentEvent(this.events, "subagent_start", patch.taskId);
    const start = this.events[index];
    if (start?.subagent && !isTerminalSubagent(start)) {
      this.updateSubagent(index, mergeSubagentInfo(start.subagent, patch));
    }
    this.upsertSubagentProgress(
      event,
      findSubagentEvent(this.events, "subagent_progress", patch.taskId),
    );
  }

  private foldSubagentDone(event: E, patch: SubAgentInfo): void {
    const index = findSubagentEvent(this.events, "subagent_start", patch.taskId);
    const prev = this.events[index]?.subagent;
    const progress = findSubagentEvent(this.events, "subagent_progress", patch.taskId);
    const fallback = this.events[progress]?.subagent;
    if (prev) {
      const fields = mergeSubagentInfo(mergeSubagentInfo(fallback, prev), patch);
      this.updateSubagent(
        index,
        finishSubagentInfo(prev, patch, {
          ...fields,
          description: prev.description || fallback?.description || patch.description,
        }),
      );
    } else if (fallback) {
      event = { ...event, subagent: mergeSubagentInfo(fallback, patch) };
    }
    this.appendSubagentDone(event);
  }

  upsertSubagentProgress(event: E, index: number): void {
    if (index < 0) {
      this.append(event);
      return;
    }
    const prev = this.events[index];
    const merged = mergeSubagentInfo(prev.subagent, event.subagent!);
    const subagent = prev.subagent && fieldsMatch(prev.subagent, merged) ? prev.subagent : merged;
    const update = { ...event, subagent };
    if (!sameFields(prev, update)) this.replace(index, update);
  }

  enrichSubagent(patch: SubAgentInfo, traceFields?: (event: E) => SubagentFields<E>): void {
    const matches = subagentSummaryFor(patch.taskId);
    const revision = patch.transcriptRevision;
    for (let i = 0; i < this.events.length; i++) {
      const e = this.events[i];
      if (!matches(e)) continue;
      const prev = e.subagent!;
      if (revision != null && revision <= (prev.transcriptRevision ?? 0)) continue;
      const subagent = withFields(prev, {
        ...executionFields(patch),
        ...(revision != null && { transcriptRevision: revision }),
        ...(patch.description && { description: patch.description }),
        ...(patch.agentType != null && { agentType: patch.agentType }),
        ...(patch.cancellable != null && { cancellable: patch.cancellable }),
        ...(patch.usage != null && { usage: patch.usage }),
        ...(patch.durationMs != null && { durationMs: patch.durationMs }),
        ...(patch.summary != null && { summary: patch.summary }),
        ...(patch.eventCount != null && { eventCount: patch.eventCount }),
        ...traceFields?.(e),
      });
      if (subagent !== prev) this.replace(i, { ...e, subagent });
    }
  }

  fold(event: E): E {
    if (clearsRetry(event)) this.clearRetry();
    switch (event.kind) {
      case "text_delta":
        if (event.content) this.content = (this.content || "") + event.content;
        return event;
      case "thinking_delta":
        return event;
      case "thinking_tokens": {
        let i = this.events.length - 1;
        while (i >= 0 && this.events[i].kind !== "thinking") i--;
        if (i >= 0 && this.events[i].tokens == null && event.tokens != null) {
          this.replace(i, { ...this.events[i], tokens: event.tokens });
        }
        return event;
      }
      case "tool_result":
        if (this.attachToolResult(event)) return event;
        break;
      case "tool_progress":
        this.attachToolProgress(event);
        return event;
      case "retry": {
        if (!event.content) return event;
        if (this.noRetry) break;
        const i = this.events.findIndex((e) => e.kind === "retry");
        if (i < 0) break;
        const prev = this.events[i];
        const update = { ...event, contentOffset: prev.contentOffset };
        if (!sameFields(prev, update)) this.replace(i, update);
        return update;
      }
      case "subagent_progress":
        if (!event.subagent?.taskId) break;
        this.foldSubagentProgress(event, event.subagent);
        return event;
      case "subagent_done":
        if (!event.subagent?.taskId) break;
        this.foldSubagentDone(event, event.subagent);
        return event;
      case "subagent_enrichment":
        if (event.subagent) this.enrichSubagent(event.subagent);
        return event;
      case "compact":
        if (event.context !== undefined) this.context = event.context;
        break;
    }
    this.append(event);
    return event;
  }
}

export function upsertSubagentProgress(
  events: readonly StreamEvent[],
  progress: StreamEvent,
  taskId: string,
): StreamEvent[] {
  const projection = new StreamProjection({ content: "", events });
  projection.upsertSubagentProgress(
    progress,
    findSubagentEvent(events, "subagent_progress", taskId),
  );
  return projection.changes()?.events ?? [...events];
}
