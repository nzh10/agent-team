import { testDirectory } from "./helpers/temp-directory";
import { expect, it, vi } from "vitest";
import { parseUsageRequest } from "../../src/usage/request";
import { usageView } from "../../src/usage/service";
import * as sources from "../../src/usage/sync";

it("shares one scan across overlapping explicit refreshes without rescanning otherwise", async () => {
  const baseDir = testDirectory("usage-refresh-");
  const scan = vi.spyOn(sources, "syncSources").mockReturnValue(3);
  try {
    const request = (query: string) =>
      usageView(baseDir, parseUsageRequest(new URLSearchParams(query)));
    const results = await Promise.all([request("refresh=1"), request("refresh=1")]);
    for (const result of results)
      expect(result).toMatchObject({ incompleteSources: 3, sourcesPending: false });
    await request("");
    expect(scan).toHaveBeenCalledTimes(1);
    await request("refresh=1");
    expect(scan).toHaveBeenCalledTimes(2);
  } finally {
    scan.mockRestore();
  }
});
