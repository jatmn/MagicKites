import {
  collectAnalyticsJobs,
  type AnalyticsCollection,
} from "../../../packages/control/loop/analytics.ts";
import {
  runPass,
  type LoopDependencies,
} from "../../../packages/control/loop/loop.ts";
import {
  collectMetrics,
  rollupTiers,
  type MetricsDependencies,
} from "../../../packages/control/loop/metrics.ts";
import {
  collectCostSnapshots,
  type UsageDependencies,
} from "../../../packages/control/loop/usage.ts";
import type { ProviderFailure } from "../../../packages/providers/http.ts";

const hintIntervalMs = 30_000;
const minRecheckMs = 10_000;

export interface StatisticsObservation {
  check: "getCharts" | "getSummary";
  status: "ok" | "missing-permission";
  appId?: string;
  failure?: ProviderFailure;
}

export interface ControlLoopOptions {
  loop: LoopDependencies;
  /**
   * Metric collection and tier roll-ups. They run as their own single job
   * started after a pass, so slow provider reads never delay the next pass.
   */
  metrics?: MetricsDependencies;
  /** Bunny's monthlyCost per runner app, sampled every five minutes in a background job of its own. */
  usage?: UsageDependencies;
  analytics?: AnalyticsCollection;
  /** True only while this manager holds the lease and the schema is ready. */
  holdsLease(): boolean;
  /** Called after a pass submitted an operation, so the engine starts at once. */
  onSubmitted(): void;
  /** Called when live metrics or cost collection succeeds or encounters 403 forbidden. */
  onStatisticsObservation?: (observation: StatisticsObservation) => void;
  /** Optional post-pass hook (e.g. syncing paused pool intake onto newly connected agents). */
  onPass?: () => Promise<void> | void;
  intervalMs?: number;
  log?: (event: string, detail?: Record<string, string | number>) => void;
}

/**
 * Runs one control-loop pass every 60 seconds, and at once when kicked,
 * while this manager holds the lease. A pass that overruns delays the next
 * one rather than overlapping it.
 */
export class ControlLoop {
  readonly #options: ControlLoopOptions;
  readonly #intervalMs: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: Promise<void> | null = null;
  #metricsJob: Promise<void> | null = null;
  #costJob: Promise<void> | null = null;
  #analyticsJob: Promise<void> | null = null;
  #failedMetricsPools: readonly string[] = [];
  #metricsForbiddenPools: readonly string[] = [];
  #failedCostPools: readonly string[] = [];
  #costsForbiddenPools: readonly string[] = [];
  #again = false;
  #timerAt = Infinity;
  #hint: "fresh" | "recheck" | null = null;
  #lastPass = -hintIntervalMs;
  #recheckAfter = 0;
  #lastCollection = -Infinity;
  #stopped = false;

  constructor(options: ControlLoopOptions) {
    this.#options = options;
    this.#intervalMs = options.intervalMs ?? 60_000;
  }

