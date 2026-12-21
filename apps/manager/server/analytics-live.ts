import type { AnalyticsMetric } from "../../../packages/metrics/analytics.ts";
import type { AnalyticsSelection } from "../../../packages/control/store/analytics-scope.ts";
import type { AnalyticsValue } from "../../../packages/control/store/analytics.ts";
import { deriveSizeLabel } from "../../../packages/control/store/runner-resources.ts";
import { isBunnyReadyStatus } from "./observe.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";

export const liveAnalyticsBucket = 10_000;
const retentionMs = 12 * 60_000;
const maxPoints = retentionMs / liveAnalyticsBucket;

interface LiveRunner {
  id: string;
  region: string;
  release: string;
  size: string;
  state: string;
  busy: number | null;
  idle: number | null;
  paused: number | null;
  containers: number;
  activePods: number;
  cpu: number | null;
  ram: number | null;
  ephemeral: number | null;
  outbound: number | null;
}

interface LivePool {
  runners: LiveRunner[] | null;
}
interface LiveSample {
  at: number;
  allPools: boolean;
  pools: Map<string, LivePool>;
}

const liveResourceMetrics = new Set<AnalyticsMetric>([
  "cpuCores",
  "cpuPeak",
  "ramBytes",
  "ramPeak",
  "ephemeralStorageBytes",
  "outboundBytes",
]);

const liveGetters: Partial<
  Record<AnalyticsMetric, (runner: LiveRunner) => number | null>
> = {
  cpuCores: (runner) => runner.cpu,
  cpuPeak: (runner) => runner.cpu,
  ramBytes: (runner) => (runner.ram === null ? null : runner.ram / 1073741824),
  ramPeak: (runner) => (runner.ram === null ? null : runner.ram / 1073741824),
  ephemeralStorageBytes: (runner) =>
    runner.ephemeral === null ? null : runner.ephemeral / 1073741824,
  outboundBytes: (runner) =>
    runner.outbound === null ? null : runner.outbound / 1e9,
  activePods: (runner) => runner.activePods,
  runners: () => 1,
  running: ({ state }) => Number(state === "ready"),
  starting: ({ state }) => Number(state === "creating" || state === "starting"),
  draining: ({ state }) => Number(state === "draining" || state === "deleting"),
  busy: (runner) => runner.busy,
  idle: (runner) => runner.idle,
  paused: (runner) => runner.paused,
};

function addKnown(values: readonly (number | null)[]) {
  if (values.some((value) => value === null)) return null;
  return values.reduce<number>((sum, value) => sum + value!, 0);
}

/** A short history of observations the manager already made for Fleet. */
export class AnalyticsLive {
  readonly #samples = new Map<number, LiveSample>();

