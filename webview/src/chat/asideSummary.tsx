import { messageProse } from "../../../shared/reply-workflow";
import {
  isAcceptedAsideReply,
  type AgentInfo,
  type AsideQuoteSource,
  type Message,
  type Workspace,
} from "../domain/client";
import { AgentAvatar } from "../workspace/avatar";

export function asideBundle(aside: Workspace) {
  const latestByAgent = new Map<string, Message>();
  for (const m of aside.messages) {
    if (m.agentId && isAcceptedAsideReply(m)) {
      latestByAgent.set(m.agentId, m);
    }
  }
  const lastReplies = Object.values(aside.aside?.lastReplyByAdvisor ?? {});
  const contextModeFor = (agentId: string) => aside.aside?.advisors[agentId]?.contextMode;
  const sources: AsideQuoteSource[] = [];
  const seenAgentIds = new Set<string>();
  for (const agent of aside.agents) {
    const contextMode = contextModeFor(agent.id);
    const msg = latestByAgent.get(agent.id);
    const reply = lastReplies.find((r) => r.agentId === agent.id);
    // A reconnect can refresh the summary before the cached transcript page.
    if (msg && (!reply?.preview || msg.id === reply.messageId || msg.timestamp > reply.timestamp)) {
      seenAgentIds.add(agent.id);
      sources.push({
        workspaceId: aside.id,
        messageId: msg.id,
        agentId: agent.id,
        agentName: agent.name,
        agentAvatar: agent.avatar,
        agentColor: agent.color,
        content: messageProse(msg),
        ...(contextMode ? { contextMode } : {}),
      });
      continue;
    }
    if (reply?.preview) {
      seenAgentIds.add(agent.id);
      sources.push({
        workspaceId: aside.id,
        messageId: reply.messageId,
        agentId: reply.agentId,
        agentName: agent.name,
        agentAvatar: agent.avatar,
        agentColor: agent.color,
        content: reply.preview,
        ...(contextMode ? { contextMode } : {}),
      });
    }
  }
  for (const reply of lastReplies) {
    if (!reply.preview || seenAgentIds.has(reply.agentId)) continue;
    seenAgentIds.add(reply.agentId);
    const contextMode = contextModeFor(reply.agentId);
    sources.push({
      workspaceId: aside.id,
      messageId: reply.messageId,
      agentId: reply.agentId,
      agentName: reply.agentName,
      ...(reply.agentAvatar && { agentAvatar: reply.agentAvatar }),
      ...(reply.agentColor && { agentColor: reply.agentColor }),
      content: reply.preview,
      ...(contextMode ? { contextMode } : {}),
    });
  }
  const all = sources.length > 1;
  return {
    sources,
    label: all ? "Quote all aside conclusions" : "Quote aside conclusion",
    icon: all ? "quoteAll" : "quote",
  } as const;
}

export function AsideAvatars({ agents }: { agents: readonly AgentInfo[] }) {
  return (
    <span className="aside-avatars">
      {agents.slice(0, 4).map((a) => (
        <AgentAvatar key={a.id} agent={a} size={20} inline />
      ))}
    </span>
  );
}
