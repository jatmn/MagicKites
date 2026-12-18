import type { ComponentProps, ReactNode } from "react";
import { cn } from "./cn.ts";
import { InfoTip } from "./info-tip.tsx";
import { UtilizationGauge, type UtilizationProps } from "./utilization.tsx";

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
  wrapDetail?: boolean | undefined;
  /** Optional one-sentence help tip shown behind InfoTip on the label. */
  help?: string | undefined;
  tone?: StatCardTone | undefined;
  /** Optional sparkline element rendered below the KPI value. */
  sparkline?: ReactNode | undefined;
  /** Optional usage against a limit, shown as a gauge beside the value. */
  utilization?: UtilizationProps | undefined;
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
  wrapDetail,
  help,
  tone = "default",
  sparkline,
  utilization,
  href,
  className,
}: StatCardProps) {
  const valueRow = (
    <div
      data-slot="stat-value"
      className={cn(
        "flex flex-wrap items-baseline gap-x-[var(--space-2)] gap-y-[var(--space-1)] text-[length:var(--text-kpi)] leading-[1.2] font-[650] tabular-nums",
        valueToneClasses[tone],
      )}
    >
      {value}
    </div>
  );
  return (
    <div
      data-slot="stat-card"
      data-tone={tone}
      className={cn(
        "relative flex min-w-0 flex-col gap-[var(--space-2)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--tile)] p-[var(--space-3)] transition-colors",
        href &&
          "focus-within:border-[var(--accent-border)] hover:border-[var(--accent-border)] hover:bg-[color-mix(in_srgb,var(--tile)_92%,var(--ink))]",
        className,
      )}
    >
      <div className="flex items-start justify-between gap-[var(--space-2)] text-[length:var(--text-xs)] leading-tight font-semibold text-[var(--muted)]">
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
      {utilization ? (
        <div className="flex min-w-0 items-center justify-between gap-[var(--space-2)]">
          {valueRow}
          <UtilizationGauge {...utilization} />
        </div>
      ) : (
        valueRow
      )}
      {sparkline && <div className="min-w-0">{sparkline}</div>}
      {detail !== undefined && detail !== null && detail !== "" && (
        <div
          data-slot="stat-detail"
          className={cn(
            wrapDetail ? "wrap-anywhere" : "truncate",
            "text-[length:var(--text-xs)] font-medium text-[var(--muted)]",
          )}
          title={typeof detail === "string" ? detail : undefined}
        >
          {detail}
        </div>
      )}
    </div>
  );
}

export function StatCardGrid({
  className,
  columns = "auto",
  ...props
}: ComponentProps<"div"> & {
  columns?: "auto" | 6 | "overview" | "overview-compact" | "metrics";
}) {
  return (
    <div
      data-slot="stat-card-grid"
      className={cn(
        "grid min-w-0 gap-[var(--space-3)]",
        columns === 6
          ? "grid-cols-1 min-[26rem]:grid-cols-2 sm:grid-cols-3 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6"
          : columns === "metrics"
            ? "auto-rows-fr grid-cols-2 min-[720px]:grid-cols-4"
            : columns === "overview" || columns === "overview-compact"
              ? cn(
                  "auto-rows-fr grid-cols-2 min-[720px]:grid-cols-3",
                  columns === "overview"
                    ? "min-[1280px]:grid-cols-6"
                    : "min-[1280px]:grid-cols-5",
                )
              : "grid-cols-[repeat(auto-fit,minmax(min(100%,11.5rem),1fr))]",
        className,
      )}
      {...props}
    />
  );
}
