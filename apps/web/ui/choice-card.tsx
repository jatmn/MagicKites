import type { ComponentProps, ReactNode } from "react";
import { cn } from "./cn.ts";

/** A single choice in a named group, with space for a short comparison. */
export function ChoiceCard({
  label,
  children,
  ...input
}: Omit<ComponentProps<"input">, "type" | "className"> & {
  label: string;
  children?: ReactNode;
}) {
  return (
    <label
      data-slot="choice-card"
      className={cn(
        "grid min-w-0 content-start gap-1 rounded-[var(--radius)] border p-3 text-[length:var(--text-sm)]",
        input.checked
          ? "border-[var(--accent)] bg-[var(--accent-soft)]"
          : "border-[var(--border)] bg-[var(--paper)]",
        input.disabled
          ? "cursor-not-allowed text-[var(--muted)]"
          : "cursor-pointer",
      )}
    >
      <span className="flex items-center gap-2 font-semibold">
        <input type="radio" className="m-0 accent-[var(--action)]" {...input} />
        {label}
      </span>
      {children}
    </label>
  );
}
