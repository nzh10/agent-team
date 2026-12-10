export type ContextCategoryId = "system" | "schema" | "user" | "assistant" | "tool";

export type ContextSourceKind = "pi" | "acp-transcript" | "acp-usage-fallback" | "codex" | "none";

export type ContextStatus = "ok" | "fallback" | "unavailable";

export type ContextStepEvent = "compact" | "edit" | "model";

export type ContextPreviewKind = "text" | "diff" | "code";

export interface SessionContextAgent {
  id: string;
  name: string;
  avatar: string;
  color: string;
  model: string;
  isDefault: boolean;
  backend: string;
}

export interface SessionContextSummary {
  totalSteps: number;
  totalTurns: number;
  cumulativeInput: number;
  cumulativeCacheRead: number;
  cumulativeCacheWrite: number;
  cumulativeOutput: number;
  cumulativeTotal: number;
  cacheHitRate: number | null;
  livePromptTokens: number | null;
  peakPromptTokens: number | null;
  compactionCount: number;
  contextEditCount: number;
  modelSwitchCount: number;
  hasRecordedSystem: boolean;
}

export interface SessionContextTiming {
  available: boolean;
  mode: "3-part" | "2-part" | "none";
  totalActiveMs: number;
  ttftMs: number | null;
  ttftCalls: number;
  decodeMs: number | null;
  decodeCalls: number;
  toolMs: number;
  toolRuns: number;
  compactionMs?: number | null;
  compactionRuns?: number;
  tps: number | null;
  tpsBasis: "output / decode" | "output / model" | null;
}

export interface SessionContextCategorySlice {
  id: ContextCategoryId;
  tokens: number;
}

export interface SessionContextStep {
  step: number;
  /** 1-based turn index when turn boundaries are known; null for ledger fallback observations. */
  turn: number | null;
  entryId: string;
  timestamp: number | null;
  model: string | null;
  promptTokens: number | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  deltaTokens: number | null;
  durationMs: number | null;
  ttftMs: number | null;
  decodeMs: number | null;
  toolMs: number | null;
  event: ContextStepEvent | null;
  eventNote?: string;
  categories: SessionContextCategorySlice[];
  unestimatedTokens: number;
  userSummary: string;
  toolName: string | null;
  toolSummary: string;
  replySummary: string;
}

export interface SessionContextTimeline {
  totalSteps: number;
  loadedRange: { firstStep: number; lastStep: number } | null;
  hasOlder: boolean;
  olderCount: number;
  nextBeforeStep: number | null;
  steps: SessionContextStep[];
}

export interface SessionContextBrowserItem {
  id: string;
  category: ContextCategoryId;
  step: number;
  tag: string;
  label: string;
  timestamp: number | null;
  estimatedTokens: number;
  ok: boolean;
  durationMs: number | null;
  lineCount: number;
  preview: string;
  previewKind: ContextPreviewKind;
  language?: string;
  hasMoreBody: boolean;
}

export interface SessionContextCategoryGroup {
  id: ContextCategoryId;
  name: string;
  estimatedTokens: number;
  recorded: boolean;
  items: SessionContextBrowserItem[];
}

export interface SessionContextBrowser {
  step: number;
  isLive: boolean;
  measuredPromptTokens: number | null;
  estimatedTotalTokens: number;
  unestimatedTokens: number;
  categories: SessionContextCategoryGroup[];
}

export interface SessionContextEpoch {
  id: string;
  current: boolean;
  backend: "codex" | "pi";
  model: string | null;
  clearedAt: number | null;
  lastPromptTokens: number | null;
}

export interface SessionContextResponse {
  workspaceId: string;
  workspaceName: string;
  agents: SessionContextAgent[];
  selectedAgentId: string | null;
  /** Always emitted by the current worker; optional for older response fixtures. */
  clearCount?: number;
  selectedEpochId?: string;
  epochs?: SessionContextEpoch[];
  retiredSessionsLimit?: number;
  status: ContextStatus;
  statusReason?: string;
  sourceKind: ContextSourceKind;
  /** Opaque session identity for detecting same-backend session resets across paged/step requests. */
  sessionKey?: string | null;
  /** Stable logical session identity (e.g. Pi session ID across ACP registry lookups) for reload preservation. */
  logicalSessionKey?: string | null;
  partial: boolean;
  model: string | null;
  channel: string | null;
  contextWindow: number | null;
  summary: SessionContextSummary;
  timing: SessionContextTiming;
  timeline: SessionContextTimeline;
  browser: SessionContextBrowser | null;
}

export interface SessionContextItemBody {
  itemId: string;
  title: string;
  step: number;
  category: ContextCategoryId;
  estimatedTokens: number;
  lineCount: number;
  truncated: boolean;
  source: "pi-session" | "acp-transcript-full" | "acp-transcript";
  /** Opaque session identity matching the parent snapshot's sessionKey. */
  sessionKey?: string | null;
  previewKind: ContextPreviewKind;
  language?: string;
  content: string;
}
