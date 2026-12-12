import * as fs from "node:fs";
import { readJson, writeAtomicJson } from "../../storage/atomic-write";
import { acpProfileLayout } from "../../storage/layout";
import { resolvePiAgentDir } from "../config";
import { withStoreLock } from "./store-lock";
import { stepKey, type ForkAnchor } from "./fork";

export interface SavedSessionRecord {
  piSessionId: string;
  acpSessionId: string;
  acpModelId: string;
  credentialId: string;
  cwd: string;
  messageCount: number;
  historyFingerprint: string;
  /** Exact model-visible conversation prefix, excluding volatile system/tool declarations. */
  checkpointFingerprint?: string;
  expectedAssistantFingerprint?: string;
  anchors?: ForkAnchor[];
  inheritedThrough?: number;
  lastActive: number;
}

export function resolveSessionStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return acpProfileLayout(resolvePiAgentDir(env)).acpSessionRegistry;
}

const MAX_RECORDS = 256;
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

export class AcpSessionStore {
  constructor(private readonly file = resolveSessionStorePath()) {}

  get(piSessionId: string): SavedSessionRecord | undefined {
    return this.read()
      .filter((record) => Date.now() - record.lastActive <= MAX_AGE_MS)
      .find((record) => record.piSessionId === piSessionId);
  }

  forkParent(piSessionId: string): SavedSessionRecord | undefined {
    const records = this.read();
    const matches = records.filter((r) => r.piSessionId === piSessionId);
    const parent = matches[0];
    if (
      matches.length !== 1 ||
      !parent ||
      Date.now() - parent.lastActive > MAX_AGE_MS ||
      records.some((r) => r !== parent && r.acpSessionId === parent.acpSessionId)
    )
      return;
    return parent;
  }

  getAcpSessionId(piSessionId: string): string | undefined {
    return this.get(piSessionId)?.acpSessionId;
  }

  save(record: SavedSessionRecord): void {
    withStoreLock(this.file, () => {
      const records = this.read().filter(
        (candidate) => candidate.piSessionId !== record.piSessionId,
      );
      records.push(record);
      records.sort((left, right) => right.lastActive - left.lastActive);
      this.write(records.slice(0, MAX_RECORDS));
    });
  }

  /** Removes the Pi session's record; with `acpSessionId`, only when the record still points at that ACP session. */
  remove(piSessionId: string, acpSessionId?: string): void {
    withStoreLock(this.file, () =>
      this.write(
        this.read().filter(
          (record) =>
            record.piSessionId !== piSessionId ||
            (acpSessionId !== undefined && record.acpSessionId !== acpSessionId),
        ),
      ),
    );
  }

  clear(): void {
    withStoreLock(this.file, () => fs.rmSync(this.file, { force: true }));
  }

  private read(): SavedSessionRecord[] {
    try {
      const parsed = readJson<unknown>(this.file);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(validRecord);
    } catch {
      return [];
    }
  }

  private write(records: SavedSessionRecord[]): void {
    if (records.length === 0) {
      fs.rmSync(this.file, { force: true });
      return;
    }
    writeAtomicJson(this.file, records);
  }
}

function validRecord(value: unknown): value is SavedSessionRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<SavedSessionRecord>;
  return (
    typeof record.piSessionId === "string" &&
    typeof record.acpSessionId === "string" &&
    typeof record.acpModelId === "string" &&
    typeof record.credentialId === "string" &&
    typeof record.cwd === "string" &&
    Number.isSafeInteger(record.messageCount) &&
    (record.messageCount ?? -1) >= 0 &&
    typeof record.historyFingerprint === "string" &&
    (record.checkpointFingerprint === undefined ||
      typeof record.checkpointFingerprint === "string") &&
    (record.expectedAssistantFingerprint === undefined ||
      typeof record.expectedAssistantFingerprint === "string") &&
    (record.inheritedThrough === undefined ||
      (Number.isSafeInteger(record.inheritedThrough) && record.inheritedThrough >= 0)) &&
    (record.anchors === undefined ||
      (Array.isArray(record.anchors) &&
        record.anchors.every(
          (a) =>
            a &&
            typeof a.entryId === "string" &&
            typeof a.messageId === "string" &&
            stepKey.test(a.messageId) &&
            typeof a.prefix === "string" &&
            typeof a.assistant === "string",
        ))) &&
    typeof record.lastActive === "number" &&
    Number.isFinite(record.lastActive)
  );
}
