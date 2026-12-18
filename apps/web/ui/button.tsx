import { Slot } from "@radix-ui/react-slot";
import type { ComponentProps } from "react";
import { cn } from "./cn.ts";

export type ButtonVariant =
  | "default"
  | "outline"
  | "destructive"
  | "ghost"
  | "filter"
  | "accent-outline"
  | "destructive-outline";
export type ButtonSize =
  "default" | "xs" | "sm" | "lg" | "icon" | "toolbar" | "choice";

const baseClasses =
  "inline-flex items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-50";

const variantClasses: Record<ButtonVariant, string> = {
  default:
    "button primary border-[var(--action)] bg-[var(--action)] text-[var(--action-ink)] hover:border-[var(--action-hover)] hover:bg-[var(--action-hover)]",
  outline:
    "button secondary border-[var(--field-border)] bg-[var(--control)] text-[var(--ink)] hover:bg-[color-mix(in_srgb,var(--control)_88%,var(--ink))] active:bg-[color-mix(in_srgb,var(--control)_80%,var(--ink))] disabled:text-[var(--muted)]",
  "accent-outline":
    "cursor-pointer border border-[var(--accent-border)] bg-[var(--paper)] text-[var(--accent)] hover:bg-[var(--accent-soft)]",
  "destructive-outline":
    "cursor-pointer border border-[var(--danger)] bg-[var(--paper)] text-[var(--error)] hover:bg-[var(--error-soft)]",
  destructive:
    "button danger border-[var(--danger)] bg-[var(--danger)] text-[var(--danger-ink)] hover:bg-[var(--danger-hover)] hover:border-[var(--danger-hover)]",
  ghost:
    "cursor-pointer border-0 bg-transparent px-0 py-0.5 text-left text-[var(--accent)] wrap-anywhere hover:underline",
  filter:
    "cursor-pointer rounded-full border-0 bg-transparent px-3 py-1 text-[length:var(--text-sm)] text-[var(--muted)] hover:bg-[var(--surface)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)]",
};

const sizeClasses: Record<ButtonSize, string> = {
  default: "min-h-9 px-3.5 py-2 text-[length:var(--text-sm)]",
  xs: "min-h-7 px-2.5 py-1 text-[length:var(--text-xs)]",
  sm: "min-h-8 px-2.5 py-1 text-[length:var(--text-xs)]",
  lg: "min-h-10 px-4 py-2 text-[length:var(--text-base)]",
  icon: "size-9 p-0",
  // One of an evenly sized set of choices: a name over a short spec, filling its grid cell.
  choice:
    "min-h-11 w-full flex-col items-start justify-center gap-0.5 px-2.5 py-1.5 text-left text-[length:var(--text-xs)]",
  toolbar:
    "min-h-[2.3rem] gap-[0.45rem] rounded-[0.45rem] px-3 py-1 text-[length:var(--text-sm)] font-[650] aria-pressed:border-[var(--accent-border)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)]",
};

export function buttonClasses(
  variant: ButtonVariant = "outline",
  size: ButtonSize = "default",
  className?: string,
) {
  return cn(
    baseClasses,
    size !== "toolbar" && "font-semibold",
    variant !== "filter" &&
      variant !== "ghost" &&
      cn(
        "cursor-pointer border no-underline",
        size !== "toolbar" && "rounded-md",
      ),
    variantClasses[variant],
    variant !== "filter" && variant !== "ghost" && sizeClasses[size],
    className,
  );
}

export function Button({
  className,
  variant = "outline",
  size = "default",
  asChild = false,
  type = "button",
  ...props
}: ComponentProps<"button"> & {
  variant?: ButtonVariant | undefined;
  size?: ButtonSize | undefined;
  asChild?: boolean | undefined;
}) {
  const classNames = buttonClasses(variant, size, className);
  if (asChild)
    return <Slot data-slot="button" className={classNames} {...props} />;
  return (
    <button data-slot="button" type={type} className={classNames} {...props} />
  );
}
