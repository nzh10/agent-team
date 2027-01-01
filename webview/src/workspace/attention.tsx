import { Icon, type IconName } from "../ui/Icon";
import { recordTelemetry, telemetryId } from "../ui/telemetry";
import { AgentAvatar } from "./avatar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  NeedsClearReason,
  NeedsDismissRole,
  NeedsDismissWorkspaceState,
  NeedsDismissalDetail,
  NeedsOpenSource,
} from "../../../shared/telemetry";
import type {
  AgentInfo,
  UiDialogRequest,
  UiDialogResolveReason,
  Workspace,
} from "../domain/client";
import { dialogSessionId } from "../state/uiDialogs";
import { useServerSelector } from "../state/serverContext";

const dialogReasons = {
  questions: "Ask",
  confirm: "Confirm",
  select: "Select",
  input: "Input",
  editor: "Input",
} as const satisfies Record<UiDialogRequest["method"], string>;

export type Reason =
  (typeof dialogReasons)[keyof typeof dialogReasons] | "Failed" | "Missed" | "Review";

interface FailureSourceMeta {
  id: string;
  key: string;
  watermark: number;
}

export interface Need {
  id: string;
  name: string;
  context: string;
  agents: AgentInfo[];
  reasons: Reason[];
  dismissible: boolean;
  failureKeys?: readonly string[];
  failureSources?: readonly FailureSourceMeta[];
  reviewKey?: string;
  reviewToken?: string | number;
  missedIds?: readonly string[];
  dialogIds?: readonly string[];
  lastActivityAt: number;
  telemetryBase: Omit<NeedsDismissalDetail, "idle_ms">;
}

interface PersistedNeedsDismissals {
  review: Record<string, string | number>;
  failed: Record<string, number>;
  missed: string[];
}

const DISMISS_STORAGE_KEY = "yaat:needs-dismissed:v1";
let episodeSeq = 0;

function readNumberMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

function readReviewMap(raw: unknown): Record<string, string | number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      (typeof value === "string" && value.length > 0) ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      out[key] = value;
    }
  }
  return out;
}

function loadPersistedDismissals(): PersistedNeedsDismissals {
  try {
    const raw = localStorage.getItem(DISMISS_STORAGE_KEY);
    if (!raw) return { review: {}, failed: {}, missed: [] };
    const parsed = JSON.parse(raw) as Partial<PersistedNeedsDismissals>;
    return {
      review: readReviewMap(parsed.review),
      failed: readNumberMap(parsed.failed),
      missed: Array.isArray(parsed.missed)
        ? parsed.missed.filter((id): id is string => typeof id === "string")
        : [],
    };
  } catch {
    return { review: {}, failed: {}, missed: [] };
  }
}

function savePersistedDismissals(state: PersistedNeedsDismissals): void {
  try {
    if (
      !Object.keys(state.review).length &&
      !Object.keys(state.failed).length &&
      !state.missed.length
    ) {
      localStorage.removeItem(DISMISS_STORAGE_KEY);
    } else {
      localStorage.setItem(DISMISS_STORAGE_KEY, JSON.stringify(state));
    }
  } catch {
    // Storage may be unavailable or full; keep in-memory dismissals working.
  }
}

function workspaceRole(ws: Workspace): NeedsDismissRole {
  const link = ws.projectLink;
  if (!link) return "chat";
  if (link.role === "lead") return "lead";
  if (link.isolated) return "worker_isolated";
  if (link.unreported) return "worker_unreported";
  return "worker";
}

function workspaceState(ws: Workspace): NeedsDismissWorkspaceState {
  if (ws.agents.some((a) => a.busy || a.state === "working")) return "working";
  if (ws.agents.some((a) => a.state === "waiting")) return "waiting";
  if (ws.hasTerminalFailure) return "error";
  return "idle";
}

function sourceWatermark(ws: Workspace): number {
  return ws.lastMessageAt ?? ws.createdAt;
}

