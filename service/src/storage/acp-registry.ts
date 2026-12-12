import { InvalidRegularFile, readBounded } from "./regular";

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function readAcpBindings(path: string, rootDir?: string) {
  let registry: unknown;
  try {
    registry = JSON.parse(
      readBounded(path, 2 * 1024 * 1024, "Oversized registry", rootDir).bytes.toString(),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (
      error instanceof SyntaxError ||
      error instanceof InvalidRegularFile ||
      code === "ELOOP" ||
      code === "ENOTDIR" ||
      code === "EISDIR"
    )
      return { status: "invalid-registry" } as const;
    return {
      status: code === "ENOENT" ? "missing" : "unavailable",
    } as const;
  }
  if (!Array.isArray(registry)) return { status: "invalid-registry" } as const;
  const bindings = new Map<string, string>();
  const acpOwners = new Map<string, string>();
  const inherited = new Map<string, number>();
  // An empty value marks a conflict, including if a later row repeats one owner.
  const bind = (map: Map<string, string>, key: string, value: string) => {
    const previous = map.get(key);
    map.set(key, previous === undefined || previous === value ? value : "");
  };
  for (const entry of registry) {
    if (!entry || typeof entry !== "object") continue;
    const { piSessionId, acpSessionId } = entry as Record<string, unknown>;
    if (typeof piSessionId !== "string" || !UUID.test(piSessionId)) continue;
    if (typeof acpSessionId !== "string" || !UUID.test(acpSessionId)) continue;
    if ("inheritedThrough" in entry) {
      const tail: unknown = (entry as Record<string, unknown>).inheritedThrough;
      if (typeof tail !== "number" || !Number.isSafeInteger(tail) || tail < 0)
        return { status: "invalid-registry" } as const;
      inherited.set(acpSessionId, tail);
    }
    bind(bindings, piSessionId, acpSessionId);
    bind(acpOwners, acpSessionId.toLowerCase(), piSessionId);
  }

  for (const [pi, acp] of bindings)
    if (!acp || acpOwners.get(acp.toLowerCase()) !== pi) bindings.delete(pi);
  return { status: "ok", bindings, inherited } as const;
}
