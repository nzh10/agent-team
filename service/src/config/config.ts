import type { TelemetryConfig } from "../storage/telemetry";
import * as fs from "fs";
import { parse as parseToml } from "smol-toml";
import { yaatLayout } from "../storage/layout";
import { z } from "zod";
import { isTomlTable } from "./toml";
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

const tomlTableSchema = (error = "must be a table") =>
  z.custom<Record<string, unknown>>(isTomlTable, { error });
const nonBlankString = z.string().refine((value) => value.trim().length > 0);
const lenientOptionalText = nonBlankString.optional().catch(undefined);
const lenientNonEmptyString = z.string().min(1).optional().catch(undefined);
const defaultHosts = (): Record<string, HostConfig> => ({
  local: { label: "Local", type: "local" },
});
const defaultUser = (): AppConfig["user"] => ({ name: "You", avatar: "avatars/header.jpg" });

const serverFieldsSchema = z.object({
  remote_uploads_url: lenientNonEmptyString,
  restart_command: z.array(z.string()).optional().catch(undefined),
});

const workspaceSchema = z.object({
  archive_after_days: z.number().finite().min(0).catch(DEFAULT_ARCHIVE_AFTER_DAYS),
  agent_schedule: z.boolean().default(false),
});

const telemetrySchema = tomlTableSchema("must be a table").pipe(
  z.object({
    enabled: z.boolean({ error: "enabled must be a boolean" }).default(false),
    retention_days: z
      .number({ error: "retention_days must be an integer from 1 to 365" })
      .int({ error: "retention_days must be an integer from 1 to 365" })
      .min(1, { error: "retention_days must be an integer from 1 to 365" })
      .max(365, { error: "retention_days must be an integer from 1 to 365" })
      .default(30),
  }),
);

const hostEntrySchema = tomlTableSchema().pipe(z.object({ label: lenientNonEmptyString }));

const hostsSchema = tomlTableSchema()
  .transform((raw): Record<string, HostConfig> => {
    const hosts: Record<string, HostConfig> = {};
    for (const [id, entry] of Object.entries(raw)) {
      const parsed = hostEntrySchema.safeParse(entry);
      if (parsed.success) hosts[id] = { label: parsed.data.label ?? id, type: "local" };
    }
    return Object.keys(hosts).length ? hosts : defaultHosts();
  })
  .catch(defaultHosts);

const authSchema = tomlTableSchema("must be a table").pipe(
  z.object({
    username: z.string().min(1),
    password: z.string().min(1),
    session_secret: z.string().min(1),
    max_age_days: z.number().finite().positive().default(30),
  }),
);

const projectsSchema = z
  .object({
    lead_name: lenientOptionalText,
    lead_avatar: lenientOptionalText,
    lead_color: lenientOptionalText,
    model: lenientNonEmptyString,
    effort: lenientNonEmptyString,
    quota_details_in_context: z.boolean().default(false),
  })
  .transform(({ model, effort, ...rest }): ProjectsConfig => ({
    ...rest,
    ...(model && { model }),
    ...(effort && { effort }),
  }));

const userSchema = tomlTableSchema()
  .pipe(
    z.object({
      name: nonBlankString.catch("You"),
      avatar: nonBlankString.catch("avatars/header.jpg"),
      language: z
        .string()
        .transform((value) => value.trim())
        .pipe(z.string().min(1))
        .optional()
        .catch(undefined),
    }),
  )
  .transform(({ name, avatar, language }) => ({
    name,
    avatar,
    ...(language && { language }),
  }))
  .catch(defaultUser);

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
    return parseToml(raw);
  } catch (error) {
    // The parser message includes source lines, which can contain credentials.
    const line = (error as { line?: number }).line;
    throw Object.assign(
      new Error(`Invalid config.toml${typeof line === "number" ? ` at line ${line}` : ""}`),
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

  const serverSection = isTomlTable(parsed.server) ? parsed.server : {};
  const server: ServerConfig = {
    ...serverFieldsSchema.parse(serverSection),
    proxy: readProxy(serverSection.proxy),
  };

  const workspace = readSection(
    workspaceSchema,
    isTomlTable(parsed.workspace) ? parsed.workspace : {},
    "workspace",
  );

  const telemetry = readSection(telemetrySchema, parsed.telemetry ?? {}, "telemetry");

  const hosts = hostsSchema.parse(parsed.hosts);

  if (parsed.providers !== undefined)
    throw new RuntimeConfigError(
      "[providers.*] is no longer supported. Migrate custom Pi providers to ~/.pi/agent/models.json and remove the [providers.*] tables from config.toml.",
    );

  // A malformed or half-filled [auth] must not silently turn login off.
  const auth = parsed.auth === undefined ? null : readSection(authSchema, parsed.auth, "auth");

  const projects = readSection(
    projectsSchema,
    isTomlTable(parsed.projects) ? parsed.projects : {},
    "projects",
  );

  const pi = readPi(parsed.pi);

  const user = userSchema.parse(parsed.user);
  return {
    server,
    workspace,
    telemetry,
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
