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

export type QuickStatusFilter = "" | "busy" | "idle" | "draining" | "attention";

export interface Filters {
  worker: string;
  pool: string;
  region: string;
  state: string;
  release: string;
  quickStatus?: QuickStatusFilter;
}

export interface HealthBadge {
  kind: "restarts" | "oom" | "mem-pressure" | "disk";
  label: string;
  tone: "attention" | "critical";
  title?: string;
}

export function rowHealthBadges(row: ContainerRow): HealthBadge[] {
  const badges: HealthBadge[] = [];
  const restarts = row.container.restarts ?? 0;
  if (restarts > 0) {
    badges.push({
      kind: "restarts",
      label: `Restarts: ${restarts}`,
      tone: restarts >= 3 ? "critical" : "attention",
    });
  }
  const oomKills = row.pod.reported?.oomKills ?? 0;
  if (oomKills > 0) {
    badges.push({
      kind: "oom",
      label: `OOM: ${oomKills}`,
      tone: "critical",
      title: "Reported by runner",
    });
  }
  const memoryPressure = row.pod.reported?.memoryPressure ?? null;
  if (memoryPressure !== null && memoryPressure >= 50) {
    badges.push({
      kind: "mem-pressure",
      label: "Mem Pressure",
      tone: memoryPressure >= 80 ? "critical" : "attention",
      title: `Memory pressure ${memoryPressure}% (10 s) · Reported by runner`,
    });
  }
  const { ephemeralBytes, ephemeralLimitBytes } = row.pod;
  if (ephemeralBytes !== null && ephemeralLimitBytes !== null && ephemeralLimitBytes > 0) {
    const ratio = ephemeralBytes / ephemeralLimitBytes;
    if (ratio >= 0.85) {
      badges.push({
        kind: "disk",
        label: "Disk >85%",
        tone: ratio >= 0.95 ? "critical" : "attention",
        title: `Ephemeral disk ${Math.round(ratio * 100)}% used`,
      });
    }
  }
  return badges;
}

export function rowNeedsAttention(row: ContainerRow): boolean {
  return row.state === "Paused" || row.state === "Offline" || row.state === "Not registered" || row.state === "Unknown" ||
    !row.container.ready || Boolean(row.pod.agentStatusUnavailable || row.pod.agentAmbiguous) ||
    rowHealthBadges(row).length > 0;
}

export function matchesQuickStatus(row: ContainerRow, quickStatus: QuickStatusFilter | undefined): boolean {
  switch (quickStatus) {
    case "busy": return row.state === "Busy";
    case "idle": return row.state === "Idle";
    case "draining": return row.state === "Draining";
    case "attention": return rowNeedsAttention(row);
    default: return true;
  }
}

