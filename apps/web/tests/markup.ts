import { expect } from "bun:test";

/** The markup contains each text. */
export function shows(html: string | undefined, ...texts: string[]) {
  for (const text of texts) expect(html).toContain(text);
}

/** The markup contains none of the texts. */
export function hides(html: string | undefined, ...texts: string[]) {
  for (const text of texts) expect(html).not.toContain(text);
}
