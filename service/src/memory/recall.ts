import { RecallEvidence } from "./observations";
import { MemoryReplies } from "./reply";
import type { AgentState, DeliveredMemory, TurnInput } from "../workspace/types";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  type MemoryCard,
  type MemoryRetrievalSettings,
  type MemoryCardCreate,
  type MemoryWsEvent,
  type MemoryTraceEntry,
  type MemoryTraceTurn,
  type MessageMemoryEntry,
  type MessageMemorySummary,
  type SessionMemoryTrace,
} from "../../../shared/memory";
import type { PanelToolset, MemoryPlan } from "../session/panel-tools";
import { replayTextTokens } from "../session/pi-token-estimate";
import { resolveMemoryCandidate, type MemoryCandidateSearch } from "./candidate-resolution";
import type { MemoryUsageSink } from "./provider";
import {
  cleanMemoryText,
  negativeMemoryCue,
  hasLikelyCredential,
  type MemoryExtractionTarget,
} from "./extraction-evidence";
import {
  memoryDigest,
  hasMemoryReceipts,
  renderCardForPrompt,
  versionedMemory,
  revokeMemory,
} from "./render";
import {
  blockedMemoryIds,
  searchMemories,
  retrieveCandidates,
  type CandidateSelector,
  type QueryEmbedder,
  type QueryVectorMemo,
} from "./retrieval";
import type { MemoryStore } from "./store";

interface RecallHost {
  readonly retrieval: MemoryRetrievalSettings;
  store: MemoryStore;
  embedder: QueryEmbedder & { getStatusSync?(): { mode: string } };
  createCard(input: MemoryCardCreate): MemoryCard;
  deleteCard(id: string): boolean;
}

type SessionState = Pick<AgentState, "memoryBlockedIds" | "memoryDelivery" | "clearCount"> & {
  turns?: { input?: TurnInput };
};
type Changes = Map<string, DeliveredMemory | null>;
// Hard deletion and reimport can reuse even an explicit ID and version.
// Compare the rendered projection without persisting the private text.
function revision(card: MemoryCard): DeliveredMemory {
  return {
    version: card.version,
    digest: memoryDigest(card),
  };
}

export interface RecallOptions {
  onEvent?: (event: MemoryWsEvent) => void;
  sessionState?: (workspaceId: string, agentId: string) => SessionState | undefined;
  persistSession?: (workspaceId: string) => void;
  onTurnSettled?: (
    workspaceId: string,
    agentId: string,
    settle: (previous?: MessageMemorySummary, replyId?: string) => MessageMemorySummary,
    owner?: TurnInput,
  ) => void;
  usageSink?: MemoryUsageSink;
}

interface History {
  pending?: { turn: MemoryTraceTurn; changes: Changes; owner?: TurnInput };
  epoch?: string;
  clearCount?: number;
  core?: MemoryTraceEntry[];
  query?: { id?: string; projectId?: string; vectors: QueryVectorMemo };
  turns: MemoryTraceTurn[];
}

function entry(
  card: MemoryCard,
  action: MemoryTraceEntry["action"],
  reason: string,
): MemoryTraceEntry {
  return {
    cardId: card.id,
    version: card.version,
    title: card.title,
    content: card.content,
    action,
    reason,
  };
}

