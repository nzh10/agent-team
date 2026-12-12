import { testDirectory } from "./helpers/temp-directory";
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { AGENT_PRESETS } from "../../src/config/presets";
import { loadConfig, loadUsagePricing } from "../../src/config/config";
import { channelEstimate } from "../../src/usage/pricing";
import { type TomlTable, usageObservation, writeConfig, writePricing } from "../usage-fixtures";
import { loadCachedCommands, saveCachedCommands } from "../../src/workspace/state";

const baseDir = () => testDirectory("config-test-");
const configDir = (input: TomlTable | string = "") => writeConfig(baseDir(), input);
const telemetryDefaults = { enabled: false, retention_days: 30 };
const config = (input?: TomlTable | string) => loadConfig(configDir(input));
const withPricing = (pricing: TomlTable) =>
  loadConfig(writePricing(baseDir(), pricing)).usage.pricing;

it.each<TomlTable>([{}, { enabled: true, retention_days: 365 }, { retention_days: 1 }])(
  "reads telemetry with defaults (%j)",
  (telemetry) =>
    expect(config({ telemetry }).telemetry).toEqual({
      ...telemetryDefaults,
      ...telemetry,
    }),
);

it.each([
  ["yes", "must be a table"],
  [{ enabled: "yes" }, "enabled must be a boolean"],
  ...[0, 366, 1.5].map(
    (retention_days) => [{ retention_days }, "retention_days must be an integer"] as const,
  ),
] as const)("rejects telemetry %j", (telemetry, error) =>
  expect(() => config({ telemetry })).toThrow(error),
);

