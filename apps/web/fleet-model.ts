import {
  bytesPerMiB, deriveRunnerSize, deriveSizeLabel, summarizeRunnerSizes,
} from "../../packages/control/store/runner-resources.ts";
import type { FleetResponse } from "../manager/fleet/routes.ts";
import { runnerCsvDiskLabels } from "./analytics-labels.ts";
import { csvCell } from "./analytics-model.ts";

export { csvCell };
export type { FleetResponse };

export type Pool = FleetResponse["pools"][number];
type Runner = NonNullable<Pool["runners"]>[number];
type Pod = Runner["pods"][number];
type Container = Pod["containers"][number];
type Agent = Exclude<Pod["agent"], "unknown" | null>;
export type Job = NonNullable<Agent["job"]>;

export type RunnerState =
  | "Queued"
  | "Creating container"
  | "Pulling image"
  | "Booting"
  | "Registering with Buildkite"
  | "Idle"
  | "Running job"
  | "Draining"
  | "Stopped"
  | "Failed"
  | "Unknown";

export type LifecycleTone = "good" | "active" | "attention" | "inactive" | "critical" | "";

export interface RunnerLifecycle {
  state: RunnerState;
  label: string;
  tone: LifecycleTone;
  detail: string | null;
  stale: boolean;
  lastSeenAt: number | null;
}

export interface LifecycleInput {
  pool: Pick<Pool, "status" | "agentsReadable" | "lastObservedAt" | "power">;
  runner: Pick<Runner, "state" | "upgradeRegistrationTimedOut">;
  pod: Pick<Pod, "id" | "status" | "agent" | "agentAmbiguous" | "agentStatusUnavailable" | "lastKnownAgent" | "containers">;
  container: Pick<Container, "id" | "name" | "status" | "ready" | "restarts" | "exitCode">;
  bunnyStaleAt?: number | null;
}

export interface ContainerRow {
  key: string;
  worker: string;
  pool: Pool;
  runner: Runner;
  pod: Pod;
  agent: Agent | null;
  container: Container;
  state: RunnerState;
  lifecycle?: RunnerLifecycle;
}

const imagePullErrorPattern = /errimagepull|imagepullbackoff|invalidimagename|imageinspecterror|pull.*(?:fail|err)/i;
const crashLoopPattern = /crashloop/i;
const oomPattern = /\boom(?:killed)?\b/i;
const failureStatusPattern = /\b(?:fail(?:ed)?|error|evicted|unschedulable|dead|unhealthy|createcontainer(?:config)?error|runcontainererror|backoff)\b/i;
const stoppedStatusPattern = /^(?:stopped|exited|terminated|succeeded|completed|off|suspended|inactive)$/i;
const pullingStatusPattern = /pull/i;
const creatingStatusPattern = /creating|pending|scheduling|deploying|provisioning|waiting/i;
const bootingStatusPattern = /starting|booting|initializing|init|restarting/i;
const unknownStatusPattern = /^(?:unknown)?$/i;

export function formatStaleLifecycleLabel(state: RunnerState, lastSeenAt: number, now: number): string {
  const age = formatDuration(Math.max(0, now - lastSeenAt));
  return `${state}, last seen ${age} ago`;
}

function classifyFailureStatus(status: string | undefined): string | null {
  const raw = status?.trim();
  if (!raw) return null;
  if (imagePullErrorPattern.test(raw)) return `Image pull failed (${raw})`;
  if (crashLoopPattern.test(raw)) return raw;
  if (oomPattern.test(raw)) return `Out of memory (${raw})`;
  if (failureStatusPattern.test(raw)) return raw;
  return null;
}

function describeFailure(
  runner: Pick<Runner, "state" | "upgradeRegistrationTimedOut">,
  pod: Pick<Pod, "status" | "containers">,
  container: Pick<Container, "id" | "name" | "status" | "ready" | "exitCode">,
): string | null {
  if (runner.upgradeRegistrationTimedOut) return "Buildkite registration timed out";
  if (runner.state === "deleted" || runner.state === "stopped") return null;
  const containerFailure = classifyFailureStatus(container.status);
  if (containerFailure) return containerFailure;
  const podFailure = classifyFailureStatus(pod.status);
  if (podFailure) return podFailure;
  if (!container.ready && container.exitCode !== null && container.exitCode !== 0) {
    return container.exitCode === 137
      ? "Exited with code 137 (OOM killed)"
      : `Exited with code ${container.exitCode}`;
  }
  for (const sibling of pod.containers) {
    if (sibling.id === container.id && sibling.name === container.name) continue;
    const siblingFailure = classifyFailureStatus(sibling.status);
    if (siblingFailure) return `Container ${sibling.name}: ${siblingFailure}`;
    if (!sibling.ready && sibling.exitCode !== null && sibling.exitCode !== 0) {
      return `Container ${sibling.name}: exited with code ${sibling.exitCode}`;
    }
  }
  return null;
}

