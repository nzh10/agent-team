import { AgentAvatar } from "../workspace/avatar";
import { useServerSelector } from "../state/serverContext";
import type { Root, ElementContent } from "hast";
import { cjkPairs, parseQueryClauses, parseSearchQuery } from "../../../shared/search-query";
import type { SearchHit } from "../domain/client";
import { formatRelative } from "../ui/format";
import { memo, useEffect, useState } from "react";
import Markdown from "react-markdown";
import { prepareSource } from "../chat/mdSource";

// A result is a single navigation target. Don't fetch embedded media or nest
// clickable links, file references and code-card actions inside an option.
const Snippet = memo(function Snippet({
  text,
  term,
  fallback,
}: {
  text: string;
  term: string;
  fallback: boolean;
}) {
  const source = prepareSource(text);
  const [math, setMath] = useState<typeof import("../chat/mathPlugins")>();
  useEffect(() => {
    if (source.hasMath && !math) void import("../chat/mathPlugins").then(setMath, () => {});
  }, [source.hasMath, math]);
  if (source.hasMath && !math) return text;
  return (
    <Markdown
      disallowedElements={["a", "img"]}
      unwrapDisallowed
      remarkPlugins={source.hasMath && math ? [[...math.mathRemark]] : []}
      rehypePlugins={source.hasMath && math ? [[...math.mathRehype]] : [markTerms(term, fallback)]}
    >
      {source.text}
    </Markdown>
  );
});

// Mark rendered words, keeping Markdown syntax and KaTeX input intact.
export function markTerms(query: string, fallback = false) {
  const terms = parseQueryClauses(query)
    .flat()
    .flatMap((t) => (fallback ? cjkPairs([...t]) : [t]))
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp("(" + terms.join("|") + ")", "iu");
  const mark = (node: ElementContent): ElementContent | ElementContent[] => {
    if (node.type === "element") node.children = node.children.flatMap(mark);
    if (node.type !== "text") return node;
    return node.value.split(pattern).map((value, i) => {
      const text = { type: "text" as const, value };
      return i % 2 ? { type: "element", tagName: "mark", properties: {}, children: [text] } : text;
    });
  };
  return () => (tree: Root) => {
    if (!terms.length) return;
    for (const node of tree.children) if (node.type === "element") mark(node);
  };
}

function HighlightedRange({ text, start, end }: { text: string; start: number; end: number }) {
  const s = Math.max(0, start);
  const e = Math.min(text.length, end);
  if (s >= e) return <>{text}</>;
  return (
    <>
      {text.slice(0, s)}
      <mark>{text.slice(s, e)}</mark>
      {text.slice(e)}
    </>
  );
}

export function HighlightedText({ text, needle }: { text: string; needle: string }) {
  const clean = needle.trim();
  if (!clean) return <>{text}</>;
  const at = text.toLowerCase().indexOf(clean.toLowerCase());
  if (at < 0) return <>{text}</>;
  return <HighlightedRange text={text} start={at} end={at + clean.length} />;
}

export default function Hit({
  hit,
  term,
  scoped,
}: {
  hit: SearchHit;
  term: string;
  scoped: boolean;
}) {
  const { kind = "said", path, line, workspaceName, snippet, timestamp } = hit;
  const location = path && `${path}${line ? `:${line}` : ""}`;
  const title = location || hit.memory?.title || hit.targetId || workspaceName;
  const agent = useServerSelector((s) => {
    if (!hit.agentId) return;
    const list = kind === "aside" ? s.asides : s.workspaces;
    return list.find((w) => w.id === hit.workspaceId)?.agents.find((a) => a.id === hit.agentId);
  });
  const isFile = kind === "file" && !!path;
  const code = kind === "code";
  const parsedFile = isFile || code ? parseSearchQuery(term) : undefined;
  const fileTerms = (parsedFile?.clauses.flat() ?? [term])
    .map((t) => t.replace(/:\d+$/, "").trim())
    .filter(Boolean);
  const haystackForNeedle = (isFile ? path : snippet).toLowerCase();
  const fileNeedle =
    fileTerms.find((t) => haystackForNeedle.includes(t.toLowerCase())) ?? fileTerms[0] ?? "";
  const slash = isFile ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : -1;
  const fileNameBase = isFile ? path.slice(slash + 1) : "";
  const fileDir = isFile && slash > 0 ? path.slice(0, slash) : "";
  // Match against the complete path so queries like "src/config.ts" highlight across the split.
  const fullMatchStart =
    isFile && fileNeedle ? path.toLowerCase().indexOf(fileNeedle.toLowerCase()) : -1;
  const fullMatchEnd = fullMatchStart >= 0 ? fullMatchStart + fileNeedle.length : -1;

  return (
    <>
      {agent && (
        <span className="palette-author">
          <AgentAvatar agent={agent} size={22} inline />
        </span>
      )}
      <div className="palette-main">
        <strong title={title}>
          {title !== workspaceName && <span className="palette-project clip">{workspaceName}</span>}
          {agent && <span className="clip palette-author-name">{agent.name}</span>}
          {isFile ? (
            <span className="clip">
              {fullMatchStart >= 0 ? (
                <HighlightedRange
                  text={fileNameBase}
                  start={fullMatchStart - (slash + 1)}
                  end={fullMatchEnd - (slash + 1)}
                />
              ) : (
                fileNameBase
              )}
              {line ? `:${line}` : ""}
            </span>
          ) : (
            !(scoped && agent) && (
              <span className={agent ? "palette-origin clip" : "clip"}>{title}</span>
            )
          )}
        </strong>
        {isFile && fileDir && (
          <small className="palette-file-dir clip">
            {fullMatchStart >= 0 ? (
              <HighlightedRange text={fileDir} start={fullMatchStart} end={fullMatchEnd} />
            ) : (
              fileDir
            )}
          </small>
        )}
        {kind !== "file" && (
          <div className="palette-hit">
            {code ? (
              <code>
                <HighlightedText text={snippet} needle={fileNeedle} />
              </code>
            ) : (
              <Snippet text={snippet} term={term} fallback={(hit.tier ?? 0) >= 3} />
            )}
          </div>
        )}
      </div>
      {!location && !hit.targetId && timestamp > 0 && (
        <span className="tnum">{formatRelative(timestamp)}</span>
      )}
    </>
  );
}
