import TurndownService from "turndown";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
// Text copies as it reads: a path keeps its underscores and backslashes.
turndown.escape = (text) => text;
export function fencedCode(text: string, lang = "") {
  const longest = (text.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${text}\n${fence}`;
}
turndown.addRule("readerControls", {
  filter: (node) => node.matches(".md-heading-anchor,.code-card-bar,.md-alert-title"),
  replacement: () => "",
});
turndown.addRule("codeCard", {
  filter: (node) =>
    node.nodeName === "DIV" &&
    node.classList.contains("code-card") &&
    node.hasAttribute("data-code-source"),
  replacement: (_content, node) => {
    const source = node.getAttribute("data-code-source") ?? "";
    const lang = node.getAttribute("data-code-lang") ?? "";
    return `\n${fencedCode(source, lang)}\n`;
  },
});
turndown.addRule("mdAlert", {
  filter: (node) =>
    node.nodeName === "BLOCKQUOTE" &&
    node.classList.contains("md-alert") &&
    node.hasAttribute("data-alert-type"),
  replacement: (content, node) => {
    const kind = (node.getAttribute("data-alert-type") ?? "NOTE").toUpperCase();
    const lines = content
      .trim()
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"));
    return `\n\n> [!${kind}]\n${lines.join("\n")}\n\n`;
  },
});
turndown.addRule("fencedCodeBlock", {
  filter: (node) => node.nodeName === "PRE" && !!node.querySelector("code"),
  replacement: (_content, node) => {
    const code = node.querySelector("code")!;
    const lang = [...code.classList].find((c) => c.startsWith("language-"))?.slice(9) ?? "";
    return `\n${fencedCode(codeText(code), lang)}\n`;
  },
});

// Rendered math copies back as the TeX it came from (KaTeX keeps it in a
// MathML annotation).
turndown.addRule("katex", {
  filter: (node) => node.nodeName === "SPAN" && node.classList.contains("katex"),
  replacement: (_content, node) => {
    const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    // A selection starting inside the glyphs holds no annotation: copy
    // what is visible.
    if (!tex) return node.querySelector(".katex-html")?.textContent ?? node.textContent ?? "";
    return node.parentElement?.classList.contains("katex-display")
      ? `\n\n$$\n${tex}\n$$\n\n`
      : "$" + tex + "$";
  },
});

// Very large selections make turndown janky; beyond this we let the native
// copy path handle it (plain text is fine at that size anyway).
export const MAX_COPY_HTML = 200_000;

export function selectionToMarkdown(html: string | null): string | null {
  if (!html || html.length > MAX_COPY_HTML) return null;
  try {
    return turndown.turndown(html);
  } catch {
    return null;
  }
}

// A code block's text without the line break that ends it, which pasted
// into a terminal would run the command.
export function codeText(code: Element): string {
  return (code.textContent ?? "").replace(/\r?\n$/, "");
}

// Drawn with user-select: none; Chrome still puts them in a selection's range.
export const MARKDOWN_CHROME = ".copy-btn, .md-heading-anchor, .code-card-bar, .message-actions";
const UNSELECTABLE = MARKDOWN_CHROME + ", .step-header, .subagent-header";

function codeAround(node: Node): Element | null {
  return (node instanceof Element ? node : node.parentElement)?.closest("pre, code") ?? null;
}

export function cloneSelection(range: Range) {
  const fragment = range.cloneContents();
  // cloneContents copies attributes even on partially selected ancestors.
  // Only complete cards may substitute their original source for visible text.
  for (const [boundary, edge] of [
    [range.startContainer, "firstChild"],
    [range.endContainer, "lastChild"],
  ] as const) {
    let clone: Node | null = fragment;
    for (
      let node = boundary;
      node !== range.commonAncestorContainer && clone;
      node = node.parentNode!
    ) {
      clone = clone[edge];
      if (clone instanceof Element) clone.removeAttribute("data-code-source");
    }
  }
  return fragment;
}

// The selection as markdown, or as plain text when it is all one piece of
// code: part of a path, a few lines of a block, or the whole of either.
function selectionText(): string | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  // Firefox splits a selection around what cannot be selected (a Copy button).
  const ranges = Array.from({ length: sel.rangeCount }, (_, i) => sel.getRangeAt(i));
  // A range per table cell (Firefox): the browser copies them as rows.
  if (ranges.length > 1 && ranges.some((range) => range.startContainer.nodeName === "TR")) {
    return null;
  }
  const div = document.createElement("div");
  for (const range of ranges) {
    div.appendChild(cloneSelection(range));
  }
  for (const el of div.querySelectorAll(UNSELECTABLE)) el.remove();
  const around = ranges.map((range) => codeAround(range.commonAncestorContainer));
  if (around[0] && around.every((code) => code === around[0])) return codeText(div);
  // A triple click takes the start of the next block along, an empty clone.
  // A link's code holds the code it was written with.
  const codes = [...div.querySelectorAll("code:not(.code-card code)")].filter(
    (code) => code.textContent?.trim() && !code.querySelector("code"),
  );
  if (codes.length === 1 && codes[0].textContent?.trim() === div.textContent?.trim()) {
    return codeText(codes[0]);
  }
  return selectionToMarkdown(div.innerHTML);
}

// Copy handler for rendered-markdown containers: converts the selected HTML
// back to markdown. Ordered so that any failure (conversion error, oversized
// selection, clipboard restrictions on iOS) falls through to the browser's
// native copy instead of producing an empty clipboard — preventDefault only
// runs after the clipboard has been written successfully.
export function copySelectionAsMarkdown(e: React.ClipboardEvent): void {
  const text = selectionText();
  if (!text) return;
  try {
    e.clipboardData.setData("text/plain", text);
    e.preventDefault();
  } catch {
    // Native copy proceeds.
  }
}

export { copyText } from "./copyText";
