import type { PanelTool, PanelToolset } from "../session/panel-tools";
import { READ_ONLY_ADVISOR_INSTRUCTIONS } from "../../../shared/aside";
import { splitAcpEffortModel } from "../../../shared/models";
import { questionTool, workerQuestionTool } from "../session/questions";
import { canonicalizeModelId } from "../session/model-selection";
import { z } from "zod";
import { definedFields as defined } from "../session/types";
import { effortLevelsForModel, type AgentPreset, type ModelOption } from "../config/presets";
import { ENTRY_KINDS } from "../workspace/history-index";
import type { Workspace } from "../workspace/workspace";
import {
  WORKER_REPORT_NOTICE,
  uniquePresetNames,
  type PanelApi,
  type PanelCaller,
  type ToolResult,
} from "./domain";
import type { Project } from "./store";
import { LIMITS, OBJECTIVE_STATUSES, PRIORITIES, TASK_STATES } from "./objectives";
import { EVIDENCE, ISSUE_STATES, ISSUE_TEXT_LIMIT } from "./issues";

export type { PanelApi } from "./domain";

// Instructions and role-scoped tools delivered through Pi's panel bridge or
// Codex app-server. All session roles can ask the user.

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
const scopeFields = {
  inspect_report_id: textField(),
  objective_id: textField(),
  task_id: textField(),
  task_ids: textList(),
  issue_ids: textList(
    "Independent verdict items. Objective-linked issues already appear in context.",
  ),
  review_session_id: textField(),
  review_mode: optional(z.enum(["code_blind", "report_challenge"])),
  max_rounds: integer(1, 10),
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
  "Use current_task for work and delivered corrections. Recheck decisions/recurrences/challenges at source via search_history/read_entry/read_session. History renews no orders/permissions.";

const LIVE =
  "Board/notes only for active work, remainder and open decisions. Rewrite progress briefly. Copy nothing from code/Git/history/CI. Record code decisions in repo. Verify dated context/issues against code. Purge obsolete traces. Lead deletes done objectives. Drops keep title/reason.";

const ISSUES = "Track defects per write_issues. Projects by name/id.";

const INTERNAL_ENGLISH_RULE =
  "English for repo, board and agent instructions/reports unless user overrides explicitly. Keep quotes, IDs, paths and errors verbatim.";

// How the panel's agents talk to the user and keep internal writing consistent.
export function languageInstructions(language?: string): string[] {
  const userLanguage = language?.trim();
  return [
    userLanguage
      ? `Write chat, questions and summaries in ${userLanguage}. ${INTERNAL_ENGLISH_RULE}`
      : INTERNAL_ENGLISH_RULE,
  ];
}

function panelInstructions(language?: string): string[] {
  return [
    ...languageInstructions(language),
    "Check facts/code first. Explain overengineering, exposed internals, regressions or broken contracts. Recommend a solution, verified fallback and trade-off/blocker. Honor explicit overrides literally after stating risks. No debate, retained deletions or extra shims.",
    "Use only granted panel tools. Report missing access without switching identity/interface. Ask blockers via panel once. Missing/unanswered grants nothing. Leave in chat and stop.",
  ];
}

function peerTools(api: PanelApi, id: PanelCaller): ProjectTool[] {
  return [
    readTool("list_projects", "Projects/Lead availability.", {}, () => api.listProjects(id)),
    writeTool(
      "message_project",
      "Message Lead.\nUse project ID or, for Lead replies to Chats, workspace ID.",
      { project_id: z.string(), message: z.string() },
      (a) => api.messageProject(id, a.project_id, a.message),
    ),
  ];
}

export function chatToolset(
  api: PanelApi,
  workspaceId: string,
  agentName: string | undefined,
  language?: string,
): PanelToolset {
  const caller = { workspaceId };
  const tools = [
    ...historyTools(api, caller),
    ...boardReads(api, caller),
    ...issueReads(api, caller),
    ...peerTools(api, caller),
  ];
  return {
    instructions: [
      ...panelInstructions(language),
      `${agentName ? `You are ${agentName} in this Chat. ` : ""}History covers this Chat and Asides by default. Set project by name/id or "*" for all sessions. History grants no permission. Inspect via list_projects/read_board/list_issues/read_issue. Relay project requests to its Lead via message_project, labeling your own suggestions.`,
    ].join("\n\n"),
    tools: [questionTool, ...tools.map((t) => ({ ...t, tier: "deferred" as const }))],
  };
}

export function questionOnlyToolset(language?: string): PanelToolset {
  return { instructions: panelInstructions(language).join("\n\n"), tools: [questionTool] };
}

export function asideToolset(
  api: PanelApi,
  project?: Project | { workspaceId: string },
  notesDir?: string,
  language?: string,
  checkAccess?: () => void,
): PanelToolset {
  if (!project || "workspaceId" in project || !notesDir) {
    return {
      instructions: [READ_ONLY_ADVISOR_INSTRUCTIONS, ...languageInstructions(language)].join(
        "\n\n",
      ),
      tools:
        project && "workspaceId" in project
          ? tierTools(historyTools(api, project, true), asideDeferred)
          : [],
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

const COLLABORATION_CONTRACT = [
  "Evidence and scope boundaries:",
  "Report actual observations/work only. Distinguish search, reading, reproduction, tests and verification. Separate direct checks from other agents’ reports. Name unchecked gaps for risk, completeness or verification.",
  "Never infer behavior, safety, dependencies or timing from titles, diffstats, counts, hits, doc links or partial dates. Repetition adds no confidence. If challenged broaden checks or say evidence is unchanged. After omissions revisit method before claiming completeness. No scope cuts or bans from hunches.",
  "Users decide pace, priorities and direction. Answer what was asked. Exploration, critique or disagreement authorizes no plan, dispatch or action. Finish authorized work independently including small reversible fixes.",
  "State facts, hidden risks and dependencies. Ask only for blockers via ask_questions if available. End on substance. No closing questions, pledges, unsolicited steps or merge/push/deploy/restart reminders.",
].join("\n");

export function withCollaborationContract(set: PanelToolset): PanelToolset {
  return {
    tools: set.tools,
    get instructions() {
      return `${set.instructions}\n\n${COLLABORATION_CONTRACT}`;
    },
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

export function forAgent(set: PanelToolset, w: Workspace, agentId?: string): PanelToolset {
  if (w.aside || w.agents.size <= 1 || !agentId) return set;
  const self = w.agents.get(agentId)?.info;
  if (!self) return set;
  const siblings = [...w.agents.values()].map(({ info }) => info).filter((info) => info !== self);
  const lookup = set.tools.some((tool) => tool.name === "read_session")
    ? `If users cite anything you did not say, use read_session panel tool with session_id="${w.id}" before answering. Never guess.`
    : "If the user refers to something you did not say, ask the user to quote it before answering; never invent it.";
  // Copy descriptors, not values: project-local instructions are read on backend open.
  const { instructions: _, ...fields } = Object.getOwnPropertyDescriptors(set);
  return Object.defineProperties(
    {
      tools: set.tools,
      get instructions() {
        const primary =
          w.projectLink?.role === "lead"
            ? ", primary — receives worker reports and project messages"
            : ", primary";
        const roster = siblings.map(
          ({ name, model, isDefault }) => `${name} (${model}${isDefault ? primary : ""})`,
        );
        return `${set.instructions}\n\nYou are ${self.name}. Also here: ${roster.join(", ")}. Each agent replies to the user independently and cannot see the others' turns. ${lookup}`;
      },
    },
    fields,
  );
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
      const legacy = model ? splitAcpEffortModel(model) : undefined;
      const canonical = model ? (canonicalizeModelId(models, model) ?? model) : undefined;
      const effectiveEffort =
        effort ?? (canonical && canonical !== model ? legacy?.effort : undefined);
      const defaults = [canonical, effectiveEffort && `effort ${effectiveEffort}`]
        .filter(Boolean)
        .join(", ");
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
      `You lead "${project.name}" (${project.root || "no Git repository"}).`,
      ...panelInstructions(language),
      "Judge feasibility, long-term fit, priority and direction by facts/conventions. Verify worker objections, revise or ask.",
      "Act/dispatch only for explicit work/rework, never discussion. Stay focused. No pitches/pressure. Choose executor unless named.",
      "Keep settled answers, board/notes and small clear edits here without worktrees/objectives. Unless asked otherwise delegate substantial/growing work (repro, capture, tracing, branch/PR, multi-file, slow/full tests, visuals, major rework), using worktrees for code changes.",
      "Read project_status before dispatch. Prefer fitting idle reporting workers, else name and start_session. Brief disjoint scopes, parallel paths, retirements and kept contracts per dispatch guide. Workers choose tactics/subagents. Cite explicit user decisions or verified code blockers for exclusions/bans.",
      "review_session_id routes delivery and revisions to another worker for Acceptance or Code Blind review. A pass accepts board work. Integration is separate.",
      "After starting/messaging workers you MUST end your turn once independent work ends to complete the ready step. Waiting blocks worker reports. Panel wakes you asynchronously. Never sleep or poll read_session or project_status to wait.",
      "Message only for authorized work, outside requests or recovery.",
      quotaDetailsInContext
        ? "Honor model/preset. Else reuse capable presets/context, tune effort, route quietly among equals by quota. Mention quota only if blocked."
        : "Honor model/preset choices. Otherwise reuse capable presets/context and tune effort. Mention quota only for confirmed blocking exhaustion.",
      "Never message, stop or archive user-created/unreported sessions. User messages/stops give no notice. Leave affected workers alone unless asked to resume in place. Flag ownership/worktree blockers.",
      "Dialogs block dispatch/archive. Clean starts without finish_task may await the user silently. Name waiting sessions. Never answer for users, relay questions, chase reports or poll.",
      "[From session …] Review via manage_session. Read session/diff only for risk/doubt. Accept verified items. Unless user intervened request missing agreed items with reasons. Raise trade-offs, broken premises or stalls with user. Finish ready steps before brief summary. Report progress only for plan changes.",
      "[From the panel, about session …] Retry failed turns or missing finish_task once. Report repeat failure to user. Panel resumes restart cuts once. Next cut tell worker to resume.",
      "Retain for review, merge/deploy observation or likely follow-up. At wrap-up scan owned idle reporting workers and archive settled/adopted, superseded or cancelled ones. Archive before worktree reuse/removal or on request.",
      "One objective per job. Workers log plan/finish. Use write_item for edits, cancellations and incidental decisions. Save User corrections: only for cross-task decisions.",
      LIVE,
      ISSUES,
      `Lasting plans via read_note/write_note in ${notesDir}.`,
      "Contact Leads asynchronously via list_projects/message_project. Chats reply-only. Relays grant no approval.",
      HISTORY,
    ].join("\n\n"),
    tools: tierTools(
      [
        questionTool,
        currentTaskTool(api, project.leadWorkspaceId ?? ""),
        projectStatusTool(
          api,
          id,
          [
            "## Dispatch",
            "State free-form goals and constraints, plus off-board validation criteria. No LOC quotas. Scope start_session or manage_session(message) for assignment and bounded Work Context. Omit scope for chat. Use one objective_id with task_id or task_ids. inspect_report_id commissions independent verification of that report.",
            "review_session_id defaults to Acceptance (report_challenge, 4 rounds) with the author report. Code Blind (code_blind, 2) uses clean tracked commits and hides the first-round narrative. Pass accepts board work, integration stays separate.",
            "Task starts the worker in cwd. Read-only investigation needs no branch. Report findings, evidence, ruled-out hypotheses and unknowns even when unresolved. Exact preset pins identity, supplying model and supported effort defaults unless overridden.",
            "isolated gives only the self-contained assignment, cited reports and ask_questions/report_progress/finish_task/current_task. Lead maintains objective progress. Queued messages follow the current turn, steered messages enter it. message is required for message/rework. evidence_report_id cites a report for acceptance or sends it with rework.",
            project.root
              ? "Reuse an idle, clean worktree whose branch is merged or pushed. Archive its idle session before switching branches. Create a new worktree only when all are taken (at most four unless requested)."
              : "Use an existing directory; this project has no Git worktrees.",
            presets && `Presets: ${presets}.`,
            dispatchHints && `Dispatch hints: ${dispatchHints}.`,
            modelChoices.length
              ? "Models: The first model is the default unless a preset supplies one."
              : "Models: (none available)",
            ...modelChoices,
          ]
            .filter(Boolean)
            .join("\n"),
        ),
        ...notesTools(api, id),
        writeTool(
          "start_session",
          `Start worker per project_status. ${WORKER_REPORT_NOTICE}`,
          {
            title: z.string(),
            cwd: z.string(),
            task: z.string(),
            preset: textField(),
            model: textField(),
            effort: textField(),
            ...scopeFields,
            isolated: boolField(),
          },
          (
            {
              effort,
              objective_id: objectiveId,
              task_id: taskId,
              task_ids: taskIds,
              issue_ids: issueIds,
              inspect_report_id: inspectReportId,
              review_session_id: reviewSessionId,
              review_mode: reviewMode,
              max_rounds: maxRounds,
              isolated,
              ...args
            },
            _signal,
            callId,
          ) =>
            api.startSession(
              id,
              defined({
                ...args,
                effort: nonEmpty(effort),
                objectiveId,
                taskId,
                taskIds,
                issueIds,
                inspectReportId,
                reviewSessionId,
                reviewMode,
                maxRounds,
                isolated: isolated || undefined,
              }),
              callId,
            ),
        ),
        ...historyTools(api, id),
        writeTool(
          "manage_session",
          `Message queues/restores. Archive idle. Silent accept or reasoned rework defaults to report remainder. review binds or updates review_session_id, release_review removes it. Use assignment_id plus report_id for held deliveries. Issues stay open. Require report_id if ambiguous. ${WORKER_REPORT_NOTICE}`,
          {
            action: z.enum(["message", "archive", "accept", "rework", "review", "release_review"]),
            assignment_id: textField(),
            session_id: z.string(),
            message: textField(),
            report_id: textField(),
            evidence_report_id: textField(),
            ...scopeFields,
          },
          (
            {
              action,
              session_id,
              assignment_id: assignmentId,
              message,
              objective_id: objectiveId,
              task_id,
              task_ids,
              issue_ids: issueIds,
              report_id: reportId,
              inspect_report_id: inspectReportId,
              evidence_report_id: evidenceReportId,
              review_session_id: reviewSessionId,
              review_mode: reviewMode,
              max_rounds: maxRounds,
            },
            _signal,
            callId,
          ) => {
            if (task_id !== undefined && task_ids !== undefined)
              throw new Error("Use task_id or task_ids");
            const taskIds = task_id === undefined ? task_ids : [task_id];
            if (inspectReportId !== undefined && action !== "message")
              throw new Error("inspect_report_id requires message");
            if (evidenceReportId !== undefined && action !== "accept" && action !== "rework")
              throw new Error("evidence_report_id requires accept or rework");
            if (action === "review" || action === "release_review") {
              if (
                !assignmentId ||
                message !== undefined ||
                objectiveId !== undefined ||
                taskIds !== undefined ||
                issueIds !== undefined
              )
                throw new Error("Use assignment_id and optionally a held report_id");
              if (action === "review" && !reviewSessionId)
                throw new Error("review requires review_session_id");
              if (
                action === "release_review" &&
                (reviewSessionId !== undefined ||
                  reviewMode !== undefined ||
                  maxRounds !== undefined)
              )
                throw new Error("release_review takes no binding parameters");
              return api.editReview(id, session_id, {
                assignmentId,
                reportId,
                reviewSessionId,
                reviewMode,
                maxRounds,
              });
            }
            if (assignmentId !== undefined)
              throw new Error("assignment_id requires review or release_review");
            const scoped =
              inspectReportId !== undefined ||
              objectiveId !== undefined ||
              taskIds !== undefined ||
              issueIds !== undefined ||
              reviewSessionId !== undefined ||
              reviewMode !== undefined ||
              maxRounds !== undefined;
            if (action === "archive") {
              if (message !== undefined || scoped || reportId !== undefined)
                throw new Error("archive takes only session_id");
              return api.archiveSession(id, session_id);
            }
            if (action === "message") {
              if (reportId !== undefined) throw new Error("message does not take report_id");
              if (message === undefined) throw new Error("message is required");
              if (!scoped) return api.messageSession(id, session_id, message);
            }
            if (action === "accept" && message !== undefined) throw new Error("accept is silent");
            if (action === "rework" && !message?.trim())
              throw new Error("rework needs a reason in message");
            return api.manageWork(
              id,
              session_id,
              defined({
                action,
                message,
                objectiveId,
                taskIds,
                issueIds,
                reportId,
                inspectReportId,
                evidenceReportId,
                reviewSessionId,
                reviewMode,
                maxRounds,
              }),
              callId,
            );
          },
        ),
        writeTool(
          "stop_session",
          "Stop turn and drop your queue. Direct review commissions stay assigned.",
          { session_id: z.string() },
          (a) => api.stopSession(id, a.session_id),
        ),
        ...boardTools(api, id),
        ...issueTools(api, id),
        writeTool(
          "delete_objective",
          "Delete done/duplicate/mistaken objectives, unlink dependencies/issues and return text. Drop abandoned work.",
          { objective_id: z.string() },
          (a) => api.deleteObjective(id, a.objective_id),
        ),
        ...peerTools(api, id),
      ],
      leadDeferred,
    ),
  };
}

function projectStatusTool(api: PanelApi, id: string, dispatch?: string): ProjectTool {
  return readTool(
    "project_status",
    "Workers/worktrees, active objectives, issues, board/notes sizes." +
      (dispatch ? " Dispatch and presets." : ""),
    {},
    async () => api.projectStatus(id, dispatch),
  );
}

function boardSelector(id: PanelCaller) {
  return typeof id === "string" ? textField() : z.string().min(1).describe("Project name or id");
}

function boardProject(value: unknown): string | undefined {
  if (value === undefined || typeof value === "string") return value;
  throw new Error("project must be a name or id");
}

const PROJECT_SCOPE = textField(
  'Another project\'s sessions, by name or id; "*" every session there is',
);
const HISTORY_DEPTHS = ["main", "subagents"] as const;

function historyTools(api: PanelApi, id: PanelCaller, restrictToProject = false): ProjectTool[] {
  return [
    readTool(
      "read_session",
      restrictToProject
        ? "A session's messages in this project or Chat, live or archived: the last six, the first (start) or those around a message id; with tools, their tool calls by entry."
        : "Project/Chat messages incl. archives. Last 6, start for first, tools for calls by entry.",
      {
        session_id: z.string(),
        limit: integer(1, 50),
        start: boolField(),
        around: textField("Message ID ±5, overrides start/limit"),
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
      "Search/list entries.\nNewest first with entry/session IDs. Omit query/regex to list.",
      {
        query: textField(
          'Words all in the entry, any case; "a phrase" keeps its spaces; uppercase OR joins alternatives',
        ),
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
      "Read evidence.\nUse hit number or session/message/digest. Continue via from_char.",
      {
        entry: z.union([z.number().int(), z.string().min(1)]),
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
        "Read-only SQLite.\nOne query, ≤200 rows in search_history scope.",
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
function boardReads(
  api: PanelApi,
  id: PanelCaller,
  sessionId?: string,
  restrictToProject = false,
): ProjectTool[] {
  return [
    readTool(
      "read_board",
      sessionId === undefined
        ? "List objectives (archive read-only) or get one by objective_id alone."
        : "List objectives by area or status; archived lists the read-only archive.",
      {
        ...(sessionId === undefined && { objective_id: textField() }),
        area: textField(),
        status: optional(z.enum(OBJECTIVE_STATUSES)),
        archived: boolField(),
        ...(restrictToProject ? {} : { project: boardSelector(id) }),
      },
      ({ objective_id, archived, project, ...filter }) => {
        if (objective_id !== undefined) {
          if (sessionId !== undefined || typeof objective_id !== "string")
            throw new Error("Full board reads require a permitted objective_id");
          if (archived !== undefined || filter.area !== undefined || filter.status !== undefined)
            throw new Error("objective_id cannot be combined with list filters");
          return api.readObjective(id, objective_id, boardProject(project), restrictToProject);
        }
        return api.listObjectives(
          id,
          defined({ ...filter, archived: archived || undefined }),
          boardProject(project),
          restrictToProject,
        );
      },
    ),
  ];
}

function boardTools(
  api: PanelApi,
  id: string,
  sessionId?: string,
  restrictToProject = false,
): ProjectTool[] {
  return [
    ...boardReads(api, id, sessionId, restrictToProject),
    writeTool(
      "write_objective",
      `Create area/name (title, goal 1–2 sentences) or patch. "" clears. Delete done work. Status/priority resets omitted reason. Progress ≤${LIMITS.context}, design links note:slug[@version] ≤${LIMITS.notes}.`,
      {
        objective_id: z.string(),
        title: textField(),
        goal: textField(),
        status: optional(z.enum(OBJECTIVE_STATUSES)),
        priority: optional(z.enum(PRIORITIES)),
        reason: textField(),
        progress: textField(),
        depends_on: wholeList,
        notes: textField(),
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
      "Add tasks/decisions or update by item_id. Empty outcome reopens. remove deletes.",
      {
        action: z.enum(["add", "update"]),
        objective_id: z.string(),
        item_id: textField(),
        text: textField(),
        task_state: optional(z.enum(TASK_STATES)),
        outcome: textField(`Decision ≤${LIMITS.decision}`),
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
    session: textField('Responsible session ID. "" clears ownership. Never dispatches work.'),
    issue_state: optional(z.enum(ISSUE_STATES)),
    evidence: optional(z.enum([...EVIDENCE, ""]), '"" clears'),
    tags: wholeList,
    text: textField(`What goes wrong, how common, where, how to fix (≤${ISSUE_TEXT_LIMIT})`),
    objective_ids: wholeList,
  })
  .strict();

// The issues' tools, the lead's and its workers' alike; a worker passes its
// session, whose folder's commit dates what it writes.
function issueReads(api: PanelApi, id: PanelCaller, restrictToProject = false): ProjectTool[] {
  return [
    readTool(
      "list_issues",
      "Grouped open/decision by default. Query ID/text. One line each.",
      {
        module: textField(),
        issue_states: optional(z.array(z.enum(ISSUE_STATES))),
        evidence: optional(z.array(z.enum(EVIDENCE))),
        tag: textField(),
        objective_id: textField(),
        query: textField(),
        ...(restrictToProject ? {} : { project: boardSelector(id) }),
      },
      ({ issue_states: states, objective_id: objective, project, ...filter }) =>
        api.listIssues(
          id,
          defined({ ...filter, states, objective }),
          boardProject(project),
          restrictToProject,
        ),
    ),
    readTool(
      "read_issue",
      "Full issue/group/module.",
      {
        id: textField(),
        module: textField(),
        group: textField(),
        ...(restrictToProject ? {} : { project: boardSelector(id) }),
      },
      ({ project, ...target }) =>
        api.readIssue(id, defined(target), boardProject(project), restrictToProject),
    ),
  ];
}

function issueTools(
  api: PanelApi,
  id: string,
  sessionId?: string,
  restrictToProject = false,
): ProjectTool[] {
  return [
    ...issueReads(api, id, restrictToProject),
    writeTool(
      "write_issues",
      [
        "Atomic issue patch/create.\nOnly supplied fields change. One file per module, group by fix.",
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
      "Manage modules/groups.\nTitle required on creation. Shared notes/objectives. Remove only empty ones.",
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
      "Delete issues after merge or invalidation. Cite PR/commit or reason. Returns text.",
      {
        ids: z.array(z.string()),
        fixed_by: z.string(),
      },
      (a) => api.closeIssues(id, a.ids, a.fixed_by),
    ),
  ];
}

const REPORT_REFUSAL =
  "Only the session's own agent reports to the project's lead. Put this in your final reply instead: it goes to the agent that started you.";

// What an isolated worker is told instead.
const OWN_TASK =
  "Use only this task, repo, messages and explicitly cited reports. Project board, notes, issues, history, other sessions and backing files are off-limits. Recall via current_task after compaction or uncertainty. Remove replaced traces repo-wide including tests/docs/guides/skills/scripts/comments and name them in finish_task.";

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
        `You work directly with the user in ${scope}. Neither take assignments from nor report to the Lead.`,
        ...panelInstructions(language),
        `Board, issues and session access are read-only (read_board, list_issues, read_issue, project_status and history). ${!isolated ? `Use read_note for markdown notes under ${notesDir}. ` : ""}Check dated context and issues against code before acting.`,
        HISTORY,
      ].join("\n\n"),
      tools: tierTools(
        [
          questionTool,
          currentTaskTool(api, workspaceId, isolated),
          ...projectTools.filter((t) => t.access === "read"),
        ],
        unreportedDeferred,
      ),
    };
  return {
    instructions: [
      `You are a session of project ${scope}. Its lead assigns tasks; the user may also message you directly.`,
      ...panelInstructions(language),
      "Own scoped decisions without sign-off. No hacks or silently weakened contracts. Delete retired paths, shims and obsolete assertions first, retaining active coverage. If checks, tests or builds keep failing without a new hypothesis, stop retrying and diagnose the cause. If unresolved report evidence and gaps.",
      "Use report_progress only for Lead action on broken premises, blockers or ambiguity code/docs cannot resolve. Give evidence and needed decision. No milestones/status. Ask users directly about product, taste and extra authorization. Discussion authorizes no execution.",
      "Pi subagents preauthorized. Separate parallel writers by disjoint files or worktree: true.",
      "For autonomous Lead tasks/follow-ups call finish_task once per completion/cancellation with changes, branch/commits/PR, remainder, removed traces and a brief User corrections: line if redirected. It moves covered tasks to review pending Lead acceptance.",
      "[From the project lead] and [From the panel] identify senders. Others are users. Check facts and answer users first, then resume. Apply user redirects and Lead updates before resuming. Answer Lead follow-ups directly on stop or via report_progress while running.",
      "After user critique, stop or iteration, reply and wait even after revised commits/reports. No finish_task until explicit user sign-off, request to report back or completion of a later Lead follow-up within scope.",
      ...(isolated
        ? [OWN_TASK]
        : [
            "Assignments start doing. Mark pickups doing. Delete obsolete items before finish_task records progress. Otherwise write only plan changes, decisions and cross-board findings.",
            "Search repo (code/tests/docs/skills/scripts/comments) and board by name. Keep valid references, remove obsolete ones and name retired objectives in finish_task.",
            LIVE,
            ISSUES,
            `Use read_note/write_note under ${notesDir}. Call current_task if unclear after compaction. Read sessions (project_status, read_session) rather than asking the user.`,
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
  restrictToProject = false,
): ProjectTool[] {
  return [
    ...boardTools(api, projectId, sessionId, restrictToProject),
    ...issueTools(api, projectId, sessionId, restrictToProject),
    ...(showNotes ? notesTools(api, projectId) : []),
    projectStatusTool(api, projectId),
    ...historyTools(api, projectId, restrictToProject),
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
    readTool("read_note", "List versions/read slug.", { slug: slug.optional() }, ({ slug }) =>
      JSON.stringify(slug === undefined ? api.listNotes(id) : api.readNote(id, slug)),
    ),
    writeTool(
      "write_note",
      "Write note.\nPass current version or null for new only.",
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
    objective_id: textField("Omit unless disambiguating multiple objectives"),
    assignment_id: textField("Omit unless choosing among multiple scoped assignments"),
    task_ids: textList(
      "Partial subset of assigned tasks; omit both task_ids and issue_ids to submit all",
    ),
    issue_ids: textList(
      "Partial subset of independently assigned verdict issues only; omit for objective-linked issues",
    ),
    verdict: optional(z.enum(["pass", "rework", "escalate"]), "Required for host-routed reviews"),
  };
  return [
    writeTool(
      "report_progress",
      "Wake Lead only for necessary intervention. Briefly give blocker, evidence and decision needed. No status updates.",
      { text: z.string() },
      (a, _signal, callId) => api.workerReport(workspaceId, a.text, false, undefined, callId),
      REPORT_REFUSAL,
    ),
    writeTool(
      "finish_task",
      "Submit completed/cancelled assignment for Lead acceptance. Omit assignment_id, objective_id, task_ids, and issue_ids to finish the single active assignment (or an unscoped Lead request). Include review verdict when assigned and User corrections: if redirected. After user critique/rework require explicit sign-off, request to report back or later in-scope Lead request. Unrelated replies never release work.",
      isolated
        ? {
            summary: finishShape.summary,
            assignment_id: finishShape.assignment_id,
            task_ids: finishShape.task_ids,
            issue_ids: finishShape.issue_ids,
            verdict: finishShape.verdict,
          }
        : finishShape,
      (
        {
          summary,
          progress: context,
          objective_id: objectiveId,
          assignment_id: assignmentId,
          task_ids: taskIds,
          issue_ids: issueIds,
          verdict,
        }: z.infer<z.ZodObject<typeof finishShape>>,
        _signal,
        callId,
      ) =>
        api.workerReport(
          workspaceId,
          summary,
          true,
          defined({ context, objectiveId, assignmentId, taskIds, issueIds, verdict }),
          callId,
        ),
      REPORT_REFUSAL,
    ),
    currentTaskTool(api, workspaceId, isolated, true),
  ];
}

function currentTaskTool(api: PanelApi, workspaceId: string, isolated = false, reporting = false) {
  const paging = {
    report_id: textField("Read one delivered report reference"),
    offset: integer(0, undefined, "Use next_offset for the next page"),
  };
  const objective = { objective_id: textField() };
  const shape = reporting
    ? isolated
      ? paging
      : { ...objective, ...paging }
    : isolated
      ? {}
      : objective;
  return readTool(
    "current_task",
    (isolated ? "Your assigned tasks" : "Board work by objective") +
      " and delivered corrections." +
      (reporting ? " Supply report_id alone to page through cited evidence." : ""),
    shape,
    ({
      objective_id,
      report_id,
      offset,
    }: {
      objective_id?: string;
      report_id?: string;
      offset?: number;
    }) => {
      if (reporting && report_id !== undefined) {
        if (objective_id !== undefined) throw new Error("Read one report or objective at a time");
        return api.readReport(workspaceId, report_id, offset ?? 0);
      }
      if (offset !== undefined) throw new Error("offset needs report_id");
      return api.currentTask(workspaceId, objective_id);
    },
  );
}
