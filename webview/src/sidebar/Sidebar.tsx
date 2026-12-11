import { telemetryTarget } from "../ui/telemetryEvents";
import { recordTelemetry } from "../ui/telemetry";
import type { QuotaState } from "../../../shared/quota";
import { memo, useState, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { Workspace, Project, SystemStatus, SearchHit } from "../domain/client";
import {
  groupWorkspaces,
  isGroupExpanded,
  archivedWorkspaces,
  archivedFolderLabel,
  type WorkspaceGroup,
} from "./groups";
import { workspaceStatus, type GroupStatus } from "./workspaceStatus";
import { Icon } from "../ui/Icon";
import { DEFAULT_BRANCH } from "../panels/scope";
import { formatRelative } from "../ui/format";
import { RoleTag } from "../workspace/RoleTag";
import { NameInput } from "../project/NameInput";
import { ConfirmDialog } from "../workspace/dialogs";
import { useDialogKeys } from "../workspace/DialogFrame";
import { createPortal } from "react-dom";
import { QuotaPanel } from "./QuotaPanel";
import { formatShortDateTime } from "./quota";
import { collapsedAttention, sessionAttention } from "./attention";
import { StreamSilence } from "./StreamSilence";
import { SidebarDebug } from "./SidebarDebug";

export function UsageFallback({
  onClose,
  failed = false,
  retry,
}: {
  onClose: () => void;
  failed?: boolean;
  retry?: () => void;
}) {
  const page = useRef<HTMLDivElement>(null);
  useDialogKeys(page, { onEscape: onClose });
  return createPortal(
    <div className="board-overlay" onClick={onClose}>
      <div
        ref={page}
        className="board-page usage-page"
        role="dialog"
        aria-modal="true"
        aria-label="Usage"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="bp-head no-search">
          <span className="bp-name">Usage</span>
          <button
            type="button"
            className="side-panel-btn bp-close"
            aria-label="Close"
            data-dialog-focus
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="bp-empty">
          <p role={failed ? "alert" : "status"}>
            {failed
              ? "Could not load usage. Check your connection and try again."
              : "Loading usage…"}
          </p>
          {failed && (
            <button type="button" className="btn-secondary" onClick={retry}>
              Retry
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function gitTitle(git: { dirty: number; ahead: number; behind: number }): string {
  const parts: string[] = [];
  if (git.dirty) parts.push(`${git.dirty} changed file${git.dirty === 1 ? "" : "s"}`);
  if (git.ahead) parts.push(`${git.ahead} ahead`);
  if (git.behind) parts.push(`${git.behind} behind`);
  return parts.length ? parts.join(", ") : "clean";
}

function SessionWait({ workspace }: { workspace: Workspace }) {
  const retry = workspace.agents.find((a) => a.retryLabel)?.retryLabel;
  if (retry) {
    const attempt = retry.match(/\bRetrying (?:in \d+s )?\((\d+)\b/)?.[1];
    return (
      <span className="session-silence" title={retry}>
        <span className="clip">{attempt ? `Retrying (attempt ${attempt})` : "Retrying"}</span>
      </span>
    );
  }
  return <StreamSilence workspace={workspace} />;
}

function SessionCue({
  workspace,
  connected,
  activeWsId,
}: {
  workspace: Workspace;
  connected: boolean;
  activeWsId: string | null;
}) {
  const cue = workspace.id === activeWsId ? undefined : sessionAttention(workspace);
  if (!cue) return connected ? <SessionWait workspace={workspace} /> : null;
  if (cue === "unread") {
    const count = workspace.unread ?? 0;
    return (
      <span
        className="session-attention attention-badge"
        title={`${count} unread result${count === 1 ? "" : "s"}`}
      >
        <span className="clip">{count}</span>
      </span>
    );
  }
  return (
    <span
      className={`session-attention attention-${cue}${cue === "yourTurn" ? " awaits-tag" : ""}`}
    >
      <span className="clip">
        {
          {
            yourTurn: "Your turn",
            missed: "Missed schedule",
            failed: "Failed",
          }[cue]
        }
      </span>
    </span>
  );
}

function statusDotClass(state: GroupStatus): string {
  if (state === "working") return "running";
  if (state === "waiting") return "waiting";
  if (state === "sleeping") return "waiting sleeping";
  if (state === "aside") return "aside";
  return "idle";
}

function ArchiveHeader({
  label,
  title,
  open,
  count,
  onToggle,
  children,
}: {
  label: string;
  title: string;
  open: boolean;
  count?: number;
  onToggle: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      className="ws-group-header ws-archived-header"
      {...telemetryTarget("sidebar.archive_toggle")}
      aria-expanded={open}
      onClick={onToggle}
      title={title}
    >
      <span className="events-toggle" aria-hidden="true">
        ▸
      </span>
      <span className="clip ws-group-label">{label}</span>
      {count !== undefined && <span className="ws-group-count">{count}</span>}
      {children}
    </div>
  );
}

export interface SidebarProps {
  workspaces: Workspace[];
  projects?: Project[];
  asideBusyIds?: ReadonlySet<string>;
  activeWsId: string | null;
  connected: boolean;
  // Mobile keeps the drawer mounted while it is translated off screen.
  sidebarOpen?: boolean;
  connectionEpoch?: number;
  groupOverrides: Record<string, boolean>;
  searchResults: { query: string; hits: SearchHit[] };
  systemStatus: SystemStatus | null;
  quota?: QuotaState | null;
  onRefreshQuota?: (force?: boolean, providers?: readonly string[]) => void;
  now?: number;
  onSelect: (wsId: string) => void;
  onDelete: (wsId: string) => void;
  // The × on a project's lead deletes the project (after confirming).
  onDeleteProject?: (projectId: string) => void;
  onToggleGroup: (key: string, expanded: boolean) => void;
  onSearch: (q: string) => boolean;
  onJump: (wsId: string, msgId: string) => void;
  onCreate: () => void;
  onCreateProject?: () => void;
  // Create a workspace in a group's folder (the "+" on the group header).
  onCreateIn: (cwd: string) => void;
  onReplayDemo: () => void;
  // Capture synchronously, then save a layout snapshot on the server.
  onDebugSnapshot: () => void | Promise<unknown>;
  // One project's archived sessions, or (null) those in no project.
  onPurgeArchived: (projectId: string | null) => void;
  onArchiveWorkspace?: (wsId: string) => void;
  onArchiveProject?: (projectId: string) => void;
  onRenameProject?: (projectId: string, name: string) => void;
  onRestoreProject?: (projectId: string) => void;
  onOpenUsage?: () => void;
}

export const Sidebar = memo(function Sidebar(p: SidebarProps) {
  const now = p.now ?? Date.now();
  const [deleteId, setDeleteId] = useState<string | null>(null);
  // Keep search input state local so typing never re-renders the transcript in App.
  const [searchQuery, setSearchQuery] = useState("");
  const [searchComposing, setSearchComposing] = useState(false);
  const trimmedSearch = searchQuery.trim();
  const searchStarted = useRef(false);
  const { connected, connectionEpoch, onSearch } = p;
  // Defer server search until IME composition settles so preedit letters do not stall the worker.
  useEffect(() => {
    if (searchComposing) return;
    if (!trimmedSearch) {
      if (searchStarted.current && connected) onSearch("");
      searchStarted.current = false;
      return;
    }
    if (!connected) return;
    const t = setTimeout(() => {
      if (onSearch(trimmedSearch) && !searchStarted.current) {
        searchStarted.current = true;
        recordTelemetry("search.start");
      }
    }, 80);
    return () => clearTimeout(t);
  }, [trimmedSearch, searchComposing, connected, connectionEpoch, onSearch]);
  const searchHits = p.searchResults.query === trimmedSearch ? p.searchResults.hits : null;
  const deleting = p.workspaces.find((ws) => ws.id === deleteId);
  // A lead takes its project with it; one whose project is unknown (its
  // project.json unreadable) is just a workspace.
  const deleteButton = (ws: Workspace) => {
    const link = ws.projectLink;
    const owner = link && p.projects?.find((project) => project.id === link.projectId);
    if (owner?.status === "sealed") return null;
    const project = link?.role === "lead" ? owner?.id : undefined;
    return (
      <button
        type="button"
        className="task-delete"
        title={project ? "Delete project" : "Delete session"}
        onClick={(e) => {
          e.stopPropagation();
          if (project && p.onDeleteProject) p.onDeleteProject(project);
          else setDeleteId(ws.id);
        }}
      >
        <Icon name="close" />
      </button>
    );
  };
  const groups = useMemo(
    () => groupWorkspaces(p.workspaces, p.projects, p.asideBusyIds),
    [p.workspaces, p.projects, p.asideBusyIds],
  );
  const expandedDefaults = useRef(new Map<string, boolean>());
  useLayoutEffect(() => {
    for (const g of groups) {
      if (!expandedDefaults.current.has(g.key) || g.workspaces.some((w) => w.id === p.activeWsId)) {
        expandedDefaults.current.set(
          g.key,
          isGroupExpanded(
            g,
            {},
            now,
            g.workspaces.some((w) => w.id === p.activeWsId),
          ),
        );
      }
    }
  }, [groups, p.activeWsId, now]);
  const archived = archivedWorkspaces(p.workspaces, p.projects);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const activeIsArchived = archived.some((w) => w.id === p.activeWsId);
  const showArchived = archivedOpen || activeIsArchived;
  const live = groups.filter((g) => !g.project?.archivedAt);
  const shelved = groups.filter((g) => g.project?.archivedAt);
  const [shelfOpen, setShelfOpen] = useState(false);
  const showShelf =
    shelfOpen ||
    shelved.some((g) => [...g.workspaces, ...g.archived].some((w) => w.id === p.activeWsId));
  // The project whose name is being edited.
  const [renaming, setRenaming] = useState<string | null>(null);
  // Groups whose archived sessions are unfolded.
  const [openArchives, setOpenArchives] = useState<ReadonlySet<string>>(new Set());
  const toggleArchive = (key: string) => {
    setOpenArchives((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const sessionRow = (ws: Workspace, folder?: string | null) => {
    const archived = folder !== undefined;
    const state = archived ? "idle" : workspaceStatus(ws, p.asideBusyIds);
    const busy = state === "working" || state === "waiting";
    const owner = p.projects?.find((project) => project.id === ws.projectLink?.projectId);
    const canArchive =
      !archived &&
      p.onArchiveWorkspace &&
      ws.archivedAt == null &&
      ws.projectLink?.role !== "lead" &&
      owner?.status !== "sealed" &&
      !busy &&
      !p.asideBusyIds?.has(ws.id) &&
      !ws.queued;
    const active = ws.id === p.activeWsId ? "active" : "";
    const time = formatRelative(ws.lastMessageAt ?? ws.createdAt, now);
    return (
      <div
        key={ws.id}
        className={`task-item ${archived ? "task-item-archived " : ""}${active}${busy ? " task-item-active" : ""}`}
        onClick={() => p.onSelect(ws.id)}
        title={archived ? ws.cwd : undefined}
      >
        <div
          className={`task-status ${statusDotClass(state)}`}
          aria-hidden={archived ? undefined : true}
        />
        <div className="task-info">
          <div className="task-name">
            <span className="task-name-text">
              {!archived && <RoleTag link={ws.projectLink} />}
              <span className="clip" title={archived ? undefined : ws.name}>
                {ws.name}
              </span>
            </span>
            {archived ? (
              <span className="task-time">{time}</span>
            ) : (
              <SessionCue activeWsId={p.activeWsId} workspace={ws} connected={p.connected} />
            )}
          </div>
          {folder && <div className="task-meta">{folder}</div>}
        </div>
        <span className="task-hover">
          <span className="task-time">{time}</span>
          {canArchive && (
            <button
              type="button"
              className="task-archive"
              title="Archive session"
              aria-label="Archive session"
              onClick={(e) => {
                e.stopPropagation();
                p.onArchiveWorkspace!(ws.id);
              }}
            >
              <Icon name="archive" />
            </button>
          )}
          {deleteButton(ws)}
        </span>
      </div>
    );
  };
  const clearArchived = (projectId: string | null, title: string) => (
    <button
      className="ws-archived-purge"
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        p.onPurgeArchived(projectId);
      }}
    >
      Clear
    </button>
  );

  // A group's archived sessions, folded until asked for (or one is open).
  const archiveList = (g: WorkspaceGroup, list: Workspace[]) => {
    const open = openArchives.has(g.key) || list.some((w) => w.id === p.activeWsId);
    return (
      <>
        <div
          className="ws-archive-toggle"
          role="button"
          aria-expanded={open}
          {...telemetryTarget("sidebar.archive_toggle")}
          onClick={() => toggleArchive(g.key)}
        >
          <span className="events-toggle" aria-hidden="true">
            ▸
          </span>
          <span>Archived</span>
          {open && <span className="ws-group-count">{list.length}</span>}
          {open &&
            g.project &&
            g.project.status !== "sealed" &&
            clearArchived(g.project.id, `Delete the archived sessions of ${g.label}`)}
        </div>
        {open && list.map((w) => sessionRow(w, archivedFolderLabel(w, g.project)))}
      </>
    );
  };

  // A folder's group or a project's (its row is its lead), with its archived
  // sessions folded under it; `shelf` for an archived project's.
  const renderGroup = (g: WorkspaceGroup, shelf = false) => {
    const current = [...g.workspaces, ...g.archived].some((w) => w.id === p.activeWsId);
    const expanded =
      p.groupOverrides[g.key] ??
      (current || (expandedDefaults.current.get(g.key) ?? isGroupExpanded(g, {}, now)));
    const toggle = () => p.onToggleGroup(g.key, !expanded);
    // A project's own row is its lead, archived with it or not: it opens the
    // lead, which is not listed again under it; the arrow folds the sessions
    // it started.
    const lead = g.project
      ? [...g.workspaces, ...g.archived].find((w) => w.projectLink?.role === "lead")
      : undefined;
    const items = g.workspaces.filter((w) => w !== lead);
    const past = g.archived.filter((w) => w !== lead);
    const attention =
      !expanded && !shelf ? collapsedAttention(g.workspaces, p.activeWsId) : undefined;
    const liveLead = !shelf && lead?.archivedAt == null ? lead : undefined;
    const status = expanded
      ? liveLead
        ? workspaceStatus(liveLead, p.asideBusyIds)
        : "idle"
      : g.status;
    const hasContent = items.length > 0 || past.length > 0;
    // A project of archived sessions only (its lead archived too) has no live one.
    const git = (g.workspaces[0] ?? g.archived[0])?.git;
    const branch = git?.branch && !DEFAULT_BRANCH.test(git.branch) && (
      <span className="clip ws-group-branch" title={gitTitle(git)}>
        {git.branch}
      </span>
    );
    const isRenaming = Boolean(g.project && renaming === g.project.id);
    const canAdd = !g.project || Boolean(g.project.root && g.project.status !== "sealed");
    const canArchiveProject =
      !shelf && Boolean(g.project && g.project.status !== "sealed" && p.onArchiveProject);
    const canRestoreProject =
      shelf && Boolean(g.project && g.project.status !== "sealed" && p.onRestoreProject);
    const leadDelete = lead ? deleteButton(lead) : null;
    const hasActions =
      !isRenaming && (canAdd || canArchiveProject || canRestoreProject || Boolean(leadDelete));

    return (
      <div key={g.key} className="ws-group">
        <div
          className={`ws-group-header${g.project ? " ws-group-project" : ""}${lead && lead.id === p.activeWsId ? " active" : ""}${current ? " current" : ""}`}
          title={
            lead
              ? `Open the lead of ${g.label}`
              : g.project
                ? (g.project.root ?? "No repository")
                : g.key
          }
          onClick={() => (lead ? p.onSelect(lead.id) : toggle())}
        >
          {lead && !hasContent ? (
            // Nothing to fold: an empty slot keeps the name in line.
            <span className="events-toggle" />
          ) : (
            <button
              type="button"
              className="events-toggle ws-group-toggle"
              aria-label={expanded ? `Fold ${g.label}` : `Unfold ${g.label}`}
              aria-expanded={expanded}
              onClick={(e) => {
                e.stopPropagation();
                toggle();
              }}
            >
              <span className="events-toggle" aria-hidden="true">
                ▸
              </span>
            </button>
          )}
          {isRenaming ? (
            <>
              <NameInput
                name={g.label}
                label="Project name"
                className="ws-group-rename"
                onDone={(name) => {
                  setRenaming(null);
                  if (name) p.onRenameProject?.(g.project!.id, name);
                }}
              />
              {branch}
            </>
          ) : (
            <span className="ws-group-title">
              <span
                className="clip ws-group-label"
                {...(g.project &&
                  g.project.status !== "sealed" &&
                  p.onRenameProject && {
                    title: "Double-click to rename",
                    onDoubleClick: (e: React.MouseEvent) => {
                      e.stopPropagation();
                      setRenaming(g.project!.id);
                    },
                  })}
              >
                {g.label}
              </span>
              {g.project?.status === "sealed" && (
                <span
                  className="ws-group-sealed sealed-badge sealed-badge-pill"
                  title={g.project.sealedReason ?? undefined}
                >
                  Sealed
                </span>
              )}
              {branch}
            </span>
          )}
          {!isRenaming && (
            <span className="ws-group-status">
              {status !== "idle" && (
                <span className={`task-status ${statusDotClass(status)}`} aria-hidden="true" />
              )}
              {attention ? (
                <span
                  className={`ws-group-attention attention-${attention.category}`}
                  role="status"
                  aria-label={`${g.label}: ${attention.summary}`}
                  title={attention.summary}
                >
                  {attention.label}
                </span>
              ) : liveLead ? (
                <SessionCue
                  activeWsId={p.activeWsId}
                  workspace={liveLead}
                  connected={p.connected}
                />
              ) : null}
              {!expanded && !attention && items.length > 0 && (
                <span className="ws-group-count">{items.length}</span>
              )}
            </span>
          )}
          {hasActions && (
            <span className="ws-group-actions">
              {canAdd && (
                <button
                  type="button"
                  className="ws-group-add"
                  title={
                    g.project ? `New session in ${g.project.name}` : `New workspace in ${g.key}`
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onCreateIn(g.project?.root ?? g.key);
                  }}
                >
                  <Icon name="plus" />
                </button>
              )}
              {canArchiveProject && (
                <button
                  type="button"
                  className="task-archive ws-group-archive"
                  aria-label={`Archive ${g.label} with its sessions`}
                  title={`Archive ${g.label} with its sessions`}
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onArchiveProject!(g.project!.id);
                  }}
                >
                  <Icon name="archive" />
                </button>
              )}
              {canRestoreProject && (
                <button
                  type="button"
                  className="ws-group-pill"
                  title={`Bring ${g.label} back among the projects`}
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onRestoreProject!(g.project!.id);
                  }}
                >
                  Restore
                </button>
              )}
              {leadDelete}
            </span>
          )}
        </div>
        {expanded && hasContent && (
          <div className="ws-group-items">
            {items.map((ws) => sessionRow(ws))}
            {past.length > 0 && archiveList(g, past)}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <SidebarDebug
        connected={p.connected}
        sidebarOpen={p.sidebarOpen ?? true}
        systemStatus={p.systemStatus}
        onCreate={p.onCreate}
        onCreateProject={p.onCreateProject}
        onUsage={() => p.onOpenUsage?.()}
        onReplayDemo={p.onReplayDemo}
        onDebugSnapshot={p.onDebugSnapshot}
      >
        <div className="search-bar">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onCompositionStart={() => setSearchComposing(true)}
            onCompositionEnd={(e) => {
              setSearchComposing(false);
              setSearchQuery(e.currentTarget.value);
            }}
            placeholder="Search messages…"
            autoComplete="off"
          />
          {searchQuery && (
            <button
              className="search-clear"
              aria-label="Clear search"
              onClick={() => {
                setSearchComposing(false);
                setSearchQuery("");
              }}
            >
              ×
            </button>
          )}
        </div>
        {trimmedSearch ? (
          <div className="search-results">
            {searchHits === null ? (
              <div className="search-empty">Searching…</div>
            ) : searchHits.length === 0 ? (
              <div className="search-empty">No results</div>
            ) : (
              searchHits.map((r, i) => (
                <div
                  key={`${r.workspaceId}:${r.messageId}:${i}`}
                  className="search-result-item"
                  onClick={() => p.onJump(r.workspaceId, r.messageId)}
                >
                  <div className="search-result-ws">{r.workspaceName}</div>
                  <div className="search-result-snippet">{r.snippet}</div>
                  <div className="search-result-time">{formatShortDateTime(r.timestamp)}</div>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="task-list">
            {groups.length === 0 && archived.length === 0 && (
              <div className="sidebar-empty">No workspaces yet</div>
            )}
            {live.map((g) => renderGroup(g))}
            {shelved.length > 0 && (
              <div className="ws-group ws-shelf">
                <ArchiveHeader
                  label="Archived projects"
                  open={showShelf}
                  count={shelved.length}
                  onToggle={() => setShelfOpen((v) => !v)}
                  title="Projects filed away. Their leads and history are still there."
                />
                {showShelf && shelved.map((g) => renderGroup(g, true))}
              </div>
            )}
            {archived.length > 0 && (
              <div className="ws-group ws-archived">
                <ArchiveHeader
                  label="Archived"
                  open={showArchived}
                  count={showArchived ? archived.length : undefined}
                  onToggle={() => setArchivedOpen((v) => !v)}
                  title="Idle workspaces. History stays on disk; sending a message restores one."
                >
                  {showArchived &&
                    clearArchived(null, "Delete the archived workspaces that belong to no project")}
                </ArchiveHeader>
                {showArchived && (
                  <div className="ws-group-items">
                    {archived.map((ws) => sessionRow(ws, ws.project))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        {p.quota && (
          <QuotaPanel
            quota={p.quota}
            refresh={p.onRefreshQuota}
            now={now}
            connected={p.connected}
          />
        )}
      </SidebarDebug>
      {deleting && (
        <ConfirmDialog
          telemetryAction="confirm.delete_session"
          title={`Delete ${deleting.name}?`}
          body="This session and its message history will be deleted."
          confirmLabel="Delete session"
          danger
          onConfirm={() => p.onDelete(deleting.id)}
          onClose={() => setDeleteId(null)}
        />
      )}
    </>
  );
});
