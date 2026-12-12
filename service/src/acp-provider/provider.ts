import type {
  ApiStreamOptions,
  AssistantMessageEventStream,
  TranscriptContext,
  Model,
  Provider,
  RefreshModelsContext,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import { inspectAcpRuntime } from "./agy";
import { login } from "./constants";
import { loadConfig, type AntigravityAcpConfig } from "./config";
import {
  FALLBACK_MODELS,
  modelForAcpStream,
  projectModels,
  PROVIDER_ID,
  restoreModels,
} from "./models";
import { AntigravityRuntime } from "./runtime";

export interface AntigravityProviderBundle {
  provider: Provider<"antigravity-acp">;
  runtime: AntigravityRuntime;
}

export function createAntigravityProvider(
  runtime = new AntigravityRuntime(),
  { contextWindow }: Pick<AntigravityAcpConfig, "contextWindow"> = loadConfig(),
): AntigravityProviderBundle {
  const id = PROVIDER_ID;
  const catalog = (entries: readonly Model<"antigravity-acp">[]) =>
    entries.map((entry) => ({
      ...entry,
      provider: id,
      contextWindow: contextWindow ?? entry.contextWindow,
    }));
  let models = catalog(FALLBACK_MODELS);
  const provider: Provider<"antigravity-acp"> = {
    id,
    name: "Google Antigravity (agy CLI)",
    auth: {
      // Pi selects OAuth exclusively when the host auth store has a record for this
      // provider. Never consume its contents or return a credential for Pi to persist.
      oauth: {
        name: "Authentication managed by agy",
        login: () => Promise.reject(new Error(login)),
        refresh: () => Promise.reject(new Error(`Remove the expired Pi ACP credential. ${login}`)),
        toAuth() {
          const { error } = inspectAcpRuntime();
          return error ? Promise.reject(new Error(error)) : Promise.resolve({});
        },
      },
      apiKey: {
        name: "Authentication managed by agy",
        check() {
          return Promise.resolve(
            inspectAcpRuntime().ready ? { type: "api_key" as const, source: "agy CLI" } : undefined,
          );
        },
        resolve() {
          const { error } = inspectAcpRuntime();
          if (error) return Promise.reject(new Error(error));
          return Promise.resolve({ auth: {}, source: "agy CLI" });
        },
      },
    },
    getModels: () => models,
    async refreshModels(context: RefreshModelsContext) {
      if (!context.allowNetwork) {
        // Restore the last discovered catalog before Pi resolves startup model
        // patterns, so models outside the offline fallback stay selectable.
        const restored = catalog(restoreModels(context.stored?.models ?? []));
        if (restored.length === 0) return;
        await context.publish({
          update: () => {
            models = restored;
          },
        });
        return;
      }
      let discovered;
      try {
        discovered = catalog(projectModels(await runtime.discoverModels(context.signal)));
      } catch {
        // Startup refresh must not hide the conservative offline catalog when
        // authentication is absent, expired, or temporarily unavailable.
        return;
      }
      if (discovered.length === 0) return;
      await context.publish({
        persist: { models: discovered, checkedAt: Date.now() },
        update: () => {
          models = discovered;
        },
      });
    },
    stream(model, context, options) {
      return stream(runtime, modelForAcpStream(model, models), context, options);
    },
    streamSimple(model, context, options) {
      return stream(runtime, modelForAcpStream(model, models), context, options);
    },
  };
  return { provider, runtime };
}

function stream(
  runtime: AntigravityRuntime,
  model: Model<"antigravity-acp">,
  context: TranscriptContext,
  options: ApiStreamOptions<"antigravity-acp"> | SimpleStreamOptions | undefined,
): AssistantMessageEventStream {
  return runtime.stream(model, context, options).stream;
}
