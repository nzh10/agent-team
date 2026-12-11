import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { onTestFinished } from "vitest";
import { seedFile } from "./fs-test";

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
export const traceArgs = `printf '%s\\n' "$@" >> "$TRACE"`;
export const executable = (dir: string, name: string, body: string) =>
  seedFile(join(dir, name), `#!/bin/bash\nset -eu\n${body}\n`, 0o755);
export const runNode = (
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
) => spawnSync(process.execPath, args, { encoding: "utf8", timeout: 12_000, ...options });

export async function deploySocket(base: string, reply: (command: string) => unknown) {
  const path = join(base, "run/deploy.sock");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const calls: string[] = [];
  const server = createServer((client) => {
    client.setEncoding("utf8");
    let input = "";
    client.on("data", (data: string) => {
      input += data;
      if (!input.includes("\n")) return;
      const { cmd } = JSON.parse(input) as { cmd: string };
      calls.push(cmd);
      client.end(JSON.stringify(reply(cmd)));
    });
  });
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, 0o600);
  return calls;
}

export { controlRequest as rpc } from "../../../../scripts/ops/deploy.ts";
