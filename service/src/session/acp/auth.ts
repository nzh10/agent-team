import { executable, readAcp } from "../../config/runtime";
import { z } from "zod";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expandHome, hostPaths } from "../../storage/host-paths";
import { acpProfileLayout, ensurePrivateDir, rejectRawDotSegments } from "../../storage/layout";
import { readJson, writeAtomicJson } from "../../storage/atomic-write";
import type { SessionConfig } from "../types";

export const ACP = "antigravity-acp";
export const PI_ACP_PACKAGE = "pi-antigravity-acp-provider";
export const ACP_PREPARE_STEP =
  "Configure [pi.acp].binary with the executable ACP wrapper path and restart YAAT.";
export const login =
  "Run /login antigravity-acp in standalone host Pi as the YAAT service user, then start a new YAAT Pi session.";
type Policy = SessionConfig["piAcp"];
const moveStore = "Back up and move the managed gemini directory aside.";

export function inspectAcpRuntime(env = process.env, cwd = process.cwd()) {
  const configured = env.AGY_ACP_BIN?.trim();
  if (!configured) return { ready: false, value: "", source: "missing" };
  const value = expandHome(configured, path.dirname(hostPaths(env).gemini));
  return { ready: executable(path.resolve(cwd, value)), value, source: "env" };
}

function record(file: string) {
  const value = readJson<unknown>(file);
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("expected a JSON object");
  return value as Record<string, unknown>;
}

function mapping(source: string, managed: string, write = false) {
  const host = acpProfileLayout(source).acpGeminiDir,
    local = acpProfileLayout(managed).acpGeminiDir;
  const src = fs.statSync(host, { throwIfNoEntry: false }),
    dest = fs.lstatSync(local, { throwIfNoEntry: false });
  if (src && !src.isDirectory()) throw new Error("host login is not a directory");
  if (host === local) return local;
  if (dest?.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(local);
    try {
      rejectRawDotSegments(linkTarget);
    } catch {
      throw new Error("managed login points to another directory");
    }
    if (path.resolve(path.dirname(local), linkTarget) === host) return host;
    throw new Error("managed login points to another directory");
  }
  if (dest && !dest.isDirectory()) throw new Error("managed login is not a directory");
  if (!src) return local;
  if (dest && fs.readdirSync(local).length)
    throw new Error(`Host and managed directories are separate. ${moveStore}`);
  if (write) {
    if (dest) fs.rmdirSync(local);
    fs.symlinkSync(host, local, "junction");
  }
  return host;
}

export function inspectPiAcpLocalAuth(host: string, managed: string, env: NodeJS.ProcessEnv) {
  const result = (status: string, source: string, reason: string, nextStep = login) => ({
    status,
    source,
    reason,
    nextStep: status === "present" ? undefined : nextStep,
  });

  let store: string;
  try {
    store = path.join(mapping(host, managed), ACP);
  } catch (e) {
    return result("conflict", acpProfileLayout(managed).acpProfileDir, String(e), moveStore);
  }

  let file = path.join(host, "auth.json");
  try {
    const auth = record(file) ?? record((file = path.join(managed, "auth.json")));
    const entry = auth?.[ACP] as Record<string, unknown> | undefined;
    if (entry?.type === "api_key" && typeof entry.key === "string" && entry.key.trim())
      return result("present", file, "Local Pi API key");
    if (entry === undefined && env.GEMINI_API_KEY?.trim())
      return result("present", "GEMINI_API_KEY", "Environment API key");

    record(path.join(store, "settings.json"));
    const token = record(path.join(store, "acp_token.json"));
    const marker = z.object({
      type: z.literal("oauth"),
      refresh: z.string().min(1),
      expires: z.number(),
      access: z.string().startsWith("pi-antigravity-acp:managed-by-antigravity:"),
    });
    const validLogin = z.string().min(1).safeParse(token?.refresh_token).success;
    if (validLogin && marker.safeParse(entry).success)
      return result("present", store, "Pi and ACP logins are present");
    if (!entry && !token) return result("missing", store, "No local ACP login");

    const reason = token
      ? "Not the known file-backed ACP login marker"
      : "the Pi OAuth entry exists but the file-backed ACP login is missing";
    return result("mismatch", file, reason);
  } catch {
    return result("mismatch", file, "Unreadable local credentials");
  }
}

// 0.1.25 introduced disabledTools and Pi-tool-boundary steering. Build metadata does not affect precedence.
function supportsPiToolBoundaries(version: unknown): boolean {
  if (typeof version !== "string") return false;
  const parts =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-z\d-]+(?:\.[a-z\d-]+)*))?(?:\+[a-z\d-]+(?:\.[a-z\d-]+)*)?$/i.exec(
      version,
    );
  if (!parts) return false;
  const [, major, minor, patch, pre] = parts;
  if (pre?.split(".").some((id) => /^0\d+$/.test(id))) return false;
  return +major > 0 || +minor > 1 || (+minor === 1 && (+patch > 25 || (+patch === 25 && !pre)));
}

function withRunCommand(tools: unknown): string[] {
  const valid =
    Array.isArray(tools) && tools.every((t): t is string => typeof t === "string" && !!t.trim());
  return [...new Set([...(valid ? tools : []), "run_command"])];
}

// Omit `source` for read-only doctor checks; passing `source` provisions the junction and config.json.
export function inspectPiAcpProfile(
  agentDir: string,
  config?: Policy,
  disableRunCommand = false,
  source?: string,
) {
  const dir = acpProfileLayout(agentDir).acpProfileDir,
    file = path.join(dir, "config.json");
  try {
    for (const parent of [agentDir, dir]) {
      const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error("Not a regular profile directory");
    }
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("not a regular file");
    const old = record(file);
    const current = readAcp({
      permissions: old?.permissions,
      runtime_updates: old?.runtimeUpdates,
    });
    const permissions = config?.permissions ?? "yolo",
      runtimeUpdates = config?.runtime_updates ?? "manual";
    const tools = old?.disabledTools;
    const disabledTools = disableRunCommand ? withRunCommand(tools) : undefined;
    const changed =
      current?.permissions !== permissions ||
      current?.runtime_updates !== runtimeUpdates ||
      (disabledTools !== undefined && !isDeepStrictEqual(tools, disabledTools));
    if (source !== undefined) {
      ensurePrivateDir(dir, agentDir);
      mapping(source, agentDir, true);
      if (changed)
        writeAtomicJson(file, {
          ...old,
          permissions,
          runtimeUpdates,
          ...(disabledTools && { disabledTools }),
        });
    } else if (changed && fs.existsSync(dir)) fs.accessSync(dir, fs.constants.W_OK);
    return { path: file, status: old ? "valid" : "missing" };
  } catch (e) {
    const reason = e instanceof SyntaxError ? "invalid JSON" : (e as Error).message;
    return { path: file, status: "invalid", reason };
  }
}

export const providerProfile = {
  name: PI_ACP_PACKAGE,
  supportsPiToolBoundaries,
  prepare: inspectPiAcpProfile,
};
