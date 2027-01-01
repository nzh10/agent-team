import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { SidebarPopover } from "./SidebarPopover";
import { formatSize } from "../ui/format";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { readSetting, writeSetting } from "../workspace/viewSettings";
import { storedWallpaper, transcode, type Wallpaper } from "./wallpaper";
import "./Appearance.css";

const WallpaperPeek = lazy(() =>
  import("./WallpaperPeek").then((module) => ({ default: module.WallpaperPeek })),
);

interface ThemeController {
  get: () => "light" | "dark";
  subscribe: (listener: () => void) => () => void;
  toggle: () => void;
}

declare global {
  interface Window {
    // Installed synchronously by index.html, not by isolated component mounts.
    yaatTheme?: ThemeController;
  }
}

const themes = [
  { value: "light", label: <Icon name="sun" />, title: "Light" },
  { value: "dark", label: <Icon name="moon" />, title: "Dark" },
] as const;
const translucencies = [
  { value: "airy", label: "Airy" },
  { value: "standard", label: "Standard" },
  { value: "focused", label: "Focused" },
] as const;
const setting = "yaat-glass";

function LocalWallpaper() {
  const [glass, setGlass] = useState(() => {
    const saved = readSetting(setting);
    return translucencies.find(({ value }) => value === saved)?.value ?? "standard";
  });
  useEffect(() => {
    document.body.dataset.glass = glass;
    return () => {
      delete document.body.dataset.glass;
    };
  }, [glass]);

  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  // An unreadable record may still need to be cleared. Only null means empty.
  const [wallpaper, setWallpaper] = useState<Wallpaper | null>();
  const [pending, setPending] = useState<"read" | "choose" | "clear" | null>("read");
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    void storedWallpaper().then(
      (saved) => {
        if (!current) return;
        setWallpaper(saved);
        setPending(null);
      },
      () => {
        if (!current) return;
        setError("Wallpaper storage unavailable.");
        setPending(null);
      },
    );
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    if (!wallpaper) return;
    const url = URL.createObjectURL(wallpaper.blob);
    document.body.style.setProperty("--wallpaper-image", `url("${url}")`);
    document.body.dataset.wallpaper = "";
    return () => {
      delete document.body.dataset.wallpaper;
      document.body.style.removeProperty("--wallpaper-image");
      URL.revokeObjectURL(url);
    };
  }, [wallpaper]);

  async function change(file: File | null) {
    if (pending) return;
    setPending(file ? "choose" : "clear");
    setError("");
    let failure = "Could not read image. Choose another file.";
    try {
      const next = file && (await transcode(file));
      failure = file
        ? "Could not save wallpaper in this browser."
        : "Could not clear saved wallpaper.";
      setWallpaper(await storedWallpaper(next));
    } catch {
      setError(failure);
    } finally {
      setPending(null);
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
                setGlass(next);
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

export function Appearance({
  controller,
  sidebarOpen,
}: {
  controller: ThemeController;
  sidebarOpen: boolean;
}) {
  const theme = useSyncExternalStore(controller.subscribe, controller.get);
  return (
    <SidebarPopover
      label="Appearance"
      icon={theme === "dark" ? "moon" : "sun"}
      hint="Saved only in this browser"
      sidebarOpen={sidebarOpen}
      className="appearance-popover"
      headerAction={
        <SegmentedControl
          className="appearance-theme"
          label="Theme"
          value={theme}
          options={themes}
          onChange={(next) => {
            if (controller.get() !== next) controller.toggle();
          }}
        />
      }
    >
      <LocalWallpaper />
    </SidebarPopover>
  );
}
