import type { ComponentProps } from "react";

// Adapted from the shadcn/ui card (MIT).
// https://ui.shadcn.com/docs/components/radix/card
export function Card({ className, ...props }: ComponentProps<"section">) {
  return (
    <section
      data-slot="card"
      className={["panel", className].filter(Boolean).join(" ")}
      {...props}
    />
  );
}

export function CardTitle(props: ComponentProps<"h2">) {
  return <h2 data-slot="card-title" {...props} />;
}
