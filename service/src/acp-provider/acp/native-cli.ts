import * as fs from "node:fs";
import * as path from "node:path";
import type { PermissionMode } from "../config";
import { AntigravityAcpError } from "./errors";

export function nativeAgySupportsMcpHttp(advertised: boolean | undefined): boolean {
  // agy 1.5.25 accepts HTTP MCP without advertising it. An explicit false still opts out.
  return advertised === undefined || advertised === true;
}

export function nativeAgyPermissionPolicy(mode: PermissionMode): {
  acpPolicy: PermissionMode;
  skipPermissions: boolean;
} {
  // The launch flag bypasses approval independently of the ACP mode. ACP "auto" still asks.
  return mode === "yolo"
    ? { acpPolicy: "default", skipPermissions: true }
    : { acpPolicy: mode, skipPermissions: false };
}

export function resolveNativeAgy(
  pathSetting: string,
  mode: PermissionMode = "default",
): { command: string; args: string[] } {
  const command = pathSetting.trim();
  if (path.isAbsolute(command)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      if (fs.statSync(command).isFile()) {
        const args = ["acp"];
        if (nativeAgyPermissionPolicy(mode).skipPermissions)
          args.push("--dangerously-skip-permissions");
        return { command, args };
      }
    } catch {
      // Report the explicit CLI configuration error instead of selecting another runtime.
    }
  }
  throw new AntigravityAcpError(
    "spawn",
    "AGY_ACP_CLI must be the absolute path to an executable agy CLI. Unset it to use the standalone ACP server.",
  );
}

export const NATIVE_PROVIDER_ID = "antigravity-acp-cli";
export const NATIVE_AUTH_GUIDANCE =
  "Native agy ACP uses the CLI's own authentication. Sign in or switch accounts in agy, then restart Pi.";
