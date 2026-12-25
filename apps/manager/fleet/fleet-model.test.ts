import { expect, test } from "bun:test";
import { bytes, cores, count, formatDuration } from "../../web/format.ts";
import { defaultPodResourceCeiling } from "../../../packages/control/store/runner-resources.ts";
import type { AnalyticsResponse } from "../../../packages/metrics/analytics.ts";
import {
  analyticsCsv,
  csvCell as sharedCsvCell,
  selectEventPanelIndex,
} from "../../web/analytics-model.ts";
import {
  containerRows,
  containerStatusLabel,
  csvCell,
  poolOverview,
  rowHealthBadges,
  rowNeedsAttention,
  runnersToCsv,
  runnersToJson,
  safeJobUrl,
  sameRunnerRow,
  selectRows,
  type ContainerRow,
  type Filters,
  type Pool,
  type RunnerLifecycle,
} from "../../web/fleet-model.ts";

const filters: Filters = {
  worker: "",
  pool: "",
  region: "",
  state: "",
  release: "",
};
type PoolRunner = NonNullable<Pool["runners"]>[number];
type RunnerPod = PoolRunner["pods"][number];
type PoolAgent = Exclude<RunnerPod["agent"], "unknown" | null>;

const selectIds = (
  rows: ContainerRow[],
  change: Partial<Filters>,
  sort: Parameters<typeof selectRows>[2] = "worker",
  direction: Parameters<typeof selectRows>[3] = "ascending",
) =>
  selectRows(rows, { ...filters, ...change }, sort, direction).map(
    ({ runner }) => runner.id,
  );

const sampleContainer = containerRows(samplePools())[0]!.container;

test.each([
  ["ACTIVE", true, "Ready"],
  ["PullingImage", false, "Downloading image"],
  ["Starting", false, "Starting"],
  ["Initializing", false, "Starting"],
  ["Pending", false, "Waiting to start"],
  ["Waiting", false, "Waiting to start"],
  ["Unknown", false, "Status unavailable"],
  ["Failed", false, "Not responding"],
  ["CrashLoopBackOff", false, "Not responding"],
  ["ImagePullBackOff", false, "Not responding"],
  ["CustomProviderState", false, "Custom provider state"],
  // Older snapshots report readiness without a status.
  [undefined, true, "Ready"],
  [undefined, false, "Not ready"],
] as const)(
  "labels a %s container (ready: %p) as %s",
  (status, ready, label) => {
    expect(
      containerStatusLabel({
        ...sampleContainer,
        ready,
        ...(status && { status }),
      }),
    ).toBe(label);
  },
);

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
  expect(selectIds(rows, { pool: "mac" })).toEqual([]);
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
  expect(selectIds(rows, {}, "cpu", "ascending")).toEqual(["r2", "r3", "r1"]);
  expect(selectIds(rows, {}, "cpu", "descending")).toEqual(["r3", "r2", "r1"]);
  const zero = new Intl.NumberFormat().format(0);
  expect([count(0), cores(0), bytes(0)]).toEqual([
    zero,
    `${zero} cores`,
    `${zero} B`,
  ]);
  expect([count(null), cores(null), bytes(null)]).toEqual(["—", "—", "—"]);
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
    expect(selectIds(rows, { worker: query })).toContain("r2");
  }
  expect(selectIds(rows, { worker: "cargo test" })).toHaveLength(1);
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
  expect(selectIds(rows, { quickStatus: "busy" })).toEqual(["r-sick"]);
  expect(selectIds(rows, { quickStatus: "idle" })).toEqual(["r-healthy"]);
  expect(selectIds(rows, { quickStatus: "draining" })).toEqual(["r3"]);
  expect(selectIds(rows, { quickStatus: "attention" })).toEqual(["r-sick"]);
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

const now = 1_800_000_040_000;
const idleAgent: PoolAgent = {
  id: "a-1",
  name: "bk-1",
  connection: "connected",
  activity: "idle",
  paused: false,
  job: null,
};
const busyAgent: PoolAgent = {
  ...idleAgent,
  id: "a-2",
  name: "bk-2",
  activity: "busy",
  job: {
    id: "j-1",
    label: "Run CI",
    startedAt: now - 5_000,
    webUrl: "https://buildkite.com/org/pipe/builds/1#j-1",
  },
};

/**
 * The sample pool's first runner alone, with one pod unless `pod` is null.
 * `service` adds a second container after the first and returns its row.
 */
function runnerRow({
  runner = {},
  pod = {},
  container = {},
  service,
  pool: poolChange = {},
}: {
  runner?: Partial<PoolRunner>;
  pod?: Partial<RunnerPod> | null;
  container?: Partial<RunnerPod["containers"][number]>;
  service?: Partial<RunnerPod["containers"][number]>;
  pool?: Partial<Pool>;
}) {
  const [pool] = samplePools();
  const base = pool!.runners![0]!;
  const basePod = base.pods[0]!;
  const worker = basePod.containers[0]!;
  const containers = [{ ...worker, ...container }];
  if (service)
    containers.push({ ...worker, id: "service", name: "service", ...service });
  const pods = pod ? [{ ...basePod, containers, ...pod }] : [];
  const runners = [{ ...base, pods, ...runner }];
  return containerRows([{ ...pool!, runners, ...poolChange }], now).at(-1)!;
}

