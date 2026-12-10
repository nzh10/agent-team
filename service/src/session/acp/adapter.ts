import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bypassLoopbackProxy } from "../../config/runtime";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { label, observedAt, roundedUsedPct, type QuotaSnapshot } from "../../quota/schema";
import { ACP, ACP_PREPARE_STEP, inspectAcpRuntime, login } from "./auth";
import type { CcpaObservation, CcpaOperation, ProxyFailure } from "../../acp-proxy/limit-evidence";
import type { CcpaProxy } from "../../acp-proxy/proxy";
import { futureReset, notRecoverable } from "../../quota/reset";
import { hasAuthOrQuotaFailure } from "../network-failure";
import type { UsageRecorder } from "../usage-observation";

const instructions = [
  "When pi_panel_tool is available on pi-bridge, use its describe and call actions to access the panel tools listed there.",
  "You MUST NOT call `ask_question`. The panel cannot answer ACP elicitation requests, so calling it can stall or drop the interaction. Use pi_ask_questions on the pi-bridge MCP server for blocking decisions and authorization. If unavailable, ask clearly in plain text and end your turn. Wait for an explicit answer before dependent actions.",
  "You MUST NOT use `schedule` (one-shot timers or `IsDaemon=false` cron polling), or wait or poll in the background to keep the current ACP turn open for external results such as CI, builds, deployments, or long commands. While an ACP turn stays open, the panel locks the session's message queue, blocking user follow-ups and worker reports, and does not surface native timer state. Report the current status and end your turn to return control. If you are the project lead and ongoing waiting or follow-up is authorized, hand it off to a worker via `start_session` or `manage_session` with action message and end your turn; the panel delivers the worker's result asynchronously.",
].join("\n\n");

export const providerInstructions = (id?: string) => (id === ACP ? instructions : undefined);
export const allowsBoundarySteer = (id: string, acpBoundarySteer: boolean) =>
  id !== ACP || acpBoundarySteer;

export const ACP_DYNAMIC_QUESTION_CAP_MS = 110_000;
const ACP_DEADLINE_MARGIN_MS = 10_000;

// The host proxy replaces the shared pi-bridge stanza; its timeout never comes from disk.
export function acpOverlayTimeoutSeconds(env: NodeJS.ProcessEnv, platform = process.platform) {
  if (
    platform !== "linux" ||
    !["yaat-agy-acp", "yaat-agy-acp-proxy.mjs"].includes(
      path.basename(env.AGY_ACP_BIN?.trim() ?? ""),
    ) ||
    env.YAAT_AGY_MCP_TRANSPORT !== undefined
  )
    return undefined;
  const raw = env.YAAT_AGY_MCP_TIMEOUT_SECONDS?.trim() ?? "1800";
  const seconds = Number(raw);
  return /^\d+$/.test(raw) && seconds >= 1 && seconds <= 86_400 ? seconds : undefined;
}

export function acpQuestionTimeoutCapMs(env: NodeJS.ProcessEnv): number {
  const seconds = acpOverlayTimeoutSeconds(env);
  if (seconds === undefined) return ACP_DYNAMIC_QUESTION_CAP_MS;
  const safeMs = Math.max(1_000, seconds * 1000 - ACP_DEADLINE_MARGIN_MS);
  return seconds <= 180 ? Math.min(ACP_DYNAMIC_QUESTION_CAP_MS, safeMs) : safeMs;
}

function atReceipt(failure: ProxyFailure) {
  return failure.status === 503
    ? { ...failure, deadline: performance.now() + failure.retryAfterMs }
    : failure;
}

type ObservedFailure = ReturnType<typeof atReceipt>;
type TurnObservation = Exclude<CcpaObservation, ProxyFailure> | ObservedFailure;
export type PiFailure = { raw: string; content: string; proxyFailure?: ProxyFailure };

export class PiProviderAdapter {
  private route?: ReturnType<CcpaProxy["registerSession"]>;
  private turn?: {
    model: string;
    primaryModels: Set<string>;
    admitted: number;
    observed: number;
    onRetry?: (content: string) => void;
    proxyBanner?: boolean;
    observation?: TurnObservation;
    decoding?: { request: number; drained: Promise<void> };
  };
  private metadata = new Map<CcpaOperation, { failure?: ObservedFailure }>();
  private readinessError: () => string | undefined = () => undefined;

