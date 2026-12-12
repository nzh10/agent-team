import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import * as agy from "../src/acp-provider/agy";
import { localCredentialId } from "../src/acp-provider/auth";
import { login } from "../src/acp-provider/constants";

const inspectAcpRuntime = agy.inspectAcpRuntime;
const stubPaths = new Set<string>();
const stubVersion = "1.5.28";

/** An offline fixture for agy's CLI version probe; it never launches a backend. */
export function agyStubEnv(dir: string, mockVersion = process.platform === "win32") {
  const binary = join(dir, process.platform === "win32" ? "agy.exe" : "agy");
  // Windows cannot exec a text fixture as a native binary. Keep the real missing-file check.
  if (mockVersion) {
    const inspect = vi.spyOn(agy, "inspectAcpRuntime").mockImplementation((env = process.env) => {
      const value = agy.resolveAgyCliBinary(env);
      if (!value || !stubPaths.has(value)) return inspectAcpRuntime(env);
      const error = localCredentialId(env) ? undefined : login;
      return { ready: !error, value, source: "agy CLI", error };
    });
    stubPaths.add(binary);
    onTestFinished(() => {
      stubPaths.delete(binary);
      if (!stubPaths.size) inspect.mockRestore();
    });
  }
  return {
    YAAT_AGY_BIN: binary,
    GEMINI_API_KEY: "offline-test-key",
  };
}

export function installAgyStub(binary: string) {
  writeFileSync(
    binary,
    process.platform === "win32"
      ? `${stubVersion}\n`
      : `#!/bin/sh\n[ "$1" = --version ] || exit 64\nprintf "%s\\n" "${stubVersion}"\n`,
    { mode: 0o700 },
  );
}

export function stubAgy(dir: string) {
  const env = agyStubEnv(dir);
  installAgyStub(env.YAAT_AGY_BIN);
  return env;
}
