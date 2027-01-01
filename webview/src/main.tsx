import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./fonts/jetbrains-mono/regular/result.css";
import "./fonts/jetbrains-mono/medium/result.css";
import "./fonts/jetbrains-mono/semibold/result.css";
import "./fonts/jetbrains-mono/bold/result.css";
import "./fonts/jetbrains-mono/italic/result.css";
import "./fonts/jetbrains-mono/medium-italic/result.css";
import "./fonts/jetbrains-mono/semibold-italic/result.css";
import "./fonts/jetbrains-mono/bold-italic/result.css";
import "./fonts/noto-sans-sc-mono/regular/result.css";
import "./fonts/noto-sans-sc-mono/medium/result.css";
import "./fonts/noto-sans-sc-mono/semibold/result.css";
import "./fonts/noto-sans-sc-mono/bold/result.css";
import "./fonts/noto-sans-sc-mono/italic/result.css";
import "./styles.css";

// Vite serves the shell without the backend's login redirect. Browsers hide
// the HTTP status of a rejected WebSocket handshake.
if (import.meta.env.DEV && !new URLSearchParams(location.search).has("replay")) {
  const session = await fetch("./api/push/public-key", { signal: AbortSignal.timeout(3000) }).catch(
    () => null,
  );
  if (session?.status === 401) location.replace("./login" + location.search);
}

navigator.serviceWorker?.addEventListener("message", (event: MessageEvent<{ type?: unknown }>) => {
  if (event.data?.type === "yaat.focus-workspace")
    event.ports[0]?.postMessage(
      document.visibilityState === "visible" && document.hasFocus()
        ? new URL(location.href).searchParams.get("ws")
        : null,
    );
});

createRoot(document.getElementById("root")!, {
  onUncaughtError(error, info) {
    console.error(error, info.componentStack);
    window.dispatchEvent(new Event("ui:fatal"));
  },
}).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
