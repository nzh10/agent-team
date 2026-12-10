import { execFile, spawnSync } from "node:child_process";
import { createServer as httpServer } from "node:http";
import { promisify } from "node:util";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "@iarna/toml";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { inventory, modeOf, read, seedFile } from "./helpers/migrate-instance";
import { deploySocket, executable, shellQuote, traceArgs } from "./helpers/deploy-sandbox";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";

const scripts = resolve(__dirname, "../../../scripts");
const unixSuite = describe.skipIf(process.platform === "win32");
const takeCheckoutLock =
  process.platform === "darwin"
    ? `/usr/bin/perl -MFcntl=:flock -e 'open(my $fd, ">&=9") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit 1'`
    : "flock -n 9";
const shellTest = { timeout: 20_000 }; // One test can launch several independent shell commands.
const scriptNames = "package.json setup-prereqs.sh start-server.sh yaat-service.sh".split(" ");
// Only these host utilities are visible; installers and service managers stay stubbed.
const tools =
  "awk basename bash cat chmod date dirname env grep id mkdir mktemp mv printenv readlink rm sed sleep touch uname".split(
    " ",
  );
if (process.platform === "linux") tools.push("flock");

const configAt = (instance = base) => join(instance, "config.toml");
const traces = () => read(trace);
const traceLines = () => traces().trimEnd().split("\n");
const releasesDir = () => join(root, ".yaat/releases");
const deployArgs = (timeout = "600") => ["deploy-deferred", "--when-idle", "--timeout", timeout];
const installFlags = "install --global=false --location=project --prefix";
const deployState = () =>
  JSON.parse(read(join(releasesDir(), "state.json"))) as {
    id: string;
    phase: string;
    mode: string;
  };

function link(target: string, path: string) {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

const alternateRuntime = () => runtime(join(root, "other"), "v28.0.0", "other");
const prependPath = (dir: string) => `${dir}:${bin}`;

function runtime(dir: string, version: string, name: string) {
  const node = executable(
    dir,
    "node",
    `if [[ \${1:-} = --version ]]; then echo ${version}; exit 0; fi
exec ${shellQuote(process.execPath)} "$@"`,
  );
  const npm = executable(
    dir,
    "npm",
    `printf '%s\\n' '${name}-npm' "$@" "$(command -v node)" "$YAAT_PI_BIN" >> "$TRACE"`,
  );
  const pi = executable(dir, "pi", `echo '${name}-pi' >> "$TRACE"; ${traceArgs}`);
  return { node, npm, pi };
}

let scratch: string, root: string, home: string, bin: string, base: string, trace: string;
let env: NodeJS.ProcessEnv;
let nvm: ReturnType<typeof runtime>;

beforeEach(() => {
  if (process.platform === "win32") return;
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "yaat deployment ")));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
  root = join(scratch, "checkout");
  home = join(scratch, "home");
  bin = join(scratch, "bin");
  base = join(home, "service base");
  trace = join(scratch, "trace");
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const name of scriptNames) cpSync(join(scripts, name), join(root, "scripts", name));
  cpSync(join(scripts, "ops"), join(root, "scripts/ops"), { recursive: true });
  for (const name of ["layout.ts", "host-paths.ts"])
    seedFile(
      join(root, "service/src/storage", name),
      read(join(scripts, "../service/src/storage", name)),
    );

  cpSync(join(scripts, "../config.example.toml"), join(root, "config.example.toml"));
  for (const tool of tools) {
    const source = ["/bin", "/usr/bin"].map((dir) => join(dir, tool)).find(existsSync);
    if (!source) throw new Error(`test requires ${tool}`);
    link(source, join(bin, tool));
  }
  executable(bin, "git", "exit 0");
  executable(bin, "curl", 'echo 200; printf "%s\\n" curl >> "$TRACE"');
  nvm = runtime(join(home, ".nvm", "versions", "node", "v26.13.1", "bin"), "v26.13.1", "nvm");
  env = {
    PATH: bin,
    HOME: home,
    TRACE: trace,
    AGENT_TEAM_BASE_DIR: base,
    YAAT_NO_DEFAULT_PATH: "1",
    YAAT_SETUP_OS: "Darwin",
    YAAT_SETUP_ARCH: "arm64",
    YAAT_SERVICE_OS: "Linux",
    YAAT_UID: "1000",
    YAAT_UNIT_DIR: join(scratch, "units"),
    YAAT_PLIST_DIR: join(scratch, "plists"),
    // Forbid accidental calls to the host's managers even where the fake PATH is bypassed.
    YAAT_SYSTEMCTL_BIN: join(bin, "systemctl"),
    YAAT_SYSTEMD_RUN_BIN: join(bin, "systemd-run"),
    YAAT_LAUNCHCTL_BIN: join(bin, "launchctl"),
  };
});