const EXPLICIT_TITLE_MAX = 80;
const DERIVED_TITLE_MAX = 64;
const BLOCK_PREFIX = /^(?:#{1,6}\s+|>\s*|[-*•]\s+|(?:\d+[.)]|[①-⑩])\s+)+/u;
const TRIGGER_PREFIX = /^(?:trigger|触发(?:条件)?)\s*[:：]\s*/iu;
const GENERIC_COLON_LEAD = /(?:为|是|如下|包括|如下几点|如下标准|教训|结论|注意|说明)$/u;

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(
      /(^|[\s(（【「『“"'`])([*_])(?=\S)(.+?)(?<=\S)\2(?=$|[\s.,;:!?()）】，。；：！？」』”"'`])/gu,
      "$1$3",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function firstMeaningfulClause(line: string): string {
  const match = /^(.+?)(?:[。；！？]|[.!?](?=\s|$))/u.exec(line);
  let clause = line;
  if (match) {
    const candidate = match[1].trim();
    const isWholeLine = match[0].length === line.length;
    clause =
      candidate && (candidate.length >= 12 || isWholeLine)
        ? candidate
        : line.replace(/[。；！？.!?]+$/u, "").trim();
  }
  if ([...clause].length > DERIVED_TITLE_MAX) {
    const colon = /^(.+?)(?:：|:\s)/u.exec(clause);
    const lead = colon?.[1]?.trim();
    if (
      lead &&
      [...lead].length >= 10 &&
      [...lead].length <= DERIVED_TITLE_MAX &&
      !GENERIC_COLON_LEAD.test(lead)
    ) {
      return lead;
    }
  }
  return clause;
}

function truncateDerivedTitle(text: string, maxChars = DERIVED_TITLE_MAX): string {
  const chars = [...text];
  if (chars.length <= maxChars && text.length <= EXPLICIT_TITLE_MAX) return text;
  let cut = Math.min(chars.length, maxChars - 1);
  // Keep UTF-16 length strictly inside EXPLICIT_TITLE_MAX even with surrogate pairs.
  while (cut > 1 && chars.slice(0, cut).join("").length >= EXPLICIT_TITLE_MAX) cut--;
  const slice = chars.slice(0, cut).join("");
  if (/[A-Za-z0-9]$/.test(slice) && /^[A-Za-z0-9]/.test(chars[cut] ?? "")) {
    const lastSpace = slice.lastIndexOf(" ");
    if (lastSpace >= Math.floor(cut * 0.6)) cut = lastSpace;
  }
  const head = chars
    .slice(0, cut)
    .join("")
    .replace(/[\s,，、:：;；—–-]+$/u, "");
  return `${head || chars.slice(0, Math.max(1, cut)).join("").trimEnd()}…`;
}

/**
 * Derive a bounded, human-readable label for persisted MessageMemoryEntry rows.
 * Explicit titles take precedence verbatim (bounded to 80 chars). When title is
 * blank (e.g. imported Behavior cards), derive from the first clean clause/line
 * while refusing likely credentials or receipt metadata.
 */
export function deriveMemoryEntryTitle(title: string, content: string): string {
  const explicit = title.trim();
  if (explicit) return explicit.slice(0, EXPLICIT_TITLE_MAX);
  const body = content.trim();
  if (!body || hasLikelyCredential(body) || hasMemoryReceipts(body)) return "";
  const normalizedLines = body.split(/\r?\n/).map((rawLine) => {
    let cleaned = rawLine.trim();
    let prev = "";
    while (cleaned && cleaned !== prev) {
      prev = cleaned;
      cleaned = cleaned.replace(BLOCK_PREFIX, "").trim();
      cleaned = stripInlineMarkdown(cleaned);
      cleaned = cleaned.replace(TRIGGER_PREFIX, "").trim();
    }
    return cleaned;
  });
  const normalizedBody = normalizedLines.filter(Boolean).join("\n");
  if (!normalizedBody || hasLikelyCredential(normalizedBody) || hasMemoryReceipts(normalizedBody))
    return "";
  for (const cleaned of normalizedLines) {
    if (!cleaned) continue;
    const clause = firstMeaningfulClause(cleaned)
      .replace(/[:：]+$/u, "")
      .trim();
    if (!clause) continue;
    const candidate = truncateDerivedTitle(clause);
    if (hasLikelyCredential(candidate) || hasMemoryReceipts(candidate)) return "";
    return candidate;
  }
  return "";
}

const CORE_BUDGET = 500;

// Use the same framing and omission rules in the summary and the live request.
function memoryProjection(
  budgetChars: number,
  availableTokens = Infinity,
  skipped?: (card: MemoryCard, reason: string) => void,
  injected?: (card: MemoryCard, reason: string, text: string) => void,
  delivered?: Map<string, DeliveredMemory>,
  joined = false,
) {
  const parts = { core: "", relevant: "", revoked: "" };
  const cost = (core: string, relevant: string) =>
    joined
      ? replayTextTokens([core, relevant].filter(Boolean).join("\n\n"))
      : replayTextTokens(core) + replayTextTokens(relevant);
  // Keep revocations ahead of ordinary hits. An oversized edit may still
  // invalidate a previous version even when its replacement does not fit.
  const revoke = (text: string) => {
    const tokens = replayTextTokens(text);
    if (tokens + cost(parts.core, parts.relevant) > availableTokens) return false;
    availableTokens -= tokens;
    parts.revoked += text;
    return true;
  };
  const live = { parts, seen: new Set<string>(), delivered, skipped, injected };
  const include = (
    card: MemoryCard,
    core: boolean,
    reason: string,
    { parts, seen, delivered, skipped, injected } = live,
  ) => {
    const prior = delivered?.get(card.id)?.version;
    if (prior === card.version) return;
    const body = renderCardForPrompt(card);
    const text = delivered ? versionedMemory(card, body, prior) : body;
    if (hasMemoryReceipts(text)) return skipped?.(card, "Contains source metadata");
    if (seen.has(body)) return skipped?.(card, "Already included");
    const part = core ? "core" : "relevant";
    const next = parts[part]
      ? parts[part] + "\n\n" + text
      : `[${core ? "Core" : "Relevant"} memory. Current instructions take precedence.]\n${text}`;
    if (next.length > (core ? CORE_BUDGET : budgetChars)) {
      skipped?.(card, core ? "Outside the Core budget" : "Outside the recall budget");
      return "overflow";
    }
    if (cost(core ? next : parts.core, core ? parts.relevant : next) > availableTokens)
      return skipped?.(card, "No space in the request");
    parts[part] = next;
    seen.add(body);
    injected?.(card, reason, text);
    return "included";
  };
  // Price unchanged cards as fresh against the same remaining tokens,
  // framing and deduplication state. Trial writes must not emit receipts.
  const trial = () => {
    const draft = {
      parts: { ...parts },
      seen: new Set(live.seen),
      delivered: new Map<string, DeliveredMemory>(),
      skipped: undefined,
      injected: undefined,
    };
    return (card: MemoryCard) => include(card, false, "", draft) === "included";
  };
  return { include, parts, revoke, trial };
}

// Callers supply cards in the same order and scope as the live Core query.
// Sleep must compare before/after membership for each cold-start layout.
export function projectCore(cards: readonly MemoryCard[], stateful: boolean) {
  const { include, parts } = memoryProjection(
    0,
    Infinity,
    undefined,
    undefined,
    stateful ? new Map() : undefined,
  );
  const core: MemoryCard[] = [];
  const delivered: MemoryCard[] = [];
  const overflowIds: string[] = [];
  for (const card of cards) {
    const result = include(card, true, "Always-on Core");
    if (result === "overflow") overflowIds.push(card.id);
    if (result === "included") delivered.push(card);
    if (result) core.push(card);
  }
  return {
    core,
    delivered,
    coreUsage: { usedChars: parts.core.length, budgetChars: CORE_BUDGET, overflowIds },
  };
}

export class SessionRecall {
  // Keep recent request diagnostics only while the agent exists. Blocks are
  // preferences, so they travel with persisted workspace agent metadata.
  private readonly replies = new MemoryReplies();
  private readonly histories = new WeakMap<SessionState, History>();
  // Correlate revocations with retained trace rows, not just an ID/version
  // that a reimport can reuse. Never keep prose alive through the ledger.
  private readonly traceDigests = new WeakMap<MemoryTraceEntry, string>();

  constructor(
    private readonly service: RecallHost,
    private readonly options: RecallOptions,
    private readonly target?: () => MemoryExtractionTarget,
    private readonly candidateSearch?: MemoryCandidateSearch,
  ) {}

  private core(blocked: Set<string>, projectId?: string) {
    const cards: MemoryCard[] = [];
    for (let offset = 0; ; offset += 200) {
      const page = this.service.store.listCards({
        status: "active",
        coreOnly: true,
        limit: 200,
        offset,
      });
      cards.push(
        ...page.cards.filter(
          (card) =>
            !blocked.has(card.id) && (!card.projectScope || card.projectScope === projectId),
        ),
      );
      if (offset + page.cards.length >= page.total) return cards;
    }
  }

  trace(
    workspaceId: string,
    agentId: string,
    projectId?: string,
    stateful = false,
  ): SessionMemoryTrace {
    const state = this.options.sessionState?.(workspaceId, agentId);
    const history = state && this.histories.get(state);
    const blocked = blockedMemoryIds(this.service.store, state?.memoryBlockedIds);
    const cards = this.service.retrieval.layout === "off" ? [] : this.core(blocked, projectId);
    const { core, coreUsage } = projectCore(cards, stateful);
    return {
      workspaceId,
      agentId,
      core,
      coreUsage,
      blockedTitles: Object.fromEntries(
        (state?.memoryBlockedIds ?? []).map((id) => {
          const card = this.service.store.getCard(id);
          return [
            id,
            card ? deriveMemoryEntryTitle(card.title, card.content) || `#${id}` : "Removed card",
          ];
        }),
      ),
      blockedIds: state?.memoryBlockedIds ?? [],
      turns: history && history.clearCount === state?.clearCount ? history.turns : [],
    };
  }

  block(workspaceId: string, agentId: string, cardId: string, blocked = true) {
    const state = this.options.sessionState?.(workspaceId, agentId);
    if (!state) throw new RangeError("Session is no longer available");
    const ids = new Set(state.memoryBlockedIds);
    if (blocked) {
      if (!this.service.store.getCard(cardId)) throw new RangeError("Card no longer exists");
      ids.add(cardId);
    } else ids.delete(cardId);
    state.memoryBlockedIds = [...ids];
    this.options.persistSession?.(workspaceId);
    this.options.onEvent?.({ kind: "trace_changed", workspaceId, agentId });
  }

  tools(
    workspaceId: string,
    agentId: string,
    projectId: string | undefined,
    allowed: () => boolean,
    memoryQuery?: () => { id: string; recentTurns: string[]; messageIds?: string[] } | undefined,
  ): Pick<PanelToolset, "memory" | "tools"> {
    const current = () => {
      const state = this.options.sessionState?.(workspaceId, agentId);
      if (!state || !allowed()) throw new Error("Session memory is unavailable");
      return state;
    };
    const service = this.service;
    const log = service.store.observations;
    const remember = (state: SessionState, epoch: string, changes: Changes) => {
      const old = state.memoryDelivery;
      const cards = new Map(old?.epoch === epoch ? old.cards : []);
      for (const [id, change] of changes) {
        if (change) cards.set(id, change);
        else cards.delete(id);
      }
      if (old?.epoch === epoch && !changes.size) return;
      state.memoryDelivery = { epoch, cards: [...cards] };
      this.options.persistSession?.(workspaceId);
    };
    const settle = (
      state: SessionState,
      { turn, owner }: NonNullable<History["pending"]>,
      turnEpoch?: string,
    ) => {
      if (!this.options.onTurnSettled) return;
      const entries = new Map<string, MessageMemoryEntry>();
      for (const { cardId, version, title, content, action } of turn.entries) {
        if (action === "skipped") continue;
        entries.set(cardId, {
          traceId: turn.id,
          cardId,
          version,
          title: deriveMemoryEntryTitle(title, content),
          action,
        });
      }
      // Pi rebuilds the full projection on each request. Stateful providers
      // send only deltas, so count their acknowledged ledger before truncation.
      const activeIds = turnEpoch
        ? new Set(
            state.memoryDelivery?.epoch === turnEpoch
              ? state.memoryDelivery.cards.map(([id]) => id)
              : [],
          )
        : new Set(
            [...entries.values()]
              .filter((item) => item.action !== "revoked")
              .map((item) => item.cardId),
          );
      const merge = this.replies.settle(
        {
          traceId: turn.id,
          active: activeIds.size,
          entries: [...entries.values()],
          ...(turn.vectorFallback && { fallback: turn.vectorFallback }),
          ...(turn.vectorMs !== undefined && { vectorMs: turn.vectorMs }),
        },
        activeIds,
      );
      this.options.onTurnSettled(
        workspaceId,
        agentId,
        (previous, replyId) => {
          if (replyId) log.attach(turn.id, replyId);
          return merge(previous);
        },
        owner,
      );
    };
    return {
      memory: async (request, target) => {
        if (target !== agentId) return;
        const state = current();
        const saved = this.histories.get(state);
        const history: History =
          saved && saved.clearCount === state.clearCount
            ? saved
            : { turns: [], clearCount: state.clearCount };
        this.histories.set(state, history);
        if (request.kind === "metrics" || request.kind === "delivered") {
          // ACP may acknowledge input at a parked call before token usage
          // arrives. Complete that trace without replaying older ledger changes.
          const latest = history.turns[0];
          if (
            request.kind === "delivered" &&
            latest?.id === request.traceId &&
            history.epoch === request.epoch
          ) {
            latest.input = request.uncachedInput ?? null;
            latest.cacheRead = request.cacheRead ?? null;
            latest.stablePrefixBytes = request.stablePrefixBytes ?? null;
            log.metrics(latest);
            this.options.onEvent?.({ kind: "trace_changed", workspaceId, agentId });
            return;
          }
          const pending = history.pending;
          if (!pending) return;
          const { turn, changes } = pending;
          if (turn.id !== request.traceId || !!turn.stateful !== (request.kind === "delivered"))
            return;
          if (request.kind === "delivered" && history.epoch && history.epoch !== request.epoch)
            return;
          const partial = request.kind === "delivered" ? request.invalidationsOnly : undefined;
          if (!request.injected || partial) {
            const sent = new Set(partial);
            for (const id of changes.keys()) if (!sent.has(id)) changes.delete(id);
            for (const item of turn.entries) {
              if (item.action === "skipped") continue;
              // A hard delete/reimport can revoke and inject under one ID.
              // The fallback prompt contains only the invalidation.
              if (sent.has(item.cardId) && item.action !== "injected") {
                if (item.action === "revoked") changes.set(item.cardId, null);
              } else {
                item.action = "skipped";
                item.reason = "No space in the request";
              }
            }
          }
          turn.cacheRead = request.cacheRead ?? null;
          turn.input = request.uncachedInput ?? null;
          turn.stablePrefixBytes = request.stablePrefixBytes ?? null;
          if (request.kind === "delivered") {
            if (request.injected) remember(state, request.epoch, changes);
            log.receipt(
              turn,
              request.epoch,
              state.memoryDelivery?.epoch === request.epoch ? state.memoryDelivery.cards : [],
              request.injected,
              this.traceDigests,
            );
            if (!history.epoch) {
              // Codex assigns its thread ID after accepting developerInstructions.
              history.epoch = request.epoch;
              history.core = turn.entries;
              history.pending = undefined;
              settle(state, pending, history.epoch);
              return;
            }
          } else log.receipt(turn, undefined, [], request.injected, this.traceDigests);
          history.pending = undefined;
          settle(state, pending, history.epoch);
          if (history.core) {
            turn.entries.unshift(...history.core);
            history.core = undefined;
          }
          history.turns.unshift(turn);
          // Populate session-local trace titles for revocations that had no explicit title.
          for (const row of turn.entries) {
            if (row.action === "revoked" && !row.title)
              row.title = row.content.split("\n")[0] || "Previous memory";
          }
          history.turns.length = Math.min(history.turns.length, 20);
          this.options.onEvent?.({ kind: "trace_changed", workspaceId, agentId });
          return;
        }
        const turn: MemoryTraceTurn = {
          id: randomUUID(),
          createdAt: Date.now(),
          entries: [],
          cacheRead: null,
          input: null,
          stablePrefixBytes: null,
        };
        const changes: Changes = new Map();
        // The receipt can cross into another dispatch. Retain the input whose
        // reply list will be filled when the provider accepts this prompt.
        history.pending = { turn, changes, owner: state.turns?.input };
        const epoch = request.kind === "plan" ? request.epoch : undefined;
        if (history.epoch !== epoch) history.core = undefined;
        history.epoch = epoch;
        const coreOnly = request.kind === "core";
        if (coreOnly || epoch) turn.stateful = true;
        const query = coreOnly ? undefined : memoryQuery?.();
        const window = query?.recentTurns ?? [];
        const negative = log.negativeInputs(workspaceId, agentId, query?.messageIds ?? []);
        let start = 0;
        for (const [index, text] of window.entries()) {
          if (negativeMemoryCue(text) || negative.has(query?.messageIds?.[index] ?? ""))
            start = index + 1;
        }
        // A negative cue fences the accumulated view only. Even a correction
        // can contain a new task worth matching on its own.
        const recentTurns = window.slice(Math.min(start, Math.max(0, window.length - 1)));
        if (
          !history.query ||
          history.query.id !== query?.id ||
          history.query.projectId !== projectId
        )
          history.query = { id: query?.id, projectId, vectors: new Map() };
        const plan = await this.plan(
          workspaceId,
          agentId,
          coreOnly ? Infinity : request.availableTokens,
          recentTurns,
          turn,
          history.turns,
          state,
          history.query.vectors,
          changes,
          epoch,
          query?.id ?? history.pending.owner?.id,
          projectId,
          turn.stateful
            ? new Map(
                epoch && epoch === state.memoryDelivery?.epoch ? state.memoryDelivery.cards : [],
              )
            : undefined,
        );
        if (current() === state && history.pending?.turn === turn) return plan;
      },
      tools: [
        {
          name: "memory_search",
          tier: "core",
          access: "read",
          strictArgs: true,
          description:
            "Search relevant user memories. Include archived and superseded cards only for explicit history requests. Both are obsolete.",
          shape: { query: z.string().trim().min(1), include_archive: z.boolean().optional() },
          handler: async ({ query, include_archive }) => {
            const state = current();
            const epoch = this.histories.get(state)?.epoch;
            const settings = service.retrieval;
            const results: { id: string; text: string; card: MemoryCard }[] = [];
            for (const archived of include_archive === true ? [false, true] : [false]) {
              const { hits } = await searchMemories(
                service.store,
                service.embedder,
                settings,
                {
                  lastUserTurn: String(query),
                  sessionBlockedIds: state.memoryBlockedIds,
                  includeCore: true,
                },
                {
                  projectId: projectId ?? null,
                  archived,
                  usageContext: {
                    role: "embed_query",
                    scope: `${workspaceId}:${agentId}`,
                    workspaceId,
                  },
                },
              );
              for (const { card, renderedText } of hits) {
                if (!hasMemoryReceipts(card.id + "\n" + renderedText))
                  results.push({
                    id: card.id,
                    card,
                    text: `[${card.status} #${card.id} v${card.version}]${archived ? " Obsolete — historical only." : ""}\n${renderedText}`,
                  });
              }
            }
            const blocked = blockedMemoryIds(service.store, current().memoryBlockedIds);
            const visible = results.filter(
              (r) => !blocked.has(r.id) && service.store.getCard(r.id)?.version === r.card.version,
            );
            if (this.histories.get(state)?.epoch !== epoch)
              throw new Error("Memory context changed.");
            if (epoch)
              remember(
                state,
                epoch,
                new Map(
                  visible
                    .filter((r) => r.card.status === "active")
                    .map((r) => [r.id, revision(r.card)]),
                ),
              );
            return visible.map((r) => r.text).join("\n\n") || "No matching memories.";
          },
        },
        {
          name: "memory_save",
          tier: "core",
          access: "write",
          strictArgs: true,
          description:
            "Save a new durable user fact or behavior the user asked you to remember. Never save quotes, secrets or source metadata. Does not replace existing cards.",
          shape: {
            track: z.enum(["fact", "behavior"]),
            content: z.string().trim().min(1).max(1600),
          },
          handler: async ({ track, content }) => {
            const state = current();
            if (!cleanMemoryText(String(content))) throw new Error("Save only clean memory text.");
            let target: MemoryExtractionTarget | undefined;
            try {
              target = this.target?.();
            } catch {
              // A deliberate durable save is still available without a provider.
            }
            const input: MemoryCardCreate = {
              track: track === "behavior" ? "behavior" : "fact",
              content: String(content),
              protected: false,
              projectScope: projectId,
            };
            const resolution = await resolveMemoryCandidate(
              service.store,
              { operation: "add", card: input },
              {
                target,
                search: this.candidateSearch,
                blockedIds: state.memoryBlockedIds,
                preserveInactive: false,
                explicitSave: true,
                usage: this.options.usageSink && {
                  sink: this.options.usageSink,
                  context: {
                    role: "resolution",
                    scope: `${workspaceId}:${agentId}`,
                    workspaceId,
                  },
                },
              },
            );
            if (current() !== state) throw new Error("Session memory is unavailable");
            const checked = service.store.checkMemoryResolution(resolution);
            if (checked.kind === "duplicate") return "Already saved.";
            if (checked.kind !== "add" && checked.kind !== "addition")
              return "Not saved. Check for a conflicting or changed memory in the Memory panel.";
            const card = service.createCard(checked.card);
            return `Saved #${card.id} v${card.version}.`;
          },
        },
        {
          name: "memory_forget",
          tier: "core",
          access: "write",
          strictArgs: true,
          description:
            "Archive an unprotected memory on user request, using the ID and version returned by memory_search. Keeps source history.",
          shape: { id: z.string().min(1), version: z.number().int().positive() },
          handler: ({ id, version }) => {
            const state = current();
            const card = service.store.getCard(String(id));
            if (
              !card ||
              card.status !== "active" ||
              blockedMemoryIds(service.store, state.memoryBlockedIds).has(card.id) ||
              (card.projectScope && card.projectScope !== projectId)
            )
              throw new Error("No such active memory.");
            if (card.protected || card.alwaysOnCore)
              throw new Error("Protected or pinned memory. Archive it in the Memory panel.");
            if (card.version !== version)
              throw new Error("Memory changed. Search again before archiving.");
            service.deleteCard(card.id);
            return Promise.resolve("Memory archived.");
          },
        },
      ],
    };
  }

  private async plan(
    workspaceId: string,
    agentId: string,
    availableTokens: number,
    recentTurns: string[],
    turn: MemoryTraceTurn,
    turns: readonly MemoryTraceTurn[],
    state: SessionState,
    vectorMemo: QueryVectorMemo,
    changes: Changes,
    epoch: string | undefined,
    messageId: string | undefined,
    projectId?: string,
    delivered?: Map<string, DeliveredMemory>,
  ): Promise<MemoryPlan> {
    const settings = this.service.retrieval;
    const evidence = new RecallEvidence();
    const result: MemoryPlan = { traceId: turn.id, prefix: "", tail: "" };
    const skipped = (card: MemoryCard, reason: string) => {
      evidence.exclusions.set(card.id, reason);
      if (turn.entries.filter((e) => e.action === "skipped").length < settings.maxCards)
        turn.entries.push(entry(card, "skipped", reason));
    };

    const allocate = (select?: CandidateSelector) => {
      // A block or library edit can land while the embedder is awaiting I/O.
      const blocked = blockedMemoryIds(this.service.store, state.memoryBlockedIds);
      // Reconcile the whole acknowledged epoch even on unrelated follow-ups.
      // A missing candidate only means "not relevant now", never "revoked".
      const {
        parts,
        include,
        revoke: appendRevocation,
        trial,
      } = memoryProjection(
        settings.budgetChars,
        availableTokens,
        skipped,
        (card, reason, text) => {
          const prior = delivered?.get(card.id)?.version;
          if (prior !== undefined) (result.invalidations ??= []).push({ id: card.id, text });
          const row = entry(
            card,
            prior === undefined ? "injected" : "updated",
            prior === undefined ? reason : `Replaces v${prior}`,
          );
          const receipt = revision(card);
          if (delivered) changes.set(card.id, receipt);
          this.traceDigests.set(row, receipt.digest);
          turn.entries.push(row);
        },
        delivered,
        settings.layout !== "split",
      );
      const updates: [MemoryCard, number][] = [];
      const revoke = (id: string, version: number, reason: string, fallbackCard?: MemoryCard) => {
        const text = revokeMemory(id, version);
        if (!appendRevocation(text + "\n")) return;
        (result.invalidations ??= []).push({ id, text });
        changes.set(id, null);
        const digest = delivered?.get(id)?.digest;
        let prior: MemoryTraceEntry | undefined;
        for (const past of turns) {
          prior = past.entries.find(
            (e) =>
              e.cardId === id &&
              e.version === version &&
              (e.action === "injected" || e.action === "updated") &&
              this.traceDigests.get(e) === digest,
          );
          if (prior) break;
        }
        turn.entries.push({
          cardId: id,
          version,
          action: "revoked",
          reason,
          title: prior?.title.trim() ? prior.title : (fallbackCard?.title ?? ""),
          content: prior?.content.trim() ? prior.content : (fallbackCard?.content ?? ""),
        });
      };
      if (delivered) {
        const cards = this.service.store.getCardsMap([...delivered.keys()]);
        for (const [id, { version, digest }] of delivered) {
          const card = cards.get(id);
          const reason = blocked.has(id)
            ? "Blocked in this session"
            : !card
              ? "Deleted"
              : card.status === "archived"
                ? "Archived"
                : card.status === "superseded"
                  ? "Superseded"
                  : card.projectScope && card.projectScope !== projectId
                    ? "Outside this project"
                    : settings.layout === "off"
                      ? "Recall disabled"
                      : "";
          if (reason) {
            const matchingCard =
              card && card.version === version && revision(card).digest === digest
                ? card
                : undefined;
            revoke(id, version, reason, matchingCard);
          } else if (
            card &&
            (card.version < version ||
              (card.version === version && revision(card).digest !== digest))
          ) {
            revoke(id, version, "Replaced in library");
            if (changes.has(id)) delivered.delete(id);
          } else if (card && card.version !== version) updates.push([card, version]);
        }
      }
      if (settings.layout !== "off") {
        for (const [card, version] of updates) {
          if (include(card, false, "Edited") !== "included")
            revoke(card.id, version, "Replacement omitted", card);
        }
        // Determine Core membership before delta filtering so a warm turn
        // cannot silently promote overflow cards into a second Core.
        const core = delivered
          ? projectCore(this.core(blocked, projectId), true).delivered
          : this.core(blocked, projectId);
        for (const card of core)
          if (!delivered?.has(card.id)) include(card, true, "Always-on Core");
        if (select) {
          const omit = new Set(delivered?.keys());
          for (const id of omit) evidence.exclusions.set(id, "delivered");
          // Reserve the still-valid portion of the cold slate before reclaiming
          // redundant slots. An expensive runner-up cannot evict a survivor.
          // Only fresh cards participate in the refill's MMR comparisons.
          const retain = omit.size
            ? select({ accept: trial() })
                .hits.filter((hit) => !omit.has(hit.card.id))
                .map((hit) => hit.card.id)
            : [];
          select({
            omit,
            retain,
            accept: (card, views) => {
              if (blocked.has(card.id)) {
                skipped(card, "Blocked in this session");
                return false;
              }
              return (
                include(
                  card,
                  false,
                  views.includes("last_user_turn")
                    ? "Matches the latest message"
                    : "Matches recent messages",
                ) === "included"
              );
            },
          });
        }
      }
      if (parts.revoked) {
        if (parts.core) parts.core = parts.revoked + parts.core;
        else parts.relevant = parts.revoked + parts.relevant;
      }
      const previous = turns[0];
      for (const prior of delivered || previous?.stateful ? [] : (previous?.entries ?? [])) {
        if (
          prior.action !== "injected" ||
          turn.entries.some(
            (e) =>
              e.action === "injected" && e.cardId === prior.cardId && e.version === prior.version,
          )
        )
          continue;
        const now = this.service.store.getCard(prior.cardId);
        const reason = blocked.has(prior.cardId)
          ? "Blocked in this session"
          : !now
            ? "Deleted"
            : now.status === "archived"
              ? "Archived"
              : now.status === "superseded"
                ? "Superseded"
                : now.version !== prior.version
                  ? "Edited"
                  : "";
        if (reason) {
          turn.entries = turn.entries.filter(
            (e) => e.cardId !== prior.cardId || e.version !== prior.version,
          );
          // Retire the old revision before folding its replacement by ID.
          turn.entries.unshift({ ...prior, action: "revoked", reason });
        }
      }
      if (settings.layout === "prefix" || settings.layout === "tail") {
        result[settings.layout] = [parts.core, parts.relevant].filter(Boolean).join("\n\n");
      } else {
        result.prefix = parts.core;
        result.tail = parts.relevant;
      }
      this.service.store.observations.decision(
        turn,
        evidence,
        settings,
        availableTokens,
        workspaceId,
        agentId,
        projectId,
        epoch,
        messageId,
      );
      return result;
    };
    if (settings.layout === "off") return allocate();
    return retrieveCandidates(
      this.service.store,
      this.service.embedder,
      settings,
      {
        lastUserTurn: recentTurns.at(-1) ?? "",
        recentTurns,
        sessionBlockedIds: state.memoryBlockedIds,
      },
      {
        projectId: projectId ?? null,
        evidence,
        usageContext: {
          role: "embed_query",
          scope: `${workspaceId}:${agentId}`,
          workspaceId,
          turnId: turn.id,
        },
        // Share one budget across query views. Leave room inside Pi's 2500 ms
        // panel request for lexical ranking, Core and the bridge round trip.
        vectorDeadline: AbortSignal.timeout(
          this.service.embedder.getStatusSync?.().mode === "openai-compatible" ? 1800 : 1000,
        ),
        onVectorTime: (ms) => {
          turn.vectorMs = ms;
        },
        vectorMemo,
        onVectorFallback: (reason) => {
          turn.vectorFallback = reason;
        },
      },
      allocate,
    );
  }
}
