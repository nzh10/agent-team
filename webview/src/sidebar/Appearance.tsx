import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { SidebarPopover } from "./SidebarPopover";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { readSetting } from "../workspace/viewSettings";
import type { GlassLevel } from "./AppearanceEditor";
import { storedWallpaper, type Wallpaper } from "./wallpaperStore";
import "./Appearance.css";

const LazyAppearanceEditor = lazy(() =>
  import("./AppearanceEditor").then((module) => ({ default: module.AppearanceEditor })),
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
const glassLevels: readonly GlassLevel[] = ["airy", "standard", "focused"];
const setting = "yaat-glass";

export function Appearance({
  controller,
  sidebarOpen,
}: {
  controller: ThemeController;
  sidebarOpen: boolean;
}) {
  const theme = useSyncExternalStore(controller.subscribe, controller.get);
  const [glass, setGlass] = useState<GlassLevel>(() => {
    const saved = readSetting(setting);
    return glassLevels.find((value) => value === saved) ?? "standard";
  });
  useEffect(() => {
    document.body.dataset.glass = glass;
    return () => {
      delete document.body.dataset.glass;
    };
  }, [glass]);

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
      {(open) =>
        (open || !!wallpaper) && (
          <Suspense fallback={null}>
            <LazyAppearanceEditor
              glass={glass}
              onGlassChange={setGlass}
              wallpaper={wallpaper}
              onWallpaperChange={setWallpaper}
              pending={pending}
              onPendingChange={setPending}
              error={error}
              onErrorChange={setError}
            />
          </Suspense>
        )
      }
    </SidebarPopover>
  );
}
