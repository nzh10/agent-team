import type { UsageFilters } from "../../../shared/usage";

export type UsageRequest = { filters: UsageFilters; refresh?: true };
const DAY = 86_400_000;

const USAGE_CONTROL_CHAR = /\p{Cc}/u;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function isValidUsageFilterValue(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 256 &&
    !USAGE_CONTROL_CHAR.test(value) &&
    !hasLoneSurrogate(value)
  );
}

/** Windows have an exclusive UTC end. Pin `until` to continue a page across midnight. */
export function parseUsageRequest(params: URLSearchParams, now = Date.now()): UsageRequest {
  const allowed = new Set([
    "range",
    "granularity",
    "refresh",
    "until",
    "source",
    "channel",
    "model",
    "workspace",
    "workspaceId",
    "session",
    "turn",
  ]);
  // Delete each allowed key as it is seen so duplicate query parameters fail closed.
  for (const [key, value] of params) {
    if (!allowed.delete(key) || !isValidUsageFilterValue(value))
      throw new RangeError("Invalid usage filter");
  }

  const range = params.get("range") ?? "30d";
  const source = params.get("source");
  if (!["24h", "7d", "30d", "90d"].includes(range)) throw new RangeError("Invalid usage range");
  const granularity = params.get("granularity") ?? (range === "24h" ? "hour" : "day");
  if (granularity !== "hour" && granularity !== "day") throw new RangeError("Invalid bucket size");
  if (granularity === "hour" && range !== "24h" && range !== "7d")
    throw new RangeError("Hourly range too long");
  if (params.has("refresh") && params.get("refresh") !== "1")
    throw new RangeError("Invalid refresh");
  if (source !== null && source !== "pi" && source !== "acp" && source !== "codex")
    throw new RangeError("Invalid backend source");

  // Snap unpinned queries up to the next UTC hour/day boundary so the current partial bucket
  // is included inside `[since, until)`.
  const end = params.get("until");
  const boundary = granularity === "hour" || range === "24h" ? DAY / 24 : DAY;
  const until = end === null ? (Math.floor(now / boundary) + 1) * boundary : Number(end);
  if (end !== null && (!/^\d{1,13}$/.test(end) || until <= 0))
    throw new RangeError("Expected an exclusive Unix millisecond end");

  const filters: UsageFilters = {
    since: until - (range === "24h" ? DAY : parseInt(range, 10) * DAY),
    granularity,
    until,
    ...(source && { source }),
  };
  for (const key of ["channel", "model", "workspace", "workspaceId", "session", "turn"] as const) {
    const value = params.get(key);
    if (value !== null) filters[key] = value;
  }

  return {
    filters,
    ...(params.has("refresh") && { refresh: true }),
  };
}
