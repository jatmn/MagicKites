import {
  bucketStart,
  isTimestamp,
  MAX_SERIES_POINTS,
  MINUTE_MS,
  MINUTE_RETENTION_MS,
} from "./ranges";

export const metricDefinitions = {
  cpuCores: { unit: "cores", additiveOverTime: false },
  ramBytes: { unit: "bytes", additiveOverTime: false },
  ephemeralStorageBytes: { unit: "bytes", additiveOverTime: false },
  outboundBytes: { unit: "bytes", additiveOverTime: true },
  instances: { unit: "instances", additiveOverTime: false },
  busyAgentMinutes: { unit: "agent-minutes", additiveOverTime: true },
  jobsStarted: { unit: "jobs", additiveOverTime: true },
} as const;

export type MetricName = keyof typeof metricDefinitions;
export type MinuteSource = "bunny-minute" | "buildkite-minute";

export type PodHistory = {
  podId: string;
  poolId: string;
  region: string;
  workerName: string | null;
  activeFrom: number;
  activeUntil?: number;
};

export type PodMinute = {
  podId: string;
  metric: MetricName;
  minuteStart: number;
  fetchedAt: number;
  partial: boolean;
  value: number | null;
  source: MinuteSource;
};

export type MetricScope =
  | { kind: "fleet" }
  | { kind: "pool"; poolId: string }
  | { kind: "pod"; podId: string };
export type MinuteRollupRequest = {
  metric: MetricName;
  scope: MetricScope;
  allowedPoolIds: ReadonlySet<string>;
  pods: readonly PodHistory[];
  samples: readonly PodMinute[];
  from: number;
  to: number;
  now: number;
  bucketMilliseconds: number;
};

export type MetricPoint = {
  bucketStart: number;
  bucketEnd: number;
  average: number | null;
  peak: number | null;
  total: number | null;
  closed: boolean;
  expectedPodMinutes: number;
  reportedPodMinutes: number;
  partialPodMinutes: number;
  expectedMinutes: number;
  completeMinutes: number;
  sources: MinuteSource[];
  latestFetchedAt: number | null;
};

export function cpuPercentToCores(
  percent: number,
  allocatedCores: number,
): number {
  if (
    !Number.isFinite(percent) ||
    percent < 0 ||
    !Number.isFinite(allocatedCores) ||
    allocatedCores <= 0
  ) {
    throw new RangeError(
      "CPU percentage and allocation must be valid measurements",
    );
  }
  const cores = (percent / 100) * allocatedCores;
  if (!Number.isFinite(cores))
    throw new RangeError("CPU usage exceeds the measurement range");
  return cores;
}

const SOURCE_BUILDKITE = 1;
const SOURCE_BUNNY = 2;

function sourceBit(source: MinuteSource): number {
  return source === "buildkite-minute" ? SOURCE_BUILDKITE : SOURCE_BUNNY;
}

type TrackedPod = { pod: PodHistory; first: number; until: number };
type Minute = {
  reported: number;
  partial: number;
  sum: number;
  sources: number;
  latestFetchedAt: number;
};
type Revision = { sample: PodMinute; conflicting: boolean };

function matchingPods(
  request: MinuteRollupRequest,
  first: number,
  until: number,
  observedUntil: number,
): Map<string, TrackedPod> {
  const tracked = new Map<string, TrackedPod>();
  for (const pod of request.pods) {
    if (!request.allowedPoolIds.has(pod.poolId)) continue;
    if (request.scope.kind === "pool" && request.scope.poolId !== pod.poolId)
      continue;
    if (request.scope.kind === "pod" && request.scope.podId !== pod.podId)
      continue;
    if (
      !isTimestamp(pod.activeFrom) ||
      (pod.activeUntil !== undefined &&
        (!isTimestamp(pod.activeUntil) || pod.activeUntil <= pod.activeFrom))
    ) {
      throw new RangeError("invalid pod history");
    }

    if (
      pod.activeFrom >= observedUntil ||
      (pod.activeUntil !== undefined && pod.activeUntil <= request.from)
    )
      continue;

    const firstForPod = Math.max(first, bucketStart(pod.activeFrom, MINUTE_MS));
    const untilForPod = Math.min(
      until,
      Math.ceil((pod.activeUntil ?? until) / MINUTE_MS) * MINUTE_MS,
    );
    if (firstForPod >= untilForPod) continue;
    if (tracked.has(pod.podId)) throw new RangeError("duplicate pod history");
    tracked.set(pod.podId, { pod, first: firstForPod, until: untilForPod });
  }
  return tracked;
}

