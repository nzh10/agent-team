import { imageDownloadLink } from "../ui/downloadUrl";
import { MediaPlayer } from "../media/MediaPlayer";
import { playbackKind } from "../media/localMedia";
import { ImageLightbox, PreviewImage } from "./ImageLightbox";
import {
  Fragment,
  createContext,
  isValidElement,
  useState,
  useRef,
  useMemo,
  useEffect,
  useContext,
  memo,
  type ComponentProps,
  type ReactNode,
} from "react";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm, type Options as GfmOptions } from "micromark-extension-gfm";
import type { Processor } from "unified";
import Markdown, { defaultUrlTransform, type ExtraProps, type Options } from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";

// react-markdown only parses Markdown; skipping remark-gfm's gfmToMarkdown
// keeps mdast-util-to-markdown and table/width serializers out of the initial bundle.
export function remarkGfm(this: Processor, options?: GfmOptions | null) {
  const data = this.data() as Record<string, unknown[]>;
  (data.micromarkExtensions ??= []).push(gfm(options ?? {}));
  (data.fromMarkdownExtensions ??= []).push(gfmFromMarkdown());
}
import { PlainText } from "../ui/PlainText";
import { CHAT_AGGREGATE_CAP, planSource, scanMarkdownSpans, type RawBlock } from "../ui/planSource";
import { prepareSource } from "./mdSource";
import {
  FILE_EXT,
  FILE_NAME,
  FileOpenContext,
  WIN_DRIVE,
  linkFileRef,
  parseFileRef,
  splitFileRef,
} from "../ui/fileRef";
import { codeText } from "../ui/clipboard";
import { CopyButton } from "../ui/CopyButton";
import { DiagramPreview, useDiagramPreview } from "./DiagramPreview";
import type { DiagramLanguage } from "./diagramTypes";

import { HtmlCodeBlock } from "./HtmlCodeBlock";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { fenceKind } from "../domain/documentTypes";
import { formatSize } from "../ui/format";
import { repairMarkdownFences } from "./markdownFences";
import { remarkAlerts, type MdNode } from "./markdownExtensions";
import { parseQueryClauses } from "../../../shared/search-query";
export const ExcerptSearch = createContext<string | undefined>(undefined);

// Keep the large-block cap and full-text action. Reveal context omitted between the excerpts.
function hiddenMatch(raw: RawBlock, query?: string) {
  if (!query) return "";
  const shown = (raw.head + "\n" + raw.tail).toLowerCase();
  const source = raw.raw.toLowerCase();
  let first = Infinity;
  for (const term of parseQueryClauses(query).flat()) {
    const lower = term.toLowerCase();
    if (shown.includes(lower)) continue;
    const at = source.indexOf(lower);
    if (at >= 0) first = Math.min(first, at);
  }
  return Number.isFinite(first)
    ? "…" + raw.raw.slice(Math.max(0, first - 120), first + 280) + "…\n"
    : "";
}
const MarkdownSource = createContext("");
const DiagramSlot = createContext("");
const OpenRaw = createContext<MdBlockProps["onOpenRaw"]>(undefined);
const RawBlocksContext = createContext<{
  raws: RawBlock[];
  marker: string;
  excerpt: boolean;
} | null>(null);

type PreProps = ComponentProps<"pre">;

function copyCode(pre: HTMLPreElement | null) {
  const code = pre?.querySelector("code");
  return code ? codeText(code) : "";
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : "";
}

function incompleteFence(text: string, node: ExtraProps["node"]): boolean {
  const position = node?.position;
  if (!position) return false;
  const raw = text.slice(position.start.offset, position.end.offset);
  const open = /^(`{3,}|~{3,})/.exec(raw)?.[1];
  if (!open) return false;
  const end = raw.lastIndexOf("\n");
  return end < 0 || !/^[ \t>]*(`{3,}|~{3,})\s*$/.exec(raw.slice(end + 1))?.[1].startsWith(open);
}

function DiagramCodeBlock({
  language,
  source,
  revealSource,
  offset,
  children,
  ...rest
}: PreProps & {
  language: DiagramLanguage;
  source: string;
  revealSource: boolean;
  offset?: number;
}) {
  const pre = useRef<HTMLPreElement>(null);
  const slot = useContext(DiagramSlot);
  const view = useDiagramPreview(language, source, slot, offset);
  return (
    <>
      <div ref={view.block} className="code-block code-block--diagram">
        <DiagramPreview
          {...view}
          revealSource={revealSource}
          copy={<CopyButton text={() => copyCode(pre.current)} />}
        />
        <pre {...rest} ref={pre} hidden={!revealSource && !!(view.display || view.box)}>
          {children}
        </pre>
      </div>
      {/* Keep the error outside the frame that bounds the sticky actions. */}
      {view.error && (
        <p className="diagram-preview-error" role="alert">
          Diagram preview failed: {view.error}
        </p>
      )}
    </>
  );
}

