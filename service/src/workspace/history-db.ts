import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { createHash } from "crypto";
import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "../../../shared/ws-protocol.ts";
import { openPrivateDatabase } from "../storage/layout.ts";
import type { Message } from "./types";

export function compressText(text: string, level: 3 | 19): Buffer {
  return zstdCompressSync(Buffer.from(text), {
    params: { [constants.ZSTD_c_compressionLevel]: level },
  });
}

export function decodeMessageBody(body: string | Uint8Array, maxOutputLength?: number): string {
  return typeof body === "string"
    ? body
    : zstdDecompressSync(body, { maxOutputLength }).toString("utf8");
}

// Earlier histories stored only the text of background notifications.
function restoreActivity(events: Message["events"]) {
  if (events == null) return;
  if (!Array.isArray(events)) throw new Error("Invalid history events");
  for (const event of events) {
    if (!isRecord(event) || typeof event.kind !== "string")
      throw new Error("Invalid history event");
    if (
      event.kind === "thinking" &&
      event.backgroundToolActivity === undefined &&
      typeof event.content === "string" &&
      event.content.trimStart().startsWith("[Antigravity tool:")
    )
      event.backgroundToolActivity = true;
    if (event.subagent != null) {
      if (!isRecord(event.subagent)) throw new Error("Invalid history subagent event");
      restoreActivity(event.subagent.events);
    }
  }
}

type MessageRow = { id: string; body: string | Uint8Array };

export interface HistoryPage {
  messages: Message[];
  hasMore: boolean;
  hasNewer: boolean;
}

const messageKinds = new Set(["user", "agent", "system"]);
const messageStatuses = new Set([
  "done",
  "streaming",
  "error",
  "queued",
  "starting",
  "dispatching",
  "outcome_unknown",
]);

// Every workspace's messages, one row each, the Message as JSON. A save
// writes only the messages that changed: a long history is tens of
// megabytes. The search index (history-index.ts) is built from this file in
// a worker thread and can be deleted at any time; this one is the history
// itself.
export class HistoryDb {
  private db: DatabaseSync;
  // Per workspace: the hash of each message as last written, and the next
  // position. Filled on first use from the file.
  private written = new Map<string, Map<string, string>>();
  private nextSeq = new Map<string, number>();

  readonly file: string;

  constructor(file: string) {
    this.file = file;
    this.db = openPrivateDatabase(file);
    this.db.exec(`
      pragma journal_mode = wal;
      pragma synchronous = normal;
      pragma busy_timeout = 5000;
      create table if not exists messages (
        session text not null,
        id text not null,
        seq integer not null,
        ts integer not null,
        kind text not null,
        status text not null,
        hash text not null,
        body blob not null,
        primary key (session, id)
      );
      create index if not exists messages_order on messages (session, seq);
      create index if not exists messages_ts on messages (session, ts, seq);
    `);
  }

  hasUnfinishedDispatch(session: string): boolean {
    return (
      this.db
        .prepare(
          "select 1 from messages where session = ? and status in ('starting', 'dispatching') limit 1",
        )
        .get(session) !== undefined
    );
  }

  private parseMessageRow(id: string, body: string | Uint8Array): Message {
    const message: unknown = JSON.parse(decodeMessageBody(body));
    if (
      !isRecord(message) ||
      message.id !== id ||
      (message.agentId !== null && typeof message.agentId !== "string") ||
      typeof message.content !== "string" ||
      !Number.isFinite(message.timestamp) ||
      typeof message.status !== "string" ||
      !messageStatuses.has(message.status) ||
      (message.kind != null &&
        (typeof message.kind !== "string" || !messageKinds.has(message.kind)))
    ) {
      throw new Error(`Invalid history message: ${id}`);
    }
    const row = message as unknown as Message;
    restoreActivity(row.events);
    return row;
  }

  // Throws when a row cannot be parsed: an empty list would be saved over it.
  // Streams rows one by one so optional on-load summarization avoids retaining
  // all compressed blobs and full event trees simultaneously.
  load(session: string, mapMessage?: (message: Message) => Message): Message[] {
    const stmt = this.db.prepare(
      "select id, body, hash, seq from messages where session = ? order by seq",
    );
    const messages: Message[] = [];
    const written = new Map<string, string>();
    let lastSeq = -1;
    for (const r of stmt.iterate(session) as Iterable<{
      id: string;
      body: string | Uint8Array;
      hash: string;
      seq: number;
    }>) {
      const row = this.parseMessageRow(r.id, r.body);
      written.set(row.id, r.hash);
      lastSeq = r.seq;
      messages.push(mapMessage ? mapMessage(row) : row);
    }
    this.written.set(session, written);
    this.nextSeq.set(session, lastSeq >= 0 ? lastSeq + 1 : 0);
    return messages;
  }

