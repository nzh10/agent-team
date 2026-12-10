import { ACP } from "./acp/auth";
import * as path from "node:path";
import { readJson } from "../storage/atomic-write";
import type { PiRpcClient, Payload } from "./pi-rpc";
import type { CommandInfo, SessionConfig } from "./types";
import type { PiAvailableModel } from "../config/presets";

export class PiModelsFilteredError extends Error {}

type Model = Payload<"get_available_models">["models"][number];
type Commands = Payload<"get_commands">["commands"];

// Pi handles /compact inside its RPC loop without advertising it in get_commands.
const compact: CommandInfo = {
  name: "compact",
  source: "pi",
  description: "Compact conversation context",
  argumentHint: "[instructions]",
};

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function metadata(model: Model): PiAvailableModel {
  const { id: modelId, provider, name, contextWindow, reasoning, thinkingLevelMap: map } = model;
  const id = `${provider}/${modelId}`;
  // Standard reasoning tiers default to enabled unless explicitly mapped to null;
  // extended tiers (xhigh, max) require an explicit provider mapping entry.
  const effortLevels = reasoning
    ? levels.filter(
        (l) => map?.[l] !== null && ((l !== "xhigh" && l !== "max") || map?.[l] !== undefined),
      )
    : ["off"];
  const variants =
    provider === ACP && map
      ? Object.values(map).filter((v): v is string => typeof v === "string" && v.length > 0)
      : [];
  return {
    id,
    modelId,
    provider,
    name,
    contextWindow,
    reasoning,
    effortLevels,
    ...(variants.length > 0 && { variants }),
  };
}

export class PiCatalog {
  models: PiAvailableModel[] = [];
  applied?: string;
  effort?: string;
  levels?: string[];
  commands: CommandInfo[] = [];

  load(models: Model[], commands: Commands, agentDir: string, catalogOnly?: boolean) {
    const native = commands.map((c) => {
      const { name, source, description = "" } = c;
      return { name, source, description, argumentHint: "" };
    });
    this.commands = [compact, ...native];

    const { enabledModels: filters } =
      readJson<{ enabledModels?: unknown }>(agentDir, "settings.json") ?? {};
    this.models = models.map(metadata);
    if (Array.isArray(filters) && filters.length) {
      // path.matchesGlob treats '/' as a directory separator, so flatten provider/model
      // separators first so a single '*' wildcard can span across 'provider/model'.
      const flat = (id: string) => id.replaceAll("/", ":");
      const match = (id: string) =>
        filters.some((p) => typeof p === "string" && path.matchesGlob(flat(id), flat(p)));
      this.models = this.models.filter((m) => match(m.id) || match(m.modelId));
    }
    if (catalogOnly && models.length && !this.models.length)
      throw new PiModelsFilteredError("No Pi models matched enabledModels");
  }

  find(id = this.applied) {
    return this.models.find((m) => m.id === id || m.modelId === id);
  }

  constructor(
    private config: SessionConfig,
    private clear: (warning: string) => void,
  ) {}

  validate() {
    const config = this.config;
    const { effort } = config;
    if (effort && this.levels?.length && !this.levels.includes(effort)) {
      delete config.effort;
      this.clear(`${this.applied} has no effort ${effort}; using ${this.effort}.`);
    }
  }

  async apply(rpc: PiRpcClient, isCurrent?: () => boolean) {
    const guard = () => {
      if (isCurrent && !isCurrent()) throw new Error("Pi startup identity mismatch");
    };
    const config = this.config;
    if (config.model && config.model !== this.applied) {
      const m = this.find(config.model);
      if (!m) throw Error(`Pi model not available: ${config.model}`);
      await rpc.call("set_model", { provider: m.provider, modelId: m.modelId });
      guard();
      const levels = (await rpc.call("get_available_thinking_levels"))?.levels;
      guard();
      this.applied = m.id;
      this.levels = levels;
    }
    this.validate();
    if (config.effort && config.effort !== this.effort) {
      const requested = config.effort;
      await rpc.call("set_thinking_level", { level: requested });
      guard();
      this.effort = requested;
    }
  }
}
