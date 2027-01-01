import type { RecallEvidence } from "./observations";
import { once } from "node:events";
import type {
  MemoryCard,
  MemoryRetrievalSettings,
  RetrievalHit,
  RetrievalMode,
  RetrievalSandboxRequest,
  RetrievalSandboxResponse,
  RetrievalViewName,
} from "../../../shared/memory";
import type { MemoryUsageContext } from "./provider";
import { cardIndexText, renderCardForPrompt } from "./render";
import type { MemoryStore, VectorSlab } from "./store";

export interface QueryEmbedder {
  embedQuery(
    text: string,
    signal?: AbortSignal,
  ): Promise<{ modelId: string; vector: Float32Array } | null>;
  embedTexts?(
    texts: readonly string[],
    options?: {
      isQuery?: boolean;
      signal?: AbortSignal;
      usageContext?: Partial<MemoryUsageContext>;
    },
  ): Promise<{ modelId: string; vectors: Float32Array[] } | { error: string } | null>;
  getActiveModelId(): string | null;
}

const CJK_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u;

const SHORT_FILLER_QUERIES = new Set([
  "ok",
  "okay",
  "yes",
  "no",
  "yep",
  "nope",
  "sure",
  "thanks",
  "thx",
  "ty",
  "done",
  "continue",
  "go",
  "good",
  "great",
  "nice",
  "hi",
  "hello",
  "好的",
  "好",
  "行",
  "嗯",
  "嗯嗯",
  "收到",
  "继续",
  "谢谢",
  "可以",
  "没问题",
  "明白",
  "了解",
  "知道了",
  "开始吧",
  "继续吧",
  "辛苦了",
]);

const STOP_TERMS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "have",
  "will",
  "your",
  "about",
  "what",
  "when",
  "where",
  "which",
  "they",
  "them",
  "then",
  "than",
  "into",
  "just",
  "like",
  "make",
  "more",
  "some",
  "very",
  "also",
  "only",
  "been",
  "were",
  "are",
  "was",
  "can",
  "you",
  "not",
  "but",
  "all",
  "any",
  "how",
  "一个",
  "这个",
  "那个",
  "这些",
  "那些",
  "一下",
  "一些",
  "东西",
  "可以",
  "能够",
  "应该",
  "需要",
  "如果",
  "但是",
  "因为",
  "所以",
  "然后",
  "或者",
  "还是",
  "不是",
  "没有",
  "自己",
  "我们",
  "你们",
  "他们",
  "什么",
  "怎么",
  "这样",
  "那样",
  "比如",
  "就是",
  "已经",
  "不要",
  "不能",
  "不会",
  "帮我",
  "看看",
  "关于",
  "之前",
  "请问",
  "现在",
  "这里",
  "那里",
  "我的",
  "你的",
  "他的",
  "样的",
  "我对",
  "我查",
  "再来",
]);

// Use the scoped card text as the vocabulary. Prefer the longest attested
// compound at each position, never stitching across words or particles.
// A single pass over the same rows supplies the two-character fallback.
const boundaries = new RegExp(
  [...STOP_TERMS].filter((term) => CJK_RE.test(term)).join("|") +
    "|个?几(?:个|轮|次)?|[我你他的和与及吗呢了吧]|用(?=什|哪|怎)",
  "gu",
);

