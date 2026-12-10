import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  ASIDE_GUEST_LIMIT,
  ASIDE_GUEST_POOL,
  isAsideGuestName,
  resolveAsidePersona,
  type AgentInfo,
  type AgentPreset,
  type AsideInfo,
  type AsideResult,
  type Message,
  type ModelOption,
  type Project,
  type Workspace,
} from "../src/domain/client";
import { AgentsPanel } from "../src/panels/AgentsPanel";
import { ComposerDraftStore } from "../src/composer/draftStore";
import { ClientStore } from "../src/state/clientStore";
import { agentsActions } from "./helpers/agentsPanel";
import { agent as makeAgent, message, project, workspace } from "./helpers/fixtures";
import { initFrame } from "./fakeSocket";
import { bootProjectApp, resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { advanceTime, latestSocket, openSocket, receive } from "./helpers/stateTestKit";

const preset = (name: string, color: string, model?: string): AgentPreset => ({
  name,
  avatar: `avatars/${name}.jpg`,
  color,
  ...(model ? { model } : {}),
});

const presets: AgentPreset[] = [
  preset("Perseus", "#C0C0C0", "claude-opus-5-5"),
  preset("Laffey", "#D8A0D8", "claude-sonnet-5-5"),
  preset("Shorekeeper", "#7DD3FC", "antigravity-acp/gemini-3-pro"),
  preset("Allen", "#8AB4F8", "openai-codex/gpt-5.4"),
  preset("Ayanami", "#A5B4FC"),
];

const modelOpt = (
  id: string,
  label: string,
  backend: ModelOption["backend"] = "pi",
  extra: Partial<ModelOption> = {},
): ModelOption => ({ id, label, backend, ...extra });

const models: ModelOption[] = [
  modelOpt("claude-opus-5-5", "opus 5.5"),
  modelOpt("claude-sonnet-5-5", "sonnet 5.5"),
  modelOpt("antigravity-acp/gemini-3-pro", "gemini 3 pro"),
  modelOpt("openai-codex/gpt-5.4", "gpt 5.4", "codex"),
  modelOpt("gemini-4-carbon", "gemini 4 carbon", "pi", {
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  }),
  modelOpt("gemini-4-hydrogen", "gemini 4 hydrogen"),
];

const extraGuestModels: ModelOption[] = [
  ...models,
  { id: "gemini-4-oxygen", label: "gemini 4 oxygen", backend: "pi" },
  { id: "gemini-4-nitrogen", label: "gemini 4 nitrogen", backend: "pi" },
  { id: "gemini-4-helium", label: "gemini 4 helium", backend: "pi" },
];

function makeAsideInfo(
  parentWorkspaceId: string,
  anchorMessageId: string,
  overrides: Partial<AsideInfo> = {},
): AsideInfo {
  return {
    parentWorkspaceId,
    anchorMessageId,
    anchor: {
      messageId: anchorMessageId,
      author: "Allen",
      content: "Anchor message content",
    },
    advisors: {},
    turnCount: 0,
    latestPreview: "",
    advisoryReadOnly: false,
    lastReplyByAdvisor: {},
    lastReplyByModel: {},
    ...overrides,
  };
}

// Shared compact fixture helpers for the aside suites below.
function uMsg(
  id: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return message(id, { kind: "user", agentId: null, content, timestamp, ...extra });
}

function rMsg(
  id: string,
  agentId: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return message(id, { agentId, content, timestamp, ...extra });
}

function adv(id: string, name: string, extra: Partial<AgentInfo> = {}): AgentInfo {
  return makeAgent(id, { name, ...extra });
}

function presetAgent(
  id: string,
  name: string,
  model: string,
  extra: Partial<AgentInfo> = {},
): AgentInfo {
  return adv(id, name, { avatar: `avatars/${name}.jpg`, model, ...extra });
}

function asideTestConfig(modelList: ModelOption[] = models, withCodexAuth = false) {
  const codexAuth = {
    cliAvailable: true,
    authenticated: true,
    status: "authenticated",
    checkedAt: 1,
  };
  return {
    presets,
    models: modelList,
    commands: [],
    hosts: {},
    ...(withCodexAuth ? { codexAuth } : {}),
  };
}

function lastReply(
  messageId: string,
  agentId: string,
  agentName: string,
  model: string,
  timestamp: number,
  preview: string,
  extra: Partial<AsideInfo["lastReplyByModel"][string]> = {},
) {
  return { messageId, agentId, agentName, model, timestamp, preview, ...extra };
}

function dMsg(id: string, timestamp: number, asideDivider: NonNullable<Message["asideDivider"]>) {
  return message(id, { kind: "system", agentId: null, timestamp, asideDivider });
}

function cardAuthors(root: ParentNode) {
  return [
    ...root.querySelectorAll(".aside-card .aside-turn-author, .aside-card .aside-advisor-trigger"),
  ].map((el) => el.textContent);
}

function expectNotHighlighted(app: ReturnType<typeof bootProjectApp>, id: string): void {
  expect(app.container.querySelector(`#msg-${id}`)?.classList.contains("message-highlight")).toBe(
    false,
  );
}

function asideReplyEl(app: ReturnType<typeof bootProjectApp>, id: string) {
  return app.container.querySelector<HTMLElement>(`[id="aside-msg:${id}"]`);
}

function clickButton(app: ReturnType<typeof bootProjectApp>, name: string | RegExp): void {
  fireEvent.click(app.getByRole("button", { name }));
}

function bootAnchoredAside(
  opts: {
    parentAgents?: AgentInfo[];
    parentFields?: Partial<Workspace>;
    agents?: AgentInfo[];
    messages?: Message[];
    asideOverrides?: Partial<AsideInfo>;
    history?: Message[];
    historyHasMore?: boolean;
    projects?: Project[];
    bootFields?: Record<string, unknown>;
    extraWorkspaces?: Workspace[];
    noAside?: boolean;
    extraAsides?: Workspace[];
    asideId?: string;
    anchorId?: string;
    messagesLoaded?: boolean;
    hasMore?: boolean;
    archivedAt?: number;
  } = {},
) {
  const allen = adv("a1", "Allen");
  const parent = workspace("w1", {
    name: "fix-lock",
    agents: opts.parentAgents ?? [allen],
    ...opts.parentFields,
  });
  const aside = workspace(opts.asideId ?? "aside-1", {
    agents: opts.agents ?? [],
    messagesLoaded: opts.messagesLoaded ?? true,
    ...(opts.hasMore !== undefined ? { hasMore: opts.hasMore } : {}),
    ...(opts.archivedAt !== undefined ? { archivedAt: opts.archivedAt } : {}),
    messages: opts.messages ?? [],
    aside: makeAsideInfo("w1", opts.anchorId ?? "m1", opts.asideOverrides ?? {}),
  });
  const app = bootProjectApp([parent, ...(opts.extraWorkspaces ?? [])], opts.projects ?? [], "w1", {
    asides: opts.noAside ? [] : [aside, ...(opts.extraAsides ?? [])],
    ...opts.bootFields,
  });
  if (opts.history) {
    if (opts.historyHasMore !== undefined) {
      app.history("w1", opts.history, { hasMore: opts.historyHasMore });
    } else {
      app.history("w1", opts.history);
    }
  } else {
    app.history("w1", [rMsg("m1", "a1", "Anchor", 50)]);
  }
  return { app, parent, aside, allen };
}

function asideLoads(
  sock: { frames: (...types: string[]) => Array<Record<string, unknown>> },
  asideId = "aside-1",
) {
  return sock.frames("load_messages").filter((f) => f.workspaceId === asideId);
}

type RecvFrame = (frame: unknown) => void;

function asidePageFrame(
  messages: Message[],
  opts: { before?: number | null; hasMore?: boolean; asideId?: string } = {},
) {
  return {
    type: "workspace_messages",
    workspaceId: opts.asideId ?? "aside-1",
    before: opts.before ?? null,
    hasMore: opts.hasMore ?? false,
    messages,
  };
}

function deliverAsidePage(
  recv: RecvFrame,
  messages: Message[],
  opts: { before?: number | null; hasMore?: boolean; asideId?: string } = {},
): void {
  recv(asidePageFrame(messages, opts));
}

function deliverRootPage(
  recv: RecvFrame,
  messages: Message[],
  opts: {
    before?: number | null;
    hasMore?: boolean;
    asides?: unknown[];
  } = {},
): void {
  recv({
    type: "workspace_messages",
    workspaceId: "w1",
    before: opts.before ?? null,
    hasMore: opts.hasMore ?? false,
    messages,
    ...(opts.asides ? { asides: opts.asides } : {}),
  });
}

function openReconnectSocket(
  app: ReturnType<typeof bootProjectApp>,
  parent: Workspace,
  aside: Workspace,
) {
  advanceTime(2_000);
  const next = latestSocket();
  expect(next).not.toBe(app.sock);
  act(() => openSocket(next, initFrame([parent], { asides: [aside] })));
  return next;
}

function reconnectSocket(
  app: ReturnType<typeof bootProjectApp>,
  parent: Workspace,
  aside: Workspace,
) {
  act(() => app.sock.drop());
  return openReconnectSocket(app, parent, aside);
}

function bootReconnectAside(
  opts: {
    messages?: Message[];
    turnCount?: number;
    latestPreview?: string;
    messagesLoaded?: boolean;
    hasMore?: boolean;
    history?: Message[];
    historyHasMore?: boolean;
  } = {},
) {
  return bootAnchoredAside({
    agents: [adv("adv1", "Perseus")],
    messages: opts.messages ?? [
      uMsg("u1", "Review?", 100),
      rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
    ],
    messagesLoaded: opts.messagesLoaded ?? true,
    hasMore: opts.hasMore,
    asideOverrides: {
      turnCount: opts.turnCount ?? 2,
      latestPreview: opts.latestPreview ?? "Perseus take",
    },
    history: opts.history ?? [rMsg("m1", "a1", "Anchor", 50), rMsg("m2", "a1", "Newer root", 3000)],
    historyHasMore: opts.historyHasMore,
  });
}

/** Parent anchored at m1 with a quoted m2 pointing into aside-1, plus the aside's newest loaded page. */
function bootAsideTest(
  opts: {
    quotedId?: string;
    asideMessages?: Message[];
    turnCount?: number;
    hasMore?: boolean;
    messagesLoaded?: boolean;
  } = {},
) {
  const quotedId = opts.quotedId ?? "r-old";
  const perseus = adv("adv1", "Perseus");
  const { app, parent, aside, allen } = bootAnchoredAside({
    agents: [perseus],
    messagesLoaded: opts.messagesLoaded ?? true,
    hasMore: opts.hasMore ?? true,
    messages: opts.asideMessages ?? [
      uMsg("u-new", "Newer", 2000),
      rMsg("r-new", "adv1", "Newer take", 2010, { replyTo: "u-new" }),
    ],
    asideOverrides: { turnCount: opts.turnCount ?? 40, latestPreview: "Newer take" },
    history: [
      rMsg("m1", "a1", "Anchor", 50),
      uMsg("m2", "Apply the old take", 3000, {
        forwardRef: {
          messageId: quotedId,
          workspaceId: "aside-1",
          asideId: "aside-1",
          anchorMessageId: "m1",
          sources: [{ agentName: "Perseus", messageId: quotedId }],
          fromAgent: "Perseus",
          fromAvatar: "P",
          preview: "Old take",
        },
      }),
    ],
  });
  return { app, parent, aside, allen, perseus };
}

function asidePage(
  app: { recv: RecvFrame },
  before: number | null,
  messages: Message[],
  hasMore = false,
) {
  deliverAsidePage(app.recv, messages, { before, hasMore });
}

describe("Message-Anchored Aside v11", () => {
  beforeEach(() => setupProjectApp());
  afterEach(() => resetProjectApp());

  it("resolves personas deterministically via parent model -> bound preset -> 3-guest pool without stealing bound presets", () => {
    const used = new Set(["perseus", "laffey", "shorekeeper", "allen"]);
    const parentAgents = [
      {
        name: "Allen",
        model: "openai-codex/gpt-5.4",
        avatar: "avatars/Allen.jpg",
        color: "#8AB4F8",
      },
    ];
    const resolve = (
      modelId: string,
      usedNames: Set<string>,
      priorHint?: Parameters<typeof resolveAsidePersona>[0]["priorHint"],
    ) =>
      resolveAsidePersona({
        modelId,
        parentAgents,
        presets,
        usedNames,
        ...(priorHint ? { priorHint } : {}),
      });
    expect(resolve("claude-opus-5-5", new Set())).toEqual({
      kind: "resolved",
      persona: {
        name: "Perseus",
        avatar: "avatars/Perseus.jpg",
        color: "#C0C0C0",
        source: "preset",
      },
    });
    expect(
      resolve("gemini-4-carbon", used, {
        agentName: "Denia",
        agentAvatar: "avatars/Denia.jpg",
        agentColor: "#FBBF24",
      }),
    ).toEqual({
      kind: "resolved",
      persona: {
        name: "Denia",
        avatar: "avatars/Denia.jpg",
        color: "#FBBF24",
        source: "guest",
      },
    });
    // Without priorHint, unmapped model draws from disjoint guest pool (never stealing bound presets).
    const picked = resolve("gemini-4-hydrogen", used);
    expect(picked.kind).toBe("resolved");
    if (picked.kind === "resolved") {
      expect(isAsideGuestName(picked.persona.name)).toBe(true);
      expect(picked.persona.source).toBe("guest");
    }
    // Exhausted at 3 non-primary advisors; primary parent model still fits in its 0/1 seat.
    expect(
      resolveAsidePersona({
        modelId: "gemini-4-nitrogen",
        parentAgents,
        presets,
        usedNames: new Set(ASIDE_GUEST_POOL.map((g) => g.name)),
        currentModels: ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-oxygen"],
      }),
    ).toEqual({
      kind: "exhausted",
      limit: ASIDE_GUEST_LIMIT,
    });
    expect(
      resolveAsidePersona({
        modelId: "claude-opus-5-5",
        parentAgents,
        presets,
        usedNames: new Set(),
        currentModels: ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-oxygen"],
      }),
    ).toEqual({
      kind: "exhausted",
      limit: ASIDE_GUEST_LIMIT,
    });
    expect(
      resolveAsidePersona({
        modelId: "openai-codex/gpt-5.4",
        parentAgents,
        presets,
        usedNames: new Set(ASIDE_GUEST_POOL.map((g) => g.name)),
        currentModels: ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-oxygen"],
      }),
    ).toMatchObject({
      kind: "resolved",
      persona: { name: "Allen", source: "parent" },
    });
  });

  it("supports model-first draft aside scope, inline effort, modelId-keyed carry-forward dismissal, and draft-to-live transition", async () => {
    const allen = presetAgent("a1", "Allen", "openai-codex/gpt-5.4");
    const perseus = presetAgent("adv-p0", "Perseus", "claude-opus-5-5");
    const laffey = presetAgent("adv-l0", "Laffey", "claude-sonnet-5-5");
    const denia = adv("adv-ly0", "Denia", {
      avatar: "avatars/Denia.jpg",
      color: "#FBBF24",
      model: "gemini-4-carbon",
    });
    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });

    const priorAside = workspace("aside-prior", {
      archivedAt: 123,
      agents: [perseus, laffey, denia],
      messagesLoaded: true,
      messages: [
        rMsg("pr1", "adv-p0", "Prior Perseus conclusion", 1_700_000_000_000),
        rMsg("pr2", "adv-l0", "Prior Laffey conclusion", 1_700_000_300_000),
        rMsg("pr3", "adv-ly0", "Prior Carbon conclusion", 1_700_000_600_000),
      ],
      aside: makeAsideInfo("w1", "m0", {
        turnCount: 3,
        latestPreview: "Prior Carbon conclusion",
        lastReplyByModel: {
          "claude-opus-5-5": lastReply(
            "pr1",
            "adv-p0",
            "Perseus",
            "claude-opus-5-5",
            1_700_000_000_000,
            "Prior Perseus conclusion",
            {
              agentAvatar: "avatars/Perseus.jpg",
              agentColor: "#C0C0C0",
            },
          ),
          "claude-sonnet-5-5": lastReply(
            "pr2",
            "adv-l0",
            "Laffey",
            "claude-sonnet-5-5",
            1_700_000_300_000,
            "Prior Laffey conclusion",
            {
              agentAvatar: "avatars/Laffey.jpg",
              agentColor: "#D8A0D8",
            },
          ),
          "gemini-4-carbon": lastReply(
            "pr3",
            "adv-ly0",
            "Denia",
            "gemini-4-carbon",
            1_700_000_600_000,
            "Prior Carbon conclusion",
            {
              agentAvatar: "avatars/Denia.jpg",
              agentColor: "#FBBF24",
            },
          ),
        },
      }),
    });

    const app = bootProjectApp([parent], [], "w1", {
      asides: [priorAside],
      config: asideTestConfig(models, true),
    });

    const m0 = rMsg("m0", "a1", "Earlier message", 100);
    const m1 = rMsg("m1", "a1", "Suggest global mutex", 200);
    const m2 = rMsg("m2", "a1", "Still streaming", 300, { status: "streaming" });
    app.history("w1", [m0, m1, m2]);

    // Streaming message hides .btn-aside; settled message renders .btn-aside with English label.
    expect(app.container.querySelector("#msg-m2 .btn-aside")).toBeNull();
    const trigger = app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute("aria-label")).toBe("Ask aside");

    fireEvent.click(trigger);

    // No modal picker; anchored message gets subtle left accent; fused composer opens upward model list.
    expect(app.container.querySelector(".aside-picker")).toBeNull();
    expect(
      app.container.querySelector("#msg-m1")?.classList.contains("message-aside-anchored"),
    ).toBe(true);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.container.querySelector(".aside-scope-ro")).toBeNull();

    const popup = app.container.querySelector(".aside-model-popup")!;
    expect(popup).not.toBeNull();
    expect(popup.querySelector(".aside-model-sep")).not.toBeNull();

    // Preset-mapped models come first, then separator, then prior-hinted unmapped models before others.
    const modelNames = [...popup.querySelectorAll(".aside-model-name")].map((el) => el.textContent);
    expect(modelNames).toEqual([
      "opus 5.5",
      "sonnet 5.5",
      "gemini 3 pro",
      "gpt 5.4",
      "gemini 4 carbon",
      "gemini 4 hydrogen",
    ]);

    // Parent agent preset row shows "(fresh)"; unmapped unselected row shows empty circle and no fresh tag.
    const rows = [...popup.querySelectorAll(".aside-model-row")];
    expect(rows[3].textContent).toContain("(fresh)");
    expect(rows[4].querySelector(".aside-model-empty-circle")).not.toBeNull();
    expect(rows[4].textContent).not.toContain("fresh");

    // Send disabled while picks.length === 0.
    const sendBtn = app.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    // Select 3 non-primary models (opus 5.5, sonnet 5.5, gemini 4 carbon) + primary model (gpt 5.4, no prior history).
    clickButton(app, /opus 5\.5/i);
    clickButton(app, /sonnet 5\.5/i);
    clickButton(app, /gemini 4 carbon/i);
    clickButton(app, /gpt 5\.4/i);

    // Assigned unmapped model receives a disjoint guest persona & inline effort select.
    const carbonRow = rows.find((r) => r.textContent?.includes("gemini 4 carbon"))!;
    const carbonPersona = carbonRow.querySelector(".aside-model-persona")?.textContent ?? "";
    expect(isAsideGuestName(carbonPersona)).toBe(true);
    const effortSelect = app.getByLabelText(
      "Reasoning effort for gemini 4 carbon",
    ) as HTMLSelectElement;
    fireEvent.change(effortSelect, { target: { value: "high" } });
    // Changing effort must NOT toggle the model off.
    expect(carbonRow.classList.contains("selected")).toBe(true);

    // 2nd sub-line ("↳ continues ...") appears ONLY for models with priorHintsByModel (3 of 4 selected).
    expect(popup.querySelectorAll(".aside-model-continues")).toHaveLength(3);
    const allenRow = rows.find((r) => r.textContent?.includes("gpt 5.4"))!;
    expect(allenRow.querySelector(".aside-model-sub")).toBeNull();

    // Dismiss carryForward strictly for opus 5.5 (first dismiss button).
    const dismissBtns = app.getAllByRole("button", { name: "Start fresh instead of continuing" });
    expect(dismissBtns).toHaveLength(3);
    fireEvent.click(dismissBtns[0]);
    expect(popup.querySelectorAll(".aside-model-continues")).toHaveLength(2);

    // Type question into main bottom composer and send.
    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    expect(textarea.placeholder).toBe("Ask aside about this message...");
    fireEvent.change(textarea, { target: { value: "Check deadlock risk?" } });
    expect(sendBtn.disabled).toBe(false);

    fireEvent.click(sendBtn);

    const sentReq = app.sock.frames("aside_send").at(-1)!;
    expect(sentReq).toMatchObject({
      type: "aside_send",
      parentWorkspaceId: "w1",
      anchorMessageId: "m1",
      content: "Check deadlock risk?",
    });
    expect(sentReq.advisors).toEqual([
      expect.objectContaining({ name: "Perseus", model: "claude-opus-5-5", carryForward: false }),
      expect.objectContaining({ name: "Laffey", model: "claude-sonnet-5-5", carryForward: true }),
      expect.objectContaining({
        name: "Denia",
        model: "gemini-4-carbon",
        avatar: "avatars/Denia.jpg",
        effort: "high",
        carryForward: true,
      }),
      expect.objectContaining({
        name: "Allen",
        model: "openai-codex/gpt-5.4",
        carryForward: true,
      }),
    ]);

    const createdAside = workspace("aside-1", {
      agents: [
        adv("adv1", "Perseus", { avatar: "avatars/Perseus.jpg", model: "claude-opus-5-5" }),
        adv("adv2", "Laffey", { avatar: "avatars/Laffey.jpg", model: "claude-sonnet-5-5" }),
        adv("adv3", "Ayanami", { avatar: "avatars/Ayanami.jpg", model: "gemini-4-carbon" }),
        presetAgent("adv4", "Shorekeeper", "antigravity-acp/gemini-3-pro"),
      ],
      aside: makeAsideInfo("w1", "m1", { advisoryReadOnly: true }),
    });
    await act(async () => {
      app.recv({ type: "aside_created", aside: createdAside });
      app.recv({
        type: "aside_result",
        requestId: sentReq.requestId,
        ok: true,
        asideId: "aside-1",
      });
      await Promise.resolve();
    });

    // Draft transitions seamlessly to live scope; model list closes; message accent clears; AsideCard mounts.
    expect(app.container.querySelector(".aside-model-popup")).toBeNull();
    expect(
      app.container.querySelector("#msg-m1")?.classList.contains("message-aside-anchored"),
    ).toBe(false);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.container.querySelector(".aside-card")).not.toBeNull();
    expect(textarea.value).toBe("");
  });

  it("renders unified stream with start-order pinning, English dividers, >4 turn fold, quiet capability note, and collapsed row", () => {
    const perseus = adv("adv1", "Perseus", { model: "claude-opus-5-5", color: "#C0C0C0" });
    const laffey = adv("adv2", "Laffey", { model: "claude-sonnet-5-5", color: "#D8A0D8" });
    const shorekeeper = adv("adv3", "Shorekeeper", {
      model: "antigravity-acp/gemini-3-pro",
      color: "#7DD3FC",
    });
    const { app } = bootAnchoredAside({
      agents: [perseus, laffey, shorekeeper],
      messages: [
        dMsg("d-parallel", 100, {
          kind: "parallel",
          advisorNames: ["Perseus", "Laffey"],
          advisorIds: ["adv1", "adv2"],
        }),
        // Fanout group 1: B replies before A in raw array, must pin A then B.
        uMsg("u1-a", "Review mutex?", 110, { aside: { fanout: "f1", index: 0, included: [] } }),
        uMsg("u1-b", "Review mutex?", 111, { aside: { fanout: "f1", index: 1, included: [] } }),
        rMsg("r1-b", "adv2", "Laffey reply first in time", 115, { replyTo: "u1-b" }),
        rMsg("r1-a", "adv1", "Perseus reply second in time", 120, { replyTo: "u1-a" }),
        dMsg("d-joined", 130, {
          kind: "joined",
          advisorNames: ["Shorekeeper"],
          advisorIds: ["adv3"],
          priorCount: 3,
        }),
        // 3 more turns -> total 6 non-divider turns -> 2 folded behind "▸ 2 earlier turns".
        uMsg("u2", "Follow up 1", 140),
        rMsg("r2", "adv3", "Shorekeeper 1", 150, { replyTo: "u2" }),
        uMsg("u3", "Follow up 2", 160),
      ],
      asideOverrides: { advisoryReadOnly: true, turnCount: 6, latestPreview: "Follow up 2" },
    });

    const card = app.container.querySelector(".aside-card")!;
    expect(card).not.toBeNull();
    expect(card.querySelector(".aside-card-label")?.textContent).toBe("Aside");

    // Quiet capability text with amber advisory class and descriptive English tooltip.
    const cap = card.querySelector(".aside-capability.advisory")!;
    expect(cap).not.toBeNull();
    expect(cap.textContent).toBe("· no file edits");
    expect(cap.getAttribute("title")).toContain("Advisory read-only");
    expect(card.querySelector(".aside-ro-badge")).toBeNull();
    expect(card.querySelector(".aside-invite-btn")).toBeNull();

    // >4 turns folded quietly behind "▸ 2 earlier turns".
    const foldToggle = app.getByRole("button", { name: "▸ 2 earlier turns" });
    expect(foldToggle).not.toBeNull();
    fireEvent.click(foldToggle);

    expect(card.textContent).toContain("Perseus · Laffey · blind parallel");
    expect(card.textContent).toContain("Shorekeeper joined · read 3 above");

    const turnAuthors = [
      ...card.querySelectorAll(".aside-turn-author, .aside-advisor-trigger"),
    ].map((el) => el.textContent);
    expect(turnAuthors).toEqual(["You", "Perseus", "Laffey", "You", "Shorekeeper", "You"]);

    // Collapse into single rounded row and expand again — purely local, so
    // no aside_set_collapsed frame is ever sent.
    clickButton(app, "Collapse");
    const collapsedRow = app.container.querySelector(".aside-collapsed")!;
    expect(collapsedRow).not.toBeNull();
    expect(collapsedRow.textContent).toContain("Aside · 6 turns · Follow up 2");
    expect(app.sock.frames("aside_set_collapsed")).toEqual([]);

    clickButton(app, "Expand");
    expect(app.container.querySelector(".aside-card")).not.toBeNull();
    expect(app.sock.frames("aside_set_collapsed")).toEqual([]);
  });

  it("manages fused composer scope, draft stashing, explicit exits, and bundled quote chips", () => {
    const perseus = adv("adv1", "Perseus", { model: "claude-opus-5-5", color: "#C0C0C0" });
    const laffey = adv("adv2", "Laffey", { model: "claude-sonnet-5-5", color: "#D8A0D8" });
    const { app } = bootAnchoredAside({
      agents: [perseus, laffey],
      messages: [
        uMsg("u1", "Check?", 100),
        rMsg("r1", "adv1", "Perseus full answer", 110, { replyTo: "u1" }),
        rMsg("r2", "adv2", "Laffey full answer", 120, { replyTo: "u1" }),
      ],
      asideOverrides: { turnCount: 3, latestPreview: "Laffey full answer" },
    });

    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: "Main draft text" } });

    // Click non-interactive surface of AsideCard -> enters aside scope, stashes main draft.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(textarea.value).toBe("");
    // Chips show shortModel labels.
    expect(
      [...app.container.querySelectorAll(".aside-scope-chip-name")].map((el) => el.textContent),
    ).toEqual(["opus 5.5", "sonnet 5.5"]);

    // Clicking ↳ jumps to anchored message and highlights it.
    clickButton(app, "Jump to anchored message");
    expect(app.container.querySelector("#msg-m1")?.classList.contains("message-highlight")).toBe(
      true,
    );

    fireEvent.change(textarea, { target: { value: "Aside draft text" } });

    // Escape exits scope and restores main draft.
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
    expect(textarea.value).toBe("Main draft text");

    // Re-enter scope -> aside draft is restored.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    expect(textarea.value).toBe("Aside draft text");

    // ✕ exits scope and restores main draft.
    clickButton(app, "Exit aside");
    expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
    expect(textarea.value).toBe("Main draft text");

    // Re-enter scope, then click Collapse -> exits scope and collapses locally.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    clickButton(app, "Collapse");
    expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
    expect(textarea.value).toBe("Main draft text");
    expect(app.container.querySelector(".aside-collapsed")).not.toBeNull();
    clickButton(app, "Expand");

    // Click Quote all -> populates bundled quote strip with removable advisor chips and exits scope.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    clickButton(app, "Quote all");
    expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
    expect(app.container.querySelector(".quote-bar-bundle")).not.toBeNull();
    expect(app.container.querySelector(".quote-bundle-label")?.textContent).toBe(
      "↩ Quoted from aside",
    );
    expect(app.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(2);
    expect(textarea.value).toBe("Main draft text");

    // Remove Perseus chip, then send -> quote carries remaining Laffey source + asideId + anchorMessageId.
    clickButton(app, "Remove Perseus from quote");
    expect(app.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(1);
    clickButton(app, "Send");

    const sendFrame = app.sock.frames("send_message").at(-1)!;
    expect(sendFrame).toMatchObject({
      workspaceId: "w1",
      content: "Main draft text",
      quote: {
        asideId: "aside-1",
        anchorMessageId: "m1",
        sources: [expect.objectContaining({ agentName: "Laffey", messageId: "r2" })],
      },
    });
  });

  it("guards promote while streaming, opens symmetrical hand-off dialog with unboxed warning, freezes aside, and shows AgentsPanel handoff chip", async () => {
    const allen = adv("a1", "Allen", { state: "working", busy: true });
    const perseus = adv("adv1", "Perseus", {
      model: "claude-opus-5-5",
      color: "#C0C0C0",
      context: { tokens: 42_000, window: 1_000_000 },
    });
    const { app, aside: asideStreaming } = bootAnchoredAside({
      parentAgents: [allen],
      parentFields: { name: "fix/ws-reconnect-lock" },
      agents: [{ ...perseus, busy: true, state: "working", lastStreamAt: 200 }],
      messages: [
        uMsg("u1", "Inspect lock", 100),
        rMsg("r1", "adv1", "Partial...", 110, { replyTo: "u1", status: "streaming" }),
      ],
      asideOverrides: { turnCount: 1, latestPreview: "Partial..." },
    });

    // While Perseus is streaming, advisor menu disables "Hand off to Perseus…".
    clickButton(app, "Perseus");
    const promoteDisabled = app.getByRole("menuitem", {
      name: "Hand off to Perseus…",
    }) as HTMLButtonElement;
    expect(promoteDisabled.disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });

    // Finish Perseus reply via message_done + agent_idle.
    app.recv({
      type: "message_done",
      workspaceId: "aside-1",
      messageId: "r1",
      status: "done",
      content: "Final recommendation",
    });
    app.recv({ type: "agent_idle", workspaceId: "aside-1", agentId: "adv1" });
    app.recv({ type: "agent_state", workspaceId: "aside-1", agentId: "adv1", state: "idle" });
    const finalAside = (agents: typeof asideStreaming.agents, aside: AsideInfo) => ({
      ...asideStreaming,
      agents,
      messages: [
        asideStreaming.messages[0],
        rMsg("r1", "adv1", "Final recommendation", 110, { replyTo: "u1" }),
      ],
      aside,
    });
    // The server broadcasts the authoritative summary on aside idle.
    app.recv({
      type: "workspace_updated",
      workspace: finalAside(
        asideStreaming.agents.map((a) => ({
          ...a,
          busy: false,
          state: "idle" as const,
          lastStreamAt: undefined,
        })),
        makeAsideInfo("w1", "m1", { turnCount: 2, latestPreview: "Final recommendation" }),
      ),
    });

    clickButton(app, "More actions for Perseus");
    const menuItems = [...app.container.querySelectorAll(".aside-advisor-menu-item")].map(
      (el) => el.textContent,
    );
    expect(menuItems).toEqual(["Quote this reply", "Copy", "Hand off to Perseus…"]);
    const promoteEnabled = app.getByRole("menuitem", {
      name: "Hand off to Perseus…",
    }) as HTMLButtonElement;
    expect(promoteEnabled.disabled).toBe(false);
    fireEvent.click(promoteEnabled);

    const dialog = app.getByRole("dialog");
    expect(dialog.textContent).toContain("Hand off to Perseus");
    expect(dialog.querySelector(".ap-agent.aside-promote-agent")).not.toBeNull();
    expect(dialog.querySelector(".aside-promote-preview")).toBeNull();
    expect(dialog.querySelector(".aside-promote-tag")).toBeNull();
    expect(dialog.querySelector(".ap-context-bar")).not.toBeNull();
    expect(dialog.textContent).toContain(
      "Joins fix/ws-reconnect-lock with write access in the same worktree, carrying this aside's 2 turns. The aside stays read-only.",
    );
    expect(dialog.textContent).toContain("Allen is editing — this adds a second writer.");

    clickButton(app, "Hand off");
    const promoteReq = app.sock.frames("aside_promote").at(-1)!;
    expect(promoteReq).toEqual({
      type: "aside_promote",
      asideId: "aside-1",
      agentId: "adv1",
      requestId: promoteReq.requestId,
    });

    await act(async () => {
      receive(app.sock, {
        type: "aside_result",
        requestId: promoteReq.requestId,
        ok: true,
        asideId: "aside-1",
        newAgentId: "a2",
        newAgentName: "Perseus",
      });
      receive(app.sock, {
        type: "workspace_updated",
        workspace: finalAside(
          [perseus],
          makeAsideInfo("w1", "m1", {
            turnCount: 2,
            latestPreview: "Final recommendation",
            promoted: {
              agentId: "a2",
              agentName: "Perseus",
              agentAvatar: "avatars/Perseus.jpg",
              agentColor: "#C0C0C0",
              promotedAt: 300,
            },
          }),
        ),
      });
      await Promise.resolve();
    });

    // Promoted is the dynamic default: the mounted card adopts it and
    // collapses, matching a fresh snapshot of a promoted aside.
    expect(app.container.querySelector(".aside-collapsed")?.textContent).toContain(
      "Handed off to Perseus",
    );

    // AgentsPanel shows quiet handoff chip on promoted agent.
    const promotedAgent = adv("a2", "Perseus", {
      isDefault: false,
      handoff: { asideId: "aside-1", text: "...", turnCount: 2 },
    });
    const panelView = render(
      <AgentsPanel
        sessions={[
          workspace("w1", { name: "fix/ws-reconnect-lock", agents: [allen, promotedAgent] }),
        ]}
        project={undefined}
        activeWsId="w1"
        connected
        models={[]}
        actions={agentsActions({}, () => () => {})}
      />,
    );
    const chip = panelView.container.querySelector(".ap-handoff-chip")!;
    expect(chip.textContent).toBe("Aside seed · 2 turns");
    expect(chip.getAttribute("title")).toBe("Seeded from aside hand-off");
  });

  it("jumps to the quoted aside reply and expands a collapsed aside on ForwardReference click", () => {
    const perseus = adv("adv1", "Perseus");
    const ayanami = adv("adv2", "Ayanami");
    const { app } = bootAnchoredAside({
      agents: [perseus, ayanami],
      messagesLoaded: false,
      asideOverrides: {
        turnCount: 2,
        latestPreview: "Perseus advice",
        promoted: {
          agentId: "a2",
          agentName: "Perseus",
          agentAvatar: "avatars/Perseus.jpg",
          promotedAt: 100,
        },
      },
      history: [
        rMsg("m1", "a1", "Anchor message", 50),
        uMsg("m2", "Apply Perseus advice", 200, {
          forwardRef: {
            messageId: "r1",
            workspaceId: "aside-1",
            asideId: "aside-1",
            anchorMessageId: "m1",
            sources: [
              { agentName: "Perseus", agentAvatar: "avatars/Perseus.jpg", messageId: "r1" },
              { agentName: "Ayanami", agentAvatar: "avatars/Ayanami.jpg", messageId: "r2" },
            ],
            fromAgent: "Perseus",
            fromAvatar: "avatars/Perseus.jpg",
            preview: "Perseus: Perseus advice",
          },
        }),
      ],
    });

    expect(app.container.querySelector(".aside-collapsed")).not.toBeNull();
    const forwardBtn = app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!;
    expect(forwardBtn.querySelector(".forward-ref-kind")?.textContent).toBe("Aside");
    expect(forwardBtn.querySelector(".forward-ref-names")?.textContent).toBe("Perseus, Ayanami");
    expect(forwardBtn.textContent).not.toContain("·");
    expect(forwardBtn.getAttribute("aria-label")).toContain(
      "Jump to quoted message from Aside: Perseus, Ayanami:",
    );
    expect(forwardBtn.getAttribute("title")).toBe("Jump to quoted aside reply");
    fireEvent.click(forwardBtn);

    expect(app.sock.frames("aside_set_collapsed")).toEqual([]);
    expect(app.container.querySelector(".aside-card")).not.toBeNull();
    expect(app.container.querySelector(".aside-collapsed")).toBeNull();
    expect(app.sock.frames("load_messages").some((f) => f.workspaceId === "aside-1")).toBe(true);
    // The unloaded aside is requested exactly once across the jump, the
    // force-expand, and the opened card.
    expect(asideLoads(app.sock)).toHaveLength(1);
    // The jump has not settled yet: the aside history is still loading, so
    // neither the anchor nor a reply is highlighted.
    expectNotHighlighted(app, "m1");
    expect(asideReplyEl(app, "r1")).toBeNull();

    app.recv({
      type: "workspace_messages",
      workspaceId: "aside-1",
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Perseus advice", 110, { replyTo: "u1" }),
        rMsg("r2", "adv2", "Ayanami advice", 120, { replyTo: "u1" }),
      ],
      hasMore: false,
    });

    const reply = asideReplyEl(app, "r1")!;
    expect(reply).not.toBeNull();
    expect(reply.classList.contains("message-highlight")).toBe(true);
    expect(reply.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(reply);
    expectNotHighlighted(app, "m1");
  });

  it("mounted aside card adopts the archived default, matches a fresh snapshot, and Expand reloads it", () => {
    const perseus = adv("adv1", "Perseus", { model: "claude-opus-5-5" });
    const laffey = adv("adv2", "Laffey", { model: "claude-sonnet-5-5" });
    const asideInfoFields = {
      turnCount: 3,
      latestPreview: "Laffey take",
      lastReplyByAdvisor: {
        Perseus: lastReply("r1", "adv1", "Perseus", "claude-opus-5-5", 110, "Perseus take"),
        Laffey: lastReply("r2", "adv2", "Laffey", "claude-sonnet-5-5", 120, "Laffey take"),
      },
    };
    const { app, parent } = bootAnchoredAside({
      agents: [perseus, laffey],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
        rMsg("r2", "adv2", "Laffey take", 120, { replyTo: "u1" }),
      ],
      asideOverrides: asideInfoFields,
    });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
    expect(asideLoads(app.sock)).toEqual([]);

    // No explicit collapse choice was made: the archived default takes over.
    app.recv({ type: "workspace_archived", workspaceId: "aside-1", archivedAt: 200 });
    const collapsed = app.container.querySelector('.aside-collapsed[data-aside-id="aside-1"]')!;
    expect(collapsed).not.toBeNull();
    expect(app.getByRole("button", { name: "Expand" })).not.toBeNull();
    expect(collapsed.querySelector(".aside-quote-bundle-btn")?.textContent).toBe("Quote all");
    const liveCollapsedText = collapsed.textContent;

    // Live collapsed Quote all loads both chips without expanding.
    fireEvent.click(collapsed.querySelector(".aside-quote-bundle-btn")!);
    expect(app.container.querySelector('.aside-collapsed[data-aside-id="aside-1"]')).not.toBeNull();
    const liveQuoteChips = [...app.container.querySelectorAll(".quote-bundle-chip")].map((el) =>
      el.textContent?.trim(),
    );
    expect(liveQuoteChips).toEqual([
      expect.stringContaining("Perseus"),
      expect.stringContaining("Laffey"),
    ]);

    clickButton(app, "Expand");
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
    expect(asideLoads(app.sock)).toHaveLength(1);

    // The explicit Expand choice now survives a later archived default.
    app.recv({ type: "workspace_archived", workspaceId: "aside-1", archivedAt: 300 });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();

    resetProjectApp();
    setupProjectApp();
    const snapshotAside = workspace("aside-1", {
      agents: [perseus, laffey],
      archivedAt: 200,
      messagesLoaded: false,
      aside: makeAsideInfo("w1", "m1", asideInfoFields),
    });
    const snapApp = bootProjectApp([parent], [], "w1", { asides: [snapshotAside] });
    snapApp.history("w1", [rMsg("m1", "a1", "Anchor", 50)]);
    const snapCollapsed = snapApp.container.querySelector(
      '.aside-collapsed[data-aside-id="aside-1"]',
    )!;
    expect(snapCollapsed?.textContent).toBe(liveCollapsedText);
    expect(snapCollapsed.querySelector(".aside-quote-bundle-btn")?.textContent).toBe("Quote all");
    fireEvent.click(snapCollapsed.querySelector(".aside-quote-bundle-btn")!);
    const snapQuoteChips = [...snapApp.container.querySelectorAll(".quote-bundle-chip")].map((el) =>
      el.textContent?.trim(),
    );
    expect(snapQuoteChips).toEqual(liveQuoteChips);
  });

  it("renders identical aside card and dividers across live frames vs fresh init + workspace_messages snapshot", () => {
    const allen = adv("a1", "Allen");
    const perseus = adv("adv1", "Perseus");
    const laffey = adv("adv2", "Laffey");
    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });
    const anchor = rMsg("m1", "a1", "Anchor", 50);

    // Live session A
    const liveApp = bootProjectApp([parent], [], "w1");
    liveApp.history("w1", [anchor]);
    const initialAside = workspace("aside-1", {
      agents: [perseus, laffey],
      aside: makeAsideInfo("w1", "m1"),
    });
    const dividerMsg = dMsg("d1", 100, {
      kind: "parallel",
      advisorNames: ["Perseus", "Laffey"],
      advisorIds: ["adv1", "adv2"],
    });
    const u1a = uMsg("u1a", "Review", 110, { aside: { fanout: "f1", index: 0, included: [] } });
    const u1b = uMsg("u1b", "Review", 111, { aside: { fanout: "f1", index: 1, included: [] } });
    const r1a = rMsg("r1a", "adv1", "", 120, { replyTo: "u1a", status: "streaming" });
    const r1b = rMsg("r1b", "adv2", "", 121, { replyTo: "u1b", status: "streaming" });
    liveApp.recv({ type: "aside_created", aside: initialAside });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: dividerMsg });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: u1a });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: u1b });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: r1b });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: r1a });
    const streamTurn = (messageId: string, content: string) =>
      liveApp.recv({
        type: "stream_event",
        workspaceId: "aside-1",
        messageId,
        event: { kind: "text_delta", content },
      });
    const doneTurn = (messageId: string, content: string) =>
      liveApp.recv({
        type: "message_done",
        workspaceId: "aside-1",
        messageId,
        status: "done",
        content,
      });
    streamTurn("r1a", "Perseus answer");
    streamTurn("r1b", "Laffey answer");
    doneTurn("r1b", "Laffey answer");
    doneTurn("r1a", "Perseus answer");

    const liveCardText = liveApp.container.querySelector(".aside-card")?.textContent;
    const liveAuthors = cardAuthors(liveApp.container);

    resetProjectApp();
    setupProjectApp();

    // Fresh reconnect session B via init + workspace_messages.asides
    const snapshotAside = {
      ...initialAside,
      aside: makeAsideInfo("w1", "m1", { turnCount: 3, latestPreview: "Perseus answer" }),
    };
    const snapApp = bootProjectApp([parent], [], "w1", { asides: [snapshotAside] });
    deliverRootPage(snapApp.recv, [anchor], {
      asides: [
        asidePageFrame([
          dividerMsg,
          u1a,
          u1b,
          { ...r1b, status: "done", content: "Laffey answer" },
          { ...r1a, status: "done", content: "Perseus answer" },
        ]),
      ],
    });

    const snapCardText = snapApp.container.querySelector(".aside-card")?.textContent;
    const snapAuthors = cardAuthors(snapApp.container);

    expect(snapAuthors).toEqual(["You", "Perseus", "Laffey"]);
    expect(snapAuthors).toEqual(liveAuthors);
    expect(snapCardText).toBe(liveCardText);
  });

  it("paginates older aside messages when hasMore is true and bundles both on-page and off-page advisors", () => {
    const perseus = adv("adv1", "Perseus", { color: "#C0C0C0" });
    const laffey = adv("adv2", "Laffey", { color: "#D8A0D8" });
    // Perseus's latest reply (r-old) fell outside the newest loaded page and exists only in lastReplyByAdvisor.
    const { app } = bootAnchoredAside({
      agents: [perseus, laffey],
      hasMore: true,
      messages: [
        uMsg("u1", "Turn 1", 200),
        rMsg("r1", "adv2", "Laffey turn 1", 210, { replyTo: "u1" }),
        uMsg("u2", "Turn 2", 220),
        rMsg("r2", "adv2", "Laffey turn 2", 230, { replyTo: "u2" }),
        uMsg("u3", "Turn 3", 240),
        rMsg("r3", "adv2", "Laffey latest on-page", 250, { replyTo: "u3" }),
      ],
      asideOverrides: {
        turnCount: 10,
        latestPreview: "Laffey latest on-page",
        lastReplyByAdvisor: {
          Perseus: lastReply(
            "r-old",
            "adv1",
            "Perseus",
            "claude-opus-5-5",
            100,
            "Perseus off-page conclusion",
          ),
          Laffey: lastReply(
            "r3",
            "adv2",
            "Laffey",
            "claude-sonnet-5-5",
            250,
            "Laffey latest on-page",
          ),
        },
      },
    });

    // Fold label reflects total older turns (10 - 4 visible = 6) rather than just 2 loaded older turns.
    const foldToggle = app.getByRole("button", { name: "▸ 6 earlier turns" });
    fireEvent.click(foldToggle);

    const loadOlderBtn = app.getByRole("button", {
      name: "Load earlier turns",
    }) as HTMLButtonElement;
    expect(loadOlderBtn.disabled).toBe(false);
    fireEvent.click(loadOlderBtn);

    expect(app.sock.frames("load_messages").at(-1)).toMatchObject({
      type: "load_messages",
      workspaceId: "aside-1",
      before: 200,
      limit: 200,
    });
    // ClientStore sets loadingOlder: true while request is in flight.
    expect((app.getByRole("button", { name: "Loading…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // Clicking Quote all includes BOTH Perseus (from lastReplyByAdvisor) and Laffey (from messages).
    clickButton(app, "Quote all");
    const chips = [...app.container.querySelectorAll(".quote-bundle-chip")].map(
      (el) => el.textContent,
    );
    expect(chips).toHaveLength(2);
    expect(chips.some((t) => t?.includes("Perseus"))).toBe(true);
    expect(chips.some((t) => t?.includes("Laffey"))).toBe(true);

    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: "Apply both conclusions" } });
    clickButton(app, "Send");
    const sendFrame = app.sock.frames("send_message").at(-1)!;
    expect(sendFrame.quote).toMatchObject({
      asideId: "aside-1",
      sources: [
        expect.objectContaining({
          agentId: "adv1",
          agentName: "Perseus",
          messageId: "r-old",
          content: "Perseus off-page conclusion",
        }),
        expect.objectContaining({
          agentId: "adv2",
          agentName: "Laffey",
          messageId: "r3",
          content: "Laffey latest on-page",
        }),
      ],
    });
  });

  it("caps non-primary advisors at 3 per aside (0/1 primary still allowed) with a dedicated-session nudge", () => {
    const allenOnCarbon = presetAgent("a1", "Allen", "gemini-4-carbon");
    const { app } = bootAnchoredAside({
      parentAgents: [allenOnCarbon],
      bootFields: { config: asideTestConfig(extraGuestModels, true) },
      history: [rMsg("m1", "a1", "Anchor", 100)],
      noAside: true,
    });

    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    const popup = app.container.querySelector(".aside-model-popup")!;

    const rows = [...popup.querySelectorAll(".aside-model-row")];
    const carbonRow = rows.find((r) => r.textContent?.includes("gemini 4 carbon"))!;
    expect(carbonRow.textContent).toContain("Allen");
    expect(carbonRow.textContent).toContain("(fresh)");
    expect(rows.filter((r) => r.textContent?.includes("Allen"))).toHaveLength(1);

    clickButton(app, /gemini 4 hydrogen/i);
    clickButton(app, /gemini 4 oxygen/i);
    clickButton(app, /gemini 4 nitrogen/i);

    expect(popup.querySelector(".aside-model-limit")?.textContent).toContain("3 guests");
    const heliumBtn = app.getByRole("button", { name: /gemini 4 helium/i }) as HTMLButtonElement;
    expect(heliumBtn.disabled).toBe(true);
    const opusBtn = app.getByRole("button", { name: /opus 5\.5/i }) as HTMLButtonElement;
    expect(opusBtn.disabled).toBe(true);
    // Primary/lead model (Allen on gemini-4-carbon) remains selectable in its 0/1 seat.
    const carbonBtn = app.getByRole("button", { name: /gemini 4 carbon/i }) as HTMLButtonElement;
    expect(carbonBtn.disabled).toBe(false);
    clickButton(app, /gemini 4 carbon/i);
    expect(popup.querySelector(".aside-model-limit")?.textContent).toContain("4 advisors");
  });

  it("keeps draft aside Send disabled with zero picks even when typing @mention, and shows participant-only @ popup with (fork) modifier", () => {
    const { app } = bootAnchoredAside({
      parentAgents: [allenForkable()],
      history: [rMsg("m1", "a1", "Anchor", 50)],
      noAside: true,
      bootFields: { config: asideTestConfig() },
    });

    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;

    // Zero picks: empty-draft copy does not advertise @mention, typing @ shows no popup, and Send stays disabled.
    expect(textarea.placeholder).toBe("Pick a model, then ask...");
    const sendBtn = app.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(sendBtn.title).toBe("Pick a model first");
    fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
    expect(app.container.querySelector(".mention-popup:not(.aside-model-popup)")).toBeNull();
    fireEvent.change(textarea, { target: { value: "@Perseus review this", selectionStart: 20 } });
    expect(sendBtn.disabled).toBe(true);

    // Pick Allen (forked) and a guest model (gemini 4 carbon -> guest persona):
    // @ popup lists ONLY those two participants, with (fork) on Allen and zero empty-circle/unseated rows.
    clickButton(app, "Add or remove models");
    clickButton(app, /gpt 5\.4/i);
    fireEvent.click(ctxToggle(app, "gpt 5.4")!);
    clickButton(app, /gemini 4 carbon/i);
    const carbonGuestName = personaOf(app, "gemini 4 carbon");
    expect(isAsideGuestName(carbonGuestName)).toBe(true);

    // Draft scope chip renders "(fork)" with no middot.
    expect(scopeChip(app, "gpt 5.4")?.querySelector(".aside-scope-chip-context")?.textContent).toBe(
      "(fork)",
    );

    fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
    const mentionPopup = app.container.querySelector(".mention-popup:not(.aside-model-popup)")!;
    expect(mentionPopup).not.toBeNull();
    const items = [...mentionPopup.querySelectorAll(".mention-item")];
    expect(items.map((el) => el.querySelector(".mention-name")?.textContent)).toEqual([
      "Allen",
      carbonGuestName,
    ]);
    expect(items[0].querySelector(".mention-context")?.textContent).toBe("(fork)");
    expect(items[1].querySelector(".mention-context")).toBeNull();
    expect(mentionPopup.querySelector(".aside-model-empty-circle")).toBeNull();
    expect(mentionPopup.textContent).not.toContain("·");

    // Selecting the forked participant inserts clean "@Allen " (never "(fork)").
    fireEvent.click(items[0]);
    expect(textarea.value).toBe("@Allen ");
  });

  it("joined picker rows edit effort via set_effort, invite selects the new chip, and turn headers show model effort", async () => {
    const denia = presetAgent("adv-c", "Denia", "gemini-4-carbon", { effort: "medium" });
    const { app, aside } = bootAnchoredAside({
      agents: [denia],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv-c", "Carbon take", 110, { replyTo: "u1" }),
      ],
      asideOverrides: { turnCount: 2, latestPreview: "Carbon take" },
      bootFields: { config: asideTestConfig() },
    });

    // Subtle model · effort next to the advisor name in the turn header.
    expect(app.container.querySelector(".aside-card")?.textContent).toContain("· medium");

    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    clickButton(app, "Add or remove models");
    const popup = app.container.querySelector(".aside-model-popup")!;
    expect(popup).not.toBeNull();

    // Joined row carries a real EffortSelect wired to set_effort on the aside.
    const effortSelect = popup.querySelector<HTMLSelectElement>(
      'select[aria-label="Reasoning effort for gemini 4 carbon"]',
    )!;
    expect(effortSelect).not.toBeNull();
    fireEvent.change(effortSelect, { target: { value: "high" } });
    expect(app.sock.frames("set_effort").at(-1)).toMatchObject({
      workspaceId: "aside-1",
      agentId: "adv-c",
      effort: "high",
    });

    // Live rows stage locally first; the invite is sent only on Add, then
    // the new advisor chip becomes selected.
    clickButton(app, /gemini 4 hydrogen/i);
    expect(app.sock.frames("aside_invite")).toEqual([]);
    const confirmAdd = popup.querySelector<HTMLButtonElement>(".aside-model-confirm-add")!;
    expect(confirmAdd.textContent).toMatch(/^Add \S+$/);
    expect(popup.querySelector(".aside-model-confirm-note")?.textContent).toBe(
      "Can't be removed once added",
    );
    fireEvent.click(confirmAdd);
    const inviteFrame = app.sock.frames("aside_invite").at(-1)!;
    expect(inviteFrame).toMatchObject({
      asideId: "aside-1",
      advisor: { model: "gemini-4-hydrogen" },
    });
    const invited = presetAgent("adv-new", "Indomitable", "gemini-4-hydrogen");
    await act(async () => {
      receive(app.sock, {
        type: "aside_result",
        requestId: inviteFrame.requestId,
        ok: true,
        asideId: "aside-1",
        newAgentId: "adv-new",
        newAgentName: "Indomitable",
      });
      app.recv({
        type: "workspace_updated",
        workspace: { ...aside, agents: [denia, invited] },
      });
      await Promise.resolve();
    });
    const pressed = app.container.querySelector('.aside-scope-chip[aria-pressed="true"]');
    expect(pressed?.textContent).toContain("gemini 4 hydrogen");
  });

  // --- A2 fork / live-staging / inviting-lock helpers ---
  type App = ReturnType<typeof bootProjectApp>;
  type AsideBootOpts = Parameters<typeof bootAnchoredAside>[0];
  type DraftCtx = ConstructorParameters<typeof ComposerDraftStore>[0];
  const reboot = () => (cleanup(), resetProjectApp(), setupProjectApp());
  const q = (app: App, sel: string) => app.container.querySelector(sel);
  const modelRow = (app: App, t: string) =>
    [...app.container.querySelectorAll(".aside-model-row")].find((r) => r.textContent?.includes(t));
  const ctxToggle = (app: App, t: string) =>
    modelRow(app, t)?.querySelector<HTMLButtonElement>(".aside-model-ctx-toggle") ?? null;
  const ctxLabel = (app: App, t: string) =>
    modelRow(app, t)?.querySelector(".aside-model-ctx-label")?.textContent;
  const scopeChip = (app: App, t: string) =>
    [...app.container.querySelectorAll(".aside-scope-chip")].find((c) =>
      c.textContent?.includes(t),
    );
  const personaOf = (app: App, t: string) =>
    modelRow(app, t)?.querySelector(".aside-model-persona")?.textContent as string;
  const addButton = (app: App) => q(app, ".aside-model-confirm-add") as HTMLButtonElement;
  const typeText = (app: App, v: string) =>
    fireEvent.change(q(app, "textarea.chat-input") as HTMLTextAreaElement, {
      target: { value: v },
    });
  const lastInvite = (app: App) => app.sock.frames("aside_invite").at(-1)!;
  type Invite = ReturnType<typeof lastInvite>;
  const settleInvite = async (a: App, inv: Invite, res: Record<string, unknown>) => {
    await act(async () => {
      receive(a.sock, { type: "aside_result", requestId: inv.requestId, ...res });
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
  };
  const draftCtx = (extra: Partial<DraftCtx> = {}): DraftCtx => ({
    workspaceId: "w1",
    selectedWsId: { current: "w1" },
    hasComposer: true,
    sealed: false,
    sendMessage: () => Promise.resolve("accepted"),
    cancelQueued: () => Promise.resolve({ kind: "refused" }),
    showError: () => {},
    setNotice: () => {},
    dismissSuggestions: () => {},
    ...extra,
  });
  const allenForkable = () => presetAgent("a1", "Allen", "openai-codex/gpt-5.4", { backend: "pi" });
  const LIVE_ANCHOR = { messageId: "m1", agentId: "a1", author: "Allen", content: "Anchor" };
  const bootLivePicker = (opts: AsideBootOpts = {}) => {
    const booted = bootAnchoredAside({
      parentAgents: [allenForkable()],
      history: [rMsg("m1", "a1", "Anchor", 50)],
      agents: [presetAgent("adv-c", "Denia", "gemini-4-carbon", { effort: "medium" })],
      messages: [uMsg("u1", "Review?", 100), rMsg("r1", "adv-c", "Take", 110, { replyTo: "u1" })],
      asideOverrides: {
        anchor: LIVE_ANCHOR,
        advisors: { "adv-c": { agentId: "adv-c", readOnlyEnforcement: "hard" } },
      },
      bootFields: { config: asideTestConfig(models, true) },
      ...opts,
    });
    fireEvent.click(q(booted.app, ".aside-card-body")!);
    clickButton(booted.app, "Add or remove models");
    return booted;
  };
  const bootDraftPicker = (opts: AsideBootOpts = {}) => {
    const { app } = bootAnchoredAside({
      history: [rMsg("m1", "a1", "Anchor", 100)],
      bootFields: { config: asideTestConfig(models, true) },
      ...opts,
      noAside: opts.noAside ?? (opts.asideId === undefined && !opts.extraAsides),
    });
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    return app;
  };

  it("draft fork toggle shows fresh/fork only for the anchored author, hides continues, sends fork context, and resolves the anchored author on a shared model", () => {
    const t = 1_700_000_000_000;
    const prior = lastReply("pr1", "a1", "Allen", "openai-codex/gpt-5.4", t, "Prior take");
    const app = bootDraftPicker({
      parentAgents: [
        allenForkable(),
        presetAgent("a2", "Perseus", "claude-opus-5-5", { backend: "codex" }),
      ],
      asideId: "aside-prior",
      anchorId: "m0",
      agents: [presetAgent("a1", "Allen", "openai-codex/gpt-5.4")],
      messages: [rMsg("pr1", "a1", "Prior take", t)],
      asideOverrides: { turnCount: 1, lastReplyByModel: { "openai-codex/gpt-5.4": prior } },
    });
    expect(modelRow(app, "gpt 5.4")?.textContent).toContain("(fresh)");
    expect(ctxToggle(app, "gpt 5.4")).toBeNull();
    clickButton(app, /gpt 5\.4/i);
    expect(modelRow(app, "gpt 5.4")?.querySelector(".aside-model-dot")).toBeNull();
    expect(ctxLabel(app, "gpt 5.4")).toBe("fresh");
    expect(
      modelRow(app, "gpt 5.4")?.querySelector(".aside-model-continues")?.textContent,
    ).toContain("continues");
    fireEvent.click(ctxToggle(app, "gpt 5.4")!);
    expect(ctxLabel(app, "gpt 5.4")).toBe("fork");
    expect(modelRow(app, "gpt 5.4")?.querySelector(".aside-model-continues")).toBeNull();
    clickButton(app, /opus 5\.5/i);
    expect(ctxToggle(app, "opus 5.5")).toBeNull();
    typeText(app, "Review the fork");
    clickButton(app, "Send");
    const advisors = app.sock.frames("aside_send").at(-1)!.advisors as Array<
      Record<string, unknown>
    >;
    expect(advisors.map((a) => a.contextMode)).toEqual(["fork", undefined]);

    reboot();
    const app2 = bootDraftPicker({
      parentAgents: [
        presetAgent("a2", "Laffey", "gemini-4-carbon", { backend: "codex" }),
        presetAgent("a1", "Allen", "gemini-4-carbon", { backend: "pi" }),
      ],
    });
    expect(personaOf(app2, "gemini 4 carbon")).toBe("Allen");
    clickButton(app2, /gemini 4 carbon/i);
    fireEvent.click(ctxToggle(app2, "gemini 4 carbon")!);
    expect(ctxLabel(app2, "gemini 4 carbon")).toBe("fork");
    typeText(app2, "Fork check");
    clickButton(app2, "Send");
    expect(
      (app2.sock.frames("aside_send").at(-1)!.advisors as Array<Record<string, unknown>>)[0],
    ).toMatchObject({ name: "Allen", contextMode: "fork" });

    // Escaped-bracket interrupted replies and /compact command rows must not offer Fork.
    for (const badAnchor of [
      rMsg("m1", "a1", "partial answer\n\n*\\[interrupted\\]*", 100),
      rMsg("m1", "a1", "", 100, { events: [{ kind: "compact", content: "Context compacted" }] }),
    ]) {
      reboot();
      const appBad = bootDraftPicker({
        parentAgents: [allenForkable()],
        history: [badAnchor],
      });
      clickButton(appBad, /gpt 5\.4/i);
      expect(ctxToggle(appBad, "gpt 5.4")).toBeNull();
    }
  });

  it("stale fork picks stay marked is-fork-stale in draft and live (incl. removed models) until switched to fresh", () => {
    for (const mode of ["draft", "live"] as const)
      for (const trigger of ["moved-on", "removed"] as const) {
        reboot();
        const allen = allenForkable();
        const app =
          mode === "draft" ? bootDraftPicker({ parentAgents: [allen] }) : bootLivePicker().app;
        clickButton(app, /gpt 5\.4/i);
        fireEvent.click(ctxToggle(app, "gpt 5.4")!);
        app.recv(
          trigger === "moved-on"
            ? {
                type: "agent_busy",
                workspaceId: "w1",
                agentId: allen.id,
                streamAt: Date.now(),
              }
            : {
                type: "models_update",
                models: models.filter((m) => m.id !== "openai-codex/gpt-5.4"),
              },
        );
        const stale = ctxToggle(app, "gpt 5.4")!;
        expect(stale.classList.contains("is-fork-stale")).toBe(true);
        fireEvent.click(stale);
        expect(ctxToggle(app, "gpt 5.4")).toBeNull();
        expect(modelRow(app, "gpt 5.4")?.classList.contains("selected")).toBe(true);
        if (mode === "draft")
          expect(scopeChip(app, "gpt 5.4")?.querySelector(".aside-scope-chip-context")).toBeNull();
        else expect(addButton(app).textContent).toBe("Add Allen");
      }
  });

  it("live staging: Cancel/Escape send nothing, external joins prune staged picks, and archived asides can still confirm Add", () => {
    const deniaBoot = bootLivePicker();
    const app = deniaBoot.app;
    clickButton(app, /gpt 5\.4/i);
    clickButton(app, /gemini 4 hydrogen/i);
    expect(app.sock.frames("aside_invite")).toEqual([]);
    fireEvent.click(q(app, ".aside-model-confirm-cancel") as HTMLButtonElement);
    expect(q(app, ".aside-model-confirm")).toBeNull();
    expect(modelRow(app, "gpt 5.4")?.classList.contains("selected")).toBe(false);
    clickButton(app, /gpt 5\.4/i);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(app.sock.frames("aside_invite")).toEqual([]);
    clickButton(app, "Add or remove models");
    clickButton(app, /gpt 5\.4/i);
    clickButton(app, /gemini 4 hydrogen/i);
    app.recv({
      type: "workspace_updated",
      workspace: {
        ...deniaBoot.aside,
        agents: [...deniaBoot.aside.agents, presetAgent("h", "Indomitable", "gemini-4-hydrogen")],
      },
    });
    expect(modelRow(app, "gemini 4 hydrogen")?.classList.contains("joined")).toBe(true);
    expect(addButton(app).textContent).toBe("Add Allen");
    app.recv({ type: "workspace_archived", workspaceId: "aside-1", archivedAt: 500 });
    expect(addButton(app).disabled).toBe(false);
    fireEvent.click(addButton(app));
    expect(lastInvite(app).advisor).toMatchObject({ model: "openai-codex/gpt-5.4" });
  });

  it("live Add invites sequentially, keeps a failed pick staged for retry, and locks joined fork provenance without a toggle", async () => {
    const perseus = presetAgent("adv-p", "Perseus", "claude-opus-5-5");
    const { app, aside } = bootLivePicker({
      parentAgents: [allenForkable()],
      agents: [perseus],
      messages: [uMsg("u1", "Review?", 100), rMsg("r1", "adv-p", "Take", 110, { replyTo: "u1" })],
      asideOverrides: {
        anchor: LIVE_ANCHOR,
        turnCount: 2,
        latestPreview: "Take",
      },
    });
    clickButton(app, /gpt 5\.4/i);
    fireEvent.click(ctxToggle(app, "gpt 5.4")!);
    clickButton(app, /gemini 4 carbon/i);
    const carbonPersona = personaOf(app, "gemini 4 carbon");
    fireEvent.click(addButton(app));
    const firstInvite = lastInvite(app);
    expect(firstInvite.advisor).toMatchObject({
      model: "openai-codex/gpt-5.4",
      contextMode: "fork",
    });
    await settleInvite(app, firstInvite, { ok: true, asideId: "aside-1", newAgentId: "adv-allen" });
    const secondInvite = lastInvite(app);
    app.recv({
      type: "workspace_updated",
      workspace: {
        ...aside,
        agents: [perseus, presetAgent("x", "Allen", "openai-codex/gpt-5.4")],
        aside: makeAsideInfo("w1", "m1", {
          anchor: LIVE_ANCHOR,
          turnCount: 2,
          advisors: { x: { agentId: "x", readOnlyEnforcement: "hard", contextMode: "fork" } },
        }),
      },
    });
    expect(modelRow(app, "gpt 5.4")?.textContent).toContain("(fork)");
    expect(ctxToggle(app, "gpt 5.4")).toBeNull();
    await settleInvite(app, secondInvite, { ok: false, error: "Carbon rejected" });
    expect(modelRow(app, "gemini 4 carbon")?.classList.contains("selected")).toBe(true);
    expect(addButton(app).textContent).toBe(`Add ${carbonPersona}`);
    fireEvent.click(addButton(app));
    await settleInvite(app, lastInvite(app), { ok: true, asideId: "aside-1", newAgentId: "x" });
  });

  it("inviting lock disables staged controls, +, × and New session; blocks Escape/Collapse/quote/scope switches until settled; and force-clears a vanished aside", async () => {
    const otherAside = workspace("aside-2", {
      agents: [presetAgent("adv-o", "Shorekeeper", "antigravity-acp/gemini-3-pro")],
      messagesLoaded: true,
      messages: [rMsg("or1", "adv-o", "Take", 110)],
      aside: makeAsideInfo("w1", "m2", { turnCount: 2, latestPreview: "Take" }),
    });
    const { app } = bootLivePicker({
      parentAgents: [allenForkable()],
      agents: [
        presetAgent("adv-p", "Perseus", "claude-opus-5-5"),
        presetAgent("adv-h", "Denia", "gemini-4-hydrogen"),
      ],
      messages: [uMsg("u1", "Review?", 100), rMsg("r1", "adv-p", "Take", 110, { replyTo: "u1" })],
      extraAsides: [otherAside],
      asideOverrides: {
        anchor: LIVE_ANCHOR,
        turnCount: 2,
        latestPreview: "Take",
        advisors: { "adv-p": { agentId: "adv-p", readOnlyEnforcement: "hard" } },
      },
      bootFields: { config: asideTestConfig(extraGuestModels, true) },
      history: [
        rMsg("m1", "a1", "Anchor", 50),
        rMsg("m2", "a1", "Second", 60),
        rMsg("m3", "a1", "Draft", 70),
      ],
    });
    const btn = (sel: string) => q(app, sel) as HTMLButtonElement;
    clickButton(app, /gpt 5\.4/i);
    fireEvent.click(ctxToggle(app, "gpt 5.4")!);
    clickButton(app, /gemini 4 carbon/i);
    const limitBtn = () => btn(".aside-model-limit-action");
    fireEvent.click(addButton(app));
    const firstInvite = lastInvite(app);
    expect(firstInvite.advisor).toMatchObject({
      model: "openai-codex/gpt-5.4",
      contextMode: "fork",
    });
    const lockedEls = () => [
      modelRow(app, "gemini 4 carbon")?.querySelector(".aside-model-btn"),
      ctxToggle(app, "gpt 5.4"),
      q(app, 'select[aria-label="Reasoning effort for gemini 4 carbon"]'),
      btn(".aside-model-confirm-cancel"),
      btn(".aside-scope-add"),
      limitBtn(),
      btn(".aside-scope-close"),
    ];
    const scoped = (id: string) => q(app, `.aside-card[data-aside-id="${id}"].aside-card-scoped`);
    const assertHeld = () => {
      for (const el of lockedEls()) expect((el as HTMLButtonElement | null)?.disabled).toBe(true);
      expect([
        scoped("aside-1"),
        q(app, ".quote-bar, .quote-bar-bundle"),
        q(app, ".aside-model-popup"),
      ]).toEqual([expect.anything(), null, expect.anything()]);
    };
    assertHeld();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(btn('.aside-card[data-aside-id="aside-1"] .aside-collapse-btn'));
    fireEvent.click(btn('.aside-card[data-aside-id="aside-1"] .btn-quote'));
    fireEvent.click(q(app, '.aside-card[data-aside-id="aside-2"] .aside-card-body')!);
    fireEvent.click(btn("#msg-m3 .btn-aside"));
    assertHeld();
    await settleInvite(app, firstInvite, { ok: true, asideId: "aside-1", newAgentId: "adv-allen" });
    const secondInvite = lastInvite(app);
    assertHeld();
    await settleInvite(app, secondInvite, { ok: false, error: "Carbon rejected" });
    expect(modelRow(app, "gemini 4 carbon")?.classList.contains("selected")).toBe(true);
    expect(btn(".aside-scope-add").disabled).toBe(false);

    let asideExists = true;
    const store = new ComposerDraftStore(draftCtx({ hasAside: () => asideExists }));
    store.enterAsideScope("w1", "aside-1");
    store.setAsideInviting(true);
    asideExists = false;
    store.reconcileAsideScope();
    expect([store.getSnapshot().asideScope, store.isAsideInviting]).toEqual([null, false]);
  });

  it("fork toggle derives directly from Pi backend, idle state, and context-clear boundaries without forkableSessionId", () => {
    const app = bootDraftPicker({
      parentAgents: [
        presetAgent("a1", "Allen", "openai-codex/gpt-5.4", { backend: "pi", busy: true }),
      ],
      history: [rMsg("m1", "a1", "Anchor", 100)],
    });
    clickButton(app, /gpt 5\.4/i);
    expect(ctxToggle(app, "gpt 5.4")).toBeNull();
    app.recv({ type: "agent_idle", workspaceId: "w1", agentId: "a1" });
    expect(ctxToggle(app, "gpt 5.4")).not.toBeNull();
    const ctxMsg = { ...rMsg("c1", "a1", "Ctx", 200), localCommand: true };
    app.recv({ type: "new_message", workspaceId: "w1", message: ctxMsg });
    expect(ctxToggle(app, "gpt 5.4")).not.toBeNull();
    // Subsequent normal replies do not revoke forkability of earlier messages.
    app.recv({ type: "new_message", workspaceId: "w1", message: rMsg("r2", "a1", "Reply", 300) });
    expect(ctxToggle(app, "gpt 5.4")).not.toBeNull();
    // Context clear invalidates pre-clear messages.
    app.recv({
      type: "new_message",
      workspaceId: "w1",
      message: {
        id: "sys-clear",
        kind: "system",
        agentId: "a1",
        content: "A **Allen** context cleared",
        timestamp: 400,
        status: "done",
      },
    });
    expect(ctxToggle(app, "gpt 5.4")).toBeNull();
  });

  it("historical message fork enables toggle on an earlier clean reply and marks staged fork stale when author goes busy, switches backend, or clears context", () => {
    const allen = allenForkable();
    const history = [
      rMsg("m1", "a1", "Earlier clean reply", 100, { model: "openai-codex/gpt-5.4" }),
      uMsg("m2", "Follow-up", 200),
      rMsg("m3", "a1", "Later reply", 300, { model: "openai-codex/gpt-5.4" }),
    ];
    for (const frame of [
      { type: "agent_busy", workspaceId: "w1", agentId: "a1", streamAt: 400 },
      { type: "agent_updated", workspaceId: "w1", agent: { ...allen, backend: "codex" as const } },
      {
        type: "new_message",
        workspaceId: "w1",
        message: {
          id: "sys-clear",
          kind: "system",
          agentId: "a1",
          content: "A **Allen** context cleared",
          timestamp: 400,
          status: "done",
        },
      },
    ]) {
      reboot();
      const app = bootDraftPicker({ parentAgents: [allen], history });
      clickButton(app, /gpt 5\.4/i);
      expect(ctxLabel(app, "gpt 5.4")).toBe("fresh");
      fireEvent.click(ctxToggle(app, "gpt 5.4")!);
      expect(ctxLabel(app, "gpt 5.4")).toBe("fork");
      app.recv(frame);
      const stale = ctxToggle(app, "gpt 5.4")!;
      expect(stale.classList.contains("is-fork-stale")).toBe(true);
      expect(stale.getAttribute("aria-label")).toBe(
        "Fork is no longer available for this message — click to switch to fresh",
      );
      expect(stale.title).toBe(
        "Fork is no longer available for this message — click to switch to fresh",
      );
    }
  });

  it("caps non-primary models at 3 guests (allowing 0/1 primary) with tooltip and renders limit footer above confirm footer", () => {
    const customPresets: AgentPreset[] = [
      preset("Perseus", "#C0C0C0", "claude-opus-5-5"),
      preset("Laffey", "#D8A0D8", "claude-sonnet-5-5"),
      preset("Allen", "#8AB4F8", "openai-codex/gpt-5.4"),
      preset("Ayanami", "#A5B4FC", "k3.1-pro-highspeed"),
    ];
    const customModels: ModelOption[] = [
      modelOpt("claude-opus-5-5", "opus 5.5"),
      modelOpt("claude-sonnet-5-5", "sonnet 5.5"),
      modelOpt("openai-codex/gpt-5.4", "gpt 5.4", "codex"),
      modelOpt("gemini-4-neon", "gemini 4 neon"),
      modelOpt("k3.1-pro-highspeed", "k3.1 pro highspeed"),
      modelOpt("gemini-4-carbon", "gemini 4 carbon"),
      modelOpt("gemini-4-hydrogen", "gemini 4 hydrogen"),
      modelOpt("gemini-4-oxygen", "gemini 4 oxygen"),
    ];
    const { app } = bootLivePicker({
      parentAgents: [presetAgent("a1", "Ayanami", "gemini-4-neon")],
      agents: [
        adv("adv-sig", "Sigrika", { avatar: "avatars/Sigrika.jpg", model: "k3.1-pro-highspeed" }),
      ],
      messages: [uMsg("u1", "Review?", 100), rMsg("r1", "adv-sig", "Take", 110, { replyTo: "u1" })],
      asideOverrides: {
        anchor: { messageId: "m1", agentId: "a1", author: "Ayanami", content: "Anchor" },
        advisors: { "adv-sig": { agentId: "adv-sig", readOnlyEnforcement: "hard" } },
      },
      bootFields: {
        config: { ...asideTestConfig(customModels, true), presets: customPresets },
      },
    });
    clickButton(app, /gemini 4 carbon/i);
    clickButton(app, /gemini 4 hydrogen/i);
    expect([personaOf(app, "gemini 4 carbon"), personaOf(app, "gemini 4 hydrogen")].sort()).toEqual(
      ["Denia", "Indomitable"],
    );

    // Non-primary rows (presets & guests alike) are capped once 3 non-primary seats are filled.
    for (const label of ["gemini 4 oxygen", "gpt 5.4", "opus 5.5", "sonnet 5.5"]) {
      const cappedRow = modelRow(app, label)!;
      expect(cappedRow.classList.contains("advisor-capped")).toBe(true);
      const cappedMain = cappedRow.querySelector<HTMLElement>(".aside-model-main")!;
      const cappedBtn = cappedRow.querySelector<HTMLButtonElement>(".aside-model-btn")!;
      expect(cappedBtn.disabled).toBe(true);
      expect(cappedMain.title).toBe("Guest limit reached (3 max)");
    }
    // Primary parent model (Ayanami on gemini-4-neon) remains enabled for the 0/1 seat.
    const primaryRow = modelRow(app, "gemini 4 neon")!;
    expect(primaryRow.classList.contains("advisor-capped")).toBe(false);
    expect(primaryRow.querySelector<HTMLButtonElement>(".aside-model-btn")!.disabled).toBe(false);

    const limitFooter = q(app, ".aside-model-limit")!;
    const confirmFooter = q(app, ".aside-model-confirm")!;
    expect(limitFooter).not.toBeNull();
    expect(confirmFooter).not.toBeNull();
    expect(
      limitFooter.compareDocumentPosition(confirmFooter) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("joined effort select takes aside-model-effort styling and disables when archived or disconnected", () => {
    const bootJoined = () => {
      const { app } = bootAnchoredAside({
        agents: [presetAgent("adv-c", "Denia", "gemini-4-carbon", { effort: "medium" })],
        messages: [
          uMsg("u1", "Review?", 100),
          rMsg("r1", "adv-c", "Carbon take", 110, { replyTo: "u1" }),
        ],
        asideOverrides: { turnCount: 2, latestPreview: "Carbon take" },
        bootFields: { config: asideTestConfig() },
      });
      fireEvent.click(app.container.querySelector(".aside-card-body")!);
      fireEvent.click(app.container.querySelector<HTMLButtonElement>(".aside-scope-add")!);
      const select = app.container.querySelector<HTMLSelectElement>(
        'select[aria-label="Reasoning effort for gemini 4 carbon"]',
      )!;
      return { app, select };
    };

    const archived = bootJoined();
    expect(archived.select.classList.contains("aside-model-effort")).toBe(true);
    expect(archived.select.disabled).toBe(false);
    expect(
      archived.app.container.querySelector(".aside-model-row.joined .aside-model-effort-caret"),
    ).not.toBeNull();
    archived.app.recv({ type: "workspace_archived", workspaceId: "aside-1", archivedAt: 500 });
    expect(archived.select.disabled).toBe(true);

    resetProjectApp();
    setupProjectApp();
    const disconnected = bootJoined();
    expect(disconnected.select.disabled).toBe(false);
    act(() => disconnected.app.sock.drop());
    expect(disconnected.select.disabled).toBe(true);
  });

  it("advisor-limit CTA closes the picker and opens the create-workspace dialog", () => {
    const allen = adv("a1", "Allen", { avatar: "avatars/Allen.jpg", model: "gemini-4-carbon" });
    const { app } = bootAnchoredAside({
      parentAgents: [allen],
      bootFields: { config: asideTestConfig(extraGuestModels) },
      history: [rMsg("m1", "a1", "Anchor", 100)],
      noAside: true,
    });
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    clickButton(app, /gemini 4 hydrogen/i);
    clickButton(app, /gemini 4 oxygen/i);
    clickButton(app, /gemini 4 nitrogen/i);
    expect(app.container.querySelector(".aside-model-limit")).not.toBeNull();

    fireEvent.click(app.container.querySelector<HTMLButtonElement>(".aside-model-limit-action")!);
    expect(app.container.querySelector(".aside-model-popup")).toBeNull();
    expect(app.getByRole("button", { name: "Create session" })).not.toBeNull();
  });

  it("sealed projects still expand asides locally but hide invite and Hand off", () => {
    const perseus = adv("adv1", "Perseus", { model: "claude-opus-5-5" });
    const archivedAside = workspace("aside-2", {
      archivedAt: 123,
      agents: [perseus],
      messagesLoaded: true,
      messages: [
        uMsg("u2", "Old?", 100),
        rMsg("r2", "adv1", "Archived take", 110, { replyTo: "u2" }),
      ],
      aside: makeAsideInfo("w1", "m2", { turnCount: 2, latestPreview: "Archived take" }),
    });
    const { app } = bootAnchoredAside({
      parentFields: { projectLink: { projectId: "p1", role: "worker" } },
      agents: [perseus],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
      ],
      asideOverrides: { turnCount: 2, latestPreview: "Perseus take" },
      projects: [project("p1", { status: "sealed" })],
      extraAsides: [archivedAside],
      history: [rMsg("m1", "a1", "Anchor", 50), rMsg("m2", "a1", "Second anchor", 60)],
    });

    // Archived aside starts collapsed by the local default rule; expanding
    // it in a sealed project is local-only and sends no frame.
    const collapsed = app.container.querySelector('.aside-collapsed[data-aside-id="aside-2"]')!;
    expect(collapsed).not.toBeNull();
    clickButton(app, "Expand");
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-2"]')).not.toBeNull();
    expect(app.sock.frames("aside_set_collapsed")).toEqual([]);

    // Entering the live scope shows no + invite button while sealed.
    fireEvent.click(
      app.container.querySelector('.aside-card[data-aside-id="aside-1"] .aside-card-body')!,
    );
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.queryByRole("button", { name: "Add or remove models" })).toBeNull();
    fireEvent.keyDown(document.querySelector("textarea.chat-input")!, { key: "Escape" });

    // Hand off is absent from the advisor menu while sealed.
    fireEvent.click(
      app.container.querySelector('.aside-card[data-aside-id="aside-1"] .aside-advisor-trigger')!,
    );
    const items = [...app.container.querySelectorAll(".aside-advisor-menu-item")].map(
      (el) => el.textContent,
    );
    expect(items).not.toContain("Hand off to Perseus…");
    expect(app.sock.frames("aside_set_collapsed")).toEqual([]);
  });

  it("unfolds past the fold threshold to highlight a folded quoted reply", () => {
    const perseus = adv("adv1", "Perseus");
    const turn = (user: string, reply: string, ts: number) => [
      uMsg(user, `Question ${user}`, ts),
      rMsg(reply, "adv1", `Take ${reply}`, ts + 10, { replyTo: user }),
    ];
    const { app } = bootAnchoredAside({
      agents: [perseus],
      messages: [...turn("u1", "r1", 100), ...turn("u2", "r2", 200), ...turn("u3", "r3", 300)],
      asideOverrides: { turnCount: 6, latestPreview: "Take r3" },
      history: [
        rMsg("m1", "a1", "Anchor", 50),
        uMsg("m2", "Apply the old take", 400, {
          forwardRef: {
            messageId: "r1",
            workspaceId: "aside-1",
            asideId: "aside-1",
            anchorMessageId: "m1",
            fromAgent: "Perseus",
            fromAvatar: "P",
            preview: "Take r1",
          },
        }),
      ],
    });

    const foldToggle = app.getByRole("button", { name: "▸ 2 earlier turns" });
    expect(foldToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!);

    const reply = asideReplyEl(app, "r1")!;
    expect(reply).not.toBeNull();
    expect(reply.classList.contains("message-highlight")).toBe(true);
    expect(reply.closest("[inert]")).toBeNull();
    expect(foldToggle.getAttribute("aria-expanded")).toBe("true");
    expectNotHighlighted(app, "m1");
  });

  it("pages older aside history until the quoted reply is loaded, then highlights it", () => {
    const { app } = bootAsideTest({
      asideMessages: [
        uMsg("u2", "Newer question", 200),
        rMsg("r2", "adv1", "Newer take", 210, { replyTo: "u2" }),
      ],
      turnCount: 4,
    });

    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!);
    expect(app.sock.frames("load_messages").at(-1)).toMatchObject({
      type: "load_messages",
      workspaceId: "aside-1",
      before: 200,
      limit: 200,
    });
    expect(asideReplyEl(app, "r-old")).toBeNull();
    expectNotHighlighted(app, "m1");

    asidePage(app, 200, [
      uMsg("u-old", "Old question", 100),
      rMsg("r-old", "adv1", "Old take", 110, { replyTo: "u-old" }),
    ]);

    const reply = asideReplyEl(app, "r-old")!;
    expect(reply).not.toBeNull();
    expect(reply.classList.contains("message-highlight")).toBe(true);
    expect(document.activeElement).toBe(reply);
  });

  it("quote jump past the bounded aside lookup fails visibly instead of highlighting the anchor", () => {
    const { app } = bootAsideTest();

    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!);
    // Ten bounded pages (JUMP_MAX_PAGES), each still reporting more history
    // and never containing the quoted reply.
    for (let page = 1; page <= 10; page++) {
      const load = app.sock.frames("load_messages").at(-1)!;
      expect(load).toMatchObject({ type: "load_messages", workspaceId: "aside-1" });
      const before = load.before as number;
      asidePage(
        app,
        before,
        [
          uMsg(`u-page-${page}`, `Older ${page}`, before - 100),
          rMsg(`r-page-${page}`, "adv1", `Older take ${page}`, before - 90, {
            replyTo: `u-page-${page}`,
          }),
        ],
        true,
      );
    }

    expect(document.body.textContent).toContain(
      "That aside reply is older than the jump lookup limit.",
    );
    expectNotHighlighted(app, "m1");
    expect(asideReplyEl(app, "r-old")).toBeNull();
    expect(app.container.querySelector(".message-highlight")).toBeNull();
  });

  it("bundle quote chips jump to their source reply, with the remove button kept separate", () => {
    const perseus = adv("adv1", "Perseus", { color: "#C0C0C0" });
    const ayanami = adv("adv2", "Ayanami", { color: "#A5B4FC" });
    const { app } = bootAnchoredAside({
      agents: [perseus, ayanami],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
        rMsg("r2", "adv2", "Ayanami take", 120, { replyTo: "u1" }),
      ],
      asideOverrides: { turnCount: 3, latestPreview: "Ayanami take" },
    });

    clickButton(app, "Quote all");
    expect(app.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(2);

    clickButton(app, "Jump to Perseus reply in aside");
    const reply = asideReplyEl(app, "r1")!;
    expect(reply.classList.contains("message-highlight")).toBe(true);
    // Jumping did not remove the chip; removal stays its own button.
    expect(app.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(2);
    clickButton(app, "Remove Perseus from quote");
    expect(app.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(1);
  });

  it("a carried aside quote jumps home to its parent workspace, never the active one", async () => {
    const allen = adv("a1", "Allen");
    const perseus = adv("adv1", "Perseus");
    const { app } = bootAnchoredAside({
      parentFields: { name: "home-room" },
      extraWorkspaces: [workspace("w2", { name: "away-room", agents: [allen] })],
      agents: [perseus],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
      ],
      asideOverrides: { turnCount: 2, latestPreview: "Perseus take" },
    });
    app.history("w2", [rMsg("mw2", "a1", "Away message", 60)]);

    fireEvent.click(
      app.container.querySelector<HTMLButtonElement>('[id="aside-msg:r1"] .btn-quote')!,
    );
    expect(app.container.querySelector(".quote-bar-bundle")).not.toBeNull();
    expect(app.container.querySelector(".quote-bundle-chip-jump")?.tagName).toBe("BUTTON");

    const awayRow = [...app.container.querySelectorAll(".task-item")].find(
      (el) => el.querySelector(".task-name-text")?.firstChild?.textContent === "away-room",
    )!;
    fireEvent.click(awayRow);
    expect(app.container.querySelector("#msg-mw2")).not.toBeNull();
    expect(app.container.querySelector("#msg-m1")).toBeNull();
    // The carried quote is still jumpable from the wrong room...
    const carried = app.container.querySelector<HTMLButtonElement>(".quote-bundle-chip-jump")!;
    expect(carried.tagName).toBe("BUTTON");
    fireEvent.click(carried);
    await act(async () => {});

    // ...and lands home, on the reply itself.
    expect(app.container.querySelector("#msg-m1")).not.toBeNull();
    expect(app.container.querySelector("#msg-mw2")).toBeNull();
    const reply = asideReplyEl(app, "r1")!;
    expect(reply).not.toBeNull();
    expect(reply.classList.contains("message-highlight")).toBe(true);
  });

  it("a forward reference to a missing aside fails visibly instead of jumping in the active workspace", () => {
    const allen = adv("a1", "Allen");
    const w1 = workspace("w1", { name: "home-room", agents: [allen] });
    const w2 = workspace("w2", { name: "away-room", agents: [allen] });
    const app = bootProjectApp([w1, w2], [], "w2");
    app.history("w1", [rMsg("m-home", "a1", "Home anchor", 50)]);
    app.history("w2", [
      rMsg("m-away", "a1", "Away message", 60),
      uMsg("m2", "Apply ghost advice", 200, {
        forwardRef: {
          messageId: "r-ghost",
          workspaceId: "aside-missing",
          asideId: "aside-missing",
          anchorMessageId: "m-home",
          fromAgent: "Ghost",
          fromAvatar: "G",
          preview: "Ghost advice",
        },
      }),
    ]);

    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!);

    expect(document.body.textContent).toContain("That aside is no longer available.");
    expect(app.container.querySelector("#msg-m-away")).not.toBeNull();
    expect(app.container.querySelector("#msg-m-home")).toBeNull();
    expect(app.container.querySelector(".message-highlight")).toBeNull();
    expect(asideReplyEl(app, "r-ghost")).toBeNull();
  });

  it("rolls queued, steering, and error inputs up into the fanout user row and cancels in the aside workspace", () => {
    const perseus = adv("adv1", "Perseus");
    const ayanami = adv("adv2", "Ayanami");
    const { app } = bootAnchoredAside({
      agents: [perseus, ayanami],
      messages: [
        uMsg("u1a", "Review?", 100, { aside: { fanout: "f1", index: 0, included: [] } }),
        uMsg("u1b", "Review?", 101, {
          status: "queued",
          queuedFor: "adv2",
          aside: { fanout: "f1", index: 1, included: [] },
        }),
        rMsg("r1a", "adv1", "Perseus take", 110, { replyTo: "u1a" }),
        uMsg("u2a", "Follow up?", 200, { aside: { fanout: "f2", index: 0, included: [] } }),
        uMsg("u2b", "Follow up?", 201, {
          status: "queued",
          steering: true,
          queuedFor: "adv2",
          aside: { fanout: "f2", index: 1, included: [] },
        }),
        uMsg("u3a", "Risk?", 300, { aside: { fanout: "f3", index: 0, included: [] } }),
        uMsg("u3b", "Risk?", 301, {
          status: "error",
          queuedFor: "adv2",
          aside: { fanout: "f3", index: 1, included: [] },
        }),
      ],
      asideOverrides: { turnCount: 3, latestPreview: "Perseus take" },
    });

    const rows = [...app.container.querySelectorAll<HTMLElement>(".aside-turn-user")];
    expect(rows).toHaveLength(3);
    // Primary (u1a) is done, yet the queued sibling surfaces with a cancel.
    expect(rows[0].textContent).toMatch(/queued/i);
    expect(rows[1].textContent).toMatch(/steering/i);
    expect(rows[2].classList.contains("message-error")).toBe(true);
    expect(rows[2].textContent).toContain("Error");

    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: "Parent draft" } });
    clickButton(app, "Remove from queue");
    expect(app.sock.frames("cancel_queued").at(-1)).toMatchObject({
      type: "cancel_queued",
      workspaceId: "aside-1",
      messageId: "u1b",
    });
    // The aside cancel never touches the parent composer draft.
    expect(textarea.value).toBe("Parent draft");
  });
  it("reopening an archived aside via the anchor button reloads its history instead of staying blank", () => {
    const { app } = bootAsideTest({
      messagesLoaded: false,
      asideMessages: [],
      hasMore: false,
      turnCount: 2,
    });
    // The open card requested its first page on mount.
    expect(asideLoads(app.sock)).toHaveLength(1);
    asidePage(app, null, [
      uMsg("u1", "Review?", 100),
      rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
    ]);
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();

    // Archive unloads the history and collapses the card by default.
    app.recv({ type: "workspace_archived", workspaceId: "aside-1", archivedAt: 200 });
    expect(app.container.querySelector('.aside-collapsed[data-aside-id="aside-1"]')).not.toBeNull();
    const loadsBefore = asideLoads(app.sock).length;

    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    expect(asideLoads(app.sock)).toHaveLength(loadsBefore + 1);
    expect(asideLoads(app.sock).at(-1)).toMatchObject({
      type: "load_messages",
      workspaceId: "aside-1",
    });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
  });

  it("an explicitly expanded aside reloads again after a later archive unload", () => {
    const { app } = bootAsideTest({ turnCount: 2 });
    app.recv({ type: "workspace_archived", workspaceId: "aside-1", archivedAt: 200 });
    clickButton(app, "Expand");
    expect(asideLoads(app.sock)).toHaveLength(1);
    asidePage(app, null, [
      uMsg("u1", "Review?", 100),
      rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
    ]);
    // The explicit Expand choice survives the next archive, and the unload
    // re-requests history rather than leaving the open card blank.
    app.recv({ type: "workspace_archived", workspaceId: "aside-1", archivedAt: 300 });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
    expect(asideLoads(app.sock)).toHaveLength(2);
  });

  it("aside quote jump while disconnected spends no lookup pages and lands after reconnect", () => {
    const { app, parent, aside } = bootAsideTest({
      asideMessages: [
        uMsg("u2", "Newer question", 200),
        rMsg("r2", "adv1", "Newer take", 210, { replyTo: "u2" }),
      ],
      turnCount: 4,
    });
    act(() => app.sock.drop());
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!);
    expect(document.body.textContent).not.toContain("jump lookup limit");
    expect(asideReplyEl(app, "r-old")).toBeNull();

    const next = openReconnectSocket(app, parent, aside);
    // The jump resumes its bounded older-page lookup on reconnect. (The
    // open card's once-per-epoch stale refresh also sends an unpaged
    // load for the aside, so the paged lookup is found among the frames
    // rather than assumed last.)
    const pagedLoad = next
      .frames("load_messages")
      .find((f) => f.workspaceId === "aside-1" && f.before === 200);
    expect(pagedLoad).toMatchObject({
      type: "load_messages",
      workspaceId: "aside-1",
      before: 200,
      limit: 200,
    });
    deliverAsidePage(
      (f) => receive(next, f),
      [
        uMsg("u-old", "Old question", 100),
        rMsg("r-old", "adv1", "Old take", 110, { replyTo: "u-old" }),
      ],
      { before: 200 },
    );
    const reply = asideReplyEl(app, "r-old")!;
    expect(reply).not.toBeNull();
    expect(reply.classList.contains("message-highlight")).toBe(true);
    expect(document.activeElement).toBe(reply);
  });

  it("quote jump reissues its aside load after a socket drop mid-request and lands on reconnect", () => {
    // The anchor m1 is outside the loaded root page: no AsideCard is mounted
    // to fetch the aside, so only the pending jump can re-request it.
    const { app, parent, aside } = bootReconnectAside({
      messages: [],
      messagesLoaded: false,
      hasMore: true,
      turnCount: 2,
      latestPreview: "Old take",
      historyHasMore: true,
      history: [
        uMsg("m2", "Apply the old take", 3000, {
          forwardRef: {
            messageId: "r-old",
            workspaceId: "aside-1",
            asideId: "aside-1",
            anchorMessageId: "m1",
            sources: [{ agentName: "Perseus", messageId: "r-old" }],
            fromAgent: "Perseus",
            fromAvatar: "P",
            preview: "Old take",
          },
        }),
      ],
    });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).toBeNull();
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!);
    expect(asideLoads(app.sock)).toHaveLength(1);
    expect(asideReplyEl(app, "r-old")).toBeNull();

    // The socket drops after the first aside request is sent but before its
    // workspace_messages reply arrives.
    const next = reconnectSocket(app, parent, aside);
    // The jump's aside load is reissued in the new connection epoch.
    expect(asideLoads(next)).toHaveLength(1);
    expect(asideLoads(next).at(-1)).toMatchObject({
      type: "load_messages",
      workspaceId: "aside-1",
    });

    deliverAsidePage(
      (f) => receive(next, f),
      [
        uMsg("u-old", "Old question", 100),
        rMsg("r-old", "adv1", "Old take", 110, { replyTo: "u-old" }),
      ],
    );
    // The anchor is still outside the root page, so the jump pages root
    // history until the anchor row (and its card) mounts.
    expect(
      next.frames("load_messages").some((f) => f.workspaceId === "w1" && f.before === 3000),
    ).toBe(true);
    deliverRootPage((f) => receive(next, f), [rMsg("m1", "a1", "Anchor", 50)], { before: 3000 });
    const reply = asideReplyEl(app, "r-old")!;
    expect(reply).not.toBeNull();
    expect(reply.classList.contains("message-highlight")).toBe(true);
    expect(document.activeElement).toBe(reply);
    expect(asideLoads(next)).toHaveLength(1);
  });

  it("open aside at an older retained anchor refetches once per reconnect epoch while cached messages stay readable", () => {
    const { app, parent, aside } = bootReconnectAside({
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "partial take", 110, { replyTo: "u1", status: "streaming" }),
      ],
      hasMore: false,
      turnCount: 1,
      latestPreview: "partial take",
    });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
    expect(app.container.querySelector(".aside-card")?.textContent).toContain("partial take");
    // Fresh on the first connection: the open card fetches nothing.
    expect(asideLoads(app.sock)).toEqual([]);

    // Disconnect mid-reply, then reconnect.
    const next = reconnectSocket(app, parent, aside);
    // The cached card waits for the parent workspace refresh before its
    // stale refetch, while the cached streaming row stays readable meanwhile.
    expect(asideLoads(next)).toHaveLength(0);
    expect(app.container.querySelector(".aside-card")?.textContent).toContain("partial take");

    // The newest root page omits the older anchor and bundles no aside page;
    // the retained anchor (and card) stays mounted and exactly one stale
    // refetch fires once the parent refresh stamps the new epoch.
    deliverRootPage(
      (f) => receive(next, f),
      [rMsg("m2", "a1", "Newer root", 3000), rMsg("m3", "a1", "Even newer root", 3100)],
      { hasMore: true },
    );
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
    expect(asideLoads(next)).toHaveLength(1);

    // The refreshed aside page lands: finished reply plus the queued
    // follow-up and its queue affordance, matching a fresh fetch.
    deliverAsidePage(
      (f) => receive(next, f),
      [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Finished take", 110, { replyTo: "u1" }),
        uMsg("u2", "Follow up?", 120, {
          status: "queued",
          queuedFor: "adv1",
          aside: { fanout: "f2", index: 0, included: [] },
        }),
      ],
    );
    const cardText = app.container.querySelector(".aside-card")?.textContent;
    expect(cardText).toContain("Finished take");
    expect(cardText).not.toContain("partial take");
    expect(cardText).toContain("Follow up?");
    expect(cardText).toMatch(/queued/i);
    expect(asideLoads(next)).toHaveLength(1);
  });

  it("open aside on the newest root page spends no standalone load on reconnect when the root refresh bundles it", () => {
    const { app, parent, aside } = bootReconnectAside({
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Cached take", 110, { replyTo: "u1" }),
      ],
      hasMore: false,
      turnCount: 1,
      latestPreview: "Cached take",
    });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
    expect(asideLoads(app.sock)).toEqual([]);

    // Disconnect, then reconnect while the root refresh is still in flight:
    // the cached open card must not fire its standalone load yet.
    const next = reconnectSocket(app, parent, aside);
    expect(asideLoads(next)).toEqual([]);
    expect(app.container.querySelector(".aside-card")?.textContent).toContain("Cached take");

    // The root newest page bundles the aside page and stamps both epochs,
    // so still no standalone aside load fires.
    deliverRootPage(
      (f) => receive(next, f),
      [rMsg("m1", "a1", "Anchor", 50), rMsg("m2", "a1", "Newer root", 3000)],
      {
        asides: [
          asidePageFrame([
            uMsg("u1", "Review?", 100),
            rMsg("r1", "adv1", "Bundled take", 110, { replyTo: "u1" }),
          ]),
        ],
      },
    );
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
    expect(app.container.querySelector(".aside-card")?.textContent).toContain("Bundled take");
    expect(asideLoads(next)).toEqual([]);
  });

  it("failed parent refresh releases a cached open aside to load standalone on reconnect", () => {
    const { app, parent, aside } = bootReconnectAside({
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "partial take", 110, { replyTo: "u1", status: "streaming" }),
      ],
      hasMore: false,
      turnCount: 1,
      latestPreview: "partial take",
    });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).not.toBeNull();
    expect(app.container.querySelector(".aside-card")?.textContent).toContain("partial take");
    expect(asideLoads(app.sock)).toEqual([]);

    // Disconnect, then reconnect while the parent refresh is in flight: the
    // cached open card waits for the parent epoch before loading itself.
    const next = reconnectSocket(app, parent, aside);
    expect(asideLoads(next)).toEqual([]);
    expect(app.container.querySelector(".aside-card")?.textContent).toContain("partial take");

    // The parent history read fails instead of replying with its page. The
    // failed refresh releases the wait exactly once, without discarding the
    // cached transcript.
    receive(next, { type: "error", message: "Could not load history" });
    expect(asideLoads(next)).toHaveLength(1);
    expect(asideLoads(next)[0]).toMatchObject({
      type: "load_messages",
      workspaceId: "aside-1",
    });
    expect(app.container.querySelector(".aside-card")?.textContent).toContain("partial take");

    deliverAsidePage(
      (f) => receive(next, f),
      [uMsg("u1", "Review?", 100), rMsg("r1", "adv1", "Finished take", 110, { replyTo: "u1" })],
    );
    const cardText = app.container.querySelector(".aside-card")?.textContent;
    expect(cardText).toContain("Finished take");
    expect(cardText).not.toContain("partial take");
    expect(asideLoads(next)).toHaveLength(1);
  });

  it("clears the composer input when aside_created renders before aside_result resolves", async () => {
    const laffey = presetAgent("a1", "Laffey", "openai-codex/gpt-5.4");
    const parent = workspace("w1", { name: "aside-bug", agents: [laffey] });
    const app = bootProjectApp([parent], [], "w1", {
      config: asideTestConfig(models, true),
    });
    app.history("w1", [rMsg("m1", "a1", "Anchor reply", 100)]);

    fireEvent.click(app.container.querySelector("#msg-m1 .btn-aside")!);
    const perseusRow = Array.from(
      app.container.querySelectorAll<HTMLButtonElement>(".aside-model-btn"),
    ).find((el) => el.textContent?.includes("Perseus"))!;
    fireEvent.click(perseusRow);

    const textarea = app.container.querySelector<HTMLTextAreaElement>(".chat-input")!;
    fireEvent.change(textarea, { target: { value: "看看如何呢？" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    const sentReq = app.sock.frames("aside_send").at(-1)!;
    expect(sentReq.content).toBe("看看如何呢？");

    const createdAside = workspace("aside-1", {
      agents: [adv("adv1", "Perseus", { avatar: "avatars/Perseus.jpg", model: "claude-opus-5-5" })],
      aside: makeAsideInfo("w1", "m1", { advisoryReadOnly: true }),
    });

    // Real server ordering: `aside_created` arrives and flushes React effects
    // (including `reconcileAsideScope`) BEFORE `aside_result` resolves.
    act(() => {
      app.recv({ type: "aside_created", aside: createdAside });
    });
    await act(async () => {
      app.recv({
        type: "aside_result",
        requestId: sentReq.requestId,
        ok: true,
        asideId: "aside-1",
      });
      await Promise.resolve();
    });

    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.container.querySelector(".aside-card")).not.toBeNull();
    expect(textarea.value).toBe("");
  });

  it("preserves unsent draft text when a failed draft send reconciles into a concurrently created aside", async () => {
    const laffey = presetAgent("a1", "Laffey", "openai-codex/gpt-5.4");
    const parent = workspace("w1", { name: "aside-race", agents: [laffey] });
    const app = bootProjectApp([parent], [], "w1", {
      config: asideTestConfig(models, true),
    });
    app.history("w1", [rMsg("m1", "a1", "Anchor reply", 100)]);

    fireEvent.click(app.container.querySelector("#msg-m1 .btn-aside")!);
    const perseusRow = Array.from(
      app.container.querySelectorAll<HTMLButtonElement>(".aside-model-btn"),
    ).find((el) => el.textContent?.includes("Perseus"))!;
    fireEvent.click(perseusRow);

    const textarea = app.container.querySelector<HTMLTextAreaElement>(".chat-input")!;
    fireEvent.change(textarea, { target: { value: "Unsent draft" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    const sentReq = app.sock.frames("aside_send").at(-1)!;
    const createdAside = workspace("aside-1", {
      agents: [adv("adv1", "Perseus", { avatar: "avatars/Perseus.jpg", model: "claude-opus-5-5" })],
      aside: makeAsideInfo("w1", "m1", { advisoryReadOnly: true }),
    });

    act(() => {
      app.recv({ type: "aside_created", aside: createdAside });
    });
    await act(async () => {
      app.recv({
        type: "aside_result",
        requestId: sentReq.requestId,
        ok: false,
        error: "Rejected",
      });
      await Promise.resolve();
    });

    // Transitions to the live aside and retains the unconfirmed draft.
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.container.querySelector(".aside-model-popup")).toBeNull();
    expect(textarea.value).toBe("Unsent draft");
  });

  it("migrates newer or unsent draft text into the live aside even if the user opens the new card before aside_result settles", async () => {
    const runScenario = async (
      ok: boolean,
      typedAfterSend: string | null,
      expectedText: string,
    ) => {
      resetProjectApp();
      setupProjectApp();
      const laffey = presetAgent("a1", "Laffey", "openai-codex/gpt-5.4");
      const parent = workspace("w1", { name: "aside-click-race", agents: [laffey] });
      const app = bootProjectApp([parent], [], "w1", {
        config: asideTestConfig(models, true),
      });
      app.history("w1", [rMsg("m1", "a1", "Anchor reply", 100)]);

      fireEvent.click(app.container.querySelector("#msg-m1 .btn-aside")!);
      const perseusRow = Array.from(
        app.container.querySelectorAll<HTMLButtonElement>(".aside-model-btn"),
      ).find((el) => el.textContent?.includes("Perseus"))!;
      fireEvent.click(perseusRow);

      const textarea = app.container.querySelector<HTMLTextAreaElement>(".chat-input")!;
      fireEvent.change(textarea, { target: { value: "first" } });
      fireEvent.keyDown(textarea, { key: "Enter" });

      if (typedAfterSend !== null) {
        fireEvent.change(textarea, { target: { value: typedAfterSend } });
      }

      const sentReq = app.sock.frames("aside_send").at(-1)!;
      const createdAside = workspace("aside-1", {
        agents: [
          adv("adv1", "Perseus", { avatar: "avatars/Perseus.jpg", model: "claude-opus-5-5" }),
        ],
        aside: makeAsideInfo("w1", "m1", { advisoryReadOnly: true }),
      });

      act(() => {
        app.recv({ type: "aside_created", aside: createdAside });
      });
      // Click the newly rendered live aside card before `aside_result` arrives.
      fireEvent.click(app.container.querySelector(".aside-card-body")!);
      expect(textarea.value).toBe(expectedText);

      await act(async () => {
        app.recv({
          type: "aside_result",
          requestId: sentReq.requestId,
          ok,
          ...(ok ? { asideId: "aside-1" } : { error: "Rejected" }),
        });
        await Promise.resolve();
      });

      expect(textarea.value).toBe(expectedText);
    };

    await runScenario(true, "follow-up", "follow-up");
    await runScenario(false, null, "first");
  });

  it("lets a collapsed aside quote directly into the main composer without expanding", () => {
    const perseus = adv("adv1", "Perseus", { model: "claude-opus-5-5", color: "#C0C0C0" });
    const laffey = adv("adv2", "Laffey", { model: "claude-sonnet-5-5", color: "#D8A0D8" });
    const parent = workspace("w1", { name: "collapsed-quote", agents: [adv("a1", "Allen")] });

    const multiAside = workspace("aside-multi", {
      agents: [perseus, laffey],
      archivedAt: 200,
      messagesLoaded: false,
      aside: makeAsideInfo("w1", "m1", {
        turnCount: 3,
        latestPreview: "Laffey conclusion",
        lastReplyByAdvisor: {
          Perseus: lastReply("r1", "adv1", "Perseus", "claude-opus-5-5", 110, "Perseus conclusion"),
          Laffey: lastReply("r2", "adv2", "Laffey", "claude-sonnet-5-5", 120, "Laffey conclusion"),
        },
      }),
    });
    const emptyAside = workspace("aside-empty", {
      agents: [perseus],
      archivedAt: 200,
      messagesLoaded: false,
      aside: makeAsideInfo("w1", "m2", {
        turnCount: 1,
        latestPreview: "",
        lastReplyByAdvisor: {},
      }),
    });

    const app = bootProjectApp([parent], [], "w1", {
      asides: [multiAside, emptyAside],
      config: asideTestConfig(models, true),
    });
    app.history("w1", [rMsg("m1", "a1", "Anchor 1", 50), rMsg("m2", "a1", "Anchor 2", 60)]);

    const multiRow = app.container.querySelector('.aside-collapsed[data-aside-id="aside-multi"]')!;
    const emptyRow = app.container.querySelector('.aside-collapsed[data-aside-id="aside-empty"]')!;
    expect(multiRow).not.toBeNull();
    expect(emptyRow).not.toBeNull();

    // Collapsed aside with no accepted replies omits Quote to keep the bar calm.
    expect(emptyRow.querySelector(".aside-quote-bundle-btn")).toBeNull();

    // Collapsed aside with >=2 replies offers "Quote all" and quotes without expanding.
    const quoteBtn = multiRow.querySelector<HTMLButtonElement>(".aside-quote-bundle-btn")!;
    expect(quoteBtn).not.toBeNull();
    expect(quoteBtn.textContent).toBe("Quote all");
    fireEvent.click(quoteBtn);

    // Still collapsed, and the main composer displays the bundled quote chips.
    expect(
      app.container.querySelector('.aside-collapsed[data-aside-id="aside-multi"]'),
    ).not.toBeNull();
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-multi"]')).toBeNull();
    expect(app.container.querySelector(".quote-bar-bundle")).not.toBeNull();
    const quoteChips = [...app.container.querySelectorAll(".quote-bundle-chip")].map((el) =>
      el.textContent?.trim(),
    );
    expect(quoteChips).toEqual([
      expect.stringContaining("Perseus"),
      expect.stringContaining("Laffey"),
    ]);
  });

  it("does not duplicate the advisor name in single-source aside forwardRef previews", () => {
    const allen = adv("a1", "Allen");
    const parent = workspace("w1", { name: "quote-dedup", agents: [allen] });
    const app = bootProjectApp([parent], [], "w1");
    app.history("w1", [
      uMsg("u-new", "Looks good", 100, {
        forwardRef: {
          messageId: "r1",
          workspaceId: "aside-1",
          asideId: "aside-1",
          anchorMessageId: "m1",
          sources: [{ agentName: "Allen", agentAvatar: "avatars/Allen.jpg", messageId: "r1" }],
          fromAgent: "Allen",
          fromAvatar: "avatars/Allen.jpg",
          preview: "**一句话总结**",
        },
      }),
      uMsg("u-legacy", "Older persisted row", 200, {
        forwardRef: {
          messageId: "r2",
          workspaceId: "aside-1",
          asideId: "aside-1",
          anchorMessageId: "m1",
          sources: [{ agentName: "Allen", agentAvatar: "avatars/Allen.jpg", messageId: "r2" }],
          fromAgent: "Allen",
          fromAvatar: "avatars/Allen.jpg",
          preview: "Allen: **一句话总结**",
        },
      }),
    ]);

    const previews = [...app.container.querySelectorAll(".forward-ref-preview")].map(
      (el) => el.textContent,
    );
    const kinds = [...app.container.querySelectorAll(".forward-ref-kind")].map(
      (el) => el.textContent,
    );
    const names = [...app.container.querySelectorAll(".forward-ref-names")].map((el) =>
      el.textContent?.trim(),
    );
    expect(kinds).toEqual(["Aside", "Aside"]);
    expect(names).toEqual(["Allen", "Allen"]);
    expect(previews).toEqual(["**一句话总结**", "**一句话总结**"]);
  });

  it("unifies single-message aside quote into sources:[one] with (fork) modifier in composer, turn row, scope chip, and zero-dot forward-ref", () => {
    const allen = adv("a1", "Allen", { model: "openai-codex/gpt-5.4" });
    const perseus = adv("adv1", "Perseus", { model: "openai-codex/gpt-5.4", effort: "high" });
    const sigrika = adv("adv2", "Sigrika", { model: "gemini-4-carbon" });
    const { app } = bootAnchoredAside({
      parentAgents: [allen],
      agents: [perseus, sigrika],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Forked advice", 110, { replyTo: "u1" }),
        rMsg("r2", "adv2", "Fresh advice", 120, { replyTo: "u1" }),
      ],
      asideOverrides: {
        turnCount: 3,
        latestPreview: "Fresh advice",
        advisors: {
          adv1: { agentId: "adv1", readOnlyEnforcement: "hard", contextMode: "fork" },
          adv2: { agentId: "adv2", readOnlyEnforcement: "hard", contextMode: "fresh" },
        },
      },
      history: [
        rMsg("m1", "a1", "Anchor", 50),
        uMsg("m2", "Apply both", 200, {
          forwardRef: {
            messageId: "r1",
            workspaceId: "aside-1",
            asideId: "aside-1",
            anchorMessageId: "m1",
            sources: [
              {
                agentName: "Perseus",
                agentAvatar: "avatars/Perseus.jpg",
                messageId: "r1",
                contextMode: "fork",
              },
              {
                agentName: "Sigrika",
                agentAvatar: "avatars/Sigrika.jpg",
                messageId: "r2",
                contextMode: "fresh",
              },
            ],
            fromAgent: "Aside",
            fromAvatar: "avatars/Perseus.jpg",
            preview: "Perseus: Forked advice · Sigrika: Fresh advice",
          },
        }),
        uMsg("m3", "Normal quote", 210, {
          forwardRef: {
            messageId: "m1",
            fromAgent: "Allen",
            fromAvatar: "avatars/Allen.jpg",
            preview: "Anchor",
          },
        }),
      ],
    });

    // AsideTurnRow: keeps "· high" for effort, renders "(fork)" without middot for fork context.
    const forkTurn = asideReplyEl(app, "r1")!;
    expect(forkTurn.querySelector(".aside-turn-effort")?.textContent).toBe("· high");
    expect(forkTurn.querySelector(".aside-turn-context")?.textContent).toBe("(fork)");

    // Live scope chip renders "(fork)" without middot.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    const liveForkCtx = app.container.querySelector(".aside-scope-chip-context");
    expect(liveForkCtx?.textContent).toBe("(fork)");
    fireEvent.click(app.container.querySelector<HTMLButtonElement>(".aside-scope-close")!);

    // Zero-dot .forward-ref for aside quotes vs unchanged non-aside quote.
    const asideForward = app.container.querySelector("#msg-m2 .forward-ref")!;
    expect(asideForward.querySelector(".forward-ref-kind")?.textContent).toBe("Aside");
    expect(asideForward.querySelector(".forward-ref-names")?.textContent).toBe(
      "Perseus (fork), Sigrika",
    );
    expect(asideForward.querySelector(".forward-ref-mod")?.textContent).toBe("(fork)");
    expect(asideForward.getAttribute("aria-label")).toContain(
      "Jump to quoted message from Aside: Perseus (fork), Sigrika:",
    );

    const normalForward = app.container.querySelector("#msg-m3 .forward-ref")!;
    expect(normalForward.querySelector(".forward-ref-kind")).toBeNull();
    expect(normalForward.querySelector(".forward-ref-agent")?.textContent?.trim()).toBe("Allen");

    // Clicking single-message Quote on forked Perseus reply populates .quote-bar-bundle with sources:[one] and (fork).
    fireEvent.click(forkTurn.querySelector<HTMLButtonElement>(".btn-quote")!);
    expect(app.container.querySelector(".quote-bar")).toBeNull();
    expect(app.container.querySelector(".quote-bar-bundle")).not.toBeNull();
    const chip = app.container.querySelector(".quote-bundle-chip")!;
    expect(chip.querySelector(".quote-bundle-chip-name")?.textContent).toBe("Perseus");
    expect(chip.querySelector(".quote-bundle-chip-context")?.textContent).toBe("(fork)");
    expect(chip.textContent).not.toContain("·");

    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: "Use Perseus fork" } });
    clickButton(app, "Send");
    const sentFrame = app.sock.frames("send_message").at(-1)!;
    expect(sentFrame).toMatchObject({
      workspaceId: "w1",
      content: "Use Perseus fork",
      quote: {
        asideId: "aside-1",
        anchorMessageId: "m1",
        sources: [
          expect.objectContaining({
            workspaceId: "aside-1",
            messageId: "r1",
            agentId: "adv1",
            agentName: "Perseus",
            content: "Forked advice",
            contextMode: "fork",
          }),
        ],
      },
    });
  });

  // --- Missed-advisor retry: retryByAside never mutates asideScope.targetAgentId ---
  const recvApp = (a: App, ...fs: unknown[]) =>
    act(async () => {
      for (const f of fs) a.recv(f);
      await Promise.resolve();
    });
  const partialFrame = (requestId: unknown, failedAgentIds: string[], error: string) => ({
    type: "aside_result",
    requestId,
    ok: false,
    asideId: "aside-1",
    failedAgentIds,
    error,
  });
  const okFrame = (requestId: unknown) => ({
    type: "aside_result",
    requestId,
    ok: true,
    asideId: "aside-1",
  });
  const makeRetryStore = () => {
    const calls: Array<Parameters<NonNullable<DraftCtx["sendAside"]>>[0]> = [];
    let resolveAside: ((r: AsideResult) => void) | null = null;
    const store = new ComposerDraftStore(
      draftCtx({
        sendAside: (p) => {
          calls.push(p);
          return new Promise<AsideResult>((r) => (resolveAside = r));
        },
        getAsideAnchorMessageId: () => "m1",
      }),
    );
    return { store, calls, resolve: (r: AsideResult) => resolveAside!(r) };
  };
  type DraftRetryOpts = AsideBootOpts & {
    prompt?: string;
    picks?: RegExp[];
    forkModel?: string;
    createdAgents?: AgentInfo[];
  };
  const bootDraftRetry = (opts: DraftRetryOpts = {}) => {
    const { prompt = "Old prompt", picks, forkModel, createdAgents, ...bootOpts } = opts;
    const parentAgents = bootOpts.parentAgents ?? [adv("a1", "Allen")];
    const { app } = bootAnchoredAside({
      ...bootOpts,
      parentAgents,
      noAside: true,
      bootFields: bootOpts.bootFields ?? { config: asideTestConfig(models, true) },
      history: bootOpts.history ?? [rMsg("m1", parentAgents[0]?.id ?? "a1", "Anchor", 50)],
    });
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    for (const pick of picks ?? [/opus 5\.5/i, /sonnet 5\.5/i]) clickButton(app, pick);
    if (forkModel) fireEvent.click(ctxToggle(app, forkModel)!);
    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: prompt } });
    clickButton(app, "Send");
    const sent = app.sock.frames("aside_send").at(-1)!;
    const agents = createdAgents ?? [
      presetAgent("1", "Perseus", "claude-opus-5-5"),
      presetAgent("2", "Laffey", "claude-sonnet-5-5"),
    ];
    const createdAside = workspace("aside-1", {
      agents,
      messagesLoaded: true,
      messages: [rMsg("pr1", agents[0].id, "Take", 310)],
      aside: makeAsideInfo("w1", "m1", { turnCount: 2, latestPreview: "Take" }),
    });
    return {
      app,
      textarea,
      sent,
      createdAside,
      recv: (...f: unknown[]) => recvApp(app, ...f),
      lastSend: () => app.sock.frames("aside_send").at(-1)!,
    };
  };

  it("draft partial failure toasts, drops fork picks, moves text live, and retries only missed targets ignoring @mentions until ok", async () => {
    const prompt = "@Laffey Check all?";
    const { app, textarea, sent, createdAside, recv, lastSend } = bootDraftRetry({
      prompt,
      parentAgents: [presetAgent("al", "Laffey", "claude-sonnet-5-5", { backend: "pi" })],
      history: [rMsg("m1", "al", "Anchor", 50)],
      picks: [/sonnet 5\.5/i, /opus 5\.5/i, /gemini 4 carbon/i],
      forkModel: "sonnet 5.5",
      createdAgents: [
        presetAgent("adv-l", "Laffey", "claude-sonnet-5-5"),
        presetAgent("adv-p", "Perseus", "claude-opus-5-5"),
        adv("adv-c", "Denia", { avatar: "avatars/Denia.jpg", model: "gemini-4-carbon" }),
      ],
    });
    const advisors = sent.advisors as Array<Record<string, unknown>>;
    expect(advisors[0]).toMatchObject({ contextMode: "fork" });
    await recv(
      { type: "aside_created", aside: createdAside },
      partialFrame(sent.requestId, ["adv-p", "adv-c"], "deliver failed"),
    );
    expect(q(app, ".error-toast")?.textContent).toContain("deliver failed");
    expect(textarea.value).toBe(prompt);
    expect(q(app, ".aside-model-popup")).toBeNull();
    expect(q(app, ".aside-scope-chip.active")).toBeNull();
    clickButton(app, "Send");
    const retry = lastSend();
    expect(retry).toMatchObject({
      content: prompt,
      targetAgentIds: ["adv-p", "adv-c"],
      retryTargetsOnly: true,
    });
    expect(retry.advisors).toBeUndefined();
    await recv(okFrame(retry.requestId));
    expect(textarea.value).toBe("");
    fireEvent.change(textarea, { target: { value: "Follow up?" } });
    clickButton(app, "Send");
    expect([lastSend().targetAgentIds, lastSend().retryTargetsOnly]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("live partial failure drives label/queue from retry targets, survives leave/reopen, and clears on edit/chip click; explicit pending selection beats late partial (live + draft)", async () => {
    const pb = presetAgent("a", "Perseus", "claude-opus-5-5", { busy: true, state: "working" });
    const li = presetAgent("b", "Laffey", "claude-sonnet-5-5", { busy: false, state: "idle" });
    const si = presetAgent("c", "Shorekeeper", "antigravity-acp/gemini-3-pro", {
      busy: false,
      state: "idle",
    });
    const { app, aside } = bootAnchoredAside({
      agents: [pb, li, si],
      messages: [uMsg("u1", "Review?", 100), rMsg("r1", "a", "Take", 110, { replyTo: "u1" })],
      asideOverrides: { turnCount: 2, latestPreview: "Take" },
    });
    fireEvent.click(q(app, ".aside-card-body")!);
    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    const lastSend = () => app.sock.frames("aside_send").at(-1)!;
    const sendBtn = () => q(app, ".btn-primary-slot") as HTMLButtonElement;
    const chipTitle = () => q(app, ".aside-scope-chip.active")?.getAttribute("title");
    fireEvent.click(q(app, 'button[title="Reply to Perseus"]')!);
    expect(chipTitle()).toBe("Clear reply target Perseus");
    const text = "@Perseus @Laffey @Shorekeeper Review all?";
    fireEvent.change(textarea, { target: { value: text } });
    clickButton(app, /^(Send|Queue)$/);
    const sent = lastSend();
    await recvApp(app, partialFrame(sent.requestId, ["b", "c"], "deliver failed"));
    expect(chipTitle()).toBe("Clear reply target Perseus");
    expect(sendBtn().getAttribute("title")).toBe("Send to Laffey, Shorekeeper");
    app.recv({
      type: "workspace_updated",
      workspace: {
        ...aside,
        agents: aside.agents.map((a) =>
          a.id === "b" ? { ...a, busy: true, state: "working" as const } : a,
        ),
      },
    });
    expect(sendBtn().getAttribute("title")).toBe("Queue message for Laffey, Shorekeeper");
    clickButton(app, "Exit aside");
    fireEvent.click(q(app, ".aside-card-body")!);
    expect(textarea.value).toBe(text);
    expect(q(app, ".aside-scope-chip.active")).toBeNull();
    expect(sendBtn().getAttribute("title")).toBe("Queue message for Laffey, Shorekeeper");
    clickButton(app, "Queue");
    expect([lastSend().targetAgentIds, lastSend().retryTargetsOnly]).toEqual([["b", "c"], true]);

    reboot();
    const { store, calls, resolve } = makeRetryStore();
    const retryIds = () => store.getSnapshot().asideRetryTargetIds;
    const targetId = () =>
      (store.getSnapshot().asideScope as { targetAgentId?: string } | null)?.targetAgentId;
    const fail = async (prompt: string, failedAgentIds: string[]) => {
      store.recordTextEdit(prompt);
      const sending = store.handleSend();
      resolve({ ok: false, asideId: "aside-1", failedAgentIds, error: "busy" });
      await sending;
    };
    store.enterAsideScope("w1", "aside-1");
    await fail("Both?", ["adv-2"]);
    expect(retryIds()).toEqual(["adv-2"]);
    store.setAsideTargetAgent("adv-1");
    await fail("Second?", ["adv-2"]);
    store.recordTextEdit("Replacement?");
    expect(retryIds()).toBeNull();
    await fail("Third?", ["adv-2"]);
    store.setAsideTargetAgent(null);
    expect([retryIds(), targetId()]).toEqual([null, null]);
    store.recordTextEdit("Pending?");
    const pending = store.handleSend();
    store.setAsideTargetAgent("adv-a");
    resolve({ ok: false, asideId: "aside-1", failedAgentIds: ["adv-b"], error: "busy" });
    await pending;
    expect(retryIds()).toBeNull();
    const next = store.handleSend();
    expect(calls.at(-1)).toMatchObject({ content: "Pending?", targetAgentIds: ["adv-a"] });
    store.setAsideTargetAgent("adv-b");
    resolve({ ok: true, asideId: "aside-1" });
    await next;
    expect([store.getSnapshot().hasInput, targetId()]).toEqual([false, "adv-b"]);

    reboot();
    const draft = bootDraftRetry({ prompt: "Old prompt" });
    await draft.recv({ type: "aside_created", aside: draft.createdAside });
    fireEvent.click(
      q(draft.app, '.aside-scope-chip[title="Reply to Perseus"]') as HTMLButtonElement,
    );
    await draft.recv(partialFrame(draft.sent.requestId, ["2"], "busy"));
    clickButton(draft.app, "Send");
    expect(draft.lastSend()).toMatchObject({ content: "Old prompt", targetAgentIds: ["1"] });
    expect(draft.lastSend().retryTargetsOnly).toBeUndefined();
  });

  it("draft result.ok ordering clears/migrates in-flight follow-ups live and workspace_updated inserts unknown asides unloaded", async () => {
    let ctx = bootDraftRetry({ prompt: "Old prompt" });
    await ctx.recv({ type: "aside_created", aside: ctx.createdAside });
    expect(ctx.textarea.value).toBe("Old prompt");
    await ctx.recv(okFrame(ctx.sent.requestId));
    expect(ctx.textarea.value).toBe("");

    reboot();
    ctx = bootDraftRetry({ prompt: "Old prompt" });
    fireEvent.change(ctx.textarea, { target: { value: "New follow-up" } });
    await ctx.recv(okFrame(ctx.sent.requestId));
    await ctx.recv({ type: "aside_created", aside: ctx.createdAside });
    expect(ctx.textarea.value).toBe("New follow-up");
    clickButton(ctx.app, "Send");

    const store = new ClientStore();
    store.applyFrame(
      { type: "init", workspaces: [workspace("w1")], asides: [], config: { models: [] } },
      1,
    );
    const unknownAside = workspace("aside-unknown", {
      messagesLoaded: true,
      aside: makeAsideInfo("w1", "m1", { turnCount: 2, latestPreview: "Take" }),
    });
    store.applyFrame({ type: "workspace_updated", workspace: unknownAside });
    const inserted = store.getState().asides.find((a) => a.id === "aside-unknown")!;
    expect([inserted.messagesLoaded, inserted.messages]).toEqual([false, []]);
  });

  it("keeps single quotes inside active aside scope, sends quote on aside_send, renders forwardRef in aside rows, and exits to main on card header Quote", async () => {
    const allen = presetAgent("a1", "Allen", "openai-codex/gpt-5.4");
    const perseus = presetAgent("adv-p", "Perseus", "claude-opus-5-5");
    const { app } = bootAnchoredAside({
      parentAgents: [allen],
      history: [
        rMsg("m1", "a1", "Main anchor reply", 50),
        rMsg("m2", "a1", "Second main message", 80),
      ],
      agents: [perseus],
      messages: [
        uMsg("u1", "First question", 100, {
          forwardRef: {
            messageId: "m2",
            workspaceId: "w1",
            fromAgent: "Allen",
            fromAvatar: "avatars/Allen.jpg",
            preview: "Second main message",
          },
        }),
        rMsg("r1", "adv-p", "Perseus aside reply", 110, { replyTo: "u1" }),
      ],
      asideOverrides: { turnCount: 2, latestPreview: "Perseus aside reply" },
      bootFields: { config: asideTestConfig() },
    });

    // Persisted forwardRef renders inside the aside user row.
    const asideForward = app.container.querySelector('[id="aside-msg:u1"] .forward-ref')!;
    expect(asideForward).not.toBeNull();
    expect(asideForward.textContent).toContain("Allen");
    expect(asideForward.textContent).toContain("Second main message");

    // Enter live aside scope.
    fireEvent.click(q(app, ".aside-card-body")!);
    expect(q(app, ".aside-card-scoped")).not.toBeNull();

    // 1. Clicking single ↩ on a main-chat message attaches .quote-bar and stays in aside scope.
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .btn-quote")!);
    expect(q(app, ".aside-card-scoped")).not.toBeNull();
    expect(q(app, ".quote-bar-bundle")).toBeNull();
    expect(q(app, ".quote-bar")?.textContent).toContain("Allen");
    expect(q(app, ".quote-bar")?.textContent).toContain("Second main message");

    typeText(app, "Explain this main point");
    clickButton(app, "Send");
    const mainQuoteFrame = app.sock.frames("aside_send").at(-1)!;
    expect(mainQuoteFrame).toMatchObject({
      parentWorkspaceId: "w1",
      anchorMessageId: "m1",
      content: "Explain this main point",
      quote: {
        messageId: "m2",
        workspaceId: "w1",
        agentId: "a1",
        content: "Second main message",
      },
    });
    await recvApp(app, okFrame(mainQuoteFrame.requestId));
    expect(q(app, ".quote-bar")).toBeNull();
    expect(app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!.value).toBe("");

    // 2. Clicking single ↩ on an aside reply while scoped attaches .quote-bar and stays in aside scope.
    fireEvent.click(
      app.container.querySelector<HTMLButtonElement>('[id="aside-msg:r1"] .btn-quote')!,
    );
    expect(q(app, ".aside-card-scoped")).not.toBeNull();
    expect(q(app, ".quote-bar-bundle")).toBeNull();
    expect(q(app, ".quote-bar")?.textContent).toContain("Perseus");
    expect(q(app, ".quote-bar")?.textContent).toContain("Perseus aside reply");

    typeText(app, "Follow up on your point");
    clickButton(app, "Send");
    const asideQuoteFrame = app.sock.frames("aside_send").at(-1)!;
    expect(asideQuoteFrame).toMatchObject({
      parentWorkspaceId: "w1",
      anchorMessageId: "m1",
      content: "Follow up on your point",
      quote: {
        messageId: "r1",
        workspaceId: "aside-1",
        asideId: "aside-1",
        anchorMessageId: "m1",
        agentId: "adv-p",
        content: "Perseus aside reply",
      },
    });
    await recvApp(app, okFrame(asideQuoteFrame.requestId));
    expect(q(app, ".quote-bar")).toBeNull();

    // 3. Clicking card header Quote exits aside scope and attaches bundle quote to main composer.
    fireEvent.click(q(app, ".aside-quote-bundle-btn")!);
    expect(q(app, ".aside-card-scoped")).toBeNull();
    expect(q(app, ".quote-bar-bundle")).not.toBeNull();
    expect(q(app, ".quote-bundle-chip-name")?.textContent).toBe("Perseus");
  });
});
