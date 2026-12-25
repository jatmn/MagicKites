import { expect, test } from "bun:test";
import {
  MAX_SERIES_POINTS,
  MINUTE_MS as minute,
  MINUTE_RETENTION_MS,
} from "./ranges";
import {
  cpuPercentToCores,
  rollupMinuteSeries,
  type MinuteRollupRequest,
  type PodHistory,
  type PodMinute,
} from "./rollup";

const base = Date.parse("2026-11-28T20:00:00Z");
const history = (
  podId: string,
  region: string,
  workerName: string,
  poolId = "allowed",
): PodHistory => ({ podId, poolId, region, workerName, activeFrom: base });
const first = history("pod-one", "DE", "linux-01");
const second = history("pod-two", "GB", "linux-02");
const denied = history("pod-denied", "US", "other-01", "denied");

function sample(
  pod: PodHistory,
  offset: number,
  value: number | null,
  fields: Partial<PodMinute> = {},
): PodMinute {
  return {
    podId: pod.podId,
    metric: "cpuCores",
    minuteStart: base + offset * minute,
    fetchedAt: base + (offset + 1) * minute,
    source: "bunny-minute",
    partial: false,
    value,
    ...fields,
  };
}

function query(
  overrides: Partial<MinuteRollupRequest> = {},
): MinuteRollupRequest {
  return {
    metric: "cpuCores",
    scope: { kind: "fleet" },
    allowedPoolIds: new Set(["allowed"]),
    pods: [first, second, denied],
    samples: [],
    bucketMilliseconds: minute,
    from: base,
    to: base + 2 * minute,
    now: base + 10 * minute,
    ...overrides,
  };
}

const rollup = (overrides: Partial<MinuteRollupRequest> = {}) =>
  rollupMinuteSeries(query(overrides));

/** Outbound bytes reported for one pod minute. */
const outbound = (
  target: PodHistory,
  offset: number,
  value: number,
  fields: Partial<PodMinute> = {},
) => sample(target, offset, value, { metric: "outboundBytes", ...fields });

test("sums pod values in each minute before computing the pool and fleet peak", () => {
  const samples = [
    sample(first, 0, 6),
    sample(second, 0, 1),
    sample(first, 1, 3),
    sample(second, 1, 5),
    sample(denied, 0, 400),
    sample(denied, 1, -1),
  ];
  for (const scope of [
    { kind: "fleet" },
    { kind: "pool", poolId: "allowed" },
  ] as const) {
    const output = rollup({ scope, samples, bucketMilliseconds: 2 * minute });
    expect(output.points).toEqual([
      expect.objectContaining({
        average: 7.5,
        peak: 8,
        total: null,
        expectedPodMinutes: 4,
        reportedPodMinutes: 4,
        completeMinutes: 2,
        expectedMinutes: 2,
        sources: ["bunny-minute"],
        latestFetchedAt: base + 2 * minute,
      }),
    ]);
    expect(output.pods.map(({ podId }) => podId)).toEqual([
      "pod-one",
      "pod-two",
    ]);
  }
  for (const scope of [
    { kind: "pool", poolId: "denied" },
    { kind: "pod", podId: denied.podId },
  ] as const) {
    expect(rollup({ scope, samples })).toEqual({
      pods: [],
      points: [],
    });
  }
});

test("only overlaps each pod's lifetime and preserves the old and replacement worker identities", () => {
  const retiring = { ...first, activeUntil: base + minute };
  const replacing = { ...second, activeFrom: base + minute };
  const samples = [sample(retiring, 0, 8), sample(replacing, 1, 0)];
  const fleet = rollup({ pods: [retiring, replacing], samples });
  expect(fleet.points.map(({ average }) => average)).toEqual([8, 0]);
  expect(
    fleet.pods.map(({ workerName, region }) => [workerName, region]),
  ).toEqual([
    ["linux-01", "DE"],
    ["linux-02", "GB"],
  ]);

  const pod = rollup({
    scope: { kind: "pod", podId: retiring.podId },
    pods: [retiring, replacing],
    samples,
  });
  expect(pod.points).toEqual([
    expect.objectContaining({ average: 8, bucketStart: base }),
  ]);
});

