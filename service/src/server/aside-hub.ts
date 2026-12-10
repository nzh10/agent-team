import * as fs from "node:fs";
import * as path from "node:path";
import {
  countAsideTurns,
  defaultAsideTargetId,
  extractAsideMentions,
  hasAssistantTurnEvidence,
  isAcceptedAsideReply,
  isAsideGuestName,
  isForkableAnchorReply,
  isInterruptedReplyContent,
  readOnlyEnforcementFor,
  resolveAsidePersona,
  type AsideAdvisorSpec,
  type AsideAnchorSnapshot,
  type AsideForkOrigin,
} from "../../../shared/aside";
import { catalogMatch, sharedGeminiSlug, shortModel } from "../../../shared/models";
import type { AppConfig } from "../config/config";
import {
  AGENT_PRESETS,
  MODEL_OPTIONS,
  backendForModel,
  effortLevelsForModel,
  type AgentPreset,
  type ModelOption,
} from "../config/presets";
import { prepareSessionAttachments, type AttachedImage } from "../session/handle";
import {
  createPiBranchedSession,
  entriesStrict,
  resolvePiForkLeaf,
  type NativeSession,
} from "../session/pi-storage";
import { resolveInstanceDir, yaatLayout } from "../storage/layout";
import type { HostRegistry } from "../session/host";
import type { PromptEnvelope } from "../session/types";
import type { SessionConfig } from "../session/types";
import {
  buildAsidePrompt,
  formatAsideTranscriptForHandoff,
  hasAcceptedAsideTurn,
} from "../workspace/aside-context";
import { genId } from "../workspace/dispatcher";
import type { HistoryResidency } from "../workspace/history-residency";
import type {
  AgentEntry,
  AgentInfo,
  ForwardRef,
  Message,
  MessageQuote,
  WorkspaceInfo,
} from "../workspace/types";
import { isRetryPending } from "../workspace/types";
import { originLabel, Workspace, type WorkspaceCallbacks } from "../workspace/workspace";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WsClientHub } from "./ws-hub";

const UNSETTLED_STATUSES = new Set(["streaming", "starting", "dispatching", "queued"]);

export interface AsideHubDeps {
  baseDir: string;
  uploadsDir: string;
  registry: WorkspaceRegistry;
  config: () => AppConfig;
  piConfig: () => Partial<SessionConfig>;
  models: () => ModelOption[];
  hostRegistry: HostRegistry;
  residency: HistoryResidency;
  wsHub: WsClientHub;
  isProjectSealed: (w: Workspace) => boolean;
  toolsFor: (w: Workspace) => ReturnType<import("../project/manager").ProjectManager["toolsFor"]>;
  makeCallbacks: (id: string) => WorkspaceCallbacks;
  listInfo: (w: Workspace) => WorkspaceInfo;
  unarchiveWorkspace: (w: Workspace) => boolean;
  onPromotedAgentAdded: (parent: Workspace, agent: AgentInfo) => void;
  cancelRetries: (w: Workspace) => void;
  clearRuntimeCaches: (w: Workspace) => void;
}

export interface PriorAdvisorReply {
  asideId: string;
  messageId: string;
  content: string;
  timestamp: number;
}

interface DetachedAdvisor {
  id: string;
  file?: string;
  session: AgentEntry["session"];
}

function anchorSnapshot(parent: Workspace, msg: Message): AsideAnchorSnapshot {
  let author = "System";
  if (msg.kind === "user") {
    author = msg.from ? originLabel(msg.from) : "You";
  } else if (msg.kind === "agent") {
    author = (msg.agentId && parent.agents.get(msg.agentId)?.info.name) || "Agent";
  }
  const replyTo = msg.replyTo ? parent.findMessage(msg.replyTo) : undefined;
  const images = msg.images?.length
    ? msg.images.map(({ name, url }) => ({ name, url }))
    : undefined;
  const replyToImages = replyTo?.images?.length
    ? replyTo.images.map(({ name, url }) => ({ name, url }))
    : undefined;
  return {
    messageId: msg.id,
    ...(msg.kind === "agent" && msg.agentId ? { agentId: msg.agentId } : undefined),
    author,
    content: msg.content,
    ...(replyTo?.content ? { replyToContent: replyTo.content } : undefined),
    ...(images ? { images } : undefined),
    ...(replyToImages ? { replyToImages } : undefined),
  };
}

function findAdvisorByName(aside: Workspace, name: string): AgentEntry | undefined {
  const needle = name.trim().toLowerCase();
  if (!needle) return undefined;
  for (const entry of aside.agents.values()) {
    const meta = aside.aside?.advisors[entry.info.id];
    if (
      entry.info.name.trim().toLowerCase() === needle ||
      meta?.presetName?.trim().toLowerCase() === needle
    ) {
      return entry;
    }
  }
  return undefined;
}

function findAdvisorByModel(aside: Workspace, modelId: string): AgentEntry | undefined {
  const needle = modelId.trim();
  if (!needle) return undefined;
  for (const entry of aside.agents.values()) {
    if (entry.info.model.trim() === needle) return entry;
  }
  return undefined;
}

