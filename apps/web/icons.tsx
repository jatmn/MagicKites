import type { SVGProps } from "react";

// Shared path geometry for semantic icon aliases (close/cancel, start/resume, check/apply).
const xPath = "M18 6 6 18M6 6l12 12";
const playPath = "M7 5l12 7-12 7V5z";
const checkPath = "M20 6 9 17l-5-5";

/**
 * Single unified 24×24 stroke SVG icon catalog for the MagicKites dashboard (#179).
 * All icons share uniform stroke geometry and inherit `currentColor` from their parent control.
 */
export const iconPaths = {
  // Navigation & sections
  fleet: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  runners: "M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01",
  jobs: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
  pools: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  setup: "M12 5v14M5 12h14M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  history: "M3 3v18h18M8 16v-5m5 5V5m5 11V8",
  usage: "M3 6h17v14H3zM3 6l13-4v4m5 5h-6v4h6z",
  savings: "M3 5l7 7 4-4 7 9m-6 0h6v-6M3 21h18",
  releases: "M3 3h10l9 9-10 10-9-9zM8 8h.1",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z",

  users:
    "M15 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 3a4 4 0 0 1 0 8m1 3a5 5 0 0 1 5 5v2",

  // Common dashboard actions
  refresh: "M21 4v6h-6M21 10a9 9 0 1 0 0 5",
  retry: "M21 12a9 9 0 1 1-2.64-6.36M21 4v6h-6",
  "retry-high": "M13 2 4 14h7l-1 8 9-12h-7l1-8z",
  edit: "M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z",
  delete:
    "M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6",
  cancel: xPath,
  close: xPath,
  stop: "M6 6h12v12H6z",
  start: playPath,
  pause: "M7 5h4v14H7zM13 5h4v14h-4z",
  resume: playPath,
  replace:
    "M21 12a9 9 0 0 1-15.3 6.4M3 12a9 9 0 0 1 15.3-6.4M21 4v5h-5M3 20v-5h5",
  external:
    "M14 4h6v6M10 14 20 4M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  copy: "M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM5 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1",
  filter: "M3 4h18l-7 8.5V19l-4 2v-8.5L3 4z",
  "filter-clear": "M3 4h18l-7 8.5V19l-4 2v-8.5L3 4zM16 14l5 5M21 14l-5 5",
  "chevron-right": "m9 6 6 6-6 6",
  "chevron-down": "m6 9 6 6 6-6",
  "chevron-up": "m18 15-6-6-6 6",
  check: checkPath,
  "check-all": "M18 6 7 17l-5-5M22 10l-7.5 7.5L13 16",
  "dismiss-all": "M3 6h12M3 12h9M3 18h6M16 14l5 5M21 14l-5 5",
  download: "M12 3v12M7 10l5 5 5-5M4 19h16",
  "export-csv":
    "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5zM14 3v5h5M8 13h8M8 17h8M11 11v8",
  "export-json":
    "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5zM14 3v5h5M10 12c-1 0-1.5.5-1.5 1.5S8 15 7.5 15c.5 0 1 .5 1 1.5S9 18 10 18M14 12c1 0 1.5.5 1.5 1.5s.5 1.5 1 1.5c-.5 0-1 .5-1 1.5S15 18 14 18",
  plus: "M12 5v14M5 12h14",
  save: "M5 3h11l3 3v15H5V3zM8 3v5h7V3M8 21v-7h8v7",
  apply: checkPath,
  more: "M5 12h.01M12 12h.01M19 12h.01",
  "move-up": "M12 19V5M5 12l7-7 7 7",
  "move-down": "M12 5v14M19 12l-7 7-7-7",
  "move-top": "M5 4h14M12 20V8M6 14l6-6 6 6",
  "sign-out": "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  "sign-in": "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3",
  keyboard:
    "M3 6h18a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10",
  logs: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6zM14 3v6h6M8 13h8M8 17h5",
  clock: "M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20zM12 6v6l4 2",
  upgrade: "M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20zM12 16V8M8 12l4-4 4 4",
  zoom: "M11 19a8 8 0 1 1 0-16 8 8 0 0 1 0 16zM21 21l-4.35-4.35M11 8v6M8 11h6",
  reset: "M3 12a9 9 0 1 0 2.64-6.36M3 4v6h6",
  wrench:
    "M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17a2.1 2.1 0 1 0 3 3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.8-.7-.7-2.8 2.6-2.6z",
  power: "M12 2v10M18.36 6.64a9 9 0 1 1-12.73 0",
  "shield-check": "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4",
  search: "M11 19a8 8 0 1 1 0-16 8 8 0 0 1 0 16zM21 21l-4.35-4.35",
  undo: "M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
  info: "M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20zM12 16v-4M12 8h.01",
  "arrow-right": "M5 12h14M13 6l6 6-6 6",
} as const;

export type IconName = keyof typeof iconPaths;

export function Icon({
  name,
  size = 16,
  strokeWidth = 2,
  className,
  ...props
}: {
  name: IconName;
  size?: number;
  strokeWidth?: number;
} & Omit<
  SVGProps<SVGSVGElement>,
  "children" | "width" | "height" | "viewBox"
>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={["icon inline-block shrink-0 align-middle", className]
        .filter(Boolean)
        .join(" ")}
      {...props}
    >
      <path d={iconPaths[name]} />
    </svg>
  );
}
