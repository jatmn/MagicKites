import { expect } from "bun:test";

/** Rendered text, or a list of whole texts such as the classes of one element. */
type Rendered = string | readonly string[] | null | undefined;

/** The markup contains each text. A list contains each text as an item. */
export function shows(html: Rendered, ...texts: string[]) {
  for (const text of texts) expect(html).toContain(text);
}

/** The markup contains none of the texts. A list has none of them as an item. */
export function hides(html: Rendered, ...texts: string[]) {
  for (const text of texts) expect(html).not.toContain(text);
}
