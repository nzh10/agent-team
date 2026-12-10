import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Sidebar, UsageFallback } from "../sidebar/Sidebar";
import { groupWorkspaces } from "../sidebar/groups";
import {
  useConnectionStatus,
  useProjects,
  useServerClient,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import { recordTelemetry } from "../ui/telemetry";
import type { WorkspaceRef } from "../usage/UsageOverview";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { writeSetting } from "../workspace/viewSettings";

const loadUsageDashboard = () =>
  import("../usage/UsageDashboard").then((module) => ({ default: module.UsageDashboard }));

// Mounted only while the Usage sheet is open so SidebarPane never re-renders
// on aside traffic or snapshot-ready transitions when Usage is closed.
function UsageOverlayHost({
  onClose,
  onSelectWorkspace,
}: {
  onClose: () => void;
  onSelectWorkspace: (id: string) => void;
}) {
  const { snapshotReady } = useConnectionStatus();
  const workspaces = useWorkspaces();
  const asides = useServerSelector((s) => s.asides);
  const liveEntries = useMemo<readonly WorkspaceRef[] | undefined>(
    () =>
      snapshotReady
        ? [
            ...workspaces,
            ...asides.map((a) => ({
              id: a.id,
              name: a.name,
              archivedAt: a.archivedAt,
              targetWorkspaceId: a.aside?.parentWorkspaceId ?? null,
            })),
          ]
        : undefined,
    [snapshotReady, workspaces, asides],
  );
  return (
    <LazyOverlay
      loader={loadUsageDashboard}
      loading={<UsageFallback onClose={onClose} />}
      error={(retry) => <UsageFallback onClose={onClose} failed retry={retry} />}
      properties={{
        workspaces: liveEntries,
        onClose,
        onSelectWorkspace: (id: string) => {
          onClose();
          onSelectWorkspace(id);
        },
      }}
    />
  );
}

export interface SidebarPaneProps {
  activeWsId: string | null;
  sidebarOpen: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  onDeleteProject: (projectId: string) => void;
  onJump: (wsId: string, msgId: string) => void;
  onCreate: (path?: string) => void;
  onCreateProject: () => void;
  onReplayDemo: () => void;
  onPurgeArchived: (projectId: string | null) => void;
  onDebugSnapshot: () => Promise<string>;
}

export const SidebarPane = memo(function SidebarPane({
  activeWsId,
  sidebarOpen,
  onSelect,
  onDelete,
  onDeleteProject,
  onJump,
  onCreate,
  onCreateProject,
  onReplayDemo,
  onPurgeArchived,
  onDebugSnapshot,
}: SidebarPaneProps) {
  const client = useServerClient();
  const workspaces = useWorkspaces();
  const projects = useProjects();
  const { connected, connectionEpoch } = useConnectionStatus();
  const searchResults = useServerSelector((s) => s.searchResults);
  const quota = useServerSelector((s) => s.quota);
  const systemStatus = useServerSelector((s) => s.systemStatus);
  const asideBusyKey = useServerSelector((s) => {
    const parents = new Set<string>();
    for (const a of s.asides) {
      if (a.archivedAt != null || !a.aside?.parentWorkspaceId) continue;
      if (a.queued || a.agents.some((agent) => agent.busy)) parents.add(a.aside.parentWorkspaceId);
    }
    return parents.size ? [...parents].sort().join(",") : "";
  });
  const asideBusyIds: ReadonlySet<string> = useMemo(
    () => (asideBusyKey ? new Set(asideBusyKey.split(",")) : new Set()),
    [asideBusyKey],
  );

  const wsGroups = useMemo(
    () => groupWorkspaces(workspaces, projects, asideBusyIds),
    [workspaces, projects, asideBusyIds],
  );
  const [groupOverrides, setGroupOverrides] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("wsGroupOverrides") ?? "{}") as Record<
        string,
        boolean
      >;
    } catch {
      return {};
    }
  });
  const toggleGroup = useCallback((key: string, expanded: boolean, onlyCollapsed = false) => {
    setGroupOverrides((prev) => {
      if (onlyCollapsed && prev[key] !== false) return prev;
      const next = { ...prev, [key]: expanded };
      writeSetting("wsGroupOverrides", JSON.stringify(next));
      return next;
    });
  }, []);

  // Switching into a workspace whose group was explicitly collapsed clears
  // that override once (e.g. jumping there from search), after which the
  // group can be collapsed again freely.
  useEffect(() => {
    if (!activeWsId) return;
    const g = wsGroups.find((grp) => grp.workspaces.some((w) => w.id === activeWsId));
    if (g) toggleGroup(g.key, true, true);
    // Deliberately keyed on the active workspace only: re-running on every
    // wsGroups identity change would instantly undo a manual collapse.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [activeWsId]);

  const [showUsage, setShowUsage] = useState(false);
  const onOpenUsage = useCallback(() => {
    setShowUsage((open) => {
      if (open) return true;
      recordTelemetry("usage.open", "open");
      return true;
    });
  }, []);
  const onCloseUsage = useCallback(() => setShowUsage(false), []);

  const onArchiveProject = useCallback(
    (projectId: string) => client.archiveProject(projectId, true),
    [client],
  );
  const onRestoreProject = useCallback(
    (projectId: string) => client.archiveProject(projectId, false),
    [client],
  );

  return (
    <>
      <Sidebar
        workspaces={workspaces}
        projects={projects}
        asideBusyIds={asideBusyIds}
        activeWsId={activeWsId}
        connected={connected}
        sidebarOpen={sidebarOpen}
        connectionEpoch={connectionEpoch}
        groupOverrides={groupOverrides}
        searchResults={searchResults}
        quota={quota}
        onRefreshQuota={client.refreshQuota}
        systemStatus={systemStatus}
        onSelect={onSelect}
        onDelete={onDelete}
        onDeleteProject={onDeleteProject}
        onToggleGroup={toggleGroup}
        onSearch={client.searchServer}
        onJump={onJump}
        onCreate={onCreate}
        onCreateProject={onCreateProject}
        onCreateIn={onCreate}
        onReplayDemo={onReplayDemo}
        onPurgeArchived={onPurgeArchived}
        onArchiveWorkspace={client.archiveWorkspace}
        onArchiveProject={onArchiveProject}
        onRenameProject={client.renameProject}
        onRestoreProject={onRestoreProject}
        onDebugSnapshot={onDebugSnapshot}
        onOpenUsage={onOpenUsage}
      />
      {showUsage && <UsageOverlayHost onClose={onCloseUsage} onSelectWorkspace={onSelect} />}
    </>
  );
});
