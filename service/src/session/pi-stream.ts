import { parsePlanSteps } from "../../../shared/steps";
import type { NativeTool } from "./acp/adapter";
import { formatPiToolUse } from "./pi-tool-format";
import type { StreamEvent } from "./types";

type Block = { sent: string; start: number; end?: number; ended?: boolean; text: boolean };

/** Content indices are local to an assistant message; panel offsets are local to a reply. */
export class PiReply {
  private blocks = new Map<number, Block>();
  private base = 0;
  text = "";

  nextMessage() {
    this.base = this.text.length;
    this.blocks.clear();
  }

  split() {
    this.base = 0;
    this.text = "";
  }

  nativeUse(tool: Extract<NativeTool, { status: "in_progress" }>): StreamEvent {
    const { id, name, args, startedAt } = tool;
    const base = {
      kind: "tool_use" as const,
      toolName: name,
      toolUseId: id,
      startedAt,
      contentOffset: this.text.length,
      backgroundToolActivity: true,
    };
    if (name === "WebSearch") {
      const detail = [
        typeof args.query === "string" && args.query && `\`${args.query}\``,
        typeof args.domain === "string" && args.domain && `(${args.domain})`,
      ]
        .filter(Boolean)
        .join(" ");
      return {
        ...base,
        toolSource: "builtin",
        content: ["**WebSearch**", detail].filter(Boolean).join(" "),
      };
    }
    const builtin = ["Read", "Write", "Edit", "Bash"].includes(name);
    const formatted = formatPiToolUse(builtin ? name.toLowerCase() : name, args);
    if (name === "update_steps") {
      const steps = parsePlanSteps(args);
      if (steps.length > 0) {
        return { ...formatted, ...base, toolInput: { tool: "update_steps", steps } };
      }
    }
    return { ...formatted, ...base };
  }

  update(
    index: number,
    type: string,
    content: string,
    emit: (event: StreamEvent) => void,
    backgroundToolActivity = false,
  ) {
    if (!Number.isInteger(index)) return;
    const now = Date.now();
    const block: Block = this.blocks.get(index) ?? {
      sent: "",
      start: now,
      text: type.startsWith("text_"),
    };
    this.blocks.set(index, block);
    if (block.ended) return;
    for (const [i, earlier] of this.blocks) if (i < index) earlier.end ??= now;
    if (type === "text_delta" || type === "thinking_delta") {
      block.sent += content;
      if (block.text) this.text += content;
      emit({ kind: type, content, ...(block.text ? {} : { startedAt: block.start }) });
    } else if (type === "thinking_start")
      emit({ kind: "thinking_delta", content: "", startedAt: block.start });
    else if (type === "text_end" || type === "thinking_end") {
      block.ended = true;
      if (block.text) {
        const tail = content.startsWith(block.sent) ? content.slice(block.sent.length) : "";
        if (tail) {
          this.text += tail;
          emit({ kind: "text_delta", content: tail });
        }
        block.sent = content;
        emit({ kind: "text", content });
      } else {
        const durationMs = (block.end ?? now) - block.start;
        let contentOffset = this.base;
        for (const [i, b] of this.blocks) if (i < index && b.text) contentOffset += b.sent.length;
        emit({ kind: "thinking_delta", content: "", durationMs, thinkingFollows: true });
        emit({ kind: "thinking", content, durationMs, contentOffset, backgroundToolActivity });
      }
    }
  }
}
