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

type ContrastPair = readonly [fg: string, bg: string, label: string];

const textPairs: readonly ContrastPair[] = [
  // Body & muted text (WCAG AA >= 4.5:1)
  ["--ink", "--page", "Primary text on page"],
  ["--ink", "--paper", "Primary text on card/panel"],
  ["--ink", "--surface", "Primary text on inset surface"],
  ["--ink", "--input-bg", "Input text on input background"],
  ["--ink", "--control", "Secondary button and help tip text on control fill"],
  ["--ink", "--warn-soft", "Alert body text on warning surface"],
  ["--ink", "--error-soft", "Alert body text on critical surface"],
  ["--muted", "--page", "Muted text on page"],
  ["--muted", "--paper", "Muted text on card/panel"],
  ["--muted", "--surface", "Muted text on inset surface"],
  ["--muted", "--input-bg", "Placeholder/muted text on input background"],

  // Sidebar text (WCAG AA >= 4.5:1)
  ["--sidebar-ink", "--sidebar", "Sidebar primary text"],
  ["--sidebar-ink", "--sidebar-surface", "Sidebar role chip text"],
  ["--sidebar-ink", "--sidebar-hover", "Sidebar hovered link text"],
  ["--sidebar-ink", "--sidebar-control-bg", "Sidebar theme select text"],
  ["--sidebar-muted", "--sidebar", "Sidebar nav link & label text"],
  [
    "--sidebar-active-ink",
    "--sidebar-active-bg",
    "Sidebar active nav link text",
  ],
  ["--accent", "--sidebar", "Sidebar ghost/sign-out link text"],

  // Actions: primary, secondary, destructive
  ["--action-ink", "--action", "Primary button text"],
  ["--action-ink", "--action-hover", "Primary button hover text"],
  ["--danger-ink", "--danger", "Destructive button text"],
  ["--danger-ink", "--danger-hover", "Destructive button hover text"],

  // Status text (WCAG AA >= 4.5:1)
  ["--accent", "--page", "Good/accent text on page"],
  ["--accent", "--paper", "Good/accent text on card"],
  ["--accent", "--surface", "Good/accent text on inset"],
  ["--accent", "--accent-soft", "Good badge/pill text"],
  ["--info", "--page", "Active/info text on page"],
  ["--info", "--paper", "Active/info text on card"],
  ["--info", "--surface", "Active/info text on inset"],
  ["--info", "--info-soft", "Active badge/notice text"],
  ["--warn", "--page", "Attention/warn text on page"],
  ["--warn", "--paper", "Attention/warn text on card"],
  ["--warn", "--surface", "Attention/warn text on inset"],
  ["--warn", "--warn-soft", "Attention badge/notice text"],
  ["--quiet", "--page", "Inactive/quiet text on page"],
  ["--quiet", "--paper", "Inactive/quiet text on card"],
  ["--quiet", "--surface", "Inactive/quiet text on inset"],
  ["--quiet", "--quiet-soft", "Inactive badge/pill text"],
  ["--error", "--page", "Critical/error text on page"],
  ["--error", "--paper", "Critical/error text on card"],
  ["--error", "--surface", "Critical/error text on inset"],
  ["--error", "--error-soft", "Critical badge/notice text"],

  // Notices and digest pills can contain secondary text or links.
  ...["--warn-soft", "--error-soft", "--info-soft", "--quiet-soft"].flatMap(
    (bg) =>
      ["--muted", "--accent"].map((fg): ContrastPair => [
        fg,
        bg,
        "Secondary text or link on a tinted surface",
      ]),
  ),
];

