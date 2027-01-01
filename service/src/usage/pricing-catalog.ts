import { existsSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { z } from "zod";
import { writeAtomicText } from "../storage/atomic-write";
import { ensurePrivateDir, yaatLayout } from "../storage/layout";

const PRICING_CATALOG_SOURCE = "https://models.dev/api.json";

/**
 * Only official verified providers are imported into the catalog.
 * `alibaba` precedes `moonshotai` so official Moonshot rates win for shared `kimi-k3*` IDs.
 */
const PRICING_CATALOG_PROVIDERS = [
  "alibaba",
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "moonshotai",
] as const;

const PRICING_CATALOG_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const PRICING_CATALOG_FETCH_TIMEOUT_MS = 10_000;
const PRICING_CATALOG_MAX_BYTES = 32 * 1024 * 1024;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const nonNegFinite = z.number().finite().nonnegative();

const pricingCatalogEntrySchema = z.object({
  provider: z.string().min(1),
  effective: z.iso.date().optional(),
  input: nonNegFinite,
  cacheRead: nonNegFinite.optional(),
  cacheWrite: nonNegFinite.optional(),
  output: nonNegFinite,
});

const pricingCatalogSchema = z.object({
  version: z.literal(1),
  updated: z.iso.date(),
  source: z.string().min(1),
  models: z.record(z.string().min(1), pricingCatalogEntrySchema).default({}),
});

export type PricingCatalogEntry = z.infer<typeof pricingCatalogEntrySchema>;
export type PricingCatalog = z.infer<typeof pricingCatalogSchema>;

const modelsDevCostSchema = z.object({
  input: nonNegFinite,
  output: nonNegFinite,
  cache_read: nonNegFinite.optional(),
  cache_write: nonNegFinite.optional(),
});

const modelsDevModelSchema = z.object({
  cost: modelsDevCostSchema,
  last_updated: z.string().optional(),
  release_date: z.string().optional(),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function emptyCatalog(updated = "1970-01-01"): PricingCatalog {
  return { version: 1, updated, source: PRICING_CATALOG_SOURCE, models: {} };
}

function validIsoDate(value: string | undefined): string | undefined {
  if (!value || !ISO_DATE.test(value)) return undefined;
  return z.iso.date().safeParse(value).success ? value : undefined;
}

/**
 * Convert a raw `models.dev/api.json` payload into a validated pricing catalog
 * containing only official verified providers and valid non-negative rates.
 */
function extractPricingCatalogFromModelsDev(
  payload: unknown,
  updated = new Date().toISOString().slice(0, 10),
): PricingCatalog {
  if (!isPlainObject(payload)) {
    throw new Error("Invalid models.dev snapshot: expected a top-level JSON object");
  }
  const normalizedUpdated = validIsoDate(updated);
  if (!normalizedUpdated) {
    throw new Error(`Invalid catalog updated date: ${updated}`);
  }
  const collected = new Map<string, PricingCatalogEntry>();
  for (const provider of PRICING_CATALOG_PROVIDERS) {
    const providerEntry = payload[provider];
    if (!isPlainObject(providerEntry) || !isPlainObject(providerEntry.models)) continue;
    for (const [rawId, rawModel] of Object.entries(providerEntry.models)) {
      const key = rawId.trim().toLowerCase();
      if (!key) continue;
      const parsed = modelsDevModelSchema.safeParse(rawModel);
      if (!parsed.success) continue;
      const { cost, last_updated, release_date } = parsed.data;
      const effective = validIsoDate(last_updated) ?? validIsoDate(release_date);
      collected.set(key, {
        provider,
        ...(effective !== undefined ? { effective } : {}),
        input: cost.input,
        ...(cost.cache_read !== undefined ? { cacheRead: cost.cache_read } : {}),
        ...(cost.cache_write !== undefined ? { cacheWrite: cost.cache_write } : {}),
        output: cost.output,
      });
    }
  }
  const models: Record<string, PricingCatalogEntry> = {};
  for (const key of [...collected.keys()].sort()) {
    models[key] = collected.get(key)!;
  }
  return {
    version: 1,
    updated: normalizedUpdated,
    source: PRICING_CATALOG_SOURCE,
    models,
  };
}

function serializePricingCatalog(catalog: PricingCatalog): string {
  const validated = pricingCatalogSchema.parse(catalog);
  return `${stringifyToml(validated)}\n`;
}

function parsePricingCatalogToml(toml: string): PricingCatalog {
  return pricingCatalogSchema.parse(parseToml(toml));
}

function resolveBuiltinCatalogPath(): string | undefined {
  // Bundled dist/ places pricing.toml next to server.js / usage-worker.js;
  // source execution (tsx / vitest) reads service/data/pricing.toml.
  const candidates = [
    path.join(__dirname, "pricing.toml"),
    path.resolve(__dirname, "../../data/pricing.toml"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function readPricingCatalogFile(filePath: string): PricingCatalog | undefined {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return undefined;
  }
  try {
    return parsePricingCatalogToml(raw);
  } catch {
    return undefined;
  }
}

let cachedBuiltin: PricingCatalog | null | undefined;

export function loadBuiltinPricingCatalog(): PricingCatalog | undefined {
  if (cachedBuiltin !== undefined) return cachedBuiltin ?? undefined;
  const builtinPath = resolveBuiltinCatalogPath();
  if (!builtinPath) {
    cachedBuiltin = null;
    return undefined;
  }
  const loaded = readPricingCatalogFile(builtinPath);
  cachedBuiltin = loaded ?? null;
  return loaded;
}

function materializeEffectiveDates(catalog: PricingCatalog): Record<string, PricingCatalogEntry> {
  const result: Record<string, PricingCatalogEntry> = {};
  for (const [key, entry] of Object.entries(catalog.models)) {
    result[key] = {
      ...entry,
      effective: entry.effective ?? catalog.updated,
    };
  }
  return result;
}

/**
 * Load the merged pricing catalog with Tier 2 (`<yaat-dir>/state/pricing.toml`)
 * overlaid on Tier 3 (built-in `pricing.toml` seed). Each entry retains the
 * effective date (or owning tier's `updated` date) for `asOf` provenance.
 */
export function loadMergedPricingCatalog(baseDir: string): PricingCatalog {
  const builtin = loadBuiltinPricingCatalog();
  const local = readPricingCatalogFile(yaatLayout(baseDir).pricingCatalogFile);
  if (!builtin && !local) return emptyCatalog();
  if (!local) return builtin!;
  if (!builtin) return local;
  return {
    version: 1,
    updated: local.updated,
    source: local.source,
    models: {
      ...materializeEffectiveDates(builtin),
      ...materializeEffectiveDates(local),
    },
  };
}

interface RefreshPricingCatalogOptions {
  /** Custom URL (e.g., loopback HTTP server in tests). Bypasses test-env network guard. */
  url?: string;
  /** Override cooldown interval in ms (defaults to 24h). */
  cooldownMs?: number;
  /** Override fetch timeout in ms (defaults to 10s). */
  timeoutMs?: number;
  /** Override current timestamp in ms (defaults to Date.now()). */
  now?: number;
  /** Ignore cooldown checks and force a fetch attempt. */
  force?: boolean;
}

const lastRemoteAttemptByFile = new Map<string, number>();

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Pricing catalog response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function isRemoteFetchDisabled(): boolean {
  return Boolean(
    process.env.VITEST ||
    process.env.NODE_ENV === "test" ||
    process.env.YAAT_DISABLE_PRICING_SYNC === "1",
  );
}

/**
 * Best-effort refresh of `<yaat-dir>/state/pricing.toml` from `models.dev/api.json`.
 * Never throws: on network failure, timeout, invalid JSON, or empty payload it
 * silently preserves any existing file and returns `false`.
 */
export async function refreshPricingCatalog(
  filePath: string,
  options?: RefreshPricingCatalogOptions,
): Promise<boolean> {
  const isDefaultRemote = options?.url === undefined;
  if (isDefaultRemote && isRemoteFetchDisabled()) return false;

  const now = options?.now ?? Date.now();
  const cooldownMs = options?.cooldownMs ?? PRICING_CATALOG_REFRESH_INTERVAL_MS;
  const timeoutMs = options?.timeoutMs ?? PRICING_CATALOG_FETCH_TIMEOUT_MS;
  const url = options?.url ?? PRICING_CATALOG_SOURCE;

  if (!options?.force) {
    try {
      const stat = statSync(filePath);
      if (now - stat.mtimeMs < cooldownMs) return false;
    } catch {
      // Missing file proceeds to fetch.
    }
    if (isDefaultRemote) {
      const previousAttempt = lastRemoteAttemptByFile.get(filePath);
      if (previousAttempt !== undefined && now - previousAttempt < cooldownMs) return false;
    }
  }

  if (isDefaultRemote) lastRemoteAttemptByFile.set(filePath, now);

  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "Accept-Encoding": "gzip",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const raw = await readBoundedText(response, PRICING_CATALOG_MAX_BYTES);
    const payload: unknown = JSON.parse(raw);
    const updated = new Date(now).toISOString().slice(0, 10);
    const catalog = extractPricingCatalogFromModelsDev(payload, updated);
    if (!Object.keys(catalog.models).length) return false;
    const toml = serializePricingCatalog(catalog);
    // Re-validate serialized TOML before replacing the on-disk catalog.
    parsePricingCatalogToml(toml);
    ensurePrivateDir(path.dirname(filePath));
    writeAtomicText(filePath, toml);
    return true;
  } catch {
    return false;
  }
}
