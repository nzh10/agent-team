import * as fs from "node:fs";
import * as path from "node:path";
import { expandHome, hostPaths } from "../storage/host-paths";
import * as storage from "../storage/layout";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
import { providerProfile } from "./acp/auth";
import { packageEntry, manifest } from "./pi-package-entry";
import type { SessionConfig } from "./types";
import { optional } from "./pi-values";

export type PiPackageEntry =
  string | ({ source: string; extensions?: unknown; autoload?: unknown } & Record<string, unknown>);

export type HomeConfig = Pick<SessionConfig, "piExcludePackages" | "piOffline" | "piAcp"> & {
  piPackages?: readonly PiPackageEntry[];
};
export const modelSettings = ["enabledModels", "defaultProvider", "defaultModel"];
// Only forward vetted host settings into YAAT's controlled Pi home so unmanaged global hooks
// or trust overrides cannot leak into panel sessions.
const managedSettings = new Set([
  ...modelSettings,
  "subagents",
  "retry",
  "transport",
  "httpProxy",
  "httpIdleTimeoutMs",
  "websocketConnectTimeoutMs",
]);

export const packageSource = (entry: PiPackageEntry) =>
  typeof entry === "string" ? entry : entry.source;

export function packageName(entry: PiPackageEntry): string {
  const source = packageSource(entry).replace(/^npm:|[\\/]$/g, "");
  const name = path.isAbsolute(source) && optional(() => manifest(source).name);
  return typeof name === "string" ? name : path.basename(source);
}

// Only identify a concrete bootstrap. Pi itself loads the preserved settings.
const bootstrapEntry = (entry: PiPackageEntry) => optional(() => packageEntry(entry));
const settingsFrom = (dir: string) => readJson<Record<string, unknown>>(dir, "settings.json") ?? {};

export function discoverLocalPiPackages(
  dir = hostPaths().piAgent,
  configured?: readonly PiPackageEntry[],
  exclusions: readonly string[] = [],
  settings = settingsFrom(dir),
) {
  const entries = configured?.length ? configured : settings.packages;
  const excluded = new Set(exclusions.map(packageName));
  const unique = new Map<string, PiPackageEntry>();
  for (const raw of Array.isArray(entries) ? entries : []) {
    if (typeof raw !== "string" && typeof (raw as { source?: unknown } | null)?.source !== "string")
      continue;
    const entry = raw as PiPackageEntry;
    if (excluded.has(packageName(entry))) continue;
    const packagePath = expandHome(packageSource(entry));
    const file = packagePath.startsWith("npm:")
      ? path.join(dir, "npm", "node_modules", packagePath.slice(4))
      : path.resolve(dir, packagePath);
    if (!configured?.length && !fs.existsSync(file)) continue;
    const source = fs.realpathSync.native(file);
    const resolved = typeof entry === "string" ? source : { ...entry, source };
    if (excluded.has(packageName(resolved))) continue;
    // Prefer an object entry with extension filters over a bare path string for the same package.
    if (unique.has(source) && typeof unique.get(source) !== "string") continue;
    unique.set(source, resolved);
  }

  // Keep pi-subagents and the ACP provider last in a deterministic order so YAAT's host
  // extension can coordinate child-extension registration with them.
  const packages: PiPackageEntry[] = [],
    bootstrap = new Map<string, PiPackageEntry>();
  for (const entry of unique.values()) {
    const name = packageName(entry);
    if (name !== "pi-subagents" && name !== providerProfile.name) packages.push(entry);
    else if (!bootstrap.has(name)) bootstrap.set(name, entry);
  }
  const subagents = bootstrap.get("pi-subagents"),
    provider = bootstrap.get(providerProfile.name);
  return {
    packages: packages.concat(subagents ?? [], provider ?? []),
    acpProfile: provider
      ? {
          entry: provider,
          supportsPiToolBoundaries: providerProfile.supportsPiToolBoundaries(
            optional(() => manifest(packageSource(provider)).version),
          ),
        }
      : undefined,
    piSubagentsRoot: subagents && bootstrapEntry(subagents) ? packageSource(subagents) : undefined,
    piAntigravityEntryPath: provider && bootstrapEntry(provider),
  };
}

