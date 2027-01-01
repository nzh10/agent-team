import { lazy, Suspense, useRef, useState } from "react";
import { formatSize } from "../ui/format";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { writeSetting } from "../workspace/viewSettings";
import { transcode } from "./wallpaper";
import { storedWallpaper, type Wallpaper } from "./wallpaperStore";

const WallpaperPeek = lazy(() =>
  import("./WallpaperPeek").then((module) => ({ default: module.WallpaperPeek })),
);

const translucencies = [
  { value: "airy", label: "Airy" },
  { value: "standard", label: "Standard" },
  { value: "focused", label: "Focused" },
] as const;

export type GlassLevel = (typeof translucencies)[number]["value"];
const setting = "yaat-glass";

export function AppearanceEditor({
  glass,
  onGlassChange,
  wallpaper,
  onWallpaperChange,
  pending,
  onPendingChange,
  error,
  onErrorChange,
}: {
  glass: GlassLevel;
  onGlassChange: (next: GlassLevel) => void;
  wallpaper: Wallpaper | null | undefined;
  onWallpaperChange: (next: Wallpaper | null) => void;
  pending: "read" | "choose" | "clear" | null;
  onPendingChange: (next: "read" | "choose" | "clear" | null) => void;
  error: string;
  onErrorChange: (next: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  async function change(file: File | null) {
    if (pending) return;
    onPendingChange(file ? "choose" : "clear");
    onErrorChange("");
    let failure = "Could not read image. Choose another file.";
    try {
      const next = file && (await transcode(file));
      failure = file
        ? "Could not save wallpaper in this browser."
        : "Could not clear saved wallpaper.";
      onWallpaperChange(await storedWallpaper(next));
    } catch {
      onErrorChange(failure);
    } finally {
      onPendingChange(null);
    }
  }

  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        accept="image/*"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void change(file);
        }}
      />
      <div
        className={dragging ? "wallpaper-drop dragging" : "wallpaper-drop"}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          const file = event.dataTransfer.files[0];
          if (file) void change(file);
        }}
      >
        {wallpaper && (
          <Suspense fallback={null}>
            <WallpaperPeek
              details={`${wallpaper.width} × ${wallpaper.height} · ${wallpaper.blob.type.slice(6).toUpperCase()} · ${formatSize(wallpaper.originalSize)} → ${formatSize(wallpaper.blob.size)}`}
            />
          </Suspense>
        )}
        <button
          type="button"
          className="wallpaper-choose"
          disabled={!!pending}
          aria-busy={pending === "choose"}
          onClick={() => input.current?.click()}
        >
          {pending === "choose" ? (
            <Icon name="refresh" className="action-spinning" />
          ) : (
            !wallpaper && <Icon name="image" />
          )}
          {wallpaper ? "Replace" : "Choose or drop wallpaper"}
        </button>
        {wallpaper !== null && pending !== "read" && (
          <button
            type="button"
            className="wallpaper-clear"
            disabled={!!pending}
            aria-busy={pending === "clear"}
            aria-label="Clear wallpaper"
            title="Clear wallpaper"
            onClick={() => void change(null)}
          >
            {pending === "clear" ? (
              <Icon name="refresh" className="action-spinning" />
            ) : (
              <Icon name="trash" />
            )}
          </button>
        )}
        {wallpaper && (
          <div className="wallpaper-glass">
            <span>Glass</span>
            <SegmentedControl
              label="Glass translucency"
              value={glass}
              options={translucencies}
              onChange={(next) => {
                onGlassChange(next);
                writeSetting(setting, next);
              }}
            />
          </div>
        )}
      </div>
      {(pending === "read" || error) && (
        <span className="appearance-status" role="status">
          {pending === "read" ? "Loading…" : error}
        </span>
      )}
    </>
  );
}
