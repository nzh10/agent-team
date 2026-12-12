import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
import { hostAgyOauthTokenPath } from "../storage/host-paths";
import {
  acpProfileLayout,
  ensurePrivateDir,
  privateDirectoryExists,
  restrictPrivateFile,
} from "../storage/layout";
import { ACP, login } from "./constants";

function fingerprint(value: unknown): string | undefined {
  const record = value as { id_token_email?: unknown; token?: { refresh_token?: unknown } } | null;
  const email = record?.id_token_email;
  const refresh = record?.token?.refresh_token;
  if (typeof email !== "string" || !email.trim() || typeof refresh !== "string" || !refresh.trim())
    return;
  return createHash("sha256").update(email).update(refresh).digest("hex");
}

export function localCredentialId(env: NodeJS.ProcessEnv): string | undefined {
  const key = env.GEMINI_API_KEY?.trim();
  if (key) return `api-key:${createHash("sha256").update(key).digest("hex")}`;
  try {
    const id = fingerprint(readJson(hostAgyOauthTokenPath(env)));
    return id && `agy-cli:${id}`;
  } catch {
    return undefined;
  }
}

// A logged-out account fails the adapter preflight before the provider can start.
export function propagateAgyLogout(env: NodeJS.ProcessEnv) {
  if (
    !env.PI_CODING_AGENT_DIR ||
    fs.statSync(hostAgyOauthTokenPath(env), { throwIfNoEntry: false })
  )
    return;
  const home = acpProfileLayout(env.PI_CODING_AGENT_DIR).acpGeminiDir;
  const dir = path.join(home, ACP);
  if (!privateDirectoryExists(dir, home)) return;
  const file = path.join(dir, "antigravity-oauth-token");
  restrictPrivateFile(file, home);
  fs.rmSync(file, { force: true });
}

// agy refreshes its own access token. Only replace it when the login changes.
export function syncAgyLogin(home: string, env: NodeJS.ProcessEnv): string {
  const dir = path.join(home, ACP);
  const file = path.join(dir, "antigravity-oauth-token");
  ensurePrivateDir(dir, home);
  restrictPrivateFile(file, home);
  const host = hostAgyOauthTokenPath(env);
  if (!fs.existsSync(host) || env.GEMINI_API_KEY?.trim()) {
    fs.rmSync(file, { force: true });
    if (env.GEMINI_API_KEY?.trim()) return localCredentialId(env)!;
    throw new Error(login);
  }
  let token: unknown;
  try {
    token = readJson(host);
  } catch {
    throw new Error(login);
  }
  const id = fingerprint(token);
  if (!id) throw new Error(login);
  let current: string | undefined;
  try {
    current = fingerprint(readJson(file));
  } catch {
    /* Replace an incomplete private copy. */
  }
  if (id !== current) writeAtomicJson(file, token);
  return `agy-cli:${id}`;
}
