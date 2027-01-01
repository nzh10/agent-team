import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { indexIssues } from "../../../shared/board";
import type { Assignment, WorkScope } from "../workspace/types";
import type { Workspace } from "../workspace/workspace";
import type { ProjectBoard } from "./board";
import type { FinishPatch, ManageWork, WorkSelection } from "./domain";
import type { Objective, Task } from "./objectives";
import type { ReportJournalStore, WorkAction } from "./report-journal";

function selected({ taskIds, issueIds }: WorkSelection): boolean {
  for (const ids of [taskIds, issueIds]) {
    if (ids && (!ids.length || ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length))
      throw new Error("Supply nonempty, distinct task_ids and issue_ids or omit them");
  }
  return !!(taskIds || issueIds);
}

function covers(scope: WorkScope, part: WorkSelection): boolean {
  return (
    (part.objectiveId === undefined || part.objectiveId === scope.objectiveId) &&
    (part.taskIds ?? []).every((id) => scope.taskIds.includes(id)) &&
    (part.issueIds ?? []).every((id) => scope.issueIds.includes(id))
  );
}

function subset(scope: WorkScope, part: WorkSelection): WorkScope {
  const { objectiveId, objectiveInstanceId, taskIds, issueIds } = scope;
  return selected(part)
    ? {
        objectiveId,
        objectiveInstanceId,
        taskIds: part.taskIds ?? [],
        issueIds: part.issueIds ?? [],
      }
    : { objectiveId, objectiveInstanceId, taskIds, issueIds };
}

function remaining(scope: WorkScope, used: WorkScope[]): WorkScope {
  return {
    objectiveId: scope.objectiveId,
    objectiveInstanceId: scope.objectiveInstanceId,
    taskIds: scope.taskIds.filter((id) => !used.some((item) => item.taskIds.includes(id))),
    issueIds: scope.issueIds.filter((id) => !used.some((item) => item.issueIds.includes(id))),
  };
}

function hasItems(scope: WorkScope): boolean {
  return !!(scope.taskIds.length || scope.issueIds.length);
}

export function describeWork(scope: WorkScope): string {
  return [scope.objectiveId, ...scope.taskIds, ...scope.issueIds].filter(Boolean).join(" ");
}

// Rework keeps the original job type even when the new input references
// the inspection result instead of repeating its evidence grant.
export function isInspection(a: Assignment | undefined, journal: ReportJournalStore): boolean {
  while (a) {
    if (a.inspectReportId || a.reviewRoute) return true;
    a = a.reviewedReportId ? journal.getByReportId(a.reviewedReportId)?.assignment : undefined;
  }
  return false;
}

// Only positive delivery evidence can supply a default. A later supplement can
// replace turns.delivered, so use input rows and subtract durable submissions.
export function outstandingAssignments(
  worker: Workspace,
  leadId: string,
  journal: ReportJournalStore,
  editable = false,
): Assignment[] {
  const reports = journal.list().filter((r) => r.workerWsId === worker.id && r.assignment);
  const choices: Assignment[] = [];
  for (const m of worker.messages) {
    const a = m.assignment;
    if (
      !a ||
      a.stopped ||
      a.assignmentId !== m.id ||
      m.from?.role !== "lead" ||
      m.from.workspaceId !== leadId ||
      (editable
        ? m.status === "error" || m.workerInput?.finished || isInspection(a, journal)
        : m.status !== "done") ||
      (!editable &&
        !hasItems(a) &&
        !a.inspectReportId &&
        !a.objectiveId &&
        !a.review &&
        !a.reviewRoute)
    )
      continue;
    if (a.reviewRoute) {
      const target = journal.getByReportId(a.reviewRoute.reportId);
      if (
        target?.leadDelivery.state !== "held_for_review" ||
        target.reviewRoute?.inspectInputId !== a.assignmentId
      )
        continue;
    }
    const used = reports.flatMap((r) =>
      r.assignment?.assignmentId === m.id ? [r.assignment] : [],
    );
    const rest = remaining(a, used);
    if (
      hasItems(rest) ||
      (!used.length &&
        (editable || a.inspectReportId || a.objectiveId || a.review || a.reviewRoute))
    )
      choices.push({ ...a, ...rest });
  }
  return choices;
}

function isUnscopedLeadMessage(
  m: Workspace["messages"][number] | undefined,
  leadId: string,
  through: number,
): m is Workspace["messages"][number] & {
  workerInput: NonNullable<Workspace["messages"][number]["workerInput"]>;
} {
  if (
    !m ||
    m.from?.role !== "lead" ||
    m.from.workspaceId !== leadId ||
    m.status !== "done" ||
    !m.workerInput ||
    m.workerInput.order > through ||
    m.workerInput.finished
  )
    return false;
  const a = m.assignment;
  return (
    !a ||
    (!a.stopped &&
      !hasItems(a) &&
      !a.inspectReportId &&
      !a.objectiveId &&
      !a.review &&
      !a.reviewRoute)
  );
}

