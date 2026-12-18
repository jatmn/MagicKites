import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

// Adapted from shadcn/ui input, textarea, and label (MIT).
// https://ui.shadcn.com/docs/components/radix/input
const controlBaseClasses =
  "min-w-0 w-full scroll-mt-22 rounded-[var(--radius)] border border-[var(--field-border)] bg-[var(--input-bg)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--ink)] placeholder:text-[var(--muted)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] disabled:cursor-not-allowed disabled:opacity-55 aria-[invalid=true]:border-[var(--error)] aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-[var(--error)]";

// Short values keep a width that suits their content instead of stretching
// across the form.
function inputWidthClasses(type: string | undefined) {
  switch (type) {
    case "number":
    case "time":
      return "max-w-40";
    case "date":
    case "datetime-local":
      return "max-w-60";
    case "range":
    case "file":
    case "hidden":
    case "checkbox":
    case "radio":
    case "submit":
    case "button":
      return undefined;
    default:
      return "max-w-md";
  }
}

export function Input({ className, type, ...props }: ComponentProps<"input">) {
  return (
    <input
      data-slot="input"
      type={type}
      className={cn(
        "min-h-9",
        controlBaseClasses,
        inputWidthClasses(type),
        className,
      )}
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
