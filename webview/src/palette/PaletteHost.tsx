import { useCallback, useState, type ComponentProps } from "react";
import { isImeKeyEvent } from "../ui/ime";
import { Icon } from "../ui/Icon";
import { DialogFrame } from "../workspace/DialogFrame";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { matchQuickPrefix, type Picker } from "./prefix";
import "./palette.css";

const loadPalette = () => import("./CommandPalette");

export function PaletteHost({
  preloadPreview,
  ...props
}: Omit<
  ComponentProps<typeof import("./CommandPalette").default>,
  "initial" | "picker" | "setPicker"
> & {
  preloadPreview?: () => Promise<unknown>;
}) {
  const loader = useCallback(async () => {
    const [mod] = await Promise.all([loadPalette(), preloadPreview?.()]);
    return mod;
  }, [preloadPreview]);
  const [picker, setPicker] = useState<Picker>();
  // Keep the modal and the first keystrokes while the search chunk loads.
  const [initial, setInitial] = useState(() => ({
    openedAt: performance.now(),
    text: "",
    move: 0,
    enter: false,
    focused: false,
    composing: false,
    compositionEnd: -Infinity,
  }));
  function beginComposition() {
    setInitial((prev) => ({ ...prev, composing: true, enter: false, move: 0 }));
  }
  function commit(text: string, compositionEnd = initial.compositionEnd) {
    const quick = props.focusSearch && !props.initialScope ? matchQuickPrefix(text) : null;
    setPicker(quick?.kind === "picker" ? quick.picker : undefined);
    setInitial((prev) => ({
      ...prev,
      text,
      composing: false,
      compositionEnd,
      enter: false,
      move: 0,
    }));
  }
  return (
    <DialogFrame
      title="Command palette"
      className="palette"
      initialFocus={props.focusSearch ? undefined : null}
      overlayClass="palette-overlay"
      onClose={props.onClose}
      onEscape={picker ? () => setPicker(undefined) : props.onClose}
    >
      <LazyOverlay
        loader={loader}
        holdLoading={initial.composing}
        properties={{ ...props, initial, picker, setPicker }}
        loading={
          <div className="palette-input">
            <Icon name="search" />
            <input
              data-dialog-focus
              placeholder={props.initialScope ? "Search messages…" : "Search…"}
              role="combobox"
              aria-expanded="false"
              aria-busy="true"
              aria-label="Sessions, files, code…"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="search"
              defaultValue={initial.text}
              onFocus={() => setInitial((prev) => ({ ...prev, focused: true }))}
              onCompositionStart={beginComposition}
              onCompositionEnd={(e) => commit(e.currentTarget.value, e.timeStamp)}
              onChange={(e) => {
                if (initial.composing) return;
                if ((e.nativeEvent as InputEvent).isComposing) beginComposition();
                else commit(e.target.value);
              }}
              onKeyDown={(e) => {
                if (initial.enter || isImeKeyEvent(e, initial.composing, initial.compositionEnd))
                  return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const delta = e.key === "ArrowDown" ? 1 : -1;
                  setInitial((prev) => ({ ...prev, move: prev.move + delta }));
                } else if (e.key === "Enter") setInitial((prev) => ({ ...prev, enter: true }));
              }}
            />
            {props.onWorkspaces && (
              <button
                type="button"
                className="palette-close"
                aria-label="Close palette"
                title="Close palette"
                onClick={props.onClose}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
        }
        error={(retry) => (
          <div className="palette-input">
            <button className="btn-secondary" onClick={retry}>
              Retry loading search
            </button>
            {props.onWorkspaces && (
              <button className="btn-ghost" onClick={props.onWorkspaces}>
                Workspaces
              </button>
            )}
            <button className="btn-ghost" onClick={props.onClose}>
              Cancel
            </button>
          </div>
        )}
      />
    </DialogFrame>
  );
}