function isCurrentUnscopedLeadInput(
  worker: Workspace,
  leadId: string,
  assignmentId: string,
  through: number,
  currentScopeId?: string,
): boolean {
  if (!currentScopeId) return false;
  const root = worker.findMessage(currentScopeId);
  const m = worker.findMessage(assignmentId);
  return (
    isUnscopedLeadMessage(root, leadId, through) &&
    isUnscopedLeadMessage(m, leadId, through) &&
    m.workerInput.scopeId === currentScopeId
  );
}

function formatFinishError(
  choices: Assignment[],
  matching: Assignment[],
  finish: FinishPatch,
): string {
  const formatMenu = (items: Assignment[]) =>
    items.map((a) => `${a.assignmentId} (${describeWork(a)})`).join(", ");
  if (!choices.length) {
    return "No outstanding scoped assignment is delivered. Omit assignment_id, task_ids, and issue_ids only when replying to an unscoped Lead request.";
  }
  if (matching.length > 1) {
    return `Multiple outstanding assignments match; pass assignment_id (and a valid subset if partial) to finish one at a time: ${formatMenu(matching)}`;
  }
  const menu = formatMenu(choices);
  const byId =
    finish.assignmentId === undefined
      ? choices
      : choices.filter((a) => a.assignmentId === finish.assignmentId);
  if (!byId.length) {
    return `Unknown or already settled assignment_id "${finish.assignmentId}". Outstanding assignments: ${menu}`;
  }
  if (byId.length > 1) {
    return `No single outstanding assignment covers that selection; pass assignment_id and a subset from one assignment at a time: ${menu}`;
  }
  const [target] = byId;
  const reasons: string[] = [];
  if (finish.objectiveId !== undefined && finish.objectiveId !== target.objectiveId) {
    reasons.push(
      `objective_id "${finish.objectiveId}" does not match "${target.objectiveId ?? "none"}" on ${target.assignmentId}`,
    );
  }
  const badTasks = (finish.taskIds ?? []).filter((id) => !target.taskIds.includes(id));
  if (badTasks.length) {
    reasons.push(
      `task_ids (${badTasks.join(", ")}) are not in outstanding task_ids [${target.taskIds.join(", ") || "none"}] on ${target.assignmentId}`,
    );
  }
  const badIssues = (finish.issueIds ?? []).filter((id) => !target.issueIds.includes(id));
  if (badIssues.length) {
    reasons.push(
      target.issueIds.length
        ? `issue_ids (${badIssues.join(", ")}) are not in outstanding issue_ids [${target.issueIds.join(", ")}] on ${target.assignmentId}`
        : `issue_ids (${badIssues.join(", ")}) are not independently assigned on ${target.assignmentId}; omit issue_ids (objective-linked issues are already covered by the objective/tasks)`,
    );
  }
  const detail = reasons.length ? `${reasons.join("; ")}. ` : "";
  return `${detail}Omit filter fields to finish the whole assignment (${target.assignmentId}: ${describeWork(target)}).`;
}

export function resolveFinish(
  worker: Workspace,
  leadId: string,
  journal: ReportJournalStore,
  finish: FinishPatch,
  through: number,
  unbound: boolean,
  currentScopeId?: string,
): { assignment: Assignment; complete: boolean } | undefined {
  const hasSelection = selected(finish);
  const explicit = hasSelection || finish.assignmentId !== undefined;
  if (unbound && !explicit) return;
  const choices = outstandingAssignments(worker, leadId, journal).filter(
    (a) => (worker.findMessage(a.assignmentId)?.workerInput?.order ?? 0) <= through,
  );
  if (!choices.length && !explicit) return;
  if (
    !hasSelection &&
    finish.assignmentId !== undefined &&
    (unbound || !choices.length) &&
    isCurrentUnscopedLeadInput(worker, leadId, finish.assignmentId, through, currentScopeId)
  ) {
    return;
  }
  const matching = choices.filter(
    (a) =>
      (finish.assignmentId === undefined || a.assignmentId === finish.assignmentId) &&
      covers(a, finish),
  );
  if (matching.length !== 1) {
    throw new Error(formatFinishError(choices, matching, finish));
  }
  const chosen = matching[0];
  const part = subset(chosen, finish);
  return {
    complete: !hasItems(remaining(chosen, [part])),
    assignment: {
      ...chosen,
      baseline: undefined,
      criteria: chosen.criteria?.filter(
        (item) =>
          (!item.task || part.taskIds.includes(item.task)) &&
          (!item.issue || part.issueIds.includes(item.issue)),
      ),
      ...part,
      issueInstances: part.issueIds.length
        ? Object.fromEntries(part.issueIds.map((key) => [key, chosen.issueInstances![key]]))
        : undefined,
    },
  };
}

