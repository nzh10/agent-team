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
import { messageProse } from "../../../shared/reply-workflow";
import type { FileView } from "../../../shared/repo-files";
import type { QuotedComposerMessage } from "../composer/draftStore";
import type { Message, SearchHit, Workspace } from "../domain/client";
import { useServerClient, useServerSelector } from "../state/serverContext";
import { copyText } from "../ui/clipboard";
import { CopyButton } from "../ui/CopyButton";
import { Icon } from "../ui/Icon";
import { workspaceStatus } from "../workspace/agents";
import type { Row } from "./rows";
import { markTerms, HighlightedText } from "./Snippet";
import { useStatusText } from "./status";
import "./reader.css";

export type Exchange = { message: Message; prompt?: Message };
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

function usePreview(hit: SearchHit | undefined, cache: Props["cache"]) {
  const client = useServerClient();
  const url = hit && fileUrl(hit);
  const id =
    hit && (!hit.kind || hit.kind === "said" || hit.kind === "aside") ? hit.messageId : undefined;
  const ws = hit?.workspaceId;
  const key = ws + "\0" + id;
  const [data, setData] = useState<Exchange | FileView | null | undefined>(() =>
    id ? cache.get(key) : undefined,
  );
  useEffect(() => {
    if (data !== undefined || !ws || (!url && !id)) return;
    const controller = new AbortController();
    let cancel: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (url) {
        void fetch(url, { signal: controller.signal })
          .then(async (r) => (r.ok ? ((await r.json()) as FileView) : null))
          .then(setData, () => {
            if (!controller.signal.aborted) setData(null);
          });
      } else if (id) {
        if (!client.getState().connected) return setData(null);
        cancel = client.peekMessage(ws, id, (message, prompt) => {
          if (!message) return setData(null);
          const pair = { message, prompt };
          if (message.status !== "streaming") cache.set(key, pair);
          setData(pair);
        });
      }
    }, 100);
    return () => {
      clearTimeout(timer);
      controller.abort();
      cancel?.();
    };
  }, [client, cache, data, id, key, url, ws]);
  return { data, loading: !!(id || url) && data === undefined };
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
  const { data, loading } = usePreview(hit, cache);
  const room = useServerSelector((s) => s.workspaces.find((w) => w.id === activeWsId));
  const source = useServerSelector((s) =>
    (hit?.kind === "aside" ? s.asides : s.workspaces).find((w) => w.id === hit?.workspaceId),
  );
  const projectId =
    "target" in row
      ? row.projectId
      : "session" in row
        ? row.session.projectLink?.projectId
        : undefined;
  const project = useServerSelector((s) => s.projects.find((p) => p.id === projectId));
  const issues = useServerSelector((s) => (projectId ? s.issues[projectId] : undefined));
  let title = row.group;
  let body = "";
  let prefix: ReactNode;
  let messageQuote: QuotedComposerMessage | undefined;
  let code = false;
  if ("session" in row) {
    const w = row.session;
    title = w.name + " · " + workspaceStatus(w);
    prefix = renderPreview(w, open, new Set());
    const tasks = project?.objectives.flatMap((o) =>
      "error" in o
        ? []
        : o.tasks
            .filter((t) => t.session === w.id && (t.state === "doing" || t.state === "review"))
            .map((t) => t.state + " · " + t.text),
    );
    body = [...(tasks ?? []), ...w.agents.map((a) => a.name + " · " + a.model), w.cwd].join("\n\n");
  } else if ("target" in row) {
    title = row.projectName + " · " + row.target.id;
    body = boardText(row, issues ?? [], project?.objectives ?? []);
  } else if ("action" in row) {
    const a = row.action;
    title = status === "quota" ? "Quota" : a.label;
    body =
      statusText ?? [a.description, a.shortcut, room?.name, room?.cwd].filter(Boolean).join("\n\n");
  } else if ("scope" in row) {
    title = row.name;
    body = row.root ?? row.name;
  } else if (hit) {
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
  useLayoutEffect(() => {
    if (loading || !content.current || statusText?.startsWith("Loading")) return;
    onReady();
    const marks = content.current.querySelectorAll("mark");
    setCount(marks.length);
    const current = marks[cursor];
    if (!current) return;
    current.classList.add("current");
    current.scrollIntoView({ block: "center" });
    return () => current.classList.remove("current");
  }, [loading, body, cursor, statusText]);
  function passage() {
    const selection = window.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      content.current?.contains(selection.anchorNode) &&
      content.current.contains(selection.focusNode)
    )
      return selection.toString();
    const mark = content.current?.querySelector("mark.current");
    return (
      mark?.closest("pre,p,li,blockquote")?.textContent ||
      ("session" in row ? content.current?.innerText : undefined) ||
      body
    );
  }
  return (
    <>
      <header>
        <strong className="clip" title={title}>
          {title}
        </strong>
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
      <div className="reader-body" ref={content}>
        {loading ? (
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
          disabled={loading || !body}
          copy={async (signal) => {
            if (!(await copyText(passage()))) throw new Error("Copy failed");
            if (!signal.aborted) copied();
          }}
        />
        {activeWsId && !("action" in row) && (
          <button
            className="btn-inline"
            disabled={loading || !body}
            onClick={() => {
              if (
                !quote(
                  messageQuote ??
                    "> " +
                      (title + "\n" + (hit?.memory ? body : passage())).replaceAll("\n", "\n> "),
                )
              )
                setFailed(true);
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