describe("loadConfig", () => {
  it("ignores legacy account and cursor sections and keeps defaults", () => {
    const legacy = config({
      accounts: { work: { oauth_token: "legacy-token" } },
      cursor: { api_key: "legacy-key" },
    });
    for (const key of ["accounts", "cursor"]) expect(legacy).not.toHaveProperty(key);
    expect(legacy.telemetry).toEqual(telemetryDefaults);
    expect(legacy.workspace.archive_after_days).toBe(14);
    expect(legacy.auth).toBeNull();
    expect(legacy.pi).toEqual({
      enabled: true,
      gemini_pool_priority: ["antigravity-acp", "google-ai-ultra"],
    });
    expect(legacy.projects).toEqual({ quota_details_in_context: false });
    expect(legacy.usage.pricing).toEqual({ schedules: [], receipts: [] });
  });

  it("reads an optional user-facing language", () => {
    expect(config().user).not.toHaveProperty("language");
    expect(config({ user: { language: " Icelandic " } }).user.language).toBe("Icelandic");
  });

  it("reports the provider migration without exposing the section name or credentials", () => {
    const legacy =
      '[providers.sensitive-name]\napi_key = "private-test-token"\nbase_url = "https://secret.example"\n';
    expect(() => config(legacy)).toThrow(
      /^\[providers\.\*\] is no longer supported\. Migrate custom Pi providers to ~\/\.pi\/agent\/models\.json and remove the \[providers\.\*\] tables from config\.toml\.$/,
    );
  });

  it("reads user, lead and agent identities without changing built-in defaults", () => {
    for (const agent_presets of [undefined, []]) {
      const { user, presets } = agent_presets ? config({ agent_presets }) : config();
      expect(user).toEqual({ name: "You", avatar: "avatars/header.jpg" });
      expect(presets).toEqual(AGENT_PRESETS);
    }
    const user = { name: "Ada", avatar: "avatars/me.png" };
    const projects = {
      lead_name: "Boss",
      lead_avatar: "B",
      lead_color: "red",
      model: "provider/model",
      effort: "high",
    };
    const presets: { [field: string]: string }[] = [
      { name: "One", avatar: "1", color: "blue", model: "p/model", effort: "high" },
      { name: "Two", avatar: "2", color: "green" },
    ];
    const loaded = config({ user, projects, agent_presets: presets });
    expect(loaded.user).toEqual(user);
    expect(loaded.projects).toEqual({ ...projects, quota_details_in_context: false });
    expect(loaded.presets).toEqual(presets);
  });

  it.each([
    ["  Broad codebase exploration  ", "Broad codebase exploration"],
    [undefined, undefined],
    ["", undefined],
    ["   ", undefined],
  ])("reads or omits the optional preset dispatch hint %j", (hint, expected) => {
    const preset = { name: "Scout", avatar: "S", color: "blue" };
    const { presets } = config({
      agent_presets: [hint === undefined ? preset : { ...preset, when_to_use: hint }],
    });
    expect(presets[0].when_to_use).toBe(expected);
    if (expected === undefined) expect(presets[0]).not.toHaveProperty("when_to_use");
  });

  it.each([false, true])(
    "reads Pi and restart settings with explicit enabled default and mutually exclusive package lists (Ultra first: %s)",
    (ultraFirst) => {
      const priority = ultraFirst
        ? ["google-ai-ultra", "antigravity-acp"]
        : ["antigravity-acp", "google-ai-ultra"];
      const restart_command = ["launchctl", "kickstart", "-k", "gui/501/test"];
      expect(config().pi).toEqual({
        enabled: true,
        gemini_pool_priority: ["antigravity-acp", "google-ai-ultra"],
      });
      expect(config({ pi: { enabled: false } }).pi).toEqual({
        enabled: false,
        gemini_pool_priority: ["antigravity-acp", "google-ai-ultra"],
      });

      const withPackages = config({
        pi: {
          packages: ["pkg:a", "pkg:b"],
          offline: true,
          ...(ultraFirst && { gemini_pool_priority: priority }),
        },
        server: { restart_command },
      });
      expect(withPackages.pi).toEqual({
        enabled: true,
        gemini_pool_priority: priority,
        packages: ["pkg:a", "pkg:b"],
        offline: true,
      });
      expect(withPackages.server.restart_command).toEqual(restart_command);

      const withExclusions = config({ pi: { exclude_packages: ["pkg:c"], offline: false } });
      expect(withExclusions.pi).toEqual({
        enabled: true,
        gemini_pool_priority: ["antigravity-acp", "google-ai-ultra"],
        exclude_packages: ["pkg:c"],
        offline: false,
      });

      expect(() => config({ pi: { packages: ["pkg:a"], exclude_packages: ["pkg:c"] } })).toThrow(
        "Cannot set both pi.packages and pi.exclude_packages",
      );
      expect(() => config({ pi: { enabled: "false" } })).toThrow("pi.enabled");
    },
  );

  it.each(['"private-command"', "123"])("discards obsolete pi.acp.binary values (%s)", (value) => {
    const { pi } = config(`[pi.acp]
binary = ${value}
permissions = "auto_edit"
runtime_updates = "notify"`);
    expect(pi.acp).toEqual({
      ignoredBinary: true,
      permissions: "auto_edit",
      runtime_updates: "notify",
    });
  });

  it("reports 1-based TOML syntax error lines without leaking source content", () => {
    const broken = '[user]\nname = "Ada"\npassword = !supersecret\n';
    expect(() => config(broken)).toThrow(/^Invalid config\.toml at line 3$/);
    expect(() => config(broken)).not.toThrow(/supersecret/);
  });

  it("ignores unknown and retired keys in existing configs while preserving active settings", () => {
    const legacyGenerated = [
      "[projects]",
      'model = "openai-codex/gpt-6.2-astra"',
      'effort = "high"',
      "",
      "[pi]",
      'default_model = "openai-codex/gpt-6.2-astra"',
      'default_effort = "high"',
      "unknown_option = true",
      "offline = true",
      "",
      "[pi.acp]",
      "binding_idle_seconds = 900",
      "",
      "[pi.acp.proxy]",
      "port = 18080",
      "max_retries = 1",
    ].join("\n");
    const loaded = config(legacyGenerated);
    expect(loaded.projects).toMatchObject({
      model: "openai-codex/gpt-6.2-astra",
      effort: "high",
    });
    expect(loaded.pi).toMatchObject({ enabled: true, offline: true, acp: { proxy: {} } });
  });
});

