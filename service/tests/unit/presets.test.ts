import { describe, it, expect } from "vitest";
import {
  MODEL_OPTIONS,
  availableModelOptions,
  backendForModel,
  codexContextWindow,
  codexFastTier,
  codexModelId,
  defaultEffortForModel,
  effortLevelsForModel,
  findModelOption,
  isCodexCliAvailable,
  supportsAdaptiveThinking,
  supportsFastMode,
} from "../../src/config/presets";

describe("codex model presets", () => {
  it("filters unauthenticated native codex models while keeping Pi openai-codex/* models intact", () => {
    const piModels = [
      {
        id: "openai-codex/gpt-5.4",
        provider: "openai-codex",
        modelId: "gpt-5.4",
        name: "GPT-5.4 (Pi)",
        effortLevels: ["low", "high"],
      },
      {
        id: "anthropic/claude-opus-5-5",
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        name: "Opus 5.5",
      },
    ];

    const gated = availableModelOptions(piModels, { codexAuthenticated: false });
    expect(gated.some((m) => m.backend === "codex")).toBe(false);
    expect(gated.map((m) => [m.id, m.backend])).toEqual([
      ["anthropic/claude-opus-5-5", "pi"],
      ["openai-codex/gpt-5.4", "pi"],
    ]);

    const unlocked = availableModelOptions(piModels, { codexAuthenticated: true });
    expect(unlocked.filter((m) => m.backend === "codex")).toEqual(MODEL_OPTIONS);
    expect(unlocked.some((m) => m.id === "openai-codex/gpt-5.4" && m.backend === "pi")).toBe(true);
  });

  it("offers only the curated long-context codex options when its CLI is available", () => {
    const picker = [
      ["gpt-6.2-sol[1m]", "GPT-6.2-Sol (1M)"],
      ["gpt-6.3-astra[1m]", "GPT-6.3-Astra (1M)"],
      ["gpt-6.2-astra[1m]", "GPT-6.2-Astra (1M)"],
      ["gpt-6.1-terra[1m]", "GPT-6.1 Terra (1M)"],
      ["gpt-6-luna[1m]", "GPT-6-Luna (1M)"],
    ];
    expect(MODEL_OPTIONS.every((m) => m.backend === "codex")).toBe(true);
    expect(MODEL_OPTIONS.map(({ id, label }) => [id, label])).toEqual(
      isCodexCliAvailable() ? picker : [],
    );
  });

  it("keeps exact metadata and wire options for picker and saved session IDs", () => {
    const catalog = [
      ["gpt-6.3-astra", 272_000, "low"],
      ["gpt-6.2-sol", 500_000, "low"],
      ["gpt-6.2-astra", 272_000, "low"],
      ["gpt-6.1-terra", 500_000, "low"],
      ["gpt-6.1-sol", 500_000, "low"],
      ["gpt-6-astra", 272_000, "medium"],
      ["gpt-6-sol", 272_000, "medium"],
      ["gpt-6-luna", 272_000, "medium"],
      ["gpt-5.6-sol", 272_000, "low"],
      ["gpt-5.6-terra", 272_000, "medium"],
      ["gpt-5.6-luna", 272_000, "medium"],
    ] as const;
    for (const [id, window, defaultEffort] of catalog) {
      const effortLevels = ["low", "medium", "high", "xhigh", "max"];
      if (!id.endsWith("-luna")) effortLevels.push("ultra");
      for (const suffix of ["", "[1m]"]) {
        const option = id + suffix;
        expect(findModelOption(option)).toMatchObject({
          id: option,
          backend: "codex",
          fastTier: "priority",
          defaultEffort,
          effortLevels,
          contextWindow: suffix ? 872_000 : window,
        });
        expect(codexModelId(option)).toBe(id);
        expect(codexContextWindow(option)).toBe(suffix ? 872_000 : null);
      }
    }
    expect(codexContextWindow("provider/model[1m]")).toBeNull();
  });

  it("retains native gpt-5.5 metadata for existing sessions but not the picker", () => {
    expect(findModelOption("gpt-5.5")).toEqual({
      id: "gpt-5.5",
      label: "GPT-5.5",
      backend: "codex",
      defaultEffort: "medium",
      effortLevels: ["low", "medium", "high", "xhigh"],
      contextWindow: 272_000,
      fastTier: "priority",
    });
    expect(MODEL_OPTIONS.some((m) => m.id === "gpt-5.5")).toBe(false);
    expect(backendForModel("openai-codex/gpt-6.2-astra")).toBe("pi");
  });

  it("knows codex fast mode and effort", () => {
    expect(supportsFastMode("gpt-6-astra[1m]")).toBe(true);
    expect(codexFastTier("gpt-6-astra")).toBe("priority");
    expect(defaultEffortForModel("gpt-6-astra")).toBe("medium");
    expect(effortLevelsForModel("gpt-5.5")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(supportsFastMode("unknown-model")).toBe(false);
    expect(supportsAdaptiveThinking("gpt-6-astra")).toBe(false);
  });

  it("routes known and unknown gpt ids to codex and all other models to Pi", () => {
    expect(backendForModel("gpt-5.6-luna[1m]")).toBe("codex");
    expect(backendForModel("gpt-7-unknown")).toBe("codex");
    expect(backendForModel("anthropic/claude-opus-6")).toBe("pi");
    expect(backendForModel("provider/model")).toBe("pi");
    expect(backendForModel("unknown-model")).toBe("pi");
  });
});