function stoppedStatus(podStatus: string, containerStatus: string | undefined): string | null {
  const containerRaw = containerStatus?.trim();
  if (containerRaw && stoppedStatusPattern.test(containerRaw)) return containerRaw;
  const podRaw = podStatus.trim();
  if (podRaw && stoppedStatusPattern.test(podRaw)) return podRaw;
  return null;
}

export function describeRunnerLifecycle(input: LifecycleInput, now = Date.now()): RunnerLifecycle {
  const { pool, runner, pod, container } = input;
  const bunnyStaleAt = input.bunnyStaleAt ?? null;
  const liveAgent = pod.agent && pod.agent !== "unknown" ? pod.agent : null;
  const useStaleAgent = pod.lastKnownAgent != null && (
    pod.agent === "unknown" ||
    (liveAgent !== null && pod.agentStatusUnavailable === true && liveAgent.activity === "unknown")
  );
  const effectiveAgent = useStaleAgent ? pod.lastKnownAgent!.agent : liveAgent;
  const agentStaleAt = useStaleAgent ? pod.lastKnownAgent!.observedAt : null;

  let state: RunnerState;
  let tone: LifecycleTone;
  let detail: string | null = null;

  const failure = describeFailure(runner, pod, container);
  const cleanStop = stoppedStatus(pod.status, container.status);
  const combinedStatus = container.status?.trim() || pod.status.trim();

  if (failure) {
    state = "Failed";
    tone = "critical";
    detail = failure;
  } else if (runner.state === "draining") {
    state = "Draining";
    tone = "attention";
    if (effectiveAgent?.activity === "busy" || effectiveAgent?.job) detail = "Finishing current job";
    else if (effectiveAgent?.paused) detail = "Agent paused";
    else if (pod.agentAmbiguous) detail = "Multiple registrations claim this pod";
    else if (pod.agentStatusUnavailable && !agentStaleAt) detail = "Buildkite status unavailable";
    else if (pod.agent === "unknown" && !effectiveAgent) detail = "Agent registration unknown";
  } else if (effectiveAgent?.connection === "connected" && effectiveAgent.paused === true) {
    state = "Draining";
    tone = "attention";
    detail = effectiveAgent.activity === "busy" || effectiveAgent.job
      ? "Agent paused · finishing current job"
      : "Agent paused";
  } else if (runner.state === "deleted" || runner.state === "stopped" || runner.state === "orphaned") {
    state = "Stopped";
    tone = "inactive";
    detail = runner.state === "orphaned" ? "Orphaned runner" : null;
  } else if (runner.state === "deleting") {
    state = "Stopped";
    tone = "inactive";
    detail = "Deleting container";
  } else if (cleanStop) {
    state = "Stopped";
    tone = "inactive";
    detail = cleanStop;
  } else if (pool.power?.off === true && !pod.id && !effectiveAgent) {
    state = "Stopped";
    tone = "inactive";
    detail = "Pool powered off";
  } else if (effectiveAgent?.connection === "connected") {
    const unreadySibling = pod.containers.find(
      (sibling) => (sibling.id !== container.id || sibling.name !== container.name) && !sibling.ready,
    );
    if (runner.state === "ready" && unreadySibling) {
      state = "Failed";
      tone = "critical";
      detail = `Container ${unreadySibling.name} is not ready${unreadySibling.status ? ` (${unreadySibling.status})` : ""}`;
    } else if (effectiveAgent.activity === "busy" || effectiveAgent.job !== null) {
      state = "Running job";
      tone = "active";
      if (pod.agentStatusUnavailable && !agentStaleAt) detail = "Buildkite status unavailable";
    } else if (effectiveAgent.activity === "idle") {
      state = "Idle";
      tone = "good";
    } else {
      state = "Idle";
      tone = "attention";
      detail = pod.agentStatusUnavailable ? "Buildkite status unavailable" : null;
    }
  } else if (combinedStatus && pullingStatusPattern.test(combinedStatus)) {
    state = "Pulling image";
    tone = "active";
  } else if (combinedStatus && creatingStatusPattern.test(combinedStatus)) {
    state = "Creating container";
    tone = "active";
  } else if (combinedStatus && bootingStatusPattern.test(combinedStatus)) {
    state = "Booting";
    tone = "active";
  } else if (!pod.id && !pod.status.trim()) {
    if (runner.state === "creating") {
      state = "Queued";
      tone = "inactive";
      detail = "Waiting for Bunny container";
    } else if (runner.state === "starting") {
      state = "Creating container";
      tone = "active";
      detail = "Waiting for Bunny pod";
    } else {
      state = "Unknown";
      tone = "";
      detail = "Not yet observed by Bunny or Buildkite";
    }
  } else if (!container.ready) {
    if (unknownStatusPattern.test(combinedStatus) && runner.state !== "creating" && runner.state !== "starting") {
      state = "Unknown";
      tone = "";
    } else {
      state = "Booting";
      tone = "active";
      if (container.status && !unknownStatusPattern.test(container.status.trim())) {
        detail = container.status.trim();
      }
    }
  } else if (effectiveAgent?.connection === "offline") {
    if (runner.state === "starting" || runner.state === "creating") {
      state = "Registering with Buildkite";
      tone = "active";
      detail = "Waiting for agent connection";
    } else {
      state = "Stopped";
      tone = "attention";
      detail = "Buildkite agent offline";
    }
  } else if (pod.agentAmbiguous) {
    state = "Registering with Buildkite";
    tone = "attention";
    detail = "Multiple registrations claim this pod";
  } else if (pod.agent === "unknown" && pool.agentsReadable === false) {
    state = "Registering with Buildkite";
    tone = "attention";
    detail = "Buildkite unreachable";
  } else {
    state = "Registering with Buildkite";
    const starting = runner.state === "starting" || runner.state === "creating";
    tone = starting ? "active" : "attention";
    detail = starting ? null : "Waiting for Buildkite agent registration";
  }

  const staleAt = bunnyStaleAt !== null && agentStaleAt !== null
    ? Math.min(bunnyStaleAt, agentStaleAt)
    : (bunnyStaleAt ?? agentStaleAt);

  if (staleAt !== null) {
    const outageDetail = bunnyStaleAt !== null && agentStaleAt !== null
      ? "Bunny and Buildkite temporarily unreachable"
      : bunnyStaleAt !== null
      ? "Bunny temporarily unreachable"
      : pod.agentStatusUnavailable
      ? "Buildkite status temporarily unreachable"
      : "Buildkite temporarily unreachable";
    return {
      state,
      label: formatStaleLifecycleLabel(state, staleAt, now),
      tone: tone === "critical" ? "critical" : "attention",
      detail: detail ?? outageDetail,
      stale: true,
      lastSeenAt: staleAt,
    };
  }

  return {
    state,
    label: state,
    tone,
    detail,
    stale: false,
    lastSeenAt: null,
  };
}