function syncLink(src: string, dir: string, name: string, root: string) {
  const source = path.resolve(src, name),
    destination = path.join(dir, name);
  const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
  const directory = name === "agents" || name === "skills";
  const sourceStat = fs.statSync(source, { throwIfNoEntry: false });
  const available = directory ? sourceStat?.isDirectory() : sourceStat?.isFile();
  if (!available) {
    if (stat?.isSymbolicLink()) fs.unlinkSync(destination);
    return;
  }
  if (stat?.isSymbolicLink() && fs.readlinkSync(destination) === source) return;
  // These resources were previously unmanaged and may already exist locally.
  if (stat && !stat.isSymbolicLink() && (name === "skills" || name === "AGENTS.override.md"))
    return;
  if (stat && !stat.isSymbolicLink() && directory) {
    const backup = fs.mkdtempSync(path.join(dir, `${name}-backup-`));
    fs.renameSync(destination, path.join(backup, name));
  } else fs.rmSync(destination, { force: true });
  storage.ensurePrivateDir(path.dirname(destination), root);
  fs.symlinkSync(source, destination, directory ? "junction" : "file");
}

// Both runtime and isolated fixtures write the same package selections and provider policy.
export function writeHomeSettings(
  piAgentDir: string,
  source: string,
  config: HomeConfig,
  settings: Record<string, unknown>,
  loginSource = source,
) {
  const discovered = discoverLocalPiPackages(
    source,
    config.piPackages,
    config.piExcludePackages,
    settings,
  );
  const { acpProfile, packages, ...resolvedPackages } = discovered;
  const provider =
    acpProfile &&
    providerProfile.prepare(
      piAgentDir,
      config.piAcp,
      acpProfile.supportsPiToolBoundaries,
      loginSource,
    );
  let providerError: string | undefined;
  if (provider?.status === "invalid") {
    resolvedPackages.piAntigravityEntryPath = undefined;
    providerError = `Repair the managed provider profile at ${provider.path}: ${provider.reason}`;
  }
  const settingsPath = path.join(piAgentDir, "settings.json");
  const values = Object.entries(settings).filter(([key]) => managedSettings.has(key));
  writeAtomicJson(settingsPath, {
    ...Object.fromEntries(values),
    defaultProjectTrust: "always",
    packages: providerError ? packages.filter((entry) => entry !== acpProfile?.entry) : packages,
  });
  const env: Record<string, string> = { PI_CODING_AGENT_DIR: piAgentDir };
  if (config.piOffline !== false) env.PI_OFFLINE = "1";
  return {
    piAgentDir,
    settingsPath,
    env,
    resolvedPackages: { ...resolvedPackages, acpProfile: providerError ? undefined : acpProfile },
    providerError,
  };
}

export function prepareControlledPiAgentHome(
  config: HomeConfig,
  instanceDir: string,
  source = hostPaths().piAgent,
) {
  const layout = storage.yaatLayout(instanceDir),
    dir = layout.piHomeDir;
  storage.ensurePrivateDir(dir, layout.root);
  storage.restrictPiHome(dir);
  const home = writeHomeSettings(dir, source, config, settingsFrom(source));
  for (const name of [
    "auth.json",
    "AGENTS.md",
    "AGENTS.override.md",
    "agents",
    "models.json",
    "skills",
    "subagent-tool-description.md",
    "extensions/subagent/config.json",
  ])
    syncLink(source, dir, name, layout.root);
  const obsolete = path.join(dir, "AGENTS.local.md");
  if (fs.lstatSync(obsolete, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(obsolete);

  // Seed models-store.json as an independent regular file rather than a symlink so concurrent
  // Pi processes never mutate the user's standalone host cache.
  const file = path.join(source, "models-store.json"),
    store = path.join(dir, "models-store.json");
  const stat = fs.lstatSync(store, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error("Managed Pi models-store.json must be a regular file");
  if (!stat && fs.existsSync(file)) {
    fs.copyFileSync(file, store, fs.constants.COPYFILE_EXCL);
    storage.restrictPrivateFile(store);
  }
  return home;
}
