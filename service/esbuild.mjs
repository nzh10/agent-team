import * as fs from "node:fs";
import * as path from "node:path";
import esbuild from "esbuild";
import { bundlePreview, previewProgramModule } from "../scripts/preview-program.ts";

const watch = process.argv.includes("--watch");
const outdir = path.resolve(process.env.YAAT_BUILD_OUT_DIR ?? "../dist");
const built = new Set();

// An instance's releases need not be under the checkout. Stage the native runtime
// beside server.js, without build intermediates, sources or other platforms.
function stagePty() {
  const root = path.resolve(import.meta.dirname, "../node_modules/node-pty");
  const target = path.join(outdir, "node_modules/node-pty");
  const native = [
    "build/Release",
    "build/Debug",
    `prebuilds/${process.platform}-${process.arch}`,
  ].find((dir) => fs.existsSync(path.join(root, dir, "pty.node")));
  if (
    !native ||
    (process.platform === "darwin" && !fs.existsSync(path.join(root, native, "spawn-helper")))
  ) {
    console.warn("WebShell unavailable: no node-pty binary for this platform");
    return;
  }
  for (const name of ["package.json", "LICENSE", "lib", native])
    fs.cpSync(path.join(root, name), path.join(target, name), {
      recursive: true,
      filter: (src) => !/\.(map|pdb|test\.js)$/.test(src) && !src.endsWith("obj.target"),
    });
  if (process.platform === "darwin") fs.chmodSync(path.join(target, native, "spawn-helper"), 0o755);
}

// Stage only the current platform/arch native binding for onnxruntime-node plus
// onnxruntime-common CJS runtime so external YAAT_BUILD_OUT_DIR bundles run
// memory-embed-worker.js without copying other platforms' binaries.
function stageOnnxRuntime() {
  const ortRoot = path.resolve(import.meta.dirname, "../node_modules/onnxruntime-node");
  const commonRoot = path.resolve(import.meta.dirname, "../node_modules/onnxruntime-common");
  const platformBin = path.join("bin", "napi-v6", process.platform, process.arch);
  const bindingFile = path.join(ortRoot, platformBin, "onnxruntime_binding.node");
  if (!fs.existsSync(bindingFile) || !fs.existsSync(commonRoot)) {
    console.warn("Local ONNX embeddings unavailable: no onnxruntime-node binary for this platform");
    return;
  }
  const ortTarget = path.join(outdir, "node_modules/onnxruntime-node");
  const commonTarget = path.join(outdir, "node_modules/onnxruntime-common");
  const runtimeFilter = (src) => !/\.(map|pdb|d\.ts|tsbuildinfo)$/.test(src);
  for (const name of ["package.json", "dist", platformBin]) {
    const src = path.join(ortRoot, name);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(ortTarget, name), { recursive: true, filter: runtimeFilter });
  }
  for (const name of ["package.json", "dist/cjs"]) {
    const src = path.join(commonRoot, name);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(commonTarget, name), { recursive: true, filter: runtimeFilter });
  }
}

const releaseMarker = (name) => ({
  name: "release-marker",
  setup(build) {
    build.onEnd(({ errors }) => {
      if (errors.length) built.delete(name);
      else built.add(name);
      if (name === "server" && !errors.length) {
        stagePty();
        stageOnnxRuntime();
        for (const file of ["browser-bridge.mjs", "yaat-browser.mjs"])
          fs.copyFileSync(
            path.resolve(import.meta.dirname, "../scripts", file),
            path.join(outdir, file),
          );
        fs.copyFileSync(
          path.resolve(import.meta.dirname, "data/pricing.toml"),
          path.join(outdir, "pricing.toml"),
        );
      }
      // Both the server and standalone ESM bundles must be present.
      if (built.size === 3) {
        fs.writeFileSync(path.join(outdir, "ui-release-v1"), "");
        fs.writeFileSync(path.join(outdir, "instance-layout-v1"), "");
      }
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

// The server bundle only needs session-manager projection helpers from
// @earendil-works/pi-coding-agent; resolving the subpath keeps CJS bundles self-contained (~30 KB
// instead of pulling the 9 MB CLI/TUI/provider barrel).
const piSessionManagerOnly = {
  name: "pi-session-manager-only",
  setup(build) {
    const target = resolvePiSessionManager();
    build.onResolve({ filter: /^@earendil-works\/pi-coding-agent$/ }, () => ({ path: target }));
  },
};

const previewProgram = {
  name: "preview-program",
  setup(build) {
    build.onLoad({ filter: previewProgramModule }, () => {
      const { source, inputs } = bundlePreview(path.resolve(import.meta.dirname, ".."));
      return { contents: source, loader: "text", watchFiles: inputs };
    });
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
    external: ["node-pty", "onnxruntime-node"],
    // Background workers run in worker threads beside server.js.
    entryPoints: {
      server: "src/index.ts",
      "usage-worker": "src/usage/worker.ts",
      "history-worker": "src/workspace/history-worker.ts",
      "memory-embed-worker": "src/memory/embed-worker.ts",
    },
    banner: {
      js: 'var __yaat_import_meta_url = require("node:url").pathToFileURL(__filename).href;',
    },
    define: { "import.meta.url": "__yaat_import_meta_url" },
    plugins: [piSessionManagerOnly, previewProgram, releaseMarker("server")],
  },
  {
    ...common,
    entryPoints: {
      "pi-deepseek-web": "src/session/pi-deepseek-web.ts",
      "managed-agents/researcher": "src/session/managed-agents/researcher.md",
      "managed-agents/evidence-auditor": "src/session/managed-agents/evidence-auditor.md",
      "pi-bash-timeout": "src/session/pi-bash-timeout.ts",
      "pi-compact-low": "src/session/pi-compact-low.ts",
      "pi-transient-retry": "src/session/pi-transient-retry.ts",
      "pi-antigravity-acp-sdk": "src/acp-provider/sdk.ts",
      "agy-acp-supervisor": "src/acp-provider/acp/supervisor.mjs",
      "agy-mcp-stdio": "src/acp-provider/mcp/stdio.ts",
      "agy-hook": "src/acp-provider/acp/hook.ts",
    },
    format: "esm",
    external: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
    outExtension: { ".js": ".mjs" },
    loader: { ".md": "copy" },
    plugins: [releaseMarker("helpers")],
  },
  {
    ...common,
    entryPoints: {
      "pi-extension": "src/session/pi-extension.ts",
      "pi-antigravity-acp": "src/acp-provider/extension.ts",
    },
    format: "esm",
    outExtension: { ".js": ".mjs" },
    // Pi supplies TypeBox. Keep the source-only SDK fallback out of jiti's input.
    external: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox", "./sdk"],
    minifyWhitespace: true,
    plugins: [releaseMarker("pi-extensions")],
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
