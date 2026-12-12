import type { CallToolRequest, CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

export const EAGER_TOOLS: string[] = [
  "pi_bash",
  "pi_grep",
  "pi_find",
  "pi_ls",
  "pi_ask_questions",
  "pi_schedule_message",
  "pi_project_status",
  "pi_read_session",
  "pi_read_board",
  "pi_list_issues",
  "pi_read_issue",
  "pi_read_note",
  "pi_start_session",
  "pi_manage_session",
  "pi_stop_session",
  "pi_write_objective",
  "pi_write_item",
  "pi_close_issues",
  "pi_delete_objective",
  "pi_finish_task",
  "pi_report_progress",
  "pi_current_task",
  "pi_subagent",
  "pi_contact_supervisor",
  "pi_panel_tool",
  "pi_write_issues",
  "pi_write_issue_group",
  "pi_write_note",
  "pi_search_history",
  "pi_read_entry",
  "pi_query_history",
  "pi_list_projects",
  "pi_message_project",
  "pi_bg_wait",
  "pi_subagent_supervisor",
];

// Classify from the actual Pi catalog, not the static eager candidates.
const PRUNED_ALWAYS = new Set(["pi_read", "pi_edit", "pi_write"]);
const PRUNED_NON_SUBAGENT = new Set(["pi_contact_supervisor"]);
const FOLDED_SUBAGENT_ALL_ROLES = new Set([
  "pi_bg_wait",
  "pi_subagent_supervisor",
  "pi_schedule_message",
]);

const HISTORY_FOLDED = ["pi_search_history", "pi_read_entry", "pi_query_history"];

const ROLE_PANEL_FOLDED_TOOLS = {
  lead: new Set([
    "pi_write_issues",
    "pi_write_issue_group",
    "pi_write_note",
    ...HISTORY_FOLDED,
    "pi_list_projects",
    "pi_message_project",
  ]),
  reporting_worker: new Set([
    "pi_project_status",
    "pi_read_session",
    "pi_read_board",
    "pi_write_objective",
    "pi_write_item",
    "pi_close_issues",
    "pi_write_issues",
    "pi_write_issue_group",
    "pi_write_note",
    ...HISTORY_FOLDED,
  ]),
  isolated_reporting_worker: new Set<string>(),
  unreported: new Set(HISTORY_FOLDED),
  unknown: new Set<string>(),
};

const LEAD_DISPATCH_TOOLS = [
  "pi_start_session",
  "pi_manage_session",
  "pi_stop_session",
  "pi_delete_objective",
  "pi_list_projects",
  "pi_message_project",
];

const REPORTING_TOOLS = ["pi_finish_task", "pi_report_progress", "pi_current_task"];

const PROJECT_READ_TOOLS = [
  "pi_project_status",
  "pi_read_session",
  "pi_read_board",
  "pi_list_issues",
  "pi_read_issue",
  "pi_read_note",
  "pi_search_history",
  "pi_read_entry",
  "pi_query_history",
];

const PROJECT_WRITE_TOOLS = [
  "pi_write_objective",
  "pi_write_item",
  "pi_write_issues",
  "pi_write_issue_group",
  "pi_close_issues",
  "pi_write_note",
];

function detectRole(names: ReadonlySet<string>): keyof typeof ROLE_PANEL_FOLDED_TOOLS {
  const hasLeadDispatch = LEAD_DISPATCH_TOOLS.some((name) => names.has(name));
  const hasReporting = REPORTING_TOOLS.some((name) => names.has(name));
  const hasProjectReads = PROJECT_READ_TOOLS.some((name) => names.has(name));
  const hasProjectWrites = PROJECT_WRITE_TOOLS.some((name) => names.has(name));

  if (names.has("pi_start_session") && !hasReporting) return "lead";
  if (hasReporting && !hasLeadDispatch) {
    return hasProjectReads || hasProjectWrites ? "reporting_worker" : "isolated_reporting_worker";
  }
  if (
    !hasLeadDispatch &&
    !hasReporting &&
    !hasProjectWrites &&
    names.has("pi_project_status") &&
    names.has("pi_read_board")
  ) {
    return "unreported";
  }
  return "unknown";
}

function formatSchemaType(schema: unknown): string {
  if (!isRecord(schema)) return "unknown";

  if (Object.hasOwn(schema, "const")) {
    return JSON.stringify(schema.const) ?? "unknown";
  }

  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0) return "never";
    if (
      schema.enum.length <= 8 &&
      schema.enum.every(
        (v) =>
          v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean",
      )
    ) {
      return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
    }
    return typeof schema.type === "string" ? schema.type : "string";
  }

  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (union && union.length > 0) {
    const parts = [...new Set(union.map((branch) => formatSchemaType(branch)))];
    return parts.join(" | ");
  }

  if (Array.isArray(schema.type)) {
    const parts = [
      ...new Set(
        schema.type.map((t) => (t === "array" ? formatArrayType(schema.items) : String(t))),
      ),
    ];
    return parts.join(" | ");
  }

  if (schema.type === "array" || (!schema.type && schema.items !== undefined)) {
    return formatArrayType(schema.items);
  }

  if (typeof schema.type === "string") {
    return schema.type;
  }

  if (schema.properties && typeof schema.properties === "object") {
    return "object";
  }

  return "unknown";
}

