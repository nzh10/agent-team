import {
  Fragment,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useId,
  useRef,
  useState,
} from "react";
import {
  excludesMatch,
  parsePaletteQuery,
  parseSearchQuery,
  scoreFileClauses,
} from "../../../shared/search-query";
import { SEARCH_FILES_PAGE_SIZE, SEARCH_PAGE_SIZE } from "../../../shared/ws-protocol";
import { reviewTagLabel, type AgentInfo, type SearchScope, type Workspace } from "../domain/client";
import {
  useConnectionStatus,
  shallowEqual,
  useServerClient,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import { fuzzyScore } from "../ui/fuzzy";
import { Icon } from "../ui/Icon";
import { isImeKeyEvent } from "../ui/ime";
import {
  cleanSearchText,
  type SearchResultDetail,
  type SearchDetail,
} from "../../../shared/telemetry";
import { useSearchTelemetry } from "./useSearchTelemetry";
import { recordTelemetry } from "../ui/telemetry";
import { formatRelative } from "../ui/format";
import { searchBoard, type BoardTarget } from "../project/board";
import { scoreLocalQuery } from "../ui/localSearch";
import { matchQuickPrefix, type Category, type Picker } from "./prefix";
import { usePaletteActions, type PaletteHandlers } from "./actions";
import { NeedReasons, NeedsAvatars, type Attention } from "../workspace/attention";
import { sessionFields, workspaceStatus } from "../workspace/agents";
import { useQuickSwitch } from "./quickSwitch";
import { AgentAvatar } from "../workspace/avatar";
import { useMedia } from "../ui/useMedia";
import { SessionSummary } from "../workspace/SessionSummary";
import Hit from "./Snippet";
import { MobilePeek } from "./MobilePeek";
import { MobileStatus, ProjectSummary, InlineStatus } from "./status";
import { rankAll, type Row } from "./rows";

import { LazyOverlay } from "../workspace/LazyOverlay";
import type { QuotedComposerMessage } from "../composer/draftStore";
const loadReader = () => import("./Reader");

interface Props {
  onQuote: (value: QuotedComposerMessage | string) => boolean;
  renderPreview: (ws: Workspace, choose: () => void, hitIds: ReadonlySet<string>) => ReactNode;
  handlers: PaletteHandlers;
  selectedWsId: RefObject<string | null>;
  needs: Attention["items"];
  onOpenNeed?: Attention["openNeed"];
  focusSearch: boolean;
  onWorkspaces?: () => void;
  initialScope?: SearchScope;
  initial: {
    openedAt: number;
    text: string;
    move: number;
    enter: boolean;
    focused: boolean;
    compositionEnd: number;
  };
  picker?: Picker;
  setPicker: (mode?: Picker) => void;
  activeWsId: string | null;
  onClose: () => void;
  onPeek: (wsId: string) => void;
  onJump: (wsId: string, msgId: string, query: string) => void;
  onFile: (wsId: string, path: string, line?: number) => void;
  onBoard: (projectId: string, target?: BoardTarget) => void;
}

function searchResult(row: Row, index: number): SearchResultDetail {
  function describe(kind: string, title: string, id?: string) {
    return { kind, title: cleanSearchText(title), id: id && cleanSearchText(id), rank: index + 1 };
  }
  if ("action" in row) return describe("action", row.action.label, row.action.id);
  if ("session" in row) return describe("session", row.session.name, row.session.id);
  if ("target" in row) return describe(row.target.kind, row.text, row.target.id);
  if ("hit" in row) {
    const h = row.hit;
    return describe(h.kind ?? "said", h.path ?? h.targetId ?? h.workspaceName, h.messageId);
  }
  if ("scope" in row) return describe("project", row.name, row.scope);
  if ("agent" in row) return describe("agent", row.agent.name, row.agent.id);
  if ("fromAuthor" in row) return describe("author", row.fromAuthor);
  return describe("more", "Show more");
}

const groups = {
  said: "Messages",
  aside: "Asides",
  subagent: "Subagents",
  tool_call: "Tool calls",
  thinking: "Thinking",
  tool_output: "Tool output",
  file: "Files",
  code: "Code",
  board: "Board",
  note: "Notes",
  memory: "Memory",
} as const;

const GROUP_ORDER = Object.values(groups);
const byScore = (a: Row, b: Row) => (b.score ?? 0) - (a.score ?? 0);

export default function CommandPalette({
  initial,
  initialScope,
  renderPreview,
  handlers,
  selectedWsId,
  needs,
  onOpenNeed,
  focusSearch,
  onWorkspaces,
  picker,
  setPicker,
  activeWsId,
  onClose,
  onQuote,
  onPeek,
  onJump,
  onFile,
  onBoard,
}: Props) {
  const actions = usePaletteActions(activeWsId, selectedWsId, handlers);
  const client = useServerClient();
  const [now] = useState(Date.now);
  const workspaces = useWorkspaces();
  const projects = useServerSelector(
    (s) =>
      s.projects.map(({ id, name, root, archivedAt, objectives }) => ({
        id,
        name,
        root,
        archivedAt,
        objectives,
      })),
    (a, b) => a.length === b.length && a.every((p, i) => shallowEqual(p, b[i])),
  );
  const issues = useServerSelector((s) => s.issues);
  const initialPrefix = focusSearch && !initialScope ? matchQuickPrefix(initial.text) : null;
  const [category, setCategory] = useState<Category | undefined>(() =>
    initialPrefix?.kind === "category" ? initialPrefix.category : undefined,
  );
  const { connected, connectionEpoch, snapshotReady } = useConnectionStatus();
  const [value, setValue] = useState(() =>
    initialPrefix?.kind === "category"
      ? initialPrefix.rest
      : initialPrefix?.kind === "picker"
        ? ""
        : initial.text,
  );
  const [within, setWithin] = useState(initialScope);
  const [filter, setFilter] = useState(() =>
    initialPrefix?.kind === "picker" ? initialPrefix.rest : "",
  );
  const supportsSession = useServerSelector((s) => s.sessionSearch);
  const room = within && workspaces.find((w) => w.id === within.workspaceId);
  const author = room?.agents.find((a) => a.id === within?.agentId);
  const [selected, setSelected] = useState("");
  const [showSyntax, setShowSyntax] = useState(false);
  const [loadingMoreOffset, setLoadingMoreOffset] = useState<number | null>(null);
  const [composition, setComposition] = useState<string>();
  const composing = composition !== undefined;
  const compositionEnd = useRef(initial.compositionEnd);
  const started = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollSelected = useRef(false);
  const touchDriven = useRef(false);
  const scrollRaf = useRef(0);
  const scrub = useRef<{
    startX: number;
    startY: number;
    mode: "idle" | "scrub" | "scroll";
    holdTimer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  const suppressClickUntil = useRef(0);
  const list = useId();
  const query = value.trim();
  // Session-scoped text is literal, even when it starts with @project.
  const actionMode = category === "Actions";
  const scope = useMemo(
    () => (within || actionMode ? undefined : parsePaletteQuery(value, projects)),
    [value, projects, within, actionMode],
  );
  const term = scope?.query ?? query;
  const parsedTerm = useMemo(() => parseSearchQuery(term), [term]);

  // Keep the wire query intact. Only a trailing space commits the scope pill.
  const prefix = scope && /\s$/.test(scope.prefix) ? scope.prefix : "";
  const typed = prefix ? value.trimStart().slice(prefix.length) : value;
  const unavailable = !!within && (!room || !supportsSession);
  const wantFiles = category === "Files";
  const local = category && !wantFiles;
  const request = !local && (term || within) && !unavailable && !picker ? query : null;

  const activeWs = within ? room : workspaces.find((w) => w.id === activeWsId);
  const activeProjectId = activeWs?.projectLink?.projectId;

  const remote = request !== null;
  // An intermediate response can arrive while the next request is debouncing.
  // Keep the last displayed page until a response matches the committed query.
  const results = useServerSelector(
    (s) => s.searchResults,
    (previous, next) => previous === next || (remote && next.query !== request),
  );

  const inFlight = useRef(false);
  useEffect(() => {
    if (!remote) return;
    return () => {
      if (inFlight.current && client.getState().connected) client.searchServer("");
      inFlight.current = false;
    };
  }, [client, remote]);

  useEffect(() => {
    setLoadingMoreOffset(null);
    if (!connected || !snapshotReady || request === null) return;

    const timer = setTimeout(() => {
      const sent = client.searchServer(request, within, wantFiles, activeProjectId);
      if (sent) inFlight.current = true;
      if (sent && !started.current) {
        started.current = true;
        recordTelemetry("search.start");
      }
    }, 150);
    // The next request supersedes the previous scan on the server.
    return () => clearTimeout(timer);
  }, [
    client,
    request,
    within,
    wantFiles,
    activeProjectId,
    connected,
    connectionEpoch,
    snapshotReady,
  ]);

  const rows: Row[] = [];
  const byProject = new Map(projects.map((p) => [p.id, p]));
  const owner = (w: Workspace) => w.projectLink && byProject.get(w.projectLink.projectId);
  const archivedAt = (w: Workspace) => w.archivedAt ?? owner(w)?.archivedAt;
  const home = !picker && !within && !query && !category;
  const { order, activeAsides, switchRank } = useQuickSwitch(
    home,
    workspaces,
    activeWsId,
    needs,
    archivedAt,
  );
  const addSession = (group: string, session: Workspace) =>
    rows.push({ group, key: session.id, session });
  const choosingProject =
    picker === "project" ||
    (!picker && !within && !actionMode && query.startsWith("@") && !scope?.prefix);
  const authorMatch =
    !picker && !category && !unavailable ? /(?:^|\s)from:([^\s"]*)$/i.exec(typed) : null;
  const choosingAuthor = authorMatch !== null;
  // Message deltas replace Workspace objects. Match only a projection of
  // searchable fields, then attach the live workspace for display and Peek.
  const candidates = useServerSelector(
    (s) => s.workspaces.map((ws) => ({ id: ws.id, fields: sessionFields(ws, owner(ws)?.name) })),
    (a, b) =>
      a.length === b.length &&
      a.every(({ id, fields }, i) => id === b[i].id && shallowEqual(fields, b[i].fields)),
  );
  const findSessions =
    picker === "session" || (!picker && !within && !home && (!category || category === "Archived"));
  const sessionScores = useMemo(() => {
    const scores = new Map<string, number>();
    if (findSessions) {
      const parsed = picker ? parseSearchQuery(filter) : parsedTerm;
      for (const { id, fields } of candidates) {
        const score = scoreLocalQuery(parsed, fields);
        if (score !== null) scores.set(id, score);
      }
    }
    return scores;
  }, [findSessions, candidates, picker, filter, parsedTerm]);
  const boardRows = useMemo(() => {
    if (!scope || picker || (category !== "Issues" && (category || !term))) return [];
    const matches: Row[] = [];
    for (const project of scope.projects) {
      for (const { target, text, score } of searchBoard(
        project,
        issues[project.id] ?? [],
        parsedTerm,
      )) {
        matches.push({
          group: target.kind === "objective" ? "Objectives" : "Issues",
          score,
          key: JSON.stringify([project.id, target.kind, target.moduleId, target.id]),
          target,
          text,
          projectId: project.id,
          projectName: project.name,
        });
      }
    }
    return matches.sort(
      (a, b) =>
        Number(a.group === "Objectives") - Number(b.group === "Objectives") || byScore(a, b),
    );
  }, [scope, picker, category, term, issues, parsedTerm]);
  if (picker === "agent") {
    for (const agent of room?.agents ?? []) {
      const score = fuzzyScore(filter, [agent.name, agent.model]);
      if (score !== null) rows.push({ group: "Authors", score, agent, key: agent.id });
    }
    rows.sort(byScore);
  } else if (home) {
    const byId = new Map(workspaces.map((w) => [w.id, w]));
    for (const [id, group] of order ?? []) {
      const ws = byId.get(id);
      if (!ws || ws.id === activeWsId || archivedAt(ws) != null) continue;
      addSession(group, ws);
    }
  } else if (findSessions) {
    for (const ws of workspaces) {
      if (scope && !scope.includesSession(ws.projectLink?.projectId)) continue;
      const past = archivedAt(ws) != null;
      if (category === "Archived" && !past) continue;
      if (!category && !picker && past) continue;
      const score = sessionScores.get(ws.id);
      if (score === undefined) continue;
      const group =
        picker && ws.id === activeWsId ? "This session" : past ? "Archived" : "Sessions";
      rows.push({ group, key: ws.id, session: ws, score });
    }
    rows.sort(
      (a, b) =>
        Number(b.group === "This session") - Number(a.group === "This session") ||
        Number(a.group === "Archived") - Number(b.group === "Archived") ||
        byScore(a, b) ||
        ((picker ? filter : term)
          ? (switchRank.get(b.key) ?? 0) - (switchRank.get(a.key) ?? 0)
          : 0) ||
        ("session" in a && "session" in b
          ? a.group === "Archived"
            ? archivedAt(b.session)! - archivedAt(a.session)!
            : (b.session.lastMessageAt ?? b.session.createdAt) -
              (a.session.lastMessageAt ?? a.session.createdAt)
          : 0),
    );
  }
  rows.push(...boardRows);
  const showActions =
    !picker &&
    !within &&
    !prefix &&
    (actionMode || (!category && !!term && !choosingProject && !choosingAuthor));
  const actionRows = useMemo(() => {
    if (!showActions) return [];
    const matches: Row[] = [];
    for (const action of actions) {
      const score = scoreLocalQuery(parsedTerm, [action.label, ...action.aliases]);
      if (score !== null && (actionMode || score >= 900))
        matches.push({ group: "Actions", key: "action/" + action.id, action, score });
    }
    return matches.sort(byScore);
  }, [actions, parsedTerm, actionMode, showActions]);
  rows.push(...actionRows);
  if (choosingProject) {
    const text = picker ? filter : query.slice(1);
    const suggestions: Row[] = [];
    for (const p of projects) {
      const score = fuzzyScore(text, [p.name]);
      if (score === null) continue;
      suggestions.push({
        score,
        group: "Projects",
        key: "project:" + p.id,
        name: p.name,
        root: p.root,
        scope: `@${p.id}`,
      });
    }
    const score = fuzzyScore(text, ["chats"]);
    if (category !== "Issues" && category !== "Files" && score !== null)
      suggestions.push({ score, group: "Projects", key: "chats", name: "chats", scope: "@chats" });
    // Folding removes @, so session hits may now share the typed project prefix.
    rows.unshift(...suggestions.sort(byScore));
  }
  let hasAuthorSuggestion = false;
  if (choosingAuthor) {
    const partial = authorMatch[1];
    const seen = new Map<
      string,
      { name: string; agent?: AgentInfo; subtitle?: string; active: boolean }
    >();
    const pool =
      within && room
        ? [room]
        : workspaces.filter((ws) => !scope || scope.includesSession(ws.projectLink?.projectId));
    for (const ws of pool) {
      const isActive = ws.id === activeWsId;
      for (const ag of ws.agents) {
        const key = ag.name.toLowerCase();
        const prev = seen.get(key);
        if (!prev || (isActive && !prev.active)) {
          seen.set(key, { name: ag.name, agent: ag, subtitle: ag.model, active: isActive });
        }
      }
    }
    if (!seen.has("user")) {
      seen.set("user", { name: "user", subtitle: "Your messages", active: false });
    }
    const suggestions: Row[] = [];
    for (const entry of seen.values()) {
      const score = fuzzyScore(partial, [entry.name]);
      if (score === null) continue;
      suggestions.push({
        score: score + (entry.active ? 5 : 0),
        group: "Authors",
        key: "from:" + entry.name.toLowerCase(),
        fromAuthor: entry.name,
        authorAgent: entry.agent,
        subtitle: entry.subtitle,
      });
    }
    if (suggestions.length > 0) {
      hasAuthorSuggestion = true;
      rows.unshift(...suggestions.sort(byScore));
    }
  }
  // Legacy servers omit `results.files` and return all hit kinds in one batch.
  const compatible =
    (results.files === undefined || results.files === wantFiles) &&
    results.scope?.workspaceId === within?.workspaceId &&
    results.scope?.agentId === within?.agentId;
  const waiting = remote && (!compatible || results.query !== request);
  const stale = waiting || composing;
  const remoteTerm = waiting
    ? results.scope
      ? results.query
      : parsePaletteQuery(results.query, projects).query
    : term;
  const localCount = rows.length;
  const messageHits = new Map<string, Set<string>>();
  if (remote && compatible) {
    const previous = waiting ? parseSearchQuery(remoteTerm) : parsedTerm;
    const seen = new Set<string>();
    const grouped = new Map<string, Row[]>();
    for (const hit of results.hits) {
      const isRepoHit = hit.kind === "file" || hit.kind === "code";
      if (wantFiles ? !isRepoHit : isRepoHit) continue;
      if (isRepoHit && previous.authors.length > 0) continue;
      if (
        previous.excludes.length > 0 &&
        excludesMatch(`${hit.path ?? ""} ${hit.snippet}`, previous.excludes)
      )
        continue;
      const group = groups[hit.kind ?? "said"];
      if (!stale && group === groups.said) {
        const ids = messageHits.get(hit.workspaceId) ?? new Set<string>();
        ids.add(hit.messageId);
        messageHits.set(hit.workspaceId, ids);
      }
      const key = JSON.stringify([
        group,
        hit.workspaceId,
        hit.messageId,
        hit.projectId,
        hit.targetId,
        hit.path,
        hit.line,
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      const matches = grouped.get(group) ?? [];
      const fileScore =
        hit.kind === "file" && hit.path ? scoreFileClauses(hit.path, previous.clauses) : 0;
      matches.push({
        group,
        key,
        hit,
        ...(isRepoHit && { score: fileScore }),
      });
      grouped.set(group, matches);
    }
    const projectBoost = (row: Row) =>
      activeProjectId && "hit" in row && row.hit.projectId === activeProjectId ? 1 : 0;
    for (const group of GROUP_ORDER) {
      const matches = grouped.get(group);
      if (!matches) continue;
      if (group === "Files" || group === "Code") {
        matches.sort(
          (a, b) =>
            projectBoost(b) - projectBoost(a) ||
            byScore(a, b) ||
            ("hit" in a && "hit" in b ? (a.hit.path?.length ?? 0) - (b.hit.path?.length ?? 0) : 0),
        );
      }
      rows.push(...matches);
    }
  }
  if (!category && !within && !picker && term && !choosingProject && !choosingAuthor && !stale)
    rankAll(rows, activeProjectId, now);
  const currentOffset = results.offset ?? 0;
  const nextOffset = currentOffset + (wantFiles ? SEARCH_FILES_PAGE_SIZE : SEARCH_PAGE_SIZE);
  const loadingMore =
    loadingMoreOffset !== null && !waiting && currentOffset < loadingMoreOffset && connected;
  const legacyCapped =
    request !== null &&
    !waiting &&
    results.files === undefined &&
    results.more === undefined &&
    !wantFiles &&
    results.hits.filter((h) => (h.kind ?? "said") === "said").length >= SEARCH_PAGE_SIZE;
  const hasMoreResults =
    request !== null && !waiting && results.more === true && Number.isSafeInteger(nextOffset);
  const resultCount = rows.length;
  if (hasMoreResults) {
    rows.push({ group: "More", key: "__load_more__", loadMore: true });
  }
  const index = selected
    ? rows.findIndex((row) => row.key === selected)
    : rows.findIndex((row) => !waiting || !("hit" in row));
  const currentRow = rows[index];
  const compact = useMedia("(max-height: 500px)");
  const wide = useMedia("(min-width: 960px) and (min-height: 501px)");
  const [settledPreviewKey, setSettledPreviewKey] = useState<string | undefined>();
  const activeKey = currentRow?.key;
  useEffect(() => {
    if (wide || !touchDriven.current) {
      setSettledPreviewKey(activeKey);
      return;
    }
    const timer = setTimeout(() => {
      touchDriven.current = false;
      setSettledPreviewKey(activeKey);
    }, 120);
    return () => clearTimeout(timer);
  }, [activeKey, wide]);
  const previewRow =
    !wide && settledPreviewKey
      ? (rows.find((row) => row.key === settledPreviewKey) ?? currentRow)
      : currentRow;
  const preloadRow = wide ? currentRow : previewRow;
  const preloadSessionId =
    preloadRow && "session" in preloadRow ? preloadRow.session.id : undefined;
  const preloadHit = !stale && preloadRow && "hit" in preloadRow ? preloadRow.hit : undefined;
  const preloadMessageId =
    preloadHit &&
    !preloadHit.path &&
    preloadHit.kind !== "memory" &&
    preloadHit.kind !== "board" &&
    preloadHit.kind !== "note"
      ? preloadHit.messageId
      : undefined;
  const preloadHitWorkspace = preloadMessageId ? preloadHit?.workspaceId : undefined;
  useEffect(() => {
    if (!connected || !snapshotReady || showSyntax || picker) return;
    if (preloadSessionId) {
      const timer = setTimeout(() => client.preloadTail(preloadSessionId), 70);
      return () => clearTimeout(timer);
    }
    if (preloadHitWorkspace && preloadMessageId) {
      const timer = setTimeout(
        () => client.preloadAround(preloadHitWorkspace, preloadMessageId),
        80,
      );
      return () => clearTimeout(timer);
    }
  }, [
    client,
    connected,
    snapshotReady,
    connectionEpoch,
    showSyntax,
    picker,
    preloadSessionId,
    preloadHitWorkspace,
    preloadMessageId,
  ]);
  const usageAction = actions.find((a) => a.id === "usage/app");
  const statusFor = (row: Row | undefined) =>
    row && "action" in row && row.action === usageAction
      ? /^(quota|额度)$/i.test(term)
        ? ("quota" as const)
        : ("usage" as const)
      : undefined;
  const status = statusFor(currentRow);
  const previewStatus = statusFor(previewRow);
  const reader =
    wide &&
    !showSyntax &&
    !picker &&
    currentRow &&
    !("loadMore" in currentRow || "fromAuthor" in currentRow || ("hit" in currentRow && stale));
  const previewSession =
    !wide &&
    !compact &&
    !showSyntax &&
    previewRow &&
    "session" in previewRow &&
    previewRow.session.agents.length > 0;
  const previewCompact =
    !wide &&
    !compact &&
    !showSyntax &&
    !picker &&
    !previewSession &&
    previewRow &&
    !(
      "loadMore" in previewRow ||
      "fromAuthor" in previewRow ||
      "agent" in previewRow ||
      ("hit" in previewRow && stale)
    );
  const preview = Boolean(previewSession || previewCompact);
  const mobileTouchPreview = !wide && !compact && !picker && !showSyntax;
  const [readyKey, setReadyKey] = useState<string>();
  // Reader initializes synchronously from this cache. A post-commit clear
  // would already have supplied the previous socket's data to a held row.
  const cache = useMemo(
    () => ({ epoch: connectionEpoch, messages: new Map<string, import("./Reader").Exchange>() }),
    [connectionEpoch],
  );
  const readerKey = JSON.stringify([cache.epoch, connected, currentRow?.key, term]);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(
    () => () => clearTimeout(hoverTimer.current),
    [query, category, picker, selected, wide, results],
  );
  const { trackChoice, previewElement, beginQuery } = useSearchTelemetry({
    openedAt: initial.openedAt,
    mode: picker ? "pick-" + picker : within ? "in-session" : home ? "home" : (category ?? "All"),
    query: picker ? filter : value,
    scope: within
      ? [room?.name ?? within.workspaceId, author?.name].filter(Boolean).join(" · ")
      : prefix || undefined,
    origin: within ? workspaces.find((w) => w.id === activeWsId)?.name : activeWs?.name,
    pending: waiting,
    composing,
    count: waiting ? localCount : resultCount,
    previewRank: preview || (reader && readyKey === readerKey) ? index + 1 : undefined,
    previewKey: readerKey,
    result: (i) => searchResult(rows[i], i),
  });
  const active = currentRow ? `${list}-${index}` : undefined;
  const selectedKey = currentRow?.key;
  useLayoutEffect(() => {
    if (!waiting && !selected && selectedKey) setSelected(selectedKey);
  }, [selected, selectedKey, waiting]);
  useEffect(() => {
    if (scrollSelected.current) {
      scrollSelected.current = false;
      return;
    }
    if (!index) document.getElementById(list)?.scrollTo?.(0, 0);
    else if (active) document.getElementById(active)?.scrollIntoView?.({ block: "nearest" });
  }, [active, query, filter, picker, list, index, category]);

  function selectFromTouch(key: string, immediate = false) {
    if (immediate) {
      if (key !== activeKey) {
        scrollSelected.current = true;
        touchDriven.current = false;
        setSelected(key);
      }
      setSettledPreviewKey(key);
      return;
    }
    if (key === activeKey) return;
    scrollSelected.current = true;
    touchDriven.current = true;
    setSelected(key);
  }
  const onTouchSelect = useEffectEvent(selectFromTouch);
  const flushTouchPreview = useEffectEvent(() => {
    touchDriven.current = false;
    setSettledPreviewKey(activeKey);
  });

  function pickRowAtY(el: HTMLDivElement, y: number): string | undefined {
    const options = el.querySelectorAll<HTMLElement>('[role="option"][data-row-key]');
    let bestKey: string | undefined;
    let bestDist = Infinity;
    for (const opt of options) {
      const r = opt.getBoundingClientRect();
      if (r.height <= 0) continue;
      if (y >= r.top && y <= r.bottom) return opt.dataset.rowKey;
      const dist = Math.abs(y - (r.top + r.bottom) / 2);
      if (dist < bestDist) {
        bestDist = dist;
        bestKey = opt.dataset.rowKey;
      }
    }
    return bestKey;
  }

  function handleListScroll() {
    if (!mobileTouchPreview || scrollRaf.current || scrub.current?.mode === "scrub") return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = 0;
      const el = listRef.current;
      if (!el) return;
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll <= 4) return;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = Math.min(1, Math.max(0, el.scrollTop / maxScroll));
      const inset = Math.min(28, rect.height / 4);
      const anchorY = rect.top + inset + ratio * Math.max(0, rect.height - inset * 2);
      const key = pickRowAtY(el, anchorY);
      if (key) selectFromTouch(key);
    });
  }

  useEffect(() => () => cancelAnimationFrame(scrollRaf.current), []);

  // Mobile gesture split:
  // - Quick tap (< 180ms): opens directly via onClick.
  // - Rest finger (>= 180ms on any row): immediately previews that row and enters
  //   scrub mode so sliding without lifting inspects neighbors; lifting won't open.
  // - Fast flick on a scrollable list: native momentum scroll + scroll-to-preview.
  // - Slide on a short non-scrollable list: enters scrub mode immediately.
  useEffect(() => {
    const el = listRef.current;
    if (!el || !mobileTouchPreview) return;
    const HOLD_PREVIEW_MS = 180;
    const MOVE_THRESHOLD_PX = 8;

    const clearScrub = () => {
      if (scrub.current?.holdTimer) clearTimeout(scrub.current.holdTimer);
      delete el.dataset.scrubbing;
      scrub.current = null;
    };

    const onTouchStart = (e: TouchEvent) => {
      clearScrub();
      suppressClickUntil.current = 0;
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      const state: NonNullable<typeof scrub.current> = {
        startX: touch.clientX,
        startY: touch.clientY,
        mode: "idle",
      };
      state.holdTimer = setTimeout(() => {
        if (scrub.current !== state || state.mode !== "idle") return;
        state.mode = "scrub";
        state.holdTimer = undefined;
        el.dataset.scrubbing = "true";
        suppressClickUntil.current = Date.now() + 450;
        const key = pickRowAtY(el, state.startY);
        if (key) onTouchSelect(key, true);
        try {
          navigator.vibrate?.(10);
        } catch {}
      }, HOLD_PREVIEW_MS);
      scrub.current = state;
    };

    const onTouchMove = (e: TouchEvent) => {
      const state = scrub.current;
      if (!state || e.touches.length !== 1) {
        clearScrub();
        return;
      }
      if (state.mode === "scroll") return;
      const touch = e.touches[0];
      const dx = Math.abs(touch.clientX - state.startX);
      const dy = Math.abs(touch.clientY - state.startY);
      if (state.mode === "idle") {
        if (dx <= MOVE_THRESHOLD_PX && dy <= MOVE_THRESHOLD_PX) return;
        if (state.holdTimer) {
          clearTimeout(state.holdTimer);
          state.holdTimer = undefined;
        }
        if (el.scrollHeight > el.clientHeight + 4) {
          state.mode = "scroll";
          return;
        }
        state.mode = "scrub";
        el.dataset.scrubbing = "true";
      }
      suppressClickUntil.current = Date.now() + 450;
      e.preventDefault();
      const key = pickRowAtY(el, touch.clientY);
      if (key) onTouchSelect(key, false);
    };

    const onTouchEnd = () => {
      const wasScrub = scrub.current?.mode === "scrub";
      clearScrub();
      if (wasScrub) {
        suppressClickUntil.current = Date.now() + 450;
        flushTouchPreview();
      }
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      clearScrub();
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [mobileTouchPreview]);

  const resumeKeys = useEffectEvent(() => {
    if (!rows.length) return;
    const target = rows[((initial.move % rows.length) + rows.length) % rows.length];
    // A buffered Enter may navigate, but must never invoke an unseen command.
    if (initial.enter && !("action" in target)) choose(target);
    else if (initial.move) setSelected(target.key);
  });
  const resumed = useRef(false);
  useLayoutEffect(() => {
    // A warm dialog owns initial focus and must first remember its opener.
    if (!initial.focused || resumed.current) return;
    resumed.current = true;
    input.current?.focus();
    resumeKeys();
  }, [initial]);

  const availableTabs: readonly (Category | undefined)[] =
    scope?.chats && category !== "Files" && category !== "Issues"
      ? [undefined, "Archived"]
      : [undefined, "Files", "Issues", "Archived", ...(!prefix ? ["Actions" as const] : [])];

  function change(text: string) {
    setValue(text);
    setSelected("");
  }
  function handleInputChange(nextTyped: string) {
    // Cancelling composition can emit both compositionend and input with the
    // unchanged value. Keep the selected destination, even if it disappeared.
    if (nextTyped === (picker ? filter : typed)) return;
    beginQuery();
    if (picker) {
      setSelected("");
      setFilter(nextTyped);
      return;
    }
    if (focusSearch && !within && !category) {
      const quick = matchQuickPrefix(nextTyped);
      if (quick?.kind === "picker") {
        setValue(prefix);
        setFilter(quick.rest);
        setPicker(quick.picker);
        setSelected("");
        return;
      }
      if (
        quick?.kind === "category" &&
        !(scope?.chats && (quick.category === "Files" || quick.category === "Issues"))
      ) {
        setCategory(quick.category);
        change(prefix + quick.rest);
        return;
      }
    }
    change(prefix + nextTyped);
  }
  function resetSelection() {
    setSelected("");
    if (focusSearch) input.current?.focus();
  }
  function pick(mode?: Picker) {
    setFilter("");
    setPicker(mode);
    resetSelection();
  }
  function selectTab(next: Category | undefined) {
    if (next !== category) beginQuery();
    setCategory(next);
    resetSelection();
  }
  function cycleTab(delta: 1 | -1) {
    const pos = availableTabs.indexOf(category);
    const next = availableTabs[(pos + delta + availableTabs.length) % availableTabs.length];
    selectTab(next);
  }
  function drillIntoSession(session: Workspace) {
    setCategory(undefined);
    setWithin({ workspaceId: session.id });
    setValue("");
    pick();
  }
  function groupTitle(group: string) {
    if (!home || !["Active", "Needs you", "Unread"].includes(group)) return group;
    const changed = rows.some(
      (row) =>
        row.group === group &&
        "session" in row &&
        (group === "Unread"
          ? !row.session.unread
          : group === "Active"
            ? workspaceStatus(row.session, activeAsides.has(row.key)) === "idle"
            : !needs.some((n) => n.id === row.key)),
    );
    return changed ? "Sessions" : group;
  }
  function clearScope() {
    setWithin(within?.agentId ? { workspaceId: within.workspaceId } : undefined);
    pick();
  }
  function readerEligible(row: Row) {
    return (
      wide &&
      !picker &&
      !showSyntax &&
      ("hit" in row ? !stale : "session" in row || "target" in row || "action" in row)
    );
  }
  function choose(row: Row, via: SearchDetail["via"] = "keyboard") {
    if (stale && ("hit" in row || "loadMore" in row)) return;
    const track = (closes = false) => trackChoice(via, rows.indexOf(row), closes);
    if ("agent" in row) {
      if (!room) return;
      track();
      setWithin({ workspaceId: room.id, agentId: row.agent.id });
      return pick();
    }
    if ("session" in row && picker) {
      track();
      setCategory(undefined);
      setWithin({ workspaceId: row.session.id });
      setValue(term);
      return pick();
    }
    if ("scope" in row) {
      track();
      const keep = picker ? term : "";
      setValue(`${row.scope} ${keep}`);
      return pick();
    }
    if ("fromAuthor" in row) {
      track();
      const token = /\s/.test(row.fromAuthor)
        ? `from:"${row.fromAuthor}"`
        : `from:${row.fromAuthor}`;
      const nextTyped = typed.replace(/(^|\s)from:[^\s"]*$/i, `$1${token} `);
      change(prefix + nextTyped);
      resetSelection();
      return;
    }
    if ("loadMore" in row) {
      if (loadingMore || !hasMoreResults || request === null || !connected || !snapshotReady)
        return;
      track();
      if (client.searchServer(request, within, wantFiles, activeProjectId, nextOffset))
        setLoadingMoreOffset(nextOffset);
      return;
    }
    track(true);
    onClose();
    if ("action" in row) return row.action.run();
    if ("target" in row) return onBoard(row.projectId, row.target);
    if ("session" in row) {
      const need = needs.find((n) => n.id === row.session.id);
      if (need) onOpenNeed?.(need, "palette");
      return onPeek(row.session.id);
    }
    const { workspaceId, path, line, kind, projectId, targetId, messageId } = row.hit;
    if (kind === "memory") return actions.find((a) => a.id.startsWith("context/"))?.run();
    if (path && (kind === "file" || kind === "code")) return onFile(workspaceId, path, line);
    if (projectId && (kind === "board" || kind === "note"))
      return onBoard(projectId, targetId ? { kind, id: targetId } : undefined);
    onJump(workspaceId, messageId, term);
  }

  const canDrillSession = !picker && !within && !!currentRow && "session" in currentRow;
  const simpleToken = (s: string | undefined, max: number) =>
    s && !/\s/.test(s) && s.length <= max ? s : undefined;
  const sampleProject =
    simpleToken(activeProjectId ? byProject.get(activeProjectId)?.name : undefined, 14) ??
    projects.map((p) => simpleToken(p.name, 14)).find(Boolean) ??
    "project";
  const sampleAuthor =
    simpleToken((activeWs?.agents.find((a) => a.isDefault) ?? activeWs?.agents[0])?.name, 12) ??
    "agent";

  const placeholder = picker
    ? `Find a${picker === "agent" ? "n" : ""} ${picker}…`
    : within
      ? "Search messages…"
      : category === "Actions"
        ? "Find an action…"
        : category === "Files"
          ? "Files & code…"
          : category === "Issues"
            ? "Issues & objectives…"
            : category === "Archived"
              ? "Search archived sessions…"
              : "Search…";
  const enterLabel =
    currentRow &&
    ("action" in currentRow
      ? "Run"
      : "scope" in currentRow || "fromAuthor" in currentRow
        ? "Filter"
        : "loadMore" in currentRow
          ? loadingMore
            ? null
            : "Show more"
          : picker
            ? "Select"
            : "Open");

  return (
    <>
      <div className="palette-input">
        <Icon name="search" />
        {!picker && prefix && (
          <button
            type="button"
            className="palette-scope"
            aria-label="Clear scope"
            title="Clear scope"
            onClick={() => {
              setValue(typed);
              resetSelection();
            }}
          >
            <span className="clip">@{scope?.projects[0]?.name ?? "chats"}</span>
            <Icon name="close" />
          </button>
        )}
        <input
          ref={input}
          className="ui-input-bare"
          data-dialog-focus
          role="combobox"
          aria-label="Sessions, files, code…"
          placeholder={placeholder}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="search"
          aria-expanded="true"
          aria-controls={list}
          aria-activedescendant={active}
          value={composition ?? (picker ? filter : typed)}
          onChange={(e) => {
            if (composing || (e.nativeEvent as InputEvent).isComposing)
              setComposition(e.target.value);
            else handleInputChange(e.target.value);
          }}
          onCompositionStart={(e) => setComposition(e.currentTarget.value)}
          onCompositionEnd={(e) => {
            compositionEnd.current = e.timeStamp;
            setComposition(undefined);
            handleInputChange(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (isImeKeyEvent(e, composing, compositionEnd.current)) return;
            if ((e.ctrlKey && !e.metaKey && !e.altKey && e.key === "/") || e.key === "F1") {
              e.preventDefault();
              setShowSyntax((s) => !s);
              return;
            }
            if (e.key === "Tab") {
              if (
                ((picker || choosingProject) && currentRow) ||
                (hasAuthorSuggestion && currentRow && "fromAuthor" in currentRow)
              ) {
                e.preventDefault();
                choose(currentRow);
                return;
              }
              if (within) {
                if (room && room.agents.length > 1) {
                  e.preventDefault();
                  pick("agent");
                }
                // Otherwise let Tab move focus to the session/clear filter controls.
                return;
              }
              e.preventDefault();
              cycleTab(e.shiftKey ? -1 : 1);
              return;
            }
            if (
              e.key === "ArrowRight" &&
              canDrillSession &&
              currentRow &&
              "session" in currentRow &&
              e.currentTarget.selectionStart === e.currentTarget.value.length &&
              e.currentTarget.selectionEnd === e.currentTarget.value.length
            ) {
              e.preventDefault();
              trackChoice("shortcut", index, false);
              drillIntoSession(currentRow.session);
              return;
            }
            if (e.key === "Backspace" && picker && !filter) {
              e.preventDefault();
              return pick();
            }
            if (e.key === "Backspace" && !picker && within && !typed) {
              e.preventDefault();
              return clearScope();
            }
            if (e.key === "Backspace" && !picker && !within && category && !typed) {
              e.preventDefault();
              return selectTab(undefined);
            }
            if (e.key === "Backspace" && !picker && prefix && !typed) {
              e.preventDefault();
              return change("");
            }
            if (!rows.length) return;
            if (e.key === "Enter") {
              e.preventDefault();
              if (currentRow) choose(currentRow);
            } else if (
              e.key === "ArrowDown" ||
              e.key === "ArrowUp" ||
              (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "n" || e.key === "p"))
            ) {
              e.preventDefault();
              const down = e.key === "ArrowDown" || e.key === "n";
              setSelected(
                rows[
                  ((index < 0 && !down ? 0 : index) + (down ? 1 : -1) + rows.length) % rows.length
                ].key,
              );
            }
          }}
        />
        <button
          type="button"
          className="palette-close"
          aria-label={picker ? "Close picker" : "Close palette"}
          title={picker ? "Close picker" : "Close palette"}
          onClick={picker ? () => pick() : onClose}
        >
          <kbd>Esc</kbd>
          <Icon name="close" />
        </button>
      </div>
      <div className="palette-filters">
        {picker ? (
          <button type="button" className="btn-inline btn-quiet" onClick={() => pick()}>
            <Icon name="arrowLeft" />
            Back
          </button>
        ) : (
          <>
            {!within && (
              <div className="palette-tabs" role="group" aria-label="Search category">
                {availableTabs.map((tab) => {
                  const tabLabel = tab ?? "All";
                  return (
                    <button
                      type="button"
                      key={tabLabel}
                      className="btn-inline btn-quiet palette-tab"
                      aria-pressed={category === tab}
                      onClick={() => selectTab(tab)}
                    >
                      {tabLabel}
                    </button>
                  );
                })}
              </div>
            )}
            {!within && !prefix && category !== "Actions" && (
              <button
                type="button"
                className="btn-inline btn-quiet"
                onClick={() => pick("project")}
              >
                Project <Icon name="chevronDown" />
              </button>
            )}
            {category !== "Actions" && (
              <button
                type="button"
                className="btn-inline btn-quiet"
                aria-label="Choose session"
                title={room?.name ?? "Search in a session"}
                onClick={() => pick("session")}
              >
                {within ? (
                  <span className="clip">{room?.name ?? "Session unavailable"}</span>
                ) : (
                  "In session"
                )}
                <Icon name="chevronDown" />
              </button>
            )}
            {within && room && (room.agents.length > 1 || within.agentId) && (
              <button
                type="button"
                className="btn-inline"
                aria-label="Choose author"
                title={author?.name ?? "Filter by agent"}
                onClick={() => pick("agent")}
              >
                {author && <AgentAvatar agent={author} size={16} inline />}
                <span className="clip">
                  {author?.name ?? (within.agentId ? "Former agent" : "Agent")}
                </span>
                <Icon name="chevronDown" />
              </button>
            )}
            {within && (
              <button
                type="button"
                className="btn-inline icon-btn"
                aria-label={within.agentId ? "Clear author" : "Clear session"}
                title={within.agentId ? "Clear author" : "Clear session"}
                onClick={clearScope}
              >
                <Icon name="close" />
              </button>
            )}
          </>
        )}
        {!home && !stale && resultCount > 0 && (
          <span className="palette-count tnum">
            {resultCount}
            {(hasMoreResults || legacyCapped) && "+"}{" "}
            {resultCount === 1 && !hasMoreResults && !legacyCapped ? "result" : "results"}
          </span>
        )}
      </div>
      {scope?.prefix && !term && !category && !picker && !scope.chats && (
        <ProjectSummary ids={scope.projects.map((p) => p.id)} />
      )}
      {!wide && status && <InlineStatus kind={status} />}
      <div className={wide ? "palette-split" : "palette-stack"}>
        <div
          ref={listRef}
          id={list}
          role="listbox"
          aria-label="Results"
          className="palette-list"
          onScroll={handleListScroll}
        >
          {rows.map((row, i) => (
            <Fragment key={row.key}>
              {!("loadMore" in row) && rows[i - 1]?.group !== row.group && (
                <div role="presentation" className="palette-group">
                  {groupTitle(row.group)}
                </div>
              )}
              <div
                id={`${list}-${i}`}
                data-row-key={"loadMore" in row ? undefined : row.key}
                className={
                  "loadMore" in row
                    ? "palette-row palette-load-more"
                    : home
                      ? "palette-row palette-quick"
                      : "agent" in row
                        ? "palette-row palette-agent"
                        : "palette-row"
                }
                role="option"
                aria-description={"loadMore" in row || home ? undefined : row.group}
                aria-selected={i === index}
                aria-disabled={(("hit" in row || "loadMore" in row) && stale) || undefined}
                aria-busy={"loadMore" in row ? loadingMore : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onPointerMove={(e) => {
                  if (e.pointerType !== "mouse" || i === index) return;
                  // Moving diagonally to the reader crosses other rows. Only
                  // select on a resting pointer so Copy keeps its target.
                  clearTimeout(hoverTimer.current);
                  if (readerEligible(row)) {
                    hoverTimer.current = setTimeout(() => setSelected(row.key), 120);
                  } else if ("session" in row) setSelected(row.key);
                }}
                onPointerLeave={() => clearTimeout(hoverTimer.current)}
                onClick={() => {
                  clearTimeout(hoverTimer.current);
                  if (Date.now() < suppressClickUntil.current) {
                    suppressClickUntil.current = 0;
                    return;
                  }
                  if (readerEligible(row)) setSelected(row.key);
                  else choose(row, "row");
                }}
              >
                {"loadMore" in row ? (
                  <span className="palette-more-label">
                    {loadingMore ? (
                      <>
                        <span className="spinner" aria-hidden="true" />
                        Loading more…
                      </>
                    ) : (
                      "Show more"
                    )}
                  </span>
                ) : "session" in row && home ? (
                  <QuickRow
                    ws={row.session}
                    project={owner(row.session)?.name}
                    need={needs.find((n) => n.id === row.session.id)}
                    aside={activeAsides.has(row.session.id)}
                  />
                ) : "action" in row ? (
                  <>
                    <div className="palette-main">
                      <strong>{row.action.label}</strong>
                    </div>
                    {row.action.shortcut && (
                      <span>
                        <kbd>{row.action.shortcut}</kbd>
                      </span>
                    )}
                  </>
                ) : "target" in row ? (
                  <>
                    <div className="palette-main">
                      <strong>
                        <span className="palette-project clip">{row.projectName}</span>
                        <span className="clip">{row.target.id}</span>
                      </strong>
                      <span className="palette-hit">{row.text}</span>
                    </div>
                  </>
                ) : "agent" in row ? (
                  <>
                    <AgentAvatar agent={row.agent} size={22} inline />
                    <strong className="clip">{row.agent.name}</strong>
                    <span className="clip">{row.agent.model}</span>
                  </>
                ) : "hit" in row ? (
                  <Hit hit={row.hit} term={remoteTerm} scoped={!!within} />
                ) : "scope" in row ? (
                  <>
                    <div className="palette-main">
                      <strong>
                        <span className="clip">@{row.name}</span>
                      </strong>
                      {row.root && <small className="clip">{row.root}</small>}
                    </div>
                  </>
                ) : "fromAuthor" in row ? (
                  <>
                    {row.authorAgent && (
                      <span className="palette-author">
                        <AgentAvatar agent={row.authorAgent} size={22} inline />
                      </span>
                    )}
                    <div className="palette-main">
                      <strong>
                        <span className="clip">from:{row.fromAuthor}</span>
                      </strong>
                      {row.subtitle && <small className="clip">{row.subtitle}</small>}
                    </div>
                  </>
                ) : (
                  <SessionRow
                    ws={row.session}
                    project={owner(row.session)?.name}
                    showIdentity={messageHits.has(row.session.id) || !!(picker ? filter : term)}
                  />
                )}
              </div>
            </Fragment>
          ))}
          {(waiting || !rows.length) && (
            <div className="palette-group" role="status">
              {!picker && unavailable
                ? room
                  ? "Session search requires the updated server."
                  : "Session unavailable"
                : waiting
                  ? connected
                    ? "Searching…"
                    : "Offline"
                  : category === "Files" && !term && !picker
                    ? "Try config.ts or router.ts:42"
                    : home
                      ? "No other sessions"
                      : "No results"}
            </div>
          )}
        </div>
        {reader && (
          <div
            ref={previewElement}
            className="palette-reader"
            role="region"
            aria-label="Result preview"
          >
            <LazyOverlay
              loader={loadReader}
              contentKey={readerKey}
              properties={{
                row: currentRow,
                status,
                term,
                cache: cache.messages,
                activeWsId,
                renderPreview,
                open: () => choose(currentRow, "peek"),
                ready: () => setReadyKey(readerKey),
                copied: () => trackChoice("copy", index, false),
                quote: (value) => {
                  if (!onQuote(value)) return false;
                  trackChoice("quote", index);
                  onClose();
                  return true;
                },
              }}
              loading="Loading…"
              error={(retry) => (
                <button className="btn-inline" onClick={retry}>
                  Retry preview
                </button>
              )}
            />
          </div>
        )}
      </div>
      {previewSession && previewRow && "session" in previewRow && (
        // Each selection gets its own Peek request budget, including after reconnect.
        <div
          key={`${connectionEpoch}:${previewRow.session.id}`}
          ref={previewElement}
          className="palette-peek"
          role="region"
          aria-label="Session preview"
        >
          {renderPreview(
            previewRow.session,
            () => choose(previewRow, "peek"),
            messageHits.get(previewRow.session.id) ?? new Set(),
          )}
        </div>
      )}
      {previewCompact && previewRow && (
        <div
          key={`${connectionEpoch}:${previewRow.key}`}
          ref={previewElement}
          className="palette-peek palette-peek-compact"
          role="region"
          aria-label="Result preview"
        >
          <MobilePeek
            row={previewRow}
            status={previewStatus}
            term={term}
            cache={cache.messages}
            open={() => choose(previewRow, "peek")}
          />
        </div>
      )}
      {showSyntax && (
        <div className="palette-syntax" role="region" aria-label="Search syntax examples">
          <span>
            <code>A B</code> / <code>A AND B</code>
          </span>
          <span>Both</span>
          <span>
            <code>A OR B</code>
          </span>
          <span>Either</span>
          <span>
            <code>"exact phrase"</code>
          </span>
          <span>Exact</span>
          <span>
            <code>-skip</code>
          </span>
          <span>Exclude</span>
          <span>
            <code>@{sampleProject}</code> <code>from:{sampleAuthor}</code>{" "}
          </span>
          <span>Scope</span>
          {focusSearch && !within && !category && (
            <>
              <span>
                <code>f config.ts</code> / <code>'config.ts</code>
              </span>
              <span>Files</span>
              <span>
                <code>s session</code>
              </span>
              <span>In session</span>
              <span>
                <code>i issue</code> / <code>a session</code>
              </span>
              <span>Issues / Archived</span>
            </>
          )}
        </div>
      )}
      <footer>
        {onWorkspaces && (
          <button
            type="button"
            className="btn-inline btn-quiet"
            onClick={() => {
              trackChoice("workspaces");
              onWorkspaces();
            }}
          >
            <Icon name="sidebar" /> Workspaces
          </button>
        )}
        {home && !focusSearch && usageAction && (
          <MobileStatus
            open={() => {
              trackChoice("usage");
              onClose();
              usageAction.run();
            }}
          />
        )}
        <span className="palette-keys">
          {!within && (
            <span className="palette-hint">
              <kbd>Tab</kbd>{" "}
              {picker || choosingProject || hasAuthorSuggestion ? "Complete" : "Switch"}
            </span>
          )}
          {canDrillSession && (
            <span className="palette-hint">
              <kbd>→</kbd> Search inside
            </span>
          )}
          {enterLabel && !(stale && ("hit" in currentRow || "loadMore" in currentRow)) && (
            <span className="palette-hint">
              <kbd>Enter</kbd> {enterLabel}
            </span>
          )}
        </span>
        <button
          type="button"
          className="btn-inline btn-quiet palette-syntax-toggle"
          aria-label="Search syntax"
          aria-expanded={showSyntax}
          title="Search syntax examples (Ctrl+/)"
          onClick={() => setShowSyntax((s) => !s)}
        >
          ?
        </button>
      </footer>
    </>
  );
}

function projectLabel(ws: Workspace, project?: string) {
  if (project === ws.name || (project && ws.name.startsWith(`${project} · `))) return;
  return project;
}

function SessionRow({
  ws,
  project,
  showIdentity,
}: {
  ws: Workspace;
  project?: string;
  showIdentity: boolean;
}) {
  const label = projectLabel(ws, project);
  const branch = ws.git?.branch;
  const agents = ws.agents.map((a) => a.name).join(", ");
  const identity = (
    <small className="clip">
      {branch && <code>{branch}</code>}
      {branch && agents && " · "}
      {agents || (!branch && ws.cwd)}
    </small>
  );
  return (
    <>
      <div className="palette-main">
        <strong title={ws.name}>
          {ws.projectLink?.role === "lead" && (
            <span role="img" aria-label="Lead">
              <Icon name="lead" />
            </span>
          )}
          {label && <span className="palette-project clip">{label}</span>}
          <span className="clip">{ws.name}</span>
          {!project && <span className="palette-origin">Chat</span>}
        </strong>
        {showIdentity ? identity : <SessionSummary ws={ws}>{identity}</SessionSummary>}
      </div>
      <span className="tnum">{formatRelative(ws.lastMessageAt ?? ws.createdAt)}</span>
    </>
  );
}

function QuickRow({
  ws,
  project,
  need,
  aside,
}: {
  ws: Workspace;
  project?: string;
  need?: Attention["items"][number];
  aside: boolean;
}) {
  const state = workspaceStatus(ws, aside);
  return (
    <>
      <span className="quick-icon">
        {need?.agents.length ? (
          <NeedsAvatars agents={need.agents} size={20} />
        ) : state !== "idle" ? (
          <span
            className="quick-dot"
            data-state={state}
            role="img"
            aria-label={
              state === "aside" ? "Active aside" : state === "waiting" ? "Waiting" : "Working"
            }
          />
        ) : (
          <Icon name="clock" />
        )}
      </span>
      <div className="palette-main">
        <strong className="clip" title={ws.name}>
          {ws.name}
        </strong>
        <SessionSummary ws={ws} />
      </div>
      {(!project || projectLabel(ws, project)) && (
        <small className="clip">{project ?? "Chats"}</small>
      )}
      {(() => {
        const label = reviewTagLabel(ws);
        if (!label) return null;
        const short =
          ws.reviewStatus?.state === "active"
            ? `Review ${ws.reviewStatus.round}/${ws.reviewStatus.maxRounds}`
            : label;
        return (
          <span className="review-tag" title={label}>
            {short}
          </span>
        );
      })()}
      {!!ws.unread && (
        <span role="img" className="attention-badge" aria-label={`${ws.unread} unread`}>
          {ws.unread}
        </span>
      )}
      {need && <NeedReasons reasons={need.reasons} />}
    </>
  );
}
