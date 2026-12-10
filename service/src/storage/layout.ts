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
export const ACP_GEMINI_DIR = "gemini";

/** Transcript path relative to the ACP `gemini` dir (the pinned ACP root). */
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

const acpProfileDir = (piAgentDir: string) => path.resolve(piAgentDir, ACP_PROFILE_DIR);

export function acpProfileLayout(piAgentDir: string) {
  rejectRawDotSegments(piAgentDir);
  const profile = acpProfileDir(piAgentDir);
  const gemini = path.join(profile, ACP_GEMINI_DIR);
  const runtime = path.join(gemini, "antigravity-acp");
  return {
    acpProfileDir: profile,
    acpGeminiDir: gemini,
    acpSessionRegistry: path.join(profile, "sessions.json"),
    acpConversationsDir: path.join(runtime, "conversations"),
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
  return path.resolve(cwd, explicit || ".yaat");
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
    acpTranscriptFile,
    acpFullTranscriptFile,
  } = acpProfileLayout(piHomeDir);
  const workspaceLogsDir = path.join(logsDir, "workspaces");
  const runDir = path.join(root, "run");
  const releasesDir = path.join(root, "releases");
  return {
    root,
    configFile: path.join(root, "config.toml"),
    projectsDir,
    projectDir: (id: string) => path.join(projectsDir, id),
    stateDir,
    usageFile: path.join(stateDir, "usage.sqlite"),
    usagePendingDir: path.join(stateDir, "usage-pending"),
    lifecycleFile: path.join(stateDir, "lifecycle.sqlite"),
    lifecyclePendingDir,
    lifecycleRecoveryDir: (id: string) =>
      path.join(lifecyclePendingDir, Buffer.from(id).toString("base64url")),
    telemetryFile: path.join(stateDir, "telemetry.db"),
    schedulesFile: path.join(stateDir, "schedules.json"),
    pushDir,
    vapidFile: path.join(pushDir, "vapid.json"),
    subscriptionsFile: path.join(pushDir, "subscriptions.json"),
    uploadsDir: path.join(stateDir, "uploads"),
    piHomeDir,
    acpProfileDir,
    acpGeminiDir,
    acpSessionRegistry,
    acpConversationsDir,
    acpTranscriptFile,
    acpFullTranscriptFile,
    cacheDir,
    historyFile: path.join(cacheDir, "history.db"),
    historyIndexFile: path.join(cacheDir, "history-index.db"),
    workspaceIndexFile: path.join(cacheDir, "index.json"),
    commandsFile: path.join(cacheDir, "commands.json"),
    workspaceCacheDir,
    workspaceMetadataFile: (id: string) => path.join(workspaceCacheDir, `${id}.json`),
    logsDir,
    piSessionsDir,
    piSessionDir: (id: string) => path.join(piSessionsDir, id),
    workspaceLogsDir,
    workspaceLogFile: (id: string) => path.join(workspaceLogsDir, id, "stream.jsonl"),
    proxyMetricsFile: path.join(logsDir, "ccpa-proxy-metrics.jsonl"),
    proxyMetricsRotatedFile: path.join(logsDir, "ccpa-proxy-metrics.jsonl.1"),
    debugDir: path.join(logsDir, "debug"),
    runDir,
    deploySocketFile: path.join(runDir, "deploy.sock"),
    releasesDir,
    releaseTransactionFile: path.join(releasesDir, "transaction.json"),
    deployLockFile: path.join(root, "deploy.lock"),
  };
}

export type YaatLayout = ReturnType<typeof yaatLayout>;

export const MIGRATE_LAYOUT = "./scripts/yaat-service.sh migrate-layout --apply";

const sqliteSuffixes = ["", "-wal", "-shm", "-journal"];
const legacyArtifacts = [
  ".agent-team",
  ".yaat-runtime-paths",
  "usage-pricing.json",
  ...sqliteSuffixes.map((suffix) => `telemetry.db${suffix}`),
  "push-vapid.json",
  "push-subscriptions.json",
  "uploads",
  "pi-agent-home",
  "pi-sessions",
  "deploy-control",
];

export class LegacyLayoutError extends Error {
  readonly artifact: string;
  readonly command: string;
  constructor(artifact: string, command: string) {
    super(`Legacy YAAT layout at ${artifact}. Run ${command} before starting YAAT.`);
    this.artifact = artifact;
    this.command = command;
  }
}

export function assertCurrentLayout(
  instanceDir: string,
  options: { cwd?: string; installedRepoDir?: string; foregroundDefault?: boolean } = {},
): void {
  const quote = (dir: string) => `'${path.resolve(dir).replaceAll("'", "'\\''")}'`;
  const foreground = options.foregroundDefault ? options.cwd : undefined;
  const repo = options.foregroundDefault ? options.cwd : options.installedRepoDir;
  const command = `${MIGRATE_LAYOUT} --base-dir ${quote(instanceDir)}${repo ? ` --repo-dir ${quote(repo)}` : ""}`;
  const check = (root: string, artifacts: readonly string[]) => {
    for (const name of artifacts) {
      const artifact = path.resolve(root, name);
      // lstat also detects dangling links, including Windows junctions.
      if (statOf(artifact)) throw new LegacyLayoutError(artifact, command);
    }
  };
  check(instanceDir, legacyArtifacts);
  if (foreground && path.resolve(foreground) !== path.resolve(instanceDir))
    check(foreground, ["config.toml", ...legacyArtifacts]);
  if (options.installedRepoDir) {
    const oldControl = path.resolve(options.installedRepoDir, ".agent-team");
    const stat = statOf(oldControl);
    if (stat?.isSymbolicLink()) throw new LegacyLayoutError(oldControl, command);
    if (stat?.isDirectory()) check(oldControl, ["releases", "deploy.lock"]);
  }
}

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
  const relative = path.relative(root, dir);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error(`Directory ${dir} is outside ${root}`);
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

export function ensurePrivateDir(dir: string, root = dir): void {
  privateParents(dir, root, true);
}

export function privateDirectoryExists(dir: string, root: string): boolean {
  return privateParents(dir, root);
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
    [acpProfileDir(dir), ["config.json", "sessions.json"]],
  ] as const) {
    if (!statOf(dir)?.isDirectory() || !statOf(parent)?.isDirectory()) continue;
    ensurePrivateDir(parent, dir);
    for (const name of names) {
      const file = path.join(parent, name);
      if (statOf(file)?.isFile()) restrictRegularFile(file);
    }
  }
}

export function initializePrivateStorage(layout: YaatLayout): void {
  const { root, projectsDir, stateDir, cacheDir, logsDir, runDir } = layout;
  ensurePrivateDir(root);
  restrictPrivateFile(layout.configFile);
  for (const directory of [projectsDir, stateDir, cacheDir, logsDir, runDir]) {
    if (statOf(directory)) ensurePrivateDir(directory, root);
  }
  for (const file of [
    layout.historyFile,
    layout.historyIndexFile,
    layout.usageFile,
    layout.lifecycleFile,
    layout.telemetryFile,
  ])
    restrictDatabaseFiles(file, root);
  for (const file of [
    layout.workspaceIndexFile,
    layout.commandsFile,
    layout.schedulesFile,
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
      path.basename(file) === PROJECT_INSTRUCTIONS_FILE &&
      path.dirname(path.dirname(file)) === projectsDir,
  );
  for (const dir of [
    layout.workspaceCacheDir,
    layout.pushDir,
    layout.uploadsDir,
    layout.usagePendingDir,
    layout.lifecyclePendingDir,
    layout.workspaceLogsDir,
    layout.piSessionsDir,
    layout.debugDir,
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
