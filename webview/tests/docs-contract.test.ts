// @vitest-environment node
import { globSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { scanMarkdown } from "./helpers/scanMarkdown";
import manifest from "../../package.json";

const root = resolve(__dirname, "../..");
const arch = "docs/ARCHITECTURE.md";
const skills = globSync(".agents/skills/*/SKILL.md", { cwd: root }).map((p) =>
  p.replaceAll("\\", "/"),
);
const guides = [
  "README.md",
  "AGENTS.md",
  arch,
  "docs/UI_ZEN.md",
  "docs/CHEATSHEET.md",
  "docs/DEPLOY.md",
  "docs/NOTIFICATIONS.md",
  "service/src/usage/README.md",
  ...skills,
];
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const cache = new Map<string, ReturnType<typeof scanMarkdown>>();
function doc(file: string) {
  const key = resolve(root, file);
  if (!cache.has(key)) cache.set(key, scanMarkdown(read(key)));
  return cache.get(key)!;
}

// Repository paths are root-relative. Runtime/output paths use a leading ~ or
// <base-dir>/<checkout> placeholder; they need not exist in a clean checkout.
function sourcePaths(file: string) {
  const paths = new Set<string>();
  for (const span of doc(file).code) {
    for (const word of span.split(/\s+/)) {
      if (/^(?:[\w.-]+\/)+[\w./-]*$/.test(word)) paths.add(word);
    }
  }
  for (const span of doc(file).text) {
    const references =
      /(?:^|[\s(])((?:[\w.-]+\/)*[\w.-]+\.(?:md|json|toml|ts|tsx|js|mjs|sh|css|html|ya?ml)|(?:[\w.-]+\/)+|(?:service|webview|scripts|shared|docs|\.agents)\/[\w./-]+)(?=$|[\s),;:.])/g;
    for (const m of span.matchAll(references)) {
      if (m[1] !== "Node.js") paths.add(m[1]);
    }
  }
  return paths;
}

describe("documentation entry points", () => {
  it("resolves relative Markdown destinations and heading fragments", () => {
    for (const file of guides) {
      for (const url of doc(file).links) {
        if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) continue;
        const [location, anchor] = url.split("#");
        const from = resolve(root, file);
        const pathname = decodeURIComponent(location.split("?")[0]);
        const target = pathname ? resolve(dirname(from), pathname) : from;
        expect(statSync(target, { throwIfNoEntry: false })?.isFile(), `${file}: ${url}`).toBe(true);
        if (anchor)
          expect(doc(target).anchors, `${file}: ${url}`).toContain(decodeURIComponent(anchor));
      }
    }
  });

  it("checks source paths and names every service and webview subsystem", () => {
    for (const file of [arch, "docs/UI_ZEN.md", "AGENTS.md"]) {
      for (const path of sourcePaths(file)) {
        const stat = statSync(resolve(root, path), { throwIfNoEntry: false });
        expect(path.endsWith("/") ? stat?.isDirectory() : !!stat, `${file}: ${path}`).toBe(true);
      }
    }
    for (const src of ["service/src", "webview/src"]) {
      for (const dir of readdirSync(resolve(root, src), { withFileTypes: true })) {
        if (dir.isDirectory()) expect(doc(arch).code).toContain(`${src}/${dir.name}/`);
      }
    }
  });

  it("keeps operator paths and upgrades aligned with the private instance", () => {
    for (const file of guides) {
      expect(read(file), file).not.toMatch(
        /(?:\.agent-team\/|\.yaat\/(?:\.yaat\/|pi-sessions\/)|cp config\.example\.toml config\.toml)/,
      );
    }
    for (const file of ["README.md", "docs/DEPLOY.md"]) {
      expect(read(file), file).toContain("[runtime]");
      expect(read(file), file).toContain("[[usage.pricing.schedules]]");
    }
  });

  it("checks npm scripts and service commands against their dispatchers", () => {
    const scripts = Object.keys(manifest.scripts);
    const bootstrap = read("scripts/yaat-service.sh");
    expect(bootstrap).toMatch(/exec [^\n]*yaat-service\.ts/);
    const dispatch = read("scripts/ops/yaat-service.ts");
    const commands = [...dispatch.matchAll(/^\s*case "([\w-]+)":/gm)].map((m) => m[1]);
    // Document CLI examples command-first so an option value cannot look like a subcommand.
    for (const file of guides) {
      const source = read(file);
      for (const m of source.matchAll(/\bnpm run\s+(?:--silent\s+)?([\w.:-]+)/g)) {
        expect(scripts, `${file}: ${m[0]}`).toContain(m[1]);
      }
      for (const m of source.matchAll(/\byaat-service\.sh[ \t]+([\w-]+)/g)) {
        expect(commands, `${file}: ${m[0]}`).toContain(m[1]);
      }
    }
  });
});
