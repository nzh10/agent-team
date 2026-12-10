import * as path from "node:path";
import type { EventEmitter } from "events";
import type {
  BackgroundTask,
  CommandInfo,
  ContextUsage,
  DispatchAttempt,
  UiDialogRequest,
  UiDialogResponse,
  UiDialogResult,
  PromptEnvelope,
  InputTrigger,
  RunState,
  SendHooks,
  SendReceipt,
  SessionConfig,
  SessionState,
  UsageStats,
} from "./types";
import { isLegacyBackend } from "./types";
import type { PiAvailableModel } from "../config/presets";
import type { TurnLimit } from "../quota/reset";
import type { PanelToolset } from "./panel-tools";
import {
  hasPersistedPiReport,
  readSessionLeafId,
  readSessionLeafIdCached,
  validatePiAttachments,
} from "./pi-storage";

// Explicit backend capability contract so Workspace / WorkspaceDispatcher never inspect
// concrete backend names or import backend-specific storage modules.
export interface SessionCapabilities {
  readonly readOnly: boolean;
  readonly acceptsEnvelope: boolean;
  readonly nativeAttachments: boolean;
  readonly explicitSettlement: boolean;
  readonly preWriteWarningIsSystemNotice: boolean;
  readonly materializesEmptyOpeningResult: boolean;
  readonly standaloneCompactPreservesFailure: boolean;
  readonly subagentEventsAdvanceStreamClock: boolean;
}

const DEFAULT_CAPABILITIES: SessionCapabilities = Object.freeze({
  readOnly: false,
  acceptsEnvelope: false,
  nativeAttachments: false,
  explicitSettlement: false,
  preWriteWarningIsSystemNotice: false,
  materializesEmptyOpeningResult: false,
  standaloneCompactPreservesFailure: false,
  subagentEventsAdvanceStreamClock: true,
});

function capabilities(overrides: Partial<SessionCapabilities>): SessionCapabilities {
  return Object.freeze({ ...DEFAULT_CAPABILITIES, ...overrides });
}

export const CODEX_CAPABILITIES = capabilities({
  acceptsEnvelope: true,
  materializesEmptyOpeningResult: true,
});

export const PI_CAPABILITIES = capabilities({
  acceptsEnvelope: true,
  nativeAttachments: true,
  explicitSettlement: true,
  preWriteWarningIsSystemNotice: true,
  standaloneCompactPreservesFailure: true,
  subagentEventsAdvanceStreamClock: false,
});

export const LEGACY_CAPABILITIES = capabilities({
  readOnly: true,
});

export function sessionCapabilities(session: HostSessionHandle): SessionCapabilities {
  if (session.capabilities) return session.capabilities;
  const backend = session.getState().config.backend;
  if (backend === "pi") return PI_CAPABILITIES;
  if (backend === "codex") return CODEX_CAPABILITIES;
  return isLegacyBackend(backend) ? LEGACY_CAPABILITIES : DEFAULT_CAPABILITIES;
}

// Backend-initiated process isolation handoff: workspace holds the queue until `isolated`
// settles and optionally runs a single retry/continuation once isolation is confirmed.
export interface ProcessIsolation {
  readonly isolated: Promise<void>;
  readonly retry?: PromptEnvelope;
  readonly refusalText: string;
  readonly source: string;
}

// Structured sideband metadata emitted alongside a terminal StreamEvent.
export interface SessionEventMeta {
  readonly contextPending?: Promise<ContextUsage | null>;
  readonly limit?: TurnLimit & { readonly rateLimitType?: "ultra_cooldown" };
  readonly rateLimit?: { readonly rateLimitType: "ultra_unavailable"; readonly turnFinal: true };
  readonly isolation?: ProcessIsolation;
}

export interface AttachedImage {
  name: string;
  url: string;
  path: string;
}

export interface PreparedAttachments {
  attachmentIds?: string[];
  promptPrefix?: string;
}

