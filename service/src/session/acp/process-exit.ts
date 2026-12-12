import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { PI_ACP_PACKAGE } from "./auth";

export type ProcessRow = {
  pid: number;
  parent: number;
  group: number;
  zombie: boolean;
  command: string;
};

export type AcpProcessTarget = {
  /** Resolved directory of the installed ACP provider package. */
  providerDir?: string;
  /** Resolved ACP runtime binary path (e.g. `[pi.acp].binary` / `AGY_ACP_BIN`). */
  binary?: string;
  /** Maximum time to wait for the ACP process tree to exit (default 4000 ms). */
  timeoutMs?: number;
};

const WINDOWS_SNAPSHOT_COMMAND =
  "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); " +
  "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine)";

const PROVIDER_SUPERVISOR_FALLBACK = new RegExp(
  `(?:^|[/\\\\])(?:agy-acp-supervisor\\.mjs|${PI_ACP_PACKAGE}[/\\\\](?:.+[/\\\\])?supervisor\\.mjs)$`,
  "i",
);
const MAX_UNQUOTED_PATH_SPACES = 16;

export function parsePosixSnapshot(stdout: string, selfPid = process.pid): ProcessRow[] {
  const trimmed = stdout.trim();
  if (!trimmed) throw Error("Incomplete process inventory");
  const rows = trimmed.split(/\r?\n/).map((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (!row) throw Error("Could not read process inventory");
    return {
      pid: +row[1],
      parent: +row[2],
      group: +row[3],
      zombie: row[4].startsWith("Z"),
      command: (row[5] ?? "").trim(),
    };
  });
  if (!rows.some((row) => row.pid === selfPid)) throw Error("Incomplete process inventory");
  return rows;
}

export function parseWindowsSnapshot(stdout: string, selfPid = process.pid): ProcessRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
  } catch {
    throw Error("Could not read process inventory");
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed]
      : null;
  if (!items) throw Error("Could not read process inventory");
  const rows: ProcessRow[] = items.map((item) => {
    if (!item || typeof item !== "object") throw Error("Could not read process inventory");
    const record = item as Record<string, unknown>;
    const pid = record.ProcessId;
    const parent = record.ParentProcessId;
    const command = record.CommandLine;
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid < 0 ||
      typeof parent !== "number" ||
      !Number.isInteger(parent) ||
      parent < 0 ||
      !Object.hasOwn(record, "CommandLine") ||
      (command !== null && typeof command !== "string")
    ) {
      throw Error("Could not read process inventory");
    }
    return {
      pid,
      parent,
      group: 0,
      zombie: false,
      command: (command ?? "").trim(),
    };
  });
  if (!rows.some((row) => row.pid === selfPid)) throw Error("Incomplete process inventory");
  return rows;
}

const isWindowsDrivePath = (value: string) => /^[A-Za-z]:[/\\]/.test(value);

function normalizePath(value: string, caseInsensitive: boolean): string {
  let normalized = value.replaceAll("\\", "/").replace(/\/+/g, "/");
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function expandPathVariants(raw: string | undefined, caseInsensitive: boolean): Set<string> {
  const variants = new Set<string>();
  const trimmed = raw?.trim();
  if (!trimmed) return variants;
  const add = (candidate: string) => {
    const normalized = normalizePath(candidate, caseInsensitive);
    if (normalized) variants.add(normalized);
  };
  add(trimmed);
  if (process.platform === "win32" || !isWindowsDrivePath(trimmed)) {
    const resolved = path.resolve(trimmed);
    add(resolved);
    try {
      add(fs.realpathSync.native(resolved));
    } catch {
      // Target paths may not exist on disk in synthetic unit tests.
    }
  }
  return variants;
}

function startsLikePath(token: string): boolean {
  return /^(?:[/\\]|\.{1,2}[/\\]|~[/\\]|[A-Za-z]:[/\\])/.test(token);
}

function* leadingArgCandidates(text: string): Generator<{ value: string; rest: string }> {
  const trimmed = text.trimStart();
  if (!trimmed) return;
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    if (end > 1) yield { value: trimmed.slice(1, end), rest: trimmed.slice(end + 1).trimStart() };
    return;
  }
  const firstSpace = trimmed.search(/\s/);
  if (firstSpace === -1) {
    yield { value: trimmed, rest: "" };
    return;
  }
  const first = trimmed.slice(0, firstSpace);
  yield { value: first, rest: trimmed.slice(firstSpace).trimStart() };
  if (!startsLikePath(first)) return;
  // Unquoted paths (POSIX ps or unquoted Windows CommandLine) can contain spaces.
  let pos = firstSpace;
  for (let extended = 0; extended < MAX_UNQUOTED_PATH_SPACES && pos < trimmed.length; extended++) {
    while (pos < trimmed.length && /\s/.test(trimmed[pos])) pos++;
    if (pos >= trimmed.length) break;
    const nextEnd = trimmed.slice(pos).search(/\s/);
    const tokenEnd = nextEnd === -1 ? trimmed.length : pos + nextEnd;
    const nextToken = trimmed.slice(pos, tokenEnd);
    if (nextToken.startsWith("-") || startsLikePath(nextToken)) break;
    yield { value: trimmed.slice(0, tokenEnd), rest: trimmed.slice(tokenEnd).trimStart() };
    pos = tokenEnd;
  }
}

