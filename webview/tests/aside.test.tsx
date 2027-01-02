import { act, fireEvent } from "@testing-library/react";
import asideEffort from "../../service/tests/corpus/aside-effort.json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentInfo,
  type AgentPreset,
  type AsideInfo,
  type Message,
  type ModelOption,
} from "../src/domain/client";
import { agent as makeAgent, message, workspace } from "./helpers/fixtures";
import { bootProjectApp, resetProjectApp, setupProjectApp } from "./helpers/projectApp";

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
    config: { presets },
    models: modelList,
    ...(withCodexAuth ? { codexAuth } : {}),
  };
}

function clickButton(app: ReturnType<typeof bootProjectApp>, name: string | RegExp): void {
  fireEvent.click(app.getByRole("button", { name }));
}

function bootAnchoredAside(
  opts: {
    parentAgents?: AgentInfo[];
    agents?: AgentInfo[];
    messages?: Message[];
    asideOverrides?: Partial<AsideInfo>;
    history?: Message[];
    bootFields?: Record<string, unknown>;
    noAside?: boolean;
  } = {},
) {
  const allen = adv("a1", "Allen");
  const parent = workspace("w1", {
    name: "fix-lock",
    agents: opts.parentAgents ?? [allen],
  });
  const aside = workspace("aside-1", {
    agents: opts.agents ?? [],
    messagesLoaded: true,
    messages: opts.messages ?? [],
    aside: makeAsideInfo("w1", "m1", opts.asideOverrides ?? {}),
  });
  const app = bootProjectApp([parent], [], "w1", {
    asides: opts.noAside ? [] : [aside],
    ...opts.bootFields,
  });
  app.history("w1", opts.history ?? [rMsg("m1", "a1", "Anchor", 50)]);
  return app;
}

describe("Message-anchored Aside", () => {
  beforeEach(() => setupProjectApp());
  afterEach(() => resetProjectApp());

  type AsideBootOpts = Parameters<typeof bootAnchoredAside>[0];
  const bootDraftPicker = async (opts: AsideBootOpts = {}) => {
    const app = bootAnchoredAside({
      history: [rMsg("m1", "a1", "Anchor", 100)],
      bootFields: { ...asideTestConfig(models, true) },
      ...opts,
      noAside: opts.noAside ?? true,
    });
    await act(() => vi.dynamicImportSettled());
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    await act(() => vi.dynamicImportSettled());
    return app;
  };

  it("inherits the parent's effort when inviting an advisor to a live Aside", async () => {
    const { parent, firstReply, joined } = asideEffort.live;
    const first = presetAgent("adv", "Perseus", firstReply.model, firstReply);
    const app = bootAnchoredAside({
      parentAgents: [presetAgent("a1", "Allen", parent.model, parent)],
      agents: [first],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", first.id, "GPT take", 110, { replyTo: "u1", effort: firstReply.effort }),
      ],
      asideOverrides: { turnCount: 2, latestPreview: "GPT take" },
      bootFields: asideTestConfig(
        models.map((model) =>
          model.id === "gemini-4-carbon" ? { ...model, id: joined.model } : model,
        ),
      ),
    });
    await act(() => vi.dynamicImportSettled());
    clickButton(app, "Expand");
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    await act(() => vi.dynamicImportSettled());
    clickButton(app, "Add advisors");
    await act(() => vi.dynamicImportSettled());
    clickButton(app, /gemini 4 carbon/i);
    expect(
      app.getByRole("combobox", { name: "Reasoning effort for gemini 4 carbon" }).textContent,
    ).toBe(parent.effort);
    const add = app.getByRole("button", { name: /^Add (?!advisors$)/ });
    fireEvent.click(add);
    expect(add.textContent).toBe("Adding…");
    expect(add).toHaveProperty("disabled", true);
  });

  it("inherits the parent's effort in the Aside draft", async () => {
    const { parent, advisor } = asideEffort.draft;
    const app = await bootDraftPicker({
      parentAgents: [presetAgent("a1", "Allen", parent.model, parent)],
      bootFields: asideTestConfig([
        modelOpt(advisor.model, "gemini 4 hydrogen", "pi", {
          effortLevels: ["low", "medium", "high", "xhigh"],
        }),
      ]),
    });
    clickButton(app, /gemini 4 hydrogen/i);
    expect(
      app.getByRole("combobox", { name: "Reasoning effort for gemini 4 hydrogen" }).textContent,
    ).toBe(parent.effort);
  });
});
