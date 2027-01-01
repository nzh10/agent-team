import type { UsageObservation, UsagePrice } from "../../../shared/usage";
import type { UsagePricingConfig } from "../config/config";
import type { PricingCatalog, PricingCatalogEntry } from "./pricing-catalog";

export function modelFamily(model: string): string {
  return model.replace(/-(minimal|low|medium|high|xhigh|max)$/i, "");
}

function scheduleUsd(
  obs: Pick<UsageObservation, "input" | "cacheRead" | "cacheWrite" | "output">,
  rates: { input: number; cacheRead?: number; cacheWrite?: number; output: number },
): number | undefined {
  const usd =
    (obs.input * rates.input +
      obs.cacheRead * (rates.cacheRead ?? 0) +
      obs.cacheWrite * (rates.cacheWrite ?? 0) +
      obs.output * rates.output) /
    1_000_000;
  return Number.isFinite(usd) ? usd : undefined;
}

function lookupCatalogEntry(
  catalog: PricingCatalog,
  model: string,
): PricingCatalogEntry | undefined {
  const lower = model.trim().toLowerCase();
  if (!lower) return undefined;
  const exact = catalog.models[lower];
  if (exact) return exact;
  const exactFamily = modelFamily(lower);
  if (exactFamily !== lower && catalog.models[exactFamily]) return catalog.models[exactFamily];
  const slash = lower.indexOf("/");
  if (slash !== -1) {
    const stripped = lower.slice(slash + 1);
    if (stripped) {
      const strippedExact = catalog.models[stripped];
      if (strippedExact) return strippedExact;
      const strippedFamily = modelFamily(stripped);
      if (strippedFamily !== stripped && catalog.models[strippedFamily]) {
        return catalog.models[strippedFamily];
      }
    }
  }
  return undefined;
}

export function channelEstimate(
  obs: Pick<
    UsageObservation,
    "channel" | "timestamp" | "model" | "price" | "input" | "cacheRead" | "cacheWrite" | "output"
  >,
  prices: UsagePricingConfig | (() => UsagePricingConfig),
  catalog?: PricingCatalog | (() => PricingCatalog),
): UsagePrice | undefined {
  const { timestamp, model } = obs;
  const channel = obs.channel || undefined;
  if (timestamp === null || obs.price.kind !== "unpriced") return;
  // Live recording reads on-disk pricing only for eligible observations.
  const { schedules } = typeof prices === "function" ? prices() : prices;
  const family = model === null ? undefined : modelFamily(model).toLowerCase();
  const isEffective = (row: UsagePricingConfig["schedules"][number]) =>
    Date.parse(row.effective) <= timestamp;
  // Config orders each tier newest first. Precedence:
  // (a) channel + model, (b) channel-only fallback, (c) user model-only override.
  const row =
    (channel
      ? (schedules.find(
          (r) =>
            r.channel === channel &&
            r.model !== undefined &&
            modelFamily(r.model).toLowerCase() === family &&
            isEffective(r),
        ) ??
        schedules.find((r) => r.channel === channel && r.model === undefined && isEffective(r)))
      : undefined) ??
    (family !== undefined
      ? schedules.find(
          (r) =>
            r.channel === undefined &&
            r.model !== undefined &&
            modelFamily(r.model).toLowerCase() === family &&
            isEffective(r),
        )
      : undefined);
  if (row) {
    const usd = scheduleUsd(obs, row);
    if (usd !== undefined) return { kind: "channel-estimate", usd, asOf: row.effective };
    return;
  }
  if (!catalog || model === null) return;
  const resolvedCatalog = typeof catalog === "function" ? catalog() : catalog;
  const entry = lookupCatalogEntry(resolvedCatalog, model);
  if (!entry) return;
  const usd = scheduleUsd(obs, entry);
  if (usd !== undefined) {
    return { kind: "api-equivalent", usd, asOf: entry.effective ?? resolvedCatalog.updated };
  }
}
