import type {
  ApiStreamOptions,
  AssistantMessageEventStream,
  TranscriptContext,
  Model,
  Provider,
  RefreshModelsContext,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import { AntigravityAcpError } from "./acp/errors";
import { NATIVE_PROVIDER_ID } from "./acp/native-cli";
import { hasSavedGoogleLogin, isGoogleLoginMarker } from "./auth";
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
  // A stored standalone OAuth record takes precedence over ambient auth in Pi.
  const id = runtime.usesNativeCli ? NATIVE_PROVIDER_ID : PROVIDER_ID;
  const catalog = (entries: readonly Model<"antigravity-acp">[]) =>
    entries.map((entry) => ({
      ...entry,
      provider: id,
      contextWindow: contextWindow ?? entry.contextWindow,
    }));
  let models = catalog(FALLBACK_MODELS);
  const provider: Provider<"antigravity-acp"> = {
    id,
    name: runtime.usesNativeCli ? "Google Antigravity (agy CLI)" : "Google Antigravity (ACP)",
    auth: runtime.usesNativeCli
      ? {
          apiKey: {
            name: "Authentication managed by agy",
            resolve() {
              return Promise.resolve({ auth: {}, source: "agy CLI" });
            },
          },
        }
      : {
          oauth: {
            name: "Google Antigravity (ACP)",
            loginLabel: "Sign in with Google",
            login() {
              return Promise.reject(
                new AntigravityAcpError(
                  "auth",
                  "Manage Antigravity ACP login on the host; interactive /login is not supported inside YAAT.",
                ),
              );
            },
            refresh(credential) {
              return Promise.resolve(credential);
            },
            toAuth(credential) {
              try {
                return Promise.resolve({ apiKey: savedGoogleLogin(credential.access) });
              } catch (error) {
                return Promise.reject(error instanceof Error ? error : new Error(String(error)));
              }
            },
          },
          apiKey: {
            name: "Antigravity Gemini API key",
            async check({ ctx, credential }) {
              if (credential?.key) return { type: "api_key", source: "Pi auth store" };
              if (await ctx.env("GEMINI_API_KEY"))
                return { type: "api_key", source: "GEMINI_API_KEY" };
              return undefined;
            },
            async resolve({ ctx, credential }) {
              const key = credential?.key ?? (await ctx.env("GEMINI_API_KEY"));
              if (key) {
                return {
                  auth: { apiKey: key },
                  source: credential?.key ? "Pi auth store" : "GEMINI_API_KEY",
                };
              }
              return undefined;
            },
          },
        },
    getModels: () => models,
    async refreshModels(context: RefreshModelsContext) {
      if (!context.allowNetwork) {
        if (runtime.usesNativeCli) return;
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
        const key = runtime.usesNativeCli
          ? undefined
          : context.credential?.type === "oauth"
            ? savedGoogleLogin(context.credential.access)
            : context.credential?.type === "api_key"
              ? context.credential.key
              : process.env.GEMINI_API_KEY?.trim();
        if (!key && !runtime.usesNativeCli) return;
        discovered = catalog(projectModels(await runtime.discoverModels(key, context.signal)));
      } catch {
        // Startup refresh must not hide the conservative offline catalog when
        // authentication is absent, expired, or temporarily unavailable.
        return;
      }
      if (discovered.length === 0) return;
      await context.publish({
        ...(runtime.usesNativeCli
          ? {}
          : { persist: { models: discovered, checkedAt: Date.now() } }),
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

function savedGoogleLogin(marker: string): string {
  if (!isGoogleLoginMarker(marker) || !hasSavedGoogleLogin()) {
    throw new AntigravityAcpError(
      "auth",
      "No saved Google login for this Pi profile. Run /login antigravity-acp.",
    );
  }
  return marker;
}

function stream(
  runtime: AntigravityRuntime,
  model: Model<"antigravity-acp">,
  context: TranscriptContext,
  options: ApiStreamOptions<"antigravity-acp"> | SimpleStreamOptions | undefined,
): AssistantMessageEventStream {
  return runtime.stream(model, context, options).stream;
}
