import { readHistoryPart } from "./history-references";
import { recipientOf } from "../../../shared/recipients";
import { parseSearchQuery } from "../../../shared/search-query";
import * as fs from "fs";
import * as path from "path";
import { QUOTA_STALE_AFTER, type QuotaState } from "../../../shared/quota";
import { isUnsentInboxRow } from "../workspace/delivery-queue";
import { gitStatus, gitWorktrees } from "../repo/git";
import {
  type EntryInfo,
  type EntryKind,
  type EntryText,
  type SessionRow,
  type SqlValue,
} from "../workspace/history-index";
import type { HistoryService } from "../workspace/history-service";
import { isInterruptedMessage, type Message } from "../workspace/types";
import { originLabel, type Workspace } from "../workspace/workspace";
import { issueSummary } from "./issue-board";
import type { IssueStore } from "./issues";
import type { ObjectiveStore } from "./objectives";
import { inFolders, sameRoot } from "./paths";
import type { WorkerReviewView } from "./reporting";
import { oneLine, projectLead, projectMembers, sessionState } from "./session-view";
import type { ProjectStore } from "./store";
import type { ObjectiveFilter, PanelApi, PanelCaller } from "./domain";

type QueryTools = Pick<
  PanelApi,
  "projectStatus" | "searchHistory" | "readSession" | "readEntry" | "queryHistory" | "listProjects"
>;

interface ProjectQueryDeps {
  reviewView(w: Workspace): WorkerReviewView;
  baseDir: string;
  store: ProjectStore;
  quotaDetailsInContext(): boolean;
  host: {
    workspaces(): Iterable<Workspace>;
    asidesOf?(parentWorkspaceId: string): Iterable<Workspace>;
    workspace(id: string): Workspace | undefined;
    loadWorkspace(workspace: Workspace): boolean;
    readFullMessage?(workspace: Workspace, messageId: string): Message | undefined;
    history: HistoryService;
    quotaState?(): QuotaState;
  };
  objectives: {
    files(id: string): ObjectiveStore;
    sessionWork(id: string): Map<string, string[]>;
    listObjectives(projectId: string, filter: ObjectiveFilter): string;
  };
  issuesFor: (id: string) => IssueStore;
}

