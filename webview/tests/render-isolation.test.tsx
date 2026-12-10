import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workspaceViewBodyRender = vi.hoisted(() => vi.fn());
vi.mock("../src/panels/useWorkspacePanels", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/panels/useWorkspacePanels")>();
  return {
    ...actual,
    useWorkspacePanels: (...args: Parameters<typeof actual.useWorkspacePanels>) => {
      workspaceViewBodyRender();
      return actual.useWorkspacePanels(...args);
    },
  };
});

import { ComposerDraftStore, type ComposerDraftContext } from "../src/composer/draftStore";
import {
  useComposerDraftController,
  useComposerDraftState,
} from "../src/composer/useComposerDraft";
import type { SendOutcome } from "../src/domain/client";
import { SidebarPane } from "../src/shell/SidebarPane";
import { WorkspaceModalsHost } from "../src/shell/WorkspaceModalsHost";
import { WorkspaceView, type WorkspaceShellActions } from "../src/shell/WorkspaceView";
import { ServerClient } from "../src/state/serverClient";
import { ServerProvider } from "../src/state/serverContext";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { flushLazyFilesPanel } from "./helpers/appTestKit";
import { deferred } from "./helpers/deferred";
import { agent, message, messageDoneFrame, project, workspace } from "./helpers/fixtures";
import { advanceTime, openSocket, receive } from "./helpers/stateTestKit";

const noop = () => {};
const noopFalse = () => false;
const noopPromise = () => Promise.resolve("");
const git = (branch: string) => ({ branch, dirty: 0, ahead: 0, behind: 0 });
const w2 = { workspaceId: "ws-w2", agentId: "a-w2" };
type Split<S extends string> = S extends `${infer K} ${infer R}` ? K | Split<R> : S;
const noops = <S extends string>(keys: S) =>
  Object.fromEntries(keys.split(" ").map((k) => [k, noop])) as Record<Split<S>, () => void>;
const NOOP_ACTIONS: WorkspaceShellActions = noops(
  "appendTextForWorkspace saveReadingPosition forgetReadingPosition startJump hidePanel",
);
const SIDEBAR_NOOPS = noops(
  "onSelect onDelete onDeleteProject onJump onCreate onCreateProject onReplayDemo onPurgeArchived",
);
const WORKSPACE_NOOPS = noops("openBoard openWorkspaceMenu openAddAgent openCodexSetup setNotice");
const MODALS_NOOPS = noops(
  "closeBase openCodexSetup closeCodexSetup leaveBoard appendTextForWorkspace askDeleteProject askSealProject",
);

type Spies = Record<"sidebar" | "workspace" | "modals", () => void>;

type HarnessProps = { client: ServerClient; activeWsId: string; spies: Spies };

function IsolationHarness({ client, activeWsId: id, spies }: HarnessProps) {
  const appRef = useRef<HTMLDivElement>(null);
  const selectedWsId = useRef<string | null>(id);
  const shellActionsRef = useRef<WorkspaceShellActions>(NOOP_ACTIONS);
  return (
    <ServerProvider client={client}>
      <div className="app" ref={appRef}>
        <Profiler id="sidebar" onRender={spies.sidebar}>
          <SidebarPane
            activeWsId={id}
            sidebarOpen={false}
            onDebugSnapshot={noopPromise}
            {...SIDEBAR_NOOPS}
          />
        </Profiler>
        <Profiler id="workspace" onRender={spies.workspace}>
          <WorkspaceView
            appRef={appRef}
            activeWsId={id}
            selectedWsId={selectedWsId}
            sidebarWidth={260}
            boardProjectId={null}
            openWorkspace={noopFalse}
            selectWorkspace={noopFalse}
            toasts={null}
            shellActionsRef={shellActionsRef}
            {...WORKSPACE_NOOPS}
          />
        </Profiler>
        <Profiler id="modals" onRender={spies.modals}>
          <WorkspaceModalsHost
            activeWsId={id}
            base={null}
            codexSetupOpen={false}
            boardProjectId={null}
            openWorkspace={noopFalse}
            {...MODALS_NOOPS}
          />
        </Profiler>
      </div>
    </ServerProvider>
  );
}

