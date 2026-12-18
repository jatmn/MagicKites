import { expect, test } from "bun:test";
import {
  bunnyDefaultRateCard,
  estimateUsage,
  ramBlockBytes,
  withDefaultRateCard,
  type UsageBucket,
  type UsageRateCard,
} from "./usage.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const from = Date.UTC(2026, 10, 1);
const periodEnd = Date.UTC(2026, 11, 1);
// $0.02 per core-hour, $0.001 per block-hour, $0.01 per GB.
const card: UsageRateCard = {
  effectiveFrom: 0,
  cpuCoreHour: 20_000,
  ramBlockHour: 1_000,
  egressGb: 10_000,
};

function bucket(
  start: number,
  tier: UsageBucket["tier"],
  values: {
    cpu?: number | null;
    ram?: number | null;
    egress?: number | null;
    complete?: number;
    pod?: string;
    pool?: string;
  },
): UsageBucket[] {
  const width = tier === "hourly" ? 60 : 5;
  const complete = values.complete ?? width;
  const base = {
    podId: values.pod ?? "pod-1",
    poolId: values.pool ?? "pool-a",
    region: "DE",
    tier,
    bucketStart: start,
    expectedMinutes: width,
  };
  return [
    {
      ...base,
      metric: "cpuCores",
      average: values.cpu ?? null,
      completeMinutes: values.cpu === null ? 0 : complete,
    },
    {
      ...base,
      metric: "ramBytes",
      average: values.ram ?? null,
      completeMinutes: values.ram === null ? 0 : complete,
    },
    {
      ...base,
      metric: "outboundBytes",
      average: values.egress ?? null,
      completeMinutes: values.egress === null ? 0 : complete,
    },
  ];
}

test("prices core-hours, rounded-up memory blocks and egress GB with the card in effect", () => {
  const buckets = bucket(from, "hourly", {
    cpu: 2,
    ram: ramBlockBytes * 1.5,
    egress: 1e9 / 60,
  });
  const estimate = estimateUsage({
    buckets,
    rateCards: [card],
    from,
    through: from + hour,
    periodEnd,
  });
  expect(estimate.totals).toMatchObject({
    coreHours: 2,
    ramBlockHours: 2,
    egressGb: 1,
    runnerHours: 1,
    expectedPodMinutes: 60,
    completePodMinutes: 60,
    cost: { cpu: 40_000, ram: 2_000, egress: 10_000, total: 52_000 },
  });
  expect(estimate.complete).toBe(true);

  // A later card prices only the buckets from its start.
  const later = { ...card, effectiveFrom: from + hour, cpuCoreHour: 40_000 };
  const two = estimateUsage({
    buckets: [
      ...buckets,
      ...bucket(from + hour, "hourly", { cpu: 2, ram: 0, egress: 0 }),
    ],
    rateCards: [later, card],
    from,
    through: from + 2 * hour,
    periodEnd,
  });
  expect(two.totals.cost.cpu).toBe(40_000 + 80_000);
});

test("uses the hourly bucket for an hour that has one and five-minute buckets otherwise, never both", () => {
  const buckets = [
    ...bucket(from, "hourly", { cpu: 1, ram: 0, egress: 0 }),
    ...bucket(from, "five-minute", { cpu: 100, ram: 0, egress: 0 }),
    ...bucket(from + hour, "five-minute", { cpu: 12, ram: 0, egress: 0 }),
  ];
  const estimate = estimateUsage({
    buckets,
    rateCards: [card],
    from,
    through: from + hour + 5 * minute,
    periodEnd,
  });
  expect(estimate.totals.coreHours).toBe(1 + 1);
  // A bucket that ends after the measured time is left out.
  expect(
    estimateUsage({
      buckets,
      rateCards: [card],
      from,
      through: from + hour + 4 * minute,
      periodEnd,
    }).totals.coreHours,
  ).toBe(1);
});