interface FlagOccurrence {
  key: string;
  epoch: number;
  watermark: number;
  token?: string;
}

// Track stable occurrence keys per source. When the server supplies a stable
// qualifying-input identifier (`needsReviewId`), key directly by it so an
// offline replacement (Review A dismissed -> browser closed -> Review B) still
// surfaces after reconnect, while unrelated lastActivityAt updates never
// resurrect the same dismissed Review. Otherwise advance only on false -> true.
function useFlagOccurrences(
  prefix: "f" | "r",
  items: readonly Workspace[],
  isActive: (ws: Workspace) => boolean,
  getToken?: (ws: Workspace) => string | undefined,
) {
  const prev = useRef(new Set<string>());
  const epochs = useRef(new Map<string, number>());

  return useMemo(() => {
    const next = new Set<string>();
    const active = new Map<string, FlagOccurrence>();
    for (const item of items) {
      if (item.archivedAt != null || !isActive(item)) continue;
      next.add(item.id);
      let epoch = epochs.current.get(item.id) ?? 0;
      if (!prev.current.has(item.id)) epochs.current.set(item.id, ++epoch);
      const token = getToken?.(item);
      active.set(item.id, {
        key: token ? `${prefix}:${item.id}:${token}` : `${prefix}:${item.id}:${epoch}`,
        epoch,
        watermark: sourceWatermark(item),
        token,
      });
    }
    prev.current = next;
    return active;
  }, [prefix, items, isActive, getToken]);
}

const isFailedSource = (ws: Workspace) => Boolean(ws.hasTerminalFailure);
const isReviewSource = (ws: Workspace) => Boolean(ws.needsReview);
const reviewInputToken = (ws: Workspace) => ws.needsReviewId;

function isPersistedReviewDismissed(
  info: FlagOccurrence,
  saved: string | number | undefined,
): boolean {
  if (saved === undefined) return false;
  return info.token !== undefined
    ? saved === info.token
    : info.epoch === 1 && typeof saved === "number";
}

function addAll(old: ReadonlySet<string>, items: readonly string[]): ReadonlySet<string> {
  let next: Set<string> | undefined;
  for (const item of items) {
    if (!old.has(item)) (next ??= new Set(old)).add(item);
  }
  return next ?? old;
}

interface ActiveEpisode {
  episodeId: string;
  enteredAt: number;
  openedAt?: number;
  lastNeed: Need;
  hadPendingLeadReview: boolean;
  lastMessageAt?: number;
}

function inferClearReason(
  episode: ActiveEpisode,
  ws: Workspace | undefined,
  ownerArchived: boolean,
  viewing: boolean,
  dismissed: boolean,
  dialogResolutions: Readonly<Record<string, UiDialogResolveReason>>,
  seenTokens: ReadonlySet<string>,
): NeedsClearReason {
  if (dismissed) return "dismissed";
  if (!ws || ws.archivedAt != null || ownerArchived) return "archived";
  const need = episode.lastNeed;
  if (need.dialogIds?.length) {
    for (const id of need.dialogIds) {
      const r = dialogResolutions[id];
      if (r === "answered") return "answered";
      if (r === "timed_out") return "timeout";
      if (r === "cancelled" || r === "stopped") return "cancelled";
    }
    return "other";
  }
  if (viewing) return "viewed";
  if (need.reviewKey) {
    if (ws.pendingLeadReview && !episode.hadPendingLeadReview) return "finished";
    if (seenTokens.has(need.reviewKey)) return "viewed";
    if (
      workspaceState(ws) === "working" ||
      (ws.lastMessageAt ?? 0) > (episode.lastMessageAt ?? 0)
    ) {
      return "replied";
    }
    return (ws.unread ?? 0) === 0 && need.telemetryBase.unread > 0 ? "viewed" : "other";
  }
  if (need.failureKeys?.length) {
    if (need.failureKeys.some((k) => seenTokens.has(k))) return "viewed";
    return ws.lastExchange?.kind === "user" ? "replied" : "recovered";
  }
  if (need.missedIds?.length) {
    if (need.missedIds.some((id) => seenTokens.has(`m:${id}`))) return "viewed";
    return workspaceState(ws) === "working" ? "replied" : "cancelled";
  }
  return "other";
}

