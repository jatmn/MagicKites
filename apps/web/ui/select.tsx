import * as SelectPrimitive from "@radix-ui/react-select";
import type { ComponentProps } from "react";
import { Icon } from "../icons.tsx";
import { cn } from "./cn.ts";

// Adapted from shadcn/ui select (MIT).
// https://ui.shadcn.com/docs/components/radix/select
export function Select(props: ComponentProps<typeof SelectPrimitive.Root>) {
  return <SelectPrimitive.Root data-slot="select" {...props} />;
}

export function SelectGroup(
  props: ComponentProps<typeof SelectPrimitive.Group>,
) {
  return <SelectPrimitive.Group data-slot="select-group" {...props} />;
}

export function SelectValue(
  props: ComponentProps<typeof SelectPrimitive.Value>,
) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />;
}

export function SelectTrigger({
  className,
  children,
  ...props
}: ComponentProps<typeof SelectPrimitive.Trigger>) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      className={cn(
        "inline-flex min-h-9 w-full max-w-xs items-center justify-between gap-2 rounded-md border border-[var(--field-border)] bg-[var(--input-bg)] px-3 py-1.5 text-[length:var(--text-sm)] font-medium text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] disabled:cursor-not-allowed disabled:opacity-55 [&>span]:line-clamp-1",
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <Icon name="chevron-down" size={14} className="shrink-0 opacity-70" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({
  className,
  children,
  position = "popper",
  ...props
}: ComponentProps<typeof SelectPrimitive.Content>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        data-slot="select-content"
        position={position}
        className={cn(
          "z-50 max-h-72 min-w-36 overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--paper)] text-[var(--ink)] shadow-lg",
          position === "popper" && "translate-y-1",
          className,
        )}
        {...props}
      >
        <SelectPrimitive.Viewport className="p-1">
          {children}
        </SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectLabel({
  className,
  ...props
}: ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      data-slot="select-label"
      className={cn(
        "px-2 py-1.5 text-[length:var(--text-xs)] font-semibold text-[var(--muted)]",
        className,
      )}
      {...props}
    />
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        "relative flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius)] py-1.5 pr-8 pl-2 text-[length:var(--text-sm)] text-[var(--ink)] outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-[var(--surface)]",
        className,
      )}
      {...props}
    >
      <span className="absolute right-2 flex size-4 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <Icon name="check" size={14} />
        </SelectPrimitive.ItemIndicator>
      </span>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    </SelectPrimitive.Item>
  );
}

export function SelectSeparator({
  className,
  ...props
}: ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn("my-1 h-px bg-[var(--border)]", className)}
      {...props}
    />
  );
}

// Inset caret drawn from two currentColor gradients so it follows the theme
// without wrapping the native control.
const nativeSelectChevron =
  "appearance-none bg-no-repeat bg-[image:linear-gradient(45deg,transparent_50%,currentColor_50%),linear-gradient(135deg,currentColor_50%,transparent_50%)] bg-[size:0.3125rem_0.3125rem] bg-[position:calc(100%_-_1rem)_55%,calc(100%_-_0.6875rem)_55%]";

/**
 * Shared native `<select>` primitive for compact toolbar and form selects that
 * submit standard HTML form values or need minimal overhead. It sizes to its
 * options and matches the height and radius of the same-size `Button`.
 */
export function NativeSelect({
  variant = "default",
  className,
  ...props
}: ComponentProps<"select"> & { variant?: "default" | "compact" | "sidebar" }) {
  return (
    <select
      data-slot="native-select"
      className={cn(
        "w-fit max-w-full min-w-0 scroll-mt-22 rounded-md border pr-8",
        nativeSelectChevron,
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] disabled:cursor-not-allowed disabled:opacity-55 aria-invalid:border-[var(--error)]",
        variant === "sidebar"
          ? "min-h-8 border-[var(--sidebar-control-border)] bg-[var(--sidebar-control-bg)] py-1 pl-2 text-[length:var(--text-xs)] text-[var(--sidebar-ink)]"
          : cn(
              "border-[var(--field-border)] bg-[var(--input-bg)] text-[length:var(--text-sm)] text-[var(--ink)]",
              variant === "compact"
                ? "min-h-8 py-1 pl-2 font-semibold"
                : "min-h-9 py-1.5 pl-2.5 font-medium",
            ),
        className,
      )}
      {...props}
    />
  );
}