function extractQueryTerms(words: string[], corpus: string) {
  const seen = new Set<string>();
  // Bound vocabulary probes on long pasted prompts even when nothing matches.
  let probes = 0;
  for (const word of words) {
    if (seen.size >= 32) break;
    if (!CJK_RE.test(word) || [...word].length === 2) {
      if ([...word].length >= 2 && !STOP_TERMS.has(word) && !/^\d+$/.test(word)) seen.add(word);
      continue;
    }
    // A short, attested name can contain a stop word or verb (东西湖, 大小写).
    if ([...word].length <= 4 && !/[我你他的和与及吗呢了吧]/u.test(word) && corpus.includes(word)) {
      seen.add(word);
      continue;
    }
    for (const phrase of word.split(boundaries)) {
      const chars = [...phrase];
      // An initial request verb can also be the last letter of a different
      // word in a card. Prefer the object when it has independent evidence.
      if (
        chars.length > 2 &&
        /^[用查找看写读改装换]/u.test(phrase) &&
        corpus.includes(chars[1] + chars[2]) &&
        !corpus.includes(chars.slice(0, 3).join(""))
      )
        chars.shift();
      for (let i = 0; i + 1 < chars.length;) {
        if (seen.size >= 32 || probes >= 256) return seen;
        let best = "";
        for (let end = i + 2; end <= Math.min(chars.length, i + 8); end++) {
          // 写 can join a verb to its object (服务器写代码) or be part
          // of the object (查一下读写锁, 我的手写笔). Preserve the latter
          // after stripping request words, even inside a longer query.
          if (end > i + 2 && chars[end - 1] === "写" && !/[作入法字]/u.test(chars[end] ?? ""))
            break;
          if (end === i + 2 && chars[i] === "写" && !/[作入法字]/u.test(chars[i + 1]) && i > 0)
            break;
          probes++;
          const candidate = chars.slice(i, end).join("");
          if (!corpus.includes(candidate)) break;
          best = candidate;
        }
        if (best) seen.add(best);
        i += best ? [...best].length : 1;
      }
    }
  }
  return seen;
}

function isFillerOnlyQuery(raw: string): boolean {
  const stripped = raw
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, "");
  if (!stripped) return true;
  if (SHORT_FILLER_QUERIES.has(stripped)) return true;
  return [...stripped].length < 2;
}

function quoteFtsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function countOccurrences(haystackLower: string, needleLower: string): number {
  if (!needleLower) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystackLower.indexOf(needleLower, pos)) !== -1) {
    count++;
    pos += needleLower.length;
  }
  return count;
}

function observationTime(card: MemoryCard): number {
  const parse = (text: string) =>
    /^\d{10,13}$/.test(text) ? Number(text) * (text.length === 10 ? 1000 : 1) : Date.parse(text);
  for (const raw of [card.asOfRange, card.asOf, card.sourceSentAt]) {
    if (!raw?.trim()) continue;
    const dates = raw
      .trim()
      .split(/\s*(?:~|\.\.|\bto\b)\s*/i)
      .map(parse);
    if (dates.length === 1 && Number.isFinite(dates[0])) return dates[0];
    if (dates.length === 2 && dates[0] <= dates[1]) return dates[1];
  }
  return card.createdAt;
}

function computeFactRecencyBoost(
  card: MemoryCard,
  maxBoost: number,
  halfLifeDays: number,
  nowMs: number,
): number {
  // Fact track only: enduring Behavior/Craft rules never decay by recency.
  if (card.track !== "fact" || maxBoost <= 0) return 0;
  const refMs = observationTime(card);
  const ageDays = Math.max(0, (nowMs - refMs) / (24 * 60 * 60 * 1000));
  return maxBoost * 2 ** (-ageDays / halfLifeDays);
}

interface ViewCandidate {
  id: string;
  ftsScore: number;
  vectorScore: number | null;
  baseScore: number;
  matchedTerms: string[];
}

type VectorResult = Float32Array | null;
// Only the two automatic query views, scoped by SessionRecall to one owner input.
export type QueryVectorMemo = Map<
  RetrievalViewName,
  {
    modelId: string;
    dimensions: number;
    text: string;
    result: Promise<VectorResult>;
  }
>;