export function projectQueries(deps: ProjectQueryDeps): QueryTools {
  const { baseDir, store, host, objectives, issuesFor } = deps;
  // How much the board and the notes hold: what every agent reading them
  // reads.
  async function size(projectId: string): Promise<string> {
    const { board, archive } = objectives.files(projectId).sizes();
    const issues = issuesFor(projectId).size();
    const notes = await folderSize(store.notesDir(projectId));
    const describe = ({ files, bytes }: { files: number; bytes: number }, unit = "file") =>
      `${files} ${unit}${files === 1 ? "" : "s"}, ${Math.ceil(bytes / 1024)} KB`;
    return [
      `- objectives: ${describe(board)}${archive.files ? `; archive: ${describe(archive)}` : ""}`,
      `- issues: ${describe(issues, "module")}`,
      `- notes: ${describe(notes)}`,
    ].join("\n");
  }

  // The project host enumerates roots separately from anchored Asides.
  // Promotion keeps the Chat's child rooms on the same Lead workspace.
  function withAsides(w: Workspace): Workspace[] {
    return w.projectLink?.role === "worker" ? [w] : [w, ...(host.asidesOf?.(w.id) ?? [])];
  }

  function allSessions() {
    return [...host.workspaces()].flatMap(withAsides);
  }

  function readable(sessionId: string): Workspace {
    const w = host.workspace(sessionId) ?? allSessions().find((w) => w.id === sessionId);
    if (!w) throw new Error(`No session ${sessionId}`);
    return w;
  }

  // null means all sessions. A Chat has no project or repository scope.
  function target(caller: PanelCaller, project?: string, restricted = false): PanelCaller | null {
    if (project === undefined) return caller;
    if (restricted) {
      if (typeof caller !== "string")
        throw new Error("Aside history tools are restricted to the parent Chat");
      const own = store.require(caller);
      if (project !== own.id && project.toLowerCase() !== own.name.toLowerCase())
        throw new Error("Aside history tools are restricted to the current project");
      return caller;
    }
    return project === "*" ? null : store.resolveProject(undefined, project).id;
  }

  async function scope(target: PanelCaller | null): Promise<Workspace[]> {
    let sessions: Workspace[];
    if (target === null) sessions = allSessions();
    else if (typeof target === "string")
      sessions = projectMembers(host.workspaces(), target).flatMap(withAsides);
    else {
      const chat = readable(target.workspaceId);
      if (chat.projectLink || chat.aside)
        throw new Error("Chat history access is no longer available");
      sessions = withAsides(chat);
    }
    // A project's history includes archived sessions with no project in its folders.
    const root = typeof target === "string" && store.require(target).root;
    if (root) {
      const inProject = inFolders(await gitWorktrees(root));
      for (const w of host.workspaces()) {
        if (!w.isArchived || w.projectLink) continue;
        if (inProject(w.cwd)) sessions.push(w);
      }
    }
    return sessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  async function allowedSession(caller: PanelCaller, sessionId: string): Promise<Workspace> {
    const found = (await scope(caller)).find((w) => w.id === sessionId);
    if (!found) {
      const room = typeof caller === "string" ? `project ${caller}` : `Chat ${caller.workspaceId}`;
      throw new Error(`Session ${sessionId} is outside ${room}`);
    }
    return found;
  }

  function folderBase(caller: PanelCaller) {
    if (typeof caller !== "string") return readable(caller.workspaceId).cwd;
    const project = store.require(caller);
    return project.root ?? projectLead(host, project)?.cwd ?? baseDir;
  }

  return {
    async projectStatus(projectId, dispatch) {
      const project = store.require(projectId);
      const out = [
        `# ${project.name}`,
        project.root ? `Repository: ${project.root}` : "No Git repository.",
        `Notes: ${store.notesDir(projectId)}`,
      ];
      const lead = dispatch ? projectLead(host, project) : undefined;
      const pending = lead?.messages.filter((row) => row.queuedFor && isUnsentInboxRow(row)).length;
      if (pending)
        out.push(
          `Pending inbox: ${pending} worker report${pending === 1 ? "" : "s"} queued for you — end your turn to receive ${pending === 1 ? "it" : "them"}.`,
        );
      if (dispatch) out.push("", dispatch);
      const quota = host.quotaState?.();
      if (quota?.rows.length) {
        const section = quotaSection(quota, Date.now(), deps.quotaDetailsInContext());
        if (section.length) out.push("", ...section);
      }
      out.push("", "## Worktrees");
      const sessions = projectMembers(host.workspaces(), projectId).filter(
        (w) => w.projectLink?.role === "worker",
      );
      for (const wt of project.root ? await gitWorktrees(project.root) : []) {
        const git = await gitStatus(wt);
        // Which live sessions work there: a worktree no one uses can be reused.
        const users = projectMembers(host.workspaces(), projectId).filter(
          (w) => !w.isArchived && sameRoot(w.cwd, wt),
        );
        const use = users.length
          ? `in use by ${users
              .map(
                (w) =>
                  `${w.id} (${sessionState(w)}${w.projectLink?.unreported ? ", the user's own: not yours to reuse" : ""})`,
              )
              .join(", ")}`
          : "free";
        out.push(
          git
            ? `- ${wt} — ${git.branch ?? "detached"}, ${git.dirty} uncommitted, ahead ${git.ahead}, behind ${git.behind}; ${use}`
            : `- ${wt}; ${use}`,
        );
      }
      out.push("", "## Sessions");
      if (sessions.length === 0) out.push("(none)");
      const workBySession = objectives.sessionWork(projectId);
      let archived = 0;
      for (const w of sessions) {
        if (w.isArchived) {
          archived++;
          continue;
        }
        const last = w.messagesLoaded
          ? [...w.getMessages()].reverse().find((m) => m.kind === "agent")
          : undefined;
        const cut = last && (last.status === "error" || isInterruptedMessage(last));
        const state = `${sessionState(w)}${cut ? ", its last turn did not finish" : ""}`;
        const dialog = w.hasPendingDialogs ? "; pending dialog waiting for the user" : "";
        const userReview =
          w.isQuiet && w.projectedAttention.needsReview ? "; waiting for user review" : "";
        const { reviewStatus, reviewAssignments, pendingReviewItems } = deps.reviewView(w);
        const reviewNote = [
          reviewStatus
            ? `; in review ${reviewStatus.round}/${reviewStatus.maxRounds} by ${reviewStatus.reviewerName}`
            : "",
          ...(reviewAssignments ?? []).map(
            (a) =>
              `; ${a.queued ? "queued " : ""}assignment_id=${a.assignmentId}${a.reportId ? " report_id=" + a.reportId : ""}${a.review ? " " + a.review.mode + " via " + a.review.sessionId : ""}`,
          ),
          ...(pendingReviewItems ?? []).map(
            (r) => `; pending Lead review ${r.reportId} ${[...r.taskIds, ...r.issueIds].join(" ")}`,
          ),
        ].join("");
        const tasks = workBySession.get(w.id);
        const linked = tasks?.length ? ` — tasks: ${tasks.join(", ")}` : "";
        const excerpt = last ? ` — last reply: ${oneLine(last.content, 160)}` : "";
        const own = w.projectLink?.unreported ? " (the user's own: does not report to you)" : "";
        out.push(
          `- ${w.id} "${w.name}"${own} in ${w.cwd} — ${state}${dialog}${linked}${excerpt}${userReview}${reviewNote}`,
        );
      }
      if (archived)
        out.push(
          `Archived sessions: ${archived} (use read_session with an id, search_history, or query_history to inspect)`,
        );
      const active = objectives.listObjectives(projectId, { status: "active" });
      const issues = issueSummary(issuesFor(projectId).list());
      out.push(
        `\n## Active objectives\n${active}`,
        `\n## Issues\n${issues}`,
        `\n## Size\n${await size(projectId)}`,
      );
      return out.join("\n");
    },

    async searchHistory(caller, args) {
      const {
        project,
        session,
        folder,
        query,
        in: requestedKinds,
        restrictToProject,
        ...search
      } = args;
      const selected = target(caller, project, restrictToProject);
      const within = folder && inFolders([path.resolve(folderBase(selected ?? caller), folder)]);
      const rawSessions = session
        ? [restrictToProject ? await allowedSession(caller, session) : readable(session)]
        : await scope(selected);
      const sessions = rawSessions.filter((w) => !within || within(w.cwd));
      const names = new Map(sessions.map((w) => [w.id, w.name]));
      const kinds: EntryKind[] =
        requestedKinds ??
        (search.call ? ["tool_output"] : search.tool ? ["tool_call", "tool_output"] : ["said"]);
      const { clauses } = parseSearchQuery(query ?? "", { dictation: false });
      const result = await host.history.search({
        ...search,
        terms: clauses.length === 1 ? clauses[0] : [],
        ...(clauses.length > 1 && { clauses }),
        kinds,
        sessions: sessions.map((w) => w.id),
      });
      const listed = clauses.length === 0 && !search.regex;
      const out = result.hits.map((h) => {
        const call = h.call ? ` · output of #${h.call.entry}: ${oneLine(h.call.head, 100)}` : "";
        const lines = [`- ${entryHeader(h, names.get(h.session))}${call}`];
        let last = -1;
        for (const l of h.lines) {
          if (search.context && last >= 0 && l.n > last + 1) lines.push("  --");
          lines.push(`  ${l.n}${l.match || listed ? ":" : "-"} ${l.text}`);
          last = l.n;
        }
        if (h.moreLines)
          lines.push(`  (+${h.moreLines} more ${listed ? "lines" : "matching lines"})`);
        return lines.join("\n");
      });
      if (result.more) out.push(`(more: offset ${search.offset + search.limit})`);
      if (out.length === 0) {
        out.push(`(nothing matches in ${kinds.join(", ")})`);
        const elsewhere = Object.entries(result.elsewhere ?? {});
        if (elsewhere.length) {
          out.push(
            `(it does in ${elsewhere.map(([k, n]) => `${n} ${k}`).join(", ")} entries: ask with in)`,
          );
        } else if (result.elsewhereSkipped) {
          out.push("(other kinds were not scanned without a 3+ char search term: retry with in)");
        }
        if (result.tools) out.push(`(the tools used there: ${result.tools.join(", ") || "none"})`);
      }
      if (result.pending)
        out.push(`(the index is catching up: ${result.pending} messages are not searchable yet)`);
      return out.join("\n");
    },

    async readEntry(caller, entry, from, count, fromChar, restrictToProject) {
      if (typeof entry === "string") {
        const [session, message, key, ...extra] = entry.split("/");
        if (!session || !message || !key || extra.length)
          throw new Error("Invalid history reference");
        const w = restrictToProject ? await allowedSession(caller, session) : readable(session);
        if (!host.readFullMessage && !host.loadWorkspace(w))
          throw new Error("Session cannot be loaded");
        const all = readHistoryPart(w, message, key, (ws, id) =>
          host.readFullMessage?.(ws, id),
        ).split("\n");
        const lines = all.slice(from - 1, from - 1 + count);
        if (lines.length && fromChar) lines[0] = lines[0].slice(fromChar);
        return formatEntryPage(
          { from, lines, lineCount: all.length },
          `${entry} · historical evidence only`,
          fromChar,
        );
      }
      const e = await host.history.read(entry, from, count, fromChar);
      if (!e) throw new Error(`No entry #${entry}`);
      const w = restrictToProject ? await allowedSession(caller, e.session) : readable(e.session);
      return formatEntryPage(e, entryHeader(e, w.name), fromChar);
    },

    async readSession(caller, sessionId, count, around, tools, start, restrictToProject) {
      const w = restrictToProject ? await allowedSession(caller, sessionId) : readable(sessionId);
      if (!host.loadWorkspace(w)) throw new Error(`"${w.name}" cannot be loaded`);
      const agents = new Map([...w.agents.values()].map((a) => [a.info.id, a.info.name]));
      const messages = w.getMessages().filter((x) => x.kind !== "system");
      const at = around ? messages.findIndex((m) => m.id === around) : -1;
      if (around && at < 0) throw new Error(`No message ${around} in "${w.name}"`);
      const shown =
        at >= 0
          ? messages.slice(Math.max(0, at - 5), at + 6)
          : start
            ? messages.slice(0, count)
            : messages.slice(-count);
      const out = [
        `Session ${w.id} "${w.name}" in ${w.cwd} — ${sessionState(w)} · ${messages.length} messages`,
      ];
      const entries = new Map<string, Array<EntryInfo & { head: string }>>();
      for (const e of await host.history.entries(
        w.id,
        shown.map((m) => m.id),
      )) {
        const list = entries.get(e.message) ?? [];
        list.push(e);
        entries.set(e.message, list);
      }
      for (const m of shown) {
        const recipient =
          agents.size > 1 && m.kind === "user" && !m.from
            ? agents.get(recipientOf(m, messages) ?? "")
            : undefined;
        const who = m.from
          ? originLabel(m.from)
          : m.kind === "user"
            ? recipient
              ? `user → ${recipient}`
              : "user"
            : (agents.get(m.agentId ?? "") ?? "agent");
        const calls = (m.events ?? []).filter((e) => e.kind === "tool_use").length;
        const list = entries.get(m.id);
        const said = list?.find((e) => e.kind === "said" && e.depth === 0);
        out.push(
          "",
          `--- ${who} · ${new Date(m.timestamp).toISOString()} · ${m.status}${calls ? ` · ${calls} tool calls` : ""} · ${m.id}`,
          m.content.length > 3000
            ? `${m.content.slice(0, 3000)} …(truncated${said ? `: read_entry #${said.entry}` : ""})`
            : m.content,
        );
        if (!tools) continue;
        if (!list && m.events?.length) out.push("  (not indexed yet)");
        const others = list?.filter((e) => e !== said) ?? [];
        for (const e of others.slice(0, ENTRIES_SHOWN)) {
          out.push(
            `  #${e.entry} ${entryLabel(e)} · ${e.lineCount} lines${e.head ? ` · ${oneLine(e.head, 120)}` : ""}`,
          );
        }
        if (others.length > ENTRIES_SHOWN)
          out.push(
            `  (+${others.length - ENTRIES_SHOWN} more: search_history with session_id ${w.id} and message_id ${m.id})`,
          );
      }
      return out.join("\n");
    },

    // One read-only SQL statement over the histories search_history reaches.
    async queryHistory(caller, query, project, restrictToProject) {
      const selected = target(caller, project, restrictToProject);
      const sessions: SessionRow[] = (await scope(selected)).map((w) => ({
        id: w.id,
        name: w.name,
        cwd: w.cwd,
        project: w.projectLink ? (store.get(w.projectLink.projectId)?.name ?? null) : null,
        role: w.projectLink?.role ?? null,
        created_at: w.createdAt,
        last_active: w.lastActivityAt,
        archived_at: w.archivedAt,
      }));
      return queryHistoryTable(host.history, query, sessions);
    },

    listProjects(caller) {
      const projectId = typeof caller === "string" ? store.require(caller).id : undefined;
      const others = store.list().filter((p) => p.id !== projectId);
      if (others.length === 0) return "(no other projects)";
      return others
        .map((p) => {
          const lead = projectLead(host, p);
          return `- ${p.id} "${p.name}" — ${p.root ?? "no Git repository"} — lead ${lead ? sessionState(lead) : "missing"}${p.archivedAt ? " — archived" : ""}`;
        })
        .join("\n");
    },
  };
}

function quotaSection({ rows }: QuotaState, now: number, detailed: boolean): string[] {
  if (!detailed) {
    const lines = rows.flatMap((row) => {
      if (row.availability !== "available" || now - row.observedAt >= QUOTA_STALE_AFTER) return [];
      const exhausted = sortQuotaWindows(
        row.windows.filter(
          (w) => w.usedPct >= 100 && (w.resetsAt === undefined || w.resetsAt > now),
        ),
      );
      if (!exhausted.length) return [];
      const windows = exhausted.map(
        ({ label, resetsAt }) =>
          `${label} exhausted${resetsAt === undefined ? "" : formatResetCountdown(resetsAt, now)}`,
      );
      return [`- ${quotaRowName(row)}: ${windows.join("; ")}`];
    });
    return lines.length
      ? ["## Quota (confirmed exhausted; mention only if it blocks)", ...lines]
      : [];
  }

  const lines = rows.map((row) => {
    const name = quotaRowName(row);
    const unavailable = `unavailable${row.reason ? ` (${row.reason})` : ""}`;
    if (!row.windows.length)
      return `- ${name}: ${row.availability === "available" ? "ready" : unavailable}`;
    const prefix = row.availability === "available" ? "" : `${unavailable}; last known `;
    const windows = sortQuotaWindows(row.windows).map(({ label, usedPct, resetsAt }) => {
      const remaining = Math.max(0, Math.min(100, 100 - usedPct));
      const reset = resetsAt === undefined ? "" : formatResetCountdown(resetsAt, now);
      return `${label} ${Number(remaining.toFixed(2))}% left${reset}`;
    });
    const age = Math.max(0, now - row.observedAt);
    const stale = age >= QUOTA_STALE_AFTER ? ` (stale, ${formatDuration(age)} ago)` : "";
    return `- ${name}: ${prefix}${windows.join("; ")}${stale}`;
  });
  return ["## Quota (user & task fit first; route quietly, mention only if blocked)", ...lines];
}

function quotaRowName(row: QuotaState["rows"][number]): string {
  const isAntigravity = row.provider === "antigravity-acp";
  const group = (isAntigravity ? row.name.replace(/\s+Models$/i, "") : row.name).trim();
  const redundant =
    !group ||
    group.toLowerCase().replace(/[^a-z0-9]/g, "") ===
      row.provider.toLowerCase().replace(/[^a-z0-9]/g, "") ||
    (/codex/i.test(row.provider) && /^codex$/i.test(group)) ||
    (row.provider === "kimi-coding" && /^kimi(?:\s+(?:code|coding))?$/i.test(group)) ||
    (isAntigravity && /^antigravity(?:\s+acp)?$/i.test(group));
  return redundant ? row.provider : `${row.provider}/${group}`;
}

const WINDOW_HOURS: Record<string, number> = {
  monthly: 720,
  month: 720,
  weekly: 168,
  week: 168,
  daily: 24,
  day: 24,
};
const UNIT_HOURS: Record<string, number> = { s: 1 / 3600, m: 1 / 60, h: 1, d: 24, w: 168 };

function windowHours(label: string): number {
  const key = label.trim().toLowerCase();
  const match = key.match(/^(\d+(?:\.\d+)?)([smhdw])$/);
  return WINDOW_HOURS[key] ?? (match ? Number(match[1]) * UNIT_HOURS[match[2]] : -1);
}

const sortQuotaWindows = <T extends { label: string }>(windows: T[]): T[] =>
  [...windows].sort((a, b) => windowHours(b.label) - windowHours(a.label));

function formatDuration(ms: number): string {
  if (ms >= 86_400_000) return `${Number((ms / 86_400_000).toFixed(1))}d`;
  if (ms >= 3_600_000) return `${Number((ms / 3_600_000).toFixed(1))}h`;
  return `${Math.max(1, Math.round(ms / 60_000))}m`;
}

function formatResetCountdown(resetsAt: number, now: number): string {
  return resetsAt <= now ? " (past)" : ` (in ${formatDuration(resetsAt - now)})`;
}

const ENTRIES_SHOWN = 60;
// A long result must tell the reader where to resume, including inside a single line.
const LINE_CAP = 4000;
const OUTPUT_CAP = 60_000;
const CELL_CAP = 1000;
const SQL_ROWS = 200;

function entryLabel(e: Pick<EntryInfo, "kind" | "role" | "tool" | "depth">): string {
  const what =
    e.kind === "said" ? `said by ${e.role ?? "?"}` : e.tool ? `${e.kind} ${e.tool}` : e.kind;
  return e.depth > 0 ? `${what}, in a subagent` : what;
}

function entryHeader(e: EntryInfo, name: string | undefined): string {
  return `#${e.entry} · ${e.session} "${name ?? "?"}" · ${new Date(e.ts).toISOString()} · ${entryLabel(e)} · message ${e.message}`;
}

function formatEntryPage(
  e: Pick<EntryText, "from" | "lines" | "lineCount">,
  header: string,
  fromChar: number,
): string {
  if (e.lines.length === 0) return `${header} has ${e.lineCount} lines`;
  const out: string[] = [];
  let size = 0;
  for (const [i, line] of e.lines.entries()) {
    const n = e.from + i;
    const offset = i === 0 ? fromChar : 0;
    const piece =
      line.length > LINE_CAP
        ? `${line.slice(0, LINE_CAP)}…(the line goes on: offset ${n} from_char ${offset + LINE_CAP})`
        : line;
    if (out.length && size + piece.length > OUTPUT_CAP) break;
    out.push(`${n}: ${piece}`);
    size += piece.length;
  }
  const last = e.from + out.length - 1;
  out.unshift(`${header} — lines ${e.from}–${last} of ${e.lineCount}`);
  if (last < e.lineCount) out.push(`(more: offset ${last + 1})`);
  return out.join("\n");
}

async function queryHistoryTable(
  history: HistoryService,
  query: string,
  sessions: SessionRow[],
): Promise<string> {
  const r = await history.sql(query, sessions, SQL_ROWS);
  if (r.rows.length === 0) return "(no rows)";
  const cell = (v: SqlValue): string => {
    if (v == null) return "NULL";
    const t = String(v).replace(/\t/g, "  ").replace(/\n/g, "\\n");
    return t.length > CELL_CAP ? `${t.slice(0, CELL_CAP)}…(${t.length - CELL_CAP} more)` : t;
  };
  return [
    r.columns.join("\t"),
    ...r.rows.map((row) => r.columns.map((c) => cell(row[c])).join("\t")),
    `(${r.rows.length} rows${r.truncated ? `, stopped at ${SQL_ROWS}: narrow it or page with limit/offset` : ""})`,
  ].join("\n");
}

// Files under a folder and their bytes; dot files (an editor's) left out.
async function folderSize(dir: string): Promise<{ files: number; bytes: number }> {
  const out = { files: 0, bytes: 0 };
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const at = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = await folderSize(at);
      out.files += sub.files;
      out.bytes += sub.bytes;
    } else if (e.isFile()) {
      try {
        out.bytes += (await fs.promises.stat(at)).size;
        out.files++;
      } catch {
        // Gone since it was listed.
      }
    }
  }
  return out;
}
