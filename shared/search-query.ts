export interface ParsedTerm {
  text: string;
  quoted: boolean;
}

export interface ParsedSearchQuery {
  clauses: string[][];
  richClauses: ParsedTerm[][];
  excludes: string[];
  authors: string[];
}

function normalizeQuotes(text: string) {
  return text.replace(/[“”＂]/g, '"').replace(/[‘’]/g, "'");
}

// Preserve punctuation-only searches instead of turning them into match-all.
function normalizeSearchQuery(text: string) {
  const normalized = normalizeQuotes(text.trimEnd());
  return normalized.replace(/[。.，,？！?!]+$/u, "").trimEnd() || normalized;
}

// Tokenize Google/Alfred search syntax:
// - from:name / from:"Multi Word" -> author filter
// - -word / -"phrase" (not --flag or lone -) -> exclude filter
// - "quoted phrase" -> literal positive term
// - unquoted uppercase OR / AND between positive terms -> disjunction / conjunction
export function parseSearchQuery(query: string, { dictation = true } = {}): ParsedSearchQuery {
  const excludes: string[] = [];
  const authors: string[] = [];
  const terms: ParsedTerm[] = [];
  const source = dictation ? normalizeSearchQuery(query) : query;
  const pattern = /from:"([^"]+)"|from:(\S+)|-"([^"]+)"|-([^\s"-]\S*)|"([^"]+)"|(\S+)/gi;
  for (const match of source.matchAll(pattern)) {
    const author = match[1] ?? match[2];
    const exclude = match[3] ?? match[4];
    if (author !== undefined) {
      const text = author.trim();
      if (text) authors.push(text);
    } else if (exclude !== undefined) {
      const text = exclude.trim();
      if (text) excludes.push(text);
    } else {
      terms.push({ text: match[5] ?? match[6], quoted: match[5] !== undefined });
    }
  }

  // A lone -term with no positive terms or author filter (e.g. searching "-Wall")
  // has nothing to exclude from, so search for it literally.
  if (terms.length === 0 && authors.length === 0 && excludes.length > 0) {
    const literal = excludes.map((ex) => ({ text: `-${ex}`, quoted: false }));
    return {
      clauses: [literal.map((t) => t.text)],
      richClauses: [literal],
      excludes: [],
      authors: [],
    };
  }
  const isOperator = (t: ParsedTerm) => !t.quoted && (t.text === "OR" || t.text === "AND");
  const richClauses: ParsedTerm[][] = [];
  let current: ParsedTerm[] = [];
  for (const [i, token] of terms.entries()) {
    const next = terms[i + 1];
    if (isOperator(token) && current.length && next && !isOperator(next)) {
      // AND acts like whitespace. Only OR starts a new clause.
      if (token.text === "OR") {
        richClauses.push(current);
        current = [];
      }
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) richClauses.push(current);
  return {
    clauses: richClauses.map((c) => c.map((t) => t.text)),
    richClauses,
    excludes,
    authors,
  };
}

// Words, "quoted phrases" kept whole, standalone unquoted uppercase AND/OR,
// with -exclude and from:author modifiers stripped out.
export function parseQueryClauses(query: string): string[][] {
  return parseSearchQuery(query).clauses;
}

export function excludesMatch(haystack: string, excludes: readonly string[]): boolean {
  if (excludes.length === 0) return false;
  const lower = haystack.toLowerCase();
  return excludes.some((ex) => lower.includes(ex.toLowerCase()));
}

const FILE_BOUNDARY_RE = /[/\\._\-\s]/;

// Prefer exact filename and word-boundary matches over mid-word directory hits
// (so "MIT" ranks MIT-LICENSE.md well above primitives/config.ts).
function scoreFilePath(filePath: string, needle: string): number {
  const lowerPath = filePath.toLowerCase();
  const slash = Math.max(lowerPath.lastIndexOf("/"), lowerPath.lastIndexOf("\\"));
  const baseStart = slash + 1;
  const base = lowerPath.slice(baseStart);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;

  if (base === needle || stem === needle) return 400;

  const baseIdx = base.indexOf(needle);
  if (baseIdx >= 0) {
    const ch = filePath[baseStart + baseIdx];
    const camel = ch >= "A" && ch <= "Z";
    if (baseIdx === 0 || FILE_BOUNDARY_RE.test(base[baseIdx - 1]) || camel) {
      return 300 - Math.min(baseIdx, 50);
    }
    return 100 - Math.min(baseIdx, 50);
  }

  const pathIdx = lowerPath.indexOf(needle);
  if (pathIdx < 0) return -1;
  if (pathIdx === 0 || FILE_BOUNDARY_RE.test(lowerPath[pathIdx - 1])) return 200;
  return 0;
}

export function scoreFileClauses(
  filePath: string,
  clauses: readonly (readonly string[])[],
): number {
  const lower = filePath.toLowerCase();
  let best = -1;
  for (const clause of clauses) {
    if (clause.length === 0) continue;
    const cleaned = clause.map((t) => t.replace(/:\d+$/, "").toLowerCase()).filter(Boolean);
    if (cleaned.length === 0) continue;
    if (!cleaned.every((t) => lower.includes(t))) continue;
    const score = Math.max(...cleaned.map((t) => scoreFilePath(filePath, t)));
    if (score > best) best = score;
  }
  return best;
}

// Both local titles and server hits must use the same project set. A typed
// name can match multiple projects. The picker uses IDs to choose just one.
export function parsePaletteQuery<T extends { id: string; name: string }>(
  input: string,
  all: readonly T[],
) {
  const source = normalizeQuotes(input.trimStart());
  const match = /^@(?:"([^"]+)"|(\S+))(?:\s+|$)/.exec(source);
  const key = (match?.[1] ?? match?.[2])?.toLowerCase();
  const chats = key === "chats";
  let matches: T[] = [];
  if (key && !chats) {
    // A name is user-editable and can even be another project's ID.
    const exact = all.find((p) => p.id.toLowerCase() === key);
    matches = exact ? [exact] : all.filter((p) => p.name.toLowerCase() === key);
  }
  // Unrecognized tokens such as @types/node are literal search terms.
  const prefix = match && (chats || matches.length) ? match[0] : "";
  return {
    query: source.slice(prefix.length).trimEnd(),
    prefix,
    chats,
    projects: prefix ? matches : all,
    includesSession(projectId?: string) {
      if (!prefix) return true;
      return chats ? !projectId : matches.some((p) => p.id === projectId);
    },
  };
}

// History and the reader use the same bounded bigram sample for long pasted queries.
export function cjkPairs(chars: string[]) {
  // Bound the number of instr() scans even for pasted paragraphs.
  const pairs = new Set<string>();
  const count = Math.min(8, chars.length - 1);
  for (let i = 0; i < count; i++) {
    const at = Math.round((i * (chars.length - 2)) / (count - 1));
    pairs.add(chars[at] + chars[at + 1]);
  }
  return [...pairs];
}
