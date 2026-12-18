import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import type { ComponentProps, ReactNode } from "react";
import { useState } from "react";
import { Icon } from "../icons.tsx";
import { cn } from "./cn.ts";
import { InfoTip } from "./info-tip.tsx";

export interface DisclosureProps extends Omit<
  ComponentProps<"div">,
  "children" | "defaultValue" | "onToggle" | "title"
> {
  /** Trigger row label shown beside the chevron. */
  label: ReactNode;
  /** Optional one-sentence help tip shown beside the trigger. */
  help?: string | undefined;
  children?: ReactNode;
  /** Preserve form values and include collapsed fields in FormData. */
  keepMounted?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** Slot name for the root; the trigger and content append `-trigger` and `-content`. */
  "data-slot"?: string | undefined;
}

/**
 * The one shared disclosure built on Radix Collapsible: a bordered accordion
 * with a full-width chevron and label trigger row, themed on design tokens.
 */
export function Disclosure({
  label,
  help,
  children,
  keepMounted = false,
  defaultOpen = false,
  open,
  onOpenChange,
  className,
  "data-slot": slot = "disclosure",
  ...props
}: DisclosureProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = open ?? uncontrolledOpen;
  const handleOpenChange = (next: boolean) => {
    if (open === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  return (
    <CollapsiblePrimitive.Root
      {...props}
      data-slot={slot}
      open={isOpen}
      onOpenChange={handleOpenChange}
      className={cn(
        "grid min-w-0 rounded-[var(--radius)] border border-[var(--border)]",
        className,
      )}
    >
      <div
        data-slot={`${slot}-header`}
        className={cn(
          "flex min-w-0 items-center gap-1.5 rounded-[calc(var(--radius)_-_1px)] bg-[var(--tile)] has-[>[data-state=open]]:rounded-b-none",
          help && "pe-3",
        )}
      >
        <CollapsiblePrimitive.Trigger
          data-slot={`${slot}-trigger`}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[calc(var(--radius)_-_1px)] border-0 bg-transparent px-3 py-2 text-left text-[length:var(--text-sm)] font-semibold text-[var(--ink)] transition-colors hover:text-[var(--accent)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)]"
        >
          <Icon
            name="chevron-right"
            size={14}
            className={cn(
              "shrink-0 text-[var(--muted)] transition-transform",
              isOpen && "rotate-90",
            )}
          />
          <span className="wrap-anywhere">{label}</span>
        </CollapsiblePrimitive.Trigger>
        {help && <InfoTip text={help} />}
      </div>
      <CollapsiblePrimitive.Content
        data-slot={`${slot}-content`}
        {...(keepMounted ? { forceMount: true, hidden: !isOpen } : {})}
        className="grid w-full min-w-0 gap-[var(--space-2)] border-t border-[var(--border)] p-3 text-[length:var(--text-sm)]"
      >
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}
