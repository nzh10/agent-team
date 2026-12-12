import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { QuotaProviderAdapter } from "../quota/registry";
import {
  label,
  roundedUsedPct,
  snapshotSchema,
  unavailable,
  type QuotaSnapshot,
} from "../quota/schema";
import { normalizeAcpNamedItems } from "../session/acp/adapter";
import { ACP } from "../acp-provider/constants";
import { inspectAcpRuntime, resolveAgyCliBinary } from "../acp-provider/agy";

const execFileAsync = promisify(execFile);
const AGY_USAGE_TIMEOUT_MS = 15_000;
const AGY_USAGE_MAX_BYTES = 1024 * 1024;

const agyUsageBucketSchema = z.object({
  window: label,
  remaining_fraction: z.number().min(0).max(1).optional(),
  reset_time: z.string().max(48).optional(),
});

const agyUsageGroupSchema = z.object({
  name: label,
  buckets: z.array(agyUsageBucketSchema).max(16),
});

const agyUsageResponseSchema = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(agyUsageGroupSchema).min(1).max(32),
    }),
  }),
});

export class AgyUnauthenticatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgyUnauthenticatedError";
  }
}

export { resolveAgyCliBinary };

export async function readAgyUsage(
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) return null;
  const binary = resolveAgyCliBinary(env);
  if (!binary) return null;
  const isCmd = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary);
  if (isCmd && binary.includes('"')) return null;
  const command = isCmd ? env.ComSpec || "cmd.exe" : binary;
  const args = isCmd ? ["/d", "/s", "/c", `""${binary}" usage --json"`] : ["usage", "--json"];
  const childEnv = { ...env };
  if (env.YAAT_AGY_USAGE_KEEP_GEMINI_HOME !== "1") {
    delete childEnv.GEMINI_HOME;
  }
  try {
    const { stdout } = await execFileAsync(command, args, {
      env: childEnv,
      signal,
      timeout: AGY_USAGE_TIMEOUT_MS,
      maxBuffer: AGY_USAGE_MAX_BYTES,
      windowsHide: true,
      ...(isCmd ? { windowsVerbatimArguments: true } : {}),
    });
    return JSON.parse(stdout) as unknown;
  } catch (error) {
    if (signal?.aborted) throw error;
    const stderr =
      error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr
        : "";
    if (/please sign in to view account usage/i.test(stderr)) {
      throw new AgyUnauthenticatedError(stderr.trim());
    }
    throw error;
  }
}

export function parseAgyUsageQuota(raw: unknown, at = Date.now()): QuotaSnapshot {
  let decoded = raw;
  if (typeof raw === "string") {
    try {
      decoded = JSON.parse(raw) as unknown;
    } catch {
      return unavailable(ACP, at);
    }
  }
  const parsed = agyUsageResponseSchema.safeParse(decoded);
  if (!parsed.success) return unavailable(ACP, at);
  const groups = normalizeAcpNamedItems(
    parsed.data.command.data.groups
      .map(({ name, buckets }) => ({
        name,
        windows: buckets.flatMap(({ window: windowLabel, remaining_fraction, reset_time }) => {
          if (remaining_fraction === undefined) return [];
          const resetMs = reset_time !== undefined ? Date.parse(reset_time) : Number.NaN;
          return {
            label: windowLabel,
            usedPct: roundedUsedPct(1 - remaining_fraction, remaining_fraction <= 0),
            ...(Number.isFinite(resetMs) && resetMs > 0 ? { resetsAt: Math.trunc(resetMs) } : {}),
          };
        }),
      }))
      .filter(({ windows }) => windows.length > 0),
  );
  const validated = snapshotSchema.safeParse({
    provider: ACP,
    observedAt: at,
    availability: "available",
    groups,
  });
  return validated.success ? validated.data : unavailable(ACP, at);
}

export class AcpQuotaSource implements QuotaProviderAdapter<unknown> {
  readonly id = ACP;

  constructor(
    private readonly configured: () => boolean = () => true,
    private readonly runtimeReady: () => boolean = () => inspectAcpRuntime().ready,
  ) {}

  isConfigured(): boolean {
    return this.configured() && this.runtimeReady();
  }

  unconfiguredReason(): QuotaSnapshot["reason"] {
    return this.configured() && !this.runtimeReady() ? "waiting for ACP setup" : "not configured";
  }

  readUsage(env: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<unknown> {
    return readAgyUsage(env, signal);
  }

  async fetchQuota(_ctx: unknown, signal: AbortSignal): Promise<QuotaSnapshot> {
    if (!this.isConfigured()) {
      return { ...unavailable(ACP), reason: this.unconfiguredReason() };
    }
    const at = Date.now();
    try {
      const raw = await this.readUsage(process.env, signal);
      signal.throwIfAborted();
      if (!this.isConfigured()) {
        return { ...unavailable(ACP, at), reason: this.unconfiguredReason() };
      }
      const snapshot = parseAgyUsageQuota(raw, at);
      return snapshot.availability === "available"
        ? snapshot
        : { ...snapshot, reason: "usage unavailable" };
    } catch (error) {
      if (error instanceof AgyUnauthenticatedError) {
        return { ...unavailable(ACP, at), reason: "not configured" };
      }
      throw error;
    }
  }
}