const boundaryPairs: readonly ContrastPair[] = [
  // Primary and destructive button boundaries (WCAG 1.4.11 >= 3.0:1)
  ["--action", "--paper", "Primary button boundary on card"],
  ["--action", "--surface", "Primary button boundary on inset"],
  ["--danger", "--paper", "Destructive button boundary on card"],
  ["--danger", "--surface", "Destructive button boundary on inset"],

  // Meaningful control boundaries (WCAG 1.4.11 >= 3.0:1). Decorative
  // separators do not identify a control or convey a state.
  ["--field-border", "--page", "Control border on page"],
  ["--field-border", "--paper", "Control/input border on card"],
  ["--field-border", "--surface", "Control/input border on inset"],
  ["--field-border", "--input-bg", "Input border on input background"],
  ["--field-border", "--control", "Secondary button border on control fill"],
  ["--sidebar-control-border", "--sidebar", "Sidebar select border on sidebar"],
  [
    "--sidebar-control-border",
    "--sidebar-control-bg",
    "Sidebar select border on select bg",
  ],
  [
    "--sidebar-active-border",
    "--sidebar",
    "Sidebar active item border on sidebar",
  ],
  [
    "--sidebar-active-border",
    "--sidebar-active-bg",
    "Sidebar active item border on active fill",
  ],

  // Focus ring (WCAG 1.4.11 >= 3.0:1)
  ["--focus", "--page", "Focus ring on page"],
  ["--focus", "--paper", "Focus ring on card"],
  ["--focus", "--surface", "Focus ring on inset"],
  ["--focus", "--sidebar", "Focus ring on sidebar"],
  ["--focus", "--input-bg", "Focus ring on input"],

  // Selection indicators and switch tracks (WCAG 1.4.11 >= 3.0:1)
  ["--accent-border", "--page", "Good border on page"],
  ["--accent-border", "--paper", "Good border on card"],
  ["--accent-border", "--surface", "Good border on inset"],
  ["--accent-border", "--accent-soft", "Good border on good fill"],
  ["--warn-border", "--page", "Attention border on page"],
  ["--warn-border", "--paper", "Attention border on card"],
  ["--warn-border", "--surface", "Attention border on inset"],
  ["--warn-border", "--warn-soft", "Attention border on attention fill"],
  ["--quiet-border", "--page", "Inactive border on page"],
  ["--quiet-border", "--paper", "Inactive border on card"],
  ["--quiet-border", "--surface", "Inactive border on inset"],
  ["--quiet-border", "--quiet-soft", "Inactive border on inactive fill"],

  // Meters, power switch thumbs, and analytics chart series (WCAG 1.4.11 >= 3.0:1)
  ["--accent", "--meter-track", "CPU meter bar on meter track"],
  ["--info", "--meter-track", "Jobs meter bar on meter track"],
  ["--metric-ram", "--meter-track", "RAM meter bar on meter track"],
  [
    "--warn-border",
    "--meter-track",
    "Elevated utilization gauge and bar on meter track",
  ],
  ["--error", "--meter-track", "High utilization gauge and bar on meter track"],
  ["--paper", "--quiet-border", "Power switch off thumb on track"],
  ["--action-ink", "--accent-border", "Power switch on thumb on track"],
  ["--action-ink", "--warn-border", "Power switch draining thumb on track"],
  ["--analytics-series-1", "--surface", "Analytics series 1 on chart surface"],
  ["--analytics-series-2", "--surface", "Analytics series 2 on chart surface"],
  ["--analytics-series-3", "--surface", "Analytics series 3 on chart surface"],
  ["--analytics-series-4", "--surface", "Analytics series 4 on chart surface"],
  ["--analytics-series-5", "--surface", "Analytics series 5 on chart surface"],
  ["--analytics-series-6", "--surface", "Analytics series 6 on chart surface"],
  ["--analytics-series-7", "--surface", "Analytics series 7 on chart surface"],
  ["--analytics-series-8", "--surface", "Analytics series 8 on chart surface"],
];

test("every documented light and dark token pair meets WCAG contrast requirements", () => {
  const failures: string[] = [];
  for (const [min, [fg, bg, label]] of [
    ...textPairs.map((pair) => [4.5, pair] as const),
    ...boundaryPairs.map((pair) => [3, pair] as const),
  ]) {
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
