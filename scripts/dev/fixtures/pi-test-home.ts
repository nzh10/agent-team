// Only the offline fixtures and the explicitly invoked credentialed smoke test need a mock Gemini home.
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { hostPaths } from "../../../service/src/storage/host-paths";
import { restrictPrivateFile, ensurePrivateDir } from "../../../service/src/storage/layout";
import { readJson, writeAtomicJson } from "../../../service/src/storage/atomic-write";
import {
  prepareControlledPiAgentHome as preparePiHome,
  writeHomeSettings,
  modelSettings,
  type PiPackageEntry,
} from "../../../service/src/session/pi-agent-home";
export type PrepareControlledPiAgentHomeOptions = {
  mode: "runtime" | "test-synthetic" | "test-copied-creds";
  dataDir?: string;
  sourceAgentDir?: string;
  packages?: readonly PiPackageEntry[];
  excludePackages?: string[];
  offline?: boolean;
  isolateGeminiHome?: boolean;
  sourceGeminiDir?: string;
};
export function prepareControlledPiAgentHome(options: PrepareControlledPiAgentHomeOptions) {
  const {
    mode,
    dataDir,
    sourceAgentDir,
    packages: piPackages,
    excludePackages: piExcludePackages,
    offline: piOffline,
  } = options;
  const config = { piPackages, piExcludePackages, piOffline };
  const prepare = () => {
    if (mode === "runtime") {
      if (!dataDir) throw new Error("dataDir is required for a runtime PI_CODING_AGENT_DIR");
      return preparePiHome(config, dataDir, sourceAgentDir);
    }
    const fresh = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const dir = fresh("agent-team-pi-agent-home-"),
      synthetic = mode === "test-synthetic";
    ensurePrivateDir(dir);
    const source = sourceAgentDir ?? (synthetic ? dir : hostPaths().piAgent);
    const settings = synthetic
      ? {}
      : (readJson<Record<string, unknown>>(source, "settings.json") ?? {});
    const auth = path.join(dir, "auth.json");
    if (synthetic) writeAtomicJson(auth, {});
    else {
      fs.copyFileSync(path.join(source, "auth.json"), auth, fs.constants.COPYFILE_EXCL);
      restrictPrivateFile(auth);
    }
    const allowed = Object.fromEntries(
      Object.entries(settings).filter(([key]) => modelSettings.includes(key)),
    );
    if (settings.packages) allowed.packages = settings.packages;
    const home = writeHomeSettings(dir, source, config, allowed);
    home.env.PI_SUBAGENTS_TEMP_ROOT = fresh("agent-team-pi-subagents-tmp-");
    return home;
  };
  const home = prepare();
  const isolated =
    options.mode === "test-synthetic" ||
    (options.mode === "test-copied-creds" && options.isolateGeminiHome)
      ? isolatedAcpHome(options.mode === "test-synthetic", options.sourceGeminiDir)
      : undefined;
  return {
    ...home,
    env: { ...home.env, ...isolated?.env } as Record<string, string>,
    geminiHome: isolated?.geminiHome,
  };
}
function isolatedAcpHome(synthetic: boolean, source = hostPaths().gemini) {
  const geminiHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-gemini-home-"));
  if (!synthetic)
    for (const name of ["oauth_creds.json", "google_accounts.json"]) {
      const src = path.join(source, name),
        dest = path.join(geminiHome, name);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
        restrictPrivateFile(dest);
      }
    }
  return { geminiHome, env: { GEMINI_HOME: geminiHome, AGY_ACP_FORCE_FILE_STORAGE: "1" } };
}
