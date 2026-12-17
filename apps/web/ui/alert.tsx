import type { ComponentProps, ReactNode } from "react";
import { StatusBadge, type StatusTone } from "./badge.tsx";
import { cn } from "./cn.ts";

export type AlertTone =
  "info" | "good" | "attention" | "critical" | "neutral" | "muted";

const alertToneClasses: Record<AlertTone, string> = {
  neutral: "border-[var(--border)] bg-[var(--paper)] text-[var(--ink)]",
  muted: "border-[var(--border)] bg-[var(--surface)] text-[var(--muted)]",
  info: "border-[var(--border)] border-l-[var(--info)] bg-[var(--info-soft)] text-[var(--ink)]",
  good: "border-[var(--border)] border-l-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--ink)]",
  attention:
    "border-[var(--border)] border-l-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--ink)]",
  critical:
    "border-[var(--border)] border-l-[var(--error)] bg-[var(--error-soft)] text-[var(--ink)]",
};

const badgeToneByAlert: Record<AlertTone, StatusTone> = {
  neutral: "inactive",
  muted: "inactive",
  info: "active",
  good: "good",
  attention: "attention",
  critical: "critical",
};

export interface AlertProps extends ComponentProps<"div"> {
  tone?: AlertTone | undefined;
  badge?: string | undefined;
  time?: ReactNode | undefined;
  actions?: ReactNode | undefined;
}

// Adapted from shadcn/ui alert (MIT).
// https://ui.shadcn.com/docs/components/radix/alert
export function Alert({
  tone = "info",
  badge,
  time,
  actions,
  className,
  children,
  role,
  ...props
}: AlertProps) {
  const computedRole = role ?? (tone === "critical" ? "alert" : "status");
  // Keep a live region mounted for the first update without reserving space.
  if (children === "" && !actions && !badge && !time)
    return (
      <div
        data-slot="alert"
        role={computedRole}
        className="sr-only"
        {...props}
      />
    );
  return (
    <div
      data-slot="alert"
      data-tone={tone}
      role={computedRole}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius)] border border-l-4 px-3.5 py-2.5 text-[length:var(--text-sm)]",
        alertToneClasses[tone],
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-2",
          actions ? "flex-[1_1_18rem]" : "flex-1",
        )}
      >
        {badge && (
          <StatusBadge tone={badgeToneByAlert[tone]}>{badge}</StatusBadge>
        )}
        <div className="min-w-0 flex-1">{children}</div>
        {time && (
          <span className="text-[length:var(--text-xs)] text-[var(--muted)] tabular-nums">
            {time}
          </span>
        )}
      </div>
      {actions && <AlertActions>{actions}</AlertActions>}
    </div>
  );
}

export function AlertTitle({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-title"
      className={cn("font-semibold text-[var(--ink)]", className)}
      {...props}
    />
  );
}

export function AlertDescription({
  className,
  ...props
}: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        "text-[length:var(--text-xs)] text-[var(--muted)]",
        className,
      )}
      {...props}
    />
  );
}

export function AlertActions({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-actions"
      className={cn("flex max-w-full flex-wrap items-center gap-2", className)}
      {...props}
    />
  );
}

// Single-node status regions are also updated by the dashboard's DOM controller.
export const noticeClasses =
  "empty:hidden rounded-md border-s-4 border-current bg-[var(--info-soft)] px-3.5 py-2.5 text-[length:var(--text-sm)] text-[var(--info)] wrap-anywhere data-[tone=success]:bg-[var(--accent-soft)] data-[tone=success]:text-[var(--accent)] data-[tone=warning]:bg-[var(--warn-soft)] data-[tone=warning]:text-[var(--warn)] data-[tone=error]:bg-[var(--error-soft)] data-[tone=error]:text-[var(--error)]";