  explain(error: string) {
    return this.diagnose(error).content;
  }

  diagnose(error: string, matchProxy = true): PiFailure {
    const raw = { raw: error, content: error };
    // agy appends stderr on the same line after the timeout duration, or on later lines.
    const prefix = error.split(/(?<=\dms):\s|[\r\n]/, 1)[0];
    if (/authentication required|no saved google login/i.test(prefix))
      return this.turn
        ? { ...raw, content: `Antigravity ACP authentication failed. ${login}\n${error}` }
        : raw;
    if (
      !matchProxy ||
      hasAuthOrQuotaFailure(prefix) ||
      notRecoverable(prefix) ||
      /\b(?:429|quota|authentication|resource[_ ]exhausted|(?:rate|usage)[_ -]limit(?:ed)?)\b/i.test(
        prefix,
      )
    )
      return raw;

    const timeout = /\bAntigravity ACP session\/prompt timed out: no progress for \d+ms$/i.test(
      prefix,
    );
    const operation =
      timeout || /\bstreamGenerateContent failed\b/i.test(prefix)
        ? "streamGenerateContent"
        : /\bfetchAvailableModels failed\b/i.test(prefix)
          ? "fetchAvailableModels"
          : /\bretrieveUserQuotaSummary failed\b/i.test(prefix)
            ? "retrieveUserQuotaSummary"
            : undefined;
    if (!operation) return raw;
    const observation =
      operation === "streamGenerateContent"
        ? this.turn?.observation
        : this.metadata.get(operation)?.failure;
    if (observation?.kind !== "proxy_error" || observation.operation !== operation) return raw;
    const status =
      /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?[ :=]+|failed:\s*)([45]\d\d)\b/i.exec(prefix);
    if (status && Number(status[1]) !== observation.status) return raw;
    const diagnosed = (diagnosis: string): PiFailure => ({
      raw: error,
      content: timeout ? `${diagnosis}\n${error}` : `${error}. ${diagnosis}`,
      proxyFailure: this.turn ? observation : undefined,
    });

