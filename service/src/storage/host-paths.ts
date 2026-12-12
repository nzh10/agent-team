import { homedir } from "node:os";
import { join } from "node:path";

export const expandHome = (value: string, home = homedir()) =>
  value.replace(/^~(?:[\\/](.*))?$/, (_, suffix: string | undefined) => join(home, suffix ?? ""));

/** Host-owned tool installations and account stores, never YAAT instance data.
 * Keep resolution side-effect free: a doctor/probe may have read-only access. */
export function hostPaths(
  env: NodeJS.ProcessEnv = process.env,
  home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir(),
) {
  const gemini = join(home, ".gemini");
  return {
    piAgent: join(home, ".pi", "agent"),
    gemini,
    codex: env.CODEX_HOME || join(home, ".codex"),
    vscodeServer: join(home, ".vscode-server"),
  };
}

export function hostAgyOauthTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(hostPaths(env).gemini, "antigravity-cli", "antigravity-oauth-token");
}
