import {
  collectAsideReplyInputMaps,
  isAcceptedAsideInput,
  isAcceptedAsideReply,
  isDoneAsideReply,
  projectAsideDisplayItems,
  type AsideState,
} from "../../../shared/aside";
import type { AgentInfo, Message } from "./types";

function collectRepliedInputIdsByAgent(messages: readonly Message[], agentId: string): Set<string> {
  const replied = new Set<string>();
  for (const m of messages) {
    if (m.kind === "agent" && m.agentId === agentId && m.replyTo && m.status === "done") {
      replied.add(m.replyTo);
    }
  }
  return replied;
}

function isTargetUserMessage(
  m: Message,
  agentId: string,
  repliedByAgent: ReadonlySet<string>,
): boolean {
  return m.queuedFor === agentId || repliedByAgent.has(m.id);
}

/**
 * Derives what `agentId` has already seen strictly from persisted rows:
 * union of `input.aside.included` over `agentId`'s accepted user inputs
 * (produced a done reply or reached `status === "done"` without failing),
 * plus `agentId`'s own accepted inputs and done replies. Rejected/cancelled/
 * error/outcome_unknown turns do not mark items seen.
 */
export function computeSeenMessageIds(messages: readonly Message[], agentId: string): Set<string> {
  const { doneReplyInputIds, failedReplyInputIds } = collectAsideReplyInputMaps(messages);
  const repliedByAgent = collectRepliedInputIdsByAgent(messages, agentId);
  const seen = new Set<string>();
  for (const m of messages) {
    if (m.kind === "user" && isTargetUserMessage(m, agentId, repliedByAgent)) {
      if (!isAcceptedAsideInput(m, doneReplyInputIds, failedReplyInputIds)) continue;
      seen.add(m.id);
      if (m.aside?.included) {
        for (const id of m.aside.included) seen.add(id);
      }
      continue;
    }
    if (m.kind === "agent" && m.agentId === agentId && isDoneAsideReply(m)) {
      seen.add(m.id);
    }
  }
  return seen;
}

/**
 * True only when `agentId` already has a completed turn (or an accepted user
 * input that has not failed). A streaming or failed Turn 1 leaves this
 * false so Turn 2 still receives anchor context, anchor images, and carry-forward.
 */
export function hasAcceptedAsideTurn(messages: readonly Message[], agentId: string): boolean {
  const { doneReplyInputIds, failedReplyInputIds } = collectAsideReplyInputMaps(messages);
  const repliedByAgent = collectRepliedInputIdsByAgent(messages, agentId);
  return messages.some(
    (m) =>
      (m.kind === "user" &&
        isTargetUserMessage(m, agentId, repliedByAgent) &&
        isAcceptedAsideInput(m, doneReplyInputIds, failedReplyInputIds)) ||
      (m.kind === "agent" && m.agentId === agentId && m.status === "done"),
  );
}

function formatAnchorContext(aside: AsideState): string {
  const parts = ["[Anchored message context]:"];
  if (aside.anchor.replyToContent || aside.anchor.replyToImages?.length) {
    const replyLines: string[] = [];
    if (aside.anchor.replyToContent) replyLines.push(aside.anchor.replyToContent);
    if (aside.anchor.replyToImages?.length) {
      replyLines.push(
        `[Attached images: ${aside.anchor.replyToImages.map((img) => img.name).join(", ")}]`,
      );
    }
    parts.push(`User prompt:\n${replyLines.join("\n")}`);
  }
  const msgLines: string[] = [];
  if (aside.anchor.content) msgLines.push(aside.anchor.content);
  if (aside.anchor.images?.length) {
    msgLines.push(`[Attached images: ${aside.anchor.images.map((img) => img.name).join(", ")}]`);
  }
  parts.push(`${aside.anchor.author}:\n${msgLines.join("\n")}`);
  return parts.join("\n\n");
}

function advisorLabel(agents: ReadonlyMap<string, AgentInfo>, agentId: string | null): string {
  if (!agentId) return "Advisor";
  return agents.get(agentId)?.name ?? "Advisor";
}

function formatAsideIdentityLine(
  agents: ReadonlyMap<string, AgentInfo>,
  targetAgentId: string,
  forked: boolean,
): string {
  const selfName = advisorLabel(agents, targetAgentId);
  const mode = forked ? "forked" : "fresh";
  const others = [...agents.values()].filter((a) => a.id !== targetAgentId).map((a) => a.name);
  return others.length > 0
    ? `[You are ${selfName}, a ${mode} read-only advisor in this aside; other participants: ${others.join(", ")}.]`
    : `[You are ${selfName}, a ${mode} read-only advisor in this aside.]`;
}

// A forked advisor already carries the anchored conversation in its branched
// Pi history, so its first prompt frames the branch instead of replaying the
// anchor: read-only, live files/project records, nothing written back.
export const ASIDE_FORK_FRAMING =
  "[Read-only aside fork]: This aside is a read-only branch forked from your reply in the main session. " +
  "You inherit that conversation history up to that reply, but not file-editing permissions and not a historical snapshot — " +
  "the main session may have continued past the anchored message, and files on disk and project records reflect current live state. " +
  "Your replies stay in this aside and are not written back to the main session.";

export const ASIDE_FRESH_FRAMING =
  "[Read-only aside]: You see only the anchored message and this aside, not the rest of the main session. " +
  "The main session may have continued past the anchored message, and files on disk and project records reflect current live state. " +
  "Your replies stay in this aside and are not written back to the main session.";