const fenceLanguage = (classes?: string) => /(?:^|\s)language-(\S+)/.exec(classes ?? "")?.[1];

export function CodeBlock({ children, node, ...rest }: PreProps & ExtraProps) {
  const pre = useRef<HTMLPreElement>(null);
  const rawCtx = useContext(RawBlocksContext);
  const openRaw = useContext(OpenRaw);
  const query = useContext(ExcerptSearch);
  const text = useContext(MarkdownSource);
  const lang = isValidElement<{ className?: string }>(children)
    ? fenceLanguage(children.props.className)
    : undefined;
  if (rawCtx) {
    if (lang?.startsWith(rawCtx.marker)) {
      const idx = Number(lang.slice(rawCtx.marker.length));
      const raw = Number.isInteger(idx) ? rawCtx.raws[idx] : undefined;
      if (raw) {
        const className = raw.language ? `language-${raw.language}` : undefined;
        if (rawCtx.excerpt) {
          const html = fenceKind(raw.language) === "html";
          const label = html ? `Preview HTML · ${formatSize(raw.bytes)}` : raw.elisionLabel;
          return (
            <pre className="raw-excerpt">
              <code className={className}>
                {raw.head}
                {"\n"}
                {hiddenMatch(raw, query)}
                {openRaw ? (
                  <button
                    type="button"
                    className="event-placeholder raw-excerpt-btn"
                    title={
                      html
                        ? `Preview HTML (${formatSize(raw.bytes)}) in the side panel`
                        : raw.openLabel
                    }
                    onClick={(e) => openRaw(raw, e.currentTarget)}
                  >
                    {label}
                    {html && raw.unclosed && " · incomplete"}
                  </button>
                ) : (
                  <span className="event-placeholder raw-excerpt-btn">{label} · streaming</span>
                )}
                {raw.tail && (
                  <>
                    {"\n"}
                    {raw.tail}
                  </>
                )}
              </code>
            </pre>
          );
        }
        return (
          <div className="code-block">
            <CopyButton text={() => raw.raw} />
            <pre {...rest} ref={pre}>
              <code className={className}>
                <PlainText text={raw.raw} />
              </code>
            </pre>
          </div>
        );
      }
    }
  }
  const kind = fenceKind(lang);
  if (lang && kind !== "text") {
    const source = textOf(children).replace(/\r?\n$/, "");
    const lower = query ? source.toLowerCase() : "";
    const revealSource =
      !!query &&
      parseQueryClauses(query)
        .flat()
        .some((term) => lower.includes(term.toLowerCase()));
    if (kind === "diagram")
      return (
        <DiagramCodeBlock
          {...rest}
          language={lang.toLowerCase() === "mermaid" ? "mermaid" : "graphviz"}
          source={source}
          revealSource={revealSource}
          offset={node?.position?.start.offset}
        >
          {children}
        </DiagramCodeBlock>
      );
    const props = { lang, source, preProps: rest, children, revealSource };
    if (kind === "markdown") {
      return <MarkdownCodeBlock {...props} preview={<MdBlock>{source}</MdBlock>} />;
    }
    const streaming = incompleteFence(text, node);
    return (
      <HtmlCodeBlock
        key={streaming ? "pending" : source}
        {...props}
        streaming={streaming}
        onOpenRaw={openRaw}
      />
    );
  }
  // The button sits outside the <pre>: inside, it scrolled away with a wide block's lines.
  return (
    <div className="code-block">
      <CopyButton text={() => copyCode(pre.current)} />
      <pre {...rest} ref={pre}>
        {children}
      </pre>
    </div>
  );
}

function ScrollTable({ node: _node, ...props }: ComponentProps<"table"> & ExtraProps) {
  return (
    <div className="table-scroll-wrapper">
      <table {...props} />
    </div>
  );
}

// Inside a link, code is part of the link's text, not a reference of its own.
const InLink = createContext(false);
// A local link already supplies the code element for its label.
const InCodeLink = createContext(false);

// Where it is given (the board's objective details), the ids of the
// project's issues named in text link to the issue.
export interface IssueRefs {
  pattern: RegExp;
  open: (id: string) => void;
}
export const IssueRefContext = createContext<IssueRefs | null>(null);

const ISSUE_HREF = "#issue:";

export const DocumentLinkContext = createContext<
  ((href: string, openable: ((path: string) => boolean) | null) => (() => void) | undefined) | null