test("missing minutes are reported, not priced as zero, and minutes without a card stay unpriced", () => {
  const gap = bucket(from, "hourly", {
    cpu: null,
    ram: ramBlockBytes,
    egress: 0,
  });
  const estimate = estimateUsage({
    buckets: gap,
    rateCards: [card],
    from,
    through: from + hour,
    periodEnd,
  });
  expect(estimate.totals).toMatchObject({
    expectedPodMinutes: 60,
    completePodMinutes: 0,
    coreHours: 0,
  });
  expect(estimate.complete).toBe(false);

  const unpriced = estimateUsage({
    buckets: bucket(from, "hourly", { cpu: 1, ram: 0, egress: 0 }),
    rateCards: [{ ...card, effectiveFrom: from + hour }],
    from,
    through: from + hour,
    periodEnd,
  });
  expect(unpriced.totals).toMatchObject({
    unpricedPodMinutes: 60,
    cost: { total: 0 },
  });
  expect(unpriced.complete).toBe(false);
});

test("counts priced and unpriced readings independently, including measured zero", () => {
  const estimate = estimateUsage({
    buckets: [
      ...bucket(from, "hourly", {
        cpu: 1,
        ram: null,
        egress: null,
        pool: "unpriced",
      }),
      ...bucket(from + hour, "hourly", {
        cpu: 1,
        ram: 0,
        egress: 0,
        pod: "pod-2",
        pool: "priced",
      }),
      ...bucket(from + hour, "hourly", {
        cpu: null,
        ram: 0,
        egress: null,
        pod: "pod-3",
        pool: "measured-zero",
      }),
    ],
    rateCards: [
      { ...card, effectiveFrom: from + hour, cpuCoreHour: 1_000_000 },
    ],
    from,
    through: from + 2 * hour,
    periodEnd,
  });
  expect(estimate.totals).toMatchObject({
    completePodMinutes: 60,
    unpricedPodMinutes: 60,
    pricedMinutes: { any: 120, cpu: 60, ram: 120, egress: 60 },
    cost: { total: 1_000_000 },
  });
  expect(
    estimate.pools.find(({ poolId }) => poolId === "unpriced")?.pricedMinutes
      .any,
  ).toBe(0);
  expect(
    estimate.pools.find(({ poolId }) => poolId === "measured-zero"),
  ).toMatchObject({
    completePodMinutes: 0,
    pricedMinutes: { any: 60, cpu: 0, ram: 60, egress: 0 },
    cost: { total: 0 },
  });
});

test("forecasts month end from complete, well-measured days and suppresses it otherwise", () => {
  const days = (count: number, values: Parameters<typeof bucket>[2]) =>
    Array.from({ length: count * 24 }, (_, n) =>
      bucket(from + n * hour, "hourly", values),
    ).flat();
  // One core all day: 24 core-hours, $0.48 a day.
  const through = from + 3 * day + 2 * hour;
  const estimate = estimateUsage({
    buckets: days(3, { cpu: 1, ram: 0, egress: 0 }),
    rateCards: [card],
    from,
    through,
    periodEnd,
  });
  expect(estimate.forecast).toEqual({
    lookbackDays: 3,
    dailyAverageMicrodollars: 480_000,
    monthEndMicrodollars: Math.round(
      3 * 480_000 + (480_000 * (periodEnd - through)) / day,
    ),
  });
  expect(estimate.days.map(({ dayStart }) => dayStart)).toEqual([
    from,
    from + day,
    from + 2 * day,
  ]);

  expect(
    estimateUsage({
      buckets: [],
      rateCards: [card],
      from,
      through: from + 5 * hour,
      periodEnd,
    }).forecastUnavailable,
  ).toBe("too-early");
  const gappy = estimateUsage({
    buckets: days(3, { cpu: 1, ram: 0, egress: 0, complete: 50 }),
    rateCards: [card],
    from,
    through,
    periodEnd,
  });
  expect(gappy.forecast).toBeNull();
  expect(gappy.forecastUnavailable).toBe("insufficient-coverage");
  // A day with no runners counts as measured.
  expect(
    estimateUsage({ buckets: [], rateCards: [card], from, through, periodEnd })
      .forecast?.monthEndMicrodollars,
  ).toBe(0);
});

