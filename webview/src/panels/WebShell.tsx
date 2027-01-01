import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { RECONNECT_DELAY_MS, resolveWsUrl } from "../state/wsTransport";
import { copyText } from "../ui/copyText";
import { ConfirmDialog } from "../workspace/dialogs";
import "./web-shell.css";

function hexToRgba(hex: string, alpha: number, fallback: string): string {
  const raw = hex.trim().replace(/^#/, "");
  const full = raw.length === 3 ? raw.replace(/./g, "$&$&") : raw;
  if (!/^[0-9a-f]{6}$/i.test(full)) return fallback;
  const n = Number.parseInt(full, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable]"));
}

const isMacPlatform = () =>
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

type TerminalMessage =
  | { type: "ready"; generation: string; writer: boolean; data: string }
  | { type: "writer" }
  | { type: "output"; data: string }
  | { type: "confirm"; job: string }
  | { type: "ended"; reason: string };

export function WebShell({ wsId }: { wsId: string }) {
  return (
    <Suspense fallback={null}>
      <Shell key={wsId} wsId={wsId} />
    </Suspense>
  );
}

const Shell = lazy(async () => {
  const [{ Terminal }, { FitAddon }] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/xterm/css/xterm.css"),
  ]);
  return {
    default: function ShellSession({ wsId }: { wsId: string }) {
      const host = useRef<HTMLDivElement>(null);
      const socket = useRef<WebSocket | null>(null);
      const focusTerminal = useRef<(() => void) | null>(null);
      const [attempt, setAttempt] = useState(0);
      const [status, setStatus] = useState("Connecting…");
      const [ended, setEnded] = useState(false);
      const [job, setJob] = useState<string>();

      useEffect(() => {
        const element = host.current!;
        const style = getComputedStyle(element);
        // xterm 6's CSS color parser rejects color-mix()/color(srgb), and its default
        // selection tint is translucent white (invisible on light --bg-primary).
        const theme = () => {
          const accent = style.getPropertyValue("--accent").trim();
          return {
            background: style.getPropertyValue("--bg-primary").trim(),
            foreground: style.getPropertyValue("--text-primary").trim(),
            cursor: style.getPropertyValue("--text-primary").trim(),
            selectionBackground: hexToRgba(accent, 0.32, "rgba(0, 153, 255, 0.32)"),
            selectionInactiveBackground: hexToRgba(accent, 0.18, "rgba(0, 153, 255, 0.18)"),
          };
        };
        const term = new Terminal({
          disableStdin: true,
          rightClickSelectsWord: false,
          fontFamily: style.getPropertyValue("--font-mono"),
          fontSize: 13,
          theme: theme(),
        });
        focusTerminal.current = () => term.focus();
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(element);
        fit.fit();
        const resize = new ResizeObserver(() => {
          if (element.clientWidth && element.clientHeight) fit.fit();
        });
        resize.observe(element);
        const appearance = new MutationObserver(() => {
          term.options.theme = theme();
        });
        appearance.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme"],
        });

        const key = `webshell:${wsId}`;
        const url = new URL("ws/terminal", resolveWsUrl());
        url.searchParams.set("wsId", wsId);
        const ws = new WebSocket(url);
        socket.current = ws;
        let retry: number | undefined;
        let attached = false;
        const send = (message: object) => {
          if (socket.current === ws && ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify(message));
        };
        const copySelection = () => {
          const text = term.getSelection();
          if (!text) return false;
          void copyText(text);
          return true;
        };
        const pasteFromClipboard = () => {
          if (term.options.disableStdin) return;
          void navigator.clipboard
            ?.readText()
            .then((text) => {
              if (text && socket.current === ws && !term.options.disableStdin) term.paste(text);
            })
            .catch(() => {});
        };
        const isMac = isMacPlatform();
        term.attachCustomKeyEventHandler((event) => {
          if (event.type !== "keydown" || event.isComposing || event.altKey) return true;
          const lower = event.key.toLowerCase();
          if (event.ctrlKey && event.shiftKey && !event.metaKey) {
            if (lower === "c") {
              event.preventDefault();
              copySelection();
              return false;
            }
            if (lower === "v") {
              // On plain HTTP where Clipboard API is unavailable, let browsers with native
              // Ctrl+Shift+V paste handle the event instead of swallowing it.
              if (typeof navigator.clipboard?.readText === "function") {
                event.preventDefault();
                pasteFromClipboard();
              }
              return false;
            }
            return true;
          }
          // macOS Cmd+C copies directly (Safari skips native copy on empty hidden textarea);
          // Cmd+V falls through to browser native paste (no clipboard-read prompt, works on HTTP).
          if (isMac && event.metaKey && !event.ctrlKey && !event.shiftKey) {
            if (lower === "c" && term.hasSelection()) {
              event.preventDefault();
              copySelection();
              return false;
            }
            if (lower === "v") return false;
            return true;
          }
          // Non-macOS Ctrl+C copies only with an active selection (otherwise sends SIGINT);
          // Ctrl+V lets the browser's native paste event fire instead of sending ^V (\x16).
          if (!isMac && event.ctrlKey && !event.metaKey && !event.shiftKey) {
            if (lower === "c" && term.hasSelection()) {
              event.preventDefault();
              copySelection();
              term.clearSelection();
              return false;
            }
            if (lower === "v") return false;
          }
          return true;
        });

        // SidePanel focuses its <aside tabIndex=-1> on open/chrome clicks; forward native
        // copy/paste events from the panel shell when focus is outside xterm's hidden textarea.
        const panel = element.closest<HTMLElement>(".side-panel") ?? element;
        const onPanelCopy = (event: ClipboardEvent) => {
          if (event.defaultPrevented || !term.hasSelection()) return;
          if (event.target instanceof Node && term.element?.contains(event.target)) return;
          if (isEditableElement(event.target) || window.getSelection()?.toString()) return;
          event.clipboardData?.setData("text/plain", term.getSelection());
          event.preventDefault();
        };
        const onPanelPaste = (event: ClipboardEvent) => {
          if (event.defaultPrevented || term.options.disableStdin) return;
          if (event.target instanceof Node && term.element?.contains(event.target)) return;
          if (isEditableElement(event.target) || window.getSelection()?.toString()) return;
          const text = event.clipboardData?.getData("text/plain");
          if (!text) return;
          event.preventDefault();
          term.paste(text);
          term.focus();
        };
        panel.addEventListener("copy", onPanelCopy);
        panel.addEventListener("paste", onPanelPaste);
        ws.onopen = () =>
          send({
            type: "attach",
            generation: sessionStorage.getItem(key),
            cols: term.cols,
            rows: term.rows,
          });
        term.onResize(({ cols, rows }) => {
          if (attached) send({ type: "resize", cols, rows });
        });
        term.onData((data) => send({ type: "input", data }));
        ws.onmessage = ({ data }: MessageEvent<string>) => {
          if (socket.current !== ws) return;
          const message = JSON.parse(data) as TerminalMessage;
          switch (message.type) {
            case "ready":
              attached = true;
              sessionStorage.setItem(key, message.generation);
              send({ type: "resize", cols: term.cols, rows: term.rows });
              if (!message.writer) {
                setStatus("Viewing · another tab has control");
                term.write(message.data);
                break;
              }
            // fall through
            case "writer":
              // xterm onData includes device replies, not just typing. Keep stdin
              // disabled until replay (or queued mirror output) has been parsed.
              term.write(message.type === "ready" && message.data ? message.data : "\0", () => {
                if (socket.current !== ws) return;
                term.options.disableStdin = false;
                setStatus("");
                term.focus();
              });
              break;
            case "output":
              term.write(message.data);
              break;
            case "confirm":
              setJob(message.job);
              break;
            case "ended":
              sessionStorage.removeItem(key);
              socket.current = null;
              term.options.disableStdin = true;
              setStatus(`ended: ${message.reason.toLowerCase()}`);
              setEnded(true);
              setJob(undefined);
              break;
          }
        };
        ws.onclose = () => {
          if (socket.current !== ws) return;
          socket.current = null;
          term.options.disableStdin = true;
          setJob(undefined);
          setStatus("Reconnecting…");
          retry = window.setTimeout(() => setAttempt((n) => n + 1), RECONNECT_DELAY_MS);
        };
        return () => {
          clearTimeout(retry);
          focusTerminal.current = null;
          panel.removeEventListener("copy", onPanelCopy);
          panel.removeEventListener("paste", onPanelPaste);
          socket.current = null;
          ws.close();
          resize.disconnect();
          appearance.disconnect();
          term.dispose();
        };
      }, [wsId, attempt]);

      function close() {
        const ws = socket.current;
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "close", job }));
        setJob(undefined);
      }

      return (
        <div className="web-shell">
          <div className="web-shell-bar">
            {status ? (
              <span role="status">{status}</span>
            ) : (
              <details>
                <summary>Shell help</summary>
                Closing this panel or reconnecting leaves the shell running. Restarting YAAT ends
                it.
              </details>
            )}
            {ended ? (
              <button
                className="btn-inline"
                onClick={() => {
                  setEnded(false);
                  setStatus("Connecting…");
                  setAttempt((n) => n + 1);
                }}
              >
                New shell
              </button>
            ) : (
              !status && (
                <button
                  className="btn-inline"
                  aria-label="Close shell"
                  title="Close shell"
                  onClick={close}
                >
                  Close shell
                </button>
              )
            )}
          </div>
          <div
            className="web-shell-terminal"
            ref={host}
            onMouseDown={(event) => {
              if (event.target === host.current) focusTerminal.current?.();
            }}
            onKeyDown={(event) => event.stopPropagation()}
          />
          {job && (
            <ConfirmDialog
              title="Close shell?"
              body={`Stops ${job} and closes the shell for all viewers.`}
              danger
              confirmLabel="Close shell"
              onConfirm={close}
              onClose={() => setJob(undefined)}
            />
          )}
        </div>
      );
    },
  };
});
