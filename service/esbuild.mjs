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
      // The server and both standalone Pi extensions must be present.
      if (built.size === 2) fs.writeFileSync(path.join(outdir, "instance-layout-v1"), "");
    });
  },
});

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
      "ccpa-proxy": "src/acp-proxy/cli.ts",
      "usage-worker": "src/usage/worker.ts",
      "history-worker": "src/workspace/history-worker.ts",
    },
    plugins: [releaseMarker("server")],
  },
  {
    ...common,
    entryPoints: {
      "pi-extension": "src/session/pi-extension.ts",
      "pi-bash-timeout": "src/session/pi-bash-timeout.ts",
      "pi-transient-retry": "src/session/pi-transient-retry.ts",
    },
    format: "esm",
    // Pi's extension loader resolves these against the running host, not the release directory.
    external: ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"],
    outExtension: { ".js": ".mjs" },
    plugins: [releaseMarker("pi-extension")],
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
