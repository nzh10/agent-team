import type { PanelTool, PanelToolset } from "../session/panel-tools";
import { READ_ONLY_ADVISOR_INSTRUCTIONS } from "../../../shared/aside";
import { questionTool, workerQuestionTool } from "../session/questions";
import { z } from "zod";
import { definedFields as defined } from "../session/types";
import { effortLevelsForModel, type AgentPreset, type ModelOption } from "../config/presets";
import { ENTRY_KINDS, type EntryKind } from "../workspace/history-index";
import { type Note, type NoteSummary } from "./notes";
import type { Project } from "./store";
import {
  LIMITS,
  OBJECTIVE_STATUSES,
  PRIORITIES,
  TASK_STATES,
  type ObjectiveStatus,
  type Priority,
  type TaskState,
} from "./objectives";
import { EVIDENCE, ISSUE_STATES, ISSUE_TEXT_LIMIT } from "./issues";
import type { GroupPatch, IssueFilter, IssuePatch } from "./issue-board";

// Instructions and role-scoped tools delivered through Pi's panel bridge or
// Codex app-server. All session roles can ask the user.

export interface StartSessionArgs {
  title: string;
  cwd: string;
  task: string;
  preset?: string;
  model?: string;
  effort?: string;
  objectiveId?: string;
  taskId?: string;
  isolated?: boolean;
}

// Fields to set on an objective; given lists replace the old ones.
export interface ObjectivePatch {
  id: string;
  title?: string;
  goal?: string;
  status?: ObjectiveStatus;
  priority?: Priority;
  reason?: string;
  context?: string;
  dependsOn?: string[];
  notes?: string;
}

// A task's text and state, or a decision's question and outcome ("" reopens);
// remove deletes the item.
export interface ItemPatch {
  text?: string;
  state?: TaskState;
  outcome?: string;
  remove?: boolean;
}

// What a worker's finish_task also writes: its objective's new context.
export interface FinishPatch {
  context?: string;
  objectiveId?: string;
}

export interface HistorySearch {
  query?: string;
  regex?: string;
  in?: EntryKind[];
  tool?: string;
  call?: string;
  folder?: string;
  session?: string;
  message?: string;
  since?: number;
  until?: number;
  depth?: "main" | "subagents";
  caseSensitive?: boolean;
  project?: string;
  restrictToProject?: boolean;
  limit: number;
  offset: number;
  lines?: number;
  context?: number;
}

export type ObjectiveFilter = { area?: string; status?: string; archived?: boolean };
type IssueTarget = Pick<IssuePatch, "id" | "module" | "group">;
type ToolResult = string | Promise<string>;

export interface PanelApi {
  projectStatus(projectId: string, dispatch?: string): Promise<string>;
  startSession(projectId: string, args: StartSessionArgs): ToolResult;
  readSession(
    projectId: string,
    sessionId: string,
    count: number,
    around?: string,
    tools?: boolean,
    start?: boolean,
    restrictToProject?: boolean,
  ): Promise<string>;
  searchHistory(projectId: string, search: HistorySearch): Promise<string>;
  readEntry(
    projectId: string,
    entry: number,
    from: number,
    count: number,
    fromChar: number,
    restrictToProject?: boolean,
  ): Promise<string>;
  queryHistory(
    projectId: string,
    query: string,
    project?: string,
    restrictToProject?: boolean,
  ): Promise<string>;
  messageSession(projectId: string, sessionId: string, text: string): string;
  stopSession(projectId: string, sessionId: string): string;
  archiveSession(projectId: string, sessionId: string): string;
  listObjectives(projectId: string, filter: ObjectiveFilter): string;
  readObjective(projectId: string, id: string): Promise<string>;
  // sessionId: the worker session that made the call, if one did.
  writeObjective(projectId: string, patch: ObjectivePatch, sessionId?: string): Promise<string>;
  addItems(
    projectId: string,
    objectiveId: string,
    tasks: string[],
    decisions: string[],
  ): ToolResult;
  updateItem(
    projectId: string,
    objectiveId: string,
    itemId: string,
    patch: ItemPatch,
    sessionId?: string,
  ): ToolResult;
  deleteObjective(projectId: string, id: string): ToolResult;
  listIssues(projectId: string, filter: IssueFilter): string;
  readIssue(projectId: string, target: IssueTarget): Promise<string>;
  // sessionId: the worker session that made the call, if one did.
  writeIssues(projectId: string, patches: IssuePatch[], sessionId?: string): Promise<string>;
  writeIssueGroup(projectId: string, patch: GroupPatch): ToolResult;
  closeIssues(projectId: string, ids: string[], fixedBy: string): ToolResult;
  listProjects(projectId: string): string;
  messageProject(projectId: string, targetId: string, text: string): string;
  listNotes(projectId: string): NoteSummary[];
  readNote(projectId: string, slug: string): Note;
  writeNote(
    projectId: string,
    slug: string,
    content: string,
    expectedVersion?: string | null,
  ): Promise<NoteSummary>;
  workerReport(
    workspaceId: string,
    text: string,
    final: boolean,
    finish?: FinishPatch,
    callId?: string,
  ): Promise<string>;
  currentTask(workspaceId: string, objectiveId?: string): Promise<string>;
  // Throws when the session no longer reports to the lead: its write tools
  // may outlive the switch in a running turn.
  checkReporting(workspaceId: string): void;
}

