export type UsagePrice = {
  kind: "api-equivalent" | "channel-estimate" | "reported" | "unpriced";
  usd: number | null;
  asOf?: string;
};

/** Counts are disjoint. Reasoning already included in output is never added again. */
export interface UsageObservation {
  id: string;
  source: "acp" | "pi" | "codex";
  unit: "inference" | "turn" | "session";
  sessionId: string;
  timestamp: number | null;
  model: string | null;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  workspaceId?: string;
  piSessionId?: string;
  piMessageKey?: string;
  channel?: string;
  turnId?: string;
  toolCalls?: { id: string; name: string }[];
  price: UsagePrice;
}

export type UsageGranularity = "hour" | "day";
export interface UsageFilters {
  granularity?: UsageGranularity;
  since: number;
  until: number;
  source?: UsageObservation["source"];
  channel?: string;
  model?: string;
  workspace?: string;
  /** Exact panel session ID, independent of the workspace text filter. */
  workspaceId?: string;
  session?: string;
  turn?: string;
}

type TokenCounts = Pick<UsageObservation, "input" | "cacheRead" | "cacheWrite" | "output">;

interface UsageRankTotals {
  tokens: number;
  calls: number;
  cacheRead: number;
  prompt: number;
}

export interface UsageSourceStatus {
  since: number;
  until: number;
  incompleteSources: number;
  sourcesPending: boolean;
}

export interface UsageOverview extends TokenCounts {
  count: number;
  promptBearing: number;
  unpriced: number;
  costs: Record<Exclude<UsagePrice["kind"], "unpriced">, number | null>;
  /** Distinct non-empty channels present in the ledger, independent of channel/window filters. */
  availableChannels: string[];
  trend: ({
    day: string;
    prompt: number;
    models: { model: string | null; tokens: number }[];
    other: number;
  } & TokenCounts)[];
  ranking: (UsageRankTotals & { model: string | null })[];
  sessionRanking: (UsageRankTotals & { workspaceId: string; workspaceName?: string })[];
}

export interface UsageOverviewResponse extends UsageOverview, UsageSourceStatus {}
