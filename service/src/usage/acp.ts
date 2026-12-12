import { resolveInstanceDir, yaatLayout } from "../storage/layout";
import { lstatSync } from "node:fs";
import { readAcpBindings } from "../storage/acp-registry";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_PAGE_SIZE = 100;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;

export type AcpUsageSource = Readonly<{
  piSessionId: string;
  acpSessionId: string;
  /** Copied parent inferences are not child observations, including during parser backfills. */
  inheritedThrough?: number;
}>;

export type AcpUsageDiscovery =
  | { status: "ok"; sources: AcpUsageSource[] }
  | { status: "missing" | "unavailable" | "invalid-registry" };

export interface AcpUsageRow {
  idx: number;
  modelId: string | null;
  timestampMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
}

export type AcpUsagePage =
  | {
      status: "ok";
      rows: AcpUsageRow[];
      nextAfterIdx: number;
      hasMore: boolean;
      skippedRows: number;
    }
  | { status: "missing" | "unavailable" | "invalid-source" | "invalid-query" };

export type AcpUsageRowsResult =
  | { status: "ok"; rows: AcpUsageRow[] }
  | { status: "missing" | "unavailable" | "invalid-source" | "invalid-query" };

// The reader accepts only bindings returned by discovery; paths never leave this module.
const sourcePaths = new WeakMap<AcpUsageSource, string>();

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Discover native databases only through the controlled Pi home's explicit session bindings. */
export function discoverAcpUsageSources(options: {
  piSessionIds: Iterable<string>;
  dataDir?: string;
}): AcpUsageDiscovery {
  const allowed = new Set(options.piSessionIds);
  if (!allowed.size) return { status: "ok", sources: [] };
  const dataDir = resolveInstanceDir(options.dataDir ?? process.env.AGENT_TEAM_BASE_DIR);
  const { acpSessionRegistry, acpConversationsDir } = yaatLayout(dataDir);
  const registry = readAcpBindings(acpSessionRegistry);
  if (registry.status !== "ok") return registry;
  const sources: AcpUsageSource[] = [];
  for (const piSessionId of allowed) {
    const acpSessionId = registry.bindings.get(piSessionId);
    if (!acpSessionId) continue;
    const inheritedThrough = registry.inherited.get(acpSessionId);
    const source = Object.freeze({
      piSessionId,
      acpSessionId,
      ...(inheritedThrough !== undefined && { inheritedThrough }),
    });
    sourcePaths.set(source, join(acpConversationsDir, `${acpSessionId}.db`));
    sources.push(source);
  }
  return { status: "ok", sources };
}

type Field = bigint | Uint8Array;

function protobufReader(bytes: Uint8Array) {
  return {
    offset: 0,
    varint(): bigint {
      let value = 0n;
      for (let shift = 0n; shift <= 63n; shift += 7n) {
        const byte = bytes[this.offset++];
        if (byte === undefined || (shift === 63n && byte > 1)) break;
        value |= BigInt(byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) return value;
      }
      throw new Error("Invalid protobuf varint");
    },
  };
}

