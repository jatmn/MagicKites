export interface ChartPoint {
  bucketStart: number;
  average: number | null;
  peak: number | null;
}

/**
 * SVG path data for the average and peak lines. A missing value breaks the
 * line instead of dropping to zero, and a value with gaps on both sides is
 * drawn as a short dash so it stays visible.
 */
export function seriesPaths(
  points: readonly ChartPoint[],
  range: { from: number; to: number },
  size: { width: number; height: number },
): { average: string; peak: string; maximum: number } {
  const values = points.flatMap(({ average, peak }) => [average, peak]).filter((value): value is number => value !== null);
  const maximum = values.length ? Math.max(...values) : 0;
  const span = Math.max(1, range.to - range.from);
  const x = (at: number) => ((at - range.from) / span * size.width).toFixed(1);
  const y = (value: number) => (size.height - (maximum > 0 ? value / maximum : 0) * size.height).toFixed(1);
  const path = (pick: (point: ChartPoint) => number | null) => {
    let data = "";
    let length = 0;
    const end = () => {
      if (length === 1) data += "h2";
      length = 0;
    };
    for (const point of points) {
      const value = pick(point);
      if (value === null) {
        end();
        continue;
      }
      data += `${length ? "L" : "M"}${x(point.bucketStart)},${y(value)}`;
      length++;
    }
    end();
    return data;
  };
  return { average: path(({ average }) => average), peak: path(({ peak }) => peak), maximum };
}

export function formatBucket(milliseconds: number): string {
  if (milliseconds < 60_000) return `${milliseconds / 1000} s`;
  if (milliseconds < 3_600_000) return `${milliseconds / 60_000} min`;
  if (milliseconds < 86_400_000) return `${milliseconds / 3_600_000} h`;
  return `${milliseconds / 86_400_000} d`;
}
