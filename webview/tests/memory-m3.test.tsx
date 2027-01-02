import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MemoryJobSummary, MemoryWsEvent } from "../../shared/memory";
import { CardsTab } from "../src/memory/CardsTab";
import { ChannelBSection } from "../src/memory/ChannelBSection";
import { SleepSection } from "../src/memory/SleepSection";

let notify: (event: MemoryWsEvent) => void;
const client = {
  subscribeMemoryEvents(listener: typeof notify) {
    notify = listener;
    return () => {};
  },
};
vi.mock("../src/state/serverContext", () => ({ useServerClient: () => client }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function routes(handlers: Record<string, (body: unknown) => unknown>) {
  const requests = vi.fn((key: string, body: unknown) => handlers[key]?.(body));
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url.replace("/api/memory/", "")}`;
    const result = requests(
      key,
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    );
    if (result === undefined) throw new Error(`Unexpected ${key}`);
    return Promise.resolve(
      result instanceof Response
        ? result
        : typeof result === "string"
          ? new Response(result)
          : Response.json(result),
    );
  });
  return requests;
}
function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}
const target = { mode: "offline", model: "", baseUrl: "" };
const endpoint = {
  ...target,
  connection: "shared",
  apiKey: "",
  hasApiKey: false,
  apiKeyEnv: "",
};
const job: MemoryJobSummary = {
  id: "job/1",
  kind: "sleep",
  status: "running",
  total: 8,
  processed: 0,
  failed: 0,
  startedAt: 1,
  updatedAt: 1,
  finishedAt: null,
  detail: { stage: "scanning" },
  error: null,
};
const summary = {
  jobId: "old",
  clustersFound: 1,
  behaviorCardsArchived: 2,
  startedAt: 1,
  status: "completed",
  canUndo: true,
  factsSuperseded: 1,
  behaviorCardsCreated: 1,
  conflictsQueued: 1,
  factDiffs: [
    {
      supersededId: "a",
      supersededTitle: "Old host",
      supersededContent: "linux",
      winnerTitle: "New host",
      winnerContent: "macOS",
      reason: "Newer date",
    },
  ],
  behaviorMerges: [
    {
      synthesizedId: "merged",
      title: "Review policy",
      sourceCardIds: ["a", "b"],
      content: "Review before merge",
    },
  ],
};
const proposal = {
  id: "p/1",
  protectedCardTitle: "Protected host",
  protectedCardContent: "Local",
  proposedTitle: "Remote host",
  proposedContent: "Cloud",
  reason: "Location changed",
};
const sleep = {
  settings: {
    enabled: true,
    cadenceHours: 24,
    behaviorCosineThreshold: 0.78,
    maxClusterSize: 20,
    synthesizer: endpoint,
  },
  activeJob: null,
  pendingConflicts: [],
  resolvedConflicts: [],
  history: [],
};
it("previews Sleep changes without writes, runs and follows live stages", async () => {
  const requests = routes({
    "GET sleep/status": () => sleep,
    "POST sleep/dry-run": () => ({ ...summary, dryRun: true, planId: "local-plan", target }),
    "POST sleep/run": () => ({ job }),
  });
  render(<SleepSection />);
  await screen.findByText("Scheduled");
  expect(screen.getByRole<HTMLInputElement>("switch").checked).toBe(true);
  expect(screen.getByRole("combobox", { name: "Schedule cadence" }).textContent).toBe("24h");
  click("Local preview");
  await screen.findByText("Zero writes");
  click("Compare sources and changes");
  for (const label of ["Old host", "New host"]) expect(screen.getByText(label)).toBeTruthy();
  click("Next");
  for (const label of ["Review policy", "Review before merge"])
    expect(screen.getByText(label)).toBeTruthy();
  expect(requests).not.toHaveBeenCalledWith("POST sleep/run", expect.anything());
  click("Apply reviewed plan");
  expect(requests).toHaveBeenCalledWith("POST sleep/run", {
    planId: "local-plan",
    expectedTarget: target,
  });
  await screen.findByText("Scanning");
  act(() =>
    notify({
      kind: "job_progress",
      job: { ...job, detail: { stage: "behavior_clustering" }, processed: 3, updatedAt: 2 },
    }),
  );
  expect(screen.getByText("Behavior Clustering")).toBeTruthy();
  expect(screen.getByText("3 / 8")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
});
it.each([
  ["Accept", "accept"],
  ["Keep both", "keep_both"],
  ["Reject", "reject"],
])("resolves protected cards with %s and undoes the resolution", async (label, action) => {
  let resolved = false;
  const requests = routes({
    "GET sleep/status": () => ({
      ...sleep,
      pendingConflicts: resolved ? [] : [proposal],
      resolvedConflicts: resolved
        ? [{ ...proposal, status: "accepted", canUndoResolution: true }]
        : [],
    }),
    "POST sleep/conflicts/p%2F1/resolve": () => {
      resolved = true;
      return { proposal };
    },
    "POST sleep/conflicts/p%2F1/undo": () => {
      resolved = false;
      return { proposal };
    },
  });
  render(<SleepSection />);
  await screen.findByText("Current (Protected)");
  expect(screen.getByText("Remote host")).toBeTruthy();
  click(label);
  await screen.findByText("Recently resolved");
  expect(requests).toHaveBeenCalledWith("POST sleep/conflicts/p%2F1/resolve", { action });
  click("Recently resolved");
  click("Undo");
  await screen.findByText("Reject");
  expect(resolved).toBe(false);
});
it("expands historical fact diffs and undoes a run", async () => {
  let undone = false;
  routes({
    "GET sleep/status": () => ({
      ...sleep,
      history: [{ ...summary, undoneAt: undone ? 3 : null, canUndo: !undone }],
    }),
    "POST sleep/runs/old/undo": () => {
      undone = true;
      return { summary };
    },
  });
  render(<SleepSection />);
  await screen.findByText("Run history");
  click("Fact diffs and behavior merges");
  expect(screen.getByText("Active winner")).toBeTruthy();
  click("Undo");
  await screen.findByText("Undone");
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});
const channelStatus = { settings: { distiller: endpoint }, activeJob: null, recentJobs: [] };
it("selects all adapters, scans read-only, then pauses, resumes and cancels distillation", async () => {
  const running = {
    ...job,
    kind: "channel_b",
    detail: { duplicateChunks: 3, filteredNoiseCount: 4 },
  };
  const requests = routes({
    "GET channel-b/status": () => channelStatus,
    "POST channel-b/dry-run": () => ({
      filesScanned: 1,
      sessionsFound: 2,
      filteredNoiseCount: 4,
      filteredReasons: { tool_result: 4 },
      duplicateChunks: 3,
      newChunks: 6,
      estimatedCards: 5,
      warnings: [],
      sample: [{ previewText: "Please use tabs", sourceRef: "chat.md" }],
    }),
    "POST channel-b/run": () => ({ job: running }),
    "POST channel-b/jobs/job%2F1/pause": () => ({ job: { ...running, status: "paused" } }),
    "POST channel-b/jobs/job%2F1/resume": () => ({ job: running }),
    "POST jobs/job%2F1/cancel": () => ({ job: { ...running, status: "cancelled", finishedAt: 2 } }),
  });
  render(<ChannelBSection />);
  await screen.findByText(/Saved distiller: Offline/);
  for (const name of ["YAAT", "Pi JSONL", "Codex", "Claude Code", "Alma", "Markdown"]) {
    click(name);
    expect(screen.getByRole("button", { name }).getAttribute("aria-pressed")).toBe("true");
  }
  fireEvent.change(screen.getByLabelText("Transcript folder or file path"), {
    target: { value: "/logs" },
  });
  click("Scan (Dry-run)");
  await screen.findByText("Tool Result: 4");
  expect(screen.getByText("Duplicate chunks").parentElement?.textContent).toContain("3");
  expect(screen.getByText("Please use tabs")).toBeTruthy();
  click("Distill");
  await screen.findByText("Pause");
  expect(requests).toHaveBeenCalledWith("POST channel-b/run", {
    sourceType: "markdown",
    sourcePath: "/logs",
    expectedTarget: target,
  });
  expect(screen.getByText("Duplicates: 3")).toBeTruthy();
  click("Pause");
  await screen.findByText("Paused");
  click("Resume");
  await screen.findByText("Pause");
  click("Cancel");
  await screen.findByText("Distill");
  expect(requests).toHaveBeenCalledWith("POST jobs/job%2F1/cancel", undefined);
});
it("refreshes cards once on live Channel B completion", async () => {
  const activeJob = { ...job, kind: "channel_b" as const };
  routes({ "GET channel-b/status": () => ({ ...channelStatus, activeJob }) });
  const completed = vi.fn();
  render(<ChannelBSection onCompleted={completed} />);
  await screen.findByText("Pause");
  const finish = () =>
    notify({
      kind: "job_progress",
      job: { ...activeJob, status: "completed", finishedAt: 3, updatedAt: 3 },
    });
  act(() => {
    finish();
    finish();
  });
  expect(completed).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Pause")).toBeNull();
});
it("opens inactive cards from Cards, restores an archive and downloads both export scopes", async () => {
  const onRestored = vi.fn();
  const download = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    download(this.download);
  });
  const objectUrl = vi.fn(() => "blob:memories");
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = objectUrl;
      static revokeObjectURL = vi.fn();
    },
  );
  const archived = {
    id: "a/b",
    status: "archived",
    updatedAt: 1,
    title: "Older note",
    content: "Long ago",
  };
  const requests = routes({
    "GET cards?status=active&limit=40&offset=0": () => ({ cards: [], total: 0 }),
    "GET cards?status=archived&limit=20&offset=0": () => ({ cards: [archived], total: 1 }),
    "GET cards?status=superseded&limit=20&offset=0": () => ({
      cards: [
        { ...archived, id: "s", title: "Expired", status: "superseded", supersededBy: "winner" },
      ],
      total: 1,
    }),
    "POST cards/a%2Fb/restore": () => ({ ...archived, status: "active" }),
    "GET export?format=jsonl&status=all": () => '{"id":"a/b"}\n',
    "GET export?format=jsonl&status=active": () => '{"id":"winner"}\n',
  });
  render(<CardsTab refreshVersion={0} onDataChanged={onRestored} />);
  click("Archive");
  await screen.findByText("Superseded by winner");
  const article = screen.getByText("Older note").closest("article")!;
  fireEvent.click(within(article).getByRole("button", { name: "Restore" }));
  await waitFor(() => expect(onRestored).toHaveBeenCalledOnce());
  expect(screen.queryByText("Older note")).toBeNull();
  click("Export all JSONL");
  await waitFor(() =>
    expect(download).toHaveBeenCalledWith(
      expect.stringMatching(/^yaat-memories-\d{4}-\d\d-\d\d\.jsonl$/),
    ),
  );
  click("Export active");
  await waitFor(() => expect(objectUrl).toHaveBeenCalledTimes(2));
  expect(requests).toHaveBeenCalledWith("GET export?format=jsonl&status=active", undefined);
});

it("cancels, reports a failed delete, and permanently removes a superseded card from the Archive drawer", async () => {
  const card = {
    id: "old/note",
    title: "Old note",
    content: "Earlier rule",
    status: "superseded",
    version: 3,
  };
  let fail = true;
  let removed = false;
  const requests = routes({
    "GET cards?status=active&limit=40&offset=0": () => ({ cards: [], total: 0 }),
    "GET cards?status=archived&limit=20&offset=0": () => ({ cards: [], total: 0 }),
    "GET cards?status=superseded&limit=20&offset=0": () => ({ cards: [card], total: 1 }),
    "GET cards/old%2Fnote": () => card,
    "DELETE cards/old%2Fnote?hard=1": () => {
      if (fail) return new Response(JSON.stringify({ error: "Library busy" }), { status: 503 });
      removed = true;
      return { ok: true };
    },
  });
  render(<CardsTab refreshVersion={0} onDataChanged={() => {}} />);
  click("Archive");
  const drawer = screen.getByRole("region", { name: "Inactive cards" });
  const row = within((await within(drawer).findByText("Old note")).closest("article")!);
  const trigger = row.getByRole("button", { name: "Delete permanently" });
  fireEvent.click(trigger);
  let dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(/Old note.*not its source messages or other cards/)).toBeTruthy();
  fireEvent.keyDown(dialog.getByRole("button", { name: "Cancel" }), { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
  expect(requests).not.toHaveBeenCalledWith("DELETE cards/old%2Fnote?hard=1", undefined);

  fireEvent.click(trigger);
  dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Delete permanently" }));
  expect((await row.findByRole("alert")).textContent).toContain("Library busy");
  expect(removed).toBe(false);
  expect(document.activeElement).toBe(trigger);

  fail = false;
  fireEvent.click(trigger);
  dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Delete permanently" }));
  await within(drawer).findByText("No superseded cards.");
  expect(removed).toBe(true);
  expect(within(drawer).queryByText("Old note")).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Archive", expanded: true }),
  );
});

const remoteTarget = {
  mode: "openai-compatible",
  model: "chat",
  baseUrl: "https://provider.example/v1",
};
const remoteEndpoint = { ...endpoint, ...remoteTarget };

it("blocks a paid Sleep draft when no cluster qualifies and points to lower thresholds", async () => {
  const requests = routes({
    "GET sleep/status": () => ({
      ...sleep,
      settings: { ...sleep.settings, synthesizer: remoteEndpoint },
    }),
    "POST sleep/dry-run": () => ({
      ...summary,
      dryRun: true,
      target: remoteTarget,
      clustersFound: 0,
      nearMiss: [{ threshold: 0.75, pairs: 3 }],
    }),
  });
  await render(<SleepSection />).findByText(/Saved synthesizer: chat/);
  click("Local preview");
  await screen.findByText("No Behavior clusters at 0.78.");
  expect(screen.getByText("Similar pairs at lower thresholds: 3 at 0.75.")).toBeTruthy();
  const draft = screen.getByRole<HTMLButtonElement>("button", { name: "Generate paid draft" });
  expect(draft.disabled).toBe(true);
  fireEvent.click(draft);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(requests).not.toHaveBeenCalledWith("POST sleep/run", expect.anything());
});

it("blocks zero-cluster previews with unindexed cards but allows drafting indexed clusters despite an unindexed outlier", async () => {
  let clustersFound = 0;
  routes({
    "GET sleep/status": () => ({
      ...sleep,
      settings: { ...sleep.settings, synthesizer: remoteEndpoint },
    }),
    "POST sleep/dry-run": () => ({
      ...summary,
      dryRun: true,
      target: remoteTarget,
      clustersFound,
      unindexedBehaviors: 1,
    }),
  });
  await render(<SleepSection />).findByText(/Saved synthesizer: chat/);
  click("Local preview");
  await screen.findByText(/1 unindexed Behavior card\. Index them, then preview again\./);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Generate paid draft" }).disabled,
  ).toBe(true);

  clustersFound = 1;
  click("Local preview");
  await screen.findByText(
    /1 unindexed Behavior card\. Excluded from this preview; draft covers indexed cards only\./,
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Generate paid draft" }).disabled,
  ).toBe(false);
});

it("labels only the zero-change Sleep draft as empty when reviewed plans are absent", async () => {
  const draft = {
    ...summary,
    dryRun: true,
    factsSuperseded: 0,
    behaviorCardsCreated: 0,
    behaviorCardsArchived: 0,
    conflictsQueued: 0,
    behaviorMerges: [],
    factDiffs: [],
    conflictProposals: [],
  };
  routes({
    "GET sleep/status": () => ({
      ...sleep,
      history: [
        draft,
        { ...draft, jobId: "unavailable", factsSuperseded: 1 },
        { ...draft, jobId: "failed", status: "failed", error: "Provider unavailable" },
      ],
    }),
  });
  render(<SleepSection />);
  await screen.findByText("No changes to apply");
  expect(screen.getAllByText("No changes to apply")).toHaveLength(1);
  expect(screen.getByText("Plan no longer available")).toBeTruthy();
  expect(screen.getByText("Provider unavailable")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Apply reviewed plan" })).toBeNull();
});

it("shows where to compare a protected proposal from its source cluster", async () => {
  const preview = {
    ...summary,
    dryRun: true,
    target,
    factDiffs: [],
    behaviorMerges: [],
    candidates: [
      {
        avgCosine: 0.9,
        sources: [
          { id: "a", title: "Review first", version: 1, content: "First rule", protected: true },
          { id: "b", title: "Before merge", version: 2, content: "Second rule" },
        ],
      },
    ],
    conflictProposals: [
      {
        ...proposal,
        kind: "behavior_merge",
        relatedCardIds: ["a", "b"],
        proposedContent: "Review before merging",
      },
    ],
  };
  routes({ "GET sleep/status": () => sleep, "POST sleep/dry-run": () => preview });
  render(<SleepSection />);
  await screen.findByText("Scheduled");
  click("Local preview");
  await screen.findByText("Zero writes");
  click("Compare sources and changes");
  expect(screen.getByText("First rule")).toBeTruthy();
  expect(screen.getByText("Review before merging")).toBeTruthy();
});

it("names the protected duplicate to archive and the surviving original before acceptance", async () => {
  const duplicate = {
    ...proposal,
    kind: "behavior_redundancy",
    protectedCardId: "locked",
    proposedCardId: "original",
  };
  routes({ "GET sleep/status": () => ({ ...sleep, pendingConflicts: [duplicate] }) });
  render(<SleepSection />);
  await screen.findByText("Protected-card conflicts");
  expect(screen.getByText(/Archive duplicate · locked/)).toBeTruthy();
  expect(screen.getByText("Keep · original")).toBeTruthy();
});

it("shows which original survives and why another cluster stayed unchanged", async () => {
  const run = {
    ...summary,
    factDiffs: [],
    behaviorMerges: [],
    conflictProposals: [],
    behaviorRedundancies: [
      {
        archivedId: "b",
        survivingId: "a",
        archivedTitle: "Review first",
        survivingTitle: "Check sources",
      },
    ],
    behaviorDiagnostics: [{ sourceCardIds: ["c", "d"], reason: "invalid_draft" }],
  };
  routes({ "GET sleep/status": () => ({ ...sleep, history: [run] }) });
  render(<SleepSection />);
  await screen.findByText("Scheduled");
  click("Fact diffs and behavior merges");
  expect(
    screen.getByText(/Archive duplicate: Review first .*Keep Check sources \(a\)\./),
  ).toBeTruthy();
  click("Next");
  expect(screen.getByText(/Unchanged: invalid draft · c, d/)).toBeTruthy();
});

it("keeps local comparison free, requests a review-only job, and applies the returned plan without regenerating", async () => {
  const candidate = {
    avgCosine: 0.9,
    sources: [
      {
        id: "a",
        title: "Review first",
        content: "All source lines\nremain visible",
        version: 2,
        scopeCondition: "On main",
      },
      { id: "b", title: "Before merge", content: "Review before merge", version: 3 },
    ],
  };
  const local = {
    ...summary,
    canUndo: false,
    dryRun: true,
    target: remoteTarget,
    candidates: [candidate],
    behaviorMerges: [],
    factDiffs: [],
  };
  const draft = {
    ...local,
    jobId: job.id,
    behaviorMerges: summary.behaviorMerges,
    planId: "verified",
  };
  let reviewed = false;
  const requests = routes({
    "GET sleep/status": () => ({
      ...sleep,
      settings: { ...sleep.settings, synthesizer: remoteEndpoint },
      history: reviewed ? [draft] : [],
    }),
    "POST sleep/dry-run": () => local,
    "POST sleep/run": () => {
      reviewed = true;
      return { job: { ...job, status: "completed", finishedAt: 3 } };
    },
  });
  render(<SleepSection />);
  await screen.findByText(/Saved synthesizer: chat/);
  click("Local preview");
  await screen.findByText("Zero writes");
  expect(requests).toHaveBeenLastCalledWith("POST sleep/dry-run", { expectedTarget: remoteTarget });
  click("Compare sources and changes");
  expect(screen.getByText("All source lines remain visible")).toBeTruthy();
  expect(screen.getByText("On main")).toBeTruthy();
  expect(screen.queryByText("Apply reviewed plan")).toBeNull();
  click("Generate paid draft");
  expect(screen.getByRole("dialog").textContent).toContain(remoteTarget.baseUrl);
  click("Cancel");
  expect(requests).not.toHaveBeenCalledWith("POST sleep/run", expect.anything());
  click("Generate paid draft");
  click("Generate draft");
  await screen.findByText("Review draft · not applied");
  expect(requests).toHaveBeenCalledWith("POST sleep/run", {
    reviewOnly: true,
    expectedTarget: remoteTarget,
  });
  click("Compare sources and changes");
  expect(screen.getByText("Review policy")).toBeTruthy();
  expect(screen.getByText("On main")).toBeTruthy();
  click("Apply reviewed plan");
  expect(requests).toHaveBeenLastCalledWith("POST sleep/run", {
    planId: "verified",
    expectedTarget: remoteTarget,
  });
});

it("requires a fresh scan and confirms a bounded transfer separately from the offline estimate", async () => {
  const scan = {
    filesScanned: 1,
    sessionsFound: 2,
    filteredNoiseCount: 0,
    filteredReasons: {},
    duplicateChunks: 1,
    eligibleChunks: 4,
    newChunks: 3,
    estimatedCards: 1,
    warnings: [],
    sample: [],
  };
  const requests = routes({
    "GET channel-b/status": () => ({ ...channelStatus, settings: { distiller: remoteEndpoint } }),
    "POST channel-b/dry-run": () => scan,
    "POST channel-b/run": () => ({
      job: {
        ...job,
        kind: "channel_b",
        status: "failed",
        total: 3,
        processed: 2,
        failed: 1,
        detail: { target: remoteTarget, cardsCreated: 1, warnings: ["Skipped damaged source"] },
        error: "Provider unavailable",
      },
    }),
  });
  render(<ChannelBSection />);
  await screen.findByText(/Saved distiller: chat/);
  const path = screen.getByLabelText("Transcript folder or file path");
  fireEvent.change(path, { target: { value: "/logs" } });
  const distill = screen.getByRole<HTMLButtonElement>("button", { name: "Distill" });
  expect(distill.disabled).toBe(true);
  click("Scan (Dry-run)");
  await screen.findByText("Scan summary");
  expect(distill.disabled).toBe(false);
  fireEvent.change(screen.getByLabelText(/Chunk limit/), { target: { value: "5" } });
  expect(distill.disabled).toBe(true);
  click("Scan (Dry-run)");
  await screen.findByText("Scan summary");
  expect(requests).toHaveBeenLastCalledWith("POST channel-b/dry-run", {
    sourceType: "yaat",
    sourcePath: "/logs",
    limit: 5,
    expectedTarget: remoteTarget,
  });
  click("Distill");
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("up to 3 chunks");
  expect(dialog.textContent).toContain(remoteTarget.baseUrl);
  expect(dialog.textContent).toContain("partial results");
  expect(requests).not.toHaveBeenCalledWith("POST channel-b/run", expect.anything());
  click("Send and distill");
  await screen.findByText("Provider unavailable");
  expect(screen.getByText(/Cards created: 1/)).toBeTruthy();
  expect(screen.getByText("Skipped damaged source")).toBeTruthy();
  expect(distill.disabled).toBe(true);
  expect(requests).toHaveBeenLastCalledWith("POST channel-b/run", {
    sourceType: "yaat",
    sourcePath: "/logs",
    limit: 3,
    expectedTarget: remoteTarget,
  });
});