function isInsideDir(
  candidate: string,
  dirs: ReadonlySet<string>,
  caseInsensitive: boolean,
): boolean {
  const normalized = normalizePath(candidate, caseInsensitive);
  for (const dir of dirs) {
    if (normalized.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function matchesBinary(
  candidate: string,
  binaries: ReadonlySet<string>,
  caseInsensitive: boolean,
): boolean {
  if (!binaries.size) return false;
  const normalized = normalizePath(candidate, caseInsensitive);
  if (binaries.has(normalized)) return true;
  return caseInsensitive && !normalized.endsWith(".exe") && binaries.has(`${normalized}.exe`);
}

function extractCommandFlagRest(rest: string): string | undefined {
  const match = /^--command\s+/.exec(rest);
  return match ? rest.slice(match[0].length) : undefined;
}

function isAttachedAcpRoot(
  row: ProcessRow,
  providerDirs: ReadonlySet<string>,
  binaries: ReadonlySet<string>,
  caseInsensitive: boolean,
): boolean {
  if (!row.command) return false;
  for (const exe of leadingArgCandidates(row.command)) {
    if (!exe.rest) continue;
    for (const script of leadingArgCandidates(exe.rest)) {
      const commandRest = extractCommandFlagRest(script.rest);
      if (commandRest === undefined) continue;
      const validSupervisor = providerDirs.size
        ? isInsideDir(script.value, providerDirs, caseInsensitive)
        : PROVIDER_SUPERVISOR_FALLBACK.test(script.value);
      if (!validSupervisor) continue;
      if (!binaries.size) return true;
      for (const cmd of leadingArgCandidates(commandRest)) {
        if (matchesBinary(cmd.value, binaries, caseInsensitive)) return true;
      }
    }
  }
  return false;
}

/** Identify direct ACP supervisor roots attached to `pi` using runtime-resolved paths.
 * Never crosses into separately detached subagent runners or ordinary Pi foreground tools. */
export function identifyAcpRoots(
  rows: readonly ProcessRow[],
  pi: number,
  target: Pick<AcpProcessTarget, "providerDir" | "binary"> = {},
  caseInsensitive = process.platform === "win32",
): Set<number> {
  const providerDirs = expandPathVariants(target.providerDir, caseInsensitive);
  const binaries = expandPathVariants(target.binary, caseInsensitive);
  const owned = new Set<number>();

  for (const row of rows) {
    if (row.zombie || row.parent !== pi || row.pid === pi) continue;
    if (isAttachedAcpRoot(row, providerDirs, binaries, caseInsensitive)) owned.add(row.pid);
  }

  return owned;
}

// Read-only evidence. Never signal a PID discovered in a process listing.
async function snapshot(): Promise<ProcessRow[]> {
  const windows = process.platform === "win32";
  const [command, args] = windows
    ? ([
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SNAPSHOT_COMMAND],
      ] as const)
    : (["ps", ["-ww", "-axo", "pid=,ppid=,pgid=,stat=,command="]] as const);
  const { stdout } = await promisify(execFile)(command, args, {
    timeout: 5000,
    maxBuffer: 8 << 20,
    windowsHide: true,
  });
  return windows ? parseWindowsSnapshot(stdout) : parsePosixSnapshot(stdout);
}

/** Expand an identified ACP root set across descendants and proven ACP-owned process groups
 * (excluding `excludedGroup`), so reparented wrapper/unshare children and their subtrees stay tracked
 * without pulling in Pi's foreground group, a shared parent group, or an unrelated sibling-led group. */
export function expandAcpTree(
  rows: readonly ProcessRow[],
  owned: Set<number>,
  groups: Set<number>,
  acpGroups: Set<number>,
  excludedGroup = 0,
): void {
  let ownedSize: number;
  let groupSize: number;
  do {
    ownedSize = owned.size;
    groupSize = acpGroups.size;
    for (const row of rows) {
      if (owned.has(row.parent) || (row.group && acpGroups.has(row.group))) {
        owned.add(row.pid);
      }
    }
    for (const row of rows) {
      // Promote a group only when its leader is itself proven to be inside the owned ACP tree.
      if (row.group && row.group !== excludedGroup && owned.has(row.pid) && owned.has(row.group)) {
        groups.add(row.group);
        acpGroups.add(row.group);
      }
    }
  } while (owned.size !== ownedSize || acpGroups.size !== groupSize);
}

/** Snapshot the *attached* Pi → ACP supervisor subtree before stdin EOF. Both supervisor and its
 * agent child detach on POSIX. An agent exit clears the supervisor's 750 ms escalation timer, so
 * neither Pi's exit nor the supervisor's exit alone is evidence the old ACP subtree stopped. */
export async function captureAcpExit(pi: number, target: AcpProcessTarget = {}) {
  const before = await snapshot();
  const byPid = new Map(before.map((row) => [row.pid, row]));
  const owned = identifyAcpRoots(before, pi, target);
  if (!owned.size) throw Error("Could not identify the attached ACP harness");
  // Ordinary Pi foreground tools share Pi's own group; separately detached
  // pi-subagents runners are independent jobs, not members of the ACP tree.
  const piRowGroup = byPid.get(pi)?.group ?? 0;
  const groups = new Set<number>(piRowGroup === pi ? [pi] : []);
  const acpGroups = new Set<number>();
  expandAcpTree(before, owned, groups, acpGroups, piRowGroup);
  const timeoutMs = target.timeoutMs ?? 4000;
  return async () => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const live = await snapshot();
      expandAcpTree(live, owned, groups, acpGroups, piRowGroup);
      if (!live.some((r) => !r.zombie && (owned.has(r.pid) || groups.has(r.group)))) return;
      if (Date.now() >= deadline) throw Error("ACP process tree still running");
      await delay(100);
    }
  };
}
