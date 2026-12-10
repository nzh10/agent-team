import * as fs from "node:fs";
import * as path from "node:path";
import {
  countAsideTurns,
  defaultAsideTargetId,
  extractAsideMentions,
  isAcceptedAsideReply,
  isAsideGuestModel,
  isAsideGuestName,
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
  readSessionLeafId,
  type NativeSession,
} from "../session/pi-storage";
import { resolveInstanceDir, yaatLayout } from "../storage/layout";
import type { HostRegistry } from "../session/host";
import type { PromptEnvelope } from "../session/types";
import { selectDefaultModel } from "../session/model-selection";
import type { SessionConfig } from "../session/types";
import {
  buildAsidePrompt,
  formatAsideTranscriptForHandoff,
  hasAcceptedAsideTurn,
} from "../workspace/aside-context";
import { genId } from "../workspace/dispatcher";
import type { HistoryResidency } from "../workspace/history-residency";
import type { AgentEntry, AgentInfo, Message, WorkspaceInfo } from "../workspace/types";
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

  // Fail-closed: anchor author must be an idle Pi agent on the requested model, parked at the recorded leaf.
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
    const entry = parent.agents.get(anchorMsg.agentId);
    if (!entry) fail("Fork aside author not found in the parent workspace");
    const state = entry.session.getState();
    if (state.config.backend !== "pi")
      fail("Fork aside requires the anchored reply's author to be a Pi agent");
    if (spec.model.trim() !== entry.info.model)
      fail(
        `Fork aside model ${spec.model.trim()} does not match the anchored reply author's model ${entry.info.model}`,
      );
    // Reply model must still match the author's current model.
    if (anchorMsg.model !== undefined && anchorMsg.model !== entry.info.model)
      fail(
        `Fork aside anchored reply model ${anchorMsg.model} does not match the anchored author's current model ${entry.info.model}`,
      );
    const busy =
      entry.session.isRunning ||
      !!entry.live.currentMsg ||
      entry.dispatch.phase.kind !== "idle" ||
      isRetryPending(entry.dispatch.hold) ||
      (entry.session.runState !== undefined && entry.session.runState !== "idle") ||
      parent.messages.some(
        (m) =>
          (m.agentId === entry.info.id && m.status === "streaming") ||
          (m.queuedFor === entry.info.id &&
            (m.status === "queued" || m.status === "starting" || m.status === "dispatching")),
      );
    if (busy) fail("Fork aside author is busy; wait for the current turn to finish");
    const anchor = anchorMsg.piForkAnchor;
    if (anchorMsg.status !== "done" || !anchor)
      fail("Fork aside anchor reply has no verified Pi fork point");
    if (
      !state.sessionId ||
      !state.sessionFile ||
      anchor.sessionId !== state.sessionId ||
      anchor.sessionFile !== state.sessionFile
    )
      fail("Fork aside anchor session no longer matches the author's current Pi session");
    const native = { id: state.sessionId, file: state.sessionFile };
    const leafId = readSessionLeafId(native, parent.cwd);
    if (leafId !== anchor.leafId)
      fail("Fork aside parent Pi session has advanced past the anchored reply");
    // Must still be author's latest eligible reply; allowArchived: parent unarchives only after fork succeeds.
    if (parent.forkableMessageIdFor(entry, { allowArchived: true }) !== anchorMsg.id)
      fail("Fork aside anchor reply is no longer the author's latest eligible reply");
    const origin = { workspaceId: parent.id, agentId: entry.info.id, messageId: anchorMsg.id };
    return { entry, native, leafId, origin };
  }

  private modelIds(): string[] {
    return this.deps.models().map((m) => m.id);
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

  private resolveDefaultModelAndEffort(parent: Workspace): { model: string; effort?: string } {
    const parentAgent = parent.resolveAgent();
    if (parentAgent) return { model: parentAgent.info.model };
    const cfg = this.deps.config();
    const options = this.deps.models();
    const selected = selectDefaultModel(
      options.map((m) => m.id),
      cfg.projects?.model,
    );
    const model = selected ?? MODEL_OPTIONS[0]?.id ?? "openai-codex/gpt-5.4";
    const configuredEffort = cfg.projects?.effort;
    const levels = effortLevelsForModel(model, options);
    const effort =
      selected !== undefined &&
      model === cfg.projects?.model &&
      configuredEffort &&
      levels?.includes(configuredEffort) !== false
        ? configuredEffort
        : undefined;
    return { model, effort };
  }

  private resolveDefaultModel(parent: Workspace): string {
    return this.resolveDefaultModelAndEffort(parent).model;
  }

  private resolveModelMention(candidate: string): string | undefined {
    const needle = candidate.trim().toLowerCase();
    if (!needle) return undefined;
    const models = this.modelIds();
    if (!models.length) return undefined;

    const exact = models.find((id) => id.toLowerCase() === needle);
    if (exact) return exact;

    if (sharedGeminiSlug(needle) && catalogMatch(models, needle)) return needle;
    // A short @mention still identifies one model when Pi advertises both pool aliases.
    const unique = (matches: string[]) =>
      new Set(matches.map((id) => sharedGeminiSlug(id) ?? id)).size === 1 ? matches[0] : undefined;
    const shortMatches = models.filter((id) => shortModel(id).toLowerCase() === needle);
    const short = unique(shortMatches);
    if (short) return short;

    const hyphenMatches = models.filter(
      (id) => shortModel(id).toLowerCase().replace(/\s+/g, "-") === needle,
    );
    const hyphen = unique(hyphenMatches);
    if (hyphen) return hyphen;

    const segmentSuffixMatches = models.filter((id) => {
      const lower = id.toLowerCase();
      const hyphen = shortModel(id).toLowerCase().replace(/\s+/g, "-");
      return (
        lower.endsWith(`/${needle}`) ||
        lower.endsWith(`-${needle}`) ||
        hyphen.endsWith(`-${needle}`)
      );
    });
    const suffix = unique(segmentSuffixMatches);
    if (suffix) return suffix;

    const rawSuffixMatches = models.filter((id) => id.toLowerCase().endsWith(needle));
    return unique(rawSuffixMatches);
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

  private countUsedGuests(
    parent: Workspace,
    presets: readonly AgentPreset[],
    aside?: Workspace,
    extraSpecs: readonly AsideAdvisorSpec[] = [],
  ): number {
    const parentAgents = [...parent.agents.values()].map((e) => e.info);
    let count = 0;
    const seen = new Set<string>();
    if (aside) {
      for (const entry of aside.agents.values()) {
        seen.add(entry.info.model);
        if (isAsideGuestModel(entry.info.model, parentAgents, presets)) count += 1;
      }
    }
    for (const spec of extraSpecs) {
      if (seen.has(spec.model)) continue;
      seen.add(spec.model);
      if (isAsideGuestModel(spec.model, parentAgents, presets)) count += 1;
    }
    return count;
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
      usedGuestCount: this.countUsedGuests(parent, deduped, aside, extraSpecs),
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

  // @mention classifier: existing advisor > parent > preset > model.
  private classifyMention(
    parent: Workspace,
    rawMention: string,
    aside?: Workspace,
  ):
    | { kind: "existing"; entry: AgentEntry }
    | { kind: "parent"; entry: AgentEntry }
    | { kind: "preset"; preset: AgentPreset }
    | { kind: "model"; modelId: string }
    | undefined {
    const candidates = [rawMention, rawMention.replace(/[.,，。：:;；!?！？]+$/, "")].filter(
      Boolean,
    );
    const presets: AgentPreset[] = uniquePresets([...this.deps.config().presets, ...AGENT_PRESETS]);
    // Existing advisor wins across spellings (`@Perseus!` over parent `Perseus!`).
    if (aside) {
      for (const candidate of candidates) {
        const existing = findAdvisorByName(aside, candidate);
        if (existing) return { kind: "existing", entry: existing };
      }
    }
    for (const candidate of candidates) {
      const needle = candidate.toLowerCase();
      for (const entry of parent.agents.values()) {
        if (entry.info.name.trim().toLowerCase() === needle) return { kind: "parent", entry };
      }
      const preset = presets.find((p) => p.name.trim().toLowerCase() === needle);
      if (preset) return { kind: "preset", preset };
      const modelId = this.resolveModelMention(candidate);
      if (modelId) return { kind: "model", modelId };
    }
    return undefined;
  }

  // Reserve prior guest persona per model (one owner per name); sendAside deletes on resolve.
  private priorGuestReservations(
    parent: Workspace,
    aside: Workspace | undefined,
    mentions: readonly string[],
    extraModels: readonly string[],
  ): Map<string, string> {
    const models = new Set<string>(extraModels.filter(Boolean));
    for (const rawMention of mentions) {
      const classified = this.classifyMention(parent, rawMention, aside);
      if (!classified) continue;
      const model =
        classified.kind === "preset"
          ? (classified.preset.model ?? this.resolveDefaultModel(parent))
          : classified.kind === "model"
            ? classified.modelId
            : classified.entry.info.model;
      if (model) models.add(model);
    }
    const presets = uniquePresets([...this.deps.config().presets, ...AGENT_PRESETS]);
    const parentAgents = [...parent.agents.values()].map((e) => e.info);
    const reservations = new Map<string, string>();
    const ownedNames = new Set<string>();
    for (const model of models) {
      if (aside && findAdvisorByModel(aside, model)) continue;
      if (!isAsideGuestModel(model, parentAgents, presets)) continue;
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

  private resolveMention(
    parent: Workspace,
    rawMention: string,
    aside?: Workspace,
    extraUsedNames?: ReadonlySet<string>,
    extraSpecs: readonly AsideAdvisorSpec[] = [],
    reservations?: ReadonlyMap<string, string>,
  ): { spec: AsideAdvisorSpec } | undefined {
    const classified = this.classifyMention(parent, rawMention, aside);
    if (!classified) return undefined;
    if (classified.kind === "existing" || classified.kind === "parent") {
      const { entry } = classified;
      const spec: AsideAdvisorSpec = {
        name: entry.info.name,
        model: entry.info.model,
        avatar: entry.info.avatar,
        color: entry.info.color,
        ...(classified.kind === "parent"
          ? { effort: entry.session.getState().config.effort, account: entry.info.account }
          : {}),
      };
      return { spec };
    }
    if (classified.kind === "preset") {
      const { preset } = classified;
      const fallback = preset.model ? undefined : this.resolveDefaultModelAndEffort(parent);
      return {
        spec: {
          name: preset.name,
          model: preset.model ?? fallback!.model,
          avatar: preset.avatar,
          color: preset.color,
          effort: preset.effort ?? fallback?.effort,
        },
      };
    }
    const { modelId } = classified;
    const existingModel = aside && findAdvisorByModel(aside, modelId);
    if (existingModel) {
      return {
        spec: {
          name: existingModel.info.name,
          model: existingModel.info.model,
          avatar: existingModel.info.avatar,
          color: existingModel.info.color,
        },
      };
    }
    const alreadyPicked = extraSpecs.find((s) => s.model === modelId);
    if (alreadyPicked) return { spec: alreadyPicked };
    const usedNames = reservations
      ? new Set([...(extraUsedNames ?? []), ...this.reservedGuestNames(reservations, modelId)])
      : extraUsedNames;
    return {
      spec: this.specForModel(
        parent,
        modelId,
        [...this.deps.config().presets, ...AGENT_PRESETS],
        aside,
        usedNames,
        extraSpecs,
      ),
    };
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
      branched = createPiBranchedSession({
        source: fork.native,
        cwd: parent.cwd,
        leafId: fork.leafId,
        targetDir: layout.piSessionDir(aside.id),
        instanceRoot: layout.root,
        requireLatestLeaf: true,
      });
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

  private buildAsideDispatchPrompt(
    aside: Workspace,
    agentId: string,
    userText: string,
    excludeFanout?: string,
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
    const built = this.buildAsideDispatchPrompt(
      aside,
      msg.queuedFor,
      msg.content,
      msg.aside.fanout,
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
    const mentionedExistingAgentIds: string[] = [];
    const mentionedNewModels = new Set<string>();
    const presets: AgentPreset[] = uniquePresets([...this.deps.config().presets, ...AGENT_PRESETS]);
    const knownMentionNames = [
      ...[...(aside?.agents.values() ?? [])].map((e) => e.info.name),
      ...[...parent.agents.values()].map((e) => e.info.name),
      ...this.deps.config().presets.map((p) => p.name),
      ...AGENT_PRESETS.map((p) => p.name),
    ];
    // retryTargetsOnly skips @mention parsing; targets resolve strictly to validatedTargetIds.
    const mentions = params.retryTargetsOnly
      ? []
      : extractAsideMentions(content, knownMentionNames);
    const guestReservations = this.priorGuestReservations(
      parent,
      aside,
      mentions,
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
    for (const rawMention of mentions) {
      // Same classifier as reservations/routing, so punctuation-normalized names agree.
      const classified = this.classifyMention(parent, rawMention, aside);
      if (classified?.kind === "existing") {
        if (!mentionedExistingAgentIds.includes(classified.entry.info.id)) {
          mentionedExistingAgentIds.push(classified.entry.info.id);
        }
        continue;
      }
      const resolved = this.resolveMention(
        parent,
        rawMention,
        aside,
        seenNewNames,
        newSpecs,
        guestReservations,
      );
      if (resolved) {
        guestReservations.delete(resolved.spec.model);
        const existingModelMatch = aside && findAdvisorByModel(aside, resolved.spec.model);
        if (existingModelMatch) {
          if (!mentionedExistingAgentIds.includes(existingModelMatch.info.id)) {
            mentionedExistingAgentIds.push(existingModelMatch.info.id);
          }
          continue;
        }
        if (seenNewModels.has(resolved.spec.model)) {
          mentionedNewModels.add(resolved.spec.model);
          continue;
        }
        let spec = resolved.spec;
        const usedNow = this.collectUsedNames(aside, seenNewNames);
        if (usedNow.has(spec.name.trim().toLowerCase())) {
          const fallback = this.specForModel(
            parent,
            spec.model,
            presets,
            aside,
            new Set([...seenNewNames, ...this.reservedGuestNames(guestReservations, spec.model)]),
            newSpecs,
          );
          spec = { ...fallback, ...(spec.effort !== undefined ? { effort: spec.effort } : {}) };
        }
        this.assertValidSpecEffort(spec);
        seenNewModels.add(spec.model);
        seenNewNames.add(spec.name.trim().toLowerCase());
        mentionedNewModels.add(spec.model);
        newSpecs.push(spec);
      }
    }

    if (!aside && !newSpecs.length && mentions.length > 0) {
      throw new Error("No advisor matches the @mention in this message");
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

    // Validate fallback targets before mutation; a resolved @mention ignores stale ids.
    let validatedTargetIds: string[] | undefined;
    if (
      !mentionedExistingAgentIds.length &&
      !mentionedNewModels.size &&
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
      .filter((_, i) => mentionedNewModels.has(newSpecs[i].model))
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

    const targets = targetIds.map((agentId) => ({
      agentId,
      ...this.buildAsideDispatchPrompt(aside, agentId, content),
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

    const { failedTargets } = await aside.sendAsideFanout(content, targets);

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
    return {
      aside,
      created,
      ...(failedTargets.length > 0 && {
        failedAgentIds: failedTargets.map((t) => t.agentId),
        failedTargets,
      }),
    };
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