test("separates missing pod data from observed zero and tracks coverage", () => {
  const samples = [
    sample(first, 0, 0),
    sample(second, 0, 0),
    sample(first, 1, 12),
    sample(second, 1, null, { fetchedAt: base + 3 * minute }),
  ];
  const points = rollup({ samples }).points;
  expect(points).toEqual([
    expect.objectContaining({
      average: 0,
      peak: 0,
      expectedPodMinutes: 2,
      reportedPodMinutes: 2,
      completeMinutes: 1,
    }),
    expect.objectContaining({
      average: null,
      peak: null,
      expectedPodMinutes: 2,
      reportedPodMinutes: 1,
      completeMinutes: 0,
    }),
  ]);
  const combined = rollup({ samples, bucketMilliseconds: 2 * minute })
    .points[0];
  expect(combined).toMatchObject({
    average: 0,
    peak: 0,
    expectedMinutes: 2,
    completeMinutes: 1,
    latestFetchedAt: base + 3 * minute,
  });
});

test("uses only the newest fetched revision and replay leaves results unchanged", () => {
  const initial = sample(first, 0, 7);
  const sameFetchDifferentValue = sample(first, 0, 8);
  const revised = sample(first, 0, 2, { fetchedAt: base + 3 * minute });
  const otherPod = sample(second, 0, 2);
  const samples = [initial, sameFetchDifferentValue, otherPod, revised];
  const result = rollup({ samples });
  expect(result.points[0]).toMatchObject({
    average: 4,
    peak: 4,
    latestFetchedAt: revised.fetchedAt,
  });
  expect(rollup({ samples: [...samples.toReversed(), ...samples] })).toEqual(
    result,
  );
  expect(() => rollup({ samples: [initial, sameFetchDifferentValue] })).toThrow(
    "same latest fetch time",
  );
});

test("revises current partial samples before finalization and excludes them from closed totals", () => {
  const minuteOne = outbound(first, 0, 12);
  const earlySample = outbound(first, 1, 99, {
    fetchedAt: base + 1.2 * minute,
    partial: true,
  });
  const newerPartial = {
    ...earlySample,
    value: 100,
    fetchedAt: base + 1.5 * minute,
    source: "buildkite-minute",
  } as const;
  const complete = {
    ...earlySample,
    value: 24,
    fetchedAt: base + 2 * minute,
    partial: false,
  };
  const scope = { kind: "pod", podId: first.podId } as const;
  const options = query({
    scope,
    metric: "outboundBytes",
    bucketMilliseconds: 2 * minute,
    now: base + 1.8 * minute,
  });
  expect(rollupMinuteSeries(options).points[0]).toMatchObject({
    reportedPodMinutes: 0,
    partialPodMinutes: 0,
    sources: [],
    latestFetchedAt: null,
  });

  const shown = (overrides: Partial<MinuteRollupRequest>) =>
    rollupMinuteSeries({ ...options, ...overrides }).points[0];
  expect(
    shown({
      to: options.now,
      samples: [minuteOne, earlySample, newerPartial, complete],
    }),
  ).toMatchObject({
    average: 12,
    peak: 12,
    total: null,
    closed: false,
    completeMinutes: 1,
    reportedPodMinutes: 1,
    partialPodMinutes: 1,
    latestFetchedAt: newerPartial.fetchedAt,
  });

  expect(
    shown({
      now: base + 2 * minute,
      samples: [minuteOne, earlySample, newerPartial],
    }),
  ).toMatchObject({
    average: 12,
    peak: 12,
    total: null,
    closed: true,
    expectedMinutes: 2,
    completeMinutes: 1,
    reportedPodMinutes: 1,
    partialPodMinutes: 1,
    sources: ["buildkite-minute", "bunny-minute"],
    latestFetchedAt: newerPartial.fetchedAt,
  });

  expect(
    shown({
      now: base + 2 * minute,
      samples: [minuteOne, complete, earlySample, newerPartial],
    }),
  ).toMatchObject({
    average: 18,
    peak: 24,
    total: 36,
    closed: true,
    completeMinutes: 2,
    reportedPodMinutes: 2,
    partialPodMinutes: 0,
    sources: ["bunny-minute"],
    latestFetchedAt: complete.fetchedAt,
  });
});

