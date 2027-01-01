import { lazy, Suspense } from "react";
import type { AgentInfo, Workspace } from "../domain/client";
import { agentState, isAgentWorking } from "../workspace/agents";
import { AgentAvatar } from "../workspace/avatar";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { sameLogicalModel } from "../workspace/models";
import type {
  ActiveAdvisor,
  ActivityRowsProps,
  Peek,
  Portrait,
  PortraitRing,
  RowDetail,
} from "./PeekRow";
import { SidebarPopover } from "./SidebarPopover";

export type { ActiveAdvisor, Peek, Portrait, PortraitRing, RowDetail } from "./PeekRow";

type PeekRowsComponent = typeof import("./SessionPeekRows").PeekRows;
let loadedPeekRows: PeekRowsComponent | null = null;
let peekRowsPromise: Promise<{ default: PeekRowsComponent }> | null = null;

export function preloadSessionPeekRows() {
  if (loadedPeekRows) return Promise.resolve({ default: loadedPeekRows });
  peekRowsPromise ??= import("./SessionPeekRows").then(
    ({ PeekRows }) => {
      loadedPeekRows = PeekRows;
      return { default: PeekRows };
    },
    (error: unknown) => {
      peekRowsPromise = null;
      throw error;
    },
  );
  return peekRowsPromise;
}

const LazyPeekRows = lazy(preloadSessionPeekRows);
const preloadPeekRows = () => {
  void preloadSessionPeekRows().catch(() => {});
};

function PeekRows(props: ActivityRowsProps) {
  if (loadedPeekRows) {
    const Loaded = loadedPeekRows;
    return <Loaded {...props} />;
  }
  return (
    <Suspense fallback={null}>
      <LazyPeekRows {...props} />
    </Suspense>
  );
}

const RING_RANK: Record<PortraitRing, number> = {
  error: 5,
  warn: 4,
  working: 3,
  subagent: 2,
  unread: 1,
  idle: 0,
};

export function hasBusyAside(advisors?: readonly ActiveAdvisor[]): boolean {
  return !!advisors?.some(
    (a) =>
      a.status === undefined ||
      a.status === "working" ||
      a.status === "retrying" ||
      a.status === "queued",
  );
}

export function SessionPeek({
  hitIds,
  session,
  activeWsId,
  onPeek,
}: {
  session: Workspace;
  activeWsId: string | null;
  onPeek: () => void;
  hitIds: ReadonlySet<string>;
}) {
  const rows = buildPortraitRows([session], { activeWsId, mode: "chat", includeIdle: true });
  return <PeekRows rows={rows.slice(0, 1)} searchHitIds={hitIds} onPeek={onPeek} />;
}

function lastResponder(ws: Workspace, fallback: AgentInfo | undefined): AgentInfo | undefined {
  const last = ws.lastExchange;
  if (last?.kind === "agent") return ws.agents.find((a) => a.id === last.agentId) ?? fallback;
  if (last === undefined && !ws.hasNewer && ws.messages.length > 0) {
    for (let i = ws.messages.length - 1; i >= 0; i--) {
      const m = ws.messages[i];
      if (m.kind === "agent" && m.agentId) {
        const found = ws.agents.find((a) => a.id === m.agentId);
        if (found) return found;
      }
    }
  }
  return fallback;
}

export interface BuildRowsOptions {
  activeWsId: string | null;
  mode: "lead" | "worker" | "project" | "chat";
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeFailureSources?: ReadonlySet<string>;
  includeIdle?: boolean;
}

