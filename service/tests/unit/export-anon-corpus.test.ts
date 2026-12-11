import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  extractAnonymizedWorkspace,
  seedAnonymizedWorkspace,
} from "../../../scripts/dev/bench-heavy-transcript-seed";
import { parseHeavyArgs } from "../../../scripts/dev/bench-heavy-transcript";
import { closeHistory, loadWorkspaceMessages } from "../../src/workspace/state";
import {
  type AnonCorpus,
  assertJourneyCorpus,
  assertRedactedCorpus,
  exportCorpus,
  projectJourney,
  redactCorpus,
} from "../../../scripts/dev/export-anon-corpus";

it("masks unknown keys, opaque strings and numbers while preserving aliases, lengths and absence", () => {
  const id = "private-repo";
  const secret = "Alice 😀 /home/alice email@private.example 192.168.1.7 bearer-token";
  const input = {
    workspaces: [
      {
        metadata: {
          id,
          name: id,
          attention: { unread: 3 },
          cwd: "C:\\Users\\Alice\\secret",
          archivedAt: 1234,
          agents: [{ workspaceId: id, nested: { [secret]: [null, true, 12_345, secret] } }],
        },
        messages: [{ content: `row 1\r\n${secret}`, kind: "user", status: "done" }],
      },
    ],
    telemetry: [{ ts: 1234, action: "workspace.switch", tab_run_id: "0123456789abcdef" }],
  };
  const output = redactCorpus(input);
  const [{ metadata, messages }] = output.workspaces;
  expect(redactCorpus(input)).toEqual(output);
  expect(metadata.id).toBe(metadata.name);
  expect(metadata.id).toHaveLength(id.length);
  expect(metadata.cwd).toHaveLength(input.workspaces[0].metadata.cwd.length);
  const [agent] = metadata.agents as [{ workspaceId: string }];
  expect(agent.workspaceId).toBe(metadata.id);
  const opaque = Object.entries(agent).find(([key]) => key !== "workspaceId")!;
  expect(opaque[0]).toHaveLength("nested".length);
  const [privateKey, values] = Object.entries(opaque[1])[0];
  expect(privateKey).toHaveLength(secret.length);
  expect(values).toEqual([null, true, 0, expect.any(String)]);
  expect(values[3]).toHaveLength(secret.length);
  expect(metadata.attention).toEqual({ unread: 3 });
  const [{ metadata: current }] = redactCorpus({
    workspaces: [
      {
        metadata: { session: { asyncTasks: [{ runId: "r", taskId: "t", asyncDir: "/private" }] } },
        messages: [],
      },
    ],
    telemetry: [],
  }).workspaces;
  expect(current.session).toMatchObject({
    asyncTasks: [{ asyncDir: "~~~~~~~~" }],
  });
  expect(metadata.archivedAt).toBe(1234);
  expect(messages[0]).toMatchObject({ kind: "user", status: "done" });
  expect(messages[0].content).toHaveLength(input.workspaces[0].messages[0].content.length);
  expect(messages[0].content).toEqual(expect.stringContaining("\r\n"));
  expect(output.telemetry[0]).toMatchObject({ ts: 1234, action: "workspace.switch" });
  expect(JSON.stringify(output)).not.toMatch(
    /Alice|alice|private|bearer|192\.168|0123456789|12345/,
  );
});

it("does not trust public field names inside an opaque payload", () => {
  const output = redactCorpus({
    workspaces: [{ metadata: { data: { timestamp: 123_456_789, status: "done" } }, messages: [] }],
    telemetry: [],
  });
  expect(JSON.stringify(output)).not.toMatch(/123456789|timestamp|status|done/);
  expect(() => assertRedactedCorpus({ data: { timestamp: 123_456_789 } })).toThrow(
    /unredacted object key/,
  );
});

