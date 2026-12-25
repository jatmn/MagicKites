import { isValidElement, type ReactElement, type ReactNode } from "react";

type Element = ReactElement<Record<string, unknown>>;

/**
 * Elements in a tree, parents first and one at a time, so a search stops at its
 * match. It visits children, then the named slots. `expand` calls each function
 * component for its output instead, except `opaque`, a component that needs a
 * real render.
 */
export function* reactElements(
  node: ReactNode,
  options: { slots?: string[]; expand?: boolean; opaque?: unknown } = {},
): Generator<Element, void> {
  if (Array.isArray(node)) {
    for (const child of node) yield* reactElements(child, options);
    return;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return;
  yield node;
  const { slots = [], expand = false, opaque } = options;
  if (expand && node.type === opaque) return;
  const children =
    expand && typeof node.type === "function"
      ? (node.type as (props: unknown) => ReactNode)(node.props)
      : [node.props.children, ...slots.map((slot) => node.props[slot])];
  yield* reactElements(children as ReactNode, options);
}

/** Search children and the named slots of unmounted dashboard components. */
export function findReactElement(
  node: ReactNode,
  match: (el: Element) => boolean,
  slots = ["header", "actions"],
): Element | null {
  for (const element of reactElements(node, { slots }))
    if (match(element)) return element;
  return null;
}