export function buildPortraitRows(sessions: Workspace[], opts: BuildRowsOptions): Portrait[] {
  const { activeWsId, mode, asideActivity, activeFailureSources, includeIdle = false } = opts;
  const rows: Portrait[] = [];
  const collapsed = mode === "project";

  // A shared portrait may have multiple destinations. Only merge activities within a session.
  function add(sessionId: string, agent: AgentInfo, detail: RowDetail) {
    const existing =
      (collapsed || detail.advisor) &&
      rows.find(
        ({ agent: member, sessionId: owner }) =>
          owner === sessionId &&
          member.name === agent.name &&
          member.avatar === agent.avatar &&
          (collapsed || sameLogicalModel(member.model, agent.model)),
      );
    if (existing) {
      if (detail.advisor && existing.ring === "idle") {
        existing.details = [];
      }
      if (RING_RANK[detail.ring] > RING_RANK[existing.ring]) existing.ring = detail.ring;
      existing.activityAt = Math.max(existing.activityAt, detail.activityAt);
      existing.details.push(detail);
    } else {
      rows.push({
        sessionId,
        agent,
        ring: detail.ring,
        activityAt: detail.activityAt,
        details: [detail],
      });
    }
  }

  for (const ws of sessions) {
    const lead =
      ws.projectLink?.role === "lead" && (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
    const agents = lead ? [lead, ...ws.agents.filter((a) => a !== lead)] : ws.agents;
    const unreadCount = ws.id === activeWsId ? 0 : (ws.unread ?? 0);
    const missed = ws.schedules?.filter((s) => s.status === "missed") ?? [];
    const baseAt = ws.lastMessageAt ?? ws.createdAt;
    const hasFailure =
      !!ws.hasTerminalFailure && (activeFailureSources ? activeFailureSources.has(ws.id) : true);
    const defaultAgent = lead || (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
    const responder =
      unreadCount > 0 || hasFailure || includeIdle ? lastResponder(ws, defaultAgent) : undefined;

    for (const agent of agents) {
      const retrying = !!agent.retryLabel || !!agent.networkWaiting;
      const working = isAgentWorking(agent);
      const waiting = !working && agentState(agent) === "waiting";
      const missedSchedule = missed.find((s) =>
        s.agentId ? s.agentId === agent.id : agent === defaultAgent,
      );
      const failedForAgent = hasFailure && agent === responder;
      const unreadForAgent = unreadCount > 0 && agent === responder;

      let ring: PortraitRing = "idle";
      if (failedForAgent) ring = "error";
      else if (retrying || missedSchedule) ring = "warn";
      else if (working) ring = "working";
      else if (waiting) ring = "subagent";
      else if (unreadForAgent) ring = "unread";

      if (ring === "idle" && !(includeIdle && agent === responder)) continue;

      const context = collapsed
        ? agent === lead && ws.lastExchange?.kind !== "user"
          ? agent.name.toLowerCase() === "lead"
            ? undefined
            : "Lead"
          : lead
            ? "Lead session"
            : ws.name
        : undefined;
      add(ws.id, agent, {
        session: ws,
        agent,
        ring,
        working: ring === "working" || (ring === "warn" && working),
        waiting,
        unreadCount: unreadForAgent ? unreadCount : 0,
        missedLabel: missedSchedule ? `Missed: ${missedSchedule.text}` : undefined,
        activityAt: agent.lastStreamAt ?? baseAt,
        context,
      });
    }
  }

  for (const ws of sessions) {
    const baseAt = ws.lastMessageAt ?? ws.createdAt;
    for (const advisor of asideActivity?.get(ws.id) ?? []) {
      const status = advisor.status ?? "working";
      if (status === "queued") continue;
      if (status === "failed" && activeFailureSources && !activeFailureSources.has(advisor.asideId))
        continue;
      const at = advisor.activityAt ?? baseAt;
      const ring: PortraitRing =
        status === "failed"
          ? "error"
          : status === "retrying"
            ? "warn"
            : status === "working"
              ? "subagent"
              : "unread";
      const context = collapsed ? ws.name : undefined;
      add(ws.id, advisor.agent, {
        session: ws,
        agent: advisor.agent,
        ring,
        working: status === "working" || status === "retrying",
        waiting: false,
        unreadCount: status === "unread" ? 1 : 0,
        activityAt: at,
        context,
        advisor,
      });
    }
  }

  return rows.sort((a, b) => RING_RANK[b.ring] - RING_RANK[a.ring] || b.activityAt - a.activityAt);
}

const RING_CLASS: Record<PortraitRing, string | undefined> = {
  error: "ring-error",
  warn: "ring-warn",
  working: "ring-working",
  subagent: "ring-subagent",
  unread: "ring-unread",
  idle: undefined,
};

export function AgentStack({
  label,
  onPeek,
  rows,
  mode,
  sidebarOpen,
}: {
  label: string;
  onPeek: Peek;
  rows: Portrait[];
  mode: BuildRowsOptions["mode"];
  sidebarOpen: boolean;
}) {
  // Keep the most urgent portraits first. The narrow layout hides the third
  // without filtering any destination out of Peek.
  const visible: Portrait[] = [];
  for (const row of rows) {
    if (
      mode === "project" &&
      visible.some(
        ({ agent }) => agent.name === row.agent.name && agent.avatar === row.agent.avatar,
      )
    )
      continue;
    visible.push(row);
    if (visible.length === 3) break;
  }

  return (
    <span
      className="agent-stack"
      onPointerEnter={preloadPeekRows}
      onFocus={preloadPeekRows}
      onClick={(e) => e.stopPropagation()}
    >
      <SidebarPopover
        label={`Agents in ${label}`}
        heading={label}
        sidebarOpen={sidebarOpen}
        hoverPreview
        triggerClass="ws-avatars activity-trigger"
        className="activity-popover"
        triggerContent={visible.map(({ agent, ring }) => (
          <span key={agent.id} className={RING_CLASS[ring]}>
            <AgentAvatar agent={agent} size={visible.length > 1 ? 16 : 18} inline />
          </span>
        ))}
      >
        {(open) => open && <PeekRows rows={rows} onPeek={onPeek} />}
      </SidebarPopover>
    </span>
  );
}

// Quiet desktop eye button for rows that currently have no avatar stack
// (idle & read sessions), exposing the exact same Peek popover on hover/click.
export function RowPeekButton({
  label,
  sessions,
  activeWsId,
  mode,
  sidebarOpen,
  asideActivity,
  activeFailureSources,
  onPeek,
}: {
  label: string;
  sessions: Workspace[];
  activeWsId: string | null;
  mode: "lead" | "worker" | "project" | "chat";
  sidebarOpen: boolean;
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeFailureSources?: ReadonlySet<string>;
  onPeek: Peek;
}) {
  return (
    <span
      className="row-peek-host"
      onPointerEnter={preloadPeekRows}
      onFocus={preloadPeekRows}
      onClick={(e) => e.stopPropagation()}
    >
      <SidebarPopover
        label={`Peek ${label}`}
        heading={label}
        icon="eye"
        sidebarOpen={sidebarOpen}
        hoverPreview
        triggerClass="row-peek-trigger"
        className="activity-popover"
      >
        {(open) =>
          open && (
            <PeekRows
              rows={buildPortraitRows(sessions, {
                activeWsId,
                mode,
                asideActivity,
                activeFailureSources,
                includeIdle: true,
              })}
              onPeek={onPeek}
            />
          )
        }
      </SidebarPopover>
    </span>
  );
}

const loadMobilePeek = () => import("./MobilePeekPopover");

// Controlled bottom Peek sheet used by mobile long-press on any sidebar row.
// Resolves session IDs against the live store so on-demand tail loads and status
// updates populate immediately while the sheet is open.
export function MobilePeekSheet({
  target,
  workspaces,
  activeWsId,
  asideActivity,
  activeFailureSources,
  sidebarOpen,
  onPeek,
  onClose,
}: {
  target: {
    label: string;
    sessionIds: string[];
    mode: "lead" | "worker" | "project" | "chat";
  } | null;
  workspaces: Workspace[];
  activeWsId: string | null;
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeFailureSources?: ReadonlySet<string>;
  sidebarOpen: boolean;
  onPeek: Peek;
  onClose: () => void;
}) {
  if (!target) return null;
  const liveById = new Map(workspaces.map((w) => [w.id, w]));
  const liveSessions = target.sessionIds
    .map((wsId) => liveById.get(wsId))
    .filter((w): w is Workspace => !!w && w.archivedAt == null);
  const rows = buildPortraitRows(liveSessions, {
    activeWsId,
    mode: target.mode,
    asideActivity,
    activeFailureSources,
    includeIdle: true,
  });

  return (
    <LazyOverlay
      loader={loadMobilePeek}
      properties={{
        label: target.label,
        sidebarOpen,
        onClose,
        children: <PeekRows rows={rows} onPeek={onPeek} onClose={onClose} />,
      }}
      loading={null}
      error={(retry) => (
        <button type="button" className="btn-inline" onClick={retry}>
          Retry preview
        </button>
      )}
    />
  );
}
