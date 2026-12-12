import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, expect, it, vi, onTestFinished } from "vitest";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAntigravityProvider } from "../../src/acp-provider/provider";
import { stubAgy } from "../agy-stub";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { testDirectory } from "./helpers/temp-directory";
import { inspectAcpRuntime, requireAgyLogin } from "../../src/acp-provider/agy";
import { syncAgyLogin } from "../../src/acp-provider/auth";
import { configureAgyHome, agyLaunch } from "../../src/acp-provider/home";
import { hostAgyOauthTokenPath } from "../../src/storage/host-paths";
import { acpProfileLayout } from "../../src/storage/layout";

let root: string, home: string, host: string, copy: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = testDirectory("acp-readiness-");
  env = { HOME: root, USERPROFILE: root, PATH: path.join(root, "path-bin") };
  home = acpProfileLayout(path.join(root, "pi-home")).acpGeminiDir;
  host = hostAgyOauthTokenPath(env);
  copy = path.join(home, "antigravity-acp", "antigravity-oauth-token");
});
function login(email = "one@example.test", refresh = "first", access = "short") {
  fs.mkdirSync(path.dirname(host), { recursive: true });
  fs.writeFileSync(
    host,
    JSON.stringify({
      id_token_email: email,
      token: { refresh_token: refresh, access_token: access },
    }),
  );
}
function runtime(version: string, status = 0) {
  const file = path.join(root, "path-bin", "agy");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `#!/bin/sh\ncase "$*" in\n--version) echo '${version}' ;;\n'login --status') exit ${status} ;;\n*) exit 20 ;;\nesac\n`,
    { mode: 0o700 },
  );
  return file;
}
it("requires an installed agy even for API keys", () => {
  expect(inspectAcpRuntime({ ...env, GEMINI_API_KEY: "key" }).error).toContain("1.5.28");
});
it.skipIf(process.platform === "win32").each(["1.5.27", "1.4.99", "1.5.28-beta", "unknown"])(
  "rejects agy %s",
  (version) => {
    runtime(version);
    expect(inspectAcpRuntime(env).error).toContain("1.5.28");
  },
);
it.skipIf(process.platform === "win32")(
  "checks actual CLI login for OAuth, not for API keys",
  async () => {
    const command = runtime("1.5.28", 1);
    expect(inspectAcpRuntime(env).error).toContain("agy login");
    login();
    expect(inspectAcpRuntime(env).ready).toBe(true);
    await expect(requireAgyLogin(home, env)).rejects.toThrow("agy login");
    await expect(requireAgyLogin(home, { ...env, GEMINI_API_KEY: "key" })).resolves.toMatchObject({
      command,
      credentialId: expect.stringMatching(/^api-key:/) as unknown,
    });
  },
);
it("retains private refreshes, invalidates on email or refresh-token changes, and propagates logout", () => {
  login();
  const original = syncAgyLogin(home, env);
  expect(original).toMatch(/^agy-cli:[a-f0-9]{64}$/);
  if (process.platform !== "win32") expect(fs.statSync(copy).mode & 0o777).toBe(0o600);
  login(undefined, undefined, "new-access");
  expect(syncAgyLogin(home, env)).toBe(original);
  expect(fs.readFileSync(copy, "utf8")).not.toContain("new-access");
  login("two@example.test");
  const next = syncAgyLogin(home, env);
  expect(next).not.toBe(original);
  login("two@example.test", "rotated");
  expect(syncAgyLogin(home, env)).not.toBe(next);
  expect(fs.readFileSync(copy, "utf8")).toContain("rotated");
  fs.unlinkSync(host);
  expect(() => syncAgyLogin(home, env)).toThrow("agy login");
  expect(fs.existsSync(copy)).toBe(false);
});
it("propagates logout even when Pi preflight blocks startup", () => {
  login();
  syncAgyLogin(home, env);
  fs.unlinkSync(host);
  const adapter = new PiProviderAdapter();
  adapter.bind({ ...env, PI_CODING_AGENT_DIR: path.join(root, "pi-home") }, "provider");
  expect(fs.existsSync(copy)).toBe(false);
});
it("resolves native auth even when Pi selects a stored OAuth record, without rewriting it", async () => {
  const stub = stubAgy(root);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("YAAT_AGY_BIN", stub.YAAT_AGY_BIN);
  vi.stubEnv("GEMINI_API_KEY", stub.GEMINI_API_KEY);
  const credentials = new InMemoryCredentialStore();
  const { provider } = createAntigravityProvider();
  const record = {
    type: "oauth" as const,
    access: "unused",
    refresh: "unused",
    expires: Number.MAX_SAFE_INTEGER,
  };
  await credentials.modify(provider.id, () => Promise.resolve(record));
  const models = createModels({ credentials });
  models.setProvider(provider);
  expect(await models.getAuth(provider.id)).toEqual({ auth: {}, source: "OAuth" });
  expect(await credentials.read(provider.id)).toEqual(record);
  await expect(provider.auth.oauth!.refresh(record, new AbortController().signal)).rejects.toThrow(
    "agy login",
  );
});
it("uses static private configuration and passes binding credentials only to the child", () => {
  const dist = path.join(root, "release with spaces");
  configureAgyHome(home, dist, process.execPath);
  const session = { command: "agy", home, credentialId: "id" };
  const bridge = {
    YAAT_MCP_BRIDGE_TOKEN: "test-secret",
    YAAT_MCP_BRIDGE_URL: "http://127.0.0.1:12345/mcp",
  };
  const launch = agyLaunch(session, "yolo", bridge);
  expect(launch.env).toMatchObject({ ...bridge, GEMINI_HOME: home });
  expect(launch.nativeCli.args).toContain("--dangerously-skip-permissions");
  expect(agyLaunch(session, "default").env.YAAT_MCP_BRIDGE_TOKEN).toBeUndefined();
  const config = path.join(home, "config");
  const mcp = fs.readFileSync(path.join(config, "mcp_config.json"), "utf8");
  const hooks = fs.readFileSync(path.join(config, "hooks.json"), "utf8");
  expect(JSON.parse(mcp)).toMatchObject({
    mcpServers: {
      "pi-bridge": {
        command: process.execPath,
        args: [path.join(dist, "agy-mcp-stdio.mjs")],
        timeoutSeconds: 1800,
        tools: { pi_panel_tool: { eager: true } },
      },
    },
  });
  expect(hooks).toContain("PreToolUse");
  expect(hooks).toContain("agy-hook.mjs");
  expect(mcp + hooks + JSON.stringify(launch.nativeCli)).not.toMatch(
    /test-secret|127\.0\.0\.1:12345/,
  );
});
