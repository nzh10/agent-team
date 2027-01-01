import {
  useEffectEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Markdown from "react-markdown";
import { remarkGfm } from "../chat/markdown";
import { indexIssues } from "../../../shared/board";
import { findTurnPrompt } from "../../../shared/peek-summary";
import { messageProse } from "../../../shared/reply-workflow";
import type { FileView } from "../../../shared/repo-files";
import type { QuotedComposerMessage } from "../composer/draftStore";
import type { SearchHit, Workspace } from "../domain/client";
import { useServerClient, useServerSelector } from "../state/serverContext";
import { copyText } from "../ui/copyText";
import { CopyButton } from "../ui/CopyButton";
import { formatFullDateTime, formatRelative } from "../ui/format";
import { Icon, type IconName } from "../ui/Icon";
import { workspaceStatus } from "../workspace/agents";
import type { Row } from "./rows";
import { SessionReader, type Exchange } from "./SessionReader";
import { markTerms, HighlightedText } from "./Snippet";
import { useStatusText } from "./status";
import "./reader.css";

export type { Exchange } from "./SessionReader";
interface Props {
  row: Row;
  status?: "quota" | "usage";
  term: string;
  cache: Map<string, Exchange>;
  activeWsId: string | null;
  renderPreview: (ws: Workspace, choose: () => void, hitIds: ReadonlySet<string>) => ReactNode;
  open: () => void;
  ready: () => void;
  copied: () => void;
  quote: (value: QuotedComposerMessage | string) => boolean;
}

function boardText(
  row: Extract<Row, { target: unknown }>,
  modules: import("../domain/client").IssueModules,
  objectives: import("../domain/client").Project["objectives"],
) {
  const { kind, id, moduleId } = row.target;
  if (kind === "objective") {
    const o = objectives.find((o) => o.id === id);
    if (o && !("error" in o))
      return [
        o.title + " · " + o.status,
        o.goal,
        o.context,
        o.notes,
        o.reason,
        o.tasks.map((t) => "- " + t.state + " · " + t.text).join("\n"),
        ...o.decisions.map((d) => d.question + "\n\n" + (d.outcome || "Pending decision")),
      ]
        .filter(Boolean)
        .join("\n\n");
  }
  if (kind === "issue") {
    const entry = indexIssues(modules).get(id);
    if (entry)
      return [
        entry.module.title,
        entry.group?.title,
        entry.issue.state,
        entry.issue.text,
        entry.group?.notes,
        entry.module.notes,
      ]
        .filter(Boolean)
        .join("\n\n");
  }
  const m = modules.find((m) => m.id === (moduleId ?? id));
  if (m && !("error" in m)) {
    const group = moduleId ? m.groups.find((g) => g.id === id) : m;
    if (group)
      return [
        group.title,
        group.notes,
        ...group.issues.map((i) => i.id + " · " + i.state + " · " + i.text),
      ].join("\n\n");
  }
  return row.text;
}

function fileUrl(hit: SearchHit) {
  if (hit.kind === "note" && hit.projectId && hit.targetId)
    return (
      "api/file?" +
      new URLSearchParams({
        project: hit.projectId,
        path: "notes/" + hit.targetId + ".md",
      }).toString()
    );
  if (hit.path)
    return (
      "api/file?" +
      new URLSearchParams({ ws: hit.workspaceId, path: hit.path, literal: "1" }).toString()
    );
}

function usePreview(
  hit: SearchHit | undefined,
  session: Workspace | undefined,
  skipSessionFetch: boolean,
  cache: Props["cache"],
) {
  const client = useServerClient();
  const url = hit && fileUrl(hit);
  const id =
    hit && (!hit.kind || hit.kind === "said" || hit.kind === "aside")
      ? hit.messageId
      : skipSessionFetch
        ? undefined
        : session?.lastExchange?.id;
  const ws = hit?.workspaceId ?? session?.id;
  const key = `${ws}\0${id}`;
  const requestKey = url ?? key;
  let local: Exchange | undefined;
  let localComplete = false;
  if (id && session?.messagesLoaded && !session.hasNewer) {
    const index = session.messages.findIndex((m) => m.id === id);
    const message = session.messages[index];
    if (message && message.detail !== "summary") {
      const prompt = message.kind === "agent" ? findTurnPrompt(session.messages, index) : undefined;
      local = { message, prompt };
      const expectsPrompt =
        session.lastExchange?.kind === "agent" &&
        session.lastExchange.id === id &&
        !!session.lastExchange.prompt;
      localComplete = !expectsPrompt || !!prompt || !session.hasMore;
    }
  }
  // A held session row can get a new latest message without remounting the Reader.
  const [result, setResult] = useState<{
    key: string;
    data: Exchange | FileView | null;
    retries: number;
  }>();
  const cached = id ? cache.get(key) : undefined;
  const currentResult = result?.key === requestKey ? result : undefined;
  const streamingRetry = !!(
    session &&
    !skipSessionFetch &&
    !cached &&
    currentResult?.data &&
    "message" in currentResult.data &&
    currentResult.data.message.status === "streaming" &&
    currentResult.retries < 3
  );
  const fetched = cached ?? currentResult?.data;
  const data = (localComplete ? local : fetched) ?? local;
  const needsRequest = (localComplete ? local : fetched) === undefined || streamingRetry;
  const delay = streamingRetry ? 1500 : session ? 140 : 100;
  const retries = currentResult?.retries ?? 0;
  useEffect(() => {
    if (!needsRequest || !ws || (!url && !id)) return;
    const controller = new AbortController();
    const receive = (data: Exchange | FileView | null, nextRetries = 0) => {
      if (!controller.signal.aborted) setResult({ key: requestKey, data, retries: nextRetries });
    };
    let cancel: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (url) {
        void fetch(url, { signal: controller.signal })
          .then(async (r) => (r.ok ? ((await r.json()) as FileView) : null))
          .then(receive, () => receive(null));
      } else if (id) {
        const hitCache = cache.get(key);
        if (hitCache) return receive(hitCache);
        if (!client.getState().connected) return receive(null);
        cancel = client.peekMessage(ws, id, (message, prompt) => {
          if (!message) return receive(null);
          const pair = { message, prompt };
          if (message.status !== "streaming") cache.set(key, pair);
          receive(pair, message.status === "streaming" ? retries + 1 : 0);
        });
      }
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
      cancel?.();
    };
  }, [client, cache, needsRequest, delay, id, key, requestKey, retries, url, ws]);
  return { data, loading: !session && !!(id || url) && data === undefined };
}

