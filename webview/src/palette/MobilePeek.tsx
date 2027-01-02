import { useEffect, useState } from "react";
import { messageProse } from "../../../shared/reply-workflow";
import type { FileView } from "../../../shared/repo-files";
import type { SearchHit } from "../domain/client";
import { useServerClient, useServerSelector } from "../state/serverContext";
import { Icon, type IconName } from "../ui/Icon";
import type { Exchange } from "./SessionReader";
import type { Row } from "./rows";
import { HighlightedText } from "./Snippet";
import { useStatusText } from "./status";

function fileUrl(hit: SearchHit): string | undefined {
  if (hit.kind === "note" && hit.projectId && hit.targetId) {
    return (
      "api/file?" +
      new URLSearchParams({
        project: hit.projectId,
        path: "notes/" + hit.targetId + ".md",
      }).toString()
    );
  }
  if (hit.path) {
    return (
      "api/file?" +
      new URLSearchParams({ ws: hit.workspaceId, path: hit.path, literal: "1" }).toString()
    );
  }
  return undefined;
}

function useCompactHitPreview(hit: SearchHit | undefined, cache: Map<string, Exchange>) {
  const client = useServerClient();
  const url = hit && fileUrl(hit);
  const id =
    hit && (!hit.kind || hit.kind === "said" || hit.kind === "aside") ? hit.messageId : undefined;
  const ws = hit?.workspaceId;
  const cacheKey = `${ws}\0${id}`;
  const requestKey = url ?? cacheKey;
  const [result, setResult] = useState<{ key: string; data: Exchange | FileView | null }>();
  const data =
    (id ? cache.get(cacheKey) : undefined) ??
    (result?.key === requestKey ? result.data : undefined);

  useEffect(() => {
    if ((!id && !url) || data !== undefined || !ws) return;
    const controller = new AbortController();
    const receive = (next: Exchange | FileView | null) => {
      if (!controller.signal.aborted) setResult({ key: requestKey, data: next });
    };
    let cancel: (() => void) | undefined;
    if (url) {
      void fetch(url, { signal: controller.signal })
        .then(async (r) => (r.ok ? ((await r.json()) as FileView) : null))
        .then(receive, () => receive(null));
    } else if (id) {
      if (!client.getState().connected) return;
      cancel = client.peekMessage(ws, id, (message, prompt) => {
        if (!message) return receive(null);
        const pair = { message, prompt };
        if (message.status !== "streaming") cache.set(cacheKey, pair);
        receive(pair);
      });
    }
    return () => {
      controller.abort();
      cancel?.();
    };
  }, [client, cache, cacheKey, data, id, requestKey, url, ws]);

  return data;
}

export function MobilePeek({
  row,
  status,
  term,
  cache,
  open,
}: {
  row: Row;
  status?: "quota" | "usage";
  term: string;
  cache: Map<string, Exchange>;
  open: () => void;
}) {
  const statusText = useStatusText(status);
  const hit = "hit" in row ? row.hit : undefined;
  const data = useCompactHitPreview(hit, cache);
  const source = useServerSelector((s) =>
    hit
      ? (hit.kind === "aside" ? s.asides : s.workspaces).find((w) => w.id === hit.workspaceId)
      : undefined,
  );

  let icon: IconName = "search";
  let title = row.group;
  let command = "";
  let body = "";
  let isCode = false;

  if ("session" in row) {
    icon = row.session.archivedAt != null ? "archive" : "agents";
    title = row.session.name;
    body = row.session.lastPreview || row.session.git?.branch || row.session.cwd;
  } else if ("target" in row) {
    icon = "board";
    title = `${row.projectName} · ${row.target.id}`;
    body = row.text;
  } else if ("action" in row) {
    icon = status === "quota" ? "stats" : status === "usage" ? "usage" : "bolt";
    title = status === "quota" ? "Quota" : row.action.label;
    body = statusText ?? row.action.description ?? "";
  } else if ("scope" in row) {
    icon = "folder";
    title = `@${row.name}`;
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
    title = [hit.workspaceName, hit.path ?? hit.targetId, hit.line && `L${hit.line}`]
      .filter(Boolean)
      .join(" · ");
    if (hit.kind === "tool_call") {
      command = hit.snippet.replace(/\s+/g, " ").trim();
    } else {
      body = hit.snippet;
    }
    if (hit.memory) {
      title = `Memory · ${hit.targetId}`;
      body = [hit.memory.title, hit.memory.content].filter(Boolean).join(" — ");
    } else if (data && "message" in data) {
      const agent = source?.agents.find((a) => a.id === data.message.agentId);
      const speaker = data.message.kind === "user" ? "User" : (agent?.name ?? "Agent");
      title = `${title} · ${speaker}`;
      body = messageProse(data.message) || hit.snippet;
    } else if (data?.kind === "text") {
      isCode = hit.kind !== "note";
      const line = hit.line ?? 1;
      body = isCode
        ? data.content
            .split("\n")
            .slice(Math.max(0, line - 1), line + 2)
            .join("\n") || hit.snippet
        : data.content;
    }
  }

  return (
    <button type="button" className="mobile-peek-card" onClick={open}>
      <div className="mobile-peek-head">
        <Icon name={icon} />
        <strong className="clip" title={title}>
          {title}
        </strong>
        <span className="mobile-peek-open">Open</span>
      </div>
      {command && (
        <code className="mobile-peek-cmd">
          <HighlightedText text={command} needle={term} />
        </code>
      )}
      {body &&
        (isCode ? (
          <pre className="mobile-peek-code">
            <HighlightedText text={body} needle={term} />
          </pre>
        ) : (
          <div className="mobile-peek-body">
            <HighlightedText text={body} needle={term} />
          </div>
        ))}
    </button>
  );
}
