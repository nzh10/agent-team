import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProjectStore } from "../../service/src/project/store";
import type { StreamEvent } from "../../service/src/session/types";
import { saveIndex } from "../../service/src/workspace/state";
import { summarizeMessages } from "../../service/src/workspace/summary";
import type { AgentState, Message, WorkspaceState } from "../../service/src/workspace/types";
import { yaatLayout, ensurePrivateDir } from "../../service/src/storage/layout";
import { jsonLine } from "./capture-io";
import { assertRedactedCorpus, redactCorpus, type AnonCorpus } from "./export-anon-corpus";
import { EMPTY_USAGE, seedCommit, seedGit, seedWorkspaces } from "./seed-corpus";

// [Messages per archive, number of archives] from aggregate quantiles.
const archiveSizes = [
  [2, 1],
  [1, 8],
  [3, 15],
  [4, 29],
  [5, 8],
  [7, 8],
  [9, 8],
  [10, 6],
  [19, 1],
  [30, 1],
].flatMap(([size, count]) => Array<number>(count).fill(size));

export const fixtures = Array.from({ length: 93 }, (_, i) => ({
  id: `bench-ws-${i}`,
  name: i < 3 ? `Benchmark Project ${i + 1}` : `Synthetic session ${i}`,
  project: i < 3 ? i : 0,
  archived: i >= 8,
  // Permute the bands so adjacent sessions do not all have similar sizes.
  count: [1053, 334, 17, 13, 11, 10, 9, 7][i] ?? archiveSizes[((i - 8) * 37) % archiveSizes.length],
}));
export type Fixture = (typeof fixtures)[number];
export const messageId = (ws: Fixture, seq: number) => `${ws.id}-message-${seq}`;

const epoch = Date.UTC(2023, 0, 1);
const words =
  "agate arc azure beacon birch brass breeze circle cloud copper curve delta ember fern field flint frost gleam grove harbor iris jade lantern leaf linen meadow mica mirror moss nickel ochre orbit pebble pine prism quartz ridge river ripple shell slate spruce stone tide trace wave willow".split(
    " ",
  );
function prose(bytes: number, key: number): string {
  let n = key | 1;
  let text = "";
  while (text.length < bytes) {
    n = (Math.imul(n, 1664525) + 1013904223) | 0;
    text += `${words[(n >>> 16) % words.length]}${(n >>> 24) % 25 === 0 ? ". " : " "}`;
  }
  return text.slice(0, bytes);
}

function eventsFor(key: number, offset: number, heavy: boolean, diagram: boolean): StreamEvent[] {
  const rank = key % 100;
  const [tools, thoughts, bodyBytes] = heavy
    ? rank < 40
      ? [0, 1, 460]
      : rank < 72
        ? [2, 1, 1_350]
        : rank < 90
          ? [6, 4, 3_450]
          : rank < 97
            ? [9, 7, 4_450]
            : [18, 12, 6_400]
    : rank < 35
      ? [0, 0, 0]
      : rank < 75
        ? [16, 8, 6_000]
        : rank < 93
          ? [63, 30, 9_800]
          : [129, 68, 10_500];
  const events: StreamEvent[] = [];
  // A one-line preview and realistic-sized bodies exercise both the wire
  // summary and the on-demand detail path. These are persisted UI events,
  // not invented provider protocol frames.
  for (let i = 0; i < Math.max(tools, thoughts); i++) {
    if (i < thoughts)
      events.push({
        kind: "thinking",
        content: prose(Math.min(bodyBytes, 900), key * 149 + i),
        step: 1 + Math.floor(i / 5),
        contentOffset: offset,
      });
    if (i < tools)
      events.push({
        kind: "tool_use",
        toolName: "Read",
        content: `**Read** synthetic sample ${i}\n`,
        toolUseId: `bench-tool-${key}-${i}`,
        toolResult: prose(bodyBytes, key * 193 + i),
        step: 1 + Math.floor(i / 5),
        contentOffset: offset,
      });
  }
  if (diagram || (!heavy && rank % 3 === 0)) {
    const subagent = {
      taskId: `bench-child-${key}`,
      description: "Compare two synthetic samples",
      status: "completed" as const,
      summary: "Both synthetic samples passed.",
    };
    const toolUseId = `bench-subtool-${key}`;
    events.push(
      { kind: "subagent_start", content: "", subagent, toolUseId, contentOffset: offset },
      { kind: "subagent_done", content: "", subagent, toolUseId, contentOffset: offset },
    );
  }
  return events;
}

