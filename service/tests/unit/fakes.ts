// In-memory stand-ins for the CLI sessions a Workspace drives: they record
// what was sent and never start a process.
import { EventEmitter } from "events";
import type { Host, HostInfo } from "../../src/session/host";
import type { HostSessionHandle } from "../../src/session/handle";
import type {
  PromptEnvelope,
  SessionConfig,
  SessionState,
  UsageStats,
} from "../../src/session/types";
import type { PanelToolset } from "../../src/session/panel-tools";

export const emptyUsage: UsageStats = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  turns: 0,
  duration_ms: 0,
};

export class RecordingSession extends EventEmitter implements HostSessionHandle {
  sessionId: string | null = null;
  sessionFile: string | null = null;
  usage: UsageStats = { ...emptyUsage };
  isRunning = false;
  constructor(protected config: SessionConfig) {
    super();
    if (config.initialSession) {
      this.sessionId = config.initialSession.sessionId;
      this.sessionFile = config.initialSession.sessionFile;
    }
  }
  sent: string[] = [];
  send(input: string | PromptEnvelope): Promise<void> {
    this.sent.push(typeof input === "string" ? input : input.text);
    this.isRunning = true;
    return Promise.resolve();
  }
  abort(): void {}
  getState(): SessionState {
    return {
      sessionId: this.sessionId,
      config: this.config,
      usage: this.usage,
      ...(this.sessionFile ? { sessionFile: this.sessionFile } : undefined),
    };
  }
}

export class FakeSession extends RecordingSession {
  stoppedTasks: string[] = [];
  stopTask(taskId: string): Promise<void> {
    this.stoppedTasks.push(taskId);
    return Promise.resolve();
  }
  setFastMode(on: boolean): void {
    this.config.fast = on || undefined;
  }
  setModel(model: string, effort: string | undefined, fast: boolean): void {
    this.config.model = model;
    this.config.effort = effort;
    this.config.fast = fast || undefined;
  }
  setGoal(goal: string | null): void {
    this.config.goal = goal ?? undefined;
  }
  panelTools: PanelToolset | null = null;
  projectTool(name: string) {
    return this.panelTools!.tools.find((tool) => tool.name === name)!;
  }
  setPanelTools(tools: PanelToolset | null): void {
    this.panelTools = tools;
  }
}

export class FakeHost implements Host {
  readonly id = "local";
  readonly label = "Local";
  readonly type = "local" as const;
  readonly connected = true;
  lastSession: FakeSession | null = null;
  destroyed: string[] = [];
  getInfo(): HostInfo {
    return { id: this.id, label: this.label, type: this.type, connected: this.connected };
  }
  createSession(_agentId: string, config: SessionConfig): HostSessionHandle {
    this.lastSession = new FakeSession(config);
    return this.lastSession;
  }
  destroySession(agentId: string): Promise<void> {
    this.destroyed.push(agentId);
    return Promise.resolve();
  }
  restoreSession(_agentId: string, state: SessionState): HostSessionHandle {
    const session = new FakeSession(state.config);
    session.sessionId = state.sessionId;
    session.sessionFile = state.sessionFile ?? null;
    this.lastSession = session;
    return session;
  }
}
