import { memo, useDeferredValue, useMemo, useRef, useState } from "react";
import type { ArchivedTarget } from "../../../shared/ws-protocol";
import type { Project, Workspace } from "../domain/client";
import { formatRelative } from "../ui/format";
import type { ArchiveDeletion } from "../workspace/WorkspaceModals";
import { sessionFields } from "../workspace/agents";
import { scoreLocalQuery } from "../ui/localSearch";
import { parseSearchQuery } from "../../../shared/search-query";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { AgentAvatar } from "../workspace/avatar";
import { SessionSummary } from "../workspace/SessionSummary";
import { archivedFolderLabel, type groupWorkspaces, type WorkspaceGroup } from "./groups";

export interface ArchiveActions {
  onPeek: (wsId: string) => void;
  onRestore: (wsId: string) => void;
  onPurgeArchived: (request: ArchiveDeletion) => void;
  onRestoreProject?: (projectId: string) => void;
}

const categories = ["Projects", "Sessions", "Chats"].map((label) => ({ value: label, label }));

function ArchiveContents({
  groups,
  archived,
  owners,
  p,
  current,
  defaultTab,
  onRequestDelete,
  now = Date.now(),
}: ReturnType<typeof groupWorkspaces> & {
  p: ArchiveActions;
  current?: Project;
  defaultTab: string;
  onRequestDelete: (wsId: string) => void;
  now?: number;
}) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState(defaultTab);
  const deferredQuery = useDeferredValue(query);
  const deferredTab = useDeferredValue(tab);
  const input = useRef<HTMLInputElement>(null);
  const keyword = deferredQuery.trim();
  const { projects, chats, sessions, local } = useMemo(() => {
    const parsed = parseSearchQuery(keyword);
    const ownerOf = (ws: Workspace) => ws.projectLink && owners.get(ws.projectLink.projectId);
    const matchedProjects = groups
      .flatMap((g) => {
        if (g.project.archivedAt == null) return [];
        const score = scoreLocalQuery(parsed, [g.project.name]);
        return score === null ? [] : [{ g, score, at: g.project.archivedAt }];
      })
      .sort((a, b) => b.score - a.score || b.at - a.at)
      .map(({ g }) => g);
    // groupWorkspaces already supplies newest first, preserved for tied scores.
    const matches = archived
      .flatMap((ws) => {
        const score = scoreLocalQuery(parsed, sessionFields(ws, ownerOf(ws)?.name));
        return score === null ? [] : [{ ws, score }];
      })
      .sort((a, b) => b.score - a.score);
    const nextChats: Workspace[] = [];
    const nextSessions: Workspace[] = [];
    for (const { ws } of matches) (ownerOf(ws) ? nextSessions : nextChats).push(ws);
    const nextLocal = current ? nextSessions.filter((ws) => ownerOf(ws) === current) : [];
    return {
      projects: matchedProjects,
      chats: nextChats,
      sessions: nextSessions,
      local: nextLocal,
    };
  }, [groups, archived, owners, current, keyword]);
  const owner = (ws: Workspace) => ws.projectLink && owners.get(ws.projectLink.projectId);
  const all = deferredTab === "All";
  const scoped = tab === "Current";
  const listScoped = deferredTab === "Current";
  const tabs = [
    ...(current
      ? [
          {
            value: "Current",
            title: `Archived sessions in ${current.name}`,
            label: (
              <>
                <span className="clip">{current.name}</span>
                <span className="archive-tab-count">{local.length}</span>
              </>
            ),
          },
        ]
      : []),
    {
      value: "All",
      label: (
        <>
          <span>All</span>
          <span className="archive-tab-count">
            {chats.length + sessions.length + projects.length}
          </span>
        </>
      ),
    },
    ...(scoped ? [] : categories),
  ];
  const recent = all && !keyword && sessions.length > 3;
  const sections = [
    { tab: "Projects", title: "Archived projects", rows: projects },
    { tab: "Chats", title: "Archived chats", rows: chats },
    {
      tab: listScoped ? "Current" : "Sessions",
      title: recent ? "Recent archived sessions" : "Archived sessions",
      rows: listScoped ? local : recent ? sessions.slice(0, 3) : sessions,
    },
  ].filter((section) => (all || deferredTab === section.tab) && section.rows.length);

  function deletionForView(): { label: string; request: ArchiveDeletion } | undefined {
    if (keyword) {
      // Freeze exactly the eligible rows in this tab. A later match cannot join the confirmation.
      const targets: ArchivedTarget[] = [];
      for (const section of sections) {
        for (const ws of section.rows) {
          if ("lead" in ws || ws.archivedAt == null) continue;
          const project = owner(ws);
          if (
            ws.projectLink &&
            (!project || ws.projectLink.role !== "worker" || project.status === "sealed")
          )
            continue;
          targets.push({
            workspaceId: ws.id,
            projectId: project?.id ?? null,
            archivedAt: ws.archivedAt,
          });
        }
      }
      if (!targets.length) return;
      return {
        label: `Delete ${targets.length} match${targets.length === 1 ? "" : "es"}…`,
        request: {
          kind: "deleteMatches",
          query: keyword,
          projectName: listScoped ? current?.name : undefined,
          targets,
        },
      };
    }
    if (listScoped && current && current.status !== "sealed" && local.length)
      return {
        label: `Delete all archived sessions in ${current.name}…`,
        request: { kind: "purge", projectId: current.id },
      };
    if ((all || deferredTab === "Chats") && chats.length)
      return { label: "Delete all archived chats…", request: { kind: "purge", projectId: null } };
  }
  const deletion = deletionForView();

  function row(item: WorkspaceGroup | Workspace) {
    const isProject = "lead" in item;
    const ws = isProject ? item.lead : item;
    const project = isProject ? item.project : owner(item);
    const { id, name, archivedAt } = isProject ? item.project : item;
    const agents = ws?.agents ?? [];
    const folder = !isProject && project?.root ? archivedFolderLabel(item, project) : null;
    const detail = isProject
      ? item.project.root || "No repo"
      : [!listScoped && project?.name, folder].filter(Boolean).join(" · ") ||
        agents.map((a) => a.name).join(" + ") ||
        "Chat";
    return (
      <div key={id} className="archive-row">
        <button
          type="button"
          data-leave-shelf
          aria-label={isProject ? name : `Open archived ${name}`}
          disabled={!ws}
          title={name + " · " + (isProject ? detail : ws?.cwd)}
          onClick={() => ws && p.onPeek(ws.id)}
        >
          <span className="ws-avatars">
            {agents.length ? (
              agents.slice(0, 3).map((a) => <AgentAvatar key={a.id} agent={a} inline size={18} />)
            ) : (
              <Icon name="folder" />
            )}
          </span>
          <span className="archive-info">
            <span className="archive-title">
              <span className="clip">{name}</span>
              {archivedAt != null && <small>{formatRelative(archivedAt, now)}</small>}
            </span>
            {!isProject && listScoped && !folder ? (
              <SessionSummary ws={item}>
                <small className="clip">{detail}</small>
              </SessionSummary>
            ) : (
              <>
                {!isProject && <SessionSummary ws={item} />}
                <small className="clip">{detail}</small>
              </>
            )}
          </span>
        </button>
        {project?.status === "sealed" ? (
          <span className="sealed-badge" title={project.sealedReason ?? undefined}>
            Sealed
          </span>
        ) : (
          <span className="archive-actions">
            <button
              type="button"
              className="btn-inline icon-btn"
              aria-label={`Restore ${name}`}
              title={`Restore ${name}`}
              onClick={() => (isProject ? p.onRestoreProject?.(id) : p.onRestore(id))}
            >
              <Icon name="undo" />
            </button>
            {!isProject && (
              <button
                type="button"
                className="btn-inline icon-btn"
                aria-label={`Delete archived ${name}`}
                title={`Delete archived ${name}`}
                data-leave-shelf
                onClick={() => onRequestDelete(id)}
              >
                <Icon name="trash" />
              </button>
            )}
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      className="archive-content"
      onClick={(e) => {
        if ((e.target as Element).closest("[data-leave-shelf]"))
          e.currentTarget.closest("section")?.hidePopover();
      }}
    >
      <div className="archive-filter">
        <Icon name="search" />
        <input
          ref={input}
          type="text"
          className="ui-input-bare"
          role="searchbox"
          aria-label="Filter archive"
          placeholder="Filter archive…"
          autoComplete="off"
          autoFocus={window.matchMedia("(hover: hover)").matches}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          type="button"
          className="btn-inline icon-btn"
          aria-label={query ? "Clear filter" : "Close archived"}
          title={query ? "Clear filter" : "Close archived"}
          onClick={(event) => {
            if (!query) return event.currentTarget.closest("section")?.hidePopover();
            setQuery("");
            input.current?.focus();
          }}
        >
          <Icon name="close" />
        </button>
      </div>
      <SegmentedControl
        className="archive-tabs"
        label="Archive type"
        options={tabs}
        value={tab}
        onChange={setTab}
      />
      <div key={deferredTab} className="archive-entries">
        {sections.map((section) => (
          <div key={section.tab}>
            {all && (
              <h3>
                {section.title} ({section.rows.length})
                {section.tab === "Sessions" && recent && (
                  <button type="button" onClick={() => setTab("Sessions")}>
                    See all {sessions.length}
                  </button>
                )}
              </h3>
            )}
            {section.rows.map(row)}
          </div>
        ))}
        {!sections.length && <p>No matches</p>}
      </div>
      {deletion && (
        <button
          type="button"
          className="btn-inline btn-quiet"
          data-leave-shelf
          title={deletion.label}
          onClick={() => p.onPurgeArchived(deletion.request)}
        >
          <span className="clip">{deletion.label}</span>
        </button>
      )}
    </div>
  );
}

// Sidebar rebuilds groups on live message updates. Only archived rows, their
// owners and the project leads shown here can affect this open shelf.
export default memo(
  ArchiveContents,
  (a, b) =>
    a.now === b.now &&
    a.current === b.current &&
    a.onRequestDelete === b.onRequestDelete &&
    a.p.onPeek === b.p.onPeek &&
    a.p.onRestore === b.p.onRestore &&
    a.p.onRestoreProject === b.p.onRestoreProject &&
    a.p.onPurgeArchived === b.p.onPurgeArchived &&
    a.archived.length === b.archived.length &&
    a.archived.every((ws, i) => ws === b.archived[i]) &&
    a.groups.length === b.groups.length &&
    a.groups.every(
      ({ project, lead }, i) =>
        project === b.groups[i].project &&
        (project.archivedAt == null || lead === b.groups[i].lead),
    ),
);