test("breaks totals down by pool and region", () => {
  const buckets = [
    ...bucket(from, "hourly", {
      cpu: 1,
      ram: 0,
      egress: 0,
      pod: "pod-1",
      pool: "pool-a",
    }),
    ...bucket(from, "hourly", {
      cpu: 3,
      ram: 0,
      egress: 0,
      pod: "pod-2",
      pool: "pool-b",
    }),
  ];
  const estimate = estimateUsage({
    buckets,
    rateCards: [card],
    from,
    through: from + hour,
    periodEnd,
  });
  expect(
    estimate.pools.map(({ poolId, coreHours }) => [poolId, coreHours]),
  ).toEqual([
    ["pool-a", 1],
    ["pool-b", 3],
  ]);
  expect(estimate.regions).toEqual([
    expect.objectContaining({ region: "DE", coreHours: 4 }),
  ]);
});

test("a span of a pod's life with no bucket at all counts as missing, not as no runner", () => {
  // The pod ran two hours; only the first hour was rolled up (say the manager was down for the second).
  const pods = [
    {
      podId: "pod-1",
      poolId: "pool-a",
      region: "DE",
      activeFrom: from,
      activeUntil: from + 2 * hour,
    },
  ];
  const estimate = estimateUsage({
    buckets: bucket(from, "hourly", { cpu: 1, ram: 0, egress: 0 }),
    pods,
    rateCards: [card],
    from,
    through: from + 3 * hour,
    periodEnd,
  });
  expect(estimate.totals).toMatchObject({
    expectedPodMinutes: 120,
    completePodMinutes: 60,
    runnerHours: 2,
    coreHours: 1,
  });
  expect(estimate.complete).toBe(false);
  expect(estimate.pools[0]).toMatchObject({
    poolId: "pool-a",
    expectedPodMinutes: 120,
  });
});

test("the forecast also needs the month so far measured and priced", () => {
  const days = (count: number, start: number) =>
    Array.from({ length: count * 24 }, (_, n) =>
      bucket(start + n * hour, "hourly", { cpu: 1, ram: 0, egress: 0 }),
    ).flat();
  const through = from + 10 * day;
  // Days 1-3 were never rolled up; days 4-10 are fine.
  const pods = [
    {
      podId: "pod-1",
      poolId: "pool-a",
      region: "DE",
      activeFrom: from,
      activeUntil: through,
    },
  ];
  const gappy = estimateUsage({
    buckets: days(7, from + 3 * day),
    pods,
    rateCards: [card],
    from,
    through,
    periodEnd,
  });
  expect(gappy.forecastUnavailable).toBe("insufficient-coverage");
  // A card that starts on day 4 leaves days 1-3 unpriced.
  const late = estimateUsage({
    buckets: days(10, from),
    pods,
    rateCards: [{ ...card, effectiveFrom: from + 3 * day }],
    from,
    through,
    periodEnd,
  });
  expect(late.forecastUnavailable).toBe("unpriced");
});

