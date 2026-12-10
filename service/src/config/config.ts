import type { TelemetryConfig } from "../storage/telemetry";
import * as fs from "fs";
import TOML from "@iarna/toml";
import { yaatLayout } from "../storage/layout";
import { z } from "zod";
import { DEFAULT_GEMINI_POOL_PRIORITY, type GeminiPool } from "../quota/gemini-pools";
import { usagePricingSchema, type UsagePricingConfig } from "./pricing";
export type { UsagePricingConfig } from "./pricing";
import { AGENT_PRESETS, type AgentPreset } from "./presets";

import {
  readAcp,
  readProxy,
  RuntimeConfigError,
  type AcpConfig,
  type ProxyConfig,
  absoluteExecutable,
} from "./runtime";

export interface ServerConfig {
  proxy?: ProxyConfig;
  remote_uploads_url?: string;
  restart_command?: string[];
}

export interface WorkspaceConfig {
  // Workspaces idle for this long are archived automatically: their messages
  // leave memory, idle CLI processes are shut down and the sidebar folds them
  // into an "Archived" section. 0 disables the sweep.
  archive_after_days: number;
  agent_schedule: boolean;
}

export const DEFAULT_ARCHIVE_AFTER_DAYS = 14;

export interface AuthConfig {
  username: string;
  password: string;
  session_secret: string;
  max_age_days: number;
}

export interface HostConfig {
  label: string;
  type: "local";
}

export interface PiConfig {
  enabled: boolean;
  gemini_pool_priority: readonly GeminiPool[];
  acp?: AcpConfig;
  packages?: string[];
  exclude_packages?: string[];
  offline?: boolean;
}

// The model, and its effort, a new project's lead runs on, and the workers
// it starts without naming one.
export interface ProjectsConfig {
  lead_name?: string;
  lead_avatar?: string;
  lead_color?: string;
  model?: string;
  effort?: string;
  quota_details_in_context: boolean;
}

const absolutePath = z.string().refine(absoluteExecutable, {
  message: "must be an absolute executable path",
});
const runtimeSchema = z
  .object({
    node: absolutePath.optional(),
    npm: absolutePath.optional(),
    pi: absolutePath.optional(),
  })
  .refine(({ node, npm, pi }) => !(node || npm || pi) || Boolean(node && npm && pi), {
    message: "expected all three pins (node, npm and pi) or none",
  });

const usageSchema = z.object({ pricing: usagePricingSchema.prefault({}) });
const geminiPoolPrioritySchema = z
  .array(z.enum(DEFAULT_GEMINI_POOL_PRIORITY))
  .length(2)
  .refine(([first, second]) => first !== second, {
    message: "list antigravity-acp and google-ai-ultra once each",
  })
  .default(() => [...DEFAULT_GEMINI_POOL_PRIORITY]);

function readSection<T>(schema: z.ZodType<T>, value: unknown, section: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new RuntimeConfigError(`Invalid ${[section, ...issue.path].join(".")}: ${issue.message}`);
}

function readUsage(value: unknown) {
  const usage = readSection(usageSchema, value ?? {}, "usage");
  usage.pricing.schedules.sort((a, b) => b.effective.localeCompare(a.effective));
  return usage;
}

export interface AppConfig {
  user: { name: string; avatar: string; language?: string };
  presets: AgentPreset[];
  server: ServerConfig;
  workspace: WorkspaceConfig;
  telemetry: TelemetryConfig;
  auth: AuthConfig | null;
  hosts: Record<string, HostConfig>;
  projects: ProjectsConfig;
  runtime?: z.infer<typeof runtimeSchema>;
  usage: { pricing: UsagePricingConfig };
  pi: PiConfig;
}

function readPi(value: unknown): PiConfig {
  if (value === undefined)
    return { enabled: true, gemini_pool_priority: [...DEFAULT_GEMINI_POOL_PRIORITY] };
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new RuntimeConfigError("[pi] must be a table");
  const raw = value as Record<string, unknown>;
  const enabled = readSection(z.boolean().default(true), raw.enabled, "pi.enabled");
  const gemini_pool_priority = readSection(
    geminiPoolPrioritySchema,
    raw.gemini_pool_priority,
    "pi.gemini_pool_priority",
  );
  const packages = stringArray(raw.packages);
  if (raw.packages !== undefined && packages === undefined)
    throw new RuntimeConfigError("pi.packages must be an array of strings");
  const exclude_packages = stringArray(raw.exclude_packages);
  if (raw.exclude_packages !== undefined && exclude_packages === undefined)
    throw new RuntimeConfigError("pi.exclude_packages must be an array of strings");
  if (packages?.length && exclude_packages?.length)
    throw new RuntimeConfigError("Cannot set both pi.packages and pi.exclude_packages");
  if (raw.offline !== undefined && typeof raw.offline !== "boolean")
    throw new RuntimeConfigError("pi.offline must be a boolean");
  const acp = readAcp(raw.acp);
  return {
    enabled,
    gemini_pool_priority,
    ...(acp !== undefined && { acp }),
    ...(packages !== undefined && { packages }),
    ...(exclude_packages !== undefined && { exclude_packages }),
    ...(typeof raw.offline === "boolean" && { offline: raw.offline }),
  };
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function readPresets(value: unknown): AgentPreset[] {
  if (value === undefined || (Array.isArray(value) && !value.length)) return AGENT_PRESETS;
  if (!Array.isArray(value)) throw new RuntimeConfigError("Expected [[agent_presets]]");
  return value.map((row: Record<string, unknown>, i) => {
    const [name, avatar, color] = [row?.name, row?.avatar, row?.color].map(optionalString);
    const whenToUse = optionalString(row.when_to_use)?.trim();
    if (!name || !avatar || !color)
      throw new RuntimeConfigError(`agent_presets[${i}] needs name, avatar and color`);
    return {
      name,
      avatar,
      color,
      model: optionalString(row.model),
      effort: optionalString(row.effort),
      ...(whenToUse && { when_to_use: whenToUse }),
    };
  });
}

function readConfigToml(baseDir: string, optional = false): Record<string, unknown> {
  const configPath = yaatLayout(baseDir).configFile;
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (optional) return {};
    throw new Error(
      `Config file not found: ${configPath}\nRun ./scripts/yaat-service.sh init-config --base-dir ${JSON.stringify(baseDir)} to get started.`,
    );
  }
  try {
    return TOML.parse(raw);
  } catch (error) {
    // The parser message includes source lines, which can contain credentials.
    const line = (error as { line?: number }).line;
    throw Object.assign(
      new Error(`Invalid config.toml${typeof line === "number" ? ` at line ${line + 1}` : ""}`),
      { line },
    );
  }
}