function optional<T extends z.ZodType>(schema: T, description?: string): z.ZodOptional<T> {
  const field = schema.optional();
  return description === undefined ? field : field.describe(description);
}

const textField = (description?: string) => optional(z.string(), description);
const boolField = (description?: string) => optional(z.boolean(), description);

const textList = (description?: string) => optional(z.array(z.string()), description);
const wholeList = textList("The whole list");
const integer = (min: number, max?: number, description?: string) => {
  const schema = z.number().int().min(min);
  return optional(max === undefined ? schema : schema.max(max), description);
};

type ProjectTool = PanelTool;

type ToolHandler<S extends z.ZodRawShape> = (
  args: z.infer<z.ZodObject<S>>,
  signal?: AbortSignal,
  callId?: string,
) => ToolResult;

function defineTool<S extends z.ZodRawShape>(
  access: ProjectTool["access"],
  name: string,
  description: string,
  shape: S,
  invoke: ToolHandler<S>,
  subagentRefusal?: string,
): ProjectTool {
  return {
    name,
    tier: "core",
    strictArgs: true,
    access,
    description,
    shape,
    // Pi and Codex parse this shape before calling the erased handler.
    handler: async (args, signal, callId) =>
      invoke(args as z.infer<z.ZodObject<S>>, signal, callId),
    ...(subagentRefusal && { subagentRefusal }),
  };
}

function readTool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  invoke: ToolHandler<S>,
): ProjectTool {
  return defineTool("read", name, description, shape, invoke);
}

function writeTool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  invoke: ToolHandler<S>,
  subagentRefusal?: string,
): ProjectTool {
  return defineTool("write", name, description, shape, invoke, subagentRefusal);
}

const nonEmpty = (value?: string) => value || undefined;

// UTC unless the time says otherwise, as the history prints them.
function time(name: string, value?: string): number | undefined {
  if (value === undefined) return;
  const t = Date.parse(/T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(value) ? `${value}Z` : value);
  if (Number.isNaN(t)) throw new Error(`${name}: not a date or time: ${value}`);
  return t;
}

const historyDeferred = ["search_history", "read_entry", "query_history"];
const leadDeferred = new Set([
  ...historyDeferred,
  "write_issues",
  "write_issue_group",
  "write_note",
  "list_projects",
  "message_project",
]);
const workerDeferred = new Set([
  ...historyDeferred,
  "project_status",
  "read_session",
  "read_board",
  "write_objective",
  "write_item",
  "close_issues",
  "write_issues",
  "write_issue_group",
  "write_note",
]);
const unreportedDeferred = new Set(historyDeferred);
const asideDeferred = new Set(["read_session", ...historyDeferred]);

function tierTools(tools: PanelTool[], deferred: ReadonlySet<string>): PanelTool[] {
  return tools.map((tool) => (deferred.has(tool.name) ? { ...tool, tier: "deferred" } : tool));
}

// What the history tools reach, the lead's and its workers' alike.
const HISTORY =
  "For past work, search_history searches every recorded session; read_entry and read_session read on from a hit.";

// What the board and the notes hold, the lead's and its workers' alike.
const LIVE =
  "Board and notes hold only live state: active work, remainder, and open decisions. Rewrite progress to a few current lines; copy nothing code, git, history, or CI show. Put code-shaping decisions in the repo too. Delete what is obsolete, keeping nothing as legacy; done objectives are deleted by lead; dropped ones keep title/reason only. Check timestamped contexts/issues against code.";

const ISSUES =
  "Track known defects as project issues; write_issues explains how to keep and close them.";

const INTERNAL_ENGLISH_RULE =
  "Write repo artifacts, board entries, and agent instructions/reports in English unless the user explicitly asks otherwise. Keep quoted user text, identifiers, paths, and error messages verbatim.";

// How the panel's agents talk to the user and keep internal writing consistent.
export function languageInstructions(language?: string): string[] {
  const userLanguage = language?.trim();
  return [
    userLanguage
      ? `Write user-facing chat, questions, and summaries in ${userLanguage}. ${INTERNAL_ENGLISH_RULE}`
      : INTERNAL_ENGLISH_RULE,
  ];
}

const ENGINEERING_JUDGMENT =
  "Check code and facts before advising or acting, aiming for the cleanest fit. Handle small, reversible improvements yourself; if a plan is overbuilt, leaks internals, weakens behavior, or breaks a core/public contract, say why and what you recommend instead, with a verified fallback and trade-off or blocker. Once risks are stated, follow explicit user overrides/confirmations literally—no arguing back, retained deleted state, or unrequested shims.";

