import { expect, test } from "bun:test";
import { formatBucket, historyLines } from "./history-model.ts";

test("keeps missing data as gaps and distinguishes measured zeros", () => {
  const lines = historyLines([
    { bucketStart: 0, average: 1, peak: 2 },
    { bucketStart: 10, average: null, peak: null },
    { bucketStart: 20, average: 2, peak: 4 },
    { bucketStart: 30, average: 0, peak: 0 },
  ]);
  expect(lines).toEqual({
    average: [[0, 1], [10, null], [20, 2], [30, 0]],
    peak: [[0, 2], [10, null], [20, 4], [30, 0]],
    measured: 3,
  });
  expect(historyLines([])).toEqual({ average: [], peak: [], measured: 0 });
});

test("labels bucket sizes", () => {
  expect(formatBucket(10_000)).toBe("10 s");
  expect(formatBucket(300_000)).toBe("5 min");
  expect(formatBucket(7_200_000)).toBe("2 h");
  expect(formatBucket(86_400_000)).toBe("1 d");
});
