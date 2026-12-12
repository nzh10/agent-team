import { chmodSync, existsSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/config";
import { doctor } from "../../src/server/doctor";
import { formatReport, serviceReport } from "../../src/server/diagnostics";
import { applyRuntimeEnvironment } from "../../src/config/runtime";
import { read, seedFile } from "./helpers/fs-test";
import { testDirectory } from "./helpers/temp-directory";

function base(toml?: string) {
  const dir = testDirectory("yaat-doctor-");
  if (toml !== undefined) seedFile(join(dir, "config.toml"), toml);
  return dir;
}
afterEach(() => vi.unstubAllEnvs());
const redact = (report: ReturnType<typeof serviceReport>) =>
  expect(JSON.stringify(report) + formatReport(report)).not.toContain("supersecret");

it("accepts ACP proxy enabled and upstream_url settings and ignores unknown keys", () => {
  const dir = base(
    '[pi.acp.proxy]\nenabled = false\nupstream_url = "http://[::1]:9876/"\nport = 0\nmax_retries = 1\nunexpected = 0',
  );
  expect(loadConfig(dir).pi.acp?.proxy).toEqual({
    enabled: false,
    upstream_url: "http://[::1]:9876",
  });
});

it.each([
  ["proxy = []", "[pi.acp]", "[pi.acp.proxy] table"],
  ["proxy = 2026-01-01", "[pi.acp]", "[pi.acp.proxy] table"],
  ...[
    ['enabled = "false"', "enabled"],
    ['upstream_url = "https://user:supersecret@example.test"', "upstream_url"],
  ].map(([line, field]) => [line, "[pi.acp.proxy]", field]),
])("rejects ACP proxy setting %s", (line, table, field) => {
  const dir = base(`${table}\n${line}`);
  expect(() => loadConfig(dir)).toThrow(field);
  expect(() => loadConfig(dir)).not.toThrow("supersecret");
});

it.each([undefined, "password = !supersecret", '[server.proxy]\nhttps_proxy = "supersecret"'])(
  "doctor blocks missing or invalid config (%s)",
  (toml) => {
    const dir = base(toml);
    const { ok, report } = doctor(dir);
    const code = toml ? "CONFIG_INVALID" : "CONFIG_MISSING";
    expect(ok).toBe(false);
    expect(report.issues[0]).toMatchObject({
      code,
      stage: "config",
      source: join(dir, "config.toml"),
    });
    expect(formatReport(report)).toContain(report.issues[0].nextStep);
    redact(report);
  },
);

it("reports 1-based TOML syntax error line without leaking source lines", () => {
  const dir = base('[user]\nname = "Ada"\npassword = !supersecret\n');
  const { ok, report } = doctor(dir);
  expect(ok).toBe(false);
  expect(report.issues[0]).toMatchObject({
    code: "CONFIG_INVALID",
    stage: "config",
    value: "invalid TOML at line 3",
  });
  redact(report);
});

it.each([
  ["state/uploads", "UPLOADS_UNAVAILABLE", false],
  ["state/pi-home/antigravity-acp-provider/config.json", "acp_profile_invalid", true],
] as const)("diagnoses %s without replacing it", (path, code, expectedOk) => {
  const sourceText = "[malformed:supersecret";
  const dir = base("");
  const source = seedFile(join(dir, path), sourceText);
  const { ok, report } = doctor(dir);
  expect(ok).toBe(expectedOk);
  expect(report.issues).toContainEqual(expect.objectContaining({ code, source }));
  expect(read(source)).toBe(sourceText);
  redact(report);
});

it("shows policy and binary provenance but redacts credentials", () => {
  const dir = base(
    '[server.proxy]\nhttps_proxy="http://user:supersecret@proxy"\n[pi.acp]\npermissions="auto_edit"\nruntime_updates="notify"',
  );
  const config = loadConfig(dir);
  const env = { PATH: dir, HOME: dir, https_proxy: config.server.proxy?.https_proxy };
  const report = serviceReport(dir, config, undefined, {
    ...env,
    AGY_ACP_BIN: "/absolute/supersecret",
  });
  expect(report.facts).toMatchObject({
    acpPermissions: { value: "auto_edit" },
    acpRuntimeUpdates: { value: "notify" },
    HTTPS_PROXY: { source: "config.toml: server.proxy.https_proxy" },
    acpRuntime: { value: "invalid override (redacted)" },
  });
  redact(report);
});

function seedAcpProvider() {
  const dir = base("[pi]");
  const home = base();
  for (const key of ["HOME", "USERPROFILE"]) vi.stubEnv(key, home);
  const agent = join(home, ".pi/agent");
  const provider = "pi-antigravity-acp-provider";
  const put = (file: string, text: string) => seedFile(join(agent, file), text);
  put(`npm/node_modules/${provider}/extensions/index.ts`, "export {};");
  put("settings.json", JSON.stringify({ packages: [`npm:${provider}`] }));
  return { dir, put, pkg: join(agent, "npm/node_modules", provider) };
}

it("distinguishes ACP auth states without changing local profiles", () => {
  const { dir, put } = seedAcpProvider();
  vi.stubEnv("GEMINI_API_KEY", undefined);
  const auth = (marker: string) => {
    const entry = {
      type: "oauth",
      access: marker,
      refresh: marker,
      expires: Number.MAX_SAFE_INTEGER,
    };
    put("auth.json", JSON.stringify({ "antigravity-acp": entry }));
  };
  const issue = (code: string) => doctor(dir).report.issues.find((fact) => fact.code === code);
  expect(issue("acp_auth_missing")).toBeDefined();
  auth("fake-marker");
  expect(issue("acp_auth_mismatch")?.nextStep).toContain("/login antigravity-acp");
  put(
    "antigravity-acp-provider/gemini/antigravity-acp/acp_token.json",
    '{"refresh_token":"fake-token"}',
  );
  auth("pi-antigravity-acp:managed-by-antigravity:fake-marker");
  const { ok, report } = doctor(dir);
  expect(ok).toBe(true);
  expect(report.facts.acpLocalAuth.value).toContain("are present");
  expect(report.facts.acpRemoteAuth.value).toBe("unverified offline");
  expect(formatReport(report)).not.toContain("fake-");
  expect(existsSync(join(dir, "state/pi-home"))).toBe(false);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "checks a read-only ACP profile for missing run_command disabling without writing it",
  () => {
    const { dir } = seedAcpProvider();
    const profile = join(dir, "state/pi-home/antigravity-acp-provider");
    const incomplete = '{"permissions":"yolo","runtimeUpdates":"manual"}';
    const complete =
      '{"permissions":"yolo","runtimeUpdates":"manual","disabledTools":["run_command"]}';
    const file = seedFile(join(profile, "config.json"), incomplete);
    chmodSync(profile, 0o500);
    try {
      expect(doctor(dir).report.facts.acpProfile.value).toBe("invalid");
      expect(read(file)).toBe(incomplete);
      chmodSync(profile, 0o700);
      seedFile(file, complete);
      chmodSync(profile, 0o500);
      expect(doctor(dir).report.facts.acpProfile.value).toBe("valid");
      expect(read(file)).toBe(complete);
    } finally {
      chmodSync(profile, 0o700);
    }
  },
);

it("omits ACP diagnostics for an excluded npm package", () => {
  const dir = base(
    '[pi]\nexclude_packages = ["npm:pi-antigravity-acp-provider"]\n[pi.acp]\nbinary = "/missing/agy"',
  );
  seedFile(join(dir, "state/pi-home/antigravity-acp-provider/config.json"), "{");
  const report = serviceReport(dir, loadConfig(dir), undefined, {
    HOME: dir,
    USERPROFILE: dir,
    PATH: dir,
  });
  expect(report.issues.filter(({ code }) => code.startsWith("acp_"))).toEqual([]);
});

it("routes explicit proxy settings while leaving inherited mode and loopback alone", () => {
  const proxy = "http://proxy.invalid";
  for (const key of ["no_proxy", "NODE_USE_ENV_PROXY"]) vi.stubEnv(key, undefined);
  vi.stubEnv("HTTP_PROXY", proxy);
  vi.stubEnv("NO_PROXY", "example.org");
  const restore = setGlobalProxyFromEnv({});
  try {
    applyRuntimeEnvironment();
    const exclusions: unknown = expect.arrayContaining(["127.0.0.1", "example.org"]);
    expect(process.env.no_proxy?.split(",")).toEqual(exclusions);
    expect(process.env.NODE_USE_ENV_PROXY).toBeUndefined();
    applyRuntimeEnvironment({ http_proxy: proxy, no_proxy: "example.org" }, "/opt/acp");
    expect(process.env).toMatchObject({
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      AGY_ACP_BIN: "/opt/acp",
      NODE_USE_ENV_PROXY: "1",
    });
    expect(process.env.no_proxy?.split(",")).toEqual(exclusions);
  } finally {
    restore();
  }
});
