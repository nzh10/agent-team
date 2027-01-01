import { archiveBlocker } from "../../shared/workspace-types";
import type { SearchScope } from "./domain/client";
import { uiUrl } from "./ui/builds";
import { copyText } from "./ui/copyText";
import { Toast, type Notice } from "./ui/Toast";
import { suppressMotionUntilPointerEnd } from "./ui/useExitMotion";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { SessionLinkContext } from "./chat/sessionLinks";
import { preloadTranscriptMessages } from "./shell/transcriptLoader";
import { preloadSessionPeekRows, SessionPeek, type Peek } from "./sidebar/AgentStack";
import { useAttention } from "./workspace/attention";
import { MobileMenuButton } from "./sidebar/MobileMenuButton";
import { SidebarPane, UsageOverlayHost } from "./shell/SidebarPane";
import type { BoardTarget } from "./project/board";

import { PaletteHost } from "./palette/PaletteHost";
import { useProjectFocus } from "./shell/useProjectFocus";
import { readSetting, rememberSwitch, writeSetting } from "./workspace/viewSettings";
import { WorkspaceDialogAlertHost, WorkspaceModalsHost } from "./shell/WorkspaceModalsHost";
import {
  WorkspaceView,
  type SwitchAction,
  type WorkspaceShellActions,
} from "./shell/WorkspaceView";
import type { ServerClient } from "./state/serverClient";
import {
  ServerProvider,
  useLastError,
  useProject,
  useServerClient,
  useServerSelector,
} from "./state/serverContext";
import { UiBuildProvider } from "./state/uiBuilds";
import { selectUiDialogs } from "./state/uiDialogs";
import { dismissManagedPopovers, useOnSelectionTyping } from "./ui/selectionOverlay";
import { recordTelemetry } from "./ui/telemetry";
import { recordTelemetryEvent } from "./ui/telemetryEvents";
import { useMedia } from "./ui/useMedia";
import { PHONE } from "./ui/viewportFacts";
import type { ArchiveDeletion, BaseModal } from "./workspace/WorkspaceModals";

const SIDEBAR_DEFAULT = 256;
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 500;
const SIDEBAR_SNAP = 132;

function SessionLinksProvider({ children }: { children: ReactNode }) {
  // Sessions and projects named in the chat, by their names as they are now;
  // recomputed only when one of those names changes.
  const namesKey = useServerSelector((s) =>
    [...s.workspaces, ...s.projects].map((x) => `${x.id}\t${x.name}`).join("\n"),
  );
  const sessionLinks = useMemo(() => {
    const names = new Map(namesKey.split("\n").map((l) => l.split("\t") as [string, string]));
    return { nameOf: (id: string) => names.get(id) };
  }, [namesKey]);
  return <SessionLinkContext.Provider value={sessionLinks}>{children}</SessionLinkContext.Provider>;
}

// Server errors (busy agent, cancel failures...) were previously only
// logged to the console; surface them as a dismissible toast.
function ErrorAutoClear({ activeWsId }: { activeWsId: string | null }) {
  const client = useServerClient();
  const lastError = useLastError();
  const shownInDialog = useServerSelector(
    (s) =>
      !!s.lastError &&
      selectUiDialogs(s.pendingDialogs, activeWsId, s.asides).currentDialog?.rejection ===
        s.lastError,
  );
  useEffect(() => {
    if (!lastError) return;
    if (shownInDialog) return client.clearError();
    const t = setTimeout(client.clearError, 6000);
    return () => clearTimeout(t);
  }, [lastError, shownInDialog, client]);
  return null;
}

function errorNotice(message: string): Notice {
  const busy = archiveBlocker(message);
  if (busy?.kind === "project")
    return {
      tone: "warning",
      title: "Project still active",
      detail: `Stop ${busy.names} before archiving.`,
    };
  if (busy?.kind === "session")
    return {
      tone: "warning",
      title: "Session still active",
      detail: "Stop work and clear queued messages before archiving.",
    };
  const split = message.indexOf("\n");
  if (split > 0 && split <= 72)
    return { tone: "warning", title: message.slice(0, split), detail: message.slice(split + 1) };
  return { tone: "warning", title: message };
}

