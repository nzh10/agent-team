import { ACP } from "../acp-provider/constants";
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

  async apply(
    rpc: PiRpcClient,
    route?: { model: string; effort?: string },
    isCurrent?: () => boolean,
  ) {
    const guard = () => {
      if (isCurrent && !isCurrent()) throw new Error("Pi startup identity mismatch");
    };
    const config = route ?? this.config;
    const m = this.find(config.model);
    if (config.model && !m && (route || config.model !== this.applied))
      throw Error(`Pi model not available: ${config.model}`);
    const changingModel = m && config.model && m.id !== this.applied;
    if (changingModel) {
      const selected = await rpc.call("set_model", { provider: m.provider, modelId: m.modelId });
      guard();
      // A native model change selects its own effective thinking level.
      this.effort = this.levels = undefined;
      this.applied = route ? selected && `${selected.provider}/${selected.id}` : m.id;
      if (this.applied !== m.id) throw Error(`Pi did not select model ${m.id}`);
    }
    if (!this.levels && (route || changingModel)) {
      this.levels = (await rpc.call("get_available_thinking_levels"))?.levels;
      guard();
    }
    if (route?.effort && !this.levels?.includes(route.effort))
      throw Error(`Pi model ${this.applied} has no effort ${route.effort}`);
    if (!route) {
      if (this.effort === undefined && config.effort && !this.levels?.includes(config.effort)) {
        this.effort = (await rpc.call("get_state")).thinkingLevel;
        guard();
      }
      this.validate();
    }
    if (config.effort && config.effort !== this.effort) {
      const requested = config.effort;
      await rpc.call("set_thinking_level", { level: requested });
      guard();
      this.effort = route ? undefined : requested;
    }
    if (this.effort === undefined) {
      this.effort = (await rpc.call("get_state")).thinkingLevel;
      guard();
    }
    if (route?.effort && this.effort !== route.effort)
      throw Error(`Pi did not select effort ${route.effort} for ${this.applied}`);
  }
}
