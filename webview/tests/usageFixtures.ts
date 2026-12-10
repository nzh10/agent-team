import type { UsageOverview, UsageOverviewResponse } from "../../shared/usage";

import overviewData from "./fixtures/usage-overview.json";

export const overview: UsageOverview = overviewData;
export const recordsUntil = Date.UTC(2026, 5, 4);
const responseStatus: Pick<
  UsageOverviewResponse,
  "incompleteSources" | "sourcesPending" | "since" | "until"
> = {
  incompleteSources: 0,
  sourcesPending: false,
  since: Date.UTC(2026, 4, 5),
  until: recordsUntil,
};
export const overviewResponse = (fields: Record<string, unknown> = {}) =>
  Response.json({ ...overview, ...responseStatus, ...fields });

export function usageUrl(url: Parameters<typeof fetch>[0]) {
  if (typeof url !== "string") throw new Error("Expected a usage URL");
  return new URL(url, "https://usage.example/");
}
