import { Fragment, useId, useReducer, type ReactNode } from "react";
import { Icon, type IconName } from "../icons.tsx";
import { cn } from "./cn.ts";

export interface SidebarNavItem {
  /** Unique across the whole navigation tree. */
  readonly id: string;
  readonly label: string;
  /** A branch without a link is a toggle row for its children. */
  readonly href?: string | undefined;
  readonly icon?: IconName | undefined;
  readonly current?: "page" | "location" | undefined;
  readonly badge?: ReactNode | undefined;
  /** Nested items shown in an expandable tree under this item. */
  readonly children?: readonly SidebarNavItem[] | undefined;
}

export interface SidebarNavGroup {
  readonly id: string;
  readonly label: string;
  readonly items: readonly SidebarNavItem[];
}

export interface SidebarNavProps {
  groups: readonly SidebarNavGroup[];
  ariaLabel?: string | undefined;
  className?: string | undefined;
}

/** IDs of branches that contain the current item, outermost first. */
export function sidebarNavCurrentBranches(
  items: readonly SidebarNavItem[],
): string[] {
  for (const item of items) {
    if (!item.children?.length) continue;
    const inner = sidebarNavCurrentBranches(item.children);
    if (inner.length || item.children.some((child) => child.current))
      return [item.id, ...inner];
  }
  return [];
}

export type SidebarNavExpansion = {
  readonly expanded: ReadonlySet<string>;
  /** Branches last opened to reveal the current item. */
  readonly revealed: string;
};

export type SidebarNavExpansionAction =
  | { readonly type: "toggle"; readonly id: string }
  | { readonly type: "reveal"; readonly ids: readonly string[] };

/**
 * Branches stay open or closed while the user navigates. Moving to a new
 * current item opens the branches around it and leaves the others alone.
 */
export function sidebarNavExpansion(
  state: SidebarNavExpansion,
  action: SidebarNavExpansionAction,
): SidebarNavExpansion {
  if (action.type === "toggle") {
    const expanded = new Set(state.expanded);
    if (!expanded.delete(action.id)) expanded.add(action.id);
    return { ...state, expanded };
  }
  const revealed = action.ids.join("\0");
  if (revealed === state.revealed) return state;
  return {
    expanded: new Set([...state.expanded, ...action.ids]),
    revealed,
  };
}

const rowClasses =
  "flex min-h-9 min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-[length:var(--text-sm)] font-medium no-underline transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] min-[68rem]:gap-2.5";
const activeClasses =
  "bg-[var(--sidebar-active-bg)] font-semibold text-[var(--sidebar-active-ink)] shadow-[inset_3px_0_var(--sidebar-active-border)]";
/** A current branch that is open marks its path; the current child carries the highlight. */
const pathClasses =
  "font-semibold text-[var(--sidebar-ink)] hover:bg-[var(--sidebar-hover)]";
const idleClasses =
  "text-[var(--sidebar-muted)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-ink)]";
const toggleClasses =
  "cursor-pointer border-0 bg-transparent text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]";

