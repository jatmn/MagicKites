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

export type StatusBadgeSize = "default" | "compact";

const sizeClasses: Record<StatusBadgeSize, string> = {
  default: "px-2.5 py-0.5",
  compact: "px-1.5 py-0.5 tabular-nums",
};

export interface StatusBadgeProps extends ComponentProps<"span"> {
  tone?: StatusTone | undefined;
  size?: StatusBadgeSize | undefined;
  /** Show leading status dot. Defaults to true. */
  dot?: boolean | undefined;
  /** Allow long labels and inline actions to share a narrow form field. */
  wrap?: boolean | undefined;
  /** Render hollow dot when reading is stale. */
  stale?: boolean | undefined;
}

/**
 * Shared status badge with fixed semantic tones (good, active, attention,
 * critical, inactive) styled on the design tokens.
 */
export function StatusBadge({
  tone = "inactive",
  size = "default",
  dot = true,
  wrap = false,
  stale = false,
  className,
  children,
  ...props
}: StatusBadgeProps) {
  return (
    <span
      data-slot="status-badge"
      data-tone={tone}
      data-size={size}
      className={cn(
        "inline-flex w-fit max-w-full items-center gap-1.5 rounded-full text-[length:var(--text-xs)] leading-tight font-semibold",
        wrap
          ? "min-w-0 flex-wrap wrap-anywhere whitespace-normal [&>code]:max-w-full [&>code]:min-w-0"
          : "whitespace-nowrap",
        sizeClasses[size],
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
