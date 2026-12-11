import type { SpawnSyncOptions } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensurePrivateDir } from "../../service/src/storage/layout.ts";
import { parseCli } from "./cli-options.ts";
import { initConfig, inspectInstallConfig } from "./config.ts";
import {
  deployCancel,
  deployCommand,
  deployStatus,
  deployWorker,
  scheduleDeferred,
} from "./deploy.ts";
import { health } from "./health.ts";
import { pathEntry } from "./paths.ts";
import { runtime, writePins } from "./runtime.ts";
import { CommandExit, command, manage, register, showLogs, succeeds, uninstall } from "./unit.ts";
import { usage } from "./usage.ts";
import { CliError, emit, errorMessage } from "./values.ts";

async function main(args: string[]) {
  const repo = realpathSync(dirname(dirname(import.meta.dirname)));
  if (args[0] === "__worker") {
    const p = parseCli(repo, ["worker"]);
    if (p.help) throw new Error("Invalid deploy worker arguments");
    return deployWorker(p.unit, args.slice(1));
  }
  const parsed = parseCli(repo, args);
  if (parsed.help) {
    process.stdout.write(usage);
    if (!parsed.command && !args.some((arg) => arg === "--help" || arg === "-h"))
      process.exitCode = 1;
    return;
  }
  const { unit: u, config, flag, extra, wait, lines } = parsed;
  const { root: base, configFile } = u.instance;
  const action = parsed.command;
  const json = flag("json");
  const done = (fields: Record<string, unknown> = {}) =>
    json ? emit(true, { ok: true, command: action, dryRun: u.dryRun, ...fields }, "") : undefined;
  const stdio: SpawnSyncOptions["stdio"] = !json
    ? "inherit"
    : u.dryRun
      ? "ignore"
      : ["ignore", process.stderr, process.stderr];
  switch (action) {
    case "init-config":
      return done(initConfig(u, config, json));
    case "install-deps": {
      const tools = runtime(repo, base, { npm: true });
      command(
        tools.npm,
        ["install", "--global=false", "--location=project", "--prefix", repo],
        u.dryRun,
        { cwd: repo, env: tools.env, stdio },
      );
      return done();
    }
    case "install": {
      const tools = runtime(repo, base, { pins: false, npm: true, pi: true });
      if (
        !u.dryRun &&
        !succeeds(tools.pi, ["--version"], { env: { ...tools.env, PI_OFFLINE: "1" } })
      )
        throw new Error(`could not run Pi at ${tools.pi}`);
      if (pathEntry(configFile)) {
        inspectInstallConfig(u, config, json);
        if (!u.dryRun) ensurePrivateDir(base);
      } else initConfig(u, config, json);
      if (!flag("no-build"))
        command(tools.npm, ["run", "build"], u.dryRun, { cwd: repo, env: tools.env, stdio });
      if (u.dryRun) {
        if (!json)
          console.log(
            `[dry-run] pin runtime in [runtime] in ${configFile}:\n  node: ${tools.node}\n  npm: ${tools.npm}\n  pi: ${tools.pi}`,
          );
      } else writePins(repo, base, tools, json);
      await register(u, flag("no-start"), json);
      return done({ label: u.label });
    }
    case "start":
    case "stop":
    case "restart":
    case "status":
      return manage(u, action, {}, json);
    case "doctor": {
      if (extra) throw new Error("doctor takes no positional argument");
      if (u.dryRun && json) return done();
      const res = command(
        join(repo, "scripts/start-server.sh"),
        ["--doctor", ...(json ? ["--json"] : [])],
        u.dryRun,
        { env: { ...process.env, AGENT_TEAM_BASE_DIR: base } },
        true,
      );
      if (res) process.exitCode = res;
      return;
    }
    case "logs":
      if (json) throw new Error("--json is not supported with logs");
      return showLogs(u, lines, !flag("no-follow"));
    case "health":
      if (!(await health(u, wait || "0", process.env, json))) process.exitCode = 1;
      return;
    case "deploy":
    case "rollback":
      return deployCommand(u, action, {
        force: flag("force"),
        offline: flag("offline"),
        verify: flag("verify"),
        json,
      });
    case "deploy-deferred":
      return scheduleDeferred(u, parsed.timeout, {
        whenIdle: flag("when-idle"),
        invalidExtra: Boolean(extra || flag("no-build") || flag("verify")),
        json,
      });
    case "deploy-status":
      return deployStatus(u, json);
    case "deploy-cancel":
      return deployCancel(u, extra, json);
    case "uninstall":
      return uninstall(u, json);
    default:
      throw new Error(`unknown command: ${action} (run with --help for usage)`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const json = process.argv.slice(2).includes("--json");
  const msg = errorMessage(error);
  if (error instanceof CommandExit) {
    if (json && msg) emit(true, { ok: false, error: msg }, "", "stdout");
    process.exitCode = error.status;
    return;
  }
  const payload: Record<string, unknown> = { ok: false, error: msg };
  if (error instanceof CliError) {
    payload.code = error.code;
    if (error.nextCommand) payload.nextCommand = error.nextCommand;
  }
  emit(json, payload, `error: ${msg}`, json ? "stdout" : "stderr");
  process.exitCode = 1;
});
