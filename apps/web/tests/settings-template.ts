import { expect, spyOn } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Server rendering skips the effects that load the settings and GitHub directory.
export function renderLoadedSettings(
  page: React.ReactNode,
  settings: object,
  directory?: object,
  layout?: object,
) {
  const useState = React.useState;
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  const state = spyOn(React, "useState");
  try {
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: new URL("https://example.org"),
    });
    state
      .mockImplementation((initial?: unknown) => {
        if (directory && initial === undefined) {
          const loaded = directory;
          directory = undefined;
          return useState(loaded);
        }
        return useState(initial);
      })
      .mockReturnValueOnce([settings, () => {}]);
    if (layout) state.mockReturnValueOnce([layout, () => {}]);
    return renderToStaticMarkup(page);
  } finally {
    state.mockRestore();
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
}

/** Check the resulting DOM across component boundaries, including Radix controls. */
export function expectSettingsTemplate(
  html: string,
  page: string,
  saves: number,
) {
  const count = (selector: string) => {
    let matches = 0;
    new HTMLRewriter()
      .on(selector, {
        element() {
          matches++;
        },
      })
      .transform(html);
    return matches;
  };
  if (page === "general")
    expect(count('[data-slot="stat-card"]')).toBeGreaterThan(0);
  else
    expect(
      count('section[data-slot="card"], section[data-slot="form-section"]'),
      page,
    ).toBeGreaterThan(0);

  for (const field of [
    "input",
    "select",
    "textarea",
    '[role="switch"]',
    '[role="checkbox"]',
    'button[type="submit"]',
  ]) {
    const inside = count(
      `section[data-slot="card"] ${field}, section[data-slot="form-section"] ${field}`,
    );
    // The API report has one legacy range selector above its cards.
    expect(count(field) - inside, page + " " + field).toBeLessThanOrEqual(
      page === "api-usage" && field === "select" ? 1 : 0,
    );
  }
  expect(count("button.cursor-help"), page).toBe(
    count(".flex > button.cursor-help, .inline-flex > button.cursor-help"),
  );
  expect(count('button[type="submit"]'), page).toBe(saves);
  expect(count('form button.primary[type="submit"]'), page).toBe(saves);
  if (saves && page !== "github")
    expect(count('form .flex > button[type="submit"]'), page).toBe(1);
  if (page === "routing") {
    expect(count('form [data-slot="form-section-footer"] > button')).toBe(2);
    expect(html).toContain("Reload settings");
  }
}
