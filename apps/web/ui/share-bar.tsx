import { percentOneDecimal } from "../format.ts";

/**
 * One part's share of a whole, such as a pool's share of spend, for table
 * cells: the percentage with a compact horizontal bar on the accent token.
 * Unlike `UtilizationBar`, a large share is not a warning.
 */
export function ShareBar({ value, total }: { value: number; total: number }) {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0)
    return "—";
  const ratio = Math.min(1, Math.max(0, value / total));
  const filled =
    ratio > 0 ? Math.max(2, Math.min(100, Math.round(ratio * 1000) / 10)) : 0;
  return (
    <span
      data-slot="share-bar"
      className="inline-grid w-full max-w-40 min-w-20 gap-1 tabular-nums"
    >
      <span>{percentOneDecimal.format(ratio)}</span>
      <span
        aria-hidden="true"
        className="block h-1.5 w-full overflow-hidden rounded-full bg-[var(--meter-track)]"
      >
        <span
          className="block h-full rounded-full bg-[var(--accent)]"
          style={{ width: `${filled}%` }}
        />
      </span>
    </span>
  );
}
