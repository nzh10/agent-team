import { readdir } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { excludesMatch, parseSearchQuery, scoreFileClauses } from "../../../shared/search-query";
import { SEARCH_FILES_PAGE_SIZE, SEARCH_NOTES_PAGE_SIZE } from "../../../shared/ws-protocol";
import type { SearchHit, SearchScope } from "../../../shared/workspace-types";
import type { Project } from "../project/store";
import type { ProjectManager } from "../project/manager";
import { readNote } from "../project/notes";
import { repoHits, searchRoot } from "../repo/search";
import { formulaText, originalPosition } from "../workspace/history-formula";
import type { HistoryService, NamedSession } from "../workspace/history-service";
import {
  bestLineTermMatch,
  hasFtsPrefilter,
  type EntryKind,
  type SearchQuery,
} from "../workspace/history-index";

export interface SearchHitsPage {
  hits: SearchHit[];
  more: boolean;
}

type SearchProject = Pick<
  Project,
  "id" | "name" | "root" | "leadWorkspaceId" | "createdAt" | "archivedAt"
>;
type ProjectSearch = { projects: readonly SearchProject[]; query: string };

function destination(p: SearchProject) {
  return p.leadWorkspaceId
    ? {
        projectId: p.id,
        workspaceId: p.leadWorkspaceId,
        workspaceName: p.name,
        timestamp: p.createdAt,
        messageId: "",
      }
    : null;
}

export function memoryHits(
  store: import("../memory/store").MemoryStore,
  parsed: ReturnType<typeof parseSearchQuery>,
  projects: string[] | undefined,
  offset: number,
): SearchHitsPage {
  const cards = store.searchActive(
    parsed.clauses,
    parsed.excludes,
    projects,
    SEARCH_NOTES_PAGE_SIZE + 1,
    offset,
  );
  return {
    more: cards.length > SEARCH_NOTES_PAGE_SIZE,
    hits: cards
      .slice(0, SEARCH_NOTES_PAGE_SIZE)
      .map(({ id, updatedAt, projectScope, ...memory }) => ({
        kind: "memory",
        workspaceId: "",
        workspaceName: "Memory",
        messageId: "",
        targetId: id,
        projectId: projectScope ?? undefined,
        timestamp: updatedAt,
        snippet: memory.content.slice(0, 180),
        memory,
      })),
  };
}

export async function noteHits(
  manager: ProjectManager,
  { projects, query }: ProjectSearch,
  signal: AbortSignal,
  offset = 0,
): Promise<SearchHitsPage> {
  const parsed = parseSearchQuery(formulaText(query));
  if (parsed.authors.length || !parsed.clauses.length) return { hits: [], more: false };
  const hits: SearchHit[] = [];
  for (const p of projects) {
    if (signal.aborted) break;
    const common = destination(p);
    const dir = manager.paths(p.id)?.notesDir;
    if (!common || !dir) continue;
    let scanned = 0;
    for (const name of (await readdir(dir).catch(() => [])).sort()) {
      if (!name.endsWith(".md")) continue;
      // readNote is synchronous. Yield between batches for superseding socket requests.
      if (scanned > 0 && scanned % 8 === 0) await setImmediate();
      scanned++;
      if (signal.aborted) return { hits, more: false };
      let note;
      try {
        note = readNote(dir, name.slice(0, -3));
      } catch {
        continue; // Missing, invalid or unsafe note.
      }
      const text = `${note.slug} ${note.content}`;
      const lower = formulaText(text).toLowerCase();
      const matchedClause = parsed.clauses.find((clause) =>
        clause.every((t) => lower.includes(t.toLowerCase())),
      );
      if (matchedClause && !excludesMatch(lower, parsed.excludes)) {
        if (offset > 0) {
          offset--;
          continue;
        }
        if (hits.length === SEARCH_NOTES_PAGE_SIZE) return { hits, more: true };
        const at = originalPosition(text, lower.indexOf(matchedClause[0].toLowerCase()));
        hits.push({
          ...common,
          kind: "note",
          targetId: note.slug,
          snippet: text.slice(Math.max(0, at - 60), at + 140),
        });
      }
    }
  }
  return { hits, more: false };
}

