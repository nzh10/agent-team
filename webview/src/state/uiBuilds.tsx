import {
  createContext,
  useEffect,
  useLayoutEffect,
  useEffectEvent,
  useState,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { AUTO_RELOAD, AUTO_RELOAD_TARGET } from "../domain/client";
import { uiTarget, uiUrl } from "../ui/builds";
import { useServerClient } from "./serverContext";

interface Preview {
  id: string;
  label: string;
  branch: string;
  workspaceIds?: string[];
}

interface UiInfo {
  current: { id: string; buildId: string };
  previews: Preview[];
}

export interface UiWork {
  pendingWork(): "busy" | "draft" | null;
  reading(): boolean;
}

export const UiBuilds = createContext<{
  current: string;
  previews?: Preview[];
  error?: string;
  workspace: string | null;
  navigate(id: string): void;
} | null>(null);

export function claimReload(target: string, loaded: string, latest: string) {
  const key = AUTO_RELOAD_TARGET + ":" + target;
  try {
    if (latest === loaded) {
      sessionStorage.removeItem(key);
      return false;
    }
    if (!latest || sessionStorage.getItem(key) === latest) return false;
    sessionStorage.setItem(key, latest);
    sessionStorage.setItem(AUTO_RELOAD, "1");
    return true;
  } catch {
    return false;
  }
}

function watchInteractions(signal: AbortSignal) {
  let last = -Infinity;
  const bump = () => {
    last = performance.now();
  };
  // A native file chooser can leave the launching button focused. The input
  // emits cancel even when the user closes the picker without choosing a file.
  const picker = (event: Event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.type !== "file") return;
    if (event.type === "click") input.dataset.uiBusy = "picking";
    else delete input.dataset.uiBusy;
  };
  for (const type of ["click", "change", "cancel"])
    window.addEventListener(type, picker, { capture: true, signal });
  const pointers = new Set<number>();
  let composing = false;
  let touches = 0;
  const opts = { capture: true, passive: true, signal };
  for (const event of ["keydown", "input", "wheel"]) window.addEventListener(event, bump, opts);
  for (const event of ["pointerdown", "pointerup", "pointercancel"] as const) {
    window.addEventListener(
      event,
      (e) => {
        if (e.type === "pointerdown") pointers.add(e.pointerId);
        else pointers.delete(e.pointerId);
        bump();
      },
      opts,
    );
  }
  for (const event of ["touchstart", "touchend", "touchcancel"] as const) {
    window.addEventListener(
      event,
      (e) => {
        touches = e.touches.length;
        bump();
      },
      opts,
    );
  }
  for (const event of ["compositionstart", "compositionend"] as const) {
    window.addEventListener(
      event,
      (e) => {
        composing = e.type === "compositionstart";
        bump();
      },
      opts,
    );
  }
  window.addEventListener(
    "blur",
    () => {
      pointers.clear();
      touches = 0;
      composing = false;
    },
    opts,
  );
  return () => !composing && !touches && !pointers.size && performance.now() - last >= 2000;
}

export function canLeavePage() {
  const focused = document.activeElement;
  return (
    !focused?.matches("input, textarea, select") &&
    !(focused instanceof HTMLElement && focused.isContentEditable) &&
    window.getSelection()?.isCollapsed !== false &&
    !document.querySelector(
      ':is([data-ui-busy], :popover-open, [role="menu"], dialog[open], [aria-modal="true"], [role="listbox"])',
    )
  );
}

