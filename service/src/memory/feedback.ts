import { memoryDigest } from "./render";
import type { MemoryStore } from "./store";
import type { Feedback } from "./observations";
import type { FeedbackSignal } from "./extraction-evidence";
import type { UserSubmission } from "../workspace/types";
import type { MemoryFeedbackKind } from "../../../shared/memory";

const kinds = {
  correction: "wrong_content",
  missed_recall: undefined,
  scope_mismatch: "wrong_scope",
  temporary_override: "irrelevant_here",
  confirmation: "helpful",
  outdated: "outdated",
  irrelevant: "irrelevant_here",
  session_block: "session_block",
} satisfies Record<FeedbackSignal["signal"], MemoryFeedbackKind | undefined>;

// Resolve evidence locally. Neither card text nor trace contents are added to
// the extraction request. A model attribution never changes a session block.
export function attributeFeedback(
  store: MemoryStore,
  source: UserSubmission,
  prior: UserSubmission | undefined,
  signal: FeedbackSignal,
): Feedback | undefined {
  const { workspaceId, agentId, projectId, messageId: feedbackMessageId } = source;
  if (!agentId) return;
  const event: Feedback = {
    workspaceId,
    agentId,
    projectId,
    feedbackMessageId,
    source: "extract",
    confidence: signal.confidence,
    kind: kinds[signal.signal],
    signal: signal.signal,
  };
  if (
    prior?.workspaceId !== workspaceId ||
    prior.agentId !== agentId ||
    prior.projectId !== projectId
  )
    return event;
  event.messageId = prior.messageId;
  const decision = store.db
    .prepare(
      `SELECT trace_id,reply_id,candidates,receipts,created_at FROM memory_recall_log
 WHERE workspace_id=? AND agent_id=? AND project_id IS ? AND message_id=? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(workspaceId, agentId, projectId ?? null, prior.messageId);
  if (!decision) return event;
  event.traceId = String(decision.trace_id);
  if (decision.reply_id) event.replyId = String(decision.reply_id);
  if (!signal.subject) return event;
  const matches = store.db
    .prepare(
      `SELECT id,version,updated_at FROM memories WHERE status='active' AND (project_scope IS NULL OR project_scope=?)
 AND (id=? OR instr(lower(title||char(10)||content),lower(?))>0) LIMIT 2`,
    )
    .all(projectId ?? null, signal.subject, signal.subject);
  if (!matches.length && signal.signal === "missed_recall") event.layer = "capture";
  if (matches.length !== 1 || Number(matches[0].updated_at) > Number(decision.created_at))
    return event;
  event.cardId = String(matches[0].id);
  event.version = Number(matches[0].version);
  const match = (item: { cardId: string; version: number }) =>
    item.cardId === event.cardId && item.version === event.version;
  type Row = { cardId: string; version: number; action: string };
  const selected = (JSON.parse(String(decision.candidates)) as Row[]).some(
    (item) => match(item) && ["injected", "updated"].includes(item.action),
  );
  const receipt = decision.receipts
    ? (JSON.parse(String(decision.receipts)) as { entries: Row[] })
    : null;
  const delivered = receipt?.entries.some((item) => match(item) && item.action !== "revoked");
  if (delivered) event.layer = "execution";
  else if (!selected) event.layer = "recall";
  else if (receipt) event.layer = "delivery";
  return event;
}

export function explicitFeedback(
  store: MemoryStore,
  input: {
    traceId: string;
    replyId: string;
    cardId: string;
    version: number;
    kind: MemoryFeedbackKind;
  },
  block: (workspaceId: string, agentId: string, cardId: string) => void,
) {
  const { traceId, replyId, cardId, version, kind } = input;
  const row = store.db
    .prepare(
      `SELECT workspace_id,agent_id,project_id,message_id,value->>'digest' AS digest
 FROM memory_recall_log,json_each(receipts,'$.entries')
 WHERE trace_id=? AND reply_id=? AND value->>'cardId'=? AND value->>'version'=? AND value->>'action' IN ('injected','updated')`,
    )
    .get(traceId, replyId, cardId, version);
  if (!row) throw new RangeError("This reply no longer has a matching memory receipt.");
  const workspaceId = String(row.workspace_id),
    agentId = String(row.agent_id);
  if (kind === "session_block") {
    const card = store.getCard(cardId);
    if (
      card?.version !== version ||
      card.status !== "active" ||
      memoryDigest(card) !== row.digest ||
      (card.projectScope && card.projectScope !== row.project_id)
    )
      throw new RangeError("Card changed. Check the current card in Memory.");
    block(workspaceId, agentId, cardId);
  }
  store.observations.feedback({
    ...input,
    workspaceId,
    agentId,
    projectId: row.project_id as string | null,
    messageId: row.message_id as string | null,
    source: "explicit",
    confidence: 1,
  });
}