export async function repoHitsPage(
  { projects, query }: ProjectSearch,
  signal: AbortSignal,
  { activeProjectId, offset = 0 }: { activeProjectId?: string; offset?: number } = {},
): Promise<SearchHitsPage> {
  const parsed = parseSearchQuery(query);
  if (parsed.authors.length || !parsed.clauses.length) return { hits: [], more: false };
  const roots = new Set<string>();
  const files: SearchHit[] = [];
  const code: SearchHit[] = [];
  const activeProject = activeProjectId
    ? projects.find((p) => p.id === activeProjectId)
    : undefined;
  const remaining = activeProject ? projects.filter((p) => p !== activeProject) : projects;
  const queue = remaining.values();
  async function scanProject(p: SearchProject) {
    const common = destination(p);
    if (!common || p.archivedAt || !p.root || signal.aborted) return;
    const key = await searchRoot(p.root, signal).catch(() => null);
    if (!key || roots.has(key) || signal.aborted) return;
    roots.add(key);
    // Rank bounded per-project hits globally before slicing the page.
    const repoLimit = offset + SEARCH_FILES_PAGE_SIZE + 1;
    for (const hit of await repoHits(p.root, parsed, signal, repoLimit)) {
      (hit.kind === "file" ? files : code).push({ ...common, ...hit });
    }
  }
  async function scan() {
    for (const p of queue) {
      if (signal.aborted) return;
      await scanProject(p);
    }
  }
  // Reserve the active project's Git common dir before scanning siblings so a
  // linked worktree from another project cannot claim its root first.
  if (activeProject) await scanProject(activeProject);
  await Promise.all([scan(), scan()]);
  const projectBoost = (hit: SearchHit) =>
    activeProjectId && hit.projectId === activeProjectId ? 1 : 0;
  // Total deterministic ordering across concurrent project scans so pagination
  // offsets never skip or repeat hits when projects finish in different orders.
  files.sort(
    (a, b) =>
      projectBoost(b) - projectBoost(a) ||
      scoreFileClauses(b.path ?? "", parsed.clauses) -
        scoreFileClauses(a.path ?? "", parsed.clauses) ||
      (a.path?.length ?? 0) - (b.path?.length ?? 0) ||
      (a.path ?? "").localeCompare(b.path ?? "") ||
      (a.projectId ?? "").localeCompare(b.projectId ?? ""),
  );
  // Keep each repository's native path/line order. Re-sorting its growing
  // prefix with localeCompare would move hits across already delivered pages.
  code.sort(
    (a, b) =>
      projectBoost(b) - projectBoost(a) || (a.projectId ?? "").localeCompare(b.projectId ?? ""),
  );
  const pageFiles = files.slice(offset, offset + SEARCH_FILES_PAGE_SIZE);
  const pageCode = code.slice(offset, offset + SEARCH_FILES_PAGE_SIZE);
  return {
    hits: [...pageFiles, ...pageCode],
    more:
      files.length > offset + SEARCH_FILES_PAGE_SIZE ||
      code.length > offset + SEARCH_FILES_PAGE_SIZE,
  };
}

const SNIPPET_BEFORE = 24;
const SNIPPET_AFTER = 56;
const MULTI_BEFORE = 18;
const MULTI_AFTER = 34;

function clipSnippet(line: string, at: number, before: number, after: number): string {
  const start = Math.max(0, at - before);
  const end = Math.min(line.length, at + after);
  return `${start > 0 ? "..." : ""}${line.slice(start, end)}${end < line.length ? "..." : ""}`;
}

export interface AuthorFilter {
  agentIds?: string[];
  role?: "user" | "agent";
}

