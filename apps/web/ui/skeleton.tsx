import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

// Adapted from shadcn/ui skeleton (MIT).
// https://ui.shadcn.com/docs/components/radix/skeleton
export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden="true"
      className={cn(
        "animate-pulse rounded-[var(--radius)] bg-[var(--surface)]",
        className,
      )}
      {...props}
    />
  );
}

export function SkeletonRows({
  rows = 3,
  label = "Loading",
  className,
}: {
  rows?: number | undefined;
  label?: string | undefined;
  className?: string | undefined;
}) {
  const count = Math.max(1, Math.min(20, Math.floor(rows)));
  const keys = Array.from({ length: count }, (_, idx) => `skeleton-row-${idx}`);
  return (
    <output
      data-slot="skeleton-rows"
      aria-label={label}
      className={cn("grid gap-2", className)}
    >
      {keys.map((key) => (
        <Skeleton key={key} className="h-9 w-full" />
      ))}
    </output>
  );
}
