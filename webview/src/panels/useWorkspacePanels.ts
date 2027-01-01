import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import type { RawViewRequest } from "../ui/planSource";
import { splitFileRef, type FileOpenOptions, type FileRef } from "../ui/fileRef";
import type { RailItem } from "./Rail";
import { panelWidth } from "./sidePanelShared";
import type { Project, Workspace } from "../domain/client";
import { recordTelemetry } from "../ui/telemetry";
import { PHONE } from "../ui/viewportFacts";
import { readSetting, writeSetting } from "../workspace/viewSettings";

type VerificationTab = "verification" | "terminal";
type PanelId = "files" | "changes" | "stats" | VerificationTab;
const WORKSPACE_ROOT: FileRef = { path: "." };

// A panel width the user dragged to, saved; null for the automatic one.
function useSavedWidth(key: string): [number | null, (width: number | null) => void] {
  const [width, setWidth] = useState(() => Number(readSetting(key)) || null);
  const save = useCallback(
    (w: number | null) => {
      setWidth(w);
      writeSetting(key, w === null ? null : String(w));
    },
    [key],
  );
  return [width, save];
}

export function useWorkspacePanels({
  activeWsId,
  activeWs,
  activeProject,
  boardProjectId,
  openBoard,
}: {
  activeWsId: string | null;
  activeWs: Workspace | undefined;
  activeProject: Project | undefined;
  boardProjectId: string | null;
  openBoard: (id: string) => void;
}) {
  const activeWsIdRef = useRef(activeWsId);
  activeWsIdRef.current = activeWsId;
  // The side panel open beside the chat: pinned (the chat makes room),
  // floating over it, or maximised over the chat area until it closes.
  // Pinning persists, and so does a width once dragged.
  const [openPanel, setOpenPanel] = useState<PanelId | null>(null);
  // Pinned unless chosen otherwise: floating over the chat, a panel cuts its
  // lines mid-word and covers Send (its width always leaves the chat room).
  const [panelPinned, setPanelPinned] = useState(() => readSetting("panelDock") !== "0");
  // Maximised for the workspace it was maximised in: opening another one
  // shows its chat.
  const [maxFor, setMaxFor] = useState<string | null>(null);
  const panelMax = maxFor !== null && maxFor === activeWsId;
  const [filesWidth, setFilesWidth] = useSavedWidth("filesPanelWidth");
  const [rawView, setRawView] = useState<{ wsId: string; request: RawViewRequest } | null>(null);
  useEffect(() => setRawView(null), [activeWsId]);
  const activeRawView = rawView?.wsId === activeWsId ? rawView.request : null;
  const verifying = openPanel === "verification" || openPanel === "terminal";
  const [previewLink, setPreviewLink] = useState<{ wsId: string; url: string }>();
  useEffect(() => {
    if (!activeWsId || boardProjectId) return;
    const preview = (event: Event) => {
      event.preventDefault();
      setPreviewLink({ wsId: activeWsId, url: (event as CustomEvent<string>).detail });
      setRawView(null);
      setOpenPanel("verification");
      setMaxFor(null);
    };
    window.addEventListener("yaat:preview", preview);
    return () => window.removeEventListener("yaat:preview", preview);
  }, [activeWsId, boardProjectId]);
  useEffect(() => {
    if (!verifying || previewLink?.wsId !== activeWsId) setPreviewLink(undefined);
  }, [activeWsId, verifying, previewLink]);
  const openRawView = useCallback((request: RawViewRequest) => {
    const wsId = activeWsIdRef.current;
    if (wsId) setRawView({ wsId, request });
  }, []);
  const closeRawView = useCallback(() => setRawView(null), []);
  const showPanel = useCallback((id: "files" | "changes" | "stats" | "terminal") => {
    if (id !== "terminal") recordTelemetry(id === "changes" ? "panel.diff" : `panel.${id}`);
    setRawView(null);
    setOpenPanel(id);
    setMaxFor(null);
  }, []);
  const [memoryTarget, setMemoryTarget] = useState<{ wsId: string | null; agentId?: string }>();
  const openContext = useCallback(
    (agentId?: string) => {
      setMemoryTarget({ wsId: activeWsIdRef.current, agentId });
      showPanel("stats");
    },
    [showPanel],
  );
  useEffect(() => {
    if (openPanel !== "stats" || memoryTarget?.wsId !== activeWsId) setMemoryTarget(undefined);
  }, [activeWsId, openPanel, memoryTarget]);
  const togglePanel = useCallback(
    (id: PanelId) => {
      if (activeRawView) {
        setRawView(null);
        if (openPanel === id) return;
        setOpenPanel(id);
      } else {
        setOpenPanel(openPanel === id ? null : id);
      }
      setMaxFor(null);
    },
    [activeRawView, openPanel],
  );
  const hidePanel = useCallback(() => {
    setOpenPanel(null);
    setRawView(null);
  }, []);
  const hidePanelOnPhone = useCallback(() => {
    if (window.matchMedia?.(PHONE).matches) hidePanel();
  }, [hidePanel]);
  const closePanel = useCallback(() => {
    recordTelemetry("panel.close");
    hidePanel();
    setMaxFor(null);
  }, [hidePanel]);
  const toggleMax = useCallback(
    () => setMaxFor((m) => (m === activeWsId ? null : activeWsId)),
    [activeWsId],
  );
  // What the Files panel shows for each session: the last path named in its
  // chat (relative to the workspace it was named in), or else the session's
  // own folder. `seq` starts the panel over for each file opened.
  const [fileTargets, setFileTargets] = useState<
    Record<string, { wsId: string; ref: FileRef; seq: number }>
  >({});
  const fileSeq = useRef(0);
  const showFile = useCallback((wsId: string, ref: FileRef, session: string) => {
    const seq = ++fileSeq.current;
    setFileTargets((t) => ({ ...t, [session]: { wsId, ref, seq } }));
    setOpenPanel("files");
    setRawView(null);
  }, []);
  const togglePin = useCallback(() => {
    writeSetting("panelDock", panelPinned ? "0" : "1");
    setPanelPinned(!panelPinned);
  }, [panelPinned]);
  function panelItem(
    id: Exclude<PanelId, VerificationTab>,
    label: string,
    extra?: Pick<RailItem, "quiet">,
  ): RailItem {
    const visible = !activeRawView && openPanel === id;
    return {
      id,
      label,
      icon: id,
      active: visible,
      telemetry: visible ? "panel.close" : id === "changes" ? "panel.diff" : `panel.${id}`,
      onClick: () => togglePanel(id),
      ...extra,
    };
  }
  const railItems: RailItem[] = [
    ...(activeProject
      ? [
          {
            id: "board",
            label: `Objectives of ${activeProject.name}`,
            icon: "board" as const,
            page: true,
            active: boardProjectId === activeProject.id,
            onClick: () => openBoard(activeProject.id),
          },
        ]
      : []),
    panelItem("files", "Files"),
    panelItem("changes", "Changes", { quiet: true }),
    panelItem("stats", "Memory"),
    {
      id: "verification",
      label: "Verify",
      icon: "globe",
      active: !activeRawView && verifying,
      onClick: () => togglePanel(verifying ? openPanel : "verification"),
    },
  ];
  const fileScope = activeWsId ?? "";
  const files =
    fileTargets[fileScope] ?? (activeWs && { wsId: activeWs.id, ref: WORKSPACE_ROOT, seq: 0 });
  // Where the reader went in the panel, kept for the session without
  // starting the panel over.
  const keepFile = (ref: FileRef) =>
    files && setFileTargets((t) => ({ ...t, [fileScope]: { ...files, ref } }));
  // Opens a file named in the chat, relative to a workspace's folder: a
  // message delivered from another session names paths in that session's.
  const fileOpener = useCallback(
    (workspace: string) => (ref: string, options?: FileOpenOptions) => {
      recordTelemetry("chat.file_link");
      showFile(
        workspace,
        options?.literalPath ? { path: ref, literalPath: true } : splitFileRef(ref),
        activeWsIdRef.current ?? workspace,
      );
    },
    [showFile],
  );
  const filesChrome = {
    pinned: panelPinned,
    maximized: panelMax,
    inert: !!activeRawView,
    onPin: togglePin,
    onMaximize: toggleMax,
    onClose: closePanel,
    kind: "wide" as const,
    flush: true,
    width: filesWidth,
    onWidth: setFilesWidth,
  };

  const panelOpen = openPanel !== null;
  const wasPanelOpenRef = useRef(false);
  const panelAnimateWidth = panelOpen && wasPanelOpenRef.current;
  useEffect(() => {
    wasPanelOpenRef.current = panelOpen;
  }, [panelOpen]);

  const panelStyle = {
    "--panel-target": panelWidth("wide", filesWidth),
  } as CSSProperties;
  return {
    panelStyle,
    panelAnimateWidth,
    openPanel,
    showPanel,
    selectVerificationTab: (tab: VerificationTab) => setOpenPanel(tab),
    activeRawView,
    openRawView,
    closeRawView,
    openContext,
    memoryAgentId: memoryTarget?.wsId === activeWsId ? memoryTarget.agentId : undefined,
    hidePanel,
    hidePanelOnPhone,
    railItems,
    fileScope,
    explicitOpen: fileSeq.current,
    files,
    showFile,
    keepFile,
    fileOpener,
    filesChrome,
    previewLink: previewLink?.wsId === activeWsId ? previewLink : undefined,
  };
}