function panelInstructions(language?: string): string[] {
  return [
    ...languageInstructions(language),
    ENGINEERING_JUDGMENT,
    "For blocking decisions, use the panel question tool (questions may go unanswered, giving no authorization—do not re-ask; if unanswered or missing, leave it in chat and stop). Use only the panel tools granted to this session; if one is unavailable, tell the user what you could not do, never using another interface or identity.",
  ];
}

export function standaloneToolset(language?: string): PanelToolset {
  return { instructions: panelInstructions(language).join("\n\n"), tools: [questionTool] };
}

export function asideToolset(
  api: PanelApi,
  project?: Project,
  notesDir?: string,
  language?: string,
  checkAccess?: () => void,
): PanelToolset {
  if (!project || !notesDir) {
    return {
      instructions: [READ_ONLY_ADVISOR_INSTRUCTIONS, ...languageInstructions(language)].join(
        "\n\n",
      ),
      tools: [],
    };
  }
  const readTools = sharedProjectTools(api, project.id, true, undefined, true)
    .filter((t) => t.access === "read")
    .map((t) =>
      checkAccess
        ? {
            ...t,
            handler: (a: Record<string, unknown>, signal?: AbortSignal, callId?: string) => {
              checkAccess();
              return t.handler(a, signal, callId);
            },
          }
        : t,
    );
  return {
    instructions: [
      READ_ONLY_ADVISOR_INSTRUCTIONS,
      ...languageInstructions(language),
      `You may read project "${project.name}" notes (read_note under ${notesDir}), issues (list_issues, read_issue), board (read_board), sessions (project_status, read_session), and history (search_history, read_entry, query_history). Never modify files, notes, issues, or the board.`,
    ].join("\n\n"),
    tools: tierTools(readTools, asideDeferred),
  };
}

export function withProjectLocalInstructions(
  set: PanelToolset,
  read: () => { file: string; text: string } | undefined,
): PanelToolset {
  return {
    tools: set.tools,
    // Backends can reopen within the same workspace without rebuilding its tool declarations.
    get instructions() {
      const local = read();
      if (!local) return set.instructions;
      return [
        set.instructions,
        "<project_local_instructions>",
        `Project-local instructions from ${local.file} (private YAAT instance storage, outside Git).`,
        "",
        local.text,
        "</project_local_instructions>",
      ].join("\n");
    },
  };
}

function uniquePresetNames(names: string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].filter(([, count]) => count === 1).map(([name]) => name);
}

export function selectablePresetNames(names: string[]): string {
  return uniquePresetNames(names)
    .map((name) => JSON.stringify(name))
    .join(", ");
}

