import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expandHome, hostPaths } from "../../storage/host-paths";
import { AntigravityAcpError } from "./errors";

export interface AntigravityLaunch {
  command: string;
  args: string[];
  source: "env" | "user-bin" | "path";
}

export function resolveAntigravityAcpLaunch(): AntigravityLaunch {
  const env = process.env.AGY_ACP_BIN?.trim();
  if (env) {
    const command = expandHome(env);
    if (executable(command)) return directOrWrapper(command, "env");
  }

  const userBin = path.join(os.homedir(), ".local", "bin", "agy_acp_server.par");
  if (executable(userBin)) return { command: userBin, args: [], source: "user-bin" };

  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, "agy_acp_server.par");
    if (executable(candidate)) return directOrWrapper(candidate, "path");
  }

  throw new AntigravityAcpError(
    "spawn",
    "Google Antigravity ACP server is not installed. Install/enable agy ACP or set AGY_ACP_BIN.",
  );
}

export type AntigravityAuthStatus =
  "api-key-env" | "oauth-refreshable" | "configured-not-authenticated" | "corrupt" | "missing";

export interface AntigravityAuthHealth {
  status: AntigravityAuthStatus;
  authType?: string;
  tokenFile: boolean;
  settingsFile: boolean;
}

/** Resolves `<home>/antigravity-acp` for the given environment: `<home>` is
 * `$GEMINI_HOME` when set and non-empty, otherwise `<HOME>/.gemini`. */
export function resolveAntigravityAcpDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const defaultGemini = hostPaths(env).gemini;
  const geminiHome = env.GEMINI_HOME?.trim();
  const base = geminiHome ? expandHome(geminiHome, path.dirname(defaultGemini)) : defaultGemini;
  return path.join(base, "antigravity-acp");
}

/** Structural local health only. A network probe is required to call an OAuth
 * token valid; secret values are never returned or logged. `env` is the
 * environment whose credentials are inspected, not necessarily this process's. */
export function inspectAntigravityAuth(
  directory = resolveAntigravityAcpDirectory(),
  env: NodeJS.ProcessEnv = process.env,
): AntigravityAuthHealth {
  const tokenPath = path.join(directory, "acp_token.json");
  const settingsPath = path.join(directory, "settings.json");
  const tokenFile = regularFile(tokenPath);
  const settingsFile = regularFile(settingsPath);
  let authType: string | undefined;
  if (settingsFile) {
    try {
      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        auth?: { type?: unknown };
      };
      if (typeof settings.auth?.type === "string") authType = settings.auth.type;
    } catch {
      return { status: "corrupt", tokenFile, settingsFile };
    }
  }
  if (env.GEMINI_API_KEY)
    return { status: "api-key-env", authType: "gemini-api-key", tokenFile, settingsFile };
  if (tokenFile) {
    try {
      const token = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as {
        refresh_token?: unknown;
      };
      if (typeof token.refresh_token === "string" && token.refresh_token.length > 0) {
        return {
          status: "oauth-refreshable",
          authType: authType ?? "oauth-personal",
          tokenFile,
          settingsFile,
        };
      }
      return { status: "corrupt", ...(authType ? { authType } : {}), tokenFile, settingsFile };
    } catch {
      return { status: "corrupt", ...(authType ? { authType } : {}), tokenFile, settingsFile };
    }
  }
  if (authType)
    return { status: "configured-not-authenticated", authType, tokenFile, settingsFile };
  return { status: "missing", tokenFile, settingsFile };
}

function directOrWrapper(command: string, source: AntigravityLaunch["source"]): AntigravityLaunch {
  try {
    const fd = fs.openSync(command, "r");
    const bytes = Buffer.alloc(64);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    fs.closeSync(fd);
    if (bytes.subarray(0, count).toString("utf8").startsWith("#!")) {
      return { command, args: [], source };
    }
  } catch {
    // Native executable; use the server's required empty uid argument.
  }
  return { command, args: process.platform === "linux" ? ["--uid="] : [], source };
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function regularFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
