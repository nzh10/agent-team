import { runNode } from "./helpers/deploy-sandbox";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { formatFailure, rerunCommand, testPattern } from "../../../scripts/dev/test-reporter.mjs";

const file = "tests/unit/test-output-governance.test.mjs";
const leaf = `fails for 'quotes' "$x" [literal]`;
const name = `nested suite > ${leaf}`;
const marker = "YAAT_TEST_REPORTER_FIXTURE";
const pass = "PASS CONSOLE SENTINEL";
const fail = "FAILED CONSOLE SENTINEL";

if (process.env[marker]) {
  describe("nested suite", () => {
    it("passes quietly", () => console.log(pass));
    it(leaf, () => {
      console.error(fail);
      expect("first\n" + "line\n".repeat(30) + "ACTUAL TAIL").toBe("EXPECTED TAIL");
    });
    it.skip("a skipped case", () => {});
  });
} else {
  const workspace = resolve(import.meta.dirname, "../..");
  const run = (args, env = {}) =>
    runNode(["../scripts/dev/run-tests.mjs", "service", "fast", file, ...args], {
      cwd: workspace,
      timeout: 20_000,
      env: { ...process.env, CI: "", VERBOSE: "", [marker]: "1", ...env },
    });
  function fullLog(text) {
    const log = /^Full failure log: (.+)$/m.exec(text)?.[1];
    expect(log).toBeTruthy();
    expect(relative(tmpdir(), log)).not.toMatch(/^\.\./);
    try {
      return readFileSync(log, "utf8");
    } finally {
      rmSync(dirname(log), { recursive: true });
    }
  }

  const timeout = { timeout: 25_000 };

  it("prints compact output unless a native reporter is selected", timeout, () => {
    const filter = ["-t", "passes quietly"];
    const { status, stdout, stderr } = run(filter);
    expect([status, stderr]).toEqual([0, ""]);
    expect(stdout.trim()).toMatch(
      /^\[service\/fast\] 1 files \(1 passed, 0 skipped\), 3 tests \(1 passed, 2 skipped\) in \d+\.\d+s$/,
    );
    for (const env of [{ VERBOSE: "1" }, { CI: "true" }]) {
      const native = run(filter, env);
      expect(native.status).toBe(0);
      expect(native.stdout).not.toContain("[service/fast]");
    }
    expect(run([...filter, "--reporter=verbose"]).stdout).toContain(pass);
  });

  it("prints a scoped rerun and full log for a nested failure", timeout, () => {
    const args = ["-t", testPattern(name)];
    const { status, stderr } = run(args);
    expect(status).toBe(1);
    expect(stderr).toMatch(/test-output-governance\.test\.mjs:\d+ nested suite > fails/);
    expect(stderr).toContain(`Rerun: ${rerunCommand("service", "fast", [file, ...args])}`);
    expect(stderr).not.toContain(fail);
    expect(fullLog(stderr)).toContain(fail);
  });

  it("preserves a bounded diff and a Windows rerun", () => {
    const pattern = testPattern(name, "win32");
    expect(new RegExp(pattern).test(name)).toBe(true);
    expect(pattern).not.toMatch(/["'%]/);
    expect(rerunCommand("webview", "browser", [file, "-t", pattern], "win32")).toContain(
      "npm run test:browser -w webview",
    );
    const message = "Executable doesn't exist at /some/path";
    const diff = "x\n".repeat(50) + "FULL DIFF TAIL";
    const failure = formatFailure({ location: "file.ts:4", name, errors: [{ message, diff }] });
    expect(failure).toContain("npx playwright install chromium");
    expect(failure).not.toContain("FULL DIFF TAIL");
    expect(fullLog(failure)).toContain("FULL DIFF TAIL");
  });

  it("lets the native CLI print help or version and reject unknown options", timeout, () => {
    expect(run(["--help"]).stdout.match(/^vitest\//gm)).toHaveLength(1);
    const version = run(["--version"]);
    expect([version.status, version.stderr]).toEqual([0, ""]);
    expect(version.stdout.trim()).toMatch(/^vitest\/\S+ \S+ node-\S+$/);
    const invalid = run(["--reporters=verbose"]);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("Unknown option `--reporters`");
    expect(invalid.stdout).not.toContain("[service/fast]");
  });
}
