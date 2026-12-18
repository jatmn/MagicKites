import type { ReactNode } from "react";
import { formatUsage } from "../format.ts";
import { cn } from "./cn.ts";

export type UtilizationLevel = "low" | "elevated" | "high";

/** Shares of a limit at which usage becomes elevated or high. */
export const utilizationThresholds = { elevated: 0.7, high: 0.9 } as const;

export function utilizationLevel(ratio: number): UtilizationLevel {
  if (ratio >= utilizationThresholds.high) return "high";
  if (ratio >= utilizationThresholds.elevated) return "elevated";
  return "low";
}

const strokeClasses: Record<UtilizationLevel, string> = {
  low: "stroke-[var(--accent)]",
  elevated: "stroke-[var(--warn-border)]",
  high: "stroke-[var(--error)]",
};

const fillClasses: Record<UtilizationLevel, string> = {
  low: "bg-[var(--accent)]",
  elevated: "bg-[var(--warn-border)]",
  high: "bg-[var(--error)]",
};

export interface UtilizationProps {
  /** Amount in use, in the limit's unit. */
  value: number;
  /** The limit the value is measured against. */
  max: number;
  /** Accessible name, such as "CPU use". */
  label: string;
  /** Text equivalent that states the limit, such as "39.9 MB / 1 GB · 4%". */
  valueText: string;
}

function reading({ value, max }: Pick<UtilizationProps, "value" | "max">) {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return null;
  const ratio = Math.max(0, value) / max;
  return {
    ratio,
    level: utilizationLevel(ratio),
    now: Math.min(Math.max(0, value), max),
    /** Filled share in percent, kept visible when the reading is above zero. */
    filled:
      ratio > 0 ? Math.max(2, Math.min(100, Math.round(ratio * 1000) / 10)) : 0,
  };
}

function meterProps(props: UtilizationProps, now: number) {
  return {
    role: "meter",
    "aria-label": props.label,
    "aria-valuemin": 0,
    "aria-valuemax": props.max,
    "aria-valuenow": now,
    "aria-valuetext": props.valueText,
  } as const;
}

/**
 * Compact circular gauge for usage against a limit. Low, elevated and high
 * usage use the accent, warning and error tokens.
 */
export function UtilizationGauge({
  size = "default",
  ...props
}: UtilizationProps & { size?: "default" | "sm" }) {
  const current = reading(props);
  if (!current) return null;
  return (
    <span
      {...meterProps(props, current.now)}
      data-slot="utilization-gauge"
      data-level={current.level}
      title={props.valueText}
      className={cn(
        "inline-block shrink-0 align-middle",
        size === "sm" ? "size-4" : "size-10",
      )}
    >
      <svg
        viewBox="0 0 36 36"
        aria-hidden="true"
        focusable="false"
        className="size-full -rotate-90"
      >
        <circle
          cx="18"
          cy="18"
          r="15.9155"
          fill="none"
          strokeWidth={size === "sm" ? 6 : 4}
          className="stroke-[var(--meter-track)]"
        />
        {current.filled > 0 && (
          <circle
            cx="18"
            cy="18"
            r="15.9155"
            fill="none"
            strokeWidth={size === "sm" ? 6 : 4}
            strokeDasharray={`${current.filled} 100`}
            strokeLinecap={current.filled < 100 ? "round" : "butt"}
            className={strokeClasses[current.level]}
          />
        )}
      </svg>
    </span>
  );
}

/**
 * Usage against a limit for table cells: the explicit text with a compact
 * horizontal bar coloured like `UtilizationGauge`.
 */
export function UtilizationBar(props: UtilizationProps) {
  const current = reading(props);
  if (!current) return props.valueText;
  return (
    <span
      data-slot="utilization-bar"
      data-level={current.level}
      className="inline-grid w-full max-w-48 min-w-24 gap-1 tabular-nums"
    >
      <span>{props.valueText}</span>
      <span
        {...meterProps(props, current.now)}
        className="block h-1.5 w-full overflow-hidden rounded-full bg-[var(--meter-track)]"
      >
        <span
          className={cn(
            "block h-full rounded-full",
            fillClasses[current.level],
          )}
          style={{ width: `${current.filled}%` }}
        />
      </span>
    </span>
  );
}

/**
 * Gauge or bar props for usage against a limit, with the explicit text
 * ("39.9 MB / 1 GB · 4%"), or undefined when either side is unknown.
 */
export function usageReading(
  label: string,
  used: number | null | undefined,
  limit: number | null | undefined,
  format: (value: number | null) => string,
): UtilizationProps | undefined {
  if (used == null || limit == null || !Number.isFinite(used) || !(limit > 0))
    return undefined;
  return {
    label,
    value: used,
    max: limit,
    valueText: formatUsage(used, limit, format),
  };
}

/**
 * Usage against a limit as explicit text with a utilization bar (table
 * cells) or a small inline gauge (detail rows). Without both readings it
 * shows the text alone.
 */
export function UsageReadout({
  label,
  used,
  limit,
  format,
  variant,
  children,
}: {
  label: string;
  used: number | null;
  limit: number | null;
  format: (value: number | null) => string;
  variant: "bar" | "gauge";
  /** Extra inline content after the text, such as a status badge (gauge only). */
  children?: ReactNode;
}) {
  const usage = usageReading(label, used, limit, format);
  if (variant === "bar")
    return usage ? (
      <UtilizationBar {...usage} />
    ) : (
      formatUsage(used, limit, format)
    );
  return (
    <span
      data-slot="usage-readout"
      className="inline-flex flex-wrap items-center gap-x-2 gap-y-1"
    >
      {usage && <UtilizationGauge size="sm" {...usage} />}
      {formatUsage(used, limit, format)}
      {children}
    </span>
  );
}
