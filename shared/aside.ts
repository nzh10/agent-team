export type ReadOnlyEnforcement = "hard" | "advisory";

export type AsideContextMode = "fresh" | "fork";

export interface AsideForkOrigin {
  workspaceId: string;
  agentId: string;
  messageId: string;
}

export interface AsideAnchorSnapshot {
  messageId: string;
  // The anchored reply's author; only that agent may be forked. Absent for
  // user/system anchors, which nobody can fork.
  agentId?: string;
  author: string;
  content: string;
  replyToContent?: string;
  images?: Array<{ name: string; url: string }>;
  replyToImages?: Array<{ name: string; url: string }>;
}

export interface AsideAdvisorMeta {
  agentId: string;
  presetName?: string;
  readOnlyEnforcement: ReadOnlyEnforcement;
  contextMode?: AsideContextMode;
  forkedFrom?: AsideForkOrigin;
  carriedFromAsideId?: string;
  carriedFromMessageId?: string;
  carriedTimestamp?: number;
}

export interface AsidePromotion {
  agentId: string;
  agentName: string;
  agentAvatar: string;
  agentColor?: string;
  promotedAt: number;
}

export interface AsideAdvisorLastReply {
  messageId: string;
  agentId: string;
  agentName: string;
  model: string;
  agentAvatar?: string;
  agentColor?: string;
  timestamp: number;
  preview: string;
}

export interface AsideState {
  parentWorkspaceId: string;
  anchorMessageId: string;
  anchor: AsideAnchorSnapshot;
  advisors: Record<string, AsideAdvisorMeta>;
  promoted?: AsidePromotion;
  summary?: Pick<
    AsideInfo,
    "turnCount" | "latestPreview" | "lastReplyByAdvisor" | "lastReplyByModel"
  >;
}

export interface AsideInfo extends AsideState {
  turnCount: number;
  latestPreview: string;
  advisoryReadOnly: boolean;
  lastReplyByAdvisor: Record<string, AsideAdvisorLastReply>;
  lastReplyByModel: Record<string, AsideAdvisorLastReply>;
}

export interface AsideMessageMeta {
  fanout: string;
  index: number;
  included: string[];
}

export interface AsideDividerMeta {
  kind: "parallel" | "joined";
  advisorNames: string[];
  advisorIds: string[];
  priorCount?: number;
}

export interface AsideQuoteSource {
  workspaceId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  agentModel?: string;
  agentAvatar?: string;
  agentColor?: string;
  content: string;
  contextMode?: AsideContextMode;
  forkedFromAgentId?: string;
  asked?: string;
  unloaded?: boolean;
}

export interface AsideForwardRefSource {
  agentName: string;
  agentAvatar?: string;
  messageId: string;
  contextMode?: AsideContextMode;
}

export interface AgentHandoffSeed {
  asideId: string;
  text: string;
  turnCount: number;
}

export interface AsideAdvisorSpec {
  name: string;
  model: string;
  avatar: string;
  color: string;
  effort?: string;
  account?: string;
  carryForward?: boolean;
  contextMode?: AsideContextMode;
}

export interface AsideGuestPersona {
  name: string;
  avatar: string;
  color: string;
}

export const ASIDE_GUEST_LIMIT = 3;

export const ASIDE_GUEST_POOL: readonly AsideGuestPersona[] = [
  { name: "Indomitable", avatar: "avatars/Indomitable.jpg", color: "#34D399" },
  { name: "Denia", avatar: "avatars/Denia.jpg", color: "#FBBF24" },
  { name: "Sigrika", avatar: "avatars/Sigrika.jpg", color: "#FB7185" },
] as const;

export interface AsidePersonaPreset {
  name: string;
  avatar: string;
  color: string;
  model?: string;
  effort?: string;
}

export interface AsideParentAgent {
  id?: string;
  name: string;
  model: string;
  avatar: string;
  color: string;
  isDefault?: boolean;
}

/**
 * Identify the single optional primary/lead model for a parent workspace
 * (0 or 1 seat in an aside, outside the 3-advisor non-primary cap).
 */
export function asidePrimaryModelId(
  parentAgents?: readonly AsideParentAgent[],
  preferredParentAgentId?: string,
): string | undefined {
  if (!parentAgents?.length) return undefined;
  const primary =
    (preferredParentAgentId
      ? parentAgents.find((a) => a.id === preferredParentAgentId)
      : undefined) ??
    parentAgents.find((a) => a.isDefault) ??
    parentAgents[0];
  return primary?.model?.trim() || undefined;
}

