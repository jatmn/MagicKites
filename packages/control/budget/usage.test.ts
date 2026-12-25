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

/** Cores used, with memory and egress measured at zero. */
const cores = (cpu: number) => ({ cpu, ram: 0, egress: 0 });

function bucket(
  start: number,
  tier: UsageBucket["tier"],
  values: {
    cpu: number | null;
    ram: number | null;
    egress: number | null;
    ramTotal?: number;
    complete?: number;
    pod?: string;
    pool?: string;
    region?: string;
    size?: string;
  },
): UsageBucket[] {
  const width = tier === "hourly" ? 60 : 5;
  const reading = (
    metric: UsageBucket["metric"],
    average: number | null,
    total?: number,
  ): UsageBucket => ({
    podId: values.pod ?? "pod-1",
    poolId: values.pool ?? "pool-a",
    region: values.region ?? "DE",
    ...(values.size !== undefined && { size: values.size }),
    metric,
    tier,
    bucketStart: start,
    average,
    ...(total !== undefined && { total }),
    expectedMinutes: width,
    completeMinutes: average === null ? 0 : (values.complete ?? width),
  });
  return [
    reading("cpuCores", values.cpu),
    reading("ramBytes", values.ram, values.ramTotal),
    reading("outboundBytes", values.egress),
  ];
}

/** Whole days of hourly buckets for one pod. */
const days = (
  count: number,
  start: number,
  values: Parameters<typeof bucket>[2] = cores(1),
) =>
  Array.from({ length: count * 24 }, (_, n) =>
    bucket(start + n * hour, "hourly", values),
  ).flat();

/** Estimate the first hour of the period with one card, unless the case says otherwise. */
const estimate = (
  buckets: UsageBucket[],
  options: Partial<Parameters<typeof estimateUsage>[0]> = {},
) =>
  estimateUsage({
    buckets,
    rateCards: [card],
    from,
    through: from + hour,
    periodEnd,
    ...options,
  });

const podUntil = (activeUntil: number) => ({
  podId: "pod-1",
  poolId: "pool-a",
  region: "DE",
  activeFrom: from,
  activeUntil,
});

test("prices core-hours, rounded-up memory blocks and egress GB with the card in effect", () => {
  const buckets = bucket(from, "hourly", {
    cpu: 2,
    ram: ramBlockBytes * 1.5,
    egress: 1e9 / 60,
  });
  const one = estimate(buckets);
  expect(one.totals).toMatchObject({
    coreHours: 2,
    ramBlockHours: 2,
    egressGb: 1,
    runnerHours: 1,
    expectedPodMinutes: 60,
    completePodMinutes: 60,
    cost: { cpu: 40_000, ram: 2_000, egress: 10_000, total: 52_000 },
  });
  expect(one.complete).toBe(true);

  // A later card prices only the buckets from its start.
  const later = { ...card, effectiveFrom: from + hour, cpuCoreHour: 40_000 };
  const two = estimate(
    [...buckets, ...bucket(from + hour, "hourly", cores(2))],
    { rateCards: [later, card], through: from + 2 * hour },
  );
  expect(two.totals.cost.cpu).toBe(40_000 + 80_000);
});

test("uses the hourly bucket for an hour that has one and five-minute buckets otherwise, never both", () => {
  const buckets = [
    ...bucket(from, "hourly", cores(1)),
    ...bucket(from, "five-minute", cores(100)),
    ...bucket(from + hour, "five-minute", cores(12)),
  ];
  const coreHours = (through: number) =>
    estimate(buckets, { through }).totals.coreHours;
  expect(coreHours(from + hour + 5 * minute)).toBe(1 + 1);
  // A bucket that ends after the measured time is left out.
  expect(coreHours(from + hour + 4 * minute)).toBe(1);
});

test("missing minutes are reported, not priced as zero, and minutes without a card stay unpriced", () => {
  const gap = estimate(
    bucket(from, "hourly", { cpu: null, ram: ramBlockBytes, egress: 0 }),
  );
  expect(gap.totals).toMatchObject({
    expectedPodMinutes: 60,
    completePodMinutes: 0,
    coreHours: 0,
  });
  expect(gap.complete).toBe(false);

  const unpriced = estimate(bucket(from, "hourly", cores(1)), {
    rateCards: [{ ...card, effectiveFrom: from + hour }],
  });
  expect(unpriced.totals).toMatchObject({
    unpricedPodMinutes: 60,
    cost: { total: 0 },
  });
  expect(unpriced.complete).toBe(false);
});

