import type { ArchiveActions } from "./ArchiveContents";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { SidebarPopover } from "./SidebarPopover";
import type { QuotaState } from "../../../shared/quota";
import {
  memo,
  useCallback,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import type { Workspace, Project, SystemStatus } from "../domain/client";
import { archivedFolderLabel, groupWorkspaces, type WorkspaceGroup } from "./groups";
import { CopyButton } from "../ui/CopyButton";
import { Icon, type IconName } from "../ui/Icon";
import { ReportingAction } from "../workspace/ReportSwitch";
import {
  AgentStack,
  buildPortraitRows,
  hasBusyAside,
  MobilePeekSheet,
  RowPeekButton,
  type ActiveAdvisor,
  type Peek,
} from "./AgentStack";
import { DEFAULT_BRANCH, workspaceStatus } from "../workspace/agents";
import { formatRelative } from "../ui/format";
import { ReviewTag, RoleTag } from "../workspace/RoleTag";
import { NameInput } from "../project/NameInput";
import { ConfirmDialog } from "../workspace/ConfirmDialog";
import { DialogFrame } from "../workspace/DialogFrame";
import { QuotaPanel } from "./QuotaPanel";
import { NeedsAvatars, NeedReasons, type Attention } from "../workspace/attention";
import { StreamSilence } from "./StreamSilence";
import { SidebarDebug } from "./SidebarDebug";

function gitTitle(git: { dirty: number; ahead: number; behind: number }): string {
  const parts: string[] = [];
  if (git.dirty) parts.push(`${git.dirty} changed file${git.dirty === 1 ? "" : "s"}`);
  if (git.ahead) parts.push(`${git.ahead} ahead`);
  if (git.behind) parts.push(`${git.behind} behind`);
  return parts.length ? parts.join(", ") : "clean";
}

function SessionCue({ workspace, connected }: { workspace: Workspace; connected: boolean }) {
  return connected ? <StreamSilence workspace={workspace} /> : null;
}

function showRowMenu(e: React.MouseEvent<HTMLElement>) {
  // A touch hold belongs to Peek. Don't replace native text editing menus.
  if ((e.target as Element).closest("input, select, [popover]")) return;
  const trigger = e.currentTarget.querySelector<HTMLButtonElement>(".ws-actions-toggle");
  if (!trigger || !window.matchMedia("(hover: hover)").matches) return;
  e.preventDefault();
  if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
}

function RowMenu({
  name,
  sidebarOpen,
  chat,
  deletion,
  children,
}: {
  name: string;
  sidebarOpen?: boolean;
  chat?: { agents: Workspace["agents"]; promote: (primary?: string) => void };
  deletion: ReactNode;
  children: ReactNode;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const [promoting, setPromoting] = useState(false);
  const [choice, setChoice] = useState<string>();
  const agents = chat?.agents ?? [];
  const primary =
    agents.length > 1
      ? (agents.find((a) => a.id === choice) ?? agents.find((a) => a.isDefault) ?? agents[0]).id
      : undefined;
  const focusMenu = useCallback((node: HTMLDivElement | null) => {
    node?.querySelector("button")?.focus({ preventScroll: true });
  }, []);
  return (
    <span
      className="row-menu-host"
      ref={host}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <SidebarPopover
        label={`Actions for ${name}`}
        heading={null}
        icon="pending"
        sidebarOpen={sidebarOpen ?? true}
        triggerClass="ws-actions-toggle"
        className={promoting ? "promote-popover" : "row-menu-popover"}
        onOpenChange={(open) => {
          if (!open) {
            setPromoting(false);
            setChoice(undefined);
          }
        }}
      >
        {(open) =>
          open &&
          (promoting && chat ? (
            <div
              role="dialog"
              aria-label={`Promote ${name} to project`}
              className="promote-content"
            >
              <header>
                <h2>Promote {name} to a project?</h2>
              </header>
              <p className="promote-body">
                This chat becomes the lead session. This can’t be undone.
              </p>
              {primary !== undefined && (
                <label className="promote-primary">
                  Primary Lead
                  <Icon name="lead" />
                  <select
                    autoFocus
                    value={primary}
                    onChange={(event) => setChoice(event.target.value)}
                  >
                    {agents.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="promote-actions">
                <button
                  type="button"
                  autoFocus={primary === undefined}
                  className="btn-secondary"
                  onClick={(e) => {
                    e.currentTarget.closest("section")?.hidePopover();
                    host.current?.querySelector("button")?.focus({ preventScroll: true });
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={(e) => {
                    e.currentTarget.closest("section")?.hidePopover();
                    chat.promote(primary);
                  }}
                >
                  Promote
                </button>
              </div>
            </div>
          ) : (
            <div
              className="row-menu-items"
              ref={focusMenu}
              onClick={(e) => {
                const action = (e.target as Element).closest("button");
                if (action && !action.matches(".copy-menu-item"))
                  e.currentTarget.closest("section")?.hidePopover();
              }}
            >
              {children}
              {chat && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPromoting(true);
                  }}
                >
                  <Icon name="lead" /> Promote to project…
                </button>
              )}
              {deletion}
            </div>
          ))
        }
      </SidebarPopover>
    </span>
  );
}

export interface SidebarProps extends ArchiveActions {
  onPeek: Peek;
  workspaces: Workspace[];
  projects?: Project[];
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeWsId: string | null;
  connected: boolean;
  sidebarOpen?: boolean;
  committedProjectId: string | null;
  peekWsId: string | null;
  attention?: Attention;
  projectOrder?: string[];
  sessionOrder?: Record<string, string[]>;
  systemStatus: SystemStatus | null;
  quota?: QuotaState | null;
  onRefreshQuota?: (force?: boolean) => void;
  now?: number;
  onSelect: (wsId: string, source?: "project" | "session") => void;
  onOpenPalette: () => void;
  onViewChanges: (wsId: string) => void;
  onSearchSession: (wsId: string) => void;
  onCopySessionLink: (wsId: string, signal: AbortSignal) => Promise<void>;
  onSetReporting: (wsId: string, reports: boolean) => void;
  onCreateChat: () => void;
  onPromote: (wsId: string, primaryAgentId?: string) => void;
  onAttach: (projectId: string, root: string) => void;
  onOrderProjects: (ids: string[]) => void;
  onOrderSessions: (projectId: string, ids: string[]) => void;
  onDelete: (wsId: string) => void;
  onDeleteProject?: (projectId: string) => void;
  onCreateProject: () => void;
  onCreateIn: (cwd: string) => void;
  onReplayDemo: () => void;
  onDebugSnapshot: (localFeedback: () => boolean) => void | Promise<unknown>;
  onArchiveWorkspace?: (wsId: string) => void;
  onArchiveProject?: (projectId: string) => void;
  onRenameChat?: (workspaceId: string, title: string) => void;
  onRenameProject?: (projectId: string, name: string) => void;
  onOpenUsage?: () => void;
}

function NeedsYou({
  attention,
  sidebarOpen,
  onPeek,
}: Pick<SidebarProps, "attention" | "sidebarOpen" | "onPeek">) {
  if (!attention?.items.length) return null;
  return (
    <SidebarPopover
      label="Needs you"
      hint={`${attention.items.length} pending session${attention.items.length === 1 ? "" : "s"}`}
      sidebarOpen={sidebarOpen ?? true}
      triggerClass="needs-trigger"
      className="needs-popover"
      triggerContent={
        <>
          Needs you
          <span className="attention-badge attention-badge-needs">{attention.items.length}</span>
          <NeedsAvatars agents={attention.items.flatMap((item) => item.agents)} size={18} />
        </>
      }
    >
      {(open) =>
        open &&
        attention.items.map((item) => {
          const { id, name, context, reasons, agents, failureKeys, dismissible } = item;
          return (
            <div key={id} className="needs-row">
              <button
                type="button"
                onClick={(e) => {
                  e.currentTarget.closest("section")?.hidePopover();
                  attention.openNeed(item, "sidebar");
                  if (failureKeys?.length) attention.markFailureSeen(failureKeys);
                  onPeek(id);
                }}
              >
                {agents.length ? (
                  <NeedsAvatars agents={agents} size={26} />
                ) : (
                  <Icon name="agents" />
                )}
                <span className="needs-title">
                  <strong className="clip">{name}</strong>
                  <small className="clip">{context}</small>
                </span>
                <NeedReasons reasons={reasons} />
              </button>
              {dismissible && (
                <button
                  type="button"
                  className="btn-inline icon-btn"
                  aria-label={`Dismiss ${name}`}
                  title="Dismiss"
                  onClick={() => attention.dismissNeed(item)}
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
          );
        })
      }
    </SidebarPopover>
  );
}

const loadArchive = () => import("./ArchiveContents");

function activate(e: React.KeyboardEvent<HTMLElement>) {
  if (e.target !== e.currentTarget || !["Enter", " "].includes(e.key)) return;
  e.preventDefault();
  e.currentTarget.click();
}

type PillRect = { left: number; top: number; width: number; height: number };

export const Sidebar = memo(function Sidebar(p: SidebarProps) {
  const now = p.now ?? Date.now();
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [attach, setAttach] = useState<Project | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [mobilePeek, setMobilePeek] = useState<{
    label: string;
    sessionIds: string[];
    mode: "lead" | "worker" | "project" | "chat";
  } | null>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const longPressOrigin = useRef<{ x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  useEffect(() => () => clearTimeout(longPressTimer.current), []);
  const clearLongPress = useCallback(() => {
    clearTimeout(longPressTimer.current);
    longPressTimer.current = undefined;
    longPressOrigin.current = null;
  }, []);
  function longPressProps(
    label: string,
    sessions: Workspace[],
    mode: "lead" | "worker" | "project" | "chat",
  ) {
    if (!sessions.length) return {};
    const sessionIds = sessions.map((s) => s.id);
    return {
      onTouchStart: (e: React.TouchEvent<HTMLElement>) => {
        if (e.touches.length !== 1) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("button, input, a")) return;
        const touch = e.touches[0];
        clearLongPress();
        longPressOrigin.current = { x: touch.clientX, y: touch.clientY };
        longPressTimer.current = setTimeout(() => {
          suppressClick.current = true;
          setMobilePeek({ label, sessionIds, mode });
          longPressTimer.current = undefined;
        }, 420);
      },
      onTouchMove: (e: React.TouchEvent<HTMLElement>) => {
        const origin = longPressOrigin.current;
        if (!origin || !e.touches.length) return;
        const touch = e.touches[0];
        if (Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) > 10) clearLongPress();
      },
      onTouchEnd: clearLongPress,
      onTouchCancel: clearLongPress,
    };
  }
  const activeFailureSources = p.attention?.activeFailureSources;
  const deleting = p.workspaces.find((ws) => ws.id === deleteId && ws.projectLink?.role !== "lead");
  const model = useMemo(
    () => groupWorkspaces(p.workspaces, p.projects, p.projectOrder, p.sessionOrder),
    [p.workspaces, p.projects, p.projectOrder, p.sessionOrder],
  );
  const { groups, owners, chats } = model;
  const current = groups.find(
    (g) => g.project.id === p.committedProjectId && g.project.archivedAt == null,
  );
  const other = groups.filter(
    (g) =>
      g !== current &&
      (g.project.archivedAt == null ||
        g.live.concat(g.past).some((w) => w.id === p.peekWsId) ||
        g.lead?.id === p.peekWsId),
  );
  const active = p.workspaces.find((ws) => ws.id === p.activeWsId);
  const activeProject = active?.projectLink && owners.get(active.projectLink.projectId);
  const activeArchive = active?.archivedAt != null ? active : undefined;
  const archiveCount =
    model.archived.length + groups.filter((g) => g.project.archivedAt != null).length;
  const list = useRef<HTMLDivElement>(null);
  const lastPositions = useRef(new Map<string, number>());
  const previous = useRef(p.committedProjectId);
  useLayoutEffect(() => {
    const root = list.current!;
    const next = new Map<string, number>();
    const changed = previous.current !== p.committedProjectId;
    previous.current = p.committedProjectId;
    const scroll = root.scrollTop;
    if (changed) root.scrollTop = 0;
    for (const el of root.querySelectorAll<HTMLElement>("[data-focus-project]")) {
      const id = el.dataset.focusProject!;
      const y = el.offsetTop;
      next.set(id, y);
      const before = lastPositions.current.get(id);
      if (
        !changed ||
        id !== p.committedProjectId ||
        before == null ||
        !el.animate ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        continue;
      el.animate(
        [{ transform: `translateY(${before - scroll - y}px)` }, { transform: "translateY(0)" }],
        {
          duration: 310,
          easing: "ease-out",
        },
      );
      el.querySelectorAll(".ws-group-items > .task-item").forEach((item, i) =>
        item.animate(
          [
            { opacity: 0, transform: "translateY(-5px)" },
            { opacity: 1, transform: "translateY(0)" },
          ],
          { duration: 180, delay: i * 28, fill: "backwards" },
        ),
      );
    }
    lastPositions.current = next;
  }, [p.committedProjectId, model, p.peekWsId]);

  const [activePill, setActivePill] = useState<PillRect | null>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const pillAnimRef = useRef<Animation | null>(null);
  const pillRectRef = useRef<PillRect | null>(null);
  const pendingGlideRef = useRef<{ from: PillRect; to: PillRect } | null>(null);
  const prevActive = useRef<{ wsId: string | null; projectId: string | null }>({
    wsId: null,
    projectId: null,
  });

  const cancelPillAnimation = useCallback(() => {
    if (pillAnimRef.current) {
      pillAnimRef.current.cancel();
      pillAnimRef.current = null;
    }
    pendingGlideRef.current = null;
  }, []);

  const measureActivePill = useCallback(
    (animate: boolean) => {
      const root = list.current;
      if (!root) return;
      const row = root.querySelector<HTMLElement>(
        ":is(.ws-group-header, .task-item).active:not(.task-item-archived)",
      );
      if (!row || !row.offsetWidth || !row.offsetHeight) {
        cancelPillAnimation();
        pillRectRef.current = null;
        setActivePill(null);
        return;
      }
      let left = 0;
      let top = 0;
      let cur: HTMLElement | null = row;
      while (cur && cur !== root) {
        left += cur.offsetLeft;
        top += cur.offsetTop;
        cur = cur.offsetParent as HTMLElement | null;
      }
      if (cur !== root) {
        cancelPillAnimation();
        pillRectRef.current = null;
        setActivePill(null);
        return;
      }
      const next = { left, top, width: row.offsetWidth, height: row.offsetHeight };
      const prev = pillRectRef.current;
      if (
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.height === next.height
      ) {
        return;
      }
      if (animate && prev) {
        const pill = pillRef.current;
        let from = prev;
        if (pill && pillAnimRef.current) {
          const rootRect = root.getBoundingClientRect();
          const curRect = pill.getBoundingClientRect();
          from = {
            left: curRect.left - rootRect.left + root.scrollLeft - root.clientLeft,
            top: curRect.top - rootRect.top + root.scrollTop - root.clientTop,
            width: curRect.width,
            height: curRect.height,
          };
        }
        pendingGlideRef.current = { from, to: next };
      } else {
        cancelPillAnimation();
      }
      pillRectRef.current = next;
      setActivePill(next);
    },
    [cancelPillAnimation],
  );

  useLayoutEffect(() => {
    const sameProject = prevActive.current.projectId === p.committedProjectId;
    const changedWs = prevActive.current.wsId !== null && prevActive.current.wsId !== p.activeWsId;
    prevActive.current = { wsId: p.activeWsId, projectId: p.committedProjectId };
    if (!sameProject) cancelPillAnimation();
    measureActivePill(sameProject && changedWs);
  }, [
    p.activeWsId,
    p.committedProjectId,
    model,
    p.peekWsId,
    renaming,
    measureActivePill,
    cancelPillAnimation,
  ]);

  useLayoutEffect(() => {
    const pending = pendingGlideRef.current;
    const pill = pillRef.current;
    if (!pending || !pill) return;
    pendingGlideRef.current = null;
    if (pillAnimRef.current) {
      pillAnimRef.current.cancel();
      pillAnimRef.current = null;
    }
    if (!pill.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const { from, to } = pending;
    const dy = Math.abs(to.top - from.top);
    const sameSize =
      Math.abs(from.width - to.width) < 0.5 && Math.abs(from.height - to.height) < 0.5;
    const duration = Math.round(Math.min(360, Math.max(250, 240 + dy * 0.22)));
    const keyframes: Keyframe[] = sameSize
      ? [
          { transform: `translate3d(${from.left}px, ${from.top}px, 0)` },
          { transform: `translate3d(${to.left}px, ${to.top}px, 0)` },
        ]
      : [
          {
            transform: `translate3d(${from.left}px, ${from.top}px, 0)`,
            width: `${from.width}px`,
            height: `${from.height}px`,
          },
          {
            transform: `translate3d(${to.left}px, ${to.top}px, 0)`,
            width: `${to.width}px`,
            height: `${to.height}px`,
          },
        ];
    const anim = pill.animate(keyframes, {
      duration,
      easing: "cubic-bezier(0.32, 0.72, 0, 1)",
    });
    pillAnimRef.current = anim;
    const clear = () => {
      if (pillAnimRef.current === anim) pillAnimRef.current = null;
    };
    anim.addEventListener("finish", clear);
    anim.addEventListener("cancel", clear);
  }, [activePill]);

  useLayoutEffect(() => {
    const root = list.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measureActivePill(false));
    ro.observe(root);
    return () => {
      ro.disconnect();
      cancelPillAnimation();
    };
  }, [measureActivePill, cancelPillAnimation]);

  const dragImage = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ id: string; project?: string } | null>(null);
  function finishDrag() {
    drag.current = null;
    list.current
      ?.querySelectorAll("[data-reorder]")
      .forEach((row) => row.removeAttribute("data-reorder"));
  }
  function reorder(id: string, group?: WorkspaceGroup) {
    const project = group?.project.id;
    function side(e: React.DragEvent<HTMLElement>) {
      const { top, height } = e.currentTarget.getBoundingClientRect();
      return e.clientY < top + height / 2 ? "before" : "after";
    }
    const move = (source: string, placement: "before" | "after" | number) => {
      const ids = group
        ? group.items.map((w) => w.id)
        : other.filter((g) => g.project.archivedAt == null).map((g) => g.project.id);
      const from = ids.indexOf(source);
      const order = ids.filter((item) => item !== source);
      const destination =
        typeof placement === "number"
          ? from + placement
          : order.indexOf(id) + Number(placement === "after");
      if (from < 0 || destination < 0 || from === destination || destination >= ids.length) return;
      order.splice(destination, 0, source);
      if (project) p.onOrderSessions(project, order);
      else {
        // Reinsert the hidden current and archived projects in their manual slots.
        let i = 0;
        p.onOrderProjects(
          groups.map((g) => (ids.includes(g.project.id) ? order[i++] : g.project.id)),
        );
      }
    };
    return {
      draggable: true,
      onDragStart: (e: React.DragEvent<HTMLElement>) => {
        if (e.target !== e.currentTarget) return e.preventDefault();
        drag.current = { id, project };
        e.currentTarget.dataset.reorder = "source";
        // Keep native edge scrolling and Escape, but leave the preview in the list.
        e.dataTransfer.setDragImage(dragImage.current!, 0, 0);
        e.dataTransfer.effectAllowed = "move";
      },
      onDragOver: (e: React.DragEvent<HTMLElement>) => {
        if (!drag.current || drag.current.project !== project || drag.current.id === id) return;
        e.preventDefault();
        e.currentTarget.dataset.reorder = side(e);
      },
      onDragLeave: (e: React.DragEvent<HTMLElement>) => {
        if (
          e.currentTarget.dataset.reorder !== "source" &&
          !e.currentTarget.contains(e.relatedTarget as Node | null)
        )
          delete e.currentTarget.dataset.reorder;
      },
      onDrop: (e: React.DragEvent<HTMLElement>) => {
        e.preventDefault();
        if (drag.current && drag.current.project === project && drag.current.id !== id)
          move(drag.current.id, side(e));
        finishDrag();
      },
      onDragEnd: finishDrag,
      onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
        if (e.target === e.currentTarget && e.altKey && ["ArrowUp", "ArrowDown"].includes(e.key)) {
          e.preventDefault();
          move(id, e.key === "ArrowUp" ? -1 : 1);
        } else activate(e);
      },
    };
  }

  function rowAction(
    icon: IconName,
    label: string,
    action: () => void,
    className = "task-archive",
  ) {
    return (
      <button
        type="button"
        className={className}
        aria-label={label}
        title={label}
        onClick={(e) => {
          e.stopPropagation();
          action();
        }}
      >
        <Icon name={icon} />
      </button>
    );
  }
  function deleteButton(ws: Workspace) {
    const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
    const project = ws.projectLink?.role === "lead" ? owner?.id : undefined;
    if (owner?.status === "sealed" && (!project || !p.onDeleteProject)) return null;
    const label = project ? "Delete project" : owner ? "Delete session" : "Delete chat";
    return (
      <button
        type="button"
        title={label}
        aria-label={label}
        className="row-menu-delete"
        onClick={() => {
          if (project && p.onDeleteProject) p.onDeleteProject(project);
          else setDeleteId(ws.id);
        }}
      >
        <Icon name="trash" />
        {label}…
      </button>
    );
  }

  function contextMenu(e: React.MouseEvent<HTMLElement>) {
    if (suppressClick.current || longPressTimer.current) e.preventDefault();
    else showRowMenu(e);
  }

  function renameInput(
    { id, name }: Workspace | Project,
    label: string,
    rename: SidebarProps["onRenameChat"],
  ) {
    return (
      <NameInput
        name={name}
        label={label}
        className="ws-group-rename"
        onDone={(next) => {
          setRenaming(null);
          if (next) rename?.(id, next);
        }}
      />
    );
  }
  const peekOptions = {
    activeWsId: p.activeWsId,
    asideActivity: p.asideActivity,
    activeFailureSources,
  };
  const peekActions = { sidebarOpen: p.sidebarOpen ?? true, onPeek: p.onPeek };
  function sessionRow(ws: Workspace, group?: WorkspaceGroup, peek = false) {
    const archived = ws.archivedAt != null;
    const canRename = !group && !archived && !ws.projectLink && p.onRenameChat;
    if (canRename && renaming === ws.id)
      return (
        <div key={ws.id} className={`task-item${ws.id === p.activeWsId ? " active" : ""}`}>
          {renameInput(ws, "Chat title", p.onRenameChat)}
        </div>
      );
    const state = archived
      ? "idle"
      : workspaceStatus(ws, hasBusyAside(p.asideActivity?.get(ws.id)));
    const rowMode = group ? "worker" : "chat";
    const portraits = archived ? [] : buildPortraitRows([ws], { ...peekOptions, mode: rowMode });
    const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
    const canArchive =
      !archived &&
      p.onArchiveWorkspace &&
      ws.projectLink?.role !== "lead" &&
      owner?.status !== "sealed" &&
      state === "idle" &&
      !ws.queued;
    const time = archived ? formatRelative(ws.lastMessageAt ?? ws.createdAt, now) : "";
    const folder = archived && owner?.root ? archivedFolderLabel(ws, owner) : null;
    return (
      <div
        key={ws.id}
        role="button"
        tabIndex={0}
        {...(group && !archived && !peek ? reorder(ws.id, group) : { onKeyDown: activate })}
        {...(!archived ? longPressProps(ws.name, [ws], rowMode) : {})}
        className={`task-item ${archived ? "task-item-archived " : ""}${ws.id === p.activeWsId ? "active" : ""}`}
        title={archived ? `Archived · ${time} · ${ws.cwd}` : ws.cwd}
        onContextMenu={contextMenu}
        onClick={() => {
          if (suppressClick.current) {
            suppressClick.current = false;
            return;
          }
          (archived || owner?.archivedAt != null ? p.onPeek : p.onSelect)(ws.id);
        }}
      >
        {portraits.length > 0 && (
          <AgentStack {...peekActions} label={ws.name} rows={portraits} mode={rowMode} />
        )}
        <div className="task-info">
          <div className="task-name">
            <span className="task-name-text">
              {archived ? (
                <Icon name="archive" className="task-archived-icon" />
              ) : (
                <RoleTag link={ws.projectLink} />
              )}
              <span
                className="clip"
                title={ws.name}
                onDoubleClick={canRename ? () => setRenaming(ws.id) : undefined}
              >
                {ws.name}
              </span>
            </span>
            {!archived && <ReviewTag session={ws} />}
            {!archived && <SessionCue workspace={ws} connected={p.connected} />}
          </div>
          {folder && <div className="task-meta">{folder}</div>}
        </div>
        <span className="task-hover">
          {canArchive &&
            rowAction("archive", "Archive session", () => p.onArchiveWorkspace!(ws.id))}
          {archived &&
            owner?.status !== "sealed" &&
            rowAction("undo", "Restore session", () => p.onRestore(ws.id))}
          <RowMenu
            deletion={deleteButton(ws)}
            name={ws.name}
            sidebarOpen={p.sidebarOpen}
            chat={
              !archived && !ws.projectLink
                ? { agents: ws.agents, promote: (primary) => p.onPromote(ws.id, primary) }
                : undefined
            }
          >
            <button type="button" onClick={() => p.onViewChanges(ws.id)}>
              <Icon name="changes" />
              View changes
            </button>
            <button type="button" onClick={() => p.onSearchSession(ws.id)}>
              <Icon name="search" />
              Search in session
            </button>
            <CopyButton
              variant="menu"
              label="Copy session link"
              source={ws.id}
              copy={(signal) => p.onCopySessionLink(ws.id, signal)}
            />
            {canRename && (
              <button type="button" onClick={() => setRenaming(ws.id)}>
                <Icon name="pen" />
                Rename chat
              </button>
            )}
            {owner?.status !== "sealed" && (
              <ReportingAction
                link={ws.projectLink}
                onSet={(reports) => p.onSetReporting(ws.id, reports)}
              />
            )}
          </RowMenu>
          {!archived && portraits.length === 0 && (
            <RowPeekButton
              {...peekActions}
              {...peekOptions}
              label={ws.name}
              sessions={[ws]}
              mode={rowMode}
            />
          )}
        </span>
      </div>
    );
  }
  function renderGroup(group: WorkspaceGroup) {
    const { project, lead, items, past } = group;
    const { id, name } = project;
    const expanded = group === current;
    const peek =
      !expanded &&
      (lead?.id === p.peekWsId ? lead : [...items, ...past].find((w) => w.id === p.peekWsId));
    const sessions = (lead ? [lead] : [])
      .concat(expanded ? [] : items)
      .filter((w) => w !== peek && w.archivedAt == null);
    const groupMode = expanded ? "lead" : "project";
    const portraits = buildPortraitRows(sessions, { ...peekOptions, mode: groupMode });
    const git = lead?.git;
    const editing = renaming === id;
    const canEdit = project.status !== "sealed" && !project.archivedAt;
    const leadDelete = lead && (canEdit || project.status === "sealed") && deleteButton(lead);
    const hasActions = canEdit || Boolean(leadDelete);
    const target = lead ?? items[0] ?? past[0];
    return (
      <div key={id} className={`ws-group${peek ? " ws-peek" : ""}`} data-focus-project={id}>
        <div
          className={`ws-group-header ws-group-project${lead?.id === p.activeWsId ? " active" : ""}${expanded ? " current" : ""}`}
          onContextMenu={editing ? undefined : contextMenu}
          title={lead ? `Open the lead of ${name}` : (project.root ?? "No repository")}
          role="button"
          tabIndex={0}
          {...(!expanded && !project.archivedAt && !editing
            ? reorder(id)
            : { onKeyDown: activate })}
          {...(!editing && !project.archivedAt ? longPressProps(name, sessions, groupMode) : {})}
          onClick={() => {
            if (suppressClick.current) {
              suppressClick.current = false;
              return;
            }
            if (!target || editing) return;
            if (project.archivedAt) p.onPeek(target.id);
            else p.onSelect(target.id, "project");
          }}
        >
          {portraits.length > 0 && (
            <AgentStack {...peekActions} label={name} rows={portraits} mode={groupMode} />
          )}
          {peek && <Icon name="eye" />}
          {editing ? (
            renameInput(project, "Project name", p.onRenameProject)
          ) : (
            <span className="ws-group-title">
              <span
                className="clip ws-group-label"
                {...(canEdit &&
                  p.onRenameProject && {
                    title: "Double-click to rename",
                    onDoubleClick: (e: React.MouseEvent) => {
                      e.stopPropagation();
                      setRenaming(id);
                    },
                  })}
              >
                {name}
              </span>
              {project.status === "sealed" && (
                <span
                  className="ws-group-sealed sealed-badge sealed-badge-pill"
                  title={project.sealedReason ?? undefined}
                >
                  Sealed
                </span>
              )}
              {git?.branch && !DEFAULT_BRANCH.test(git.branch) && (
                <span className="clip ws-group-branch" title={`${git.branch}: ${gitTitle(git)}`}>
                  {git.branch}
                </span>
              )}
            </span>
          )}
          {!editing && (
            <span className="ws-group-status">
              {lead && <SessionCue workspace={lead} connected={p.connected} />}
              {!expanded && items.length > 0 && (
                <span className="ws-group-count">{items.length}</span>
              )}
            </span>
          )}
          {!editing && (hasActions || (portraits.length === 0 && sessions.length > 0)) && (
            <span className="ws-group-actions">
              {canEdit &&
                rowAction(
                  project.root ? "plus" : "folder",
                  project.root ? `New session in ${name}` : "Attach repo",
                  () => {
                    if (project.root) p.onCreateIn(project.root);
                    else setAttach(project);
                  },
                  "ws-group-add",
                )}
              {hasActions && (
                <RowMenu deletion={leadDelete} name={name} sidebarOpen={p.sidebarOpen}>
                  {canEdit && p.onRenameProject && (
                    <button type="button" onClick={() => setRenaming(id)}>
                      <Icon name="pen" />
                      Rename project
                    </button>
                  )}
                  {canEdit && p.onArchiveProject && (
                    <button type="button" onClick={() => p.onArchiveProject?.(id)}>
                      <Icon name="archive" />
                      Archive project and sessions
                    </button>
                  )}
                </RowMenu>
              )}
              {portraits.length === 0 && sessions.length > 0 && (
                <RowPeekButton
                  {...peekActions}
                  {...peekOptions}
                  label={name}
                  sessions={sessions}
                  mode={groupMode}
                />
              )}
            </span>
          )}
        </div>
        {peek && <div className="ws-group-items">{sessionRow(peek, group, true)}</div>}
        {expanded && (items.length > 0 || (activeArchive && activeProject === project)) && (
          <div className="ws-group-items">
            {items.map((w) => sessionRow(w, group))}
            {activeArchive && activeProject === project && sessionRow(activeArchive, group)}
          </div>
        )}
      </div>
    );
  }
  return (
    <>
      <SidebarDebug
        connected={p.connected}
        sidebarOpen={p.sidebarOpen ?? true}
        systemStatus={p.systemStatus}
        onUsage={() => p.onOpenUsage?.()}
        onReplayDemo={p.onReplayDemo}
        onDebugSnapshot={p.onDebugSnapshot}
      >
        <button type="button" className="search-bar" onClick={p.onOpenPalette}>
          <Icon name="search" />
          <span className="clip">Sessions, files, code…</span>
          <kbd>⌘K</kbd>
        </button>
        <NeedsYou attention={p.attention} sidebarOpen={p.sidebarOpen} onPeek={p.onPeek} />
        <span ref={dragImage} aria-hidden="true" className="ws-drag-image" />
        <div
          className={`task-list${activePill ? " has-active-pill" : ""}`}
          ref={list}
          data-offline={!p.connected ? "" : undefined}
        >
          {activePill && (
            <span
              ref={pillRef}
              className="sidebar-active-pill"
              aria-hidden="true"
              style={{
                transform: `translate3d(${activePill.left}px, ${activePill.top}px, 0)`,
                width: activePill.width,
                height: activePill.height,
              }}
            />
          )}
          <h3 className="ws-section">
            {current ? "Current project" : "Projects"}
            {rowAction("plus", "New project", p.onCreateProject, "btn-inline icon-btn")}
          </h3>
          {current && renderGroup(current)}
          {current && other.length > 0 && <h3 className="ws-section">Other projects</h3>}
          {other.map(renderGroup)}
          <h3 className="ws-section">
            Chats
            <button
              type="button"
              className="btn-inline icon-btn"
              title="New chat (⌘N)"
              aria-label="New chat"
              onClick={p.onCreateChat}
            >
              <Icon name="plus" />
            </button>
          </h3>
          {chats.map((w) => sessionRow(w))}
          {activeArchive && !activeProject && sessionRow(activeArchive)}
        </div>
        <SidebarPopover
          label="Archived"
          heading={null}
          sidebarOpen={p.sidebarOpen ?? true}
          telemetry="sidebar.archive_toggle"
          triggerClass="archive-trigger"
          className="archive-popover"
          triggerContent={
            <>
              <Icon name="archive" />
              Archived
              <span className="ws-group-count">{archiveCount}</span>
            </>
          }
        >
          {(open) =>
            open && (
              <LazyOverlay
                loader={loadArchive}
                contentKey={current?.project.id}
                properties={{
                  ...model,
                  p,
                  now: p.now,
                  current: current?.project,
                  defaultTab: active && !activeProject ? "Chats" : current ? "Current" : "All",
                  onRequestDelete: setDeleteId,
                }}
                loading={<span role="status">Loading archive…</span>}
                error={(retry) => (
                  <button type="button" className="btn-ghost" onClick={retry}>
                    Retry loading archive
                  </button>
                )}
              />
            )
          }
        </SidebarPopover>
        {p.quota && (
          <QuotaPanel
            sidebarOpen={p.sidebarOpen ?? true}
            quota={p.quota}
            refresh={p.onRefreshQuota}
            now={now}
            connected={p.connected}
          />
        )}
      </SidebarDebug>
      {attach && (
        <DialogFrame
          title={`Attach repo to ${attach.name}`}
          onClose={() => setAttach(null)}
          onSubmit={(e) => {
            e.preventDefault();
            const root = e.currentTarget.querySelector("input")!.value.trim();
            if (root) {
              p.onAttach(attach.id, root);
              setAttach(null);
            }
          }}
        >
          <label>
            Git repository path
            <input required data-dialog-focus name="root" autoComplete="off" />
          </label>
          <div className="dialog-actions">
            <button type="button" className="btn-secondary" onClick={() => setAttach(null)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary">
              Attach repo
            </button>
          </div>
        </DialogFrame>
      )}
      {deleting && (
        <ConfirmDialog
          telemetryAction="confirm.delete_session"
          title={`Delete ${deleting.name}?`}
          body={
            deleting.projectLink
              ? "Permanently deletes this session, its messages and Asides."
              : "Permanently deletes this chat, its messages, Asides and unshared scratch files."
          }
          confirmLabel="Delete session"
          danger
          onConfirm={() => p.onDelete(deleting.id)}
          onClose={() => setDeleteId(null)}
        />
      )}
      <MobilePeekSheet
        target={mobilePeek}
        workspaces={p.workspaces}
        activeWsId={p.activeWsId}
        asideActivity={p.asideActivity}
        activeFailureSources={activeFailureSources}
        sidebarOpen={p.sidebarOpen ?? true}
        onPeek={p.onPeek}
        onClose={() => setMobilePeek(null)}
      />
    </>
  );
});
