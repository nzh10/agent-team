export const MAX_PARAM_LENGTH = 256;
// Reject all Unicode control chars (ASCII C0/DEL and C1 U+0080-U+009F).
export const CONTROL_CHAR = /\p{Cc}/u;

export class ContextNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextNotFoundError";
  }
}

export interface ContextQuery {
  workspaceId: string;
  agentId?: string;
  epochId?: string;
  beforeStep?: number;
  limit: number;
  step?: number;
  browserOnly: boolean;
}

export interface ContextItemQuery {
  workspaceId: string;
  agentId?: string;
  epochId?: string;
  itemId: string;
  step?: number;
}

function readSingleParam(params: URLSearchParams, key: string): string | undefined {
  const all = params.getAll(key);
  if (all.length === 0) return undefined;
  if (all.length > 1) throw new RangeError(`Duplicate query parameter: ${key}`);
  const value = all[0];
  if (!value || value.length > MAX_PARAM_LENGTH || CONTROL_CHAR.test(value)) {
    throw new RangeError(`Invalid query parameter: ${key}`);
  }
  return value;
}

function parsePositiveInt(raw: string | undefined, key: string, max: number): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new RangeError(`Invalid integer parameter: ${key}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`Out of range parameter: ${key}`);
  }
  return value;
}

const CONTEXT_KEYS = new Set(["agentId", "epochId", "beforeStep", "limit", "step", "browserOnly"]);
const ITEM_KEYS = new Set(["agentId", "epochId", "itemId", "step"]);
const EPOCH_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function readEpochId(params: URLSearchParams): string | undefined {
  const epochId = readSingleParam(params, "epochId");
  if (epochId !== undefined && !EPOCH_ID.test(epochId))
    throw new RangeError("Invalid query parameter: epochId");
  return epochId;
}

export function parseContextRequest(workspaceId: string, params: URLSearchParams): ContextQuery {
  for (const [key] of params) {
    if (!CONTEXT_KEYS.has(key)) throw new RangeError(`Unknown query parameter: ${key}`);
  }
  const agentId = readSingleParam(params, "agentId");
  const epochId = readEpochId(params);
  const beforeStep = parsePositiveInt(
    readSingleParam(params, "beforeStep"),
    "beforeStep",
    1_000_000,
  );
  const limit = parsePositiveInt(readSingleParam(params, "limit"), "limit", 200) ?? 60;
  const step = parsePositiveInt(readSingleParam(params, "step"), "step", 1_000_000);
  const rawBrowserOnly = readSingleParam(params, "browserOnly");
  if (rawBrowserOnly !== undefined && rawBrowserOnly !== "1" && rawBrowserOnly !== "0") {
    throw new RangeError("Invalid browserOnly flag");
  }
  const browserOnly = rawBrowserOnly === "1";
  return {
    workspaceId,
    ...(agentId !== undefined && { agentId }),
    ...(epochId !== undefined && { epochId }),
    ...(beforeStep !== undefined && { beforeStep }),
    limit,
    ...(step !== undefined && { step }),
    browserOnly,
  };
}

export function parseContextItemRequest(
  workspaceId: string,
  params: URLSearchParams,
): ContextItemQuery {
  for (const [key] of params) {
    if (!ITEM_KEYS.has(key)) throw new RangeError(`Unknown query parameter: ${key}`);
  }
  const agentId = readSingleParam(params, "agentId");
  const epochId = readEpochId(params);
  const itemId = readSingleParam(params, "itemId");
  if (!itemId) throw new RangeError("Missing itemId");
  const step = parsePositiveInt(readSingleParam(params, "step"), "step", 1_000_000);
  return {
    workspaceId,
    ...(agentId !== undefined && { agentId }),
    ...(epochId !== undefined && { epochId }),
    itemId,
    ...(step !== undefined && { step }),
  };
}