// Explicit issue labels may be reused after close. Existing hand-written
// rows lack an instance ID, but a panel-created replacement always has one.
function issueInstances(
  board: ProjectBoard,
  id: string,
  ids: string[],
): Record<string, string> | undefined {
  if (!ids.length) return;
  const byId = indexIssues(board.issues(id).list());
  return Object.fromEntries(
    ids.flatMap((key) => {
      const at = byId.get(key);
      return at && !at.duplicateModules ? [[key, at.issue.instanceId ?? ""]] : [];
    }),
  );
}

export function planAssignment(
  board: ProjectBoard,
  id: string,
  selection: WorkSelection,
  worker?: Workspace,
) {
  selected(selection);
  const { objectiveId, taskIds = [], issueIds = [] } = selection;
  if (taskIds.length && !objectiveId) throw new Error("task_ids need objective_id");
  const objective = objectiveId === undefined ? undefined : board.requireObjective(id, objectiveId);
  if (objective?.archived) throw new Error(`${objective.id} is in the archive: read-only`);
  if (objective?.status === "dropped" || objective?.status === "done")
    throw new Error(`${objective.id} is ${objective.status}: make it active first`);
  for (const key of taskIds) {
    const task = objective?.tasks.find((t) => t.id === key);
    if (!task) throw new Error(`No task ${key} in ${objectiveId}`);
    if (
      task.state !== "todo" &&
      !(
        task.state === "doing" &&
        (!task.assignmentId || worker?.findMessage(task.assignmentId)?.assignment?.stopped) &&
        (!task.session || task.session === worker?.id)
      )
    )
      throw new Error(`${objectiveId} ${key} is already assigned or ineligible (${task.state})`);
  }
  const instances = issueInstances(board, id, issueIds);
  for (const key of issueIds)
    if (!Object.hasOwn(instances!, key)) throw new Error(`Missing or ambiguous issue ${key}`);
  return {
    objectiveId,
    taskIds,
    issueIds,
    objectiveInstanceId: objective ? (objective.instanceId ?? randomUUID()) : undefined,
    issueInstances: instances,
    expectedUpdatedAt: objective?.updatedAt,
    before: objective?.tasks.filter((t) => taskIds.includes(t.id)),
  };
}

function matches(task: Task, workerId: string, reportId: string, assignmentId: string): boolean {
  return (
    task.state === "review" &&
    task.session === workerId &&
    task.reportId === reportId &&
    task.assignmentId === assignmentId
  );
}

function writable(o?: Objective): o is Objective {
  return !!o && !o.archived && o.status !== "dropped" && o.status !== "done";
}

export function reviewableReports(
  board: ProjectBoard,
  id: string,
  journal: ReportJournalStore,
  workerId?: string,
  reportId?: string,
  includeHeld = false,
) {
  // Projection skips unreadable board rows. Verdict commits still re-read
  // the addressed objective from disk and fail closed on a broken file.
  const readable = workerId
    ? undefined
    : new Map(board.readableObjectives(id).map((o) => [o.id, o]));
  return journal.list().flatMap((r) => {
    const a = r.assignment;
    if (
      !a ||
      (!includeHeld && r.leadDelivery.state === "held_for_review") ||
      (workerId !== undefined && r.workerWsId !== workerId) ||
      (reportId !== undefined && reportId !== r.reportId)
    )
      return [];
    const used = journal
      .workActions()
      .filter((v) => v.reportId === r.reportId && v.state !== "skipped");
    const rest = remaining(a, used);
    if (!hasItems(rest)) return [];
    const o =
      rest.taskIds.length && a.objectiveId
        ? readable
          ? readable.get(a.objectiveId)
          : board.board(id).get(a.objectiveId)
        : undefined;
    rest.taskIds = rest.taskIds.filter(
      (key) =>
        writable(o) &&
        o.instanceId === a.objectiveInstanceId &&
        o.tasks.some((t) => t.id === key && matches(t, r.workerWsId, r.reportId, a.assignmentId)),
    );
    const instances = issueInstances(board, id, rest.issueIds);
    rest.issueIds = rest.issueIds.filter(
      (key) => Object.hasOwn(instances!, key) && instances![key] === a.issueInstances?.[key],
    );
    return hasItems(rest)
      ? [{ ...rest, workerId: r.workerWsId, reportId: r.reportId, leadMessageId: r.leadMessageId }]
      : [];
  });
}

