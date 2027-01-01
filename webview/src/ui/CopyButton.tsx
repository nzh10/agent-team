import { useEffect, useRef, useState } from "react";
import { copyText } from "./copyText";
import { Icon } from "./Icon";

type CopyProps = {
  label?: string;
  icon?: "copy" | "copyPath" | "copyImage";
  className?: string;
  variant?: "menu" | "anchor";
  role?: "menuitem";
  onDismissedFailure?: () => void;
  disabled?: boolean;
  // A viewer can replace the source without remounting the toolbar.
  source?: unknown;
} & ({ text: () => string } | { copy: (signal: AbortSignal) => Promise<void> });

export function CopyButton(props: CopyProps) {
  const { label = "Copy", icon = "copy", className, disabled, source, variant } = props;
  const [feedback, setFeedback] = useState("");
  const pending = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    setFeedback("");
    return () => {
      pending.current?.abort();
      pending.current = null;
      clearTimeout(timer.current);
    };
  }, [source]);

  async function copy() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    clearTimeout(timer.current);
    setFeedback("");
    timer.current = setTimeout(() => setFeedback("Copying…"), 180);
    let ok = false;
    try {
      if ("text" in props) ok = await copyText(props.text());
      else {
        await props.copy(controller.signal);
        ok = true;
      }
    } catch {
      // The platform can reject a clipboard write even after activation.
    }
    if (controller.signal.aborted) {
      // A dismissed reply menu can no longer surface a rejected clipboard write.
      if (!ok) props.onDismissedFailure?.();
      return;
    }
    clearTimeout(timer.current);
    pending.current = null;
    setFeedback(ok ? "Copied" : "Copy failed");
    timer.current = setTimeout(() => setFeedback(""), 1500);
  }

  const busy = feedback === "Copying…";
  const base = variant === "menu" ? "copy-menu-item" : "copy-btn";
  return (
    <button
      type="button"
      role={props.role}
      className={className ? `${base} ${className}` : base}
      data-feedback={feedback || undefined}
      aria-live="polite"
      aria-busy={busy || undefined}
      aria-label={feedback || label}
      title={feedback || label}
      disabled={disabled}
      onClick={() => void copy()}
    >
      {busy ? (
        <Icon name="refresh" className="action-spinning" />
      ) : feedback ? (
        <Icon name={feedback === "Copied" ? "check" : "alert"} />
      ) : variant === "anchor" ? (
        "#"
      ) : (
        <Icon name={icon} />
      )}
      {variant === "menu" && <span className="clip">{feedback || label}</span>}
    </button>
  );
}
