import { useContext, useEffect, useMemo, useRef, useState, type Ref, type ReactNode } from "react";
import { detectHtmlFeatures } from "../../../shared/html-features";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";
import { PanelPenContext } from "../ui/selectionOverlay";
import { PreviewFrame } from "./PreviewFrame";
import { type HtmlPreviewMode, type HtmlViewportPreset } from "./htmlPreviewPolicy";

const widths = { responsive: null, mobile: 375, tablet: 768, desktop: 1280 };

type Frame =
  | {
      kind: "url";
      documentId: string;
      url: string;
      path: string;
      title: string;
      mode: HtmlPreviewMode;
      onToggleMode: () => void;
      hasExternalRefs: boolean;
      truncated: boolean;
      openInNewTabUrl: string;
    }
  | { kind: "srcdoc"; source: string; title: string; unclosed?: boolean };

export function HtmlStage({
  ref,
  placeholder,
  pendingMode,
  frame,
  viewport,
  onViewport,
}: {
  ref?: Ref<HTMLDivElement>;
  frame: Frame | undefined;
  placeholder?: ReactNode;
  pendingMode?: HtmlPreviewMode;
  viewport: HtmlViewportPreset;
  onViewport: (preset: HtmlViewportPreset) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  useEffect(() => {
    const el = stage.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setAvailable(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const width = widths[viewport];
  const scale = width && available > 24 ? Math.min(1, (available - 24) / width) : 1;
  const [enabled, setEnabled] = useState(false);
  const source = frame?.kind === "srcdoc" ? frame.source : undefined;
  const mode = frame?.kind === "url" ? frame.mode : enabled ? "interactive" : "static";
  const running = mode === "interactive";
  const pendingLabel =
    pendingMode &&
    (pendingMode === "interactive" ? "Enabling JavaScript…" : "Disabling JavaScript…");
  const setPanelPen = useContext(PanelPenContext);
  useEffect(() => {
    setPanelPen?.(true);
    return () => setPanelPen?.(false);
  }, [setPanelPen]);
  const features = useMemo(
    () => (source === undefined ? undefined : detectHtmlFeatures(source)),
    [source],
  );
  return (
    <div className="html-preview" ref={ref}>
      <div className="html-preview-banner">
        <div className="html-viewport-control">
          <Select
            variant="inline"
            className="fp-viewport"
            ariaLabel="Viewport width"
            value={viewport}
            options={[
              { value: "responsive" as const, label: "Responsive" },
              { value: "mobile" as const, label: "Mobile · 375px" },
              { value: "tablet" as const, label: "Tablet · 768px" },
              { value: "desktop" as const, label: "Desktop · 1280px" },
            ]}
            onChange={onViewport}
          />
        </div>
        <button
          disabled={!frame}
          type="button"
          className={`fp-btn fp-js-btn${running ? " is-on" : ""}`}
          aria-pressed={pendingMode ? undefined : running}
          aria-busy={!!pendingMode || undefined}
          aria-label={pendingLabel}
          aria-live="polite"
          title={
            pendingLabel ??
            (running
              ? "Disable JavaScript"
              : frame?.kind === "url"
                ? "Run trusted scripts in a sandbox with access to preview assets"
                : "Run JavaScript in sandbox")
          }
          onClick={frame?.kind === "url" ? frame.onToggleMode : () => setEnabled(!enabled)}
        >
          {pendingMode ? (
            <>
              <Icon name="refresh" className="action-spinning" />
              {pendingMode === "interactive" ? "On…" : "Off…"}
            </>
          ) : running ? (
            "JS On"
          ) : (
            "Run JS"
          )}
        </button>
        {frame?.kind === "url" && (
          <a
            className="fp-btn icon-btn"
            href={frame.openInNewTabUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open preview in a new tab"
            aria-label="Open preview in a new tab"
          >
            <Icon name="external" />
          </a>
        )}
        {(frame?.kind === "url" ? frame.hasExternalRefs : features?.hasExternalRefs) && (
          <span>External resources blocked</span>
        )}
        {frame?.kind === "url" && frame.truncated && <span>Some folder assets omitted</span>}
        {frame?.kind === "srcdoc" && frame.unclosed && <span>Incomplete HTML block</span>}
      </div>
      <div className="html-preview-stage" ref={stage}>
        {!frame ? (
          placeholder
        ) : (
          <div
            className={`html-preview-frame-shell${width ? " is-sized" : ""}`}
            style={width ? { width: width * scale } : undefined}
          >
            <PreviewFrame
              title={frame.title}
              documentId={frame.kind === "url" ? frame.documentId : undefined}
              label={frame.kind === "url" ? frame.path : frame.title}
              mode={mode}
              viewport={viewport}
              url={frame.kind === "url" ? frame.url : undefined}
              source={source}
              style={
                width
                  ? {
                      width,
                      height: `${100 / scale}%`,
                      transform: `scale(${scale})`,
                      transformOrigin: "top left",
                    }
                  : undefined
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}