describe("Gemini pool priority", () => {
  it.each([
    '"antigravity-acp"',
    "[]",
    '["antigravity-acp"]',
    '["antigravity-acp", "antigravity-acp"]',
    '["google-ai-ultra", "google-ai-ultra"]',
    '["antigravity-acp", "ultra"]',
    '["antigravity-acp", "google-ai-ultra", "antigravity-acp"]',
  ])("rejects %s", (value) => {
    expect(() => config(`[pi]\ngemini_pool_priority = ${value}`)).toThrow(
      "Invalid pi.gemini_pool_priority",
    );
  });
});

describe("executable pins", () => {
  it("allows omitting the table or supplying all three absolute paths", () => {
    expect(config().runtime).toBeUndefined();
    expect(config("[runtime]").runtime).toEqual({});
    const runtime = Object.fromEntries(
      ["node", "npm", "pi"].map((name) => [name, path.resolve(name)]),
    );
    expect(config({ runtime }).runtime).toEqual(runtime);
  });

  it.each([
    ["secret", "Invalid runtime"],
    [{ node: "bin/node" }, "runtime.node"],
    [{ npm: 1 }, "runtime.npm"],
    [{ pi: path.resolve("path/to/\npi") }, "runtime.pi"],
    [{ node: path.resolve("node") }, "expected all three pins"],
  ])("rejects malformed pins in %j", (runtime, error) => {
    expect(() => config({ runtime })).toThrow(error);
  });

  it("ignores unknown keys in [runtime]", () => {
    expect(config({ runtime: { unknown_pin: "ignored" } }).runtime).toEqual({});
  });
});

describe("usage pricing config", () => {
  const schedule = {
    channel: "gateway",
    effective: "2026-01-01",
    input: 1,
    cacheRead: 0.1,
    cacheWrite: 0,
    output: 5,
  };
  const receipt = {
    source: "pi",
    sessionId: "session",
    id: "inference",
    asOf: "2026-01-01",
    usd: 0,
  };

  it("accepts both optional pricing tables", () => {
    const pricing = { schedules: [schedule], receipts: [receipt] };
    expect(withPricing(pricing)).toEqual(pricing);
  });

  it.each([
    ["usage:", { usage: "wrong" }],
    ["usage.pricing:", { usage: { pricing: "wrong" } }],
  ])("rejects invalid %s", (field, input) => expect(() => config(input)).toThrow(field));

  it.each(["schedules", "receipts"])("rejects a non-array %s", (key) => {
    expect(() => config({ usage: { pricing: { [key]: 1 } } })).toThrow(`usage.pricing.${key}:`);
  });

  it.each([
    ["schedules", "channel", " "],
    ["schedules", "model", 17],
    ["schedules", "model", " "],
    ["schedules", "effective", "2026-02-30"],
    ["schedules", "input", -1],
    ["schedules", "input", Infinity],
    ["schedules", "output", undefined],
    ["receipts", "source", "unexpected"],
    ["receipts", "id", ""],
    ["receipts", "sessionId", ""],
    ["receipts", "asOf", "2026-1-1"],
    ["receipts", "usd", -0.01],
  ])("rejects %s.0.%s = %j", (table, key, value) => {
    const row: Record<string, string | number> =
      table === "schedules" ? { ...schedule } : { ...receipt };
    if (value === undefined) delete row[key];
    else row[key] = value;
    expect(() => withPricing({ [table]: [row] })).toThrow(`${table}.0.${key}`);
  });

  it("prices each example rate identically from the full file or reusable EOF block", () => {
    const exampleFile = path.resolve(__dirname, "../../../config.example.toml");
    const example = fs.readFileSync(exampleFile, "utf8");
    const pricing = loadUsagePricing(configDir(example.slice(example.indexOf("[usage.pricing]"))));
    expect(config(example).usage.pricing.schedules).toEqual(pricing.schedules);
    const rows = [
      ["carbon", "2026-12-01", 4, 0.2, 0, 20],
      ["argon", "2026-12-01", 4, 0.2, 0, 20],
      ["neon", "2026-01-01", 3, 0.15, 0, 15],
      ["carbon", "2026-01-01", 2, 0.1, 0, 10],
      ["argon", "2026-01-01", 2, 0.1, 0, 10],
      ["hydrogen", "2026-01-01", 1.5, 0.075, 0, 7.5],
    ] as const;
    expect(pricing.schedules).toHaveLength(rows.length);
    for (const [index, [name, asOf, ...rates]] of rows.entries()) {
      const obs = {
        ...usageObservation,
        model: `gemini-4-${name}`,
        timestamp: Date.parse(asOf),
        channel: "antigravity-acp",
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      };
      expect(pricing.schedules[index]).toMatchObject({
        channel: obs.channel,
        model: obs.model,
        effective: asOf,
      });
      expect(
        ["input", "cacheRead", "cacheWrite", "output"].map((key) =>
          channelEstimate({ ...obs, [key]: 1_000_000 }, pricing),
        ),
      ).toEqual(rates.map((usd) => ({ kind: "channel-estimate", usd, asOf })));
    }
  });
});

