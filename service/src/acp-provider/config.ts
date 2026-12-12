import * as path from "node:path";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
import { expandHome, hostPaths } from "../storage/host-paths";
import { acpProfileLayout, ensurePrivateDir } from "../storage/layout";
import { MAX_CONTEXT_WINDOW, MAX_OUTPUT_TOKENS } from "./models";

export type PermissionMode = "default" | "auto_edit" | "yolo";
export type ToolActivityMode = "off" | "compact" | "full";

export interface AntigravityAcpConfig {
  permissions: PermissionMode;
  toolActivity: ToolActivityMode;
  contextWindow?: number;
  nativeWorkflows: boolean;
  enabledTools?: string[];
  disabledTools: string[];
}

export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.PI_CODING_AGENT_DIR?.trim();
  const home = path.dirname(hostPaths(env).gemini);
  return path.resolve(custom ? expandHome(custom, home) : hostPaths(env).piAgent);
}

export function resolveConfigRoot(env: NodeJS.ProcessEnv = process.env): string {
  return acpProfileLayout(resolvePiAgentDir(env)).acpProfileDir;
}

// agy writes files (skills/system/…) into the cwd of a session. Sessions that only read
// models or auth use this folder, so they do not write into the user's workspace.
export function resolveUtilityCwd(): string {
  const root = resolveConfigRoot();
  const dir = path.join(root, "utility-cwd");
  ensurePrivateDir(dir, root);
  return dir;
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveConfigRoot(env), "config.json");
}

export function loadConfig(file = resolveConfigPath()): AntigravityAcpConfig {
  const parsed = readConfig(file);
  const contextWindow = parsed.contextWindow;
  if (
    contextWindow !== undefined &&
    (typeof contextWindow !== "number" ||
      !Number.isInteger(contextWindow) ||
      contextWindow <= MAX_OUTPUT_TOKENS ||
      contextWindow > MAX_CONTEXT_WINDOW)
  ) {
    throw new Error(
      `Invalid contextWindow in ${file}: expected an integer from ${MAX_OUTPUT_TOKENS + 1} to ${MAX_CONTEXT_WINDOW}.`,
    );
  }
  return {
    permissions: isPermissionMode(process.env.YAAT_ACP_PERMISSIONS)
      ? process.env.YAAT_ACP_PERMISSIONS
      : "yolo",
    toolActivity: isToolActivityMode(parsed.toolActivity) ? parsed.toolActivity : "compact",
    ...(contextWindow === undefined ? {} : { contextWindow }),
    nativeWorkflows: parsed.nativeWorkflows === true,
    ...(parsed.enabledTools === undefined
      ? {}
      : { enabledTools: parseToolNames(parsed.enabledTools) }),
    disabledTools: parseToolNames(parsed.disabledTools),
  };
}

function readConfig(file: string): Record<string, unknown> {
  try {
    const parsed = readJson<unknown>(file);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // Missing or malformed configuration uses the documented defaults.
  }
  return {};
}

function parseToolNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((entry): entry is string => typeof entry === "string")
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
}

export function savePermissionMode(mode: PermissionMode, file = resolveConfigPath()): void {
  writeAtomicJson(file, { ...readConfig(file), ...loadConfig(file), permissions: mode });
}

export function saveToolActivityMode(mode: ToolActivityMode, file = resolveConfigPath()): void {
  writeAtomicJson(file, { ...readConfig(file), ...loadConfig(file), toolActivity: mode });
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "default" || value === "auto_edit" || value === "yolo";
}

export function isToolActivityMode(value: unknown): value is ToolActivityMode {
  return value === "off" || value === "compact" || value === "full";
}

export function permissionModeLabel(mode: PermissionMode): string {
  return mode === "auto_edit" ? "auto-edit" : mode;
}