/**
 * Count how many seated/picked models occupy non-primary advisor slots (max 3).
 * At most one advisor on `primaryModelId` fills the optional 0/1 primary/lead
 * seat; every other advisor shares the 3-seat cap so unmapped guests never
 * exceed the 3 prepared guest avatars.
 */
export function countAsideOtherAdvisors(
  models: readonly string[],
  primaryModelId?: string,
): { otherCount: number; hasPrimary: boolean } {
  let hasPrimary = false;
  let otherCount = 0;
  for (const raw of models) {
    const model = raw.trim();
    if (!model) continue;
    if (primaryModelId && !hasPrimary && model === primaryModelId) {
      hasPrimary = true;
    } else {
      otherCount += 1;
    }
  }
  return { otherCount, hasPrimary };
}

export function isAsideModelCapped(opts: {
  modelId: string;
  currentModels: readonly string[];
  primaryModelId?: string;
}): boolean {
  const model = opts.modelId.trim();
  const { otherCount, hasPrimary } = countAsideOtherAdvisors(
    opts.currentModels,
    opts.primaryModelId,
  );
  if (opts.primaryModelId && !hasPrimary && model === opts.primaryModelId) {
    return false;
  }
  return otherCount >= ASIDE_GUEST_LIMIT;
}

export interface ResolvedAsidePersona {
  name: string;
  avatar: string;
  color: string;
  defaultEffort?: string;
  source: "parent" | "preset" | "guest";
}

export type AsidePersonaResolution =
  { kind: "resolved"; persona: ResolvedAsidePersona } | { kind: "exhausted"; limit: number };

