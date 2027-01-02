import { useCallback, useEffect, useRef, useState } from "react";
import type { Workspace } from "../domain/client";
import { productionRoot } from "../ui/builds";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { readSetting, writeSetting } from "../workspace/viewSettings";
import { SidePanel } from "./SidePanel";
import type { useWorkspacePanels } from "./useWorkspacePanels";
import { WebShell } from "./WebShell";
import "./verification.css";

// Only the origin is shared. Keep paths, queries and bootstrap capabilities out
// of persisted settings; the routing cookie belongs to the preview listener.
const LAST_TARGET = "verification.origin";

type PreviewAction = "load" | "tab" | "fallback";
type Request = { url: string; action?: PreviewAction };

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

// Common multi-label public/shared suffixes where two sibling subdomains are
// treated as cross-site by browsers (so SameSite=Lax cookies will not send).
const SHARED_PARENT_SECOND_LABELS = new Set([
  "co",
  "com",
  "net",
  "org",
  "gov",
  "edu",
  "ac",
  "ne",
  "or",
  "go",
  "mil",
  "github",
  "gitlab",
  "pages",
  "vercel",
  "netlify",
  "workers",
  "ts",
  "herokuapp",
  "appspot",
  "amazonaws",
  "cloudfront",
  "azurewebsites",
  "fly",
  "onrender",
]);

function isLikelyPublicSuffix(labels: readonly string[]): boolean {
  if (labels.length < 2) return true;
  if (labels.length === 2) {
    return SHARED_PARENT_SECOND_LABELS.has(labels[0]);
  }
  return false;
}

// Same-host (different port) and sibling/nested subdomains of a private registrable
// domain share a site so SameSite=Lax preview cookies work inside an iframe.
function sameSitePreviewHost(previewHost: string, pageHost: string): boolean {
  const a = previewHost.toLowerCase().replace(/\.$/, "");
  const b = pageHost.toLowerCase().replace(/\.$/, "");
  if (a === b) return true;
  if (isIpLiteral(a) || isIpLiteral(b)) return false;
  const aParts = a.split(".");
  const bParts = b.split(".");
  if (aParts.length < 2 || bParts.length < 2) return false;
  if (a.endsWith(`.${b}`) && !isLikelyPublicSuffix(bParts)) return true;
  if (b.endsWith(`.${a}`) && !isLikelyPublicSuffix(aParts)) return true;
  if (aParts.length >= 3 && bParts.length >= 3) {
    const parentA = aParts.slice(1);
    const parentB = bParts.slice(1);
    if (parentA.join(".") === parentB.join(".") && !isLikelyPublicSuffix(parentA)) {
      return true;
    }
  }
  return false;
}

export function VerificationPanel({
  workspace,
  chrome,
  previewLink,
  shell,
  selectTab,
}: {
  workspace: Workspace;
  chrome: ReturnType<typeof useWorkspacePanels>["filesChrome"];
  previewLink?: { url: string };
  shell: boolean;
  selectTab: ReturnType<typeof useWorkspacePanels>["selectVerificationTab"];
}) {
  return (
    <SidePanel
      title="Verify"
      subtitle={workspace.name}
      {...chrome}
      actions={
        <SegmentedControl<"verification" | "terminal">
          label="Verification mode"
          value={shell ? "terminal" : "verification"}
          options={[
            { value: "verification", label: "Preview" },
            { value: "terminal", label: "WebShell" },
          ]}
          onChange={selectTab}
        />
      }
    >
      {shell ? (
        workspace.archivedAt ? (
          <p className="verification-hint">Restore this workspace to open a shell.</p>
        ) : (
          <WebShell wsId={workspace.id} />
        )
      ) : (
        <Preview key={workspace.id} link={previewLink} />
      )}
    </SidePanel>
  );
}

