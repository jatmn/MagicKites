import { expect, test } from "bun:test";
import { defaultPodResourceCeiling } from "../../../packages/control/store/runner-resources.ts";
import type { AnalyticsResponse } from "../../../packages/metrics/analytics.ts";
import {
  analyticsCsv,
  csvCell as sharedCsvCell,
  selectEventPanelIndex,
} from "../../web/analytics-model.ts";
import {
  bytes,
  containerRows,
  containerStatusLabel,
  cores,
  count,
  csvCell,
  describeRunnerLifecycle,
  formatDuration,
  metricFraction,
  poolOverview,
  rowHealthBadges,
  rowNeedsAttention,
  runnersToCsv,
  runnersToJson,
  safeJobUrl,
  sameRunnerRow,
  selectRows,
  type Filters,
  type Pool,
} from "../../web/fleet-model.ts";

const filters: Filters = {
  worker: "",
  pool: "",
  region: "",
  state: "",
  release: "",
};

test("labels projected runner statuses in plain language and keeps readiness for older snapshots", () => {
  const { container } = containerRows(samplePools())[0]!;
  expect(containerStatusLabel({ ...container, status: "ACTIVE" })).toBe(
    "Ready",
  );
  expect(
    containerStatusLabel({
      ...container,
      status: "PullingImage",
      ready: false,
    }),
  ).toBe("Downloading image");
  expect(
    containerStatusLabel({ ...container, status: "Starting", ready: false }),
  ).toBe("Starting");
  expect(
    containerStatusLabel({
      ...container,
      status: "Initializing",
      ready: false,
    }),
  ).toBe("Starting");
  expect(
    containerStatusLabel({ ...container, status: "Pending", ready: false }),
  ).toBe("Waiting to start");
  expect(
    containerStatusLabel({ ...container, status: "Waiting", ready: false }),
  ).toBe("Waiting to start");
  expect(
    containerStatusLabel({ ...container, status: "Unknown", ready: false }),
  ).toBe("Status unavailable");
  expect(
    containerStatusLabel({ ...container, status: "Failed", ready: false }),
  ).toBe("Not responding");
  expect(
    containerStatusLabel({
      ...container,
      status: "CrashLoopBackOff",
      ready: false,
    }),
  ).toBe("Not responding");
  expect(
    containerStatusLabel({
      ...container,
      status: "ImagePullBackOff",
      ready: false,
    }),
  ).toBe("Not responding");
  expect(
    containerStatusLabel({
      ...container,
      status: "CustomProviderState",
      ready: false,
    }),
  ).toBe("Custom provider state");
  expect(containerStatusLabel(container)).toBe("Ready");
  expect(containerStatusLabel({ ...container, ready: false })).toBe(
    "Not ready",
  );
});

function samplePools(): Pool[] {
  const pod = {
    id: "pod",
    region: "LA",
    firstSeenAt: null,
    status: "running",
    containers: [
      { id: "image", name: "worker", ready: true, restarts: 0, exitCode: null },
    ],
    agent: null,
    cpuCores: null,
    cpuLimitCores: 2,
    ramBytes: null,
    ramLimitBytes: 1024,
    ephemeralBytes: null,
    ephemeralLimitBytes: null,
    egressBytesPerSecond: null,
    reported: null,
  };

  const pools: Pool[] = [
    {
      id: "linux",
      revision: 0,
      name: "Linux",
      queue: "ci-linux",
      region: "LA",
      desired: 3,
      inFlight: 3,
      lastObservedAt: null,
      status: "observed",
      podCeiling: defaultPodResourceCeiling,
      observed: 3,
      agentsReadable: true,
      queueAgents: [],
      runners: [
        {
          id: "r1",
          name: "ci-1",
          state: "running",
          release: "0.1.0",
          digest: null,
          pods: [pod],
        },
        {
          id: "r2",
          name: "ci-2",
          state: "running",
          release: "0.2.0",
          digest: null,
          pods: [
            {
              ...pod,
              id: "pod-2",
              cpuCores: 0,
              agent: {
                id: "agent-2",
                name: "Build Agent 2",
                connection: "connected",
                activity: "idle",
                paused: false,
                job: null,
              },
            },
          ],
        },
        {
          id: "r3",
          name: "ci-3",
          state: "draining",
          release: "0.2.0",
          digest: null,
          pods: [{ ...pod, id: "pod-3", cpuCores: 1.25 }],
        },
      ],
    },
    {
      id: "mac",
      revision: null,
      name: "Mac",
      queue: "ci-mac",
      region: "NY",
      desired: 2,
      inFlight: 2,
      lastObservedAt: 0,
      status: "unknown",
      podCeiling: defaultPodResourceCeiling,
      observed: null,
      runners: null,
      agentsReadable: null,
      queueAgents: null,
    },
  ];
  return pools;
}

