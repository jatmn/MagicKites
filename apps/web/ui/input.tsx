import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

// Adapted from shadcn/ui input, textarea, and label (MIT).
// https://ui.shadcn.com/docs/components/radix/input
const controlBaseClasses =
  "min-w-0 w-full scroll-mt-22 rounded-[var(--radius)] border border-[var(--field-border)] bg-[var(--input-bg)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--ink)] placeholder:text-[var(--muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] disabled:cursor-not-allowed disabled:opacity-55 aria-[invalid=true]:border-[var(--error)] aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-[var(--error)]";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return (
    <input
      data-slot="input"
      className={cn("min-h-9", controlBaseClasses, className)}
      {...props}
    />
  );
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn("min-h-20 resize-y", controlBaseClasses, className)}
      {...props}
    />
  );
}

export function Label({
  className,
  children,
  ...props
}: ComponentProps<"label">) {
  return (
    <label
      data-slot="label"
      className={cn(
        "inline-flex items-center gap-1.5 text-[length:var(--text-xs)] font-semibold text-[var(--muted)]",
        className,
      )}
      {...props}
    >
      {children}
    </label>
  );
}
