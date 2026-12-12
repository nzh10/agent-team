import { readFileSync } from "node:fs";

const denied = new Map([
  ["run_command", "run_command is disabled in YAAT; use mcp_pi-bridge_pi_bash instead."],
  [
    "ask_question",
    "ask_question is disabled in YAAT; use mcp_pi-bridge_pi_ask_questions or ask in plain text and end your turn.",
  ],
  ...["swarm", "run_workflow", "schedule"].map((name): [string, string] => [
    name,
    `${name} is disabled in YAAT.`,
  ]),
]);
const readOnly = new Set(["read_file", "search_web", "list_resources", "read_resource"]);

function denialReason(): string | undefined {
  let name: unknown;
  try {
    const input = JSON.parse(readFileSync(0, "utf8")) as { toolCall?: { name?: unknown } } | null;
    name = input?.toolCall?.name;
  } catch {
    // Inability to identify the tool must not authorize its execution.
  }
  if (typeof name !== "string" || !name.trim() || name !== name.trim()) {
    return "Invalid YAAT tool hook input.";
  }
  if (process.env.YAAT_READ_ONLY === "1") {
    // The Pi bridge gets its own already-filtered read-only catalog from YAAT.
    if (!readOnly.has(name) && !name.startsWith("mcp_pi-bridge_")) {
      return "Tool is unavailable in read-only YAAT sessions.";
    }
    return undefined;
  }
  return denied.get(name);
}

const reason = denialReason();
process.stdout.write(
  `${JSON.stringify(reason ? { decision: "deny", reason } : { decision: "allow" })}\n`,
);
