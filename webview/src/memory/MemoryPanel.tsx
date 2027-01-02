import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  EmbedderRuntimeStatus,
  MemoryJobSummary,
  MemoryStats,
  SessionTokenSummaryResponse,
} from "../../../shared/memory";
import type { AgentInfo } from "../domain/client";
import { useProjects, useServerClient } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { ConfirmDialog } from "../workspace/ConfirmDialog";
import {
  fetchMemoryJobs,
  fetchMemorySettings,
  fetchMemoryStats,
  fetchSessionTokenSummary,
  triggerRebuildEmbeddings,
} from "./api";
import { CardsTab } from "./CardsTab";
import { ImportTab } from "./ImportTab";
import { isJobActive } from "./jobs";
import { BrowserNote, ErrorBanner, ProjectNamesContext } from "./primitives";
import { SandboxTab } from "./SandboxTab";
import { SessionMemorySection } from "./SessionMemorySection";
import { SessionTokenSection } from "./SessionTokenSection";
import { SettingsTab } from "./SettingsTab";
import "./MemoryPanel.css";

export interface MemoryPanelProps {
  workspaceId: string;
  connected: boolean;
  agents: readonly AgentInfo[];
  maximized: boolean;
  refreshToken: number;
  initialAgentId?: string | null;
  onLoadingChange: (loading: boolean) => void;
}

const tabs = (
  [
    { value: "cards", label: "Cards", icon: "board" },
    { value: "import", label: "Import", icon: "upload" },
    { value: "sandbox", label: "Sandbox", icon: "search" },
    { value: "settings", label: "Settings", icon: "sliders" },
  ] as const
).map(({ value, label, icon }) => ({
  value,
  title: label,
  label: (
    <>
      <Icon name={icon} />
      <span>{label}</span>
    </>
  ),
}));

function embeddingJob(job: MemoryJobSummary) {
  return job.kind === "embed_backfill" || job.kind === "embed_rebuild";
}

function reconcileEmbeddingJob(current: MemoryJobSummary | null, incoming: MemoryJobSummary) {
  if (!current) return incoming;
  if (incoming.startedAt < current.startedAt) return current;
  if (current.id === incoming.id) {
    if (incoming.updatedAt < current.updatedAt || !isJobActive(current)) return current;
    if (isJobActive(incoming) && incoming.processed < current.processed) return current;
  } else if (
    incoming.startedAt === current.startedAt &&
    isJobActive(current) &&
    !isJobActive(incoming)
  ) {
    // A superseded job can finish after its replacement starts, even in the same millisecond.
    return current;
  }
  return incoming;
}

// Mount on first use; switching tabs must not drop a preview, draft or in-flight command.
function ToolTab({ active, children }: { active: boolean; children: React.ReactNode }) {
  const [visited, setVisited] = useState(false);
  useLayoutEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  return active || visited ? (
    <div className="mem-reveal" hidden={!active}>
      {children}
    </div>
  ) : null;
}

