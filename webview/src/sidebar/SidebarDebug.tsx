import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { SystemStatus } from "../domain/client";
import { formatBytes } from "../ui/format";
import { Icon } from "../ui/Icon";
import { VoiceSettings } from "./VoiceSettings";
import { BrowserBridgeStatus } from "./BrowserBridgeStatus";
import { Appearance } from "./Appearance";
import { SidebarDisclosure } from "./SidebarDisclosure";
import { quotaTone } from "../ui/quota";
import { usePush } from "./usePush";
import { FeedbackButton, type ActionStatus } from "./FeedbackButton";

const Previews = lazy(() => import("./Previews").then((module) => ({ default: module.Previews })));

const STATUS_COLORS = { danger: "var(--error)", warn: "var(--warning)", normal: "var(--accent)" };

function StatusBar({ label, pct, extra }: { label: string; pct: number; extra?: string }) {
  return (
    <div className="status-item">
      <span className="clip status-label">{label}</span>
      <span className="status-value">
        <span
          className="meter"
          role="progressbar"
          aria-label={label}
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span style={{ width: `${pct}%`, background: STATUS_COLORS[quotaTone(pct)] }} />
        </span>
        <span className="status-pct tnum" title={extra}>
          {extra && <span className="status-full">{extra}</span>}
          <span className={extra ? "status-compact" : undefined}>{pct}%</span>
        </span>
      </span>
    </div>
  );
}

export function SystemStatusPanel({ status }: { status: SystemStatus }) {
  const memPct = Math.round((status.memUsed / status.memTotal) * 100);

  return (
    <div className="system-status-panel">
      <div className="system-status-grid">
        <StatusBar label="CPU" pct={status.cpuUsage} />
        <StatusBar
          label="Mem"
          pct={memPct}
          extra={`${formatBytes(status.memUsed)} / ${formatBytes(status.memTotal)}`}
        />
      </div>
    </div>
  );
}

