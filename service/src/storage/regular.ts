import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { InvalidRegularFile, rejectRawDotSegments } from "./layout";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./layout";
export { InvalidRegularFile, rejectRawDotSegments };
export class IncompleteRegularReadError extends Error {
  name = "IncompleteRegularReadError";
}
type Id = { dev: bigint; ino: bigint };
type ReadFn<T> = (fd: number, size: number) => T;
type Parts = readonly string[];
export interface PinnedDir extends Id {
  fd: number | null;
  canonicalPath: string;
  rootDir: string;
  realRoot: string;
  rootDev: bigint;
  rootIno: bigint;
}
const isLinux = process.platform === "linux";
const isWin = process.platform === "win32";
const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | (fs.constants.O_NOFOLLOW || 0);
const FILE_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0);
const sameId = (a: Id, b: Id) => a.dev === b.dev && a.ino === b.ino;
const lstatBig = (p: string) => fs.lstatSync(p, { bigint: true });
type Stat = ReturnType<typeof lstatBig>;
const isDir = (s: Stat) => s.isDirectory() && !s.isSymbolicLink();
function check(cond: boolean, message: string): asserts cond {
  if (!cond) throw new InvalidRegularFile(message);
}
function closeQuiet(fd: number | null): void {
  if (fd !== null) fs.closeSync(fd);
}
function pinnedFrom(root: string, rs: Id, canon: string, fd: number | null, st: Id, rd = root) {
  return Object.assign(
    { fd, canonicalPath: canon, rootDir: rd, realRoot: root },
    { dev: st.dev, ino: st.ino, rootDev: rs.dev, rootIno: rs.ino },
  );
}
function resolveUnderRoot(rootDir: string, file: string, allowEmpty = false) {
  rejectRawDotSegments(file);
  rejectRawDotSegments(rootDir);
  const rootPath = path.resolve(rootDir);
  const supplied = lstatBig(rootPath);
  const realRoot = fs.realpathSync.native(rootPath);
  const realStat = lstatBig(realRoot);
  check(isDir(realStat) && sameId(realStat, supplied), `Root is not a directory: ${rootDir}`);
  const filePath = path.resolve(file);
  const isChild = (rel: string) =>
    rel === "" ? allowEmpty : !path.isAbsolute(rel) && rel.split(/[\\/]+/)[0] !== "..";
  const relative = [rootPath, realRoot].map((r) => path.relative(r, filePath)).find(isChild);
  if (relative === undefined) throw new InvalidRegularFile(`Path escapes root: ${file}`);
  const parts = relative === "" ? [] : relative.split(isWin ? /[\\/]+/ : "/");
  check(allowEmpty || parts.length > 0, `Bad path: ${file}`);
  return { realRoot, rootStat: realStat, parts, canonical: path.join(realRoot, ...parts) };
}
export function assertNoSymlinkPath(f: string, root: string, opts?: { allowDirectory?: boolean }) {
  const { realRoot, parts } = resolveUnderRoot(root, f);
  for (let i = 0, last = parts.length - 1; i < parts.length; i++) {
    const current = path.join(realRoot, ...parts.slice(0, i + 1));
    const s = lstatBig(current);
    check(!s.isSymbolicLink(), `Symlink: ${current}`);
    check(s.isDirectory() || (i === last && !opts?.allowDirectory), `Not directory: ${current}`);
  }
  return path.join(realRoot, ...parts);
}
export function readRegular<T>(file: string, read: ReadFn<T>) {
  const fd = fs.openSync(file, FILE_FLAGS);
  try {
    const s = fs.fstatSync(fd, { bigint: true });
    const own = isWin ? lstatBig(file) : s;
    check(own.isFile() && s.nlink === 1n && sameId(own, s), `Not a private regular file: ${file}`);
    return read(fd, Number(s.size));
  } finally {
    fs.closeSync(fd);
  }
}
function pinDir(root: string, rs: Stat, parts: Parts, canon: string): PinnedDir {
  if (isLinux) {
    let cur = fs.openSync(root, DIR_FLAGS);
    try {
      check(sameId(fs.fstatSync(cur, { bigint: true }), rs), `Root changed: ${root}`);
      for (const seg of parts) {
        const next = fs.openSync(`/proc/self/fd/${cur}/${seg}`, DIR_FLAGS);
        fs.closeSync(cur);
        cur = next;
      }
      return pinnedFrom(root, rs, canon, cur, fs.fstatSync(cur, { bigint: true }));
    } catch (error) {
      closeQuiet(cur);
      throw error;
    }
  }
  if (parts.length > 0) assertNoSymlinkPath(canon, root, { allowDirectory: true });
  return pinnedFrom(root, rs, canon, null, lstatBig(canon));
}
function assertPinnedDirIdentity(p: PinnedDir): void {
  const rootNow = lstatBig(p.realRoot);
  check(isDir(rootNow), `Root changed: ${p.realRoot}`);
  check(rootNow.dev === p.rootDev && rootNow.ino === p.rootIno, `Root changed: ${p.realRoot}`);
  const now = lstatBig(p.canonicalPath);
  check(now.dev === p.dev && now.ino === p.ino, `Pinned dir changed: ${p.canonicalPath}`);
}
export function withPinnedDirUnderRoot<T>(root: string, dir: string, fn: (p: PinnedDir) => T): T {
  const { realRoot, rootStat, parts, canonical } = resolveUnderRoot(root, dir, true);
  const pinned = pinDir(realRoot, rootStat, parts, canonical);
  try {
    return fn(pinned);
  } finally {
    closeQuiet(pinned.fd);
  }
}
function validateRelPart(part: string): void {
  check(part !== "" && part !== "." && part !== "..", `Bad component: ${part}`);
  check(!part.includes("/") && !(isWin && part.includes("\\")), `Bad component: ${part}`);
}
export function openChildDirNoFollow<T>(p: PinnedDir, name: string, fn: (c: PinnedDir) => T): T {
  validateRelPart(name);
  const canon = path.join(p.canonicalPath, name);
  const rs = { dev: p.rootDev, ino: p.rootIno };
  if (isLinux) {
    check(p.fd !== null, "Pinned dir has no descriptor");
    const fd = fs.openSync(`/proc/self/fd/${p.fd}/${name}`, DIR_FLAGS);
    try {
      const s = fs.fstatSync(fd, { bigint: true });
      return fn(pinnedFrom(p.realRoot, rs, canon, fd, s, p.rootDir));
    } finally {
      closeQuiet(fd);
    }
  }
  const s = lstatBig(canon);
  check(isDir(s), `Bad directory: ${canon}`);
  const child = pinnedFrom(p.realRoot, rs, canon, null, s, p.rootDir);
  assertPinnedDirIdentity(child);
  return fn(child);
}
export function readChildSymlinkFromPinnedDir(p: PinnedDir, name: string): string | null {
  validateRelPart(name);
  if (isLinux) check(p.fd !== null, "Pinned dir has no descriptor");
  assertPinnedDirIdentity(p);
  const childPath = isLinux ? `/proc/self/fd/${p.fd}/${name}` : path.join(p.canonicalPath, name);
  return fs.lstatSync(childPath).isSymbolicLink() ? fs.readlinkSync(childPath) : null;
}
export function readRegularFromPinnedDir<T>(p: PinnedDir, rel: Parts, read: ReadFn<T>) {
  for (const part of rel) validateRelPart(part);
  const filePath = path.join(p.canonicalPath, ...rel);
  let fd: number;
  if (isLinux) {
    check(p.fd !== null, "Pinned dir has no descriptor");
    let owned: number | null = null;
    try {
      for (const seg of rel.slice(0, -1)) {
        const next = fs.openSync(`/proc/self/fd/${owned ?? p.fd}/${seg}`, DIR_FLAGS);
        closeQuiet(owned);
        owned = next;
      }
      fd = fs.openSync(`/proc/self/fd/${owned ?? p.fd}/${rel[rel.length - 1]}`, FILE_FLAGS);
    } catch (error) {
      closeQuiet(owned);
      throw error;
    }
    closeQuiet(owned);
  } else {
    assertNoSymlinkPath(filePath, p.rootDir);
    assertPinnedDirIdentity(p);
    fd = fs.openSync(filePath, FILE_FLAGS);
  }
  try {
    const s = fs.fstatSync(fd, { bigint: true });
    check(s.isFile() && s.nlink === 1n, `Not a private regular file: ${rel.join("/")}`);
    if (!isLinux) check(sameId(s, lstatBig(filePath)), `Path changed: ${rel.join("/")}`);
    return read(fd, Number(s.size));
  } finally {
    fs.closeSync(fd);
  }
}
export function readRegularUnderRoot<T>(root: string, file: string, read: ReadFn<T>): T {
  const { realRoot, parts } = resolveUnderRoot(root, file);
  const leaf = parts[parts.length - 1];
  const parent = path.join(realRoot, ...parts.slice(0, -1));
  return withPinnedDirUnderRoot(root, parent, (p) => readRegularFromPinnedDir(p, [leaf], read));
}
export const MAX_SQLITE_SNAPSHOT_COPY_BYTES = 256 * 1024 * 1024;
const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
function copyFdToFile(src: number, dst: string, budget: { remaining: number }): void {
  const dstFd = fs.openSync(dst, "wx", PRIVATE_FILE_MODE);
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let pos = 0;
    for (;;) {
      const want = Math.min(buf.length, Math.max(budget.remaining, 1));
      const n = fs.readSync(src, buf, 0, want, pos);
      if (n === 0) break;
      check(budget.remaining > 0, "SQLite snapshot exceeds copy size limit");
      check(fs.writeSync(dstFd, buf, 0, n) === n, "Short write");
      budget.remaining -= n;
      pos += n;
    }
  } finally {
    fs.closeSync(dstFd);
  }
}
function isPathInsideOrEqual(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}
export function resolveScratchParentOutsideRoot(realRoot: string, candidate = os.tmpdir()): string {
  check(!isPathInsideOrEqual(realRoot, fs.realpathSync.native(candidate)), "Scratch inside root");
  return fs.realpathSync.native(candidate);
}
export const DISALLOW_SQLITE_SCRATCH = Symbol("disallow-sqlite-scratch");
export type SqliteScratchPolicy = string | typeof DISALLOW_SQLITE_SCRATCH | null;
let sqliteScratchPolicy: SqliteScratchPolicy = null;
export function withSqliteScratchDir<T>(policy: SqliteScratchPolicy, fn: () => T): T {
  const previous = sqliteScratchPolicy;
  sqliteScratchPolicy = policy;
  try {
    return fn();
  } finally {
    sqliteScratchPolicy = previous;
  }
}
function allocateSqliteScratchParent(realRoot: string): string {
  const policy = sqliteScratchPolicy;
  check(policy !== DISALLOW_SQLITE_SCRATCH, "SQLite scratch unavailable");
  if (policy === null) return resolveScratchParentOutsideRoot(realRoot);
  const parent = resolveScratchParentOutsideRoot(realRoot, path.dirname(policy));
  const target = path.join(parent, path.basename(policy));
  check(!isPathInsideOrEqual(realRoot, target), "Scratch inside root");
  fs.mkdirSync(target, { mode: PRIVATE_DIR_MODE, recursive: true });
  return resolveScratchParentOutsideRoot(realRoot, target);
}
function statSidecars(dbPath: string, file: string) {
  return SIDECAR_SUFFIXES.map((suffix) => {
    const s = fs.lstatSync(`${dbPath}${suffix}`, { bigint: true, throwIfNoEntry: false });
    if (!s) return null;
    check(!s.isSymbolicLink() && s.isFile() && s.nlink === 1n, `File changed: ${file}`);
    return { dev: s.dev, ino: s.ino };
  });
}
export function withReadOnlySqliteUnderRoot<T>(
  root: string,
  file: string,
  work: (db: DatabaseSync) => T,
  opts?: { onSourceOpened?: () => void; maxSnapshotCopyBytes?: number },
): T {
  const { realRoot, canonical: canon } = resolveUnderRoot(root, file);
  const max = Math.max(0, opts?.maxSnapshotCopyBytes ?? MAX_SQLITE_SNAPSHOT_COPY_BYTES);
  return readRegularUnderRoot(root, file, (fd) => {
    opts?.onSourceOpened?.();
    const opened = fs.fstatSync(fd, { bigint: true });
    let tmpDir: string | null = null;
    let db: DatabaseSync | null = null;
    try {
      let target = `${pathToFileURL(canon).href}?immutable=1`;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const sidecars = statSidecars(canon, file);
        const sidecar = sidecars[0] ?? sidecars[2];
        if (!sidecar) break;
        const suffix = sidecars[0] ? "-wal" : "-journal";
        const mainBefore = fs.fstatSync(fd, { bigint: true });
        let mutated = false;
        let snapshotStarted = false;
        try {
          readRegularUnderRoot(root, `${file}${suffix}`, (sfd) => {
            const sideBefore = fs.fstatSync(sfd, { bigint: true });
            if (!sameId(sideBefore, sidecar)) {
              mutated = true;
              return;
            }
            check(
              mainBefore.size + sideBefore.size <= BigInt(max),
              "SQLite snapshot exceeds copy size limit",
            );
            snapshotStarted = true;
            const parentDir = allocateSqliteScratchParent(realRoot);
            tmpDir = fs.mkdtempSync(path.join(parentDir, "yaat-sqlite-ro-"));
            const budget = { remaining: max };
            copyFdToFile(fd, path.join(tmpDir, "snapshot.sqlite"), budget);
            copyFdToFile(sfd, `${path.join(tmpDir, "snapshot.sqlite")}${suffix}`, budget);
            const mainAfter = fs.fstatSync(fd, { bigint: true });
            const sideAfter = fs.fstatSync(sfd, { bigint: true });
            const currentSidecar = fs.lstatSync(`${canon}${suffix}`, {
              bigint: true,
              throwIfNoEntry: false,
            });
            mutated =
              mainAfter.size !== mainBefore.size ||
              mainAfter.mtimeNs !== mainBefore.mtimeNs ||
              sideAfter.size !== sideBefore.size ||
              sideAfter.mtimeNs !== sideBefore.mtimeNs ||
              !sameId(mainAfter, opened) ||
              !sameId(sideAfter, sidecar) ||
              !currentSidecar ||
              !sameId(currentSidecar, sidecar) ||
              !sameId(lstatBig(canon), opened);
            if (!mutated) target = path.join(tmpDir, "snapshot.sqlite");
          });
        } catch (error) {
          if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
          tmpDir = null;
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
          if (statSidecars(canon, file).some((s, i) => i !== 1 && s !== null)) {
            if (snapshotStarted) throw error;
            mutated = true;
          } else break;
        }
        if (!mutated) break;
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
        tmpDir = null;
        target = `${pathToFileURL(canon).href}?immutable=1`;
        if (attempt === 3)
          throw new IncompleteRegularReadError("SQLite source changed during snapshot copy");
      }
      if (tmpDir === null) check(sameId(lstatBig(canon), opened), `File changed: ${file}`);
      db = new DatabaseSync(target, { readOnly: tmpDir === null, timeout: 5_000 });
      db.exec("BEGIN");
      return work(db);
    } finally {
      db?.close();
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}
function readFdBytes(fd: number, size: number): Buffer {
  const buf = Buffer.alloc(size);
  let n = 0;
  while (n < size) {
    const count = fs.readSync(fd, buf, n, size - n, n);
    if (!count) break;
    n += count;
  }
  return buf.subarray(0, n);
}
const SKIPPABLE = /^(ENOENT|ELOOP|ENOTDIR|EISDIR|ENXIO|EACCES|EPERM|EIO)$/;
export function readRegularDirFilesUnderRoot(
  root: string,
  dir: string,
  filter: (name: string) => boolean,
  onFile: (name: string, bytes: Buffer) => void,
  opts?: { maxFileBytes?: number },
): void {
  withPinnedDirUnderRoot(root, dir, (p) => {
    const dirPath = isLinux ? `/proc/self/fd/${p.fd}` : p.canonicalPath;
    const names = fs.readdirSync(dirPath);
    for (const name of names) {
      if (!filter(name)) continue;
      assertPinnedDirIdentity(p);
      let bytes: Buffer | undefined;
      try {
        bytes = readRegularFromPinnedDir(p, [name], (fd, size) =>
          opts?.maxFileBytes === undefined || size <= opts.maxFileBytes
            ? readFdBytes(fd, size)
            : undefined,
        );
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (error instanceof InvalidRegularFile) continue;
        if (code !== undefined && SKIPPABLE.test(code)) continue;
        throw error;
      }
      if (bytes !== undefined) onFile(name, bytes);
    }
  });
}
export function readBounded(file: string, limit: number, limitError?: string, rootDir?: string) {
  const read: ReadFn<{ bytes: Buffer; truncated: boolean }> = (fd, size) => {
    if (size > limit && limitError) throw new InvalidRegularFile(limitError);
    const bytes = readFdBytes(fd, Math.min(size, limit));
    if (limitError && (bytes.length !== size || fs.fstatSync(fd).size !== size))
      throw new IncompleteRegularReadError("File changed while reading");
    return { bytes, truncated: size > limit };
  };
  return rootDir ? readRegularUnderRoot(rootDir, file, read) : readRegular(file, read);
}
