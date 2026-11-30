import type { AnalyticsMetric } from "../../../packages/metrics/analytics.ts";
import type { AnalyticsSelection } from "../../../packages/control/store/analytics-scope.ts";
import type { AnalyticsValue } from "../../../packages/control/store/analytics.ts";
import { isBunnyReadyStatus } from "./observe.ts";
import type { PoolSnapshot } from "../fleet/routes.ts";

export const liveAnalyticsBucket = 10_000;
const retentionMs = 12 * 60_000;
const maxPoints = retentionMs / liveAnalyticsBucket;

interface LiveRunner {
  id: string;
  region: string;
  release: string;
  state: string;
  busy: number | null;
  idle: number | null;
  paused: number | null;
  containers: number;
  activePods: number;
  cpu: number | null;
  ram: number | null;
  ephemeral: number | null;
}

interface LivePool { runners: LiveRunner[] | null }
interface LiveSample { at: number; allPools: boolean; pools: Map<string, LivePool> }

function addKnown(values: readonly (number | null)[]) {
  if (values.some((value) => value === null)) return null;
  return values.reduce<number>((sum, value) => sum + value!, 0);
}

/** A short history of observations the manager already made for Fleet. */
export class AnalyticsLive {
  readonly #samples = new Map<number, LiveSample>();

  record(pools: readonly PoolSnapshot[], now: number, allPools = false): void {
    const at = Math.floor(now / liveAnalyticsBucket) * liveAnalyticsBucket;
    for (const key of this.#samples.keys()) {
      if (key < at - retentionMs || key > at) this.#samples.delete(key);
    }
    if (this.#samples.size > maxPoints) this.#samples.delete(Math.min(...this.#samples.keys()));
    const frameAt = (stamp: number) => {
      const frame = this.#samples.get(stamp) ?? { at: stamp, allPools: false, pools: new Map() };
      this.#samples.set(stamp, frame);
      return frame;
    };
    const completedFrames = new Map<number, number>();
    for (const pool of pools) {
      if (!pool.current || pool.lastObservedAt === null) {
        const frame = frameAt(at);
        if (!frame.pools.has(pool.id)) frame.pools.set(pool.id, { runners: null });
        continue;
      }
      const sampledAt = Math.floor(pool.lastObservedAt / liveAnalyticsBucket) * liveAnalyticsBucket;
      if (sampledAt < at - retentionMs || sampledAt > at) continue;
      const frame = frameAt(sampledAt);
      completedFrames.set(sampledAt, (completedFrames.get(sampledAt) ?? 0) + 1);
      const runners = pool.current.runners.map((runner): LiveRunner => {
        const activity = runner.pods.map(({ agent, agentStatusUnavailable }) => agent === "unknown" || agentStatusUnavailable ||
          agent?.activity === "unknown" || agent?.connection === "unknown" || agent?.paused === null ? null :
          agent?.connection === "connected" ? agent.activity === "busy" ? "busy" : agent.paused ? "paused" : "idle" : "offline");
        const onlyRegion = new Set(runner.pods.map(({ region }) => region));
        const [region] = onlyRegion;
        return {
          id: runner.id, region: onlyRegion.size === 1 ? region! : onlyRegion.size === 0 ? pool.region : "", release: runner.release || runner.digest || "",
          state: runner.state,
          busy: activity.includes(null) ? null : Number(activity.includes("busy")),
          idle: activity.includes(null) ? null : Number(activity.includes("idle") && !activity.includes("busy")),
          paused: activity.includes(null) ? null : Number(activity.includes("paused") && !activity.includes("busy") && !activity.includes("idle")),
          activePods: runner.pods.filter(({ status }) => isBunnyReadyStatus(status)).length,
          containers: runner.pods.reduce((sum, pod) => sum + pod.containers.filter(({ ready }) => ready).length, 0),
          cpu: runner.pods.length ? addKnown(runner.pods.map(({ cpuCores }) => cpuCores)) : null,
          ram: runner.pods.length ? addKnown(runner.pods.map(({ ramBytes }) => ramBytes)) : null,
          ephemeral: runner.pods.length ? addKnown(runner.pods.map(({ ephemeralBytes }) => ephemeralBytes)) : null,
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
        for (const id of frame.pools.keys()) if (!expected.has(id)) frame.pools.delete(id);
      }
      if (!pools.length) frameAt(at).allPools = true;
    }
  }

  #matchingFrames(selection: AnalyticsSelection, from: number, to: number) {
    return [...this.#samples.values()].filter(({ at }) => at >= from && at < to).sort((a, b) => a.at - b.at)
      .map(({ at, pools, allPools }) => ({ at, allPools, pools: [...pools].filter(([id]) => (
        (selection.pools === "*" || selection.pools.includes(id)) && (!selection.filters.pool || selection.filters.pool === id))
      ) }));
  }

  #coversScope(selection: AnalyticsSelection, frame: { allPools: boolean; pools: [string, LivePool][] }): boolean {
    if (selection.filters.pool) return frame.pools.some(([id]) => id === selection.filters.pool);
    if (selection.pools === "*") return frame.allPools;
    return selection.pools.every((id) => frame.pools.some(([found]) => found === id));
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
      const selected = pool.runners.filter((runner) => (!filters.runner || runner.id === filters.runner) &&
        (!filters.region || runner.region === filters.region) && (!filters.release || runner.release === filters.release));
      if (group === "fleet" || group === "pool") {
        if (selected.length || (!filters.runner && !filters.region && !filters.release)) push(group === "fleet" ? "*" : poolId, selected);
      }
      else for (const runner of selected) {
        const id = group === "runner" ? runner.id : runner[group];
        if (id) push(id, [runner]);
      }
    }
    return groups;
  }