>(null);
interface Found {
  index: number;
  text: string;
  url: string;
}

// Text nodes only: never inside code, nor inside a link of its own.
function linkText(node: MdNode, find: (text: string) => Found[]): void {
  if (!node.children || node.type === "link" || node.type === "linkReference") return;
  node.children = node.children.flatMap((child) => {
    if (child.type !== "text" || !child.value) {
      linkText(child, find);
      return [child];
    }
    const text = child.value;
    const parts: MdNode[] = [];
    let last = 0;
    for (const f of find(text)) {
      if (f.index > last) parts.push({ type: "text", value: text.slice(last, f.index) });
      parts.push({ type: "link", url: f.url, children: [{ type: "text", value: f.text }] });
      last = f.index + f.text.length;
    }
    if (parts.length === 0) return [child];
    if (last < text.length) parts.push({ type: "text", value: text.slice(last) });
    return parts;
  });
}

function remarkIssueRefs(pattern: RegExp) {
  const find = (text: string) =>
    [...text.matchAll(pattern)].map((m) => ({
      index: m.index,
      text: m[0],
      url: ISSUE_HREF + encodeURIComponent(m[0]),
    }));
  return () => (tree: MdNode) => linkText(tree, find);
}

// Where it is on (the board), file paths written in prose, not in code or a
// link ("见 notes/ideas.md。"), link to the file: those with a folder in
// them, as a file reference reads them, that it can open. A path in code
// or a link it cannot open is no link either.
export const ProsePathContext = createContext<((path: string) => boolean) | null>(null);