export function loadUsagePricing(baseDir: string): UsagePricingConfig {
  return readUsage(readConfigToml(baseDir, true).usage).pricing;
}

export function loadConfig(baseDir: string): AppConfig {
  const parsed = readConfigToml(baseDir);
  const runtime =
    parsed.runtime === undefined
      ? undefined
      : readSection(runtimeSchema, parsed.runtime, "runtime");
  const usage = readUsage(parsed.usage);

  const serverSection = parsed.server as Record<string, unknown> | undefined;
  const server: ServerConfig = {
    remote_uploads_url: (serverSection?.remote_uploads_url as string) || undefined,
    restart_command: stringArray(serverSection?.restart_command),
    proxy: readProxy(serverSection?.proxy),
  };

  const wsSection = parsed.workspace as Record<string, unknown> | undefined;
  const archiveDays = wsSection?.archive_after_days;
  const workspace: WorkspaceConfig = {
    archive_after_days:
      typeof archiveDays === "number" && archiveDays >= 0
        ? archiveDays
        : DEFAULT_ARCHIVE_AFTER_DAYS,
    agent_schedule: readSection(
      z.boolean().default(false),
      wsSection?.agent_schedule,
      "workspace.agent_schedule",
    ),
  };

  const section = parsed.telemetry;
  if (section !== undefined && (!section || typeof section !== "object" || Array.isArray(section)))
    throw new RuntimeConfigError("[telemetry] must be a table");
  const { enabled = false, retention_days = 30 } = (section ?? {}) as Record<string, unknown>;
  if (typeof enabled !== "boolean")
    throw new RuntimeConfigError("telemetry.enabled must be a boolean");
  if (
    typeof retention_days !== "number" ||
    !Number.isInteger(retention_days) ||
    retention_days < 1 ||
    retention_days > 365
  )
    throw new RuntimeConfigError("telemetry.retention_days must be an integer from 1 to 365");

  const hosts: Record<string, HostConfig> = {};
  const rawHosts = parsed.hosts;
  if (rawHosts && typeof rawHosts === "object") {
    for (const [id, cfg] of Object.entries(rawHosts as Record<string, unknown>))
      if (cfg && typeof cfg === "object")
        hosts[id] = { label: (cfg as HostConfig).label ?? id, type: "local" };
  }
  if (!Object.keys(hosts).length) hosts.local = { label: "Local", type: "local" };

  if (parsed.providers !== undefined)
    throw new RuntimeConfigError(
      "[providers.*] is no longer supported. Migrate custom Pi providers to ~/.pi/agent/models.json and remove the [providers.*] tables from config.toml.",
    );

  let auth: AuthConfig | null = null;
  const rawAuth = parsed.auth as Record<string, unknown> | undefined;
  if (rawAuth) {
    // A half-filled [auth] must not silently turn login off.
    for (const key of ["username", "password", "session_secret"]) {
      if (!rawAuth[key]) throw new RuntimeConfigError(`[auth] is missing ${key}`);
    }
    auth = {
      username: rawAuth.username as string,
      password: rawAuth.password as string,
      session_secret: rawAuth.session_secret as string,
      max_age_days: (rawAuth.max_age_days as number) ?? 30,
    };
  }

  const rawProjects = parsed.projects as Record<string, unknown> | undefined;
  const model = asString(rawProjects?.model);
  const effort = asString(rawProjects?.effort);
  const projects: ProjectsConfig = {
    lead_name: optionalString(rawProjects?.lead_name),
    lead_avatar: optionalString(rawProjects?.lead_avatar),
    lead_color: optionalString(rawProjects?.lead_color),
    ...(model && { model }),
    ...(effort && { effort }),
    quota_details_in_context: readSection(
      z.boolean().default(false),
      rawProjects?.quota_details_in_context,
      "projects.quota_details_in_context",
    ),
  };

  const pi = readPi(parsed.pi);

  const rawUser = parsed.user as Record<string, unknown> | undefined;
  const language = optionalString(rawUser?.language)?.trim();
  const user = {
    name: optionalString(rawUser?.name) ?? "You",
    avatar: optionalString(rawUser?.avatar) ?? "avatars/header.jpg",
    ...(language && { language }),
  };
  return {
    server,
    workspace,
    telemetry: { enabled, retention_days },
    auth,
    hosts,
    projects,
    runtime,
    usage,
    pi,
    user,
    presets: readPresets(parsed.agent_presets),
  };
}