it("round-trips the slash-command cache", () => {
  const d = baseDir();
  const commands = [{ name: "context", description: "Context", argumentHint: "" }];
  saveCachedCommands(d, commands);
  expect(loadCachedCommands(d)).toEqual(commands);
});

it.each([0, 30])("overrides archive_after_days with %d (0 disables)", (archive_after_days) => {
  const workspace = { archive_after_days };
  expect(config({ workspace }).workspace).toEqual({ ...workspace, agent_schedule: false });
});

it("exposes the agent schedule tool only on explicit boolean opt-in", () => {
  expect(config().workspace.agent_schedule).toBe(false);
  expect(config({ workspace: { agent_schedule: true } }).workspace.agent_schedule).toBe(true);
  expect(() => config({ workspace: { agent_schedule: "true" } })).toThrow(
    "workspace.agent_schedule",
  );
});

it("exposes detailed Lead quota context only on explicit boolean opt-in", () => {
  expect(config().projects.quota_details_in_context).toBe(false);
  for (const enabled of [false, true])
    expect(
      config({ projects: { quota_details_in_context: enabled } }).projects.quota_details_in_context,
    ).toBe(enabled);
  expect(() => config({ projects: { quota_details_in_context: "true" } })).toThrow(
    "projects.quota_details_in_context",
  );
});

describe("auth config", () => {
  const auth = { username: "u", password: "p" };

  it("a complete [auth] enables login", () => {
    expect(config({ auth: { ...auth, session_secret: "s" } }).auth).toMatchObject({
      username: "u",
      max_age_days: 30,
    });
  });

  it("a half-filled [auth] is an error, not a server without login", () => {
    expect(() => config({ auth })).toThrow(/session_secret/);
  });

  it("rejects non-string credentials or non-table [auth] instead of disabling login", () => {
    expect(() => config({ auth: { username: 123, password: "p", session_secret: "s" } })).toThrow(
      /auth\.username/,
    );
    expect(() => config({ auth: { username: "u", password: "", session_secret: "s" } })).toThrow(
      /auth\.password/,
    );
    expect(() => config("auth = false\n")).toThrow(/Invalid auth: must be a table/);
    expect(() => config("auth = 2026-01-01\n")).toThrow(/Invalid auth: must be a table/);
  });

  it.each(['"30"', "0", "-5", "inf", "nan"])(
    "rejects invalid auth.max_age_days (%s) instead of silently issuing 30-day sessions",
    (badMaxAge) => {
      expect(() =>
        config(
          `[auth]\nusername = "u"\npassword = "p"\nsession_secret = "s"\nmax_age_days = ${badMaxAge}\n`,
        ),
      ).toThrow(/auth\.max_age_days/);
    },
  );

  it("accepts explicit positive auth.max_age_days", () => {
    expect(
      config({ auth: { ...auth, session_secret: "s", max_age_days: 7 } }).auth?.max_age_days,
    ).toBe(7);
  });
});