async function lookupVectors(
  embedder: QueryEmbedder,
  views: { name: RetrievalViewName; text: string }[],
  { modelId, dimensions }: VectorSlab,
  { vectorMemo, vectorDeadline: deadline, usageContext }: SearchScope,
) {
  const memo: QueryVectorMemo = vectorMemo ?? new Map();
  const missing = views.filter(({ name, text }) => {
    const cached = memo.get(name);
    return cached?.modelId !== modelId || cached.dimensions !== dimensions || cached.text !== text;
  });
  // The deadline bounds this plan's wait, not the worker or HTTP request. A tool
  // loop can use the same in-flight work even after a lexical-only first step.
  const batch =
    missing.length && embedder.embedTexts
      ? Promise.resolve().then(() =>
          embedder.embedTexts!(
            missing.map((view) => view.text),
            { isQuery: true, ...(usageContext && { usageContext }) },
          ),
        )
      : undefined;
  missing.forEach(({ name, text }, index) => {
    const lookup = async () => {
      if (batch) {
        const value = await batch;
        if (value && "vectors" in value && value.modelId === modelId) return value.vectors[index];
      } else {
        const value = await embedder.embedQuery(text);
        if (value?.modelId === modelId) return value.vector;
      }
    };
    const result = lookup()
      .catch(() => undefined)
      .then((vector) => {
        if (vector?.length === dimensions) return vector;
        if (memo.get(name)?.result === result) memo.delete(name);
        return null;
      });
    memo.set(name, { modelId, dimensions, text, result });
  });
  const expired = deadline && once(deadline, "abort").then(() => "timeout" as const);
  return Promise.all(
    views.map(({ name }) => {
      const { result } = memo.get(name)!;
      return expired ? Promise.race([result, expired]) : result;
    }),
  );
}

// FTS5 supplies long-term matches. Rank all terms (including two-character
// literals outside the trigram index) with the same BM25 saturation and IDF.
// Lengths are in characters to compare literal and trigram matches.
interface SearchScope {
  evidence?: RecallEvidence;
  vectorDeadline?: AbortSignal;
  vectorMemo?: QueryVectorMemo;
  usageContext?: Partial<MemoryUsageContext>;
  onVectorTime?: (ms: number) => void;
  onVectorFallback?: (reason: "timeout" | "unavailable") => void;
  projectId?: string | null;
  archived?: boolean;
}

function runLexicalSearch(
  store: MemoryStore,
  queryText: string,
  filter: { trackFilter: "all" | "fact" | "behavior"; includeCore: boolean; blocked: Set<string> },
  scope: SearchScope,
) {
  const out = new Map<string, { score: number; matchedTerms: string[] }>();

  const where = [scope.archived ? "m.status IN ('archived','superseded')" : "m.status='active'"];
  const args: (string | null)[] = [];
  if (filter.trackFilter !== "all") {
    where.push("m.track = ?");
    args.push(filter.trackFilter);
  }
  if (!filter.includeCore) where.push("m.always_on_core = 0");
  if (scope.projectId !== undefined) {
    where.push("(m.project_scope IS NULL OR m.project_scope = ?)");
    args.push(scope.projectId);
  }
  const from = "FROM memories AS m WHERE " + where.join(" AND ");
  const stats = store.db
    .prepare(
      `SELECT COUNT(*) AS n,
    AVG(length(m.title)+length(m.content)+length(m.scope_condition)) AS avgLen ${from}`,
    )
    .get(...args)!;
  const n = Number(stats.n);
  if (!n) return out;
  const avgLen = Math.max(1, Number(stats.avgLen));
  const long = store.db.prepare(`SELECT f.memory_id AS id, f.search_text AS text
    FROM memories_fts AS f JOIN memories AS m ON m.id = f.memory_id
    WHERE f.search_text MATCH ? AND ${where.join(" AND ")}`);
  type Doc = { id: string; text: string };
  // Scan at most once per view for all bigrams. A per-term instr(lower(...))
  // scan repeated the same UTF-8 concatenation dozens of times per card.
  const words =
    queryText
      .toLowerCase()
      .match(
        /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{M}\p{N}_])+/gu,
      ) ?? [];
  const shortDocs = words.some((word) => CJK_RE.test(word) || [...word].length === 2)
    ? (
        store.db
          .prepare(
            `SELECT m.id,m.title||char(10)||m.content||char(10)||m.scope_condition AS text ${from}`,
          )
          .all(...args) as Doc[]
      ).map(({ id, text }) => ({ id, text: text.toLowerCase() }))
    : [];
  const k1 = 1.2,
    b = 0.75;
  let denominator = 0;
  const terms = extractQueryTerms(
    words,
    shortDocs
      .filter((d) => !filter.blocked.has(d.id))
      .map((d) => d.text)
      .join("\n"),
  );
  for (const term of terms) {
    const matches =
      [...term].length < 3
        ? shortDocs.filter((d) => d.text.includes(term))
        : (long.all(quoteFtsPhrase(term), ...args) as Doc[]);
    if (
      !matches.some(({ id, text }) => !filter.blocked.has(id) && text.toLowerCase().includes(term))
    )
      continue;
    const weight = Math.log1p((n - matches.length + 0.5) / (matches.length + 0.5));
    denominator += weight;
    for (const { id, text } of matches) {
      if (filter.blocked.has(id)) continue;
      const tf = countOccurrences(text.toLowerCase(), term);
      if (!tf) continue;
      const entry = out.get(id) ?? { score: 0, matchedTerms: [] as string[] };
      entry.score += (weight * tf) / (tf + k1 * (1 - b + (b * text.length) / avgLen));
      entry.matchedTerms.push(term);
      out.set(id, entry);
    }
  }
  // Divide by the query-specific upper bound, including the (k1 + 1)
  // factor common to both numerator and denominator.
  for (const entry of out.values()) entry.score /= denominator;
  return out;
}

