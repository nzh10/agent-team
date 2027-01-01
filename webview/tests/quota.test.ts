import { expect, it } from "vitest";
import type { QuotaRow } from "../../shared/quota";
import {
  quotaRowLabels,
  remaining,
  resetCountdown,
  resetLabel,
  windowLabel,
} from "../src/ui/quota";

it("keeps distinct Claude quota groups readable in the sidebar", () => {
  const rows: QuotaRow[] = ["Claude and GPT models", "Claude"].map((name) => ({
    provider: "antigravity-acp",
    name,
    availability: "available",
    observedAt: Date.now(),
    windows: [{ label: "5h", usedPct: 40 }],
  }));
  expect(quotaRowLabels(rows)).toEqual(["Agy: Claude and GPT models", "Agy: Claude"]);
  const colliding: QuotaRow[] = [
    {
      provider: "native-codex",
      name: "Codex",
      availability: "available",
      observedAt: Date.now(),
      windows: [],
    },
    {
      provider: "openai-codex",
      name: "Codex",
      availability: "available",
      observedAt: Date.now(),
      windows: [],
    },
  ];
  expect(quotaRowLabels(colliding)).toEqual(["Codex (native)", "Codex (𝝿)"]);
});

it("keeps fractional capacity distinct from exhaustion and reports expired resets", () => {
  expect(remaining(74).tone).toBe("healthy");
  expect(remaining(75).tone).toBe("warning");
  expect(remaining(90).tone).toBe("critical");
  expect(remaining(99.7).text).toBe("<1");
  expect(remaining(100).text).toBe("0");
  const at = new Date(2026, 11, 27, 23, 45).getTime();
  expect(resetLabel(windowLabel("weekly"), at, at - 3600000)).toBe("12/27 23:45");
  expect(resetLabel(windowLabel("5h"), at, at - 3600000)).toBe("1h");
  expect(resetCountdown(60001, 0)).toBe("2m");
  expect(resetCountdown(60001, 60000)).toBe("1m");
  expect(resetCountdown(60001, 120000)).toBe("Awaiting refresh");
});
