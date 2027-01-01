import type { ReactNode } from "react";
import Markdown from "react-markdown";
import { remarkGfm } from "../chat/markdown";
import { findTurnPrompt } from "../../../shared/peek-summary";
import { messageProse } from "../../../shared/reply-workflow";
import { originLabel, type Message, type Project, type Workspace } from "../domain/client";
import { useServerSelector } from "../state/serverContext";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { formatFullDateTime, formatMessageTime } from "../ui/format";
import { Icon } from "../ui/Icon";
import { agentNameColor, isAgentWorking } from "../workspace/agents";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { HighlightedText, markTerms } from "./Snippet";

export type Exchange = { message: Message; prompt?: Message };

export function latestSessionExchange(workspace: Workspace): Exchange | undefined {
  if (!workspace.messagesLoaded || workspace.hasNewer) return;
  const last = workspace.lastExchange;
  const index = last
    ? workspace.messages.findIndex((m) => m.id === last.id)
    : workspace.messages.findLastIndex((m) => m.kind !== "system" && !!messageProse(m));
  const message = workspace.messages[index];
  if (message)
    return {
      message,
      prompt: message.kind === "agent" ? findTurnPrompt(workspace.messages, index) : undefined,
    };
}

function LatestExchange({
  workspace: w,
  exchange,
  reply,
  term,
}: {
  workspace: Workspace;
  exchange?: Exchange;
  reply?: string;
  term: string;
}) {
  const user = useServerSelector((s) => s.user);
  const last = w.lastExchange;
  if (!last && !reply) {
    return (
      <div className="reader-empty">
        <Icon name="aside" />
        No messages yet
      </div>
    );
  }

  const message = exchange?.message;
  const summaryPrompt = last?.kind === "agent" ? last.prompt : undefined;
  const prompt = (exchange?.prompt && messageProse(exchange.prompt)) || summaryPrompt?.text;
  const promptFrom = exchange?.prompt ? exchange.prompt.from : summaryPrompt?.from;
  const userSpoke = (message?.kind ?? last?.kind) === "user";
  const from = userSpoke
    ? message
      ? message.from
      : last?.kind === "user"
        ? last.from
        : undefined
    : undefined;
  const agentId = message?.agentId ?? (last?.kind === "agent" ? last.agentId : undefined);
  const author = userSpoke ? undefined : w.agents.find((a) => a.id === agentId);
  const speaker = userSpoke
    ? from
      ? originLabel(from)
      : "You"
    : (author?.name ?? (last ? "Agent" : w.name));
  const ts = message?.timestamp ?? w.lastMessageAt;
  return (
    <>
      {prompt && (
        <blockquote className="reader-prompt">
          <strong>{promptFrom ? originLabel(promptFrom) : "You"}</strong>
          {prompt}
        </blockquote>
      )}
      <div className="reader-speaker">
        {author ? (
          <AgentAvatar agent={author} size={22} inline />
        ) : userSpoke ? (
          <Avatar
            avatar={from ? Array.from(speaker)[0] || "?" : user.avatar}
            name={speaker}
            color="var(--accent-solid)"
            size={22}
            inline
          />
        ) : (
          <Icon name="aside" />
        )}
        <strong className="clip" style={author && { color: agentNameColor(author.color) }}>
          {speaker}
        </strong>
        {author && (
          <span className="reader-model clip" title={author.model}>
            {shortModel(author.model)}
          </span>
        )}
        {ts != null && (
          <time className="tnum" title={formatFullDateTime(ts)}>
            {formatMessageTime(ts)}
          </time>
        )}
      </div>
      {reply && (
        <div className="reader-reply">
          <Markdown
            skipHtml
            disallowedElements={["a", "img"]}
            unwrapDisallowed
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[markTerms(term, false)]}
          >
            {reply}
          </Markdown>
        </div>
      )}
    </>
  );
}

function SessionContext({
  workspace: w,
  project,
  term,
}: {
  workspace: Workspace;
  project?: Project;
  term: string;
}) {
  const tasks =
    project?.objectives.flatMap((o) =>
      "error" in o
        ? []
        : o.tasks.flatMap((t) =>
            t.session === w.id && (t.state === "doing" || t.state === "review")
              ? [{ key: `${o.id}/${t.id}`, state: t.state, text: t.text }]
              : [],
          ),
    ) ?? [];
  return (
    <div className="reader-session-meta">
      {tasks.length > 0 && (
        <section>
          <h3>
            <Icon name="board" /> Active work
          </h3>
          <ul>
            {tasks.map(({ key, state, text }) => (
              <li key={key} className="reader-task">
                <span className="reader-tag" data-task-state={state}>
                  {state}
                </span>
                <span>
                  <HighlightedText text={text} needle={term} />
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {w.agents.length > 0 && (
        <section>
          <h3>
            <Icon name="agents" /> Agents
          </h3>
          <ul>
            {w.agents.map((a) => {
              const pct = contextPercent(a.context);
              const effort = a.effort ?? a.effectiveEffort;
              return (
                <li key={a.id} className="reader-agent">
                  <AgentAvatar agent={a} size={20} inline />
                  <strong
                    className="clip"
                    style={{ color: agentNameColor(a.color) }}
                    title={a.name}
                  >
                    <HighlightedText text={a.name} needle={term} />
                  </strong>
                  {w.agents.length > 1 && a.isDefault && (
                    <span className="reader-tag">default</span>
                  )}
                  {isAgentWorking(a) && (
                    <span
                      className="reader-status-dot reader-working-dot"
                      role="img"
                      aria-label="Working"
                      title="Working"
                    />
                  )}
                  <span className="reader-model clip" title={a.model}>
                    {shortModel(a.model)}
                  </span>
                  {effort && <span className="reader-tag">{effort}</span>}
                  {pct != null && (
                    <span className="reader-agent-context tnum" title={`${pct}% context used`}>
                      <ContextRing percent={pct} />
                      {pct}%
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <div className="reader-meta-strip">
        {w.cwd && (
          <span className="reader-meta-item">
            <Icon name="folder" />
            <span className="clip" title={w.cwd}>
              {w.cwd}
            </span>
          </span>
        )}
        {w.git?.branch && (
          <span className="reader-meta-item">
            <Icon name="branch" />
            <span className="clip" title={w.git.branch}>
              <HighlightedText text={w.git.branch} needle={term} />
            </span>
          </span>
        )}
        {w.git && w.git.dirty > 0 && (
          <span className="reader-meta-item tnum" title="Changed files">
            <Icon name="changes" />
            {w.git.dirty}
          </span>
        )}
        {w.pr && (
          <span className="reader-meta-item" title={w.pr.title}>
            <Icon name="external" />#{w.pr.number}
          </span>
        )}
        {project && (
          <span className="reader-meta-item">
            <Icon name={w.projectLink?.role === "lead" ? "lead" : "board"} />
            <span className="clip" title={project.name}>
              <HighlightedText text={project.name} needle={term} />
            </span>
          </span>
        )}
      </div>
    </div>
  );
}

// Imported by the lazy Reader so session previews need no second loading boundary.
export function SessionReader({
  workspace,
  project,
  exchange,
  reply,
  term,
  activityPreview,
}: {
  workspace: Workspace;
  project?: Project;
  exchange?: Exchange;
  reply?: string;
  term: string;
  activityPreview?: ReactNode;
}) {
  return (
    <>
      <div className="reader-exchange">
        {activityPreview ?? (
          <LatestExchange workspace={workspace} exchange={exchange} reply={reply} term={term} />
        )}
      </div>
      <SessionContext workspace={workspace} project={project} term={term} />
    </>
  );
}