function stableHash(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function isAsideGuestName(name: string): boolean {
  const key = name.trim().toLowerCase();
  return ASIDE_GUEST_POOL.some((g) => g.name.toLowerCase() === key);
}

function guestPoolState(opts: {
  parentAgents?: readonly Pick<AsideParentAgent, "name">[];
  presets: readonly Pick<AsidePersonaPreset, "name">[];
  taken: ReadonlySet<string>;
}) {
  const reservedNames = new Set<string>();
  for (const a of opts.parentAgents ?? []) {
    const k = a.name.trim().toLowerCase();
    if (k) reservedNames.add(k);
  }
  for (const p of opts.presets) {
    const k = p.name.trim().toLowerCase();
    if (k) reservedNames.add(k);
  }
  const pool = ASIDE_GUEST_POOL.filter((g) => !reservedNames.has(g.name.toLowerCase()));
  const available = pool.filter((g) => !opts.taken.has(g.name.toLowerCase()));
  return { pool, available };
}

/**
 * Deterministic, single-source-of-truth advisor identity resolver for an aside:
 * 0. Enforce the aside cap: optional 0/1 primary/lead model + up to 3 other
 *    advisors (`ASIDE_GUEST_LIMIT`).
 * 1. Follow a parent-session agent running `modelId`.
 * 2. Follow a configured preset explicitly bound to `modelId` (unless its name is
 *    claimed by a parent agent on a different model or already taken in this aside).
 * 3. Otherwise allocate from the 3-entry guest pool (stable across asides
 *    in the same parent via `priorHint` or a deterministic model hash), falling
 *    back to a numbered Advisor persona only if user presets claimed guest names.
 */
export function resolveAsidePersona(opts: {
  modelId: string;
  parentAgents?: readonly AsideParentAgent[];
  // Fork creation only: the anchored reply's author wins over any other
  // parent agent running the same model.
  preferredParentAgentId?: string;
  presets: readonly AsidePersonaPreset[];
  usedNames: ReadonlySet<string>;
  priorHint?: Pick<AsideAdvisorLastReply, "agentName" | "agentAvatar" | "agentColor">;
  currentModels?: readonly string[];
}): AsidePersonaResolution {
  const {
    modelId,
    parentAgents = [],
    preferredParentAgentId,
    presets,
    usedNames,
    priorHint,
    currentModels,
  } = opts;
  const primaryModelId = asidePrimaryModelId(parentAgents, preferredParentAgentId);
  if (
    currentModels !== undefined &&
    isAsideModelCapped({ modelId, currentModels, primaryModelId })
  ) {
    return { kind: "exhausted", limit: ASIDE_GUEST_LIMIT };
  }
  const taken = new Set([...usedNames].map((n) => n.trim().toLowerCase()).filter(Boolean));
  const modelPresetEffort = presets.find((p) => p.model === modelId && p.effort)?.effort;

  const parentMatch =
    (preferredParentAgentId
      ? parentAgents.find(
          (a) =>
            a.id === preferredParentAgentId &&
            a.model === modelId &&
            !taken.has(a.name.trim().toLowerCase()),
        )
      : undefined) ??
    parentAgents.find((a) => a.model === modelId && !taken.has(a.name.trim().toLowerCase()));
  if (parentMatch) {
    return {
      kind: "resolved",
      persona: {
        name: parentMatch.name,
        avatar: parentMatch.avatar,
        color: parentMatch.color,
        ...(modelPresetEffort !== undefined ? { defaultEffort: modelPresetEffort } : {}),
        source: "parent",
      },
    };
  }

  const parentNamesOnOtherModels = new Set(
    parentAgents
      .filter((a) => a.model !== modelId)
      .map((a) => a.name.trim().toLowerCase())
      .filter(Boolean),
  );
  const boundPreset = presets.find((p) => {
    if (p.model !== modelId) return false;
    const key = p.name.trim().toLowerCase();
    return Boolean(key) && !taken.has(key) && !parentNamesOnOtherModels.has(key);
  });
  if (boundPreset) {
    return {
      kind: "resolved",
      persona: {
        name: boundPreset.name,
        avatar: boundPreset.avatar,
        color: boundPreset.color,
        ...(boundPreset.effort !== undefined ? { defaultEffort: boundPreset.effort } : {}),
        source: "preset",
      },
    };
  }

  const { pool, available } = guestPoolState({
    parentAgents,
    presets,
    taken,
  });

  const priorName = priorHint?.agentName?.trim().toLowerCase();
  const priorGuest = priorName
    ? available.find((g) => g.name.toLowerCase() === priorName)
    : undefined;
  if (priorGuest) {
    return {
      kind: "resolved",
      persona: {
        name: priorGuest.name,
        avatar: priorGuest.avatar,
        color: priorGuest.color,
        source: "guest",
      },
    };
  }

  if (pool.length > 0) {
    const start = stableHash(modelId) % pool.length;
    for (let offset = 0; offset < pool.length; offset++) {
      const candidate = pool[(start + offset) % pool.length];
      if (!taken.has(candidate.name.toLowerCase())) {
        return {
          kind: "resolved",
          persona: {
            name: candidate.name,
            avatar: candidate.avatar,
            color: candidate.color,
            source: "guest",
          },
        };
      }
    }
  }

  let n = 1;
  while (taken.has(`advisor ${n}`)) n += 1;
  return {
    kind: "resolved",
    persona: {
      name: `Advisor ${n}`,
      avatar: "A",
      color: "#94A3B8",
      source: "guest",
    },
  };
}

export const INTERRUPTED_REPLY_MARKER = "*\\[interrupted\\]*";

export function isInterruptedReplyContent(content: string): boolean {
  return content.trimEnd().endsWith(INTERRUPTED_REPLY_MARKER);
}

export function hasAssistantTurnEvidence(msg: {
  content: string;
  events?: ReadonlyArray<{ kind: string }>;
}): boolean {
  if (msg.content.trim().length > 0) return true;
  return Boolean(msg.events?.some((e) => e.kind === "thinking" || e.kind === "tool_use"));
}

export function isForkableAnchorReply(msg: {
  kind: string;
  status?: string;
  localCommand?: boolean;
  content: string;
  events?: ReadonlyArray<{ kind: string }>;
}): boolean {
  return (
    msg.kind === "agent" &&
    msg.status === "done" &&
    !msg.localCommand &&
    !isInterruptedReplyContent(msg.content) &&
    hasAssistantTurnEvidence(msg)
  );
}

export const READ_ONLY_PI_TOOLS = ["read", "grep", "find", "ls"] as const;

export const READ_ONLY_ADVISOR_INSTRUCTIONS = [
  "You are participating in a strictly read-only Message-Anchored Aside review room.",
  "Do NOT modify, create, or delete files, do NOT run mutating commands, and do NOT spawn writable subagents.",
  "Inspect the repository read-only as needed and give concise, grounded feedback.",
].join(" ");

export function isAdvisoryReadOnlyModel(model?: string): boolean {
  return typeof model === "string" && model.startsWith("antigravity-acp/");
}

export function readOnlyEnforcementFor(model?: string): ReadOnlyEnforcement {
  return isAdvisoryReadOnlyModel(model) ? "advisory" : "hard";
}

export function clipAsidePreview(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, Math.max(1, max - 1)) + "…";
}

