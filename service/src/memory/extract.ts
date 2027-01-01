import { attributeFeedback } from "./feedback";
import type { UserSubmission } from "../workspace/types";
import {
  bindMemoryCandidate,
  resolveMemoryCandidate,
  type MemoryCandidateSearch,
} from "./candidate-resolution";
import {
  cleanMemoryText,
  explicitMemoryAddition,
  extractMemoryOperations,
  type MemoryEvidence,
  type FeedbackSignal,
  type MemoryExtractionTarget,
} from "./extraction-evidence";
import { MemoryDraftError, type MemoryUsageSink } from "./provider";
import type { MemoryStore } from "./store";

export class MemoryExtractor {
  lastError: string | null = null;
  lastErrorAt: number | null = null;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly destinations = new WeakMap<UserSubmission, MemoryExtractionTarget>();
  private readonly abort = new AbortController();

  constructor(
    private readonly store: MemoryStore,
    private readonly changed: () => void,
    private readonly target: () => MemoryExtractionTarget,
    private readonly search?: MemoryCandidateSearch,
    private readonly usageSink?: MemoryUsageSink,
  ) {}

  // Preserve delivery order per session even when model calls take different
  // amounts of time. Dispatch and receipts never await inference or storage.
  capture = (source: UserSubmission, prior: readonly UserSubmission[] = []): void => {
    const signal = this.abort.signal;
    if (signal.aborted) return;
    const id = source.workspaceId;
    const text = source.text.trim();
    const eligible = text.length <= 8000 && cleanMemoryText(text);
    const explicit = eligible ? explicitMemoryAddition(text) : null;
    let target: MemoryExtractionTarget | undefined;
    if (eligible) {
      try {
        target = this.target();
      } catch {
        if (!explicit) {
          this.failed("Could not read extraction settings.");
          return;
        }
      }
    }
    // The delivered ring is ephemeral. Read earlier prose only if it was
    // eligible for this same destination when it was delivered, never on a
    // later opt-in or destination/credentials change.
    const evidence: MemoryEvidence[] = [];
    if (target?.mode === "openai-compatible") {
      for (const entry of prior.slice(-3)) {
        const previous = this.destinations.get(entry);
        if (
          previous?.baseUrl === target.baseUrl &&
          previous?.model === target.model &&
          previous?.apiKey === target.apiKey &&
          entry.workspaceId === id &&
          entry.projectId === source.projectId &&
          entry.messageId !== source.messageId
        ) {
          evidence.push(this.evidence(entry));
        }
      }
      this.destinations.set(source, target);
    }
    evidence.push(this.evidence(source));
    const work = (this.pending.get(id) ?? Promise.resolve())
      .then(async () => {
        if (signal.aborted || this.store.getWatermark(`extract:${id}`) === source.messageId) return;
        const remote = eligible && target?.mode === "openai-compatible" && !explicit;
        let feedback: FeedbackSignal | undefined;
        const operations = explicit
          ? [explicit]
          : remote
            ? await extractMemoryOperations(evidence, target!, signal, {
                onFeedback: (value) => {
                  feedback = value;
                },
                usage: this.usageSink && {
                  sink: this.usageSink,
                  context: {
                    role: "extract",
                    scope: source.workspaceId,
                    workspaceId: source.workspaceId,
                    turnId: source.messageId,
                  },
                },
              })
            : [];
        const resolved = [];
        for (const op of operations) {
          resolved.push(
            await resolveMemoryCandidate(this.store, bindMemoryCandidate(op, source), {
              projectId: source.projectId,
              search: this.search,
              target,
              signal,
              explicitSave: !!explicit,
              usage: this.usageSink && {
                sink: this.usageSink,
                context: {
                  role: "resolution",
                  scope: source.workspaceId,
                  workspaceId: source.workspaceId,
                  turnId: source.messageId,
                },
              },
            }),
          );
        }
        if (signal.aborted) return;
        const recovered = remote && this.lastError !== null;
        if (remote) this.lastError = this.lastErrorAt = null;
        const event = feedback && attributeFeedback(this.store, source, prior.at(-1), feedback);
        if (this.store.commitExtraction(source, resolved, event) || recovered) this.changed();
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof MemoryDraftError) this.failed(error.message);
        else console.warn("[memory] Could not store extraction decision");
      })
      .finally(() => {
        if (this.pending.get(id) === work) this.pending.delete(id);
      });
    this.pending.set(id, work);
  };

  private evidence({ text, timestamp, timeZone, projectId }: UserSubmission): MemoryEvidence {
    return { role: "user", text, timestamp, timeZone, projectId };
  }

  private failed(error: string): void {
    this.lastError = error;
    this.lastErrorAt = Date.now();
    this.changed();
  }

  async close(): Promise<void> {
    this.abort.abort();
    await Promise.all(this.pending.values());
  }
}
