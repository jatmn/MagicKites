import { isValidElement, type ReactElement, type ReactNode } from "react";

/** Search children and the named slots of unmounted dashboard components. */
export function findReactElement(
  node: ReactNode,
  match: (el: ReactElement<Record<string, unknown>>) => boolean,
  slots = ["header", "actions"],
): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findReactElement(child, match, slots);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return null;
  if (match(node)) return node;
  return findReactElement(
    [
      node.props.children,
      ...slots.map((slot) => node.props[slot]),
    ] as ReactNode[],
    match,
    slots,
  );
}

type Element = ReactElement<Record<string, unknown>>;

/**
 * Elements in a tree, parents first and one at a time, so a search stops at its
 * match. `expand` calls each function component for its output, except `opaque`,
 * a component that needs a real render.
 */
export function* reactElements(
  node: ReactNode,
  { expand = false, opaque }: { expand?: boolean; opaque?: unknown } = {},
): Generator<Element, void> {
  if (Array.isArray(node)) {
    for (const child of node) yield* reactElements(child, { expand, opaque });
    return;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return;
  yield node;
  if (expand && node.type === opaque) return;
  const children =
    expand && typeof node.type === "function"
      ? (node.type as (props: unknown) => ReactNode)(node.props)
      : (node.props.children as ReactNode);
  yield* reactElements(children, { expand, opaque });
}
