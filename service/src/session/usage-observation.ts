import { createHash } from "node:crypto";
import type { UsageObservation } from "../../../shared/usage";

import { ACP } from "../acp-provider/constants";

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};
const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const piEntryKey = (sessionId: string, entryId: string) =>
  JSON.stringify(["entry", sessionId, entryId]);

// Pi emits and appends the same final assistant message. Persist only its digest,
// and do not use it as the ledger ID: identical messages can be distinct entries.
function piMessageKey(msg: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(msg)).digest("hex");
}

/** The same native response has the same key at message_end and in the v3 session file. */
export function piUsage(
  sessionId: string,
  msg: Record<string, unknown>,
  entryId?: string,
): UsageObservation | null {
  if (!entryId && !text(msg.responseId)) return null;
  const observation = piAssistantUsage(sessionId, msg);
  const id = observation?.id ?? (entryId ? piEntryKey(sessionId, entryId) : undefined);
  return observation && id ? { ...observation, id } : null;
}

export function piUsageEntry(
  sessionId: string,
  entry: Record<string, unknown>,
  entryId: string,
): UsageObservation | null {
  if (typeof entry.kind !== "string") return null;
  const totals = piUsageTotals(entry.usage);
  if (!totals) return null;
  const channel = text(entry.provider);
  const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  return {
    id: piEntryKey(sessionId, entryId),
    source: "pi",
    sessionId,
    unit: "inference",
    timestamp: Number.isFinite(timestamp) ? timestamp : null,
    model: text(entry.model) ?? null,
    ...(channel && { channel }),
    ...totals,
  };
}

// A live response can have valid usage before Pi assigns its native entry ID.
export function piAssistantUsage(
  sessionId: string,
  msg: Record<string, unknown>,
): (Omit<UsageObservation, "id"> & { id?: string }) | null {
  const response = text(msg.responseId);
  const channel = text(msg.provider);
  if (msg.role !== "assistant" || msg.api === ACP || channel === ACP) return null;
  const totals = piUsageTotals(msg.usage);
  if (!totals) return null;
  const { input, output, cacheRead, cacheWrite } = totals;
  if (!response && !input && !output && !cacheRead && !cacheWrite) return null;
  const toolCalls = (Array.isArray(msg.content) ? msg.content : []).flatMap((v: unknown) => {
    const block = obj(v),
      id = text(block.id),
      name = text(block.name);
    return block.type === "toolCall" && id && name ? [{ id, name }] : [];
  });
  return {
    ...(response && { id: JSON.stringify(["pi", sessionId, channel ?? null, response]) }),
    source: "pi",
    sessionId,
    unit: "inference",
    timestamp:
      typeof msg.timestamp === "number" && Number.isFinite(new Date(msg.timestamp).getTime())
        ? msg.timestamp
        : null,
    model: text(msg.model) ?? null,
    ...(channel && { channel }),
    ...(!response && { piMessageKey: piMessageKey(msg) }),
    ...totals,
    ...(toolCalls.length && { toolCalls }),
  };
}

function piUsageTotals(usage: unknown) {
  const { input, output, cacheRead, cacheWrite, cost: rawCost } = obj(usage);
  if (
    !isTokenCount(input) ||
    !isTokenCount(output) ||
    !isTokenCount(cacheRead) ||
    !isTokenCount(cacheWrite)
  )
    return null;
  const cost = obj(rawCost);
  const usd =
    typeof cost.total === "number" && Number.isFinite(cost.total) ? cost.total : undefined;
  const price: UsageObservation["price"] =
    cost.totalFromProvider === true && usd !== undefined && usd >= 0
      ? { kind: "reported", usd }
      : (cost.totalFromProvider ?? false) === false && usd !== undefined && usd > 0
        ? { kind: "api-equivalent", usd }
        : { kind: "unpriced", usd: null };
  return { input, output, cacheRead, cacheWrite, price };
}

export interface UsageRecorder {
  recordUsage(this: void, observation: UsageObservation): void;
}

export function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
