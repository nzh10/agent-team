import * as fs from "node:fs";
import * as path from "node:path";
import esbuild from "esbuild";

const watch = process.argv.includes("--watch");
const outdir = path.resolve(process.env.YAAT_BUILD_OUT_DIR ?? "../dist");
const built = new Set();
const releaseMarker = (name) => ({
  name: "release-marker",
  setup(build) {
    build.onEnd(({ errors }) => {
      if (errors.length) built.delete(name);
      else built.add(name);
      // Both the server and standalone ESM bundles must be present.
      if (built.size === 3) fs.writeFileSync(path.join(outdir, "instance-layout-v1"), "");
    });
  },
});

const resolvePiSessionManager = () => {
  let dir = import.meta.dirname;
  while (true) {
    const candidate = path.join(
      dir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "core",
      "session-manager.js",
    );
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir)
      throw new Error("Unable to locate @earendil-works/pi-coding-agent session-manager.js");
    dir = parent;
  }
};

// Server and context-worker bundles only need session-manager projection helpers from
// @earendil-works/pi-coding-agent; resolving the subpath keeps CJS bundles self-contained (~30 KB
// instead of pulling the 9 MB CLI/TUI/provider barrel).
const piSessionManagerOnly = {
  name: "pi-session-manager-only",
  setup(build) {
    const target = resolvePiSessionManager();
    build.onResolve({ filter: /^@earendil-works\/pi-coding-agent$/ }, () => ({ path: target }));
  },
};

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node26",
  sourcemap: true,
  outdir,
};
const builds = [
  {
    ...common,
    // The search index runs in a worker thread (history-service.ts).
    entryPoints: {
      server: "src/index.ts",
      "usage-worker": "src/usage/worker.ts",
      "context-worker": "src/usage/context-worker.ts",
      "history-worker": "src/workspace/history-worker.ts",
    },
    banner: {
      js: 'var __yaat_import_meta_url = require("node:url").pathToFileURL(__filename).href;',
    },
    define: { "import.meta.url": "__yaat_import_meta_url" },
    plugins: [piSessionManagerOnly, releaseMarker("server")],
  },
  {
    ...common,
    entryPoints: {
      "pi-extension": "src/session/pi-extension.ts",
      "pi-bash-timeout": "src/session/pi-bash-timeout.ts",
      "pi-transient-retry": "src/session/pi-transient-retry.ts",
      "pi-antigravity-acp-sdk": "src/acp-provider/sdk.ts",
      "agy-acp-supervisor": "src/acp-provider/acp/supervisor.mjs",
      "agy-mcp-stdio": "src/acp-provider/mcp/stdio.ts",
      "agy-hook": "src/acp-provider/acp/hook.ts",
    },
    format: "esm",
    external: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
    outExtension: { ".js": ".mjs" },
    plugins: [releaseMarker("pi-extension")],
  },
  {
    ...common,
    entryPoints: { "pi-antigravity-acp": "src/acp-provider/extension.ts" },
    format: "esm",
    outExtension: { ".js": ".mjs" },
    // Pi supplies TypeBox. Keep the source-only SDK fallback out of jiti's input.
    external: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox", "./sdk"],
    minifyWhitespace: true,
    plugins: [releaseMarker("pi-antigravity-acp")],
  },
];

if (watch) {
  const contexts = await Promise.all(builds.map((build) => esbuild.context(build)));
  await Promise.all(contexts.map((context) => context.watch()));
  console.log("Watching for changes...");
} else {
  const selected = process.argv.includes("--pi-extensions-only") ? builds.slice(1) : builds;
  await Promise.all(selected.map((build) => esbuild.build(build)));
  if (selected === builds) console.log("Server and Pi extensions built.");
}
