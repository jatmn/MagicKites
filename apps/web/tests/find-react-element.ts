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
