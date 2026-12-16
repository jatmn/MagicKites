/** Hash sorted IDs so the confirmation binds to the runner set regardless of order. */
export async function runnerSetDigest(
  runnerIds: readonly string[],
): Promise<string> {
  const encoded = new TextEncoder().encode(
    JSON.stringify([...runnerIds].sort()),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export interface MaintenancePreviewPool {
  readonly id: string;
  readonly runners:
    readonly { readonly id: string; readonly state: string }[] | null;
}

export interface MaintenancePreviewRow {
  readonly runner: { readonly id: string; readonly state: string };
  readonly state: string;
  readonly agent: {
    readonly job: { readonly id: string; readonly label: string } | null;
  } | null;
}

export interface MaintenanceImpactSummary {
  poolsCount: number;
  poolsWithRunners: number;
  totalRunners: number;
  busyRunners: number;
  idleRunners: number;
  drainingRunners: number;
  pausedRunners: number;
  otherRunners: number;
  /** Estimated number of jobs currently running that will be allowed to finish during drain/pause. */
  runningJobs: number;
}

/** Quantify the blast radius of a fleet-wide maintenance action before confirmation. */
export function summarizeMaintenanceImpact(
  pools: readonly MaintenancePreviewPool[],
  rows: readonly MaintenancePreviewRow[],
): MaintenanceImpactSummary {
  const rowsByRunner = new Map<string, MaintenancePreviewRow[]>();
  for (const row of rows) {
    const list = rowsByRunner.get(row.runner.id) ?? [];
    list.push(row);
    rowsByRunner.set(row.runner.id, list);
  }

  let poolsWithRunners = 0;
  let totalRunners = 0;
  let busyRunners = 0;
  let idleRunners = 0;
  let drainingRunners = 0;
  let pausedRunners = 0;
  let otherRunners = 0;
  const seenJobIds = new Set<string>();
  let unattributedBusyRunners = 0;

  for (const pool of pools) {
    const runners = pool.runners ?? [];
    if (runners.length > 0) poolsWithRunners++;
    for (const runner of runners) {
      totalRunners++;
      const runnerRows = rowsByRunner.get(runner.id) ?? [];
      let runnerHasJobId = false;
      for (const row of runnerRows) {
        if (row.agent?.job?.id) {
          seenJobIds.add(row.agent.job.id);
          runnerHasJobId = true;
        }
      }
      const isDraining =
        runner.state === "draining" ||
        runnerRows.some((row) => row.state === "Draining");
      const isBusy = runnerRows.some(
        (row) =>
          row.state === "Busy" ||
          row.state === "Running job" ||
          Boolean(row.agent?.job),
      );
      if (isDraining) {
        drainingRunners++;
        if (isBusy && !runnerHasJobId) unattributedBusyRunners++;
      } else if (isBusy) {
        busyRunners++;
        if (!runnerHasJobId) unattributedBusyRunners++;
      } else if (runnerRows.some((row) => row.state === "Paused")) {
        pausedRunners++;
      } else if (
        runnerRows.some(
          (row) => row.state === "Idle" || row.state === "Connected",
        )
      ) {
        idleRunners++;
      } else {
        otherRunners++;
      }
    }
  }

  return {
    poolsCount: pools.length,
    poolsWithRunners,
    totalRunners,
    busyRunners,
    idleRunners,
    drainingRunners,
    pausedRunners,
    otherRunners,
    runningJobs: seenJobIds.size + unattributedBusyRunners,
  };
}
