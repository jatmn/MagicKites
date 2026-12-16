import {
  advance,
  type EngineDependencies,
} from "../../../packages/control/engine/engine.ts";
import { upcomingOperations } from "../../../packages/control/store/operations.ts";

export interface PumpOptions {
  engine: EngineDependencies;
  /** True only while this manager holds the lease. */
  holdsLease(): boolean;
  intervalMs?: number;
  batchSize?: number;
  log?: (event: string, detail?: Record<string, string | number>) => void;
}

/**
 * Advances due operations, one at a time, while this manager holds the
 * lease. Runs never overlap: a slow pass delays the next one.
 */
export class OperationPump {
  readonly #options: Required<Omit<PumpOptions, "log">> &
    Pick<PumpOptions, "log">;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #timerImmediate = false;
  #running: Promise<void> | null = null;
  #again = false;
  #nextDelay = 0;
  #started = false;
  #stopped = false;

  constructor({ intervalMs = 5_000, batchSize = 10, ...options }: PumpOptions) {
    this.#options = { intervalMs, batchSize, ...options };
  }

  start(): void {
    if (this.#stopped || this.#started) return;
    this.#started = true;
    if (!this.#running && !this.#timer) this.#schedule(0);
  }

  /** Run a pass now, or right after the current one. */
  kick(): void {
    if (this.#stopped) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    if (this.#timer && this.#timerImmediate) return;
    this.#schedule(0);
  }

  /** One pass. Exposed for tests; never overlaps an in-flight scheduled pass. */
  async pass(): Promise<void> {
    let rearm = this.#started;
    for (;;) {
      if (this.#timer) {
        this.#clearTimer();
        rearm = true;
      }
      if (!this.#running) break;
      await this.#running;
    }
    const run = this.#runPass();
    this.#running = run;
    try {
      await run;
    } finally {
      if (this.#running === run) this.#running = null;
      if (!this.#stopped && (this.#again || rearm || this.#started)) {
        const again = this.#again;
        this.#again = false;
        this.#schedule(again ? 0 : this.#nextDelay);
      }
    }
  }

  async #runPass(): Promise<void> {
    const { engine, intervalMs, batchSize } = this.#options;
    this.#nextDelay = intervalMs;
    if (this.#stopped || !this.#options.holdsLease()) return;
    const pending = await upcomingOperations(engine.store, batchSize + 1);
    let next = engine.now() + Math.min(30_000, intervalMs * 6);
    for (const [index, { id, due }] of pending.entries()) {
      if (index === batchSize || due > engine.now()) {
        next = Math.min(next, due);
        break;
      }
      if (this.#stopped || !this.#options.holdsLease()) return;
      try {
        const result = await advance(engine, id);
        if (result.nextAt !== null) next = Math.min(next, result.nextAt);
        const failure = result.inventoryFailure;
        this.#options.log?.("operation-step", {
          operation: id,
          outcome: result.outcome,
          ...(failure
            ? {
                ...failure,
                level: failure.retries >= 3 ? "error" : "warn",
              }
            : {}),
        });
      } catch (error) {
        next = Math.min(next, engine.now() + intervalMs);
        this.#options.log?.("operation-error", {
          operation: id,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    // Yield between immediately due steps. A missed kick is recovered within 30 seconds.
    this.#nextDelay = Math.max(50, next - engine.now());
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#timerImmediate = false;
  }

  #schedule(delay: number): void {
    this.#clearTimer();
    this.#timerImmediate = delay <= 0;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#timerImmediate = false;
      if (this.#stopped) return;
      const run = this.#runPass()
        .catch((error: unknown) => {
          this.#options.log?.("pump-error", {
            error: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          if (this.#running === run) this.#running = null;
          if (this.#stopped) return;
          const again = this.#again;
          this.#again = false;
          this.#schedule(again ? 0 : this.#nextDelay);
        });
      this.#running = run;
    }, delay);
  }

  /** Stop scheduling work and wait for the step in flight, at most `waitMs`. */
  async stop(waitMs = Infinity): Promise<void> {
    this.#stopped = true;
    this.#again = false;
    this.#clearTimer();
    const running = this.#running;
    if (!running || waitMs <= 0) return;
    if (!Number.isFinite(waitMs)) {
      await running;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        running,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
