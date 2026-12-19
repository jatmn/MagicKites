import type { ReactNode } from "react";
import { count } from "../format.ts";
import { StatusBadge } from "./badge.tsx";
import { cn } from "./cn.ts";

export interface AttentionListItem {
  readonly id: string;
  /** Items sharing a group appear under one counted heading. */
  readonly group?: string | undefined;
  readonly severity: "critical" | "attention";
  readonly label: string;
  readonly detail?: string | undefined;
  readonly href?: string | undefined;
  readonly actions?: ReactNode | undefined;
}

export interface AttentionListProps {
  title?: string | undefined;
  items: readonly AttentionListItem[];
  /** Optional link in the section header (e.g. "All alerts"). */
  headerAction?: ReactNode | undefined;
  className?: string | undefined;
}

/**
 * Shared Needs attention list matching Analytics' visual style. Renders nothing
 * when there are no active attention items (KISS rule #7).
 */
export function AttentionList({
  title = "Needs attention",
  items,
  headerAction,
  className,
}: AttentionListProps) {
  if (items.length === 0) return null;

  return (
    <section
      data-slot="attention-list"
      aria-label={title}
      className={cn(
        "grid min-w-0 gap-[var(--space-2)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-[var(--space-3)]",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-[length:var(--text-base)] font-semibold text-[var(--ink)]">
          {title}
        </h2>
        {headerAction}
      </div>
      {Array.from(
        Map.groupBy(items, (item) => item.group),
        ([group, rows]) => (
          <AttentionGroup key={group ?? ""} group={group} items={rows} />
        ),
      )}
    </section>
  );
}

function AttentionGroup({
  group,
  items,
}: {
  group: string | undefined;
  items: readonly AttentionListItem[];
}) {
  return (
    <>
      {group && (
        <h3 className="m-0 text-[length:var(--text-sm)] font-semibold text-[var(--ink)]">
          {group} ({count(items.length)})
        </h3>
      )}
      <ul
        aria-label={group}
        className="m-0 grid list-none gap-[var(--space-2)] p-0"
      >
        {items.map((item) => {
          const isCritical = item.severity === "critical";
          return (
            <li
              key={item.id}
              data-slot="attention-item"
              data-severity={item.severity}
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius)] border border-l-4 px-3 py-2 text-[length:var(--text-sm)]",
                isCritical
                  ? "border-[var(--danger)] bg-[var(--error-soft)]"
                  : "border-[var(--warn-border)] bg-[var(--warn-soft)]",
              )}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <StatusBadge tone={isCritical ? "critical" : "attention"}>
                  {isCritical ? "Critical" : "Attention"}
                </StatusBadge>
                {item.href ? (
                  <a
                    href={item.href}
                    className="font-semibold text-[var(--ink)] no-underline hover:underline"
                  >
                    {item.label}
                  </a>
                ) : (
                  <span className="font-semibold text-[var(--ink)]">
                    {item.label}
                  </span>
                )}
                {item.detail && (
                  <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                    {item.detail}
                  </span>
                )}
              </div>
              {item.actions && (
                <div className="flex shrink-0 items-center gap-2">
                  {item.actions}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
