import * as path from "path";
import { realpathSync } from "node:fs";
import { refreshUsage } from "./usage/service";
import { Server } from "./server/server";
import { doctor } from "./server/doctor";
import { resolveInstanceDir, yaatLayout } from "./storage/layout";
import { formatReport } from "./server/diagnostics";

const port = parseInt(process.env.AGENT_TEAM_PORT ?? "9800", 10);
const baseDir = resolveInstanceDir(process.env.AGENT_TEAM_BASE_DIR);
const layoutContext = {
  installedRepoDir: process.env.AGENT_TEAM_INSTALLED_REPO,
};
const webDir = process.env.AGENT_TEAM_WEB_DIR ?? path.join(__dirname, "webview");

if (
  process.argv[2] === "--doctor" &&
  (process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === "--json"))
) {
  const { report, ok } = doctor(baseDir, layoutContext);
  console.log(
    process.argv[3] === "--json" ? JSON.stringify(report, null, 2) : formatReport(report),
  );
  process.exitCode = ok ? 0 : 1;
} else if (process.argv.length > 2) {
  console.error("Usage: node dist/server.js [--doctor [--json]]");
  process.exitCode = 2;
} else {
  try {
    serve();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

function serve() {
  const installedRepoDir = process.env.AGENT_TEAM_INSTALLED_REPO;
  const label = process.env.YAAT_SERVICE_LABEL;
  const generation = realpathSync(__dirname);
  const legacy = installedRepoDir && generation === path.join(installedRepoDir, "dist");
  const checkoutLayout = installedRepoDir
    ? yaatLayout(resolveInstanceDir(undefined, installedRepoDir))
    : undefined;
  const staged = checkoutLayout && path.dirname(generation) === checkoutLayout.releasesDir;
  const target =
    installedRepoDir && label && (staged || (legacy && !process.env.AGENT_TEAM_WEB_DIR))
      ? {
          installedRepoDir,
          label,
          port,
          baseDir,
          releaseId: staged ? path.basename(generation) : "legacy",
        }
      : undefined;
  const server = new Server(
    port,
    baseDir,
    staged ? path.join(generation, "webview") : webDir,
    target,
  );
  void server.controlReady.catch((error: unknown) => {
    void server.listening.then(
      () => console.error("Deploy control unavailable:", error),
      (startupError: unknown) => {
        console.error("Service startup failed:", startupError);
        void shutdown(1);
      },
    );
  });

  const collect = () =>
    void refreshUsage(baseDir).catch(() => console.warn("[usage] ACP reader unavailable"));
  const timer = setInterval(collect, 60_000).unref();
  collect();

  async function shutdown(code = 0): Promise<void> {
    clearInterval(timer);
    await server.close();
    process.exit(code);
  }

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGHUP", () => void shutdown());

  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception, saving state before exit:", err);
    void shutdown(1);
  });

  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled rejection, saving state before exit:", reason);
    void shutdown(1);
  });
}