  // Read-only projections must not seed the write baseline; only a full load can do that.
  *readMessages(session: string): IterableIterator<Message> {
    const rows = this.db
      .prepare("select id, body from messages where session = ? order by seq")
      .iterate(session) as Iterable<MessageRow>;
    for (const { id, body } of rows) yield this.parseMessageRow(id, body);
  }

  loadTail(session: string, limit: number): HistoryPage {
    const older = this.db
      .prepare("select id, body from messages where session = ? order by seq desc limit ?")
      .all(session, limit + 1) as MessageRow[];
    return {
      messages: this.parsePageRows(older.slice(0, limit).reverse()),
      hasMore: older.length > limit,
      hasNewer: false,
    };
  }

  loadBefore(session: string, beforeTs: number, limit: number): HistoryPage {
    if (beforeTs === Infinity) return this.loadTail(session, limit);
    const older = this.timestampPageRows(session, beforeTs, limit + 1, "before");
    const tied = limit === 0 ? [] : this.timestampTies(session, beforeTs);
    return {
      messages: this.parsePageRows([...older.slice(0, limit).reverse(), ...tied]),
      hasMore: older.length > limit,
      hasNewer: false,
    };
  }

  loadAfter(session: string, afterTs: number, limit: number): HistoryPage {
    const newer = this.timestampPageRows(session, afterTs, limit + 1, "after");
    const tied = limit === 0 ? [] : this.timestampTies(session, afterTs);
    return {
      messages: this.parsePageRows([...tied, ...newer.slice(0, limit)]),
      hasMore: false,
      hasNewer: newer.length > limit,
    };
  }

  loadAround(session: string, messageId: string, limit: number): HistoryPage {
    const anchor =
      limit > 0
        ? (this.db
            .prepare("select seq from messages where session = ? and id = ?")
            .get(session, messageId) as { seq: number } | undefined)
        : undefined;
    if (!anchor) return { messages: [], hasMore: false, hasNewer: false };
    const older = this.db
      .prepare(
        "select id, body from messages where session = ? and seq < ? order by seq desc limit ?",
      )
      .all(session, anchor.seq, limit) as MessageRow[];
    const forwardLimit = limit - Math.min(Math.floor(limit / 2), older.length);
    const forward = this.db
      .prepare("select id, body from messages where session = ? and seq >= ? order by seq limit ?")
      .all(session, anchor.seq, forwardLimit + 1) as MessageRow[];
    const beforeCount = limit - Math.min(forwardLimit, forward.length);
    return {
      messages: this.parsePageRows([
        ...older.slice(0, beforeCount).reverse(),
        ...forward.slice(0, forwardLimit),
      ]),
      hasMore: older.length > beforeCount,
      hasNewer: forward.length > forwardLimit,
    };
  }

  private timestampPageRows(
    session: string,
    ts: number,
    limit: number,
    direction: "before" | "after",
  ): MessageRow[] {
    // Timestamps can be out of sequence. Select in transcript order and fetch
    // bodies only after the indexed range has been sorted and capped.
    const compare = direction === "before" ? "<" : ">";
    const order = direction === "before" ? "desc" : "asc";
    return this.db
      .prepare(
        `select id, body from messages where rowid in (
          select rowid from messages where session = ? and ts ${compare} ? order by seq ${order} limit ?
        ) order by seq ${order}`,
      )
      .all(session, ts, limit) as MessageRow[];
  }

  private timestampTies(session: string, ts: number): MessageRow[] {
    return this.db
      .prepare("select id, body from messages where session = ? and ts = ? order by seq")
      .all(session, ts) as MessageRow[];
  }

  private parsePageRows(rows: MessageRow[]): Message[] {
    return rows.map(({ id, body }) => this.parseMessageRow(id, body));
  }