function fields(bytes: Uint8Array, wanted: readonly number[]): Map<number, Field> {
  const result = new Map<number, Field>();
  const reader = protobufReader(bytes);
  while (reader.offset < bytes.length) {
    const tag = reader.varint();
    if (tag < 8n || tag > 0xffff_ffffn) throw new Error("Invalid protobuf tag");
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    const selected = wanted.includes(field);
    let value: Field | undefined;
    if (wire === 0) {
      value = reader.varint();
    } else if (wire === 2) {
      const length = reader.varint();
      if (length > BigInt(bytes.length - reader.offset)) throw new Error("Invalid protobuf length");
      const end = reader.offset + Number(length);
      if (selected) value = bytes.subarray(reader.offset, end);
      reader.offset = end;
    } else if (wire === 1 || wire === 5) {
      reader.offset += wire === 1 ? 8 : 4;
      if (reader.offset > bytes.length) throw new Error("Truncated protobuf field");
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    if (selected) {
      if (value === undefined || result.has(field)) throw new Error("Invalid selected field");
      result.set(field, value);
    }
  }
  return result;
}

function bytes(field: Field | undefined): Uint8Array {
  if (!(field instanceof Uint8Array)) throw new Error("Expected protobuf bytes");
  return field;
}

function counter(field: Field | undefined): number {
  if (field === undefined) return 0; // Protobuf omits zero-valued scalars.
  if (typeof field !== "bigint" || field > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Invalid protobuf counter");
  }
  return Number(field);
}

function modelText(field: Field | undefined): string {
  return field instanceof Uint8Array && field.length <= 128
    ? Buffer.from(field).toString("utf8")
    : "";
}

function decodeModel(chat: Map<number, Field>): string | null {
  const label = modelText(chat.get(21));
  if (MODEL_ID.test(label)) return label;
  const base = modelText(chat.get(19));
  if (!MODEL_ID.test(base)) return null;
  const display = /^(.+) \((minimal|low|medium|high|xhigh|max)\)$/i.exec(label);
  if (display && display[1].toLowerCase().replaceAll(" ", "-") === base.toLowerCase()) {
    const slug = `${base}-${display[2].toLowerCase()}`;
    if (MODEL_ID.test(slug)) return slug;
  }
  return base;
}

function decodeTimestamp(field: Field | undefined): number | null {
  if (field === undefined) return null;
  const stamp = fields(bytes(field), [1, 2]);
  const seconds = counter(stamp.get(1));
  const nanos = counter(stamp.get(2));
  const timestampMs = seconds * 1000 + Math.floor(nanos / 1_000_000);
  return stamp.has(1) && nanos < 1_000_000_000 && timestampMs <= 8.64e15 ? timestampMs : null;
}

// Provenance: ws-1795577437371-4836k1 (#14555 embedded agy descriptor; #14561/#14772
// storage and envelope paths). Neon gen_metadata samples 26e2c834:1 and be7d71fc:70
// confirm the numeric projection. Usage fields 9/10 subdivide field 3, not extra tokens.
function decodeRow(
  idx: number,
  data: Uint8Array,
  stepTimestamp: (step: number) => number | null,
): AcpUsageRow {
  const envelope = fields(data, [1, 2]);
  const chat = fields(bytes(envelope.get(1)), [4, 9, 19, 21]);
  const usage = fields(bytes(chat.get(4)), [2, 3, 4, 5]);
  let timestampMs = chat.has(9) ? decodeTimestamp(fields(bytes(chat.get(9)), [4]).get(4)) : null;
  const steps = envelope.get(2);
  if (timestampMs === null && steps instanceof Uint8Array && steps.length) {
    // The first packed reference is the inference step. Later references can be tool results.
    timestampMs = stepTimestamp(counter(protobufReader(steps).varint()));
  }
  return {
    idx,
    modelId: decodeModel(chat),
    timestampMs,
    inputTokens: counter(usage.get(2)),
    outputTokens: counter(usage.get(3)),
    cacheWriteTokens: counter(usage.get(4)),
    cacheReadTokens: counter(usage.get(5)),
  };
}

// agy acp 1.5.25+ writes populated protobuf blobs with size = 0; keep strict
// length(data) = size verification for legacy non-zero rows and bound blob length.
const GEN_METADATA_DATA_SQL = `CASE
  WHEN typeof(data) = 'blob' AND (length(data) = size OR size = 0) AND length(data) <= ? THEN data
END AS data`;

function withAcpDatabase<T extends { status: string }>(
  source: AcpUsageSource,
  read: (db: DatabaseSync, stepTimestamp: (step: number) => number | null) => T,
): T | { status: "missing" | "unavailable" | "invalid-source" } {
  const path = sourcePaths.get(source);
  if (!path) return { status: "invalid-source" };
  try {
    // The managed gemini directory may link to the host login. The DB itself must not be a link.
    if (!lstatSync(path).isFile()) return { status: "unavailable" };
    using db = new DatabaseSync(path, { readOnly: true });
    // Legacy databases need no step lookup. Prepare lazily for the newer envelope.
    let stepQuery: ReturnType<DatabaseSync["prepare"]> | undefined;
    const stepTimestamp = (step: number): number | null => {
      try {
        stepQuery ??= db.prepare(`
          SELECT CASE WHEN typeof(metadata) = 'blob' AND length(metadata) <= ?
            THEN metadata END AS metadata FROM steps WHERE idx = ?
        `);
        const metadata = stepQuery.get(MAX_METADATA_BYTES, step)?.metadata;
        if (!(metadata instanceof Uint8Array)) return null;
        const timing = fields(metadata, [1, 6, 7, 8]);
        // On agy 1.5.25, field 7 marks completion and field 8 can move with later updates.
        return (
          decodeTimestamp(timing.get(7)) ??
          decodeTimestamp(timing.get(8)) ??
          decodeTimestamp(timing.get(6)) ??
          decodeTimestamp(timing.get(1))
        );
      } catch {
        return null;
      }
    };
    return read(db, stepTimestamp);
  } catch (error) {
    return { status: isMissing(error) ? "missing" : "unavailable" };
  }
}

/** Read a bounded page in idx order. The cursor advances past non-decodable rows. */
export function readAcpUsage(
  source: AcpUsageSource,
  options: { afterIdx?: number; limit?: number } = {},
): AcpUsagePage {
  const { afterIdx = -1, limit = MAX_PAGE_SIZE } = options;
  if (
    !Number.isSafeInteger(afterIdx) ||
    afterIdx < -1 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE_SIZE
  ) {
    return { status: "invalid-query" };
  }
  return withAcpDatabase(source, (db, stepTimestamp) => {
    const query = db.prepare(
      `SELECT idx, ${GEN_METADATA_DATA_SQL} FROM gen_metadata WHERE idx > ? ORDER BY idx LIMIT ?`,
    );
    const rows: AcpUsageRow[] = [];
    let skippedRows = 0;
    let nextAfterIdx = Math.max(afterIdx, source.inheritedThrough ?? -1);
    let hasMore = false;
    for (const { idx, data } of query.iterate(MAX_METADATA_BYTES, nextAfterIdx, limit + 1)) {
      if (rows.length + skippedRows === limit) {
        hasMore = true;
        break;
      }
      if (typeof idx !== "number" || !Number.isSafeInteger(idx)) return { status: "unavailable" };
      nextAfterIdx = idx;
      try {
        rows.push(
          decodeRow(idx, bytes(data instanceof Uint8Array ? data : undefined), stepTimestamp),
        );
      } catch {
        skippedRows++;
      }
    }
    return { status: "ok", rows, nextAfterIdx, hasMore, skippedRows };
  });
}

/** Re-read a bounded set of specific gen_metadata indices (e.g. for late-step timestamp repair). */
export function readAcpUsageRows(
  source: AcpUsageSource,
  idxs: readonly number[],
): AcpUsageRowsResult {
  const unique = [...new Set(idxs)];
  if (
    !unique.length ||
    unique.length > MAX_PAGE_SIZE ||
    unique.some((idx) => !Number.isSafeInteger(idx) || idx < 0)
  ) {
    return { status: "invalid-query" };
  }
  return withAcpDatabase(source, (db, stepTimestamp) => {
    const owned = unique.filter((idx) => idx > (source.inheritedThrough ?? -1));
    if (!owned.length) return { status: "ok", rows: [] };
    const placeholders = owned.map(() => "?").join(",");
    const query = db.prepare(
      `SELECT idx, ${GEN_METADATA_DATA_SQL} FROM gen_metadata WHERE idx IN (${placeholders}) ORDER BY idx`,
    );
    const rows: AcpUsageRow[] = [];
    for (const { idx, data } of query.iterate(MAX_METADATA_BYTES, ...owned)) {
      if (typeof idx !== "number" || !Number.isSafeInteger(idx)) return { status: "unavailable" };
      try {
        rows.push(
          decodeRow(idx, bytes(data instanceof Uint8Array ? data : undefined), stepTimestamp),
        );
      } catch {
        // Non-decodable rows remain skipped during targeted repair.
      }
    }
    return { status: "ok", rows };
  });
}

/** Return true if any gen_metadata row up to maxIdx is absent from observations (e.g. skipped/corrupt). */
export function hasUnrecordedAcpMetadata(
  source: AcpUsageSource,
  maxIdx: number,
  hasObservation: (idx: number) => boolean,
): boolean {
  if (!Number.isSafeInteger(maxIdx) || maxIdx < 0) return true;
  const result = withAcpDatabase(source, (db) => {
    const query = db.prepare("SELECT idx FROM gen_metadata WHERE idx > ? AND idx <= ?");
    for (const { idx } of query.iterate(source.inheritedThrough ?? -1, maxIdx)) {
      if (typeof idx !== "number" || !Number.isSafeInteger(idx) || !hasObservation(idx)) {
        return { status: "ok" as const, missing: true };
      }
    }
    return { status: "ok" as const, missing: false };
  });
  return result.status !== "ok" || result.missing;
}
