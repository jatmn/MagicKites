import type { ReactNode } from "react";
import { cn } from "./cn.ts";

export interface SideMenuItem<T extends string = string> {
  readonly id: T;
  readonly label: string;
  readonly href: string;
  readonly badge?: ReactNode | undefined;
}

export interface SideMenuProps<T extends string = string> {
  items: readonly SideMenuItem<T>[];
  activeId: T;
  ariaLabel: string;
  onSelect?: ((id: T) => void) | undefined;
  className?: string | undefined;
}

/**
 * Shared sub-page side menu for multi-page sections (Settings, Users, Pool
 * settings). Each item links to its own URL and marks the active page with
 * `aria-current="page"`.
 */
export function SideMenu<T extends string>({
  items,
  activeId,
  ariaLabel,
  onSelect,
  className,
}: SideMenuProps<T>) {
  return (
    <nav
      data-slot="side-menu"
      aria-label={ariaLabel}
      className={cn(
        "flex flex-wrap gap-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--paper)] p-1.5 md:flex-col",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === activeId;
        return (
          <a
            key={item.id}
            href={item.href}
            aria-current={active ? "page" : undefined}
            onClick={(event) => {
              if (!onSelect) return;
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey ||
                event.button !== 0
              ) {
                return;
              }
              event.preventDefault();
              onSelect(item.id);
            }}
            className={cn(
              "flex min-h-9 items-center justify-between gap-2 rounded-md px-3 py-1.5 text-[length:var(--text-sm)] font-medium no-underline transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]",
              active
                ? "bg-[var(--sidebar-active-bg)] font-semibold text-[var(--sidebar-active-ink)] shadow-[inset_3px_0_var(--sidebar-active-border)]"
                : "text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--ink)]",
            )}
          >
            <span className="truncate">{item.label}</span>
            {item.badge}
          </a>
        );
      })}
    </nav>
  );
}