export function SidebarDebug({
  connected,
  sidebarOpen,
  systemStatus,
  onUsage,
  onReplayDemo,
  onDebugSnapshot,
  children,
}: {
  connected: boolean;
  sidebarOpen: boolean;
  systemStatus: SystemStatus | null;
  onUsage: () => void;
  onReplayDemo: () => void;
  onDebugSnapshot: (localFeedback: () => boolean) => void | Promise<unknown>;
  children: ReactNode;
}) {
  const push = usePush(connected);
  const debug = new URLSearchParams(window.location.search).get("debug") === "1";
  const [debugOpen, setDebugOpen] = useState(debug);
  const [health, setHealth] = useState<"unknown" | "healthy" | "unhealthy">("unknown");
  const [snapshot, setSnapshot] = useState<ActionStatus>();
  const [saving, setSaving] = useState(false);
  const debugId = useId();
  const debugTrigger = useRef<HTMLButtonElement>(null);
  const debugStrip = useRef<HTMLDivElement>(null);
  const previousSidebarOpen = useRef(sidebarOpen);
  useEffect(() => {
    setHealth("unknown");
    if (!connected) return;
    let request: AbortController | undefined;
    const check = async () => {
      request?.abort();
      const controller = (request = new AbortController());
      let health: "healthy" | "unhealthy" = "unhealthy";
      try {
        const response = await fetch("api/diagnostics", { signal: controller.signal });
        const report: unknown = response.ok ? await response.json() : null;
        health =
          !!report &&
          typeof report === "object" &&
          "issues" in report &&
          Array.isArray(report.issues) &&
          report.issues.every(
            (issue: unknown) =>
              !!issue &&
              typeof issue === "object" &&
              "severity" in issue &&
              issue.severity === "info",
          )
            ? "healthy"
            : "unhealthy";
      } catch {
        // An unavailable report must not hide the diagnostics attention indicator.
      }
      if (!controller.signal.aborted) setHealth(health);
    };
    void check();
    // Model/account readiness can change without reconnecting the socket.
    const timer = setInterval(() => void check(), 60_000);
    return () => {
      clearInterval(timer);
      request?.abort();
    };
  }, [connected]);
  useEffect(() => {
    if (previousSidebarOpen.current && !sidebarOpen) setDebugOpen(false);
    previousSidebarOpen.current = sidebarOpen;
  }, [sidebarOpen]);
  useEffect(() => {
    if (!debugOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const strip = debugStrip.current;
      if (!strip || getComputedStyle(strip).display === "none") return;
      setDebugOpen(false);
      debugTrigger.current?.focus();
    };
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("keydown", escape);
    };
  }, [debugOpen]);

  async function saveSnapshot() {
    if (saving) return;
    setSaving(true);
    setSnapshot({ text: "Saving snapshot…" });
    const localFeedback = () => !!debugStrip.current?.classList.contains("open");
    try {
      const path = await onDebugSnapshot(localFeedback);
      setSnapshot({
        text: "Snapshot saved",
        tone: "saved",
        detail: typeof path === "string" ? path : undefined,
      });
    } catch (e) {
      setSnapshot({
        text: "Snapshot failed",
        tone: "error",
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setSaving(false);
    }
  }
  const toggleDebug = () => setDebugOpen((v) => !v);
  const diagnosticsState = !connected ? "offline" : health === "unhealthy" ? "unhealthy" : null;
  const triggerAbnormal = diagnosticsState !== null && !debugOpen;
  const triggerLabel = triggerAbnormal
    ? `Debug tools (service diagnostics ${diagnosticsState})`
    : "Debug tools";
  const diagnosticsLabel = diagnosticsState
    ? `Service diagnostics (${diagnosticsState})`
    : "Service diagnostics";
  return (
    <>
      <div className="sidebar-header">
        <div className="sidebar-actions">
          <FeedbackButton
            icon="bell"
            label="Notifications"
            className="sidebar-push"
            hint={push.hint}
            pressed={push.subscribed}
            busy={push.busy}
            disabled={push.unavailable}
            status={push.status}
            visible={sidebarOpen}
            onRun={() => void push.toggle()}
          />
          {window.yaatTheme && (
            <Appearance controller={window.yaatTheme} sidebarOpen={sidebarOpen} />
          )}
          <VoiceSettings sidebarOpen={sidebarOpen} />
          <BrowserBridgeStatus connected={connected} sidebarOpen={sidebarOpen} />
          <button
            type="button"
            title="Usage"
            aria-label="Usage"
            aria-haspopup="dialog"
            onClick={onUsage}
          >
            <Icon name="usage" />
          </button>
          <button
            ref={debugTrigger}
            type="button"
            className="sidebar-debug"
            aria-label={triggerLabel}
            aria-expanded={debugOpen}
            aria-pressed={debugOpen}
            aria-controls={debugId}
            title={triggerLabel}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleDebug}
          >
            <Icon name="debug" />
            {triggerAbnormal && <span className="sidebar-debug-dot" aria-hidden="true" />}
          </button>
        </div>
      </div>
      <SidebarDisclosure
        ref={debugStrip}
        id={debugId}
        className="sidebar-debug-strip"
        open={debugOpen}
        role="group"
        aria-label="Debug tools"
      >
        {debugOpen && (
          <Suspense fallback={null}>
            <Previews sidebarOpen={sidebarOpen} />
          </Suspense>
        )}
        <FeedbackButton
          icon="testPush"
          label="Send test push"
          className="sidebar-debug-action sidebar-debug-test"
          busy={push.testing}
          status={push.testStatus}
          disabled={!connected}
          hint={connected ? "Send test push" : "Push service offline"}
          visible={sidebarOpen && debugOpen}
          onRun={() => void push.testPush()}
        />
        <a
          className="sidebar-debug-action"
          href="api/diagnostics?format=text"
          target="_blank"
          rel="noopener noreferrer"
          aria-label={diagnosticsLabel}
          title={diagnosticsLabel}
        >
          <Icon name="diagnostics" />
          {diagnosticsState !== null && <span className="sidebar-debug-dot" aria-hidden="true" />}
        </a>
        <button
          type="button"
          className="sidebar-debug-action"
          aria-label="Replay demo"
          title="Replay demo"
          onClick={onReplayDemo}
        >
          <Icon name="play" />
        </button>
        <FeedbackButton
          icon="camera"
          label="Capture debug snapshot"
          className="sidebar-debug-action"
          shortcut="Alt+Shift+S"
          hint="Capture debug snapshot (Alt+Shift+S)"
          busy={saving}
          status={snapshot}
          visible={sidebarOpen && debugOpen}
          onRun={() => void saveSnapshot()}
        />
      </SidebarDisclosure>
      {children}
      {systemStatus && (
        <SidebarDisclosure open={debugOpen} className="system-resources">
          <SystemStatusPanel status={systemStatus} />
        </SidebarDisclosure>
      )}
    </>
  );
}