export function UiBuildProvider({
  work,
  workspace,
  children,
}: {
  work: RefObject<UiWork>;
  workspace: string | null;
  children: ReactNode;
}) {
  const client = useServerClient();
  const current = uiTarget(location.href);
  const [status, setStatus] = useState<{ previews?: Preview[]; error?: string }>({});
  // Socket init describes Production even in a preview. Its first arrival
  // must not restart the mount's already-running HTTP poll.
  const init = useRef<string | undefined>(undefined);
  const idle = useRef<() => boolean>(() => false);
  const loaded = useRef(
    document.querySelector<HTMLMetaElement>('meta[name="yaat-build"]')?.content,
  );
  useLayoutEffect(() => {
    window.dispatchEvent(new Event("ui:ready"));
    const controller = new AbortController();
    idle.current = watchInteractions(controller.signal);
    return () => controller.abort();
  }, []);

  const reload = useEffectEvent(() => {
    const url = new URL(location.href);
    if (workspace) url.searchParams.set("ws", workspace);
    else url.searchParams.delete("ws");
    history.replaceState(history.state, "", url);
    location.reload();
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let request: AbortController | undefined;
    let scheduled: number | undefined;
    let latest: string | undefined;
    let since = 0;
    const observe = (buildId: string) => {
      const baseline = (loaded.current ||= buildId);
      if (latest !== buildId) {
        latest = buildId;
        since = performance.now();
      }
      clearTimeout(scheduled);
      if (latest === baseline) {
        claimReload(current, baseline, latest);
        return;
      }
      scheduled = window.setTimeout(
        () => {
          const state = client.getState();
          if (
            !state.connected ||
            !state.snapshotReady ||
            state.pendingDialogs.length ||
            state.pendingSteers.size ||
            document.visibilityState !== "visible" ||
            !document.hasFocus() ||
            !idle.current() ||
            work.current.pendingWork() ||
            work.current.reading() ||
            !canLeavePage()
          )
            return;
          if (claimReload(current, baseline, buildId)) reload();
        },
        Math.max(0, 1000 - (performance.now() - since)),
      );
    };
    const poll = async () => {
      if (request || document.visibilityState !== "visible") return;
      const pending = (request = new AbortController());
      try {
        const res = await fetch("./api/ui", {
          cache: "no-store",
          signal: AbortSignal.any([signal, pending.signal, AbortSignal.timeout(10000)]),
        });
        if (signal.aborted || pending.signal.aborted) return;
        // A rollback can restore a generation without this endpoint. Only a
        // Production page can use the socket identity in that case.
        if (res.status === 404 && current === "production" && init.current) {
          setStatus({ error: "Previews unavailable." });
          observe(init.current);
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as UiInfo;
        if (signal.aborted || pending.signal.aborted) return;
        if (data.current.id !== current || !data.current.buildId || !Array.isArray(data.previews))
          throw new Error("Invalid UI response");
        setStatus({ previews: data.previews });
        observe(data.current.buildId);
      } catch (error) {
        if (signal.aborted || pending.signal.aborted) return;
        clearTimeout(scheduled);
        setStatus({
          error:
            error instanceof Error && error.message === "404" && current !== "production"
              ? "Preview removed."
              : "Couldn’t refresh previews.",
        });
      } finally {
        if (request === pending) request = undefined;
      }
    };
    let timer: number | undefined;
    const refresh = () => {
      clearInterval(timer);
      request?.abort();
      request = undefined;
      clearTimeout(scheduled);
      if (document.visibilityState !== "visible") return;
      timer = window.setInterval(() => void poll(), 4000);
      void poll();
    };
    let initEpoch: number | undefined;
    const onInit = () => {
      const state = client.getState();
      if (!state.connected || !state.snapshotReady) return;
      const reconnect = initEpoch !== undefined && initEpoch !== state.connectionEpoch;
      initEpoch = state.connectionEpoch;
      init.current = state.buildId;
      if (current === "production") loaded.current ||= init.current;
      if (reconnect) refresh();
    };
    const unsubscribe = client.subscribe(onInit);
    onInit();
    window.addEventListener("online", refresh, { signal });
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) refresh();
    };
    window.addEventListener("pageshow", onPageShow, { signal });
    document.addEventListener("visibilitychange", refresh, { signal });
    refresh();
    return () => {
      unsubscribe();
      controller.abort();
      clearInterval(timer);
      clearTimeout(scheduled);
    };
  }, [client, current, work]);

  const navigate = (id: string) => {
    const pending = work.current.pendingWork();
    if (
      pending === "busy" ||
      document.querySelector('[data-ui-busy]:not([data-ui-busy="overlay"])')
    ) {
      client.showError("Wait for the current action to finish before switching.");
      return;
    }
    if (pending && !window.confirm("Discard unsent drafts in all sessions?")) return;
    location.assign(uiUrl(location.href, id, workspace));
  };
  return (
    <UiBuilds.Provider value={{ current, workspace, navigate, ...status }}>
      {children}
    </UiBuilds.Provider>
  );
}
