import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DashboardShell } from "./dashboard-shell.tsx";
import { PoolPowerSwitch } from "./fleet-view.tsx";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { InfoTip } from "./ui/info-tip.tsx";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

interface ThemeTokenPair {
  light: string;
  dark: string;
}

const stylesCss = readFileSync(resolve(import.meta.dir, "styles.css"), "utf8");
const shellTsx = readFileSync(
  resolve(import.meta.dir, "dashboard-shell.tsx"),
  "utf8",
);
const indexHtml = readFileSync(resolve(import.meta.dir, "index.html"), "utf8");
const analyticsChartTsx = readFileSync(
  resolve(import.meta.dir, "analytics-chart.tsx"),
  "utf8",
);

function parseLightDarkTokens(css: string): Map<string, ThemeTokenPair> {
  const tokens = new Map<string, ThemeTokenPair>();
  const re =
    /(--[a-z0-9-]+)\s*:\s*light-dark\(\s*(#[0-9a-fA-F]{3,6})\s*,\s*(#[0-9a-fA-F]{3,6})\s*\)\s*;/g;
  for (const match of css.matchAll(re)) {
    tokens.set(match[1]!, {
      light: match[2]!.toLowerCase(),
      dark: match[3]!.toLowerCase(),
    });
  }
  return tokens;
}

function parseHexRgb(hex: string): [number, number, number] {
  let clean = hex.replace(/^#/, "");
  if (clean.length === 3)
    clean = clean
      .split("")
      .map((c) => c + c)
      .join("");
  if (clean.length !== 6)
    throw new Error(`Expected 3- or 6-digit hex color, got ${hex}`);
  return [
    Number.parseInt(clean.slice(0, 2), 16) / 255,
    Number.parseInt(clean.slice(2, 4), 16) / 255,
    Number.parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex).map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function cieLightness(hex: string): number {
  const y = relativeLuminance(hex);
  return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
}

function hsl(hex: string): { h: number; s: number; l: number } {
  const [r, g, b] = parseHexRgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, l };
}

function hueDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

const tokens = parseLightDarkTokens(stylesCss);

function requireToken(name: string): ThemeTokenPair {
  const pair = tokens.get(name);
  if (!pair)
    throw new Error(`Missing light-dark() hex token ${name} in styles.css`);
  return pair;
}

const contrastChecks: ReadonlyArray<{
  fg: string;
  bg: string;
  min: number;
  label: string;
}> = [
  // Body & muted text (WCAG AA >= 4.5:1)
  { fg: "--ink", bg: "--page", min: 4.5, label: "Primary text on page" },
  { fg: "--ink", bg: "--paper", min: 4.5, label: "Primary text on card/panel" },
  {
    fg: "--ink",
    bg: "--surface",
    min: 4.5,
    label: "Primary text on inset surface",
  },
  {
    fg: "--ink",
    bg: "--input-bg",
    min: 4.5,
    label: "Input text on input background",
  },
  {
    fg: "--ink",
    bg: "--control",
    min: 4.5,
    label: "Secondary button and help tip text on control fill",
  },
  {
    fg: "--ink",
    bg: "--warn-soft",
    min: 4.5,
    label: "Alert body text on warning surface",
  },
  {
    fg: "--ink",
    bg: "--error-soft",
    min: 4.5,
    label: "Alert body text on critical surface",
  },
  { fg: "--muted", bg: "--page", min: 4.5, label: "Muted text on page" },
  { fg: "--muted", bg: "--paper", min: 4.5, label: "Muted text on card/panel" },
  {
    fg: "--muted",
    bg: "--surface",
    min: 4.5,
    label: "Muted text on inset surface",
  },
  {
    fg: "--muted",
    bg: "--input-bg",
    min: 4.5,
    label: "Placeholder/muted text on input background",
  },

  // Sidebar text (WCAG AA >= 4.5:1)
  {
    fg: "--sidebar-ink",
    bg: "--sidebar",
    min: 4.5,
    label: "Sidebar primary text",
  },
  {
    fg: "--sidebar-ink",
    bg: "--sidebar-surface",
    min: 4.5,
    label: "Sidebar role chip text",
  },
  {
    fg: "--sidebar-ink",
    bg: "--sidebar-hover",
    min: 4.5,
    label: "Sidebar hovered link text",
  },
  {
    fg: "--sidebar-ink",
    bg: "--sidebar-control-bg",
    min: 4.5,
    label: "Sidebar theme select text",
  },
  {
    fg: "--sidebar-muted",
    bg: "--sidebar",
    min: 4.5,
    label: "Sidebar nav link & label text",
  },
  {
    fg: "--sidebar-active-ink",
    bg: "--sidebar-active-bg",
    min: 4.5,
    label: "Sidebar active nav link text",
  },
  {
    fg: "--accent",
    bg: "--sidebar",
    min: 4.5,
    label: "Sidebar ghost/sign-out link text",
  },

  // Actions: primary, secondary, destructive
  {
    fg: "--action-ink",
    bg: "--action",
    min: 4.5,
    label: "Primary button text",
  },
  {
    fg: "--action-ink",
    bg: "--action-hover",
    min: 4.5,
    label: "Primary button hover text",
  },
  {
    fg: "--action",
    bg: "--paper",
    min: 3.0,
    label: "Primary button boundary on card",
  },
  {
    fg: "--action",
    bg: "--surface",
    min: 3.0,
    label: "Primary button boundary on inset",
  },
  {
    fg: "--danger-ink",
    bg: "--danger",
    min: 4.5,
    label: "Destructive button text",
  },
  {
    fg: "--danger-ink",
    bg: "--danger-hover",
    min: 4.5,
    label: "Destructive button hover text",
  },
  {
    fg: "--danger",
    bg: "--paper",
    min: 3.0,
    label: "Destructive button boundary on card",
  },
  {
    fg: "--danger",
    bg: "--surface",
    min: 3.0,
    label: "Destructive button boundary on inset",
  },

  // Status text (WCAG AA >= 4.5:1)
  { fg: "--accent", bg: "--page", min: 4.5, label: "Good/accent text on page" },
  {
    fg: "--accent",
    bg: "--paper",
    min: 4.5,
    label: "Good/accent text on card",
  },
  {
    fg: "--accent",
    bg: "--surface",
    min: 4.5,
    label: "Good/accent text on inset",
  },
  {
    fg: "--accent",
    bg: "--accent-soft",
    min: 4.5,
    label: "Good badge/pill text",
  },
  { fg: "--info", bg: "--page", min: 4.5, label: "Active/info text on page" },
  { fg: "--info", bg: "--paper", min: 4.5, label: "Active/info text on card" },
  {
    fg: "--info",
    bg: "--surface",
    min: 4.5,
    label: "Active/info text on inset",
  },
  {
    fg: "--info",
    bg: "--info-soft",
    min: 4.5,
    label: "Active badge/notice text",
  },
  {
    fg: "--warn",
    bg: "--page",
    min: 4.5,
    label: "Attention/warn text on page",
  },
  {
    fg: "--warn",
    bg: "--paper",
    min: 4.5,
    label: "Attention/warn text on card",
  },
  {
    fg: "--warn",
    bg: "--surface",
    min: 4.5,
    label: "Attention/warn text on inset",
  },
  {
    fg: "--warn",
    bg: "--warn-soft",
    min: 4.5,
    label: "Attention badge/notice text",
  },
  {
    fg: "--quiet",
    bg: "--page",
    min: 4.5,
    label: "Inactive/quiet text on page",
  },
  {
    fg: "--quiet",
    bg: "--paper",
    min: 4.5,
    label: "Inactive/quiet text on card",
  },
  {
    fg: "--quiet",
    bg: "--surface",
    min: 4.5,
    label: "Inactive/quiet text on inset",
  },
  {
    fg: "--quiet",
    bg: "--quiet-soft",
    min: 4.5,
    label: "Inactive badge/pill text",
  },
  {
    fg: "--error",
    bg: "--page",
    min: 4.5,
    label: "Critical/error text on page",
  },
  {
    fg: "--error",
    bg: "--paper",
    min: 4.5,
    label: "Critical/error text on card",
  },
  {
    fg: "--error",
    bg: "--surface",
    min: 4.5,
    label: "Critical/error text on inset",
  },
  {
    fg: "--error",
    bg: "--error-soft",
    min: 4.5,
    label: "Critical badge/notice text",
  },

  // Notices and digest pills can contain secondary text or links.
  ...["--warn-soft", "--error-soft", "--info-soft", "--quiet-soft"].flatMap(
    (bg) =>
      ["--muted", "--accent"].map((fg) => ({
        fg,
        bg,
        min: 4.5,
        label: "Secondary text or link on a tinted surface",
      })),
  ),

  // Meaningful control boundaries (WCAG 1.4.11 >= 3.0:1). Decorative
  // separators do not identify a control or convey a state.
  {
    fg: "--field-border",
    bg: "--page",
    min: 3.0,
    label: "Control border on page",
  },
  {
    fg: "--field-border",
    bg: "--paper",
    min: 3.0,
    label: "Control/input border on card",
  },
  {
    fg: "--field-border",
    bg: "--surface",
    min: 3.0,
    label: "Control/input border on inset",
  },
  {
    fg: "--field-border",
    bg: "--input-bg",
    min: 3.0,
    label: "Input border on input background",
  },
  {
    fg: "--field-border",
    bg: "--control",
    min: 3.0,
    label: "Secondary button border on control fill",
  },
  {
    fg: "--sidebar-control-border",
    bg: "--sidebar",
    min: 3.0,
    label: "Sidebar select border on sidebar",
  },
  {
    fg: "--sidebar-control-border",
    bg: "--sidebar-control-bg",
    min: 3.0,
    label: "Sidebar select border on select bg",
  },
  {
    fg: "--sidebar-active-border",
    bg: "--sidebar",
    min: 3.0,
    label: "Sidebar active item border on sidebar",
  },
  {
    fg: "--sidebar-active-border",
    bg: "--sidebar-active-bg",
    min: 3.0,
    label: "Sidebar active item border on active fill",
  },

  // Focus ring (WCAG 1.4.11 >= 3.0:1)
  { fg: "--focus", bg: "--page", min: 3.0, label: "Focus ring on page" },
  { fg: "--focus", bg: "--paper", min: 3.0, label: "Focus ring on card" },
  { fg: "--focus", bg: "--surface", min: 3.0, label: "Focus ring on inset" },
  { fg: "--focus", bg: "--sidebar", min: 3.0, label: "Focus ring on sidebar" },
  { fg: "--focus", bg: "--input-bg", min: 3.0, label: "Focus ring on input" },

  // Selection indicators and switch tracks (WCAG 1.4.11 >= 3.0:1)
  {
    fg: "--accent-border",
    bg: "--page",
    min: 3.0,
    label: "Good border on page",
  },
  {
    fg: "--accent-border",
    bg: "--paper",
    min: 3.0,
    label: "Good border on card",
  },
  {
    fg: "--accent-border",
    bg: "--surface",
    min: 3.0,
    label: "Good border on inset",
  },
  {
    fg: "--accent-border",
    bg: "--accent-soft",
    min: 3.0,
    label: "Good border on good fill",
  },
  {
    fg: "--warn-border",
    bg: "--page",
    min: 3.0,
    label: "Attention border on page",
  },
  {
    fg: "--warn-border",
    bg: "--paper",
    min: 3.0,
    label: "Attention border on card",
  },
  {
    fg: "--warn-border",
    bg: "--surface",
    min: 3.0,
    label: "Attention border on inset",
  },
  {
    fg: "--warn-border",
    bg: "--warn-soft",
    min: 3.0,
    label: "Attention border on attention fill",
  },
  {
    fg: "--quiet-border",
    bg: "--page",
    min: 3.0,
    label: "Inactive border on page",
  },
  {
    fg: "--quiet-border",
    bg: "--paper",
    min: 3.0,
    label: "Inactive border on card",
  },
  {
    fg: "--quiet-border",
    bg: "--surface",
    min: 3.0,
    label: "Inactive border on inset",
  },
  {
    fg: "--quiet-border",
    bg: "--quiet-soft",
    min: 3.0,
    label: "Inactive border on inactive fill",
  },

  // Meters, power switch thumbs, and analytics chart series (WCAG 1.4.11 >= 3.0:1)
  {
    fg: "--accent",
    bg: "--meter-track",
    min: 3.0,
    label: "CPU meter bar on meter track",
  },
  {
    fg: "--info",
    bg: "--meter-track",
    min: 3.0,
    label: "Jobs meter bar on meter track",
  },
  {
    fg: "--metric-ram",
    bg: "--meter-track",
    min: 3.0,
    label: "RAM meter bar on meter track",
  },
  {
    fg: "--warn-border",
    bg: "--meter-track",
    min: 3.0,
    label: "Elevated utilization gauge and bar on meter track",
  },
  {
    fg: "--error",
    bg: "--meter-track",
    min: 3.0,
    label: "High utilization gauge and bar on meter track",
  },
  {
    fg: "--paper",
    bg: "--quiet-border",
    min: 3.0,
    label: "Power switch off thumb on track",
  },
  {
    fg: "--action-ink",
    bg: "--accent-border",
    min: 3.0,
    label: "Power switch on thumb on track",
  },
  {
    fg: "--action-ink",
    bg: "--warn-border",
    min: 3.0,
    label: "Power switch draining thumb on track",
  },
  {
    fg: "--analytics-series-1",
    bg: "--surface",
    min: 3.0,
    label: "Analytics series 1 on chart surface",
  },
  {
    fg: "--analytics-series-2",
    bg: "--surface",
    min: 3.0,
    label: "Analytics series 2 on chart surface",
  },
  {
    fg: "--analytics-series-3",
    bg: "--surface",
    min: 3.0,
    label: "Analytics series 3 on chart surface",
  },
  {
    fg: "--analytics-series-4",
    bg: "--surface",
    min: 3.0,
    label: "Analytics series 4 on chart surface",
  },
  {
    fg: "--analytics-series-5",
    bg: "--surface",
    min: 3.0,
    label: "Analytics series 5 on chart surface",
  },
  {
    fg: "--analytics-series-6",
    bg: "--surface",
    min: 3.0,
    label: "Analytics series 6 on chart surface",
  },
  {
    fg: "--analytics-series-7",
    bg: "--surface",
    min: 3.0,
    label: "Analytics series 7 on chart surface",
  },
  {
    fg: "--analytics-series-8",
    bg: "--surface",
    min: 3.0,
    label: "Analytics series 8 on chart surface",
  },
];

test("every documented light and dark token pair meets WCAG contrast requirements", () => {
  const failures: string[] = [];
  for (const { fg, bg, min, label } of contrastChecks) {
    const fgPair = requireToken(fg);
    const bgPair = requireToken(bg);
    const lightRatio = contrastRatio(fgPair.light, bgPair.light);
    const darkRatio = contrastRatio(fgPair.dark, bgPair.dark);
    if (lightRatio < min) {
      failures.push(
        `[light] ${label} (${fg} ${fgPair.light} on ${bg} ${bgPair.light}): ${lightRatio.toFixed(2)}:1 < ${min}:1`,
      );
    }
    if (darkRatio < min) {
      failures.push(
        `[dark]  ${label} (${fg} ${fgPair.dark} on ${bg} ${bgPair.dark}): ${darkRatio.toFixed(2)}:1 < ${min}:1`,
      );
    }
  }
  expect(failures).toEqual([]);
});

test("light and dark surface hierarchies are clearly separated and sidebar follows the active theme", () => {
  const page = requireToken("--page");
  const paper = requireToken("--paper");
  const surface = requireToken("--surface");
  const inputBg = requireToken("--input-bg");
  const sidebar = requireToken("--sidebar");

  // Dark theme: gray canvas, lifted cards and inset surfaces, with recessed inputs.
  const darkPageL = cieLightness(page.dark);
  const darkPaperL = cieLightness(paper.dark);
  const darkSurfaceL = cieLightness(surface.dark);
  const darkInputL = cieLightness(inputBg.dark);
  const darkSidebarL = cieLightness(sidebar.dark);

  expect(darkPageL).toBeGreaterThanOrEqual(10);
  for (const background of [
    page.dark,
    paper.dark,
    surface.dark,
    sidebar.dark,
  ]) {
    expect(
      contrastRatio(requireToken("--border").dark, background),
    ).toBeLessThan(2);
  }
  expect(darkPaperL - darkPageL).toBeGreaterThanOrEqual(7);
  expect(darkSurfaceL - darkPaperL).toBeGreaterThanOrEqual(7);
  expect(darkPaperL - darkInputL).toBeGreaterThanOrEqual(5);
  expect(darkSidebarL).toBeLessThan(15);

  // Light theme: sidebar is genuinely light (not fixed dark), paper is brighter than page and inset surface.
  const lightPageL = cieLightness(page.light);
  const lightPaperL = cieLightness(paper.light);
  const lightSurfaceL = cieLightness(surface.light);
  const lightSidebarL = cieLightness(sidebar.light);

  expect(lightSidebarL).toBeGreaterThanOrEqual(85);
  expect(lightPaperL - lightPageL).toBeGreaterThanOrEqual(5);
  expect(lightPaperL - lightSurfaceL).toBeGreaterThanOrEqual(5);

  // Secondary controls stay white in light mode and lift above cards in dark mode.
  const control = requireToken("--control");
  expect(control.light).toBe(paper.light);
  expect(cieLightness(control.dark) - darkPaperL).toBeGreaterThanOrEqual(7);
});

test("statuses and actions use distinct hue families in both light and dark themes", () => {
  const chromaticStatuses = [
    "--accent",
    "--info",
    "--warn",
    "--error",
  ] as const;
  const quiet = requireToken("--quiet");
  const action = requireToken("--action");
  const danger = requireToken("--danger");

  for (const mode of ["light", "dark"] as const) {
    // Inactive status stays visually neutral/desaturated so it never competes with chromatic statuses.
    expect(hsl(quiet[mode]).s).toBeLessThanOrEqual(0.25);

    // Every pair of chromatic statuses is clearly separated in hue.
    for (let i = 0; i < chromaticStatuses.length; i++) {
      for (let j = i + 1; j < chromaticStatuses.length; j++) {
        const a = requireToken(chromaticStatuses[i]!)[mode];
        const b = requireToken(chromaticStatuses[j]!)[mode];
        expect(hueDistance(hsl(a).h, hsl(b).h)).toBeGreaterThanOrEqual(30);
      }
    }

    // Primary and destructive actions use strongly distinct hues.
    expect(
      hueDistance(hsl(action[mode]).h, hsl(danger[mode]).h),
    ).toBeGreaterThanOrEqual(90);
  }
});

test("focus reset is restricted to programmatic dashboard landmarks", () => {
  expect(stylesCss).not.toMatch(/^\s*\[tabindex="-1"\]:focus\s*\{/m);
  expect(stylesCss).toMatch(
    /:focus-visible\s*\{\s*outline: 3px solid var\(--focus\)/,
  );
});

test("Icon, secondary, and help tip buttons keep visible control boundaries", () => {
  const shell = renderToStaticMarkup(
    createElement(DashboardShell, { theme: "system" }),
  );
  expect(shell).not.toContain("shortcuts");
  const controls = [
    renderToStaticMarkup(
      createElement(IconButton, { icon: "refresh", label: "Refresh" }),
    ),
    shell.match(/<button[^>]*id="refresh"[^>]*>/)?.[0] ?? "",
    renderToStaticMarkup(
      createElement(Button, { variant: "outline" }, "Edit limits"),
    ),
    renderToStaticMarkup(createElement(InfoTip, { text: "Help" })),
  ];
  for (const html of controls) {
    expect(html).toContain(" border ");
    const border = requireToken(
      / border-\[var\((--[\w-]+)\)\]/.exec(html)?.[1] ?? "",
    );
    for (const mode of ["light", "dark"] as const) {
      for (const surface of ["--page", "--paper", "--surface"]) {
        expect(
          contrastRatio(border[mode], requireToken(surface)[mode]),
        ).toBeGreaterThanOrEqual(3);
      }
    }
  }
});

test("pool power switches drop the outer pill and keep a visible track in every state", () => {
  const states = [
    {
      power: { off: false, remaining: 0 },
      state: "on",
      track: "--accent-border",
    },
    {
      power: { off: true, remaining: 2 },
      state: "draining",
      track: "--warn-border",
    },
    {
      power: { off: true, remaining: 0 },
      state: "off",
      track: "--quiet-border",
    },
  ] as const;
  for (const { power, state, track } of states) {
    const html = renderToStaticMarkup(
      createElement(PoolPowerSwitch, {
        pool: { id: "one", name: "One", revision: 1, power },
      }),
    );
    expect(html).toContain(`data-state="${state}"`);
    const root = /<button[^>]*>/.exec(html)?.[0] ?? "";
    expect(root).toContain(" border-0 ");
    expect(root).not.toMatch(/(?:^|[\s:])(?:border|bg)-\[var/);
    const trackClass =
      /data-slot="labeled-switch-track"[^>]*class="([^"]*)"|class="([^"]*)"[^>]*data-slot="labeled-switch-track"/.exec(
        html,
      );
    const classes = (trackClass?.[1] ?? trackClass?.[2] ?? "").split(" ");
    const token =
      state === "off"
        ? classes.find((c) => c.startsWith("bg-[var("))
        : classes.find((c) =>
            c.startsWith(`group-data-[state=${state}]:bg-[var(`),
          );
    expect(token).toContain(`var(${track})`);
    for (const mode of ["light", "dark"] as const) {
      for (const surface of ["--page", "--paper", "--surface", "--tile"]) {
        expect(
          contrastRatio(requireToken(track)[mode], requireToken(surface)[mode]),
        ).toBeGreaterThanOrEqual(3);
      }
    }
  }
});

test("KPI tiles match card elevation in light mode and keep the dark hierarchy", () => {
  const page = requireToken("--page");
  const paper = requireToken("--paper");
  const surface = requireToken("--surface");
  const tile = requireToken("--tile");
  // Light: top-level tiles sit at the same level as cards, not the page tint.
  expect(tile.light).toBe(paper.light);
  expect(cieLightness(tile.light) - cieLightness(page.light)).toBeGreaterThan(
    3,
  );
  // Dark: tiles keep the existing raised inset surface above cards and page.
  expect(tile.dark).toBe(surface.dark);
  expect(cieLightness(tile.dark)).toBeGreaterThan(cieLightness(paper.dark));
  expect(cieLightness(paper.dark)).toBeGreaterThan(cieLightness(page.dark));
  // Inside a card the tile token resolves to the inset surface.
  expect(
    cieLightness(paper.light) - cieLightness(surface.light),
  ).toBeGreaterThan(3);
});

test("sidebar, theme picker, pills, and layout rules use theme tokens instead of hard-coded colors", () => {
  const stripCommentsAndCustomProps = (css: string) =>
    css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--[a-z0-9-]+\s*:[^;]+;/gi, "");

  for (const [file, css] of [["styles.css", stylesCss]] as const) {
    const stripped = stripCommentsAndCustomProps(css);
    expect({
      file,
      hexMatches: stripped.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [],
    }).toEqual({ file, hexMatches: [] });
    expect({
      file,
      fnColors: stripped.match(/\b(?:rgba?|hsla?|oklch)\(/gi) ?? [],
    }).toEqual({ file, fnColors: [] });
    expect({
      file,
      namedColors: stripped.match(/:\s*(?:white|black)\b/gi) ?? [],
    }).toEqual({ file, namedColors: [] });
  }

  // The theme select must not lock itself to dark color-scheme in light mode.
  const themeSelect =
    renderToStaticMarkup(
      createElement(DashboardShell, { theme: "system" }),
    ).match(/<select[^>]*>/)?.[0] ?? "";
  expect(themeSelect).toContain("bg-[var(--sidebar-control-bg)]");
  expect(themeSelect).toContain("border-[var(--sidebar-control-border)]");
  expect(themeSelect).not.toMatch(/scheme-dark|color-scheme:\s*dark/);

  // Text and tint distinguish statuses without bright outlines.
  for (const name of ["accent", "info", "warn", "error"]) {
    expect(hsl(requireToken(`--${name}-soft`).dark).s).toBeLessThan(0.35);
  }

  // Brand logo SVG and HTML theme-color meta must adapt to light and dark themes.
  expect(shellTsx).not.toMatch(/(?:fill|stroke)="#[0-9a-fA-F]{3,6}"/);
  expect(indexHtml).toContain('media="(prefers-color-scheme: light)"');
  expect(indexHtml).toContain('media="(prefers-color-scheme: dark)"');
});

test("analytics chart fallback colors stay aligned with CSS theme tokens", () => {
  for (const index of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const pair = requireToken(`--analytics-series-${index}`);
    expect(analyticsChartTsx).toContain(pair.light);
    expect(analyticsChartTsx).toContain(pair.dark);
  }
  for (const tokenName of [
    "--muted",
    "--ink",
    "--paper",
    "--surface",
    "--border",
    "--field-border",
  ]) {
    const pair = requireToken(tokenName);
    expect(analyticsChartTsx).toContain(pair.light);
    expect(analyticsChartTsx).toContain(pair.dark);
  }
  expect(analyticsChartTsx).not.toContain('"#4c76d944"');
});
