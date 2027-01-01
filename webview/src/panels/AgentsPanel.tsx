import { memo, useId, useLayoutEffect, useRef, useState } from "react";
import { SessionReviews } from "./SessionReviews";
import {
  type AgentInfo,
  type CodexAuthState,
  type ExpiredDialogNotice,
  type ModelOption,
  type Project,
  type UiDialogRequest,
  type Workspace,
} from "../domain/client";
import { dialogSessionId, uiDialogKey } from "../state/uiDialogs";
import { DialogPreview, DraftNotice } from "../workspace/WorkspaceDialogAlert";
import { PrBadge } from "../workspace/GitBar";
import { AgentAvatar } from "../workspace/avatar";
import { ConfirmDialog } from "../workspace/dialogs";
import {
  dedupeLogicalModels,
  isCodexSetup,
  needsCodexSetup,
  sameLogicalModel,
  shortModel,
  usableModels,
} from "../workspace/models";
import { ModelSelect } from "../workspace/ModelSelect";
import {
  defaultEffortLabel,
  EffortSelect,
  effortOf,
  selectableLevels,
} from "../workspace/EffortSelect";
import {
  agentNameColor,
  agentState,
  canInterruptTurn,
  sessionName,
  sessionState,
  sessionWork,
  stateLabel,
} from "../workspace/agents";
import { formatRelative, formatTokens } from "../ui/format";
import {
  AgentTasks,
  hasWork,
  outstandingBackgroundTasks,
  workCount,
  type TaskActions,
} from "./SessionTasks";
import { CopyButton } from "../ui/CopyButton";
import { Icon } from "../ui/Icon";
import { ActionMenu } from "../ui/ActionMenu";
import { isSelectionOverlayTarget, useManagedPopover } from "../ui/selectionOverlay";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { InlineMd } from "../chat/markdown";
import { ReviewTag, RoleTag } from "../workspace/RoleTag";
import { ReportSwitch } from "../workspace/ReportSwitch";

export interface AgentsPanelActions extends TaskActions {
  onOpen: (workspaceId: string) => void;
  onStop: (workspaceId: string, agentIds: string[]) => void;
  onArchive: (workspaceId: string) => void;
  onRestore: (workspaceId: string) => void;
  onSetReporting: (workspaceId: string, reports: boolean) => void;
  onAddAgent: (workspaceId: string) => void;
  onClearContext: (workspaceId: string, agentId: string) => void;
  onRemoveAgent: (workspaceId: string, agentId: string) => void;
  onSetDefaultAgent: (workspaceId: string, agentId: string) => void;
  onSetModel: (workspaceId: string, agentId: string, model: string) => void;
  onSetEffort: (workspaceId: string, agentId: string, effort: string) => void;
}

const STATE_LABEL = {
  working: "working",
  waiting: "waiting on background work",
  idle: "idle",
  archived: "archived",
};

