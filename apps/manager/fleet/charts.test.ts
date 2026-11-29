import { expect, test } from "bun:test";
import { formatBucket, seriesPaths } from "../../web/charts.ts";

test("draws averages and peaks and breaks the line at missing data", () => {
  const paths = seriesPaths([
    { bucketStart: 0, average: 1, peak: 2 },
    { bucketStart: 10, average: null, peak: null },
    { bucketStart: 20, average: 2, peak: 4 },
    { bucketStart: 30, average: 0, peak: 0 },
  ], { from: 0, to: 40 }, { width: 400, height: 100 });
  expect(paths.maximum).toBe(4);
  // The gap starts a new subpath; a lone value is a short dash; an observed zero is drawn at the bottom.
  expect(paths.average).toBe("M0.0,75.0h2M200.0,50.0L300.0,100.0");
  expect(paths.peak).toBe("M0.0,50.0h2M200.0,0.0L300.0,100.0");
  expect(seriesPaths([], { from: 0, to: 1 }, { width: 1, height: 1 })).toEqual({ average: "", peak: "", maximum: 0 });
});

test("labels bucket sizes", () => {
  expect(formatBucket(10_000)).toBe("10 s");
  expect(formatBucket(300_000)).toBe("5 min");
  expect(formatBucket(7_200_000)).toBe("2 h");
  expect(formatBucket(86_400_000)).toBe("1 d");
});
