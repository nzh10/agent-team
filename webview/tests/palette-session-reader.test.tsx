import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Message, Project, Workspace } from "../src/domain/client";
import Reader, { type Exchange } from "../src/palette/Reader";
import { ServerClient } from "../src/state/serverClient";
import { ServerProvider } from "../src/state/serverContext";
import { FakeSocket, initFrame } from "./fakeSocket";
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
  it("upgrades an unloaded session from instant preview to full exchange, refreshes settled streaming replies, highlights metadata, and respects explicit selections on quote", () => {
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
    const { client } = createConnectedClient([initialWs], [proj]);
    const peekCalls: Array<(m: Message | undefined, p?: Message) => void> = [];
    vi.spyOn(client, "peekMessage").mockImplementation((_wsId, _msgId, receive) => {
      peekCalls.push(receive);
      return () => {};
    });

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
    expect(peekCalls).toHaveLength(0);

    // Debounced peekMessage fires after 140ms; a streaming reply automatically re-peeks after 1500ms even if lastPreview is unchanged
    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(peekCalls).toHaveLength(1);
    act(() => {
      peekCalls[0](
        message("m-reply", {
          agentId: "a1",
          status: "streaming",
          content: "Halfway streaming reply",
        }),
        message("m-prompt", { kind: "user", agentId: null, content: "Full user prompt text" }),
      );
    });
    expect(screen.getByText("Halfway streaming reply")).toBeTruthy();
    expect(screen.getByText("Full user prompt text")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(peekCalls).toHaveLength(2);
    act(() => {
      peekCalls[1](
        message("m-reply", {
          agentId: "a1",
          status: "done",
          content: "Final complete Markdown reply",
        }),
        message("m-prompt", { kind: "user", agentId: null, content: "Full user prompt text" }),
      );
    });
    expect(screen.getByText("Final complete Markdown reply")).toBeTruthy();

    // Revisiting the session reuses the cached exchange without triggering another peek request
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
    expect(peekCalls).toHaveLength(2);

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
  });

  it("defers peek while live activity is shown and fetches missing prompt when local window omits it", () => {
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
    const peekSpy = vi.spyOn(client, "peekMessage").mockImplementation((_wsId, _msgId, receive) => {
      receive(
        message("m-reply", { agentId: "a1", status: "done", content: "Loaded local reply" }),
        message("m-older-prompt", {
          kind: "user",
          agentId: null,
          content: "Full older prompt outside local window",
        }),
      );
      return () => {};
    });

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

    // Local full reply whose prompt fell off the window still peeks to hydrate the full prompt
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
    expect(peekSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Full older prompt outside local window")).toBeTruthy();
  });
});
