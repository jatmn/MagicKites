import {
  createFleetRoutes,
  type PoolSnapshot,
} from "../../manager/fleet/routes.ts";
import type { FleetResponse } from "../fleet-model.ts";

type Options = Parameters<typeof createFleetRoutes>[0];
type Runner = NonNullable<PoolSnapshot["current"]>["runners"][number];
type Pod = Runner["pods"][number];
type Container = Pod["containers"][number];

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
