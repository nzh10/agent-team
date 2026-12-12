import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { acpProfileLayout } from "../../storage/layout";
import { resolvePiAgentDir } from "../config";
import { inspectAntigravityAuth, resolveAntigravityAcpDirectory } from "./antigravity";

/** Selects the Antigravity ACP server's secure-file credential backend
 * (`credential_store.py`: `AGY_ACP_FORCE_FILE_STORAGE`). */
export const FORCE_FILE_STORAGE_ENV = "AGY_ACP_FORCE_FILE_STORAGE";

/** macOS keychain coordinates of the server's consumer (CCPA) credential:
 * `credential_store.KEYCHAIN_SERVICE` and the consumer `_KEYCHAIN_ACCOUNT`. */
export const KEYCHAIN_SERVICE = "gemini";
export const KEYCHAIN_ACCOUNT = "antigravity-acp";

export function fileBackedAcpEnvironment(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...env,
    GEMINI_HOME: home,
    // The upstream keychain entry does not follow GEMINI_HOME.
    [FORCE_FILE_STORAGE_ENV]: "1",
  };
}

export function providerAcpEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return fileBackedAcpEnvironment(acpProfileLayout(resolvePiAgentDir(env)).acpGeminiDir, env);
}

export function providerAcpDirectory(env?: NodeJS.ProcessEnv): string {
  return resolveAntigravityAcpDirectory(providerAcpEnvironment(env));
}

const SECURITY_CLI = "/usr/bin/security";
const KEYCHAIN_LOOKUP_TIMEOUT_MS = 3_000;

export type CredentialStorageReason =
  | "explicit-override"
  | "not-darwin"
  | "no-refreshable-token-file"
  | "keychain-entry-present"
  | "missing-keychain-entry";

export interface CredentialStorageDecision {
  /** Child environment entries to apply; empty when the server default is safe. */
  env: Record<string, string>;
  reason: CredentialStorageReason;
}

export interface CredentialStorageOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  tokenPath?: string;
  /** Injectable keychain probe for tests; returns whether the entry exists. */
  keychainEntry?: (service: string, account: string) => boolean;
}

function defaultKeychainLookup(service: string, account: string): boolean {
  try {
    execFileSync(SECURITY_CLI, ["find-generic-password", "-s", service, "-a", account], {
      timeout: KEYCHAIN_LOOKUP_TIMEOUT_MS,
      stdio: "ignore",
    });
    return true;
  } catch {
    // Absent, locked, or denied: treat the entry as unavailable.
    return false;
  }
}

export function resolveCredentialStorageDecision(
  options: CredentialStorageOptions = {},
): CredentialStorageDecision {
  const env = options.env ?? process.env;
  if (env[FORCE_FILE_STORAGE_ENV]?.trim()) return { env: {}, reason: "explicit-override" };

  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return { env: {}, reason: "not-darwin" };

  const tokenPath =
    options.tokenPath ?? path.join(resolveAntigravityAcpDirectory(env), "acp_token.json");
  if (inspectAntigravityAuth(path.dirname(tokenPath), env).status !== "oauth-refreshable") {
    return { env: {}, reason: "no-refreshable-token-file" };
  }

  const lookup = options.keychainEntry ?? defaultKeychainLookup;
  if (lookup(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT))
    return { env: {}, reason: "keychain-entry-present" };

  return {
    env: { [FORCE_FILE_STORAGE_ENV]: "1" },
    reason: "missing-keychain-entry",
  };
}

export function applyCredentialStorageEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: Omit<CredentialStorageOptions, "env"> = {},
): NodeJS.ProcessEnv {
  const decision = resolveCredentialStorageDecision({ ...options, env: baseEnv });
  return { ...baseEnv, ...decision.env };
}

export function describeCredentialStorage(options: CredentialStorageOptions = {}): string {
  const decision = resolveCredentialStorageDecision(options);
  switch (decision.reason) {
    case "missing-keychain-entry":
      return `secure file (expected: keychain entry ${KEYCHAIN_SERVICE}/${KEYCHAIN_ACCOUNT} is absent, so spawned server processes are pinned with ${FORCE_FILE_STORAGE_ENV}=1)`;
    case "keychain-entry-present":
      return `macOS keychain (expected: keychain entry ${KEYCHAIN_SERVICE}/${KEYCHAIN_ACCOUNT} is present)`;
    case "explicit-override":
      return `${FORCE_FILE_STORAGE_ENV} set by the user`;
    case "no-refreshable-token-file":
      return "server default (expected: no refreshable token file to reuse)";
    default:
      return "server default (secure file)";
  }
}
