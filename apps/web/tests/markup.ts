import { expect } from "bun:test";

/** Rendered markup, or the class list of one element. */
type Rendered = string | readonly string[] | null | undefined;

/** The markup contains each text. A class list contains each class. */
export function shows(html: Rendered, ...texts: string[]) {
  for (const text of texts) expect(html).toContain(text);
}

/** The markup contains none of the texts. A class list has none of the classes. */
export function hides(html: Rendered, ...texts: string[]) {
  for (const text of texts) expect(html).not.toContain(text);
}
