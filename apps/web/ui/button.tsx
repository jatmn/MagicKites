import { Slot } from "@radix-ui/react-slot";
import type { ComponentProps } from "react";

type ButtonVariant = "default" | "outline" | "destructive" | "ghost";

const baseClasses =
  "inline-flex items-center justify-center rounded-md font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-50";

const variantClasses: Record<ButtonVariant, string> = {
  default: "button primary",
  outline: "button secondary",
  destructive: "button danger",
  ghost: "worker-button",
};

export function Button({
  className,
  variant = "outline",
  asChild = false,
  type = "button",
  ...props
}: ComponentProps<"button"> & { variant?: ButtonVariant; asChild?: boolean }) {
  const classNames = className
    ? `${baseClasses} ${variantClasses[variant]} ${className}`
    : `${baseClasses} ${variantClasses[variant]}`;
  if (asChild)
    return <Slot data-slot="button" className={classNames} {...props} />;
  return (
    <button data-slot="button" type={type} className={classNames} {...props} />
  );
}