function newestByPodMinute(
  request: MinuteRollupRequest,
  tracked: Map<string, TrackedPod>,
) {
  const newest = new Map<string, Map<number, Revision>>();
  const currentMinute = bucketStart(request.now, MINUTE_MS);
  for (const sample of request.samples) {
    const pod = tracked.get(sample.podId);
    if (
      !pod ||
      sample.metric !== request.metric ||
      sample.minuteStart < pod.first ||
      sample.minuteStart >= pod.until
    ) {
      continue;
    }
    const currentObservation =
      request.to >= request.now && sample.minuteStart === currentMinute;
    if (
      sample.minuteStart < request.from ||
      (sample.minuteStart + MINUTE_MS > request.to && !currentObservation)
    ) {
      continue;
    }
    if (
      !isTimestamp(sample.minuteStart) ||
      sample.minuteStart % MINUTE_MS !== 0 ||
      !isTimestamp(sample.fetchedAt) ||
      sample.fetchedAt < sample.minuteStart ||
      typeof sample.partial !== "boolean" ||
      (sample.source !== "bunny-minute" &&
        sample.source !== "buildkite-minute") ||
      (sample.value !== null &&
        (!Number.isFinite(sample.value) || sample.value < 0))
    ) {
      throw new RangeError("invalid pod minute observation");
    }
    if (sample.fetchedAt > request.now) continue;

    let podMinutes = newest.get(sample.podId);
    if (!podMinutes) {
      podMinutes = new Map();
      newest.set(sample.podId, podMinutes);
    }
    const previous = podMinutes.get(sample.minuteStart);
    if (!previous) {
      podMinutes.set(sample.minuteStart, { sample, conflicting: false });
    } else if (previous.sample.fetchedAt < sample.fetchedAt) {
      previous.sample = sample;
      previous.conflicting = false;
    } else if (
      previous.sample.fetchedAt === sample.fetchedAt &&
      (previous.sample.partial !== sample.partial ||
        previous.sample.value !== sample.value ||
        previous.sample.source !== sample.source)
    ) {
      previous.conflicting = true;
    }
  }
  return newest;
}

function sumByMinute(
  request: MinuteRollupRequest,
  tracked: Map<string, TrackedPod>,
): Map<number, Minute> {
  const minutes = new Map<number, Minute>();
  const revisions = newestByPodMinute(request, tracked);
  const sortedPodIds = Array.from(revisions.keys()).sort();
  for (let i = 0; i < sortedPodIds.length; i++) {
    for (const { sample, conflicting } of revisions
      .get(sortedPodIds[i]!)!
      .values()) {
      if (conflicting)
        throw new RangeError(
          "conflicting observations have the same latest fetch time",
        );
      let minute = minutes.get(sample.minuteStart);
      if (!minute) {
        minute = {
          reported: 0,
          partial: 0,
          sum: 0,
          sources: 0,
          latestFetchedAt: sample.fetchedAt,
        };
        minutes.set(sample.minuteStart, minute);
      }
      minute.sources |= sourceBit(sample.source);
      if (sample.fetchedAt > minute.latestFetchedAt)
        minute.latestFetchedAt = sample.fetchedAt;
      if (sample.partial || sample.fetchedAt < sample.minuteStart + MINUTE_MS) {
        minute.partial += 1;
      } else if (sample.value !== null) {
        minute.reported += 1;
        minute.sum += sample.value;
      }
    }
  }
  return minutes;
}

