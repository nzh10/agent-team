import { diskSpelling, relativeUnder } from "../../service/src/storage/path-identity.ts";
import { execFileSync } from "node:child_process";
import { globSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "./script-paths.mjs";
import { importSpecifiers, resolveSource } from "./source-syntax.ts";
import { ciOnlyFiles, fastFiles, offlinePiJourneys } from "./test-tiers.mjs";

const browser = (name) => `webview/tests/browser/${name}.browser.test.tsx`;
const e2e = (name) => `service/tests/e2e/${name}.test.ts`;
const demo = e2e("demo-browser");
const codexSetup = browser("codex-setup");
const voiceInput = browser("voice-input");
const uiBuilds = browser("ui-builds");
const markdownImages = e2e("journey-markdown-images");
const boardFiles = e2e("journey-board-files");
const pageLoading = e2e("journey-page-loading");
const telemetryBrowser = e2e("telemetry-browser");

// App and WorkspaceView are graph cut points. Map the exercised shared chrome,
// not every test that happens to mount App and not every leaf inside a panel.
export const sharedShell = {
  "page loading": [
    /^webview\/src\/(workspace\/(LazyOverlay|DialogFrame)|shell\/(PageFallback|WorkspaceModalsHost|SidebarPane)|palette\/(PaletteHost|CommandPalette))\.tsx$/,
    pageLoading,
  ],
  "panel shell": [
    /^webview\/src\/panels\/(SidePanel\.tsx|panel-shell\.css|Rail\.tsx|useWorkspacePanels\.ts)$/,
    codexSetup,
    demo,
    markdownImages,
    telemetryBrowser,
  ],
  "dialog shell": [
    /^webview\/src\/(workspace\/(DialogFrame\.tsx|dialogs\.css)|shell\/WorkspaceModalsHost\.tsx)$/,
    codexSetup,
    demo,
    markdownImages,
    telemetryBrowser,
  ],
  "overlay shell": [
    /^webview\/src\/ui\/(selectionOverlay|useExitMotion)\.ts$/,
    codexSetup,
    voiceInput,
    demo,
    markdownImages,
    e2e("journey-ui-preview"),
  ],
};

// Black-box coverage across bundles, HTTP, sockets and the global CSS entry.
// Match every applicable row. Keep file names explicit so renames fail the contract test.
export const domains = {
  sidebar: [
    /\/sidebar\/|SidebarPane|\/quota\/|\/workspace\/attention\.tsx|\/palette\/CommandPalette\.tsx/,
    browser("work-attention"),
    browser("review-controls"),
    browser("sidebar-project-actions"),
    demo,
    telemetryBrowser,
  ],
  archive: [/archive|project\/(manager|store)|workspace\/state/i, demo],
  workspace: [/\/workspace\/|workspace-hub/, demo],
  composer: [/\/composer\//, voiceInput, "webview/tests/voice-input.test.tsx"],
  voice: [
    /voice/i,
    voiceInput,
    "webview/tests/voice-input.test.tsx",
    "service/tests/unit/voice.test.ts",
  ],
  selection: [
    /selection|select|annotation|region|capture|penTools|textInk/i,
    "webview/tests/multi-select.test.tsx",
    e2e("journey-memory"),
  ],
  board: [
    /\/project\//,
    browser("board-page"),
    browser("review-report"),
    demo,
    markdownImages,
    boardFiles,
    pageLoading,
  ],
  usage: [/usage/i, "service/tests/unit/usage-sqlite-snapshot.test.ts", pageLoading],
  memory: [
    /\/memory\//i,
    "service/tests/unit/memory-store.test.ts",
    "webview/tests/memory-panel.test.tsx",
    browser("reply-context-memory"),
    e2e("journey-memory"),
  ],
  reader: [
    /\/(chat|viewport|documents|media)\/|history|transcript|\/RawTextPanel\.tsx$/i,
    browser("chat-step-skip"),
    browser("perf-degrade"),
    browser("review-report"),
    markdownImages,
    boardFiles,
    e2e("journey-mermaid"),
    telemetryBrowser,
  ],
  diff: [/\/(panels|repo)\//, browser("webshell"), demo, markdownImages, boardFiles],
  push: [/push/i, browser("sidebar-project-actions"), "service/tests/unit/web-push.test.ts"],
  acp: [
    /acp[-/]/,
    "service/tests/unit/acp-provider.test.ts",
    "service/tests/unit/agy-bridge.test.ts",
    e2e("pi-extension"),
  ],
  pi: [/session\/pi[.-]|subagent/i, e2e("pi-extension")],
  codex: [/codex/i, codexSetup, "service/tests/unit/codex-session.test.ts"],
  deploy: [
    /deploy|preview|builds/i,
    uiBuilds,
    e2e("journey-ui-preview"),
    "service/tests/unit/deploy.test.ts",
  ],
  http: [
    /server\/(http|auth|browser-bridge)/,
    e2e("browser-bridge"),
    telemetryBrowser,
    demo,
    e2e("journey-ui-preview"),
    markdownImages,
    boardFiles,
  ],
  queue: [/queue|delivery|dispatcher|stopControl/i, demo, "webview/tests/queue-journey.test.tsx"],
  aside: [/aside/i, "webview/tests/aside.test.tsx", "service/tests/unit/aside.test.ts"],
};

const slash = (file) => file.replaceAll("\\", "/");
const local = (file) => slash(relative(REPO_ROOT, file));
const glob = (patterns) => globSync(patterns, { cwd: REPO_ROOT }).map(slash).sort();
const offline = new Set(offlinePiJourneys.map((file) => "service/" + file));

export function suite(file) {
  if (/^scripts\/dev\/[^/]+\.test\.(ts|mjs)$/.test(file)) return "tooling";
  if (/^service\/tests\/e2e\/.*\.test\.ts$/.test(file)) return "e2e";
  if (/^service\/tests\/(?!e2e\/).*\.test\.(ts|mjs)$/.test(file)) return "service";
  if (/^webview\/tests\/browser\/.*\.browser\.test\.tsx?$/.test(file)) return "browser";
  if (/^webview\/tests\/(?!browser\/).*\.test\.tsx?$/.test(file)) return "webview";
}

const roots =
  /^(service\/src\/(server\/server|index)\.ts|webview\/src\/(App\.tsx|main\.tsx|shell\/WorkspaceView\.tsx|styles\.css|shell\.css|ui\/(base|controls)\.css))$/;
const source = /^(service|webview)\/src\/[^/]+\//;
const wire =
  /\/(server\/(ws-router|ws-hub|transcript-wire)|state\/(clientStore|serverClient|wsTransport))\.ts$/;

function reverseImports() {
  const graph = new Map();
  for (const file of glob([
    "{service,webview}/{src,tests}/**/*.{ts,tsx,js,mjs}",
    "shared/**/*.ts",
    "scripts/dev/**/*.{ts,mjs}",
  ])) {
    const absolute = resolve(REPO_ROOT, file);
    for (const spec of importSpecifiers(absolute, readFileSync(absolute, "utf8"))) {
      const name = spec.split("?")[0];
      const dep = name.endsWith(".css")
        ? resolve(dirname(absolute), name)
        : resolveSource(absolute, name);
      if (!dep) continue;
      const key = local(dep);
      if (!graph.has(key)) graph.set(key, new Set());
      graph.get(key).add(file);
    }
  }
  return graph;
}

function consumers(graph, file, stopAtShell) {
  const seen = new Set([file]);
  for (const dep of seen) {
    if (stopAtShell && roots.test(dep)) continue;
    for (const parent of graph.get(dep) ?? []) seen.add(parent);
  }
  return seen;
}

// Units have one primary tag. Explicit domain mappings can add secondary tags.
const owners = {
  sidebar: /^(sidebar-|palette-|quota|oauth-quota|gemini-|pwa|debugSnapshot)/,
  archive: /^(history|server-history|workspace-backup|summary)/,
  workspace:
    /^(workspace-(?!backup)|server$|state|ws-router|ws-two-phase-init|client-store|recovery-|context-clear|lifecycle-|task|schedule-(?:store|tool)$|select$|components|dialog-|questions$|lazy-|ui$|agents-|add-agent|panel-actions|network-)/,
  composer: /^(composer-|ime|attachment-)/,
  voice: /^voice/,
  selection: /^(multi-select|copy)/,
  board: /^(board-|issues|objectives|notes-|projects|project-|cross-project|server-projects)/,
  usage: /^(usage|telemetry)/,
  memory: /^memory-/,
  reader:
    /^(chat-|markdown|diagram-|viewport|view-image|replayFixture|questions-card|steps-card|turn-footer|transcript-retention-preload|graceful-loading)/,
  diff: /^(diff|git|dirs|files-panel|filesystem-)/,
  push: /^web-push$/,
  acp: /^(acp-|agy-|ccpa-|strip-restart-notice$)/,
  pi: /^(pi-(?!delivery)|local-pi|subagent-|sentinel)/,
  codex: /^(codex-|presets|model-discovery)/,
  deploy: /^(deploy|web-build|previews|system|runtime-|apfs-|compatibility)/,
  http: /^(http|html-preview)/,
  queue: /^(queue-|pi-delivery)/,
  aside: /^aside/,
  tooling: /^(capture-|import-boundaries|test-|corpus-|verify-ci$)/,
};

export const slowTags = Object.keys(owners);

function testFiles() {
  return glob([
    "{service,webview}/tests/**/*.test.{ts,tsx,mjs}",
    "scripts/dev/*.test.{ts,mjs}",
  ]).filter(suite);
}

export function planSlow(tags, { ciOnly = ciOnlyFiles } = {}) {
  if (!tags.length || tags.some((tag) => !slowTags.includes(tag)))
    throw Error(`Specify Slow tags explicitly. Available tags: ${slowTags.join(", ")}`);
  const fast = new Set(
    glob(
      Object.entries(fastFiles).flatMap(([workspace, patterns]) =>
        patterns.map((pattern) => workspace + "/" + pattern),
      ),
    ),
  );
  const localExclusions = new Set([...offline, ...ciOnly]);
  const selected = [];
  let skipped = 0;
  for (const file of testFiles()) {
    if (localExclusions.has(file)) continue;
    if (fast.has(file)) {
      skipped++;
      continue;
    }
    const name = file.split("/").at(-1).split(".test.")[0];
    const journey = ["browser", "e2e"].includes(suite(file));
    const primary = journey ? [] : slowTags.filter((tag) => owners[tag].test(name));
    const matches = slowTags.filter((tag) => primary.includes(tag) || domains[tag]?.includes(file));
    if (!matches.length || (!journey && primary.length !== 1))
      throw Error(`Expected Slow ownership for ${file}, got [${matches}]`);
    const reasons = matches.filter((tag) => tags.includes(tag));
    if (reasons.length) selected.push({ file, suite: suite(file), reasons });
    else skipped++;
  }
  return { mode: "slow", tags, selected, skipped, reasons: [] };
}

export const isIgnoredDoc = (file) => /^(docs\/|\.agents\/.*\.md$|[^/]+\.md$)/.test(file);

export function planImpact(changed, { ciOnly = ciOnlyFiles } = {}) {
  const files = [...new Set(changed)].sort();
  const tests = testFiles();
  const ciOnlySet = new Set(ciOnly);
  const localExclusions = new Set([...offline, ...ciOnly]);
  const selected = new Map();
  const reasons = [];
  const removed = [];
  const add = (test, reason) => {
    if (!selected.has(test)) selected.set(test, []);
    selected.get(test).push(reason);
  };
  const production = [];
  for (const file of files) {
    if (suite(file)) {
      if (tests.includes(file)) add(file, "changed test");
      else removed.push(file);
    } else if (isIgnoredDoc(file)) continue;
    else if (
      !source.test(file) ||
      roots.test(file) ||
      wire.test(file) ||
      !statSync(resolve(REPO_ROOT, file), { throwIfNoEntry: false })?.isFile()
    )
      reasons.push(`full: global, unsupported or missing input: ${file}`);
    else production.push(file);
  }
  if (new Set(production.map((file) => file.split("/").slice(0, 3).join("/"))).size >= 4)
    reasons.push(`full: four or more subsystems: ${production.join(", ")}`);
  if (production.length && !reasons.length) {
    const graph = reverseImports();
    for (const file of production) {
      const direct = consumers(graph, file, true);
      const sources = [...direct].filter((dep) => source.test(dep));
      const matches = [...Object.entries(domains), ...Object.entries(sharedShell)].filter(
        ([, [pattern]]) => sources.some((dep) => pattern.test(dep)),
      );
      for (const [tag, [, ...targets]] of matches)
        for (const target of targets) {
          if (!tests.includes(target)) throw Error(`Missing ${tag} test: ${target}`);
          if (!localExclusions.has(target)) add(target, `${tag}: ${file}`);
        }
      const all = consumers(graph, file, false);
      // A journey booting Server or App does not exercise every route or panel.
      // For mapped modules only, tags own that edge. Keep all unit dependencies.
      const journeys = matches.length ? direct : all;
      let covered = matches.length > 0;
      for (const test of tests) {
        const imports = ["browser", "e2e"].includes(suite(test)) ? journeys : all;
        if (imports.has(test)) {
          if (!localExclusions.has(test)) add(test, `imports: ${file}`);
          covered = true;
        }
      }
      if (!covered) reasons.push(`full: no known coverage: ${file}`);
    }
  }
  const notes = [...reasons, ...removed.map((file) => `removed test: ${file}`)];
  const exact = (file) => ({ file, suite: suite(file), reasons: selected.get(file) });
  if (reasons.length) {
    const slow = planSlow(slowTags, { ciOnly });
    const explicit = files.filter((file) => ciOnlySet.has(file) && selected.has(file)).map(exact);
    return {
      ...slow,
      mode: "full",
      files,
      reasons: notes,
      explicit,
      selected: [...slow.selected, ...explicit],
    };
  }
  return {
    mode: "targeted",
    files,
    reasons: notes,
    selected: tests.filter((file) => selected.has(file)).map(exact),
    skipped: tests.filter((file) => !selected.has(file) && !localExclusions.has(file)).length,
  };
}

export function impactArgs(args, slow = false, tiers) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      files: { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const git = (...flags) =>
    execFileSync("git", flags, { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  const dryRun = values.json || values["dry-run"];
  if (slow) {
    if (values.files) throw Error("Use test:impact for exact files.");
    return { plan: planSlow([...new Set(positionals)], tiers), json: values.json, dryRun };
  }
  let files;
  if (values.files) {
    if (!positionals.length) throw Error("--files needs at least one file");
    files = positionals.map((arg) => {
      const absolute = diskSpelling(resolve(REPO_ROOT, slash(arg)));
      const file = relativeUnder(REPO_ROOT, absolute);
      if (
        file === undefined ||
        (!dryRun && !statSync(absolute, { throwIfNoEntry: false })?.isFile())
      )
        throw Error(`Expected a repository file: ${arg}`);
      return slash(file);
    });
  } else {
    if (positionals.length > 1) throw Error("Use one Git base or --files <paths>");
    files = [
      ...git(
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        "--end-of-options",
        positionals[0] ?? "HEAD",
        "--",
      ),
      ...git("ls-files", "--others", "--exclude-standard", "-z"),
    ];
  }
  return { plan: planImpact(files, tiers), json: values.json, dryRun };
}