test("lists observed runners and combines the worker, pool, region, state and release filters", () => {
  const rows = containerRows(samplePools());
  expect(rows.map(({ worker, state }) => [worker, state])).toEqual([
    ["ci-1", "Connecting to Buildkite"],
    ["Build Agent 2", "Idle"],
    ["ci-3", "Shutting down"],
  ]);
  expect(
    selectRows(
      rows,
      {
        worker: " build agent ",
        pool: "linux",
        region: "LA",
        state: "Idle",
        release: "0.2.0",
      },
      "worker",
      "ascending",
    ).map(({ worker }) => worker),
  ).toEqual(["Build Agent 2"]);
  expect(
    selectRows(rows, { ...filters, pool: "mac" }, "worker", "ascending"),
  ).toEqual([]);
});

test("retains unmanaged queue agents and measures pool usage strictly against configured limits, never provider maximums", () => {
  const [pool] = samplePools();
  if (!pool) throw new Error("expected sample pool");
  const runner = pool.runners?.[1];
  if (!runner) throw new Error("expected sample runner");
  const managed = {
    id: "agent-2",
    name: "Build Agent 2",
    connection: "connected",
    activity: "idle",
    paused: false,
    job: null,
    managed: true,
    podId: "pod-2",
    region: "LA",
  } as const;
  const unmanaged = {
    ...managed,
    id: "manual-agent",
    name: "Manual runner",
    managed: false,
    podId: null,
  };
  // Without configured resourceLimits, cpuLimitCores / ramLimitBytes stay null rather than using pod.cpuLimitCores (Bunny pod maximum).
  expect(
    poolOverview({
      ...pool,
      runners: [runner],
      queueAgents: [managed, unmanaged],
    }),
  ).toMatchObject({
    agentsWithoutContainer: [unmanaged],
    cpuCores: 0,
    cpuLimitCores: null,
    ramBytes: null,
    ramLimitBytes: null,
    poolSize: null,
    runnersBySize: {
      counts: [{ label: "No limit", shortName: "No limit", count: 1 }],
      summary: "1 × No limit",
    },
  });
  // Size follows the filter label, but numeric limits still mean configured limits.
  const rows = selectRows(
    containerRows([{ ...pool, runners: [runner] }]),
    { ...filters, size: "Bunny maximum" },
    "worker",
    "ascending",
  );
  expect(runnersToCsv(rows)).toContain(",Bunny maximum,");
  expect(JSON.parse(runnersToJson(rows))[0]).toMatchObject({
    size: "Bunny maximum",
    cpuLimitCores: null,
    ramLimitBytes: null,
  });
  // With configured resourceLimits, poolOverview computes limits from configured values, not Bunny's pod maximum.
  const configuredPool = {
    ...pool,
    desired: 3,
    resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    runners: [
      {
        ...runner,
        resourceLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
        pods: [
          {
            ...runner.pods[0]!,
            cpuCores: 1.9,
            cpuLimitCores: 8,
            ramBytes: 9 * 2 ** 30,
            ramLimitBytes: 32 * 2 ** 30,
          },
        ],
      },
    ],
    queueAgents: [managed, unmanaged],
  };
  expect(poolOverview(configuredPool)).toMatchObject({
    agentsWithoutContainer: [unmanaged],
    cpuCores: 1.9,
    cpuLimitCores: 2,
    cpuRatio: 0.95,
    ramBytes: 9 * 2 ** 30,
    ramLimitBytes: 8 * 2 ** 30,
    ramRatio: 1.125,
    perRunnerCpuCores: 2,
    perRunnerRamBytes: 8 * 2 ** 30,
    poolDesiredCpuCores: 6,
    poolDesiredRamBytes: 24 * 2 ** 30,
    poolSize: {
      presetId: "standard",
      name: "Standard",
      label: "Standard · 2 cores / 8 GB",
    },
    runnersBySize: {
      counts: [
        { label: "Standard · 2 cores / 8 GB", shortName: "Standard", count: 1 },
      ],
      summary: "1 × Standard",
    },
  });
  expect(
    poolOverview({ ...pool, runners: null, queueAgents: [managed, unmanaged] }),
  ).toMatchObject({
    agentsWithoutContainer: [managed, unmanaged],
    cpuCores: null,
    cpuLimitCores: null,
    ramBytes: null,
    ramLimitBytes: null,
  });
});