export function leadToolset(
  api: PanelApi,
  project: Project,
  notesDir: string,
  models: string[],
  agentPresets: Array<Pick<AgentPreset, "name" | "model" | "effort" | "when_to_use">> = [],
  language?: string,
  modelOptions?: ModelOption[],
  quotaDetailsInContext = false,
): PanelToolset {
  const id = project.id;
  const modelChoices = models.map((model) => {
    const levels = effortLevelsForModel(model, modelOptions);
    const effort = levels === undefined ? "effort unknown" : levels.join(", ") || "no effort";
    return `- ${model} (${effort})`;
  });
  const uniqueNames = new Set(uniquePresetNames(agentPresets.map((preset) => preset.name)));
  const selectablePresets = agentPresets.filter((preset) => uniqueNames.has(preset.name));
  const presets = selectablePresets
    .map(({ name, model, effort }) => {
      const defaults = [model, effort && `effort ${effort}`].filter(Boolean).join(", ");
      return `${JSON.stringify(name)}${defaults ? ` (${defaults})` : ""}`;
    })
    .join(", ");
  const dispatchHints = selectablePresets
    .flatMap(({ name, when_to_use }) => {
      const hint = when_to_use?.trim();
      return hint ? [`${JSON.stringify(name)}: ${hint}`] : [];
    })
    .join("; ");
  return {
    instructions: [
      `You are the lead agent of the project "${project.name}" (${project.root ? `repository ${project.root}` : "no Git repository"}).`,
      ...panelInstructions(language),
      "Judge proposals by long-term fit, feasibility, priority, and direction; state your preference, trade-offs, and what would change it. When a worker flags a broken premise or hack, verify the facts and revise the plan or ask the user.",
      [
        'Discussion or answering design questions authorizes no work: act or dispatch only on explicit execution/rework requests, staying on the active problem without pitching other work or pressing for sign-off. "You" lets you pick who executes unless a session is named.',
        "Stay lightweight: answer facts settled by existing evidence, update board/notes, and make small, settled edits here without creating a worktree, objective, or worker.",
        "Delegate substantial work — investigations needing reproduction, capture, or multi-clue tracing, plus branch/PR work, multi-file changes, slow/full tests, visual checks, and non-trivial rework — using worktrees for code changes to keep main clean, unless asked to keep it here; hand off inline work if it grows.",
        "Check project_status. Prefer manage_session (message) for a fitting idle reporting worker; else start_session with a self-contained task, naming the session (for multi-module work, organize independent file groups/surfaces as clear slices). When retiring a mechanism, state kept external contracts and the retired mechanism (no LOC quotas).",
        "Message workers only for authorized work (including agreed acceptance criteria or rework), outside requests, or turn recovery below (queued runs after the current turn; steered enters it); never just to ask for a report.",
        [
          "Honor explicit user model or preset choices; otherwise pick a model capable of the task (reuse fitting presets or existing session context, and adjust effort as needed).",
          quotaDetailsInContext
            ? "Route quietly among equally capable pools by quota; never downgrade capability for quota, and mention quota only if blocked."
            : "Mention quota only if a confirmed exhausted pool blocks the choice.",
        ].join(" "),
      ].join("\n"),
      [
        "User-created or unreported sessions (marked in project_status) are not yours to message, stop, or archive.",
        "No panel notice if the user messages or stops a reporting worker: leave it alone unless asked to continue/rework there (use manage_session, not a duplicate), and surface ownership/worktree blockers.",
        "A “Your turn” badge alone does not block dispatch (check project_status), but a pending dialog does. If a worker asks the user a question, name the waiting session; never answer for the user, relay, chase, or poll.",
      ].join("\n"),
      [
        "[From session …]: Finished reports move tasks to review; mark done tasks done (dropped if called off), delete the objective once all work is done, and clear board traces of anything replaced. Save User corrections: only for cross-task decisions. Read read_session or diff only if unclear/risky. If agreed acceptance items are missing and the user has not stepped in, message that worker to finish them; bring trade-offs, broken premises, or stalled rework to the user. If the user's agreed plan has a next step that can proceed, run it before a brief summary; ask only about a decision that blocks it. Surface progress only if it changes the plan.",
        "[From the panel, about session …]: Turn failed or ended without finish_task. Retry a failure once; if it fails again, tell the user. The panel resumes a restart-cut turn once; if cut again, tell the worker to continue.",
      ].join("\n"),
      "Keep finished idle sessions visible to inspect or continue; manage_session (archive) before reusing/removing a worktree or on request.",
      "One objective per piece of work. Workers record plan changes and finish progress (read board/session). Record user decisions, even in passing; move tasks todo → doing → review → done, record outcomes, and remove obsolete items with write_item.",
      LIVE,
      ISSUES,
      `Use read_note and write_note for designs/plans under ${notesDir} outliving one task.`,
      "Other projects have their own leads: list_projects lists them; message_project sends async messages.",
      HISTORY,
    ].join("\n\n"),
    tools: tierTools(
      [
        questionTool,
        projectStatusTool(
          api,
          id,
          [
            "## Dispatch",
            project.root
              ? "Reuse an idle, clean worktree whose branch is merged or pushed. Archive its idle session before switching branches. Create a new worktree only when all are taken (at most four unless requested)."
              : "Use an existing directory; this project has no Git worktrees.",
            presets && `Presets: ${presets}.`,
            dispatchHints && `Dispatch hints: ${dispatchHints}.`,
            "Models: The first model is the default unless a preset supplies one.",
            ...modelChoices,
            !modelChoices.length && "(none available)",
          ]
            .filter(Boolean)
            .join("\n"),
        ),
        ...notesTools(api, id),
        writeTool(
          "start_session",
          "Start a worker in cwd with task as its first message. For investigations, root cause is the deliverable; read-only evidence gathering needs no feature branch. See project_status for models, presets and worktrees.",
          {
            title: z.string(),
            cwd: z.string(),
            task: z.string(),
            preset: textField(
              "Exact preset name; pins identity and supplies model and effort defaults",
            ),
            model: textField("Model override"),
            effort: textField("Reasoning effort override, one the model supports"),
            objective_id: textField(),
            task_id: textField("Requires objective_id; a todo task moves to doing"),
            isolated: boolField(
              "For one self-contained task: the worker gets only ask_questions, report_progress, finish_task and current_task, sees its own tasks and nothing else of the project, and leaves objective progress to you",
            ),
          },
          ({ effort, objective_id: objectiveId, task_id: taskId, isolated, ...args }) =>
            api.startSession(
              id,
              defined({
                ...args,
                effort: nonEmpty(effort),
                objectiveId,
                taskId,
                isolated: isolated || undefined,
              }),
            ),
        ),
        ...historyTools(api, id),
        writeTool(
          "manage_session",
          "Message a reporting worker (queued if busy), or archive an idle one. A later message restores it.",
          {
            action: z.enum(["message", "archive"]),
            session_id: z.string(),
            message: textField("Required only for message"),
          },
          ({ action, session_id, message }) => {
            if (action === "message") {
              if (message === undefined) throw new Error("message is required");
              return api.messageSession(id, session_id, message);
            }
            if (message !== undefined) throw new Error("archive does not take message");
            return api.archiveSession(id, session_id);
          },
        ),
        writeTool(
          "stop_session",
          "Stop a worker's turn and drop your messages queued for it.",
          { session_id: z.string() },
          (a) => api.stopSession(id, a.session_id),
        ),
        ...boardTools(api, id),
        ...issueTools(api, id),
        writeTool(
          "delete_objective",
          "Delete an objective that is done, a duplicate or a mistake; depends_on and issue links lose it, its text comes back in the result. Work that will not be done is dropped instead.",
          { objective_id: z.string() },
          (a) => api.deleteObjective(id, a.objective_id),
        ),
        readTool("list_projects", "The other projects and whether their lead is busy.", {}, () =>
          api.listProjects(id),
        ),
        writeTool(
          "message_project",
          "Message another project's lead; an answer comes later as a message.",
          { project_id: z.string(), message: z.string() },
          (a) => api.messageProject(id, a.project_id, a.message),
        ),
      ],
      leadDeferred,
    ),
  };
}