    if (observation.status === 503) {
      const remainingSec = Math.ceil((observation.deadline - performance.now()) / 1000);
      const wait = remainingSec > 0 ? ` Retry after ${remainingSec}s.` : "";
      return diagnosed(
        `YAAT's local proxy paused retries for ${observation.operation} (HTTP 503, circuit breaker). No upstream connection was attempted.${wait}`,
      );
    }
    const reasons: Record<string, string> = {
      pre_header_eof: "upstream closed before response headers",
      ping_timeout: "upstream ping timed out",
      connect_error: "upstream connection failed",
      h2_goaway: "upstream closed the HTTP/2 session before response headers",
      h2_error: "upstream HTTP/2 request failed before response headers",
      tls_eof: "upstream TLS connection closed",
      upstream_error: "upstream request failed before response headers",
      proxy_error: "local proxy failed before sending response headers",
    };
    return diagnosed(
      `YAAT proxy HTTP 502 for ${observation.operation}: ${reasons[observation.errorClass] ?? observation.errorClass}.`,
    );
  }

  constructor(private readonly proxy?: Pick<CcpaProxy, "url" | "registerSession">) {}

  bind(
    env: NodeJS.ProcessEnv,
    cwd: string,
    entry?: string,
    error?: string,
    catalogOnly = false,
    usage?: { piSessionId: string; workspaceId?: string; record: UsageRecorder["recordUsage"] },
  ) {
    this.dispose();
    const missing = `Antigravity ACP runtime is not ready. ${ACP_PREPARE_STEP}`;
    this.readinessError = () => error ?? (inspectAcpRuntime(env, cwd).ready ? undefined : missing);
    // Keep Pi offline during bootstrap when ACP is broken so startup does not hang probing it.
    if (entry && this.readinessError()) env.PI_OFFLINE = "1";
    if (entry) env.YAAT_PI_ANTIGRAVITY_ENTRY = entry;
    else delete env.YAAT_PI_ANTIGRAVITY_ENTRY;
    bypassLoopbackProxy(env);

    if (!this.proxy || env.AGY_ACP_CCPA_BASE_URL !== undefined) return;
    if (!catalogOnly)
      this.route = this.proxy.registerSession(
        (operation) => {
          if (operation !== "streamGenerateContent") {
            // A retry may still be in flight when ACP reports the previous failure.
            // Late completions update only their own request, even across begin().
            const request = { failure: this.metadata.get(operation)?.failure };
            this.metadata.set(operation, request);
            return (observation) => {
              request.failure =
                observation.kind === "proxy_error" ? atReceipt(observation) : undefined;
            };
          }
          const turn = this.turn;
          if (!turn) return;
          const request = ++turn.admitted;
          return (observation) => {
            // Sidecars share the session route. Only a newer primary request can
            // supersede a primary result, even when responses arrive out of order.
            if (
              turn !== this.turn ||
              request < turn.observed ||
              observation.kind === "quota" ||
              !turn.primaryModels.has(observation.model)
            )
              return;
            // Newer primary headers/decoder work fence late evidence from an older
            // request, but are not themselves proof that the newer retry succeeded.
            if (request > turn.observed) {
              turn.decoding = undefined;
              if (turn.observation?.kind === "interrupted") turn.observation = undefined;
              turn.observed = request;
            }
            if (observation.kind === "proxy_error" || observation.kind === "probing") {
              turn.proxyBanner = true;
              turn.onRetry?.(
                observation.kind === "probing"
                  ? "YAAT is reconnecting to the upstream service."
                  : observation.status === 503
                    ? "YAAT paused upstream requests (HTTP 503). Waiting for a retry."
                    : "YAAT proxy request failed (HTTP 502). Waiting for a retry.",
              );
            } else if (
              turn.proxyBanner &&
              (observation.kind === "streaming" ||
                observation.kind === "response" ||
                observation.kind === "rejected")
            ) {
              turn.proxyBanner = false;
              turn.onRetry?.("");
            }
            if (observation.kind === "streaming" || observation.kind === "probing") return;
            if (observation.kind === "decoding") {
              if (!turn.decoding || turn.decoding.request <= request) {
                const decoding = { request, drained: observation.drained };
                turn.decoding = decoding;
                void decoding.drained.then(() => {
                  if (turn.decoding === decoding) turn.decoding = undefined;
                });
              }
              return;
            }
            if (turn.decoding && turn.decoding.request <= request) turn.decoding = undefined;
            turn.observation =
              observation.kind === "proxy_error" ? atReceipt(observation) : observation;
          };
        },
        usage && {
          activeModel: () => this.turn?.model,
          record: ({ reqId, ...counts }) =>
            usage.record({
              ...counts,
              source: "acp",
              channel: ACP,
              unit: "inference",
              sessionId: usage.piSessionId,
              piSessionId: usage.piSessionId,
              workspaceId: usage.workspaceId,
              id: `monitor:${reqId}`,
              price: { kind: "unpriced", usd: null },
            }),
        },
      );
    env.AGY_ACP_CCPA_BASE_URL = this.route?.url ?? this.proxy.url;
  }

  begin(
    provider?: string,
    model?: string,
    variants: readonly string[] = [],
    onRetry?: (content: string) => void,
  ) {
    this.metadata.clear();
    this.turn =
      provider === ACP && model
        ? { model, primaryModels: new Set([model, ...variants]), admitted: 0, observed: 0, onRetry }
        : undefined;
  }

  retry() {
    // Pi emits auto_retry_start before the backoff and before the next run starts.
    // Replace the admission owner so late completions cannot cross that boundary.
    this.metadata.clear();
    if (this.turn) {
      const { model, primaryModels, onRetry } = this.turn;
      this.turn = { model, primaryModels, admitted: 0, observed: 0, onRetry };
    }
  }

  preflight(input: string, model?: string) {
    const [command, arg, value] = input.split(/\s+/);
    if ([`/${ACP}`, "/gemini-acp"].includes(command)) {
      if (["setup", "qualify", "update", "update-runtime"].includes(arg)) return ACP_PREPARE_STEP;
      if (["permissions", "tool-activity"].includes(arg) || (arg === "updates" && value))
        return "Antigravity ACP permissions and runtime update policy are managed by YAAT. Configure [pi.acp] and restart YAAT.";
      return arg === "quota" ? this.readinessError() : undefined;
    }
    if (command !== "/quota" && model?.startsWith(`${ACP}/`)) return this.readinessError();
  }

  get draining() {
    return this.turn?.decoding?.drained;
  }

  classify(message: AssistantMessage) {
    const observation = this.turn?.observation;
    if (!observation || message.provider !== ACP || message.model !== this.turn?.model) return;
    if (observation.kind === "response" && observation.limited && message.stopReason === "error")
      return { resetsAt: futureReset(observation.resetsAt) };

    // Pi reports cumulative usage across tool steps, including on a swallowed final rejection.
    if (message.stopReason !== "stop") return;
    if (!Array.isArray(message.content) || message.content.some((b) => b.type === "toolCall"))
      return;
    if (observation.kind === "interrupted")
      return {
        error:
          "Antigravity ACP stream interrupted (upstream read failed before the reply completed).",
        refusalText: "",
      };
    if (observation.kind !== "rejected") return;
    const text = message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    if (observation.streamMessage && !text.endsWith(observation.streamMessage)) return;
    return {
      error: observation.streamMessage
        ? `Antigravity ACP stream interrupted (API ${observation.status} inside HTTP 200).`
        : `Antigravity ACP request failed (HTTP ${observation.status}).`,
      refusalText: observation.streamMessage ?? text,
    };
  }

  end() {
    this.metadata.clear();
    this.turn = undefined;
  }

  dispose() {
    this.end();
    this.route?.dispose();
    this.route = undefined;
  }
}