test("sorts actual zero values numerically and keeps missing values last in both directions", () => {
  const rows = containerRows(samplePools());
  expect(
    selectRows(rows, filters, "cpu", "ascending").map(
      ({ runner }) => runner.id,
    ),
  ).toEqual(["r2", "r3", "r1"]);
  expect(
    selectRows(rows, filters, "cpu", "descending").map(
      ({ runner }) => runner.id,
    ),
  ).toEqual(["r3", "r2", "r1"]);
  const zero = new Intl.NumberFormat().format(0);
  expect([count(0), cores(0), bytes(0)]).toEqual([
    zero,
    `${zero} cores`,
    `${zero} B`,
  ]);
  expect([count(null), cores(null), bytes(null)]).toEqual(["—", "—", "—"]);
});

test("uses observed zero and bounds over-limit usage, leaving missing or invalid ratios unmeasured", () => {
  expect(metricFraction(0, 4)).toBe(0);
  expect(metricFraction(1, 4)).toBe(0.25);
  expect(metricFraction(5, 4)).toBe(1);
  expect(metricFraction(null, 4)).toBeNull();
  expect(metricFraction(1, null)).toBeNull();
  expect(metricFraction(0, 0)).toBeNull();
  expect(metricFraction(-1, 4)).toBeNull();
  expect(metricFraction(1, Infinity)).toBeNull();
});

test("retains the runner name and pod measurements while Buildkite connection is unavailable, and reserves Status unavailable for unchecked runners", () => {
  const [pool] = samplePools();
  const [runner] = pool!.runners!;
  const [pod] = runner!.pods;
  const rows = containerRows([
    {
      ...pool!,
      agentsReadable: false,
      runners: [
        { ...runner!, pods: [{ ...pod!, agent: "unknown", cpuCores: 0 }] },
      ],
    },
  ]);
  expect(rows[0]).toMatchObject({
    worker: "ci-1",
    state: "Status unavailable",
    lifecycle: {
      detail: "MagicKites couldn't read Buildkite agents",
      stale: false,
    },
    pod: { cpuCores: 0 },
  });

  const unobserved = containerRows([
    {
      ...pool!,
      runners: [
        {
          ...runner!,
          state: "ready",
          pods: [
            {
              ...pod!,
              status: "",
              containers: [
                {
                  id: "image",
                  name: "worker",
                  status: "Unknown",
                  ready: false,
                  restarts: 0,
                  exitCode: null,
                },
              ],
              agent: "unknown",
            },
          ],
        },
      ],
    },
  ]);
  expect(unobserved[0]).toMatchObject({
    worker: "ci-1",
    state: "Status unavailable",
  });
});

