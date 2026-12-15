import type { FleetResponse } from "../manager/fleet/routes.ts";

export type { FleetResponse };

export type Pool = FleetResponse["pools"][number];
type Runner = NonNullable<Pool["runners"]>[number];
type Pod = Runner["pods"][number];
type Container = Pod["containers"][number];
type Agent = Exclude<Pod["agent"], "unknown" | null>;
export type Job = NonNullable<Agent["job"]>;

export type RunnerState = "Busy" | "Idle" | "Connected" | "Paused" | "Draining" | "Offline" | "Not registered" | "Unknown";

export interface ContainerRow {
  key: string;
  worker: string;
  pool: Pool;
  runner: Runner;
  pod: Pod;
  agent: Agent | null;
  container: Container;
  state: RunnerState;
}

function runnerState(runner: Runner, pod: Pod): RunnerState {
  if (runner.state === "draining") return "Draining";
  const agent = pod.agent;
  if (agent === "unknown") return "Unknown";
  if (!agent) return "Not registered";
  if (agent.connection === "offline") return "Offline";
  if (agent.connection === "unknown") return "Unknown";
  if (agent.paused) return "Paused";
  switch (agent.activity) {
    case "busy": return "Busy";
    case "idle": return "Idle";
    default: return "Connected";
  }
}

export function containerRows(pools: readonly Pool[]): ContainerRow[] {
  return pools.flatMap((pool) => (pool.runners ?? []).flatMap((runner) => runner.pods.flatMap((pod) => {
    const agent = pod.agent === "unknown" ? null : pod.agent;
    return pod.containers.map((container) => ({
      key: `${pool.id}\0${runner.id}\0${pod.id}\0${container.id}`,
      worker: agent?.name ?? runner.name,
      state: runnerState(runner, pod),
      pool, runner, pod, agent, container,
    }));
  })));
}

export function containerStatusLabel({ ready, status }: Container): string {
  if (ready) return "Container ready";
  return status === undefined ? "Container unready" : `Container ${status}`;
}

function sumReadings(readings: readonly (number | null)[]): number | null {
  if (readings.length === 0) return null;
  let total = 0;
  for (const reading of readings) {
    if (reading === null) return null;
    total += reading;
  }
  return total;
}

export function poolOverview(pool: Pool) {
  const pods = pool.runners?.flatMap((runner) => runner.pods) ?? [];
  const represented = new Set(pods.flatMap(({ agent, containers }) =>
    agent && agent !== "unknown" && containers.length ? [agent.id] : []));
  return {
    agentsWithoutContainer: pool.queueAgents?.filter((agent) => !represented.has(agent.id)) ?? [],
    cpuCores: sumReadings(pods.map((pod) => pod.cpuCores)),
    cpuLimitCores: sumReadings(pods.map((pod) => pod.cpuLimitCores)),
    ramBytes: sumReadings(pods.map((pod) => pod.ramBytes)),
    ramLimitBytes: sumReadings(pods.map((pod) => pod.ramLimitBytes)),
  };
}

/** A meter needs both a reading and a positive reference. */
export function metricFraction(value: number | null, limit: number | null): number | null {
  if (value === null || limit === null || !Number.isFinite(value) || !Number.isFinite(limit) || value < 0 || limit <= 0) {
    return null;
  }
  return Math.min(1, value / limit);
}

export interface Filters {
  worker: string;
  pool: string;
  region: string;
  state: string;
  release: string;
}

export type SortField = "worker" | "state" | "cpu" | "ram" | "release";
export type SortDirection = "ascending" | "descending";

const sortValues: Record<SortField, (row: ContainerRow) => number | string | null> = {
  worker: (row) => row.worker,
  state: (row) => row.state,
  cpu: (row) => row.pod.cpuCores,
  ram: (row) => row.pod.ramBytes,
  release: (row) => row.runner.release,
};

const numericCollator = new Intl.Collator(undefined, { numeric: true });

function compare(first: number | string | null, second: number | string | null, direction: SortDirection): number {
  if (first === null) return second === null ? 0 : 1;
  if (second === null) return -1;
  const ascending = typeof first === "number" && typeof second === "number"
    ? first - second
    : numericCollator.compare(String(first), String(second));

  return direction === "ascending" ? ascending : -ascending;
}

export function filterContainers(row: ContainerRow, filters: Filters): boolean {
  const { worker, pool, pod, state, runner } = row;
  return worker.toLowerCase().includes(filters.worker.trim().toLowerCase()) &&
    (!filters.pool || pool.id === filters.pool) &&
    (!filters.region || pod.region === filters.region) &&
    (!filters.state || state === filters.state) &&
    (!filters.release || runner.release === filters.release);
}

export function compareContainers(a: ContainerRow, b: ContainerRow, field: SortField, direction: SortDirection): number {
  const value = sortValues[field];
  return compare(value(a), value(b), direction) || compare(a.worker, b.worker, "ascending");
}

export function selectRows(
  rows: readonly ContainerRow[], filters: Filters, field: SortField, direction: SortDirection,
): ContainerRow[] {
  const query = filters.worker.trim().toLowerCase();
  const filtered = rows.filter((row) =>
    (!query || row.worker.toLowerCase().includes(query)) &&
    (!filters.pool || row.pool.id === filters.pool) &&
    (!filters.region || row.pod.region === filters.region) &&
    (!filters.state || row.state === filters.state) &&
    (!filters.release || row.runner.release === filters.release));
  return filtered.sort((a, b) => compareContainers(a, b, field, direction));
}

const integer = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export function count(value: number | null): string {
  return value === null ? "Unknown" : integer.format(value);
}

export function cores(value: number | null): string {
  return value === null ? "Unknown" : `${decimal.format(value)} ${value === 1 ? "core" : "cores"}`;
}

export function bytes(value: number | null): string {
  if (value === null) return "Unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let scaled = value;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  return `${decimal.format(scaled)} ${units[unit]}`;
}

export function safeJobUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === "https://buildkite.com" && !url.username && !url.password
      ? url.href : null;
  } catch {
    return null;
  }
}
