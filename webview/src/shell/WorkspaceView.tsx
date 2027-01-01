import type { Notice } from "../ui/Toast";
import { type UiWork } from "../state/uiBuilds";
import { RoleTag } from "../workspace/RoleTag";
import { TimeMachineRail } from "./TimeMachineRail";
import { PreviewChip } from "./PreviewChip";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useManagedPopover } from "../ui/selectionOverlay";
import { AsideCard } from "../chat/AsideCard";
import {
  ColdHistoryHint,
  HistoryHint,
  HistoryNewerHint,
  JumpLoadingHint,
} from "../chat/HistoryHint";
import type { AsideJumpTarget } from "../chat/MessageActions";
import { DiagramCacheScope } from "../chat/diagramCache";
import { LocalDayProvider } from "../chat/localDay";
import { ImagePathContext, ExcerptSearch } from "../chat/markdown";
import { MessageBoundary, MessageItem } from "../chat/messages";
import { SubagentTraceContext } from "../chat/subagentTrace";
import { TranscriptChoiceScope, type TranscriptChoices } from "../chat/transcriptChoices";
import { ChatComposer } from "../composer/ChatComposer";
import { formatScheduleTime } from "../composer/scheduleTime";
import { mainDraftTarget, type QuotedComposerMessage } from "../composer/draftStore";
import { useComposerDraftController } from "../composer/useComposerDraft";
import {
  AUTO_RELOAD,
  type AgentInfo,
  type AsideQuoteSource,
  type Message,
  type Project,
  type Workspace,
} from "../domain/client";
import type { AgentsPanelActions } from "../panels/AgentsPanel";
import { fileRoots } from "../panels/fileRoots";
import type { FilesPanel } from "../panels/FilesPanel";
import * as filesPanelLoader from "../panels/loadFilesPanel";
import { loadMemoryPanel } from "../memory/loadMemoryPanel";
import { Rail } from "../panels/Rail";
import { PanelSpinner, SidePanel } from "../panels/SidePanel";
import { scopeSessions, scopeSummary, stateSummary } from "../workspace/agents";
import { useWorkspacePanels } from "../panels/useWorkspacePanels";
import { steerKey } from "../state/serverClient";

const LazyVerificationPanel = lazy(() =>
  import("../panels/VerificationPanel").then((m) => ({ default: m.VerificationPanel })),
);
const LazyRawTextPanel = lazy(() =>
  import("../panels/RawTextPanel").then((m) => ({ default: m.RawTextPanel })),
);
const LazyScheduleDialog = lazy(() =>
  import("../composer/ScheduleDialog").then((m) => ({ default: m.ScheduleDialog })),
);
import {
  shallowEqual,
  useConnectionStatus,
  useProject,
  useServerClient,
  useServerSelector,
  useWorkspace,
  useWorkspaceAsides,
  useWorkspaceIds,
} from "../state/serverContext";
import { inactiveTranscriptBytes } from "../state/transcriptRetention";
import { Icon } from "../ui/Icon";
import { FileOpenContext, workspaceRawUrl } from "../ui/fileRef";
import { formatRelative } from "../ui/format";
import { recordTelemetry } from "../ui/telemetry";
import { telemetryTarget } from "../ui/telemetryEvents";
import { useTranscriptReading } from "../viewport/useTranscriptReading";
import { GitBar } from "../workspace/GitBar";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { ReportingMenu } from "../workspace/ReportSwitch";
import { agentState, pillLabel, sessionState } from "../workspace/agents";
import { AgentAvatar } from "../workspace/avatar";

// File links and images share the source workspace of a forwarded report.
// Asides inherit the parent scope: the file API looks up root workspaces.
function TranscriptFiles({
  wsId,
  open,
  children,
}: {
  wsId: string | null;
  open: ReturnType<typeof useWorkspacePanels>["fileOpener"];
  children: ReactNode;
}) {
  // A deleted sender has no local base. Never load a same-named file from
  // the recipient or let an unknown workspace fall back to the host home.
  const openFile = useMemo(() => wsId && open(wsId), [open, wsId]);
  const resolveImage = useCallback(
    (path: string) => (wsId ? workspaceRawUrl(wsId, path) : ""),
    [wsId],
  );
  const scoped = (
    <ImagePathContext.Provider value={resolveImage}>{children}</ImagePathContext.Provider>
  );
  return openFile ? (
    <FileOpenContext.Provider value={openFile}>{scoped}</FileOpenContext.Provider>
  ) : (
    scoped
  );
}

const MAX_EXPANDED_ASIDES = 256;

export type SwitchAction = "workspace.switch" | "workspace.sidebar_switch" | null;

export interface WorkspaceShellActions extends UiWork {
  quote: (value: QuotedComposerMessage | string) => boolean;
  saveReadingPosition: () => void;
  forgetReadingPosition: (id: string) => void;
  revealAside: (wsId: string, anchorId: string, asideId: string, advisorId: string) => void;
  searchJump: (wsId: string, msgId: string, query: string) => boolean | void;
  openFile: (wsId: string, path: string, line?: number) => void;
  showPanel: (id: "files" | "changes" | "stats" | "terminal" | "agents") => void;
  hidePanel: () => void;
  hidePanelOnPhone?: () => void;
}

function sameWorkerLook(a: AgentInfo, b: AgentInfo): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.model === b.model &&
    a.avatar === b.avatar &&
    a.color === b.color &&
    a.isDefault === b.isDefault
  );
}

function sameWorkerMap(
  a: ReadonlyMap<string, AgentInfo>,
  b: ReadonlyMap<string, AgentInfo>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [wsId, agent] of a) {
    const other = b.get(wsId);
    if (!other || !sameWorkerLook(agent, other)) return false;
  }
  return true;
}

function useWorkerAgents(): ReadonlyMap<string, AgentInfo> {
  const cacheRef = useRef(new Map<string, AgentInfo>());
  return useServerSelector((state) => {
    const prev = cacheRef.current;
    const next = new Map<string, AgentInfo>();
    for (const w of state.workspaces) {
      const source = w.agents.find((a) => a.isDefault) ?? w.agents[0];
      if (!source) continue;
      const cached = prev.get(w.id);
      const agent: AgentInfo =
        cached && sameWorkerLook(cached, source)
          ? cached
          : {
              id: source.id,
              name: source.name,
              model: source.model,
              avatar: source.avatar,
              color: source.color,
              isDefault: source.isDefault,
            };
      next.set(w.id, agent);
    }
    cacheRef.current = next;
    return next;
  }, sameWorkerMap);
}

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

