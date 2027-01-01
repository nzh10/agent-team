import { capMessageMemoryEntries, type MessageMemorySummary } from "../../../shared/memory";

// The opening transfers its summary to the reply. A retry can reuse the input
// but starts with no summary, so its carried set must start fresh too.
export class MemoryReplies {
  private readonly touched = new WeakMap<MessageMemorySummary, Set<string>>();

  settle(plan: MessageMemorySummary, activeIds: ReadonlySet<string>) {
    return (previous?: MessageMemorySummary): MessageMemorySummary => {
      const entries = new Map(previous?.entries.map((item) => [item.cardId, item]));
      const touched = new Set(previous && this.touched.get(previous));
      // Apply the entire plan before the single display cap. A truncated
      // update or revocation must still retire its previous row.
      for (const item of plan.entries) {
        entries.delete(item.cardId);
        entries.set(item.cardId, item);
        if (item.action === "revoked") touched.delete(item.cardId);
        else touched.add(item.cardId);
      }
      let carried = 0;
      for (const id of activeIds) if (!touched.has(id)) carried++;
      const summary = { ...plan, carried, entries: capMessageMemoryEntries(entries.values()) };
      this.touched.set(summary, touched);
      return summary;
    };
  }
}
