import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export type StatusTone =
  "good" | "active" | "attention" | "critical" | "inactive";

const toneClasses: Record<StatusTone, string> = {
  good: "bg-[var(--accent-soft)] text-[var(--accent)]",
  active: "bg-[var(--info-soft)] text-[var(--info)]",
  attention: "bg-[var(--warn-soft)] text-[var(--warn)]",
  critical: "bg-[var(--error-soft)] text-[var(--error)]",
  inactive: "bg-[var(--quiet-soft)] text-[var(--quiet)]",
};

export interface StatusBadgeProps extends ComponentProps<"span"> {
  tone?: StatusTone | undefined;
  /** Show leading status dot. Defaults to true. */
  dot?: boolean | undefined;
  /** Render hollow dot when reading is stale. */
  stale?: boolean | undefined;
}

/**
 * Shared status badge with fixed semantic tones (good, active, attention,
 * critical, inactive) styled on the design tokens.
 */
export function StatusBadge({
  tone = "inactive",
  dot = true,
  stale = false,
  className,
  children,
  ...props
}: StatusBadgeProps) {
  return (
    <span
      data-slot="status-badge"
      data-tone={tone}
      className={cn(
        "inline-flex w-fit max-w-full items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[length:var(--text-xs)] leading-tight font-semibold whitespace-nowrap",
        toneClasses[tone],
        className,
      )}
      {...props}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={cn(
            "inline-block size-1.5 shrink-0 rounded-full",
            stale ? "border border-current bg-transparent" : "bg-current",
          )}
        />
      )}
      {children}
    </span>
  );
}

export { StatusBadge as Badge };
