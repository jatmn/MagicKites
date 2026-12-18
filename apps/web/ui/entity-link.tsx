import type { ReactNode } from "react";
import { TooltipHint } from "./tooltip.tsx";

const deletedTips = {
  pool: "Pool deleted",
  runner: "Runner deleted",
} as const;

export interface EntityLinkProps {
  /** Where the pool or runner opens while it exists. */
  href?: string | undefined;
  /** Set once the pool, or the pool that held the runner, was deleted. */
  deleted?: keyof typeof deletedTips | undefined;
  /** Hover text for the live link. */
  title?: string | undefined;
  children: ReactNode;
}

/**
 * A link to a pool or runner. Once it was deleted, history still names it,
 * so the stored name stays as a plain label with a tip instead of a dead link.
 */
export function EntityLink({
  href,
  deleted,
  title,
  children,
}: EntityLinkProps) {
  if (deleted)
    return (
      <TooltipHint text={deletedTips[deleted]}>
        <span
          data-slot="deleted-reference"
          data-deleted={deleted}
          className="cursor-help text-[var(--muted)] underline decoration-dotted underline-offset-2"
        >
          {children}
        </span>
      </TooltipHint>
    );
  return href ? (
    <a href={href} title={title}>
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}
