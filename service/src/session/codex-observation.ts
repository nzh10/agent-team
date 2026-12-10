import { lifecycleWriter } from "./lifecycle";
import type { CodexTurn, ThreadItem, ThreadTokenUsage } from "./codex-rpc";
import type { InputTrigger, SessionConfig } from "./types";
import { isTokenCount, type UsageRecorder } from "./usage-observation";

export type UsageThreadModel = { model?: string; modelProvider?: string };

type ModelLifecycle = {
  trigger: InputTrigger | "continuation" | "subagent";
  step?: { turnId: string; id: string; itemIds: Set<string>; firstDelta: boolean };
};
type ChildLifecycle = ModelLifecycle & { turnId?: string };
type LifecycleSample = {
  lifecycle: ModelLifecycle;
  child: ChildLifecycle | undefined;
  at: number;
};

export class CodexObservation {
  private readonly lifecycle: ReturnType<typeof lifecycleWriter>;
  private inputTrigger: InputTrigger = "auto";
  private rootLifecycle: ModelLifecycle = { trigger: "auto" };
  private readonly childLifecycles = new Map<string, ChildLifecycle>();
  private readonly steerTriggers = new Map<string, InputTrigger>();
  private readonly usageThreads = new Map<string, UsageThreadModel>();
  private readonly recordedUsageIds = new Set<string>();

  constructor(
    config: SessionConfig,
    private readonly usageRecorder: UsageRecorder | undefined,
    private readonly matchesTurn: (turnId: string) => boolean,
  ) {
    this.lifecycle = lifecycleWriter(config, "codex", () => null);
  }

  openThread(
    { threadId, model, modelProvider }: UsageThreadModel & { threadId: string },
    previousThreadId: string | null,
  ): void {
    if (!this.usageRecorder && !this.lifecycle) return;
    if (previousThreadId !== threadId) {
      this.usageThreads.clear();
      this.childLifecycles.clear();
    }
    this.usageThreads.set(threadId, { model, modelProvider });
  }

  setTrigger(trigger: InputTrigger): void {
    this.inputTrigger = trigger;
    this.rootLifecycle.trigger = trigger;
  }

  resetTurnAttempt(): void {
    this.inputTrigger = "auto";
    this.rootLifecycle = { trigger: "auto" };
  }

  queueSteer(inputId: string, trigger: InputTrigger): void {
    this.steerTriggers.set(inputId, trigger);
  }

  removeSteer(inputId: string): void {
    this.steerTriggers.delete(inputId);
  }

  observeLifecycle(
    method: string,
    params: Record<string, unknown>,
    threadId: string | undefined,
    root: boolean,
    item: ThreadItem | undefined,
    awaitingPrompt: boolean,
    compacting: boolean,
  ): LifecycleSample | undefined {
    if (!this.lifecycle || !threadId) return;
    const child = root ? undefined : this.childLifecycles.get(threadId);
    const lifecycle = root ? this.rootLifecycle : child;
    const isDelta =
      method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta";
    const step = lifecycle?.step;
    if (isDelta && step && !step.firstDelta) {
      this.noteLifecycleDelta(threadId, step, params);
    }
    if (lifecycle && method === "thread/tokenUsage/updated")
      return { lifecycle, child, at: Date.now() };
    if (lifecycle && (item || method === "turn/started" || method === "turn/completed")) {
      this.noteLifecycleBoundary(
        threadId,
        lifecycle,
        method,
        params,
        item,
        child,
        awaitingPrompt,
        compacting,
      );
    }
  }

  observeUsage(
    method: string,
    params: Record<string, unknown>,
    threadId: string | undefined,
    item: ThreadItem | undefined,
    started: boolean,
    emittedAtMs: number | undefined,
    lifecycleSample: LifecycleSample | undefined,
  ): void {
    if (!threadId || !this.usageThreads.has(threadId)) return;
    if (method === "thread/settings/updated") {
      const settings = params.threadSettings as UsageThreadModel | undefined;
      if (settings) this.usageThreads.set(threadId, settings);
    } else if (method === "thread/tokenUsage/updated") {
      this.recordTokenUsage(threadId, params, emittedAtMs, lifecycleSample);
    } else if (item) {
      this.recordUsageItem(item);
    }
  }