test("memory priced from stored block-minutes costs the same from five-minute and hourly buckets", () => {
  // 64 MiB for half an hour, then 128 MiB: 90 block-minutes in either tier.
  const fives = Array.from({ length: 12 }, (_, n) =>
    bucket(from + n * 5 * minute, "five-minute", { cpu: 0, ram: 0, egress: 0 }),
  )
    .flat()
    .map((row) =>
      row.metric === "ramBytes"
        ? {
            ...row,
            average: 1,
            total: row.bucketStart - from < 30 * minute ? 5 : 10,
          }
        : row,
    );
  const hourly = bucket(from, "hourly", { cpu: 0, ram: 0, egress: 0 }).map(
    (row) =>
      row.metric === "ramBytes" ? { ...row, average: 1, total: 90 } : row,
  );
  const cost = (buckets: UsageBucket[]) =>
    estimateUsage({
      buckets,
      rateCards: [card],
      from,
      through: from + hour,
      periodEnd,
    }).totals;
  expect(cost(fives)).toMatchObject({
    ramBlockHours: 1.5,
    cost: { ram: 1_500 },
  });
  expect(cost(hourly)).toMatchObject({
    ramBlockHours: 1.5,
    cost: { ram: 1_500 },
  });
});

test("coverage counts only the minutes all three metrics can share", () => {
  // Each metric missed three minutes; at worst they were different minutes.
  const buckets = bucket(from, "hourly", {
    cpu: 1,
    ram: 0,
    egress: 0,
    complete: 57,
  });
  expect(
    estimateUsage({
      buckets,
      rateCards: [card],
      from,
      through: from + hour,
      periodEnd,
    }).totals,
  ).toMatchObject({ expectedPodMinutes: 60, completePodMinutes: 51 });
});

test("budget usage scales measured spend up for missing minutes and is complete only when nearly all is measured and priced", async () => {
  const { budgetUsageOf } = await import("./admission.ts");
  const period = { startMs: from, endMs: periodEnd };
  const totals = (
    expected: number,
    complete: number,
    total: number,
    unpriced = 0,
  ) => ({
    coreHours: 0,
    ramBlockHours: 0,
    ramGbHours: 0,
    egressGb: 0,
    runnerHours: 0,
    expectedPodMinutes: expected,
    completePodMinutes: complete,
    unpricedPodMinutes: unpriced,
    pricedMinutes: {
      any: complete,
      cpu: complete,
      ram: complete,
      egress: complete,
    },
    cost: { cpu: total, ram: 0, egress: 0, total },
  });
  expect(
    budgetUsageOf(totals(100, 96, 960), period, from + hour, true, true),
  ).toEqual({
    periodStartMs: from,
    coveredThroughMs: from + hour,
    spendMicrodollars: 1000,
    complete: true,
    source: "validated-estimate",
  });
  expect(
    budgetUsageOf(totals(100, 94, 940), period, from + hour, true, true),
  ).toMatchObject({ spendMicrodollars: 1000, complete: false });
  expect(
    budgetUsageOf(totals(100, 100, 1000, 1), period, from + hour, true, true)
      .complete,
  ).toBe(false);
  expect(
    budgetUsageOf(totals(0, 0, 0), period, from + hour, true, false),
  ).toMatchObject({ complete: true, source: "unverified" });
  expect(
    budgetUsageOf(totals(0, 0, 0), period, from + hour, false, true).complete,
  ).toBe(false);
});

