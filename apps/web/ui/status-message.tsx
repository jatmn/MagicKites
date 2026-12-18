import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

/**
 * Short muted result line beside a control, such as the outcome of a change.
 * It stays mounted while empty, so screen readers announce the first message.
 */
export function StatusMessage({
  className,
  children,
  ...props
}: ComponentProps<"output">) {
  return (
    <output
      data-slot="status-message"
      className={cn(
        "text-[length:var(--text-xs)] text-[var(--muted)] empty:sr-only",
        className,
      )}
      {...props}
    >
      {children}
    </output>
  );
}
