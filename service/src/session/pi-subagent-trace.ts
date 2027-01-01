import { samePathOrId } from "../storage/path-identity";
import * as fs from "node:fs";
import * as path from "node:path";
import { readChildSession } from "./pi-storage";
import { contentText, extractPiToolResultText, formatPiToolUse } from "./pi-tool-format";
import { optional } from "../storage/regular";
import { parseJson, row, rows, string, type Row } from "./lf-json";
import { mergeToolResult } from "../../../shared/stream-projection";
import type { StreamEvent } from "./types";

export const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

// pi-subagents progress.tokens accumulates input + output, excluding cache traffic.
export function childTokens(usage: Row) {
  const input = count(usage.input),
    output = count(usage.output);
  return input == null || output == null ? undefined : count(input + output);
}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINE = 256 * 1024;
const MAX_EVENTS = 256;
const MAX_TEXT = 8192;
const NATIVE_FILE_TOOLS = new Set(["Read", "Write", "Edit"]);
const clip = (text: string) => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 1) + "…" : text);
const preview = (value: unknown) => string(value)?.slice(0, 512) ?? "";

type ChildContext = "fresh" | "fork";
export function childContext(...hints: unknown[]): ChildContext | undefined {
  return hints.includes("fork") ? "fork" : hints.includes("fresh") ? "fresh" : undefined;
}
function ownsLink(parent: string, link: unknown) {
  return (
    typeof link === "string" &&
    path.isAbsolute(link) &&
    (link === parent ||
      optional(() => fs.realpathSync.native(link) === fs.realpathSync.native(parent)))
  );
}

/** One bounded trace. Native entries replace previews once the session becomes readable. */
export class PiChildTrace {
  private events: StreamEvent[] = [];
  private calls = new Map<string, number>();
  private nativeToolUses = 0;
  private seen = new Set<string>();
  private current?: { tool: string; args: string; start?: number; ended?: boolean };
  private cursor?: {
    dev: bigint;
    ino: bigint;
    offset: number;
    tail: Buffer | null;
    path: string;
    headerSeen: boolean;
  };
  private native = false;
  private file?: string;
  private context?: ChildContext;
  private pendingToolCalls?: string[];
  tokens?: number;
  private changed = false;
  finalText?: string;
  blocker?: string;
  lastTool?: string;

  get toolUses() {
    return this.calls.size + this.nativeToolUses || undefined;
  }

  update(
    parent: string | null,
    data: Row,
    terminal: boolean,
    context?: ChildContext,
  ): StreamEvent[] | undefined {
    this.changed = false;
    this.file = string(data.sessionFile) || this.file;
    this.context = childContext(this.context, context);
    if (this.file && parent && this.context !== "fork")
      this.follow(parent, this.file, string(data.runId));
    if (!this.native) this.previews(data, terminal);
    return this.changed ? this.events.slice() : undefined;
  }

  // Pi can return the preceding answer if its last assistant turn had no text.
  withoutFinalAnswer(summary: string | undefined, events: StreamEvent[] | undefined) {
    if (!summary || !this.native) return events;
    for (let i = this.events.length - 1; i >= 0; i--) {
      const event = this.events[i];
      if (event.kind !== "text") continue;
      if (event.content.trim() === clip(summary.trim()))
        return this.events.filter((_, index) => index !== i);
      break;
    }
    return events;
  }

