import type { ComponentProps, ReactNode } from "react";
import { cn } from "./cn.ts";
import { InfoTip } from "./info-tip.tsx";

export type StatCardTone = "default" | "good" | "attention" | "critical";

const valueToneClasses: Record<StatCardTone, string> = {
  default: "text-[var(--ink)]",
  good: "text-[var(--accent)]",
  attention: "text-[var(--warn)]",
  critical: "text-[var(--error)]",
};

export interface StatCardProps {
  label: string;
  value: ReactNode;
  /** At most one short subtext line (up to 6 words). */
  detail?: ReactNode | undefined;
  /** Optional one-sentence help tip shown behind InfoTip on the label. */
  help?: string | undefined;
  tone?: StatCardTone | undefined;
  /** Optional sparkline element rendered below the KPI value. */
  sparkline?: ReactNode | undefined;
  /** Optional drill-down link covering the entire card. */
  href?: string | undefined;
  className?: string | undefined;
}

/**
 * Shared KPI stat card matching the Analytics stat card visual style on design tokens.
 */
export function StatCard({
  label,
  value,
  detail,
  help,
  tone = "default",
  sparkline,
  href,
  className,
}: StatCardProps) {
  return (
    <div
      data-slot="stat-card"
      data-tone={tone}
      className={cn(
        "relative flex min-h-[var(--card-min-h)] min-w-0 flex-col gap-[var(--space-2)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-[var(--space-3)] transition-colors",
        href &&
          "focus-within:border-[var(--accent-border)] hover:border-[var(--accent-border)] hover:bg-[var(--paper)]",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-[var(--space-2)] text-[length:var(--text-xs)] leading-snug font-semibold text-[var(--muted)]">
        {href ? (
          <a
            href={href}
            className="text-inherit no-underline after:absolute after:inset-0 after:rounded-[var(--radius)] after:content-['']"
          >
            {label}
          </a>
        ) : (
          <span>{label}</span>
        )}
        {help && <InfoTip text={help} />}
      </div>
      <div
        data-slot="stat-value"
        className={cn(
          "mt-auto flex flex-wrap items-baseline gap-x-[var(--space-2)] gap-y-[var(--space-1)] text-[length:var(--text-kpi)] leading-tight font-semibold tabular-nums",
          valueToneClasses[tone],
        )}
      >
        {value}
      </div>
      {sparkline && <div className="min-w-0">{sparkline}</div>}
      {detail !== undefined && detail !== null && detail !== "" && (
        <div
          data-slot="stat-detail"
          className="truncate text-[length:var(--text-xs)] font-medium text-[var(--muted)]"
        >
          {detail}
        </div>
      )}
    </div>
  );
}

export function StatCardGrid({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="stat-card-grid"
      className={cn(
        "grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,11.5rem),1fr))] gap-[var(--space-3)]",
        className,
      )}
      {...props}
    />
  );
}