// Remounted on selection, query or connection change. Never load a transcript page to read a hit.
export default function Reader({
  row,
  status,
  term,
  activeWsId,
  cache,
  renderPreview,
  open,
  ready,
  copied,
  quote,
}: Props) {
  const statusText = useStatusText(status);
  const hit = "hit" in row ? row.hit : undefined;
  const session = "session" in row ? row.session : undefined;
  const activity = session ? workspaceStatus(session) : "idle";
  const showActivity = !!(
    session &&
    (activity !== "idle" || session.reviewAssignments?.length || session.pendingReviewItems?.length)
  );
  const { data, loading } = usePreview(hit, session, showActivity, cache);
  const sessionExchange = session && !showActivity && data && "message" in data ? data : undefined;
  const sessionProse = sessionExchange ? messageProse(sessionExchange.message) : undefined;
  const sessionReply = showActivity ? undefined : sessionProse || session?.lastPreview;
  const room = useServerSelector((s) => s.workspaces.find((w) => w.id === activeWsId));
  const source = useServerSelector((s) =>
    (hit?.kind === "aside" ? s.asides : s.workspaces).find((w) => w.id === hit?.workspaceId),
  );
  const projectId = "target" in row ? row.projectId : session?.projectLink?.projectId;
  const project = useServerSelector((s) => s.projects.find((p) => p.id === projectId));
  const issues = useServerSelector((s) => (projectId ? s.issues[projectId] : undefined));
  let title = row.group;
  let icon: IconName = "search";
  let body = "";
  let prefix: ReactNode;
  let messageQuote: QuotedComposerMessage | undefined;
  let code = false;
  const archived = session && (session.archivedAt ?? project?.archivedAt) != null;
  const sessionStatus = archived
    ? "Archived"
    : activity === "working"
      ? "Working"
      : activity === "waiting"
        ? "Waiting"
        : session?.hasTerminalFailure
          ? "Failed"
          : session?.awaitsUser
            ? "Waiting"
            : "Idle";
  if (session) {
    title = session.name;
    icon = archived
      ? "archive"
      : session.aside || !session.projectLink
        ? "aside"
        : session.projectLink.role === "lead"
          ? "lead"
          : "agents";
    body = session.cwd;
    if (sessionExchange) {
      const { message } = sessionExchange;
      const agent = session.agents.find((a) => a.id === message.agentId);
      messageQuote = {
        sources: [
          {
            workspaceId: session.id,
            messageId: message.id,
            agentId: message.agentId,
            from: message.from,
            content: sessionReply ?? "",
            agentName: agent?.name,
            agentAvatar: agent?.avatar,
            agentColor: agent?.color,
          },
        ],
      };
    }
  } else if ("target" in row) {
    icon = "board";
    title = row.projectName + " · " + row.target.id;
    body = boardText(row, issues ?? [], project?.objectives ?? []);
  } else if ("action" in row) {
    const a = row.action;
    icon = status === "quota" ? "stats" : status === "usage" ? "usage" : "bolt";
    title = status === "quota" ? "Quota" : a.label;
    body =
      statusText ?? [a.description, a.shortcut, room?.name, room?.cwd].filter(Boolean).join("\n\n");
  } else if ("scope" in row) {
    icon = "folder";
    title = row.name;
    body = row.root ?? row.name;
  } else if (hit) {
    icon =
      hit.kind === "memory"
        ? "memory"
        : hit.kind === "aside"
          ? "aside"
          : hit.path || hit.kind === "file" || hit.kind === "note"
            ? "files"
            : "search";
    title = [hit.workspaceName, hit.path ?? hit.targetId, hit.line && "Line " + hit.line]
      .filter(Boolean)
      .join(" · ");
    if ((hit.tier ?? 0) >= 3) title += " · Partial match";
    body = hit.snippet;
    if (hit.memory) {
      const card = hit.memory;
      title = "Memory · " + hit.targetId + " v" + card.version;
      body = [
        card.title,
        card.content,
        hit.projectId ? "Project · " + hit.projectId : "Global",
        card.scopeCondition && "Scope · " + card.scopeCondition,
        [card.track, card.durability, new Date(hit.timestamp).toLocaleDateString()]
          .filter(Boolean)
          .join(" · "),
      ]
        .filter(Boolean)
        .join("\n\n");
    } else if (data && "message" in data) {
      const { message: m, prompt } = data;
      const agent = source?.agents.find((a) => a.id === m.agentId);
      const aside = source?.aside;
      title += " · " + (m.kind === "user" ? "User" : (agent?.name ?? "Agent"));
      body = messageProse(m);
      if (prompt) prefix = <blockquote>{messageProse(prompt)}</blockquote>;
      // Only verified advisor replies can be rehydrated as Aside bundles.
      if (hit.kind !== "aside" || (aside && m.kind === "agent" && m.agentId)) {
        messageQuote = {
          sources: [
            {
              workspaceId: hit.workspaceId,
              messageId: m.id,
              agentId: m.agentId,
              from: m.from,
              content: body,
              agentName: agent?.name,
              agentAvatar: agent?.avatar,
              agentColor: agent?.color,
              contextMode: m.agentId ? aside?.advisors[m.agentId]?.contextMode : undefined,
            },
          ],
          ...(aside && {
            aside: {
              id: hit.workspaceId,
              parentWorkspaceId: aside.parentWorkspaceId,
              anchorMessageId: aside.anchorMessageId,
              anchorPreview: aside.anchor.content,
            },
          }),
        };
      }
    } else if (data?.kind === "text") {
      code = hit.kind !== "note";
      const line = hit.line ?? 1;
      body = code
        ? data.content
            .split("\n")
            .slice(Math.max(0, line - 7), line + 6)
            .join("\n") || hit.snippet
        : data.content;
    }
  }
  const content = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(0);
  const [count, setCount] = useState(0);
  const [failed, setFailed] = useState(false);
  const onReady = useEffectEvent(ready);
  const sessionMetaKey = session
    ? `${session.git?.branch ?? ""}\0${project?.name ?? ""}\0${session.agents.map((a) => `${a.name}:${a.model}`).join(",")}`
    : "";
  useLayoutEffect(() => {
    if (loading || !content.current || statusText?.startsWith("Loading")) return;
    onReady();
    const marks = content.current.querySelectorAll("mark");
    setCount(marks.length);
    const index = Math.min(cursor, Math.max(0, marks.length - 1));
    if (index !== cursor) setCursor(index);
    const current = marks[index];
    if (!current) return;
    current.classList.add("current");
    current.scrollIntoView({ block: "center" });
    return () => current.classList.remove("current");
  }, [
    loading,
    body,
    cursor,
    statusText,
    sessionReply,
    showActivity,
    term,
    sessionMetaKey,
    project?.objectives,
  ]);
  function selectedPassage() {
    const selection = window.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      content.current?.contains(selection.anchorNode) &&
      content.current.contains(selection.focusNode)
    )
      return selection.toString();
    return undefined;
  }
  function passage() {
    const explicit = selectedPassage();
    if (explicit) return explicit;
    const mark = content.current?.querySelector("mark.current");
    return (
      mark?.closest("pre,p,li,blockquote")?.textContent ||
      (!showActivity ? sessionReply : undefined) ||
      (session ? content.current?.innerText : undefined) ||
      body
    );
  }
  const disabled =
    loading ||
    !(
      body ||
      sessionReply ||
      sessionExchange?.prompt?.content ||
      (session?.lastExchange?.kind === "agent" && session.lastExchange.prompt?.text)
    );
  return (
    <>
      <header>
        <Icon name={icon} className="reader-header-icon" />
        <strong className="clip" title={title}>
          {title}
        </strong>
        {session && (
          <>
            <span className="reader-session-status" data-status={sessionStatus}>
              <span className="reader-status-dot" aria-hidden="true" />
              {sessionStatus}
            </span>
            {session.lastMessageAt != null && (
              <span className="reader-recency" title={formatFullDateTime(session.lastMessageAt)}>
                <Icon name="clock" />
                {formatRelative(session.lastMessageAt)}
              </span>
            )}
          </>
        )}
        {count > 1 && (
          <>
            <span className="tnum">
              {cursor + 1} / {count}
            </span>
            {([-1, 1] as const).map((d) => (
              <button
                key={d}
                className="btn-inline icon-btn"
                title={d < 0 ? "Previous match" : "Next match"}
                aria-label={d < 0 ? "Previous match" : "Next match"}
                onClick={() => setCursor((cursor + d + count) % count)}
              >
                <Icon name={d < 0 ? "chevronUp" : "chevronDown"} />
              </button>
            ))}
          </>
        )}
      </header>
      <div className={session ? "reader-body reader-body-session" : "reader-body"} ref={content}>
        {session ? (
          <SessionReader
            workspace={session}
            project={project}
            exchange={sessionExchange}
            reply={sessionReply}
            term={term}
            activityPreview={showActivity ? renderPreview(session, open, new Set()) : undefined}
          />
        ) : loading ? (
          "Loading…"
        ) : (
          <>
            {prefix}
            {data === null && <small>Original unavailable · Search excerpt</small>}
            {statusText ? (
              <div className="reader-status">{statusText}</div>
            ) : code ? (
              <pre>
                <HighlightedText text={body} needle={hit?.snippet.trim() || term} />
              </pre>
            ) : (
              <Markdown
                skipHtml
                disallowedElements={["a", "img"]}
                unwrapDisallowed
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[markTerms(term, (hit?.tier ?? 0) >= 3)]}
              >
                {body}
              </Markdown>
            )}
          </>
        )}
      </div>
      <div className="reader-actions">
        {failed && <span role="status">Composer unavailable</span>}
        <CopyButton
          disabled={disabled}
          copy={async (signal) => {
            if (!(await copyText(passage()))) throw new Error("Copy failed");
            if (!signal.aborted) copied();
          }}
        />
        {activeWsId && !("action" in row) && (
          <button
            className="btn-inline"
            disabled={disabled}
            onClick={() => {
              const explicit = selectedPassage();
              const payload =
                !explicit && messageQuote
                  ? messageQuote
                  : "> " +
                    (
                      title +
                      "\n" +
                      (hit?.memory && !explicit ? body : (explicit ?? passage()))
                    ).replaceAll("\n", "\n> ");
              if (!quote(payload)) setFailed(true);
            }}
          >
            Quote to current session
          </button>
        )}
        <button className="btn-inline" onClick={open}>
          {hit?.memory
            ? "Open Memory"
            : status
              ? "Open Usage"
              : "action" in row
                ? "Run"
                : "scope" in row
                  ? "Filter"
                  : "Open original"}
        </button>
      </div>
    </>
  );
}