function uniquePresets(presets: readonly AgentPreset[]): AgentPreset[] {
  const out: AgentPreset[] = [];
  const seen = new Set<string>();
  for (const p of presets) {
    const key = p.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

export function matchParticipantModelMention(
  candidate: string,
  participantModels: readonly string[],
): string | undefined {
  const needle = candidate.trim().toLowerCase();
  if (!needle || !participantModels.length) return undefined;

  const exact = participantModels.find((id) => id.toLowerCase() === needle);
  if (exact) return exact;

  if (sharedGeminiSlug(needle)) {
    const matched = catalogMatch(participantModels, needle);
    if (matched) return matched;
  }
  // A short @mention still identifies one model when Pi advertises both pool aliases.
  const unique = (matches: string[]) =>
    new Set(matches.map((id) => sharedGeminiSlug(id) ?? id)).size === 1 ? matches[0] : undefined;
  const shortMatches = participantModels.filter((id) => shortModel(id).toLowerCase() === needle);
  const short = unique(shortMatches);
  if (short) return short;

  const hyphenMatches = participantModels.filter(
    (id) => shortModel(id).toLowerCase().replace(/\s+/g, "-") === needle,
  );
  const hyphen = unique(hyphenMatches);
  if (hyphen) return hyphen;

  const segmentSuffixMatches = participantModels.filter((id) => {
    const lower = id.toLowerCase();
    const hyphen = shortModel(id).toLowerCase().replace(/\s+/g, "-");
    return (
      lower.endsWith(`/${needle}`) || lower.endsWith(`-${needle}`) || hyphen.endsWith(`-${needle}`)
    );
  });
  return unique(segmentSuffixMatches);
}

export class AsideHub {
  constructor(private readonly deps: AsideHubDeps) {}

  findByAnchor(parentWorkspaceId: string, anchorMessageId: string): Workspace | undefined {
    return this.deps.registry.findAsideByAnchor(parentWorkspaceId, anchorMessageId);
  }

  childrenOf(parentWorkspaceId: string): Workspace[] {
    return this.deps.registry.childrenOf(parentWorkspaceId);
  }

  private assertValidSpecEffort(spec: AsideAdvisorSpec): void {
    if (
      spec.effort &&
      effortLevelsForModel(spec.model, this.deps.models())?.includes(spec.effort) === false
    )
      throw new Error(`${spec.model} has no effort ${spec.effort}`);
  }

  private assertValidContextMode(spec: AsideAdvisorSpec): void {
    const m = spec.contextMode;
    if (m !== undefined && m !== "fresh" && m !== "fork")
      throw new Error(`Invalid aside contextMode: ${String(m)}`);
  }

  // Fail-closed: anchor author must be an idle Pi agent on the requested model
  // with a valid on-disk leaf chain for the anchored reply.
  private validateForkRequest(
    parent: Workspace,
    anchorMsg: Message,
    spec: AsideAdvisorSpec,
  ): { entry: AgentEntry; native: NativeSession; leafId: string; origin: AsideForkOrigin } {
    function fail(msg: string): never {
      throw new Error(msg);
    }
    if (anchorMsg.kind !== "agent" || !anchorMsg.agentId)
      fail("Fork aside requires an anchored agent reply; a user message cannot be forked");
    if (
      anchorMsg.status !== "done" ||
      anchorMsg.localCommand ||
      !hasAssistantTurnEvidence(anchorMsg)
    )
      fail("Fork aside requires a completed agent reply");
    if (isInterruptedReplyContent(anchorMsg.content))
      fail("Fork aside requires a completed, uninterrupted agent reply");
    const entry = parent.agents.get(anchorMsg.agentId);
    if (!entry) fail("Fork aside author not found in the parent workspace");
    const state = entry.session.getState();
    if (state.config.backend !== "pi")
      fail("Fork aside requires the anchored reply's author to be a Pi agent");
    if (spec.model.trim() !== entry.info.model)
      fail(
        `Fork aside model ${spec.model.trim()} does not match the anchored reply author's model ${entry.info.model}`,
      );
    const busy =
      entry.session.isRunning ||
      !!entry.live.currentMsg ||
      entry.dispatch.phase.kind !== "idle" ||
      isRetryPending(entry.dispatch.hold) ||
      Boolean(entry.turns.input?.stopped) ||
      (entry.session.runState !== undefined && entry.session.runState !== "idle") ||
      parent.messages.some(
        (m) =>
          (m.agentId === entry.info.id && m.status === "streaming") ||
          (m.queuedFor === entry.info.id &&
            (m.status === "queued" || m.status === "starting" || m.status === "dispatching")),
      );
    if (busy) fail("Fork aside author is busy; wait for the current turn to finish");
    if (!state.sessionId || !state.sessionFile)
      fail("Fork aside requires an active Pi session for the anchored reply author");

    const anchorIdx = parent.messages.findIndex((m) => m.id === anchorMsg.id);
    if (
      anchorIdx >= 0 &&
      parent.messages
        .slice(anchorIdx + 1)
        .some(
          (m) =>
            m.kind === "system" &&
            m.agentId === entry.info.id &&
            m.content.endsWith("context cleared"),
        )
    ) {
      fail("Fork aside anchor reply is from before context was cleared");
    }

    let lastClearIdx = -1;
    for (let i = parent.messages.length - 1; i >= 0; i--) {
      const m = parent.messages[i];
      if (
        m.kind === "system" &&
        m.agentId === entry.info.id &&
        m.content.endsWith("context cleared")
      ) {
        lastClearIdx = i;
        break;
      }
    }
    const postClearMessages = parent.messages.slice(lastClearIdx + 1);
    const sessionTurns = postClearMessages.filter(
      (m) =>
        m.kind === "agent" &&
        m.agentId === entry.info.id &&
        m.status === "done" &&
        !m.localCommand &&
        hasAssistantTurnEvidence(m),
    );
    const turnPos = sessionTurns.findIndex((m) => m.id === anchorMsg.id);
    const nextTurnTimestamp =
      turnPos >= 0 && turnPos + 1 < sessionTurns.length
        ? sessionTurns[turnPos + 1].timestamp
        : undefined;
    const forkableReplies = sessionTurns.filter(isForkableAnchorReply);
    const isEmptyAnchor = anchorMsg.content.trim().length === 0;
    const sameTextReplies = forkableReplies.filter((m) =>
      isEmptyAnchor ? m.content.trim().length === 0 : m.content === anchorMsg.content,
    );
    const anchorOrdinal = sameTextReplies.findIndex((m) => m.id === anchorMsg.id);

    const native = { id: state.sessionId, file: state.sessionFile };
    let allEntries;
    try {
      allEntries = entriesStrict(native, parent.cwd);
    } catch (error) {
      // Keep raw filesystem / JSONL path diagnostics server-side only.
      console.warn(`[aside] failed to read Pi session for ${parent.id}/${anchorMsg.id}:`, error);
      fail("Author's Pi session file is missing or unreadable");
    }
    let leafId: string;
    try {
      leafId = resolvePiForkLeaf(allEntries, anchorMsg, {
        nextTurnTimestamp,
        ...(anchorOrdinal >= 0 && {
          anchorOrdinal,
          totalMatchingReplies: sameTextReplies.length,
        }),
      });
    } catch (error) {
      fail(
        error instanceof Error
          ? error.message
          : "Fork aside anchor leaf is no longer valid in the author's Pi session",
      );
    }
    const origin = { workspaceId: parent.id, agentId: entry.info.id, messageId: anchorMsg.id };
    return { entry, native, leafId, origin };
  }

  private findLatestPriorReply(
    parentWorkspaceId: string,
    excludeAsideId: string | undefined,
    matchesAgent: (entry: AgentEntry, aside: Workspace) => boolean,
  ): PriorAdvisorReply | undefined {
    let best: PriorAdvisorReply | undefined;

    for (const aside of this.childrenOf(parentWorkspaceId)) {
      if (aside.id === excludeAsideId) continue;
      if (!this.deps.residency.load(aside)) continue;
      const matchingAgentIds = new Set<string>();
      for (const entry of aside.agents.values()) {
        if (matchesAgent(entry, aside)) {
          matchingAgentIds.add(entry.info.id);
        }
      }
      if (!matchingAgentIds.size) continue;
      for (const m of aside.messages) {
        if (m.agentId && matchingAgentIds.has(m.agentId) && isAcceptedAsideReply(m)) {
          if (!best || m.timestamp >= best.timestamp) {
            best = {
              asideId: aside.id,
              messageId: m.id,
              content: m.content,
              timestamp: m.timestamp,
            };
          }
        }
      }
    }
    return best;
  }

  priorReplyForModel(
    parentWorkspaceId: string,
    modelId: string,
    excludeAsideId?: string,
  ): PriorAdvisorReply | undefined {
    const needle = modelId.trim();
    if (!needle) return undefined;
    return this.findLatestPriorReply(
      parentWorkspaceId,
      excludeAsideId,
      (entry) => entry.info.model.trim() === needle,
    );
  }

  private matchParticipantModelMention(
    candidate: string,
    participantModels: readonly string[],
  ): string | undefined {
    return matchParticipantModelMention(candidate, participantModels);
  }

  private priorPersonaForModel(
    parentWorkspaceId: string,
    modelId: string,
    excludeAsideId?: string,
  ): AgentPreset | undefined {
    let best: { timestamp: number; preset: AgentPreset } | undefined;
    for (const child of this.childrenOf(parentWorkspaceId)) {
      if (child.id === excludeAsideId) continue;
      for (const entry of child.agents.values()) {
        if (entry.info.model !== modelId) continue;
        const ts =
          child.aside?.summary?.lastReplyByModel?.[modelId]?.timestamp ??
          child.lastActivityAt ??
          child.createdAt;
        if (!best || ts >= best.timestamp) {
          best = {
            timestamp: ts,
            preset: {
              name: entry.info.name,
              avatar: entry.info.avatar,
              color: entry.info.color,
              model: modelId,
              effort: entry.session.getState().config.effort,
            },
          };
        }
      }
    }
    return best?.preset;
  }

  private collectUsedNames(aside?: Workspace, extraUsedNames?: ReadonlySet<string>): Set<string> {
    const usedNames = new Set<string>();
    if (extraUsedNames) {
      for (const n of extraUsedNames) usedNames.add(n.trim().toLowerCase());
    }
    if (aside) {
      for (const entry of aside.agents.values()) {
        usedNames.add(entry.info.name.trim().toLowerCase());
        const presetName = aside.aside?.advisors[entry.info.id]?.presetName;
        if (presetName) usedNames.add(presetName.trim().toLowerCase());
      }
    }
    return usedNames;
  }

  private specForModel(
    parent: Workspace,
    modelId: string,
    presets: AgentPreset[],
    aside?: Workspace,
    extraUsedNames?: ReadonlySet<string>,
    extraSpecs: readonly AsideAdvisorSpec[] = [],
    preferredParentAgentId?: string,
  ): AsideAdvisorSpec {
    const deduped = uniquePresets(presets);
    const usedNames = this.collectUsedNames(aside, extraUsedNames);
    const priorPersona = this.priorPersonaForModel(parent.id, modelId, aside?.id);
    const currentModels = [
      ...(aside ? [...aside.agents.values()].map((e) => e.info.model) : []),
      ...extraSpecs.map((s) => s.model),
    ];
    const resolution = resolveAsidePersona({
      modelId,
      parentAgents: [...parent.agents.values()].map((e) => e.info),
      ...(preferredParentAgentId !== undefined ? { preferredParentAgentId } : undefined),
      presets: deduped,
      usedNames,
      priorHint: priorPersona
        ? {
            agentName: priorPersona.name,
            agentAvatar: priorPersona.avatar,
            agentColor: priorPersona.color,
          }
        : undefined,
      currentModels,
    });
    if (resolution.kind === "exhausted") {
      throw new Error(
        `Aside guest limit (${resolution.limit}) reached — start a new session for deeper discussion`,
      );
    }
    const { persona } = resolution;
    return {
      name: persona.name,
      model: modelId,
      avatar: persona.avatar,
      color: persona.color,
      ...(persona.defaultEffort !== undefined ? { effort: persona.defaultEffort } : {}),
    };
  }

  // Reserve prior guest persona per model (one owner per name); sendAside deletes on resolve.
  private priorGuestReservations(
    parent: Workspace,
    aside: Workspace | undefined,
    extraModels: readonly string[],
  ): Map<string, string> {
    const models = new Set<string>(extraModels.filter(Boolean));
    const reservations = new Map<string, string>();
    const ownedNames = new Set<string>();
    for (const model of models) {
      if (aside && findAdvisorByModel(aside, model)) continue;
      const prior = this.priorPersonaForModel(parent.id, model, aside?.id);
      if (!prior || !isAsideGuestName(prior.name)) continue;
      const key = prior.name.trim().toLowerCase();
      if (ownedNames.has(key)) continue;
      ownedNames.add(key);
      reservations.set(model, prior.name);
    }
    return reservations;
  }

  private reservedGuestNames(
    reservations: ReadonlyMap<string, string>,
    excludeModel?: string,
  ): Set<string> {
    const names = new Set<string>();
    for (const [model, name] of reservations) {
      if (model !== excludeModel) names.add(name);
    }
    return names;
  }

  private addReadOnlyAdvisor(
    aside: Workspace,
    parentWorkspaceId: string,
    spec: AsideAdvisorSpec,
  ): AgentInfo {
    this.assertValidContextMode(spec);
    const backend = backendForModel(spec.model);
    const modelPreset = MODEL_OPTIONS.find((m) => m.id === spec.model);
    const forked = spec.contextMode === "fork";
    let forkOrigin: AsideForkOrigin | undefined;
    let branched: NativeSession | undefined;
    if (forked) {
      const existing = findAdvisorByModel(aside, spec.model.trim());
      if (existing) {
        throw new Error(
          `Aside already has a ${spec.model.trim()} advisor (${existing.info.name}); fork into a new aside instead`,
        );
      }
      const parent = this.deps.registry.root(parentWorkspaceId);
      if (!parent) throw new Error("Parent workspace not found");
      if (!this.deps.residency.load(parent))
        throw new Error("Parent workspace could not be loaded");
      const anchorMsg = parent.findMessage(aside.aside!.anchorMessageId);
      if (!anchorMsg) throw new Error("Fork aside anchor message not found");
      const fork = this.validateForkRequest(parent, anchorMsg, spec);
      forkOrigin = fork.origin;
      // Branch now: the advisor's Pi session starts from this file, never fresh.
      const layout = yaatLayout(resolveInstanceDir(this.deps.baseDir, parent.cwd));
      try {
        branched = createPiBranchedSession({
          source: fork.native,
          cwd: parent.cwd,
          leafId: fork.leafId,
          targetDir: layout.piSessionDir(aside.id),
          instanceRoot: layout.root,
        });
      } catch (error) {
        console.warn(`[aside] failed to create Pi branched session for ${aside.id}:`, error);
        throw new Error("Fork aside could not create branched Pi session");
      }
    }
    const prior = forked
      ? undefined
      : spec.carryForward !== false
        ? this.priorReplyForModel(parentWorkspaceId, spec.model, aside.id)
        : undefined;
    let info: AgentInfo;
    try {
      info = aside.addAgent(
        spec.name,
        spec.model,
        spec.avatar,
        spec.color,
        {
          backend,
          effort: spec.effort ?? modelPreset?.effort,
          readOnly: true,
          ...(backend === "pi" && this.deps.piConfig()),
        },
        spec.account,
        {
          announce: false,
          ...(branched
            ? { initialSession: { sessionId: branched.id, sessionFile: branched.file } }
            : undefined),
        },
      );
    } catch (error) {
      if (branched) {
        try {
          fs.rmSync(branched.file, { force: true });
        } catch {
          /* preserve original error */
        }
      }
      throw error;
    }
    aside.aside!.advisors[info.id] = {
      agentId: info.id,
      presetName: spec.name,
      readOnlyEnforcement: readOnlyEnforcementFor(spec.model),
      ...(forked ? { contextMode: "fork" as const, forkedFrom: forkOrigin } : undefined),
      ...(prior && {
        carriedFromAsideId: prior.asideId,
        carriedFromMessageId: prior.messageId,
        carriedTimestamp: prior.timestamp,
      }),
    };
    if (this.deps.toolsFor)
      aside.agents.get(info.id)?.session.setPanelTools?.(this.deps.toolsFor(aside));
    return info;
  }

  private unarchiveAsideIfNeeded(aside: Workspace): void {
    if (!aside.isArchived) return;
    aside.archivedAt = null;
    this.deps.wsHub.broadcastUI({ type: "workspace_unarchived", workspaceId: aside.id });
  }

  // Initial (branched) session file wins over the live one.
  private sessionFileOf(entry: AgentEntry | undefined): string | undefined {
    const s = entry?.session.getState();
    return s?.config.initialSession?.sessionFile ?? s?.sessionFile ?? undefined;
  }

  // Detach synchronously before filesystem/await: snapshots and disposal events must not see rolled-back advisors.
  private detachAddedAdvisors(
    aside: Workspace,
    addedAgents: readonly AgentInfo[],
  ): DetachedAdvisor[] {
    const detached: DetachedAdvisor[] = [];
    for (let i = addedAgents.length - 1; i >= 0; i--) {
      const added = addedAgents[i];
      const entry = aside.agents.get(added.id);
      const file = this.sessionFileOf(entry);
      if (aside.aside) delete aside.aside.advisors[added.id];
      if (!entry) continue;
      entry.session.removeAllListeners();
      aside.agents.delete(added.id);
      detached.push({ id: added.id, file, session: entry.session });
    }
    return detached;
  }

  private async cleanupDetachedAdvisors(
    hostId: string,
    detached: readonly DetachedAdvisor[],
  ): Promise<void> {
    for (const { file } of detached) {
      if (!file) continue;
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* preserve original error */
      }
    }
    for (const { id, session } of detached) {
      try {
        const host = this.deps.hostRegistry.get(hostId);
        if (host) await host.destroySession(id);
        else if (session.dispose) await session.dispose();
        else session.abort();
      } catch {
        /* preserve original error */
      }
    }
  }

  private loadCarryForwardReply(
    aside: Workspace,
    agentId: string,
  ): { content: string; timestamp: number } | undefined {
    const meta = aside.aside?.advisors[agentId];
    if (!meta?.carriedFromAsideId || !meta.carriedFromMessageId) return undefined;
    if (hasAcceptedAsideTurn(aside.messages, agentId)) return undefined;
    const sourceAside = this.deps.registry.aside(meta.carriedFromAsideId);
    if (!sourceAside || !this.deps.residency.load(sourceAside)) return undefined;
    const reply = sourceAside.findMessage(meta.carriedFromMessageId);
    if (!reply || !reply.content.trim()) return undefined;
    return { content: reply.content, timestamp: reply.timestamp };
  }

  private resolveAnchorImages(aside: Workspace): AttachedImage[] {
    const anchor = aside.aside?.anchor;
    if (!anchor) return [];
    const raw = [...(anchor.replyToImages ?? []), ...(anchor.images ?? [])];
    if (!raw.length) return [];
    const seen = new Set<string>();
    const resolved: AttachedImage[] = [];
    for (const img of raw) {
      const base = path.basename(img.url);
      if (!base || base === "." || base === ".." || seen.has(base)) continue;
      const filePath = path.join(this.deps.uploadsDir, base);
      if (!fs.existsSync(filePath)) continue;
      seen.add(base);
      resolved.push({ name: img.name, url: img.url, path: filePath });
    }
    return resolved;
  }

  private resolveAsideQuote(
    parent: Workspace,
    aside: Workspace,
    quote: MessageQuote,
  ): { forwardRef: ForwardRef; quoteBlock: string; quote: MessageQuote } {
    const sourceAsideId =
      quote.asideId ||
      (quote.workspaceId && this.deps.registry.aside(quote.workspaceId)
        ? quote.workspaceId
        : undefined);
    const makePreview = (text: string) => text.slice(0, 120) + (text.length > 120 ? "..." : "");
    const authorFrom = (
      ws: Workspace | undefined,
      msg: Message | undefined,
      fallbackName: string,
      fallbackAvatar: string,
    ): { name: string; avatar: string } => {
      const agentId = msg?.agentId ?? quote.agentId;
      const agent = agentId ? ws?.agents.get(agentId)?.info : undefined;
      if (agent) return { name: agent.name, avatar: agent.avatar };
      const from = msg?.from ?? quote.from;
      if (from) return { name: originLabel(from), avatar: "◆" };
      if (agentId) return { name: fallbackName, avatar: fallbackAvatar };
      return { name: "User", avatar: "👤" };
    };

    if (sourceAsideId) {
      const sourceAside =
        sourceAsideId === aside.id ? aside : this.deps.registry.aside(sourceAsideId);
      if (sourceAside && sourceAside !== aside) this.deps.residency.load(sourceAside);
      const sourceMsg = sourceAside?.findMessage(quote.messageId);
      const content = sourceMsg?.content ?? quote.content;
      const author = authorFrom(sourceAside, sourceMsg, "Advisor", "◆");
      const anchorMessageId = sourceAside?.aside?.anchorMessageId ?? quote.anchorMessageId;
      const forwardRef: ForwardRef = {
        messageId: quote.messageId,
        workspaceId: sourceAsideId,
        asideId: sourceAsideId,
        ...(anchorMessageId ? { anchorMessageId } : undefined),
        fromAgent: author.name,
        fromAvatar: author.avatar,
        preview: makePreview(content),
      };
      const provenance =
        sourceAsideId === aside.id ? author.name : `${author.name} in another aside`;
      return {
        forwardRef,
        quoteBlock: `[Quoted from ${provenance}]:\n${content}`,
        quote: {
          ...quote,
          content,
          workspaceId: sourceAsideId,
          asideId: sourceAsideId,
          ...(anchorMessageId ? { anchorMessageId } : undefined),
        },
      };
    }

    if (!quote.workspaceId || quote.workspaceId === parent.id) {
      const sourceMsg = parent.findMessage(quote.messageId);
      const content = sourceMsg?.content ?? quote.content;
      const author = authorFrom(parent, sourceMsg, parent.name || "Agent", "◆");
      const forwardRef: ForwardRef = {
        messageId: quote.messageId,
        workspaceId: parent.id,
        fromAgent: author.name,
        fromAvatar: author.avatar,
        preview: makePreview(content),
      };
      return {
        forwardRef,
        quoteBlock: `[Quoted from ${author.name} in main session]:\n${content}`,
        quote: { ...quote, content, workspaceId: parent.id },
      };
    }

    const sourceWs = this.deps.registry.root(quote.workspaceId);
    const sourceMsg = sourceWs?.findMessage(quote.messageId);
    const content = sourceMsg?.content ?? quote.content;
    const author = authorFrom(sourceWs, sourceMsg, sourceWs?.name || "Another session", "◆");
    const forwardRef: ForwardRef = {
      messageId: quote.messageId,
      workspaceId: quote.workspaceId,
      fromAgent: author.name,
      fromAvatar: author.avatar,
      preview: makePreview(content),
    };
    return {
      forwardRef,
      quoteBlock: `[Quoted from ${author.name}]:\n${content}`,
      quote: { ...quote, content },
    };
  }

  private buildAsideDispatchPrompt(
    aside: Workspace,
    agentId: string,
    userText: string,
    excludeFanout?: string,
    quoteBlock?: string,
  ): { prompt: string; included: string[]; attachmentIds?: string[] } {
    const agentMap = new Map<string, AgentInfo>(
      [...aside.agents.entries()].map(([id, entry]) => [id, entry.info]),
    );
    const built = buildAsidePrompt({
      aside: aside.aside!,
      messages: aside.messages,
      agents: agentMap,
      targetAgentId: agentId,
      userText,
      ...(quoteBlock ? { quoteBlock } : undefined),
      carryForwardReply: this.loadCarryForwardReply(aside, agentId),
      ...(excludeFanout ? { excludeFanout } : {}),
    });
    let prompt = built.prompt;
    let attachmentIds: string[] | undefined;
    const entry = aside.agents.get(agentId);
    // Forked history already contains the anchored reply/images; don't reattach.
    const forkedAdvisor = aside.aside?.advisors[agentId]?.contextMode === "fork";
    if (entry && !forkedAdvisor && !hasAcceptedAsideTurn(aside.messages, agentId)) {
      const anchorImages = this.resolveAnchorImages(aside);
      if (anchorImages.length) {
        const prepared = prepareSessionAttachments(
          entry.session,
          anchorImages,
          this.deps.uploadsDir,
        );
        attachmentIds = prepared.attachmentIds;
        if (prepared.promptPrefix) prompt = `${prepared.promptPrefix}${prompt}`;
      }
    }
    return {
      prompt,
      included: built.included,
      ...(attachmentIds?.length ? { attachmentIds } : undefined),
    };
  }

  // Rebuild queued prompt at dispatch so anchor context survives a prior failure.
  prepareAsideDispatch(aside: Workspace, msg: Message, envelope: PromptEnvelope): PromptEnvelope {
    if (!aside.aside || !msg.aside || !msg.queuedFor || !aside.agents.has(msg.queuedFor)) {
      return envelope;
    }
    let quoteBlock: string | undefined;
    if (msg.quote) {
      const parent = this.deps.registry.parentOf(aside);
      quoteBlock = parent
        ? this.resolveAsideQuote(parent, aside, msg.quote).quoteBlock
        : `[Quoted from ${msg.forwardRef?.fromAgent ?? "message"}]:\n${msg.quote.content}`;
    } else if (msg.asideQuote) {
      quoteBlock = `[Quoted from ${msg.asideQuote.fromAgent}]:\n${msg.asideQuote.content}`;
    }
    const built = this.buildAsideDispatchPrompt(
      aside,
      msg.queuedFor,
      msg.content,
      msg.aside.fanout,
      quoteBlock,
    );
    msg.aside = { ...msg.aside, included: built.included };
    return { ...envelope, text: built.prompt, attachmentIds: built.attachmentIds };
  }

  async sendAside(params: {
    parentWorkspaceId: string;
    anchorMessageId: string;
    content: string;
    advisors?: AsideAdvisorSpec[];
    targetAgentIds?: string[];
    retryTargetsOnly?: boolean;
    quote?: MessageQuote;
    onAdmitted?: (res: {
      aside: Workspace;
      created: boolean;
      failedAgentIds?: string[];
      failedTargets?: Array<{ agentId: string; error: string }>;
    }) => void;
  }): Promise<{
    aside: Workspace;
    created: boolean;
    failedAgentIds?: string[];
    failedTargets?: Array<{ agentId: string; error: string }>;
  }> {
    const { parentWorkspaceId, anchorMessageId, content } = params;
    if (this.deps.registry.hasAside(parentWorkspaceId)) {
      throw new Error("Asides cannot be nested inside another aside");
    }
    const parent = this.deps.registry.root(parentWorkspaceId);
    if (!parent) throw new Error("Parent workspace not found");
    if (this.deps.isProjectSealed(parent)) throw new Error("Project is sealed");
    // Load without unarchiving: rejected sends must not mutate/broadcast. Unarchived only after validation.
    if (!this.deps.residency.load(parent)) throw new Error("Parent workspace could not be loaded");

    const anchorMsg = parent.findMessage(anchorMessageId);
    if (!anchorMsg) throw new Error("Anchor message not found");
    if (UNSETTLED_STATUSES.has(anchorMsg.status))
      throw new Error("Anchor message is not settled yet");

    let aside = this.findByAnchor(parentWorkspaceId, anchorMessageId);
    const created = !aside;
    if (aside) {
      if (aside.aside?.promoted) throw new Error("Aside is frozen after handoff promotion");
      if (!this.deps.residency.load(aside)) throw new Error("Aside could not be loaded");
    }

    // Retry sends only to named existing advisors; @mentions must not widen targets. Reject before mutation.
    if (params.retryTargetsOnly) {
      if (params.advisors?.length)
        throw new Error("Retry targets-only send cannot add new advisors");
      if (!aside) throw new Error("retryTargetsOnly requires an existing aside");
      if (!params.targetAgentIds?.length)
        throw new Error("retryTargetsOnly requires targetAgentIds");
      for (const id of params.targetAgentIds)
        if (!aside.agents.has(id)) throw new Error(`Advisor not found: ${id}`);
    }

    for (const rawSpec of params.advisors ?? []) this.assertValidContextMode(rawSpec);
    // Preflight every fork before mutation; duplicate seat if any spec for that model forks (either order).
    const specs = params.advisors ?? [];
    const forkModels = new Set(
      specs.filter((s) => s.contextMode === "fork").map((s) => s.model.trim()),
    );
    const requestedModels = new Set<string>();
    for (const rawSpec of specs) {
      const modelKey = rawSpec.model.trim();
      if (modelKey && requestedModels.has(modelKey) && forkModels.has(modelKey))
        throw new Error(
          `Aside already has a ${modelKey} advisor in this request; fork into a new aside instead`,
        );
      if (rawSpec.contextMode === "fork") {
        this.validateForkRequest(parent, anchorMsg, { ...rawSpec, model: modelKey });
        const seated = aside && findAdvisorByModel(aside, modelKey);
        if (seated)
          throw new Error(
            `Aside already has a ${modelKey} advisor (${seated.info.name}); fork into a new aside instead`,
          );
      }
      if (modelKey) requestedModels.add(modelKey);
    }
    const newSpecs: AsideAdvisorSpec[] = [];
    const seenNewNames = new Set<string>();
    const seenNewModels = new Set<string>();
    const presets: AgentPreset[] = uniquePresets([...this.deps.config().presets, ...AGENT_PRESETS]);
    const guestReservations = this.priorGuestReservations(
      parent,
      aside,
      (params.advisors ?? []).map((s) => s.model.trim()),
    );

    for (const rawSpec of params.advisors ?? []) {
      const modelKey = rawSpec.model.trim();
      if (!modelKey || seenNewModels.has(modelKey)) continue;
      this.assertValidSpecEffort({ ...rawSpec, model: modelKey });
      if (aside && findAdvisorByModel(aside, modelKey)) continue;
      const resolved = this.specForModel(
        parent,
        modelKey,
        presets,
        aside,
        new Set([...seenNewNames, ...this.reservedGuestNames(guestReservations, modelKey)]),
        newSpecs,
        // Prefer anchored author for fresh & fork.
        anchorMsg.agentId ?? undefined,
      );
      guestReservations.delete(modelKey);
      const spec: AsideAdvisorSpec = {
        ...resolved,
        ...(rawSpec.effort !== undefined ? { effort: rawSpec.effort } : {}),
        ...(rawSpec.carryForward !== undefined ? { carryForward: rawSpec.carryForward } : {}),
        ...(rawSpec.contextMode !== undefined ? { contextMode: rawSpec.contextMode } : {}),
      };
      this.assertValidSpecEffort(spec);
      seenNewModels.add(modelKey);
      seenNewNames.add(spec.name.trim().toLowerCase());
      newSpecs.push(spec);
    }

    if (!aside && !newSpecs.length) {
      const fallback = parent.resolveAgent();
      if (!fallback) throw new Error("No advisor specified");
      const state = fallback.session.getState();
      newSpecs.push({
        name: fallback.info.name,
        model: fallback.info.model,
        avatar: fallback.info.avatar,
        color: fallback.info.color,
        effort: state.config.effort,
        account: fallback.info.account,
      });
    }

    // Aside @mentions route strictly to current participants (seated advisors and
    // resolved draft picks); unmatched @tokens stay plain text.
    const knownMentionNames = [
      ...[...(aside?.agents.values() ?? [])].flatMap((e) => {
        const presetName = aside?.aside?.advisors[e.info.id]?.presetName;
        return presetName ? [e.info.name, presetName] : [e.info.name];
      }),
      ...newSpecs.map((s) => s.name),
    ];
    // retryTargetsOnly skips @mention parsing; targets resolve strictly to validatedTargetIds.
    const mentions = params.retryTargetsOnly
      ? []
      : extractAsideMentions(content, knownMentionNames);
    const mentionedExistingAgentIds: string[] = [];
    const mentionedNewSpecIndices = new Set<number>();
    const participantModels = [
      ...new Set([
        ...[...(aside?.agents.values() ?? [])].map((e) => e.info.model.trim()).filter(Boolean),
        ...newSpecs.map((s) => s.model.trim()).filter(Boolean),
      ]),
    ];
    for (const rawMention of mentions) {
      const candidates = [rawMention, rawMention.replace(/[.,，。：:;；!?！？]+$/, "")].filter(
        Boolean,
      );
      let matched = false;
      if (aside) {
        for (const candidate of candidates) {
          const existing = findAdvisorByName(aside, candidate);
          if (existing) {
            if (!mentionedExistingAgentIds.includes(existing.info.id)) {
              mentionedExistingAgentIds.push(existing.info.id);
            }
            matched = true;
            break;
          }
        }
      }
      if (matched) continue;
      for (const candidate of candidates) {
        const needle = candidate.trim().toLowerCase();
        const idx = newSpecs.findIndex((s) => s.name.trim().toLowerCase() === needle);
        if (idx >= 0) {
          mentionedNewSpecIndices.add(idx);
          matched = true;
          break;
        }
      }
      if (matched) continue;
      for (const candidate of candidates) {
        const modelId = this.matchParticipantModelMention(candidate, participantModels);
        if (!modelId) continue;
        const existingByModel = aside && findAdvisorByModel(aside, modelId);
        if (existingByModel) {
          if (!mentionedExistingAgentIds.includes(existingByModel.info.id)) {
            mentionedExistingAgentIds.push(existingByModel.info.id);
          }
          break;
        }
        const idx = newSpecs.findIndex((s) => s.model.trim() === modelId);
        if (idx >= 0) {
          mentionedNewSpecIndices.add(idx);
          break;
        }
      }
    }

    // Validate fallback targets before mutation; a resolved @mention ignores stale ids.
    let validatedTargetIds: string[] | undefined;
    if (
      !mentionedExistingAgentIds.length &&
      !mentionedNewSpecIndices.size &&
      params.targetAgentIds?.length
    ) {
      validatedTargetIds = [];
      for (const id of params.targetAgentIds) {
        if (!aside?.agents.has(id)) throw new Error(`Advisor not found: ${id}`);
        if (!validatedTargetIds.includes(id)) validatedTargetIds.push(id);
      }
    }

    if (!aside) {
      const id = genId("ws-aside");
      aside = new Workspace(
        id,
        `${parent.name} · Aside`,
        parent.project,
        parent.hostId,
        parent.cwd,
        this.deps.hostRegistry,
        this.deps.makeCallbacks(id),
        { dataDir: this.deps.baseDir, uploadsDir: this.deps.uploadsDir },
        parent.normalizedCwd,
        {
          parentWorkspaceId,
          anchorMessageId,
          anchor: anchorSnapshot(parent, anchorMsg),
          advisors: {},
        },
      );
      // Registered only after all advisors/branches succeed; failures leave no discoverable aside.
    }
    // Existing aside stays archived untouched until advisors below succeed.

    const hadPrior = aside.agents.size > 0 || countAsideTurns(aside.messages) > 0;
    const priorCount = countAsideTurns(aside.messages);
    const addedAgents: AgentInfo[] = [];
    try {
      for (const spec of newSpecs) {
        addedAgents.push(this.addReadOnlyAdvisor(aside, parentWorkspaceId, spec));
      }
    } catch (error) {
      await this.cleanupDetachedAdvisors(
        aside.hostId,
        this.detachAddedAdvisors(aside, addedAgents),
      );
      throw error;
    }

    const mentionedAddedIds = addedAgents
      .filter((_, i) => mentionedNewSpecIndices.has(i))
      .map((a) => a.id);
    const resolvedMentionIds = [
      ...new Set([...mentionedExistingAgentIds, ...mentionedAddedIds]),
    ].filter((id) => aside.agents.has(id));
    let targetIds = resolvedMentionIds.length
      ? resolvedMentionIds
      : validatedTargetIds?.length
        ? validatedTargetIds
        : addedAgents.map((a) => a.id);
    if (!targetIds.length) {
      const recent = defaultAsideTargetId(
        aside.messages,
        [...aside.agents.values()].map((e) => e.info),
      );
      targetIds = recent ? [recent] : [];
    }

    if (!targetIds.length) {
      await this.cleanupDetachedAdvisors(
        aside.hostId,
        this.detachAddedAdvisors(aside, addedAgents),
      );
      throw new Error("No target advisor in aside");
    }

    const resolvedQuote = params.quote
      ? this.resolveAsideQuote(parent, aside, params.quote)
      : undefined;
    const targets = targetIds.map((agentId) => ({
      agentId,
      ...this.buildAsideDispatchPrompt(
        aside,
        agentId,
        content,
        undefined,
        resolvedQuote?.quoteBlock,
      ),
    }));

    if (created) {
      this.deps.registry.add(aside);
      this.deps.residency.saveIndex();
      if (!this.deps.unarchiveWorkspace(parent))
        throw new Error("Parent workspace could not be loaded");
      this.deps.wsHub.broadcastUI({
        type: "aside_created",
        aside: this.deps.listInfo(aside),
      });
    } else {
      if (!this.deps.unarchiveWorkspace(parent))
        throw new Error("Parent workspace could not be loaded");
      this.unarchiveAsideIfNeeded(aside);
    }

    if (!hadPrior && addedAgents.length >= 2) {
      aside.pushAsideDivider({
        kind: "parallel",
        advisorNames: addedAgents.map((a) => a.name),
        advisorIds: addedAgents.map((a) => a.id),
      });
    } else if (hadPrior && addedAgents.length >= 1) {
      aside.pushAsideDivider({
        kind: "joined",
        advisorNames: addedAgents.map((a) => a.name),
        advisorIds: addedAgents.map((a) => a.id),
        priorCount,
      });
    }

    const formatResult = (failed: Array<{ agentId: string; error: string }>) => ({
      aside,
      created,
      ...(failed.length > 0 && {
        failedAgentIds: failed.map((t) => t.agentId),
        failedTargets: failed,
      }),
    });
    const publishAdmitted = (admittedFailures: Array<{ agentId: string; error: string }>) => {
      const nextParentActivity = Math.max(parent.lastActivityAt, aside.lastActivityAt, Date.now());
      if (nextParentActivity > parent.lastActivityAt) {
        parent.lastActivityAt = nextParentActivity;
        this.deps.residency.schedule(parent.id);
      }
      this.deps.residency.schedule(aside.id);
      this.deps.wsHub.broadcastUI({
        type: "workspace_updated",
        workspace: this.deps.listInfo(aside),
      });
      params.onAdmitted?.(formatResult(admittedFailures));
    };

    const { failedTargets } = await aside.sendAsideFanout(
      content,
      targets,
      publishAdmitted,
      resolvedQuote
        ? { forwardRef: resolvedQuote.forwardRef, quote: resolvedQuote.quote }
        : undefined,
    );
    return formatResult(failedTargets);
  }

  async inviteAdvisor(
    asideId: string,
    advisor: AsideAdvisorSpec,
  ): Promise<{ aside: Workspace; agent: AgentInfo }> {
    const aside = this.deps.registry.aside(asideId);
    if (!aside?.aside) throw new Error("Aside not found");
    if (aside.aside.promoted) throw new Error("Aside is frozen after handoff promotion");
    const parent = this.deps.registry.parentOf(aside);
    if (!parent) throw new Error("Parent workspace not found");
    if (this.deps.isProjectSealed(parent)) throw new Error("Project is sealed");
    if (!this.deps.residency.load(aside)) throw new Error("Aside could not be loaded");

    const modelKey = advisor.model.trim();
    if (!modelKey) throw new Error("Advisor model is required");
    this.assertValidContextMode(advisor);
    // Validate before duplicate shortcut/unarchive; invalid effort must not mutate.
    this.assertValidSpecEffort({ ...advisor, model: modelKey });
    let forkAuthorId: string | undefined;
    if (advisor.contextMode === "fork") {
      if (!this.deps.residency.load(parent))
        throw new Error("Parent workspace could not be loaded");
      const anchorMsg = parent.findMessage(aside.aside.anchorMessageId);
      if (!anchorMsg) throw new Error("Fork aside anchor message not found");
      const fork = this.validateForkRequest(parent, anchorMsg, { ...advisor, model: modelKey });
      forkAuthorId = fork.entry.info.id;
      const seated = findAdvisorByModel(aside, modelKey);
      if (seated) {
        throw new Error(
          `Aside already has a ${modelKey} advisor (${seated.info.name}); fork into a new aside instead`,
        );
      }
    }
    const existingByModel = findAdvisorByModel(aside, modelKey);
    if (existingByModel) {
      this.unarchiveAsideIfNeeded(aside);
      return { aside, agent: existingByModel.info };
    }

    const presets = uniquePresets([...this.deps.config().presets, ...AGENT_PRESETS]);
    const resolved = this.specForModel(
      parent,
      modelKey,
      presets,
      aside,
      undefined,
      [],
      forkAuthorId ?? aside.aside?.anchor.agentId ?? undefined,
    );
    const spec: AsideAdvisorSpec = {
      ...resolved,
      ...(advisor.effort !== undefined ? { effort: advisor.effort } : {}),
      ...(advisor.carryForward !== undefined ? { carryForward: advisor.carryForward } : {}),
      ...(advisor.contextMode !== undefined ? { contextMode: advisor.contextMode } : {}),
    };
    this.assertValidSpecEffort(spec);
    const priorCount = countAsideTurns(aside.messages);
    const hadPrior = aside.agents.size > 0 || priorCount > 0;
    const info = this.addReadOnlyAdvisor(aside, aside.aside.parentWorkspaceId, spec);
    this.unarchiveAsideIfNeeded(aside);
    if (hadPrior) {
      aside.pushAsideDivider({
        kind: "joined",
        advisorNames: [info.name],
        advisorIds: [info.id],
        priorCount,
      });
    }
    this.deps.residency.flush(aside.id);
    this.deps.wsHub.broadcastUI({
      type: "workspace_updated",
      workspace: this.deps.listInfo(aside),
    });
    return Promise.resolve({ aside, agent: info });
  }

  promoteAdvisor(
    asideId: string,
    agentId: string,
  ): Promise<{ aside: Workspace; parent: Workspace; newAgent: AgentInfo }> {
    const aside = this.deps.registry.aside(asideId);
    if (!aside?.aside) return Promise.reject(new Error("Aside not found"));
    if (aside.aside.promoted) return Promise.reject(new Error("Aside is already promoted"));
    const entry = aside.agents.get(agentId);
    if (!entry) return Promise.reject(new Error(`Advisor not found: ${agentId}`));
    if (
      entry.session.isRunning ||
      aside.messages.some((m) => m.agentId === agentId && m.status === "streaming")
    ) {
      return Promise.reject(new Error("Cannot promote advisor while streaming"));
    }
    const parent = this.deps.registry.parentOf(aside);
    if (!parent) return Promise.reject(new Error("Parent workspace not found"));
    if (this.deps.isProjectSealed(parent)) return Promise.reject(new Error("Project is sealed"));
    if (!this.deps.residency.load(aside)) {
      return Promise.reject(new Error("Aside could not be loaded"));
    }
    if (!this.deps.unarchiveWorkspace(parent)) {
      return Promise.reject(new Error("Parent workspace could not be loaded"));
    }

    const agentMap = new Map<string, AgentInfo>(
      [...aside.agents.entries()].map(([id, a]) => [id, a.info]),
    );
    const seedText = formatAsideTranscriptForHandoff(aside.aside, aside.messages, agentMap);
    const turnCount = countAsideTurns(aside.messages);

    const existingNames = new Set(
      [...parent.agents.values()].map((a) => a.info.name.toLowerCase()),
    );
    let uniqueName = entry.info.name;
    if (existingNames.has(uniqueName.toLowerCase())) {
      let n = 2;
      while (existingNames.has(`${entry.info.name} ${n}`.toLowerCase())) n++;
      uniqueName = `${entry.info.name} ${n}`;
    }

    const backend = backendForModel(entry.info.model);
    const newAgent = parent.addAgent(
      uniqueName,
      entry.info.model,
      entry.info.avatar,
      entry.info.color,
      {
        backend,
        effort: entry.session.getState().config.effort,
        ...(backend === "pi" && this.deps.piConfig()),
      },
      entry.info.account,
      {
        announceText: `${entry.info.avatar} **${uniqueName}** joined the team · from aside`,
        handoff: {
          asideId: aside.id,
          text: seedText,
          turnCount,
        },
      },
    );

    const newEntry = parent.agents.get(newAgent.id);
    newEntry?.session.setPanelTools?.(this.deps.toolsFor(parent));
    this.deps.onPromotedAgentAdded(parent, newAgent);

    aside.aside.promoted = {
      agentId: newAgent.id,
      agentName: newAgent.name,
      agentAvatar: newAgent.avatar,
      agentColor: newAgent.color,
      promotedAt: Date.now(),
    };

    this.deps.residency.flush(parent.id);
    this.deps.residency.flush(aside.id);
    this.deps.wsHub.broadcastUI({
      type: "workspace_updated",
      workspace: this.deps.listInfo(parent),
    });
    this.deps.wsHub.broadcastUI({
      type: "workspace_updated",
      workspace: this.deps.listInfo(aside),
    });
    return Promise.resolve({ aside, parent, newAgent });
  }

  archiveChildrenOf(parentWorkspaceId: string): void {
    for (const aside of this.childrenOf(parentWorkspaceId)) {
      if (aside.isArchived) continue;
      const archivedAt = this.deps.residency.archive(aside);
      this.deps.wsHub.broadcastUI({
        type: "workspace_archived",
        workspaceId: aside.id,
        archivedAt,
      });
    }
  }

  async sealChildrenOf(parentWorkspaceId: string): Promise<void> {
    for (const aside of this.childrenOf(parentWorkspaceId)) {
      this.deps.residency.cancel(aside.id);
      this.deps.cancelRetries(aside);
      this.deps.clearRuntimeCaches(aside);
      await aside.seal();
    }
  }

  deleteChildrenOf(parentWorkspaceId: string): void {
    const children = this.childrenOf(parentWorkspaceId);
    for (const aside of children) {
      this.deps.cancelRetries(aside);
      this.deps.clearRuntimeCaches(aside);
      void aside.dispose();
      this.deps.residency.cancel(aside.id);
      this.deps.registry.delete(aside.id);
      this.deps.residency.removeState(aside.id);
      this.deps.wsHub.broadcastUI({ type: "workspace_deleted", workspaceId: aside.id });
    }
    if (children.length) this.deps.residency.saveIndex();
  }
}