export interface FormatAsideQuoteOptions {
  anchorPreview: string;
  anchorAuthor?: string;
  anchorStale?: boolean;
  sources: readonly AsideQuoteSource[];
  recipient: { id: string; name: string; model?: string };
  userText: string;
}

export function formatAsideQuotePrompt(opts: FormatAsideQuoteOptions): string {
  const { anchorPreview, anchorAuthor, anchorStale, sources, recipient, userText } = opts;
  const preview = clipAsidePreview(anchorPreview, 80);
  const author = anchorAuthor?.trim();
  const header = author
    ? `[Read-only aside on ${author}'s message "${preview}"]`
    : preview
      ? `[Read-only aside on message "${preview}"]`
      : "[Read-only aside]";

  const lines: string[] = [header];
  if (anchorStale) {
    lines.push(
      "(The main thread has continued since that message; reconcile with current context and repo state.)",
    );
  }

  let prevAsked: string | undefined;
  for (const s of sources) {
    let sourceHeader: string;
    if (s.unloaded) {
      sourceHeader = "— aside advisor (read-only aside; excerpt):";
    } else if (s.contextMode === "fork") {
      if (s.forkedFromAgentId && s.forkedFromAgentId === recipient.id) {
        sourceHeader = `— ${s.agentName} (a read-only branch of YOU, forked at that message; separate session):`;
      } else {
        sourceHeader = `— ${s.agentName} (read-only branch of ${s.agentName} forked at that message):`;
      }
    } else if (s.agentName === recipient.name) {
      const sameModel = Boolean(
        s.agentModel && recipient.model && s.agentModel === recipient.model,
      );
      sourceHeader = `— ${s.agentName} (separate fresh read-only advisor using your ${sameModel ? "name/model" : "name"}; no memory of this thread):`;
    } else {
      sourceHeader = `— ${s.agentName} (fresh read-only advisor; saw only the anchored message and this aside):`;
    }
    lines.push(sourceHeader);
    const asked = s.unloaded ? undefined : s.asked?.trim();
    if (asked && asked !== prevAsked) {
      lines.push(`  Asked: "${asked}"`);
    }
    prevAsked = asked || undefined;
    lines.push(s.content.trim());
  }

  const body = lines.join("\n");
  const trimmed = userText.trim();
  return trimmed ? `${body}\n\n${trimmed}` : body;
}

export interface AsideSummaryMessage {
  id: string;
  kind: "user" | "agent" | "system";
  agentId: string | null;
  queuedFor?: string;
  replyTo?: string;
  content: string;
  timestamp: number;
  status: string;
  localCommand?: boolean;
  aside?: AsideMessageMeta;
  asideDivider?: AsideDividerMeta;
}

export interface AsideSummaryAgent {
  id: string;
  name: string;
  model?: string;
  avatar?: string;
  color?: string;
  isDefault?: boolean;
}

/** Single truth for an aside advisor reply eligible for hints, carry-forward, quotes, peer context, and handoff. */
export function isAcceptedAsideReply(
  m: Pick<AsideSummaryMessage, "kind" | "status" | "content">,
): boolean {
  return m.kind === "agent" && m.status === "done" && m.content.trim().length > 0;
}

export function isDoneAsideReply(m: Pick<AsideSummaryMessage, "kind" | "status">): boolean {
  return m.kind === "agent" && m.status === "done";
}

export function collectAsideReplyInputMaps(
  messages: readonly Pick<AsideSummaryMessage, "kind" | "status" | "replyTo">[],
): {
  doneReplyInputIds: Set<string>;
  failedReplyInputIds: Set<string>;
} {
  const doneReplyInputIds = new Set<string>();
  const failedReplyInputIds = new Set<string>();
  for (const m of messages) {
    if (m.kind !== "agent" || !m.replyTo) continue;
    if (m.status === "done") doneReplyInputIds.add(m.replyTo);
    else if (m.status === "error" || m.status === "outcome_unknown") {
      failedReplyInputIds.add(m.replyTo);
    }
  }
  return { doneReplyInputIds, failedReplyInputIds };
}

export function isAcceptedAsideInput(
  m: Pick<AsideSummaryMessage, "id" | "status">,
  doneReplyInputIds: ReadonlySet<string>,
  failedReplyInputIds: ReadonlySet<string>,
): boolean {
  return doneReplyInputIds.has(m.id) || (m.status === "done" && !failedReplyInputIds.has(m.id));
}