// `Needs you` deterministic attention rules:
// Core principle: blocking dialogs stay pinned until resolved; non-blocking
// cues auto-clear on view/takeover; normal stops never interrupt.
//
// 1. Blocking interactive dialogs (`Ask` / `Confirm` / `Select` / `Input`):
//    Always enter `Needs you` (even when viewing the active workspace) and
//    stay pinned across workspace switches until answered, cancelled, or timed
//    out, because the agent turn is genuinely blocked waiting on user input.
// 2. Terminal failures (`Failed`, excluding user manual Stop / `[interrupted]`):
//    Enter `Needs you` only when the user is NOT viewing that active visible
//    workspace (`!isActive || document.hidden`). Auto-clear once viewed,
//    retried/followed up, or archived, while keeping persistent sidebar red
//    rings decoupled via `activeFailureSources` until recovery or `×` dismiss.
// 3. Missed schedules (`Missed`):
//    Enter `Needs you` when not viewing the workspace; auto-clear once viewed,
//    cancelled/rescheduled/dismissed, or archived.
// 4. Reporting-worker `Review` (`ws.needsReview`):
//    Eligible only for quiet, unstopped Lead-assigned turns that stopped
//    without `finish_task` (never direct human turns) and suppressed when the
//    user is already viewing the active visible workspace. Empirically, ~99%
//    of sticky review flags and >90% of manual dismissals came from direct
//    user turns on reporting workers never clearing across follow-ups, and
//    >50% of dismissals happened while the user was already viewing the active
//    session with zero unread messages. `×` dismiss uses false -> true review
//    epochs so later `lastActivityAt` updates never resurrect a dismissed cue.
// 5. Non-interrupting stops:
//    Normal replies (`done`), manual Stop, `finish_task` deliveries, and
//    `Lead review` never enter `Needs you` (normal unread stays in the regular
//    sidebar unread badge).
export function useAttention(activeWsId: string | null) {
  const [persisted, setPersisted] = useState<PersistedNeedsDismissals>(loadPersistedDismissals);
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [seenTokens, setSeenTokens] = useState<ReadonlySet<string>>(() => new Set());
  const [pageHidden, setPageHidden] = useState(
    () => typeof document !== "undefined" && document.hidden,
  );

  // Merge mutations against fresh localStorage so concurrent tabs never clobber
  // each other's dismissals, and sync when another tab updates the same key.
  const updatePersisted = useCallback(
    (mutate: (current: PersistedNeedsDismissals) => PersistedNeedsDismissals | null) => {
      const next = mutate(loadPersistedDismissals());
      if (!next) return;
      savePersistedDismissals(next);
      setPersisted(next);
    },
    [],
  );

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === DISMISS_STORAGE_KEY) {
        setPersisted(loadPersistedDismissals());
      }
    };
    const onVisibility = () => setPageHidden(document.hidden);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const markFailureSeen = useCallback((keys: readonly string[]) => {
    if (keys.length) setSeenTokens((old) => addAll(old, keys));
  }, []);

  const workspaces = useServerSelector((s) => s.workspaces);
  const asides = useServerSelector((s) => s.asides);
  const projects = useServerSelector((s) => s.projects);
  const pendingDialogs = useServerSelector((s) => s.pendingDialogs);
  const recentDialogResolutions = useServerSelector((s) => s.recentDialogResolutions);

  const allSources = useMemo(() => [...workspaces, ...asides], [workspaces, asides]);
  const failuresBySource = useFlagOccurrences("f", allSources, isFailedSource);
  const reviewsByWorkspace = useFlagOccurrences("r", workspaces, isReviewSource, reviewInputToken);

  // Promote persisted failure/review dismissals into in-memory occurrence keys
  // on initial sight, and prune persisted entries once the underlying cue
  // clears or moves to a new qualifying input (never merely on lastActivityAt).
  useEffect(() => {
    const promoted: string[] = [];
    for (const [id, info] of failuresBySource) {
      if (
        info.epoch === 1 &&
        persisted.failed[id] === info.watermark &&
        !dismissedKeys.has(info.key)
      ) {
        promoted.push(info.key);
      }
    }
    for (const [id, info] of reviewsByWorkspace) {
      if (isPersistedReviewDismissed(info, persisted.review[id]) && !dismissedKeys.has(info.key)) {
        promoted.push(info.key);
      }
    }
    if (promoted.length) setDismissedKeys((old) => addAll(old, promoted));

    if (!workspaces.length) return;
    const wsById = new Map(workspaces.map((w) => [w.id, w]));
    const sourceById = new Map(allSources.map((s) => [s.id, s]));
    const liveMissed = new Set<string>();
    for (const w of workspaces) {
      if (w.archivedAt != null) continue;
      for (const s of w.schedules ?? []) {
        if (s.status === "missed") liveMissed.add(s.id);
      }
    }
    updatePersisted((current) => {
      let changed = false;
      const review: Record<string, string | number> = {};
      for (const [id, token] of Object.entries(current.review)) {
        const ws = wsById.get(id);
        if (
          !ws ||
          ws.archivedAt != null ||
          !ws.needsReview ||
          (ws.needsReviewId !== undefined && token !== ws.needsReviewId)
        ) {
          changed = true;
        } else {
          review[id] = token;
        }
      }
      const failed: Record<string, number> = {};
      for (const [id, watermark] of Object.entries(current.failed)) {
        const src = sourceById.get(id);
        if (!src || src.archivedAt != null || !src.hasTerminalFailure) changed = true;
        else failed[id] = watermark;
      }
      const missed = current.missed.filter((id) => liveMissed.has(id));
      if (missed.length !== current.missed.length) changed = true;
      return changed ? { review, failed, missed } : null;
    });
  }, [
    workspaces,
    allSources,
    failuresBySource,
    reviewsByWorkspace,
    persisted.failed,
    persisted.review,
    dismissedKeys,
    updatePersisted,
  ]);

  const episodesRef = useRef(new Map<string, ActiveEpisode>());
  const recentDismissedRef = useRef(new Set<string>());

  const openNeed = useCallback((need: Need, source: NeedsOpenSource) => {
    const episode = episodesRef.current.get(need.id);
    const now = Date.now();
    if (episode) episode.openedAt ??= now;
    recordTelemetry("needs.open", "open", {
      episode_id: episode?.episodeId ?? telemetryId() ?? `ep-${++episodeSeq}`,
      ...need.telemetryBase,
      source,
      wait_ms: Math.max(0, Math.round(now - (episode?.enteredAt ?? now))),
    });
  }, []);

  const dismissNeed = useCallback(
    (need: Need) => {
      if (!need.dismissible) return;
      recentDismissedRef.current.add(need.id);
      recordTelemetry("needs.dismiss", "trigger", {
        ...need.telemetryBase,
        idle_ms: Math.max(0, Math.round(Date.now() - need.lastActivityAt)),
      });
      const keys = [
        ...(need.failureSources?.map((s) => s.key) ?? []),
        ...(need.reviewKey ? [need.reviewKey] : []),
      ];
      if (keys.length) setDismissedKeys((old) => addAll(old, keys));
      updatePersisted((current) => {
        const review = need.reviewKey
          ? { ...current.review, [need.id]: need.reviewToken ?? need.lastActivityAt }
          : current.review;
        const failed = need.failureSources?.length ? { ...current.failed } : current.failed;
        for (const source of need.failureSources ?? []) failed[source.id] = source.watermark;
        const missed = need.missedIds?.length
          ? [...new Set([...current.missed, ...need.missedIds])]
          : current.missed;
        return { review, failed, missed };
      });
    },
    [updatePersisted],
  );

  // Viewing the active visible workspace acknowledges non-blocking cues
  // (Failed, Missed, Review) so switching away later does not resurface them,
  // while keeping persistent sidebar red rings decoupled in activeFailureSources.
  useEffect(() => {
    if (!activeWsId || pageHidden) return;
    const ack: string[] = [];
    const rootInfo = failuresBySource.get(activeWsId);
    if (rootInfo) ack.push(rootInfo.key);
    for (const aside of asides) {
      if (aside.aside?.parentWorkspaceId === activeWsId && aside.archivedAt == null) {
        const asideInfo = failuresBySource.get(aside.id);
        if (asideInfo) ack.push(asideInfo.key);
      }
    }
    const activeWs = workspaces.find((w) => w.id === activeWsId);
    for (const s of activeWs?.schedules ?? []) {
      if (s.status === "missed") ack.push(`m:${s.id}`);
    }
    const reviewInfo = reviewsByWorkspace.get(activeWsId);
    if (reviewInfo) ack.push(reviewInfo.key);
    if (ack.length) setSeenTokens((old) => addAll(old, ack));
  }, [activeWsId, pageHidden, workspaces, asides, failuresBySource, reviewsByWorkspace]);

  const activeFailureSources = useMemo(() => {
    const active = new Set<string>();
    for (const [id, info] of failuresBySource) {
      if (
        !dismissedKeys.has(info.key) &&
        !(info.epoch === 1 && persisted.failed[id] === info.watermark)
      ) {
        active.add(id);
      }
    }
    return active;
  }, [failuresBySource, dismissedKeys, persisted.failed]);

  const dismissedMissedSet = useMemo(() => new Set(persisted.missed), [persisted.missed]);

  const summary = useMemo(() => {
    const items: Need[] = [];
    let unread = 0;
    const owners = new Map(projects.map((p) => [p.id, p]));
    const requests = new Map<string, UiDialogRequest[]>();
    const asidesByParent = new Map<string, Workspace[]>();
    for (const aside of asides) {
      const parentId = aside.aside?.parentWorkspaceId;
      if (!parentId || aside.archivedAt != null) continue;
      const list = asidesByParent.get(parentId);
      if (list) list.push(aside);
      else asidesByParent.set(parentId, [aside]);
    }
    for (const dialog of pendingDialogs) {
      const id = dialogSessionId(dialog.workspaceId, asides);
      const group = requests.get(id);
      if (group) group.push(dialog);
      else requests.set(id, [dialog]);
    }
    for (const ws of workspaces) {
      const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
      if (ws.archivedAt != null || owner?.archivedAt != null) continue;
      if (ws.id !== activeWsId && ws.unread) unread++;
      const viewing = ws.id === activeWsId && !pageHidden;
      const dialogs = requests.get(ws.id);
      const missed = viewing
        ? undefined
        : ws.schedules?.filter(
            (s) =>
              s.status === "missed" &&
              !dismissedMissedSet.has(s.id) &&
              !seenTokens.has(`m:${s.id}`),
          );
      const unacknowledgedKeys: string[] = [];
      const failureSources: FailureSourceMeta[] = [];
      const failedAsides: Workspace[] = [];
      if (!viewing) {
        for (const src of [ws, ...(asidesByParent.get(ws.id) ?? [])]) {
          const info = failuresBySource.get(src.id);
          if (info && activeFailureSources.has(src.id) && !seenTokens.has(info.key)) {
            unacknowledgedKeys.push(info.key);
            failureSources.push({ id: src.id, key: info.key, watermark: info.watermark });
            if (src !== ws) failedAsides.push(src);
          }
        }
      }
      const failed = unacknowledgedKeys.length > 0;
      const reviewInfo = reviewsByWorkspace.get(ws.id);
      const needsReview =
        !viewing &&
        !!reviewInfo &&
        !dismissedKeys.has(reviewInfo.key) &&
        !isPersistedReviewDismissed(reviewInfo, persisted.review[ws.id]) &&
        !seenTokens.has(reviewInfo.key);
      if (!dialogs?.length && !missed?.length && !failed && !needsReview) continue;

      const lastActivityAt = sourceWatermark(ws);
      const reasons: Reason[] = [...new Set(dialogs?.map((d) => dialogReasons[d.method]))];
      if (needsReview) reasons.push("Review");
      if (failed) reasons.push("Failed");
      if (missed?.length) reasons.push("Missed");
      const agents = new Map<string, AgentInfo>();
      for (const d of dialogs ?? []) {
        const source = d.workspaceId === ws.id ? ws : asides.find((a) => a.id === d.workspaceId);
        const agent = source?.agents.find((a) => a.id === d.agentId);
        if (agent) agents.set(source?.aside ? `Aside · ${agent.name}` : agent.name, agent);
      }
      for (const schedule of missed ?? []) {
        const agent = schedule.agentId
          ? ws.agents.find((a) => a.id === schedule.agentId)
          : (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
        if (agent) agents.set(agent.name, agent);
      }
      for (const aside of failedAsides) {
        const agent = aside.agents.find((a) => a.isDefault) ?? aside.agents[0];
        if (agent) agents.set(`Aside · ${agent.name}`, agent);
      }
      if (!agents.size && ws.agents.length === 1) agents.set(ws.agents[0].name, ws.agents[0]);
      items.push({
        id: ws.id,
        name: ws.name,
        context: [owner?.name ?? "Chats", ...agents.keys()].join(" · "),
        agents: [...agents.values()],
        reasons,
        dismissible: needsReview || failed || Boolean(missed?.length),
        failureKeys: failed ? unacknowledgedKeys : undefined,
        failureSources: failed ? failureSources : undefined,
        reviewKey: needsReview ? reviewInfo.key : undefined,
        reviewToken: needsReview ? (reviewInfo.token ?? lastActivityAt) : undefined,
        missedIds: missed?.length ? missed.map((s) => s.id) : undefined,
        dialogIds: dialogs?.length ? dialogs.map((d) => d.requestId) : undefined,
        lastActivityAt,
        telemetryBase: {
          workspace_id: ws.id,
          project_id: ws.projectLink?.projectId ?? null,
          role: workspaceRole(ws),
          reasons: [...reasons].sort(),
          workspace_state: workspaceState(ws),
          unread: Math.max(0, Math.floor(ws.unread ?? 0)),
          is_active: ws.id === activeWsId,
          pending_lead_review: Boolean(ws.pendingLeadReview),
          has_terminal_failure: Boolean(ws.hasTerminalFailure),
          failed_aside_count: failedAsides.length,
          missed_count: missed?.length ?? 0,
          dialog_methods: [...new Set((dialogs ?? []).map((d) => d.method))].sort(),
        },
      });
    }
    return { items, unread };
  }, [
    workspaces,
    projects,
    pendingDialogs,
    asides,
    activeWsId,
    pageHidden,
    failuresBySource,
    reviewsByWorkspace,
    activeFailureSources,
    dismissedKeys,
    persisted.review,
    seenTokens,
    dismissedMissedSet,
  ]);

  // Emit structured `needs.enter` / `needs.clear` lifecycle telemetry on episode
  // boundaries so audits can distinguish opened-and-handled vs opened-and-left
  // vs auto-cleared-on-view vs dismissed without reading history.db.
  useEffect(() => {
    const now = Date.now();
    const currentById = new Map(summary.items.map((item) => [item.id, item]));
    const wsById = new Map(workspaces.map((w) => [w.id, w]));
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const episodes = episodesRef.current;

    for (const [wsId, episode] of [...episodes]) {
      if (currentById.has(wsId)) continue;
      episodes.delete(wsId);
      const dismissed = recentDismissedRef.current.delete(wsId);
      const ws = wsById.get(wsId);
      const ownerArchived = Boolean(
        ws?.projectLink && projectById.get(ws.projectLink.projectId)?.archivedAt != null,
      );
      const openedAt = episode.openedAt;
      recordTelemetry("needs.clear", "trigger", {
        episode_id: episode.episodeId,
        ...episode.lastNeed.telemetryBase,
        is_active: wsId === activeWsId,
        clear_reason: inferClearReason(
          episode,
          ws,
          ownerArchived,
          wsId === activeWsId && !pageHidden,
          dismissed,
          recentDialogResolutions,
          seenTokens,
        ),
        dwell_ms: Math.max(0, Math.round(now - episode.enteredAt)),
        open_to_clear_ms: openedAt !== undefined ? Math.max(0, Math.round(now - openedAt)) : null,
        was_opened: openedAt !== undefined,
      });
    }

    for (const item of summary.items) {
      const ws = wsById.get(item.id);
      const existing = episodes.get(item.id);
      if (!existing) {
        recentDismissedRef.current.delete(item.id);
        const episodeId = telemetryId() ?? `ep-${++episodeSeq}`;
        episodes.set(item.id, {
          episodeId,
          enteredAt: now,
          lastNeed: item,
          hadPendingLeadReview: Boolean(ws?.pendingLeadReview),
          lastMessageAt: ws?.lastMessageAt,
        });
        recordTelemetry("needs.enter", "trigger", {
          episode_id: episodeId,
          ...item.telemetryBase,
        });
      } else {
        existing.lastNeed = item;
        existing.hadPendingLeadReview = Boolean(ws?.pendingLeadReview);
        existing.lastMessageAt = ws?.lastMessageAt;
        // Mixed dialog+cue row had only non-blocking cues dismissed; clear the
        // flag so eventual dialog resolution records its true reason.
        recentDismissedRef.current.delete(item.id);
      }
    }
  }, [
    summary.items,
    workspaces,
    projects,
    activeWsId,
    pageHidden,
    recentDialogResolutions,
    seenTokens,
  ]);

  return {
    ...summary,
    openNeed,
    dismissNeed,
    markFailureSeen,
    // Source IDs (root workspace or child Aside) whose failure is currently active
    // and has NOT been explicitly dismissed via Needs you ×.
    activeFailureSources,
  };
}

