import { expect, test } from "bun:test";
import { defaultPodResourceCeiling } from "../../../packages/control/store/runner-resources.ts";
import {
  bytes, containerRows, containerStatusLabel, cores, count, metricFraction, poolOverview, safeJobUrl, selectRows,
  type Filters, type Pool,
} from "../../web/fleet-model.ts";

const filters: Filters = { worker: "", pool: "", region: "", state: "", release: "" };

test("labels projected container statuses and keeps readiness for older snapshots", () => {
  const { container } = containerRows(samplePools())[0]!;
  expect(containerStatusLabel({ ...container, status: "ACTIVE" })).toBe("Container ready");
  for (const status of ["PullingImage", "Unknown", "Failed"]) {
    expect(containerStatusLabel({ ...container, status, ready: false })).toBe(`Container ${status}`);
  }
  expect(containerStatusLabel(container)).toBe("Container ready");
  expect(containerStatusLabel({ ...container, ready: false })).toBe("Container unready");
});

function samplePools(): Pool[] {
  const pod = {
    id: "pod",
    region: "LA",
    firstSeenAt: null,
    status: "running",
    containers: [{ id: "image", name: "worker", ready: true, restarts: 0, exitCode: null }],
    agent: null,
    cpuCores: null,
    cpuLimitCores: 2,
    ramBytes: null,
    ramLimitBytes: 1024,
    ephemeralBytes: null,
    ephemeralLimitBytes: null,
    egressBytesPerSecond: null, reported: null,
  };

  const pools: Pool[] = [
    {
      id: "linux", revision: 0, name: "Linux", queue: "ci-linux", region: "LA", desired: 3, inFlight: 3, lastObservedAt: null, status: "observed",
      podCeiling: defaultPodResourceCeiling, observed: 3, agentsReadable: true, queueAgents: [],
      runners: [
        { id: "r1", name: "ci-1", state: "running", release: "0.1.0", digest: null, pods: [pod] },
        {
          id: "r2", name: "ci-2", state: "running", release: "0.2.0", digest: null,
          pods: [{
            ...pod, id: "pod-2", cpuCores: 0,
            agent: { id: "agent-2", name: "Build Agent 2", connection: "connected", activity: "idle", paused: false, job: null },
          }],
        },
        {
          id: "r3", name: "ci-3", state: "draining", release: "0.2.0", digest: null,
          pods: [{ ...pod, id: "pod-3", cpuCores: 1.25 }],
        },
      ],
    },
    {
      id: "mac", revision: null, name: "Mac", queue: "ci-mac", region: "NY", desired: 2, inFlight: 2, lastObservedAt: 0, status: "unknown",
      podCeiling: defaultPodResourceCeiling, observed: null, runners: null, agentsReadable: null, queueAgents: null,
    },
  ];
  return pools;
}

test("lists only observed containers and combines the worker, pool, region, state and release filters", () => {
  const rows = containerRows(samplePools());
  expect(rows.map(({ worker, state }) => [worker, state])).toEqual([
    ["ci-1", "Not registered"], ["Build Agent 2", "Idle"], ["ci-3", "Draining"],
  ]);
  expect(selectRows(rows, {
    worker: " build agent ", pool: "linux", region: "LA", state: "Idle", release: "0.2.0",
  }, "worker", "ascending").map(({ worker }) => worker)).toEqual(["Build Agent 2"]);
  expect(selectRows(rows, { ...filters, pool: "mac" }, "worker", "ascending")).toEqual([]);
});

test("retains unmanaged queue agents and reports only readings from observed managed pods", () => {
  const [pool] = samplePools();
  const runner = pool.runners![1]!;
  const managed = {
    id: "agent-2", name: "Build Agent 2", connection: "connected", activity: "idle", paused: false,
    job: null, managed: true, podId: "pod-2", region: "LA",
  } as const;
  const unmanaged = { ...managed, id: "manual-agent", name: "Manual runner", managed: false, podId: null };
  expect(poolOverview({ ...pool, runners: [runner], queueAgents: [managed, unmanaged] })).toEqual({
    agentsWithoutContainer: [unmanaged], cpuCores: 0, cpuLimitCores: 2, ramBytes: null, ramLimitBytes: 1024,
  });
  expect(poolOverview({ ...pool, runners: null, queueAgents: [managed, unmanaged] })).toEqual({
    agentsWithoutContainer: [managed, unmanaged], cpuCores: null, cpuLimitCores: null, ramBytes: null, ramLimitBytes: null,
  });
});

test("sorts actual zero values numerically and keeps missing values last in both directions", () => {
  const rows = containerRows(samplePools());
  expect(selectRows(rows, filters, "cpu", "ascending").map(({ runner }) => runner.id)).toEqual(["r2", "r3", "r1"]);
  expect(selectRows(rows, filters, "cpu", "descending").map(({ runner }) => runner.id)).toEqual(["r3", "r2", "r1"]);
  const zero = new Intl.NumberFormat().format(0);
  expect([count(0), cores(0), bytes(0)]).toEqual([zero, `${zero} cores`, `${zero} B`]);
  expect([count(null), cores(null), bytes(null)]).toEqual(["Unknown", "Unknown", "Unknown"]);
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

test("shows unknown registration while retaining the runner name and pod measurements", () => {
  const [pool] = samplePools();
  const [runner] = pool!.runners!;
  const [pod] = runner!.pods;
  const rows = containerRows([{
    ...pool!, runners: [{ ...runner!, pods: [{ ...pod!, agent: "unknown", cpuCores: 0 }] }],
  }]);
  expect(rows[0]).toMatchObject({ worker: "ci-1", state: "Unknown", pod: { cpuCores: 0 } });
});

test("includes draining runners with unavailable registration in the Draining filter", () => {
  const [pool] = samplePools();
  const [runner] = pool.runners!.filter((runner) => runner.state === "draining");
  const pods = runner.pods.map((pod) => ({ ...pod, agent: "unknown" as const }));
  const rows = containerRows([{ ...pool, runners: [{ ...runner, pods }] }]);

  const draining = selectRows(rows, { ...filters, state: "Draining" }, "worker", "ascending");
  expect(draining.map(({ worker, agent }) => ({ worker, agent }))).toEqual([{ worker: "ci-3", agent: null }]);
});

test("links jobs only to the credential-free HTTPS Buildkite origin", () => {
  const buildUrl = "https://buildkite.com/acme/example/builds/1#job";
  expect(safeJobUrl(buildUrl)).toBe(buildUrl);
  for (const value of [
    null, "https://buildkite.com@outside.invalid/builds/1", "https://user@buildkite.com/acme/build",
    "http://buildkite.com/acme/build", "https://buildkite.com.outside.invalid/acme/build",
    "blob:https://buildkite.com/fixture", "javascript:alert(1)", "/relative",
  ]) expect(safeJobUrl(value)).toBeNull();
});
