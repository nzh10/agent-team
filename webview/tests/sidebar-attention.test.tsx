import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TelemetryBatch, TelemetryEvent } from "../../shared/telemetry";
import type { UiDialogRequest, Workspace } from "../src/domain/client";
import { ServerClient } from "../src/state/serverClient";
import { ServerProvider } from "../src/state/serverContext";
import { configureTelemetry } from "../src/ui/telemetry";
import { useAttention, type Attention } from "../src/workspace/attention";
import { FakeSocket, initFrame } from "./fakeSocket";
import { agent, project, workspace } from "./helpers/fixtures";

const post = vi.fn<typeof fetch>();
const ok = new Response(null, { status: 204 });

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function emittedEvents(): TelemetryEvent[] {
  return post.mock.calls.flatMap(
    ([, init]) => (JSON.parse(init!.body as string) as TelemetryBatch).events,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("fetch", post.mockReset().mockResolvedValue(ok));
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});

afterEach(() => {
  cleanup();
  configureTelemetry(false);
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mountAttention(
  initialWs: Workspace[],
  initialActive: string | null,
  extra: { pendingDialogs?: UiDialogRequest[]; telemetryEnabled?: boolean } = {},
) {
  const client = new ServerClient();
  client.start();
  const socket = FakeSocket.instances.at(-1)!;
  socket.open();
  socket.receive(
    initFrame(initialWs, {
      projects: [project("p")],
      pendingDialogs: extra.pendingDialogs,
      config: { telemetryEnabled: extra.telemetryEnabled ?? false },
    }),
  );
  let latest!: Attention;
  function Probe({ activeWsId }: { activeWsId: string | null }) {
    latest = useAttention(activeWsId);
    return null;
  }
  const view = render(
    <ServerProvider client={client}>
      <Probe activeWsId={initialActive} />
    </ServerProvider>,
  );
  return {
    client,
    socket,
    get: () => latest,
    setActive: (id: string | null) =>
      view.rerender(
        <ServerProvider client={client}>
          <Probe activeWsId={id} />
        </ServerProvider>,
      ),
    receive: (frame: object) => {
      act(() => {
        socket.receive(frame);
      });
    },
    stop: () => client.stop(),
  };
}

it("pins blocking dialogs across switches while auto-clearing Failed, Missed, and Review on view", () => {
  const lead = workspace("Lead", {
    projectLink: { projectId: "p", role: "lead" },
    agents: [agent("l")],
  });
  const failedWs = workspace("Failing", { agents: [agent("f")] });
  const missedWs = workspace("Scheduled", {
    agents: [agent("m")],
    schedules: [
      {
        id: "sched-1",
        workspaceId: "Scheduled",
        text: "Follow up",
        trigger: { kind: "once", runAt: Date.now() - 60_000 },
        createdAt: Date.now() - 120_000,
        createdBy: "user",
        status: "missed",
        triggerId: "trig-1",
      },
    ],
  });
  const reviewWs = workspace("Worker", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("w")],
    needsReview: true,
    awaitsUser: true,
    unread: 1,
  });
  const dialogWs = workspace("Asking", {
    agents: [agent("d")],
    pendingDecision: true,
    awaitsUser: true,
  });
  const dialog: UiDialogRequest = {
    workspaceId: dialogWs.id,
    agentId: "d",
    processGeneration: 1,
    requestId: "req-ask-1",
    method: "questions",
    title: "Choose mode",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    timeoutMs: 60_000,
    questions: [{ id: "q1", question: "Proceed?", options: [] }],
  };

  const h = mountAttention([lead, failedWs, missedWs, reviewWs, dialogWs], lead.id, {
    pendingDialogs: [dialog],
  });
  try {
    // Active visible failure must NOT enter Needs you (but keeps red ring in activeFailureSources).
    h.receive({
      type: "workspace_updated",
      workspace: { ...lead, hasTerminalFailure: true },
    });
    expect(h.get().items.map((n) => n.id)).not.toContain(lead.id);
    expect(h.get().activeFailureSources.has(lead.id)).toBe(true);
    // Switching away from already-seen failure must not pop it back into Needs you.
    h.setActive(failedWs.id);
    expect(h.get().items.map((n) => n.id)).not.toContain(lead.id);

    // Failure on an active workspace WHILE tab is hidden DOES enter Needs you, then clears when visible.
    setHidden(true);
    h.receive({
      type: "workspace_updated",
      workspace: { ...failedWs, hasTerminalFailure: true },
    });
    expect(h.get().items.find((n) => n.id === failedWs.id)?.reasons).toEqual(["Failed"]);
    setHidden(false);
    expect(h.get().items.find((n) => n.id === failedWs.id)).toBeUndefined();
    expect(h.get().activeFailureSources.has(failedWs.id)).toBe(true);

    // Missed schedule enters Needs you when inactive and auto-clears on viewing.
    expect(h.get().items.find((n) => n.id === missedWs.id)?.reasons).toEqual(["Missed"]);
    h.setActive(missedWs.id);
    expect(h.get().items.find((n) => n.id === missedWs.id)).toBeUndefined();
    h.setActive(lead.id);
    expect(h.get().items.find((n) => n.id === missedWs.id)).toBeUndefined();

    // Review enters Needs you when inactive and auto-clears on viewing.
    expect(h.get().items.find((n) => n.id === reviewWs.id)?.reasons).toEqual(["Review"]);
    h.setActive(reviewWs.id);
    expect(h.get().items.find((n) => n.id === reviewWs.id)).toBeUndefined();

    // Blocking dialog stays pinned across workspace switches (including while active) and is not dismissible.
    const askNeed = h.get().items.find((n) => n.id === dialogWs.id)!;
    expect(askNeed.reasons).toEqual(["Ask"]);
    expect(askNeed.dismissible).toBe(false);
    h.setActive(dialogWs.id);
    expect(h.get().items.find((n) => n.id === dialogWs.id)?.reasons).toEqual(["Ask"]);
    h.setActive(lead.id);
    expect(h.get().items.find((n) => n.id === dialogWs.id)?.reasons).toEqual(["Ask"]);

    // Resolving the dialog removes it cleanly.
    h.receive({
      type: "ui_dialog_resolved",
      workspaceId: dialogWs.id,
      agentId: "d",
      processGeneration: 1,
      requestId: "req-ask-1",
      reason: "answered",
    });
    expect(h.get().items.find((n) => n.id === dialogWs.id)).toBeUndefined();
  } finally {
    h.stop();
  }
});

