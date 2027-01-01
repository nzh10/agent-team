const queue = "M2.5 8H11M7 4l4 4-4 4M13.5 4v8";

// The panels' icons: 16px line drawings in one stroke, so the rail, the
// panel headers and the row actions read as one family.
export const ICONS = {
  undo: "M6 2.5 2.5 6 6 9.5M3 6h6.5a4 4 0 0 1 0 8H7",
  pen: "M3 13.5h10M10.5 2.5l3 3-6.5 6.5H4v-3z",
  // Marquee corners with a bottom-right crosshair so Box select stays distinct from maximize.
  box: "M2.5 5.5V2.5h3M8.5 2.5h3v3M2.5 8.5v3h3M11.5 9v5M9 11.5h5",
  chevronDown: "M4 6l4 4 4-4",
  chevronUp: "M4 10l4-4 4 4",
  chevronLeft: "M10 4L6 8l4 4",
  quote: "M6 4.5 2.5 8 6 11.5M3 8h6.5a4 4 0 0 1 4 4v1",
  quoteAll: "M5 4.5 1.5 8 5 11.5M9 4.5 5.5 8 9 11.5M6 8h4a4 4 0 0 1 4 4v1",
  minus: "M3.5 8h9",
  jump: "M4 3v5.5a2 2 0 0 0 2 2h7M10 7.5l3 3-3 3",
  arrowDown: "M8 3v10M4.5 9.5 8 13l3.5-3.5",
  arrowDownToLine: "M8 2.75v7.5M4.75 7.25 8 10.5l3.25-3.25M4 13h8",
  arrowLeft: "M13 8H3M6.5 4.5 3 8l3.5 3.5",
  keyboard:
    "M2 3h12q1 0 1 1v8q0 1-1 1H2q-1 0-1-1V4q0-1 1-1ZM3.2 5.8h.1m2.3 0h.1m2.3 0h.1m2.3 0h.1m2.3 0h.1M3.2 8h.1m2.3 0h.1m2.3 0h.1m2.3 0h.1m2.3 0h.1M5.5 10.4h5",
  mic: "M8 2a2 2 0 0 1 2 2v4a2 2 0 0 1-4 0V4a2 2 0 0 1 2-2zM4.5 7.5a3.5 3.5 0 0 0 7 0M8 11v3M6 14h4",

  board: "M2.5 3.5h11v9h-11zM6.2 3.5v9M9.8 3.5v9",
  sidebar:
    "M4.5 2.5h7a2.5 2.5 0 0 1 2.5 2.5v6a2.5 2.5 0 0 1-2.5 2.5h-7A2.5 2.5 0 0 1 2 11V5a2.5 2.5 0 0 1 2.5-2.5ZM6 2.5v11",
  image: "M2 3h12v10H2zM5 6h.1M2.5 11.5l3.3-3.2 2.4 2.3 1.9-1.7 3.4 2.6",
  search: "M11.5 7A4.5 4.5 0 1 1 2.5 7a4.5 4.5 0 0 1 9 0ZM10.2 10.2l3.3 3.3",
  filter: "M2 3h12L9.5 8.5v4l-3 1v-5z",
  usage: "M2.5 2.5v11h11M5.5 10.5V8M8.5 10.5V5.5M11.5 10.5V3.5",
  stats: "M2.5 11.5a5.5 5.5 0 0 1 11 0M8 11l3-4M5 8l.7.7M11 8l-.7.7M8 5.5v1",
  memory:
    "M10.33 3.98C10.33 2.89 9.44 2 8.33 2c-.65 0-1.23.31-1.59.78-.21-.06-.51-.12-.74-.12-1.29 0-2.33 1.03-2.33 2.31M3.67 4.97c0 .33-.33 2.64 1.66 2.64 1.33 0 2 .89 2 1.98s-.89 1.98-2 1.98h-.67c-.33.03-.33 2.43-2.66 2.43M3.67 4.97c-1.29 0-2.34 1.03-2.34 2.31 0 .63.25 1.2.67 1.62M10 2.83C10.35 2.52 10.82 2.33 11.33 2.33c1.11 0 2 .89 2 1.98 0 .11-.01.23-.03.33M13.31 4.65C14.12 5.1 14.67 5.96 14.67 6.95c0 1.45-1.19 2.64-2.67 2.64s-2.67-1.19-2.67-2.64M10.64 9.26c-.16.94-.98 1.65-1.97 1.65-.56 0-1.07-.23-1.43-.6",
  agents: "M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 13.5c.6-2.2 2.6-3.5 5-3.5s4.4 1.3 5 3.5",
  lead: "M2 5l3.5 2L8 3l2.5 4L14 5l-1.5 6h-9zM3.5 13h9",
  files: "M4 2.5h5l3 3v8H4zM9 2.5v3h3",
  maximize: "M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10",
  restore: "M6 2.5V6H2.5M10 2.5V6h3.5M10 13.5V10h3.5M6 13.5V10H2.5",
  lock: "M3.5 7h9v7h-9zM5.5 7V4.5a2.5 2.5 0 0 1 5 0V7M8 10v1.5",
  shield: "M8 1.5 13 3v4c0 3.5-2 5.5-5 7.5C5 12.5 3 10.5 3 7V3zM5.75 7.5l1.5 1.5 3-3",
  sliders:
    "M2 4.5h2.5m3 0H14M2 11.5h6.5m3 0H14M7.5 4.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0ZM11.5 11.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z",
  upload: "M8 10V2M4.5 5.5 8 2l3.5 3.5M2.5 10v3.5h11V10",
  pin: "M4.5 2h7L11 3.5h-.5V7L13 9v1H3V9l2.5-2V3.5H5zM8 10v4.5",
  parent: "M5 2.5v7a3 3 0 0 0 3 3h5.5M1.75 5.75 5 2.5l3.25 3.25",
  outline: "M2 4h1m2 0h9M2 8h1m2 0h9M2 12h1m2 0h9",
  chevron: "M6 4l4 4-4 4",
  output: "M2 8h8m-3-3 3 3-3 3M9 2.5h4.5v11H9",
  input: "M2 3h12v10H2zM5 6l2 2-2 2m4 0h2",
  diamond: "M8 4l4 4-4 4-4-4z",
  question:
    "M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM6.4 6.3a1.65 1.65 0 1 1 2.5 1.4Q8 8.2 8 9.1M8 11h.01",
  info: "M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM8 7v4M8 5h.01",
  bolt: "M9 1 3 9h4l-1 6 7-9H9z",
  sparkles: "M6.5 3Q7.5 8 12 8.5Q7.5 9 6.5 14Q5.5 9 1 8.5Q5.5 8 6.5 3ZM12 1.5v4m-2-2h4",
  compact: "M3 2l5 4 5-4M3 14l5-4 5 4",
  alert: "M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM8 5v3.5m0 2.5h.01",
  copyPath: "M5.5 5.5h8v8h-8zM2.5 10.5v-8h8M10.75 7.5 8.25 11.5",
  copyImage: "M5 5h9v8.5H5zM2 10V2h9M5 12l3.5-3.5 2.5 2.5 1.5-1.5L14 11M11.5 7h.01",
  download: "M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 10v3.5h11V10",
  external: "M9 2.5h4.5V7M13 3 7 9M6 3.5H2.5v10h10V10",
  eye: "M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8ZM10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  trash: "M2.5 4h11M6 4V2h4v2m-6 0 .7 10h6.6L12 4M6.5 7v4m3-4v4",
  close: "M4 4l8 8M12 4l-8 8",
  clear: "M13 8a5 5 0 1 1-1.6-3.7M13 2.8v2.7h-2.7",
  up: "M8 13V3M4 7l4-4 4 4",
  pause: "M5.5 3.5v9M10.5 3.5v9",
  partial: "M8 2.5a5.5 5.5 0 1 0 0 11z",
  rejected: "M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM4 4l8 8",
  stop: "M4 4h8v8H4z",
  queue,
  queued: queue + "M2.5 4h2M2.5 12h2",
  first: "M2.5 3.5v9M13 3.5 6 8l7 4.5z",
  previous: "M12.5 3.5 5 8l7.5 4.5z",
  next: "M3.5 3.5 11 8l-7.5 4.5z",
  last: "M3 3.5 10 8l-7 4.5zM13.5 3.5v9",
  pending: "M4 8h.01M8 8h.01M12 8h.01",
  changes: "M8 2.5v6M5 5.5h6M5 12.5h6",
  play: "M5 3.5v9l7.5-4.5z",
  plus: "M8 3.5v9M3.5 8h9",
  debug: "M6 2.5v11M10 2.5v11M2.5 6h11M2.5 10h11",
  bell: "M3 11c1-1 1.5-2.5 1.5-5a3.5 3.5 0 0 1 7 0c0 2.5.5 4 1.5 5zM6.5 13a1.7 1.7 0 0 0 3 0",
  testPush: "M2.5 2.5 13.5 8 2.5 13.5 5.2 8zM5.2 8h8.3",
  camera: "M2.5 5.5h2.3l1-2h4.4l1 2h2.3v7.5h-11zM8 11.2a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  attach: "M11 6.5 5.5 12a2.1 2.1 0 0 1-3-3l6-6a3.54 3.54 0 0 1 5 5l-6 6",
  diagram: "M6 4.5 8 2.5l2 2-2 2zM2 11h4v3H2zM10 11h4v3h-4zM8 6.5V9M4 9v2M12 9v2M4 9h8",
  code: "M5.5 4 1.5 8l4 4M10.5 4l4 4-4 4M9 2.5 7 13.5",
  copy: "M5.5 5.5h8v8h-8zM2.5 10.5v-8h8",
  check: "M3 8l3.5 3.5L13 5",
  diagnostics: "M2 8h2.5l1.7-4.5 3.2 9 1.9-4.5H14",
  folder: "M2 12.5V4h4.5L8 5.5h6v7z",
  branch:
    "M5.5 5v6m2 1.5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zm0-9a2 2 0 1 1-4 0 2 2 0 0 1 4 0zm5.5 2a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM11.5 7c0 3.5-6 1-6 4",
  refresh: "M12.5 6A5 5 0 0 0 4 4.2L2.5 6m0-3.5V6H6m-2.5 4A5 5 0 0 0 12 11.8l1.5-1.8m0 3.5V10H10",
  sun: "M11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM8 1.5v1m0 11v1M1.5 8h1m11 0h1M3.4 3.4l.8.8m7.6 7.6.8.8m0-9.2-.8.8m-7.6 7.6-.8.8",
  moon: "M13.5 10A5.7 5.7 0 1 1 6 2.5 5.8 5.8 0 0 0 13.5 10Z",
  archive: "M2 3.5h12v2.5H2zM3.2 6v6.5h9.6V6M6.5 8.5h3",
  aside: "M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z",
  clock: "M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM8 5v3l2.2 1.4",
  globe:
    "M8 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12ZM2.3 8h11.4M8 2c1.8 1.6 2.7 3.7 2.7 6S9.8 12.4 8 14M8 2C6.2 3.6 5.3 5.7 5.3 8s.9 4.4 2.7 6",
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : "icon"}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <path
        d={ICONS[name]}
        fill={name === "stop" || name === "diamond" ? "currentColor" : undefined}
      />
    </svg>
  );
}
