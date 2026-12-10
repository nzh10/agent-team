import type * as SC from "../../../shared/session-context";
import { ACP } from "../session/acp/auth";
import { readAcpBindings } from "../storage/acp-registry";
import { InvalidRegularFile, rejectRawDotSegments, yaatLayout } from "../storage/layout";
import { readBounded } from "../storage/regular";
import {
  MAX_RETIRED_SESSIONS,
  type AgentState,
  type RetiredAgentSession,
  type WorkspaceState,
} from "../workspace/types";
import { readAcpContext, readAcpContextItem, type AcpContextResult } from "./context-acp";
import { readPiContext, readPiContextItem, type PiContextResult } from "./context-pi";
import { ContextNotFoundError, type ContextItemQuery, type ContextQuery } from "./context-request";
import * as shared from "./context-shared";
import { readOnlyUsageSnapshot } from "./ledger";
import { piSessionHeaderId } from "./workspace-bindings";
export { ContextNotFoundError };
const MAX_META = 2 * 1024 * 1024;
const LEDGER_SQL =
  "SELECT source, session, fact FROM observations WHERE session = ? OR (source = 'acp' AND instr(fact, ?) > 0)";
function readJsonRegular<T>(file: string, rootDir: string): T | null {
  try {
    const { bytes } = readBounded(file, MAX_META, "Oversized context metadata", rootDir);
    return JSON.parse(bytes.toString("utf8")) as T;
  } catch {
    return null;
  }
}
function loadWorkspace(base: string, workspaceId: string, agentId?: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(workspaceId)) throw new ContextNotFoundError("No such workspace");
  const layout = yaatLayout(base);
  const index = readJsonRegular<{ workspaceIds?: unknown }>(layout.workspaceIndexFile, layout.root);
  if (!Array.isArray(index?.workspaceIds) || !index.workspaceIds.includes(workspaceId))
    throw new ContextNotFoundError("No such workspace");
  const ws = readJsonRegular<WorkspaceState>(
    layout.workspaceMetadataFile(workspaceId),
    layout.root,
  );
  if (ws?.id !== workspaceId || !Array.isArray(ws.agents))
    throw new ContextNotFoundError("No such workspace");
  const agents: SC.SessionContextAgent[] = ws.agents.map((agent) => {
    const backend = agent.session?.config?.backend;
    return {
      id: agent.id,
      name: agent.name,
      avatar: agent.avatar,
      color: agent.color,
      model: agent.model,
      isDefault: agent.isDefault,
      backend: backend === "pi" || backend === "codex" ? backend : "unknown",
    };
  });
  let selected: (typeof ws.agents)[number] | undefined =
    ws.agents.find((a) => a.isDefault) ?? ws.agents[0];
  if (agentId !== undefined) selected = ws.agents.find((a) => a.id === agentId);
  if (agentId !== undefined && !selected) throw new ContextNotFoundError("No such agent");
  return { ws, agents, selected };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const EPOCH_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const nullableString = (value: unknown) =>
  value === null || (typeof value === "string" && value.length > 0);
const nullableTokens = (value: unknown) =>
  value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

function readRetiredSessions(agent: AgentState | undefined): RetiredAgentSession[] {
  const raw: unknown = agent?.retiredSessions;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (value): value is RetiredAgentSession =>
        isRecord(value) &&
        typeof value.id === "string" &&
        value.id !== "current" &&
        EPOCH_ID.test(value.id) &&
        (value.backend === "pi" || value.backend === "codex") &&
        nullableString(value.model) &&
        (value.physicalModel === undefined || nullableString(value.physicalModel)) &&
        nullableString(value.sessionId) &&
        nullableString(value.sessionFile) &&
        (value.acpSessionIds === undefined ||
          (Array.isArray(value.acpSessionIds) &&
            value.acpSessionIds.every((id) => typeof id === "string"))) &&
        typeof value.clearedAt === "number" &&
        Number.isFinite(value.clearedAt) &&
        value.clearedAt >= 0 &&
        nullableTokens(value.lastPromptTokens),
    )
    .slice(0, MAX_RETIRED_SESSIONS);
}

function resolveEpoch(selected: AgentState | undefined, epochId: string | undefined) {
  const retiredSessions = readRetiredSessions(selected);
  const retired =
    epochId !== undefined && epochId !== "current"
      ? retiredSessions.find((candidate) => candidate.id === epochId)
      : undefined;
  if (epochId !== undefined && epochId !== "current" && !retired)
    throw new ContextNotFoundError("No such context epoch");
  return { selectedEpochId: retired?.id ?? "current", retiredSessions, retired };
}

type EpochSelection = ReturnType<typeof resolveEpoch>;