it("never resurrects a dismissed Review on lastActivityAt advance, but surfaces a new Review after offline reconnect", () => {
  const lead = workspace("Lead", {
    projectLink: { projectId: "p", role: "lead" },
    agents: [agent("l")],
  });
  const reviewA = workspace("Worker", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("w")],
    needsReview: true,
    needsReviewId: "msg-review-a",
    awaitsUser: true,
    lastMessageAt: 1000,
  });

  const h1 = mountAttention([lead, reviewA], lead.id);
  try {
    const need = h1.get().items.find((n) => n.id === reviewA.id)!;
    expect(need.reasons).toEqual(["Review"]);
    expect(need.dismissible).toBe(true);
    act(() => {
      h1.get().dismissNeed(need);
    });
    expect(h1.get().items.find((n) => n.id === reviewA.id)).toBeUndefined();

    // Advancing lastMessageAt while the same needsReviewId stays active must NOT resurrect Review A.
    h1.receive({
      type: "workspace_updated",
      workspace: { ...reviewA, lastMessageAt: 9999 },
    });
    expect(h1.get().items.find((n) => n.id === reviewA.id)).toBeUndefined();
  } finally {
    h1.stop();
  }
  cleanup();

  // Reopening the browser with the SAME needsReviewId (even with newer lastMessageAt) keeps Review A dismissed.
  const h2 = mountAttention([lead, { ...reviewA, lastMessageAt: 12_000 }], lead.id);
  try {
    expect(h2.get().items.find((n) => n.id === reviewA.id)).toBeUndefined();
  } finally {
    h2.stop();
  }
  cleanup();

  // Reopening the browser after the Lead assigned a NEW task (Review B) while offline
  // — without ever observing needsReview: false — surfaces Review B and prunes stale Review A.
  const reviewB = { ...reviewA, needsReviewId: "msg-review-b", lastMessageAt: 15_000 };
  const h3 = mountAttention([lead, reviewB], lead.id);
  try {
    expect(h3.get().items.find((n) => n.id === reviewB.id)?.reasons).toEqual(["Review"]);
    expect(localStorage.getItem("yaat:needs-dismissed:v1")).toBeNull();
  } finally {
    h3.stop();
  }
});