test.each<[string, Parameters<typeof runnerRow>[0], Partial<RunnerLifecycle>]>([
  [
    "queued without a pod",
    { runner: { state: "creating" }, pod: null },
    { label: "Queued", stale: false },
  ],
  [
    "starting without a pod",
    { runner: { state: "starting" }, pod: null },
    { label: "Creating runner", stale: false },
  ],
  [
    "a container being created",
    {
      runner: { state: "starting" },
      pod: { status: "Pending" },
      container: { status: "ContainerCreating", ready: false },
    },
    { label: "Creating runner" },
  ],
  [
    "an image being pulled",
    {
      runner: { state: "starting" },
      pod: { status: "Pending" },
      container: { status: "PullingImage", ready: false },
    },
    { label: "Pulling image", tone: "active" },
  ],
  [
    "a container initializing",
    {
      runner: { state: "starting" },
      pod: { status: "Starting" },
      container: { status: "Initializing", ready: false },
    },
    { label: "Booting", tone: "active" },
  ],
  [
    "a ready pod waiting for Buildkite",
    {
      runner: { state: "starting" },
      pod: { status: "Running", agent: "unknown" },
    },
    { label: "Connecting to Buildkite", tone: "active" },
  ],
  [
    "a connected agent without a job",
    { runner: { state: "ready" }, pod: { agent: idleAgent } },
    { label: "Idle", tone: "good", stale: false },
  ],
  [
    "a connected agent with a job",
    { runner: { state: "ready" }, pod: { agent: busyAgent } },
    { label: "Running job", tone: "active", stale: false },
  ],
  [
    "a draining runner with a job",
    { runner: { state: "draining" }, pod: { agent: busyAgent } },
    {
      label: "Shutting down",
      tone: "attention",
      detail: "Finishing current job",
    },
  ],
  [
    "a paused agent",
    {
      runner: { state: "ready" },
      pod: { agent: { ...idleAgent, paused: true } },
    },
    { label: "Shutting down", tone: "attention", detail: "Runner paused" },
  ],
  [
    "a runner being deleted",
    { runner: { state: "deleting" }, pod: { status: "Running" } },
    { label: "Stopped", detail: "Removing runner" },
  ],
  [
    "a cleanly stopped pod",
    {
      runner: { state: "ready" },
      pod: { status: "Stopped" },
      container: { status: "Exited", ready: false, exitCode: 0 },
    },
    { label: "Stopped", tone: "inactive", detail: "Exited" },
  ],
  [
    "a failed image pull beside a healthy container",
    {
      runner: { state: "starting" },
      pod: { status: "Pending" },
      service: { status: "ImagePullBackOff", ready: false },
    },
    { label: "Failed", tone: "critical", detail: "Image pull failed" },
  ],
  [
    "a crash loop beside a healthy container",
    {
      runner: { state: "ready" },
      pod: { status: "Running" },
      service: { status: "CrashLoopBackOff", ready: false },
    },
    { label: "Failed", tone: "critical", detail: "Restarting repeatedly" },
  ],
  [
    "an out-of-memory exit beside a healthy container",
    {
      runner: { state: "ready" },
      pod: { status: "Running" },
      service: { ready: false, exitCode: 137 },
    },
    {
      label: "Failed",
      tone: "critical",
      detail: "Ran out of memory (exit code 137)",
    },
  ],
  [
    "a registration timeout",
    { runner: { state: "starting", upgradeRegistrationTimedOut: true } },
    {
      label: "Failed",
      tone: "critical",
      detail: "Didn't connect to Buildkite in time",
    },
  ],
  [
    "a ready runner neither Bunny nor Buildkite has reported",
    { runner: { state: "ready" }, pod: null },
    {
      label: "Status unavailable",
      detail: "Not yet reported by Bunny or Buildkite",
    },
  ],
])("derives the lifecycle of %s", (_case, change, lifecycle) => {
  const row = runnerRow(change);
  expect(row).toMatchObject({ state: lifecycle.label, lifecycle });
});

test("preserves stale last-known lifecycle state with age during transient Buildkite or Bunny outages", () => {
  // Buildkite list fails, last agent observed 40s ago.
  const listOutage = runnerRow({
    runner: { state: "ready" },
    pod: {
      agent: "unknown",
      lastKnownAgent: { agent: idleAgent, observedAt: now - 40_000 },
    },
    pool: { agentsReadable: false },
  });
  expect(listOutage).toMatchObject({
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
  expect(rowNeedsAttention(listOutage)).toBe(true);

  // Buildkite status read fails while REST still lists the agent.
  expect(
    runnerRow({
      runner: { state: "ready" },
      pod: {
        agent: { ...idleAgent, activity: "unknown", paused: null },
        agentStatusUnavailable: true,
        lastKnownAgent: { agent: busyAgent, observedAt: now - 25_000 },
      },
    }),
  ).toMatchObject({
    state: "Running job",
    lifecycle: {
      label: "Running job, last seen 25 s ago",
      stale: true,
      detail: "MagicKites couldn't read Buildkite status",
    },
  });

  // Bunny fails, so the server sends the runners it last observed 30s ago.
  const { runner } = runnerRow({
    runner: { state: "ready" },
    pod: { agent: busyAgent },
  });
  expect(
    runnerRow({
      pod: null,
      pool: {
        status: "unknown",
        observed: null,
        runners: null,
        lastObservedAt: now - 30_000,
        lastKnownRunners: [runner],
      },
    }),
  ).toMatchObject({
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
