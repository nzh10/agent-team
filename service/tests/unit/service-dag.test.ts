import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { importSpecifiers, resolveSource } from "../../../scripts/dev/source-syntax.ts";
import { it } from "vitest";

function imports(file: string) {
  return importSpecifiers(file, readFileSync(file, "utf8"), true);
}

it("keeps service files acyclic and imports strictly below their subsystem", () => {
  const root = resolve(__dirname, "../../src");
  const layers = [
    ["quota", "storage"],
    ["repo", "config", "acp-proxy", "acp-provider"],
    ["session"],
    ["workspace"],
    ["project", "usage", "push"],
    ["server"],
    ["<entry>"],
  ];
  const sources = globSync("**/*.{ts,tsx,mts,cts,js,mjs,cjs}", { cwd: root });
  const files = new Set(sources.map((file) => resolve(root, file)));
  const done = new Set<string>();
  const active = new Set<string>();
  const owner = (file: string) =>
    dirname(file) === root ? "<entry>" : relative(root, file).split(sep)[0];
  const level = (file: string) => layers.findIndex((layer) => layer.includes(owner(file)));
  function visit(file: string) {
    if (done.has(file)) return;
    if (active.has(file))
      throw Error("Import cycle: " + [...active, file].map((f) => relative(root, f)).join(" -> "));
    active.add(file);
    const rank = level(file);
    if (rank < 0) throw Error("Unknown subsystem: " + file);
    for (const specifier of imports(file)) {
      const dep = resolveSource(file, specifier, true);
      if (!dep || !files.has(dep)) continue;
      if (owner(file) !== owner(dep) && level(dep) >= rank) throw Error(file + " imports " + dep);
      visit(dep);
    }
    active.delete(file);
    done.add(file);
  }
  files.forEach(visit);
});

function assertBoundary(
  sourceGlob: string,
  targetSubsystem: string,
  allowedTargets: string[],
  label: string,
) {
  const root = resolve(__dirname, "../../src");
  const allowed = new Set(allowedTargets.map((target) => resolve(root, target)));
  const sourceFiles = globSync(sourceGlob, { cwd: root }).map((file) => resolve(root, file));
  for (const file of sourceFiles) {
    for (const specifier of imports(file)) {
      const dep = resolveSource(file, specifier, true);
      if (!dep) continue;
      if (relative(root, dep).split(sep)[0] === targetSubsystem && !allowed.has(dep)) {
        throw Error(
          `${relative(root, file)} bypasses the ${label} boundary by importing ${relative(root, dep)}`,
        );
      }
    }
  }
}

it("keeps workspace imports confined to the public session boundary (handle, host, types)", () => {
  assertBoundary(
    "workspace/**/*.{ts,tsx,mts,cts,js,mjs,cjs}",
    "session",
    ["session/handle.ts", "session/host.ts", "session/types.ts"],
    "session",
  );
});

it("keeps server imports confined to the public project boundary (manager, paths)", () => {
  assertBoundary(
    "server/**/*.{ts,tsx,mts,cts,js,mjs,cjs}",
    "project",
    ["project/manager.ts", "project/paths.ts"],
    "project",
  );
});

it("keeps internal project and server collaborators independent of their coordinators", () => {
  const root = resolve(__dirname, "../../src");
  const coordinators = [
    { dir: "project", coordinator: resolve(root, "project/manager.ts") },
    { dir: "server", coordinator: resolve(root, "server/server.ts") },
  ];
  for (const { dir, coordinator } of coordinators) {
    const files = globSync(`${dir}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}`, { cwd: root }).map((f) =>
      resolve(root, f),
    );
    for (const file of files) {
      if (file === coordinator) continue;
      for (const specifier of imports(file)) {
        if (resolveSource(file, specifier, true) === coordinator) {
          throw Error(
            `${relative(root, file)} must not import coordinator ${relative(root, coordinator)}`,
          );
        }
      }
    }
  }
});