describe("render isolation", () => {
  let client: ServerClient;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    client = new ServerClient({ mode: "live" });
    client.start();
  });

  afterEach(() => {
    cleanup();
    client.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const projWs = (id: string, tag: string, cwd: string, branch: string, lastMessageAt?: number) =>
    workspace(id, {
      name: `Demo · ${tag}`,
      cwd,
      git: git(branch),
      projectLink: { projectId: "p1", role: tag === "lead" ? "lead" : "worker" },
      agents: [agent(`a-${tag}`, { name: tag })],
      ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
    });

  function setup(activeWsId: "ws-lead" | "ws-w1" = "ws-lead") {
    const spies = { workspace: vi.fn(), sidebar: vi.fn(), modals: vi.fn() };
    render(<IsolationHarness client={client} activeWsId={activeWsId} spies={spies} />);
    const sock = FakeSocket.instances.at(-1)!;
    const workspaces = [
      projWs("ws-lead", "lead", "/repo/main", "main"),
      projWs("ws-w1", "w1", "/repo/wt-1", "feat/one", 200),
      projWs("ws-w2", "w2", "/repo/wt-2", "feat/two", 100),
    ];
    act(() =>
      openSocket(
        sock,
        initFrame(workspaces, { projects: [project("p1", { name: "Demo", root: "/repo/main" })] }),
      ),
    );
    receive(
      sock,
      messagePage("ws-lead", [message("m-lead", { content: "hi lead", agentId: "a-lead" })]),
      messagePage("ws-w1", [message("m1", { content: "hi", agentId: "a-w1" })]),
      messagePage("ws-w2", [
        message("m2", { content: "busy", status: "streaming", agentId: "a-w2" }),
      ]),
    );
    for (const fn of [spies.workspace, spies.sidebar, spies.modals, workspaceViewBodyRender])
      fn.mockClear();
    return { sock, ...spies };
  }

  const expectUnrendered = (...spies: ReturnType<typeof vi.fn>[]) => {
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  };

  function streamSibling(sock: FakeSocket, delta = " more output") {
    const event = { kind: "text_delta", content: delta };
    receive(sock, { type: "stream_event", ...w2, messageId: "m2", streamAt: Date.now(), event });
    advanceTime(32);
    const msg = client.getState().workspaces.find((w) => w.id === "ws-w2")?.messages[0];
    expect(msg?.content).toBe(`busy${delta}`);
  }

  it("does not re-render WorkspaceView or WorkspaceModalsHost when a background workspace streams", () => {
    const { sock, workspace: onWs, modals } = setup();
    const inactiveBytes = () =>
      Number(
        document.querySelector(".messages-content")!.getAttribute("data-inactive-transcript-bytes"),
      );
    const beforeBytes = inactiveBytes();
    streamSibling(sock, " with more background output");
    expectUnrendered(workspaceViewBodyRender, onWs, modals);

    const done = messageDoneFrame("ws-w2", "m2", {
      content: "busy with more background output",
      status: "done",
    });
    receive(sock, done);
    expectUnrendered(workspaceViewBodyRender, onWs, modals);
    expect(inactiveBytes()).toBeGreaterThan(beforeBytes);
  });

  it("does not re-render WorkspaceView, SidebarPane, or WorkspaceModalsHost when typing in the composer", () => {
    const { workspace: onWs, sidebar, modals } = setup();
    const input = document.querySelector<HTMLTextAreaElement>(".input-area textarea")!;
    const sendButton = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    expect(sendButton.disabled).toBe(true);
    for (const value of ["Hello", "Hello @lead", "Hello @lead world"])
      fireEvent.change(input, { target: { value } });
    expect(sendButton.disabled).toBe(false);
    // ChatComposer is a child of WorkspaceView, so the enclosing Profiler observes
    // ChatComposer's own commits while WorkspaceView's render body never re-runs.
    expect(onWs).toHaveBeenCalled();
    expectUnrendered(workspaceViewBodyRender, sidebar, modals);
  });

  it("does not re-render WorkspaceView or WorkspaceModalsHost on quota or system_status ticks", () => {
    const { sock, workspace: onWs, sidebar, modals } = setup();
    const host = { osName: "Darwin", osArch: "arm64", cpuModel: "M4", cpuCores: 10, cpuUsage: 42 };
    const mem = { memTotal: 32e9, memUsed: 16e9, uptime: 3600, hostname: "dev-mac" };
    receive(sock, { type: "system_status", ...host, ...mem });
    expect(sidebar).toHaveBeenCalled();
    expectUnrendered(workspaceViewBodyRender, onWs, modals);
  });

  it("keeps the lead foreground isolated with panels closed while the rail badge tracks sibling busy and idle", () => {
    const { sock, workspace: onWs } = setup("ws-lead");
    const badges = () =>
      ["header-rail", "side-rail"].map(
        (r) => document.querySelector(`.${r} .rail-badge`)?.textContent ?? null,
      );
    expect(badges()).toEqual([null, null]);
    receive(sock, { type: "agent_busy", ...w2, streamAt: Date.now() });
    expect(badges()).toEqual(["1", "1"]);
    expectUnrendered(workspaceViewBodyRender);
    onWs.mockClear();
    streamSibling(sock);
    expect(badges()).toEqual(["1", "1"]);
    expectUnrendered(onWs, workspaceViewBodyRender);
    receive(sock, { type: "agent_idle", ...w2 });
    expect(badges()).toEqual([null, null]);
    expectUnrendered(workspaceViewBodyRender);
  });

  it("refreshes the lead's Agents panel on sibling state, activity, and archive, but not on text deltas", () => {
    const { sock, workspace: onWs } = setup("ws-lead");
    fireEvent.click(document.querySelector("button.agents-chip")!);
    const w2Region = () => screen.getByRole("region", { name: "Demo · w2" }).classList;
    expect(screen.getByText("Demo — 3 sessions, idle")).toBeTruthy();
    expect(w2Region().contains("ss-idle")).toBe(true);
    workspaceViewBodyRender.mockClear();
    onWs.mockClear();
    streamSibling(sock);
    expectUnrendered(onWs, workspaceViewBodyRender);

    receive(sock, { type: "agent_state", ...w2, state: "working" });
    expect(screen.getByText("Demo — 3 sessions, 1 working")).toBeTruthy();
    expect(w2Region().contains("ss-working")).toBe(true);
    receive(sock, { type: "agent_activity", ...w2, activity: "Reading a file" });
    expect(screen.getByText("Reading a file")).toBeTruthy();
    receive(
      sock,
      { type: "agent_state", ...w2, state: "idle" },
      { type: "workspace_archived", workspaceId: "ws-w2", archivedAt: 12345 },
    );
    expect(screen.getByText("Demo — 2 sessions, idle")).toBeTruthy();
    expect(screen.getByText("Archived (1)")).toBeTruthy();
    expectUnrendered(workspaceViewBodyRender);
  });

  it.each(["ws-lead", "ws-w1"] as const)(
    "keeps %s project file roots isolated from sibling stream/activity while refreshing on git/archive",
    async (activeWsId) => {
      const path = activeWsId === "ws-lead" ? "/repo/main" : "/repo/wt-1";
      const dir = { kind: "dir", path, entries: [], truncated: false };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({ ok: true, statusText: "OK", json: () => Promise.resolve(dir) }),
      );
      const { sock, workspace: onWs } = setup(activeWsId);
      await flushLazyFilesPanel(() =>
        fireEvent.click(screen.getAllByRole("button", { name: "Files" })[0]),
      );
      const rootLabels = () =>
        [...document.querySelectorAll<HTMLOptionElement>("select.fp-roots option")]
          .filter((o) => o.value)
          .map((o) => o.textContent);
      workspaceViewBodyRender.mockClear();
      onWs.mockClear();
      streamSibling(sock);
      receive(sock, { type: "agent_activity", ...w2, activity: "Reading a file" });
      expectUnrendered(workspaceViewBodyRender, onWs);

      const gitUpdate = (workspaceId: string, branch: string) =>
        receive(sock, { type: "workspace_git_update", workspaceId, git: git(branch), pr: null });
      gitUpdate("ws-w1", "feat/one-renamed");
      workspaceViewBodyRender.mockClear();
      gitUpdate("ws-w2", "feat/two-renamed");
      expect(rootLabels()).toEqual([
        "main (main)",
        "wt-1 (feat/one-renamed)",
        "wt-2 (feat/two-renamed)",
      ]);
      receive(sock, { type: "workspace_archived", workspaceId: "ws-w2", archivedAt: 12345 });
      expect(rootLabels()).toHaveLength(2);
      receive(sock, { type: "workspace_unarchived", workspaceId: "ws-w2" });
      expect(rootLabels()).toHaveLength(3);
      expectUnrendered(workspaceViewBodyRender);
    },
  );
});