test("prices multi-day multi-pod multi-region buckets accurately across unsorted and duplicate rate cards", () => {
  // 10 days + 15m, 12 pods across 3 pools and 2 regions, 3 rate cards (unsorted, plus a duplicate effectiveFrom that loses to the earlier entry).
  const numDays = 10;
  const through = from + numDays * day + 15 * minute;
  const rateCards: UsageRateCard[] = [
    {
      effectiveFrom: from + 6 * day,
      cpuCoreHour: 50_000,
      ramBlockHour: 3_000,
      egressGb: 30_000,
    },
    {
      effectiveFrom: from + 3 * day,
      cpuCoreHour: 30_000,
      ramBlockHour: 2_000,
      egressGb: 20_000,
    },
    {
      effectiveFrom: from,
      cpuCoreHour: 20_000,
      ramBlockHour: 1_000,
      egressGb: 10_000,
    },
    {
      effectiveFrom: from + 3 * day,
      cpuCoreHour: 999_999,
      ramBlockHour: 999_999,
      egressGb: 999_999,
    },
  ];
  const buckets: UsageBucket[] = [];
  const pods = [];
  const regions = ["DE", "US"] as const;
  const pools = ["pool-a", "pool-b", "pool-c"] as const;

  for (let p = 0; p < 12; p++) {
    const podId = `pod-${p}`;
    const poolId = pools[p % pools.length]!;
    const region = regions[p % regions.length]!;
    pods.push({
      podId,
      poolId,
      region,
      activeFrom: from,
      activeUntil: through,
    });
    // Hourly buckets for all 10 full days (leave hour 0 of day 0 missing on pod-0 to test gap accounting).
    for (let h = 0; h < numDays * 24; h++) {
      if (p === 0 && h === 0) continue;
      const start = from + h * hour;
      buckets.push(
        {
          podId,
          poolId,
          region,
          metric: "cpuCores",
          tier: "hourly",
          bucketStart: start,
          average: 1,
          expectedMinutes: 60,
          completeMinutes: 60,
        },
        {
          podId,
          poolId,
          region,
          metric: "ramBytes",
          tier: "hourly",
          bucketStart: start,
          average: ramBlockBytes,
          total: 60,
          expectedMinutes: 60,
          completeMinutes: 60,
        },
        {
          podId,
          poolId,
          region,
          metric: "outboundBytes",
          tier: "hourly",
          bucketStart: start,
          average: 1e9 / 60,
          expectedMinutes: 60,
          completeMinutes: 60,
        },
      );
    }
    // Three five-minute buckets (15m = 0.25h per pod) in the partial hour after day 10.
    for (let f = 0; f < 3; f++) {
      const start = from + numDays * day + f * 5 * minute;
      buckets.push(
        {
          podId,
          poolId,
          region,
          metric: "cpuCores",
          tier: "five-minute",
          bucketStart: start,
          average: 1,
          expectedMinutes: 5,
          completeMinutes: 5,
        },
        {
          podId,
          poolId,
          region,
          metric: "ramBytes",
          tier: "five-minute",
          bucketStart: start,
          average: ramBlockBytes,
          total: 5,
          expectedMinutes: 5,
          completeMinutes: 5,
        },
        {
          podId,
          poolId,
          region,
          metric: "outboundBytes",
          tier: "five-minute",
          bucketStart: start,
          average: 1e9 / 60,
          expectedMinutes: 5,
          completeMinutes: 5,
        },
      );
    }
  }

  const estimate = estimateUsage({
    buckets,
    pods,
    rateCards,
    from,
    through,
    periodEnd,
  });
  // 12 pods * (10*24*60 + 15) = 172_980 expected pod-minutes; 60 missing on pod-0 hour 0.
  expect(estimate.totals.expectedPodMinutes).toBe(
    12 * (numDays * 24 * 60 + 15),
  );
  expect(estimate.totals.completePodMinutes).toBe(
    12 * (numDays * 24 * 60 + 15) - 60,
  );
  expect(estimate.complete).toBe(false);
  expect(estimate.pools.map(({ poolId }) => poolId)).toEqual([
    "pool-a",
    "pool-b",
    "pool-c",
  ]);
  expect(estimate.regions.map(({ region }) => region)).toEqual(["DE", "US"]);
  expect(estimate.days).toHaveLength(numDays + 1);

  // Per-hour unit cost (1 core, 1 RAM block, 1 GB egress):
  // Days 0..2: 20k + 1k + 10k = 31k/hr (3*24*12 - 1 = 863 pod-hours)
  // Days 3..5: 30k + 2k + 20k = 52k/hr (3*24*12 = 864 pod-hours)
  // Days 6..9 + 15m: 50k + 3k + 30k = 83k/hr (4*24*12 + 12*(15/60) = 1155 pod-hours)
  const expectedCpu = 863 * 20_000 + 864 * 30_000 + 1155 * 50_000;
  const expectedRam = 863 * 1_000 + 864 * 2_000 + 1155 * 3_000;
  const expectedEgress = 863 * 10_000 + 864 * 20_000 + 1155 * 30_000;
  expect(estimate.totals.cost).toEqual({
    cpu: expectedCpu,
    ram: expectedRam,
    egress: expectedEgress,
    total: expectedCpu + expectedRam + expectedEgress,
  });
  // Sum of region and pool totals equals overall total.
  expect(estimate.regions.reduce((sum, r) => sum + r.cost.total, 0)).toBe(
    estimate.totals.cost.total,
  );
  expect(estimate.pools.reduce((sum, p) => sum + p.cost.total, 0)).toBe(
    estimate.totals.cost.total,
  );
});

