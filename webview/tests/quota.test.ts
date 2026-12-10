import { act, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import {
  QUOTA_STALE_AFTER,
  type QuotaRow,
  type QuotaSnapshot,
  type QuotaState,
} from "../../shared/quota";
import type {
  QuotaSnapshot as ServiceQuotaSnapshot,
  QuotaState as ServiceQuotaState,
} from "../../service/src/quota/schema";
import {
  isQuotaStale,
  quotaRowLabels,
  quotaTone,
  selectSummaryWindows,
  shortWindowLabel,
} from "../src/sidebar/quota";

import { initFrame } from "./fakeSocket";
import { geminiPoolQuota } from "./helpers/fixtures";
import { stubAppSocket } from "./helpers/projectApp";
import { latestSocket, mountStateApp, openSocket, receive } from "./helpers/stateTestKit";

afterEach(() => vi.unstubAllGlobals());

it("matches the standalone service wire types without a browser runtime dependency", () => {
  expectTypeOf<QuotaSnapshot>().toEqualTypeOf<ServiceQuotaSnapshot>();
  expectTypeOf<QuotaState>().toEqualTypeOf<ServiceQuotaState>();
});

it.each([
  [49, "normal"],
  [50, "warn"],
  [79, "warn"],
  [80, "danger"],
] as const)("uses shared emphasis thresholds at %i%%", (pct, expected) =>
  expect(quotaTone(pct)).toBe(expected),
);

it("marks only observed, available rows stale at the exact boundary", () => {
  const row: QuotaRow = {
    provider: "native-codex",
    name: "Codex",
    observedAt: 1000,
    availability: "available",
    windows: [{ label: "week", usedPct: 10 }],
  };
  const now = row.observedAt + QUOTA_STALE_AFTER;
  expect(isQuotaStale(row, now - 1)).toBe(false);
  expect(isQuotaStale(row, now)).toBe(true);
  expect(isQuotaStale({ ...row, availability: "unavailable" }, now)).toBe(false);
  expect(isQuotaStale({ ...row, observedAt: 0 }, now)).toBe(false);
  expect(quotaRowLabels([row, { ...row, provider: "openai-codex" }])).toEqual([
    "Codex (native)",
    "Codex (Pi)",
  ]);
  expect(
    quotaRowLabels([
      { ...row, provider: "antigravity-acp", name: "Claude and GPT models" },
      { ...row, provider: "antigravity-acp", name: "Gemini" },
    ]),
  ).toEqual(["Agy: Claude", "Agy: Gemini"]);
  expect(shortWindowLabel("monthly")).toBe("mo");
});

it("takes the two highest-usage windows without reordering equal windows or mutating the input", () => {
  const windows = [20, 80, 80, 50].map((usedPct, i) => ({ usedPct, label: String(i) }));
  expect(selectSummaryWindows(windows)).toEqual([windows[1], windows[2]]);
  expect(windows.map((w) => w.usedPct)).toEqual([20, 80, 80, 50]);
});

it("refreshes quota independently by provider and replaces the snapshot after reconnect", () => {
  stubAppSocket();
  const rows: QuotaRow[] = [
    {
      provider: "antigravity-acp",
      name: "Gemini",
      observedAt: Date.now(),
      windows: [{ label: "weekly", usedPct: 34 }],
      availability: "available",
    },
    {
      provider: "native-codex",
      name: "",
      observedAt: 0,
      windows: [],
      availability: "unavailable",
      reason: "usage unavailable",
    },
  ];
  const snapshot = (rows: QuotaRow[]) => initFrame([], { quota: { refreshing: false, rows } });
  const { view, sock } = mountStateApp(snapshot(rows));
  const refreshes = () => sock.frames().filter((f) => f.type === "refresh_quota");
  fireEvent.click(view.getByRole("button", { name: /Agy: Gemini/ }));
  expect(view.getByText(/34% used/)).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: /Codex/ }));
  expect(view.getByText("unavailable: usage unavailable")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  expect(refreshes()).toEqual([
    { type: "refresh_quota", force: false },
    { type: "refresh_quota", force: false, providers: ["antigravity-acp"] },
    { type: "refresh_quota", force: false, providers: ["native-codex"] },
    { type: "refresh_quota", force: true },
  ]);
  receive(sock, { type: "quota_snapshot", quota: { rows, refreshing: true } });
  expect(view.getByRole("button", { name: "Refreshing…" }).hasAttribute("disabled")).toBe(true);
  act(() => {
    sock.drop();
    window.dispatchEvent(new Event("online"));
  });
  const next = latestSocket();
  expect(next).not.toBe(sock);
  const quota = geminiPoolQuota(Date.now(), "google-ai-ultra");
  act(() => openSocket(next, initFrame([], { quota })));
  expect(next.frames()).toContainEqual({ type: "refresh_quota", force: false });
  expect(view.queryByRole("button", { name: /Codex/ })).toBeNull();
  const ultra = view.getByRole("button", { name: /^Ultra\b/ });
  expect(ultra.getAttribute("aria-current")).toBe("true");
  expect(within(ultra).getByText("Ready")).toBeTruthy();
  expect(within(ultra).queryByText(/%/)).toBeNull();
  fireEvent.click(ultra);
  expect(view.getByText("No usage percentages reported.")).toBeTruthy();
  receive(next, {
    type: "quota_snapshot",
    quota: geminiPoolQuota(Date.now(), "antigravity-acp", false),
  });
  expect(view.getByRole("button", { name: /Agy: Gemini/ }).getAttribute("aria-current")).toBe(
    "true",
  );
  expect(ultra.hasAttribute("aria-current")).toBe(false);
  expect(within(ultra).getByText("Not available")).toBeTruthy();
  expect(within(ultra).queryByRole("img")).toBeNull();
});