function messagesFor(ws: Fixture, ordinal: number): Message[] {
  const heavy = ordinal < 2;
  return Array.from({ length: ws.count }, (_, seq) => {
    const key = 157 * seq + 211 * ordinal;
    const id = messageId(ws, seq);
    const timestamp =
      epoch + (ordinal < 8 ? 10000 - ordinal * 500 : 1000 - ordinal) * 1e7 + seq * 1000;
    const base = { id, timestamp, status: "done" as const };
    if ((ws.count - 1 - seq) % 2 !== 0) {
      return {
        ...base,
        kind: "user",
        agentId: null,
        content: `Sample request ${seq}. ${prose(550, key)}`,
      };
    }
    const rank = key % 100;
    const lines = [
      `Synthetic reply ${ordinal}.${seq}`,
      "",
      prose(heavy ? (rank < 56 ? 1740 : rank < 89 ? 3980 : 5300) : rank < 65 ? 760 : 4700, key),
      "",
    ];
    const fromTail = ws.count - 1 - seq;
    const diagram = heavy && (fromTail === 4 || fromTail === 10);
    if (heavy ? rank < 7 : rank < 10) {
      lines.push(
        "| Sample | Weight | State |",
        "| --- | ---: | --- |",
        ...Array.from({ length: 8 }, (_, j) => `| **${words[j]}** | ${key + j} | stable |`),
        "",
      );
    }
    if (heavy ? rank % 17 === 3 : rank % 43 === 3) {
      lines.push(
        "```typescript",
        ...Array.from(
          { length: 12 },
          (_, j) =>
            `export const sample${j} = { id: ${key + j}, name: "${words[j]}", active: true };`,
        ),
        "```",
        "",
      );
    }
    if (heavy && (rank % 43 === 7 || fromTail === 8)) {
      lines.push(
        "$$",
        String.raw`\sum_{i=0}^{n} \frac{x_i^2 + \sqrt{y_i}}{1+z_i} = \sigma^2`,
        "$$",
        "",
      );
    }
    if (diagram) {
      lines.push(
        ...(fromTail === 4
          ? [
              "```mermaid",
              "flowchart LR",
              "  A[Quartz] --> B[Slate]",
              "  A --> C[Willow]",
              "  B --> C",
              "```",
            ]
          : [
              "```dot",
              "digraph sample { Quartz -> Slate; Quartz -> Willow; Slate -> Willow; }",
              "```",
            ]),
        "",
      );
    }
    const content = lines.join("\n");
    return {
      ...base,
      kind: "agent",
      agentId: `${ws.id}-agent`,
      content,
      events: eventsFor(key, content.length, heavy, diagram),
      ...(seq > 0 && { replyTo: messageId(ws, seq - 1) }),
      context: { tokens: 10_000 + key, window: 1_000_000 },
    };
  });
}

type JsonRow = Record<string, unknown>;
const isPlainObject = (value: unknown): value is JsonRow =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const KNOWN_EVENT_KINDS = new Set<StreamEvent["kind"]>([
  "text",
  "text_delta",
  "thinking",
  "thinking_delta",
  "tool_use",
  "tool_result",
  "notice",
  "subagent_start",
  "subagent_progress",
  "subagent_done",
]);

const isEventKind = (value: unknown): value is StreamEvent["kind"] =>
  typeof value === "string" && KNOWN_EVENT_KINDS.has(value as StreamEvent["kind"]);