function Preview({ link }: { link?: { url: string } }) {
  const [address, setAddress] = useState(() => link?.url ?? readSetting(LAST_TARGET) ?? "");
  const [frame, setFrame] = useState<string>();
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<PreviewAction>();
  const [canOpenInTab, setCanOpenInTab] = useState(false);
  const [replace, setReplace] = useState<{ from: string; to: string; request: Request }>();
  const current = useRef<AbortController | null>(null);
  const sharedLease = useRef<string | undefined>(undefined);

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== sharedLease.current) return;
      current.current?.abort();
      setPending(undefined);
      setReplace(undefined);
      setFrame(undefined);
      setCanOpenInTab(false);
      setNotice(
        event.newValue
          ? `Preview switched to ${event.newValue} in another tab.`
          : "Preview cleared in another tab.",
      );
    };
    window.addEventListener("storage", changed);
    return () => {
      current.current?.abort();
      window.removeEventListener("storage", changed);
    };
  }, []);

  const open = useCallback(async (request: Request, confirmed?: string) => {
    current.current?.abort();
    setPending(undefined);
    setReplace(undefined);
    const { action } = request;
    if (action !== "fallback") {
      setNotice("");
      setCanOpenInTab(false);
    }
    const raw = request.url.trim();
    const target = URL.parse(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (!target || target.username || target.password)
      return setNotice("Enter a local HTTP or HTTPS address without credentials.");
    // Reserve the tab during the user's gesture, not after the network round trip.
    const newTab = action === "tab" || action === "fallback";
    const tab = newTab ? window.open("about:blank", "_blank") : null;
    if (newTab && !tab) return setNotice("Allow pop-ups to open a new tab.");
    if (tab) tab.opener = null;
    const controller = new AbortController();
    current.current = controller;
    setPending(action);
    controller.signal.addEventListener("abort", () => tab?.close(), { once: true });
    try {
      const response = await fetch(new URL("api/preview", productionRoot(location.href)), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: target.href }),
        signal: controller.signal,
      });
      const body = (await response.json()) as { url?: string; error?: string; shared?: boolean };
      if (controller.signal.aborted) return;
      if (!response.ok || !body.url) throw new Error(body.error ?? "Preview unavailable");
      const preview = new URL(body.url);
      if (preview.origin === location.origin || !/^https?:$/.test(preview.protocol))
        throw new Error("A separate preview origin is required.");
      if (!tab) {
        if (location.protocol === "https:" && preview.protocol === "http:") {
          setCanOpenInTab(true);
          setNotice(
            "Cannot embed HTTP preview inside an HTTPS page. Configure [preview].preview_origin with an HTTPS origin, or open it in a new tab.",
          );
          return;
        }
        if (!sameSitePreviewHost(preview.hostname, location.hostname)) {
          setCanOpenInTab(true);
          setNotice("Preview origin is on another site and cannot embed inline.");
          return;
        }
      }
      setNotice("");
      setCanOpenInTab(false);
      const lease = body.shared ? `verification.shared:${preview.origin}` : undefined;
      const from = lease && readSetting(lease);
      if (from && from !== target.origin && confirmed !== from) {
        tab?.close();
        return setReplace({
          from,
          to: target.origin,
          request: { url: request.url, action: newTab ? "tab" : "load" },
        });
      }
      sharedLease.current = lease;
      if (lease) writeSetting(lease, target.origin);
      writeSetting(LAST_TARGET, target.origin);
      if (tab) {
        if (lease && from !== target.origin) setFrame(undefined);
        tab.location.replace(preview.href);
      } else setFrame(preview.href);
    } catch (error) {
      tab?.close();
      if (!controller.signal.aborted)
        setNotice(error instanceof Error ? error.message : "Preview unavailable");
    } finally {
      if (current.current === controller) {
        current.current = null;
        setPending(undefined);
      }
    }
  }, []);
  useEffect(() => {
    if (!link) return;
    setAddress(link.url);
    void open({ url: link.url });
  }, [link, open]);

  return (
    <>
      <form
        className="verification-address"
        onSubmit={(event) => {
          event.preventDefault();
          void open({ url: address, action: "load" });
        }}
      >
        <input
          className="ui-input-bare"
          aria-label="Preview address"
          placeholder="localhost:5173"
          autoComplete="off"
          spellCheck={false}
          value={address}
          onChange={(event) => {
            setAddress(event.target.value);
            setReplace(undefined);
          }}
        />
        <button
          type="submit"
          className="side-panel-btn"
          title="Load preview"
          aria-label="Load preview"
          aria-busy={pending === "load"}
          disabled={!address.trim()}
        >
          {pending === "load" ? (
            <Icon name="refresh" className="action-spinning" />
          ) : (
            <Icon name="play" />
          )}
        </button>
        <button
          type="button"
          className="side-panel-btn"
          title="Open in new tab"
          aria-label="Open in new tab"
          aria-busy={pending === "tab"}
          disabled={!address.trim()}
          onClick={() => void open({ url: address, action: "tab" })}
        >
          {pending === "tab" ? (
            <Icon name="refresh" className="action-spinning" />
          ) : (
            <Icon name="external" />
          )}
        </button>
      </form>
      {replace ? (
        <div className="verification-hint" role="status">
          Switch this browser’s shared preview from {replace.from} to {replace.to}?{" "}
          <button className="btn-inline" onClick={() => void open(replace.request, replace.from)}>
            Switch preview
          </button>
          <button className="btn-inline" onClick={() => setReplace(undefined)}>
            Cancel
          </button>
        </div>
      ) : notice ? (
        <div
          className={canOpenInTab ? "verification-hint verification-fallback" : "verification-hint"}
          role="status"
        >
          <span>{notice}</span>
          {canOpenInTab && (
            <button
              type="button"
              className="btn-inline"
              aria-busy={pending === "fallback"}
              onClick={() => void open({ url: address, action: "fallback" })}
            >
              {pending === "fallback" ? (
                <Icon name="refresh" className="action-spinning" />
              ) : (
                <Icon name="external" />
              )}
              Open in new tab
            </button>
          )}
        </div>
      ) : (
        !frame && (
          <p className="verification-hint">
            Enter a local, LAN or Tailscale address reachable from the YAAT host.
          </p>
        )
      )}
      {frame && (
        <iframe
          title="Live preview"
          className="verification-frame"
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-downloads"
          referrerPolicy="no-referrer"
          src={frame}
        />
      )}
    </>
  );
}