  read(selection: AnalyticsSelection, from: number, to: number, metric: AnalyticsMetric): AnalyticsValue[] | null {
    const getter: Partial<Record<AnalyticsMetric, (runner: LiveRunner) => number | null>> = {
      cpuCores: (runner) => runner.cpu, cpuPeak: (runner) => runner.cpu,
      ramBytes: (runner) => runner.ram === null ? null : runner.ram / 1073741824,
      ramPeak: (runner) => runner.ram === null ? null : runner.ram / 1073741824,
      ephemeralStorageBytes: (runner) => runner.ephemeral === null ? null : runner.ephemeral / 1073741824,
      activePods: (runner) => runner.activePods,
      runners: () => 1, running: ({ state }) => Number(state === "ready"),
      starting: ({ state }) => Number(state === "creating" || state === "starting"),
      draining: ({ state }) => Number(state === "draining" || state === "deleting"),
      busy: (runner) => runner.busy, idle: (runner) => runner.idle, paused: (runner) => runner.paused,
    };
    const valueFor = getter[metric];
    if (!valueFor) return null;
    const values: AnalyticsValue[] = [];
    for (const frame of this.#matchingFrames(selection, from, to)) {
      if (selection.group !== "pool" && selection.group !== "runner" && !this.#coversScope(selection, frame)) continue;
      const { at, pools } = frame;
      for (const [id, runners] of this.#grouped(selection, pools)) {
        const value = runners.includes(null) ? null : addKnown(runners.flatMap((rows) => rows!.map(valueFor)));
        const withoutRunner = runners.every((rows) => !rows?.length);
        const resource = metric === "cpuCores" || metric === "cpuPeak" || metric === "ramBytes" || metric === "ramPeak" || metric === "ephemeralStorageBytes";
        values.push({ id, at, value: resource && withoutRunner ? null : value, samples: value === null || (resource && withoutRunner) ? 0 : 1 });
      }
    }
    return values.some(({ value }) => value !== null) ? values : null;
  }

  currentContainers(selection: AnalyticsSelection, now: number): number | null {
    const frame = this.#matchingFrames(selection, now - 30_000, now + 1).findLast((candidate) => this.#coversScope(selection, candidate));
    if (!frame) return null;
    if (!frame.pools.length && !selection.filters.region && !selection.filters.runner && !selection.filters.release) return 0;
    const grouped = this.#grouped({ ...selection, group: "fleet" }, frame.pools).get("*");
    return grouped ? addKnown(grouped.map((rows) => rows?.reduce((sum, runner) => sum + runner.containers, 0) ?? null)) : null;
  }
}
