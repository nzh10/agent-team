import {
  createBashToolDefinition,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { once } from "node:events";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import piBashTimeout from "./pi-bash-timeout";
import piTransientRetry from "./pi-transient-retry";
import { PanelSocket, type ToPi } from "./panel-socket";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { READ_ONLY_PI_TOOLS } from "../../../shared/aside";
import { oauthAdapters, type OAuthQuotaContext } from "../quota/oauth";
import { QuotaAdapterRegistry } from "../quota/registry";
import type { QuotaWindow } from "../quota/schema";
import * as provider from "./acp/adapter";
import { ACP } from "./acp/auth";
import { registerAcpCompaction } from "./acp/compaction";
import {
  acpCheckpointDetector,
  projectAcpReminders,
  readAcpSessionId,
  type AcpReminder,
} from "./acp/checkpoint-reminder";
import type * as Wire from "./panel-dispatch";
import { row as object } from "./pi-values";
import { childCompletion, childStarted } from "./panel-dispatch";
import { futureReset, headerReset, notRecoverable } from "../quota/reset";
import * as recovery from "./pi-recovery";
import { GOOGLE_AI_ULTRA, piUltraLimit } from "./pi-ultra-limit";

type QuotaContext = OAuthQuotaContext &
  Parameters<typeof provider.antigravityAdapter.isConfigured>[0];
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
const bus = "subagents:rpc:v1";
const resetLabel = ({ resetsAt }: QuotaWindow) =>
  resetsAt ? ` (resets ${new Date(resetsAt).toISOString()})` : "";

function supportsToolActivation(model: ExtensionContext["model"]) {
  const compat = object(model?.compat);
  if (compat.supportsMidConvoSystemMessages !== true) return false;
  switch (model?.api) {
    case "anthropic-messages":
      return compat.supportsMidConvoToolChanges === true;
    case "openai-completions":
      return compat.supportsMidConvoToolAdditions === true;
    case "openai-responses":
    case "openai-codex-responses":
    case "azure-openai-responses":
      return compat.supportsAdditionalTools === true || compat.supportsToolSearch === true;
    default:
      return false;
  }
}

function registryFingerprint(agentDir: string | undefined) {
  if (!agentDir) return;
  try {
    return ["auth.json", "models.json"]
      .map((name) => {
        const stat = statSync(join(agentDir, name), { throwIfNoEntry: false });
        return stat ? `${stat.mtimeMs}:${stat.size}` : "missing";
      })
      .join("/");
  } catch {
    // An inaccessible path isn't evidence of a change.
  }
}

async function registerChildExtensions(root: string, sessionId: string, acpEntry?: string) {
  const module = pathToFileURL(join(root, "bundle/required-child-extensions.js"));
  // @ts-expect-error The service checks CommonJS types, but esbuild emits this entry as ESM.
  const bashTimeout = new URL("./pi-bash-timeout.mjs", import.meta.url);
  // @ts-expect-error The service checks CommonJS types, but esbuild emits this entry as ESM.
  const transientRetry = new URL("./pi-transient-retry.mjs", import.meta.url);
  const extensions = [
    { id: "yaat-bash-timeout", path: realpathSync(fileURLToPath(bashTimeout)) },
    { id: "yaat-transient-retry", path: realpathSync(fileURLToPath(transientRetry)) },
  ];
  if (acpEntry) extensions.push({ id: ACP, path: realpathSync(acpEntry) });
  const options = { sessionId, extensions };
  type Register = (opts: typeof options) => { dispose(): void };
  const api = (await import(module.href)) as { registerRequiredChildExtensions: Register };
  return api.registerRequiredChildExtensions(options);
}

export default function piExtension(pi: ExtensionAPI) {
  piBashTimeout(pi);
  piTransientRetry(pi);
  registerAcpCompaction(pi);
  const registry = new QuotaAdapterRegistry<QuotaContext>([
    provider.antigravityAdapter,
    ...oauthAdapters(),
  ]);
  const quota = ({ modelRegistry }: ExtensionContext): QuotaContext => ({
    modelRegistry,
    events: pi.events,
    hasOAuth: (id) =>
      modelRegistry.getProviderAuthStatus(id).source === "stored" &&
      modelRegistry.getAll().some((m) => m.provider === id && modelRegistry.isUsingOAuth(m)),
    token: async (id) => {
      const result = await modelRegistry.getProviderAuth(id);
      if (result?.source !== "OAuth") return;
      const bearer = result.auth.headers?.Authorization;
      const token = typeof bearer === "string" ? /^Bearer (.+)$/.exec(bearer)?.[1] : undefined;
      return result.auth.apiKey ?? token;
    },
  });

  const env = process.env;
  const readOnly = env.YAAT_READ_ONLY === "1";
  const readOnlyTools = new Set<string>(READ_ONLY_PI_TOOLS);
  const readOnlyPanelTools = new Set<string>();
  let searchEnabled = false;
  if (readOnly) {
    pi.on("tool_call", (event) => {
      if (
        !readOnlyTools.has(event.toolName) &&
        !readOnlyPanelTools.has(event.toolName) &&
        !(searchEnabled && event.toolName === "tool_search")
      ) {
        return {
          block: true,
          reason: "Read-only aside session: only read, grep, find, ls tools are allowed.",
        };
      }
    });
  }
  const token = env.YAAT_PANEL_TOKEN;
  const port = Number(env.YAAT_PANEL_PORT),
    key = env.YAAT_PANEL_KEY;
  let peer: PanelSocket | undefined;
  const life = new AbortController();
  const signal = life.signal;
  let started = false;

  signal.addEventListener("abort", () => peer?.close(), { once: true });
  const note = (op: Wire.PanelEvent) => {
    if (peer && !peer.signal.aborted) peer.send(op);
  };

  pi.registerCommand("quota", {
    description: "Show account quota across configured providers",
    handler: async (_args, ctx) => {
      const samples = await Promise.all(
        registry.ids.map((id) => registry.read(id, quota(ctx), ctx.signal)),
      );
      if (started) for (const snapshot of samples) void note({ kind: "quota", snapshot });
      const lines = samples.flatMap((s) => [
        s.reason ? `${s.provider}: ${s.reason}` : s.provider,
        ...s.groups.flatMap((g) =>
          g.windows.map((w) => `${w.label}: ${w.usedPct}%${resetLabel(w)}`),
        ),
      ]);
      ctx.ui.notify(lines.join("\n"));
    },
  });

  // Do not open a panel connection if a detached child loads this via ambient settings.
  if (!port || !key || !token || env.PI_SUBAGENT_CHILD) return;

  let toolset: Wire.PanelToolsetFrame | undefined;
  let connected = false;
  const owned = new Map<string, { signature: string; definition: Tool }>();
  const names = () => toolset?.tools.map((t) => t.name).filter((name) => owned.has(name)) ?? [];
  // A role or model can select a tool eagerly. Only search activations survive a demotion.
  const eagerOnly = new Set<string>();
  const canSearch = (model: ExtensionContext["model"]) =>
    supportsToolActivation(model) &&
    pi.getAllTools().some((t) => t.name === "tool_search" && t.reachesTools);
  function select(active: string[], search: boolean) {
    const selected = new Set(
      active.filter((name) => (readOnly ? readOnlyTools.has(name) : !owned.has(name))),
    );
    if (!connected) return [...selected];
    for (const tool of toolset?.tools ?? []) {
      if (!owned.has(tool.name)) continue;
      if (tool.tier === "deferred") {
        const activated = active.includes(tool.name) && !eagerOnly.has(tool.name);
        if (search) {
          selected.add("tool_search");
          eagerOnly.delete(tool.name);
          if (!activated) continue;
        } else if (!activated) eagerOnly.add(tool.name);
      }
      selected.add(tool.name);
    }
    return [...selected];
  }

  // Withdraw only the search activation that YAAT supplied. Pi and other extensions
  // may already have selected the same loader for their own tools.
  let addedSearch = false;
  function syncSelection(active: string[], search: boolean) {
    const base = addedSearch ? active.filter((name) => name !== "tool_search") : active;
    const next = select(base, search);
    addedSearch = !base.includes("tool_search") && next.includes("tool_search");
    pi.setActiveTools(next);
    return next;
  }

  function hide(name: string) {
    const entry = owned.get(name);
    if (!entry || entry.definition.exposure === "hidden") return;
    entry.definition = { ...entry.definition, exposure: "hidden" };
    pi.registerTool(entry.definition);
  }

  function apply(next: Wire.PanelToolsetFrame, restore: string[]) {
    if (readOnly) {
      next = {
        ...next,
        tools: next.tools.filter((tool) => tool.access === "read" && tool.name !== "ask_questions"),
      };
    }
    if (signal.aborted || (toolset && next.version <= toolset.version && connected)) return;
    if (toolset && next.version <= toolset.version) next = toolset;
    const previousActive = new Set([...pi.getActiveTools(), ...restore]);
    const existing = new Set(pi.getAllTools().map(({ name }) => name));
    for (const name of owned.keys()) {
      if (!next.tools.some((tool) => tool.name === name)) {
        hide(name);
        eagerOnly.delete(name);
      }
    }
    for (const { name, description, schema, tier, access } of next.tools) {
      const signature = JSON.stringify({ description, schema, tier, access });
      const entry = owned.get(name);
      if (
        (entry?.signature === signature && entry.definition.exposure !== "hidden") ||
        (!entry && existing.has(name))
      )
        continue;
      const previousTier = toolset?.tools.find((tool) => tool.name === name)?.tier;
      if (
        tier === "core" &&
        previousTier !== "core" &&
        !(previousTier === "deferred" && previousActive.has(name))
      )
        eagerOnly.add(name);
      const execute: Tool["execute"] = async (callId, params: unknown, cancel = signal) => {
        const op = { kind: "call" as const, name, params, callId };
        if (!connected || !peer) throw new Error("Panel connection unavailable");
        const { text, isError } = (await peer.request(op, cancel)) as {
          text: string;
          isError: boolean;
        };
        if (isError) throw new Error(text);
        return { content: [{ type: "text", text }], details: {} };
      };
      const parameters = schema as Tool["parameters"];
      const definition: Tool = {
        name,
        label: name,
        description,
        parameters,
        execute,
        annotations: { readOnlyHint: access === "read" },
        exposure:
          name === "ask_questions" ? "model-only" : tier === "deferred" ? "deferred" : "direct",
      };
      pi.registerTool(definition);
      owned.set(name, { signature, definition });
    }
    toolset = next;
    if (readOnly) {
      readOnlyPanelTools.clear();
      for (const tool of next.tools) {
        if (owned.has(tool.name)) readOnlyPanelTools.add(tool.name);
      }
    }
  }

  async function subagents<T = unknown>(method: string, params?: unknown, ms = 3000) {
    const requestId = randomUUID();
    type Reply = { success: boolean; data: T; error?: { message?: string } };
    let off = () => {};
    const promise = new Promise<Reply>((resolve) => {
      off = pi.events.on(`${bus}:reply:${requestId}`, (value) => resolve(value as Reply));
    });
    try {
      pi.events.emit(`${bus}:request`, { version: 1, requestId, method, params });
      const reply = await Promise.race([promise, delay(ms, null, { signal })]);
      if (!reply?.success) throw new Error(reply?.error?.message ?? `Subagents ${method} failed`);
      return reply.data;
    } finally {
      off();
    }
  }

  async function answer(
    socket: PanelSocket,
    f: Wire.PanelRequest & { id: string },
    ctx: ExtensionContext,
  ) {
    const reply = { kind: "reply" as const, id: f.id };
    try {
      const result =
        f.kind === "quota"
          ? await registry.read(f.provider, quota(ctx), socket.signal, f)
          : await subagents(f.method, f.params);
      if (!socket.signal.aborted) socket.send({ ...reply, result });
    } catch (error) {
      if (!socket.signal.aborted) socket.send({ ...reply, error: String(error).slice(0, 1024) });
    }
  }

  async function start(ctx: ExtensionContext) {
    const m = ctx.sessionManager;
    if (started || m.getHeader()?.parentSession) return;
    started = true;

    const seconds = provider.acpOverlayTimeoutSeconds(env);
    if (
      !readOnly &&
      seconds !== undefined &&
      seconds > 180 &&
      pi.getActiveTools().includes("bash") &&
      pi
        .getAllTools()
        .some((tool) => tool.name === "bash" && tool.sourceInfo?.path === "builtin:bash")
    ) {
      // ACP 0.1.26 clamps only builtin:bash to 150s. Keep Pi's implementation,
      // including shell settings, and cap valid calls below the overlay deadline.
      // Use Pi's effective settings accessors: getShellPath expands ~ and file URLs.
      const settings = SettingsManager.inMemory(pi.getSettings?.());
      const bash = createBashToolDefinition(ctx.cwd, {
        shellPath: settings.getShellPath(),
        commandPrefix: settings.getShellCommandPrefix(),
      });
      pi.registerTool({
        ...bash,
        execute(id, args, signal, update, current) {
          const requested = args.timeout;
          const cap = Math.max(1, seconds - 10);
          // Leave invalid timeouts to Pi, including values beyond Node's timer range.
          const capped =
            current.model?.provider === ACP &&
            requested !== undefined &&
            requested > cap &&
            requested <= 2_147_483_647 / 1000;
          return bash.execute(
            id,
            capped ? { ...args, timeout: cap } : args,
            signal,
            update,
            current,
          );
        },
      });
    }

    const root = env.YAAT_PI_SUBAGENTS_ROOT;
    const required = root
      ? await registerChildExtensions(root, m.getSessionId(), env.YAAT_PI_ANTIGRAVITY_ENTRY)
      : undefined;
    if (signal.aborted) return required?.dispose();
    signal.addEventListener("abort", () => required?.dispose(), { once: true });

    let subagentsSessionId: string | null = null;
    type Ping = { session: { sessionId: string } };
    for (let i = 0; root && i < 12 && !subagentsSessionId && !signal.aborted; i++) {
      const ping = await subagents<Ping>("ping", undefined, 250).catch(() => null);
      subagentsSessionId = ping?.session.sessionId ?? null;
    }

    const report: Wire.PanelReadyReport = {
      quotaProviders: registry.ids.filter((id) => registry.configured(id, quota(ctx))),
      subagentsSessionId,
      ownerToolNames: [],
      requiredExtensionsRegistered: !!required,
    };

    let restore: string[] = [];
    while (!signal.aborted) {
      try {
        const socket = (peer = PanelSocket.connect(port, key!, token!));
        socket.read<ToPi>((frame) => {
          if (frame.kind === "auth_error") return life.abort();
          if (!connected && frame.kind !== "toolset") return socket.close();
          if (frame.kind === "toolset") {
            apply(frame, restore);
            connected = true;
            searchEnabled = canSearch(ctx.model);
            syncSelection([...pi.getActiveTools(), ...restore], searchEnabled);
            restore = [];
            report.ownerToolNames = names();
            socket.send({ kind: "ready", report });
          } else if (frame.kind === "call_reply") socket.resolve(frame);
          else if (frame.kind === "quota" || frame.kind === "subagents")
            void answer(socket, frame, ctx);
        });
        await once(socket.socket, "close");
      } catch {
        /* Reconnect and receive a fresh snapshot. */
      }
      peer?.close();
      peer = undefined;
      if (connected)
        restore = pi.getActiveTools().filter((name) => owned.has(name) && !eagerOnly.has(name));
      connected = false;
      if (readOnly) readOnlyPanelTools.clear();
      for (const name of owned.keys()) hide(name);
      syncSelection(pi.getActiveTools(), false);
      await delay(250, undefined, { signal }).catch(() => undefined);
    }
  }

  let fingerprint: string | undefined;
  let retry: { fingerprint: string; at: number } | undefined;

  // Pi serializes session_start handlers; the bus responder may be registered after us.
  pi.on("session_start", (_e, ctx) => {
    fingerprint = registryFingerprint(env.PI_CODING_AGENT_DIR);
    void start(ctx).catch(() => life.abort());
  });

  for (const event of [
    "subagent:async-started",
    "subagent:jobs-changed",
    "subagent:child-status",
    "subagent:async-complete",
    "subagent:process-terminal",
  ]) {
    const off = pi.events.on(event, (value) => {
      const completion = event === "subagent:async-complete" ? childCompletion(value) : undefined;
      const started = event === "subagent:async-started" ? childStarted(value) : undefined;
      void note({ kind: "jobs_changed", completion, started });
    });
    signal.addEventListener("abort", off, { once: true });
  }

  pi.on("session_shutdown", () => life.abort());

  const checkpointReminder = acpCheckpointDetector(env.PI_CODING_AGENT_DIR);
  let pendingReminder: AcpReminder | undefined;
  pi.on("agent_settled", () => {
    pendingReminder = undefined;
  });

  let paired: ReturnType<typeof recovery.decodePiPairedPrompt>;
  pi.on("input", ({ source, text }) => {
    paired = started && source === "rpc" ? recovery.decodePiPairedPrompt(text, token) : undefined;
    if (paired) return { action: "transform", text: paired.userText };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    pendingReminder = undefined;
    if (!started) return;
    // Claim the pair before yielding; queued input can arrive during the refresh.
    const pair =
      event.messageType === "user" && event.prompt === paired?.userText ? paired : undefined;
    if (pair) paired = undefined;

    const current = registryFingerprint(env.PI_CODING_AGENT_DIR);
    if (
      current !== undefined &&
      current !== fingerprint &&
      !(retry?.fingerprint === current && Date.now() < retry.at) &&
      typeof ctx.modelRegistry?.refresh === "function"
    ) {
      try {
        await ctx.modelRegistry.refresh({ allowNetwork: false });
        // Pi reports invalid models.json separately and uses its fallback catalog.
        // A corrected file gets a new fingerprint; don't reprocess the same invalid file.
        fingerprint = current;
        retry = undefined;
      } catch {
        retry = { fingerprint: current, at: Date.now() + 1000 };
      }
    }

    const options = event.systemPromptOptions;
    const search = canSearch(ctx.model);
    if (connected && search !== searchEnabled) {
      // Pi starts each turn from its base loadout. Persist a model switch there as well.
      searchEnabled = search;
      const active = syncSelection(pi.getActiveTools(), search);
      options.selectedTools = [
        ...options.selectedTools.filter(
          (name) => !owned.has(name) && (name !== "tool_search" || active.includes(name)),
        ),
        ...active.filter((name) => owned.has(name)),
      ];
    }
    options.selectedTools = select(options.selectedTools, search);
    options.sections.agent_team_panel = connected ? (toolset?.instructions ?? "") : "";
    const instructions = provider.providerInstructions(ctx.model?.provider);
    if (instructions) options.sections.provider_panel = instructions;
    else delete options.sections.provider_panel;

    let reminder: AcpReminder | undefined;
    if (event.messageType === "user" && ctx.model?.provider === ACP) {
      const next = recovery.authenticatePiRecoveryMessage(
        { role: "user", content: [{ type: "text", text: event.prompt }] },
        token,
      );
      reminder = checkpointReminder(ctx.sessionManager, options.sections, next);
    }

    if (!pair) {
      pendingReminder = reminder;
      return;
    }
    const { panelContext: content, reportId } = pair;
    const customType = recovery.PI_PANEL_CONTEXT_TYPE;
    // Pi appends this after the original user message; ACP sees it as the current request.
    const details = { reportId, ...(reminder && { yaatAcpReminder: reminder }) };
    return { message: { customType, content, display: true, details } };
  });

  // Carry 429/SSE reset hints across transport hooks until `message_end` sees the assistant error.
  let reset: number | undefined, detail: string | undefined;
  let ultraReset: { model: string; at: number } | undefined;
  pi.on("turn_start", () => {
    reset = detail = ultraReset = undefined;
  });

  pi.on("after_provider_response", ({ status, headers }, ctx) => {
    detail = undefined;
    reset = status === 429 ? headerReset(headers) : undefined;
    ultraReset = undefined;
    if (status === 429 && ctx.model?.provider === GOOGLE_AI_ULTRA) {
      const seconds = Number(headers["retry-after"]);
      const at = seconds >= 300 ? futureReset(Date.now() / 1000 + seconds) : undefined;
      if (at) ultraReset = { model: ctx.model.id, at };
    }
  });

  pi.on("provider_stream_event", ({ data }) => {
    const f = object(data);
    const failed = f.type === "response.failed" ? object(f.response).error : undefined;
    const error = object(failed ?? (f.type === "error" ? (f.error ?? f) : undefined));
    const code = String(error.code ?? error.type);
    if (["usage_limit_reached", "rate_limit_exceeded", "rate_limit_error"].includes(code)) {
      detail = typeof error.message === "string" ? error.message : code;
      reset = futureReset(error.resets_at) ?? reset;
    } else reset = detail = undefined;
  });

  pi.on("message_end", ({ message }) => {
    if (!started) return;
    if (message.role === "assistant") {
      const error = message.errorMessage ?? "";
      const limited =
        (detail && error.includes(detail)) ||
        /\b(?:429|rate[ _-]limit(?:ed|_exceeded)?|usage limit|too many requests)\b/i.test(error);
      const retry =
        message.provider === GOOGLE_AI_ULTRA
          ? message.api === "google-interactions" &&
            ultraReset?.model === message.model &&
            piUltraLimit(error, message.model)?.kind === "allowance" &&
            futureReset(ultraReset.at)
          : limited && !notRecoverable(error) && futureReset(reset);
      reset = detail = ultraReset = undefined;
      if (retry && message.stopReason === "error" && message.provider !== ACP)
        return { message: { ...message, yaatLimitReset: retry } };
    }
    const authenticated = recovery.authenticatePiRecoveryMessage(message, token);
    if (message.role === "user" && pendingReminder) {
      const yaatAcpReminder = pendingReminder;
      pendingReminder = undefined;
      return { message: { ...((authenticated ?? message) as typeof message), yaatAcpReminder } };
    }
    if (authenticated) return { message: authenticated as typeof message };
  });

  pi.on("context", ({ messages }) => {
    pendingReminder = undefined;
    const projected = recovery.projectPiRecoveryContext(messages) as typeof messages | undefined;
    return projected && { messages: projected };
  });

  pi.on("context_with_system", ({ messages }, ctx) => {
    projectAcpReminders(
      messages,
      ctx.model?.provider === ACP
        ? () => readAcpSessionId(env.PI_CODING_AGENT_DIR, ctx.sessionManager.getSessionId())
        : undefined,
    );
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!started || !ctx.model || ctx.signal?.aborted || event.outcome !== "completed") return;
    const id = event.message.role === "assistant" ? event.message.provider : ctx.model.provider;
    if (
      event.context.pendingMessages.length ||
      !provider.allowsBoundarySteer(id, env.YAAT_PI_ACP_BOUNDARY_STEER === "1")
    )
      return;
    // Pi must stay at the turn boundary until the host finishes claiming the input.
    await peer?.request({ kind: "steer", until: Date.now() + 2000 }).catch(() => undefined);
  });
}
