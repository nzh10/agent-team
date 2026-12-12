import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acpProfileLayout } from "../../storage/layout";
import { resolvePiAgentDir } from "../config";

export interface ForkOrigin {
  sourceId: string;
  entryId: string;
  timestamp: number;
}

export interface ForkAnchor {
  entryId: string;
  messageId: string;
  prefix: string;
  assistant: string;
}

// Pi preserves native entry ids when copying an Aside branch, but regenerates labels.
export function forkOrigin(
  manager: Pick<SessionManager, "getHeader" | "getBranch">,
): ForkOrigin | undefined {
  if (process.env.YAAT_READ_ONLY !== "1") return;
  const header = manager.getHeader();
  if (!header || !("yaatForkSourceId" in header) || !("yaatInheritedEndId" in header)) return;
  const sourceId = header.yaatForkSourceId;
  if (typeof sourceId !== "string" || !sourceId || sourceId === header.id) return;
  const branch = manager.getBranch();
  let end = branch.findIndex((entry) => entry.id === header.yaatInheritedEndId);
  if (
    end < 0 ||
    branch
      .slice(end + 1)
      .some((entry) => entry.type === "message" && entry.message.role === "assistant")
  )
    return;
  while (branch[end]?.type === "label") end--;
  const leaf = branch[end];
  if (
    leaf?.type !== "message" ||
    leaf.message.role !== "assistant" ||
    leaf.message.stopReason !== "stop"
  )
    return;
  return { sourceId, entryId: leaf.id, timestamp: leaf.message.timestamp };
}

export const stepKey = /^step-(0|[1-9]\d*)$/;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

// agy 1.5.29 copies steps AND gen_metadata, but not the parent transcript.
// Check the actual cut before the first child prompt or publishing its binding.
export function forkUsageBoundary(sessionId: string, messageId: string): number {
  if (!uuid.test(sessionId) || !stepKey.test(messageId)) throw Error("Invalid fork identity");
  const file = join(acpProfileLayout(resolvePiAgentDir()).acpConversationsDir, `${sessionId}.db`);
  if (!lstatSync(file).isFile()) throw Error("Missing fork database");
  using db = new DatabaseSync(file, { readOnly: true });
  const row = db
    .prepare("SELECT (SELECT max(idx) FROM steps) AS step, max(idx) AS tail FROM gen_metadata")
    .get();
  if (
    typeof row?.tail !== "number" ||
    !Number.isSafeInteger(row.tail) ||
    row.tail < 0 ||
    typeof row.step !== "number" ||
    `step-${row.step}` !== messageId
  )
    throw Error("Unverified ACP fork boundary");
  return row.tail;
}