function projectStatusTool(api: PanelApi, id: string, dispatch?: string): ProjectTool {
  return readTool(
    "project_status",
    "Worktrees, worker sessions, active objectives, issues, and the size of the board and notes." +
      (dispatch ? " Includes model and preset dispatch choices." : ""),
    {},
    async () => api.projectStatus(id, dispatch),
  );
}

const PROJECT_SCOPE = textField(
  'Another project\'s sessions, by name or id; "*" every session there is',
);
const HISTORY_DEPTHS = ["main", "subagents"] as const;

// Reading the project's sessions and history, the lead's and its workers'
// alike: nothing here acts on another session.
function historyTools(api: PanelApi, id: string, restrictToProject = false): ProjectTool[] {
  return [
    readTool(
      "read_session",
      restrictToProject
        ? "A session's messages in this project, live or archived: the last ones, the first (start) or those around a message id; with tools, their tool calls by entry."
        : "A session's messages, any project's, live or archived: the last ones, the first (start) or those around a message id; with tools, their tool calls by entry.",
      {
        session_id: z.string(),
        limit: integer(1, 50, "How many (6)"),
        start: boolField(),
        around: textField(
          "Message id; overrides start and limit with a fixed window of five messages on each side",
        ),
        tools: boolField(),
      },
      ({ session_id, limit, around, tools, start }) =>
        api.readSession(
          id,
          session_id,
          limit ?? 6,
          around,
          tools === true,
          start === true,
          restrictToProject,
        ),
    ),
    readTool(
      "search_history",
      "Grep the project's recorded sessions, newest first: a hit is an entry with its matching lines and the ids for read_entry and read_session. Without words or a pattern it lists entries.",
      {
        query: textField('Words all in the entry, any case; "a phrase" keeps its spaces'),
        regex: textField("JavaScript, any case unless case_sensitive; ^ and $ at lines"),
        in: optional(
          z.array(z.enum(ENTRY_KINDS)),
          "Default said; with tool, tool_call and tool_output; with call, tool_output",
        ),
        tool: textField("Bash, Edit, …, or an MCP tool's own name"),
        call: textField("Outputs of calls holding this text"),
        folder: textField(),
        session_id: textField(),
        message_id: textField("A message id in that session"),
        since: textField("ISO, UTC unless it says"),
        until: textField(),
        depth: optional(z.enum(HISTORY_DEPTHS)),
        lines: integer(1, 50, "Per hit (3)"),
        context: integer(0, 20, "Around each line (0)"),
        case_sensitive: boolField(),
        ...(restrictToProject ? {} : { project: PROJECT_SCOPE }),
        limit: integer(1, 100, "(20)"),
        offset: integer(0),
      },
      ({
        in: kinds,
        since,
        until,
        depth,
        session_id: session,
        message_id: message,
        case_sensitive,
        project,
        limit,
        offset,
        ...search
      }) =>
        api.searchHistory(
          id,
          defined({
            ...search,
            project: typeof project === "string" ? project : undefined,
            in: kinds?.length ? kinds : undefined,
            since: time("since", since),
            until: time("until", until),
            depth,
            session,
            message,
            caseSensitive: case_sensitive === true,
            restrictToProject: restrictToProject || undefined,
            limit: limit ?? 20,
            offset: offset ?? 0,
          }),
        ),
    ),
    readTool(
      "read_entry",
      "An entry in full, or some of its lines; from_char reads on in a line that was cut.",
      {
        entry: z.number().int(),
        offset: integer(1, undefined, "First line, numbered from 1"),
        limit: integer(1, 2000, "(200)"),
        from_char: integer(0),
      },
      ({ entry, offset, limit, from_char }) =>
        api.readEntry(id, entry, offset ?? 1, limit ?? 200, from_char ?? 0, restrictToProject),
    ),
    readTool(
      "query_history",
      [
        "One read-only SQLite statement over the sessions search_history reaches, at most 200 rows: for counts, grouping, listing sessions.",
        "Tables: sessions(id, name, cwd, project, role, created_at, last_active, archived_at); entries(id, session, message, ts, kind, role, tool, depth, lines, call, duration_ms, text), call being a tool_output's tool_call id; messages(session, id, seq, ts, kind, status, hash, body JSON).",
        "entries_fts: trigram index of entries.text, rowid = entries.id, for words of 3+ characters (shorter: instr). regexp(pattern, text) and iregexp take JavaScript patterns. Times: ms since the epoch.",
      ].join(" "),
      { sql: z.string(), ...(restrictToProject ? {} : { project: PROJECT_SCOPE }) },
      ({ sql, project }) =>
        api.queryHistory(
          id,
          sql,
          typeof project === "string" ? project : undefined,
          restrictToProject,
        ),
    ),
  ];
}