function run(script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = root) {
  return bash(
    'umask 022; exec /bin/bash "$@"',
    [join(root, `scripts/${script}.sh`), ...args],
    extraEnv,
    cwd,
  );
}

function bash(code: string, args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}, cwd = root) {
  const options = { cwd, encoding: "utf8" as const, env: { ...env, ...extraEnv }, timeout: 10000 };
  const result = spawnSync("/bin/bash", ["-c", code, "bash", ...args], options);
  if (result.error) throw result.error;
  return result;
}

function ok(script: string, args: string[], extraEnv?: NodeJS.ProcessEnv, cwd?: string): string {
  const result = run(script, args, extraEnv, cwd);
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout;
}

function expectFailure(result: ReturnType<typeof run>, ...diagnostics: string[]) {
  expect(result.status, result.stdout).toBe(1);
  for (const diagnostic of diagnostics) expect(result.stderr).toContain(diagnostic);
}

function expectContains(text: string, ...parts: string[]) {
  for (const part of parts) expect(text).toContain(part);
}
function expectAbsent(...paths: string[]) {
  for (const path of paths) expect(existsSync(path), path).toBe(false);
}
const installArgs = ["install", "--no-start", "--no-build", "--no-auth"];
const install = (overrides?: NodeJS.ProcessEnv, cwd?: string) =>
  ok("yaat-service", installArgs, overrides, cwd);

function stubBundle(dir = join(root, "dist")) {
  seedFile(join(dir, "instance-layout-v1"), "");
  seedFile(
    join(dir, "server.js"),
    `const env = process.env;
    console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
      base: env.AGENT_TEAM_BASE_DIR, node: env.YAAT_NODE_BIN, npm: env.YAAT_NPM_BIN,
      pi: env.YAAT_PI_BIN, pins: env.YAAT_RUNTIME_PINS }));`,
  );
}

function expectPins(expected: ReturnType<typeof runtime>) {
  expect(parse(read(configAt())).runtime).toEqual(expected);
  expect(modeOf(configAt())).toBe(0o600);
  expectAbsent(join(base, ".yaat-runtime-paths"));
}

function start(args: string[] = [], extraEnv?: NodeJS.ProcessEnv, cwd?: string): unknown {
  return JSON.parse(ok("start-server", args, extraEnv, cwd));
}

function installMigrationDependencies() {
  for (const file of ["config/pricing.ts", "usage/pricing.ts"])
    seedFile(join(root, "service/src", file), read(join(scripts, "../service/src", file)));
  link(join(scripts, "../node_modules"), join(root, "node_modules"));
}

