import * as SwitchPrimitive from "@radix-ui/react-switch";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

// Adapted from shadcn/ui switch (MIT).
// https://ui.shadcn.com/docs/components/radix/switch
export function Switch({
  className,
  ...props
}: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "peer inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-[var(--field-border)] bg-[var(--surface)] p-0.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-[var(--action)] data-[state=checked]:bg-[var(--action)]",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block size-4.5 rounded-full bg-[var(--paper)] shadow-sm transition-transform data-[state=checked]:translate-x-5 data-[state=unchecked]:translate-x-0"
      />
    </SwitchPrimitive.Root>
  );
}

/** Controlled switch for operations whose displayed state can lag the requested state. */
export function LabeledSwitch({
  children,
  ...props
}: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="labeled-switch"
      className="group inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-full border border-[var(--field-border)] bg-[var(--paper)] py-1.5 ps-2 pe-3 text-[length:var(--text-sm)] leading-tight font-semibold whitespace-nowrap text-[var(--ink)] enabled:hover:border-current disabled:cursor-default data-[pending=true]:cursor-progress data-[pending=true]:opacity-65 data-[readonly=true]:opacity-85 data-[state=draining]:border-[var(--warn-border)] data-[state=draining]:bg-[var(--warn-soft)] data-[state=draining]:text-[var(--warn)] data-[state=off]:border-[var(--quiet-border)] data-[state=off]:bg-[var(--quiet-soft)] data-[state=off]:text-[var(--quiet)] data-[state=on]:border-[var(--accent-border)] data-[state=on]:bg-[var(--accent-soft)] data-[state=on]:text-[var(--accent)]"
      {...props}
    >
      <span
        className="inline-flex h-5 w-[2.15rem] flex-none items-center rounded-full bg-[var(--quiet-border)] p-[0.15rem] transition-colors group-data-[state=draining]:bg-[var(--warn-border)] group-data-[state=on]:bg-[var(--accent-border)] motion-reduce:transition-none"
        aria-hidden="true"
      >
        <SwitchPrimitive.Thumb className="size-[0.95rem] rounded-full bg-[var(--paper)] shadow-[0_1px_2px_var(--thumb-shadow)] transition-transform group-data-[state=draining]:bg-[var(--action-ink)] group-data-[state=on]:translate-x-[0.9rem] group-data-[state=on]:bg-[var(--action-ink)] motion-reduce:transition-none" />
      </span>
      <span>{children}</span>
    </SwitchPrimitive.Root>
  );
}