test("includes shutting-down runners with unavailable connection in the Shutting down filter", () => {
  const [pool] = samplePools();
  if (!pool) throw new Error("expected sample pool");
  const [runner] = (pool.runners ?? []).filter(
    (entry) => entry.state === "draining",
  );
  if (!runner) throw new Error("expected draining runner");
  const pods = runner.pods.map((pod) =>
    Object.assign({}, pod, { agent: "unknown" as const }),
  );
  const rows = containerRows([{ ...pool, runners: [{ ...runner, pods }] }]);

  const draining = selectRows(
    rows,
    { ...filters, state: "Shutting down" },
    "worker",
    "ascending",
  );
  expect(draining.map(({ worker, agent }) => ({ worker, agent }))).toEqual([
    { worker: "ci-3", agent: null },
  ]);
});

test("links jobs only to the credential-free HTTPS Buildkite origin", () => {
  const buildUrl = "https://buildkite.com/acme/example/builds/1#job";
  expect(safeJobUrl(buildUrl)).toBe(buildUrl);
  for (const value of [
    null,
    "https://buildkite.com@outside.invalid/builds/1",
    "https://user@buildkite.com/acme/build",
    "http://buildkite.com/acme/build",
    "https://buildkite.com.outside.invalid/acme/build",
    "blob:https://buildkite.com/fixture",
    "javascript:alert(1)",
    "/relative",
  ])
    expect(safeJobUrl(value)).toBeNull();
});

test("expanded search matches worker, job label, pod ID, runner ID, pool name, and release", () => {
  const [pool] = samplePools();
  const rows = containerRows([
    {
      ...pool!,
      runners: [
        {
          ...pool!.runners![1]!,
          pods: [
            {
              ...pool!.runners![1]!.pods[0]!,
              id: "pod-alpha-99",
              agent: {
                id: "agent-2",
                name: "Build Agent 2",
                connection: "connected",
                activity: "busy",
                paused: false,
                job: {
                  id: "j1",
                  label: ":rust: cargo test",
                  startedAt: 1_800_000_000_000,
                  webUrl: null,
                },
              },
            },
          ],
        },
        pool!.runners![2]!,
      ],
    },
  ]);
  for (const query of [
    "cargo test",
    "pod-alpha-99",
    "r2",
    "linux",
    "0.2.0",
    "build agent",
  ]) {
    expect(
      selectRows(
        rows,
        { ...filters, worker: query },
        "worker",
        "ascending",
      ).map(({ runner }) => runner.id),
    ).toContain("r2");
  }
  expect(
    selectRows(
      rows,
      { ...filters, worker: "cargo test" },
      "worker",
      "ascending",
    ),
  ).toHaveLength(1);
});