export function matchesSearch(row: ContainerRow, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  return row.worker.toLowerCase().includes(query) ||
    (row.agent?.job?.label ?? "").toLowerCase().includes(query) ||
    row.pod.id.toLowerCase().includes(query) ||
    row.runner.id.toLowerCase().includes(query) ||
    row.pool.name.toLowerCase().includes(query) ||
    row.runner.release.toLowerCase().includes(query);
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
  const { pool, pod, state, runner } = row;
  return matchesSearch(row, filters.worker) &&
    matchesQuickStatus(row, filters.quickStatus) &&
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
    (!query || matchesSearch(row, query)) &&
    matchesQuickStatus(row, filters.quickStatus) &&
    (!filters.pool || row.pool.id === filters.pool) &&
    (!filters.region || row.pod.region === filters.region) &&
    (!filters.state || row.state === filters.state) &&
    (!filters.release || row.runner.release === filters.release));
  return filtered.sort((a, b) => compareContainers(a, b, field, direction));
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const totalSeconds = Math.floor(ms / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export function sameRunnerRow(a: ContainerRow, b: ContainerRow): boolean {
  if (a === b) return true;
  return a.key === b.key &&
    a.worker === b.worker &&
    a.state === b.state &&
    a.pool.id === b.pool.id &&
    a.pool.name === b.pool.name &&
    a.pool.podCeiling.cpuMillis === b.pool.podCeiling.cpuMillis &&
    a.pool.podCeiling.memoryBytes === b.pool.podCeiling.memoryBytes &&
    a.runner.release === b.runner.release &&
    a.runner.resourceLimits?.cpuMillis === b.runner.resourceLimits?.cpuMillis &&
    a.runner.resourceLimits?.memoryMiB === b.runner.resourceLimits?.memoryMiB &&
    a.pod.id === b.pod.id &&
    a.pod.region === b.pod.region &&
    a.pod.firstSeenAt === b.pod.firstSeenAt &&
    a.pod.cpuCores === b.pod.cpuCores &&
    a.pod.cpuLimitCores === b.pod.cpuLimitCores &&
    a.pod.ramBytes === b.pod.ramBytes &&
    a.pod.ramLimitBytes === b.pod.ramLimitBytes &&
    a.pod.ephemeralBytes === b.pod.ephemeralBytes &&
    a.pod.ephemeralLimitBytes === b.pod.ephemeralLimitBytes &&
    (a.pod.agent === "unknown") === (b.pod.agent === "unknown") &&
    a.pod.agentAmbiguous === b.pod.agentAmbiguous &&
    a.pod.agentStatusUnavailable === b.pod.agentStatusUnavailable &&
    a.pod.containers.length === b.pod.containers.length &&
    a.container.name === b.container.name &&
    a.container.ready === b.container.ready &&
    a.container.status === b.container.status &&
    a.container.restarts === b.container.restarts &&
    a.agent?.activity === b.agent?.activity &&
    a.agent?.job?.id === b.agent?.job?.id &&
    a.agent?.job?.label === b.agent?.job?.label &&
    a.agent?.job?.startedAt === b.agent?.job?.startedAt &&
    a.agent?.job?.webUrl === b.agent?.job?.webUrl &&
    a.pod.reported?.oomKills === b.pod.reported?.oomKills &&
    a.pod.reported?.memoryPressure === b.pod.reported?.memoryPressure;
}

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[\s\t\r]*[=+@]/.test(text) || /^[\s\t\r]*-(?!\d+(?:\.\d+)?$)/.test(text)) {
    text = `'${text}`;
  }
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function downloadTextFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function runnersToCsv(rows: readonly ContainerRow[]): string {
  const header = [
    "Worker", "Pool", "Pool ID", "Region", "State", "Job", "Job Started",
    "Pod ID", "Runner ID", "Release", "CPU Cores", "CPU Limit", "RAM Bytes", "RAM Limit",
    "Restarts", "OOM Kills", "Memory Pressure %", "Ephemeral Bytes", "Ephemeral Limit",
  ];
  const lines = [header.join(",")];
  for (const row of rows) {
    lines.push([
      row.worker,
      row.pool.name,
      row.pool.id,
      row.pod.region,
      row.state,
      row.agent?.job?.label ?? "",
      row.agent?.job?.startedAt ? new Date(row.agent.job.startedAt).toISOString() : "",
      row.pod.id,
      row.runner.id,
      row.runner.release,
      row.pod.cpuCores,
      row.pod.cpuLimitCores,
      row.pod.ramBytes,
      row.pod.ramLimitBytes,
      row.container.restarts,
      row.pod.reported?.oomKills ?? null,
      row.pod.reported?.memoryPressure ?? null,
      row.pod.ephemeralBytes,
      row.pod.ephemeralLimitBytes,
    ].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export function runnersToJson(rows: readonly ContainerRow[]): string {
  return JSON.stringify(rows.map((row) => ({
    worker: row.worker,
    poolId: row.pool.id,
    poolName: row.pool.name,
    region: row.pod.region,
    state: row.state,
    job: row.agent?.job ? {
      id: row.agent.job.id,
      label: row.agent.job.label,
      startedAt: row.agent.job.startedAt,
      webUrl: row.agent.job.webUrl,
    } : null,
    podId: row.pod.id,
    runnerId: row.runner.id,
    release: row.runner.release,
    firstSeenAt: row.pod.firstSeenAt,
    cpuCores: row.pod.cpuCores,
    cpuLimitCores: row.pod.cpuLimitCores,
    ramBytes: row.pod.ramBytes,
    ramLimitBytes: row.pod.ramLimitBytes,
    ephemeralBytes: row.pod.ephemeralBytes,
    ephemeralLimitBytes: row.pod.ephemeralLimitBytes,
    restarts: row.container.restarts,
    reported: row.pod.reported ? {
      oomKills: row.pod.reported.oomKills,
      memoryPressure: row.pod.reported.memoryPressure,
    } : null,
  })), null, 2);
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
