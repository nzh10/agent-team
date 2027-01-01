import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { AgentInfo, Project, Workspace } from "../domain/client";
import { loadMemoryPanel } from "../memory/loadMemoryPanel";
import type { AgentsPanelActions } from "../panels/AgentsPanel";
import { fileRoots } from "../panels/fileRoots";
import type { FilesPanel } from "../panels/FilesPanel";
import * as filesPanelLoader from "../panels/loadFilesPanel";
import { PanelSpinner, SidePanel } from "../panels/SidePanel";
import type { useWorkspacePanels } from "../panels/useWorkspacePanels";
import { shallowEqual, useServerClient, useServerSelector } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { RoleTag } from "../workspace/RoleTag";
import { scopeSessions, scopeSummary } from "../workspace/agents";

// Compare only metadata used by the panel, not transcript rows or stream timing.
function sameAgentPanelMetadata(a: AgentInfo, b: AgentInfo): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.name === b.name &&
      a.isDefault === b.isDefault &&
      a.color === b.color &&
      a.avatar === b.avatar &&
      a.model === b.model &&
      a.effort === b.effort &&
      a.effortLevels === b.effortLevels &&
      a.fast === b.fast &&
      a.goal === b.goal &&
      a.busy === b.busy &&
      a.state === b.state &&
      a.activity === b.activity &&
      a.canSwitchBackend === b.canSwitchBackend &&
      a.networkWaiting === b.networkWaiting &&
      a.retryPending === b.retryPending &&
      (a.lastStreamAt != null) === (b.lastStreamAt != null) &&
      a.context === b.context &&
      a.backgroundTasks === b.backgroundTasks)
  );
}

function sameAgentsPanelSessions(a: Workspace[], b: Workspace[]): boolean {
  return (
    a.length === b.length &&
    a.every((w, i) => {
      const other = b[i];
      return (
        w === other ||
        (w.id === other.id &&
          w.name === other.name &&
          w.cwd === other.cwd &&
          w.archivedAt === other.archivedAt &&
          w.git === other.git &&
          w.pr === other.pr &&
          w.projectLink === other.projectLink &&
          w.pendingDecision === other.pendingDecision &&
          w.needsReview === other.needsReview &&
          w.needsReviewId === other.needsReviewId &&
          w.pendingLeadReview === other.pendingLeadReview &&
          w.reviewAssignments === other.reviewAssignments &&
          w.pendingReviewItems === other.pendingReviewItems &&
          w.reviewStatus === other.reviewStatus &&
          w.lastMessageAt === other.lastMessageAt &&
          w.createdAt === other.createdAt &&
          (w.agents === other.agents ||
            (w.agents.length === other.agents.length &&
              w.agents.every((agent, j) => sameAgentPanelMetadata(agent, other.agents[j])))))
      );
    })
  );
}

// The lead sees the project overview; every other session sees its own agents.
function agentsPanelSessions(
  workspaceId: string,
  workspaces: Workspace[],
  project: Project | undefined,
) {
  const active = workspaces.find((w) => w.id === workspaceId);
  const overview = active?.projectLink?.role === "lead";
  return scopeSessions(active, workspaces, overview ? project : undefined);
}

const loadAgentsPanel = () =>
  import("../panels/AgentsPanel").then(({ AgentsPanel }) => ({ default: AgentsPanel }));

export function PanelFallback({
  subject,
  failed = false,
  retry,
}: {
  subject: "agents" | "files" | "changes";
  failed?: boolean;
  retry?: () => void;
}) {
  if (!failed) {
    if (subject !== "agents") return <PanelSpinner label={`Loading ${subject}`} />;
    return (
      <div className="file-note" role="status">
        Loading {subject}…
      </div>
    );
  }
  return (
    <div className="file-note fp-load-error">
      <p className="file-error" role="alert">
        Could not load {subject}. Check your connection and try again.
      </p>
      <button
        type="button"
        className="panel-btn"
        onClick={(event) => {
          event.currentTarget
            .closest<HTMLElement>(".side-panel, .agent-popover")
            ?.focus({ preventScroll: true });
          retry?.();
        }}
      >
        Retry
      </button>
    </div>
  );
}

