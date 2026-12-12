import { fstatSync, readSync } from "node:fs";
import { calculateCost, type Model, type Usage } from "@earendil-works/pi-ai";
import { acpTranscriptRelativeParts } from "../../storage/layout";
import { readRegularFromPinnedDir, withPinnedDirUnderRoot } from "../../storage/regular";
import { emptyUsage, token } from "./usage";

interface Cursor {
  dev: bigint;
  ino: bigint;
  offset: number;
}

/** One ACP prompt spans multiple Pi writers. Start at EOF even on a resumed binding. */
export class SliceUsage {
  private cursor?: Cursor;
  private checkpoint = false;
  private readonly emitted = emptyUsage();
  private updates = 0;
  private rows = 0;
  private tools = 0;
  private used?: number;
  private lastPrompt = 0;

  constructor(
    private readonly home: string,
    private readonly sessionId: string,
    private readonly model: Model<string>,
  ) {
    this.read();
  }

  observe(used: number) {
    this.used = used;
    this.updates++;
  }

  tool(): Usage {
    const usage = this.delta();
    this.used = undefined;
    this.tools++;
    this.emitted.input += usage.input;
    this.emitted.output += usage.output;
    this.emitted.cacheRead += usage.cacheRead;
    calculateCost(this.model, usage);
    return usage;
  }

  terminal(aggregate: Usage): Usage {
    const before = this.rows;
    const usage = this.delta();
    const hasTail = this.rows > before && this.rows >= this.updates;
    const multi = this.tools > 0 || this.updates > 1 || this.rows > 1;
    if (!hasTail) {
      // Missing/late tail: ACP reports the whole prompt. Never charge earlier writers twice.
      usage.input = Math.max(usage.input, aggregate.input - this.emitted.input);
      usage.output = Math.max(usage.output, aggregate.output - this.emitted.output);
      usage.cacheRead = Math.max(usage.cacheRead, aggregate.cacheRead - this.emitted.cacheRead);
      usage.cacheWrite = aggregate.cacheWrite;
      usage.totalTokens =
        this.used ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    }
    if (!multi && aggregate.reasoning !== undefined) usage.reasoning = aggregate.reasoning;
    // A usage_update includes output. Prefer the exact last prompt when its row is present.
    // Pi checks input + cacheRead on stop, but never on toolUse. Keep net input first.
    const bound = hasTail
      ? this.lastPrompt
      : multi
        ? Math.min(this.used ?? Infinity, this.model.contextWindow)
        : Infinity;
    usage.input = Math.min(usage.input, bound);
    usage.cacheRead = Math.min(usage.cacheRead, bound - usage.input);
    calculateCost(this.model, usage);
    return usage;
  }

  private delta() {
    const usage = emptyUsage();
    this.read((line) => {
      if (!line) return;
      let row: Record<string, unknown> | null;
      try {
        row = JSON.parse(line) as Record<string, unknown> | null;
      } catch {
        return;
      }
      if (row?.type === "USER_INPUT") {
        this.checkpoint =
          typeof row.content === "string" &&
          /^\s*(?:<USER_REQUEST>\s*)?Write only a concise Markdown conversation checkpoint \(at most 2,000 words\)\./.test(
            row.content,
          );
      }
      if (this.checkpoint || row?.type !== "PLANNER_RESPONSE") return;
      const input = token(row.input_tokens);
      const output = token(row.output_tokens);
      const cache = token(row.cache_read_tokens ?? 0);
      if (input === undefined || output === undefined || cache === undefined) return;
      this.rows++;
      // agy records uncached input separately (cache_read_tokens can exceed input_tokens).
      usage.input += input;
      usage.output += output;
      usage.cacheRead += cache;
      this.lastPrompt = input + cache;
      usage.totalTokens = this.lastPrompt + output;
    });
    usage.totalTokens = this.used ?? usage.totalTokens;
    return usage;
  }

  private read(consume?: (line: string) => void) {
    try {
      withPinnedDirUnderRoot(this.home, this.home, (root) =>
        readRegularFromPinnedDir(root, acpTranscriptRelativeParts(this.sessionId), (fd, size) => {
          const { dev, ino } = fstatSync(fd, { bigint: true });
          if (!consume) {
            this.cursor = { dev, ino, offset: size };
            return;
          }
          const prev = this.cursor;
          const offset =
            prev && prev.dev === dev && prev.ino === ino && prev.offset <= size ? prev.offset : 0;
          if (offset === 0) this.checkpoint = false;
          const cursor = { dev, ino, offset };
          this.cursor = cursor;
          // Keep the cursor on a byte boundary after LF. A partial JSON/UTF-8 suffix is retried.
          const buffer = Buffer.allocUnsafe(Math.min(65536, size - offset));
          let tail = Buffer.alloc(0);
          for (let pos = offset; pos < size;) {
            const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - pos), pos);
            if (!n) break;
            const bytes = Buffer.concat([tail, buffer.subarray(0, n)]);
            pos += n;
            let start = 0;
            for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
              consume(bytes.toString("utf8", start, end));
              start = end + 1;
            }
            tail = bytes.subarray(start);
            cursor.offset = pos - tail.length;
          }
        }),
      );
    } catch {
      // Transcript telemetry is optional; a failed probe must not break a tool call.
    }
  }
}
