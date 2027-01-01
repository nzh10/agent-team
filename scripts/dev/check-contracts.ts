import assert from "node:assert/strict";
import { globSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import Markdown, { type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { REPO_ROOT } from "./script-paths.mjs";
import { ImportBoundaries } from "./import-boundaries.ts";
import { importSpecifiers, parseSource, resolveSource } from "./source-syntax.ts";
import { checkUiContracts } from "./ui-contracts.ts";

type Element = NonNullable<ExtraProps["node"]>;

// Use the panel's GFM parser so references, formatted headings, tables and
// code examples have Markdown semantics. No DOM or browser render is needed.
function scanMarkdown(source: string) {
  const links: string[] = [];
  const anchors = new Set<string>();
  function visit(node: Element["children"][number]): string {
    if (node.type === "text") return node.value;
    if (node.type !== "element") return "";
    const value = node.children.map(visit).join("");
    const url = node.properties.href ?? node.properties.src;
    if (typeof url === "string") links.push(url);
    if (/^h[1-6]$/.test(node.tagName)) {
      const base = value
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "")
        .replace(/ /g, "-");
      let slug = base;
      for (let i = 1; anchors.has(slug); i++) slug = `${base}-${i}`;
      anchors.add(slug);
    }
    return value;
  }
  Markdown({
    children: source,
    remarkPlugins: [remarkGfm],
    rehypePlugins: [
      () => (tree: Pick<Element, "children">) => {
        tree.children.forEach(visit);
      },
    ],
  });
  return { links, anchors };
}

const skills = globSync(".agents/skills/*/SKILL.md", { cwd: REPO_ROOT }).map((p) =>
  p.replaceAll("\\", "/"),
);
const guides = [
  "README.md",
  "AGENTS.md",
  "docs/AGENT_SCHEDULE.md",
  "docs/ARCHITECTURE.md",
  "docs/UI_ZEN.md",
  "docs/CHEATSHEET.md",
  "docs/DEPLOY.md",
  "docs/NOTIFICATIONS.md",
  "docs/SUBAGENT_TRACE.md",
  "docs/WORK_HANDOFFS.md",
  "service/src/usage/README.md",
  "service/tests/corpus/README.md",
  ...skills,
];
const read = (file: string) => readFileSync(resolve(REPO_ROOT, file), "utf8");
const cache = new Map<string, ReturnType<typeof scanMarkdown>>();
function doc(file: string) {
  const key = resolve(REPO_ROOT, file);
  if (!cache.has(key)) cache.set(key, scanMarkdown(read(key)));
  return cache.get(key)!;
}

function checkGuides() {
  const manifest = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  const dispatch = read("scripts/ops/yaat-service.ts");
  const commands = new Set([
    ...[...dispatch.matchAll(/^\s*case "([\w-]+)":/gm)].map((m) => m[1]),
    "-h",
    "--help",
  ]);
  for (const file of guides) {
    const from = resolve(REPO_ROOT, file);
    for (const url of doc(file).links) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) continue;
      const [location, anchor] = url.split("#");
      const pathname = decodeURIComponent(location.split("?")[0]);
      const target = pathname ? resolve(dirname(from), pathname) : from;
      assert(statSync(target, { throwIfNoEntry: false })?.isFile(), `${file}: ${url}`);
      if (anchor) assert(doc(target).anchors.has(decodeURIComponent(anchor)), `${file}: ${url}`);
    }
    const source = read(file);
    for (const m of source.matchAll(/\bnpm run\s+(?:--silent\s+)?([\w.:-]+)/g))
      assert(Object.hasOwn(manifest.scripts, m[1]), `${file}: ${m[0]}`);
    for (const m of source.matchAll(/\byaat-service\.sh[ \t]+([\w-]+)/g))
      assert(commands.has(m[1]), `${file}: ${m[0]}`);
  }
}

function checkImportLayers(
  root: string,
  layers: readonly (readonly string[])[],
  rootOwner: string,
) {
  const sources = globSync("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", { cwd: root });
  const files = new Set(sources.map((file) => resolve(root, file)));
  const done = new Set<string>();
  const active = new Set<string>();
  const owner = (file: string) =>
    dirname(file) === root ? rootOwner : relative(root, file).split(sep)[0];
  const level = (file: string) => layers.findIndex((layer) => layer.includes(owner(file)));
  function visit(file: string) {
    if (done.has(file)) return;
    if (active.has(file))
      throw Error("Import cycle: " + [...active, file].map((f) => relative(root, f)).join(" -> "));
    active.add(file);
    const rank = level(file);
    if (rank < 0) throw Error("Unknown subsystem: " + file);
    for (const specifier of importSpecifiers(file, readFileSync(file, "utf8"))) {
      const dep = resolveSource(file, specifier);
      if (!dep) continue;
      boundaries.add(file, dep);
      if (!files.has(dep)) continue;
      if (owner(file) !== owner(dep) && level(dep) >= rank) throw Error(file + " imports " + dep);
      visit(dep);
    }
    active.delete(file);
    done.add(file);
  }
  files.forEach(visit);
}

