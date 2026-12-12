// Absorbed from pi-antigravity-acp-provider (f31079b).
// Copyright (c) 2026 pi-gemini-acp-provider contributors. Licensed under the MIT License (see ./LICENSE).
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { describeCredentialStorage, providerAcpEnvironment } from "./acp/credential-storage";
import { resolveAntigravityAcpEntry } from "./acp/process";
import {
  isPermissionMode,
  isToolActivityMode,
  permissionModeLabel,
  savePermissionMode,
  saveToolActivityMode,
  type PermissionMode,
} from "./config";
import { ACP_PROTOCOL_VERSION, ACP_SDK_VERSION, PACKAGE_VERSION } from "./constants";
import {
  PERMISSION_RESULT_KIND,
  PERMISSION_TOOL_NAME,
  type AntigravityConnectionFactory,
  type PermissionToolResult,
} from "./runtime";
import { acquireSharedRuntime, releaseSharedRuntime } from "./shared-runtime";
import { completeAntigravityArguments } from "./command-completions";
import { registerCompaction } from "./compaction";

export default function antigravityAcpExtension(pi: ExtensionAPI): void {
  registerAntigravityAcp(pi);
}

export function registerAntigravityAcp(
  pi: ExtensionAPI,
  connectionFactory?: AntigravityConnectionFactory,
): void {
  const shared = acquireSharedRuntime(connectionFactory);
  const { runtime, provider } = shared;
  pi.registerProvider(provider);
  registerCompaction(pi, runtime);

  function helperLoadout(names: string[], providerId: string | undefined): string[] {
    const helpers = [PERMISSION_TOOL_NAME];
    const registered = providerId === provider.id ? pi.getAllTools() : [];
    const required = helpers.filter(
      (name) =>
        registered.some((tool) => tool.name === name) &&
        (name !== PERMISSION_TOOL_NAME || runtime.getPermissionMode() !== "yolo"),
    );
    const next = names.filter((name) => !helpers.includes(name) || required.includes(name));
    for (const name of required) if (!next.includes(name)) next.push(name);
    return next.length === names.length && next.every((name, index) => name === names[index])
      ? names
      : next;
  }

  function syncHelperTools(providerId: string | undefined): void {
    const active = pi.getActiveTools();
    const next = helperLoadout(active, providerId);
    if (next !== active) pi.setActiveTools(next);
  }

  pi.registerTool({
    name: PERMISSION_TOOL_NAME,
    exposure: "model-only",
    defaultActive: false,
    label: "Antigravity ACP Permission",
    description:
      "Presents an Antigravity ACP permission request to the user. Only call IDs emitted by the provider are valid.",
    parameters: Type.Object({ requestId: Type.String({ minLength: 1, maxLength: 128 }) }),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const request = runtime.getPermission(params.requestId);
      if (!request)
        throw new Error("This Antigravity permission request is missing, expired, or already used");
      const labels = request.options.map(
        (option, index) => `${index + 1}. ${option.label} [${option.kind.replaceAll("_", " ")}]`,
      );
      let selected: string | undefined;
      try {
        selected = await ctx.ui.select(request.title, labels);
      } catch {
        // Print/RPC/headless modes deny when no interactive selector is available.
      }
      const selectedIndex = selected === undefined ? -1 : labels.indexOf(selected);
      const optionId = selectedIndex < 0 ? undefined : request.options[selectedIndex]?.id;
      const details: PermissionToolResult = {
        kind: PERMISSION_RESULT_KIND,
        requestId: request.id,
        ...(optionId === undefined ? {} : { optionId }),
        cancelled: optionId === undefined,
      };
      return {
        content: [
          {
            type: "text",
            text:
              optionId === undefined
                ? "Permission denied."
                : `Permission decision recorded: ${selected}`,
          },
        ],
        details,
      };
    },
  });

  const commandDefinition = {
    description: "Inspect or configure Google Antigravity ACP",
    getArgumentCompletions: completeAntigravityArguments,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const command = args.trim() || "doctor";
      if (command === "permissions" || command.startsWith("permissions ")) {
        let requested = command.slice("permissions".length).trim().replaceAll("-", "_");
        if (!requested) {
          const choices = [
            "yolo — allow commands and edits automatically (default)",
            "auto-edit — allow edits automatically; commands may ask",
            "default — ask before sensitive operations",
          ];
          const selected = await ctx.ui.select("Antigravity permission mode", choices);
          if (!selected) return;
          requested = selected.split(" ", 1)[0].replaceAll("-", "_");
        }
        if (!isPermissionMode(requested)) {
          ctx.ui.notify("Usage: /antigravity-acp permissions [default|auto-edit|yolo]", "warning");
          return;
        }
        const mode: PermissionMode = requested;
        await runtime.setPermissionMode(mode);
        syncHelperTools(ctx.model?.provider);
        savePermissionMode(mode);
        ctx.ui.notify(
          mode === "yolo"
            ? "Antigravity permission mode: yolo. Commands and edits may run without confirmation."
            : `Antigravity permission mode: ${permissionModeLabel(mode)}.`,
          mode === "yolo" ? "warning" : "info",
        );
        return;
      }
      if (command === "tool-activity" || command.startsWith("tool-activity ")) {
        let requested = command.slice("tool-activity".length).trim().toLowerCase();
        if (!requested) {
          const choices = [
            "compact — show one line when an Antigravity tool starts (default)",
            "off — hide Antigravity tool activity in thinking blocks",
            "full — show all Antigravity tool calls, updates, and output details",
          ];
          const selected = await ctx.ui.select("Antigravity tool activity", choices);
          if (!selected) return;
          requested = selected.split(" ", 1)[0]!;
        }
        if (!isToolActivityMode(requested)) {
          ctx.ui.notify("Usage: /antigravity-acp tool-activity [off|compact|full]", "warning");
          return;
        }
        runtime.setToolActivityMode(requested);
        saveToolActivityMode(requested);
        ctx.ui.notify(`Antigravity tool activity: ${requested}`, "info");
        return;
      }
      const verbose = command === "doctor --verbose";
      if (command !== "doctor" && command !== "status" && !verbose) {
        ctx.ui.notify(
          "Usage: /antigravity-acp [doctor|status|permissions|tool-activity]",
          "warning",
        );
        return;
      }
      let entry: string;
      try {
        entry = runtime.usesNativeCli
          ? `${runtime.nativeCliCommand()} acp`
          : resolveAntigravityAcpEntry();
      } catch (error) {
        entry = error instanceof Error ? error.message : String(error);
      }
      const snapshot = await runtime.snapshot(verbose);
      let runtimeInfo: string[];
      if (runtime.usesNativeCli) {
        runtimeInfo = [
          `Runtime: native agy CLI (externally managed); ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION}`,
          `Antigravity server: ${entry}`,
          "Authentication: managed by agy (not checked)",
        ];
      } else {
        const auth = runtime.inspectLocalAuth();
        runtimeInfo = [
          `Runtime: bundled YAAT provider; ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION}`,
          `Antigravity server: ${entry}`,
          `Authentication: ${auth.status}${auth.authType ? ` (${auth.authType})` : ""}`,
          `Credential storage (preflight): ${describeCredentialStorage({ env: providerAcpEnvironment() })}`,
        ];
      }
      ctx.ui.notify(
        [
          `Antigravity ACP provider ${PACKAGE_VERSION}`,
          ...runtimeInfo,
          `Requested permission mode: ${permissionModeLabel(snapshot.permissionMode)}`,
          `Tool activity mode: ${snapshot.toolActivityMode}`,
          `Active bindings: ${snapshot.bindings}`,
          formatMetrics(snapshot.metrics),
          ...snapshot.processes.flatMap((item) => [
            `• pid=${item.pid ?? "?"} generation=${item.generation} model=${item.modelId} confirmedMode=${item.confirmedPermissionMode} acpMode=${item.confirmedAcpModeId} alive=${item.alive} restored=${item.restored} agent=${item.agentVersion ?? "?"} mcpHttp=${item.mcpHttp} permission=${item.waitingForPermission} tools=${item.waitingForTools} ignoredStdoutNoise=${item.ignoredStdoutNoiseLines}`,
            `  omitted Pi tools: ${item.omittedTools.length ? item.omittedTools.map((tool) => `${tool.name} (${tool.reason})`).join("; ") : "none"}`,
            ...(verbose && item.stderrTail ? [`  stderr (redacted): ${item.stderrTail}`] : []),
            ...(item.diagnosticsPath ? [`  diagnostics: ${item.diagnosticsPath}`] : []),
          ]),
        ].join("\n"),
        "info",
      );
    },
  };
  pi.registerCommand("antigravity-acp", commandDefinition);
  pi.registerCommand("gemini-acp", {
    ...commandDefinition,
    description: "Deprecated alias for /antigravity-acp",
  });

  pi.on("session_start", (_event, ctx) => {
    syncHelperTools(ctx.model?.provider);
    runtime.setSessionCwd(ctx.sessionManager.getSessionId(), ctx.cwd);
    // The name alone does not say which bash runs: an extension can replace it with other units.
    runtime.setSessionBuiltinTools(ctx.sessionManager.getSessionId(), (name) => {
      try {
        return pi
          .getAllTools()
          .some((tool) => tool.name === name && tool.sourceInfo?.path === `builtin:${name}`);
      } catch {
        return false;
      }
    });
  });

  pi.on("model_select", (event) => syncHelperTools(event.model.provider));
  pi.on("before_agent_start", (event, ctx) => {
    syncHelperTools(ctx.model?.provider);
    const options = event.systemPromptOptions;
    if (options?.selectedTools) {
      options.selectedTools = helperLoadout(options.selectedTools, ctx.model?.provider);
    }
  });

  pi.on("session_shutdown", async (event, ctx) => {
    await runtime.closeSession(ctx.sessionManager.getSessionId());
    await releaseSharedRuntime(shared, event.reason);
  });
}

function formatMetrics(metrics: {
  totals: {
    turns: number;
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  latestQuota?: {
    remaining?: number;
    limit?: number;
    resetAt?: string;
    tier?: string;
    model?: string;
  };
}): string {
  const totalTokens =
    metrics.totals.input +
    metrics.totals.output +
    metrics.totals.cacheRead +
    metrics.totals.cacheWrite;
  const quota = metrics.latestQuota;
  return [
    `Usage this process: turns=${metrics.totals.turns} tokens=${totalTokens} input=${metrics.totals.input} output=${metrics.totals.output} reasoning=${metrics.totals.reasoning} cacheRead=${metrics.totals.cacheRead}`,
    ...(quota
      ? [
          `Latest quota: remaining=${quota.remaining ?? "unknown"}/${quota.limit ?? "unknown"} reset=${quota.resetAt ?? "unknown"} tier=${quota.tier ?? "unknown"} model=${quota.model ?? "unknown"}`,
        ]
      : []),
  ].join("\n");
}
