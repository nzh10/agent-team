import type { DatabaseSync } from "node:sqlite";
import type {
  MemoryTraceTurn,
  MemoryRetrievalSettings,
  RetrievalViewName,
  MemoryFeedbackKind,
} from "../../../shared/memory";
export interface VectorCorpus {
  dimensions: number;
  ids: string[];
  /** Contiguous Float32Array of length ids.length * dimensions (L2-normalized). */
  vectors: Float32Array;
  indexById: Map<string, number>;
}

export function installObservations(db: DatabaseSync) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS memory_recall_log(
   trace_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
   workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, project_id TEXT,
   epoch TEXT, message_id TEXT, reply_id TEXT,
   policy TEXT NOT NULL, model TEXT, geometry TEXT NOT NULL, candidates TEXT NOT NULL,
   receipts TEXT, metrics TEXT
 );
 CREATE INDEX IF NOT EXISTS recall_input ON memory_recall_log(workspace_id,agent_id,message_id);
 CREATE TABLE IF NOT EXISTS memory_feedback_events(
   id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL,
   workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, project_id TEXT,
   trace_id TEXT, message_id TEXT, reply_id TEXT, feedback_message_id TEXT,
   card_id TEXT, version INTEGER, kind TEXT, source TEXT NOT NULL,
   confidence REAL NOT NULL, signal TEXT, layer TEXT
 );
 CREATE INDEX IF NOT EXISTS feedback_input ON memory_feedback_events(workspace_id,agent_id,coalesce(feedback_message_id,message_id));
 CREATE TABLE IF NOT EXISTS memory_confirmations(
   card_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE, version INTEGER NOT NULL,
   workspace_id TEXT NOT NULL, project_id TEXT, message_id TEXT NOT NULL, created_at INTEGER NOT NULL,
   PRIMARY KEY(card_id,version,workspace_id)
 );`);
}

type ViewScores = Partial<
  Record<RetrievalViewName, { vec: number | null; fts: number; base: number; threshold: number }>
>;

export class RecallEvidence {
  model: string | null = null;
  readonly geometry: Record<string, unknown> = {};
  readonly scores = new Map<string, ViewScores>();
  readonly exclusions = new Map<string, string>();
  private mean?: Float64Array;
  private slab?: VectorCorpus;

  view(name: RetrievalViewName, slab: VectorCorpus | null, query: Float32Array | null) {
    if (!slab || !query) {
      this.geometry[name] = null;
      return;
    }
    if (!this.mean) {
      this.slab = slab;
      this.mean = new Float64Array(slab.dimensions);
      for (let i = 0; i < slab.vectors.length; i++)
        this.mean[i % slab.dimensions] += slab.vectors[i];
      let norm = 0;
      for (let i = 0; i < this.mean.length; i++) {
        this.mean[i] /= slab.ids.length;
        norm += this.mean[i] ** 2;
      }
      this.geometry.mu_norm_sq = norm;
      this.geometry.count = slab.ids.length;
    }
    const [q_dot_mu, q_centered_norm] = this.stats(query, 0);
    this.geometry[name] = { q_dot_mu, q_centered_norm };
  }
  private stats(v: Float32Array, offset: number) {
    const mean = this.mean!;
    let dot = 0,
      squared = 0;
    for (let i = 0; i < mean.length; i++) {
      const x = v[offset + i];
      dot += x * mean[i];
      squared += (x - mean[i]) ** 2;
    }
    return [dot, Math.sqrt(squared)];
  }
  score(
    view: RetrievalViewName,
    id: string,
    vec: number | null,
    fts: number,
    base: number,
    threshold: number,
  ) {
    const scores = this.scores.get(id) ?? {};
    scores[view] = { vec, fts, base, threshold };
    this.scores.set(id, scores);
  }
  candidates(db: DatabaseSync, turn: MemoryTraceTurn, policy: MemoryRetrievalSettings) {
    const describe = (cardId: string, version: number, action: string, reason: string) => {
      // A revocation names a previous revision. Never pair it with a
      // current embedding under a recycled ID.
      if (action === "revoked") return { cardId, version, action, reason };
      const index = this.slab?.indexById.get(cardId);
      const cardStats =
        index === undefined
          ? undefined
          : this.stats(this.slab!.vectors, index * this.slab!.dimensions);
      const views = this.scores.get(cardId);
      if (views)
        for (const name of ["last_user_turn", "recent_3_turns"] as const) {
          if (name in this.geometry && !views[name])
            views[name] = { vec: null, fts: 0, base: 0, threshold: policy.minScoreFts };
        }
      return {
        cardId,
        version,
        action,
        reason,
        views,
        c_dot_mu: cardStats?.[0],
        c_centered_norm: cardStats?.[1],
      };
    };
    const rows = turn.entries
      .filter((row) => row.action !== "skipped")
      .map(({ cardId, version, action, reason }) => describe(cardId, version, action, reason));
    const seen = new Set(rows.map((row) => row.cardId));
    for (const row of turn.entries) {
      if (row.action === "skipped" && !this.scores.has(row.cardId) && !seen.has(row.cardId))
        rows.push(describe(row.cardId, row.version, row.action, row.reason));
    }
    const near = [];
    for (const [id, scores] of this.scores) {
      if (seen.has(id)) continue;
      const views = Object.values(scores);
      const reason =
        this.exclusions.get(id) ??
        (views.every((v) => v.base < v.threshold) ? "threshold" : "shortlist");
      near.push({ id, reason, score: Math.max(...views.map((v) => v.base)) });
    }
    const version = db.prepare("SELECT version FROM memories WHERE id=?");
    for (const { id, reason } of near
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, 12)) {
      const row = version.get(id);
      if (row) rows.push(describe(id, Number(row.version), "skipped", reason));
    }
    return rows;
  }
}

export interface Feedback {
  workspaceId: string;
  agentId: string;
  projectId?: string | null;
  traceId?: string | null;
  messageId?: string | null;
  replyId?: string | null;
  feedbackMessageId?: string;
  cardId?: string;
  version?: number;
  kind?: MemoryFeedbackKind;
  source: "explicit" | "extract";
  confidence: number;
  signal?: string;
  layer?: "capture" | "recall" | "delivery" | "execution";
}

export class MemoryObservations {
  constructor(private readonly db: DatabaseSync) {}
  // Diagnostics must never turn accepted provider input into a failed send.
  private observe(write: () => void) {
    try {
      write();
    } catch {
      console.warn("[memory] Could not persist recall observation");
    }
  }
  decision(
    turn: MemoryTraceTurn,
    evidence: RecallEvidence,
    policy: MemoryRetrievalSettings,
    availableTokens: number,
    workspaceId: string,
    agentId: string,
    projectId?: string,
    epoch?: string,
    messageId?: string,
  ) {
    this.observe(() => {
      this.db
        .prepare(
          `INSERT INTO memory_recall_log(trace_id,created_at,workspace_id,agent_id,project_id,epoch,message_id,policy,model,geometry,candidates) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          turn.id,
          turn.createdAt,
          workspaceId,
          agentId,
          projectId ?? null,
          epoch ?? null,
          messageId ?? null,
          JSON.stringify({
            ...policy,
            availableTokens,
            stateful: !!turn.stateful,
            fallback: turn.vectorFallback,
            vectorMs: turn.vectorMs,
          }),
          evidence.model,
          JSON.stringify(evidence.geometry),
          JSON.stringify(evidence.candidates(this.db, turn, policy)),
        );
      this.db.exec(
        "DELETE FROM memory_recall_log WHERE rowid <= (SELECT max(rowid) FROM memory_recall_log)-10000",
      );
    });
  }
  receipt(
    turn: MemoryTraceTurn,
    epoch: string | undefined,
    ledger: readonly [string, { version: number }][],
    injected: boolean,
    digests: WeakMap<MemoryTraceTurn["entries"][number], string>,
  ) {
    this.observe(() => {
      const entries = turn.entries
        .filter((item) => item.action !== "skipped")
        .map((item) => ({
          cardId: item.cardId,
          version: item.version,
          action: item.action,
          digest: digests.get(item),
        }));
      const changed = new Set(entries.map((item) => item.cardId));
      const carried = ledger
        .filter(([id]) => !changed.has(id))
        .map(([cardId, { version }]) => ({ cardId, version, action: "carried" }));
      this.db
        .prepare("UPDATE memory_recall_log SET epoch=?, receipts=? WHERE trace_id=?")
        .run(
          epoch ?? null,
          JSON.stringify({ injected, entries: [...entries, ...carried] }),
          turn.id,
        );
      this.metrics(turn);
    });
  }
  metrics(turn: MemoryTraceTurn) {
    this.observe(() =>
      this.db.prepare("UPDATE memory_recall_log SET metrics=? WHERE trace_id=?").run(
        JSON.stringify({
          input: turn.input,
          cacheRead: turn.cacheRead,
          stablePrefixBytes: turn.stablePrefixBytes,
        }),
        turn.id,
      ),
    );
  }
  attach(traceId: string, replyId: string) {
    this.observe(() =>
      this.db
        .prepare("UPDATE memory_recall_log SET reply_id=? WHERE trace_id=?")
        .run(replyId, traceId),
    );
  }
  negativeInputs(workspace: string, agent: string, ids: string[]) {
    if (!ids.length) return new Set<string>();
    return new Set(
      this.db
        .prepare(
          `SELECT coalesce(feedback_message_id,message_id) AS input FROM memory_feedback_events
      WHERE workspace_id=? AND agent_id=? AND coalesce(feedback_message_id,message_id) IN (SELECT value FROM json_each(?))
      AND kind IS NOT 'helpful'`,
        )
        .all(workspace, agent, JSON.stringify(ids))
        .map((row) => String(row.input)),
    );
  }
  feedback(f: Feedback) {
    this.db
      .prepare(
        `INSERT INTO memory_feedback_events(created_at,workspace_id,agent_id,project_id,trace_id,message_id,reply_id,feedback_message_id,card_id,version,kind,source,confidence,signal,layer) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        Date.now(),
        f.workspaceId,
        f.agentId,
        f.projectId ?? null,
        f.traceId ?? null,
        f.messageId ?? null,
        f.replyId ?? null,
        f.feedbackMessageId ?? null,
        f.cardId ?? null,
        f.version ?? null,
        f.kind ?? null,
        f.source,
        f.confidence,
        f.signal ?? null,
        f.layer ?? null,
      );
  }
}