  record(pools: readonly PoolSnapshot[], now: number, allPools = false): void {
    const at = Math.floor(now / liveAnalyticsBucket) * liveAnalyticsBucket;
    const evict = () => {
      for (const key of this.#samples.keys()) {
        if (key < at - retentionMs || key > at) this.#samples.delete(key);
      }
      while (this.#samples.size > maxPoints) {
        let oldest = Infinity;
        for (const key of this.#samples.keys()) if (key < oldest) oldest = key;
        this.#samples.delete(oldest);
      }
    };
    evict();
    const frameAt = (stamp: number) => {
      const frame = this.#samples.get(stamp) ?? {
        at: stamp,
        allPools: false,
        pools: new Map(),
      };
      this.#samples.set(stamp, frame);
      return frame;
    };
    const completedFrames = new Map<number, number>();
    const bucketSeconds = liveAnalyticsBucket / 1000;
    for (const pool of pools) {
      if (!pool.current || pool.lastObservedAt === null) {
        const frame = frameAt(at);
        if (!frame.pools.has(pool.id))
          frame.pools.set(pool.id, { runners: null });
        continue;
      }
      const sampledAt =
        Math.floor(pool.lastObservedAt / liveAnalyticsBucket) *
        liveAnalyticsBucket;
      if (sampledAt < at - retentionMs || sampledAt > at) continue;
      const frame = frameAt(sampledAt);
      completedFrames.set(sampledAt, (completedFrames.get(sampledAt) ?? 0) + 1);
      const runners = pool.current.runners.map((runner): LiveRunner => {
        const activity = runner.pods.map(({ agent, agentStatusUnavailable }) =>
          agent === "unknown" ||
          agentStatusUnavailable ||
          agent?.activity === "unknown" ||
          agent?.connection === "unknown" ||
          agent?.paused === null
            ? null
            : agent?.connection === "connected"
              ? agent.activity === "busy"
                ? "busy"
                : agent.paused
                  ? "paused"
                  : "idle"
              : "offline",
        );
        const onlyRegion = new Set(runner.pods.map(({ region }) => region));
        const [region] = onlyRegion;
        return {
          id: runner.id,
          region:
            onlyRegion.size === 1
              ? region!
              : onlyRegion.size === 0
                ? (runner.plannedRegion ?? pool.region)
                : "",
          release: runner.release || runner.digest || "",
          size:
            runner.sizeLabel ??
            deriveSizeLabel(runner.resourceLimits ?? pool.resourceLimits) ??
            "Unknown",
          state: runner.state,
          busy: activity.includes(null)
            ? null
            : Number(activity.includes("busy")),
          idle: activity.includes(null)
            ? null
            : Number(activity.includes("idle") && !activity.includes("busy")),
          paused: activity.includes(null)
            ? null
            : Number(
                activity.includes("paused") &&
                  !activity.includes("busy") &&
                  !activity.includes("idle"),
              ),
          activePods: runner.pods.filter(({ status }) =>
            isBunnyReadyStatus(status),
          ).length,
          containers: runner.pods.reduce(
            (sum, pod) =>
              sum + pod.containers.filter(({ ready }) => ready).length,
            0,
          ),
          cpu: runner.pods.length
            ? addKnown(runner.pods.map(({ cpuCores }) => cpuCores))
            : null,
          ram: runner.pods.length
            ? addKnown(runner.pods.map(({ ramBytes }) => ramBytes))
            : null,
          ephemeral: runner.pods.length
            ? addKnown(runner.pods.map(({ ephemeralBytes }) => ephemeralBytes))
            : null,
          outbound: runner.pods.length
            ? addKnown(
                runner.pods.map(({ egressBytesPerSecond }) =>
                  egressBytesPerSecond === null
                    ? null
                    : egressBytesPerSecond * bucketSeconds,
                ),
              )
            : null,
        };
      });
      frame.pools.set(pool.id, { runners });
    }
    if (allPools) {
      for (const [sampledAt, count] of completedFrames) {
        if (count !== pools.length) continue;
        const frame = frameAt(sampledAt);
        frame.allPools = true;
        const expected = new Set(pools.map(({ id }) => id));
        for (const id of frame.pools.keys())
          if (!expected.has(id)) frame.pools.delete(id);
      }
      if (!pools.length) frameAt(at).allPools = true;
    }
    evict();
  }