const bucket = z.object({
  window: label,
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string().max(48).optional(),
});
const group = z.object({ displayName: label, buckets: z.array(bucket).max(16) });
const reply = z.object({
  ok: z.literal(true),
  quota: z.object({ at: observedAt, groups: z.array(group).min(1).max(32) }),
});

const CLAUDE_AND_GPT_MODELS = /^claude\s+and\s+gpt(?:\s+models)?$/i;

export const normalizeAcpGroupName = (name: string): string =>
  CLAUDE_AND_GPT_MODELS.test(name.trim()) ? "Claude" : name;

export function normalizeAcpNamedItems<T extends { name: string }>(items: readonly T[]): T[] {
  const seen = new Set(items.map((item) => item.name));
  return items.map((item) => {
    const name = normalizeAcpGroupName(item.name);
    if (name === item.name || seen.has(name)) return item;
    seen.add(name);
    return { ...item, name };
  });
}

type AcpQuotaContext = Pick<ExtensionContext, "modelRegistry"> & Pick<ExtensionAPI, "events">;

export const antigravityAdapter = {
  id: ACP,
  isConfigured: (ctx: AcpQuotaContext) => Boolean(ctx.modelRegistry.getProvider(ACP)),
  async fetchQuota(ctx: AcpQuotaContext): Promise<QuotaSnapshot> {
    if (!inspectAcpRuntime().ready) throw new Error(ACP_PREPARE_STEP);
    const raw = await new Promise<unknown>((resolve) =>
      ctx.events.emit(`${ACP}:quota:request`, { reply: resolve }),
    );
    const { at, groups } = reply.parse(raw).quota;
    const samples = normalizeAcpNamedItems(
      groups
        .filter((g) => g.buckets.length)
        .map(({ displayName: name, buckets }) => ({
          name,
          windows: buckets.map(({ window: label, remainingFraction, resetTime }) => ({
            label,
            usedPct: roundedUsedPct(1 - remainingFraction, remainingFraction <= 0),
            ...(resetTime && { resetsAt: Date.parse(resetTime) }),
          })),
        })),
    );
    return { provider: ACP, observedAt: at, availability: "available", groups: samples };
  },
};
