import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

// Adapted from the shadcn/ui card (MIT).
// https://ui.shadcn.com/docs/components/radix/card
export function Card({
  className,
  tone = "default",
  ...props
}: ComponentProps<"section"> & {
  /** `danger` sets apart irreversible actions, such as deleting a pool. */
  tone?: "default" | "danger";
}) {
  return (
    <section
      data-slot="card"
      data-tone={tone === "default" ? undefined : tone}
      className={cn(
        "grid min-w-0 gap-[var(--space-3)] rounded-[var(--radius)] border",
        tone === "danger" ? "border-[var(--danger)]" : "border-[var(--border)]",
        "bg-[var(--paper)] p-[var(--panel-space)] [--tile:var(--surface)]",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-header"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2",
        className,
      )}
      {...props}
    />
  );
}

export function CardTitle({ children, ...props }: ComponentProps<"h2">) {
  return (
    <h2 data-slot="card-title" {...props}>
      {children}
    </h2>
  );
}

export function CardContent({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-content"
      className={cn("grid min-w-0 gap-[var(--space-3)]", className)}
      {...props}
    />
  );
}

export function CardFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="card-footer"
      className={cn(
        "flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] pt-[var(--space-3)]",
        className,
      )}
      {...props}
    />
  );
}

/** A nested panel on the tile surface: raised on the page and inset inside a Card. */
export function Panel({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="panel"
      className={cn(
        "grid min-w-0 gap-[var(--space-2)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--tile)] p-[var(--space-3)]",
        className,
      )}
      {...props}
    />
  );
}