function agentAtEpoch(selected: AgentState, retired: RetiredAgentSession | undefined): AgentState {
  if (!retired) return selected;
  return {
    ...selected,
    model: retired.model ?? "",
    session: {
      ...selected.session,
      sessionId: retired.sessionId,
      sessionFile: retired.sessionFile,
      acpBound: retired.acpSessionIds?.length ? true : undefined,
      config: {
        ...selected.session.config,
        backend: retired.backend,
        model: retired.physicalModel ?? retired.model ?? undefined,
      },
    },
  };
}

function epochResponseFields(
  selected: AgentState | undefined,
  selection: EpochSelection,
  currentModel: string | null,
  currentLastPromptTokens: number | null,
): Pick<
  SC.SessionContextResponse,
  "clearCount" | "selectedEpochId" | "epochs" | "retiredSessionsLimit"
> {
  const currentBackend = selected?.session?.config?.backend === "codex" ? "codex" : "pi";
  return {
    clearCount:
      typeof selected?.clearCount === "number" &&
      Number.isSafeInteger(selected.clearCount) &&
      selected.clearCount >= 0
        ? selected.clearCount
        : 0,
    selectedEpochId: selection.selectedEpochId,
    retiredSessionsLimit: MAX_RETIRED_SESSIONS,
    epochs: [
      {
        id: "current",
        current: true,
        backend: currentBackend,
        model: currentModel,
        clearedAt: null,
        lastPromptTokens: selection.retired ? null : currentLastPromptTokens,
      },
      ...selection.retiredSessions.map((retired): SC.SessionContextEpoch => ({
        id: retired.id,
        current: false,
        backend: retired.backend,
        model: retired.model,
        clearedAt: retired.clearedAt,
        lastPromptTokens: retired.lastPromptTokens,
      })),
    ],
  };
}