test("derives inline health badges and quick status filters including Attention", () => {
  const [pool] = samplePools();
  const healthyPod = {
    ...pool!.runners![1]!.pods[0]!,
    ephemeralBytes: 20,
    ephemeralLimitBytes: 100,
    reported: {
      receivedAt: 1,
      memoryBytes: 100,
      memoryPressure: 10,
      oomKills: 0,
      throttledSeconds: 0,
      buildsBytes: 0,
      leftovers: [],
      job: null,
    },
  };
  const sickPod = {
    ...healthyPod,
    id: "pod-sick",
    ephemeralBytes: 90,
    ephemeralLimitBytes: 100,
    containers: [
      { id: "c1", name: "worker", ready: true, restarts: 4, exitCode: 137 },
    ],
    agent: {
      id: "a-sick",
      name: "sick-agent",
      connection: "connected" as const,
      activity: "busy" as const,
      paused: false,
      job: null,
    },
    reported: {
      receivedAt: 1,
      memoryBytes: 900,
      memoryPressure: 65,
      oomKills: 2,
      throttledSeconds: 1,
      buildsBytes: 0,
      leftovers: [],
      job: null,
    },
  };
  const rows = containerRows([
    {
      ...pool!,
      runners: [
        { ...pool!.runners![1]!, id: "r-healthy", pods: [healthyPod] },
        { ...pool!.runners![1]!, id: "r-sick", pods: [sickPod] },
        pool!.runners![2]!,
      ],
    },
  ]);

  expect(rowHealthBadges(rows[0]!)).toEqual([]);
  expect(rowNeedsAttention(rows[0]!)).toBe(false);
  expect(
    rowHealthBadges(rows[1]!).map(({ label, tone }) => [label, tone]),
  ).toEqual([
    ["Restarts: 4", "critical"],
    ["Out of memory ×2", "critical"],
    ["High memory use", "attention"],
    ["Disk almost full (90% or more)", "critical"],
  ]);
  const warnDiskRow = {
    ...rows[0]!,
    pod: { ...healthyPod, ephemeralBytes: 82, ephemeralLimitBytes: 100 },
  };
  expect(
    rowHealthBadges(warnDiskRow).map(({ label, tone }) => [label, tone]),
  ).toEqual([["Disk almost full (over 80%)", "attention"]]);
  expect(rowNeedsAttention(rows[1]!)).toBe(true);
  expect(
    selectRows(
      rows,
      { ...filters, quickStatus: "busy" },
      "worker",
      "ascending",
    ).map(({ runner }) => runner.id),
  ).toEqual(["r-sick"]);
  expect(
    selectRows(
      rows,
      { ...filters, quickStatus: "idle" },
      "worker",
      "ascending",
    ).map(({ runner }) => runner.id),
  ).toEqual(["r-healthy"]);
  expect(
    selectRows(
      rows,
      { ...filters, quickStatus: "draining" },
      "worker",
      "ascending",
    ).map(({ runner }) => runner.id),
  ).toEqual(["r3"]);
  expect(
    selectRows(
      rows,
      { ...filters, quickStatus: "attention" },
      "worker",
      "ascending",
    ).map(({ runner }) => runner.id),
  ).toEqual(["r-sick"]);
});

test("formats durations, compares rows for memoization, and exports CSV/JSON safely", () => {
  expect(formatDuration(-5)).toBe("0 s");
  expect(formatDuration(45_000)).toBe("45 s");
  expect(formatDuration(252_000)).toBe("4 min 12 s");
  expect(formatDuration(3_720_000)).toBe("1 h 2 min");
  expect(formatDuration(90_000_000)).toBe("1 d 1 h");

  const rows = containerRows(samplePools());
  const clone = containerRows(samplePools());
  expect(sameRunnerRow(rows[0]!, clone[0]!)).toBe(true);
  expect(sameRunnerRow(rows[0]!, { ...clone[0]!, worker: "changed" })).toBe(
    false,
  );

  const drainingNullAgent = {
    ...rows[2]!,
    pod: { ...rows[2]!.pod, agent: null },
  };
  const drainingUnknownAgent = {
    ...rows[2]!,
    pod: { ...rows[2]!.pod, agent: "unknown" as const },
  };
  expect(sameRunnerRow(drainingNullAgent, drainingUnknownAgent)).toBe(false);

  const formulaRow = {
    ...rows[1]!,
    agent: {
      ...rows[1]!.agent!,
      job: {
        id: "j1",
        label: "=cmd|'/C calc'!A0, build",
        startedAt: 1_800_000_000_000,
        webUrl: null,
      },
    },
  };
  const csv = runnersToCsv([formulaRow]);
  expect(csv).toContain("\"'=cmd|'/C calc'!A0, build\"");
  expect(csvCell).toBe(sharedCsvCell);
  expect(csvCell(null)).toBe("");
  expect(csvCell(undefined)).toBe("");
  expect(csvCell(" =SUM(A1)")).toBe("' =SUM(A1)");
  expect(csvCell("\t+1+1")).toBe("'\t+1+1");
  expect(csvCell("\n=1+1")).toBe('"\'\n=1+1"');
  expect(csvCell(" -cmd")).toBe("' -cmd");
  expect(csvCell("-42.5")).toBe("-42.5");
  const json = JSON.parse(runnersToJson([formulaRow])) as Array<{
    worker: string;
    job: { label: string };
  }>;
  expect(json[0]?.worker).toBe("Build Agent 2");
  expect(json[0]?.job.label).toBe("=cmd|'/C calc'!A0, build");
});