const loadPerformanceNotice = () => import("./PerformanceNotice");
function subscribeWallpaper(sync: () => void) {
  const observer = new MutationObserver(sync);
  observer.observe(document.body, { attributeFilter: ["data-wallpaper"] });
  return () => observer.disconnect();
}

function WallpaperMonitor({ scroller }: { scroller: RefObject<HTMLDivElement | null> }) {
  const enabled = useSyncExternalStore(subscribeWallpaper, () =>
    document.body.hasAttribute("data-wallpaper"),
  );
  return enabled ? (
    <LazyOverlay
      loader={loadPerformanceNotice}
      properties={{ scroller }}
      loading={null}
      error={() => null}
    />
  ) : null;
}

const loadAgentsPanel = () =>
  import("../panels/AgentsPanel").then(({ AgentsPanel }) => ({ default: AgentsPanel }));

function AgentPopover({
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

function ToolSidePanel({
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

export interface WorkspaceViewProps {
  appRef: RefObject<HTMLDivElement | null>;
  activeWsId: string | null;
  selectedWsId: RefObject<string | null>;
  drawerOpen: boolean;
  onSubmit: (id: string) => () => void;
  backTo?: string;
  onBack: () => void;
  boardProjectId: string | null;
  openBoard: (id: string) => void;
  openWorkspace: (id: string, action?: SwitchAction) => boolean;
  selectWorkspace: (id: string, action?: SwitchAction) => boolean;
  openAddAgent: (workspaceId: string) => void;
  openCodexSetup: () => void;
  setNotice: (notice: Notice) => void;
  toasts: ReactNode;
  shellActionsRef: RefObject<WorkspaceShellActions>;
}

export const WorkspaceView = memo(function WorkspaceView({
  appRef,
  activeWsId,
  selectedWsId,
  drawerOpen,
  onSubmit,
  backTo,
  onBack,
  boardProjectId,
  openBoard,
  openWorkspace,
  selectWorkspace,
  openAddAgent,
  openCodexSetup,
  setNotice,
  toasts,
  shellActionsRef,
}: WorkspaceViewProps) {
  const client = useServerClient();
  const activeWs = useWorkspace(activeWsId);
  const activeProject = useProject(activeWs?.projectLink?.projectId);
  const { connected, snapshotReady, connectionEpoch } = useConnectionStatus();
  const workspaceIds = useWorkspaceIds();
  const user = useServerSelector((s) => s.user);
  const historyWindow = useServerSelector((s) => s.historyWindow === true);
  const hasError = useServerSelector((s) => s.lastError !== null);
  const hasAnyWorkspaces = useServerSelector((s) => s.workspaces.length > 0);
  const pendingSteers = useServerSelector((s) => s.pendingSteers);
  const workerAgents = useWorkerAgents();

  const [scheduleDialog, setScheduleDialog] = useState<{
    workspaceId: string;
    agentId: string;
    initialText?: string;
    sourceDraft?: string;
  } | null>(null);
  useEffect(() => {
    setScheduleDialog(null);
  }, [activeWsId]);

  const projectSealed = activeProject?.status === "sealed";
  const dismissSuggestionsRef = useRef<() => void>(() => {});
  const dismissSuggestions = useCallback(() => dismissSuggestionsRef.current(), []);
  const showNotice = useCallback(
    (title: string) => setNotice({ title, tone: "warning" }),
    [setNotice],
  );

  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const chatColumnRef = useRef<HTMLDivElement>(null);
  const chatLaneRef = useRef<HTMLDivElement>(null);

  // A workspace switch used to remount and reset every fold.
  // oxlint-disable-next-line react/exhaustive-deps
  const transcriptChoices = useMemo((): TranscriptChoices => new Map(), [activeWs?.id]);
  // Remember only card expansion for this tab; tool and turn folds still
  // belong to the current transcript, not to the tab-wide memory.
  const [expandedAsideIds, setExpandedAsideIds] = useState(() => new Set<string>());
  const setAsideExpanded = useCallback((asideId: string, expanded: boolean) => {
    setExpandedAsideIds((prev) => {
      if (prev.has(asideId) === expanded) return prev;
      const next = new Set(prev);
      if (expanded) {
        next.add(asideId);
        if (next.size > MAX_EXPANDED_ASIDES) {
          for (const oldestId of next) {
            next.delete(oldestId);
            break;
          }
        }
      } else {
        next.delete(asideId);
      }
      return next;
    });
  }, []);
  const [asideExpandSignal, setAsideExpandSignal] = useState<{
    asideId: string;
    rev: number;
  } | null>(null);
  // Opening an anchor or jumping also reveals earlier turns in this
  // workspace. Bump the signal so the memoized card adopts the fold choice
  // even when it was already expanded.
  const forceExpandAside = useCallback(
    (asideId: string) => {
      const aside = client.getState().asides.find((a) => a.id === asideId);
      const anchorMessageId = aside?.aside?.anchorMessageId;
      if (!anchorMessageId) return;
      setAsideExpanded(asideId, true);
      transcriptChoices.set(`${anchorMessageId}/aside:${asideId}/foldOpen`, true);
      setAsideExpandSignal((prev) => ({ asideId, rev: (prev?.rev ?? 0) + 1 }));
    },
    [client, setAsideExpanded, transcriptChoices],
  );

  const workspaceAsides = useWorkspaceAsides(activeWsId);

  const {
    activeLoaded,
    coldPage,
    messagesContainerRef,
    transcriptMessages,
    transcript,
    following,
    isFollowingTail,
    showJumpToLatest,
    pendingJump,
    jumpProgress,
    cancelPendingJump,
    clearPendingPeek,
    highlightMsgId,
    highlightAsideMsgId,
    onStartingRow,
    onMessagesScrollTrack,
    startJump,
    search,
    searchTarget,
    stepSearch,
    dismissSearch,
    startAsideJump,
    jumpToMessageInActiveWs,
    jumpToMark,
    jumpToLatest,
    saveReadingPosition,
    forgetReadingPosition,
  } = useTranscriptReading({
    appRef,
    textareaRef,
    activeWsId,
    activeWs,
    connected,
    snapshotReady,
    connectionEpoch,
    historyWindow,
    setActiveTranscript: client.setActiveTranscript,
    hasError,
    loadMessages: client.loadMessages,
    loadMessagesAfter: client.loadMessagesAfter,
    loadMessagesAround: client.loadMessagesAround,
    cancelLoadingAround: client.cancelLoadingAround,
    peekMessage: client.peekMessage,
    refreshPending: client.refreshPending,
    setNotice: showNotice,
    getAside: (asideId: string) => client.getState().asides.find((a) => a.id === asideId),
    expandAside: forceExpandAside,
    asides: workspaceAsides,
  });

  const draftStore = useComposerDraftController({
    workspaceId: activeWs?.id ?? null,
    selectedWsId,
    textareaRef,
    hasComposer: !!activeWs,
    sealed: projectSealed,
    sendMessage: (id, content, target, images, quote, source, files, _, authoredStart) => {
      if (activeWsRef.current?.id === id) {
        if (activeWsRef.current.hasNewer) jumpToLatest();
        else cancelPendingJump();
      }
      return client.sendMessage(
        id,
        content,
        target,
        images,
        quote,
        source,
        files,
        onSubmit(id),
        authoredStart,
      );
    },
    sendAside: client.sendAside,
    getAsideAnchorMessageId: (asideId) =>
      client.getState().asides.find((a) => a.id === asideId)?.aside?.anchorMessageId,
    findAsideIdByAnchor: (parentWorkspaceId, anchorMessageId) =>
      client
        .getState()
        .asides.find(
          (a) =>
            a.aside?.parentWorkspaceId === parentWorkspaceId &&
            a.aside?.anchorMessageId === anchorMessageId,
        )?.id,
    hasAside: (asideId) => client.getState().asides.some((a) => a.id === asideId),
    cancelQueued: client.cancelQueued,
    showError: client.showError,
    setNotice,
    dismissSuggestions,
  });

  // Keep data-inactive-transcript-bytes accurate without subscribing WorkspaceView
  // to background workspace updates.
  const hasActiveWs = activeWs !== undefined;
  useLayoutEffect(() => {
    const sync = () => {
      const el = transcript.content.current;
      if (!el) return;
      el.dataset.inactiveTranscriptBytes = String(
        inactiveTranscriptBytes(
          [...client.getState().workspaces, ...client.getState().asides],
          activeWsId,
        ),
      );
    };
    sync();
    return client.subscribe(sync);
  }, [client, activeWsId, hasActiveWs, transcript.content]);

  const workspaceAsidesRef = useRef(workspaceAsides);
  workspaceAsidesRef.current = workspaceAsides;
  const asideByAnchor = useMemo(() => {
    const map = new Map<string, Workspace>();
    for (const a of workspaceAsides) {
      const anchorId = a.aside?.anchorMessageId;
      if (anchorId) map.set(anchorId, a);
    }
    return map;
  }, [workspaceAsides]);
  const asideScope = useSyncExternalStore(
    draftStore.subscribe,
    () => draftStore.getSnapshot().asideScope,
    () => null,
  );
  const scopedAsideId = asideScope?.kind === "live" ? asideScope.asideId : null;
  const draftAnchorMessageId = asideScope?.kind === "draft" ? asideScope.anchorMessageId : null;
  const scopedAsideIdRef = useRef(scopedAsideId);
  scopedAsideIdRef.current = scopedAsideId;

  // Covers explicit scope entry and a draft adopted by a newly created aside.
  useLayoutEffect(() => {
    if (scopedAsideId) setAsideExpanded(scopedAsideId, true);
  }, [scopedAsideId, setAsideExpanded]);

  // Reconcile the composer aside scope against every new snapshot of the
  // parent's asides: exit when a live aside disappears, adopt a live aside
  // when a draft anchor gains one.
  useEffect(() => {
    draftStore.reconcileAsideScope();
  }, [draftStore, workspaceAsides]);

  const handleOpenAside = useCallback(
    (msg: Message) => {
      const ws = activeWsRef.current;
      if (!ws) return;
      const existing = workspaceAsidesRef.current.find((a) => a.aside?.anchorMessageId === msg.id);
      if (existing) {
        forceExpandAside(existing.id);
        draftStore.enterAsideScope(ws.id, existing.id, null);
        return;
      }
      draftStore.enterDraftAsideScope(ws.id, msg.id);
    },
    [draftStore, forceExpandAside],
  );

  const handleEnterAsideScope = useCallback(
    (asideId: string, targetAgentId?: string | null) => {
      const ws = activeWsRef.current;
      if (!ws) return;
      if (scopedAsideIdRef.current === asideId && targetAgentId === undefined) {
        const target = draftStore.getSnapshot().target;
        if (target) draftStore.focusDraft(target);
        return;
      }
      draftStore.enterAsideScope(ws.id, asideId, targetAgentId ?? null);
    },
    [draftStore],
  );

  const handleQuote = useCallback(
    (msg: Message) => {
      clearPendingPeek();
      const target = draftStore.getSnapshot().target;
      if (!target || selectedWsId.current !== target.workspaceId) return;
      draftStore.setQuote(target, {
        sources: [
          {
            workspaceId: target.workspaceId,
            messageId: msg.id,
            agentId: msg.agentId,
            content: msg.content,
            from: msg.from,
          },
        ],
      });
      if (target.key !== target.workspaceId) draftStore.focusDraft(target);
    },
    [clearPendingPeek, draftStore, selectedWsId],
  );

  const quoteAside = useCallback(
    (aside: Workspace, sources: QuotedComposerMessage["sources"], toMain: boolean) => {
      const target = draftStore.getSnapshot().target;
      if (
        !target ||
        !aside.aside ||
        aside.aside.parentWorkspaceId !== target.workspaceId ||
        selectedWsId.current !== target.workspaceId ||
        draftStore.isAsideInviting
      )
        return;
      const destination = toMain ? mainDraftTarget(target.workspaceId) : target;
      if (toMain && target.key !== target.workspaceId) draftStore.exitAsideScope(target);
      draftStore.setQuote(destination, {
        sources,
        aside: {
          id: aside.id,
          parentWorkspaceId: aside.aside.parentWorkspaceId,
          anchorMessageId: aside.aside.anchorMessageId,
          anchorPreview: aside.aside.anchor.content,
        },
      });
      draftStore.focusDraft(destination);
    },
    [draftStore, selectedWsId],
  );

  const handleQuoteAsideSingle = useCallback(
    (aside: Workspace, msg: Message) => {
      const advisor = msg.agentId ? aside.agents.find((a) => a.id === msg.agentId) : undefined;
      const contextMode = msg.agentId ? aside.aside?.advisors[msg.agentId]?.contextMode : undefined;
      quoteAside(
        aside,
        [
          {
            workspaceId: aside.id,
            messageId: msg.id,
            agentId: msg.agentId,
            agentName: advisor?.name ?? "Advisor",
            agentAvatar: advisor?.avatar,
            agentColor: advisor?.color,
            contextMode,
            content: msg.content,
          },
        ],
        false,
      );
    },
    [quoteAside],
  );

  const handleQuoteAsideBundle = useCallback(
    (aside: Workspace, [first, ...rest]: AsideQuoteSource[]) => {
      if (first) quoteAside(aside, [first, ...rest], true);
    },
    [quoteAside],
  );

  const handleCancelQueued = useCallback(
    (msg: Message) => {
      const workspaceId = activeWsRef.current?.id;
      if (workspaceId && selectedWsId.current === workspaceId)
        draftStore.onCancelQueued(workspaceId, msg);
    },
    [draftStore, selectedWsId],
  );

  const composerHasDraft = useCallback(() => {
    const target = draftStore.getSnapshot().target;
    return target !== null && draftStore.composerHasDraft(target);
  }, [draftStore]);

  const handleExitAsideScope = useCallback(
    (asideId: string) => {
      const target = draftStore.getSnapshot().target;
      if (target && scopedAsideIdRef.current === asideId) return draftStore.exitAsideScope(target);
    },
    [draftStore],
  );

  const handleLoadAsideDetails = useCallback(
    (asideId: string, messageId: string) => {
      client.loadMessageDetails(asideId, messageId);
    },
    [client],
  );

  const handleCancelAsideSubagent = useCallback(
    (asideId: string, agentId: string, taskId: string) => {
      client.cancelSubagent(asideId, agentId, taskId);
    },
    [client],
  );

  const jumpToAside = useCallback(
    (
      { asideId, asideMessageId }: Pick<AsideJumpTarget, "asideId" | "asideMessageId">,
      query?: string,
    ) => {
      const aside = asideId ? client.getState().asides.find((a) => a.id === asideId) : undefined;
      const rootWorkspaceId = aside?.aside?.parentWorkspaceId;
      const anchorMessageId = aside?.aside?.anchorMessageId;
      // No active-workspace fallback: a missing aside (or a missing root
      // session) fails visibly instead of landing in the wrong room.
      if (!aside || !rootWorkspaceId || !anchorMessageId || !workspaceIds.has(rootWorkspaceId)) {
        showNotice("That aside is no longer available.");
        return;
      }
      const changed = selectWorkspace(rootWorkspaceId, null);
      startAsideJump(
        {
          rootWorkspaceId,
          messageId: anchorMessageId,
          asideId: aside.id,
          ...(asideMessageId && { asideMessageId }),
        },
        query,
      );
      return changed;
    },
    [client, workspaceIds, selectWorkspace, startAsideJump, showNotice],
  );

  const traceWorkspaceId = activeWs ? (activeWsId ?? undefined) : undefined;
  const traceEpoch =
    traceWorkspaceId === "replay-demo" ? 0 : connected && snapshotReady ? connectionEpoch : null;
  const traceConnection = useMemo(
    () =>
      traceWorkspaceId
        ? {
            workspaceId: traceWorkspaceId,
            epoch: traceEpoch,
            requestPage: client.requestSubagentTrace,
          }
        : null,
    [traceWorkspaceId, traceEpoch, client.requestSubagentTrace],
  );

  // Message props must keep their identity across stream frames, or every
  // memoized MessageItem re-renders on each one. Handlers read the active
  // workspace at call time; settled messages get an agents list that only
  // changes when an agent's name, look or model does, not with its
  // activity, which ticks every second while a tool runs.
  const onCancelSubagent = useCallback(
    (agentId: string, taskId: string) => {
      const ws = activeWsRef.current;
      if (ws) client.cancelSubagent(ws.id, agentId, taskId);
    },
    [client],
  );
  const onLoadDetails = useCallback(
    (messageId: string) => {
      const ws = activeWsRef.current;
      if (ws) client.loadMessageDetails(ws.id, messageId);
    },
    [client],
  );
  const agentsLook = (activeWs?.agents ?? [])
    .map((a) => [a.id, a.name, a.avatar, a.color, a.model].join("\u0000"))
    .join("\n");
  const settledAgents = useMemo<AgentInfo[]>(
    () => activeWs?.agents ?? [],
    // oxlint-disable-next-line react/exhaustive-deps -- keyed on how the agents look; see above
    [agentsLook],
  );

  const {
    openPanel,
    showPanel,
    selectVerificationTab,
    activeRawView,
    openRawView,
    closeRawView,
    openContext,
    memoryAgentId,
    hidePanel,
    hidePanelOnPhone,
    panelStyle,
    panelAnimateWidth,
    railItems,
    fileScope,
    explicitOpen,
    files,
    showFile,
    keepFile,
    fileOpener,
    filesChrome,
    previewLink,
  } = useWorkspacePanels({
    activeWsId,
    activeWs,
    activeProject,
    boardProjectId,
    openBoard,
  });

  const agentsTrigger = useRef<HTMLButtonElement>(null);
  const [agentsVisible, setAgentsVisible] = useState(false);
  shellActionsRef.current = {
    quote(value) {
      const target = draftStore.getSnapshot().target;
      if (!target || selectedWsId.current !== target.workspaceId || draftStore.isAsideInviting)
        return false;
      if (typeof value === "string") {
        const draft = draftStore.textFor(target.key);
        draftStore.appendTranscript(target.key, draft ? draft + "\n\n" + value : value);
      } else draftStore.setQuote(target, value);
      return true;
    },
    showPanel(id) {
      setAgentsVisible(id === "agents");
      if (id === "agents") recordTelemetry("panel.agents");
      else showPanel(id);
    },
    pendingWork: () => draftStore.pendingWork(),
    reading: () => {
      if (
        openPanel ||
        activeRawView ||
        pendingJump ||
        highlightMsgId ||
        highlightAsideMsgId ||
        (activeWs && !activeLoaded)
      )
        return true;
      const el = messagesContainerRef.current;
      return !!el && el.scrollHeight - el.clientHeight - el.scrollTop > 24;
    },
    saveReadingPosition,
    forgetReadingPosition,
    openFile(wsId, path, line) {
      showFile(wsId, { path, literalPath: true, line }, wsId);
    },
    revealAside(wsId, anchorId, asideId, advisorId) {
      startJump(wsId, anchorId, false, { asideId, turn: { advisorId } });
    },
    searchJump(wsId, msgId, query) {
      if (!workspaceIds.has(wsId))
        return jumpToAside({ asideId: wsId, asideMessageId: msgId }, query);
      const changed = selectWorkspace(wsId, null);
      startJump(wsId, msgId, true, { query });
      return changed;
    },
    hidePanel,
    hidePanelOnPhone,
  };

  const closeAgents = useCallback(() => setAgentsVisible(false), []);
  useLayoutEffect(closeAgents, [activeWsId, boardProjectId, closeAgents]);
  const agentActions = useMemo<AgentsPanelActions>(
    () => ({
      onOpen: (id) => {
        closeAgents();
        openWorkspace(id);
      },
      onStop: client.interrupt,
      onArchive: client.archiveWorkspace,
      onRestore: client.unarchiveWorkspace,
      onSetReporting: client.setReporting,
      onAddAgent: (id) => {
        closeAgents();
        openAddAgent(id);
      },
      onClearContext: client.clearContext,
      onRemoveAgent: client.removeAgent,
      onSetDefaultAgent: client.setDefaultAgent,
      // Through the chat, so the switch shows where it happened.
      onSetModel: (id, agentId, model) => void client.sendMessage(id, `/model ${model}`, agentId),
      onSetEffort: client.setEffort,
      onStopTask: client.cancelSubagent,
      onEndAgent: client.abort,
    }),
    [openWorkspace, closeAgents, openAddAgent, client],
  );

  // Merely having the session open does not read a result below the reader.
  const attended = usePageAttended() && !drawerOpen;
  const activeNeedsSeen = (activeWs?.unread ?? 0) > 0 || Boolean(activeWs?.needsReview);
  const resolvedWorkspaceId = activeWs?.id;
  useEffect(() => {
    if (
      resolvedWorkspaceId &&
      selectedWsId.current === resolvedWorkspaceId &&
      activeLoaded &&
      activeNeedsSeen &&
      attended &&
      connected &&
      !boardProjectId &&
      isFollowingTail()
    ) {
      client.markSeen(resolvedWorkspaceId);
    }
  }, [
    resolvedWorkspaceId,
    selectedWsId,
    activeLoaded,
    activeNeedsSeen,
    attended,
    connected,
    boardProjectId,
    following,
    isFollowingTail,
    client,
  ]);

  const repliedInputIds = useMemo(
    () => new Set(transcriptMessages.map((msg) => msg.replyTo)),
    [transcriptMessages],
  );
  const jumpToWorkspaceMessage = useCallback(
    (wsId: string, msgId: string) => {
      const changed = selectWorkspace(wsId, null);
      // Both cross-workspace paths keep the notice if the target is gone.
      startJump(wsId, msgId, true);
      return changed;
    },
    [selectWorkspace, startJump],
  );

  const openScheduleDialog = useCallback(
    (
      workspaceId: string,
      agentId: string,
      draft?: { initialText: string; sourceDraft: string },
    ) => {
      setScheduleDialog({
        workspaceId,
        agentId,
        ...(draft && { initialText: draft.initialText, sourceDraft: draft.sourceDraft }),
      });
    },
    [],
  );

  const scheduleAvailable =
    !!activeWs && activeWs.archivedAt == null && activeWs.agents.length > 0 && !projectSealed;

  return (
    <>
      <div className="main-panel">
        {activeWs ? (
          <>
            <div className="chat-header">
              <div className="chat-identity">
                {backTo && (
                  <button
                    type="button"
                    className="btn-quiet peek-back"
                    onClick={onBack}
                    aria-label={`Back to ${backTo}`}
                    title={`Back to ${backTo}`}
                  >
                    <Icon name="arrowLeft" />
                    <span className="clip">Back to {backTo}</span>
                  </button>
                )}
                {(() => {
                  const isLead = activeWs.projectLink?.role === "lead" && !!activeProject;
                  const titleText = isLead ? activeProject.name : headerTitle(activeWs);
                  return (
                    <span
                      className="panel-title"
                      title={isLead ? `${activeProject.name} (lead)` : titleText}
                    >
                      <span className="clip">
                        {isLead ? titleText : activeWs.name}
                        {!isLead && titleText !== activeWs.name && (
                          <span className="title-project"> — {activeWs.project}</span>
                        )}
                      </span>
                      {isLead && (
                        <>
                          {" "}
                          <span className="task-role-tag">lead</span>
                        </>
                      )}
                    </span>
                  );
                })()}
                <div className="chat-actions">
                  {!projectSealed && (
                    <ReportingMenu
                      key={activeWs.id}
                      link={activeWs.projectLink}
                      onSet={(reports) => client.setReporting(activeWs.id, reports)}
                    />
                  )}
                  <Rail
                    className="header-rail"
                    items={railItems}
                    git={activeWs.git}
                    pr={activeWs.pr}
                  />
                  <PreviewChip />
                  <button
                    className="agents-chip"
                    aria-label="Agents and sessions"
                    aria-describedby="agent-status"
                    ref={agentsTrigger}
                    aria-haspopup="dialog"
                    aria-expanded={agentsVisible}
                    aria-controls={agentsVisible ? "agent-popover" : undefined}
                    title="Agents and sessions"
                    {...telemetryTarget(agentsVisible ? "panel.close" : "panel.agents")}
                    onClick={() => setAgentsVisible(!agentsVisible)}
                  >
                    <span className="agents-chip-avatars">
                      {activeWs.agents.slice(0, 3).map((a) => (
                        <AgentAvatar key={a.id} agent={a} size={20} />
                      ))}
                    </span>
                    <span
                      className={`agents-chip-dot agent-status-dot agent-status-${chipDot(activeWs, connected)}`}
                    />
                    <span id="agent-status" className="agents-chip-label">
                      {activeWs.agents.length > 1 ? (
                        <>
                          <span className="clip agents-chip-count">
                            {activeWs.agents.length} agents
                          </span>{" "}
                          <span className="agents-chip-sep" aria-hidden="true">
                            ·
                          </span>{" "}
                          <span className="agents-chip-status">
                            {chipStatus(activeWs, connected)}
                          </span>
                        </>
                      ) : (
                        <span className="clip">{chipLabel(activeWs, connected)}</span>
                      )}
                    </span>
                  </button>
                </div>
              </div>
              <div className="chat-meta-zone">
                <span className="ws-info-item ws-info-cwd" title={activeWs.cwd}>
                  <Icon name="folder" />
                  <span className="ws-info-path">
                    <bdi>{activeWs.cwd}</bdi>
                  </span>
                </span>
                <GitBar git={activeWs.git ?? null} pr={activeWs.pr ?? null} />
                <span className="ws-info-spacer" />
              </div>
              {projectSealed && (
                <div className="sealed-banner" role="status">
                  This project is sealed. History, objectives, issues and notes are read-only.
                  {activeProject?.sealedReason ? ` Reason: ${activeProject.sealedReason}` : ""}
                </div>
              )}
              {activeWs.archivedAt != null && (
                <div className="archived-banner">
                  <span>
                    {projectSealed
                      ? `Archived ${formatRelative(activeWs.archivedAt)}.`
                      : activeProject?.archivedAt != null
                        ? `Project archived ${formatRelative(activeProject.archivedAt)}. Restoring or sending a message restores the project.`
                        : `Archived ${formatRelative(activeWs.archivedAt)}. Sending a message restores it.`}
                  </span>
                  {!projectSealed && (
                    <button
                      className="btn-inline"
                      onClick={() => client.unarchiveWorkspace(activeWs.id)}
                    >
                      Restore
                    </button>
                  )}
                </div>
              )}
            </div>

            <div
              className="workspace-body"
              data-panel-animate={panelAnimateWidth ? "" : undefined}
              style={panelStyle}
            >
              <div
                ref={chatColumnRef}
                className="chat-column"
                onFocusCapture={(event) => {
                  if (event.target.matches(".chat-input")) hidePanelOnPhone();
                }}
              >
                <div ref={chatLaneRef} className="chat-lane">
                  <WallpaperMonitor scroller={messagesContainerRef} />
                  <div
                    className="messages"
                    data-transcript-scroller
                    ref={messagesContainerRef}
                    onScroll={onMessagesScrollTrack}
                    onKeyDown={transcript.tabAcrossWindow}
                  >
                    <div
                      className="messages-content"
                      ref={transcript.content}
                      data-inactive-transcript-bytes={inactiveTranscriptBytes(
                        [...client.getState().workspaces, ...client.getState().asides],
                        activeWsId,
                      )}
                      data-loaded-messages={
                        activeWs.messagesLoaded ? transcriptMessages.length : undefined
                      }
                    >
                      <SubagentTraceContext.Provider value={traceConnection}>
                        <TranscriptFiles wsId={activeWs.id} open={fileOpener}>
                          <LocalDayProvider>
                            {(() => {
                              const msgs = activeWs.messages;
                              const total = msgs.length;
                              if (!activeWs.messagesLoaded) {
                                if (total === 0 && connected && snapshotReady && !hasError) {
                                  // Do not mount an eager hint before the request's layout effect.
                                  if (
                                    coldPage?.id !== activeWs.id ||
                                    coldPage.epoch !== connectionEpoch
                                  )
                                    return null;
                                  if (coldPage.pending)
                                    return (
                                      <ColdHistoryHint key={`${activeWs.id}:${connectionEpoch}`} />
                                    );
                                }
                                return (
                                  <HistoryHint
                                    hasMore={false}
                                    loading={false}
                                    loaded={false}
                                    count={0}
                                  />
                                );
                              }
                              if (total === 0) {
                                return (
                                  <div className="empty-state">
                                    {projectSealed
                                      ? "No messages."
                                      : activeWs.agents.length === 0
                                        ? "Add an agent to get started."
                                        : "Send a message to start working."}
                                  </div>
                                );
                              }
                              let next = 0;
                              const spacer = (before: number, after: number) =>
                                before < after ? (
                                  <div
                                    key={`space-${before}`}
                                    aria-hidden="true"
                                    style={{
                                      height:
                                        transcript.geometry.offsets[after] -
                                        transcript.geometry.offsets[before],
                                      overflowAnchor: "none",
                                    }}
                                  />
                                ) : null;
                              return (
                                <>
                                  <HistoryHint
                                    hasMore={!!activeWs.hasMore}
                                    loading={!!activeWs.loadingOlder}
                                    loaded
                                    count={total}
                                  />
                                  <DiagramCacheScope workspaceId={activeWs.id}>
                                    {transcript.indices.flatMap((i) => {
                                      const gap = spacer(next, i);
                                      next = i + 1;
                                      const msg = msgs[i];
                                      const prev = i > 0 ? msgs[i - 1] : null;
                                      const compact =
                                        !!prev &&
                                        msg.kind === "agent" &&
                                        prev.kind === "agent" &&
                                        !!msg.turnId &&
                                        msg.turnId === prev.turnId;
                                      const item = (
                                        <MessageItem
                                          onOpenContext={openContext}
                                          user={user}
                                          msg={msg}
                                          agents={
                                            msg.status === "streaming" ||
                                            msg.pendingDelivery === "starting" ||
                                            (msg.status === "queued" && msg.canPromote === true)
                                              ? activeWs.agents
                                              : settledAgents
                                          }
                                          reportAuthor={
                                            msg.kind === "user" &&
                                            msg.from?.role === "worker" &&
                                            (msg.reportKind === "final" ||
                                              msg.reportKind === "progress")
                                              ? workerAgents.get(msg.from.workspaceId)
                                              : undefined
                                          }
                                          compact={compact}
                                          highlight={msg.id === highlightMsgId}
                                          asideAnchored={draftAnchorMessageId === msg.id}
                                          hasReply={repliedInputIds.has(msg.id)}
                                          onStartingRow={onStartingRow}
                                          onQuote={handleQuote}
                                          onAside={!projectSealed ? handleOpenAside : undefined}
                                          workspaceId={activeWs.id}
                                          onJumpToMessage={jumpToMessageInActiveWs}
                                          onJumpToWorkspaceMessage={
                                            workspaceIds.has(msg.forwardRef?.workspaceId ?? "")
                                              ? jumpToWorkspaceMessage
                                              : undefined
                                          }
                                          onJumpToAside={jumpToAside}
                                          onCancelSubagent={onCancelSubagent}
                                          onCancelQueued={handleCancelQueued}
                                          onSteerQueued={
                                            msg.status === "queued" && connected && snapshotReady
                                              ? client.steerQueued
                                              : undefined
                                          }
                                          steerPending={
                                            msg.status === "queued" &&
                                            pendingSteers.has(steerKey(activeWs.id, msg.id))
                                          }
                                          composerHasDraft={composerHasDraft}
                                          onLoadDetails={onLoadDetails}
                                          onOpenWorkspace={openWorkspace}
                                          onOpenRaw={openRawView}
                                        />
                                      );
                                      const from = msg.from?.workspaceId;
                                      const anchoredAside = asideByAnchor.get(msg.id);
                                      return [
                                        gap,
                                        <div
                                          key={`${activeWs.id}/${msg.id}`}
                                          data-transcript-row={`msg-${msg.id}`}
                                          data-window-first={
                                            i === transcript.range.start || undefined
                                          }
                                          data-window-last={
                                            i === transcript.range.end - 1 || undefined
                                          }
                                          style={{ display: "flow-root" }}
                                        >
                                          <TranscriptChoiceScope
                                            id={msg.id}
                                            choices={transcriptChoices}
                                          >
                                            <ExcerptSearch
                                              value={
                                                searchTarget?.msgId === msg.id &&
                                                !searchTarget.asideId
                                                  ? searchTarget.query
                                                  : undefined
                                              }
                                            >
                                              <MessageBoundary messageId={msg.id}>
                                                {from && from !== activeWs.id ? (
                                                  <TranscriptFiles
                                                    wsId={workspaceIds.has(from) ? from : null}
                                                    open={fileOpener}
                                                  >
                                                    {item}
                                                  </TranscriptFiles>
                                                ) : (
                                                  item
                                                )}
                                              </MessageBoundary>
                                            </ExcerptSearch>
                                            {anchoredAside && (
                                              <AsideCard
                                                aside={anchoredAside}
                                                searchTarget={
                                                  searchTarget?.asideId === anchoredAside.id
                                                    ? searchTarget
                                                    : undefined
                                                }
                                                isScoped={scopedAsideId === anchoredAside.id}
                                                expanded={
                                                  scopedAsideId === anchoredAside.id ||
                                                  expandedAsideIds.has(anchoredAside.id)
                                                }
                                                onExpandedChange={setAsideExpanded}
                                                highlightAsideMessageId={highlightAsideMsgId}
                                                expandSignalRev={
                                                  asideExpandSignal?.asideId === anchoredAside.id
                                                    ? asideExpandSignal.rev
                                                    : 0
                                                }
                                                onEnterScope={handleEnterAsideScope}
                                                onExitScope={() =>
                                                  handleExitAsideScope(anchoredAside.id)
                                                }
                                                onQuoteSingle={handleQuoteAsideSingle}
                                                onQuoteBundle={handleQuoteAsideBundle}
                                                onJumpToMessage={jumpToMessageInActiveWs}
                                                onJumpToAside={jumpToAside}
                                                onJumpToWorkspaceMessage={jumpToWorkspaceMessage}
                                                onOpenRaw={openRawView}
                                                onLoadDetails={handleLoadAsideDetails}
                                                onCancelSubagent={handleCancelAsideSubagent}
                                              />
                                            )}
                                          </TranscriptChoiceScope>
                                        </div>,
                                      ];
                                    })}
                                    {spacer(next, total)}
                                  </DiagramCacheScope>
                                  <HistoryNewerHint
                                    hasNewer={!!activeWs.hasNewer}
                                    loading={!!activeWs.loadingNewer}
                                  />
                                </>
                              );
                            })()}
                          </LocalDayProvider>
                        </TranscriptFiles>
                      </SubagentTraceContext.Provider>
                      <div aria-hidden="true" style={{ overflowAnchor: "none" }} />
                    </div>
                  </div>
                  {jumpProgress && (
                    <JumpLoadingHint
                      label={jumpProgress.label}
                      loaded={jumpProgress.loaded}
                      around={jumpProgress.around}
                      onCancel={cancelPendingJump}
                    />
                  )}

                  {search && search.count > 1 && (
                    <div className="search-stepper tnum" role="group" aria-label="Message matches">
                      <span aria-live="polite">
                        {search.index + 1}/{search.count}
                      </span>
                      <button
                        aria-label="Previous match"
                        title="Previous match"
                        onClick={() => stepSearch(-1)}
                      >
                        <Icon name="up" />
                      </button>
                      <button
                        aria-label="Next match"
                        title="Next match"
                        onClick={() => stepSearch(1)}
                      >
                        <Icon name="up" />
                      </button>
                      <button
                        aria-label="Dismiss matches"
                        title="Dismiss matches"
                        onClick={dismissSearch}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  )}
                  <ChatComposer
                    messagesContainerRef={messagesContainerRef}
                    onNotice={showNotice}
                    workspace={activeWs}
                    draftStore={draftStore}
                    projectSealed={projectSealed}
                    showJumpToLatest={showJumpToLatest}
                    onJumpToLatest={jumpToLatest}
                    onJumpToMark={jumpToMark}
                    onJumpToMessage={jumpToMessageInActiveWs}
                    onJumpToAside={jumpToAside}
                    onOpenSchedule={openScheduleDialog}
                    dismissSuggestionsRef={dismissSuggestionsRef}
                    toasts={toasts}
                  />
                </div>
                {!openPanel && !activeRawView && (
                  <TimeMachineRail
                    key={activeWs.id}
                    workspace={activeWs}
                    column={chatColumnRef}
                    lane={chatLaneRef}
                    scroller={messagesContainerRef}
                    pendingJump={pendingJump}
                    asideByAnchor={asideByAnchor}
                    startJump={startJump}
                    onQuote={handleQuote}
                    onQuoteAside={handleQuoteAsideBundle}
                  />
                )}
              </div>
              {agentsVisible && (
                <AgentPopover
                  project={activeProject}
                  activeWsId={activeWs.id}
                  connected={connected}
                  onOpenCodexSetup={() => {
                    closeAgents();
                    openCodexSetup();
                  }}
                  actions={agentActions}
                  overview={activeWs.projectLink?.role === "lead"}
                  trigger={agentsTrigger}
                  onClose={closeAgents}
                />
              )}
              {((openPanel === "files" && files) ||
                openPanel === "changes" ||
                openPanel === "stats") && (
                <ToolSidePanel
                  memoryAgentId={memoryAgentId}
                  openPanel={openPanel}
                  workspace={activeWs}
                  project={activeProject}
                  connected={connected}
                  files={files}
                  fileScope={fileScope}
                  explicitOpen={explicitOpen}
                  keepFile={keepFile}
                  onOpenFile={(path) => {
                    recordTelemetry("panel.files");
                    showFile(activeWs.id, { path }, fileScope);
                  }}
                  chrome={filesChrome}
                />
              )}
              {(openPanel === "verification" || openPanel === "terminal") && (
                <Suspense fallback={null}>
                  <LazyVerificationPanel
                    workspace={activeWs}
                    chrome={filesChrome}
                    previewLink={previewLink}
                    shell={openPanel === "terminal"}
                    selectTab={selectVerificationTab}
                  />
                </Suspense>
              )}
              {activeRawView && (
                <Suspense fallback={null}>
                  <LazyRawTextPanel
                    view={activeRawView}
                    initialWidth={filesChrome.width}
                    onClose={closeRawView}
                  />
                </Suspense>
              )}
            </div>
          </>
        ) : (
          <>
            <PreviewChip />
            <div className="empty-state">
              {!hasAnyWorkspaces
                ? "No workspaces yet. Click + to create one."
                : "Select a workspace."}
            </div>
          </>
        )}
      </div>

      {activeWs && <Rail className="side-rail" items={railItems} />}

      {scheduleDialog && activeWs?.id === scheduleDialog.workspaceId && scheduleAvailable && (
        <Suspense fallback={null}>
          <LazyScheduleDialog
            agents={activeWs.agents}
            defaultAgentId={scheduleDialog.agentId}
            initialText={scheduleDialog.initialText}
            connected={connected}
            onClose={() =>
              setScheduleDialog((current) => (current === scheduleDialog ? null : current))
            }
            onCreate={async (text, runAt, agentId) => {
              const result = await client.createSchedule(activeWs.id, text, runAt, agentId);
              if (result.kind === "created") {
                if (scheduleDialog.sourceDraft !== undefined) {
                  draftStore.clearTextIfMatches(
                    scheduleDialog.workspaceId,
                    scheduleDialog.sourceDraft,
                  );
                }
                setNotice({
                  tone: "success",
                  title: `Message scheduled for ${formatScheduleTime(result.runAt)}.`,
                });
              }
              return result;
            }}
          />
        </Suspense>
      )}
    </>
  );
});

// "name — folder", unless the name already starts with the folder's
// ("clice · lead" of the project clice).
function headerTitle(ws: Workspace): string {
  return ws.name === ws.project || ws.name.startsWith(`${ws.project} `)
    ? ws.name
    : `${ws.name} — ${ws.project}`;
}

// The page is in front of the user: visible, focused, and touched in the
// last few minutes (a desktop left on reads nothing for the phone).
const IDLE_MS = 5 * 60_000;
const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
function usePageAttended(): boolean {
  const [present, setPresent] = useState(
    () => document.visibilityState === "visible" && document.hasFocus(),
  );
  // A page that reloaded itself waits for a touch.
  const [reloaded] = useState(() => {
    try {
      const yes = sessionStorage.getItem(AUTO_RELOAD) !== null;
      sessionStorage.removeItem(AUTO_RELOAD);
      return yes;
    } catch {
      return false;
    }
  });
  const [active, setActive] = useState(!reloaded);
  useEffect(() => {
    let idle: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    const touched = () => {
      // Pointer moves come many a second; the timer restarts at most every 10s.
      if (Date.now() - last < 10_000 && idle) return;
      last = Date.now();
      setActive(true);
      clearTimeout(idle);
      idle = setTimeout(() => setActive(false), IDLE_MS);
    };
    const update = () => {
      const now = document.visibilityState === "visible" && document.hasFocus();
      setPresent(now);
      if (now) touched();
    };
    if (!reloaded) touched();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    for (const e of INPUT_EVENTS) window.addEventListener(e, touched, { passive: true });
    return () => {
      clearTimeout(idle);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      for (const e of INPUT_EVENTS) window.removeEventListener(e, touched);
    };
  }, [reloaded]);
  return present && active;
}

function chipLabel(ws: Workspace, connected: boolean): string {
  if (ws.agents.length === 0) return "No agents";
  return pillLabel(ws.agents[0], connected);
}

function chipStatus(ws: Workspace, connected: boolean): string {
  if (!connected) return "offline";
  const summary = stateSummary(
    ws.agents.map((a) => {
      const s = agentState(a);
      return s === "working" || s === "waiting" ? s : "idle";
    }),
  );
  return summary === "idle" ? "ready" : summary;
}

function chipDot(ws: Workspace, connected: boolean): string {
  const s = sessionState(ws);
  if (s === "working") return "busy";
  if (s === "waiting") return s;
  return connected ? "online" : "offline";
}
