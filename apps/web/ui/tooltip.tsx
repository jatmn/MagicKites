import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cloneElement,
  useId,
  type ComponentProps,
  type ReactElement,
} from "react";
import { cn } from "./cn.ts";

// Adapted from shadcn/ui tooltip (MIT).
// https://ui.shadcn.com/docs/components/radix/tooltip
export function TooltipProvider({
  delayDuration = 200,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  );
}

export function Tooltip(props: ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

export function TooltipTrigger(
  props: ComponentProps<typeof TooltipPrimitive.Trigger>,
) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

export function TooltipContent({
  className,
  sideOffset = 6,
  children,
  ...props
}: ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          "z-50 max-w-64 rounded-md border border-[var(--border)] bg-[var(--paper)] px-2.5 py-1.5 text-[length:var(--text-xs)] leading-snug text-[var(--ink)] shadow-md",
          className,
        )}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}

export interface TooltipHintProps {
  /** Hover and focus tip. Without text the child renders unwrapped. */
  text?: string | undefined;
  /** One control or tag. It also gets the tip as its accessible description. */
  children: ReactElement<{ "aria-describedby"?: string | undefined }>;
}

/**
 * Hover tip for any control or tag. The tip sits on an inline wrapper, so it
 * also opens over disabled buttons, which fire no pointer events themselves.
 * The child keeps the text as its description for assistive technology.
 */
export function TooltipHint({ text, children }: TooltipHintProps) {
  if (!text) return children;
  return <EnabledTooltipHint text={text}>{children}</EnabledTooltipHint>;
}

function EnabledTooltipHint({
  text,
  children,
}: TooltipHintProps & { text: string }) {
  const id = useId();
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            data-slot="tooltip-hint"
            data-hint={text}
            className="inline-flex max-w-full"
          >
            {cloneElement(children, { "aria-describedby": id })}
            <span id={id} hidden>
              {text}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent>{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