export function AgentPopover({
  project,
  activeWsId,
  connected,
  onOpenCodexSetup,
  actions,
  overview,
  trigger,
  onClose,
}: {
  project: Project | undefined;
  activeWsId: string;
  connected: boolean;
  onOpenCodexSetup: () => void;
  actions: AgentsPanelActions;
  overview: boolean;
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const sync = useManagedPopover(panel, trigger, {
    restoreFocusOnEscape: true,
    onDismiss: onClose,
  });
  useLayoutEffect(() => {
    sync(true);
    panel.current?.focus({ preventScroll: true });
    return () => sync(false);
  }, [sync]);
  const sessions = useServerSelector(
    (s) => agentsPanelSessions(activeWsId, s.workspaces, project),
    sameAgentsPanelSessions,
  );
  const client = useServerClient();
  const { models, codexAuth, pendingDialogs, expiredDialogs, asides } = useServerSelector(
    (s) => ({
      models: s.models,
      codexAuth: s.codexAuth,
      pendingDialogs: s.pendingDialogs,
      expiredDialogs: s.expiredDialogs,
      asides: s.asides,
    }),
    shallowEqual,
  );
  const detail = !overview && sessions.length === 1 ? sessions[0] : undefined;
  const summary = scopeSummary(sessions, overview ? project : undefined);
  // Keep native model/action menus above this surface and portaled confirmations above it too.
  return createPortal(
    <div
      ref={panel}
      id="agent-popover"
      className="agent-popover"
      role="dialog"
      aria-label="Agents"
      tabIndex={-1}
      data-ui-busy="overlay"
    >
      <header className="side-panel-head">
        <div className="side-panel-titles">
          <span className="side-panel-title">Agents</span>
          {summary && (
            <span className="side-panel-sub" title={summary}>
              {summary}
            </span>
          )}
        </div>
        {detail && (
          <div className="ap-header-actions">
            <RoleTag link={detail.projectLink} name={detail.name} />
            {detail.archivedAt == null && project?.status !== "sealed" && (
              <button
                type="button"
                className="panel-btn"
                aria-label="+ Agent"
                title="Add agent"
                onClick={() => actions.onAddAgent(detail.id)}
              >
                <Icon name="plus" />
                <span>Agent</span>
              </button>
            )}
          </div>
        )}
        <button
          className="side-panel-btn"
          aria-label="Close Agents"
          title="Close Agents"
          onClick={() => {
            onClose();
            trigger.current?.focus();
          }}
        >
          <Icon name="close" />
        </button>
      </header>
      <div className="side-panel-body">
        <LazyOverlay
          loader={loadAgentsPanel}
          properties={{
            sessions,
            project,
            activeWsId,
            connected,
            models,
            codexAuth,
            onOpenCodexSetup,
            actions,
            overview,
            asides,
            pendingDialogs,
            expiredDialogs,
            onDismissExpiredDialog: client.dismissExpiredDialog,
          }}
          loading={<PanelFallback subject="agents" />}
          error={(retry) => <PanelFallback subject="agents" failed retry={retry} />}
        />
      </div>
    </div>,
    document.body,
  );
}

function FilesPanelHost({
  activeWsId,
  project,
  contentKey,
  ...props
}: Omit<ComponentProps<typeof FilesPanel>, "roots"> & {
  activeWsId: string | null;
  project: Project | undefined;
  contentKey: string;
}) {
  const roots = useServerSelector(
    (s) => {
      const active = s.workspaces.find((w) => w.id === activeWsId);
      return fileRoots(scopeSessions(active, s.workspaces, project));
    },
    (a, b) =>
      a.length === b.length &&
      a.every((root, i) => root.path === b[i].path && root.label === b[i].label),
  );
  const [mode, setMode] = useState<"branch" | "local">();
  const subject = props.changesOnly ? "changes" : "files";
  return (
    <LazyOverlay
      loader={filesPanelLoader.loadFilesPanel}
      contentKey={contentKey}
      properties={{ ...props, roots, initialMode: mode, onModeChange: setMode }}
      loading={<PanelFallback subject={subject} />}
      error={(retry) => <PanelFallback subject={subject} failed retry={retry} />}
    />
  );
}

export function ToolSidePanel({
  openPanel,
  memoryAgentId,
  workspace,
  project,
  connected,
  files,
  fileScope,
  explicitOpen,
  keepFile,
  onOpenFile,
  chrome,
}: {
  openPanel: "files" | "changes" | "stats";
  memoryAgentId?: string;
  workspace: Workspace;
  project: Project | undefined;
  connected: boolean;
  files: ReturnType<typeof useWorkspacePanels>["files"];
  fileScope: string;
  explicitOpen: number;
  keepFile: ReturnType<typeof useWorkspacePanels>["keepFile"];
  onOpenFile: (path: string) => void;
  chrome: ReturnType<typeof useWorkspacePanels>["filesChrome"];
}) {
  const baseContextState = (wsId: string) => ({
    wsId,
    loading: true,
    refreshing: false,
    refreshToken: 0,
  });
  const [contextState, setContextState] = useState(() => baseContextState(workspace.id));
  const currentContext =
    contextState.wsId === workspace.id ? contextState : baseContextState(workspace.id);
  if (contextState.refreshing && (openPanel !== "stats" || contextState.wsId !== workspace.id))
    setContextState(baseContextState(workspace.id));
  const setContextLoading = useCallback(
    (loading: boolean) =>
      setContextState((previous) => {
        const base = previous.wsId === workspace.id ? previous : baseContextState(workspace.id);
        return base.loading === loading ? previous : { ...base, loading, refreshing: false };
      }),
    [workspace.id],
  );
  const title = openPanel === "files" ? "Files" : openPanel === "changes" ? "Changes" : "Memory";
  const subtitle = openPanel === "files" ? (project?.name ?? workspace.name) : workspace.name;
  const actions =
    openPanel === "stats" ? (
      <button
        type="button"
        className="side-panel-btn"
        aria-label="Refresh"
        title="Refresh"
        disabled={currentContext.loading}
        aria-busy={currentContext.refreshing}
        onClick={() =>
          setContextState((previous) => {
            const base = previous.wsId === workspace.id ? previous : baseContextState(workspace.id);
            return {
              ...base,
              loading: true,
              refreshing: true,
              refreshToken: base.refreshToken + 1,
            };
          })
        }
      >
        <Icon
          name="refresh"
          className={currentContext.refreshing ? "action-spinning" : undefined}
        />
      </button>
    ) : undefined;
  // Share one SidePanel shell across Files, Changes, and Memory so tab switches
  // never stack exitPanel's vertical drop under @starting-style's horizontal slide.
  return (
    <SidePanel title={title} subtitle={subtitle} {...chrome} actions={actions} focusKey={openPanel}>
      {openPanel === "files" && files && (
        <FilesPanelHost
          activeWsId={workspace.id}
          project={project}
          key={`files:${explicitOpen}`}
          contentKey={`${fileScope}:${files.wsId}:${files.seq}`}
          wsId={files.wsId}
          target={files.ref}
          onOpen={keepFile}
        />
      )}
      {openPanel === "changes" && (
        <FilesPanelHost
          key="changes"
          activeWsId={workspace.id}
          project={project}
          contentKey={JSON.stringify([workspace.id, workspace.cwd])}
          wsId={workspace.id}
          target={{ path: workspace.cwd }}
          changesOnly
          openFile={onOpenFile}
        />
      )}
      {openPanel === "stats" && (
        <LazyOverlay
          key={workspace.id}
          loader={loadMemoryPanel}
          properties={{
            workspaceId: workspace.id,
            connected,
            agents: workspace.agents,
            maximized: chrome.maximized,
            initialAgentId: memoryAgentId,
            refreshToken: currentContext.refreshToken,
            onLoadingChange: setContextLoading,
          }}
          loading={
            <div className="bp-empty">
              <p role="status">Loading memory…</p>
            </div>
          }
          error={(retry) => (
            <div className="bp-empty">
              <p role="alert">Could not load memory panel.</p>
              <button type="button" className="panel-btn" onClick={retry}>
                Retry
              </button>
            </div>
          )}
        />
      )}
    </SidePanel>
  );
}
