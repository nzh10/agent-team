import { it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { AddAgentDialog, CodexSetupDialog, CODEX_LOGIN_COMMAND } from "../src/workspace/dialogs";
import { CODEX_SETUP_VALUE } from "../src/workspace/models";
import type { ComponentProps } from "react";
import type { CodexAuthState, ModelOption } from "../src/domain/client";
import { WorkspaceModals } from "../src/workspace/WorkspaceModals";
import { useWorkspaceDialogs } from "../src/workspace/useWorkspaceDialogs";
import { project, workspace } from "./helpers/fixtures";

const opus = "anthropic/claude-opus-5-5";
const gemini = "google/gemini-4-argon";
const codex = "gpt-6-astra";
const models: ModelOption[] = [
  { id: opus, label: "Opus", backend: "pi", effortLevels: ["low", "max"] },
  {
    id: gemini,
    label: "Gemini",
    backend: "pi",
    effortLevels: ["low", "high"],
    defaultEffort: "high",
  },
  { id: codex, label: "Astra", backend: "codex" },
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
const setup = (props: Partial<ComponentProps<typeof CodexSetupDialog>> = {}) => (
  <CodexSetupDialog
    codexAuth={signedOut}
    rechecking={false}
    onRecheck={noop}
    onClose={noop}
    {...props}
  />
);
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "execCommand");
});

it("adds with the chosen preset and drops an unsupported effort on a model change", () => {
  const onAdd = vi.fn();
  const view = render(
    add({
      onAdd,
      presets: [
        { ...preset, model: gemini, effort: "high" },
        { ...preset, name: "A", model: opus, effort: "max" },
      ],
    }),
  );
  const model = view.getByLabelText("Model") as HTMLSelectElement;
  const effort = view.getByLabelText("Reasoning effort") as HTMLSelectElement;
  expect([model.value, effort.value]).toEqual([gemini, "high"]);
  fireEvent.click(view.getByText("A"));
  expect([model.value, effort.value]).toEqual([opus, "max"]);
  fireEvent.change(model, { target: { value: gemini } });
  expect([...effort.options].map((o) => o.textContent)).toEqual(["default (high)", "low", "high"]);
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(onAdd).toHaveBeenCalledExactlyOnceWith("A", gemini, "k", "#fff", undefined);
});

it("selects the matching Gemini slug for a preset even if Pi only advertises the other pool", () => {
  const id = "google-ai-ultra/gemini-4-neon";
  const view = render(
    add({
      presets: [{ ...preset, model: "antigravity-acp/gemini-4-neon", effort: "high" }],
      models: [...models, { id, label: "Neon", backend: "pi", effortLevels: ["high"] }],
    }),
  );
  expect((view.getByLabelText("Model") as HTMLSelectElement).value).toBe(id);
  expect((view.getByLabelText("Reasoning effort") as HTMLSelectElement).value).toBe("high");
});

it("opens setup without adding an agent, unlocks after sign-in, and falls back on sign-out", () => {
  const onAdd = vi.fn();
  const onOpenCodexSetup = vi.fn();
  const form = (codexAuth: CodexAuthState) => add({ codexAuth, onAdd, onOpenCodexSetup });
  const view = render(form(signedOut));
  const model = view.getByLabelText("Model") as HTMLSelectElement;
  expect([...model.options].map((o) => o.value)).not.toContain(codex);
  fireEvent.change(model, { target: { value: CODEX_SETUP_VALUE } });
  expect(onOpenCodexSetup).toHaveBeenCalledOnce();
  expect(onAdd).not.toHaveBeenCalled();
  expect(model.value).toBe(opus);
  view.rerender(form(signedIn));
  fireEvent.change(model, { target: { value: codex } });
  expect(model.value).toBe(codex);
  view.rerender(form(signedOut));
  expect(model.value).toBe(opus);
});