export function rollupMinuteSeries(request: MinuteRollupRequest): {
  pods: PodHistory[];
  points: MetricPoint[];
} {
  const { from, to, now, bucketMilliseconds } = request;
  if (
    !isTimestamp(from) ||
    !isTimestamp(to) ||
    !isTimestamp(now) ||
    from > to ||
    !Number.isSafeInteger(bucketMilliseconds) ||
    bucketMilliseconds < MINUTE_MS ||
    bucketMilliseconds % MINUTE_MS !== 0 ||
    !Object.hasOwn(metricDefinitions, request.metric)
  ) {
    throw new RangeError("invalid minute roll-up range, metric, or bucket");
  }
  if (
    request.scope.kind === "pool" &&
    !request.allowedPoolIds.has(request.scope.poolId)
  )
    return { pods: [], points: [] };
  const observedUntil = Math.min(to, now);
  if (from >= observedUntil) return { pods: [], points: [] };
  const first = bucketStart(from, MINUTE_MS);
  const until = Math.ceil(observedUntil / MINUTE_MS) * MINUTE_MS;

  const tracked = matchingPods(request, first, until, observedUntil);
  const selectedPod =
    request.scope.kind === "pod" ? tracked.get(request.scope.podId) : undefined;
  if (request.scope.kind === "pod" && !selectedPod)
    return { pods: [], points: [] };
  const visibleFrom = selectedPod?.first ?? first;
  const visibleUntil = selectedPod?.until ?? until;
  const elapsedFrom = Math.max(from, selectedPod?.pod.activeFrom ?? from);
  const elapsedUntil = Math.min(
    observedUntil,
    selectedPod?.pod.activeUntil ?? observedUntil,
  );
  const visibleStartBucket = bucketStart(visibleFrom, bucketMilliseconds);
  if (
    elapsedUntil - elapsedFrom > MINUTE_RETENTION_MS ||
    Math.ceil((visibleUntil - visibleStartBucket) / bucketMilliseconds) >
      MAX_SERIES_POINTS
  ) {
    throw new RangeError(
      "minute roll-up requires a smaller window or stored coarser metrics",
    );
  }

  const membership = new Map<number, number>();
  for (const { first, until } of tracked.values()) {
    membership.set(first, (membership.get(first) ?? 0) + 1);
    membership.set(until, (membership.get(until) ?? 0) - 1);
  }
  const readings = sumByMinute(request, tracked);
  const additive = metricDefinitions[request.metric].additiveOverTime;

  const points: MetricPoint[] = [];
  let expectedPods = 0;
  for (
    let start = visibleStartBucket;
    start < visibleUntil;
    start += bucketMilliseconds
  ) {
    const end = start + bucketMilliseconds;
    const coveredFrom = Math.max(start, visibleFrom);
    const coveredUntil = Math.min(end, visibleUntil);
    let sum = 0;
    let peak: number | null = null;
    let completeMinutes = 0;
    let expectedMinutes = 0;
    let expectedPodMinutes = 0;
    let reportedPodMinutes = 0;
    let partialPodMinutes = 0;
    let latestFetchedAt: number | null = null;
    let sourceMask = 0;

    for (let minute = coveredFrom; minute < coveredUntil; minute += MINUTE_MS) {
      expectedPods += membership.get(minute) ?? 0;
      if (!expectedPods) continue;
      const reading = readings.get(minute);
      expectedMinutes += 1;
      expectedPodMinutes += expectedPods;
      if (!reading) continue;

      reportedPodMinutes += reading.reported;
      partialPodMinutes += reading.partial;
      latestFetchedAt =
        latestFetchedAt === null
          ? reading.latestFetchedAt
          : Math.max(latestFetchedAt, reading.latestFetchedAt);
      sourceMask |= reading.sources;
      if (reading.reported !== expectedPods) continue;

      completeMinutes += 1;
      sum += reading.sum;
      peak = peak === null ? reading.sum : Math.max(peak, reading.sum);
    }
    if (!Number.isFinite(sum))
      throw new RangeError("roll-up exceeds the measurement range");
    const closed = end <= now;
    const complete =
      from <= start &&
      observedUntil >= end &&
      completeMinutes > 0 &&
      completeMinutes === expectedMinutes;
    const sources: MinuteSource[] = [];
    if (sourceMask & SOURCE_BUILDKITE) sources.push("buildkite-minute");
    if (sourceMask & SOURCE_BUNNY) sources.push("bunny-minute");
    points.push({
      bucketStart: start,
      bucketEnd: end,
      average: completeMinutes ? sum / completeMinutes : null,
      peak,
      total: additive && closed && complete ? sum : null,
      closed,
      expectedPodMinutes,
      reportedPodMinutes,
      partialPodMinutes,
      expectedMinutes,
      completeMinutes,
      sources,
      latestFetchedAt,
    });
  }
  const pods: PodHistory[] = [];
  for (const { pod } of tracked.values()) {
    pods.push({
      podId: pod.podId,
      poolId: pod.poolId,
      region: pod.region,
      workerName: pod.workerName,
      activeFrom: pod.activeFrom,
      ...(pod.activeUntil !== undefined
        ? { activeUntil: pod.activeUntil }
        : {}),
    });
  }
  return { pods, points };
}