export type Attention = ReturnType<typeof useAttention>;

const reasonIcons = {
  Review: ["eye", "Waiting for your review"],
  Ask: ["question", "Waiting for an answer"],
  Confirm: ["check", "Waiting for confirmation"],
  Select: ["outline", "Choose an option"],
  Input: ["pen", "Enter a response"],
  Missed: ["clock", "Missed schedule"],
  Failed: ["alert", "Run failed"],
} as const satisfies Record<Reason, readonly [IconName, string]>;

export function NeedsAvatars({ agents, size }: { agents: AgentInfo[]; size: number }) {
  const visible = new Map(agents.map((a) => [a.name, a]));
  return (
    <span className="ws-avatars">
      {[...visible.values()].slice(0, 3).map((agent) => (
        <AgentAvatar key={agent.name} agent={agent} size={size} inline />
      ))}
    </span>
  );
}

export function NeedReasons({ reasons }: { reasons: Reason[] }) {
  return (
    <span className="needs-reasons">
      {reasons.map((reason) => {
        const [icon, description] = reasonIcons[reason];
        return (
          <span
            key={reason}
            data-reason={reason}
            role="img"
            aria-label={description}
            title={description}
          >
            <Icon name={icon} />
          </span>
        );
      })}
    </span>
  );
}
