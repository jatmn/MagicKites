export interface TimelinePhase {
  label: string;
  tone:
    | "warn-border"
    | "warn"
    | "accent-border"
    | "info"
    | "quiet-border"
    | "metric-ram";
  start: number | null;
  duration: number | null;
}

/** Layers intervals on a shared time axis. Later phases can be nested inside earlier ones. */
export function PhaseTimeline({
  origin,
  span,
  phases,
  label: description,
}: {
  origin: number;
  span: number | null;
  phases: readonly TimelinePhase[];
  label: string;
}) {
  if (!span || span < 0 || !Number.isFinite(origin) || !Number.isFinite(span))
    return <span>—</span>;
  return (
    <svg
      data-slot="phase-timeline"
      className="block w-full min-w-64 rounded bg-[var(--surface)]"
      height="14"
      role="img"
      aria-label={description}
    >
      {phases.map(({ label, tone, start, duration }) => {
        if (
          start === null ||
          !duration ||
          duration < 0 ||
          !Number.isFinite(start) ||
          !Number.isFinite(duration)
        )
          return null;
        return (
          <rect
            key={label}
            x={(100 * (start - origin)) / span + "%"}
            width={(100 * duration) / span + "%"}
            y="1"
            height="12"
            fill={`var(--${tone})`}
          >
            <title>{label}</title>
          </rect>
        );
      })}
    </svg>
  );
}
