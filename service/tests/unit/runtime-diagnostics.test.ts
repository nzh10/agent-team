import { existsSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { login } from "../../src/acp-provider/constants";
import { loadConfig } from "../../src/config/config";
import { doctor } from "../../src/server/doctor";
import { formatReport, serviceReport } from "../../src/server/diagnostics";
import { applyRuntimeEnvironment } from "../../src/config/runtime";
import { read, seedFile } from "./helpers/fs-test";
import { testDirectory } from "./helpers/temp-directory";
import { agyStubEnv, installAgyStub, stubAgy } from "../agy-stub";
import { inspectAcpRuntime } from "../../src/acp-provider/agy";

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

it("diagnoses blocked uploads without replacing the file", () => {
  const sourceText = "[malformed:supersecret";
  const dir = base("");
  const source = seedFile(join(dir, "state/uploads"), sourceText);
  const { ok, report } = doctor(dir);
  expect(ok).toBe(false);
  expect(report.issues).toContainEqual(
    expect.objectContaining({ code: "UPLOADS_UNAVAILABLE", source }),
  );
  expect(read(source)).toBe(sourceText);
  redact(report);
});

it("warns about stale ACP binary config without exposing it or overriding agy", () => {
  const dir = base(
    '[server.proxy]\nhttps_proxy="http://user:supersecret@proxy"\n[pi.acp]\nbinary="private-supersecret-command"\npermissions="auto_edit"\nruntime_updates="notify"',
  );
  const agy = stubAgy(dir);
  for (const [key, value] of Object.entries({ ...agy, HOME: dir, USERPROFILE: dir }))
    vi.stubEnv(key, value);
  const { ok, report } = doctor(dir);
  expect(ok).toBe(true);
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      severity: "warning",
      code: "acp_binary_ignored",
      source: "config.toml: pi.acp.binary",
    }),
  );
  expect(report.facts).toMatchObject({
    acpPermissions: { value: "auto_edit" },
    acpRuntimeUpdates: { value: "notify" },
    HTTPS_PROXY: { source: "config.toml: server.proxy.https_proxy" },
    acpRuntime: { value: agy.YAAT_AGY_BIN },
    acpReadiness: { value: "ready" },
  });
  redact(report);
});

it("mocks only the Windows version probe, preserving key and OAuth readiness", () => {
  const dir = base("[pi]");
  const env = { ...agyStubEnv(dir, true), HOME: dir, USERPROFILE: dir };
  installAgyStub(env.YAAT_AGY_BIN);
  expect(inspectAcpRuntime(env).ready).toBe(true);
  const withoutKey = { ...env, GEMINI_API_KEY: undefined };
  expect(inspectAcpRuntime(withoutKey)).toMatchObject({ ready: false, error: login });
  seedFile(
    join(dir, ".gemini/antigravity-cli/antigravity-oauth-token"),
    JSON.stringify({ id_token_email: "offline@example.test", token: { refresh_token: "fixture" } }),
  );
  expect(inspectAcpRuntime(withoutKey).ready).toBe(true);
});

it("checks the agy version and local login without refreshing credentials or writing a Pi home", () => {
  const dir = base("[pi]");
  const agy = stubAgy(dir);
  for (const [key, value] of Object.entries({
    ...agy,
    HOME: dir,
    USERPROFILE: dir,
    GEMINI_API_KEY: undefined,
  }))
    vi.stubEnv(key, value);
  const auth = {
    id_token_email: "supersecret@example.test",
    token: { refresh_token: "supersecret-token" },
  };
  const value = JSON.stringify(auth);
  expect(doctor(dir).report.issues).toContainEqual(
    expect.objectContaining({
      code: "acp_not_ready",
      nextStep: login,
    }),
  );
  const file = seedFile(join(dir, ".gemini/antigravity-cli/antigravity-oauth-token"), value);
  const { ok, report } = doctor(dir);
  expect(ok).toBe(true);
  expect(report.issues).not.toContainEqual(expect.objectContaining({ code: "acp_not_ready" }));
  expect(report.facts.acpReadiness.value).toBe("ready");
  expect(report.facts.acpRemoteAuth.value).toBe("unverified offline");
  expect(read(file)).toBe(value);
  expect(existsSync(join(dir, "state/pi-home"))).toBe(false);
  redact(report);
});

it("omits ACP readiness diagnostics for an excluded npm package", () => {
  const dir = base('[pi]\nexclude_packages = ["npm:pi-antigravity-acp-provider"]');
  const report = serviceReport(dir, loadConfig(dir), undefined, {
    HOME: dir,
    USERPROFILE: dir,
    PATH: dir,
  });
  expect(report.facts.acpReadiness).toBeUndefined();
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
    applyRuntimeEnvironment({ http_proxy: proxy, no_proxy: "example.org" });
    expect(process.env).toMatchObject({
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      NODE_USE_ENV_PROXY: "1",
    });
    expect(process.env.no_proxy?.split(",")).toEqual(exclusions);
  } finally {
    restore();
  }
});
