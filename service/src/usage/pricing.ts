import type { UsageObservation, UsagePrice } from "../../../shared/usage";
import type { UsagePricingConfig } from "../config/config";

export function modelFamily(model: string): string {
  return model.replace(/-(minimal|low|medium|high|xhigh|max)$/i, "");
}

export function channelEstimate(
  obs: Pick<
    UsageObservation,
    "channel" | "timestamp" | "model" | "price" | "input" | "cacheRead" | "cacheWrite" | "output"
  >,
  prices: UsagePricingConfig | (() => UsagePricingConfig),
): UsagePrice | undefined {
  const { channel, timestamp, model } = obs;
  if (!channel || timestamp === null || obs.price.kind !== "unpriced") return;
  // Live recording reads on-disk pricing only for eligible observations.
  const { schedules } = typeof prices === "function" ? prices() : prices;
  const family = model === null ? undefined : modelFamily(model).toLowerCase();
  const applies = (row: UsagePricingConfig["schedules"][number]) =>
    row.channel === channel && Date.parse(row.effective) <= timestamp;
  // Config orders each tier newest first. A dated model match takes precedence over any fallback.
  const row =
    schedules.find(
      (r) => r.model !== undefined && modelFamily(r.model).toLowerCase() === family && applies(r),
    ) ?? schedules.find((r) => r.model === undefined && applies(r));
  if (!row) return;
  const usd =
    (obs.input * row.input +
      obs.cacheRead * row.cacheRead +
      obs.cacheWrite * row.cacheWrite +
      obs.output * row.output) /
    1_000_000;
  if (Number.isFinite(usd)) return { kind: "channel-estimate", usd, asOf: row.effective };
}
