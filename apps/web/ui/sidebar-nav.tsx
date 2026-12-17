import type { ReactNode } from "react";
import { Icon, type IconName } from "../icons.tsx";
import { cn } from "./cn.ts";

export interface SidebarNavItem {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly icon: IconName;
  readonly current?: "page" | "location" | undefined;
  readonly badge?: ReactNode | undefined;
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

/**
 * Shared grouped left navigation for the dashboard app shell, styled on the
 * sidebar design tokens in both light and dark themes.
 */
export function SidebarNav({
  groups,
  ariaLabel = "Dashboard sections",
  className,
}: SidebarNavProps) {
  const nonEmptyGroups = groups.filter((group) => group.items.length > 0);
  return (
    <nav
      data-slot="sidebar-nav"
      aria-label={ariaLabel}
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 min-[68.01rem]:grid min-[68.01rem]:items-stretch min-[68.01rem]:gap-3.5",
        className,
      )}
    >
      {nonEmptyGroups.map((group) => (
        <div
          key={group.id}
          data-slot="sidebar-nav-group"
          data-group={group.id}
          className="flex flex-wrap items-center gap-1 min-[68.01rem]:grid min-[68.01rem]:gap-1"
        >
          <span className="hidden px-2.5 text-[length:var(--text-xs)] font-semibold tracking-wider text-[var(--sidebar-muted)] uppercase min-[68.01rem]:block">
            {group.label}
          </span>
          <div className="flex flex-wrap items-center gap-1 min-[68.01rem]:grid min-[68.01rem]:gap-0.5">
            {group.items.map((item) => {
              const active = item.current !== undefined;
              return (
                <a
                  key={item.id}
                  href={item.href}
                  data-section={item.id}
                  aria-current={item.current}
                  className={cn(
                    "flex min-h-9 items-center gap-2 rounded-lg px-2.5 py-1.5 text-[length:var(--text-sm)] font-medium no-underline transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] min-[68.01rem]:gap-2.5",
                    active
                      ? "bg-[var(--sidebar-active-bg)] font-semibold text-[var(--sidebar-active-ink)] shadow-[inset_3px_0_var(--sidebar-active-border)]"
                      : "text-[var(--sidebar-muted)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-ink)]",
                  )}
                >
                  <Icon
                    name={item.icon}
                    size={17}
                    strokeWidth={1.8}
                    className="shrink-0"
                  />
                  <span className="min-w-0 truncate">{item.label}</span>
                  {item.badge && (
                    <span className="ml-auto shrink-0">{item.badge}</span>
                  )}
                </a>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}