test("counts priced and unpriced readings independently, including measured zero", () => {
  const { totals, pools } = estimate(
    [
      ...bucket(from, "hourly", {
        cpu: 1,
        ram: null,
        egress: null,
        pool: "unpriced",
      }),
      ...bucket(from + hour, "hourly", {
        ...cores(1),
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
    {
      rateCards: [
        { ...card, effectiveFrom: from + hour, cpuCoreHour: 1_000_000 },
      ],
      through: from + 2 * hour,
    },
  );
  expect(totals).toMatchObject({
    completePodMinutes: 60,
    unpricedPodMinutes: 60,
    pricedMinutes: { any: 120, cpu: 60, ram: 120, egress: 60 },
    cost: { total: 1_000_000 },
  });
  const pool = (id: string) => pools.find(({ poolId }) => poolId === id);
  expect(pool("unpriced")?.pricedMinutes.any).toBe(0);
  expect(pool("measured-zero")).toMatchObject({
    completePodMinutes: 0,
    pricedMinutes: { any: 60, cpu: 0, ram: 60, egress: 0 },
    cost: { total: 0 },
  });
});

test("forecasts month end from complete, well-measured days and suppresses it otherwise", () => {
  // One core all day: 24 core-hours, $0.48 a day.
  const through = from + 3 * day + 2 * hour;
  const measured = estimate(days(3, from), { through });
  expect(measured.forecast).toEqual({
    lookbackDays: 3,
    dailyAverageMicrodollars: 480_000,
    monthEndMicrodollars: Math.round(
      3 * 480_000 + (480_000 * (periodEnd - through)) / day,
    ),
  });
  expect(measured.days.map(({ dayStart }) => dayStart)).toEqual([
    from,
    from + day,
    from + 2 * day,
  ]);

  expect(estimate([], { through: from + 5 * hour }).forecastUnavailable).toBe(
    "too-early",
  );
  const gappy = estimate(days(3, from, { ...cores(1), complete: 50 }), {
    through,
  });
  expect(gappy.forecast).toBeNull();
  expect(gappy.forecastUnavailable).toBe("insufficient-coverage");
  // A day with no runners counts as measured.
  expect(estimate([], { through }).forecast?.monthEndMicrodollars).toBe(0);
});

test("breaks totals down by pool and region", () => {
  const { pools, regions } = estimate([
    ...bucket(from, "hourly", { ...cores(1), pod: "pod-1", pool: "pool-a" }),
    ...bucket(from, "hourly", { ...cores(3), pod: "pod-2", pool: "pool-b" }),
  ]);
  expect(pools.map(({ poolId, coreHours }) => [poolId, coreHours])).toEqual([
    ["pool-a", 1],
    ["pool-b", 3],
  ]);
  expect(regions).toEqual([
    expect.objectContaining({ region: "DE", coreHours: 4 }),
  ]);
});

test("a span of a pod's life with no bucket at all counts as missing, not as no runner", () => {
  // The pod ran two hours; only the first hour was rolled up (say the manager was down for the second).
  const { totals, complete, pools } = estimate(
    bucket(from, "hourly", cores(1)),
    { pods: [podUntil(from + 2 * hour)], through: from + 3 * hour },
  );
  expect(totals).toMatchObject({
    expectedPodMinutes: 120,
    completePodMinutes: 60,
    runnerHours: 2,
    coreHours: 1,
  });
  expect(complete).toBe(false);
  expect(pools[0]).toMatchObject({ poolId: "pool-a", expectedPodMinutes: 120 });
});

test("the forecast also needs the month so far measured and priced", () => {
  const through = from + 10 * day;
  const pods = [podUntil(through)];
  // Days 1-3 were never rolled up; days 4-10 are fine.
  const gappy = estimate(days(7, from + 3 * day), { pods, through });
  expect(gappy.forecastUnavailable).toBe("insufficient-coverage");
  // A card that starts on day 4 leaves days 1-3 unpriced.
  const late = estimate(days(10, from), {
    pods,
    rateCards: [{ ...card, effectiveFrom: from + 3 * day }],
    through,
  });
  expect(late.forecastUnavailable).toBe("unpriced");
});

test("memory priced from stored block-minutes costs the same from five-minute and hourly buckets", () => {
  // 64 MiB for half an hour, then 128 MiB: 90 block-minutes in either tier.
  const memory = { cpu: 0, ram: 1, egress: 0 };
  const fives = Array.from({ length: 12 }, (_, n) =>
    bucket(from + n * 5 * minute, "five-minute", {
      ...memory,
      ramTotal: n < 6 ? 5 : 10,
    }),
  ).flat();
  const hourly = bucket(from, "hourly", { ...memory, ramTotal: 90 });
  for (const buckets of [fives, hourly])
    expect(estimate(buckets).totals).toMatchObject({
      ramBlockHours: 1.5,
      cost: { ram: 1_500 },
    });
});

test("coverage counts only the minutes all three metrics can share", () => {
  // Each metric missed three minutes; at worst they were different minutes.
  expect(
    estimate(bucket(from, "hourly", { ...cores(1), complete: 57 })).totals,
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
  const usage = (
    measured: Parameters<typeof totals>,
    rolledUp = true,
    verified = true,
  ) =>
    budgetUsageOf(totals(...measured), period, from + hour, rolledUp, verified);
  expect(usage([100, 96, 960])).toEqual({
    periodStartMs: from,
    coveredThroughMs: from + hour,
    spendMicrodollars: 1000,
    complete: true,
    source: "validated-estimate",
  });
  expect(usage([100, 94, 940])).toMatchObject({
    spendMicrodollars: 1000,
    complete: false,
  });
  expect(usage([100, 100, 1000, 1]).complete).toBe(false);
  expect(usage([0, 0, 0], true, false)).toMatchObject({
    complete: true,
    source: "unverified",
  });
  expect(usage([0, 0, 0], false).complete).toBe(false);
});

const rate = (
  effectiveFrom: number,
  cpuCoreHour: number,
  ramBlockHour: number,
  egressGb: number,
): UsageRateCard => ({ effectiveFrom, cpuCoreHour, ramBlockHour, egressGb });

test("prices multi-day multi-pod multi-region buckets accurately across unsorted and duplicate rate cards", () => {
  // 10 days + 15m, 12 pods across 3 pools and 2 regions, 3 rate cards (unsorted, plus a duplicate effectiveFrom that loses to the earlier entry).
  const numDays = 10;
  const through = from + numDays * day + 15 * minute;
  const rateCards = [
    rate(from + 6 * day, 50_000, 3_000, 30_000),
    rate(from + 3 * day, 30_000, 2_000, 20_000),
    rate(from, 20_000, 1_000, 10_000),
    rate(from + 3 * day, 999_999, 999_999, 999_999),
  ];
  const buckets: UsageBucket[] = [];
  const pods = [];
  const regions = ["DE", "US"] as const;
  const poolIds = ["pool-a", "pool-b", "pool-c"] as const;

  for (let p = 0; p < 12; p++) {
    const pod = `pod-${p}`;
    const pool = poolIds[p % poolIds.length]!;
    const region = regions[p % regions.length]!;
    pods.push({ ...podUntil(through), podId: pod, poolId: pool, region });
    const busy = {
      cpu: 1,
      ram: ramBlockBytes,
      egress: 1e9 / 60,
      pod,
      pool,
      region,
    };
    // Hourly buckets for all 10 full days (leave hour 0 of day 0 missing on pod-0 to test gap accounting).
    for (let h = p === 0 ? 1 : 0; h < numDays * 24; h++)
      buckets.push(
        ...bucket(from + h * hour, "hourly", { ...busy, ramTotal: 60 }),
      );
    // Three five-minute buckets (15m = 0.25h per pod) in the partial hour after day 10.
    for (let f = 0; f < 3; f++)
      buckets.push(
        ...bucket(from + numDays * day + f * 5 * minute, "five-minute", {
          ...busy,
          ramTotal: 5,
        }),
      );
  }

  const all = estimate(buckets, { pods, rateCards, through });
  // 12 pods * (10*24*60 + 15) = 172_980 expected pod-minutes; 60 missing on pod-0 hour 0.
  expect(all.totals.expectedPodMinutes).toBe(12 * (numDays * 24 * 60 + 15));
  expect(all.totals.completePodMinutes).toBe(
    12 * (numDays * 24 * 60 + 15) - 60,
  );
  expect(all.complete).toBe(false);
  expect(all.pools.map(({ poolId }) => poolId)).toEqual([
    "pool-a",
    "pool-b",
    "pool-c",
  ]);
  expect(all.regions.map(({ region }) => region)).toEqual(["DE", "US"]);
  expect(all.days).toHaveLength(numDays + 1);

  // Per-hour unit cost (1 core, 1 RAM block, 1 GB egress):
  // Days 0..2: 20k + 1k + 10k = 31k/hr (3*24*12 - 1 = 863 pod-hours)
  // Days 3..5: 30k + 2k + 20k = 52k/hr (3*24*12 = 864 pod-hours)
  // Days 6..9 + 15m: 50k + 3k + 30k = 83k/hr (4*24*12 + 12*(15/60) = 1155 pod-hours)
  const cost = {
    cpu: 863 * 20_000 + 864 * 30_000 + 1155 * 50_000,
    ram: 863 * 1_000 + 864 * 2_000 + 1155 * 3_000,
    egress: 863 * 10_000 + 864 * 20_000 + 1155 * 30_000,
  };
  const total = cost.cpu + cost.ram + cost.egress;
  expect(all.totals.cost).toEqual({ ...cost, total });
  // Sum of region and pool totals equals overall total.
  for (const rows of [all.regions, all.pools])
    expect(rows.reduce((sum, r) => sum + r.cost.total, 0)).toBe(
      all.totals.cost.total,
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

  const priced = (
    buckets: UsageBucket[],
    custom: UsageRateCard[],
    through = from + 2 * hour,
  ) => estimate(buckets, { rateCards: withDefaultRateCard(custom), through });

  // Fresh install (zero custom cards): priced by Bunny default rates immediately.
  const defaultOnly = priced([...hour1, ...hour2], []);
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
  const midCustom = {
    effectiveFrom: from + hour,
    cpuCoreHour: 50_000,
    ramBlockHour: 500,
    egressGb: 30_000,
  };
  const mixed = priced([...hour1, ...hour2], [midCustom]);
  expect(mixed.pricingSource).toBe("mixed");
  expect(mixed.complete).toBe(true);
  expect(mixed.totals.cost).toEqual({
    cpu: 2 * 20_000 + 1 * 50_000,
    ram: 2 * 313 + 1 * 500,
    egress: 10_000,
    total: 90_000 + 1_126 + 10_000,
  });

  // Custom card from epoch (effectiveFrom: 0) supersedes Bunny default completely -> custom.
  const customFromZero = {
    effectiveFrom: 0,
    cpuCoreHour: 35_000,
    ramBlockHour: 400,
    egressGb: 20_000,
  };
  const customOnly = priced(hour1, [customFromZero], from + hour);
  expect(customOnly.pricingSource).toBe("custom");
  expect(customOnly.totals.cost).toEqual({
    cpu: 2 * 35_000,
    ram: 2 * 400,
    egress: 20_000,
    total: 90_800,
  });

  // Empty period with default fallback reports "default"; unpriced explicit-empty reports "none".
  expect(priced([], [], from + hour).pricingSource).toBe("default");
  expect(estimate(hour1, { rateCards: [] }).pricingSource).toBe("none");
});

const may = Date.UTC(2026, 4, 1);
const firstHourOfMay = {
  from: may,
  through: may + hour,
  periodEnd: Date.UTC(2026, 5, 1),
};

test("built-in Bunny default prices egress per region and errs conservative for unknown regions, while custom cards apply one rate", () => {
  const buckets = ["DE", "SG", "BR", "ZA", "XX"].flatMap((region) =>
    bucket(may, "hourly", {
      ...cores(0),
      ramTotal: 0,
      egress: 1e9 / 60,
      pod: `pod-${region.toLowerCase()}`,
      region,
    }),
  );

  const byDefault = estimate(buckets, {
    ...firstHourOfMay,
    rateCards: withDefaultRateCard([]),
  });
  expect(byDefault.pricingSource).toBe("default");
  expect(
    Object.fromEntries(byDefault.regions.map((r) => [r.region, r.cost.egress])),
  ).toEqual({
    DE: 10_000,
    SG: 30_000,
    BR: 45_000,
    ZA: 60_000,
    XX: 60_000,
  });
  expect(byDefault.totals.cost.egress).toBe(205_000);

  // A custom rate card overrides every region with its single egress rate.
  const custom = {
    effectiveFrom: may,
    cpuCoreHour: 20_000,
    ramBlockHour: 313,
    egressGb: 25_000,
  };
  const byCustom = estimate(buckets, {
    ...firstHourOfMay,
    rateCards: withDefaultRateCard([custom]),
  });
  expect(byCustom.pricingSource).toBe("custom");
  expect(byCustom.totals.cost.egress).toBe(5 * 25_000);
});

test("tracks per-(pool, size) usage and jobs with exact integer cost reconciliation for Pool->Size and Size->Pool rollups", () => {
  // Construct fractional microdollar costs (e.g. 0.004 * 100 = 0.4 microdollars per size) that would drift under naive rounding.
  const sized = (
    pod: string,
    pool: string,
    size: string,
    cpu: number,
    ramBlocks: number,
    egress: number,
  ) =>
    bucket(may, "hourly", {
      cpu,
      ram: ramBlocks * ramBlockBytes,
      ramTotal: ramBlocks * 60,
      egress,
      pod,
      pool,
      size,
    });
  const third = 1e9 / 180;
  const { totals, pools, sizes } = estimate(
    [
      ...sized("p1", "pool-a", "Slim · 1 vCPU / 5 GiB", 0.334, 1, third),
      ...sized("p2", "pool-a", "Standard · 2 vCPU / 8 GiB", 0.334, 2, third),
      ...sized("p3", "pool-a", "Large · 4 vCPU / 16 GiB", 0.334, 3, third),
      ...sized("p4", "pool-b", "Standard · 2 cores / 8 GB", 1.5, 4, 1e9 / 60),
    ],
    {
      ...firstHourOfMay,
      jobs: [
        { poolId: "pool-a", size: "Slim · 1 vCPU / 5 GiB", jobs: 7 },
        { poolId: "pool-a", size: "Standard · 2 cores / 8 GB", jobs: 5 },
        { poolId: "pool-a", size: "Large · 4 vCPU / 16 GiB", jobs: 2 },
        { poolId: "pool-b", size: "Standard · 2 cores / 8 GB", jobs: 9 },
      ],
      rateCards: [
        {
          effectiveFrom: may,
          cpuCoreHour: 100,
          ramBlockHour: 33,
          egressGb: 77,
        },
      ],
    },
  );
  const sum = <T>(rows: T[], value: (row: T) => number) =>
    rows.reduce((total, row) => total + value(row), 0);

  // Pool -> Size subtotals sum cleanly to each pool total (exact integer microdollars, runner-hours, jobs).
  for (const pool of pools) {
    for (const part of ["cpu", "ram", "egress", "total"] as const)
      expect(sum(pool.sizes, (x) => x.cost[part])).toBe(pool.cost[part]);
    expect(sum(pool.sizes, (x) => x.runnerHours)).toBeCloseTo(
      pool.runnerHours,
      10,
    );
    expect(sum(pool.sizes, (x) => x.jobs)).toBe(pool.jobs);
  }

  // Legacy ("2 vCPU / 8 GiB") and current ("2 cores / 8 GB") labels for one spec share one canonical size.
  const labels = [
    "Large · 4 cores / 16 GB",
    "Slim · 1 core / 5 GB",
    "Standard · 2 cores / 8 GB",
  ];
  const poolA = pools.find((p) => p.poolId === "pool-a");
  expect(poolA?.sizes.map((s) => s.size)).toEqual(labels);
  // Size -> Pool subtotals sum cleanly to each size total and across sizes match pool sums.
  expect(sizes.map((s) => s.size)).toEqual(labels);
  for (const size of sizes) {
    expect(sum(size.pools, (x) => x.cost.total)).toBe(size.cost.total);
    expect(sum(size.pools, (x) => x.jobs)).toBe(size.jobs);
  }
  const stdSize = sizes.find((s) => s.size === "Standard · 2 cores / 8 GB")!;
  expect(stdSize.pools.map((p) => p.poolId)).toEqual(["pool-a", "pool-b"]);
  expect(stdSize.jobs).toBe(14);
  expect(totals.jobs).toBe(23);
});
