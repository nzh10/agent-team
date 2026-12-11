export function isTomlTable(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

export function formatTomlReadError(error: unknown): string {
  const first = error instanceof Error ? error.message.split("\n")[0] : String(error);
  const line = (error as { line?: unknown } | null)?.line;
  return typeof line === "number" ? `${first} (line ${line})` : first;
}