function projectRedactedEvent(raw: JsonRow): StreamEvent {
  const kind: StreamEvent["kind"] = isEventKind(raw.kind) ? raw.kind : "notice";
  const event: StreamEvent = {
    kind,
    content: typeof raw.content === "string" ? raw.content : "",
  };
  if (typeof raw.toolName === "string") event.toolName = raw.toolName;
  if (typeof raw.toolUseId === "string") event.toolUseId = raw.toolUseId;
  if (typeof raw.toolResult === "string") event.toolResult = raw.toolResult;
  if (typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs))
    event.durationMs = raw.durationMs;
  if (typeof raw.contentOffset === "number" && Number.isFinite(raw.contentOffset))
    event.contentOffset = raw.contentOffset;
  if (raw.level === "info" || raw.level === "warning" || raw.level === "wakeup")
    event.level = raw.level;
  if (isPlainObject(raw.subagent)) {
    const sub = raw.subagent;
    const status = sub.status === "failed" || sub.status === "stopped" ? sub.status : "completed";
    event.subagent = {
      taskId: typeof sub.taskId === "string" && sub.taskId ? sub.taskId : "bench-task",
      description: typeof sub.description === "string" ? sub.description : "",
      status,
      ...(typeof sub.summary === "string" && { summary: sub.summary }),
      ...(Array.isArray(sub.events) && {
        events: sub.events.filter(isPlainObject).map(projectRedactedEvent),
      }),
    };
  }
  return event;
}

function projectRedactedMessages(ws: Fixture, rawMessages: JsonRow[]): Message[] {
  let lastTs = epoch;
  return rawMessages.map((raw, seq) => {
    const kind: Message["kind"] =
      raw.kind === "user" || raw.kind === "agent" || raw.kind === "system" ? raw.kind : "agent";
    const timestamp =
      typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) && raw.timestamp > 0
        ? raw.timestamp
        : lastTs + 1000;
    lastTs = timestamp;
    const status: Message["status"] = raw.status === "error" ? "error" : "done";
    const events = Array.isArray(raw.events)
      ? raw.events.filter(isPlainObject).map(projectRedactedEvent)
      : undefined;
    return {
      id: messageId(ws, seq),
      kind,
      agentId: kind === "agent" ? `${ws.id}-agent` : null,
      content: typeof raw.content === "string" ? raw.content : "",
      timestamp,
      status,
      ...(events && events.length > 0 && { events }),
    };
  });
}

function initOfflineInstance(base: string, leadFixtures: readonly Fixture[]): string[] {
  ensurePrivateDir(base);
  writeFileSync(
    yaatLayout(base).configFile,
    `[user]
name = "Benchmark"
avatar = "B"
[workspace]
archive_after_days = 0
[pi]
offline = true
[pi.acp.proxy]
enabled = false
`,
    { mode: 0o600, flag: "wx" },
  );
  const projects = new ProjectStore(base);
  return leadFixtures.map((ws, i) => {
    const root = join(base, `synthetic-repo-${i + 1}`);
    mkdirSync(root);
    seedGit("-C", root, "init", "--quiet", "-b", "main");
    writeFileSync(join(root, "sample.txt"), "Synthetic source\n");
    seedCommit(root, "Benchmark", "benchmark@example.invalid", "sample.txt", "Seed synthetic file");
    writeFileSync(join(root, "sample.txt"), "Synthetic source\nSynthetic change\n");
    projects.save({
      id: `bench-project-${i}`,
      schemaVersion: 2,
      status: "active",
      root,
      name: ws.name,
      leadWorkspaceId: ws.id,
      lead: { hostId: "local", workspaceId: ws.id },
      createdAt: epoch + i,
    });
    return root;
  });
}

