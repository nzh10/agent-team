import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Sidebar } from "../src/sidebar/Sidebar";
import { StreamSilence } from "../src/sidebar/StreamSilence";
import type { Workspace } from "../src/domain/client";
import { advanceTime } from "./helpers/appTestKit";
import { agent, project, workspace } from "./helpers/fixtures";
import { sidebarProps } from "./helpers/sidebar";

const NOW = 1_800_000_000_000;
const worker = (id: string, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    createdAt: NOW - 1000,
    projectLink: { projectId: "p1", role: "worker" },
    ...fields,
  });
const workerSidebar = (workspaces: Workspace[]) =>
  sidebarProps({
    connected: false,
    workspaces,
    projects: [project("p1")],
    now: NOW,
  });

afterEach(() => {
  vi.useRealTimers();
});

it("keeps Queued until the quiet threshold, then shows elapsed detail without periodic updates", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const busy = { busy: true, lastStreamAt: NOW - 119_999 };
  const view = render(
    <StreamSilence workspace={workspace("w", { queued: true, agents: [agent("a", busy)] })} />,
  );
  expect(screen.getByText("Queued")).toBeTruthy();
  advanceTime(1);
  const quiet = screen.getByLabelText("Quiet: No new events for 120s");
  expect(vi.getTimerCount()).toBe(0);
  advanceTime(30_000);
  fireEvent.focus(quiet);
  expect(screen.getByRole("tooltip").textContent).toBe("No new events for 150s");
  fireEvent.blur(quiet);
  expect(screen.queryByRole("tooltip")).toBeNull();
  view.rerender(
    <StreamSilence workspace={workspace("w", { agents: [agent("a", { busy: true })] })} />,
  );
  expect(screen.queryByText("Quiet")).toBeNull();
});

it("archives just the eligible worker's ID without selecting its row", () => {
  const onArchiveWorkspace = vi.fn();
  const onSelect = vi.fn();
  const props = workerSidebar([
    worker("idle"),
    worker("queued", { queued: true }),
    worker("starting", { agents: [agent("a", { busy: true, state: "idle" })] }),
  ]);
  render(<Sidebar {...props} onArchiveWorkspace={onArchiveWorkspace} onSelect={onSelect} />);
  const row = (name: string) => within(screen.getByText(name).closest<HTMLElement>(".task-item")!);
  fireEvent.click(row("idle").getByRole("button", { name: "Archive session" }));
  expect(onArchiveWorkspace).toHaveBeenCalledExactlyOnceWith("idle");
  expect(onSelect).not.toHaveBeenCalled();
  for (const name of ["queued", "starting"]) {
    expect(row(name).queryByRole("button", { name: "Archive session" })).toBeNull();
  }
});

it("renders four or more idle workers directly in creation order without folding", () => {
  const workers = [
    worker("Done worker", { createdAt: NOW - 1000, lastResult: "done" }),
    worker("Stale worker", { createdAt: NOW - 2000, lastMessageAt: NOW - 2 * 60 * 60 * 1000 }),
    worker("Fresh worker", { createdAt: NOW - 3000, lastMessageAt: NOW }),
    worker("Queued worker", { createdAt: NOW - 4000, queued: true }),
  ];
  const { container } = render(<Sidebar {...workerSidebar(workers)} />);
  const names = [
    ...container.querySelectorAll(".ws-group-items > .task-item .task-name-text .clip"),
  ].map((el) => el.textContent);
  expect(names).toEqual(["Done worker", "Stale worker", "Fresh worker", "Queued worker"]);
  expect(container.querySelector(".ws-idle-row")).toBeNull();
  expect(
    screen.queryByRole("button", { name: /^(?:Fold \(|(?:Show|Hide) \d+ folded)/ }),
  ).toBeNull();
});
