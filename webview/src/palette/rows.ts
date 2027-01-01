import type { AgentInfo, SearchHit, Workspace } from "../domain/client";
import type { BoardTarget } from "../project/board";
import type { PaletteAction } from "./actions";

export type Row = { group: string; key: string; score?: number } & (
  | { session: Workspace }
  | { scope: string; name: string; root?: string | null }
  | { fromAuthor: string; authorAgent?: AgentInfo; subtitle?: string }
  | { hit: SearchHit }
  | { action: PaletteAction }
  | { target: BoardTarget; text: string; projectId: string; projectName: string }
  | { agent: AgentInfo }
  | { loadMore: true }
);

// Compare on the local scorer's scale (1000 exact title, 900 prefix,
// 800 substring). Keep exact IDs and commands first. Stable ties retain
// history relevance and the switcher's existing tie breakers.
export function rankAll(rows: Row[], activeProjectId: string | undefined, now: number) {
  const boost = (id?: string) => (id && id === activeProjectId ? 40 : 0);
  const recent = (timestamp: number) => 30 * Math.max(0, 1 - (now - timestamp) / (30 * 86400000));
  function score(row: Row) {
    const local = row.score ?? 0;
    if ("action" in row) return local + 100;
    if ("target" in row) return local > 1000 ? local : Math.min(local, 800) + boost(row.projectId);
    if ("session" in row)
      return (
        local +
        boost(row.session.projectLink?.projectId) +
        recent(row.session.lastMessageAt ?? row.session.createdAt)
      );
    if ("hit" in row) {
      const h = row.hit;
      const tier = h.tier ?? 0;
      const base =
        !h.kind || h.kind === "said" || h.kind === "aside"
          ? 850 - tier * 100
          : h.kind === "note" || h.kind === "memory"
            ? 710
            : 350;
      return base + boost(h.projectId) + recent(h.timestamp);
    }
    return local;
  }
  rows.sort((a, b) => score(b) - score(a));
}
