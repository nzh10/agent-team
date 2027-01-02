import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Project, Workspace } from "../src/domain/client";
import CommandPalette from "../src/palette/CommandPalette";
import Reader, { type Exchange } from "../src/palette/Reader";
import { ServerClient } from "../src/state/serverClient";
import { ServerProvider } from "../src/state/serverContext";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { agent, message, objective, project, workspace } from "./helpers/fixtures";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createConnectedClient(workspaces: Workspace[], projects: Project[]) {
  const client = new ServerClient();
  client.start();
  const socket = FakeSocket.instances.at(-1)!;
  socket.open();
  socket.receive(initFrame(workspaces, { projects }));
  return { client, socket };
}

describe("Command Palette session Reader", () => {
  it("reads the loaded exchange from ClientStore, highlights metadata, and quotes the selected text", () => {
    const laffey = agent("a1", {
      name: "Laffey",
      model: "antigravity-acp/gemini-4-neon",
      context: { tokens: 42_000, window: 200_000 },
    });
    const perseus = agent("a2", {
      name: "Perseus",
      model: "gpt-6.3-astra[1m]",
      isDefault: false,
    });
    const proj = project("p1", {
      name: "yaat",
      objectives: [
        objective("ui/polish", {
          tasks: [{ id: "t1", state: "doing", text: "Polish reader layout", session: "ws-lead" }],
        }),
      ],
    });
    const makeWs = (lastPreview: string): Workspace =>
      workspace("ws-lead", {
        name: "yaat · lead",
        cwd: "/Users/amagi/src/yaat",
        git: { branch: "feat/palette-polish", dirty: 2, ahead: 0, behind: 0 },
        pr: {
          number: 91,
          url: "https://example.org/91",
          title: "Palette reader",
          state: "open",
          draft: false,
          checks: "success",
        },
        projectLink: { projectId: "p1", role: "lead" },
        agents: [laffey, perseus],
        lastMessageAt: Date.now() - 120_000,
        lastPreview,
        lastExchange: {
          kind: "agent",
          id: "m-reply",
          agentId: "a1",
          prompt: { id: "m-prompt", text: "Short prompt excerpt" },
        },
      });

    const initialWs = makeWs("Partial excerpt...");
    const { client, socket } = createConnectedClient([initialWs], [proj]);
    const peek = vi.spyOn(client, "peekMessage");

    const cache = new Map<string, Exchange>();
    const quoted: unknown[] = [];
    const renderReader = (session: Workspace, term = "") => (
      <ServerProvider client={client}>
        <Reader
          row={{ group: "Recent", key: "session:ws-lead", session }}
          term={term}
          cache={cache}
          activeWsId="ws-active"
          renderPreview={() => <div>live-activity</div>}
          open={() => {}}
          ready={() => {}}
          copied={() => {}}
          quote={(value) => {
            quoted.push(value);
            return true;
          }}
        />
      </ServerProvider>
    );

    const view = render(renderReader(initialWs, "Perseus"));

    // Renders instant preview and structured metadata without blocking behind "Loading…"
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByText("Partial excerpt...")).toBeTruthy();
    expect(screen.getByText("Polish reader layout")).toBeTruthy();
    expect(screen.getByText("21%")).toBeTruthy();
    expect(screen.getByText("#91")).toBeTruthy();
    expect(view.container.querySelector("mark")?.textContent).toBe("Perseus");
    act(() => {
      socket.receive(
        messagePage("ws-lead", [
          message("m-prompt", { kind: "user", agentId: null, content: "Full user prompt text" }),
          message("m-reply", {
            agentId: "a1",
            status: "done",
            content: "Final complete Markdown reply",
            replyTo: "m-prompt",
            timestamp: 2,
          }),
        ]),
      );
    });
    expect(screen.getByText("Final complete Markdown reply")).toBeTruthy();

    // Revisiting the session uses its loaded tail, not a new peek.
    const otherWs = workspace("ws-other", {
      name: "yaat · other",
      agents: [agent("a2", { name: "Laffey" })],
      lastPreview: "Other preview",
      lastExchange: { kind: "agent", id: "m-other", agentId: "a2" },
    });
    view.rerender(renderReader(otherWs, ""));
    expect(screen.getByText("Other preview")).toBeTruthy();
    view.rerender(renderReader(initialWs, "Perseus"));
    expect(screen.getByText("Final complete Markdown reply")).toBeTruthy();
    expect(screen.getByText("Full user prompt text")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(peek).not.toHaveBeenCalled();

    // Quote without selection uses structured messageQuote; explicit selection overrides it
    fireEvent.click(screen.getByRole("button", { name: "Quote to current session" }));
    expect(quoted[0]).toMatchObject({
      sources: [
        { workspaceId: "ws-lead", messageId: "m-reply", content: "Final complete Markdown reply" },
      ],
    });

    const promptEl = screen.getByText("Full user prompt text");
    const range = document.createRange();
    range.selectNodeContents(promptEl);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    fireEvent.click(screen.getByRole("button", { name: "Quote to current session" }));
    expect(typeof quoted[1]).toBe("string");
    expect(quoted[1]).toContain("Full user prompt text");
    client.stop();
  });

  it("keeps live activity and falls back to the shell summary when the prompt is outside the tail", () => {
    const busyAgent = agent("a1", { name: "Laffey", busy: true, state: "working" });
    const busyWs = workspace("ws-busy", {
      name: "yaat · worker",
      agents: [busyAgent],
      lastPreview: "Hidden previous reply",
      lastExchange: { kind: "agent", id: "m-old", agentId: "a1" },
    });
    const localReplyOnlyWs = workspace("ws-local", {
      name: "yaat · local",
      agents: [agent("a1", { name: "Laffey" })],
      messagesLoaded: true,
      hasMore: true,
      messages: [
        message("m-reply", { agentId: "a1", status: "done", content: "Loaded local reply" }),
      ],
      lastPreview: "Loaded local reply",
      lastExchange: {
        kind: "agent",
        id: "m-reply",
        agentId: "a1",
        prompt: { id: "m-older-prompt", text: "Truncated prompt..." },
      },
    });

    const { client } = createConnectedClient([busyWs, localReplyOnlyWs], []);
    const peekSpy = vi.spyOn(client, "peekMessage");

    const quoted: unknown[] = [];
    const view = render(
      <ServerProvider client={client}>
        <Reader
          row={{ group: "Active", key: "session:ws-busy", session: busyWs }}
          term=""
          cache={new Map()}
          activeWsId="ws-active"
          renderPreview={() => <div>Visible live activity status</div>}
          open={() => {}}
          ready={() => {}}
          copied={() => {}}
          quote={(value) => {
            quoted.push(value);
            return true;
          }}
        />
      </ServerProvider>,
    );

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(peekSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Quote to current session" }));
    expect(typeof quoted[0]).toBe("string");
    expect(quoted[0]).not.toContain("Hidden previous reply");

    const liveEl = screen.getByText("Visible live activity status");
    const range = document.createRange();
    range.selectNodeContents(liveEl);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    fireEvent.click(screen.getByRole("button", { name: "Quote to current session" }));
    expect(typeof quoted[1]).toBe("string");
    expect(quoted[1]).toContain("Visible live activity status");
    expect(quoted[1]).not.toContain("Hidden previous reply");
    sel?.removeAllRanges();

    // A prompt outside the cached tail uses the list summary.
    view.rerender(
      <ServerProvider client={client}>
        <Reader
          row={{ group: "Recent", key: "session:ws-local", session: localReplyOnlyWs }}
          term=""
          cache={new Map()}
          activeWsId="ws-active"
          renderPreview={() => <div>unused</div>}
          open={() => {}}
          ready={() => {}}
          copied={() => {}}
          quote={() => true}
        />
      </ServerProvider>,
    );
    expect(screen.getByText("Loaded local reply")).toBeTruthy();
    expect(screen.getByText("Truncated prompt...")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(peekSpy).not.toHaveBeenCalled();
    client.stop();
  });
});

describe("Mobile Command Palette scroll & scrub preview", () => {
  it("previews sessions on touch scrub/scroll without fighting scrollIntoView and opens on tap", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      media: "",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const a = workspace("ws-a", {
      name: "alpha",
      agents: [agent("a1", { name: "Alpha" })],
      lastMessageAt: 3000,
    });
    const b = workspace("ws-b", {
      name: "beta",
      agents: [agent("a2", { name: "Beta" })],
      lastMessageAt: 2000,
    });
    const c = workspace("ws-c", {
      name: "gamma",
      agents: [agent("a3", { name: "Gamma" })],
      lastMessageAt: 1000,
    });
    const active = workspace("ws-active", {
      name: "current",
      agents: [agent("a0", { name: "Now" })],
      lastMessageAt: 4000,
    });
    const { client } = createConnectedClient([active, a, b, c], []);
    const opened: string[] = [];
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    const noop = vi.fn();

    const { container } = render(
      <ServerProvider client={client}>
        <CommandPalette
          onQuote={() => false}
          renderPreview={(ws, choose) => (
            <button type="button" onClick={choose}>
              preview:{ws.name}
            </button>
          )}
          handlers={{
            session: noop,
            chat: noop,
            project: noop,
            board: noop,
            usage: noop,
            sidebar: noop,
            files: noop,
            terminal: noop,
            context: noop,
            agents: noop,
            archive: noop,
            snapshot: noop,
            replay: noop,
          }}
          selectedWsId={{ current: active.id }}
          needs={[]}
          focusSearch={false}
          initial={{
            openedAt: Date.now(),
            text: "",
            move: 0,
            enter: false,
            focused: false,
            compositionEnd: 0,
          }}
          setPicker={vi.fn()}
          activeWsId={active.id}
          onClose={vi.fn()}
          onPeek={(wsId) => opened.push(wsId)}
          onJump={vi.fn()}
          onFile={vi.fn()}
          onBoard={vi.fn()}
        />
      </ServerProvider>,
    );

    const listEl = container.querySelector<HTMLDivElement>(".palette-list")!;
    const rows = [...listEl.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(rows).toHaveLength(3);
    expect(screen.getByText("preview:alpha")).toBeTruthy();

    // Give rows deterministic vertical geometry in jsdom.
    listEl.getBoundingClientRect = () =>
      ({ top: 100, bottom: 280, left: 0, right: 360, width: 360, height: 180 }) as DOMRect;
    rows.forEach((row, i) => {
      row.getBoundingClientRect = () =>
        ({
          top: 100 + i * 50,
          bottom: 150 + i * 50,
          left: 0,
          right: 360,
          width: 360,
          height: 50,
        }) as DOMRect;
    });

    // Short non-scrollable list: touch scrub moves selection & preview without opening.
    Object.defineProperty(listEl, "scrollHeight", { value: 180, configurable: true });
    Object.defineProperty(listEl, "clientHeight", { value: 180, configurable: true });
    scrollSpy.mockClear();

    fireEvent.touchStart(listEl, { touches: [{ clientX: 50, clientY: 120 }] });
    fireEvent.touchMove(listEl, { touches: [{ clientX: 50, clientY: 175 }] });
    fireEvent.touchEnd(listEl);
    expect(rows[1].getAttribute("aria-selected")).toBe("true");
    // Lifting from scrub flushes bottom preview immediately and suppresses trailing click.
    expect(screen.getByText("preview:beta")).toBeTruthy();
    fireEvent.click(rows[1]);
    expect(opened).toEqual([]);
    expect(scrollSpy).not.toHaveBeenCalled();

    // Press-and-hold (180ms) on a scrollable list previews the touched row without scrolling,
    // and sliding without lifting scrubs to neighbors without opening on release.
    Object.defineProperty(listEl, "scrollHeight", { value: 400, configurable: true });
    Object.defineProperty(listEl, "clientHeight", { value: 180, configurable: true });
    fireEvent.touchStart(listEl, { touches: [{ clientX: 50, clientY: 225 }] });
    act(() => {
      vi.advanceTimersByTime(180);
    });
    expect(listEl.dataset.scrubbing).toBe("true");
    expect(rows[2].getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("preview:gamma")).toBeTruthy();
    // Slide up while still holding -> scrubs to row 0 without opening on lift.
    fireEvent.touchMove(listEl, { touches: [{ clientX: 50, clientY: 125 }] });
    fireEvent.touchEnd(listEl);
    expect(listEl.dataset.scrubbing).toBeUndefined();
    expect(rows[0].getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("preview:alpha")).toBeTruthy();
    fireEvent.click(rows[0]);
    expect(opened).toEqual([]);

    // Scrollable list: scrolling to bottom moves focus to the last row (gamma).
    Object.defineProperty(listEl, "scrollTop", { value: 220, configurable: true });
    fireEvent.scroll(listEl);
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(rows[2].getAttribute("aria-selected")).toBe("true");
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(screen.getByText("preview:gamma")).toBeTruthy();
    expect(scrollSpy).not.toHaveBeenCalled();

    // Single tap opens the tapped session directly.
    fireEvent.touchStart(listEl, { touches: [{ clientX: 50, clientY: 225 }] });
    fireEvent.touchEnd(listEl);
    fireEvent.click(rows[2]);
    expect(opened).toEqual(["ws-c"]);
    client.stop();
  });
});
