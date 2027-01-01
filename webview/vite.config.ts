import * as fs from "fs";
import * as path from "path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { bundleBudget } from "./vite.budget.ts";
import { elkWorkerAlias } from "./vite.elk.ts";
import { graphvizWasmAsset } from "./vite.graphviz.ts";
import { previewProgram } from "./vite.preview.ts";

const backend = `http://127.0.0.1:${process.env.AGENT_TEAM_PORT || 9800}`;
const outDir = "../dist/webview";

export default defineConfig({
  plugins: [
    react(),
    graphvizWasmAsset(),
    previewProgram(),
    elkWorkerAlias(),
    bundleBudget(),
    {
      name: "styles-after-boot-shell",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(html) {
          // Body stylesheets keep the module's first render styled without blocking
          // the preceding inline boot shell from painting during the CSS downloads.
          const stylesheets: string[] = [];
          const shell = html.replace(/^([ \t]*<link rel="stylesheet"[^>]*>)\n/gm, (_, link) => {
            stylesheets.push(link);
            return "";
          });
          return shell.replace("  </body>", `${stylesheets.join("\n")}\n  </body>`);
        },
      },
    },
    (() => {
      let resolvedOutDir = "";
      return {
        // public/replay.jsonl is a local capture for `npm run dev -- ?replay`
        // (real session transcripts); it must never reach the served bundle.
        name: "drop-replay-log",
        apply: "build" as const,
        configResolved(config: { root: string; build: { outDir: string } }) {
          resolvedOutDir = path.resolve(config.root, config.build.outDir);
        },
        closeBundle() {
          fs.rmSync(path.join(resolvedOutDir, "replay.jsonl"), { force: true });
        },
      };
    })(),
  ],
  base: "./",
  server: {
    host: process.env.YAAT_UI_HOST || "127.0.0.1",
    port: 5173,
    proxy: {
      "^/ws(?:/terminal)?(?:\\?|$)": { target: backend, ws: true },
      "^/api(?:/|$)": backend,
      "^/html-preview/": backend,
      "^/upload(?:\\?|$)": backend,
      "^/uploads/": backend,
      "^/avatars/": backend,
      "^/login(?:\\?|$)": backend,
      "^/debug/snapshot(?:\\?|$)": backend,
    },
  },

  // The KaTeX stylesheet and the renderer rehype-katex bundles must be one
  // version: npm installs a copy per dependent.
  resolve: { dedupe: ["katex"] },
  build: {
    outDir,
    emptyOutDir: true,
    // @mermaid-js/parser's Langium monolith (mermaid#6015); revisit in v13.
    // bundleBudget still enforces 500 kB for every other minified chunk.
    chunkSizeWarningLimit: 700,
    // Inlined, the font's small slices would load with the stylesheet
    // whether a page shows their characters or not.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
    rolldownOptions: {
      output: {
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            // Keep the CJK font rules cacheable across changes to the app stylesheet.
            {
              name: "noto-sans-sc-mono",
              test: /[\\/]fonts[\\/]noto-sans-sc-mono\.css$/,
            },
            // Keep shared routing and transcript rules cacheable across UI-only changes.
            {
              name: "conversation",
              includeDependenciesRecursively: true,
              test: /[\\/]shared[\\/](?:aside|mentions|stream-projection|ws-protocol)\.ts$/,
            },
            {
              name: "react-vendor",
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 1,
            },
            {
              name: "markdown-vendor",
              test: /[\\/]node_modules[\\/](?:react-markdown|remark-(?:parse|rehype|gfm|cjk-friendly)|micromark-extension-gfm|mdast-util-gfm)[\\/]/,
              includeDependenciesRecursively: true,
            },
            {
              name: "syntax-highlight",
              test: /[\\/]node_modules[\\/](?:highlight\.js|lowlight)[\\/]/,
            },
            { name: "mermaid-extras", test: /[\\/]node_modules[\\/](?:marked|roughjs)[\\/]/ },
            // Leave shared Mermaid rendering modules to Rolldown's automatic splitting.
            { name: "mermaid-parser", test: /[\\/]node_modules[\\/]@mermaid-js[\\/]parser[\\/]/ },
          ],
        },
      },
    },
  },
});
