import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { testDirectory } from "./helpers/temp-directory";
import { inspectAcpRuntime } from "../../src/session/acp/auth";

let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = testDirectory("acp-readiness-");
  env = { HOME: root, USERPROFILE: root, PATH: path.join(root, "path-bin") };
});

function runtime(relative: string) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "not run", { mode: 0o700 });
  return file;
}

it("requires an explicit runtime even when the wrapper is on PATH", () => {
  runtime("path-bin/yaat-agy-acp");
  expect(inspectAcpRuntime(env)).toEqual({ ready: false, value: "", source: "missing" });
});

it("expands an explicit home path and never falls back when the override is not a file", () => {
  const value = path.join(root, "tools/agy");
  fs.mkdirSync(value, { recursive: true });
  const override = { ...env, AGY_ACP_BIN: " ~/tools/agy " };
  expect(inspectAcpRuntime(override)).toEqual({ ready: false, value, source: "env" });
  fs.rmdirSync(value);
  runtime("tools/agy");
  expect(inspectAcpRuntime(override)).toEqual({ ready: true, value, source: "env" });
});

it.skipIf(process.platform === "win32")("rejects a non-executable override", () => {
  const value = runtime("agy");
  fs.chmodSync(value, 0o600);
  expect(inspectAcpRuntime({ ...env, AGY_ACP_BIN: value })).toEqual({
    ready: false,
    value,
    source: "env",
  });
});