export function planVerdict(
  board: ProjectBoard,
  id: string,
  journal: ReportJournalStore,
  lead: Workspace,
  workerId: string,
  args: ManageWork,
  includeHeld = false,
) {
  selected(args);
  const choices = reviewableReports(board, id, journal, workerId, args.reportId, includeHeld);
  const [target] = choices;
  if (
    choices.length !== 1 ||
    (!args.reportId && !lead.currentInputIds().includes(target.leadMessageId))
  ) {
    throw new Error(
      `Specify a current report_id. Eligible reports: ${choices.map((r) => r.reportId).join(", ") || "none (stale report or no eligible items)"}`,
    );
  }
  if (!covers(target, args))
    throw new Error(`Stale or conflicting subset. Remaining: ${describeWork(target)}`);
  const scope = subset(target, args);
  return {
    ...scope,
    issueInstances: issueInstances(board, id, scope.issueIds),
    reportId: target.reportId,
  };
}

// The worker history commit, journal replacement and objective replacement
// can fail independently. Recovery never sends a second prompt.
export function applyWorkAction(
  board: ProjectBoard,
  journal: ReportJournalStore,
  id: string,
  worker: Workspace,
  action: WorkAction,
) {
  const { inputId, workerWsId, reportId, objectiveId, taskIds } = action;
  const row = inputId ? worker.findMessage(inputId) : undefined;
  const record = (state: WorkAction["state"]) => {
    if (state !== action.state)
      journal.saveAction({
        ...action,
        state,
        before: state === "waiting" ? action.before : undefined,
      });
    return state;
  };
  if (
    row &&
    (row.assignment?.assignmentId !== inputId || row.from?.workspaceId !== action.leadWsId)
  )
    return record("skipped");
  // The queue flushes removals and terminal receipts before notifying the
  // project. Undo only our own still-unreported reservation on non-delivery.
  if (inputId && (!row || row.status === "error")) {
    const prior = reportId && journal.getByReportId(reportId)?.assignment;
    const o = objectiveId && taskIds.length ? board.board(id).get(objectiveId) : undefined;
    if (writable(o)) {
      const tasks = o.tasks.map((t) => {
        if (
          t.assignmentId !== inputId ||
          t.session !== workerWsId ||
          t.state !== "doing" ||
          t.reportId ||
          !taskIds.includes(t.id)
        )
          return t;
        if (prior)
          return { ...t, state: "review" as const, assignmentId: prior.assignmentId, reportId };
        const before = action.before?.find((item) => item.id === t.id);
        return before ? { ...before, text: t.text } : t;
      });
      if (tasks.some((t, i) => t !== o.tasks[i])) board.saveObjective(id, { ...o, tasks });
    }
    return record("skipped");
  }
  const next =
    row && row.status !== "done" && row.status !== "outcome_unknown" ? "waiting" : "applied";
  if (action.state === "waiting" || !objectiveId || (reportId && !taskIds.length))
    return record(next);
  const o = board.board(id).get(objectiveId);
  if (!writable(o) || (o.instanceId && o.instanceId !== action.objectiveInstanceId))
    return record("skipped");
  const accept = action.action === "accept";
  const tasks = o.tasks.filter((t) => taskIds.includes(t.id));
  if (tasks.length !== taskIds.length) return record("skipped");
  if (
    o.instanceId === action.objectiveInstanceId &&
    o.sessions.includes(workerWsId) &&
    tasks.every(
      (t) =>
        t.session === workerWsId &&
        (accept ? t.state === "done" && t.reportId === reportId : t.assignmentId === inputId),
    )
  )
    return record(next);
  if (reportId) {
    const prior = journal.getByReportId(reportId)?.assignment;
    if (!prior || !tasks.every((t) => matches(t, workerWsId, reportId, prior.assignmentId)))
      return record("skipped");
  } else if (o.updatedAt !== action.expectedUpdatedAt || !isDeepStrictEqual(tasks, action.before))
    return record("skipped");
  board.saveObjective(id, {
    ...o,
    instanceId: o.instanceId ?? action.objectiveInstanceId,
    sessions: [...new Set([...o.sessions, workerWsId])],
    tasks: o.tasks.map((t) =>
      !tasks.includes(t)
        ? t
        : accept
          ? { ...t, state: "done" }
          : {
              ...t,
              state: "doing",
              session: workerWsId,
              assignmentId: inputId,
              reportId: undefined,
            },
    ),
  });
  return record(next);
}