export async function sidebarHitsPage(
  history: HistoryService,
  query: string,
  sessions: (NamedSession & { aside?: boolean; projectId?: string })[],
  limit: number,
  {
    palette = false,
    projectScoped,
    session,
    author,
    offset = 0,
  }: {
    palette?: boolean;
    projectScoped?: boolean;
    session?: SearchScope;
    author?: AuthorFilter;
    offset?: number;
  } = {},
): Promise<SearchHitsPage> {
  const parsed = parseSearchQuery(palette ? formulaText(query) : query);
  const { clauses, excludes } = parsed;
  const hasAuthor = !!(author?.role || author?.agentIds !== undefined);
  if (clauses.length === 0 && !session && !hasAuthor) return { hits: [], more: false };
  const allTerms = clauses.flat();
  const names = new Map(sessions.map((s) => [s.id, s]));
  if (session && !names.has(session.workspaceId)) return { hits: [], more: false };
  const multiTerm = clauses.some((c) => c.length > 1);
  const search = (kinds: EntryKind[], depth?: SearchQuery["depth"], pageOffset = 0) => {
    const filter: SearchQuery = {
      palette,
      // Preserve literal quotes and boolean expressions before searchNamed strips title terms.
      cjkFallback:
        palette && depth === "main" && allTerms.length === 1 && !parsed.richClauses[0][0].quoted,
      terms: clauses.length === 1 ? clauses[0] : [],
      ...(clauses.length > 1 && { clauses }),
      ...(excludes.length > 0 && { excludes }),
      ...(author?.role && { role: author.role }),
      ...(author?.agentIds !== undefined && !session?.agentId && { agentIds: author.agentIds }),
      kinds,
      depth,
      limit: depth === "main" ? limit : Math.ceil(limit / 3),
      ...(pageOffset > 0 && { offset: pageOffset }),
      lines: multiTerm ? 2 : 1,
      rank: "relevance",
    };
    // A selected session is already known. Match all terms in prose, even
    // those that happen to occur in the session title.
    return session
      ? history.search({
          ...filter,
          sessions: [session.workspaceId],
          agentId: session.agentId,
          hints: false,
        })
      : history.searchNamed(filter, sessions);
  };
  const searches = [search(["said"], "main", offset)];
  if (offset === 0 && palette && !session && !hasAuthor && hasFtsPrefilter(clauses)) {
    if (projectScoped)
      searches.push(search(["said"], "subagents"), search(["subagent", "tool_call"]));
    if (clauses.every((c) => c.length > 1 || [...c[0]].length >= 5 || c[0].startsWith("\\")))
      searches.push(search(["thinking", "tool_output"]));
  }
  const results = await Promise.all(searches);
  const more = results[0]?.more === true;
  const hits = results.flatMap((r) => r.hits);
  return {
    more,
    hits: hits.map((h) => {
      let snippet: string;
      if (multiTerm && h.lines.length >= 2) {
        snippet = h.lines
          .slice(0, 2)
          .map((entry, idx) => {
            const at =
              idx === 0 && h.snippetAt != null
                ? h.snippetAt
                : (bestLineTermMatch(entry.text, allTerms)?.at ?? 0);
            return clipSnippet(entry.text, at, MULTI_BEFORE, MULTI_AFTER);
          })
          .join(" ··· ");
      } else {
        const line = h.lines[0]?.text ?? "";
        const at = allTerms.length
          ? (h.snippetAt ?? bestLineTermMatch(line, allTerms)?.at ?? line.length)
          : 0;
        snippet = clipSnippet(line, at, SNIPPET_BEFORE, SNIPPET_AFTER);
      }
      return {
        workspaceId: h.session,
        ...(h.agentId && { agentId: h.agentId }),
        workspaceName: names.get(h.session)?.name ?? h.session,
        ...(palette && {
          ...(h.tier != null && { tier: h.tier }),
          projectId: names.get(h.session)?.projectId,
          kind: names.get(h.session)?.aside
            ? ("aside" as const)
            : h.kind === "said" && h.depth
              ? ("subagent" as const)
              : h.kind === "error"
                ? undefined
                : h.kind,
        }),
        messageId: h.message,
        timestamp: h.ts,
        snippet,
      };
    }),
  };
}

export async function sidebarHits(
  history: HistoryService,
  query: string,
  sessions: (NamedSession & { aside?: boolean })[],
  limit: number,
  opts: {
    palette?: boolean;
    projectScoped?: boolean;
    session?: SearchScope;
    author?: AuthorFilter;
  } = {},
): Promise<SearchHit[]> {
  return (await sidebarHitsPage(history, query, sessions, limit, opts)).hits;
}