// The sessions in scope with what their agents are doing. In a project's
// overview (from its lead) every session is a card of two lines, unfolded
// for the same agent, assignment and checkout details as the standalone session.
// Opening, stopping and archiving sessions, adding, clearing or removing
// agents, and stopping background work happen here.
export const AgentsPanel = memo(function AgentsPanel({
  sessions,
  project,
  activeWsId,
  connected,
  models,
  codexAuth,
  onOpenCodexSetup,
  actions,
  overview = false,
  pendingDialogs = [],
  expiredDialogs = [],
  asides = [],
  onDismissExpiredDialog,
}: {
  sessions: Workspace[];
  project: Project | undefined;
  activeWsId: string | null;
  connected: boolean;
  models: ModelOption[];
  codexAuth?: CodexAuthState | null;
  onOpenCodexSetup?: () => void;
  actions: AgentsPanelActions;
  overview?: boolean;
  pendingDialogs?: UiDialogRequest[];
  expiredDialogs?: ExpiredDialogNotice[];
  asides?: Workspace[];
  onDismissExpiredDialog?: (key: string) => void;
}) {
  const single = !overview && sessions.length === 1;
  // Keyed by the view too: a card folded in the overview comes unfolded
  // when its own session is the one open.
  const card = (w: Workspace, flat = false) => (
    <SessionCard
      key={`${overview ? "overview" : flat ? "single" : "group"}:${w.id}`}
      session={w}
      project={project}
      active={w.id === activeWsId}
      connected={connected}
      models={models}
      codexAuth={codexAuth}
      onOpenCodexSetup={onOpenCodexSetup}
      actions={actions}
      defaultOpen={!overview}
      flat={flat}
      dialogs={pendingDialogs.filter((d) => dialogSessionId(d.workspaceId, asides) === w.id)}
      expired={expiredDialogs.filter((d) => dialogSessionId(d.workspaceId, asides) === w.id)}
      onDismissExpiredDialog={onDismissExpiredDialog}
    />
  );
  if (single) return <div className="agents-panel">{card(sessions[0], true)}</div>;
  const live = sessions.filter((w) => w.archivedAt == null);
  const archived = sessions.filter((w) => w.archivedAt != null);
  return (
    <div className="agents-panel">
      {live.map((w) => card(w))}
      {archived.length > 0 && (
        <details className="ap-archived">
          <summary>
            <Icon name="chevron" />
            Archived ({archived.length})
          </summary>
          {archived.map((w) => card(w))}
        </details>
      )}
    </div>
  );
});

// Follow a growing card only when the sheet has run out of room below it.
// Never scroll past the toggle, or compete with a gesture in the panel.
function revealSession(card: HTMLElement) {
  const panel = card.closest<HTMLElement>(".side-panel-body");
  if (!panel || typeof ResizeObserver === "undefined") return;
  const reveal = () => {
    const bounds = card.getBoundingClientRect();
    const viewport = panel.getBoundingClientRect();
    const delta = Math.min(bounds.bottom - viewport.bottom, bounds.top - viewport.top);
    if (delta >= 0.5) panel.scrollTop += delta;
  };
  reveal();
  const observer = new ResizeObserver(reveal);
  observer.observe(card);
  const input = new AbortController();
  const stop = () => {
    observer.disconnect();
    input.abort();
  };
  for (const event of ["wheel", "pointerdown", "touchstart", "keydown"])
    panel.addEventListener(event, stop, { capture: true, passive: true, signal: input.signal });
  return stop;
}

function useSessionDisclosure(initial: boolean) {
  const [open, setOpen] = useState(initial);
  const [moving, setMoving] = useState(false);
  const detail = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!moving) return;
    const body = detail.current!;
    const stop = open ? revealSession(body.parentElement!) : undefined;
    const transitions = body.getAnimations?.() ?? [];
    if (!transitions.length) {
      setMoving(false);
      return stop;
    }
    // Keep the outgoing body inert only until its paired transition ends.
    // A second click reverses the CSS tracks from their current positions.
    let active = true;
    void Promise.allSettled(transitions.map((motion) => motion.finished)).then(() => {
      if (active) setMoving(false);
    });
    return () => {
      active = false;
      stop?.();
    };
  }, [open, moving]);
  return {
    open,
    moving,
    detail,
    toggle: () => {
      setMoving(true);
      setOpen((value) => !value);
    },
  };
}