  private follow(parent: string, file: string, runId?: string) {
    const cursor = this.cursor && samePathOrId(this.cursor.path, file) ? this.cursor : undefined;
    if (cursor && cursor.offset >= MAX_BYTES) return;
    readChildSession(parent, file, (fd, size, { dev, ino }) => {
      const offset = cursor?.offset ?? 0;
      if ((cursor && (cursor.dev !== dev || cursor.ino !== ino)) || size <= offset) return;
      const buffer = Buffer.allocUnsafe(Math.min(size, MAX_BYTES) - offset);
      const n = fs.readSync(fd, buffer, 0, buffer.length, offset);
      const bytes = buffer.subarray(0, n);
      let header = !cursor?.headerSeen;
      let tail = cursor ? cursor.tail : Buffer.alloc(0);
      const line = (next: Buffer): Buffer | null => {
        if (!tail || tail.length + next.length > MAX_LINE) return null;
        return tail.length ? Buffer.concat([tail, next]) : next;
      };
      let start = 0;
      for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
        const data = line(bytes.subarray(start, end));
        const entry = row(data ? parseJson(data.toString("utf8")) : undefined);
        if (header) {
          const link = entry.parentSession;
          if (
            entry.type !== "session" ||
            !string(entry.id) ||
            (link != null && !ownsLink(parent, link))
          ) {
            this.cursor = {
              dev,
              ino,
              offset: MAX_BYTES,
              tail: null,
              path: file,
              headerSeen: false,
            };
            return;
          }
          // pi-subagents 0.91 workflow rows omit context. Its fresh writer owns
          // <parent>/<child run>/run-N/session.jsonl. Forks use a separate
          // forks directory, including under a configured run root.
          if (link != null && this.context !== "fresh") {
            const root = path.join(path.dirname(parent), path.basename(parent, ".jsonl"));
            const parts = path.relative(root, file).split(path.sep);
            if (
              parts.length !== 3 ||
              !runId ||
              parts[0] !== runId ||
              !/^run-\d+$/.test(parts[1]) ||
              parts[2] !== "session.jsonl"
            )
              return;
          }
          header = false;
          this.tokens = undefined;
          this.native = true;
          this.pendingToolCalls = undefined;
          this.changed ||= this.events.length > 0;
          this.events = [];
          this.calls.clear();
          this.nativeToolUses = 0;
          this.seen.clear();
          this.finalText = undefined;
        } else if (entry.type === "message") {
          this.message(row(entry.message));
        }
        tail = Buffer.alloc(0);
        start = end + 1;
      }
      // Retain only a bounded partial line; offsets count bytes, not decoded characters.
      const partial = line(bytes.subarray(start));
      this.cursor = {
        dev,
        ino,
        offset: offset + n,
        tail: partial && Buffer.from(partial),
        path: file,
        headerSeen: !header,
      };
    });
  }

  private add(event: StreamEvent) {
    if (this.events.length >= MAX_EVENTS) return;
    this.changed = true;
    this.events.push({ ...event, content: clip(event.content) });
  }

  private message(message: Row) {
    if (message.role === "toolResult") {
      if (message.toolName === "contact_supervisor" && message.isError) {
        const reason = extractPiToolResultText(message.content);
        if (reason.startsWith("Supervisor unavailable:")) this.blocker = clip(reason);
      }
      const id = string(message.toolCallId);
      const index = id && this.calls.get(id);
      if (typeof index !== "number") return;
      this.events[index] = mergeToolResult(this.events[index], {
        content: clip(extractPiToolResultText(message.content)),
        isError: message.isError === true,
      });
      this.changed = true;
    } else if (message.role === "assistant") {
      const tokens = childTokens(row(message.usage));
      if (tokens != null) this.tokens = (this.tokens ?? 0) + tokens;
      if (this.finalText) this.add({ kind: "text", content: this.finalText });
      this.finalText = undefined;
      const blocks = rows(message.content);
      const hasTools = blocks.some(({ type }) => type === "toolCall");
      for (const block of blocks) {
        const type = block.type;
        // ACP native tools run inside the provider and persist as synthetic thinking blocks
        // (`nativeActivity: true`) with an optional `nativeFile` inventory rather than Pi toolCalls.
        if (type === "thinking" && block.nativeActivity === true) {
          const file = row(block.nativeFile);
          const name = string(file.name);
          const filePath = string(file.path);
          if (name && NATIVE_FILE_TOOLS.has(name) && filePath && this.events.length < MAX_EVENTS) {
            this.nativeToolUses++;
            this.lastTool = name;
            const use = formatPiToolUse(name.toLowerCase(), { path: filePath });
            this.add({ kind: "tool_use", ...use, toolName: name });
          }
          continue;
        }
        const content = type === "thinking" ? string(block.thinking) : string(block.text);
        if ((type === "thinking" || (type === "text" && hasTools)) && content?.trim()) {
          this.add({ kind: type, content });
        } else if (type === "toolCall") {
          const tool = preview(block.name);
          const id = preview(block.id);
          if (!tool || !id || this.calls.has(id) || this.events.length >= MAX_EVENTS) continue;
          this.calls.set(id, this.events.length);
          this.lastTool = tool;
          const use =
            optional(() => formatPiToolUse(tool, row(block.arguments))) ?? formatPiToolUse(tool);
          this.add({ kind: "tool_use", toolUseId: id, ...use });
        }
      }
      // Hold the last non-tool answer for the card's summary until another assistant turn follows.
      if (!hasTools) this.finalText = clip(contentText(message.content).trim()) || undefined;
    }
  }

  private previews(data: Row, terminal: boolean) {
    const add = (tool: string, args: string) => {
      const use = formatPiToolUse(tool);
      this.lastTool = tool;
      this.add({ kind: "tool_use", ...use, content: args ? `**${tool}** ${args}` : use.content });
    };
    for (const entry of rows(data.recentTools).slice(-32)) {
      const tool = preview(entry.tool),
        args = preview(entry.args);
      if (!tool || typeof entry.endMs !== "number" || !Number.isFinite(entry.endMs)) continue;
      const key = JSON.stringify([entry.endMs, tool, args]);
      if (this.seen.has(key) || this.seen.size >= MAX_EVENTS) continue;
      this.seen.add(key);
      const current = this.current;
      if (
        current &&
        !current.ended &&
        current.tool === tool &&
        current.args === args &&
        (current.start ?? 0) <= entry.endMs
      )
        current.ended = true;
      else add(tool, args);
    }
    const activity = row(data.activity);
    const tool = preview(activity.currentTool ?? data.currentTool);
    const args = preview(activity.currentToolArgs ?? data.currentToolArgs);
    const startedAt = activity.currentToolStartedAt ?? data.currentToolStartedAt;
    const start =
      typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : undefined;
    const previous = this.current;
    if (
      tool &&
      args &&
      !terminal &&
      (previous?.tool !== tool || previous.args !== args || previous.start !== start)
    ) {
      this.current = { tool, args, start };
      add(tool, args);
    }
    const toolCalls = rows(data.toolCalls)
      .slice(-64)
      .map((call) => preview(call.expandedText ?? call.text).trim())
      .filter(Boolean);
    if (this.events.length) {
      this.pendingToolCalls = undefined;
      return;
    }
    if (toolCalls.length) this.pendingToolCalls = toolCalls;
    if (terminal) {
      const calls = toolCalls.length ? toolCalls : (this.pendingToolCalls ?? []);
      this.pendingToolCalls = undefined;
      for (const summary of calls) {
        const [name] = summary.split(/\s/, 1);
        if (name) add(name === "$" ? "bash" : name, summary.slice(name.length).trimStart());
      }
    }
  }
}