it("emits enter, open, clear, and dismiss lifecycle telemetry with accurate clear_reason and durations", async () => {
  const lead = workspace("Lead", {
    projectLink: { projectId: "p", role: "lead" },
    agents: [agent("l")],
  });
  const askWs = workspace("Asking", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("a")],
    pendingDecision: true,
    awaitsUser: true,
    unread: 1,
  });
  const reviewWs = workspace("Reviewing", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("r")],
    needsReview: true,
    awaitsUser: true,
    unread: 1,
  });
  const failedWs = workspace("Broken", {
    agents: [agent("f")],
    hasTerminalFailure: true,
  });
  const dialog: UiDialogRequest = {
    workspaceId: askWs.id,
    agentId: "a",
    processGeneration: 1,
    requestId: "req-1",
    method: "confirm",
    title: "Deploy?",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    timeoutMs: 60_000,
  };

  const h = mountAttention([lead, askWs, reviewWs, failedWs], lead.id, {
    pendingDialogs: [dialog],
    telemetryEnabled: true,
  });
  try {
    // Advance 2s, open askWs from sidebar, advance 3s, answer dialog.
    vi.advanceTimersByTime(2_000);
    const askNeed = h.get().items.find((n) => n.id === askWs.id)!;
    act(() => {
      h.get().openNeed(askNeed, "sidebar");
    });
    h.setActive(askWs.id);
    vi.advanceTimersByTime(3_000);
    h.receive({
      type: "ui_dialog_resolved",
      workspaceId: askWs.id,
      agentId: "a",
      processGeneration: 1,
      requestId: "req-1",
      reason: "answered",
    });

    // Open reviewWs from palette and view it -> clear_reason: "viewed", was_opened: true.
    const revNeed = h.get().items.find((n) => n.id === reviewWs.id)!;
    act(() => {
      h.get().openNeed(revNeed, "palette");
    });
    h.setActive(reviewWs.id);

    // Dismiss failedWs without opening -> needs.dismiss + needs.clear(clear_reason: "dismissed", was_opened: false).
    const failNeed = h.get().items.find((n) => n.id === failedWs.id)!;
    act(() => {
      h.get().dismissNeed(failNeed);
    });

    await vi.advanceTimersByTimeAsync(5_000);
    const events = emittedEvents();

    const askEvents = events.filter((e) => e.needs?.workspace_id === askWs.id);
    expect(askEvents.map((e) => [e.action, e.outcome])).toEqual([
      ["needs.enter", "trigger"],
      ["needs.open", "open"],
      ["needs.clear", "trigger"],
    ]);
    expect(askEvents[1].needs).toMatchObject({
      episode_id: askEvents[0].needs!.episode_id,
      source: "sidebar",
      wait_ms: 2_000,
    });
    expect(askEvents[2].needs).toMatchObject({
      episode_id: askEvents[0].needs!.episode_id,
      clear_reason: "answered",
      dwell_ms: 5_000,
      open_to_clear_ms: 3_000,
      was_opened: true,
    });

    const revClear = events.find(
      (e) => e.action === "needs.clear" && e.needs?.workspace_id === reviewWs.id,
    );
    expect(revClear?.needs).toMatchObject({
      clear_reason: "viewed",
      was_opened: true,
    });
    const revOpen = events.find(
      (e) => e.action === "needs.open" && e.needs?.workspace_id === reviewWs.id,
    );
    expect(revOpen?.needs?.source).toBe("palette");

    expect(
      events.find((e) => e.action === "needs.dismiss" && e.detail?.workspace_id === failedWs.id),
    ).toBeDefined();
    const failClear = events.find(
      (e) => e.action === "needs.clear" && e.needs?.workspace_id === failedWs.id,
    );
    expect(failClear?.needs).toMatchObject({
      clear_reason: "dismissed",
      was_opened: false,
      open_to_clear_ms: null,
    });
  } finally {
    h.stop();
  }
});
