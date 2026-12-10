import { describe, it, expect } from "vitest";
import { parseUsageRequest } from "../../src/usage/request";
const day = 86400000;
const now = Date.UTC(2026, 10, 25, 18);
const params = (input = "") => new URLSearchParams(input);
describe("bounded usage requests", () => {
  it("defaults to 30 UTC dates", () => {
    const end = Date.UTC(2026, 10, 26);
    expect(parseUsageRequest(params(), now)).toEqual({
      filters: { granularity: "day", since: end - 30 * day, until: end },
    });
  });
  it("pins the window and preserves exact identity filters", () => {
    const end = Date.UTC(2026, 10, 26);
    expect(
      parseUsageRequest(
        params(
          `range=7d&until=${end}&source=codex&model=a%2Fb&channel=x&workspace=w&workspaceId=w-123&session=s&turn=t`,
        ),
        now + day,
      ),
    ).toEqual({
      filters: {
        granularity: "day",
        since: end - 7 * day,
        until: end,
        model: "a/b",
        channel: "x",
        source: "codex",
        workspace: "w",
        workspaceId: "w-123",
        session: "s",
        turn: "t",
      },
    });
  });
  it.each([
    ["24h", "", 1],
    ["24h", "day", 1],
    ["7d", "hour", 7],
  ] as const)("anchors %s %s at next UTC hour", (range, granularity, days) => {
    const { filters } = parseUsageRequest(
      params(`range=${range}${granularity ? `&granularity=${granularity}` : ""}`),
      now + 123456,
    );
    expect(filters.granularity).toBe(granularity || "hour");
    expect(filters.until).toBe(now + day / 24);
    expect(filters.since).toBe(filters.until - days * day);
  });
  it("accepts explicit refresh", () => {
    expect(parseUsageRequest(params("refresh=1"))).toMatchObject({ refresh: true });
  });
  it.each([
    "refresh=true",
    "range=30d&granularity=hour",
    "range=90d&granularity=hour",
    "granularity=minute",
    "unit=inference",
    "cursor=abc",
    "page=1",
    "range=all",
    "range=91d",
    "channel=x&channel=y",
    "channel=",
    "source=unknown",
    "since=0",
    "until=abc",
    "model=" + "x".repeat(257),
  ])("rejects %s without querying history", (input) => {
    expect(() => parseUsageRequest(params(input), now)).toThrow(RangeError);
  });
});