function dotCosine(slab: VectorSlab, rowIndex: number, queryVec: Float32Array): number {
  const dim = slab.dimensions;
  const base = rowIndex * dim;
  let sum = 0;
  for (let i = 0; i < dim; i++) {
    sum += slab.vectors[base + i] * queryVec[i];
  }
  return sum;
}

function dotBetweenRows(slab: VectorSlab, idxA: number, idxB: number): number {
  const dim = slab.dimensions;
  const baseA = idxA * dim;
  const baseB = idxB * dim;
  let sum = 0;
  for (let i = 0; i < dim; i++) {
    sum += slab.vectors[baseA + i] * slab.vectors[baseB + i];
  }
  return Math.max(0, Math.min(1, sum));
}

function charBigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/\s+/g, "");
  const chars = [...clean];
  const set = new Set<string>();
  for (let i = 0; i < chars.length - 1; i++) {
    set.add(chars[i] + chars[i + 1]);
  }
  return set;
}

function jaccardSets(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

// Sleep records ancestor card IDs as derived_from edges. External receipts
// shared by unrelated cards are not a reason to suppress those cards.
export function blockedMemoryIds(store: MemoryStore, ids?: string[]): Set<string> {
  if (!ids?.length) return new Set();
  const rows = store.db
    .prepare(
      `WITH RECURSIVE blocked(id) AS (
      SELECT value FROM json_each(?)
      UNION
      SELECT l.memory_id FROM blocked b JOIN memory_lineage l ON l.source_id = b.id
        JOIN memories m ON m.id = l.memory_id
        WHERE m.origin = 'synthesized' AND l.relation = 'derived_from'
    ) SELECT id FROM blocked`,
    )
    .all(JSON.stringify(ids));
  return new Set(rows.map((row) => String(row.id)));
}

export async function searchMemories(
  store: MemoryStore,
  embedder: QueryEmbedder | null,
  settings: MemoryRetrievalSettings,
  request: RetrievalSandboxRequest,
  scope: SearchScope = {},
): Promise<RetrievalSandboxResponse> {
  return retrieveCandidates(store, embedder, settings, request, scope, (select) => select());
}

interface Allocation {
  omit?: ReadonlySet<string>;
  retain?: string[];
  accept: (card: MemoryCard, views: RetrievalViewName[]) => boolean;
}

export type CandidateSelector = (allocation?: Allocation) => RetrievalSandboxResponse;

// Score and hydrate synchronously after embedding I/O. Session policy
// applies before either view's shortlist and diversity penalty.
export async function retrieveCandidates<T>(
  store: MemoryStore,
  embedder: QueryEmbedder | null,
  settings: MemoryRetrievalSettings,
  request: RetrievalSandboxRequest,
  scope: SearchScope,
  allocate: (select: CandidateSelector) => T,
): Promise<T> {
  const startedAt = performance.now();
  const requestedMode: RetrievalMode = request.mode ?? "auto";
  const maxCards = Math.max(1, Math.min(30, request.maxCards ?? settings.maxCards));
  if (
    request.budgetChars !== undefined &&
    (!Number.isFinite(request.budgetChars) || request.budgetChars < 0)
  ) {
    throw new RangeError("budgetChars must be a non-negative number");
  }
  const budgetChars = Math.min(32_000, Math.floor(request.budgetChars ?? settings.budgetChars));
  const trackFilter = request.trackFilter ?? "all";
  const includeCore = request.includeCore ?? false;
  const vectorWeight = request.vectorWeight ?? settings.vectorWeight;
  const ftsWeight = request.ftsWeight ?? settings.ftsWeight;
  const mmrLambda = request.mmrLambda ?? settings.mmrLambda;
  const weightSum = vectorWeight + ftsWeight > 0 ? vectorWeight + ftsWeight : 1;
  const normVecW = vectorWeight / weightSum;
  const normFtsW = ftsWeight / weightSum;

  const lastTurn = request.lastUserTurn.trim();
  const recentList = (request.recentTurns ?? [])
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(-3);
  const recentJoined = recentList.join("\n").trim();

  const views: Array<{ name: RetrievalViewName; text: string }> = [];
  if (lastTurn) views.push({ name: "last_user_turn", text: lastTurn });
  if (recentJoined && recentJoined !== lastTurn) {
    views.push({ name: "recent_3_turns", text: recentJoined });
  }

  const totalActiveRow = store.db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM memories WHERE ${scope.archived ? "status IN ('archived','superseded')" : "status='active'"}`,
    )
    .get();
  const totalActiveCandidates = Number(totalActiveRow?.cnt ?? 0);

  const activeModelId = embedder?.getActiveModelId() ?? null;
  if (scope.evidence) scope.evidence.model = activeModelId;
  let fallbackReason: string | null = null;

  if (
    !views.length ||
    totalActiveCandidates === 0 ||
    (views.length === 1 && isFillerOnlyQuery(views[0].text))
  ) {
    return allocate(() => ({
      hits: [],
      meta: {
        requestedMode,
        effectiveMode: "fts",
        usedVector: false,
        activeModelId,
        fallbackReason,
        viewsUsed: views.map((v) => v.name),
        totalActiveCandidates,
        suppressedByThreshold: views.length > 0 && totalActiveCandidates > 0,
        budgetChars,
        usedChars: 0,
        maxCards,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      },
    }));
  }

  // Decide whether vector search can run (strictly using embeddings for the active model only).
  let slab: VectorSlab | null = null;
  const viewVectors = new Map<RetrievalViewName, Float32Array>();

  if (!scope.archived && requestedMode !== "fts" && embedder && activeModelId) {
    slab = store.getVectorSlab(activeModelId);
    if (!slab) {
      fallbackReason =
        "No active embeddings indexed for the current model yet; using offline text search.";
      scope.onVectorFallback?.("unavailable");
    } else {
      const start = performance.now();
      const results = scope.vectorDeadline?.aborted
        ? views.map(() => "timeout" as const)
        : await lookupVectors(embedder, views, slab, scope);
      const current = store.getVectorSlab(activeModelId);
      slab = current?.dimensions === slab.dimensions ? current : null;
      scope.onVectorTime?.(Math.round(performance.now() - start));
      results.forEach((result, index) => {
        if (slab && result && result !== "timeout") viewVectors.set(views[index].name, result);
      });
      if (viewVectors.size < views.length) {
        const timeout = results.includes("timeout");
        fallbackReason = timeout ? "Vector lookup timed out." : "Vector lookup unavailable.";
        scope.onVectorFallback?.(timeout ? "timeout" : "unavailable");
      }
    }
  }

  const usedVector = slab !== null && viewVectors.size > 0;
  const effectiveMode: "hybrid" | "fts" | "vector" = usedVector
    ? requestedMode === "vector"
      ? "vector"
      : "hybrid"
    : "fts";

  const blocked = blockedMemoryIds(store, request.sessionBlockedIds);
  // Preload eligible card IDs when vector search is active so track/core/blocked filters apply cleanly.
  let eligibleIds: Set<string> | null = null;
  if (usedVector) {
    const trackSql = trackFilter === "all" ? "" : " AND track = ?";
    const coreSql = includeCore ? "" : " AND always_on_core = 0";
    const rows = store.db
      .prepare(
        `SELECT id FROM memories WHERE status = 'active'${trackSql}${coreSql}
        ${scope.projectId === undefined ? "" : "AND (project_scope IS NULL OR project_scope = ?)"}`,
      )
      .all(
        ...(trackFilter === "all" ? [] : [trackFilter]),
        ...(scope.projectId === undefined ? [] : [scope.projectId]),
      ) as Array<{ id: string }>;
    eligibleIds = new Set(rows.map((r) => String(r.id)).filter((id) => !blocked.has(id)));
  }

  // Score each view independently.
  const rankedViews: { name: RetrievalViewName; ranked: ViewCandidate[]; topScore: number }[] = [];
  let anyAboveZeroBeforeThreshold = false;

  for (const view of views) {
    const lexical =
      effectiveMode === "vector"
        ? new Map<string, { score: number; matchedTerms: string[] }>()
        : runLexicalSearch(
            store,
            view.text,
            {
              trackFilter,
              includeCore,
              blocked,
            },
            scope,
          );

    const queryVec = viewVectors.get(view.name) ?? null;
    const minScore =
      request.minScore ?? (queryVec ? settings.minScoreHybrid : settings.minScoreFts);
    const candidates: ViewCandidate[] = [];
    scope.evidence?.view(view.name, slab, queryVec);

    if (usedVector && slab && queryVec && eligibleIds) {
      for (let i = 0; i < slab.ids.length; i++) {
        const id = slab.ids[i];
        if (!eligibleIds.has(id)) continue;
        const raw = dotCosine(slab, i, queryVec);
        const vecScore = Math.max(0, raw);
        const lex = lexical.get(id);
        const ftsScore = lex?.score ?? 0;
        const baseScore =
          effectiveMode === "vector" ? vecScore : normVecW * vecScore + normFtsW * ftsScore;
        if (baseScore > 0) anyAboveZeroBeforeThreshold = true;
        // Require stronger threshold when there is zero lexical overlap to suppress short-turn noise.
        const threshold = ftsScore > 0 ? minScore * 0.6 : minScore;
        scope.evidence?.score(view.name, id, raw, ftsScore, baseScore, threshold);
        if (baseScore < threshold) continue;
        candidates.push({
          id,
          ftsScore,
          vectorScore: vecScore,
          baseScore,
          matchedTerms: lex?.matchedTerms ?? [],
        });
      }
      // Include active cards that matched lexically even if not yet embedded.
      for (const [id, lex] of lexical) {
        if (slab.indexById.has(id)) continue;
        if (lex.score > 0) anyAboveZeroBeforeThreshold = true;
        scope.evidence?.score(view.name, id, null, lex.score, lex.score, settings.minScoreFts);
        if (lex.score < settings.minScoreFts) continue;
        candidates.push({
          id,
          ftsScore: lex.score,
          vectorScore: null,
          baseScore: lex.score * 0.9,
          matchedTerms: lex.matchedTerms,
        });
      }
    } else {
      for (const [id, lex] of lexical) {
        if (lex.score > 0) anyAboveZeroBeforeThreshold = true;
        scope.evidence?.score(view.name, id, null, lex.score, lex.score, minScore);
        if (lex.score < minScore) continue;
        candidates.push({
          id,
          ftsScore: lex.score,
          vectorScore: null,
          baseScore: lex.score,
          matchedTerms: lex.matchedTerms,
        });
      }
    }

    candidates.sort((a, b) => b.baseScore - a.baseScore || a.id.localeCompare(b.id));
    if (candidates.length)
      rankedViews.push({
        name: view.name,
        ranked: candidates,
        topScore: Math.max(0.25, candidates[0].baseScore),
      });
  }

  // Both passes use the same score scale, even if delivery removes
  // every candidate in a view or changes which card ranks first.
  const multiView = rankedViews.length > 1;
  const nowMs = Date.now();

  return allocate((allocation) => {
    // Interleave views rank-by-rank and deduplicate by card ID.
    interface MergedCandidate {
      id: string;
      ftsScore: number;
      vectorScore: number | null;
      baseScore: number;
      recencyBoost: number;
      relevance: number;
      matchedViews: RetrievalViewName[];
      matchedTerms: string[];
    }

    const mergedMap = new Map<string, MergedCandidate>();
    const interleavedOrder: string[] = [];
    const omit = allocation?.omit;
    const viewEntries = rankedViews.map(({ name, ranked, topScore }) => ({
      name,
      topScore,
      list: (omit ? ranked.filter((row) => !omit.has(row.id)) : ranked).slice(
        0,
        Math.max(maxCards * 6, 40),
      ),
    }));
    const maxDepth = Math.max(0, ...viewEntries.map((e) => e.list.length));

    for (let rank = 0; rank < maxDepth; rank++) {
      for (const { name, list, topScore } of viewEntries) {
        const cand = list[rank];
        if (!cand) continue;
        // When fusing a short last_user_turn with a longer recent_3_turns query, raw lexical
        // coverage scales inversely with query length. Blend per-view relative score so top
        // hits of recent_3_turns interleave fairly instead of being crowded out by tail hits.
        const normalizedBase = multiView
          ? 0.45 * cand.baseScore + 0.55 * (cand.baseScore / topScore)
          : cand.baseScore;
        const prev = mergedMap.get(cand.id);
        if (!prev) {
          interleavedOrder.push(cand.id);
          mergedMap.set(cand.id, {
            id: cand.id,
            ftsScore: cand.ftsScore,
            vectorScore: cand.vectorScore,
            baseScore: normalizedBase,
            recencyBoost: 0,
            relevance: normalizedBase,
            matchedViews: [name],
            matchedTerms: [...cand.matchedTerms],
          });
        } else {
          if (!prev.matchedViews.includes(name)) prev.matchedViews.push(name);
          prev.ftsScore = Math.max(prev.ftsScore, cand.ftsScore);
          if (cand.vectorScore !== null) {
            prev.vectorScore =
              prev.vectorScore === null
                ? cand.vectorScore
                : Math.max(prev.vectorScore, cand.vectorScore);
          }
          // Small multi-view agreement bonus when both latest turn and recent context agree.
          prev.baseScore = Math.min(1, Math.max(prev.baseScore, normalizedBase) + 0.05);
          const terms = new Set([...prev.matchedTerms, ...cand.matchedTerms]);
          prev.matchedTerms = [...terms];
        }
      }
    }

    if (!interleavedOrder.length) {
      return {
        hits: [],
        meta: {
          requestedMode,
          effectiveMode,
          usedVector,
          activeModelId,
          fallbackReason,
          viewsUsed: views.map((v) => v.name),
          totalActiveCandidates,
          suppressedByThreshold: anyAboveZeroBeforeThreshold,
          budgetChars,
          usedChars: 0,
          maxCards,
          durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        },
      };
    }

    // Hydrate candidate cards and apply fact-only recency tie-breaker.
    const cardsMap = scope.archived ? null : store.getCardsMap(interleavedOrder, activeModelId);
    const pool: Array<{ cand: MergedCandidate; card: MemoryCard; bigrams?: Set<string> }> = [];

    for (const id of interleavedOrder) {
      const card = cardsMap ? cardsMap.get(id) : store.getCard(id);
      const cand = mergedMap.get(id);
      if (!card || !cand || (card.status !== "active") !== !!scope.archived) continue;
      cand.recencyBoost = computeFactRecencyBoost(
        card,
        settings.factRecencyMaxBoost,
        settings.factRecencyHalfLifeDays,
        nowMs,
      );
      cand.relevance = Math.min(1.15, cand.baseScore + cand.recencyBoost);
      pool.push({ cand, card });
    }

    // Keep dual-view interleaving order as primary priority tie-break, while running MMR
    // diversity reranking so near-duplicates do not crowd out distinct complementary cards.
    const similarityBetween = (
      a: { card: MemoryCard; bigrams?: Set<string> },
      b: { card: MemoryCard; bigrams?: Set<string> },
    ): number => {
      if (slab) {
        const idxA = slab.indexById.get(a.card.id);
        const idxB = slab.indexById.get(b.card.id);
        if (idxA !== undefined && idxB !== undefined) {
          return dotBetweenRows(slab, idxA, idxB);
        }
      }
      a.bigrams ??= charBigrams(cardIndexText(a.card));
      b.bigrams ??= charBigrams(cardIndexText(b.card));
      return jaccardSets(a.bigrams, b.bigrams);
    };

    const selected: Array<{
      card: MemoryCard;
      cand: MergedCandidate;
      finalScore: number;
      mmrPenalty: number;
      renderedText: string;
      renderedChars: number;
    }> = [];
    const remaining = [...pool];
    const retained = allocation?.retain?.slice() ?? [];
    let usedChars = 0;

    // Give dual-view interleaved top ranks a small order bonus so multi-view interleaving
    // is preserved even when scores between views differ in scale.
    const interleaveRankBonus = (idx: number) => Math.max(0, 0.05 - idx * 0.006);

    while (selected.length < maxCards && remaining.length > 0) {
      let bestPos = -1;
      const survivor = retained.shift();
      let bestScore = -Infinity;
      let bestPenalty = 0;

      for (let i = 0; i < remaining.length; i++) {
        const item = remaining[i];
        let maxSim = 0;
        for (const picked of selected) {
          const sim = similarityBetween(item, picked);
          if (sim > maxSim) maxSim = sim;
        }
        const mmrPenalty = selected.length > 0 ? (1 - mmrLambda) * maxSim : 0;
        const origIdx = interleavedOrder.indexOf(item.card.id);
        const score = mmrLambda * (item.cand.relevance + interleaveRankBonus(origIdx)) - mmrPenalty;
        if (allocation && item.cand.baseScore <= 0) continue;
        if (survivor === item.card.id) {
          bestPos = i;
          bestScore = score;
          bestPenalty = mmrPenalty;
          break;
        }
        if (score > bestScore) {
          bestScore = score;
          bestPos = i;
          bestPenalty = mmrPenalty;
        }
      }

      if (bestPos < 0) break;
      if (allocation && bestScore <= 0) {
        if (!survivor) break;
        if (allocation.omit) scope.evidence?.exclusions.set(survivor, "non_positive");
        remaining.splice(bestPos, 1);
        continue;
      }
      const [picked] = remaining.splice(bestPos, 1);
      const renderedText = renderCardForPrompt(picked.card);
      const renderedChars = renderedText.length;

      if (
        allocation
          ? !allocation.accept(picked.card, picked.cand.matchedViews)
          : usedChars + renderedChars > budgetChars
      )
        continue;

      usedChars += renderedChars;
      selected.push({
        card: picked.card,
        cand: picked.cand,
        finalScore: Math.max(0, Math.round(bestScore * 10000) / 10000),
        mmrPenalty: Math.round(bestPenalty * 10000) / 10000,
        renderedText,
        renderedChars,
      });
    }

    if (allocation?.omit && scope.evidence) {
      for (const item of remaining)
        scope.evidence.exclusions.set(
          item.card.id,
          selected.length === maxCards ? "max_cards" : "non_positive",
        );
    }
    const hits: RetrievalHit[] = selected.map((item) => ({
      card: item.card,
      finalScore: item.finalScore,
      ftsScore: Math.round(item.cand.ftsScore * 10000) / 10000,
      vectorScore:
        item.cand.vectorScore === null ? null : Math.round(item.cand.vectorScore * 10000) / 10000,
      recencyBoost: Math.round(item.cand.recencyBoost * 10000) / 10000,
      mmrPenalty: item.mmrPenalty,
      matchedViews: item.cand.matchedViews,
      matchedTerms: item.cand.matchedTerms,
      renderedChars: item.renderedChars,
      renderedText: item.renderedText,
    }));

    return {
      hits,
      meta: {
        requestedMode,
        effectiveMode,
        usedVector,
        activeModelId,
        fallbackReason,
        viewsUsed: views.map((v) => v.name),
        totalActiveCandidates,
        suppressedByThreshold: false,
        budgetChars,
        usedChars,
        maxCards,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      },
    };
  });
}
