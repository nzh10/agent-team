import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColdHistoryHint, SyncingIndicator } from "../src/chat/HistoryHint";

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("graceful transcript loading", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reveals the cold history skeleton and caption only at 150 ms", () => {
    const { container } = render(<ColdHistoryHint />);
    advance(149);
    expect(screen.queryByText("Loading conversation…")).toBeNull();
    expect(container.querySelector(".history-skeleton-bubbles")).toBeNull();

    advance(1);
    const hint = screen.getByRole("status");
    expect(hint.classList.contains("history-hint")).toBe(true);
    expect(hint.textContent).toBe("Loading conversation…");
    expect(hint.querySelector(".history-skeleton-user")).not.toBeNull();
    expect(hint.querySelectorAll(".history-skeleton-agent > span")).toHaveLength(3);
  });

  it("reveals the syncing status at 150 ms and removes it as soon as the snapshot is ready", () => {
    const { rerender } = render(<SyncingIndicator snapshotReady={false} />);
    advance(149);
    expect(screen.queryByRole("status")).toBeNull();

    advance(1);
    expect(screen.getByRole("status").textContent).toBe("Syncing latest…");

    rerender(<SyncingIndicator snapshotReady />);
    expect(screen.queryByText("Syncing latest…")).toBeNull();

    rerender(<SyncingIndicator snapshotReady={false} />);
    advance(149);
    rerender(<SyncingIndicator snapshotReady />);
    advance(1);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
