import { useMemo, type RefObject } from "react";
import type { Workspace } from "../domain/client";
import type { ClientState } from "../state/clientStore";
import { shallowEqual, useServerClient, useServerSelector } from "../state/serverContext";
import { workspaceStatus } from "../workspace/agents";

export interface PaletteAction {
  id: string;
  label: string;
  description: string;
  aliases: string[];
  shortcut?: string;
  run: () => void;
}

function context(state: ClientState, id: string | null) {
  const connected = state.connected && state.snapshotReady;
  const ws = state.workspaces.find((w) => w.id === id);
  const project = ws?.projectLink && state.projects.find((p) => p.id === ws.projectLink?.projectId);
  const live = connected && ws && ws.id !== "replay-demo";
  const writable =
    live &&
    ws.archivedAt == null &&
    (!ws.projectLink || (project && project.archivedAt == null && project.status !== "sealed"));
  const idle = (w: Workspace) => !w.queued && workspaceStatus(w) === "idle";
  return {
    app: "app",
    online: connected ? "app" : null,
    ws: ws?.id,
    project: project?.id,
    live: live ? id : null,
    directory: live ? ws.cwd || project?.root : null,
    terminal: writable && !state.hosts.some((h) => h.id === ws.hostId && !h.connected) ? id : null,
    archive:
      writable &&
      ws.projectLink?.role !== "lead" &&
      idle(ws) &&
      !state.asides.some(
        (a) => a.aside?.parentWorkspaceId === id && a.archivedAt == null && !idle(a),
      )
        ? id
        : null,
  };
}

// Each guard resolves to the destination ID, or null when unavailable.
const catalog = {
  session: ["directory", "New Session", ["Create session", "新建会话"]],
  chat: ["online", "New Chat", ["Create chat", "新建聊天", "新建对话"], "⌘N"],
  project: ["online", "New Project", ["Create project", "新建项目"]],
  board: ["project", "Current Project Board", ["Board", "Project board", "项目看板", "看板"]],
  usage: ["online", "Usage", ["Quota", "额度", "Usage dashboard", "用量", "使用统计"]],
  sidebar: ["app", "Toggle Sidebar", ["Sidebar", "切换侧栏", "侧边栏"], "⌘B"],
  files: ["live", "Open Files", ["Files", "文件", "打开文件"]],
  terminal: ["terminal", "Open Terminal", ["Terminal", "WebShell", "终端", "打开终端"]],
  context: [
    "live",
    "Open Memory",
    ["Memory", "Session context", "Context", "记忆", "长期记忆", "会话上下文", "上下文"],
  ],
  agents: ["ws", "Open Agents", ["Agents", "智能体", "代理"]],
  archive: ["archive", "Archive Current Session", ["Archive session", "归档当前会话", "归档聊天"]],
  snapshot: [
    "online",
    "Capture Debug Snapshot",
    ["Debug snapshot", "Snapshot", "调试快照", "捕获调试快照"],
    "Alt+Shift+S",
  ],
  replay: ["app", "Replay Demo", ["Demo", "回放演示", "演示"]],
} satisfies Record<string, [keyof ReturnType<typeof context>, string, string[], string?]>;

type Action = keyof typeof catalog;
const descriptions: Record<Action, string> = {
  session: "Choose a directory and name for a new session.",
  chat: "Choose an agent and start a standalone chat.",
  project: "Set up a project with a lead session.",
  board: "View objectives, issues and notes for the current project.",
  usage: "Review usage and costs across sessions.",
  sidebar: "Show or hide the workspace list.",
  files: "Browse the session’s files.",
  terminal: "Open a shell in the session directory.",
  context: "Inspect context and manage memory cards.",
  agents: "View the agents in this session.",
  archive: "Move this session to the archive.",
  snapshot: "Capture a diagnostic snapshot of the current view.",
  replay: "Open the demo transcript.",
};
export type PaletteHandlers = Record<Action, (target: string) => void>;

export function usePaletteActions(
  activeWsId: string | null,
  selectedWsId: RefObject<string | null>,
  handlers: PaletteHandlers,
) {
  const client = useServerClient();
  const ctx = useServerSelector((state) => context(state, activeWsId), shallowEqual);
  return useMemo(() => {
    const actions: PaletteAction[] = [];

    for (const key of Object.keys(catalog) as Action[]) {
      const [when, label, aliases, shortcut] = catalog[key];
      const target = ctx[when];
      if (!target) continue;
      actions.push({
        id: key + "/" + target,
        label,
        description: descriptions[key],
        aliases,
        shortcut,
        run() {
          // A socket update or pending switch can invalidate a still-visible row.
          if (target === context(client.getState(), selectedWsId.current)[when])
            handlers[key](target);
        },
      });
    }
    return actions;
  }, [ctx, client, selectedWsId, handlers]);
}
