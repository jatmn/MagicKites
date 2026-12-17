import type { ComponentProps, ReactNode } from "react";
import { Icon } from "../icons.tsx";
import { cn } from "./cn.ts";

// Adapted from shadcn/ui breadcrumb (MIT).
// https://ui.shadcn.com/docs/components/radix/breadcrumb
export function Breadcrumb({
  className,
  "aria-label": ariaLabel = "Breadcrumb",
  ...props
}: ComponentProps<"nav">) {
  return (
    <nav
      data-slot="breadcrumb"
      aria-label={ariaLabel}
      className={cn("min-w-0", className)}
      {...props}
    />
  );
}

export function BreadcrumbList({ className, ...props }: ComponentProps<"ol">) {
  return (
    <ol
      data-slot="breadcrumb-list"
      className={cn(
        "m-0 flex list-none flex-wrap items-center gap-1.5 p-0 text-[length:var(--text-sm)] text-[var(--muted)]",
        className,
      )}
      {...props}
    />
  );
}

export function BreadcrumbItem({ className, ...props }: ComponentProps<"li">) {
  return (
    <li
      data-slot="breadcrumb-item"
      className={cn("inline-flex items-center gap-1.5", className)}
      {...props}
    />
  );
}

export function BreadcrumbLink({
  className,
  children,
  ...props
}: ComponentProps<"a">) {
  return (
    <a
      data-slot="breadcrumb-link"
      className={cn(
        "font-medium text-[var(--muted)] no-underline transition-colors hover:text-[var(--ink)] hover:underline",
        className,
      )}
      {...props}
    >
      {children}
    </a>
  );
}

export function BreadcrumbPage({
  className,
  ...props
}: ComponentProps<"span">) {
  return (
    <span
      data-slot="breadcrumb-page"
      aria-current="page"
      className={cn("font-semibold text-[var(--ink)]", className)}
      {...props}
    />
  );
}

export function BreadcrumbSeparator({
  children,
  className,
  ...props
}: ComponentProps<"li"> & { children?: ReactNode | undefined }) {
  return (
    <li
      data-slot="breadcrumb-separator"
      role="presentation"
      aria-hidden="true"
      className={cn(
        "inline-flex items-center text-[var(--muted)] [&>svg]:size-3.5",
        className,
      )}
      {...props}
    >
      {children ?? <Icon name="chevron-right" size={14} />}
    </li>
  );
}