it.each([
  { arbitrary: "~~~" },
  { content: "opaque-base64-XEyfU" },
  { action: "Alice's chat" },
  { id: "an-absolute/path" },
  { content: 12345 },
  { events: [undefined] },
])("rejects unredacted serialized shapes", (leak) => {
  expect(() => assertRedactedCorpus({ messages: [leak] })).toThrow(/Corpus contains/);
});

it("reads cache and SQLite rows without rewriting them and validates the committed slice", () => {
  const base = mkdtempSync(join(tmpdir(), "yaat 语料-"));
  try {
    const cache = join(base, "cache");
    mkdirSync(join(base, "state"));
    mkdirSync(join(cache, "workspaces"), { recursive: true });
    writeFileSync(join(cache, "index.json"), '{"workspaceIds":["ws-secret"]}');
    const metadataFile = join(cache, "workspaces", "ws-secret.json");
    const metadata = '{"id":"ws-secret","agents":[],"attention":{},"createdAt":5}';
    writeFileSync(metadataFile, metadata);
    using history = new DatabaseSync(join(cache, "history.db"));
    history.exec("CREATE TABLE messages (session, seq, body)");
    history
      .prepare("INSERT INTO messages VALUES (?, ?, ?)")
      .run("ws-secret", 0, '{"content":"private prompt","kind":"agent"}');
    using telemetry = new DatabaseSync(join(base, "state", "telemetry.db"));
    telemetry.exec(`CREATE TABLE ui_events (id, ts, tab_run_id, layout, action, outcome);
      INSERT INTO ui_events VALUES (0, 5, 'tab-secret', 'wide', 'chat.quote', 'trigger'),
        (1, 10, 'tab-secret', 'wide', 'workspace.switch', 'trigger'),
        (2, 20, 'tab-secret', 'wide', 'chat.send', 'trigger'),
        (3, 30, 'tab-secret', 'wide', 'chat.quote_jump', 'trigger'),
        (4, 40, 'tab-secret', 'wide', 'chat.history_page', 'trigger'),
        (5, 50, 'tab-secret', 'wide', 'chat.diagram_preview', 'trigger'),
        (6, 60, 'different-secret', 'wide', 'chat.send', 'trigger');`);
    const output = exportCorpus(base, [0], [[0, 0]]);
    expect(output).not.toContain("secret");
    expect(JSON.parse(output)).toMatchObject({
      workspaces: [{ metadata: { attention: {}, createdAt: 5 }, messages: [{ kind: "agent" }] }],
      telemetry: [
        { ts: 5, action: "chat.quote" },
        { ts: 10, action: "workspace.switch" },
        { ts: 20, action: "chat.send" },
        { ts: 30, action: "chat.quote_jump" },
        { ts: 40, action: "chat.history_page" },
        { ts: 50, action: "chat.diagram_preview" },
      ],
    });
    const journey = projectJourney(JSON.parse(output) as AnonCorpus);
    expect(journey).toEqual({
      actions: [
        "chat.quote",
        "workspace.switch",
        "chat.send",
        "chat.quote_jump",
        "chat.history_page",
        "chat.diagram_preview",
      ],
      history: [["agent"]],
    });
    assertJourneyCorpus(JSON.parse(JSON.stringify(journey)));
    const cli = fileURLToPath(
      new URL("../../../scripts/dev/export-anon-corpus.ts", import.meta.url),
    );
    const outputFile = join(base, "journey.jsonl");
    execFileSync(process.execPath, [cli, "--journey", base, outputFile, "0", "0:0"], {
      stdio: "pipe",
    });
    expect(readFileSync(outputFile, "utf8")).toBe(`${JSON.stringify(journey)}\n`);
    expect(readFileSync(metadataFile, "utf8")).toBe(metadata);
    expect(() => exportCorpus(base, [0], [[0, 9]])).toThrow("Selected message missing");

    const insert = telemetry.prepare("INSERT INTO ui_events VALUES (?, ?, ?, 'wide', ?, ?)");
    const put = (id: number, ts: number, tab: string, action: string, outcome = "trigger") =>
      insert.run(id, ts, tab, action, outcome);
    put(10, 100_000, "motif-secret", "workspace.sidebar_switch");
    put(11, 100_000, "motif-secret", "panel.board", "open");
    put(12, 100_000, "motif-secret", "panel.board", "activate");
    put(13, 160_000, "motif-secret", "chat.send_quote_cross");
    put(14, 160_027, "same-end-secret", "workspace.switch");
    put(15, 160_027, "same-end-secret", "chat.send");
    // An equally recent end in the motif tab wins by id. The next 32 raw
    // rows age both anchors out despite being largely unprojectable.
    for (let n = 0; n < 60; n++) {
      put(16 + n, 160_000 + n, "motif-secret", n === 0 ? "panel.board" : "stats.turn_toggle");
    }
    put(100, 1_000_000, "motif-secret", "chat.send");
    const slice = JSON.parse(exportCorpus(base, [0])) as AnonCorpus;
    expect(slice.telemetry).toHaveLength(32);
    expect(JSON.stringify(slice)).not.toContain("secret");
    expect(projectJourney(slice)).toEqual({
      actions: ["workspace.switch", "panel.board", "chat.send_quote_cross"],
      history: [[]],
    });
    telemetry.exec(
      "DELETE FROM ui_events WHERE action IN ('chat.send_quote_cross', 'chat.send') AND id != 100",
    );
    expect(() => exportCorpus(base, [0])).toThrow("No contiguous telemetry window");
    const unavailable = join(base, "unavailable.jsonl");
    expect(() =>
      execFileSync(process.execPath, [cli, "--journey", base, unavailable, "0"], { stdio: "pipe" }),
    ).toThrow(/No contiguous telemetry window/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  const fixture: unknown = JSON.parse(
    readFileSync(new URL("../corpus/anon-pilot.jsonl", import.meta.url), "utf8"),
  );
  expect(() => assertRedactedCorpus(fixture)).not.toThrow();
});

it("allows only ordered action and row enums in the published journey", () => {
  const jsonl = readFileSync(new URL("../corpus/anon-journey.jsonl", import.meta.url), "utf8");
  const fixture: unknown = JSON.parse(jsonl);
  assertJourneyCorpus(fixture);
  // Reject extra serialized material, including duplicate keys ignored by JSON.parse.
  expect(jsonl).toBe(JSON.stringify(fixture) + "\n");
  expect(fixture.actions).toHaveLength(31);
  expect(fixture.history.map((rows) => rows.length)).toEqual([5, 3, 3]);
  for (const leak of [
    { ...fixture, timestamp: 1790000000000 },
    { ...fixture, tab_run_id: "\uE100\uE100" },
    { ...fixture, history: [[{ user: "operator@example.test /private secret" }]] },
    { ...fixture, history: [["private reply"]] },
    { ...fixture, actions: ["chat.send", "private prompt"] },
    { ...fixture, actions: [{ "chat.send": 42 }] },
  ]) {
    expect(() => assertJourneyCorpus(leak)).toThrow("Invalid journey corpus");
  }
});

it("extracts full workspace history read-only through the allowlist sanitizer and seeds an isolated heavy benchmark", () => {
  const root = mkdtempSync(join(tmpdir(), "yaat-heavy-anon-"));
  const sourceBase = join(root, "source");
  const targetBase = join(root, "target");
  try {
    const cache = join(sourceBase, "cache");
    mkdirSync(join(cache, "workspaces"), { recursive: true });
    const workspaceId = "ws-private-heavy";
    const metadataFile = join(cache, "workspaces", `${workspaceId}.json`);
    const metadata = JSON.stringify({
      id: workspaceId,
      name: "Alice Private Repo",
      cwd: "/Users/alice/secret-repo",
      agents: [{ id: "agent-secret", name: "AliceAgent", model: "claude-opus" }],
      createdAt: 1_700_000_000_000,
    });
    writeFileSync(metadataFile, metadata);
    // Intentionally omit state/telemetry.db and exceed exportCorpus's 20-message cap.
    {
      using history = new DatabaseSync(join(cache, "history.db"));
      history.exec("CREATE TABLE messages (session, seq, body)");
      const insert = history.prepare("INSERT INTO messages VALUES (?, ?, ?)");
      for (let seq = 0; seq < 65; seq++) {
        const isUser = seq % 2 === 0;
        insert.run(
          workspaceId,
          seq,
          JSON.stringify({
            id: `secret-msg-${seq}`,
            kind: isUser ? "user" : "agent",
            agentId: isUser ? null : "agent-secret",
            content: `Private prompt ${seq} from alice@corp.internal /Users/alice/token-${seq}`,
            timestamp: 1_700_000_000_000 + seq * 1000,
            status: seq === 64 ? "streaming" : "done",
            ...(isUser
              ? { images: [{ name: "secret.png", url: "/api/uploads/secret.png" }] }
              : {
                  events: [
                    {
                      kind: "tool_use",
                      toolName: "Bash",
                      toolUseId: `tool-secret-${seq}`,
                      content: "cat /Users/alice/.env",
                      toolResult: "SECRET_KEY=super-secret-value",
                      durationMs: 42,
                    },
                    {
                      kind: "subagent_start",
                      content: "delegate secret audit",
                      subagent: {
                        taskId: `sub-secret-${seq}`,
                        description: "Audit /Users/alice/repo",
                        status: "running",
                      },
                    },
                  ],
                }),
          }),
        );
      }
    }

    const anonFile = join(root, "anonymized.jsonl");
    const extracted = extractAnonymizedWorkspace(sourceBase, workspaceId, anonFile);
    const serialized = readFileSync(anonFile, "utf8");
    assertRedactedCorpus(JSON.parse(serialized));
    expect(serialized).not.toMatch(/alice|secret|SECRET_KEY|corp\.internal|\/Users\//i);
    expect(extracted.workspace.messages).toHaveLength(65);
    expect(extracted.redactedBytes).toBeGreaterThan(0);
    // Source instance stays untouched.
    expect(readFileSync(metadataFile, "utf8")).toBe(metadata);

    const seeded = seedAnonymizedWorkspace(targetBase, extracted.workspace);
    expect(seeded.primary.count).toBe(65);
    expect(seeded.stats).toMatchObject({
      workspaces: 2,
      active: 2,
      primaryMessages: 65,
      messages: 71,
    });
    expect(seeded.stats.storedBytes).toBeGreaterThan(0);
    expect(seeded.stats.summaryBytes).toBeGreaterThan(0);

    const loaded = loadWorkspaceMessages(targetBase, seeded.primary.id);
    const lightLoaded = loadWorkspaceMessages(targetBase, seeded.light.id);
    expect(loaded).toHaveLength(65);
    expect(loaded.at(-1)!.timestamp).toBeGreaterThan(lightLoaded.at(-1)!.timestamp);
    expect(loaded.every((m) => m.images === undefined)).toBe(true);
    expect(loaded.at(-1)?.status).toBe("done");
    expect(JSON.stringify(loaded)).not.toMatch(/alice|secret|SECRET_KEY|corp\.internal|\/Users\//i);

    expect(
      parseHeavyArgs(["--dry-run", "--workspace", workspaceId, "--base-dir", sourceBase]),
    ).toEqual({ dryRun: true, workspace: workspaceId, baseDir: sourceBase });
    expect(() => parseHeavyArgs(["--base-dir", sourceBase])).toThrow(/Usage:/);
    expect(() => parseHeavyArgs(["--unknown"])).toThrow(/Usage:/);
  } finally {
    closeHistory(targetBase);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
