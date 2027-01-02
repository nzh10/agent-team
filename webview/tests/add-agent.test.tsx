import { it, expect } from "vitest";
import { fireEvent, render, within } from "@testing-library/react";
import { AddAgentDialog } from "../src/workspace/dialogs";
import type { ComponentProps } from "react";
import type { CodexAuthState, ModelOption } from "../src/domain/client";
import { WorkspaceModals } from "../src/workspace/WorkspaceModals";
import { project, workspace } from "./helpers/fixtures";

const opus = "anthropic/claude-opus-5-5";
const gemini = "google/gemini-4-carbon";
const codex = "gpt-6-astra";
const models: ModelOption[] = [
  { id: opus, label: "Claude Opus 5.5", backend: "pi", effortLevels: ["low", "max"] },
  {
    id: gemini,
    label: "Gemini 4 Carbon",
    backend: "pi",
    effortLevels: ["low", "high"],
    defaultEffort: "high",
  },
  { id: codex, label: "GPT-6 Astra", backend: "codex" },
];
const signedOut: CodexAuthState = {
  cliAvailable: true,
  authenticated: false,
  status: "unauthenticated",
  checkedAt: 1,
};
const signedIn = { ...signedOut, authenticated: true, status: "authenticated" } as const;
const noop = () => {};
const preset = { name: "Kisara", avatar: "k", color: "#fff" };
const add = (props: Partial<ComponentProps<typeof AddAgentDialog>> = {}) => (
  <AddAgentDialog presets={[preset]} models={models} onClose={noop} onAdd={noop} {...props} />
);
function openModelList(view: ReturnType<typeof render>) {
  const trigger = view.getByRole("combobox", { name: "Model" });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  return { trigger, listbox: view.getByRole("listbox") };
}

it("selects the matching Gemini slug for a preset even if Pi only advertises the other pool", () => {
  const added: unknown[][] = [];
  const id = "google-ai-ultra/gemini-4-neon";
  const view = render(
    add({
      onAdd: (...args) => added.push(args),
      presets: [{ ...preset, model: "antigravity-acp/gemini-4-neon", effort: "high" }],
      models: [...models, { id, label: "Gemini 4 Neon", backend: "pi", effortLevels: ["high"] }],
    }),
  );
  expect(view.getByRole("combobox", { name: "Model" }).textContent).toContain("Gemini 4 Neon");
  expect(view.getByRole("combobox", { name: "Reasoning effort" }).textContent).toBe("high");
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(added).toEqual([["Kisara", id, "k", "#fff", "high"]]);
});

it("keeps a legacy ACP preset's implied effort when its model becomes canonical", () => {
  const added: unknown[][] = [];
  const canonical = "antigravity-acp/claude-opus-5-5";
  const view = render(
    add({
      onAdd: (...args) => added.push(args),
      presets: [{ ...preset, model: "antigravity-acp/claude-opus-5-5-high", name: "Perseus" }],
      models: [
        {
          id: canonical,
          label: "Claude Opus 5.5",
          backend: "pi",
          effortLevels: ["low", "medium", "high"],
        },
      ],
    }),
  );
  expect(view.getByRole("combobox", { name: "Model" }).textContent).toContain("Claude Opus 5.5");
  expect(view.getByRole("combobox", { name: "Reasoning effort" }).textContent).toBe("high");
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(added).toEqual([["Perseus", canonical, "k", "#fff", "high"]]);
});

it("disables Add and model picker when there is no usable model and no CLI for setup", () => {
  const view = render(
    add({
      models: models.filter((m) => m.backend === "codex"),
      codexAuth: { ...signedOut, cliAvailable: false, status: "unavailable" },
    }),
  );
  expect((view.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true);
  const trigger = view.getByRole("combobox", { name: "Model" }) as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
  expect(trigger.textContent).toContain("No models available");
  expect(view.queryByText("Codex (not signed in)")).toBeNull();
});

it("shows Add Agent only for its owning workspace when another project is sealed", () => {
  const projects = [
    project("sealed", { status: "sealed" }),
    project("active", { status: "active" }),
  ];
  const workspaces = projects.map(({ id }) =>
    workspace(id, { projectLink: { projectId: id, role: "lead" } }),
  );
  const catalog = {
    presets: [preset],
    models,
    codexAuth: signedIn,
    recheckingCodexAuth: false,
    hosts: [],
    dirSuggestions: { prefix: "", dirs: [] },
  };
  const added: unknown[][] = [];
  const actions = {
    recheckCodexAuth: noop,
    listDirs: noop,
    createWorkspace: noop,
    createProject: noop,
    createChat: noop,
    purgeArchived: noop,
    deleteArchivedMatches: noop,
    sealProject: noop,
    deleteProject: noop,
    addAgent: (...args: unknown[]) => {
      added.push(args);
    },
    interrupt: noop,
    setUiDialogDraft: noop,
    respondUiDialog: () => false,
  };
  const modal = (workspaceId: string) => (
    <WorkspaceModals
      dialogs={{
        base: { kind: "addAgent", workspaceId },
        closeBase: noop,
        codexSetupOpen: false,
        openCodexSetup: noop,
        closeCodexSetup: noop,
      }}
      projects={projects}
      workspaces={workspaces}
      catalog={catalog}
      actions={actions}
    />
  );
  const view = render(modal("sealed"));
  expect(view.queryByRole("dialog", { name: "Add Agent" })).toBeNull();

  view.rerender(modal("active"));
  expect(view.getByRole("dialog", { name: "Add Agent" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(added).toEqual([["active", "Kisara", opus, "k", "#fff", undefined]]);
});

it("offers one Gemini model per slug when both pools are available", () => {
  const catalog = ["antigravity-acp", "google-ai-ultra"].flatMap((pool) =>
    ["gemini-4-carbon", "gemini-helium"].map((slug) => ({
      id: pool + "/" + slug,
      label: slug === "gemini-helium" ? "Gemini Helium" : "Gemini 4 Carbon",
      backend: "pi" as const,
    })),
  );
  const { listbox } = openModelList(render(add({ models: catalog })));
  expect(within(listbox).getAllByRole("option", { name: "Carbon" })).toHaveLength(1);
  expect(within(listbox).getAllByRole("option", { name: "Helium" })).toHaveLength(1);
});

it("supports keyboard navigation and closes only the popover on Escape without dismissing AddAgentDialog", () => {
  let closed = 0;
  const view = render(add({ onClose: () => (closed += 1) }));
  const trigger = view.getByRole("combobox", { name: "Model" });
  trigger.focus();

  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(trigger, { key: "c" });
  expect(document.getElementById(trigger.getAttribute("aria-activedescendant")!)?.textContent).toBe(
    "Carbon",
  );

  // First Escape closes only the ModelSelect popover; AddAgentDialog stays open.
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByRole("listbox")).toBeNull();
  expect(closed).toBe(0);
  expect(document.activeElement).toBe(trigger);

  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(closed).toBe(1);
});