describe("lenient non-ACP section fallbacks", () => {
  it("falls back to undefined for malformed server fields while keeping valid ones and proxy errors", () => {
    expect(
      config({ server: { remote_uploads_url: 123, restart_command: ["ok", 1] } }).server,
    ).toEqual({
      remote_uploads_url: undefined,
      restart_command: undefined,
      proxy: undefined,
    });
    expect(config({ server: { remote_uploads_url: "", restart_command: "cmd" } }).server).toEqual({
      remote_uploads_url: undefined,
      restart_command: undefined,
      proxy: undefined,
    });
    expect(config('server = "invalid"\n').server).toEqual({
      remote_uploads_url: undefined,
      restart_command: undefined,
      proxy: undefined,
    });
    expect(config({ server: { remote_uploads_url: "https://cdn.example/u" } }).server).toEqual({
      remote_uploads_url: "https://cdn.example/u",
      restart_command: undefined,
      proxy: undefined,
    });
    expect(() => config('[server]\nproxy = "bad"\n')).toThrow(/\[server\.proxy\]/);
  });

  it.each(["-1", '"14"', "inf", "nan"])(
    "falls back to default archive_after_days for invalid value %s",
    (badDays) => {
      expect(config(`[workspace]\narchive_after_days = ${badDays}\n`).workspace).toEqual({
        archive_after_days: 14,
        agent_schedule: false,
      });
    },
  );

  it("rejects non-table Date for [telemetry]", () => {
    expect(() => config("telemetry = 2026-01-01\n")).toThrow(/must be a table/);
  });

  it("sanitizes malformed hosts entries and falls back to default Local host", () => {
    expect(
      config(
        '[hosts.a]\nlabel = 123\n[hosts.b]\nlabel = ""\n[hosts.c]\nlabel = "Custom"\n[hosts]\nd = "not-a-table"\ne = 2026-01-01\n',
      ).hosts,
    ).toEqual({
      a: { label: "a", type: "local" },
      b: { label: "b", type: "local" },
      c: { label: "Custom", type: "local" },
    });
    expect(config('hosts = "bad"\n').hosts).toEqual({ local: { label: "Local", type: "local" } });
    expect(config('[hosts]\nonly = "bad"\n').hosts).toEqual({
      local: { label: "Local", type: "local" },
    });
  });

  it("falls back leniently on malformed projects and user fields", () => {
    const loaded = config(
      '[projects]\nlead_name = 42\nlead_avatar = "  "\nlead_color = true\nmodel = 99\neffort = ""\n[user]\nname = 123\navatar = "  "\nlanguage = 456\n',
    );
    expect(loaded.projects).toEqual({ quota_details_in_context: false });
    expect(loaded.projects).not.toHaveProperty("model");
    expect(loaded.projects).not.toHaveProperty("effort");
    expect(loaded.user).toEqual({ name: "You", avatar: "avatars/header.jpg" });
    expect(loaded.user).not.toHaveProperty("language");
    expect(
      config("user = 2026-01-01\nprojects = 2026-01-01\nworkspace = 2026-01-01\n"),
    ).toMatchObject({
      user: { name: "You", avatar: "avatars/header.jpg" },
      projects: { quota_details_in_context: false },
      workspace: { archive_after_days: 14, agent_schedule: false },
    });
  });
});
