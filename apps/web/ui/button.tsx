import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { clsx } from "clsx";
import type { ComponentProps } from "react";
import { twMerge } from "tailwind-merge";

// Adapted from the shadcn/ui button (MIT) to the dashboard's existing colors and sizes.
// https://ui.shadcn.com/docs/components/radix/button
const buttonVariants = cva(
  "inline-flex items-center justify-center rounded-md font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "button primary",
        outline: "button secondary",
        destructive: "button danger",
        ghost: "worker-button",
      },
    },
    defaultVariants: { variant: "outline" },
  },
);

export function Button({
  className, variant, asChild = false, type = "button", ...props
}: ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const classNames = twMerge(clsx(buttonVariants({ variant }), className));
  if (asChild) return <Slot data-slot="button" className={classNames} {...props} />;
  return <button data-slot="button" type={type} className={classNames} {...props} />;
}
