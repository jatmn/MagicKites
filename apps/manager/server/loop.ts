import { runPass, type LoopDependencies } from "../../../packages/control/loop/loop.ts";
import { collectMetrics, rollupTiers, type MetricsDependencies } from "../../../packages/control/loop/metrics.ts";
import { collectCostSnapshots, type UsageDependencies } from "../../../packages/control/loop/usage.ts";

export interface ControlLoopOptions {
  loop: LoopDependencies;
  /**
   * Metric collection and tier roll-ups. They run as their own single job
   * started after a pass, so slow provider reads never delay the next pass.
   */
  metrics?: MetricsDependencies;
  /** Bunny's monthlyCost per runner app, sampled every five minutes in the same background job as the metrics. */
  usage?: UsageDependencies;
  /** True only while this manager holds the lease and the schema is ready. */
  holdsLease(): boolean;
  /** Called after a pass submitted an operation, so the engine starts at once. */
  onSubmitted(): void;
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
  #again = false;
  #stopped = false;

  constructor(options: ControlLoopOptions) {
    this.#options = options;
    this.#intervalMs = options.intervalMs ?? 60_000;
  }

  start(): void {
    if (!this.#stopped) this.#schedule(0);
  }

  kick(): void {
    if (this.#stopped) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    if (this.#timer) clearTimeout(this.#timer);
    this.#schedule(0);
  }

  /** One pass. Exposed for tests. */
  async pass(): Promise<void> {
    if (!this.#options.holdsLease()) return;
    const results = await runPass(this.#options.loop);
    for (const result of results) {
      this.#options.log?.("loop-pool", { pool: result.poolId, outcome: result.outcome });
    }
    if (results.some(({ outcome }) => outcome === "submitted")) this.#options.onSubmitted();
    // One metrics and cost-sampling job at a time, outside the pass. Its writes are fenced by the lease like the pass's.
    const { metrics, usage } = this.#options;
    if ((metrics || usage) && !this.#metricsJob && !this.#stopped) {
      this.#metricsJob = (async () => {
        if (metrics) {
          const collected = await collectMetrics(metrics);
          const buckets = await rollupTiers(metrics);
          this.#options.log?.("metrics", { apps: collected.apps, minutes: collected.minutes, failed: collected.failed, buckets });
        }
        if (usage) {
          const snapshots = await collectCostSnapshots(usage);
          if (snapshots) this.#options.log?.("cost-snapshots", { apps: snapshots.apps, failed: snapshots.failed });
        }
      })().catch((error: unknown) => {
        this.#options.log?.("metrics-error", { error: error instanceof Error ? error.name : "unknown" });
      }).finally(() => {
        this.#metricsJob = null;
      });
    }
  }

  #schedule(delay: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.pass().catch((error: unknown) => {
        this.#options.log?.("loop-error", { error: error instanceof Error ? error.name : "unknown" });
      }).finally(() => {
        this.#running = null;
        if (this.#stopped) return;
        const again = this.#again;
        this.#again = false;
        this.#schedule(again ? 0 : this.#intervalMs);
      });
    }, delay);
  }

  /** Stop scheduling work and wait for the step in flight, at most `waitMs`. */
  async stop(waitMs = Infinity): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([this.#running, this.#metricsJob]),
      new Promise<void>((resolve) => { if (Number.isFinite(waitMs)) timer = setTimeout(resolve, waitMs); }),
    ]);
    clearTimeout(timer);
  }
}
