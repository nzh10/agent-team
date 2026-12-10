import {
  memo,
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
import { AsideCard } from "../chat/AsideCard";
import { AsidePromoteDialog } from "../chat/AsidePromoteDialog";
import { ColdHistoryHint, HistoryHint } from "../chat/HistoryHint";
import type { AsideJumpTarget } from "../chat/MessageActions";
import { DiagramCacheScope } from "../chat/diagramCache";
import { LocalDayProvider } from "../chat/localDay";
import { MessageBoundary, MessageItem, workerReportPrefix } from "../chat/messages";
import { SubagentTraceContext } from "../chat/subagentTrace";
import { TranscriptChoiceScope, type TranscriptChoices } from "../chat/transcriptChoices";
import { ChatComposer } from "../composer/ChatComposer";
import { ScheduleDialog } from "../composer/ScheduleDialog";
import { formatScheduleTime } from "../composer/scheduleTime";
import { useComposerDraftController } from "../composer/useComposerDraft";
import {
  AUTO_RELOAD,
  type AgentInfo,
  type AsideQuoteSource,
  type Message,
  type Project,
  type Workspace,
} from "../domain/client";
import { AgentsPanel, type AgentsPanelActions } from "../panels/AgentsPanel";
import type { CodeQuote, FilesPanel } from "../panels/FilesPanel";
import * as filesPanelLoader from "../panels/loadFilesPanel";
import * as sessionContextLoader from "../panels/loadSessionContext";
import { Rail, type RailItem } from "../panels/Rail";
import { RawTextPanel } from "../panels/RawTextPanel";
import { workCount } from "../panels/SessionTasks";
import { SidePanel } from "../panels/SidePanel";
import {
  fileRoots,
  scopeSessions,
  scopeSummary,
  sessionState,
  stateSummary,
} from "../panels/scope";
import { useWorkspacePanels } from "../panels/useWorkspacePanels";
import { MobileMenuButton } from "../sidebar/MobileMenuButton";
import { summarizeAttention } from "../sidebar/attention";
import { steerKey } from "../state/serverClient";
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
import { installMacCtrlClipboard } from "../ui/clipboard";
import { FileOpenContext } from "../ui/fileRef";
import { formatRelative } from "../ui/format";
import { recordTelemetry } from "../ui/telemetry";
import { telemetryTarget } from "../ui/telemetryEvents";
import { shouldShowJumpToLatest } from "../viewport/jumpLatest";
import { useTranscriptReading } from "../viewport/useTranscriptReading";
import { GitBar } from "../workspace/GitBar";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { ReportSwitch } from "../workspace/ReportSwitch";
import { agentState, isAgentActive, pillLabel } from "../workspace/agents";
import { AgentAvatar } from "../workspace/avatar";

export type SwitchAction = "workspace.switch" | "workspace.sidebar_switch" | null;

export interface WorkspaceShellActions {
  appendTextForWorkspace: (wsId: string, append: (text: string) => string) => void;
  saveReadingPosition: () => void;
  forgetReadingPosition: (id: string) => void;
  startJump: (wsId: string, msgId: string, fromSearch: boolean) => void;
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
      a.color === b.color &&
      a.avatar === b.avatar &&
      a.model === b.model &&
      a.effort === b.effort &&
      a.effortLevels === b.effortLevels &&
      a.fast === b.fast &&
      a.busy === b.busy &&
      a.state === b.state &&
      a.activity === b.activity &&
      a.canSwitchBackend === b.canSwitchBackend &&
      a.networkWaiting === b.networkWaiting &&
      a.retryPending === b.retryPending &&
      a.context === b.context &&
      a.backgroundTasks === b.backgroundTasks &&
      a.wake === b.wake &&
      a.handoff === b.handoff)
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
          w.awaitsUser === other.awaitsUser &&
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

function RailHost({
  workspaceId,
  project,
  items,
  className,
}: {
  workspaceId: string;
  project: Project | undefined;
  items: RailItem[];
  className: string;
}) {
  const agentsBadge = useServerSelector((s) => {
    const sessions = agentsPanelSessions(workspaceId, s.workspaces, project);
    return sessions.filter((w) => sessionState(w) === "working").length + workCount(sessions);
  });
  return (
    <Rail
      className={className}
      items={items.map((item) => (item.id === "agents" ? { ...item, badge: agentsBadge } : item))}
    />
  );
}

const MobileMenuButtonHost = memo(function MobileMenuButtonHost({
  activeWsId,
  onClick,
}: {
  activeWsId: string | null;
  onClick: () => void;
}) {
  const attention = useServerSelector(
    (s) => summarizeAttention(s.workspaces, activeWsId, s.projects),
    shallowEqual,
  );
  return <MobileMenuButton attention={attention} onClick={onClick} />;
});

function AgentsPanelHost({
  project,
  activeWsId,
  connected,
  onOpenCodexSetup,
  actions,
  overview,
  chrome,
}: {
  project: Project | undefined;
  activeWsId: string;
  connected: boolean;
  onOpenCodexSetup: () => void;
  actions: AgentsPanelActions;
  overview: boolean;
  chrome: ReturnType<typeof useWorkspacePanels>["listChrome"];
}) {
  const sessions = useServerSelector(
    (s) => agentsPanelSessions(activeWsId, s.workspaces, project),
    sameAgentsPanelSessions,
  );
  const { models, codexAuth } = useServerSelector(
    (s) => ({ models: s.models, codexAuth: s.codexAuth }),
    shallowEqual,
  );
  return (
    <SidePanel
      title="Agents"
      subtitle={scopeSummary(sessions, overview ? project : undefined)}
      {...chrome}
    >
      <AgentsPanel
        sessions={sessions}
        project={project}
        activeWsId={activeWsId}
        connected={connected}
        models={models}
        codexAuth={codexAuth}
        onOpenCodexSetup={onOpenCodexSetup}
        actions={actions}
        overview={overview}
      />
    </SidePanel>
  );
}

export function FilesPanelFallback({
  changesOnly = false,
  failed = false,
  retry,
}: {
  changesOnly?: boolean;
  failed?: boolean;
  retry?: () => void;
}) {
  if (!failed) {
    return (
      <div className="file-note" role="status">
        {changesOnly ? "Loading changes…" : "Loading files…"}
      </div>
    );
  }
  return (
    <div className="file-note fp-load-error">
      <p className="file-error" role="alert">
        {changesOnly
          ? "Could not load changes. Check your connection and try again."
          : "Could not load files. Check your connection and try again."}
      </p>
      <button
        type="button"
        className="panel-btn"
        onClick={(event) => {
          event.currentTarget.closest<HTMLElement>(".side-panel")?.focus({ preventScroll: true });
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
  return (
    <LazyOverlay
      loader={filesPanelLoader.loadFilesPanel}
      contentKey={contentKey}
      properties={{ ...props, roots }}
      loading={<FilesPanelFallback changesOnly={props.changesOnly} />}
      error={(retry) => <FilesPanelFallback changesOnly={props.changesOnly} failed retry={retry} />}
    />
  );
}

export interface WorkspaceViewProps {
  appRef: RefObject<HTMLDivElement | null>;
  activeWsId: string | null;
  selectedWsId: RefObject<string | null>;
  sidebarWidth: number;
  boardProjectId: string | null;
  openBoard: (id: string) => void;
  openWorkspaceMenu: () => void;
  openWorkspace: (id: string, action?: SwitchAction) => boolean;
  selectWorkspace: (id: string, action?: SwitchAction) => boolean;
  openAddAgent: (workspaceId: string) => void;
  openCodexSetup: () => void;
  onCreateWorkspace?: () => void;
  setNotice: (notice: string | null) => void;
  toasts: ReactNode;
  shellActionsRef: RefObject<WorkspaceShellActions>;
}

export const WorkspaceView = memo(function WorkspaceView({
  appRef,
  activeWsId,
  selectedWsId,
  sidebarWidth,
  boardProjectId,
  openBoard,
  openWorkspaceMenu,
  openWorkspace,
  selectWorkspace,
  openAddAgent,
  openCodexSetup,
  onCreateWorkspace,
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
  const archiveAfterDays = useServerSelector((s) => s.archiveAfterDays);
  const hasError = useServerSelector((s) => s.lastError !== null);
  const hasAnyWorkspaces = useServerSelector((s) => s.workspaces.length > 0);
  const pendingSteers = useServerSelector((s) => s.pendingSteers);
  const workerAgents = useWorkerAgents();

  // The side panels' heads are as tall as the chat header (styles.css).
  const headerRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(() =>
        appRef.current?.style.setProperty("--chat-header-height", `${el.offsetHeight}px`),
      );
      observer.observe(el, { box: "border-box" });
      return () => observer.disconnect();
    },
    [appRef],
  );

  const [scheduleDialog, setScheduleDialog] = useState<{
    workspaceId: string;
    agentId: string;
    initialText?: string;
    sourceDraft?: string;
  } | null>(null);
  const [asidePromote, setAsidePromote] = useState<{
    asideId: string;
    advisorId: string;
  } | null>(null);
  useEffect(() => {
    setScheduleDialog(null);
    setAsidePromote(null);
  }, [activeWsId]);

  const projectSealed = activeProject?.status === "sealed";
  const dismissSuggestionsRef = useRef<() => void>(() => {});
  const dismissSuggestions = useCallback(() => dismissSuggestionsRef.current(), []);
  const showNotice = useCallback((text: string) => setNotice(text), [setNotice]);

  const draftStore = useComposerDraftController({
    workspaceId: activeWsId,
    selectedWsId,
    hasComposer: !!activeWs,
    sealed: projectSealed,
    sendMessage: client.sendMessage,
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
    setNotice: showNotice,
    dismissSuggestions,
  });

  useEffect(
    () => installMacCtrlClipboard(() => draftStore.textareaRef.current, draftStore.appendImages),
    [draftStore],
  );

  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;

  // A workspace switch used to remount and reset every fold.
  // oxlint-disable-next-line react/exhaustive-deps
  const transcriptChoices = useMemo((): TranscriptChoices => new Map(), [activeWs?.id]);
  const [asideExpandSignal, setAsideExpandSignal] = useState<{
    asideId: string;
    rev: number;
  } | null>(null);
  // Synchronously force-expand and unfold an aside (local collapse state
  // only): write its choice keys and bump the signal so the memoized card
  // re-renders and adopts the map values. Loading an unloaded aside is owned
  // by the pending jump / the opened card, so this never duplicates it.
  const forceExpandAside = useCallback(
    (asideId: string) => {
      const aside = client.getState().asides.find((a) => a.id === asideId);
      const anchorMessageId = aside?.aside?.anchorMessageId;
      if (!anchorMessageId) return;
      transcriptChoices.set(`${anchorMessageId}/aside:${asideId}/collapsed`, false);
      transcriptChoices.set(`${anchorMessageId}/aside:${asideId}/foldOpen`, true);
      setAsideExpandSignal((prev) => ({ asideId, rev: (prev?.rev ?? 0) + 1 }));
    },
    [client, transcriptChoices],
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
    latestVisible,
    highlightMsgId,
    highlightAsideMsgId,
    onStartingRow,
    onMessagesScrollTrack,
    startJump,
    startAsideJump,
    jumpToMessageInActiveWs,
    jumpToLatest,
    saveReadingPosition,
    forgetReadingPosition,
  } = useTranscriptReading({
    appRef,
    textareaRef: draftStore.textareaRef,
    activeWsId,
    activeWs,
    connected,
    snapshotReady,
    connectionEpoch,
    setActiveTranscript: client.setActiveTranscript,
    hasError,
    loadMessages: client.loadMessages,
    setNotice: showNotice,
    getAside: (asideId: string) => client.getState().asides.find((a) => a.id === asideId),
    expandAside: forceExpandAside,
    asides: workspaceAsides,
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
        if (!existing.aside?.promoted) {
          draftStore.enterAsideScope(ws.id, existing.id, null);
        }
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
        draftStore.textareaRef.current?.focus();
        return;
      }
      draftStore.enterAsideScope(ws.id, asideId, targetAgentId ?? null);
    },
    [draftStore],
  );

  const handleQuoteAsideSingle = useCallback(
    (aside: Workspace, msg: Message) => {
      const ws = activeWsRef.current;
      if (!ws || !aside.aside) return;
      const advisor = msg.agentId ? aside.agents.find((a) => a.id === msg.agentId) : undefined;
      const contextMode = msg.agentId ? aside.aside.advisors[msg.agentId]?.contextMode : undefined;
      draftStore.handleAsideSingleQuote({
        parentWorkspaceId: ws.id,
        asideId: aside.id,
        anchorMessageId: aside.aside.anchorMessageId,
        anchorPreview: aside.aside.anchor.content,
        agentName: advisor?.name ?? "Advisor",
        agentAvatar: advisor?.avatar,
        agentColor: advisor?.color,
        contextMode,
        msg,
      });
    },
    [draftStore],
  );

  const handleQuoteAsideBundle = useCallback(
    (aside: Workspace, sources: AsideQuoteSource[]) => {
      const ws = activeWsRef.current;
      if (!ws || !aside.aside) return;
      draftStore.handleAsideBundleQuote({
        parentWorkspaceId: ws.id,
        asideId: aside.id,
        anchorMessageId: aside.aside.anchorMessageId,
        anchorPreview: aside.aside.anchor.content,
        sources,
      });
    },
    [draftStore],
  );

  const handlePromoteRequest = useCallback((aside: Workspace, advisor: AgentInfo) => {
    setAsidePromote({ asideId: aside.id, advisorId: advisor.id });
  }, []);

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
    ({ asideId, asideMessageId }: AsideJumpTarget) => {
      const aside = asideId ? client.getState().asides.find((a) => a.id === asideId) : undefined;
      const rootWorkspaceId = aside?.aside?.parentWorkspaceId;
      const anchorMessageId = aside?.aside?.anchorMessageId;
      // No active-workspace fallback: a missing aside (or a missing root
      // session) fails visibly instead of landing in the wrong room.
      if (!aside || !rootWorkspaceId || !anchorMessageId || !workspaceIds.has(rootWorkspaceId)) {
        showNotice("That aside is no longer available.");
        return;
      }
      if (rootWorkspaceId !== activeWsRef.current?.id) {
        selectWorkspace(rootWorkspaceId, null);
      }
      startAsideJump({
        rootWorkspaceId,
        messageId: anchorMessageId,
        asideId: aside.id,
        ...(asideMessageId && { asideMessageId }),
      });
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
    activeRawView,
    openRawView,
    closeRawView,
    togglePanel,
    hidePanel,
    hidePanelOnPhone,
    revealComposer,
    railItems,
    fileScope,
    files,
    showFile,
    keepFile,
    fileOpener,
    listChrome,
    filesChrome,
  } = useWorkspacePanels({
    activeWsId,
    activeWs,
    activeProject,
    sidebarWidth,
    boardProjectId,
    openBoard,
  });

  shellActionsRef.current = {
    appendTextForWorkspace: draftStore.appendTextForWorkspace,
    saveReadingPosition,
    forgetReadingPosition,
    startJump,
    hidePanel,
    hidePanelOnPhone,
  };

  const agentActions = useMemo<AgentsPanelActions>(
    () => ({
      onOpen: (id) => {
        // On a phone the panel covers the chat: step aside for the session.
        hidePanelOnPhone();
        openWorkspace(id);
      },
      onStop: client.interrupt,
      onArchive: client.archiveWorkspace,
      onRestore: client.unarchiveWorkspace,
      onSetReporting: client.setReporting,
      onAddAgent: openAddAgent,
      onClearContext: client.clearContext,
      onRemoveAgent: client.removeAgent,
      // Through the chat, so the switch shows where it happened.
      onSetModel: (id, agentId, model) => void client.sendMessage(id, `/model ${model}`, agentId),
      onSetEffort: client.setEffort,
      onStopTask: client.cancelSubagent,
      onCancelWake: client.cancelWakeup,
      onStopAll: client.abort,
    }),
    [openWorkspace, hidePanelOnPhone, openAddAgent, client],
  );

  // Merely having the session open does not read a result below the reader.
  const attended = usePageAttended();
  const activeUnread = activeWs?.unread ?? 0;
  useEffect(() => {
    if (
      activeWsId &&
      activeLoaded &&
      activeUnread > 0 &&
      attended &&
      connected &&
      !boardProjectId &&
      isFollowingTail()
    ) {
      client.markSeen(activeWsId);
    }
  }, [
    activeWsId,
    activeLoaded,
    activeUnread,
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

  // Lines picked in the Files panel, quoted into the composer under their
  // path (relative to the session's folder when inside it; in backticks, so
  // an absolute one does not open the message as a slash command), ready for
  // the question. A panel covering the composer (a phone's, a maximised
  // one) steps aside.
  const askAbout = useCallback(
    (q: CodeQuote) => {
      const cwd = activeWsRef.current?.cwd;
      const path = cwd && q.path.startsWith(`${cwd}/`) ? q.path.slice(cwd.length + 1) : q.path;
      const where = `\`${path}:${q.to > q.from ? `${q.from}-${q.to}` : q.from}\``;
      const longest = Math.max(0, ...(q.text.match(/`{3,}/g) ?? []).map((m) => m.length));
      const fence = "`".repeat(Math.max(3, longest + 1));
      const quote = `${where}\n${fence}${q.lang ?? ""}\n${q.text}\n${fence}\n`;
      const draft = draftStore.textareaRef.current?.value ?? "";
      draftStore.replaceComposerText(draft.trim() ? `${draft.trimEnd()}\n\n${quote}` : quote);
      recordTelemetry("files.ask");
      revealComposer();
    },
    [draftStore, revealComposer],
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

  const isAnyRunning = activeWs?.agents.some(isAgentActive) ?? false;
  const scheduleAvailable =
    !!activeWs && activeWs.archivedAt == null && activeWs.agents.length > 0 && !projectSealed;
  const showJumpToLatest = activeWs
    ? shouldShowJumpToLatest({
        following,
        messagesLoaded: activeWs.messagesLoaded,
        messageCount: activeWs.messages.length,
        latestVisible,
      })
    : false;

  const agentsVisible = !activeRawView && openPanel === "agents";

  return (
    <>
      <div className="main-panel">
        {activeWs ? (
          <>
            <div className="panel-header" ref={headerRef}>
              <div className="panel-header-top">
                <MobileMenuButtonHost activeWsId={activeWsId} onClick={openWorkspaceMenu} />
                {(() => {
                  const isLead = activeWs.projectLink?.role === "lead" && !!activeProject;
                  const titleText = isLead ? activeProject.name : headerTitle(activeWs);
                  return (
                    <span
                      className="panel-title"
                      title={isLead ? `${activeProject.name} (lead)` : titleText}
                    >
                      <span className="clip">{titleText}</span>
                      {isLead && (
                        <>
                          {" "}
                          <span className="task-role-tag">lead</span>
                        </>
                      )}
                    </span>
                  );
                })()}
                <button
                  className="agents-chip"
                  aria-pressed={agentsVisible}
                  title="Agents and sessions"
                  {...telemetryTarget(agentsVisible ? "panel.close" : "panel.agents")}
                  onClick={() => togglePanel("agents")}
                >
                  <span className="agents-chip-avatars">
                    {activeWs.agents.slice(0, 3).map((a) => (
                      <AgentAvatar key={a.id} agent={a} size={20} />
                    ))}
                  </span>
                  <span
                    className={`agent-status-dot agent-status-${chipDot(activeWs, connected)}`}
                  />
                  <span className="agents-chip-label">
                    {activeWs.agents.length > 1 ? (
                      <>
                        <span className="clip agents-chip-count">
                          {activeWs.agents.length} agents
                        </span>{" "}
                        <span className="agents-chip-status">
                          {chipStatus(activeWs, connected)}
                        </span>
                      </>
                    ) : (
                      chipLabel(activeWs, connected)
                    )}
                  </span>
                </button>
              </div>
              <div className="workspace-info-bar">
                <span className="ws-info-item ws-info-cwd" title={activeWs.cwd}>
                  <Icon name="folder" />
                  <span className="ws-info-path">
                    <bdi>{activeWs.cwd}</bdi>
                  </span>
                </span>
                <GitBar git={activeWs.git ?? null} pr={activeWs.pr ?? null} />
                {projectSealed && (
                  <span className="sealed-badge" title={activeProject?.sealedReason ?? undefined}>
                    Sealed (read-only)
                  </span>
                )}
                <span className="ws-info-spacer" />
                {/* Phones: the panels' rail shares the branch's line. */}
                <RailHost
                  className="header-rail"
                  workspaceId={activeWs.id}
                  project={activeProject}
                  items={railItems}
                />
                {!projectSealed && (
                  <ReportSwitch
                    link={activeWs.projectLink}
                    onSet={(reports) => client.setReporting(activeWs.id, reports)}
                  />
                )}
                {/* A lead goes with its project. */}
                {!projectSealed &&
                activeWs.archivedAt == null &&
                activeWs.projectLink?.role !== "lead" ? (
                  <button
                    className="btn-ghost ws-archive-btn"
                    title="Archive: unload history from memory and stop idle sessions"
                    disabled={isAnyRunning}
                    onClick={() => client.archiveWorkspace(activeWs.id)}
                  >
                    Archive
                  </button>
                ) : null}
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
                    Archived {formatRelative(activeWs.archivedAt)}
                    {archiveAfterDays > 0 ? `, idle for over ${archiveAfterDays} days` : ""}.
                    Sending a message restores it.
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
              className="messages"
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
                  <FileOpenContext.Provider value={fileOpener(activeWs.id)}>
                    <LocalDayProvider>
                      {(() => {
                        const msgs = activeWs.messages;
                        const total = msgs.length;
                        if (!activeWs.messagesLoaded) {
                          if (total === 0 && connected && snapshotReady && !hasError) {
                            // Do not mount an eager hint before the request's layout effect.
                            if (coldPage?.id !== activeWs.id || coldPage.epoch !== connectionEpoch)
                              return null;
                            if (coldPage.pending)
                              return <ColdHistoryHint key={`${activeWs.id}:${connectionEpoch}`} />;
                          }
                          return (
                            <HistoryHint hasMore={false} loading={false} loaded={false} count={0} />
                          );
                        }
                        if (total === 0) {
                          return (
                            <div className="empty-state">
                              {activeWs.agents.length === 0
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
                                    user={user}
                                    msg={msg}
                                    agents={
                                      msg.status === "streaming" ||
                                      msg.pendingDelivery === "starting" ||
                                      (msg.status === "queued" && msg.canPromote === true)
                                        ? activeWs.agents
                                        : settledAgents
                                    }
                                    workerAgent={
                                      msg.kind === "user" &&
                                      msg.from?.role === "worker" &&
                                      workerReportPrefix(msg.content)
                                        ? workerAgents.get(msg.from.workspaceId)
                                        : undefined
                                    }
                                    compact={compact}
                                    highlight={msg.id === highlightMsgId}
                                    asideAnchored={draftAnchorMessageId === msg.id}
                                    hasReply={repliedInputIds.has(msg.id)}
                                    onStartingRow={onStartingRow}
                                    onQuote={draftStore.handleQuote}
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
                                    onCancelQueued={draftStore.onCancelQueued}
                                    onSteerQueued={
                                      msg.status === "queued" && connected && snapshotReady
                                        ? client.steerQueued
                                        : undefined
                                    }
                                    steerPending={
                                      msg.status === "queued" &&
                                      pendingSteers.has(steerKey(activeWs.id, msg.id))
                                    }
                                    composerHasDraft={draftStore.composerHasDraft}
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
                                    data-window-first={i === transcript.range.start || undefined}
                                    data-window-last={i === transcript.range.end - 1 || undefined}
                                    style={{ display: "flow-root" }}
                                  >
                                    <TranscriptChoiceScope id={msg.id} choices={transcriptChoices}>
                                      <MessageBoundary messageId={msg.id}>
                                        {from && from !== activeWs.id && workspaceIds.has(from) ? (
                                          <FileOpenContext.Provider value={fileOpener(from)}>
                                            {item}
                                          </FileOpenContext.Provider>
                                        ) : (
                                          item
                                        )}
                                      </MessageBoundary>
                                      {anchoredAside && (
                                        <AsideCard
                                          aside={anchoredAside}
                                          isScoped={scopedAsideId === anchoredAside.id}
                                          projectSealed={projectSealed}
                                          highlightAsideMessageId={highlightAsideMsgId}
                                          expandSignalRev={
                                            asideExpandSignal?.asideId === anchoredAside.id
                                              ? asideExpandSignal.rev
                                              : 0
                                          }
                                          onEnterScope={handleEnterAsideScope}
                                          onExitScope={draftStore.exitAsideScope}
                                          onQuoteSingle={handleQuoteAsideSingle}
                                          onQuoteBundle={handleQuoteAsideBundle}
                                          onPromoteRequest={handlePromoteRequest}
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
                          </>
                        );
                      })()}
                    </LocalDayProvider>
                  </FileOpenContext.Provider>
                </SubagentTraceContext.Provider>
                <div aria-hidden="true" style={{ overflowAnchor: "none" }} />
              </div>
            </div>

            <ChatComposer
              workspace={activeWs}
              draftStore={draftStore}
              projectSealed={projectSealed}
              showJumpToLatest={showJumpToLatest}
              onJumpToLatest={jumpToLatest}
              onJumpToMessage={jumpToMessageInActiveWs}
              onJumpToAside={jumpToAside}
              onCreateWorkspace={onCreateWorkspace}
              onOpenSchedule={openScheduleDialog}
              dismissSuggestionsRef={dismissSuggestionsRef}
              toasts={toasts}
            />
          </>
        ) : (
          <>
            <div className="empty-header">
              <MobileMenuButtonHost activeWsId={activeWsId} onClick={openWorkspaceMenu} />
              <span>Agent Team</span>
            </div>
            <div className="empty-state">
              {!hasAnyWorkspaces
                ? "No workspaces yet. Click + to create one."
                : "Select a workspace."}
            </div>
          </>
        )}
      </div>

      {activeWs && openPanel === "agents" && (
        <AgentsPanelHost
          project={activeProject}
          activeWsId={activeWs.id}
          connected={connected}
          onOpenCodexSetup={openCodexSetup}
          actions={agentActions}
          overview={activeWs.projectLink?.role === "lead"}
          chrome={listChrome}
        />
      )}
      {files && openPanel === "files" && (
        <SidePanel title="Files" subtitle={activeProject?.name ?? activeWs?.name} {...filesChrome}>
          <FilesPanelHost
            activeWsId={activeWsId}
            project={activeProject}
            contentKey={`${files.wsId}:${files.seq}`}
            wsId={files.wsId}
            target={files.ref}
            onAsk={askAbout}
            onOpen={keepFile}
          />
        </SidePanel>
      )}
      {activeWs && openPanel === "changes" && (
        <SidePanel title="Changes" subtitle={activeWs.name} {...filesChrome}>
          <FilesPanelHost
            activeWsId={activeWsId}
            project={activeProject}
            contentKey={activeWs.id}
            wsId={activeWs.id}
            target={{ path: activeWs.cwd }}
            onAsk={askAbout}
            changesOnly
            openFile={(path) => {
              recordTelemetry("panel.files");
              showFile(activeWs.id, { path }, fileScope);
            }}
          />
        </SidePanel>
      )}
      {activeWs && openPanel === "stats" && (
        <SidePanel
          key={activeWs.id}
          title="Session context"
          subtitle={activeWs.name}
          {...filesChrome}
        >
          <LazyOverlay
            loader={sessionContextLoader.loadSessionContext}
            contentKey={activeWs.id}
            properties={{
              workspaceId: activeWs.id,
              connected,
              agents: activeWs.agents,
              maximized: filesChrome.maximized,
            }}
            loading={
              <div className="bp-empty">
                <p role="status">Loading session context…</p>
              </div>
            }
            error={(retry) => (
              <div className="bp-empty">
                <p role="alert">Could not load session context.</p>
                <button type="button" className="panel-btn" onClick={retry}>
                  Retry
                </button>
              </div>
            )}
          />
        </SidePanel>
      )}
      {activeRawView && (
        <RawTextPanel
          view={activeRawView}
          inset={sidebarWidth}
          initialWidth={filesChrome.width}
          onClose={closeRawView}
        />
      )}
      {activeWs && (
        <RailHost
          className="side-rail"
          workspaceId={activeWs.id}
          project={activeProject}
          items={railItems}
        />
      )}

      {asidePromote &&
        activeWs &&
        (() => {
          const targetAside = workspaceAsides.find((a) => a.id === asidePromote.asideId);
          const targetAdvisor = targetAside?.agents.find((a) => a.id === asidePromote.advisorId);
          if (!targetAside || !targetAdvisor) return null;
          return (
            <AsidePromoteDialog
              aside={targetAside}
              advisor={targetAdvisor}
              parentWorkspace={activeWs}
              onClose={() => setAsidePromote(null)}
              onPromoted={() => draftStore.exitAsideScope()}
            />
          );
        })()}

      {scheduleDialog && activeWs?.id === scheduleDialog.workspaceId && scheduleAvailable && (
        <ScheduleDialog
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
              setNotice(`Message scheduled for ${formatScheduleTime(result.runAt)}.`);
            }
            return result;
          }}
        />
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
  return stateSummary(
    ws.agents.map((a) => {
      const s = agentState(a);
      return s === "working" || s === "waiting" || s === "sleeping" ? s : "idle";
    }),
  );
}

function chipDot(ws: Workspace, connected: boolean): string {
  const s = sessionState(ws);
  if (s === "working") return "busy";
  if (s === "waiting" || s === "sleeping") return s;
  return connected ? "online" : "offline";
}