function NavTree({
  items,
  depth,
  baseId,
  expanded,
  onToggle,
}: {
  items: readonly SidebarNavItem[];
  depth: number;
  baseId: string;
  expanded: ReadonlySet<string>;
  onToggle: (id: string) => void;
}) {
  return items.map((item) => {
    const children = item.children ?? [];
    const branch = children.length > 0;
    const open = branch && expanded.has(item.id);
    const holdsCurrent = branch && sidebarNavCurrentBranches([item]).length > 0;
    const tone =
      item.current === undefined && !(holdsCurrent && !open)
        ? idleClasses
        : open && holdsCurrent
          ? pathClasses
          : activeClasses;
    const listId = `${baseId}-${item.id}`;
    const chevron = (
      <Icon
        name="chevron-right"
        size={14}
        className={cn("shrink-0 transition-transform", open && "rotate-90")}
      />
    );
    const content = (
      <>
        {item.icon && (
          <Icon
            name={item.icon}
            size={17}
            strokeWidth={1.8}
            className="shrink-0"
          />
        )}
        <span className="min-w-0 truncate">{item.label}</span>
        {item.badge && <span className="ml-auto shrink-0">{item.badge}</span>}
      </>
    );
    const row = item.href ? (
      <a
        href={item.href}
        data-section={item.id}
        aria-current={item.current}
        className={cn(rowClasses, tone, branch && "flex-1")}
      >
        {content}
      </a>
    ) : (
      <button
        type="button"
        data-section={item.id}
        data-current={holdsCurrent || undefined}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => onToggle(item.id)}
        className={cn(rowClasses, toggleClasses, tone, "w-full")}
      >
        {chevron}
        {content}
      </button>
    );
    if (!branch)
      return depth === 0 ? (
        <Fragment key={item.id}>{row}</Fragment>
      ) : (
        <li key={item.id}>{row}</li>
      );
    const Wrapper = depth === 0 ? "div" : "li";
    return (
      <Wrapper
        key={item.id}
        data-slot="sidebar-nav-branch"
        className={cn(
          "grid min-w-0 gap-0.5",
          open && depth === 0 && "basis-full",
        )}
      >
        {item.href ? (
          <div className="flex min-w-0 items-center gap-0.5">
            {row}
            <button
              type="button"
              aria-expanded={open}
              aria-controls={listId}
              aria-label={`${item.label} submenu`}
              onClick={() => onToggle(item.id)}
              className={cn(
                "flex size-9 shrink-0 items-center justify-center rounded-lg",
                toggleClasses,
                idleClasses,
              )}
            >
              {chevron}
            </button>
          </div>
        ) : (
          row
        )}
        <ul
          id={listId}
          hidden={!open}
          className="m-0 ms-4 grid list-none gap-0.5 border-s border-[var(--sidebar-surface)] ps-2"
        >
          <NavTree
            items={children}
            depth={depth + 1}
            baseId={baseId}
            expanded={expanded}
            onToggle={onToggle}
          />
        </ul>
      </Wrapper>
    );
  });
}

/**
 * Shared grouped left navigation for the dashboard app shell, styled on the
 * sidebar design tokens in both light and dark themes. Items with children
 * expand into a tree; the branches around the current item open on their own.
 */
export function SidebarNav({
  groups,
  ariaLabel = "Dashboard sections",
  className,
}: SidebarNavProps) {
  const baseId = useId();
  const nonEmptyGroups = groups.filter((group) => group.items.length > 0);
  const currentBranches = sidebarNavCurrentBranches(
    nonEmptyGroups.flatMap((group) => group.items),
  );
  const [state, dispatch] = useReducer(
    sidebarNavExpansion,
    currentBranches,
    (ids): SidebarNavExpansion => ({
      expanded: new Set(ids),
      revealed: ids.join("\0"),
    }),
  );
  if (currentBranches.join("\0") !== state.revealed)
    dispatch({ type: "reveal", ids: currentBranches });
  const onToggle = (id: string) => dispatch({ type: "toggle", id });
  return (
    <nav
      data-slot="sidebar-nav"
      aria-label={ariaLabel}
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 min-[68rem]:grid min-[68rem]:items-stretch min-[68rem]:gap-3.5",
        className,
      )}
    >
      {nonEmptyGroups.map((group) => {
        // On narrow screens an open tree takes its own full-width row.
        const open = group.items.some(
          (item) => item.children?.length && state.expanded.has(item.id),
        );
        return (
          <div
            key={group.id}
            data-slot="sidebar-nav-group"
            data-group={group.id}
            className={cn(
              "flex flex-wrap items-center gap-1 min-[68rem]:grid min-[68rem]:gap-1",
              open && "basis-full",
            )}
          >
            <span className="hidden px-2.5 text-[length:var(--text-xs)] font-semibold tracking-wider text-[var(--sidebar-muted)] uppercase min-[68rem]:block">
              {group.label}
            </span>
            <div
              className={cn(
                "flex flex-wrap items-center gap-1 min-[68rem]:grid min-[68rem]:gap-0.5",
                open && "basis-full",
              )}
            >
              <NavTree
                items={group.items}
                depth={0}
                baseId={baseId}
                expanded={state.expanded}
                onToggle={onToggle}
              />
            </div>
          </div>
        );
      })}
    </nav>
  );
}