it("disables Add when there is no usable model and no CLI for setup", () => {
  const view = render(
    add({
      models: models.filter((m) => m.backend === "codex"),
      codexAuth: { ...signedOut, cliAvailable: false, status: "unavailable" },
    }),
  );
  expect((view.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true);
  expect(view.queryByText("Codex (not signed in)")).toBeNull();
});

it("keeps setup open after failed Re-check and closes after successful retry", () => {
  const onRecheck = vi.fn();
  const onClose = vi.fn();
  const dialog = (props: Parameters<typeof setup>[0] = {}) =>
    setup({ onRecheck, onClose, ...props });
  const view = render(dialog());
  fireEvent.click(view.getByRole("button", { name: "Re-check" }));
  view.rerender(dialog({ rechecking: true }));
  expect((view.getByRole("button", { name: "Checking…" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  view.rerender(dialog({ codexAuth: { ...signedOut, status: "error", error: "daemon busy" } }));
  expect(view.getByRole("status").textContent).toContain("Check failed: daemon busy");
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Re-check" }));
  view.rerender(dialog({ rechecking: true }));
  view.rerender(dialog({ codexAuth: signedIn }));
  expect(onRecheck).toHaveBeenCalledTimes(2);
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "reports whether the login command was copied (allowed: %s)",
  async (allowed) => {
    const writeText = vi.fn(() =>
      allowed ? Promise.resolve() : Promise.reject(new Error("blocked")),
    );
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    document.execCommand = vi.fn().mockReturnValue(false);
    const view = render(setup());
    fireEvent.click(view.getByRole("button", { name: "Copy" }));
    await view.findByRole("button", { name: allowed ? "Copied" : "Copy failed" });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(CODEX_LOGIN_COMMAND);
  },
);

it("shows Add Agent only for its owning workspace when another project is sealed", () => {
  const projects = [
    project("sealed", { status: "sealed" }),
    project("active", { status: "active" }),
  ];
  const workspaces = projects.map(({ id }) =>
    workspace(id, { projectLink: { projectId: id, role: "lead" } }),
  );
  const { result } = renderHook(() =>
    useWorkspaceDialogs({ activeWsId: "sealed", projects, pendingDialogs: [] }),
  );
  const connection = {
    presets: [preset],
    models,
    codexAuth: signedIn,
    recheckingCodexAuth: false,
    recheckCodexAuth: noop,
    hosts: [],
    dirSuggestions: { prefix: "", dirs: [] },
    listDirs: noop,
    createWorkspace: noop,
    createProject: noop,
    purgeArchived: noop,
    sealProject: noop,
    deleteProject: noop,
    addAgent: vi.fn(),
    interrupt: noop,
    setUiDialogDraft: noop,
    respondUiDialog: () => false,
  };
  const modal = () => (
    <WorkspaceModals
      dialogs={result.current}
      projects={projects}
      workspaces={workspaces}
      connection={connection}
    />
  );
  act(() => result.current.openAddAgent("sealed"));
  const view = render(modal());
  expect(view.queryByRole("dialog", { name: "Add Agent" })).toBeNull();

  act(() => result.current.openAddAgent("active"));
  view.rerender(modal());
  expect(view.getByRole("dialog", { name: "Add Agent" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(connection.addAgent).toHaveBeenCalledExactlyOnceWith(
    "active",
    "Kisara",
    opus,
    "k",
    "#fff",
    undefined,
  );
});

it("does not treat a click event as a create-session path", () => {
  const { result } = renderHook(() =>
    useWorkspaceDialogs({ activeWsId: null, projects: [], pendingDialogs: [] }),
  );
  act(() => result.current.onCreateWorkspace("/repo"));
  expect(result.current.base).toEqual({ kind: "createSession", path: "/repo" });
  const onClick: () => void = result.current.onCreateWorkspace;
  const view = render(<button onClick={onClick}>New session</button>);
  fireEvent.click(view.getByRole("button", { name: "New session" }));
  expect(result.current.base).toEqual({ kind: "createSession", path: undefined });
});