export function resolveRowLifecycle(row: ContainerRow, now = Date.now()): RunnerLifecycle {
  if (row.lifecycle) return row.lifecycle;
  const bunnyStaleAt = row.pool.runners === null && row.pool.lastObservedAt !== null ? row.pool.lastObservedAt : null;
  return describeRunnerLifecycle({
    pool: row.pool, runner: row.runner, pod: row.pod, container: row.container, bunnyStaleAt,
  }, now);
}

export function displayAgent(row: ContainerRow): Agent | null {
  if (row.agent) return row.agent;
  return resolveRowLifecycle(row).stale ? row.pod.lastKnownAgent?.agent ?? null : null;
}

export function containerRows(pools: readonly Pool[], now = Date.now()): ContainerRow[] {
  return pools.flatMap((pool) => {
    const isBunnyStale = pool.runners === null && (pool.lastKnownRunners?.length ?? 0) > 0 && pool.lastObservedAt !== null;
    const runners = pool.runners ?? (isBunnyStale ? pool.lastKnownRunners! : []);
    const bunnyStaleAt = isBunnyStale ? pool.lastObservedAt : null;
    return runners.flatMap((runner) => {
      if (runner.pods.length === 0) {
        const pod: Pod = {
          id: "",
          region: pool.region,
          firstSeenAt: null,
          status: "",
          containers: [],
          agent: null,
          cpuCores: null,
          cpuLimitCores: null,
          ramBytes: null,
          ramLimitBytes: null,
          ephemeralBytes: null,
          ephemeralLimitBytes: null,
          egressBytesPerSecond: null,
          reported: null,
        };
        const container: Container = { id: "", name: "runner", ready: false, restarts: null, exitCode: null };
        const lifecycle = describeRunnerLifecycle({ pool, runner, pod, container, bunnyStaleAt }, now);
        return [{
          key: `${pool.id}\0${runner.id}\0\0`,
          worker: runner.name,
          state: lifecycle.state,
          lifecycle,
          pool, runner, pod, agent: null, container,
        }];
      }
      return runner.pods.flatMap((pod) => {
        const agent = pod.agent === "unknown" ? null : pod.agent;
        const containers = pod.containers.length > 0
          ? pod.containers
          : [{ id: "", name: "runner", ...(pod.status ? { status: pod.status } : {}), ready: false, restarts: null, exitCode: null }];
        return containers.map((container) => {
          const lifecycle = describeRunnerLifecycle({ pool, runner, pod, container, bunnyStaleAt }, now);
          const shownAgent = agent ?? (lifecycle.stale ? pod.lastKnownAgent?.agent ?? null : null);
          return {
            key: `${pool.id}\0${runner.id}\0${pod.id}\0${container.id}`,
            worker: shownAgent?.name ?? runner.name,
            state: lifecycle.state,
            lifecycle,
            pool, runner, pod, agent, container,
          };
        });
      });
    });
  });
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

export function runnerSizeLabel(row: Pick<ContainerRow, "runner" | "pool">): string {
  return row.runner.sizeLabel ?? deriveSizeLabel(row.runner.resourceLimits ?? row.pool.resourceLimits) ?? "Default";
}

export function runnerConfiguredLimits(row: Pick<ContainerRow, "runner" | "pool">): {
  cpuCores: number | null;
  ramBytes: number | null;
} {
  const cpuMillis = row.runner.resourceLimits?.cpuMillis ?? row.pool.resourceLimits?.cpuMillis;
  const memoryMiB = row.runner.resourceLimits?.memoryMiB ?? row.pool.resourceLimits?.memoryMiB;
  return {
    cpuCores: cpuMillis !== undefined ? cpuMillis / 1_000 : null,
    ramBytes: memoryMiB !== undefined ? memoryMiB * bytesPerMiB : null,
  };
}

export function summarizeFleetSizes(pools: readonly Pool[]) {
  const labels: Array<string | null | undefined> = [];
  for (const pool of pools) {
    for (const runner of pool.runners ?? []) {
      labels.push(runner.sizeLabel ?? deriveSizeLabel(runner.resourceLimits ?? pool.resourceLimits));
    }
  }
  return summarizeRunnerSizes(labels);
}

export function poolOverview(pool: Pool) {
  const runners = pool.runners ?? [];
  const pods = runners.flatMap((runner) => runner.pods);
  const represented = new Set(pods.flatMap(({ agent, containers }) =>
    agent && agent !== "unknown" && containers.length ? [agent.id] : []));
  const configuredCpuPerPod: Array<number | null> = [];
  const configuredRamPerPod: Array<number | null> = [];
  for (const runner of runners) {
    const cpuMillis = runner.resourceLimits?.cpuMillis ?? pool.resourceLimits?.cpuMillis;
    const memoryMiB = runner.resourceLimits?.memoryMiB ?? pool.resourceLimits?.memoryMiB;
    for (let i = 0; i < runner.pods.length; i++) {
      configuredCpuPerPod.push(cpuMillis !== undefined ? cpuMillis / 1_000 : null);
      configuredRamPerPod.push(memoryMiB !== undefined ? memoryMiB * bytesPerMiB : null);
    }
  }
  const cpuCores = sumReadings(pods.map((pod) => pod.cpuCores));
  // Pool CPU and memory bars always measure against configured limits, never provider pod maximums.
  const cpuLimitCores = sumReadings(configuredCpuPerPod);
  const ramBytes = sumReadings(pods.map((pod) => pod.ramBytes));
  const ramLimitBytes = sumReadings(configuredRamPerPod);
  const perRunnerCpuCores = pool.resourceLimits?.cpuMillis !== undefined ? pool.resourceLimits.cpuMillis / 1_000 : null;
  const perRunnerRamBytes = pool.resourceLimits?.memoryMiB !== undefined ? pool.resourceLimits.memoryMiB * bytesPerMiB : null;
  const poolDesiredCpuCores = pool.desired !== null && perRunnerCpuCores !== null ? perRunnerCpuCores * pool.desired : null;
  const poolDesiredRamBytes = pool.desired !== null && perRunnerRamBytes !== null ? perRunnerRamBytes * pool.desired : null;
  const cpuRatio = cpuCores !== null && cpuLimitCores !== null && cpuLimitCores > 0 ? cpuCores / cpuLimitCores : null;
  const ramRatio = ramBytes !== null && ramLimitBytes !== null && ramLimitBytes > 0 ? ramBytes / ramLimitBytes : null;
  const poolSize = deriveRunnerSize(pool.resourceLimits);
  const runnersBySize = summarizeRunnerSizes(
    runners.map((runner) => runner.sizeLabel ?? deriveSizeLabel(runner.resourceLimits ?? pool.resourceLimits)),
  );
  return {
    agentsWithoutContainer: pool.queueAgents?.filter((agent) => !represented.has(agent.id)) ?? [],
    cpuCores,
    cpuLimitCores,
    cpuRatio,
    ramBytes,
    ramLimitBytes,
    ramRatio,
    perRunnerCpuCores,
    perRunnerRamBytes,
    poolDesiredCpuCores,
    poolDesiredRamBytes,
    poolSize,
    runnersBySize,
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
  size?: string;
  region: string;
  state: string;
  release: string;
  quickStatus?: QuickStatusFilter;
}

export interface HealthBadge {
  kind: "restarts" | "oom" | "mem-pressure" | "disk" | "cleanup" | "cpu-limit" | "ram-limit";
  label: string;
  tone: "attention" | "critical";
  title?: string;
}

export interface LimitEnforcementSummary {
  readonly status: "enforced" | "not-enforced" | "unverified";
  readonly label: "Enforced" | "Not enforced" | "Unverified";
  readonly detail: string;
  readonly tone: "good" | "attention" | "inactive";
  readonly title: string;
}

function hasConfiguredLimits(limits?: { cpuMillis?: number; memoryMiB?: number } | null): boolean {
  return Boolean(limits && (limits.cpuMillis !== undefined || limits.memoryMiB !== undefined));
}

export function runnerLimitEnforcement(row: Pick<ContainerRow, "runner" | "pod">): LimitEnforcementSummary | null {
  if (!hasConfiguredLimits(row.runner.resourceLimits)) return null;
  switch (row.pod.reported?.limitEnforcement) {
    case "cgroup-v2":
      return {
        status: "enforced",
        label: "Enforced",
        detail: "Enforced (cgroup v2)",
        tone: "good",
        title: "Enforced (cgroup v2) · Reported by runner",
      };
    case "supervisor":
      return {
        status: "enforced",
        label: "Enforced",
        detail: "Enforced (in-container supervisor)",
        tone: "good",
        title: "Enforced (in-container supervisor) · Reported by runner",
      };
    case "none":
      return {
        status: "not-enforced",
        label: "Not enforced",
        detail: "Not enforced (pod maximum applies)",
        tone: "attention",
        title: "Not enforced (pod maximum applies) · Reported by runner",
      };
    default:
      return {
        status: "unverified",
        label: "Unverified",
        detail: "Unverified (no telemetry yet)",
        tone: "inactive",
        title: "Runner has not reported limit enforcement yet",
      };
  }
}

export function poolLimitEnforcement(pool: Pick<Pool, "resourceLimits" | "runners">): LimitEnforcementSummary | null {
  const poolHasLimits = hasConfiguredLimits(pool.resourceLimits);
  const runners = pool.runners ?? [];
  const limitedRunners = runners.filter((runner) => hasConfiguredLimits(runner.resourceLimits) || poolHasLimits);
  if (!poolHasLimits && limitedRunners.length === 0) return null;
  if (limitedRunners.length === 0) {
    return {
      status: "unverified",
      label: "Unverified",
      detail: "Unverified (no active runners)",
      tone: "inactive",
      title: "No active runners have reported limit enforcement yet",
    };
  }
  let hasNone = false;
  let hasUnreported = false;
  let hasCgroup = false;
  let hasSupervisor = false;
  for (const runner of limitedRunners) {
    const modes = runner.pods
      .map((pod) => pod.reported?.limitEnforcement)
      .filter((mode): mode is "cgroup-v2" | "supervisor" | "none" => mode !== undefined);
    if (modes.includes("none")) {
      hasNone = true;
    } else if (modes.length === 0) {
      hasUnreported = true;
    } else {
      if (modes.includes("cgroup-v2")) hasCgroup = true;
      if (modes.includes("supervisor")) hasSupervisor = true;
    }
  }
  if (hasNone) {
    return {
      status: "not-enforced",
      label: "Not enforced",
      detail: "Not enforced (pod maximum applies)",
      tone: "attention",
      title: "Not enforced (pod maximum applies) on one or more runners · Reported by runner",
    };
  }
  if (hasUnreported) {
    return {
      status: "unverified",
      label: "Unverified",
      detail: "Unverified (awaiting runner telemetry)",
      tone: "inactive",
      title: "One or more runners have not reported limit enforcement yet",
    };
  }
  const mechanism = hasCgroup && hasSupervisor
    ? "cgroup v2 and in-container supervisor"
    : hasCgroup ? "cgroup v2" : "in-container supervisor";
  return {
    status: "enforced",
    label: "Enforced",
    detail: `Enforced (${mechanism})`,
    tone: "good",
    title: `Enforced (${mechanism}) · Reported by runner`,
  };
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
    if (ratio >= 0.9) {
      badges.push({
        kind: "disk",
        label: "Disk ≥90%",
        tone: "critical",
        title: `Ephemeral disk ${Math.round(ratio * 100)}% used`,
      });
    } else if (ratio >= 0.8) {
      badges.push({
        kind: "disk",
        label: "Disk ≥80%",
        tone: "attention",
        title: `Ephemeral disk ${Math.round(ratio * 100)}% used`,
      });
    }
  }
  const configured = runnerConfiguredLimits(row);
  if (row.pod.cpuCores !== null && configured.cpuCores !== null && configured.cpuCores > 0) {
    const ratio = row.pod.cpuCores / configured.cpuCores;
    if (ratio > 0.9) {
      badges.push({
        kind: "cpu-limit",
        label: ratio > 1 ? "CPU >100%" : "CPU >90%",
        tone: ratio > 1 ? "critical" : "attention",
        title: `CPU usage at ${Math.round(ratio * 100)}% of configured limit`,
      });
    }
  }
  if (row.pod.ramBytes !== null && configured.ramBytes !== null && configured.ramBytes > 0) {
    const ratio = row.pod.ramBytes / configured.ramBytes;
    if (ratio > 0.9) {
      badges.push({
        kind: "ram-limit",
        label: ratio > 1 ? "Memory >100%" : "Memory >90%",
        tone: ratio > 1 ? "critical" : "attention",
        title: `Memory usage at ${Math.round(ratio * 100)}% of configured limit`,
      });
    }
  }
  if (row.pod.reported?.cleanupOutcome === "failed") {
    badges.push({
      kind: "cleanup",
      label: "Cleanup failed",
      tone: "attention",
      title: "Post-job disk cleanup failed · Reported by runner",
    });
  }
  return badges;
}

export function rowNeedsAttention(row: ContainerRow): boolean {
  const lifecycle = resolveRowLifecycle(row);
  return lifecycle.state === "Failed" || lifecycle.state === "Unknown" || lifecycle.stale ||
    (lifecycle.state === "Registering with Buildkite" && row.runner.state !== "starting" && row.runner.state !== "creating") ||
    (lifecycle.state === "Stopped" && lifecycle.tone === "attention") ||
    (row.pod.id !== "" && !row.container.ready &&
      lifecycle.state !== "Stopped" && lifecycle.state !== "Creating container" &&
      lifecycle.state !== "Pulling image" && lifecycle.state !== "Booting") ||
    Boolean(row.pod.agentStatusUnavailable || row.pod.agentAmbiguous) ||
    rowHealthBadges(row).length > 0;
}

export function matchesQuickStatus(row: ContainerRow, quickStatus: QuickStatusFilter | undefined): boolean {
  switch (quickStatus) {
    case "busy": return row.state === "Running job";
    case "idle": return row.state === "Idle";
    case "draining": return row.state === "Draining";
    case "attention": return rowNeedsAttention(row);
    default: return true;
  }
}

export function matchesSearch(row: ContainerRow, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const shownAgent = displayAgent(row);
  return row.worker.toLowerCase().includes(query) ||
    (shownAgent?.job?.label ?? "").toLowerCase().includes(query) ||
    row.pod.id.toLowerCase().includes(query) ||
    row.runner.id.toLowerCase().includes(query) ||
    row.pool.name.toLowerCase().includes(query) ||
    runnerSizeLabel(row).toLowerCase().includes(query) ||
    row.runner.release.toLowerCase().includes(query);
}

export type SortField = "worker" | "size" | "state" | "cpu" | "ram" | "release";
export type SortDirection = "ascending" | "descending";

const sortValues: Record<SortField, (row: ContainerRow) => number | string | null> = {
  worker: (row) => row.worker,
  size: (row) => runnerSizeLabel(row),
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
    (!filters.size || runnerSizeLabel(row) === filters.size) &&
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
    (!filters.size || runnerSizeLabel(row) === filters.size) &&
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
  const aLife = resolveRowLifecycle(a);
  const bLife = resolveRowLifecycle(b);
  return a.key === b.key &&
    a.worker === b.worker &&
    a.state === b.state &&
    aLife.state === bLife.state &&
    aLife.tone === bLife.tone &&
    aLife.detail === bLife.detail &&
    aLife.stale === bLife.stale &&
    aLife.lastSeenAt === bLife.lastSeenAt &&
    a.pool.id === b.pool.id &&
    a.pool.name === b.pool.name &&
    a.pool.status === b.pool.status &&
    a.pool.agentsReadable === b.pool.agentsReadable &&
    a.pool.lastObservedAt === b.pool.lastObservedAt &&
    a.pool.podCeiling.cpuMillis === b.pool.podCeiling.cpuMillis &&
    a.pool.podCeiling.memoryBytes === b.pool.podCeiling.memoryBytes &&
    a.runner.state === b.runner.state &&
    a.runner.upgradeRegistrationTimedOut === b.runner.upgradeRegistrationTimedOut &&
    a.runner.release === b.runner.release &&
    a.runner.sizeLabel === b.runner.sizeLabel &&
    a.runner.resourceLimits?.cpuMillis === b.runner.resourceLimits?.cpuMillis &&
    a.runner.resourceLimits?.memoryMiB === b.runner.resourceLimits?.memoryMiB &&
    a.pool.resourceLimits?.cpuMillis === b.pool.resourceLimits?.cpuMillis &&
    a.pool.resourceLimits?.memoryMiB === b.pool.resourceLimits?.memoryMiB &&
    a.pod.id === b.pod.id &&
    a.pod.status === b.pod.status &&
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
    a.pod.lastKnownAgent?.observedAt === b.pod.lastKnownAgent?.observedAt &&
    a.pod.lastKnownAgent?.agent.connection === b.pod.lastKnownAgent?.agent.connection &&
    a.pod.lastKnownAgent?.agent.activity === b.pod.lastKnownAgent?.agent.activity &&
    a.pod.lastKnownAgent?.agent.paused === b.pod.lastKnownAgent?.agent.paused &&
    a.pod.lastKnownAgent?.agent.job?.id === b.pod.lastKnownAgent?.agent.job?.id &&
    a.pod.containers.length === b.pod.containers.length &&
    a.pod.containers.every((c, i) => {
      const other = b.pod.containers[i];
      return other !== undefined && c.id === other.id && c.name === other.name &&
        c.ready === other.ready && c.status === other.status && c.restarts === other.restarts && c.exitCode === other.exitCode;
    }) &&
    a.container.name === b.container.name &&
    a.container.ready === b.container.ready &&
    a.container.status === b.container.status &&
    a.container.restarts === b.container.restarts &&
    a.container.exitCode === b.container.exitCode &&
    a.agent?.activity === b.agent?.activity &&
    a.agent?.job?.id === b.agent?.job?.id &&
    a.agent?.job?.label === b.agent?.job?.label &&
    a.agent?.job?.startedAt === b.agent?.job?.startedAt &&
    a.agent?.job?.webUrl === b.agent?.job?.webUrl &&
    a.pod.reported?.oomKills === b.pod.reported?.oomKills &&
    a.pod.reported?.memoryPressure === b.pod.reported?.memoryPressure &&
    a.pod.reported?.limitEnforcement === b.pod.reported?.limitEnforcement &&
    a.pod.reported?.cleanupOutcome === b.pod.reported?.cleanupOutcome &&
    a.pod.reported?.postCleanupBytes === b.pod.reported?.postCleanupBytes &&
    a.pod.reported?.ephemeralUsedBytes === b.pod.reported?.ephemeralUsedBytes;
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
    "Worker", "Pool", "Pool ID", "Size", "Region", "State", "Job", "Job Started",
    "Pod ID", "Runner ID", "Release", "CPU Cores", "CPU Limit", "RAM Bytes", "RAM Limit",
    "Restarts", "OOM Kills", "Memory Pressure %", runnerCsvDiskLabels.tempDiskUsed, runnerCsvDiskLabels.tempDiskLimit,
  ];
  const lines = [header.join(",")];
  for (const row of rows) {
    const configured = runnerConfiguredLimits(row);
    lines.push([
      row.worker,
      row.pool.name,
      row.pool.id,
      runnerSizeLabel(row),
      row.pod.region,
      row.state,
      row.agent?.job?.label ?? "",
      row.agent?.job?.startedAt ? new Date(row.agent.job.startedAt).toISOString() : "",
      row.pod.id,
      row.runner.id,
      row.runner.release,
      row.pod.cpuCores,
      configured.cpuCores,
      row.pod.ramBytes,
      configured.ramBytes,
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
  return JSON.stringify(rows.map((row) => {
    const configured = runnerConfiguredLimits(row);
    return {
      worker: row.worker,
      poolId: row.pool.id,
      poolName: row.pool.name,
      size: runnerSizeLabel(row),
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
      cpuLimitCores: configured.cpuCores ?? row.pod.cpuLimitCores,
      configuredCpuLimitCores: configured.cpuCores,
      ramBytes: row.pod.ramBytes,
      ramLimitBytes: configured.ramBytes ?? row.pod.ramLimitBytes,
      configuredRamLimitBytes: configured.ramBytes,
      ephemeralBytes: row.pod.ephemeralBytes,
      ephemeralLimitBytes: row.pod.ephemeralLimitBytes,
      restarts: row.container.restarts,
      reported: row.pod.reported ? {
        oomKills: row.pod.reported.oomKills,
        memoryPressure: row.pod.reported.memoryPressure,
      } : null,
    };
  }), null, 2);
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

export interface FleetLoadErrorInfo {
  readonly kind: "http" | "timeout" | "network" | "parse" | "render";
  readonly target: "session" | "fleet";
  readonly status?: number;
  readonly reason?: string;
  readonly hasExistingFleet: boolean;
  readonly retryAfterSeconds?: number;
}

export interface FleetNotice {
  readonly message: string;
  readonly tone: "warning" | "loading" | "error";
  readonly retry: boolean;
}

/** Map a session or fleet load failure into plain-language banner copy without exposing raw backend errors. */
export function describeFleetLoadError(info: FleetLoadErrorInfo): FleetNotice {
  if (info.kind === "parse" || info.kind === "render") {
    return {
      message: "The dashboard could not read or display the manager’s response. Reload the page or click Refresh to try again.",
      tone: "error",
      retry: false,
    };
  }
  if (info.kind === "timeout") {
    if (info.target === "session") {
      return { message: "Checking your session timed out. Retrying…", tone: "warning", retry: true };
    }
    return {
      message: info.hasExistingFleet
        ? "Live refresh timed out — showing last known fleet state. Use Refresh to retry."
        : "The manager did not answer in time. Retrying…",
      tone: "warning",
      retry: true,
    };
  }
  if (info.kind === "network") {
    if (info.target === "session") {
      return { message: "Could not reach the manager to verify your session. Retrying…", tone: "warning", retry: true };
    }
    return {
      message: info.hasExistingFleet
        ? "Could not reach the manager — showing last known fleet state. Use Refresh to retry."
        : "Could not reach the manager. Retrying…",
      tone: "warning",
      retry: true,
    };
  }

  // HTTP error responses (structured 503 reasons or other non-ok status codes).
  switch (info.reason) {
    case "store-timeout":
      return {
        message: info.hasExistingFleet
          ? "Live refresh failed — the manager's database did not answer in time. Showing last known fleet state."
          : "The manager's database did not answer in time. Retrying…",
        tone: "warning",
        retry: true,
      };
    case "store-unavailable":
      return {
        message: info.hasExistingFleet
          ? "Live refresh failed — the manager's database is temporarily unavailable. Showing last known fleet state."
          : "The manager's database is temporarily unavailable. Retrying…",
        tone: "warning",
        retry: true,
      };
    case "provider-auth":
      return {
        message: "A provider API token was rejected. Check the manager's Bunny and Buildkite credentials.",
        tone: "error",
        retry: true,
      };
    case "rate-limited":
      return {
        message: info.hasExistingFleet
          ? "A provider API rate limit was reached — showing last known fleet state. Retrying shortly…"
          : "A provider API rate limit was reached. Retrying shortly…",
        tone: "warning",
        retry: true,
      };
    case "starting":
      return {
        message: "The manager is starting up. Retrying…",
        tone: "loading",
        retry: true,
      };
    case "budget":
      return {
        message: info.hasExistingFleet
          ? "Live refresh took too long — showing last known fleet state. Retrying…"
          : "Fleet observations are still loading. Retrying…",
        tone: "loading",
        retry: true,
      };
    case "internal":
      return {
        message: info.hasExistingFleet
          ? "Live refresh failed because the manager hit an unexpected error. Showing last known fleet state."
          : "Fleet could not load because the manager hit an unexpected error. Use Refresh to retry.",
        tone: "error",
        retry: true,
      };
    default:
      break;
  }

  if (info.target === "session") {
    return {
      message: "The session is temporarily unavailable. Use Refresh to retry.",
      tone: "warning",
      retry: true,
    };
  }
  if (info.status === 503 && !info.hasExistingFleet) {
    return {
      message: "Fleet observations are still loading. Retrying…",
      tone: "loading",
      retry: true,
    };
  }
  if (info.hasExistingFleet) {
    return {
      message: "Live refresh failed — showing last known fleet state. Use Refresh to retry.",
      tone: "warning",
      retry: true,
    };
  }
  return {
    message: info.status
      ? `The manager returned an error (HTTP ${info.status}). Use Refresh to retry.`
      : "Fleet observations are temporarily unavailable. Use Refresh to retry.",
    tone: "error",
    retry: true,
  };
}

export function describeProviderAuthIssue(issue: { provider: "bunny" | "buildkite"; status: 401 | 403 }): string {
  const provider = issue.provider === "bunny" ? "Bunny" : "Buildkite";
  return issue.status === 401
    ? `${provider} API token rejected (HTTP 401)`
    : `${provider} API permission denied (HTTP 403)`;
}

export function describeFleetAuthNotice(pools: readonly Pool[]): string | null {
  const labels = new Set<string>();
  for (const pool of pools) {
    for (const issue of pool.providerAuthErrors ?? []) {
      labels.add(describeProviderAuthIssue(issue));
    }
  }
  if (labels.size === 0) return null;
  return `${[...labels].join(" · ")}. Check the manager's configured credentials.`;
}
