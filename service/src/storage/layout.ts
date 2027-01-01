import { diskSpelling, relativeUnder, samePathOrId } from "./path-identity.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FileHandle } from "node:fs/promises";

export class InvalidRegularFile extends Error {}

export function rejectRawDotSegments(rawPath: string): void {
  const separator = process.platform === "win32" ? /[\\/]+/ : "/";
  if (rawPath.split(separator).some((part) => part === "." || part === ".."))
    throw new InvalidRegularFile(`Invalid path component in: ${rawPath}`);
}

export const ACP_PROFILE_DIR = "antigravity-acp-provider";

/** Transcript path relative to the private ACP home (the pinned ACP root). */
export function acpTranscriptRelativeParts(sessionId: string): readonly string[] {
  return ["antigravity-acp", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"];
}

export function acpFullTranscriptRelativeParts(sessionId: string): readonly string[] {
  return [
    "antigravity-acp",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  ];
}

export function acpProfileLayout(piAgentDir: string) {
  rejectRawDotSegments(piAgentDir);
  const piHome = path.resolve(piAgentDir);
  const profile = path.join(piHome, ACP_PROFILE_DIR);
  const gemini = path.join(path.dirname(piHome), "acp-home");
  const runtime = path.join(gemini, "antigravity-acp");
  return {
    acpProfileDir: profile,
    acpGeminiDir: gemini,
    acpSessionRegistry: path.join(profile, "sessions.json"),
    acpConversationsDir: path.join(runtime, "conversations"),
    acpBrainDir: path.join(runtime, "brain"),
    acpTranscriptFile: (sessionId: string) =>
      path.join(gemini, ...acpTranscriptRelativeParts(sessionId)),
    acpFullTranscriptFile: (sessionId: string) =>
      path.join(gemini, ...acpFullTranscriptRelativeParts(sessionId)),
  };
}

export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;
export const PROJECT_INSTRUCTIONS_FILE = "AGENTS.md";

export function resolveInstanceDir(explicit?: string, cwd = process.cwd()): string {
  if (explicit) rejectRawDotSegments(explicit);
  rejectRawDotSegments(cwd);
  return diskSpelling(path.resolve(cwd, explicit || ".yaat"));
}

/** An explicit instance directory is already the root; never append another .yaat. */
export function yaatLayout(instanceDir: string) {
  rejectRawDotSegments(instanceDir);
  const root = path.resolve(instanceDir);
  const projectsDir = path.join(root, "projects");
  const stateDir = path.join(root, "state");
  const pushDir = path.join(stateDir, "push");
  const lifecyclePendingDir = path.join(stateDir, "lifecycle-pending");
  const cacheDir = path.join(root, "cache");
  const workspaceCacheDir = path.join(cacheDir, "workspaces");
  const logsDir = path.join(root, "logs");
  const piSessionsDir = path.join(logsDir, "pi-sessions");
  const piHomeDir = path.join(stateDir, "pi-home");
  const {
    acpProfileDir,
    acpGeminiDir,
    acpSessionRegistry,
    acpConversationsDir,
    acpBrainDir,
    acpTranscriptFile,
    acpFullTranscriptFile,
  } = acpProfileLayout(piHomeDir);
  const runDir = path.join(root, "run");
  const releasesDir = path.join(root, "releases");
  return {
    root,
    scratchDir: path.join(root, "scratch"),
    configFile: path.join(root, "config.toml"),
    projectsDir,
    projectDir: (id: string) => path.join(projectsDir, id),
    stateDir,
    usageFile: path.join(stateDir, "usage.sqlite"),
    usagePendingDir: path.join(stateDir, "usage-pending"),
    pricingCatalogFile: path.join(stateDir, "pricing.toml"),
    lifecycleFile: path.join(stateDir, "lifecycle.sqlite"),
    lifecyclePendingDir,
    lifecycleRecoveryDir: (id: string) =>
      path.join(lifecyclePendingDir, Buffer.from(id).toString("base64url")),
    telemetryFile: path.join(stateDir, "telemetry.db"),
    memoryFile: path.join(stateDir, "memory.db"),
    memorySettingsFile: path.join(stateDir, "memory-settings.json"),
    schedulesFile: path.join(stateDir, "schedules.json"),
    attachIntent: path.join(stateDir, "attach.json"),
    sidebarOrder: path.join(stateDir, "sidebar-order.json"),
    recentWorkspaces: path.join(stateDir, "recent-workspaces.json"),
    pushDir,
    vapidFile: path.join(pushDir, "vapid.json"),
    subscriptionsFile: path.join(pushDir, "subscriptions.json"),
    uploadsDir: path.join(stateDir, "uploads"),
    piHomeDir,
    acpProfileDir,
    acpGeminiDir,
    acpSessionRegistry,
    acpConversationsDir,
    acpBrainDir,
    acpTranscriptFile,
    acpFullTranscriptFile,
    cacheDir,
    memoryModelsDir: path.join(cacheDir, "memory-models"),
    historyFile: path.join(cacheDir, "history.db"),
    historyIndexFile: path.join(cacheDir, "history-index.db"),
    workspaceIndexFile: path.join(cacheDir, "index.json"),
    workspaceCacheDir,
    workspaceMetadataFile: (id: string) => path.join(workspaceCacheDir, `${id}.json`),
    backupsDir: path.join(root, "backups"),
    logsDir,
    memoryLogFile: path.join(logsDir, "memory-footprint.jsonl"),
    piSessionsDir,
    piSessionDir: (id: string) => path.join(piSessionsDir, id),
    proxyMetricsFile: path.join(logsDir, "ccpa-proxy-metrics.jsonl"),
    proxyMetricsRotatedFile: path.join(logsDir, "ccpa-proxy-metrics.jsonl.1"),
    debugDir: path.join(logsDir, "debug"),
    voiceClipsDir: path.join(logsDir, "voice-clips"),
    runDir,
    mcpListenerPrefix: path.join(runDir, "mcp-"),
    deploySocketFile: path.join(runDir, "deploy.sock"),
    releasesDir,
    releaseTransactionFile: path.join(releasesDir, "transaction.json"),
    deployLockFile: path.join(root, "deploy.lock"),
  };
}

export type YaatLayout = ReturnType<typeof yaatLayout>;

const sqliteSuffixes = ["", "-wal", "-shm", "-journal"];

export function assertDeploySocketPath(file: string): void {
  // sockaddr_un must also fit the trailing NUL; the limit is in encoded bytes.
  const limit = process.platform === "linux" ? 107 : 103;
  if (Buffer.byteLength(file) > limit)
    throw new Error(
      `Deploy socket path exceeds ${limit} bytes: ${file}. Use a shorter instance path.`,
    );
}

function needsMode(stat: fs.Stats, mode: number): boolean {
  if (process.platform === "win32") return false;
  if (stat.uid !== process.getuid?.() || (stat.isFile() && stat.nlink !== 1))
    throw new Error("Refusing to change a foreign-owned or hard-linked private entry");
  return (stat.mode & 0o7777) !== mode;
}

export async function restrictPrivateHandle(handle: FileHandle, info: fs.Stats): Promise<void> {
  if (needsMode(info, PRIVATE_FILE_MODE)) await handle.chmod(PRIVATE_FILE_MODE);
}

export function restrictSocket(file: string): void {
  const stat = fs.lstatSync(file);
  if (!stat.isSocket() || stat.uid !== process.getuid?.())
    throw new Error(`Invalid private socket: ${file}`);
  setMode(file, stat, PRIVATE_FILE_MODE);
}

function setMode(file: string, stat: fs.Stats, mode: number): void {
  if (needsMode(stat, mode)) fs.chmodSync(file, mode);
}

function statOf(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function privateParents(dir: string, root: string, ensure = false): boolean {
  const relative = relativeUnder(root, dir);
  if (relative === undefined) throw new Error(`Directory ${dir} is outside ${root}`);
  let current = root;
  for (const segment of ["", ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, segment);
    if (ensure && !statOf(current))
      fs.mkdirSync(current, { recursive: true, mode: PRIVATE_DIR_MODE });
    const stat = statOf(current);
    if (!stat) return false;
    if (!stat.isDirectory()) throw new Error(`Expected a private directory: ${current}`);
    if (ensure) setMode(current, stat, PRIVATE_DIR_MODE);
  }
  return true;
}

export function createScratch(baseDir: string, workspaceId: string): string {
  const { root, scratchDir } = yaatLayout(baseDir);
  ensurePrivateDir(scratchDir, root);
  const dir = path.join(scratchDir, workspaceId);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

export function ensurePrivateDir(dir: string, root = dir): void {
  privateParents(dir, root, true);
}

export function privateDirectoryExists(dir: string, root: string): boolean {
  return privateParents(dir, root);
}

/** Remove a real directory strictly under `root` without following symlinks. */
export function removePrivateDirectory(dir: string, root: string): boolean {
  rejectRawDotSegments(dir);
  rejectRawDotSegments(root);
  const resolvedRoot = path.resolve(root);
  const resolvedDir = path.resolve(dir);
  const rel = relativeUnder(resolvedRoot, resolvedDir);
  if (!rel) throw new Error(`Directory ${dir} is outside ${root}`);
  if (!privateDirectoryExists(path.dirname(resolvedDir), resolvedRoot)) return false;
  const stat = statOf(resolvedDir);
  if (!stat) return false;
  if (!stat.isDirectory()) throw new InvalidRegularFile(`Expected a private directory: ${dir}`);
  try {
    fs.rmSync(resolvedDir, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      process.platform === "win32" ||
      (code !== "EACCES" && code !== "EPERM" && code !== "ENOTEMPTY")
    )
      throw error;
    hardenTree(resolvedDir);
    fs.rmSync(resolvedDir, { recursive: true, force: true });
  }
  return true;
}

export function restrictPrivateFile(file: string, root = path.dirname(file)): void {
  if (privateParents(path.dirname(file), root)) restrictRegularFile(file);
}

function restrictRegularFile(file: string): void {
  const stat = statOf(file);
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`Expected a private file: ${file}`);
  setMode(file, stat, PRIVATE_FILE_MODE);
}

// Only descend into YAAT-owned data. Never follow links or walk generic logs, host
// profiles or Pi packages: they can contain unrelated files and executable tools.
function hardenTree(file: string, skip?: (file: string) => boolean): void {
  if (skip?.(file)) return;
  const stat = statOf(file);
  if (stat?.isFile()) return setMode(file, stat, PRIVATE_FILE_MODE);
  if (!stat?.isDirectory()) return;
  setMode(file, stat, PRIVATE_DIR_MODE);
  for (const name of fs.readdirSync(file)) hardenTree(path.join(file, name), skip);
}

export function restrictPiHome(dir: string): void {
  for (const [parent, names] of [
    [dir, ["auth.json", "settings.json", "models-store.json"]],
    [path.join(dir, "extensions", "subagent"), ["config.json"]],
    [acpProfileLayout(dir).acpProfileDir, ["config.json", "sessions.json"]],
  ] as const) {
    if (!statOf(dir)?.isDirectory() || !statOf(parent)?.isDirectory()) continue;
    ensurePrivateDir(parent, dir);
    for (const name of names) {
      const file = path.join(parent, name);
      if (statOf(file)?.isFile()) restrictRegularFile(file);
    }
  }
}

export function initializePrivateStorage(layout: YaatLayout, memoryEnabled = false): void {
  const { root, projectsDir, stateDir, cacheDir, logsDir, runDir } = layout;
  ensurePrivateDir(root);
  restrictPrivateFile(layout.configFile);
  for (const directory of [projectsDir, stateDir, cacheDir, layout.backupsDir, logsDir, runDir]) {
    if (statOf(directory)) ensurePrivateDir(directory, root);
  }
  for (const file of [
    layout.historyFile,
    layout.historyIndexFile,
    layout.usageFile,
    layout.lifecycleFile,
    layout.telemetryFile,
    ...(memoryEnabled ? [layout.memoryFile] : []),
  ])
    restrictDatabaseFiles(file, root);
  for (const file of [
    layout.workspaceIndexFile,
    layout.schedulesFile,
    layout.pricingCatalogFile,
    ...(memoryEnabled ? [layout.memorySettingsFile] : []),
    layout.proxyMetricsFile,
    layout.proxyMetricsRotatedFile,
    path.join(logsDir, "server.out.log"),
    path.join(logsDir, "server.err.log"),
  ])
    restrictPrivateFile(file, root);
  // The optional, operator-owned instruction file is read-only to YAAT. Its
  // loader reports invalid entries without making instance startup depend on them.
  hardenTree(
    projectsDir,
    (file) =>
      path.dirname(path.dirname(file)) === projectsDir &&
      samePathOrId(file, path.join(path.dirname(file), PROJECT_INSTRUCTIONS_FILE)),
  );
  for (const dir of [
    layout.workspaceCacheDir,
    layout.pushDir,
    layout.uploadsDir,
    layout.usagePendingDir,
    layout.lifecyclePendingDir,
    layout.piSessionsDir,
    layout.debugDir,
    layout.voiceClipsDir,
    path.join(logsDir, "deploy"),
  ])
    hardenTree(dir);
  restrictPiHome(layout.piHomeDir);
}

function restrictDatabaseFiles(file: string, root: string): void {
  if (!privateParents(path.dirname(file), root)) return;
  for (const suffix of sqliteSuffixes) restrictRegularFile(file + suffix);
}

export function openPrivateDatabase(
  file: string,
  options?: ConstructorParameters<typeof DatabaseSync>[1],
  root = path.dirname(file),
): DatabaseSync {
  const dir = path.dirname(file);
  if (!options?.readOnly) {
    ensurePrivateDir(dir, root);
    // SQLite copies the main file mode to WAL and SHM. Make the file private
    // before SQLite can create either; never reopen an active DB just to chmod it.
    if (!statOf(file)) {
      try {
        fs.closeSync(fs.openSync(file, "wx", PRIVATE_FILE_MODE));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }
  restrictDatabaseFiles(file, root);
  return new DatabaseSync(file, options ?? {});
}
