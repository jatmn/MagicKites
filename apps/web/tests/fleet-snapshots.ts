import {
  createFleetRoutes,
  type PoolSnapshot,
} from "../../manager/fleet/routes.ts";
import { defaultPodResourceCeiling } from "../../../packages/control/store/runner-resources.ts";
import type { FleetResponse, Pool } from "../fleet-model.ts";

type Options = Parameters<typeof createFleetRoutes>[0];
type Runner = NonNullable<PoolSnapshot["current"]>["runners"][number];
type Pod = Runner["pods"][number];
type Container = Pod["containers"][number];
type DashboardRunner = NonNullable<Pool["runners"]>[number];
type DashboardPod = DashboardRunner["pods"][number];

/** Request /v1/fleet from the manager route over the given readers. */
export function requestFleet(
  readers: Omit<Options, "authorize" | "readTargetLimit">,
  access: { githubUserId: number; pools: "*" | string[] } = {
    githubUserId: 1,
    pools: "*",
  },
) {
  const route = createFleetRoutes({
    authorize: async () => access,
    readTargetLimit: async () => null,
    ...readers,
  });
  return route(new Request("https://example.invalid/v1/fleet"));
}

export async function readFleet(
  ...request: Parameters<typeof requestFleet>
): Promise<FleetResponse> {
  return (await requestFleet(...request)).json();
}

/**
 * An idle pool with its own queue, so rows of different pools never match by
 * accident. It has only the required fields and an empty runner list: a case
 * names each optional field it needs, such as the revision.
 */
export const snapshotPool = (
  id: string,
  pool: Partial<PoolSnapshot> = {},
): PoolSnapshot => ({
  id,
  name: id,
  queue: `ci-${id}`,
  region: "DE",
  inFlight: 0,
  lastObservedAt: null,
  queueAgents: [],
  current: { runners: [] },
  ...pool,
});

/** A ready runner without pods. */
export const snapshotRunner = (
  id: string,
  runner: Partial<Runner> = {},
): Runner => ({
  id,
  name: `ci-${id}`,
  state: "ready",
  release: "",
  digest: null,
  pods: [],
  ...runner,
});

/** A running pod without an agent, containers or readings. */
export const snapshotPod = (id: string, pod: Partial<Pod> = {}): Pod => ({
  id,
  region: "DE",
  firstSeenAt: null,
  status: "running",
  agent: null,
  containers: [],
  cpuCores: null,
  cpuLimitCores: null,
  ramBytes: null,
  ramLimitBytes: null,
  ephemeralBytes: null,
  ephemeralLimitBytes: null,
  egressBytesPerSecond: null,
  ...pod,
});

/** A ready runner container that has never restarted. */
export const snapshotContainer = (
  id: string,
  container: Partial<Container> = {},
): Container => ({
  id,
  name: "runner",
  ready: true,
  restarts: 0,
  exitCode: null,
  ...container,
});

/**
 * An observed pool with one runner in flight, as the dashboard receives it. It
 * has only the required fields and an empty runner list.
 */
export const dashboardPool = (id: string, pool: Partial<Pool> = {}): Pool => ({
  id,
  revision: 1,
  name: id,
  queue: "ci-linux",
  region: "DE",
  podCeiling: defaultPodResourceCeiling,
  desired: 1,
  inFlight: 1,
  observed: 1,
  status: "observed",
  lastObservedAt: null,
  agentsReadable: true,
  queueAgents: [],
  runners: [],
  ...pool,
});

/** A ready runner without pods, as the dashboard receives it. */
export const dashboardRunner = (
  id: string,
  runner: Partial<DashboardRunner> = {},
): DashboardRunner => ({ ...snapshotRunner(id), pods: [], ...runner });

/** A running pod whose runner has not reported, as the dashboard receives it. */
export const dashboardPod = (
  id: string,
  pod: Partial<DashboardPod> = {},
): DashboardPod => ({
  ...snapshotPod(id),
  containers: [],
  reported: null,
  ...pod,
});

/** Totals of one pool whose only runner is idle and uses half of its limits. */
export const fleetTotals = (
  totals: Partial<FleetResponse["totals"]> = {},
): FleetResponse["totals"] => ({
  desiredRunners: 1,
  inFlightRunners: 1,
  observedRunners: 1,
  observedPools: 1,
  totalPools: 1,
  readyPods: 1,
  connectedAgents: 1,
  busyAgents: 0,
  idleAgents: 1,
  pausedAgents: 0,
  startingRunners: 0,
  drainingRunners: 0,
  unregisteredPods: 0,
  totalRestarts: 0,
  cpuCores: 1,
  cpuLimitCores: 2,
  cpuUtilizationRatio: 0.5,
  ramBytes: 1024 ** 3,
  ramLimitBytes: 2 * 1024 ** 3,
  ramUtilizationRatio: 0.5,
  egressBytesPerSecond: 0,
  ...totals,
});

/** Pool actions for a viewer who may not change power. */
export const viewerActions = {
  deleting: new Set<string>(),
  power: {
    changes: new Map(),
    gates: undefined,
    allowed: () => false,
    change: () => {},
  },
};