// The board's tools, the lead's and its workers' alike. A worker passes its
// session: an objective it creates names it, a task it takes up is its.
function boardTools(api: PanelApi, id: string, sessionId?: string): ProjectTool[] {
  return [
    readTool(
      "read_board",
      sessionId === undefined
        ? "List objectives, or pass objective_id alone for one in full. archived lists the read-only archive."
        : "List objectives by area or status; archived lists the read-only archive.",
      {
        ...(sessionId === undefined && { objective_id: textField() }),
        area: textField(),
        status: optional(z.enum(OBJECTIVE_STATUSES)),
        archived: boolField(),
      },
      ({ objective_id, archived, ...filter }) => {
        if (objective_id !== undefined) {
          if (sessionId !== undefined || typeof objective_id !== "string")
            throw new Error("Full board reads require a permitted objective_id");
          if (archived !== undefined || filter.area !== undefined || filter.status !== undefined)
            throw new Error("objective_id cannot be combined with list filters");
          return api.readObjective(id, objective_id);
        }
        return api.listObjectives(id, defined({ ...filter, archived: archived || undefined }));
      },
    ),
    writeTool(
      "write_objective",
      'Create an objective (title, goal) or change one: only the fields given change, "" clears. Dropped, with its reason, keeps only its title and the reason.',
      {
        objective_id: z.string().describe("area/name"),
        title: textField(),
        goal: textField("A sentence or two"),
        status: optional(z.enum(OBJECTIVE_STATUSES), "Done work is deleted instead"),
        priority: optional(z.enum(PRIORITIES)),
        reason: textField("For the status or priority; a new one without it clears it"),
        progress: textField(`Where it stands now (changes ≤${LIMITS.context})`),
        depends_on: wholeList,
        notes: textField(`Links to design docs (changes ≤${LIMITS.notes})`),
      },
      ({ objective_id: objectiveId, progress: context, depends_on: dependsOn, ...patch }) =>
        api.writeObjective(
          id,
          defined({ ...patch, id: objectiveId, context, dependsOn }),
          sessionId,
        ),
    ),
    writeTool(
      "write_item",
      "Add tasks and decisions, or update a single item. An empty outcome reopens a decision; remove deletes the item.",
      {
        action: z.enum(["add", "update"]),
        objective_id: z.string(),
        item_id: textField("Required for update"),
        text: textField(),
        task_state: optional(z.enum(TASK_STATES)),
        outcome: textField(`Decision outcome (changes ≤${LIMITS.decision})`),
        remove: boolField(),
        tasks: optional(z.array(z.string().max(LIMITS.task))),
        decisions: optional(z.array(z.string().max(LIMITS.decision))),
      },
      ({ action, objective_id, item_id, text, task_state, outcome, remove, tasks, decisions }) => {
        if (action === "add") {
          if ([item_id, text, task_state, outcome, remove].some((v) => v !== undefined))
            throw new Error("add takes only tasks and decisions");
          return api.addItems(id, objective_id, tasks ?? [], decisions ?? []);
        }
        if (!item_id || tasks !== undefined || decisions !== undefined)
          throw new Error("update requires item_id and cannot take tasks or decisions");
        return api.updateItem(
          id,
          objective_id,
          item_id,
          defined({ text, state: task_state, outcome, remove: remove || undefined }),
          sessionId,
        );
      },
    ),
  ];
}

const issuePatch = z
  .object({
    // An empty id or module is one not given.
    id: textField("Left out, a new one gets the next MM-DD#N"),
    module: textField("Required for a new one; another moves it"),
    group: textField('"" ungroups'),
    issue_state: optional(z.enum(ISSUE_STATES)),
    evidence: optional(z.enum([...EVIDENCE, ""]), '"" clears'),
    tags: wholeList,
    text: textField(`What goes wrong, how common, where, how to fix (≤${ISSUE_TEXT_LIMIT})`),
    objective_ids: wholeList,
  })
  .strict();