describe("composer draft isolation", () => {
  const draftContext = (overrides: Partial<ComposerDraftContext> = {}): ComposerDraftContext => ({
    workspaceId: "workspace",
    hasComposer: true,
    selectedWsId: { current: "workspace" },
    sealed: false,
    sendMessage: () => Promise.resolve("accepted"),
    cancelQueued: () => Promise.resolve({ kind: "refused" }),
    ...noops("showError setNotice dismissSuggestions"),
    ...overrides,
  });

  afterEach(cleanup);

  it("notifies only the draft subscriber when editing an existing draft changes its snapshot", () => {
    const renderWorkspace = vi.fn<(store: ComposerDraftStore) => void>();
    const [renderTranscript, renderComposer, subscribed] = [vi.fn(), vi.fn(), vi.fn()];
    const ChatComposer = ({ store }: { store: ComposerDraftStore }) => {
      renderComposer();
      const { mentionTarget } = useComposerDraftState(store);
      return (
        <textarea
          ref={store.textareaRef}
          data-mention={mentionTarget}
          onChange={(e) => store.recordTextEdit(e.currentTarget.value)}
        />
      );
    };
    const ChatTranscript = () => (renderTranscript(), null);
    const Harness = ({ ctx }: { ctx: ComposerDraftContext }) => {
      const store = useComposerDraftController(ctx);
      renderWorkspace(store);
      return (
        <>
          <ChatComposer store={store} />
          <ChatTranscript />
        </>
      );
    };

    const ctx = draftContext();
    const { rerender } = render(<Harness ctx={ctx} />);
    const store = renderWorkspace.mock.calls[0][0];
    const methodKeys =
      "recordTextEdit replaceComposerText appendTextForWorkspace handleQuote removeQuote appendImages removePendingImage composerHasDraft onCancelQueued handleSend subscribe getSnapshot" as const;
    const methods = methodKeys.split(" ") as Array<Split<typeof methodKeys>>;
    const callbacks = methods.map((name) => store[name]);
    const unsubscribe = store.subscribe(subscribed);
    const input = screen.getByRole("textbox");
    const counts = () =>
      [subscribed, renderComposer, renderWorkspace, renderTranscript].map(
        (f) => f.mock.calls.length,
      );
    fireEvent.change(input, { target: { value: "draft" } });
    const previous = store.getSnapshot();
    expect([previous.hasInput, ...counts()]).toEqual([true, 1, 2, 1, 1]);

    fireEvent.change(input, { target: { value: "draft @Beta" } });
    const next = store.getSnapshot();
    expect(next).not.toBe(previous);
    expect([next.mentionTarget, input.getAttribute("data-mention")]).toEqual(["Beta", "Beta"]);
    expect(counts()).toEqual([2, 3, 1, 1]);

    fireEvent.change(input, { target: { value: "longer draft @Beta" } });
    expect(store.getSnapshot()).toBe(next);
    expect(counts()).toEqual([2, 3, 1, 1]);

    rerender(<Harness ctx={{ ...ctx, sealed: true }} />);
    const current = renderWorkspace.mock.lastCall![0];
    expect(current).toBe(store);
    methods.forEach((name, i) => expect(current[name]).toBe(callbacks[i]));
    expect(current.getSnapshot()).toBe(next);
    unsubscribe();
  });

  it("keeps a newer text-only revision even if it did not change the snapshot during a slow send", async () => {
    const receipt = deferred<SendOutcome>();
    const sendMessage = vi.fn<ComposerDraftContext["sendMessage"]>(() => receipt.promise);
    const store = new ComposerDraftStore(draftContext({ sendMessage }));
    const input = document.createElement("textarea");
    store.textareaRef.current = input;
    store.replaceComposerText("initial draft");
    const sending = store.handleSend();
    const u = undefined;
    expect(sendMessage).toHaveBeenCalledWith("workspace", "initial draft", u, u, u, "composer");
    const submitted = store.getSnapshot();
    expect(submitted.sending).toBe(true);

    input.value = "newer draft";
    store.recordTextEdit(input.value);
    expect(store.getSnapshot()).toBe(submitted);
    receipt.resolve("accepted");
    await sending;
    expect(input.value).toBe("newer draft");
    expect(store.getSnapshot()).toMatchObject({ sending: false, hasInput: true });

    await store.handleSend();
    expect(sendMessage.mock.lastCall?.[1]).toBe("newer draft");
    expect(input.value).toBe("");
  });

  it("reconciles aside scope against snapshots and preserves draft picks for the same anchor", () => {
    const asideIds = new Set(["aside-1"]);
    const byAnchor = new Map<string, string>();
    const ctx = draftContext({
      hasAside: (id) => asideIds.has(id),
      findAsideIdByAnchor: (parentWorkspaceId, anchorMessageId) =>
        byAnchor.get(`${parentWorkspaceId}:${anchorMessageId}`),
    });
    const store = new ComposerDraftStore(ctx);
    const input = document.createElement("textarea");
    store.textareaRef.current = input;
    store.replaceComposerText("main draft");

    // A live aside that disappears exits the scope cleanly.
    store.enterAsideScope("workspace", "aside-1", "adv-1");
    store.reconcileAsideScope();
    expect(store.getSnapshot().asideScope?.kind).toBe("live");
    asideIds.delete("aside-1");
    store.reconcileAsideScope();
    expect(store.getSnapshot().asideScope).toBeNull();
    expect(input.value).toBe("main draft");

    // Draft picks for an anchor survive exit and re-entry, and re-entering
    // the same draft scope does not wipe them either.
    store.enterDraftAsideScope("workspace", "anchor-2");
    store.toggleDraftPick({
      model: "gemini-4-carbon",
      name: "Ayanami",
      avatar: "avatars/Ayanami.jpg",
      color: "#A5B4FC",
      carryForward: true,
    });
    store.replaceComposerText("draft question");
    store.exitAsideScope();
    store.enterDraftAsideScope("workspace", "anchor-2");
    expect(store.getSnapshot().asideScope).toMatchObject({
      kind: "draft",
      picks: [expect.objectContaining({ model: "gemini-4-carbon" })],
    });
    store.enterDraftAsideScope("workspace", "anchor-2");
    const rescoped = store.getSnapshot().asideScope;
    expect(rescoped?.kind === "draft" ? rescoped.picks : []).toHaveLength(1);
    expect(input.value).toBe("draft question");

    // When a live aside appears for the draft anchor, reconcile transitions
    // to the live scope and carries the typed draft along.
    asideIds.add("aside-new");
    byAnchor.set("workspace:anchor-2", "aside-new");
    store.reconcileAsideScope();
    expect(store.getSnapshot().asideScope).toEqual({
      kind: "live",
      parentWorkspaceId: "workspace",
      asideId: "aside-new",
      targetAgentId: null,
      pickerOpen: false,
    });
    expect(input.value).toBe("draft question");
  });

  it("stashes main draft on aside scope, dispatches aside_send cleanly, and handles bundled quotes", async () => {
    const sendMessage = vi.fn<ComposerDraftContext["sendMessage"]>(() =>
      Promise.resolve("accepted"),
    );
    const sendAside = vi.fn<NonNullable<ComposerDraftContext["sendAside"]>>(() =>
      Promise.resolve({ ok: true, asideId: "aside-1" }),
    );
    const showError = vi.fn();
    const ctx = draftContext({
      sendMessage,
      sendAside,
      getAsideAnchorMessageId: () => "anchor-1",
      showError,
    });
    const store = new ComposerDraftStore(ctx);
    const input = document.createElement("textarea");
    store.textareaRef.current = input;

    // Type main draft, enter aside scope, stash/restore per-aside draft.
    store.replaceComposerText("main draft");
    store.enterAsideScope("workspace", "aside-1", "adv-1");
    expect(input.value).toBe("");
    expect(store.getSnapshot().asideScope).toEqual({
      kind: "live",
      parentWorkspaceId: "workspace",
      asideId: "aside-1",
      targetAgentId: "adv-1",
      pickerOpen: false,
    });
    store.replaceComposerText("aside question");
    store.exitAsideScope();
    expect(input.value).toBe("main draft");
    expect(store.getSnapshot().asideScope).toBeNull();

    // Draft aside scope: stashes main draft, supports toggle/update picks, transitions draft -> live on send.
    store.enterDraftAsideScope("workspace", "anchor-2");
    expect(input.value).toBe("");
    expect(store.getSnapshot().asideScope).toEqual({
      kind: "draft",
      parentWorkspaceId: "workspace",
      anchorMessageId: "anchor-2",
      picks: [],
      pickerOpen: true,
    });
    store.toggleDraftPick({
      model: "gemini-4-carbon",
      name: "Ayanami",
      avatar: "avatars/Ayanami.jpg",
      color: "#A5B4FC",
      carryForward: true,
    });
    store.updateDraftPick("gemini-4-carbon", { effort: "high", carryForward: false });
    store.replaceComposerText("draft question");
    sendAside.mockResolvedValueOnce({ ok: true, asideId: "aside-new" });
    await store.handleSend();
    expect(sendAside).toHaveBeenLastCalledWith({
      parentWorkspaceId: "workspace",
      anchorMessageId: "anchor-2",
      content: "draft question",
      advisors: [
        {
          name: "Ayanami",
          model: "gemini-4-carbon",
          avatar: "avatars/Ayanami.jpg",
          color: "#A5B4FC",
          effort: "high",
          carryForward: false,
        },
      ],
    });
    expect(store.getSnapshot().asideScope).toEqual({
      kind: "live",
      parentWorkspaceId: "workspace",
      asideId: "aside-new",
      targetAgentId: null,
      pickerOpen: false,
    });
    expect(input.value).toBe("");
    store.exitAsideScope();
    expect(input.value).toBe("main draft");

    // Re-enter aside scope restores stashed aside draft.
    store.enterAsideScope("workspace", "aside-1", "adv-1");
    expect(input.value).toBe("aside question");

    // Failed sendAside keeps aside draft and calls showError.
    sendAside.mockResolvedValueOnce({ ok: false, error: "Frozen" });
    await store.handleSend();
    expect(showError).toHaveBeenCalledWith("Frozen");
    expect(input.value).toBe("aside question");

    // Successful sendAside without @mention passes targetAgentIds and clears draft.
    await store.handleSend();
    expect(sendAside).toHaveBeenLastCalledWith({
      parentWorkspaceId: "workspace",
      anchorMessageId: "anchor-1",
      content: "aside question",
      targetAgentIds: ["adv-1"],
    });
    expect(input.value).toBe("");

    // The client always sends its chip selection; the server resolves mentions.
    store.replaceComposerText("ask @Perseus about this");
    await store.handleSend();
    expect(sendAside).toHaveBeenLastCalledWith({
      parentWorkspaceId: "workspace",
      anchorMessageId: "anchor-1",
      content: "ask @Perseus about this",
      targetAgentIds: ["adv-1"],
    });
    // Literal tokens like @types/react do not drop the chip selection either.
    store.replaceComposerText("@types/react broke the build");
    await store.handleSend();
    expect(sendAside).toHaveBeenLastCalledWith({
      parentWorkspaceId: "workspace",
      anchorMessageId: "anchor-1",
      content: "@types/react broke the build",
      targetAgentIds: ["adv-1"],
    });

    // Switching to another workspace clears asideScope; same workspace keeps it.
    store.syncContext({ ...ctx, sealed: true });
    expect(store.getSnapshot().asideScope).not.toBeNull();
    store.syncContext({ ...ctx, workspaceId: "other-ws", selectedWsId: { current: "other-ws" } });
    expect(store.getSnapshot().asideScope).toBeNull();

    // Bundled quote exits aside scope, restores main draft, supports removeQuoteSource, and sends.
    store.syncContext(ctx);
    store.presentActiveDraft();
    expect(input.value).toBe("main draft");
    store.enterAsideScope("workspace", "aside-1", "adv-1");
    store.handleAsideBundleQuote({
      parentWorkspaceId: "workspace",
      asideId: "aside-1",
      anchorMessageId: "anchor-1",
      anchorPreview: "Original anchor",
      sources: [
        {
          workspaceId: "aside-1",
          messageId: "m1",
          agentId: "adv-1",
          agentName: "Perseus",
          content: "First take",
        },
        {
          workspaceId: "aside-1",
          messageId: "m2",
          agentId: "adv-2",
          agentName: "Allen",
          content: "Second take",
        },
      ],
    });
    expect(store.getSnapshot().asideScope).toBeNull();
    expect(input.value).toBe("main draft");
    expect(store.getSnapshot().quotedMsg?.sources).toHaveLength(2);
    store.removeQuoteSource("m1");
    expect(store.getSnapshot().quotedMsg?.sources?.map((s) => s.messageId)).toEqual(["m2"]);
    await store.handleSend();
    expect(sendMessage).toHaveBeenCalledWith(
      "workspace",
      "main draft",
      undefined,
      undefined,
      expect.objectContaining({
        messageId: "m2",
        agentId: "adv-2",
        workspaceId: "aside-1",
        asideId: "aside-1",
        anchorMessageId: "anchor-1",
        anchorPreview: "Original anchor",
        sources: [
          expect.objectContaining({ messageId: "m2", agentId: "adv-2", agentName: "Allen" }),
        ],
      }),
      "composer",
    );
    expect(store.getSnapshot().quotedMsg).toBeNull();

    // Single-message aside quote follows active aside scope when scoped, and unifies into
    // sources:[one] with preview-only contextMode when called from main composer.
    const singleQuoteOpts = {
      parentWorkspaceId: "workspace",
      asideId: "aside-1",
      anchorMessageId: "anchor-1",
      anchorPreview: "Original anchor",
      agentName: "Perseus",
      agentAvatar: "avatars/Perseus.jpg",
      agentColor: "#C0C0C0",
      contextMode: "fork" as const,
      msg: {
        id: "m1",
        kind: "agent" as const,
        agentId: "adv-1",
        content: "Forked take",
        timestamp: 10,
        status: "done" as const,
      },
    };
    store.enterAsideScope("workspace", "aside-1", "adv-1");
    store.handleAsideSingleQuote(singleQuoteOpts);
    expect(store.getSnapshot().asideScope).toMatchObject({ kind: "live", asideId: "aside-1" });
    expect(store.getSnapshot().quotedMsg).toMatchObject({
      id: "m1",
      asideId: "aside-1",
      content: "Forked take",
    });
    expect(store.getSnapshot().quotedMsg?.sources).toBeUndefined();

    store.exitAsideScope();
    store.handleAsideSingleQuote(singleQuoteOpts);
    expect(store.getSnapshot().asideScope).toBeNull();
    expect(store.getSnapshot().quotedMsg?.sources).toEqual([
      {
        workspaceId: "aside-1",
        messageId: "m1",
        agentId: "adv-1",
        agentName: "Perseus",
        agentAvatar: "avatars/Perseus.jpg",
        agentColor: "#C0C0C0",
        content: "Forked take",
        contextMode: "fork",
      },
    ]);
  });
});