const darwin = { YAAT_SERVICE_OS: "Darwin" };
unixSuite("deployment scripts", shellTest, () => {
  it.each([0, 1])("records launchd bootstrap result %s without restarting", (exit) => {
    ok("yaat-service", [...deployArgs(), "--dry-run"], darwin);
    expectAbsent(join(releasesDir(), "state.json"));
    executable(bin, "launchctl", `${traceArgs}; exit ${exit}`);
    expect(run("yaat-service", deployArgs(), darwin).status).toBe(exit);
    const { id, phase } = deployState();
    const plist = join(releasesDir(), "worker.plist");
    const log = join(base, "logs/deploy", `${id}.log`);
    expect(traceLines()).toEqual(["bootstrap", "gui/1000", plist]);
    expectContains(read(plist), `com.yaat.deploy.${id}`, log, "__worker", base);
    expect([modeOf(dirname(log)), modeOf(log)]).toEqual([0o700, 0o600]);
    expect(phase).toBe(exit ? "failed" : "queued");
  });

  it.skipIf(process.platform !== "linux")("routes systemd logs only to the journal", () => {
    executable(bin, "systemctl", '[ "$*" = "--user show-environment" ]');
    executable(bin, "systemd-run", traceArgs);
    ok("yaat-service", deployArgs());
    const { id } = deployState();
    expect(traceLines()).toEqual(
      expect.arrayContaining([
        `--unit=yaat-deploy-${id}`,
        "--setenv=AGENT_TEAM_BASE_DIR",
        join(root, "scripts/ops/yaat-service.ts"),
        "__worker",
        id,
        "600",
      ]),
    );
    expectAbsent(base);
  });

  it("boots out launchd deploy worker even when worker fails", () => {
    executable(bin, "launchctl", `printf '%s\\n' "$@" >> ${shellQuote(trace)}`);
    ok("yaat-service", deployArgs("10"), darwin);
    const { id } = deployState();
    const xml = read(join(releasesDir(), "worker.plist"));
    expect(xml).toContain("<key>ProcessType</key><string>Interactive</string>");
    const section = (key: string, tag: string) =>
      xml.match(new RegExp(`<key>${key}</key><${tag}>(.*?)</${tag}>`))![1];
    const args = Array.from(
      section("ProgramArguments", "array").matchAll(/<string>(.*?)<\/string>/g),
      (m) => m[1],
    );
    const pEnv = Object.fromEntries(
      Array.from(
        section("EnvironmentVariables", "dict").matchAll(
          /<key>(.*?)<\/key><string>(.*?)<\/string>/g,
        ),
        (m) => [m[1], m[2]],
      ),
    );
    mkdirSync(join(base, "pi-agent-home"), { recursive: true });
    expect(spawnSync(args[0], args.slice(1), { env: { HOME: home, ...pEnv } }).status).toBe(1);
    expect(traces()).toContain(`bootout\ngui/1000/com.yaat.deploy.${id}`);
    expect(traces()).not.toContain("kickstart");
  });

  it("checks required tools and strict Pi auth without invoking installers or leaking auth", () => {
    executable(bin, "node", "echo v24.1.0");
    expect(ok("setup-prereqs", ["--check"])).toContain(nvm.node);
    expect(run("setup-prereqs", ["--check", "--strict"]).status).toBe(1);
    const agent = join(home, ".pi/agent");
    const auth = seedFile(join(agent, "auth.json"), '{"test":{"token":"dummy-auth-token"}}');
    for (const extension of ["pi-subagents", "pi-antigravity-acp-provider"])
      seedFile(join(agent, "npm/node_modules", extension, "package.json"), "{}");
    expect(ok("setup-prereqs", ["--check", "--strict"])).not.toContain("dummy-auth-token");
    expect(read(auth)).toContain("dummy-auth-token");

    rmSync(nvm.npm);
    const missing = run("setup-prereqs", ["--check"]);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("[missing] npm");
    expectAbsent(trace, base);
  });

  it.each(["Linux", "Darwin"])("registers and launches the %s service with private paths", (os) => {
    const linux = os === "Linux";
    const instance = linux ? join(home, ".yaat") : base;
    const opts = linux ? { AGENT_TEAM_BASE_DIR: undefined } : darwin;
    const file = configAt(instance);
    ok("yaat-service", ["init-config", "--dry-run"], opts);
    expectAbsent(instance, trace);
    ok("yaat-service", ["init-config"], opts);
    const cfg = parse(read(file));
    expect(cfg.auth).toHaveProperty("session_secret");
    install(opts);
    expect(parse(read(file))).toEqual({ ...cfg, runtime: nvm });
    expect([modeOf(instance), modeOf(file)]).toEqual([0o700, 0o600]);
    const registration = linux ? "units/agent-team-server.service" : "plists/com.yaat.server.plist";
    const service = read(join(scratch, registration));
    expectContains(service, instance, "scripts/start-server.sh");
    if (linux) expectAbsent(join(instance, "logs"));
    else {
      expect(service).toContain("<key>ProcessType</key><string>Interactive</string>");
      for (const name of ["server.out.log", "server.err.log"]) {
        const log = join(instance, "logs", name);
        expect(service).toContain(log);
        expect([modeOf(dirname(log)), modeOf(log)]).toEqual([0o700, 0o600]);
      }
    }
    expect(traceLines()).toEqual(["nvm-pi", "--version"]);
    stubBundle();
    expect(start([], { ...opts, YAAT_NODE_BIN: "/bad/node" })).toMatchObject({
      ...nvm,
      base: instance,
    });
  });

  it("preserves an existing upgraded config on init-config without overwriting it", () => {
    const file = configAt(base);
    const upgraded = [
      "[projects]",
      'model = "openai-codex/gpt-6.2-astra"',
      'effort = "high"',
      "",
      "[pi]",
      "offline = true",
      "",
    ].join("\n");
    seedFile(file, upgraded);
    const out = JSON.parse(ok("yaat-service", ["init-config", "--json"])) as {
      ok: boolean;
      command: string;
      created: boolean;
    };
    expect(out).toMatchObject({ ok: true, command: "init-config", created: false });
    expect(read(file)).toBe(upgraded);
  });

  it("runs the real typed migration before checking stale pins or legacy state", () => {
    const args = ["--base-dir", base, "--repo-dir", root];
    const override = { PATH: prependPath(dirname(nvm.node)), YAAT_NODE_BIN: "/invalid/pin" };
    const migration = [...args, "migrate-layout", "--check"];
    expectFailure(run("yaat-service", migration, override), "Run npm ci with Node.js 26+");
    installMigrationDependencies();
    seedFile(join(base, "config.toml"), '[auth]\nsession_secret = "keep-private"\n');
    seedFile(join(base, ".yaat-runtime-paths"), "/invalid/node\n/invalid/npm\n/invalid/pi\n");
    seedFile(join(base, "push-vapid.json"), "old VAPID identity");
    const before = inventory(base, "preflight");
    const plan = ok("yaat-service", migration, override);
    expectContains(plan, "state/push/vapid.json", "runtime.node");
    expect(plan).not.toContain("keep-private");
    expect(JSON.parse(ok("yaat-service", [...migration, "--json"], override))).toMatchObject({
      ok: true,
      command: "migrate-layout",
      applied: false,
    });
    expect(inventory(base, "preflight")).toEqual(before);
    rmSync(nvm.node);
    executable(bin, "node", "echo v24.1.0");
    expectFailure(
      run("yaat-service", ["migrate-layout", "--check", ...args]),
      "requires Node.js >= 26",
    );
    expectAbsent(trace, join(root, ".yaat"));
  });

  it.skipIf(process.platform !== "linux")("applies the offline migration via yaat-service", () => {
    installMigrationDependencies();
    const legacy = seedFile(join(base, "push-vapid.json"), "old VAPID identity");
    const flags = ["--base-dir", base, "--repo-dir", root];
    expect(ok("yaat-service", ["migrate-layout", "--apply", ...flags])).toContain(
      "state/push/vapid.json",
    );
    expect(read(join(base, "state/push/vapid.json"))).toBe("old VAPID identity");
    expectAbsent(legacy, trace);
    expect(ok("yaat-service", ["migrate-layout", "--check", ...flags])).toBe(
      "No layout changes needed.\n",
    );
  });

  it("keeps bootstrap install safe without either standard TOML parser", () => {
    const config = '[auth]\npassword = "keep-private"\n[user]\nlanguage = "English"\n';
    const cfg = seedFile(configAt(), config);
    const args = ["install", "--no-build", "--no-start"];
    const output = ok("yaat-service", args, { YAAT_DISABLE_TOMLLIB: "1" });
    expectContains(
      output,
      "binding to 127.0.0.1",
      "Cannot verify [server].restart_command",
      "Cannot verify [user].language",
    );
    expect(output).not.toMatch(/keep-private|language is not set/);
    expect(read(cfg).startsWith(config)).toBe(true);
    expect(parse(read(cfg)).auth).toEqual({ password: "keep-private" });
    expect(read(join(scratch, "units/agent-team-server.service"))).toContain(
      "AGENT_TEAM_HOST=127.0.0.1",
    );
  });

  it("reports missing language and authentication when a standard parser confirms both", () => {
    link(join(scripts, "../node_modules"), join(root, "node_modules"));
    seedFile(configAt(), "[server]\n");
    const args = ["install", "--dry-run", "--no-build", "--no-start"];
    expectContains(ok("yaat-service", args), "No [auth] section", "[user].language is not set");
    seedFile(configAt(), '[user]\nlanguage = "English"\n');
    expect(ok("yaat-service", args)).not.toMatch(
      /language is not set|Cannot verify \[user\]\.language/,
    );
  });

  it("gates mutating service commands on migration, but allows status and stop", () => {
    const legacy = join(base, "pi-agent-home");
    mkdirSync(legacy, { recursive: true });
    for (const args of [installArgs, ["init-config", "--force"], ["doctor"], ["deploy"], ["start"]])
      expectFailure(run("yaat-service", args), `legacy YAAT data at ${legacy}`);
    expectFailure(run("start-server", ["--doctor"]), legacy);
    expectFailure(
      run("yaat-service", ["deploy-deferred", "--when-idle", "--timeout", "10"]),
      legacy,
    );
    expect(readdirSync(base)).toEqual(["pi-agent-home"]);
    expectAbsent(join(root, ".yaat"), trace);
    executable(bin, "systemctl", traceArgs);
    ok("yaat-service", ["status"]);
    ok("yaat-service", ["stop"]);
    expect(traces()).toContain("stop");
  });

  it("keeps the service launcher bounded and accepts pinned-only Node", () => {
    expect(read(join(scripts, "yaat-service.sh")).trimEnd().split("\n").length).toBeLessThanOrEqual(
      150,
    );
    const selected = runtime(join(root, "pinned"), "v26.13.1", "pinned");
    seedFile(
      configAt(),
      `[runtime]\n${Object.entries(selected)
        .map(([name, value]) => `${name} = ${JSON.stringify(value)}`)
        .join("\n")}\n`,
    );
    rmSync(nvm.node);
    ok("yaat-service", ["install-deps"]);
    expect(traceLines()).toEqual([
      "pinned-npm",
      ...installFlags.split(" "),
      root,
      selected.node,
      selected.pi,
    ]);
  });

  it.each(["Linux", "Darwin"])("allows only bounded %s recovery with no Node", (os) => {
    mkdirSync(join(base, "pi-agent-home"), { recursive: true });
    rmSync(nvm.node);
    executable(bin, "node", "echo v24.1.0");
    executable(bin, "systemctl", traceArgs);
    executable(bin, "launchctl", traceArgs);
    const overrides = { YAAT_SERVICE_OS: os };
    const label = os === "Linux" ? "custom.service" : "custom.plist";
    ok("yaat-service", ["--label", label, "status", "--base-dir", base], overrides);
    ok("yaat-service", ["stop", "--label", label], overrides);
    expect(traceLines()).toEqual(
      os === "Linux"
        ? ["--user", "status", label, "--user", "stop", label]
        : ["print", "gui/1000/custom", "print", "gui/1000/custom", "bootout", "gui/1000/custom"],
    );
    const before = traces();
    expect(ok("yaat-service", ["stop", "--dry-run"], overrides)).toContain("[dry-run]");
    expectFailure(
      run("yaat-service", ["stop", "--label", "../unsafe"], overrides),
      "invalid --label",
    );
    expectFailure(run("yaat-service", ["deploy", "--offline"], overrides), "Node.js >= 26");
    expect(traces()).toBe(before);
    expectAbsent(join(root, ".yaat"));
  });

  it.each(["symlinked foreground", "separate installed"])(
    "rejects the %s legacy layout",
    (mode) => {
      const foreground = mode.startsWith("symlinked");
      const args = ["doctor"];
      let legacy = join(root, ".agent-team/releases");
      if (foreground) {
        const alias = join(scratch, "checkout link");
        symlinkSync(root, alias);
        legacy = seedFile(join(root, "config.toml"), "# keep");
        args.splice(0, 1, "init-config", "--base-dir", join(alias, ".yaat"));
      } else mkdirSync(legacy, { recursive: true });
      expectFailure(run("yaat-service", args), legacy, "migrate-layout --check");
      if (foreground) expect(read(legacy)).toBe("# keep");
      expectAbsent(base, trace);
    },
  );

  it("routes offline doctor without config or Pi to a compatible build", () => {
    rmSync(nvm.pi);
    stubBundle();
    const args = ["--doctor", "--json"];
    const report = { args, base, cwd: root, node: nvm.node };
    expect(JSON.parse(ok("yaat-service", ["doctor", "--json"]))).toEqual(report);
    const staged = join(releasesDir(), "gen-fixture");
    stubBundle(staged);
    link("gen-fixture", join(releasesDir(), "current"));
    expect(start(args)).toEqual(report);
    rmSync(join(staged, "instance-layout-v1"));
    expectFailure(run("start-server", args), staged);
    expectAbsent(trace, base);
  });

  it("re-pins TOML without evaluating malformed paths or using dev Pi", () => {
    const old = runtime(join(root, 'résumé\\#" old'), "v26.3.0", "old");
    const pins = (paths: typeof nvm) =>
      Object.entries(paths)
        .map(([key, value]) => `  ${key} = ${JSON.stringify(value)} # keep`)
        .join("\n");
    const toml = (paths: typeof nvm) =>
      `[user]\nname = """\n[runtime]\n"""\n  [ "runtime" ] # comment\n${pins(paths)}\n`;
    const file = seedFile(configAt(), toml(old));
    stubBundle();
    expect(start()).toMatchObject(old);
    install();
    expect(read(file)).toBe(toml(nvm));
    expectPins(nvm);
    const devBin = join(root, "node_modules/.bin");
    link(old.pi, join(devBin, "pi"));
    const dev = { PATH: prependPath(`${devBin}:${dirname(old.node)}`) };
    rmSync(nvm.pi);
    expect(start(["--doctor"], dev)).toMatchObject(nvm);
    expect(run("setup-prereqs", ["--check"], dev).status).toBe(1);
    rmSync(nvm.node);
    expectFailure(run("start-server", ["--doctor"], dev), nvm.node);
    const before = traces();
    seedFile(file, toml({ ...nvm, node: '$(printf evaluated >> "$TRACE")' }));
    expectFailure(run("start-server", ["--doctor"], dev), "invalid runtime pins");
    expect(traces()).toBe(before);
  });

  it("pins fnm before its transient bin disappears", () => {
    const installation = join(home, ".local/share/fnm/node-versions/v26.3.0/installation");
    const fnm = runtime(join(installation, "bin"), "v26.3.0", "fnm");
    const multishell = join(root, "fnm_multishells/transient");
    link(installation, multishell);
    install({ PATH: prependPath(join(multishell, "bin")), FNM_MULTISHELL_PATH: multishell });
    expectPins(fnm);
    rmSync(multishell);
    stubBundle();
    expect(start()).toMatchObject(fnm);
  });

  it("pins a resolved mise shim, not the transient shim itself", () => {
    const data = join(home, "mise data");
    const shim = executable(join(data, "shims"), "node", "exit 19");
    const mise = runtime(join(data, "installs/node/26.3.0/bin"), "v26.3.0", "mise");
    const active = { PATH: prependPath(dirname(shim)), MISE_DATA_DIR: data };
    for (const [target, pins] of [
      [dirname(shim), nvm],
      [dirname(mise.node), mise],
    ] as const) {
      executable(
        bin,
        "mise",
        `[[ $1 = which && "$PWD" == ${shellQuote(root)} ]] || exit 2
printf '%s/%s\\n' ${shellQuote(target)} "$2"`,
      );
      install(active, home);
      expectPins(pins);
    }
  });

  it("uses the selected instance pins without changing instance data", () => {
    const instance = join(home, "selected");
    const args = ["--base-dir", instance];
    const deps = ["install-deps", ...args];
    expect(ok("yaat-service", [...deps, "--dry-run"])).toContain(installFlags);
    expectAbsent(trace, instance);
    ok("yaat-service", [...installArgs, ...args]);
    const before = inventory(instance, "preflight");
    const other = alternateRuntime();
    rmSync(nvm.pi);
    writeFileSync(trace, "");
    const caller = { PATH: prependPath(dirname(other.node)), YAAT_NODE_BIN: other.node };
    ok("yaat-service", deps, caller, home);
    expect(traceLines()).toEqual(["nvm-npm", ...installFlags.split(" "), root, nvm.node, nvm.pi]);
    expect(inventory(instance, "preflight")).toEqual(before);
    expectAbsent(base);
  });

  it("previews without writes and rejects conflicting options before any actions", () => {
    const preview = ok("yaat-service", ["deploy", "--force", "--dry-run", "--verify"]);
    expectContains(preview, "npm run check", "auto-prune");
    for (const command of ["start", "deploy-deferred", "rollback"])
      expectFailure(run("yaat-service", ["--offline", command]), "only supported with deploy");
    expectFailure(run("yaat-service", ["deploy", "--offline", "--no-build"]), "--no-build");
    expectFailure(run("yaat-service", ["deploy", "--force", "--no-build"]), "--no-build");
    expectFailure(run("yaat-service", ["deploy-gc"]), "unknown command");
    expectAbsent(trace, base, join(root, ".yaat"));
  });

  it("holds the checkout lock against concurrent offline deploy", () => {
    const release = (name: string) => join(releasesDir(), name);
    link("gen-keep", release("current"));
    chmodSync(releasesDir(), 0o700);
    const locked = (args: string[]) =>
      bash(
        `chmod 700 .yaat; exec 9>>.yaat/deploy.lock; ${takeCheckoutLock} || exit 9; "$@"; result=$?; exit "$result"`,
        args,
      );
    const busyRes = locked(["scripts/yaat-service.sh", "deploy", "--offline"]);
    expectFailure(busyRes, "Another deploy holds", "deploy --force");
    expect(busyRes.stderr.trimEnd().split("\n").length).toBeLessThanOrEqual(20);
    expect(readlinkSync(release("current"))).toBe("gen-keep");
    expectAbsent(trace, base, release("previous"));
  });

  it.each(["succeeded", "rolled_back"])("verifies end-to-end deploy --force: %s", async (phase) => {
    const rollback = phase === "rolled_back";
    const instance = realpathSync(mkdtempSync("/tmp/yaat-maint-"));
    onTestFinished(() => rmSync(instance, { recursive: true, force: true }));
    const prior = join(releasesDir(), "gen-old");
    mkdirSync(prior, { recursive: true, mode: 0o700 });
    stubBundle(prior);
    seedFile(join(prior, "webview/manifest.webmanifest"), '{"v":"old"}');
    link("gen-old", join(releasesDir(), "current"));
    seedFile(join(releasesDir(), "gen-stale/instance-layout-v1"), "");
    executable(
      dirname(nvm.npm),
      "npm",
      `echo "$*" >> "$TRACE"
echo "noisy npm build stdout"
if [[ \${2:-} == build ]]; then
  cd "$YAAT_BUILD_OUT_DIR"; mkdir -p webview; touch instance-layout-v1 server.js history-worker.js webview/index.html
  printf '{"v":"new"}' > webview/manifest.webmanifest
fi`,
    );
    const bootFile = join(instance, "active-boot.json");
    seedFile(bootFile, JSON.stringify({ pid: 1000, bootId: "boot-0", releaseId: "gen-old" }));
    executable(
      bin,
      "systemctl",
      `if [[ \${2:-} == show ]]; then
  pid=$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' ${shellQuote(bootFile)})
  printf 'ActiveState=active\\nMainPID=%s\\n' "$pid"
  exit 0
fi
echo "$*" >> "$TRACE"
cur=$(readlink ${shellQuote(join(releasesDir(), "current"))})
n=$(($(cat ${shellQuote(join(instance, "boot-seq"))} 2>/dev/null || echo 0) + 1))
echo "$n" > ${shellQuote(join(instance, "boot-seq"))}
printf '{"pid":%d,"bootId":"boot-%d","releaseId":"%s"}' $((1000 + n)) "$n" "$cur" > ${shellQuote(bootFile)}`,
    );
    const readBoot = () =>
      JSON.parse(read(bootFile)) as { pid: number; bootId: string; releaseId: string };
    const http = httpServer((_req, res) => {
      const { releaseId } = readBoot();
      if (rollback && releaseId !== "gen-old") {
        res.statusCode = 500;
        return res.end("bad");
      }
      res.end(read(join(releasesDir(), releaseId, "webview/manifest.webmanifest")));
    });
    const port = await listenOnLoopback(http);
    onTestFinished(() => closeLoopback(http));
    const target = { installedRepoDir: root, baseDir: instance, label: "maint-test", port };
    await deploySocket(instance, () => ({ ...target, ...readBoot(), sealed: false, blockers: {} }));
    const cliArgs = [
      ...["deploy", "--force", "--verify", "--base-dir", instance, "--label", "maint-test"],
      ...["--port", String(port), ...(rollback ? [] : ["--json"])],
    ];
    const runCmd = promisify(execFile)(join(root, "scripts/yaat-service.sh"), cliArgs, {
      cwd: root,
      env: { ...env, PATH: `${dirname(nvm.npm)}:${bin}`, YAAT_DEPLOY_HEALTH_WAIT_SEC: "1" },
      timeout: 12_000,
    });
    if (rollback) await expect(runCmd).rejects.toMatchObject({ code: 1 });
    else
      expect(JSON.parse((await runCmd).stdout)).toMatchObject({ ok: true, mode: "force", phase });
    const st = deployState();
    expect(st).toMatchObject({ mode: "force", phase });
    expect(readlinkSync(join(releasesDir(), "current"))).toBe(
      rollback ? "gen-old" : `gen-${st.id}`,
    );
    if (rollback)
      expectAbsent(join(releasesDir(), "previous"), join(releasesDir(), `gen-${st.id}`));
    else expect(readlinkSync(join(releasesDir(), "previous"))).toBe("gen-old");
    expectAbsent(join(releasesDir(), "gen-stale"));
  });

  it("enforces clean scripts/ layout, zero Node warnings, universal --json, <=20-line human output, and argless status/cancel", () => {
    const repoRoot = resolve(scripts, "..");
    expect(readdirSync(scripts).sort()).toEqual(["dev", "ops", ...scriptNames]);
    for (const rel of [
      "package.json",
      "service/package.json",
      "webview/package.json",
      ".github/workflows/ci.yml",
    ]) {
      for (const m of read(join(repoRoot, rel)).matchAll(/(?:\.\.\/)?(scripts\/[\w./-]+)/g))
        expect(existsSync(join(repoRoot, m[1])), `${rel}: ${m[1]}`).toBe(true);
    }

    const expectHuman = (args: string[]) => {
      const res = run("yaat-service", args);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout.trimEnd().split("\n").length).toBeLessThanOrEqual(20);
      return res.stdout;
    };
    const expectJson = (
      args: string[],
      expected: Record<string, unknown>,
      status = 0,
      extraEnv?: NodeJS.ProcessEnv,
    ) => {
      const res = run("yaat-service", args, extraEnv);
      expect(res.status, res.stderr).toBe(status);
      if (status === 0) expect(res.stderr).toBe("");
      expect(JSON.parse(res.stdout)).toMatchObject(expected);
    };

    const noNodeEnv = { HOME: join(scratch, "no-node-home") };
    expect(expectHuman(["--help"])).not.toContain("deploy-gc");
    expectHuman(["init-config", "--dry-run"]);
    const cases: Array<[string[], Record<string, unknown>, number?, NodeJS.ProcessEnv?]> = [
      [["init-config", "--json"], { ok: true, command: "init-config", created: true }],
      [
        ["install-deps", "--dry-run", "--json"],
        { ok: true, command: "install-deps", dryRun: true },
      ],
      [
        ["install", "--no-start", "--no-build", "--no-auth", "--json"],
        { ok: true, command: "install" },
      ],
      [["logs", "--json"], { ok: false }, 1],
      [
        ["migrate-layout", "--check", "--json"],
        { ok: false, command: "migrate-layout" },
        1,
        noNodeEnv,
      ],
      [["deploy", "--force", "--dry-run", "--json"], { ok: true, dryRun: true }],
      [["rollback", "--dry-run", "--json"], { ok: true, dryRun: true }],
      [
        ["deploy-deferred", "--when-idle", "--timeout", "60", "--dry-run", "--json"],
        { ok: true, dryRun: true },
      ],
      [["deploy-gc", "--json"], { ok: false }, 1],
      [
        ["status", "--json", "--dry-run"],
        { ok: true, command: "status", dryRun: true },
        0,
        noNodeEnv,
      ],
    ];
    for (const c of cases) expectJson(...c);

    const manyWs = Array.from({ length: 12 }, (_, i) => ({
      id: `ws-${i + 1}`,
      title: `Workspace ${i + 1}`,
      reason: "active_turn",
    }));
    seedFile(
      join(releasesDir(), "state.json"),
      JSON.stringify({
        id: "job-wait",
        phase: "waiting",
        mode: "deferred",
        blockers: { workspaces: 12 },
        blockingWorkspaces: manyWs,
        updatedAt: new Date().toISOString(),
      }),
    );
    expectContains(expectHuman(["deploy-status"]), "job-wait", "ws-1", "Workspace 1", "+7 more");
    expectJson(["deploy-status", "--json"], {
      ok: true,
      id: "job-wait",
      phase: "waiting",
      blockingWorkspaces: manyWs,
    });
    expectJson(["deploy-cancel", "--json"], { ok: true, id: "job-wait", cancelled: true });
    expect(read(join(releasesDir(), "cancel"))).toBe("job-wait\n");

    executable(bin, "systemctl", 'printf "ActiveState=active\\nMainPID=4242\\n"');
    expectHuman(["status"]);
    expectJson(["status", "--json"], { ok: true, command: "status", running: true, pid: 4242 });
    expectJson(["health", "--json"], { ok: true, command: "health", statusCode: 200 });
    executable(bin, "systemctl", "exit 4");
    expectJson(["start", "--json"], { ok: false }, 4);
  });
});