export function prepareSessionAttachments(
  session: HostSessionHandle,
  images: ReadonlyArray<AttachedImage>,
  uploadsDir?: string,
): PreparedAttachments {
  if (!images.length) return {};
  if (session.prepareAttachments) return session.prepareAttachments(images, uploadsDir);
  if (sessionCapabilities(session).nativeAttachments) {
    const attachmentIds = images.map((img) => path.basename(img.url));
    validatePiAttachments(uploadsDir ?? session.getState().config.uploadsDir, attachmentIds);
    return { attachmentIds };
  }
  const refs = images.map((img) => img.path).join("\n");
  return {
    promptPrefix: `[User attached image(s). Use the Read tool to view:\n${refs}]\n\n`,
  };
}

// Encapsulates native session persistence probing for crash-recovery of in-flight reports.
export function probePersistedDispatch(attempt: DispatchAttempt, normalizedCwd: string): boolean {
  return hasPersistedPiReport(attempt, normalizedCwd);
}

// Encapsulates native session leaf probing for aside fork eligibility so
// workspace/ never imports backend-specific storage modules directly.
export function probeSessionLeafId(
  session: { id: string; file: string },
  cwd: string,
  opts?: { cached?: boolean },
): string | null {
  return opts?.cached ? readSessionLeafIdCached(session, cwd) : readSessionLeafId(session, cwd);
}

// Claim/finish contract for turn-boundary steering: explicit rejection requeues the item, while
// an unconfirmed write after a crash surfaces `outcome_unknown` without automatic replay.
export interface BoundarySteer {
  envelope: PromptEnvelope;
  claim(): boolean;
  finish(outcome: "read" | "handled" | "rejected" | "outcome_unknown"): void;
}

export interface HostSessionHandle extends EventEmitter {
  readonly capabilities?: SessionCapabilities;
  sessionId: string | null;
  usage: UsageStats;
  readonly isCompacting?: boolean;
  readonly isRunning: boolean;
  readonly dispatchBlocked?: boolean;
  readonly runState?: RunState;
  readonly effectiveEffort?: string | null;
  readonly backgroundTaskList?: BackgroundTask[];
  readonly nextTurnOptions?: { model?: string; effort?: string; fast?: boolean };
  readonly optionsPending?: boolean;
  send(input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt | void>;
  prepareAttachments?(
    images: ReadonlyArray<AttachedImage>,
    uploadsDir?: string,
  ): PreparedAttachments;
  steer?(
    message: string,
    inputId: string,
    trigger?: InputTrigger,
    expectedTurnId?: string,
  ): Promise<boolean>;
  readonly steerTurnId?: string | null;
  readonly canSteer?: boolean;
  setBoundarySteerSource?(source: (explicitOnly: boolean) => BoundarySteer | undefined): void;
  abort(): void;
  resetContext?(): void;
  dispose?(): Promise<void>;
  deployBusy?: boolean;
  retireIdleProcess?(signal: AbortSignal): Promise<void>;
  setEffort?(level: string): void;
  setFastMode?(on: boolean): void;
  setModel?(model: string, effort: string | undefined, fast: boolean): void;
  ensureStarted?(): Promise<void>;
  readonly routedModel?: string;
  setRoutedModel?(model: string, effort?: string): Promise<void>;
  setGoal?(goal: string | null): void;
  interrupt?(): Promise<boolean>;
  readonly interruptPending?: boolean;
  cancelWake?(): string | null;
  readonly wake?: { at: number; reason: string } | null;
  readonly wakeDue?: boolean;
  takeWake?(): { prompt: string; reason: string } | null;
  setPanelTools?(tools: PanelToolset | null): void;
  setPiConfig?(
    config: Pick<SessionConfig, "piPackages" | "piExcludePackages" | "piOffline" | "piAcp">,
  ): void;
  stopTask?(taskId: string): Promise<void>;
  simulateRateLimit?(info: { rateLimitType?: string; resetsAt?: number }): void;
  getState(): SessionState;
  getContextUsage?(): Promise<Record<string, unknown> | null>;
  getUsageInfo?(): Promise<Record<string, unknown> | null>;
  readonly pendingUiDialogs?: UiDialogRequest[];
  respondToUiDialog?(
    requestId: string,
    response: UiDialogResponse,
  ): UiDialogResult | Promise<UiDialogResult>;
  getAvailableModels?(): PiAvailableModel[];
  getAvailableThinkingLevels?(model: string): string[] | undefined;
  getCommands?(): CommandInfo[];
}