// The issues' tools, the lead's and its workers' alike; a worker passes its
// session, whose folder's commit dates what it writes.
function issueTools(api: PanelApi, id: string, sessionId?: string): ProjectTool[] {
  return [
    readTool(
      "list_issues",
      "Open and to-decide issues (unless issue_states) by module and group, one line each.",
      {
        module: textField(),
        issue_states: optional(z.array(z.enum(ISSUE_STATES))),
        evidence: optional(z.array(z.enum(EVIDENCE))),
        tag: textField(),
        objective_id: textField(),
        query: textField("Words in the id or text"),
      },
      ({ issue_states: states, objective_id: objective, ...filter }) =>
        api.listIssues(id, defined({ ...filter, states, objective })),
    ),
    readTool(
      "read_issue",
      "An issue in full, or a module or group with its issues.",
      { id: textField(), module: textField(), group: textField() },
      (target) => api.readIssue(id, defined(target)),
    ),
    writeTool(
      "write_issues",
      [
        "Create or change issues, all or none: only the fields given change. Issues are known defects, one file per module, grouped by what one fix settles.",
        "State: open, decision (whether it is a defect is the user's call), accepted (not fixed until a real user hits it). Evidence: R script repro, V probe, H code reading, S still there on an earlier re-test, C another agent's, unchecked. Confirm H or C and raise its evidence before fixing; a fix brings a regression test.",
      ].join(" "),
      { issues: z.array(issuePatch) },
      ({ issues }) =>
        api.writeIssues(
          id,
          issues.map(
            ({ id: issueId, module, issue_state: state, objective_ids: objectives, ...patch }) =>
              defined({
                ...patch,
                state,
                objectives,
                id: nonEmpty(issueId),
                module: nonEmpty(module),
              }),
          ),
          sessionId,
        ),
    ),
    writeTool(
      "write_issue_group",
      "Create or change a module (no group) or a group: title (a new one needs it), notes on what its issues share, objectives for all of them; remove drops an empty one.",
      {
        module: z.string(),
        group: textField(),
        title: textField(),
        notes: textField(),
        objective_ids: wholeList,
        remove: boolField(),
      },
      ({ group, remove, objective_ids: objectives, ...patch }) =>
        api.writeIssueGroup(
          id,
          defined({ ...patch, objectives, group: nonEmpty(group), remove: remove || undefined }),
        ),
    ),
    writeTool(
      "close_issues",
      "Delete issues whose fix is merged, or that no longer hold; their text comes back in the result.",
      {
        ids: z.array(z.string()),
        fixed_by: z.string().describe("The PR or commit, or why they no longer hold"),
      },
      (a) => api.closeIssues(id, a.ids, a.fixed_by),
    ),
  ];
}

const REPORT_REFUSAL =
  "Only the session's own agent reports to the project's lead. Put this in your final reply instead: it goes to the agent that started you.";

// What an isolated worker is told instead.
const OWN_TASK =
  "You work on this one task alone from the task, repository, and messages here. The project's board, notes, issues, history, and other sessions are off-limits, including their backing files. Call current_task when unsure after a long task or compaction. finish_task moves your tasks to review. When replacing something, remove its obsolete traces across the repository (code, tests, docs, guides, skills, scripts, comments) and name what it replaced in finish_task.";

// A worker's tools; an isolated one, kept to its own task, gets only those
// that report to the lead and recall the task. One that does not report
// only reads the project.
export function workerToolset(
  api: PanelApi,
  workspaceId: string,
  project: Project,
  notesDir: string,
  isolated = false,
  unreported = false,
  language?: string,
): PanelToolset {
  const scope = `"${project.name}" (${project.root ? `repository ${project.root}` : "no Git repository"})`;
  const projectTools =
    isolated && !unreported
      ? []
      : sharedProjectTools(api, project.id, !isolated, unreported ? undefined : workspaceId);
  if (unreported)
    return {
      instructions: [
        `You are a session of the project ${scope}. The user works with you here directly: you do not report to the project's lead and take no work from it.`,
        ...panelInstructions(language),
        `You may read the project: its board (read_board), its issues (list_issues, read_issue), its sessions (project_status) and their history; you do not write to the board or the issues. ${!isolated ? `Use read_note for markdown notes under ${notesDir}. ` : ""}Contexts and issues say when and at which commit they were written: check them against the code before acting on them.`,
        HISTORY,
      ].join("\n\n"),
      tools: tierTools(
        [questionTool, ...projectTools.filter((t) => t.access === "read")],
        unreportedDeferred,
      ),
    };
  return {
    instructions: [
      `You are a session of project ${scope}. Its lead coordinates work and may assign tasks; the user may also talk to you directly.`,
      ...panelInstructions(language),
      "Own the scoped task: decide internal/authorized details yourself without sign-off, and never ship hacks or silently weaken active external contracts. When retiring a mechanism, execute Delete-First: delete paths, shims, and test assertions serving only it first (keeping active-contract coverage), keeping nothing as legacy—part of the task, not scope creep. On repeated check/test/build failures without a new hypothesis, stop blind retries and inspect root cause. Use report_progress only when the lead must act (broken premise, blocker, or ambiguity code/docs cannot settle), with evidence and the decision needed. For user choices (product, taste, unscoped authorization), ask the user—not the lead—here. Discussion tasks start work only when asked.",
      "You are pre-authorized to delegate via pi-subagents (subagent tool: worker, scout, reviewer) without waiting for a per-turn delegation request. Use parallel subagents when work splits cleanly into independent file groups/surfaces or benefits from isolated scouting/review—using strictly disjoint file ownership or worktree: true for concurrent writers—and keep single-file or tightly coupled small edits direct.",
      "Do not send status updates or milestones to the lead. When done or called off, call finish_task once summarizing changes, location (branch, commits, PR), remainder, and replaced traces removed (plus User corrections: if redirected).",
      "Prefixes: [From the project lead] (lead), [From the panel] (panel); others are the user's. Answer direct user questions first (checking needed facts) before resuming work; on a user redirect or [From the project lead] update, adjust course before continuing an old plan. Answer lead follow-ups directly (on stop, or report_progress while running); follow-up lead work ends with finish_task, later user work only if what you reported no longer holds.",
      ...(isolated
        ? [OWN_TASK]
        : [
            "Assigned board tasks start as doing; set tasks you pick up to doing. finish_task writes progress and moves doing tasks to review; delete other obsolete items first. Otherwise write only for plan changes, user decisions, or cross-board findings.",
            "Replacements finish only when old traces are gone from repo (code, tests, docs, guides, skills, scripts, comments) and board: search by name, keep what holds, and name obsolete objectives in finish_task.",
            LIVE,
            ISSUES,
            `Use read_note and write_note for notes under ${notesDir}. Call current_task if task or decisions are unclear after compaction. Read other sessions (project_status, read_session) rather than asking the user.`,
            HISTORY,
          ]),
    ].join("\n\n"),
    tools: tierTools(
      [
        workerQuestionTool,
        ...reportTools(api, workspaceId, isolated),
        ...projectTools.map((t) =>
          t.access === "write" ? whileReporting(api, workspaceId, t) : t,
        ),
      ],
      workerDeferred,
    ),
  };
}