/** Single visible turn counter shared by collapsed summary, joined divider priorCount, and handoff turnCount. */
export function countAsideTurns(messages: readonly AsideSummaryMessage[]): number {
  const { doneReplyInputIds, failedReplyInputIds } = collectAsideReplyInputMaps(messages);
  let count = 0;
  for (const item of projectAsideDisplayItems(messages)) {
    if (item.kind === "user") {
      if (
        item.inputs.some((inp) => isAcceptedAsideInput(inp, doneReplyInputIds, failedReplyInputIds))
      ) {
        count += 1;
      }
    } else if (item.kind === "agent") {
      if (isDoneAsideReply(item.message)) count += 1;
    }
  }
  return count;
}

const MENTION_BOUNDARY = /^$|[\s.,，。：:;；!?！？]/;

export function extractAsideMentions(
  content: string,
  knownNames: readonly string[] = [],
): string[] {
  const sortedKnown = [
    ...new Set(knownNames.map((n) => n.trim()).filter((n) => n.includes(" "))),
  ].sort((a, b) => b.length - a.length);
  const names: string[] = [];
  const regex = /(?:^|\s)@/g;
  for (const match of content.matchAll(regex)) {
    const start = (match.index ?? 0) + match[0].length;
    const rest = content.slice(start);
    const restLower = rest.toLowerCase();
    const multiWord = sortedKnown.find((name) => {
      const lower = name.toLowerCase();
      return (
        restLower.startsWith(lower) &&
        MENTION_BOUNDARY.test(rest.slice(name.length, name.length + 1))
      );
    });
    if (multiWord) {
      names.push(multiWord);
      continue;
    }
    const token = rest.match(/^(\S+)/)?.[1]?.trim();
    if (token) names.push(token);
  }
  return names;
}

/**
 * Single default-target rule shared by AsideHub routing and ChatComposer hints:
 * walks backward over replies, targeted inputs, and `joined` dividers so inviting
 * a new advisor immediately routes the next message to them.
 */
export function defaultAsideTargetId(
  messages: readonly Pick<AsideSummaryMessage, "kind" | "agentId" | "queuedFor" | "asideDivider">[],
  agents: readonly Pick<AsideSummaryAgent, "id" | "isDefault">[],
): string | undefined {
  const agentIds = new Set(agents.map((a) => a.id));
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.asideDivider?.kind === "joined") {
      for (let j = m.asideDivider.advisorIds.length - 1; j >= 0; j--) {
        const id = m.asideDivider.advisorIds[j];
        if (id && agentIds.has(id)) return id;
      }
      continue;
    }
    const id = m.kind === "agent" ? m.agentId : m.kind === "user" ? m.queuedFor : undefined;
    if (id && agentIds.has(id)) return id;
  }
  return agents.find((a) => a.isDefault)?.id ?? agents[0]?.id;
}

/**
 * Counts accepted visible turns (user fanout groups + done agent replies, excluding
 * system dividers, local commands, and failed turns), finds the latest preview text,
 * and maps each advisor name and modelId to its latest done non-empty reply.
 */
export function computeAsideSummary(
  messages: readonly AsideSummaryMessage[],
  agents: readonly AsideSummaryAgent[],
): Pick<AsideInfo, "turnCount" | "latestPreview" | "lastReplyByAdvisor" | "lastReplyByModel"> {
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const turnCount = countAsideTurns(messages);
  let latestAgentPreview = "";
  let latestFallbackPreview = "";
  const lastReplyByAdvisor: Record<string, AsideAdvisorLastReply> = {};
  const lastReplyByModel: Record<string, AsideAdvisorLastReply> = {};

  for (const m of messages) {
    if (m.kind === "system" || m.asideDivider || m.localCommand) continue;
    if (m.kind === "user") {
      if (m.content.trim()) latestFallbackPreview = clipAsidePreview(m.content);
      continue;
    }
    if (m.kind === "agent") {
      if (isAcceptedAsideReply(m)) {
        latestAgentPreview = clipAsidePreview(m.content);
        if (m.agentId) {
          const agent = agentById.get(m.agentId);
          if (agent) {
            const entry: AsideAdvisorLastReply = {
              messageId: m.id,
              agentId: m.agentId,
              agentName: agent.name,
              model: agent.model ?? "",
              ...(agent.avatar !== undefined ? { agentAvatar: agent.avatar } : undefined),
              ...(agent.color !== undefined ? { agentColor: agent.color } : undefined),
              timestamp: m.timestamp,
              preview: clipAsidePreview(m.content, 120),
            };
            lastReplyByAdvisor[agent.name] = entry;
            if (agent.model) {
              lastReplyByModel[agent.model] = entry;
            }
          }
        }
      } else if (m.status === "streaming" && m.content.trim()) {
        latestFallbackPreview = clipAsidePreview(m.content);
      }
    }
  }

  return {
    turnCount,
    latestPreview: latestAgentPreview || latestFallbackPreview,
    lastReplyByAdvisor,
    lastReplyByModel,
  };
}