test("keeps source and received time on mixed complete readings", () => {
  const samples = [
    sample(first, 0, 1, { metric: "jobsStarted", source: "buildkite-minute" }),
    sample(second, 0, 0, {
      metric: "jobsStarted",
      fetchedAt: base + 2 * minute,
    }),
  ];
  expect(rollup({ samples, metric: "jobsStarted" }).points[0]).toMatchObject({
    total: 1,
    sources: ["buildkite-minute", "bunny-minute"],
    latestFetchedAt: base + 2 * minute,
  });
});

test("normalizes CPU percentage against the actual allocation without clipping bursts", () => {
  expect(cpuPercentToCores(25, 8)).toBe(2);
  expect(cpuPercentToCores(25, 2)).toBe(0.5);
  expect(cpuPercentToCores(125, 2)).toBe(2.5);
  expect(() => cpuPercentToCores(5, 0)).toThrow("valid measurements");
});

test("bounds minute queries and permits an empty calendar window", () => {
  expect(() =>
    rollup({ to: base + 721 * minute, now: base + 721 * minute }),
  ).toThrow("coarser metrics");
  expect(rollup({ to: base, now: base })).toEqual({
    pods: [],
    points: [],
  });
});

test("reports a retired pod's closed counter total when the query covers the whole bucket", () => {
  const shortLived = {
    ...first,
    activeFrom: base + minute,
    activeUntil: base + 2 * minute,
  };
  const request = query({
    scope: { kind: "pod", podId: shortLived.podId },
    metric: "outboundBytes",
    pods: [shortLived],
    samples: [outbound(shortLived, 1, 80)],
    bucketMilliseconds: 5 * minute,
    to: base + 5 * minute,
  });
  expect(rollupMinuteSeries(request).points[0]).toMatchObject({
    closed: true,
    completeMinutes: 1,
    expectedMinutes: 1,
    expectedPodMinutes: 1,
    total: 80,
  });
  expect(
    rollupMinuteSeries({ ...request, to: base + 2 * minute }).points[0],
  ).toMatchObject({
    closed: true,
    completeMinutes: 1,
    total: null,
  });
});

test("keeps custom edge minutes visible as gaps and totals only the whole selected minute", () => {
  const points = rollup({
    metric: "outboundBytes",
    pods: [
      first,
      { ...second, activeFrom: base + 15_000, activeUntil: base + 20_000 },
    ],
    samples: [
      outbound(first, 0, 50),
      outbound(first, 1, 20),
      outbound(first, 2, 60),
    ],
    from: base + 30_000,
    to: base + 2 * minute + 30_000,
  }).points;
  expect(points).toEqual([
    expect.objectContaining({
      bucketStart: base,
      expectedPodMinutes: 1,
      reportedPodMinutes: 0,
      average: null,
      total: null,
    }),
    expect.objectContaining({
      bucketStart: base + minute,
      expectedPodMinutes: 1,
      reportedPodMinutes: 1,
      average: 20,
      total: 20,
    }),
    expect.objectContaining({
      bucketStart: base + 2 * minute,
      expectedPodMinutes: 1,
      reportedPodMinutes: 0,
      average: null,
      total: null,
    }),
  ]);
});

