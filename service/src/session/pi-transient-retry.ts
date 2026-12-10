import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { notRecoverable } from "../quota/reset";
import { hasAuthOrQuotaFailure } from "./network-failure";

// Pi 1.8.0 misses gateway "backend ... temporarily unavailable" wording after HTTP 200 SSE drops.
// At `message_end` only formatted `errorMessage` is visible (dropped SSE codes are out of scope);
// anchor `backend_unavailable` strictly to code positions and never match bare "temporarily unavailable".
const transientBackendUnavailable = [
  /\bbackend(?:\s+is)?\s+temporarily\s+unavailable\b/i,
  /^\s*backend_unavailable(?=$|[\s:(\-–—])/i,
  /"(?:code|type|error)"\s*:\s*"backend_unavailable"/i,
  /(?:^|:\s*)JSON error injected into SSE stream(?=$|[\s.!?:])/i,
];
const clientError = /(?<![a-z0-9])4\d\d(?![a-z0-9])/i;
const clientValidationError =
  /\b(?:invalid|unknown|unsupported|bad)\s+(?:request|model|parameter|argument|input|payload)\b|\bis\s+not\s+a\s+valid\b/i;

type TransientRetryMessage = { role: string; stopReason?: string; errorMessage?: string };

export function normalizeTransientBackendError<T extends TransientRetryMessage>(
  message: T,
): T | undefined {
  if (message.role !== "assistant" || message.stopReason !== "error" || !message.errorMessage)
    return undefined;
  const errorMessage = message.errorMessage;
  const assistant = message as unknown as AssistantMessage;
  if (
    isRetryableAssistantError(assistant) ||
    isContextOverflow(assistant) ||
    notRecoverable(errorMessage) ||
    hasAuthOrQuotaFailure(errorMessage) ||
    clientError.test(errorMessage) ||
    clientValidationError.test(errorMessage) ||
    !transientBackendUnavailable.some((pattern) => pattern.test(errorMessage))
  )
    return undefined;
  const candidate = {
    ...message,
    errorMessage: `${errorMessage} (service temporarily unavailable)`,
  };
  // Final veto: never pollute errors rejected by Pi's own NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.
  return isRetryableAssistantError(candidate as unknown as AssistantMessage)
    ? candidate
    : undefined;
}

export default function piTransientRetry(pi: ExtensionAPI) {
  pi.on("message_end", ({ message }) => {
    const replacement = normalizeTransientBackendError(message);
    return replacement ? { message: replacement } : undefined;
  });
}
