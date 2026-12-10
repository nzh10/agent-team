import { testDirectory } from "./helpers/temp-directory";
import { beforeEach, describe, expect, it } from "vitest";
import { piUsage } from "../../src/session/usage-observation";
import {
  queryUsage,
  readUsage,
  usageObservation as obs,
  withCompetingWriter,
  writePricing,
} from "../usage-fixtures";
import { recordUsage, withLedger } from "../../src/usage/ledger";
import { syncSources } from "../../src/usage/sync";
import type { UsageObservation } from "../../../shared/usage";

let dir: string;
beforeEach(() => {
  dir = testDirectory("yaat-usage-");
});
const rate = {
  channel: "gateway",
  effective: "2026-01-01",
  input: 2,
  cacheRead: 0.1,
  cacheWrite: 2,
  output: 10,
};
const estimate = (usd: number, asOf: string) => ({ kind: "channel-estimate", usd, asOf });

describe("durable usage", () => {
  it("preserves live-only observations across a competing writer and reopen", () => {
    withLedger(dir, () => {});
    const fact = { ...obs, source: "codex" as const };
    withCompetingWriter(dir, () => {
      recordUsage(dir, fact);
    });
    expect(queryUsage(dir)).toEqual([fact]);
    expect(queryUsage(dir)).toEqual([fact]);
  });
  it("does not count an aborted Pi placeholder as a native inference", () => {
    expect(
      piUsage(
        "session",
        {
          role: "assistant",
          stopReason: "aborted",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
        "entry",
      ),
    ).toBeNull();
  });
  it("preserves all tokens despite invalid pricing and deduplicates on reopen", () => {
    writePricing(dir, { schedules: 1 });
    recordUsage(dir, obs);
    expect(readUsage(dir)).toEqual([obs]);
    writePricing(dir, {});
    recordUsage(dir, obs);
    expect(readUsage(dir)).toEqual([obs]);
  });
  it("selects the newest applicable exact family before the newest channel fallback", () => {
    const neon = {
      ...rate,
      model: "Gemini-4-Neon-Max",
      effective: "2026-02-01",
      input: 3,
      cacheRead: 0.15,
      cacheWrite: 0,
      output: 15,
    };
    const newer = { ...neon, effective: "2026-12-01", input: 6, cacheRead: 0.3, output: 30 };
    writePricing(dir, {
      schedules: [neon, rate, newer, { ...rate, effective: "2026-11-01", input: 4 }],
    });
    const counts = {
      input: 1_000_000,
      cacheRead: 2_000_000,
      cacheWrite: 3_000_000,
      output: 4_000_000,
    };
    const cases = [
      ["2026-01-31", "Gemini-4-Neon-High", "gateway", 48.2, rate.effective],
      ["2026-11-30", "gEMINI-4-neon-xHIGH", "gateway", 63.3, neon.effective],
      ["2026-12-01", "gemini-4-neon-low", "gateway", 126.6, newer.effective],
      ["2026-12-01", "gemini-4-neon-custom-high", "gateway", 50.2, "2026-11-01"],
      ["2026-12-01", "prefix-gemini-4-neon", "gateway", 50.2, "2026-11-01"],
      ["2026-12-01", "provider/gemini-4-neon", "gateway", 50.2, "2026-11-01"],
      ["2026-12-01", null, "gateway", 50.2, "2026-11-01"],
      ["2026-12-01", "gemini-4-neon", "Gateway", null, undefined],
      ["2025-12-31", "gemini-4-neon", "gateway", null, undefined],
      [null, "gemini-4-neon", "gateway", null, undefined],
    ] as const;
    for (const [i, [day, model, channel]] of cases.entries())
      recordUsage(dir, {
        ...obs,
        ...counts,
        id: String(i),
        timestamp: day === null ? null : Date.parse(day),
        model,
        channel,
      });
    expect(readUsage(dir).map(({ price }) => price)).toEqual(
      cases.map(([, , , usd, asOf]) => (asOf ? estimate(usd, asOf) : obs.price)),
    );
  });

  it("sync prices existing unpriced facts in place without overwriting priced facts or mixing units", () => {
    const facts: UsageObservation[] = [
      { ...obs, model: "family-minimal", cacheWrite: 400, workspaceId: "ws" },
      { ...obs, id: "turn", unit: "turn", price: { kind: "reported", usd: 0 } },
      { ...obs, id: "session", unit: "session", price: { kind: "api-equivalent", usd: 3 } },
    ];
    for (const fact of facts) recordUsage(dir, fact);
    const fallback = { ...rate, effective: "2026-04-01", input: 1, output: 8 };
    const schedule = { ...fallback, model: "family" };
    writePricing(dir, { schedules: [schedule] });
    expect(readUsage(dir)).toEqual(facts);
    expect(syncSources(dir)).toBe(0);
    const expected = [
      { ...facts[0], price: estimate(0.0028, schedule.effective) },
      ...facts.slice(1),
    ];
    expect(readUsage(dir)).toEqual(expected);

    writePricing(dir, { schedules: [{ ...schedule, input: 2 }, fallback] });
    expect(syncSources(dir)).toBe(0);
    const catalog = { ...facts[2], id: "new-catalog" };
    recordUsage(dir, catalog);
    expect(readUsage(dir)).toEqual([...expected, catalog]);
  });

  it("freezes a dated channel estimate; an exact receipt replaces it without adding requests", () => {
    writePricing(dir, { schedules: [rate] });
    recordUsage(dir, obs);
    const priced = { ...obs, price: estimate(0.00305, rate.effective) };
    expect(readUsage(dir)).toEqual([priced]);
    writePricing(dir, {});
    recordUsage(dir, obs);
    expect(readUsage(dir)).toEqual([priced]);
    const { source, sessionId, id } = obs;
    const receipt = { source, sessionId, id, asOf: "2026-05-01", usd: 0.007 };
    writePricing(dir, { receipts: [receipt] });
    const reported = { ...obs, price: { kind: "reported", usd: receipt.usd, asOf: receipt.asOf } };
    expect(queryUsage(dir)).toEqual([reported]);
    writePricing(dir, {});
    expect(queryUsage(dir)).toEqual([reported]);
  });
});
