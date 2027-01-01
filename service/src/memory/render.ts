import { createHash } from "node:crypto";
import type { MemoryTrack } from "../../../shared/memory";

// Imports may contain pasted metadata even inside a prose field. Do not
// partially rewrite a card (the missing text might be its scope condition).
export function hasMemoryReceipts(text: string): boolean {
  return /\b(?:source_?ids|memory_?lineage|import_?record_?key)\b|\b(?:receipts?|lineage|sources)["']?\s*[:=]\s*\[/iu.test(
    text,
  );
}

export interface PromptRenderableCard {
  id: string;
  track: MemoryTrack;
  title: string;
  content: string;
  scopeCondition: string;
  asOf: string | null;
  asOfRange: string | null;
  sourceSentAt?: string | null;
  durability?: string;
}

function observationDay(raw?: string | null) {
  if (!raw) return "";
  // Preserve the recorded calendar day and offset rather than converting wall time on the host.
  if (/^\d{4}-\d\d-\d\d(?:$|[T ])/.test(raw)) return raw.slice(0, 10);
  if (/^(?:\d{10}|\d{13})$/.test(raw))
    return new Date(Number(raw) * (raw.length === 10 ? 1000 : 1)).toISOString().slice(0, 10);
  return "";
}

/**
 * Render a memory card for model-facing prompts.
 * Invariant: NEVER include `source_ids`, `memory_lineage`, `import_record_key`,
 * or receipt arrays in model-facing prompt output.
 */
export function renderCardForPrompt(card: PromptRenderableCard): string {
  const lines: string[] = [];
  const title = card.title.trim();
  const content = card.content.trim();
  const scope = card.scopeCondition.trim();
  const range = card.asOfRange?.trim() || card.asOf?.trim() || observationDay(card.sourceSentAt);

  if (title) lines.push(title);
  if (content) lines.push(content);
  if (scope) {
    lines.push(card.track === "behavior" ? `适用边界：${scope}` : scope);
  }
  const cue = /^(?:temporary|time[_-]bound|volatile)$/i.test(card.durability ?? "")
    ? "Temporary · verify before use"
    : "";
  if (range || cue) lines.push([range, cue].filter(Boolean).join(" · "));
  return lines.join("\n");
}

export function memoryDigest(card: PromptRenderableCard) {
  return createHash("sha256").update(renderCardForPrompt(card)).digest("base64url");
}

/** Canonical text fed to the embedder and lexical search index. */
export function cardIndexText(
  card: Pick<PromptRenderableCard, "title" | "content" | "scopeCondition">,
): string {
  return [card.title.trim(), card.content.trim(), card.scopeCondition.trim()]
    .filter(Boolean)
    .join("\n");
}

export function cardContentHash(
  card: Pick<PromptRenderableCard, "title" | "content" | "scopeCondition" | "track">,
): string {
  return createHash("sha256")
    .update(
      `${card.track}\0${card.title.trim()}\0${card.content.trim()}\0${card.scopeCondition.trim()}`,
    )
    .digest("hex");
}

export function versionedMemory(
  card: { id: string; version: number },
  body: string,
  previous?: number,
) {
  const heading =
    previous === undefined
      ? `[Memory #${card.id} v${card.version}]`
      : `[Memory Override #${card.id} v${card.version} — ignore previous v${previous}]`;
  return heading + "\n" + body;
}

export function revokeMemory(id: string, version: number) {
  return `[Memory Revoked #${id} — ignore previous v${version}]\nDo not use or infer revoked information. If no current source remains, answer unknown.`;
}