// A path may follow a word in Chinese ("见src/a.cpp"), but a slash right
// after one joins words ("孤儿/ABA/无上界"), it starts no absolute path.
const PROSE_PATH =
  /(?<![\w./~:#{}@$%+-])(?:~\/|\.{1,2}\/|(?<![\p{L}\p{N}])\/)?(?:[\w.-]+\/)+[\w.-]*(?::\d+(?:-\d+)?)?/gu;

export function prosePaths(text: string): Found[] {
  const out: Found[] = [];
  for (const m of text.matchAll(PROSE_PATH)) {
    // A sentence's own full stop is not part of the name.
    const t = m[0].replace(/[.:]+$/, "");
    const ref = parseFileRef(t);
    if (!ref || !ref.path.slice(0, -1).includes("/")) continue;
    // Words run on past a slash ("UTF-16/CRLF/代理对", "docs/{en,zh}/"), or
    // alternatives ("clice.toml/compile_commands.json", ".cppm/.cpp").
    const next = text.slice(m.index + m[0].length);
    if (ref.path.endsWith("/") && /^[\p{L}\p{N}{]/u.test(next)) continue;
    const segments = ref.path.split("/").filter(Boolean);
    if (segments.slice(0, -1).some(namesFile) || segments.some(onlyExtension)) continue;
    out.push({ index: m.index, text: t, url: t });
  }
  return out;
}

function namesFile(segment: string): boolean {
  return FILE_EXT.test(segment) || (FILE_NAME.test(segment) && !segment.startsWith("."));
}

function onlyExtension(segment: string): boolean {
  return /^\.[^.]+$/.test(segment) && FILE_EXT.test(segment);
}

function remarkProsePaths(accept: (path: string) => boolean) {
  const find = (text: string) =>
    prosePaths(text).filter((f) => accept(parseFileRef(f.text)?.path ?? f.text));
  return () => (tree: MdNode) => linkText(tree, find);
}

// Which paths in prose link, where the board turns them on and has a viewer.
function useProsePaths(): ((path: string) => boolean) | null {
  const openFile = useContext(FileOpenContext);
  const accept = useContext(ProsePathContext);
  return openFile ? accept : null;
}

// Whether a file reference may link here: anywhere a viewer opens files,
// except paths the board cannot open.
function useOpenable(): ((ref: string) => boolean) | null {
  const openFile = useContext(FileOpenContext);
  const accept = useContext(ProsePathContext);
  return useMemo(
    () => openFile && ((ref: string) => !accept || accept(splitFileRef(ref).path)),
    [openFile, accept],
  );
}

// Inside a button: no link of its own (an issue, a file).
export function NoLinks({ children }: { children: ReactNode }) {
  return (
    <IssueRefContext.Provider value={null}>
      <ProsePathContext.Provider value={null}>
        <FileOpenContext.Provider value={null}>{children}</FileOpenContext.Provider>
      </ProsePathContext.Provider>
    </IssueRefContext.Provider>
  );
}

// The issue an href links to, if it is one. Text can spell one out by
// hand, badly escaped too.
function issueOf(href: string | undefined): string | null {
  if (!href?.startsWith(ISSUE_HREF)) return null;
  try {
    return decodeURIComponent(href.slice(ISSUE_HREF.length));
  } catch {
    return null;
  }
}

function IssueLink({ id, children }: { id: string; children: ReactNode }) {
  const refs = useContext(IssueRefContext);
  return (
    <button
      type="button"
      className="issue-ref"
      title={`Issue ${id}`}
      onClick={() => refs?.open(id)}
    >
      {children}
    </button>
  );
}

export function FileRefCode({
  target,
  title,
  className,
  children,
  onOpen,
}: {
  target: string;
  title?: string;
  className?: string;
  children: ReactNode;
  onOpen?: (target: string) => void;
}) {
  const openFile = useContext(FileOpenContext)!;
  const open = onOpen ?? openFile;
  // A drag selecting the path to copy it ends in a click on it; a click,
  // on a selected path too, does not move.
  const pressedAt = useRef<{ x: number; y: number } | null>(null);
  return (
    <code
      className={className ? `${className} file-ref` : "file-ref"}
      title={title}
      role="button"
      tabIndex={0}
      onMouseDown={(e) => {
        pressedAt.current = { x: e.clientX, y: e.clientY };
      }}
      onClick={(e) => {
        const from = pressedAt.current;
        const dragged = !!from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 3;
        if (dragged && !(window.getSelection()?.isCollapsed ?? true)) return;
        open(target);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        open(target);
      }}
    >
      <InCodeLink.Provider value={true}>{children}</InCodeLink.Provider>
    </code>
  );
}

// This only chooses a click affordance; the listener resolves and pins the address.
function previewLocal(event: React.MouseEvent<HTMLAnchorElement>) {
  if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const { href, hostname, protocol } = event.currentTarget;
  if (!/^https?:$/.test(protocol)) return;
  const [a, b] = hostname.split(".").map(Number);
  const local =
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) &&
    (a === 127 ||
      a === 10 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127));
  if (
    !local &&
    !/^(?:\[::1\]|\[f[cd][0-9a-f]{2}:.*\]|[\w-]+|.+\.(?:local|lan|ts\.net))$/i.test(hostname)
  )
    return;
  if (!window.dispatchEvent(new CustomEvent("yaat:preview", { detail: href, cancelable: true })))
    event.preventDefault();
}

// A link must never navigate the app itself: a home-screen app has no back
// button, and agents link local paths ([a.cpp:514](/home/...)) that the
// server answers with "Not found". Web links open a preview or new tab; the rest show
// as code with the target on hover, and open in the file viewer.
function Link({ href, children, node: _node, ...rest }: ComponentProps<"a"> & ExtraProps) {
  const openable = useOpenable();
  const resolve = useContext(DocumentLinkContext);
  const issue = useContext(IssueRefContext) ? issueOf(href) : null;
  if (issue)
    return (
      <InLink.Provider value={true}>
        <IssueLink id={issue}>{children}</IssueLink>
      </InLink.Provider>
    );
  if (href && /^(https?:|mailto:)/i.test(href)) {
    return (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer" onClick={previewLocal}>
        <InLink.Provider value={true}>{children}</InLink.Provider>
      </a>
    );
  }
  if (resolve && href) {
    const follow = resolve(href, openable);
    if (follow) {
      // A path:line reference must never become a browser protocol handler.
      const local = /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//") ? "./" + href : href;
      return (
        <a
          {...rest}
          href={local}
          title={rest.title ?? href}
          onClick={(event) => {
            event.preventDefault();
            follow();
          }}
        >
          <InLink.Provider value={true}>{children}</InLink.Provider>
        </a>
      );
    }
  }
  const target = href ? linkFileRef(href) : null;
  return (
    <InLink.Provider value={true}>
      {openable && target && openable(target) ? (
        <FileRefCode target={target} title={target}>
          {children}
        </FileRefCode>
      ) : (
        <code title={href}>
          <InCodeLink.Provider value={true}>{children}</InCodeLink.Provider>
        </code>
      )}
    </InLink.Provider>
  );
}

// Keep the source and copy target available even on a cold or failed chunk load.
type Highlighter = typeof import("../ui/highlight");
let highlighter: Highlighter | undefined;

const FenceText = memo(function FenceText({ lang, text }: { lang: string; text: string }) {
  const [syntax, setSyntax] = useState(highlighter);
  useEffect(() => {
    if (syntax) return;
    const controller = new AbortController();
    const { signal } = controller;
    // Token spans replace text nodes. A late chunk must not collapse a selection.
    const apply = () => {
      if (signal.aborted) return;
      if (window.getSelection()?.isCollapsed === false)
        document.addEventListener("selectionchange", apply, { once: true, signal });
      else setSyntax(highlighter);
    };
    void import("../ui/highlight").then(
      (module) => {
        highlighter = module;
        apply();
      },
      () => {},
    );
    return () => controller.abort();
  }, [syntax]);
  return syntax ? syntax.highlighted(lang, text) : text;
});

const isAtomicCode = (t: string | null) => !!t && t.length <= 28 && !t.includes("\n");

// Inline code naming a file ("src/a.ts:12", "/tmp/report.md") opens it.
function InlineCode({ children, node: _node, ...rest }: ComponentProps<"code"> & ExtraProps) {
  const openable = useOpenable();
  const inLink = useContext(InLink);
  const inCodeLink = useContext(InCodeLink);
  const text = typeof children === "string" ? children : null;
  if (inCodeLink) return <>{children}</>;
  const lang = fenceLanguage(rest.className);
  if (lang && text !== null) {
    return (
      <code {...rest} className={`hljs ${rest.className}`}>
        <FenceText lang={lang} text={text} />
      </code>
    );
  }
  const cls = isAtomicCode(text)
    ? rest.className
      ? `${rest.className} code-atomic`
      : "code-atomic"
    : rest.className;
  if (
    openable &&
    !inLink &&
    text &&
    !text.includes("\n") &&
    !rest.className &&
    parseFileRef(text) &&
    openable(text)
  ) {
    return (
      <FileRefCode target={text} className={cls}>
        {children}
      </FileRefCode>
    );
  }
  return (
    <code {...rest} className={cls}>
      {children}
    </code>
  );
}

// Transcripts and file previews resolve local images through their scoped raw-file endpoints.
// Do it before react-markdown can discard file URLs and drive-letter paths.
export const ImagePathContext = createContext<((path: string) => string) | null>(null);
const IMAGE_URL = /^(?:https?:|data:|blob:|\/\/)/i;
const ROUTED_IMAGE = /^\/?(?:uploads\/|avatars\/|api\/file\/raw\?)/;
const LOCAL_FILE_URL = /^file:\/\/(?:localhost)?(?=\/)/i;

function imageUrl(url: string, resolve: ((path: string) => string) | null): string {
  if (IMAGE_URL.test(url) || ROUTED_IMAGE.test(url)) return url;
  if (!resolve) return defaultUrlTransform(url);
  if (url.startsWith("/") && imageDownloadLink(url)) return url;

  let path = url.split(/[?#]/, 1)[0];
  const fileUrl = LOCAL_FILE_URL.test(path);
  if (fileUrl) {
    path = path.replace(LOCAL_FILE_URL, "");
  } else if (!WIN_DRIVE.test(path) && /^[^/\\]*:/.test(path)) {
    return "";
  }
  // Decode one UTF-8 character at a time so a malformed escape does not
  // prevent its neighbors from resolving to their original filename bytes.
  const encodedChar =
    /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-4](?:%[89ab][\da-f]){3}/gi;
  path = path.replace(encodedChar, (encoded) => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  });
  // Never turn remote file URLs or UNC paths into filesystem reads.
  if (!path || /^[\\/]{2}/.test(path) || path.includes("\0")) return "";
  return resolve(
    fileUrl && path.startsWith("/") && WIN_DRIVE.test(path.slice(1)) ? path.slice(1) : path,
  );
}

// GFM keeps HTML as it is, which shows escaped; agents break lines in a
// table cell or a list item with <br>, which is a line break.
const BR = /^<br\s*\/?>$/i;
function remarkHtmlBreaks() {
  const walk = (node: MdNode) => {
    for (const child of node.children ?? []) {
      if (child.type === "html" && BR.test(child.value?.trim() ?? "")) {
        child.type = "break";
        delete child.value;
      } else walk(child);
    }
  };
  return walk;
}

// Agents fold long detail into <details><summary>…</summary> … </details>.
// The tags arrive as block-level HTML nodes around the markdown between
// them; they become the two elements, and no other HTML gets through. One
// HTML block can hold several tags (folds back to back); a tag inside a
// sentence is text.
const DETAILS_TAG = /<details(\s+open)?\s*>|<\/details\s*>|<summary>([\s\S]*?)<\/summary>/gi;
// An opener stands alone on its line or right before its summary: "<details> is
// an HTML element" is prose.
const DETAILS_OPENS = /^<details(?:\s+open)?\s*>(?:[ \t]*(?:\n|$)|\s*<summary>)/i;
const DETAILS_GOES_ON = /^(?:<\/details\s*>|<summary>)/i;
const BLOCK_CONTAINERS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
function remarkDetails() {
  const prose = (value: string): MdNode[] =>
    value.trim() ? [{ type: "paragraph", children: [{ type: "text", value: value.trim() }] }] : [];
  const summary = (text: string): MdNode => ({
    type: "detailsSummary",
    data: { hName: "summary" },
    children: [{ type: "text", value: text }],
  });
  const walk = (node: MdNode) => {
    if (node.type === "list") node.children?.forEach(walk);
    if (!BLOCK_CONTAINERS.has(node.type) || !node.children) return;
    const top: MdNode[] = [];
    const outer: MdNode[][] = [];
    let into = top;
    // The fold just opened, while it still has only its stand-in summary.
    let untitled: MdNode[] | null = null;
    const fold = (html: string) => {
      let at = 0;
      for (const m of html.matchAll(DETAILS_TAG)) {
        into.push(...prose(html.slice(at, m.index)));
        at = m.index + m[0].length;
        if (m[0][1] === "/") {
          if (outer.length) into = outer.pop()!;
          else into.push(...prose(m[0]));
        } else if (m[0][1] === "d" || m[0][1] === "D") {
          const details: MdNode = {
            type: "details",
            data: { hName: "details", hProperties: m[1] ? { open: true } : {} },
            children: [summary("Details")],
          };
          into.push(details);
          outer.push(into);
          into = untitled = details.children!;
          continue;
        } else if (into === untitled && into.length === 1) {
          into[0] = summary(m[2].trim() || "Details");
        } else {
          into.push(...prose(m[0]));
        }
        untitled = null;
      }
      into.push(...prose(html.slice(at)));
      if (into.length > 1) untitled = null;
    };
    for (const child of node.children) {
      const html = child.type === "html" ? (child.value?.trim() ?? "") : null;
      if (
        html !== null &&
        (DETAILS_OPENS.test(html) || (outer.length && DETAILS_GOES_ON.test(html)))
      ) {
        fold(html);
        continue;
      }
      walk(child);
      into.push(child);
      untitled = null;
    }
    node.children = top;
  };
  return walk;
}

function MarkdownImage({ node: _node, src, alt, ...rest }: ComponentProps<"img"> & ExtraProps) {
  const inLink = useContext(InLink);
  const [open, setOpen] = useState(false);
  if (!inLink && typeof src === "string") {
    const kind = playbackKind(src);
    if (kind) return <MediaPlayer key={src} kind={kind} src={src} name={alt || kind} />;
  }
  const image = <PreviewImage {...rest} src={src} alt={alt} />;
  if (inLink || typeof src !== "string" || !src) return image;
  return (
    <>
      <button
        type="button"
        className="md-image-btn"
        aria-label={alt ? undefined : "Preview image"}
        onClick={() => setOpen(true)}
      >
        {image}
      </button>
      {open && <ImageLightbox src={src} alt={alt} onClose={() => setOpen(false)} />}
    </>
  );
}

const mdComponents = {
  img: MarkdownImage,
  pre: CodeBlock,
  table: ScrollTable,
  a: Link,
  code: InlineCode,
};
// CommonMark opens **…** only where the ** is not stuck between a letter
// and punctuation: in Chinese prose ("状态是**“done”**。") it stayed literal.
const mdRemarkPlugins: Options["remarkPlugins"] = [
  [remarkGfm, { singleTilde: false }],
  remarkCjkFriendly,
  remarkHtmlBreaks,
  remarkDetails,
  remarkAlerts,
];
// A row of text has no blocks to fold.
const inlineRemarkPlugins: Options["remarkPlugins"] = [
  [remarkGfm, { singleTilde: false }],
  remarkCjkFriendly,
  remarkHtmlBreaks,
];

interface MathPlugins {
  remark: Options["remarkPlugins"];
  rehype: Options["rehypePlugins"];
}
let mathPlugins: MathPlugins | null = null;
let mathLoading: Promise<MathPlugins> | null = null;

export function loadMath(): Promise<MathPlugins> {
  mathLoading ??= import("./mathPlugins").then(
    ({ mathRemark, mathRehype }) => {
      mathPlugins = {
        remark: [...mdRemarkPlugins!, [...mathRemark]],
        rehype: [[...mathRehype]],
      };
      return mathPlugins;
    },
    (e: unknown) => {
      // Offline, or a chunk gone after a redeploy: the next block retries.
      mathLoading = null;
      throw e;
    },
  );
  return mathLoading;
}

// Plugins for text with math: null until KaTeX has loaded (the text shows
// its raw TeX meanwhile), then the block re-renders with them.
function useMathPlugins(needed: boolean): MathPlugins | null {
  const [plugins, setPlugins] = useState(mathPlugins);
  useEffect(() => {
    if (needed && !plugins) loadMath().then(setPlugins, () => {});
  }, [needed, plugins]);
  return needed ? (plugins ?? mathPlugins) : null;
}

// Markdown parsing + highlighting is the hottest path during streaming.
// Memoized so a re-render only re-parses blocks whose text actually changed
// (inline plugin arrays would defeat react-markdown's own memoization).
type MdBlockProps = {
  repairFences?: boolean;
  extensions?: Pick<Options, "remarkPlugins" | "rehypePlugins" | "components">;
  children: string;
  thinking?: boolean;
  excerpt?: boolean;
  onOpenRaw?: (block: RawBlock, opener: HTMLElement) => void;
  diagramSlot?: string;
};

const MdChunk = memo(function MdChunk({
  children,
  thinking,
  diagramSlot,
  extensions,
}: Omit<MdBlockProps, "excerpt" | "onOpenRaw">) {
  const { text, hasMath } = useMemo(() => prepareSource(children, thinking), [children, thinking]);
  const math = useMathPlugins(hasMath);
  const resolveImage = useContext(ImagePathContext);
  const urlTransform = useMemo<NonNullable<Options["urlTransform"]>>(
    () => (url, key, node) => {
      if (key === "src" && node.tagName === "img") return imageUrl(url, resolveImage);
      // Link handles local hrefs, including file URLs and references like a.ts:12.
      return /^file:\/\//i.test(url) || linkFileRef(url) ? url : defaultUrlTransform(url);
    },
    [resolveImage],
  );
  const refs = useContext(IssueRefContext);
  const paths = useProsePaths();
  const remark = math?.remark ?? mdRemarkPlugins;
  const remarkPlugins = useMemo(
    () =>
      refs || paths || extensions
        ? [
            ...(remark ?? []),
            ...(refs ? [remarkIssueRefs(refs.pattern)] : []),
            ...(paths ? [remarkProsePaths(paths)] : []),
            ...(extensions?.remarkPlugins ?? []),
          ]
        : remark,
    [refs, paths, remark, extensions],
  );
  const rehype = math?.rehype;
  const rehypePlugins = useMemo(
    () => (extensions ? [...(rehype ?? []), ...(extensions.rehypePlugins ?? [])] : rehype),
    [extensions, rehype],
  );
  const block = (
    <MarkdownSource.Provider value={text}>
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={extensions ? { ...mdComponents, ...extensions.components } : mdComponents}
        urlTransform={urlTransform}
      >
        {text}
      </Markdown>
    </MarkdownSource.Provider>
  );
  return diagramSlot ? <DiagramSlot value={diagramSlot}>{block}</DiagramSlot> : block;
});

function usePlannedMarkdown(
  source: string,
  repairFences: boolean,
  excerpt: boolean,
  onOpenRaw?: (block: RawBlock, opener: HTMLElement) => void,
) {
  const showExcerpt = excerpt || Boolean(onOpenRaw);
  const plan = useMemo(
    () =>
      planSource(repairFences ? repairMarkdownFences(source) : source, {
        aggregateCap: showExcerpt ? CHAT_AGGREGATE_CAP : undefined,
      }),
    [source, repairFences, showExcerpt],
  );
  const rawCtx = useMemo(
    () =>
      plan.raws.length ? { raws: plan.raws, marker: plan.marker, excerpt: showExcerpt } : null,
    [plan, showExcerpt],
  );
  return { text: plan.text, rawCtx };
}

export const MdBlock = memo(function MdBlock({
  children,
  repairFences = true,
  excerpt = false,
  onOpenRaw,
  ...rest
}: MdBlockProps) {
  const { text, rawCtx } = usePlannedMarkdown(children, repairFences, excerpt, onOpenRaw);
  // Keep Provider mounted unconditionally so crossing 24 KB never remounts chunks.
  return (
    <RawBlocksContext.Provider value={rawCtx}>
      <OpenRaw value={onOpenRaw}>
        <MdChunk {...rest}>{text}</MdChunk>
      </OpenRaw>
    </RawBlocksContext.Provider>
  );
});

// Text written as markdown (a task, an objective's title or goal) shown in
// a row: one paragraph, its code, bold and italics; no blocks or links.
const INLINE_ELEMENTS = ["p", "code", "strong", "em", "del", "br"];
// "1. first", "- item", "# 640": text, not a list or a heading.
const BLOCK_START = /^(?:(\d{1,9})([.)])|([-+*>]|#{1,6}))(?=\s|$)/;
// Only what the board's plugins link gets here (see InlineMd): an issue, a
// file; any other link is text.
function InlineLink({ href, children }: ComponentProps<"a">) {
  const openable = useOpenable();
  const issue = issueOf(href);
  if (issue) return <IssueLink id={issue}>{children}</IssueLink>;
  const target = openable && href ? linkFileRef(href) : null;
  return (
    <InLink.Provider value={true}>
      {target && openable?.(target) ? (
        <FileRefCode target={target} className="inline-code">
          {children}
        </FileRefCode>
      ) : (
        children
      )}
    </InLink.Provider>
  );
}
// Code naming a file opens it where the board links paths.
function InlineCodeText({ children }: { children?: ReactNode }) {
  const paths = useProsePaths();
  const openable = useOpenable();
  const inLink = useContext(InLink);
  const inCodeLink = useContext(InCodeLink);
  const text = typeof children === "string" ? children : null;
  if (inCodeLink) return <>{children}</>;
  const cls = isAtomicCode(text) ? "inline-code code-atomic" : "inline-code";
  return paths && openable && !inLink && text && parseFileRef(text) && openable(text) ? (
    <FileRefCode target={text} className={cls}>
      {children}
    </FileRefCode>
  ) : (
    <code className={cls}>{children}</code>
  );
}
const inlineComponents: Options["components"] = {
  p: ({ children }) => <>{children}</>,
  // One line: the line end that follows a break is space enough.
  br: () => null,
  code: ({ children }) => <InlineCodeText>{children}</InlineCodeText>,
  a: ({ href, children }) => <InlineLink href={href}>{children}</InlineLink>,
};
const INLINE_WITH_LINKS = [...INLINE_ELEMENTS, "a"];
export const InlineMd = memo(function InlineMd({ children }: { children: string }) {
  const refs = useContext(IssueRefContext);
  const paths = useProsePaths();
  const remarkPlugins = useMemo(
    () =>
      refs || paths
        ? [
            ...(inlineRemarkPlugins ?? []),
            ...(refs ? [remarkIssueRefs(refs.pattern)] : []),
            ...(paths ? [remarkProsePaths(paths)] : []),
          ]
        : inlineRemarkPlugins,
    [refs, paths],
  );
  return (
    <Markdown
      remarkPlugins={remarkPlugins}
      allowedElements={refs || paths ? INLINE_WITH_LINKS : INLINE_ELEMENTS}
      unwrapDisallowed
      components={inlineComponents}
    >
      {children
        .trim()
        .replace(/\s*\n\s*/g, " ")
        .replace(BLOCK_START, (_, n: string, dot: string, mark: string) =>
          n ? `${n}\\${dot}` : `\\${mark}`,
        )}
    </Markdown>
  );
});

// Link and footnote definitions resolve across the whole text, from inside
// quotes and list items too; HTML blocks of CommonMark types 1-5 (<pre>,
// <script>, <style>, <textarea>, comments, <?, <!X, CDATA) run across blank
// lines; a <details> fold holds the blocks up to its </details>. Text with
// any of these is parsed whole.
const WHOLE_ONLY = new RegExp(
  [
    /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*\[(?:\\.|[^\]\\])+\]:/.source,
    /^ {0,3}(?:<(?:script|pre|style|textarea)(?:\s|>|$)|<!--|<\?|<![A-Za-z]|<!\[CDATA\[)/.source,
    /^ {0,3}(?:>[ \t]?)*<details[\s>]/.source,
  ].join("|"),
  "im",
);

// Splits markdown at blank lines outside code fences, only where a single
// parse would also start a new top-level block, so rendering the pieces one
// after another gives the same output as rendering the whole.
export function markdownBlocks(text: string): string[] {
  if (!text || WHOLE_ONLY.test(text)) return [text];
  return scanMarkdownSpans(text, false).map(([start, end], i, all) =>
    text.slice(start, i + 1 < all.length ? end - 1 : end),
  );
}

// A streaming reply grows at its end: parsed block by block, the finished
// blocks keep their memoized output and only the last one re-parses per
// frame, instead of the whole reply (quadratic over a long answer).
export const StreamingMdBlock = memo(function StreamingMdBlock({
  children,
  thinking,
  repairFences = true,
  excerpt = false,
  onOpenRaw,
}: MdBlockProps) {
  const { text, rawCtx } = usePlannedMarkdown(children, repairFences, excerpt, onOpenRaw);
  const blocks = useMemo(() => markdownBlocks(text), [text]);
  return (
    <RawBlocksContext.Provider value={rawCtx}>
      <OpenRaw value={onOpenRaw}>
        {blocks.map((block, i) => (
          <Fragment key={i}>
            {i > 0 && "\n"}
            <MdChunk thinking={thinking} diagramSlot={i ? `chunk:${i}` : undefined}>
              {block}
            </MdChunk>
          </Fragment>
        ))}
      </OpenRaw>
    </RawBlocksContext.Provider>
  );
});