export function MemoryPanel({
  workspaceId,
  connected,
  agents,
  refreshToken,
  initialAgentId,
  onLoadingChange,
}: MemoryPanelProps) {
  const client = useServerClient();
  const projects = useProjects();
  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name] as const)),
    [projects],
  );
  const [activeTab, setActiveTab] = useState<(typeof tabs)[number]["value"]>("cards");
  const [agentId, setAgentId] = useState(initialAgentId);
  useLayoutEffect(() => setAgentId(initialAgentId), [initialAgentId, workspaceId]);
  const selectedAgentId =
    agents.find((agent) => agent.id === agentId)?.id ??
    agents.find((agent) => agent.isDefault)?.id ??
    agents[0]?.id ??
    "";
  const [summary, setSummary] = useState<SessionTokenSummaryResponse | null>(null);
  // Keep drafts mounted across disconnects. A different server may answer on reconnect,
  // so suspend all background reads until its independent usage endpoint confirms availability.
  const [library, setLibrary] = useState<"enabled" | "paused" | "disabled">();
  const ready = connected && library === "enabled";
  const [summaryRevision, setSummaryRevision] = useState(0);
  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;
  const isRunning = Boolean(selectedAgent?.busy || selectedAgent?.state === "working");
  const hasContext = selectedAgent?.context !== undefined;
  const model = selectedAgent?.model;
  const backend = selectedAgent?.backend;
  const previousAgent = useRef({
    workspaceId,
    selectedAgentId,
    isRunning,
    hasContext,
    model,
    backend,
  });
  useLayoutEffect(() => {
    const prev = previousAgent.current;
    previousAgent.current = { workspaceId, selectedAgentId, isRunning, hasContext, model, backend };
    if (prev.workspaceId !== workspaceId) {
      setSummary(null);
    } else if (prev.selectedAgentId === selectedAgentId) {
      const cleared = prev.hasContext && !hasContext;
      if (cleared) setSummary(null);
      if (
        cleared ||
        (prev.isRunning && !isRunning) ||
        prev.model !== model ||
        prev.backend !== backend
      )
        setSummaryRevision((value) => value + 1);
    }
  }, [workspaceId, selectedAgentId, isRunning, hasContext, model, backend]);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [statsSnapshot, setStatsSnapshot] = useState<{
    stats: MemoryStats;
    version: number;
    token: number;
  }>();
  const stats = statsSnapshot?.stats ?? null;
  const [statsLoading, setStatsLoading] = useState(true);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof fetchMemorySettings>> | null>(
    null,
  );
  const settings = snapshot?.settings ?? null;
  const settingsRef = useRef(settings);
  useLayoutEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  const settingsRequest = useRef(0);
  const wsStatusEpoch = useRef(0);
  const reloadSettingsRef = useRef<() => Promise<void>>(async () => {});
  const embedderRef = useRef<EmbedderRuntimeStatus | null>(null);
  const [embedder, setEmbedder] = useState<EmbedderRuntimeStatus | null>(null);
  const updateEmbedder = (status: EmbedderRuntimeStatus) => {
    embedderRef.current = status;
    setEmbedder(status);
  };
  const [embedding, setEmbedding] = useState<MemoryJobSummary | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [cardRevision, setCardRevision] = useState(0);
  useLayoutEffect(() => {
    // Reconnect reloads coverage counts, not the card changes missed while disconnected.
    if (!connected) setCardRevision((revision) => revision + 1);
  }, [connected]);
  const currentStats =
    statsSnapshot?.version === refreshVersion && statsSnapshot.token === refreshToken
      ? stats
      : null;
  // Keep the visible counts during refresh, but don't use them to confirm new indexing.
  const checkingCoverage =
    !!embedder?.activeModelId &&
    embedder.mode !== "fts-only" &&
    currentStats?.activeModelId !== embedder.activeModelId;
  const refreshCards = () => setRefreshVersion((version) => version + 1);
  const embeddingEpoch = useRef(0);
  function receiveEmbeddingJob(job: MemoryJobSummary) {
    embeddingEpoch.current++;
    setEmbedding((prev) => reconcileEmbeddingJob(prev, job));
    if (!isJobActive(job)) refreshCards();
  }
  const [indexBusy, setIndexBusy] = useState(false);
  const [indexError, setIndexError] = useState<string>();
  const [indexConfirmation, setIndexConfirmation] = useState<{
    operation: "backfill" | "rebuild";
    modelId: string;
    count: number;
  }>();
  const indexTarget =
    settings?.embedderMode === "openai-compatible"
      ? `Remote endpoint (${settings?.openaiCompatible.model || "unconfigured"} · ${settings?.openaiCompatible.baseUrl || "no URL"})`
      : settings?.embedderMode === "local-onnx"
        ? `Local ONNX (${settings?.localOnnx.modelId})`
        : "Offline text search only";
  const canIndex = !!(
    ready &&
    !libraryLoading &&
    stats &&
    !checkingCoverage &&
    !indexBusy &&
    embedder?.activeModelId &&
    embedder.ready &&
    embedder.mode !== "fts-only" &&
    settings?.embedderMode === embedder.mode &&
    snapshot?.embedder.activeModelId === embedder.activeModelId &&
    !(embedding && isJobActive(embedding))
  );
  function indexCount(operation: "backfill" | "rebuild") {
    return (operation === "backfill" ? stats?.pendingEmbeddings : stats?.activeCards) ?? 0;
  }
  async function startIndex(operation: "backfill" | "rebuild") {
    if (!canIndex || !embedder) return;
    setIndexBusy(true);
    setIndexError(undefined);
    try {
      const { job } = await triggerRebuildEmbeddings(operation, {
        expectedMode: embedder.mode,
        expectedModelId: embedder.activeModelId,
      });
      if (job) receiveEmbeddingJob(job);
    } catch (err) {
      setIndexError(err instanceof Error ? err.message : "Could not start embedding job.");
    } finally {
      setIndexBusy(false);
    }
  }
  function requestIndex(operation: "backfill" | "rebuild") {
    if (!canIndex || !embedder?.activeModelId) return;
    if (embedder.mode !== "openai-compatible") return void startIndex(operation);
    setIndexConfirmation({
      operation,
      modelId: embedder.activeModelId,
      count: indexCount(operation),
    });
  }
  const loading = summaryLoading || (ready && (libraryLoading || statsLoading));

  useLayoutEffect(() => {
    onLoadingChange(loading);
    return () => onLoadingChange(true);
  }, [loading, onLoadingChange]);

  useEffect(() => {
    if (!connected) {
      setLibrary((state) => (state === "enabled" ? "paused" : state));
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setSummaryLoading(true);
    setSummaryError(null);
    void fetchSessionTokenSummary(workspaceId, selectedAgentId, signal)
      .then((result) => {
        if (signal.aborted) return;
        setSummary(result);
        setLibrary(result.memoryEnabled ? "enabled" : "disabled");
      })
      .catch((error: Error) => {
        if (!signal.aborted) setSummaryError(error.message);
      })
      .finally(() => {
        if (!signal.aborted) setSummaryLoading(false);
      });
    return () => controller.abort();
  }, [workspaceId, selectedAgentId, connected, refreshToken, retry, summaryRevision]);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLibraryLoading(true);
    setLibraryError(null);
    // A live update can overtake the opening HTTP snapshots.
    let receivedStatus = false;
    const startingEpoch = embeddingEpoch.current;
    const loadSettings = async () => {
      const request = ++settingsRequest.current;
      try {
        const result = await fetchMemorySettings(false, signal);
        if (signal.aborted || request !== settingsRequest.current) return;
        setSnapshot(result);
        if (!receivedStatus) updateEmbedder(result.embedder);
      } catch (error) {
        if (!signal.aborted && request === settingsRequest.current) setLibraryError(String(error));
      }
    };
    reloadSettingsRef.current = loadSettings;
    const unsubscribe = client.subscribeMemoryEvents((event) => {
      if (event.kind === "job_progress" && embeddingJob(event.job)) {
        receiveEmbeddingJob(event.job);
      } else if (event.kind === "embedder_status") {
        receivedStatus = true;
        wsStatusEpoch.current++;
        const previous = embedderRef.current;
        updateEmbedder(event.status);
        if (
          settingsRef.current?.embedderMode !== event.status.mode ||
          previous?.mode !== event.status.mode ||
          previous.activeModelId !== event.status.activeModelId
        ) {
          void loadSettings();
          refreshCards();
        }
      } else if (event.kind === "cards_changed") {
        refreshCards();
        if (event.reason !== "settings") setCardRevision((revision) => revision + 1);
        if (/settings|extract/.test(event.reason)) void loadSettings();
      }
    });
    void Promise.allSettled([
      loadSettings(),
      fetchMemoryJobs(signal).then(({ jobs }) => {
        if (signal.aborted || startingEpoch !== embeddingEpoch.current) return;
        const embeddings = jobs.filter(embeddingJob);
        setEmbedding(embeddings.find(isJobActive) ?? embeddings[0] ?? null);
      }),
    ]).then((results) => {
      if (signal.aborted) return;
      const failure = results.find((result) => result.status === "rejected");
      if (failure) setLibraryError(String(failure.reason));
      setLibraryLoading(false);
    });
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [client, ready, refreshToken]);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    setStatsLoading(true);
    void fetchMemoryStats(signal)
      .then((result) => {
        if (signal.aborted) return;
        setStatsSnapshot({ stats: result, version: refreshVersion, token: refreshToken });
        setStatsError(null);
      })
      .catch((error: Error) => {
        if (!signal.aborted) setStatsError(error.message);
      })
      .finally(() => {
        if (!signal.aborted) setStatsLoading(false);
      });
    return () => controller.abort();
  }, [ready, refreshToken, refreshVersion]);

  const validSummary =
    summary?.workspaceId === workspaceId &&
    (!selectedAgentId || summary.agents.some((agent) => agent.agentId === selectedAgentId))
      ? summary
      : null;
  const selectedAgentInfo = agents.find((a) => a.id === selectedAgentId) ?? agents[0] ?? null;
  const serverAgent =
    validSummary?.agents.find((a) => a.agentId === (selectedAgentInfo?.id ?? selectedAgentId)) ??
    validSummary?.agents[0] ??
    null;
  const liveContextTokens =
    (selectedAgentInfo ? selectedAgentInfo.context : serverAgent?.liveContext)?.tokens ?? null;

  return (
    <ProjectNamesContext.Provider value={projectNames}>
      <div className="mem-root">
        <SessionTokenSection
          agents={agents}
          selectedAgentId={selectedAgentId}
          onSelectAgent={setAgentId}
          summary={validSummary}
          loading={summaryLoading}
          error={summaryError}
          onRetry={() => setRetry((value) => value + 1)}
        />
        {library === "disabled" && (
          <section className="mem-section">
            <div className="mem-off">
              <Icon name="sparkles" />
              <div>
                <h4>Memory is off by default</h4>
                <p>
                  To keep memories across sessions, set <code>enabled = true</code> under{" "}
                  <code>[memory]</code> in <code>config.toml</code> and restart YAAT.
                </p>
              </div>
            </div>
          </section>
        )}
        {(library === "enabled" || library === "paused") && (
          <>
            <SessionMemorySection
              key={JSON.stringify([workspaceId, selectedAgentId])}
              workspaceId={workspaceId}
              agentId={selectedAgentId}
              liveContextTokens={liveContextTokens}
              refreshVersion={ready ? refreshVersion + refreshToken : null}
              summaryRevision={summaryRevision}
              onCardsChanged={refreshCards}
              onOpenSandbox={() => setActiveTab("sandbox")}
            />
            <section className="mem-section mem-library" aria-label="Global Memory Library">
              <SegmentedControl
                label="Memory library"
                options={tabs}
                value={activeTab}
                onChange={setActiveTab}
              />
              {statsError && <ErrorBanner message={statsError} />}
              {libraryError && <ErrorBanner message={libraryError} />}
              {indexError && (activeTab === "sandbox" || activeTab === "settings") && (
                <ErrorBanner message={indexError} />
              )}
              {indexConfirmation && (
                <ConfirmDialog
                  title="Send cards for indexing?"
                  danger
                  disabledReason={
                    !canIndex ||
                    embedder?.mode !== "openai-compatible" ||
                    embedder.activeModelId !== indexConfirmation.modelId ||
                    indexCount(indexConfirmation.operation) !== indexConfirmation.count
                      ? "Index or target changed. Cancel and check the saved target again."
                      : undefined
                  }
                  body={`${indexTarget}. Send ${indexConfirmation.operation === "backfill" ? `${indexConfirmation.count} missing or outdated` : `all ${indexConfirmation.count}`} active cards. Provider charges may apply.`}
                  confirmLabel="Send cards"
                  onClose={() => setIndexConfirmation(undefined)}
                  onConfirm={() => void startIndex(indexConfirmation.operation)}
                />
              )}
              {activeTab === "cards" && (
                <CardsTab
                  refreshVersion={ready ? refreshVersion + refreshToken : null}
                  onDataChanged={refreshCards}
                />
              )}
              <ToolTab active={activeTab === "import"}>
                <ImportTab
                  settings={settings}
                  embedder={embedder}
                  embeddingJob={embedding}
                  stats={currentStats}
                  onCommitted={refreshCards}
                  onEmbeddingJob={receiveEmbeddingJob}
                  ready={ready}
                />
              </ToolTab>
              {activeTab === "settings" && !settings && libraryLoading && (
                <BrowserNote role="status">Loading memory settings…</BrowserNote>
              )}
              <ToolTab active={activeTab === "sandbox"}>
                <SandboxTab
                  settings={settings}
                  ready={ready}
                  stats={stats}
                  embedder={embedder}
                  embeddingJob={embedding}
                  checkingCoverage={checkingCoverage}
                  cardRevision={cardRevision}
                  canIndex={canIndex}
                  onIndex={() => requestIndex("backfill")}
                />
              </ToolTab>
              <ToolTab active={activeTab === "settings"}>
                {snapshot && (
                  <SettingsTab
                    settings={snapshot.settings}
                    stats={stats}
                    settingsModelId={snapshot.embedder.activeModelId}
                    embedder={embedder}
                    embeddingJob={embedding}
                    captureStatusEpoch={() => wsStatusEpoch.current}
                    onUpdated={(next, startedEpoch) => {
                      const live = embedderRef.current;
                      const overtaken =
                        wsStatusEpoch.current > startedEpoch &&
                        (wsStatusEpoch.current > startedEpoch + 1 ||
                          live?.mode !== next.embedder.mode ||
                          live?.activeModelId !== next.embedder.activeModelId);
                      if (overtaken) {
                        void reloadSettingsRef.current();
                        refreshCards();
                        return;
                      }
                      settingsRequest.current++;
                      setSnapshot(next);
                      updateEmbedder(next.embedder);
                      refreshCards();
                    }}
                    onEmbedderChanged={updateEmbedder}
                    ready={ready && !libraryLoading}
                    onEmbeddingJob={receiveEmbeddingJob}
                    canIndex={canIndex}
                    indexBusy={indexBusy}
                    indexTarget={indexTarget}
                    onIndex={requestIndex}
                  />
                )}
              </ToolTab>
            </section>
          </>
        )}
      </div>
    </ProjectNamesContext.Provider>
  );
}
