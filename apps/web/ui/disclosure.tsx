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
  /** Text-style trigger label shown beside the chevron. */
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
 * The one shared disclosure built on Radix Collapsible: a compact chevron and
 * label trigger with indented content, themed on design tokens.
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

  const trigger = (
    <CollapsiblePrimitive.Trigger
      data-slot={`${slot}-trigger`}
      className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent p-0 text-left text-[length:var(--text-sm)] font-semibold text-[var(--muted)] transition-colors hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] data-[state=open]:text-[var(--ink)]"
    >
      <Icon
        name="chevron-right"
        size={14}
        className={cn("transition-transform", isOpen && "rotate-90")}
      />
      <span className="wrap-anywhere">{label}</span>
    </CollapsiblePrimitive.Trigger>
  );

  return (
    <CollapsiblePrimitive.Root
      {...props}
      data-slot={slot}
      open={isOpen}
      onOpenChange={handleOpenChange}
      className={cn("grid min-w-0 justify-items-start", className)}
    >
      {help ? (
        <div className="inline-flex max-w-full items-center gap-1.5">
          {trigger}
          <InfoTip text={help} />
        </div>
      ) : (
        trigger
      )}
      <CollapsiblePrimitive.Content
        data-slot={`${slot}-content`}
        {...(keepMounted ? { forceMount: true, hidden: !isOpen } : {})}
        className="grid w-full min-w-0 gap-[var(--space-2)] ps-5 pt-[var(--space-2)] text-[length:var(--text-sm)]"
      >
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}
