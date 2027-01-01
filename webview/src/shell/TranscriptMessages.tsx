import { useCallback, useMemo, type ReactNode } from "react";
import { AsideCard } from "../chat/AsideCard";
import { DiagramCacheScope } from "../chat/diagramCache";
import { HistoryHint, HistoryNewerHint } from "../chat/HistoryHint";
import { LocalDayProvider } from "../chat/localDay";
import { ExcerptSearch, ImagePathContext } from "../chat/markdown";
import type { AsideJumpTarget } from "../chat/MessageActions";
import { MessageBoundary, MessageItem } from "../chat/messages";
import { SubagentTraceContext, type TraceConnection } from "../chat/subagentTrace";
import { TranscriptChoiceScope, type TranscriptChoices } from "../chat/transcriptChoices";
import type {
  AgentInfo,
  AsideQuoteSource,
  DEFAULT_USER,
  Message,
  Workspace,
} from "../domain/client";
import type { useWorkspacePanels } from "../panels/useWorkspacePanels";
import { steerKey } from "../state/serverClient";
import { FileOpenContext, workspaceRawUrl } from "../ui/fileRef";
import type { RawViewRequest } from "../ui/planSource";
import type { TranscriptWindow } from "../viewport/transcriptWindow";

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

export interface TranscriptMessagesProps {
  activeWs: Workspace;
  user?: typeof DEFAULT_USER;
  settledAgents: AgentInfo[];
  workerAgents: ReadonlyMap<string, AgentInfo>;
  workspaceIds: ReadonlySet<string>;
  connected: boolean;
  snapshotReady: boolean;
  projectSealed: boolean;
  pendingSteers: ReadonlySet<string>;
  composerHasDraft: () => boolean;
  highlightMsgId: string | null;
  highlightAsideMsgId: string | null;
  draftAnchorMessageId: string | null;
  repliedInputIds: ReadonlySet<string | undefined>;
  searchTarget?: { msgId: string; asideId?: string; query?: string };
  asideByAnchor: ReadonlyMap<string, Workspace>;
  scopedAsideId: string | null;
  expandedAsideIds: ReadonlySet<string>;
  asideExpandSignal: { asideId: string; rev: number } | null;
  transcriptChoices: TranscriptChoices;
  traceConnection: TraceConnection | null;
  fileOpener: ReturnType<typeof useWorkspacePanels>["fileOpener"];
  transcript: {
    geometry: TranscriptWindow["geometry"];
    indices: number[];
    range: { start: number; end: number };
  };
  onOpenContext: (agentId?: string) => void;
  onStartingRow: (row: HTMLDivElement | null) => void;
  onQuote: (msg: Message) => void;
  onOpenAside: (msg: Message, anchorRect?: DOMRect) => void;
  onJumpToMessage: (messageId: string) => void;
  onJumpToWorkspaceMessage: (workspaceId: string, messageId: string) => void;
  onJumpToAside: (
    target: Pick<AsideJumpTarget, "asideId" | "asideMessageId">,
    query?: string,
  ) => boolean | undefined;
  onCancelSubagent: (agentId: string, taskId: string) => void;
  onCancelQueued: (msg: Message) => void;
  onSteerQueued: (workspaceId: string, messageId: string, expectedTurnId: string) => void;
  onLoadDetails: (messageId: string) => void;
  onOpenWorkspace: (id: string) => boolean;
  onOpenRaw: (request: RawViewRequest) => void;
  onAsideExpandedChange: (asideId: string, expanded: boolean) => void;
  onEnterAsideScope: (asideId: string, targetAgentId?: string | null) => void;
  onExitAsideScope: (asideId: string) => boolean | void;
  onQuoteAsideSingle: (aside: Workspace, msg: Message) => void;
  onQuoteAsideBundle: (aside: Workspace, sources: AsideQuoteSource[]) => void;
  onLoadAsideDetails: (asideId: string, messageId: string) => void;
  onCancelAsideSubagent: (asideId: string, agentId: string, taskId: string) => void;
}