  private noteLifecycleBoundary(
    threadId: string,
    lifecycle: ModelLifecycle,
    method: string,
    params: Record<string, unknown>,
    item: ThreadItem | undefined,
    child: ChildLifecycle | undefined,
    awaitingPrompt: boolean,
    compacting: boolean,
  ): void {
    const write = this.lifecycle!;
    if (method === "turn/started") {
      const turnId = (params.turn as CodexTurn).id;
      if (lifecycle.step?.turnId !== turnId) lifecycle.step = undefined;
      if (child && child.turnId !== turnId) {
        child.turnId = turnId;
        child.trigger = "subagent";
      }
      return;
    }
    if (method === "turn/completed") {
      const turnId = (params.turn as CodexTurn).id;
      if (lifecycle.step?.turnId === turnId) {
        write(
          { turnId, stepId: lifecycle.step.id, kind: "model", marker: "stepEnd", at: Date.now() },
          threadId,
        );
        lifecycle.step = undefined;
      }
      if (child?.turnId === turnId) child.turnId = undefined;
      return;
    }
    const turnId = params.turnId;
    if (!item || typeof turnId !== "string" || !turnId) return;
    const stepId = item.id;
    const started = method === "item/started";
    type Entry = Parameters<typeof write>[0];
    const mark = (kind: Entry["kind"], marker: Entry["marker"], extra: Partial<Entry> = {}) =>
      write({ turnId, stepId, kind, marker, at: Date.now(), ...extra }, threadId);
    switch (item.type) {
      case "userMessage":
        if (started && this.matchesLifecycleTurn(turnId, child)) {
          const trigger = child
            ? "subagent"
            : awaitingPrompt
              ? this.inputTrigger
              : (item.clientId && this.steerTriggers.get(item.clientId)) || "system";
          lifecycle.trigger = trigger;
          mark("user", "stepEnd", { trigger });
        }
        return;
      case "contextCompaction":
        if (!started)
          mark("compaction", "compaction", {
            ...(child
              ? { trigger: "subagent" }
              : compacting && this.matchesTurn(turnId)
                ? { trigger: this.inputTrigger }
                : {}),
          });
        return;
      case "commandExecution":
      case "fileChange":
      case "mcpToolCall":
      case "dynamicToolCall":
      case "webSearch":
      case "imageView":
      case "imageGeneration":
      case "sleep":
      case "collabAgentToolCall":
        // A command may complete after the next turn starts. Keep its native turn ID.
        mark("tool", started ? "toolStart" : "toolResult", { toolCallId: stepId });
        return;
      case "agentMessage":
      case "reasoning":
        if (started && this.matchesLifecycleTurn(turnId, child)) {
          if (lifecycle.step?.turnId === turnId) {
            lifecycle.step.itemIds.add(stepId);
          } else {
            lifecycle.step = { turnId, id: stepId, itemIds: new Set([stepId]), firstDelta: false };
            mark("model", "stepStart", { trigger: lifecycle.trigger });
          }
        }
        return;
    }
  }

  private matchesLifecycleTurn(turnId: string, child: ChildLifecycle | undefined): boolean {
    return child ? child.turnId === turnId : this.matchesTurn(turnId);
  }

  private noteLifecycleDelta(
    threadId: string,
    step: NonNullable<ModelLifecycle["step"]>,
    params: Record<string, unknown>,
  ): void {
    const { turnId, itemId, delta } = params;
    // A delta for an old output item cannot open a step or start its timer.
    if (
      turnId !== step.turnId ||
      typeof itemId !== "string" ||
      !step.itemIds.has(itemId) ||
      typeof delta !== "string" ||
      !delta
    )
      return;
    step.firstDelta = true;
    this.lifecycle?.(
      { turnId, stepId: step.id, kind: "model", marker: "firstDelta", at: Date.now() },
      threadId,
    );
  }

  private recordUsageItem(item: ThreadItem): void {
    if (item.type === "subAgentActivity") {
      const childId = item.agentThreadId;
      if (typeof childId === "string" && childId && !this.usageThreads.has(childId)) {
        this.usageThreads.set(childId, {});
        if (this.lifecycle) this.childLifecycles.set(childId, { trigger: "subagent" });
      }
    }
  }

  private recordTokenUsage(
    threadId: string,
    { turnId, tokenUsage }: Record<string, unknown>,
    emittedAtMs: number | undefined,
    lifecycleSample: LifecycleSample | undefined,
  ): void {
    const usage = tokenUsage as Partial<ThreadTokenUsage> | undefined;
    const last = usage?.last;
    const checkpoint = usage?.total?.totalTokens;
    if (typeof turnId !== "string" || !turnId || !last || !isTokenCount(checkpoint)) return;
    const { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens } = last;
    if (
      !isTokenCount(inputTokens) ||
      !isTokenCount(cachedInputTokens) ||
      !isTokenCount(cacheWriteInputTokens) ||
      !isTokenCount(outputTokens) ||
      cachedInputTokens + cacheWriteInputTokens > inputTokens ||
      inputTokens + outputTokens === 0 ||
      checkpoint === 0
    )
      return;

    // In the tools recording each thread's cumulative count advances by its own last
    // sample. Use that checkpoint only as identity, not as additive usage.
    const id = JSON.stringify(["codex", threadId, turnId, checkpoint]);
    if (this.recordedUsageIds.has(id)) return;
    const { model, modelProvider } = this.usageThreads.get(threadId) ?? {};
    this.usageRecorder?.recordUsage({
      id,
      source: "codex",
      sessionId: threadId,
      turnId,
      unit: "inference",
      timestamp: nativeTimestamp(emittedAtMs),
      model: typeof model === "string" ? model : null,
      ...(typeof modelProvider === "string" && modelProvider && { channel: modelProvider }),
      input: inputTokens - cachedInputTokens - cacheWriteInputTokens,
      cacheRead: cachedInputTokens,
      cacheWrite: cacheWriteInputTokens,
      output: outputTokens,
      price: { kind: "unpriced", usd: null },
    });
    this.recordedUsageIds.add(id);
    if (this.lifecycle && lifecycleSample) {
      const { lifecycle, child, at } = lifecycleSample;
      const active = this.matchesLifecycleTurn(turnId, child);
      const step = lifecycle.step?.turnId === turnId ? lifecycle.step : undefined;
      // A sample can close an inference that has no observable model output item.
      this.lifecycle(
        {
          turnId,
          stepId: step?.id ?? id,
          kind: "model",
          marker: "stepEnd",
          at,
          inferenceId: id,
          ...(!step && { trigger: active ? lifecycle.trigger : child && "subagent" }),
          promptTokens: inputTokens,
          ...(typeof model === "string" && { model }),
        },
        threadId,
      );
      if (step) lifecycle.step = undefined;
      if (active) lifecycle.trigger = "continuation";
    }
  }
}

function nativeTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