function checkServiceLayers() {
  checkImportLayers(
    resolve(REPO_ROOT, "service/src"),
    [
      ["quota", "storage"],
      ["repo", "config", "acp-proxy", "acp-provider"],
      ["session"],
      ["workspace"],
      ["project", "usage", "push", "memory"],
      ["server"],
      ["<entry>"],
    ],
    "<entry>",
  );
}

function checkWebviewLayers() {
  checkImportLayers(
    resolve(REPO_ROOT, "webview/src"),
    [
      ["domain", "ui"],
      ["dev"],
      ["state"],
      ["viewport", "workspace", "media"],
      ["chat", "composer", "usage"],
      ["documents"],
      ["panels"],
      ["project", "memory"],
      ["sidebar", "palette"],
      ["shell"],
    ],
    "shell",
  );
}

function readExportedStringArrays(file: string, names: readonly string[]) {
  const path = resolve(REPO_ROOT, file);
  const lists = new Map<string, string[]>();
  for (const node of parseSource(path, readFileSync(path, "utf8")).program.body) {
    if (node.type !== "ExportNamedDeclaration" || node.declaration?.type !== "VariableDeclaration")
      continue;
    for (const decl of node.declaration.declarations) {
      if (decl.id.type !== "Identifier" || !names.includes(decl.id.name) || !decl.init) continue;
      const init = decl.init.type === "TSAsExpression" ? decl.init.expression : decl.init;
      assert.equal(init.type, "ArrayExpression", `${file}: ${decl.id.name} must be an array`);
      const items: string[] = [];
      for (const el of init.elements) {
        assert(el?.type === "Literal" && typeof el.value === "string", `${file}: ${decl.id.name}`);
        items.push(el.value);
      }
      lists.set(decl.id.name, items);
    }
  }
  return names.map((name) => {
    const items = lists.get(name);
    assert(items?.length, `${file}: missing exported ${name}`);
    return items;
  });
}

function checkTelemetryActions() {
  const [active, legacy] = readExportedStringArrays("shared/telemetry.ts", [
    "ACTIVE_TELEMETRY_ACTIONS",
    "LEGACY_TELEMETRY_ACTIONS",
  ]);
  const all = [...active, ...legacy];
  assert.equal(new Set(all).size, all.length, "Duplicate telemetry action");
  const cwd = resolve(REPO_ROOT, "webview/src");
  const references = new Set<string>();
  for (const file of globSync("**/*.{ts,tsx}", { cwd })) {
    // The delegated click allowlist is not itself a producer.
    if (file === join("ui", "telemetryEvents.ts")) continue;
    const source = readFileSync(resolve(cwd, file), "utf8");
    for (const [, action] of source.matchAll(/["'`]([a-z_]+\.[a-z_]+)["'`]/g))
      references.add(action);
    if (source.includes("`panel.${id}`")) {
      references.add("panel.files");
      references.add("panel.stats");
    }
  }
  for (const action of active) {
    assert(
      references.has(action),
      `No webview producer for ${action}: remove it or move it to LEGACY_TELEMETRY_ACTIONS`,
    );
  }
}

function checkFontAssets() {
  const families: readonly [string, readonly string[]][] = [
    [
      "jetbrains-mono",
      [
        "regular",
        "medium",
        "semibold",
        "bold",
        "italic",
        "medium-italic",
        "semibold-italic",
        "bold-italic",
      ],
    ],
    ["noto-sans-sc-mono", ["regular", "medium", "semibold", "bold", "italic"]],
  ];
  for (const [family, faces] of families) {
    for (const face of faces) {
      const folder = resolve(REPO_ROOT, "webview/src/fonts", family, face);
      const css = readFileSync(resolve(folder, "result.css"), "utf8");
      const slices = [...css.matchAll(/url\(\s*["']?([^"')]+?\.woff2)["']?\s*\)/gi)];
      assert(slices.length, `No .woff2 slices referenced by ${family}/${face}/result.css`);
      for (const [, slice] of slices) {
        assert(
          statSync(resolve(folder, slice), { throwIfNoEntry: false })?.isFile(),
          `${family}/${face}: ${slice}`,
        );
      }
    }
  }
}

const boundaries = new ImportBoundaries(REPO_ROOT);
checkGuides();
checkImportLayers(resolve(REPO_ROOT, "shared"), [["shared"]], "shared");
checkServiceLayers();
checkWebviewLayers();
boundaries.check();
checkTelemetryActions();
checkFontAssets();
checkUiContracts(REPO_ROOT);