const MISSING_CODES = new Set(["ENOENT", "ELOOP", "ENOTDIR", "EISDIR"]);
function missingOrLink(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code ?? "";
  return MISSING_CODES.has(code) || error instanceof InvalidRegularFile;
}
function parseHeaderLine(text: string): { headerId: string | null; ok: boolean } {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    return { headerId: piSessionHeaderId(parsed, false) ?? null, ok: true };
  } catch {
    return { headerId: null, ok: false };
  }
}
function classifyAgent(base: string, agent: AgentState, budget: shared.ByteBudget) {
  const file = agent.session?.sessionFile;
  let sid: string | null = null;
  let headerFailed = false;
  let truncatedPrefix = false;
  if (typeof agent.session?.sessionId === "string" && agent.session.sessionId.length > 0)
    sid = agent.session.sessionId;
  else if (typeof file === "string" && file.length > 0) {
    try {
      const { bytes, incomplete } = shared.readPrefixWithBudget(
        file,
        yaatLayout(base).root,
        64 * 1024,
        budget,
      );
      const end = bytes.indexOf(10);
      truncatedPrefix = !incomplete && end === -1 && bytes.length === 64 * 1024;
      if (end === -1) headerFailed = incomplete;
      else {
        const { headerId, ok } = parseHeaderLine(bytes.subarray(0, end).toString("utf8"));
        sid = headerId;
        headerFailed = ok ? incomplete : true;
      }
    } catch (error) {
      headerFailed = !missingOrLink(error);
    }
  }
  let mirrorStatus: string = "none";
  let discovered: string | null = null;
  const runProbe = () => {
    if (typeof file !== "string" || file.length === 0) return;
    let { lineIdx, found } = { lineIdx: 0, found: false };
    try {
      const scan = shared.scanCompleteLines(
        file,
        yaatLayout(base).root,
        (line) => {
          const idx = lineIdx++;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line) as unknown;
          } catch {
            return idx === 0 && sid ? false : undefined;
          }
          discovered =
            idx === 0
              ? (piSessionHeaderId(parsed as Record<string, unknown> | null, false) ?? null)
              : discovered;
          if (idx === 0 && sid && discovered !== sid) return false;
          if (!isRecord(parsed) || parsed.type !== "message" || !isRecord(parsed.message)) return;
          found ||= shared.isAcpAssistantMessage(parsed.message);
          if (found) return false;
        },
        { budget, stopOnOversizedLine: false },
      );
      if (found) mirrorStatus = "acp";
      else if (scan.incomplete || scan.budgetExceeded || scan.oversized) mirrorStatus = "failed";
    } catch (error) {
      if (found) mirrorStatus = "acp";
      else if (!(lineIdx === 0 && missingOrLink(error))) mirrorStatus = "failed";
    }
  };
  // Prefer the physical session model over the logical selection: Gemini dual-pool
  // routing can keep `agent.model` on `antigravity-acp/...` while running purely on
  // `google-ai-ultra/...` (with a Pi JSONL transcript and no ACP binding).
  const physicalModel = agent.session?.config?.model;
  const routeModel =
    typeof physicalModel === "string" && physicalModel.length > 0 ? physicalModel : agent.model;
  const knownAcp =
    agent.session?.acpBound === true ||
    (typeof routeModel === "string" && routeModel.startsWith(`${ACP}/`));
  if (knownAcp) {
    let recoveryFailed = false;
    if (!sid && (headerFailed || truncatedPrefix)) {
      runProbe();
      if (discovered) sid = discovered;
      recoveryFailed = mirrorStatus === "failed";
    }
    return { kind: "acp", piSessionId: sid, probeFailed: headerFailed || recoveryFailed };
  }
  let registryFailed = false;
  const checkRegistry = (id: string | null) => {
    if (!id) return false;
    const registry = readAcpBindings(yaatLayout(base).acpSessionRegistry, yaatLayout(base).root);
    if (registry.status === "unavailable") registryFailed = true;
    return registry.status === "ok" && registry.bindings.has(id);
  };
  if (checkRegistry(sid)) return { kind: "acp", piSessionId: sid, probeFailed: headerFailed };
  runProbe();
  const mirrorFailed = mirrorStatus === "failed";
  if (!sid && discovered) {
    sid = discovered;
    if (checkRegistry(sid))
      return { kind: "acp", piSessionId: sid, probeFailed: headerFailed || mirrorFailed };
  }
  if (mirrorStatus === "acp") return { kind: "acp", piSessionId: sid, probeFailed: headerFailed };
  let ledgerFailed = false;
  if (sid) {
    const snapshot = readOnlyUsageSnapshot(base, (db) => {
      const rows = db.prepare(LEDGER_SQL).all(sid, sid) as LedgerRow[];
      return rows.some((row) => {
        if (String(row.source) === "acp" && String(row.session) === sid) return true;
        try {
          const fact = JSON.parse(String(row.fact)) as unknown;
          if (!isRecord(fact)) return false;
          if (String(row.source) === "acp" && fact.piSessionId === sid) return true;
          return String(row.session) === sid && (fact.provider === ACP || fact.channel === ACP);
        } catch {
          return false;
        }
      });
    });
    let ledgerFound = false;
    if (snapshot.status === "failed") ledgerFailed = true;
    else if (snapshot.status !== "missing") ledgerFound = snapshot.value;
    if (ledgerFound)
      return { kind: "acp", piSessionId: sid, probeFailed: headerFailed || mirrorFailed };
  }
  if (mirrorFailed || (headerFailed && !sid) || registryFailed || ledgerFailed)
    return { kind: "mirror-failed", piSessionId: sid, probeFailed: true };
  return { kind: "pi", piSessionId: sid, probeFailed: headerFailed };
}
type LedgerRow = { source: unknown; session: unknown; fact: unknown };
export type SessionContextReadOptions = { maxSessionBytes?: number } & {
  byteBudget?: shared.ByteBudget;
};
export function readSessionContext(
  baseDir: string,
  query: ContextQuery,
  liveContextWindows?: Record<string, number>,
  opts?: SessionContextReadOptions,
): SC.SessionContextResponse {
  rejectRawDotSegments(baseDir);
  const { ws, agents, selected } = loadWorkspace(baseDir, query.workspaceId, query.agentId);
  const epoch = resolveEpoch(selected, query.epochId);
  const sourceAgent = selected ? agentAtEpoch(selected, epoch.retired) : undefined;
  const currentModel = selected?.model || selected?.session?.config?.model || null;
  const model = epoch.retired ? epoch.retired.model : currentModel;
  const liveWindow =
    selected && !epoch.retired ? (liveContextWindows?.[selected.id] ?? null) : null;
  const inferredWindow = shared.inferContextWindow(model, liveWindow);
  type BaseResp = Omit<
    SC.SessionContextResponse,
    "clearCount" | "selectedEpochId" | "epochs" | "retiredSessionsLimit"
  >;
  const unavailable = (patch: Partial<BaseResp> = {}): SC.SessionContextResponse => {
    const response: BaseResp = {
      workspaceId: ws.id,
      workspaceName: ws.name,
      agents,
      selectedAgentId: selected?.id ?? null,
      status: "unavailable",
      sourceKind: "none",
      sessionKey: null,
      logicalSessionKey: null,
      partial: false,
      model,
      channel: null,
      contextWindow: inferredWindow,
      summary: shared.emptySummary(),
      timing: shared.emptyTiming(),
      timeline: shared.emptyTimeline(),
      browser: null,
      ...patch,
    };
    return {
      ...response,
      ...epochResponseFields(selected, epoch, currentModel, response.summary.livePromptTokens),
    };
  };
  if (!selected || !sourceAgent) return unavailable({ statusReason: "Workspace has no agents." });
  const backend = sourceAgent.session?.config?.backend;
  if (backend === "codex")
    return unavailable({
      sourceKind: "codex",
      statusReason: "Native Codex sessions do not expose a local context transcript.",
    });
  if (backend !== "pi")
    return unavailable({ statusReason: "Context inspection is not available for this backend." });
  const jobBudget = opts?.byteBudget ?? shared.createByteBudget(opts?.maxSessionBytes);
  const unverifiedReason = jobBudget.exceeded
    ? "Session transcript exceeds inspection size budget."
    : "Session transcript could not be fully read to verify its source.";
  const sourceClass = classifyAgent(baseDir, sourceAgent, jobBudget);
  const piSessionId = sourceClass.piSessionId;
  type ShellResult = AcpContextResult | (PiContextResult & { sourceKind: "pi" });
  const shell = (r: ShellResult, partial: boolean): SC.SessionContextResponse => {
    const response: BaseResp = {
      workspaceId: ws.id,
      workspaceName: ws.name,
      agents,
      selectedAgentId: selected.id,
      ...r,
      partial,
    };
    return {
      ...response,
      ...epochResponseFields(selected, epoch, currentModel, r.summary.livePromptTokens),
    };
  };
  const readAsAcp = (probeFailed: boolean, detectedId?: string | null) => {
    const result = readAcpContext({
      ...query,
      baseDir,
      workspaceId: ws.id,
      piSessionId: piSessionId ?? detectedId ?? null,
      sessionFile: sourceAgent.session?.sessionFile ?? null,
      acpSessionIds: epoch.retired?.acpSessionIds,
      model,
      contextWindow: liveWindow,
      byteBudget: jobBudget,
    });
    return shell(result, result.partial || probeFailed);
  };
  if (sourceClass.kind === "acp") return readAsAcp(sourceClass.probeFailed);
  if (sourceClass.kind === "mirror-failed")
    return unavailable({ partial: true, statusReason: unverifiedReason });
  let detected: string | null | undefined;
  let unverified = false;
  const result = readPiContext({
    ...query,
    baseDir,
    workspaceId: ws.id,
    sessionId: piSessionId,
    sessionFile: sourceAgent.session?.sessionFile ?? null,
    model,
    contextWindow: liveWindow,
    byteBudget: jobBudget,
    onAcpMirrorDetected: (headerId) => (detected = headerId),
    onUnverifiedSource: () => (unverified = true),
  });
  if (detected !== undefined) return readAsAcp(sourceClass.probeFailed, detected);
  if (unverified)
    return unavailable({ partial: true, statusReason: result.statusReason ?? unverifiedReason });
  return shell({ ...result, sourceKind: "pi" }, result.partial || sourceClass.probeFailed);
}
export function readSessionContextItem(
  baseDir: string,
  query: ContextItemQuery,
  opts?: SessionContextReadOptions,
): SC.SessionContextItemBody | null {
  rejectRawDotSegments(baseDir);
  const { selected } = loadWorkspace(baseDir, query.workspaceId, query.agentId);
  const epoch = resolveEpoch(selected, query.epochId);
  const sourceAgent = selected ? agentAtEpoch(selected, epoch.retired) : undefined;
  if (!sourceAgent || sourceAgent.session?.config?.backend !== "pi") return null;
  const jobBudget = opts?.byteBudget ?? shared.createByteBudget(opts?.maxSessionBytes);
  const sourceClass = classifyAgent(baseDir, sourceAgent, jobBudget);
  const piSessionId = sourceClass.piSessionId;
  const readItemAsAcp = (detectedId?: string | null) =>
    readAcpContextItem({
      ...query,
      baseDir,
      piSessionId: piSessionId ?? detectedId ?? null,
      sessionFile: sourceAgent.session?.sessionFile ?? null,
      acpSessionIds: epoch.retired?.acpSessionIds,
      byteBudget: jobBudget,
    });
  if (sourceClass.kind === "acp") return readItemAsAcp();
  if (sourceClass.kind === "mirror-failed") return null;
  let detected: string | null | undefined;
  const item = readPiContextItem({
    ...query,
    baseDir,
    sessionFile: sourceAgent.session?.sessionFile ?? null,
    sessionId: piSessionId,
    byteBudget: jobBudget,
    onAcpMirrorDetected: (headerId) => (detected = headerId),
  });
  if (detected !== undefined) return readItemAsAcp(detected);
  return item;
}