function sharedProjectTools(
  api: PanelApi,
  projectId: string,
  showNotes: boolean,
  sessionId?: string,
  restrictHistoryToProject = false,
): ProjectTool[] {
  return [
    ...boardTools(api, projectId, sessionId),
    ...issueTools(api, projectId, sessionId),
    ...(showNotes ? notesTools(api, projectId) : []),
    projectStatusTool(api, projectId),
    ...historyTools(api, projectId, restrictHistoryToProject),
  ];
}

const noteVersion = z
  .string()
  .regex(/^[a-f0-9]{16}$/)
  .nullable()
  .optional();

function notesTools(api: PanelApi, id: string): ProjectTool[] {
  const slug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
  return [
    readTool(
      "read_note",
      "List notes and versions, or read one by slug.",
      { slug: slug.optional() },
      ({ slug }) => JSON.stringify(slug === undefined ? api.listNotes(id) : api.readNote(id, slug)),
    ),
    writeTool(
      "write_note",
      "Write a project note. Pass its current expected_version, or null to require a new note.",
      { slug, content: z.string(), expected_version: noteVersion },
      async ({ slug, content, expected_version }) =>
        JSON.stringify(await api.writeNote(id, slug, content, expected_version)),
    ),
  ];
}

function whileReporting(api: PanelApi, workspaceId: string, t: PanelTool): PanelTool {
  return {
    ...t,
    handler: async (a, signal, callId) => {
      api.checkReporting(workspaceId);
      return t.handler(a, signal, callId);
    },
  };
}

// A worker's reports to its lead and its recall of the task. An isolated
// one names no objective and writes no context: it sees neither.
function reportTools(api: PanelApi, workspaceId: string, isolated: boolean): ProjectTool[] {
  const finishShape = {
    summary: z.string(),
    progress: textField(`Your objective's progress (changes ≤${LIMITS.context})`),
    objective_id: textField("When you work on more than one"),
  };
  return [
    writeTool(
      "report_progress",
      "Send one concise message to the lead (can wake it) when a broken premise, blocker, or unresolved task ambiguity needs its action before you can finish. Include the evidence and the decision or help you need; never send status updates or milestones—use finish_task when done.",
      { text: z.string() },
      (a, _signal, callId) => api.workerReport(workspaceId, a.text, false, undefined, callId),
      REPORT_REFUSAL,
    ),
    writeTool(
      "finish_task",
      "Report the task done, or called off, to the lead, once per task; moves your doing tasks to review. Add a brief User corrections: line if the user redirected or corrected you.",
      isolated ? { summary: finishShape.summary } : finishShape,
      (
        {
          summary,
          progress: context,
          objective_id: objectiveId,
        }: z.infer<z.ZodObject<typeof finishShape>>,
        _signal,
        callId,
      ) => api.workerReport(workspaceId, summary, true, defined({ context, objectiveId }), callId),
      REPORT_REFUSAL,
    ),
    readTool(
      "current_task",
      isolated
        ? "Your task, the lead's later messages and your tasks on the board as they stand."
        : "Your task, the lead's later messages and your objectives as they stand; objective_id reads another objective in full.",
      isolated ? {} : { objective_id: textField() },
      (a: { objective_id?: string }) => api.currentTask(workspaceId, a.objective_id),
    ),
  ];
}