  #matchingFrames(selection: AnalyticsSelection, from: number, to: number) {
    const matched: Array<{
      at: number;
      allPools: boolean;
      pools: [string, LivePool][];
    }> = [];
    for (const sample of this.#samples.values()) {
      if (sample.at < from || sample.at >= to) continue;
      const pools: [string, LivePool][] = [];
      for (const entry of sample.pools) {
        const [id] = entry;
        if (
          (selection.pools === "*" || selection.pools.includes(id)) &&
          (!selection.filters.pool || selection.filters.pool === id)
        ) {
          pools.push(entry);
        }
      }
      matched.push({ at: sample.at, allPools: sample.allPools, pools });
    }
    matched.sort((a, b) => a.at - b.at);
    return matched;
  }

  #coversScope(
    selection: AnalyticsSelection,
    frame: { allPools: boolean; pools: [string, LivePool][] },
  ): boolean {
    if (selection.filters.pool)
      return frame.pools.some(([id]) => id === selection.filters.pool);
    if (selection.pools === "*") return frame.allPools;
    return selection.pools.every((id) =>
      frame.pools.some(([found]) => found === id),
    );
  }

  #grouped(selection: AnalyticsSelection, pools: [string, LivePool][]) {
    const groups = new Map<string, (LiveRunner[] | null)[]>();
    const { filters, group } = selection;
    const push = (id: string, rows: LiveRunner[] | null) => {
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id)!.push(rows);
    };
    for (const [poolId, pool] of pools) {
      if (!pool.runners) {
        if (group === "fleet") push("*", null);
        if (group === "pool") push(poolId, null);
        continue;
      }
      const selected = pool.runners.filter(
        (runner) =>
          (!filters.runner || runner.id === filters.runner) &&
          (!filters.region || runner.region === filters.region) &&
          (!filters.release || runner.release === filters.release) &&
          (!filters.size || runner.size === filters.size),
      );
      if (group === "fleet" || group === "pool") {
        if (
          selected.length ||
          (!filters.runner &&
            !filters.region &&
            !filters.release &&
            !filters.size)
        )
          push(group === "fleet" ? "*" : poolId, selected);
      } else
        for (const runner of selected) {
          const id = group === "runner" ? runner.id : runner[group];
          if (id) push(id, [runner]);
        }
    }
    return groups;
  }

  /** Read multiple live metrics in one pass over matched, grouped frames. */
  readMany(
    selection: AnalyticsSelection,
    from: number,
    to: number,
    metrics: readonly AnalyticsMetric[],
  ): Partial<Record<AnalyticsMetric, AnalyticsValue[] | null>> {
    const out: Partial<Record<AnalyticsMetric, AnalyticsValue[] | null>> = {};
    const supported = metrics.filter((metric) => {
      if (!liveGetters[metric]) {
        out[metric] = null;
        return false;
      }
      return true;
    });
    if (!supported.length) return out;
    const frames = this.#matchingFrames(selection, from, to)
      .filter(
        (frame) =>
          selection.group === "pool" ||
          selection.group === "runner" ||
          this.#coversScope(selection, frame),
      )
      .map((frame) => ({
        at: frame.at,
        groups: [...this.#grouped(selection, frame.pools)],
      }));
    for (const metric of supported) {
      const valueFor = liveGetters[metric]!;
      const isResource = liveResourceMetrics.has(metric);
      const values: AnalyticsValue[] = [];
      for (const { at, groups } of frames) {
        for (const [id, runners] of groups) {
          const value = runners.includes(null)
            ? null
            : addKnown(runners.flatMap((rows) => rows!.map(valueFor)));
          const withoutRunner = runners.every((rows) => !rows?.length);
          values.push({
            id,
            at,
            value: isResource && withoutRunner ? null : value,
            samples: value === null || (isResource && withoutRunner) ? 0 : 1,
          });
        }
      }
      out[metric] = values.some(({ value }) => value !== null) ? values : null;
    }
    return out;
  }

  read(
    selection: AnalyticsSelection,
    from: number,
    to: number,
    metric: AnalyticsMetric,
  ): AnalyticsValue[] | null {
    return this.readMany(selection, from, to, [metric])[metric] ?? null;
  }

  currentContainers(selection: AnalyticsSelection, now: number): number | null {
    const frame = this.#matchingFrames(
      selection,
      now - 30_000,
      now + 1,
    ).findLast((candidate) => this.#coversScope(selection, candidate));
    if (!frame) return null;
    if (
      !frame.pools.length &&
      !selection.filters.region &&
      !selection.filters.runner &&
      !selection.filters.release &&
      !selection.filters.size
    )
      return 0;
    const grouped = this.#grouped(
      { ...selection, group: "fleet" },
      frame.pools,
    ).get("*");
    return grouped
      ? addKnown(
          grouped.map(
            (rows) =>
              rows?.reduce((sum, runner) => sum + runner.containers, 0) ?? null,
          ),
        )
      : null;
  }
}
