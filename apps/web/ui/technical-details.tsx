import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import type { ReactNode } from "react";
import { useState } from "react";
import { Icon } from "../icons.tsx";
import { cn } from "./cn.ts";

export interface TechnicalDetailItem {
  readonly label: string;
  readonly value: ReactNode;
}

export interface TechnicalDetailsProps {
  /** Disclosure label; defaults to "Technical details". */
  label?: string | undefined;
  /** Structured key/value pairs (IDs, digests, raw timestamps, provider codes). */
  items?: readonly TechnicalDetailItem[] | undefined;
  /** Optional raw content rendered inside the disclosure. */
  children?: ReactNode | undefined;
  /** Preserve form values and include collapsed fields in FormData. */
  keepMounted?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  className?: string | undefined;
}

/**
 * Shared collapsed disclosure built on Radix Collapsible for raw IDs, digests,
 * timestamps, and provider codes (KISS rule #8).
 */
export function TechnicalDetails({
  label = "Technical details",
  items,
  children,
  keepMounted = false,
  defaultOpen = false,
  open,
  onOpenChange,
  className,
}: TechnicalDetailsProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = open ?? uncontrolledOpen;
  const handleOpenChange = (next: boolean) => {
    if (open === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  if ((!items || items.length === 0) && !children) return null;

  return (
    <CollapsiblePrimitive.Root
      data-slot="technical-details"
      open={isOpen}
      onOpenChange={handleOpenChange}
      className={cn(
        "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]",
        className,
      )}
    >
      <CollapsiblePrimitive.Trigger
        data-slot="technical-details-trigger"
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius)] px-3 py-2 text-left text-[length:var(--text-xs)] font-semibold text-[var(--muted)] transition-colors hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]"
      >
        <span className="wrap-anywhere">{label}</span>
        <Icon name={isOpen ? "chevron-up" : "chevron-down"} size={14} />
      </CollapsiblePrimitive.Trigger>
      <CollapsiblePrimitive.Content
        data-slot="technical-details-content"
        {...(keepMounted ? { forceMount: true, hidden: !isOpen } : {})}
        className="border-t border-[var(--border)] px-3 py-2.5 text-[length:var(--text-xs)]"
      >
        {items && items.length > 0 && (
          <dl className="m-0 grid gap-1.5 sm:grid-cols-[minmax(8rem,auto)_minmax(0,1fr)] sm:gap-x-4">
            {items.map((item) => (
              <div key={item.label} className="contents">
                <dt className="font-semibold text-[var(--muted)]">
                  {item.label}
                </dt>
                <dd className="m-0 font-mono break-all text-[var(--ink)] tabular-nums">
                  {item.value}
                </dd>
              </div>
            ))}
          </dl>
        )}
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}