function SessionCard({
  session: w,
  project,
  active,
  connected,
  models,
  codexAuth,
  onOpenCodexSetup,
  actions,
  defaultOpen,
  flat = false,
  dialogs,
  expired,
  onDismissExpiredDialog,
}: {
  session: Workspace;
  project: Project | undefined;
  active: boolean;
  connected: boolean;
  models: ModelOption[];
  codexAuth?: CodexAuthState | null;
  onOpenCodexSetup?: () => void;
  actions: AgentsPanelActions;
  defaultOpen: boolean;
  flat?: boolean;
  dialogs: UiDialogRequest[];
  expired: ExpiredDialogNotice[];
  onDismissExpiredDialog?: (key: string) => void;
}) {
  const { open, moving, detail, toggle } = useSessionDisclosure(defaultOpen);
  const state = sessionState(w);
  const readOnly = project?.status === "sealed";
  const lead = w.projectLink?.role === "lead";
  const repeated = (text: string) => w.name === text || w.name.endsWith(` · ${text}`);
  const work = project
    ? sessionWork(w.id, project.objectives).filter(
        ({ objective, task }) => !repeated(objective.title) || (task && !repeated(task.text)),
      )
    : [];
  const busy = state === "working" || state === "waiting";
  const turns =
    connected && state !== "archived" && !readOnly ? w.agents.filter(canInterruptTurn) : [];
  const name = sessionName(w, project);
  const tasks = workCount([w]);
  const branch = w.git?.branch;
  const questions = dialogs.filter((d) => d.method === "questions" && d.questions?.length);
  const decision = dialogs.length > 0 || w.pendingDecision;
  const reviewTag = w.pendingLeadReview || w.reviewStatus;
  const tag = ((decision && !questions.length) || w.needsReview || !!reviewTag) && (
    <>
      {decision && !questions.length && (
        <span className="decision-tag" title="Decision needed">
          decision
        </span>
      )}
      {w.needsReview && (
        <span className="review-tag" title="Your review">
          Your review
        </span>
      )}
      <ReviewTag session={w} />
    </>
  );
  function endSessionWork() {
    const interrupt: string[] = [];
    for (const agent of w.agents) {
      const tasks = outstandingBackgroundTasks(agent);
      const cancellable = tasks.filter((task) => task.cancellable !== false);
      if (tasks.length && !cancellable.length) {
        actions.onEndAgent(w.id, agent.id);
        continue;
      }
      // Detached Pi runners use the parent bridge to cancel. Tearing down
      // that process here would interrupt their cancellation requests.
      for (const task of cancellable) actions.onStopTask(w.id, agent.id, task.id);
      if (turns.includes(agent)) interrupt.push(agent.id);
    }
    if (interrupt.length) actions.onStop(w.id, interrupt);
  }
  const stop =
    turns.length === 0 ? null : turns.length === 1 ? (
      <button
        type="button"
        className="panel-btn danger ap-icon-action"
        aria-label={`Stop ${turns[0].name}`}
        title={`Stop ${turns[0].name}'s current turn`}
        onClick={() => actions.onStop(w.id, [turns[0].id])}
      >
        <Icon name="stop" />
      </button>
    ) : (
      <ActionMenu
        label="Choose current turns to stop"
        triggerClass="panel-btn danger ap-icon-action"
        triggerContent={<Icon name="stop" />}
        listClass="ap-action-list"
      >
        {turns.map((agent) => (
          <button type="button" key={agent.id} onClick={() => actions.onStop(w.id, [agent.id])}>
            Stop {agent.name}
          </button>
        ))}
        <button
          type="button"
          onClick={() =>
            actions.onStop(
              w.id,
              turns.map((a) => a.id),
            )
          }
        >
          Stop all current turns ({turns.length})
        </button>
      </ActionMenu>
    );
  return (
    <section
      className={`ap-session ss-${state}${flat ? " ap-session-flat" : ""}${active ? " active" : ""}${open ? " open" : ""}`}
      aria-label={w.name}
    >
      {!flat && (
        <header className="ap-session-head">
          <button
            className="ap-toggle"
            aria-expanded={open}
            aria-description={STATE_LABEL[state]}
            aria-label={open ? `Fold ${name}` : `Unfold ${name}`}
            title={open ? `Fold ${name}` : `Unfold ${name}`}
            onClick={toggle}
          >
            <Icon name="chevron" />
            <span className={`ap-dot ss-${state}`} title={STATE_LABEL[state]} />
          </button>
          <button
            className="ap-session-name"
            title="Open this session"
            onClick={() => actions.onOpen(w.id)}
          >
            <RoleTag link={w.projectLink} name={name} />
            <span className="clip" title={w.name}>
              {name}
            </span>
          </button>
          {open && !readOnly && state !== "archived" ? (
            <button
              className="panel-btn ap-add"
              aria-label="+ Agent"
              title="Add agent"
              inert={moving}
              onClick={() => actions.onAddAgent(w.id)}
            >
              <Icon name="plus" />
              <span>Agent</span>
            </button>
          ) : (
            <span className="ap-when">{formatRelative(w.lastMessageAt ?? w.createdAt)}</span>
          )}
        </header>
      )}
      {!flat && tag && <div className="ap-card-tags">{tag}</div>}
      {questions.map((dialog) => (
        <DialogPreview
          key={uiDialogKey(dialog)}
          dialog={dialog}
          onOpen={() => actions.onOpen(w.id)}
        />
      ))}
      {onDismissExpiredDialog &&
        expired.map((notice) => (
          <DraftNotice key={notice.key} notice={notice} onDismiss={onDismissExpiredDialog} />
        ))}
      {!flat && (
        <div className="ap-fold" inert={open} aria-hidden={open}>
          <div inert={moving}>
            {(!open || moving) && (w.agents.length > 0 || w.pr != null) && (
              <div className="ap-brief">
                {w.agents.map((a) => (
                  <span key={a.id} className="ap-brief-agent">
                    <AgentAvatar agent={a} size={16} />
                    <span className="clip" style={{ color: agentNameColor(a.color) }}>
                      {a.name}
                    </span>
                    {lead && a.isDefault && <PrimaryLeadMark />}
                    <span className={`ap-brief-meta as-${agentState(a)}`}>
                      {brief(a, connected)}
                    </span>
                  </span>
                ))}
                {tasks > 0 && <span className="ap-brief-tasks">{tasks} in background</span>}
                {w.pr && <PrBadge pr={w.pr} compact />}
                {stop && <span className="ap-actions">{stop}</span>}
              </div>
            )}
          </div>
        </div>
      )}
      <div className="ap-fold" ref={detail} inert={!open} aria-hidden={!open}>
        <div inert={moving}>
          {(open || moving) && (
            <div className="ap-detail">
              {flat && tag && <div className="ap-status-bar">{tag}</div>}
              <div className="ap-agents">
                {w.agents.length === 0 && <div className="ap-none">No agents.</div>}
                {w.agents.map((a) => (
                  <div key={a.id} className="ap-agent-block">
                    <AgentRow
                      agent={a}
                      connected={connected}
                      archived={state === "archived"}
                      readOnly={readOnly}
                      models={models}
                      codexAuth={codexAuth}
                      onOpenCodexSetup={onOpenCodexSetup}
                      onClear={() => actions.onClearContext(w.id, a.id)}
                      onRemove={() => actions.onRemoveAgent(w.id, a.id)}
                      lead={lead}
                      onSetDefault={
                        w.agents.length > 1 && !a.isDefault
                          ? () => actions.onSetDefaultAgent(w.id, a.id)
                          : undefined
                      }
                      onModel={(model) => actions.onSetModel(w.id, a.id, model)}
                      onEffort={(effort) => actions.onSetEffort(w.id, a.id, effort)}
                    />
                    {!readOnly && state !== "archived" && hasWork(a) && (
                      <AgentTasks session={w} agent={a} actions={actions} />
                    )}
                  </div>
                ))}
              </div>
              {work.length > 0 && (
                <div className="ap-info">
                  {work.map(({ objective, task }) => (
                    <div key={objective.id} className="ap-work goal-mark" title={objective.goal}>
                      {!repeated(objective.title) && (
                        <span className="ap-work-title">
                          <InlineMd>{objective.title}</InlineMd>
                        </span>
                      )}
                      {task && !repeated(task.text) && (
                        <span className="ap-task">
                          <InlineMd>{task.text}</InlineMd>
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <SessionReviews session={w} />
              <footer className="ap-session-foot">
                {(w.cwd || branch) && (
                  <CheckoutDetails cwd={w.cwd} branch={branch} dirty={w.git?.dirty} />
                )}
                {w.pr && <PrBadge pr={w.pr} compact />}
                {readOnly ? (
                  <span className="ap-readonly sealed-badge">Sealed (read-only)</span>
                ) : (
                  <span className="ap-actions">
                    <ReportSwitch
                      link={w.projectLink}
                      onSet={(reports) => actions.onSetReporting(w.id, reports)}
                    />
                    {state === "archived" ? (
                      <button className="panel-btn" onClick={() => actions.onRestore(w.id)}>
                        Restore
                      </button>
                    ) : tasks > 0 ? (
                      <span className="ap-stop-controls">
                        {stop}
                        <ActionMenu
                          label="Background task actions"
                          triggerClass="panel-btn ap-icon-action"
                          triggerContent={<Icon name={stop ? "chevronDown" : "pending"} />}
                          listClass="ap-action-list"
                        >
                          <button type="button" disabled={!connected} onClick={endSessionWork}>
                            {turns.length
                              ? "End turns and background tasks"
                              : "End all background tasks"}
                          </button>
                        </ActionMenu>
                      </span>
                    ) : stop ? (
                      stop
                    ) : (
                      !busy &&
                      w.projectLink?.role !== "lead" && (
                        <button
                          className="panel-btn ap-icon-action"
                          title={`Archive ${name}`}
                          aria-label="Archive"
                          onClick={() => actions.onArchive(w.id)}
                        >
                          <Icon name="archive" />
                        </button>
                      )
                    )}
                  </span>
                )}
              </footer>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function CheckoutDetails({
  cwd,
  branch,
  dirty,
}: {
  cwd: string;
  branch?: string | null;
  dirty?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const checkout = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!expanded) return;
    // At the sheet height cap the disclosure grows below the scrollport.
    // Wait for its final bounds, including when reduced motion skips the transition.
    const content = checkout.current!;
    const motion = (content.getAnimations?.() ?? []).map((animation) => animation.finished);
    void Promise.allSettled(motion).then(() => {
      if (content.isConnected && !content.inert) content.scrollIntoView?.({ block: "nearest" });
    });
  }, [expanded]);
  const name = cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd || branch;
  return (
    <>
      <button
        type="button"
        className="ap-location"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
      >
        <Icon name={cwd ? "folder" : "branch"} />
        <span className="clip">
          <bdi>{name}</bdi>
        </span>
        <Icon name="chevron" />
      </button>
      <div ref={checkout} className="ap-checkout" id={id} aria-hidden={!expanded} inert={!expanded}>
        <div>
          {cwd && (
            <div className="ap-checkout-line">
              <Icon name="folder" />
              <bdi>{cwd}</bdi>
              <CopyButton
                className="side-panel-btn"
                label="Copy path"
                icon="copyPath"
                text={() => cwd}
                source={cwd}
              />
            </div>
          )}
          {branch && (
            <div className="ap-checkout-line">
              <Icon name="branch" />
              <div>
                <bdi>{branch}</bdi>
                {!!dirty && <span className="ap-dirty">{dirty} changed</span>}
              </div>
              <CopyButton
                className="side-panel-btn"
                label="Copy branch"
                text={() => branch}
                source={branch}
              />
            </div>
          )}
        </div>
      </div>
    </>
  );
}

// An agent in a folded card: what it is doing, or how full its context is.
function brief(a: AgentInfo, connected: boolean): string {
  if (agentState(a) !== "idle") return stateLabel(a, connected);
  return a.context ? formatTokens(a.context.tokens) : a.context === null ? "ctx unknown" : "";
}

function PrimaryLeadMark() {
  const label = "Primary Lead — receives worker reports and project messages";
  return (
    <span className="ap-primary-lead" role="img" aria-label={label} title={label}>
      <Icon name="lead" />
    </span>
  );
}

function AgentActions({
  name,
  choose,
  lead,
  onSetDefault,
}: {
  name: string;
  choose: (action: "clear" | "remove") => void;
  lead: boolean;
  onSetDefault?: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const syncManagedPopover = useManagedPopover(list, trigger, { restoreFocusOnEscape: true });
  function close() {
    list.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }
  function confirm(action: "clear" | "remove") {
    close();
    choose(action);
  }
  return (
    <div
      className="ap-agent-actions"
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget) &&
          !isSelectionOverlayTarget(event.relatedTarget)
        )
          list.current?.hidePopover();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="ap-more"
        popoverTarget={id}
        aria-label={`Actions for ${name}`}
        title={`Actions for ${name}`}
      >
        <Icon name="pending" />
      </button>
      <div
        id={id}
        ref={list}
        popover="manual"
        data-popover-surface=""
        className="ap-action-list"
        role="group"
        aria-label={`Actions for ${name}`}
        onToggle={(event) => {
          const visible = event.newState === "open";
          syncManagedPopover(visible);
          if (visible) list.current?.querySelector("button")?.focus({ preventScroll: true });
        }}
      >
        {onSetDefault && (
          <button
            type="button"
            onClick={() => {
              close();
              onSetDefault();
            }}
          >
            <Icon name="lead" /> {lead ? "Set as primary Lead" : "Set as default"}
          </button>
        )}
        <button
          type="button"
          aria-label={`Clear ${name}'s context`}
          onClick={() => confirm("clear")}
        >
          <Icon name="clear" /> Clear context
        </button>
        <button type="button" aria-label={`Remove ${name}`} onClick={() => confirm("remove")}>
          <Icon name="close" /> Remove agent
        </button>
      </div>
    </div>
  );
}

function AgentRow({
  agent: a,
  connected,
  archived,
  readOnly = false,
  models,
  codexAuth,
  onOpenCodexSetup,
  onClear,
  onRemove,
  lead,
  onSetDefault,
  onModel,
  onEffort,
}: {
  agent: AgentInfo;
  connected: boolean;
  archived: boolean;
  readOnly?: boolean;
  models: ModelOption[];
  codexAuth?: CodexAuthState | null;
  onOpenCodexSetup?: () => void;
  onClear: () => void;
  onRemove: () => void;
  lead: boolean;
  onSetDefault?: () => void;
  onModel: (model: string) => void;
  onEffort: (effort: string) => void;
}) {
  const state = agentState(a);
  const ctx = a.context;
  const pct = contextPercent(ctx);
  const usage =
    ctx &&
    `${ctx.estimated ? "Estimate: " : ""}${ctx.tokens.toLocaleString()} of ${ctx.window.toLocaleString()} tokens`;
  const hiddenTasks = archived || readOnly ? outstandingBackgroundTasks(a).length : 0;
  const { backend, allowOtherBackend, options: modelOptions } = switchable(a, models, codexAuth);
  const showCodexSetup =
    !archived &&
    !readOnly &&
    connected &&
    needsCodexSetup(codexAuth) &&
    (allowOtherBackend || backend === "codex");
  const hasModelSelect =
    !archived &&
    !readOnly &&
    connected &&
    (modelOptions.length >= 2 || (showCodexSetup && modelOptions.length >= 1));
  const effortLevels =
    !archived && !readOnly && connected && selectableLevels(a.effortLevels) ? a.effortLevels : null;
  const fallback = effortLevels ? effortOf(models, a.model).fallback : undefined;
  const working = !archived && state === "working" && (!a.activity || a.activity === "working");
  const detail = archived
    ? "archived"
    : working || (state === "idle" && connected)
      ? null
      : stateLabel(a, connected);
  const [confirmation, setConfirmation] = useState<"clear" | "remove" | null>(null);

  return (
    <>
      <div className={`ap-agent as-${state}`}>
        <AgentAvatar agent={a} size={22} />
        <div className="ap-agent-main">
          <div className="ap-agent-top">
            <div className="ap-identity">
              <span
                className="clip ap-agent-name"
                title={a.name}
                style={{ color: agentNameColor(a.color) }}
              >
                {a.name}
              </span>
              {lead && a.isDefault && <PrimaryLeadMark />}
              {working && (
                <span className="ap-working" title="working">
                  working
                </span>
              )}
              {ctx === null && <span className="ap-context">ctx unknown</span>}
              {usage && ctx && pct !== null && (
                <span
                  className="ap-context tnum"
                  role="meter"
                  aria-label={`${a.name}'s context`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                  aria-valuetext={usage}
                  title={usage}
                >
                  <ContextRing percent={pct} />
                  {pct}% / {formatTokens(ctx.window)}
                </span>
              )}
              {!archived && !readOnly && (
                <AgentActions
                  name={a.name}
                  choose={setConfirmation}
                  lead={lead}
                  onSetDefault={onSetDefault}
                />
              )}
            </div>
            <span className="ap-meta">
              {hasModelSelect ? (
                <ModelSelect
                  variant="inline"
                  models={modelOptions}
                  value={a.model}
                  showCodexSetup={showCodexSetup}
                  ariaLabel={`${a.name}'s model`}
                  title={`${a.model} · Switch model and keep the conversation`}
                  onChange={(next) => {
                    if (isCodexSetup(next)) {
                      onOpenCodexSetup?.();
                      return;
                    }
                    onModel(next);
                  }}
                />
              ) : (
                <span className="clip ap-meta-model" title={a.model}>
                  {shortModel(a.model)}
                </span>
              )}
              {effortLevels ? (
                <span className="ap-choice">
                  <span className="ap-choice-label clip" aria-hidden="true">
                    {a.effort || defaultEffortLabel(fallback)}
                  </span>
                  <EffortSelect
                    className="ap-model ap-effort"
                    levels={effortLevels}
                    fallback={fallback}
                    value={a.effort ?? ""}
                    onChange={(level) => level && onEffort(level)}
                    label={`${a.name}'s reasoning effort`}
                  />
                  <Icon name="chevron" />
                </span>
              ) : (
                a.effort && <span className="ap-meta-effort">{a.effort}</span>
              )}
              {a.fast && (
                <span className="ap-meta-fast" title="Fast mode">
                  ⚡
                </span>
              )}
            </span>
          </div>
          {(detail || hiddenTasks > 0) && (
            <div className="ap-agent-state">
              {detail}
              {hiddenTasks > 0 &&
                state !== "waiting" &&
                `${detail ? ", " : ""}${hiddenTasks} in background`}
            </div>
          )}
          {a.goal && (
            <div className="ap-goal goal-mark" role="note" aria-label="Agent goal" title={a.goal}>
              {a.goal}
            </div>
          )}
        </div>
      </div>
      {!archived && !readOnly && confirmation && (
        <ConfirmDialog
          telemetryAction={
            confirmation === "clear" ? "confirm.clear_context" : "confirm.remove_agent"
          }
          title={confirmation === "clear" ? `Clear ${a.name}'s context?` : `Remove ${a.name}?`}
          body={
            confirmation === "remove"
              ? "Stops this agent and discards your messages still queued for it."
              : a.retryPending
                ? "Clearing context cancels the pending retry."
                : a.busy
                  ? "YAAT may leave the context unchanged while this agent is busy."
                  : "The next turn starts without the previous conversation."
          }
          confirmLabel={confirmation === "clear" ? "Clear context" : "Remove agent"}
          danger
          onConfirm={confirmation === "clear" ? onClear : onRemove}
          onClose={() => setConfirmation(null)}
        />
      )}
    </>
  );
}

// A conversation stays on its backend. The current model is always selectable,
// and shared Gemini quota lanes collapse to one logical option.
function switchable(
  a: AgentInfo,
  models: ModelOption[],
  codexAuth?: CodexAuthState | null,
): { backend: "pi" | "codex"; allowOtherBackend: boolean; options: ModelOption[] } {
  const backend =
    (models.find((m) => m.id === a.model) ?? models.find((m) => sameLogicalModel(m.id, a.model)))
      ?.backend ?? (a.model.startsWith("gpt-") ? "codex" : "pi");
  const allowOtherBackend = !!(a.canSwitchBackend && !a.busy && agentState(a) === "idle");
  const usable = usableModels(models, codexAuth);
  const logical = dedupeLogicalModels(
    usable.filter((m) => allowOtherBackend || m.backend === backend),
    [a.model],
  );
  const options = logical.some((m) => m.id === a.model)
    ? logical
    : logical.some((m) => sameLogicalModel(m.id, a.model))
      ? logical.map((m) => (sameLogicalModel(m.id, a.model) ? { ...m, id: a.model } : m))
      : [{ id: a.model, label: shortModel(a.model), backend }, ...logical];
  return { backend, allowOtherBackend, options };
}