export function buildAsidePrompt(opts: {
  aside: AsideState;
  messages: readonly Message[];
  agents: ReadonlyMap<string, AgentInfo>;
  targetAgentId: string;
  userText: string;
  quoteBlock?: string;
  carryForwardReply?: { content: string; timestamp: number };
  // The fanout group the target's own queued input belongs to: its question
  // arrives as `userText` below, so the collapsed historical `You:` turn for
  // the same group must not repeat it (a peer may already have answered it).
  excludeFanout?: string;
}): { prompt: string; included: string[] } {
  const {
    aside,
    messages,
    agents,
    targetAgentId,
    userText,
    quoteBlock,
    carryForwardReply,
    excludeFanout,
  } = opts;
  const { doneReplyInputIds, failedReplyInputIds } = collectAsideReplyInputMaps(messages);
  const repliedByAgent = collectRepliedInputIdsByAgent(messages, targetAgentId);
  const firstPrompt = !hasAcceptedAsideTurn(messages, targetAgentId);
  const seen = firstPrompt ? undefined : computeSeenMessageIds(messages, targetAgentId);

  const included: string[] = [];
  const turnBlocks: string[] = [];
  const streamingNames: string[] = [];
  const streamingSeen = new Set<string>();

  for (const item of projectAsideDisplayItems(messages)) {
    if (item.kind === "divider") continue;
    if (item.kind === "user") {
      if (excludeFanout && item.fanout === excludeFanout) continue;
      if (
        !item.inputs.some((inp) =>
          isAcceptedAsideInput(inp, doneReplyInputIds, failedReplyInputIds),
        )
      )
        continue;
      if (item.inputs.every((inp) => isTargetUserMessage(inp, targetAgentId, repliedByAgent)))
        continue;
      if (seen && item.inputs.some((inp) => seen.has(inp.id))) continue;
      included.push(item.primary.id);
      const quotedContent =
        item.primary.asideQuote?.content ??
        item.primary.quote?.content ??
        item.primary.forwardRef?.preview;
      const quotedFrom =
        item.primary.asideQuote?.fromAgent ?? item.primary.forwardRef?.fromAgent ?? "message";
      const quotedPrefix = quotedContent
        ? `[Quoted from ${quotedFrom}]:\n${quotedContent}\n\n`
        : "";
      turnBlocks.push(`You:\n${quotedPrefix}${item.primary.content}`);
      continue;
    }
    const reply = item.message;
    if (reply.agentId === targetAgentId) continue;
    if (reply.status === "streaming") {
      const name = advisorLabel(agents, reply.agentId);
      const key = reply.agentId ?? name;
      if (!streamingSeen.has(key)) {
        streamingSeen.add(key);
        streamingNames.push(name);
      }
      continue;
    }
    if (!isAcceptedAsideReply(reply)) continue;
    if (seen?.has(reply.id)) continue;
    included.push(reply.id);
    turnBlocks.push(`${advisorLabel(agents, reply.agentId)}:\n${reply.content}`);
  }

  const sections: string[] = [];
  const forked = aside.advisors[targetAgentId]?.contextMode === "fork";
  if (firstPrompt) {
    sections.push(formatAsideIdentityLine(agents, targetAgentId, forked));
    if (forked) {
      sections.push(ASIDE_FORK_FRAMING);
      if (turnBlocks.length) {
        sections.push(`[New aside turns since your last reply]:\n${turnBlocks.join("\n\n")}`);
      }
    } else {
      sections.push(ASIDE_FRESH_FRAMING);
      if (carryForwardReply?.content.trim()) {
        sections.push(
          `[Prior aside conclusion (your own previous reply)]:\n${carryForwardReply.content}`,
        );
      }
      sections.push(formatAnchorContext(aside));
      if (turnBlocks.length) {
        sections.push(`[Aside discussion so far]:\n${turnBlocks.join("\n\n")}`);
      }
    }
  } else if (turnBlocks.length) {
    sections.push(`[New aside turns since your last reply]:\n${turnBlocks.join("\n\n")}`);
  }

  for (const name of streamingNames) {
    sections.push(`(${name} still replying — omitted)`);
  }
  if (quoteBlock?.trim()) {
    sections.push(quoteBlock);
  }
  if (userText.trim()) {
    sections.push(userText);
  }

  return { prompt: sections.join("\n\n"), included };
}

export function formatAsideTranscriptForHandoff(
  aside: AsideState,
  messages: readonly Message[],
  agents: ReadonlyMap<string, AgentInfo>,
): string {
  const { doneReplyInputIds, failedReplyInputIds } = collectAsideReplyInputMaps(messages);
  const sections: string[] = [formatAnchorContext(aside)];
  const turns: string[] = [];

  for (const item of projectAsideDisplayItems(messages)) {
    if (item.kind === "divider") continue;
    if (item.kind === "user") {
      if (
        !item.inputs.some((inp) =>
          isAcceptedAsideInput(inp, doneReplyInputIds, failedReplyInputIds),
        )
      )
        continue;
      const quotedContent =
        item.primary.asideQuote?.content ??
        item.primary.quote?.content ??
        item.primary.forwardRef?.preview;
      const quotedFrom =
        item.primary.asideQuote?.fromAgent ?? item.primary.forwardRef?.fromAgent ?? "message";
      const quotedPrefix = quotedContent
        ? `[Quoted from ${quotedFrom}]:\n${quotedContent}\n\n`
        : "";
      turns.push(`You:\n${quotedPrefix}${item.primary.content}`);
      continue;
    }
    const reply = item.message;
    if (!isAcceptedAsideReply(reply)) continue;
    turns.push(`${advisorLabel(agents, reply.agentId)}:\n${reply.content}`);
  }

  if (turns.length) {
    sections.push(`[Aside discussion]:\n${turns.join("\n\n")}`);
  }
  return sections.join("\n\n");
}
