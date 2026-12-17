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
export type ButtonSize = "default" | "sm" | "lg" | "icon";

const baseClasses =
  "inline-flex items-center justify-center font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-50";

const variantClasses: Record<ButtonVariant, string> = {
  default: "button primary",
  outline: "button secondary",
  "accent-outline":
    "cursor-pointer border border-[var(--accent-border)] bg-[var(--paper)] text-[var(--accent)] hover:bg-[var(--accent-soft)]",
  "destructive-outline":
    "cursor-pointer border border-[var(--danger)] bg-[var(--paper)] text-[var(--error)] hover:bg-[var(--error-soft)]",
  destructive: "button danger",
  ghost: "worker-button",
  filter:
    "cursor-pointer rounded-full border-0 bg-transparent px-3 py-1 text-[length:var(--text-sm)] text-[var(--muted)] hover:bg-[var(--surface)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)]",
};

const sizeClasses: Record<ButtonSize, string> = {
  default: "",
  sm: "min-h-8 px-2.5 py-1 text-[length:var(--text-xs)]",
  lg: "min-h-10 px-4 py-2 text-[length:var(--text-base)]",
  icon: "size-9 p-0",
};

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
  const classNames = cn(
    baseClasses,
    variant !== "filter" && "rounded-md",
    variantClasses[variant],
    sizeClasses[size],
    className,
  );
  if (asChild)
    return <Slot data-slot="button" className={classNames} {...props} />;
  return (
    <button data-slot="button" type={type} className={classNames} {...props} />
  );
}
