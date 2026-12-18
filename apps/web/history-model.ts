export interface ChartPoint {
  bucketStart: number;
  average: number | null;
  peak: number | null;
}

export interface MetricsResponse {
  unit: string;
  from: number;
  to: number;
  bucketMilliseconds: number;
  points: ChartPoint[];
}

/** Missing measurements break the line. A measured zero remains a sample. */
export function historyLines(points: readonly ChartPoint[]) {
  const average: [number, number | null][] = [];
  const peak: [number, number | null][] = [];
  let measured = 0;
  for (const point of points) {
    average.push([point.bucketStart, point.average]);
    peak.push([point.bucketStart, point.peak]);
    if (point.average !== null) measured++;
  }
  return { average, peak, measured };
}