export function TranscriptMessages({
  activeWs,
  user,
  settledAgents,
  workerAgents,
  workspaceIds,
  connected,
  snapshotReady,
  projectSealed,
  pendingSteers,
  composerHasDraft,
  highlightMsgId,
  highlightAsideMsgId,
  draftAnchorMessageId,
  repliedInputIds,
  searchTarget,
  asideByAnchor,
  scopedAsideId,
  expandedAsideIds,
  asideExpandSignal,
  transcriptChoices,
  traceConnection,
  fileOpener,
  transcript,
  onOpenContext,
  onStartingRow,
  onQuote,
  onOpenAside,
  onJumpToMessage,
  onJumpToWorkspaceMessage,
  onJumpToAside,
  onCancelSubagent,
  onCancelQueued,
  onSteerQueued,
  onLoadDetails,
  onOpenWorkspace,
  onOpenRaw,
  onAsideExpandedChange,
  onEnterAsideScope,
  onExitAsideScope,
  onQuoteAsideSingle,
  onQuoteAsideBundle,
  onLoadAsideDetails,
  onCancelAsideSubagent,
}: TranscriptMessagesProps) {
  const msgs = activeWs.messages;
  const total = msgs.length;
  let next = 0;
  const spacer = (before: number, after: number) =>
    before < after ? (
      <div
        key={`space-${before}`}
        aria-hidden="true"
        style={{
          height: transcript.geometry.offsets[after] - transcript.geometry.offsets[before],
          overflowAnchor: "none",
        }}
      />
    ) : null;

  return (
    <SubagentTraceContext.Provider value={traceConnection}>
      <TranscriptFiles wsId={activeWs.id} open={fileOpener}>
        <LocalDayProvider>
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
                  onOpenContext={onOpenContext}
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
                    (msg.reportKind === "final" || msg.reportKind === "progress")
                      ? workerAgents.get(msg.from.workspaceId)
                      : undefined
                  }
                  compact={compact}
                  highlight={msg.id === highlightMsgId}
                  asideAnchored={draftAnchorMessageId === msg.id}
                  hasReply={repliedInputIds.has(msg.id)}
                  onStartingRow={onStartingRow}
                  onQuote={onQuote}
                  onAside={!projectSealed ? onOpenAside : undefined}
                  workspaceId={activeWs.id}
                  onJumpToMessage={onJumpToMessage}
                  onJumpToWorkspaceMessage={
                    workspaceIds.has(msg.forwardRef?.workspaceId ?? "")
                      ? onJumpToWorkspaceMessage
                      : undefined
                  }
                  onJumpToAside={onJumpToAside}
                  onCancelSubagent={onCancelSubagent}
                  onCancelQueued={onCancelQueued}
                  onSteerQueued={
                    msg.status === "queued" && connected && snapshotReady
                      ? onSteerQueued
                      : undefined
                  }
                  steerPending={
                    msg.status === "queued" && pendingSteers.has(steerKey(activeWs.id, msg.id))
                  }
                  composerHasDraft={composerHasDraft}
                  onLoadDetails={onLoadDetails}
                  onOpenWorkspace={onOpenWorkspace}
                  onOpenRaw={onOpenRaw}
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
                    <ExcerptSearch
                      value={
                        searchTarget?.msgId === msg.id && !searchTarget.asideId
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
                          searchTarget?.asideId === anchoredAside.id ? searchTarget : undefined
                        }
                        isScoped={scopedAsideId === anchoredAside.id}
                        expanded={
                          scopedAsideId === anchoredAside.id ||
                          expandedAsideIds.has(anchoredAside.id)
                        }
                        onExpandedChange={onAsideExpandedChange}
                        highlightAsideMessageId={highlightAsideMsgId}
                        expandSignalRev={
                          asideExpandSignal?.asideId === anchoredAside.id
                            ? asideExpandSignal.rev
                            : 0
                        }
                        onEnterScope={onEnterAsideScope}
                        onExitScope={() => onExitAsideScope(anchoredAside.id)}
                        onQuoteSingle={onQuoteAsideSingle}
                        onQuoteBundle={onQuoteAsideBundle}
                        onJumpToMessage={onJumpToMessage}
                        onJumpToAside={onJumpToAside}
                        onJumpToWorkspaceMessage={onJumpToWorkspaceMessage}
                        onOpenRaw={onOpenRaw}
                        onLoadDetails={onLoadAsideDetails}
                        onCancelSubagent={onCancelAsideSubagent}
                      />
                    )}
                  </TranscriptChoiceScope>
                </div>,
              ];
            })}
            {spacer(next, total)}
          </DiagramCacheScope>
          <HistoryNewerHint hasNewer={!!activeWs.hasNewer} loading={!!activeWs.loadingNewer} />
        </LocalDayProvider>
      </TranscriptFiles>
    </SubagentTraceContext.Provider>
  );
}