function formatArrayType(items: unknown): string {
  if (Array.isArray(items)) {
    return `[${items.map((item) => formatSchemaType(item)).join(", ")}]`;
  }
  if (items && typeof items === "object") {
    const elemType = formatSchemaType(items);
    return elemType.includes(" | ") ? `(${elemType})[]` : `${elemType}[]`;
  }
  return "unknown[]";
}

function formatToolSignature(tool: Tool): string {
  const schema = tool?.inputSchema;
  const props = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const params = Object.entries(props).map(([name, propSchema]) => {
    const opt = required.has(name) ? "" : "?";
    return `${name}${opt}: ${formatSchemaType(propSchema)}`;
  });
  return `${tool.name}(${params.join(", ")})`;
}

function summarizeDescription(desc: string | undefined): string {
  if (typeof desc !== "string") return "";
  const firstLine = desc.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine.length <= 160) return firstLine;
  return `${firstLine.slice(0, 157)}...`;
}

function buildPanelGatewayTool(foldedTools: Tool[]): Tool {
  const lines = foldedTools.map((tool) => {
    const sig = formatToolSignature(tool);
    const summary = summarizeDescription(tool.description);
    return summary ? `- ${sig} — ${summary}` : `- ${sig}`;
  });
  return {
    name: "pi_panel_tool",
    description: [
      'Access folded Pi/panel tools on pi-bridge. Use action "describe" to inspect full schemas (pass `tool` for one tool or omit to list all) and action "call" with `tool` and `arguments` to invoke a listed tool.',
      "",
      "Available tools:",
      ...lines,
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["describe", "call"],
          description: 'Use "describe" to inspect tool schemas or "call" to invoke a folded tool.',
        },
        tool: {
          type: "string",
          description:
            'Name of a folded tool (with or without the "pi_" prefix). Optional for describe; required for call.',
        },
        arguments: {
          type: "object",
          description: 'Arguments object for the target tool when action is "call".',
        },
      },
      required: ["action"],
    },
  };
}

export function transformToolsList(
  tools: Tool[],
  isSubagentChild: boolean,
): {
  tools: Tool[];
  folded: Map<string, Tool>;
} {
  const role = detectRole(new Set(tools.map(({ name }) => name)));
  const foldedNames = new Set([...ROLE_PANEL_FOLDED_TOOLS[role], ...FOLDED_SUBAGENT_ALL_ROLES]);
  if (role !== "reporting_worker" && role !== "isolated_reporting_worker") {
    foldedNames.add("pi_subagent");
  }
  const eager: Tool[] = [];
  const folded = new Map<string, Tool>();
  for (const tool of tools) {
    if (PRUNED_ALWAYS.has(tool.name) || (!isSubagentChild && PRUNED_NON_SUBAGENT.has(tool.name))) {
      continue;
    }
    if (foldedNames.has(tool.name)) folded.set(tool.name, tool);
    else eager.push(tool);
  }
  if (folded.size) eager.push(buildPanelGatewayTool([...folded.values()]));
  return { tools: eager, folded };
}

function describeFoldedTool(tool: Tool) {
  return {
    name: tool.name,
    signature: formatToolSignature(tool),
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
  };
}

export function resolveGatewayCall(
  params: CallToolRequest["params"],
  folded: ReadonlyMap<string, Tool>,
): { result: CallToolResult } | { params: CallToolRequest["params"] } {
  const reply = (text: string, isError = false) => ({
    result: { content: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) },
  });
  const args = params.arguments;
  if (!args)
    return reply(
      'pi_panel_tool requires an arguments object with action "describe" or "call".',
      true,
    );
  const { action, tool } = args;
  if (action !== "call" && action !== "describe") {
    return reply(
      `Unsupported pi_panel_tool action "${typeof action === "string" ? action : ""}". Expected "describe" or "call".`,
      true,
    );
  }
  if (action === "describe" && (tool == null || (typeof tool === "string" && tool.trim() === ""))) {
    return reply(JSON.stringify({ tools: [...folded.values()].map(describeFoldedTool) }, null, 2));
  }
  const name = typeof tool === "string" ? tool.trim() : "";
  const target = folded.get(name) ?? folded.get(`pi_${name}`);
  if (!target) {
    const label = action === "call" ? "Unknown or unavailable" : "Unknown";
    return reply(
      `${label} folded tool "${typeof tool === "string" ? tool : ""}". Available folded tools: ${[...folded.keys()].join(", ") || "(none)"}`,
      true,
    );
  }
  if (action === "describe") return reply(JSON.stringify(describeFoldedTool(target), null, 2));
  const targetArgs = args.arguments === undefined ? {} : args.arguments;
  if (!isRecord(targetArgs)) {
    return reply('pi_panel_tool action "call" requires `arguments` to be an object.', true);
  }
  return { params: { ...params, name: target.name, arguments: targetArgs } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