  loadMessage(session: string, id: string): Message | undefined {
    const row = this.db
      .prepare("select id, body from messages where session = ? and id = ?")
      .get(session, id) as { id: string; body: string | Uint8Array } | undefined;
    return row ? this.parseMessageRow(row.id, row.body) : undefined;
  }

  loadPreviousUser(session: string, id: string): Message | undefined {
    const row = this.db
      .prepare(
        `select id, body from messages where session = ? and kind = 'user'
        and seq < (select seq from messages where session = ? and id = ?)
        order by seq desc limit 1`,
      )
      .get(session, session, id) as { id: string; body: string | Uint8Array } | undefined;
    return row ? this.parseMessageRow(row.id, row.body) : undefined;
  }

  hasWritten(session: string, id: string): boolean {
    return this.writtenOf(session).has(id);
  }

  // Writes the messages in `changed` (every one, compared by content, for
  // "all"), the new ones, and drops the ones no longer listed. True when
  // anything was written. Read-only summary messages are never written back
  // over full rows on disk; callers must hydrate before mutating.
  save(session: string, messages: Message[], changed: ReadonlySet<string> | "all"): boolean {
    const written = this.writtenOf(session);
    let seq = this.nextSeq.get(session) ?? 0;
    const insert = this.db.prepare(
      "insert into messages (session, id, seq, ts, kind, status, hash, body) values (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const update = this.db.prepare(
      "update messages set ts = ?, kind = ?, status = ?, hash = ?, body = ? where session = ? and id = ?",
    );
    const remove = this.db.prepare("delete from messages where session = ? and id = ?");
    let wrote = false;
    this.db.exec("begin immediate");
    try {
      for (const m of messages) {
        const had = written.get(m.id);
        if (m.detail === "summary") {
          if (had === undefined) {
            throw new Error(`Refusing to persist summary-only message: ${m.id}`);
          }
          if (changed !== "all" && changed.has(m.id)) {
            throw new Error(`Refusing to overwrite full message with summary: ${m.id}`);
          }
          continue;
        }
        if (had !== undefined && changed !== "all" && !changed.has(m.id)) continue;
        const body = JSON.stringify(m);
        const hash = createHash("sha1").update(body).digest("base64");
        if (had === hash) continue;
        const compressed = compressText(body, 3);
        if (had === undefined) {
          insert.run(session, m.id, seq++, m.timestamp, m.kind, m.status, hash, compressed);
        } else {
          update.run(m.timestamp, m.kind, m.status, hash, compressed, session, m.id);
        }
        written.set(m.id, hash);
        wrote = true;
      }
      if (written.size > messages.length || wrote) {
        const listed = new Set(messages.map((m) => m.id));
        for (const id of [...written.keys()]) {
          if (listed.has(id)) continue;
          remove.run(session, id);
          written.delete(id);
          wrote = true;
        }
      }
      this.db.exec("commit");
    } catch (e) {
      // What is cached may no longer match the file; SQLite may have rolled
      // back already (a full disk does).
      this.forget(session);
      if (this.db.isTransaction) this.db.exec("rollback");
      throw e;
    }
    this.nextSeq.set(session, seq);
    return wrote;
  }

  delete(session: string): void {
    this.db.prepare("delete from messages where session = ?").run(session);
    this.forget(session);
  }

  forget(session: string): void {
    this.written.delete(session);
    this.nextSeq.delete(session);
  }

  cacheStats(): { sessions: number; entries: number } {
    let entries = 0;
    for (const hashes of this.written.values()) entries += hashes.size;
    return { sessions: this.written.size, entries };
  }

  // Everything in the file itself, none left in its -wal: a copy of
  // history.db alone is then the whole history.
  checkpoint(): void {
    this.db.exec("pragma wal_checkpoint(truncate)");
  }

  close(): void {
    this.checkpoint();
    this.db.close();
  }

  private writtenOf(session: string): Map<string, string> {
    let written = this.written.get(session);
    if (!written) {
      const rows = this.db
        .prepare("select id, hash, seq from messages where session = ?")
        .all(session) as Array<{ id: string; hash: string; seq: number }>;
      written = new Map(rows.map((r) => [r.id, r.hash]));
      this.written.set(session, written);
      this.nextSeq.set(
        session,
        rows.reduce((n, r) => Math.max(n, r.seq + 1), 0),
      );
    }
    return written;
  }
}