test("selectEventPanelIndex targets the first panel with renderable measurements and analyticsCsv shares formula-safe escaping", () => {
  const makeReport = (
    value: number | null,
    label = "pool-a",
  ): AnalyticsResponse => ({
    from: 0,
    to: 60_000,
    width: 60_000,
    source: "stored",
    current: [
      {
        id: "p",
        label,
        points: [{ at: 0, to: 60_000, value, samples: value === null ? 0 : 1 }],
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  });

  // Panel 0 has no measurements (or is undefined); event markers attach to panel 1 which renders data.
  expect(
    selectEventPanelIndex([makeReport(null), makeReport(3), makeReport(5)]),
  ).toBe(1);
  expect(
    selectEventPanelIndex([undefined, makeReport(null), makeReport(2)]),
  ).toBe(2);
  // Previous-period-only measurements also count as renderable data.
  expect(
    selectEventPanelIndex([
      makeReport(null),
      {
        ...makeReport(null),
        previous: { from: 0, to: 60_000, series: makeReport(4).current },
      },
    ]),
  ).toBe(1);
  // When no panel has measurements, fall back to the first defined panel (or 0 if none are defined).
  expect(selectEventPanelIndex([undefined, makeReport(null)])).toBe(1);
  expect(selectEventPanelIndex([makeReport(null), makeReport(null)])).toBe(0);
  expect(selectEventPanelIndex([undefined, undefined])).toBe(0);

  const csv = analyticsCsv(makeReport(-42.5, " =SUM(A1)"), "cpuCores", "cores");
  expect(csv).toContain(",' =SUM(A1),");
  expect(csv).toContain(",-42.5,1,");
});

test("derives every real runner lifecycle state from combined Bunny, manager, and Buildkite signals", () => {
  const [basePool] = samplePools();
  const baseRunner = basePool!.runners![0]!;
  const basePod = baseRunner.pods[0]!;
  const now = 1_800_000_040_000;

  // 1. Queued: runner slot creating with no Bunny pod yet.
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [{ ...baseRunner, state: "creating", pods: [] }],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Queued",
    lifecycle: { label: "Queued", stale: false },
  });

  // 2. Creating runner: starting with no pod yet, or pod/container pending/creating.
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [{ ...baseRunner, state: "starting", pods: [] }],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Creating runner",
    lifecycle: { label: "Creating runner", stale: false },
  });
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "starting",
              pods: [
                {
                  ...basePod,
                  status: "Pending",
                  containers: [
                    {
                      ...basePod.containers[0]!,
                      status: "ContainerCreating",
                      ready: false,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({ state: "Creating runner" });

  // 3. Pulling image: container or pod pulling image.
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "starting",
              pods: [
                {
                  ...basePod,
                  status: "Pending",
                  containers: [
                    {
                      ...basePod.containers[0]!,
                      status: "PullingImage",
                      ready: false,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({ state: "Pulling image", lifecycle: { tone: "active" } });

  // 4. Booting: container starting/initializing or not ready yet.
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "starting",
              pods: [
                {
                  ...basePod,
                  status: "Starting",
                  containers: [
                    {
                      ...basePod.containers[0]!,
                      status: "Initializing",
                      ready: false,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({ state: "Booting", lifecycle: { tone: "active" } });

  // 5. Connecting to Buildkite: pod running & ready while waiting for Buildkite connection.
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "starting",
              pods: [{ ...basePod, status: "Running", agent: "unknown" }],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Connecting to Buildkite",
    lifecycle: { tone: "active" },
  });

  // 6. Idle: connected Buildkite agent with no job.
  const idleAgent = {
    id: "a-1",
    name: "bk-1",
    connection: "connected" as const,
    activity: "idle" as const,
    paused: false,
    job: null,
  };
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "ready",
              pods: [{ ...basePod, agent: idleAgent }],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Idle",
    lifecycle: { label: "Idle", tone: "good", stale: false },
  });

  // 7. Running job: connected Buildkite agent running a job with a clickable URL.
  const busyAgent = {
    id: "a-2",
    name: "bk-2",
    connection: "connected" as const,
    activity: "busy" as const,
    paused: false,
    job: {
      id: "j-1",
      label: "Run CI",
      startedAt: now - 5_000,
      webUrl: "https://buildkite.com/org/pipe/builds/1#j-1",
    },
  };
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "ready",
              pods: [{ ...basePod, agent: busyAgent }],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Running job",
    lifecycle: { label: "Running job", tone: "active", stale: false },
  });

  // 8. Shutting down: draining runner OR paused Buildkite agent.
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "draining",
              pods: [{ ...basePod, agent: busyAgent }],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Shutting down",
    lifecycle: { tone: "attention", detail: "Finishing current job" },
  });
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "ready",
              pods: [{ ...basePod, agent: { ...idleAgent, paused: true } }],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Shutting down",
    lifecycle: { tone: "attention", detail: "Runner paused" },
  });

  // 9. Stopped: deleted/deleting runner, cleanly stopped pod, or pool powered off.
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "deleting",
              pods: [{ ...basePod, status: "Running" }],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Stopped",
    lifecycle: { detail: "Removing runner" },
  });
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [
            {
              ...baseRunner,
              state: "ready",
              pods: [
                {
                  ...basePod,
                  status: "Stopped",
                  containers: [
                    {
                      ...basePod.containers[0]!,
                      status: "Exited",
                      ready: false,
                      exitCode: 0,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Stopped",
    lifecycle: { tone: "inactive", detail: "Exited" },
  });

  // 10. Failed: image pull error, CrashLoopBackOff, OOM/exit code, and connection timeout.
  expect(
    describeRunnerLifecycle(
      {
        pool: basePool!,
        runner: { state: "starting" },
        pod: { ...basePod, status: "Pending" },
        container: {
          ...basePod.containers[0]!,
          status: "ImagePullBackOff",
          ready: false,
        },
      },
      now,
    ),
  ).toMatchObject({
    state: "Failed",
    tone: "critical",
    detail: "Image pull failed",
  });
  expect(
    describeRunnerLifecycle(
      {
        pool: basePool!,
        runner: { state: "ready" },
        pod: { ...basePod, status: "Running" },
        container: {
          ...basePod.containers[0]!,
          status: "CrashLoopBackOff",
          ready: false,
        },
      },
      now,
    ),
  ).toMatchObject({
    state: "Failed",
    tone: "critical",
    detail: "Restarting repeatedly",
  });
  const { status: _omittedStatus, ...containerWithoutStatus } =
    basePod.containers[0]!;
  expect(
    describeRunnerLifecycle(
      {
        pool: basePool!,
        runner: { state: "ready" },
        pod: { ...basePod, status: "Running" },
        container: { ...containerWithoutStatus, ready: false, exitCode: 137 },
      },
      now,
    ),
  ).toMatchObject({
    state: "Failed",
    tone: "critical",
    detail: "Ran out of memory (exit code 137)",
  });
  expect(
    describeRunnerLifecycle(
      {
        pool: basePool!,
        runner: { state: "starting", upgradeRegistrationTimedOut: true },
        pod: basePod,
        container: basePod.containers[0]!,
      },
      now,
    ),
  ).toMatchObject({
    state: "Failed",
    tone: "critical",
    detail: "Didn't connect to Buildkite in time",
  });

  // 11. Status unavailable: strictly reserved for runners not yet reported by either Bunny or Buildkite.
  expect(
    containerRows(
      [
        {
          ...basePool!,
          runners: [{ ...baseRunner, state: "ready", pods: [] }],
        },
      ],
      now,
    )[0],
  ).toMatchObject({
    state: "Status unavailable",
    lifecycle: {
      label: "Status unavailable",
      detail: "Not yet reported by Bunny or Buildkite",
    },
  });
});

test("preserves stale last-known lifecycle state with age during transient Buildkite or Bunny outages", () => {
  const [basePool] = samplePools();
  const baseRunner = basePool!.runners![0]!;
  const basePod = baseRunner.pods[0]!;
  const now = 1_800_000_040_000;
  const idleAgent = {
    id: "a-1",
    name: "bk-1",
    connection: "connected" as const,
    activity: "idle" as const,
    paused: false,
    job: null,
  };
  const busyAgent = {
    id: "a-2",
    name: "bk-2",
    connection: "connected" as const,
    activity: "busy" as const,
    paused: false,
    job: {
      id: "j-1",
      label: "Build",
      startedAt: now - 60_000,
      webUrl: "https://buildkite.com/org/pipe/builds/1",
    },
  };

  // Buildkite list fails (agentsReadable: false), lastKnownAgent observed 40s ago -> "Idle, last seen 40 s ago".
  const bkOutageRows = containerRows(
    [
      {
        ...basePool!,
        agentsReadable: false,
        runners: [
          {
            ...baseRunner,
            state: "ready",
            pods: [
              {
                ...basePod,
                agent: "unknown",
                lastKnownAgent: { agent: idleAgent, observedAt: now - 40_000 },
              },
            ],
          },
        ],
      },
    ],
    now,
  );
  expect(bkOutageRows[0]).toMatchObject({
    worker: "bk-1",
    agent: null,
    state: "Idle",
    lifecycle: {
      state: "Idle",
      label: "Idle, last seen 40 s ago",
      tone: "attention",
      stale: true,
      lastSeenAt: now - 40_000,
      detail: "MagicKites couldn't read Buildkite agents",
    },
  });
  expect(rowNeedsAttention(bkOutageRows[0]!)).toBe(true);

  // Buildkite status read fails while REST still lists agent -> uses lastKnownAgent activity with age.
  const bkStatusOutageRows = containerRows(
    [
      {
        ...basePool!,
        runners: [
          {
            ...baseRunner,
            state: "ready",
            pods: [
              {
                ...basePod,
                agent: { ...idleAgent, activity: "unknown", paused: null },
                agentStatusUnavailable: true,
                lastKnownAgent: { agent: busyAgent, observedAt: now - 25_000 },
              },
            ],
          },
        ],
      },
    ],
    now,
  );
  expect(bkStatusOutageRows[0]).toMatchObject({
    state: "Running job",
    lifecycle: {
      label: "Running job, last seen 25 s ago",
      stale: true,
      detail: "MagicKites couldn't read Buildkite status",
    },
  });

  // Bunny fails (runners: null), server sends lastKnownRunners + lastObservedAt 30s ago -> keeps runner visible and marked stale.
  const bunnyOutageRows = containerRows(
    [
      {
        ...basePool!,
        status: "unknown",
        observed: null,
        runners: null,
        lastObservedAt: now - 30_000,
        lastKnownRunners: [
          {
            ...baseRunner,
            state: "ready",
            pods: [{ ...basePod, agent: busyAgent }],
          },
        ],
      },
    ],
    now,
  );
  expect(bunnyOutageRows[0]).toMatchObject({
    worker: "bk-2",
    state: "Running job",
    lifecycle: {
      label: "Running job, last seen 30 s ago",
      tone: "attention",
      stale: true,
      lastSeenAt: now - 30_000,
      detail: "Bunny temporarily unreachable",
    },
  });
});
