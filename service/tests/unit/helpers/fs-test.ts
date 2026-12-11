import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";

// Build scratch instances independently of the production layout and permission helpers.
export const read = (path: string) => fs.readFileSync(path, "utf8");

// Preflights must preserve even inode timestamps. A running foreground server may
// change its repo's timestamps, but not its files, modes or symlink targets.
export function inventory(root: string, scope: "repo" | "outside-instance" | "preflight" = "repo") {
  const strict = scope === "preflight";
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  const paths = entries.map(({ parentPath, name }) => join(parentPath, name)).sort();
  return [root, ...paths].flatMap((file) => {
    const name = relative(root, file);
    if (scope === "outside-instance" && name.split(sep)[0] === ".yaat") return [];
    const stat = fs.lstatSync(file, { bigint: true });
    const { mode, ino, uid, mtimeNs, ctimeNs } = stat;
    const bytes = stat.isFile() ? fs.readFileSync(file) : null;
    const data = bytes && !strict ? createHash("sha256").update(bytes).digest("hex") : bytes;
    const value = stat.isSymbolicLink() ? fs.readlinkSync(file) : data;
    return [strict ? [name, mode, value, ino, uid, mtimeNs, ctimeNs] : [name, mode, value]];
  });
}

export const modeOf = (path: string) => fs.lstatSync(path).mode & 0o777;

export function seedFile(path: string, content: string | Buffer, mode = 0o644) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, content, { mode });
  return path;
}