function seedFixtureSet(
  base: string,
  list: readonly Fixture[],
  leadCount: number,
  buildMessages: (ws: Fixture, ordinal: number) => Message[],
) {
  const repos = initOfflineInstance(base, list.slice(0, leadCount));
  const stats = {
    workspaces: list.length,
    active: list.filter((ws) => !ws.archived).length,
    messages: 0,
    storedBytes: 0,
    summaryBytes: 0,
  };
  function* states(): Iterable<WorkspaceState> {
    for (const [i, ws] of list.entries()) {
      const cwd = repos[ws.project];
      const messages = buildMessages(ws, i);
      const model = "gpt-6-luna";
      const agent: AgentState = {
        id: `${ws.id}-agent`,
        name: "Synthetic agent",
        model,
        avatar: "B",
        color: "#8AB4F8",
        isDefault: true,
        session: {
          sessionId: null,
          config: { cwd, backend: "codex", model },
          usage: { ...EMPTY_USAGE },
        },
      };
      const lastActivityAt = messages.at(-1)?.timestamp ?? epoch;
      stats.messages += messages.length;
      stats.storedBytes += Buffer.byteLength(JSON.stringify(messages));
      stats.summaryBytes += Buffer.byteLength(JSON.stringify(summarizeMessages(messages)));
      yield {
        id: ws.id,
        name: ws.name,
        project: `Synthetic ${ws.project + 1}`,
        hostId: "local",
        cwd,
        agents: [agent],
        messages,
        createdAt: messages[0]?.timestamp ?? epoch,
        lastActivityAt,
        archivedAt: ws.archived ? lastActivityAt + 1000 : null,
        projectLink: {
          projectId: `bench-project-${ws.project}`,
          role: i < leadCount ? "lead" : "worker",
        },
      };
    }
  }
  seedWorkspaces(base, states());
  saveIndex(
    base,
    list.map(({ id }) => id),
  );
  return stats;
}

export function extractAnonymizedWorkspace(
  sourceBase: string,
  workspaceId: string,
  outFile: string,
) {
  if (!/^[a-zA-Z0-9_-]+$/.test(workspaceId)) throw new Error("Invalid workspace identifier");
  const layout = yaatLayout(sourceBase);
  const metadataRaw: unknown = JSON.parse(
    readFileSync(layout.workspaceMetadataFile(workspaceId), "utf8"),
  );
  if (
    !isPlainObject(metadataRaw) ||
    metadataRaw.id !== workspaceId ||
    !Array.isArray(metadataRaw.agents)
  ) {
    throw new Error("Invalid workspace cache metadata");
  }
  const messages: AnonCorpus["workspaces"][number]["messages"] = [];
  {
    using db = new DatabaseSync(layout.historyFile, { readOnly: true });
    const rows = db
      .prepare("SELECT body FROM messages WHERE session = ? ORDER BY seq ASC")
      .all(workspaceId);
    for (const row of rows) {
      if (typeof row?.body !== "string") continue;
      const parsed: unknown = JSON.parse(row.body);
      if (isPlainObject(parsed))
        messages.push(parsed as AnonCorpus["workspaces"][number]["messages"][number]);
    }
  }
  if (!messages.length) throw new Error("Selected workspace has no stored messages");
  const redacted = redactCorpus({
    workspaces: [
      { metadata: metadataRaw as AnonCorpus["workspaces"][number]["metadata"], messages },
    ],
    telemetry: [],
  });
  const serialized = jsonLine(redacted);
  writeFileSync(outFile, serialized, { flag: "wx", mode: 0o600 });
  assertRedactedCorpus(JSON.parse(serialized));
  return {
    workspace: redacted.workspaces[0],
    redactedBytes: Buffer.byteLength(serialized) - 1,
    outFile,
  };
}

export function seedAnonymizedWorkspace(base: string, anon: AnonCorpus["workspaces"][number]) {
  const primary: Fixture = {
    id: "bench-ws-0",
    name: "Anonymized Workspace",
    project: 0,
    archived: false,
    count: anon.messages.length,
  };
  const light: Fixture = {
    id: "bench-ws-1",
    name: "Synthetic Light Switch",
    project: 0,
    archived: false,
    count: 6,
  };
  const primaryMessages = projectRedactedMessages(primary, anon.messages);
  const lightBase = Math.min(epoch, primaryMessages[0]?.timestamp ?? epoch) - 60_000;
  const stats = seedFixtureSet(base, [primary, light], 1, (ws, ordinal) =>
    ordinal === 0
      ? primaryMessages
      : messagesFor(ws, 2).map((msg, seq) => ({ ...msg, timestamp: lightBase + seq * 1000 })),
  );
  return {
    primary,
    light,
    stats: { ...stats, primaryMessages: primary.count },
  };
}

export function seedHeavyTranscript(base: string) {
  return seedFixtureSet(base, fixtures, 3, messagesFor);
}