  start(): void {
    if (!this.#stopped && !this.#running) this.#schedule(0);
  }

  /** Share one deadline with polling. A steady stream of hints cannot postpone an earlier pass. */
  wake(): void {
    if (this.#stopped || !this.#options.holdsLease()) return;
    this.#hint = "fresh";
    if (!this.#running) this.#schedule(this.#lastPass + hintIntervalMs);
  }

  kick(): void {
    if (this.#stopped) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#schedule(0);
  }

  clearStatisticsForbidden(): void {
    this.#metricsForbiddenPools = [];
    this.#costsForbiddenPools = [];
  }

  collectionFailures(): {
    metrics: readonly string[];
    costs: readonly string[];
    metricsForbidden: readonly string[];
    costsForbidden: readonly string[];
  } {
    if (!this.#options.holdsLease())
      return {
        metrics: [],
        costs: [],
        metricsForbidden: [],
        costsForbidden: [],
      };
    return {
      metrics: this.#failedMetricsPools,
      costs: this.#failedCostPools,
      metricsForbidden: this.#metricsForbiddenPools,
      costsForbidden: this.#costsForbiddenPools,
    };
  }

  /** One pass. Exposed for tests. */
  async pass(scheduled = false): Promise<void> {
    if (!this.#options.holdsLease()) return;
    const results = await runPass(this.#options.loop);
    for (const result of results) {
      this.#options.log?.("loop-pool", {
        pool: result.poolId,
        outcome: result.outcome,
        ...(result.policyIssues
          ? { policyIssues: result.policyIssues.join(",") }
          : {}),
        ...(result.policyIssues?.includes("invalid-scaling-policy")
          ? { level: "error" }
          : {}),
        ...(result.budget ? { budget: result.budget } : {}),
        ...(result.demand
          ? { demand: result.demand.count, demandReason: result.demand.reason }
          : {}),
        ...(result.target === undefined ? {} : { target: result.target }),
      });
    }
    if (results.some(({ outcome }) => outcome === "submitted"))
      this.#options.onSubmitted();
    if (this.#options.onPass) {
      await Promise.resolve(this.#options.onPass()).catch((error: unknown) => {
        this.#options.log?.("loop-hook-error", {
          error: error instanceof Error ? error.name : "unknown",
        });
      });
    }
    // Metrics and cost sampling each run as one job at a time, outside the pass and apart from each
    // other, so a slow cost read never holds up metrics. Their writes are fenced by the lease like the pass's.
    // Extra demand passes should not multiply expensive chart reads.
    const at = this.#options.loop.now();
    if (
      scheduled &&
      at >= this.#lastCollection &&
      at - this.#lastCollection < this.#intervalMs
    )
      return;
    this.#lastCollection = at;
    const { metrics, usage, analytics } = this.#options;
    if (metrics && !this.#metricsJob && !this.#stopped) {
      this.#metricsJob = (async () => {
        const collected = await collectMetrics({
          ...metrics,
          ...(this.#options.log !== undefined
            ? { log: this.#options.log }
            : {}),
          onOutcome: (outcome) => {
            if (this.#options.holdsLease()) {
              this.#failedMetricsPools = outcome.nonForbiddenFailedPools;
              const nonForbidden = new Set(outcome.nonForbiddenFailedPools);
              this.#metricsForbiddenPools = outcome.forbiddenPools.filter(
                (poolId) => !nonForbidden.has(poolId),
              );
            }
            if (outcome.forbiddenPools.length > 0) {
              this.#options.onStatisticsObservation?.({
                check: "getCharts",
                status: "missing-permission",
                ...(outcome.appId !== undefined
                  ? { appId: outcome.appId }
                  : {}),
                ...(outcome.forbiddenFailure !== undefined
                  ? { failure: outcome.forbiddenFailure }
                  : {}),
              });
            } else if (outcome.chartsSucceeded) {
              if (this.#options.holdsLease()) this.#costsForbiddenPools = [];
              this.#options.onStatisticsObservation?.({
                check: "getCharts",
                status: "ok",
                ...(outcome.appId !== undefined
                  ? { appId: outcome.appId }
                  : {}),
              });
            }
          },
        });
        const buckets = await rollupTiers(metrics);
        this.#options.log?.("metrics", {
          apps: collected.apps,
          minutes: collected.minutes,
          failed: collected.failed,
          buckets,
        });
      })()
        .catch((error: unknown) => {
          this.#options.log?.("metrics-error", {
            error: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          this.#metricsJob = null;
        });
    }
    if (usage && !this.#costJob && !this.#stopped) {
      this.#costJob = collectCostSnapshots({
        ...usage,
        ...(this.#options.log !== undefined ? { log: this.#options.log } : {}),
        onOutcome: (outcome) => {
          if (this.#options.holdsLease()) {
            this.#failedCostPools = outcome.nonForbiddenFailedPools;
            const nonForbidden = new Set(outcome.nonForbiddenFailedPools);
            this.#costsForbiddenPools = outcome.forbiddenPools.filter(
              (poolId) => !nonForbidden.has(poolId),
            );
          }
          if (outcome.forbiddenPools.length > 0) {
            this.#options.onStatisticsObservation?.({
              check: "getSummary",
              status: "missing-permission",
              ...(outcome.appId !== undefined ? { appId: outcome.appId } : {}),
              ...(outcome.forbiddenFailure !== undefined
                ? { failure: outcome.forbiddenFailure }
                : {}),
            });
          } else if (outcome.summarySucceeded) {
            if (this.#options.holdsLease()) this.#metricsForbiddenPools = [];
            this.#options.onStatisticsObservation?.({
              check: "getSummary",
              status: "ok",
              ...(outcome.appId !== undefined ? { appId: outcome.appId } : {}),
            });
          }
        },
      })
        .then((snapshots) => {
          if (!snapshots) return;
          this.#options.log?.("cost-snapshots", {
            apps: snapshots.apps,
            failed: snapshots.failed,
          });
        })
        .catch((error: unknown) => {
          this.#options.log?.("cost-snapshots-error", {
            error: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          this.#costJob = null;
        });
    }
    if (analytics && !this.#analyticsJob && !this.#stopped) {
      this.#analyticsJob = collectAnalyticsJobs(analytics)
        .catch((error: unknown) => {
          this.#options.log?.("analytics-collection-error", {
            error: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          this.#analyticsJob = null;
        });
    }
  }

  #schedule(at: number): void {
    if (this.#timerAt <= at) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timerAt = at;
    const delay = at === 0 ? 0 : Math.max(0, at - this.#options.loop.now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#timerAt = Infinity;
      // A hint can arrive during any leader pass, including a poll or an administrative kick.
      if (this.#options.holdsLease()) {
        this.#lastPass = this.#options.loop.now();
        if (this.#hint === "fresh") {
          this.#hint = "recheck";
          this.#recheckAfter = this.#lastPass + minRecheckMs;
        } else if (
          this.#hint === "recheck" &&
          this.#lastPass >= this.#recheckAfter
        ) {
          this.#hint = null;
        }
      } else {
        this.#hint = null;
      }
      this.#running = this.pass(true)
        .catch((error: unknown) => {
          this.#options.log?.("loop-error", {
            error: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          this.#running = null;
          if (this.#stopped) return;
          const again = this.#again;
          this.#again = false;
          const now = this.#options.loop.now();
          const elapsed = now - this.#lastCollection;
          const pollAt =
            elapsed >= 0 && elapsed < this.#intervalMs
              ? this.#lastCollection + this.#intervalMs
              : now + this.#intervalMs;
          const hintAt = this.#hint
            ? this.#lastPass + hintIntervalMs
            : Infinity;
          this.#schedule(again ? 0 : Math.min(pollAt, hintAt));
        });
    }, delay);
  }

  /** Stop scheduling work and wait for the step in flight, at most `waitMs`. */
  async stop(waitMs = Infinity): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#timerAt = Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([
        this.#running,
        this.#metricsJob,
        this.#costJob,
        this.#analyticsJob,
      ]),
      new Promise<void>((resolve) => {
        if (Number.isFinite(waitMs)) timer = setTimeout(resolve, waitMs);
      }),
    ]);
    clearTimeout(timer);
  }
}