test("bounds elapsed minute history separately from displayed edge minutes", () => {
  const from = base + 30_000;
  const to = from + MINUTE_RETENTION_MS;
  const request = query({
    pods: [first],
    samples: [sample(first, 1, 8), sample(first, 2, 9)],
    bucketMilliseconds: 5 * minute,
    from,
    to,
    now: to + minute,
  });
  const { points } = rollupMinuteSeries(request);
  expect(points).toHaveLength(
    MINUTE_RETENTION_MS / request.bucketMilliseconds + 1,
  );
  expect(points[0]).toMatchObject({
    bucketStart: base,
    expectedPodMinutes: 5,
    reportedPodMinutes: 2,
  });
  expect(points.at(-1)).toMatchObject({
    bucketStart: base + MINUTE_RETENTION_MS,
    expectedPodMinutes: 1,
    completeMinutes: 0,
    average: null,
  });
  expect(() => rollupMinuteSeries({ ...request, to: to + 1 })).toThrow(
    "coarser metrics",
  );
  expect(() =>
    rollupMinuteSeries({
      ...request,
      to: from + MAX_SERIES_POINTS * minute,
      bucketMilliseconds: minute,
    }),
  ).toThrow("coarser metrics");

  const pod = { ...first, activeFrom: from, activeUntil: to };
  expect(
    rollupMinuteSeries({
      ...request,
      scope: { kind: "pod", podId: pod.podId },
      pods: [pod],
      from: from - minute,
      to: to + minute,
    }).points,
  ).toEqual(points);
});

test("aggregates many pods and minutes with mixed sources and revisions in deterministic order", () => {
  const pods: PodHistory[] = Array.from({ length: 8 }, (_, index) => ({
    podId: `pod-${index}`,
    poolId: "allowed",
    region: index % 2 === 0 ? "DE" : "US",
    workerName: `worker-${index}`,
    activeFrom: base,
    activeUntil: base + 60 * minute,
  }));
  const samples: PodMinute[] = [];
  for (let m = 0; m < 60; m++) {
    for (const [p, target] of pods.entries()) {
      // Bucket 0 (minutes 0-4): bunny-minute only; Bucket 1 (5-9): buildkite-minute only;
      // Bucket 2 (10-14): mixed sources; Bucket 3 (15-19): missing (no samples); Rest: bunny-minute with revision.
      if (m >= 15 && m < 20) continue;
      const buildkite =
        (m >= 5 && m < 10) || (m >= 10 && m < 15 && p % 2 !== 0);
      // Older stale revision superseded by newer revision.
      if (m >= 20)
        samples.push(outbound(target, m, 999, { source: "buildkite-minute" }));
      samples.push(
        outbound(target, m, p + 1, {
          source: buildkite ? "buildkite-minute" : "bunny-minute",
          ...(m >= 20 && { fetchedAt: base + (m + 2) * minute }),
        }),
      );
    }
  }
  const request = {
    metric: "outboundBytes",
    pods,
    bucketMilliseconds: 5 * minute,
    from: base,
    to: base + 60 * minute,
    now: base + 120 * minute,
  } as const;
  const result = rollup({ ...request, samples });
  // Sum of 1..8 = 36 per minute, 5 minutes per bucket = 180 total.
  expect(result.pods).toHaveLength(8);
  expect(result.points).toHaveLength(12);
  for (const [index, sources] of [
    [0, ["bunny-minute"]],
    [1, ["buildkite-minute"]],
    [2, ["buildkite-minute", "bunny-minute"]],
    [4, ["bunny-minute"]],
  ] as const)
    expect(result.points[index]).toMatchObject({
      average: 36,
      peak: 36,
      total: 180,
      sources,
      completeMinutes: 5,
    });
  expect(result.points[3]).toMatchObject({
    average: null,
    peak: null,
    total: null,
    sources: [],
    completeMinutes: 0,
    expectedPodMinutes: 40,
  });
  // Reversed sample order produces identical output.
  expect(rollup({ ...request, samples: samples.toReversed() })).toEqual(result);
});
