import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicText } from "../storage/atomic-write";
import { acpProfileLayout, ensurePrivateDir, restrictPrivateFile } from "../storage/layout";
import { requireAgyLogin } from "./agy";
import { resolvePiAgentDir } from "./config";
import { ACP, ACP_MCP_TIMEOUT_SECONDS } from "./constants";
import { resolveNodeBinary, resolveSupervisorEntry } from "./acp/process";
import { nativeAgyPermissionPolicy } from "./acp/native-cli";
import type { PermissionMode } from "./config";
import { EAGER_TOOLS } from "./mcp/gateway";

function shellArg(value: string) {
  return process.platform === "win32" ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
}

export function configureAgyHome(home: string, dist: string, node: string) {
  const dir = path.join(home, "config");
  ensurePrivateDir(dir, home);
  function config(name: string, value: unknown) {
    const file = path.join(dir, name);
    restrictPrivateFile(file, home);
    const text = `${JSON.stringify(value, null, 2)}\n`;
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) writeAtomicText(file, text);
  }
  config("mcp_config.json", {
    mcpServers: {
      "pi-bridge": {
        command: node,
        args: [path.join(dist, "agy-mcp-stdio.mjs")],
        timeoutSeconds: ACP_MCP_TIMEOUT_SECONDS,
        tools: Object.fromEntries(EAGER_TOOLS.map((name) => [name, { eager: true }])),
      },
    },
  });
  const command = [node, path.join(dist, "agy-hook.mjs")].map(shellArg).join(" ");
  config("hooks.json", {
    "yaat-panel-tool-guard": {
      PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command }] }],
    },
  });
}

export async function prepareAgy(signal?: AbortSignal) {
  const home = acpProfileLayout(resolvePiAgentDir()).acpGeminiDir;
  const auth = await requireAgyLogin(home, process.env, signal);
  configureAgyHome(home, path.dirname(resolveSupervisorEntry()), resolveNodeBinary());
  return { ...auth, home };
}
export type AgySession = Awaited<ReturnType<typeof prepareAgy>>;

export function agyLaunch(session: AgySession, mode: PermissionMode, bridge?: NodeJS.ProcessEnv) {
  const { command, home } = session;
  const args = ["acp", "--app-data-dir", ACP, "--gemini-dir", home];
  if (nativeAgyPermissionPolicy(mode).skipPermissions) args.push("--dangerously-skip-permissions");
  const env: NodeJS.ProcessEnv = { ...process.env, GEMINI_HOME: home };
  delete env.YAAT_MCP_BRIDGE_URL;
  delete env.YAAT_MCP_BRIDGE_TOKEN;
  if (env.AGY_ACP_CCPA_BASE_URL) args.push("--cloud_code_endpoint", env.AGY_ACP_CCPA_BASE_URL);
  return { nativeCli: { command, args }, env: { ...env, ...bridge } };
}