const ToastHost = memo(function ToastHost({
  notice,
  onClearNotice,
}: {
  notice: Notice | null;
  onClearNotice: () => void;
}) {
  const client = useServerClient();
  const lastError = useLastError();
  if (!notice && !lastError) return null;
  return (
    <>
      {notice && <Toast {...notice} onDismiss={onClearNotice} />}
      {lastError && <Toast {...errorNotice(lastError)} onDismiss={client.clearError} />}
    </>
  );
});

const NOOP_SHELL_ACTIONS: WorkspaceShellActions = {
  quote: () => false,
  pendingWork: () => null,
  reading: () => false,
  saveReadingPosition: () => {},
  forgetReadingPosition: () => {},
  revealAside: () => {},
  searchJump: () => {},
  openFile: () => {},
  showPanel: () => {},
  hidePanel: () => {},
  hidePanelOnPhone: () => {},
};

function AppShell() {
  const client = useServerClient();
  useEffect(() => {
    void preloadTranscriptMessages().catch(() => {});
  }, []);
  const [notice, setNotice] = useState<Notice | null>(null);
  const clearNotice = useCallback(() => setNotice(null), []);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  const snapshotInflight = useRef<Promise<string> | null>(null);
  const takeSnapshot = useCallback((localFeedback?: () => boolean) => {
    if (snapshotInflight.current) return snapshotInflight.current;
    // Load the dev snapshot/audit bundle on demand so it stays out of the initial entry chunk.
    const pending = import("./dev/debugSnapshot")
      .then(({ collectSnapshot, uploadSnapshot }) => {
        const snapshot = collectSnapshot();
        if (!localFeedback?.()) setNotice({ title: "Saving debug snapshot…" });
        return uploadSnapshot(snapshot);
      })
      .then(
        (p) => {
          if (!localFeedback?.())
            setNotice({ tone: "success", title: "Snapshot saved", detail: p });
          return p;
        },
        (e) => {
          if (!localFeedback?.())
            setNotice({
              tone: "error",
              title: "Snapshot failed",
              detail: String(e instanceof Error ? e.message : e),
            });
          throw e;
        },
      )
      .finally(() => {
        if (snapshotInflight.current === pending) snapshotInflight.current = null;
      });
    snapshotInflight.current = pending;
    return pending;
  }, []);

  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.repeat ||
        !e.altKey ||
        !e.shiftKey ||
        e.ctrlKey ||
        e.metaKey ||
        (e.code !== "KeyS" && e.key.toLowerCase() !== "s")
      ) {
        return;
      }
      e.preventDefault();
      // takeSnapshot already reports upload failure in the App toast.
      void takeSnapshot().catch(() => {});
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [takeSnapshot]);

  const appRef = useRef<HTMLDivElement>(null);
  const dragOrigin = useRef(0);
  const sidebarResize = useRef<{ pointerId: number; release: () => void } | null>(null);
  const endSidebarResize = useCallback((pointerId?: number) => {
    const active = sidebarResize.current;
    if (!active) return;
    if (pointerId !== undefined && active.pointerId !== pointerId) return;
    sidebarResize.current = null;
    active.release();
  }, []);
  useEffect(() => () => endSidebarResize(), [endSidebarResize]);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const shellActionsRef = useRef<WorkspaceShellActions>(NOOP_SHELL_ACTIONS);

  const [activeWsId, setRenderedWsId] = useState<string | null>(() => {
    try {
      return new URL(location.href).searchParams.get("ws") || localStorage.getItem("activeWsId");
    } catch {
      return null;
    }
  });
  // A receipt can settle after a switch is requested but before React shows it.
  const selectedWsId = useRef(activeWsId);
  const setActiveWsId = useCallback((id: string | null) => {
    selectedWsId.current = id;
    setRenderedWsId(id);
  }, []);

  const attention = useAttention(activeWsId);
  const { current, peekWsId, navigate, onSubmit, back } = useProjectFocus(activeWsId);
  const [palette, setPalette] = useState<{ scope?: SearchScope } | null>(null);
  const openPalette = useCallback(() => setPalette({}), []);
  const [desktopSidebar, setDesktopSidebar] = useState(() => ({
    width: Math.min(
      SIDEBAR_MAX,
      Math.max(SIDEBAR_MIN, Number(readSetting("sidebarWidth")) || SIDEBAR_DEFAULT),
    ),
    collapsed: false,
  }));
  useEffect(
    () => writeSetting("sidebarWidth", String(desktopSidebar.width)),
    [desktopSidebar.width],
  );
  const sidebarWidth = desktopSidebar.collapsed ? 0 : desktopSidebar.width;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // The drawer's overlay outlives it a moment: the second tap of a double
  // tap on a session lands on it, not on whatever the drawer just uncovered.
  const [sidebarShield, setSidebarShield] = useState(false);
  useEffect(() => {
    if (sidebarOpen) {
      setSidebarShield(true);
      return;
    }
    const t = setTimeout(() => setSidebarShield(false), 400);
    return () => clearTimeout(t);
  }, [sidebarOpen]);

  const [showUsage, setShowUsage] = useState(false);
  const onOpenUsage = useCallback(() => {
    setShowUsage((open) => {
      if (open) return true;
      recordTelemetry("usage.open", "open");
      return true;
    });
  }, []);
  const onCloseUsage = useCallback(() => setShowUsage(false), []);

  const [baseModal, setBaseModal] = useState<BaseModal | null>(null);
  const closeBaseModal = useCallback(() => setBaseModal(null), []);
  // Setup can sit above Add Agent; keep its draft mounted while sign-in runs.
  const [codexSetupOpen, setCodexSetupOpen] = useState(false);
  const openCodexSetup = useCallback(() => setCodexSetupOpen(true), []);
  const closeCodexSetup = useCallback(() => setCodexSetupOpen(false), []);
  const askDeleteProject = useCallback(
    (projectId: string) => {
      // A lead whose project has not arrived yet has nothing to delete.
      if (client.getState().projects.some((p) => p.id === projectId)) {
        setSidebarOpen(false);
        setBaseModal({ kind: "deleteProject", projectId });
      }
    },
    [client],
  );
  const askSealProject = useCallback(
    (projectId: string) => setBaseModal({ kind: "sealProject", projectId }),
    [],
  );
  const onCreateIn = useCallback((path: string) => {
    recordTelemetry("dialog.add_session", "open");
    setSidebarOpen(false);
    setBaseModal({ kind: "createSession", path });
  }, []);
  const onCreateProject = useCallback(() => {
    recordTelemetry("dialog.add_project", "open");
    setSidebarOpen(false);
    setBaseModal({ kind: "createProject" });
  }, []);
  const onPurgeArchived = useCallback((request: ArchiveDeletion) => {
    setSidebarOpen(false);
    setBaseModal(request);
  }, []);
  const openAddAgent = useCallback((workspaceId: string) => {
    recordTelemetry("dialog.add_agent", "open");
    setBaseModal({ kind: "addAgent", workspaceId });
  }, []);

  const [requestedBoardId, setBoardProjectId] = useState<string | null>(null);
  const [boardTarget, setBoardTarget] = useState<BoardTarget>();
  const boardProjectId = useProject(requestedBoardId ?? undefined)?.id ?? null;
  useEffect(() => {
    if (requestedBoardId && !boardProjectId) {
      setBoardProjectId((current) => (current === requestedBoardId ? null : current));
    }
  }, [requestedBoardId, boardProjectId]);
  const openBoard = useCallback((id: string, target?: BoardTarget) => {
    setBoardTarget(target);
    setSidebarOpen(false);
    shellActionsRef.current.hidePanelOnPhone?.();
    setBoardProjectId((current) => {
      if (current === id) return current;
      recordTelemetry("panel.board", "open");
      return id;
    });
  }, []);
  const leaveBoard = useCallback(() => setBoardProjectId(null), []);
  useOnSelectionTyping(
    useCallback(() => {
      setSidebarOpen(false);
      setShowUsage(false);
      setBoardProjectId(null);
    }, []),
  );

  // A replay can remove the selected workspace before recreating it. Only a
  // deliberate selection (even of the fallback itself) supersedes that request.
  const navigationGeneration = useRef(0);
  const selectWorkspace = useCallback(
    (id: string, action: SwitchAction = "workspace.switch") => {
      navigationGeneration.current++;
      navigate(null);
      if (id === selectedWsId.current) return false;
      if (action) {
        rememberSwitch(id);
        recordTelemetry(action);
      }
      shellActionsRef.current.saveReadingPosition();
      setActiveWsId(id);
      return true;
    },
    [setActiveWsId, navigate],
  );
  const onSelectWorkspace = useCallback(
    (id: string, action?: SwitchAction) => {
      const changed = selectWorkspace(id, action);
      if (changed || action !== null) setSidebarOpen(false);
      return changed;
    },
    [selectWorkspace],
  );
  const onSelectSidebar = useCallback(
    (id: string, source: "project" | "session" = "session") => {
      // Opening a project also reveals the workers the user can choose next.
      selectWorkspace(id, "workspace.sidebar_switch");
      if (source === "session") setSidebarOpen(false);
    },
    [selectWorkspace],
  );
  // Links to other sessions (message senders, the board, the lead) can
  // outlive the session they point at.
  const hasWorkspace = useCallback(
    (id: string) => {
      if (client.getState().workspaceIds.has(id)) return true;
      setNotice({ tone: "warning", title: "That session no longer exists." });
      return false;
    },
    [client],
  );
  const openWorkspace = useCallback(
    (id: string, action?: SwitchAction) => hasWorkspace(id) && onSelectWorkspace(id, action),
    [hasWorkspace, onSelectWorkspace],
  );
  const onViewChanges = useCallback(
    (id: string) => {
      if (!hasWorkspace(id)) return;
      leaveBoard();
      onSelectSidebar(id);
      shellActionsRef.current.showPanel("changes");
    },
    [hasWorkspace, leaveBoard, onSelectSidebar],
  );
  const onSearchSession = useCallback(
    (id: string) => {
      setSidebarOpen(false);
      if (hasWorkspace(id)) setPalette({ scope: { workspaceId: id } });
    },
    [hasWorkspace],
  );
  const onCopySessionLink = useCallback(
    async (id: string, signal: AbortSignal) => {
      if (!hasWorkspace(id)) throw new Error("Session unavailable");
      if (!(await copyText(uiUrl(location.href, "production", id)))) {
        if (signal.aborted)
          setNotice({ tone: "warning", title: "Could not copy the session link." });
        throw new Error("Could not copy the session link.");
      }
    },
    [hasWorkspace],
  );

  const onDeleteWorkspace = useCallback(
    (id: string) => {
      shellActionsRef.current.forgetReadingPosition(id);
      client.deleteWorkspace(id);
      if (selectedWsId.current === id) setActiveWsId(null);
    },
    [client, setActiveWsId],
  );
  const onReplayDemo = useCallback(() => {
    const generation = navigationGeneration.current;
    setSidebarOpen(false);
    client.startReplayDemo((id) => {
      if (navigationGeneration.current === generation) selectWorkspace(id);
    });
  }, [client, selectWorkspace]);

  const onPeek = useCallback(
    (id: string, action?: SwitchAction) => {
      if (!client.getState().workspaceIds.has(id)) return false;
      leaveBoard();
      shellActionsRef.current.hidePanelOnPhone?.();
      onSelectWorkspace(id, action);
      navigate(id);
      return true;
    },
    [client, leaveBoard, navigate, onSelectWorkspace],
  );
  const peekFromSidebar = useCallback<Peek>(
    (id, aside) => {
      if (!aside) return onPeek(id, "workspace.sidebar_switch");
      const info = client.getState().asides.find((a) => a.id === aside.id)?.aside;
      if (info?.parentWorkspaceId !== id || !onPeek(id, "workspace.sidebar_switch")) {
        setNotice({ tone: "warning", title: "That aside is no longer available." });
        return;
      }
      shellActionsRef.current.revealAside(id, info.anchorMessageId, aside.id, aside.agentId);
    },
    [client, onPeek],
  );
  const onBack = useCallback(() => {
    const id = back();
    if (id) onSelectWorkspace(id);
  }, [back, onSelectWorkspace]);
  const createChat = useCallback(() => {
    setSidebarOpen(false);
    setBaseModal({ kind: "createChat" });
  }, []);
  useEffect(() => {
    client.onChatCreated = (id) => {
      leaveBoard();
      shellActionsRef.current.hidePanel();
      onSelectWorkspace(id);
    };
    return () => {
      client.onChatCreated = undefined;
    };
  }, [client, leaveBoard, onSelectWorkspace]);
  const jumpFromSearch = useCallback(
    (wsId: string, msgId: string, query: string) => {
      setSidebarOpen(false);
      shellActionsRef.current.hidePanelOnPhone?.();
      const changed = shellActionsRef.current.searchJump(wsId, msgId, query);
      if (changed !== undefined) navigate(selectedWsId.current);
      recordTelemetry("search.jump", changed ? "switched" : "stayed");
    },
    [navigate],
  );

  const phone = useMedia(PHONE);
  const toggleWorkspaceMenu = useCallback(() => {
    if (phone) setSidebarOpen((open) => !open);
    else {
      flushSync(() =>
        setDesktopSidebar((sidebar) => ({ ...sidebar, collapsed: !sidebar.collapsed })),
      );
      if (!desktopSidebar.collapsed) return;
      sidebarRef.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    }
  }, [phone, desktopSidebar.collapsed]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        !["b", "k", "n"].includes(event.key.toLowerCase()) ||
        document.querySelector('[aria-modal="true"], dialog[open]')
      )
        return;
      event.preventDefault();
      if (event.repeat) return;
      dismissManagedPopovers();
      if (event.key.toLowerCase() === "k") openPalette();
      else if (event.key.toLowerCase() === "n") createChat();
      else toggleWorkspaceMenu();
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [toggleWorkspaceMenu, createChat, openPalette]);

  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const open = (event: MessageEvent) => {
      const { type, wsId } = (event.data ?? {}) as { type?: unknown; wsId?: unknown };
      if (type !== "yaat.open-workspace" || typeof wsId !== "string" || !wsId) return;
      const url = new URL(location.href);
      url.searchParams.set("ws", wsId);
      history.replaceState(history.state, "", url);
      leaveBoard();
      shellActionsRef.current.hidePanel();
      onSelectWorkspace(wsId);
      // Keep an existing draft on a network outage; only login requires a navigation.
      if (!client.getState().connected) {
        void fetch("api/push/public-key")
          .then((r) => {
            if (r.status === 401) {
              client.clearProvisionalSnapshot();
              location.assign(url);
            }
          })
          .catch(() => {});
      }
    };
    sw.addEventListener("message", open);
    return () => sw.removeEventListener("message", open);
  }, [client, onSelectWorkspace, leaveBoard]);

  useEffect(() => {
    if (activeWsId) {
      try {
        const url = new URL(location.href);
        if (url.searchParams.get("ws") !== activeWsId) {
          url.searchParams.set("ws", activeWsId);
          history.replaceState(history.state, "", url);
        }
        localStorage.setItem("activeWsId", activeWsId);
      } catch {}
    }
  }, [activeWsId]);

  const hasActiveWs = useServerSelector((s) => !!activeWsId && s.workspaceIds.has(activeWsId));
  const prefsAvailable = useServerSelector((s) => !!s.uiPrefs && s.snapshotReady);
  const lastVisit = useRef<string | null>(null);
  useEffect(() => {
    if (
      prefsAvailable &&
      hasActiveWs &&
      activeWsId &&
      lastVisit.current !== activeWsId &&
      client.visitWorkspace(activeWsId)
    )
      lastVisit.current = activeWsId;
  }, [activeWsId, hasActiveWs, client, prefsAvailable]);
  const fallbackWsId = useServerSelector((s) => {
    if (s.workspaces.length === 0) return activeWsId;
    if (activeWsId && (s.archiveDeferred || s.workspaceIds.has(activeWsId))) return activeWsId;
    let best = s.workspaces[0];
    let bestTime = best.lastMessageAt ?? best.createdAt;
    for (let i = 1; i < s.workspaces.length; i++) {
      const w = s.workspaces[i];
      const t = w.lastMessageAt ?? w.createdAt;
      if (t > bestTime) {
        best = w;
        bestTime = t;
      }
    }
    return best.id;
  });
  useEffect(() => {
    if (selectedWsId.current !== activeWsId) return;
    if (fallbackWsId !== activeWsId) {
      navigate(null);
      setActiveWsId(fallbackWsId);
    }
  }, [fallbackWsId, activeWsId, setActiveWsId, navigate]);

  const paletteHandlers = useMemo(() => {
    const show: WorkspaceShellActions["showPanel"] = (panel) => {
      setSidebarOpen(false);
      shellActionsRef.current.showPanel(panel);
    };
    return {
      chat: createChat,
      session: onCreateIn,
      project: onCreateProject,
      board: openBoard,
      usage: onOpenUsage,
      sidebar: toggleWorkspaceMenu,
      files: () => show("files"),
      terminal: () => show("terminal"),
      context: () => show("stats"),
      agents: () => show("agents"),
      archive: client.archiveWorkspace,
      snapshot: () => void takeSnapshot().catch(() => {}),
      replay: onReplayDemo,
    };
  }, [
    client,
    createChat,
    onCreateIn,
    onCreateProject,
    openBoard,
    onOpenUsage,
    toggleWorkspaceMenu,
    takeSnapshot,
    onReplayDemo,
  ]);

  const toasts = (
    <>
      <WorkspaceDialogAlertHost activeWsId={activeWsId} onSelectWorkspace={onPeek} />
      <ToastHost notice={notice} onClearNotice={clearNotice} />
    </>
  );

  const shell = (
    <SessionLinksProvider>
      <ErrorAutoClear activeWsId={activeWsId} />
      <div
        className={desktopSidebar.collapsed ? "app sidebar-collapsed" : "app"}
        ref={appRef}
        style={{ "--sidebar-preferred": desktopSidebar.width + "px" } as CSSProperties}
        onClickCapture={recordTelemetryEvent}
      >
        {!hasActiveWs && <div className="toasts">{toasts}</div>}
        {palette && (
          <PaletteHost
            preloadPreview={preloadSessionPeekRows}
            initialScope={palette.scope}
            onQuote={(value) => shellActionsRef.current.quote(value)}
            renderPreview={(ws, choose, hitIds) => (
              <SessionPeek hitIds={hitIds} session={ws} activeWsId={activeWsId} onPeek={choose} />
            )}
            handlers={paletteHandlers}
            selectedWsId={selectedWsId}
            focusSearch={!phone}
            needs={attention.items}
            onOpenNeed={attention.openNeed}
            onWorkspaces={
              phone
                ? () => {
                    setPalette(null);
                    setSidebarOpen(true);
                  }
                : undefined
            }
            activeWsId={activeWsId}
            onClose={() => setPalette(null)}
            onPeek={onPeek}
            onJump={jumpFromSearch}
            onFile={(id, path, line) => {
              if (onPeek(id)) shellActionsRef.current.openFile(id, path, line);
            }}
            onBoard={openBoard}
          />
        )}
        <MobileMenuButton
          attention={attention}
          expanded={phone ? sidebarOpen : !desktopSidebar.collapsed}
          compact={!phone && desktopSidebar.width < 252}
          search={phone && !sidebarOpen}
          onClick={phone && !sidebarOpen ? openPalette : toggleWorkspaceMenu}
        />
        {(sidebarOpen || sidebarShield) && (
          <div
            data-ui-busy="overlay"
            className={`sidebar-overlay${sidebarOpen ? "" : " closing"}`}
            onClick={() => setSidebarOpen(false)}
          />
        )}
        <div
          className={`sidebar${sidebarOpen ? " sidebar-open" : ""}`}
          ref={sidebarRef}
          id="workspace-sidebar"
        >
          <SidebarPane
            attention={attention}
            activeWsId={activeWsId}
            sidebarOpen={phone ? sidebarOpen : !desktopSidebar.collapsed}
            committedProjectId={current?.id ?? null}
            peekWsId={peekWsId}
            onPeek={peekFromSidebar}
            onOpenPalette={openPalette}
            onViewChanges={onViewChanges}
            onSearchSession={onSearchSession}
            onCopySessionLink={onCopySessionLink}
            onOpenUsage={onOpenUsage}
            onCreateChat={createChat}
            onSelect={onSelectSidebar}
            onDelete={onDeleteWorkspace}
            onDeleteProject={askDeleteProject}
            onCreateIn={onCreateIn}
            onCreateProject={onCreateProject}
            onReplayDemo={onReplayDemo}
            onPurgeArchived={onPurgeArchived}
            onDebugSnapshot={takeSnapshot}
          />
        </div>

        <div
          className="resize-handle"
          role="separator"
          aria-label="Workspace sidebar"
          aria-orientation="vertical"
          aria-valuemin={0}
          title="Drag to resize, double-click to reset, or press Enter to toggle"
          aria-controls="workspace-sidebar"
          aria-valuetext={desktopSidebar.collapsed ? "Collapsed" : `${sidebarWidth} pixels`}
          aria-valuemax={SIDEBAR_MAX}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          onFocus={(event) => {
            if (event.currentTarget.matches(":focus-visible")) {
              event.currentTarget.style.removeProperty("--resize-y");
            }
          }}
          onPointerEnter={(event) => {
            event.currentTarget.style.setProperty(
              "--resize-y",
              `${event.clientY - event.currentTarget.getBoundingClientRect().top}px`,
            );
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || sidebarResize.current) return;
            // Snapping the sidebar shut removes its box while the handle keeps capture.
            const handle = event.currentTarget;
            handle.style.setProperty(
              "--resize-y",
              `${event.clientY - handle.getBoundingClientRect().top}px`,
            );
            dragOrigin.current =
              handle.getBoundingClientRect().left +
              handle.offsetWidth / 2 -
              (sidebarRef.current?.offsetWidth ?? 0);
            handle.setPointerCapture?.(event.pointerId);
            const entry = { pointerId: event.pointerId, release: () => {} };
            entry.release = suppressMotionUntilPointerEnd(handle, event.pointerId, () => {
              if (sidebarResize.current === entry) sidebarResize.current = null;
            });
            sidebarResize.current = entry;
          }}
          onPointerMove={(event) => {
            const handle = event.currentTarget;
            handle.style.setProperty(
              "--resize-y",
              `${event.clientY - handle.getBoundingClientRect().top}px`,
            );
            const active = sidebarResize.current;
            if (!active || active.pointerId !== event.pointerId) return;
            if (!handle.hasPointerCapture?.(event.pointerId)) return;
            const rawWidth = Math.round(event.clientX - dragOrigin.current);
            setDesktopSidebar((sidebar) =>
              rawWidth < SIDEBAR_SNAP
                ? { ...sidebar, collapsed: true }
                : {
                    width: Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, rawWidth)),
                    collapsed: false,
                  },
            );
          }}
          onPointerUp={(event) => endSidebarResize(event.pointerId)}
          onPointerCancel={(event) => endSidebarResize(event.pointerId)}
          onLostPointerCapture={(event) => endSidebarResize(event.pointerId)}
          onDoubleClick={() => setDesktopSidebar({ width: SIDEBAR_DEFAULT, collapsed: false })}
          onKeyDown={(event) => {
            if (!["Enter", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
            event.preventDefault();
            setDesktopSidebar((sidebar) => ({
              ...sidebar,
              collapsed: event.key === "Enter" ? !sidebar.collapsed : event.key === "ArrowLeft",
            }));
          }}
        />

        <WorkspaceView
          appRef={appRef}
          activeWsId={activeWsId}
          selectedWsId={selectedWsId}
          drawerOpen={phone && sidebarOpen}
          onSubmit={onSubmit}
          backTo={peekWsId ? current?.name : undefined}
          onBack={onBack}
          boardProjectId={boardProjectId}
          openBoard={openBoard}
          openWorkspace={openWorkspace}
          selectWorkspace={selectWorkspace}
          openAddAgent={openAddAgent}
          openCodexSetup={openCodexSetup}
          setNotice={setNotice}
          toasts={toasts}
          shellActionsRef={shellActionsRef}
        />

        {showUsage && (
          <UsageOverlayHost onClose={onCloseUsage} onSelectWorkspace={onSelectSidebar} />
        )}
        <WorkspaceModalsHost
          activeWsId={activeWsId}
          base={baseModal}
          closeBase={closeBaseModal}
          codexSetupOpen={codexSetupOpen}
          openCodexSetup={openCodexSetup}
          closeCodexSetup={closeCodexSetup}
          boardProjectId={boardProjectId}
          boardTarget={boardTarget}
          jumpToMessage={jumpFromSearch}
          leaveBoard={leaveBoard}
          openWorkspace={openWorkspace}
          askDeleteProject={askDeleteProject}
          askSealProject={askSealProject}
        />
      </div>
    </SessionLinksProvider>
  );
  return import.meta.env.DEV ? (
    shell
  ) : (
    <UiBuildProvider work={shellActionsRef} workspace={activeWsId}>
      {shell}
    </UiBuildProvider>
  );
}

export function App({ client }: { client?: ServerClient } = {}) {
  return (
    <ServerProvider client={client}>
      <AppShell />
    </ServerProvider>
  );
}