test("prices usage immediately with the built-in Bunny default card and tracks default, custom, and mixed pricing sources", () => {
  expect(bunnyDefaultRateCard).toMatchObject({
    id: "bunny-default",
    name: "Bunny default",
    kind: "default",
    effectiveFrom: 0,
    cpuCoreHour: 20_000,
    ramBlockHour: 313,
    egressGb: 10_000,
    source: "https://bunny.net/docs/magic-containers/pricing",
  });
  expect(bunnyDefaultRateCard.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  const hour1 = bucket(from, "hourly", {
    cpu: 2,
    ram: ramBlockBytes * 2,
    egress: 1e9 / 60,
  });
  const hour2 = bucket(from + hour, "hourly", {
    cpu: 1,
    ram: ramBlockBytes,
    egress: 0,
  });

  // Fresh install (zero custom cards): priced by Bunny default rates immediately.
  const defaultOnly = estimateUsage({
    buckets: [...hour1, ...hour2],
    rateCards: withDefaultRateCard([]),
    from,
    through: from + 2 * hour,
    periodEnd,
  });
  expect(defaultOnly.pricingSource).toBe("default");
  expect(defaultOnly.complete).toBe(true);
  expect(defaultOnly.totals.unpricedPodMinutes).toBe(0);
  expect(defaultOnly.totals.cost).toEqual({
    cpu: 3 * 20_000,
    ram: 3 * 313,
    egress: 10_000,
    total: 3 * 20_000 + 3 * 313 + 10_000,
  });

  // Mid-period custom card: earlier hour uses Bunny default, later hour uses custom card -> mixed.
  const midCustom: UsageRateCard = {
    effectiveFrom: from + hour,
    cpuCoreHour: 50_000,
    ramBlockHour: 500,
    egressGb: 30_000,
  };
  const mixed = estimateUsage({
    buckets: [...hour1, ...hour2],
    rateCards: withDefaultRateCard([midCustom]),
    from,
    through: from + 2 * hour,
    periodEnd,
  });
  expect(mixed.pricingSource).toBe("mixed");
  expect(mixed.complete).toBe(true);
  expect(mixed.totals.cost).toEqual({
    cpu: 2 * 20_000 + 1 * 50_000,
    ram: 2 * 313 + 1 * 500,
    egress: 10_000,
    total: 90_000 + 1_126 + 10_000,
  });

  // Custom card from epoch (effectiveFrom: 0) supersedes Bunny default completely -> custom.
  const customFromZero: UsageRateCard = {
    effectiveFrom: 0,
    cpuCoreHour: 35_000,
    ramBlockHour: 400,
    egressGb: 20_000,
  };
  const customOnly = estimateUsage({
    buckets: hour1,
    rateCards: withDefaultRateCard([customFromZero]),
    from,
    through: from + hour,
    periodEnd,
  });
  expect(customOnly.pricingSource).toBe("custom");
  expect(customOnly.totals.cost).toEqual({
    cpu: 2 * 35_000,
    ram: 2 * 400,
    egress: 20_000,
    total: 90_800,
  });

  // Empty period with default fallback reports "default"; unpriced explicit-empty reports "none".
  expect(
    estimateUsage({
      buckets: [],
      rateCards: withDefaultRateCard([]),
      from,
      through: from + hour,
      periodEnd,
    }).pricingSource,
  ).toBe("default");
  expect(
    estimateUsage({
      buckets: hour1,
      rateCards: [],
      from,
      through: from + hour,
      periodEnd,
    }).pricingSource,
  ).toBe("none");
});

test("built-in Bunny default prices egress per region and errs conservative for unknown regions, while custom cards apply one rate", () => {
  const from = Date.UTC(2026, 4, 1);
  const periodEnd = Date.UTC(2026, 5, 1);
  const perMinute1Gb = 1e9 / 60;
  const podIn = (podId: string, region: string): UsageBucket[] => [
    {
      podId,
      poolId: "pool-a",
      region,
      metric: "cpuCores",
      tier: "hourly",
      bucketStart: from,
      average: 0,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    {
      podId,
      poolId: "pool-a",
      region,
      metric: "ramBytes",
      tier: "hourly",
      bucketStart: from,
      average: 0,
      total: 0,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    {
      podId,
      poolId: "pool-a",
      region,
      metric: "outboundBytes",
      tier: "hourly",
      bucketStart: from,
      average: perMinute1Gb,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
  ];
  const buckets = [
    ...podIn("pod-de", "DE"),
    ...podIn("pod-sg", "SG"),
    ...podIn("pod-br", "BR"),
    ...podIn("pod-za", "ZA"),
    ...podIn("pod-xx", "XX"),
  ];

  const byDefault = estimateUsage({
    buckets,
    rateCards: withDefaultRateCard([]),
    from,
    through: from + hour,
    periodEnd,
  });
  expect(byDefault.pricingSource).toBe("default");
  const regionCost = Object.fromEntries(
    byDefault.regions.map((r) => [r.region, r.cost.egress]),
  );
  expect(regionCost).toEqual({
    DE: 10_000,
    SG: 30_000,
    BR: 45_000,
    ZA: 60_000,
    XX: 60_000,
  });
  expect(byDefault.totals.cost.egress).toBe(205_000);

  // A custom rate card overrides every region with its single egress rate.
  const custom = {
    effectiveFrom: from,
    cpuCoreHour: 20_000,
    ramBlockHour: 313,
    egressGb: 25_000,
  };
  const byCustom = estimateUsage({
    buckets,
    rateCards: withDefaultRateCard([custom]),
    from,
    through: from + hour,
    periodEnd,
  });
  expect(byCustom.pricingSource).toBe("custom");
  expect(byCustom.totals.cost.egress).toBe(5 * 25_000);
});

test("tracks per-(pool, size) usage and jobs with exact integer cost reconciliation for Pool->Size and Size->Pool rollups", () => {
  const from = Date.UTC(2026, 4, 1);
  const periodEnd = Date.UTC(2026, 5, 1);
  const card = {
    effectiveFrom: from,
    cpuCoreHour: 100,
    ramBlockHour: 33,
    egressGb: 77,
  };
  // Construct fractional microdollar costs (e.g. 0.004 * 100 = 0.4 microdollars per size) that would drift under naive rounding.
  const makePodBuckets = (
    podId: string,
    poolId: string,
    size: string,
    cpuAvg: number,
    ramBlocks: number,
    egressBytesPerMin: number,
  ): UsageBucket[] => [
    {
      podId,
      poolId,
      region: "DE",
      size,
      metric: "cpuCores",
      tier: "hourly",
      bucketStart: from,
      average: cpuAvg,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    {
      podId,
      poolId,
      region: "DE",
      size,
      metric: "ramBytes",
      tier: "hourly",
      bucketStart: from,
      average: ramBlocks * ramBlockBytes,
      total: ramBlocks * 60,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
    {
      podId,
      poolId,
      region: "DE",
      size,
      metric: "outboundBytes",
      tier: "hourly",
      bucketStart: from,
      average: egressBytesPerMin,
      expectedMinutes: 60,
      completeMinutes: 60,
    },
  ];
  const buckets: UsageBucket[] = [
    ...makePodBuckets(
      "p1",
      "pool-a",
      "Slim · 1 vCPU / 5 GiB",
      0.334,
      1,
      1e9 / 180,
    ),
    ...makePodBuckets(
      "p2",
      "pool-a",
      "Standard · 2 vCPU / 8 GiB",
      0.334,
      2,
      1e9 / 180,
    ),
    ...makePodBuckets(
      "p3",
      "pool-a",
      "Large · 4 vCPU / 16 GiB",
      0.334,
      3,
      1e9 / 180,
    ),
    ...makePodBuckets(
      "p4",
      "pool-b",
      "Standard · 2 cores / 8 GB",
      1.5,
      4,
      1e9 / 60,
    ),
  ];

  const estimate = estimateUsage({
    buckets,
    jobs: [
      { poolId: "pool-a", size: "Slim · 1 vCPU / 5 GiB", jobs: 7 },
      { poolId: "pool-a", size: "Standard · 2 cores / 8 GB", jobs: 5 },
      { poolId: "pool-a", size: "Large · 4 vCPU / 16 GiB", jobs: 2 },
      { poolId: "pool-b", size: "Standard · 2 cores / 8 GB", jobs: 9 },
    ],
    rateCards: [card],
    from,
    through: from + hour,
    periodEnd,
  });

  // Pool -> Size subtotals sum cleanly to each pool total (exact integer microdollars, runner-hours, jobs).
  for (const pool of estimate.pools) {
    expect(pool.sizes.reduce((s, x) => s + x.cost.cpu, 0)).toBe(pool.cost.cpu);
    expect(pool.sizes.reduce((s, x) => s + x.cost.ram, 0)).toBe(pool.cost.ram);
    expect(pool.sizes.reduce((s, x) => s + x.cost.egress, 0)).toBe(
      pool.cost.egress,
    );
    expect(pool.sizes.reduce((s, x) => s + x.cost.total, 0)).toBe(
      pool.cost.total,
    );
    expect(pool.sizes.reduce((s, x) => s + x.runnerHours, 0)).toBeCloseTo(
      pool.runnerHours,
      10,
    );
    expect(pool.sizes.reduce((s, x) => s + x.jobs, 0)).toBe(pool.jobs);
  }

  // Legacy ("2 vCPU / 8 GiB") and current ("2 cores / 8 GB") labels for one spec share one canonical size.
  expect(
    estimate.pools.find((p) => p.poolId === "pool-a")?.sizes.map((s) => s.size),
  ).toEqual([
    "Large · 4 cores / 16 GB",
    "Slim · 1 core / 5 GB",
    "Standard · 2 cores / 8 GB",
  ]);
  // Size -> Pool subtotals sum cleanly to each size total and across sizes match pool sums.
  expect(estimate.sizes.map((s) => s.size)).toEqual([
    "Large · 4 cores / 16 GB",
    "Slim · 1 core / 5 GB",
    "Standard · 2 cores / 8 GB",
  ]);
  for (const sizeEntry of estimate.sizes) {
    expect(sizeEntry.pools.reduce((s, x) => s + x.cost.total, 0)).toBe(
      sizeEntry.cost.total,
    );
    expect(sizeEntry.pools.reduce((s, x) => s + x.jobs, 0)).toBe(
      sizeEntry.jobs,
    );
  }
  const stdSize = estimate.sizes.find(
    (s) => s.size === "Standard · 2 cores / 8 GB",
  )!;
  expect(stdSize.pools.map((p) => p.poolId)).toEqual(["pool-a", "pool-b"]);
  expect(stdSize.jobs).toBe(14);
  expect(estimate.totals.jobs).toBe(23);
});