export type AsideDisplayItem<M> =
  | { kind: "divider"; id: string; message: M; divider: AsideDividerMeta }
  | { kind: "user"; id: string; fanout?: string; primary: M; inputs: M[] }
  | { kind: "agent"; id: string; message: M; fanout?: string; fanoutIndex?: number };

export interface AsideDisplayableMessage {
  id: string;
  kind: "user" | "agent" | "system";
  replyTo?: string;
  localCommand?: boolean;
  aside?: AsideMessageMeta;
  asideDivider?: AsideDividerMeta;
}

/**
 * Pure projection of persisted aside messages into chronological display items:
 * - Collapses user rows sharing the same `aside.fanout` into one visible `You` turn.
 * - Pins agent replies belonging to a `fanout` group in deterministic `aside.index`
 *   (selection/start) order immediately following their fanout `You` turn (and before
 *   any subsequent fanout/user turn or divider), so streaming and reconnect always
 *   show the exact same order regardless of which advisor finishes first.
 */
export function projectAsideDisplayItems<M extends AsideDisplayableMessage>(
  messages: readonly M[],
): AsideDisplayItem<M>[] {
  const inputById = new Map<string, M>();
  const fanoutInputs = new Map<string, M[]>();
  for (const m of messages) {
    if (m.kind === "user") {
      inputById.set(m.id, m);
      const fanout = m.aside?.fanout;
      if (fanout) {
        const list = fanoutInputs.get(fanout) ?? [];
        list.push(m);
        fanoutInputs.set(fanout, list);
      }
    }
  }
  for (const list of fanoutInputs.values()) {
    list.sort((a, b) => (a.aside?.index ?? 0) - (b.aside?.index ?? 0));
  }

  // Group replies by fanout id so they render immediately after their fanout user turn
  // in deterministic start/selection order.
  const fanoutReplies = new Map<string, Array<{ message: M; index: number; seq: number }>>();
  const claimedReplyIds = new Set<string>();
  messages.forEach((m, seq) => {
    if (m.kind !== "agent" || !m.replyTo) return;
    const input = inputById.get(m.replyTo);
    const fanout = input?.aside?.fanout;
    if (!fanout) return;
    claimedReplyIds.add(m.id);
    const list = fanoutReplies.get(fanout) ?? [];
    list.push({ message: m, index: input.aside?.index ?? 0, seq });
    fanoutReplies.set(fanout, list);
  });
  for (const list of fanoutReplies.values()) {
    list.sort((a, b) => a.index - b.index || a.seq - b.seq);
  }

  const emittedFanouts = new Set<string>();
  const items: AsideDisplayItem<M>[] = [];

  for (const m of messages) {
    if (m.asideDivider) {
      items.push({ kind: "divider", id: m.id, message: m, divider: m.asideDivider });
      continue;
    }
    if (m.kind === "system" || m.localCommand) continue;
    if (m.kind === "user") {
      const fanout = m.aside?.fanout;
      if (fanout) {
        if (emittedFanouts.has(fanout)) continue;
        emittedFanouts.add(fanout);
        const inputs = fanoutInputs.get(fanout) ?? [m];
        items.push({ kind: "user", id: inputs[0].id, fanout, primary: inputs[0], inputs });
        const replies = fanoutReplies.get(fanout) ?? [];
        for (const r of replies) {
          items.push({
            kind: "agent",
            id: r.message.id,
            message: r.message,
            fanout,
            fanoutIndex: r.index,
          });
        }
      } else {
        items.push({ kind: "user", id: m.id, primary: m, inputs: [m] });
      }
      continue;
    }
    if (m.kind === "agent") {
      if (claimedReplyIds.has(m.id)) continue;
      items.push({ kind: "agent", id: m.id, message: m });
    }
  }

  return items;
}
