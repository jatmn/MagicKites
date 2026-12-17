import type { ReactNode } from "react";
import { Button } from "./button.tsx";
import { cn } from "./cn.ts";

export type EmptyStateTone = "empty" | "unavailable" | "error";

const toneBorderClasses: Record<EmptyStateTone, string> = {
  empty: "border-[var(--border)] bg-[var(--surface)] text-[var(--muted)]",
  unavailable:
    "border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]",
  error: "border-[var(--error)] bg-[var(--error-soft)] text-[var(--error)]",
};

export interface EmptyStateProps {
  /** One short line stating what is empty or why data is unavailable. */
  message: string;
  /** Optional concise next-step guidance or reason. */
  reason?: string | undefined;
  tone?: EmptyStateTone | undefined;
  layout?: "default" | "compact";
  /** Custom action element (takes precedence over actionLabel). */
  action?: ReactNode | undefined;
  actionLabel?: string | undefined;
  actionHref?: string | undefined;
  onAction?: (() => void) | undefined;
  className?: string | undefined;
}

/**
 * Shared empty or unavailable section state. Replaces bare "unavailable",
 * "Not checked", and "None found" placeholders with one concise reason and an
 * optional action.
 */
export function EmptyState({
  message,
  reason,
  tone = "empty",
  layout = "default",
  action,
  actionLabel,
  actionHref,
  onAction,
  className,
}: EmptyStateProps) {
  const renderedAction =
    action ??
    (actionLabel ? (
      actionHref ? (
        <Button variant="outline" asChild>
          <a href={actionHref}>{actionLabel}</a>
        </Button>
      ) : onAction ? (
        <Button variant="outline" onClick={onAction}>
          {actionLabel}
        </Button>
      ) : null
    ) : null);

  return (
    <div
      data-slot="empty-state"
      data-tone={tone}
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-[var(--radius)] border py-3 text-[length:var(--text-sm)]",
        layout === "compact"
          ? "justify-center border-dashed px-3 text-center"
          : "justify-between px-4",
        toneBorderClasses[tone],
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span
          className={
            layout === "compact" ? undefined : "font-semibold text-[var(--ink)]"
          }
        >
          {message}
        </span>
        {reason && <span className="text-[var(--muted)]">{reason}</span>}
      </div>
      {renderedAction && (
        <div className="flex shrink-0 items-center gap-2">{renderedAction}</div>
      )}
    </div>
  );
}

export function UnavailableState(props: Omit<EmptyStateProps, "tone">) {
  return <EmptyState tone="unavailable" {...props} />;
}
