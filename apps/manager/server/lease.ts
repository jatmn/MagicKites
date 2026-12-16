import {
  IncompatibleMigrationHistoryError,
  type LeaseIdentity,
  type ManagerLease,
} from "../../../packages/control/store/contracts.ts";

type MaybePromise<T> = T | Promise<T>;

export interface LeaseStore {
  claimLease(
    holderId: string,
    ttlMs: number,
  ): MaybePromise<ManagerLease | null>;
  renewLease(
    lease: LeaseIdentity,
    ttlMs: number,
  ): MaybePromise<ManagerLease | null>;
  releaseLease(lease: LeaseIdentity): MaybePromise<boolean>;
  applyMigrations(lease: LeaseIdentity): MaybePromise<boolean>;
}

export interface LeaseKeeperOptions {
  store: LeaseStore;
  holderId: string;
  ttlMs?: number;
  /** Delay between renewals while holding, and between claims while waiting. */
  intervalMs?: number;
  log?: (event: string, detail?: Record<string, string | number>) => void;
  /** Signal background work after each successful claim or renewal. Never delay the next renewal. */
  onHeld?: (lease: ManagerLease, acquired: boolean) => void;
  /** Check stored routes after migrations and on every renewal before scheduling work. */
  routingReady?: () => Promise<boolean>;
  /** Called whenever migrations and route checks restore schema readiness. */
  onSchemaReady?: (lease: ManagerLease) => void | Promise<void>;
}

/**
 * Claims the manager lease, applies pending migrations while holding it and
 * keeps renewing it. Only the holder will run the control loop. Requests that
 * need the schema wait for migration and any required route checks.
 */
export class LeaseKeeper {
  readonly #store: LeaseStore;
  readonly #holderId: string;
  readonly #ttlMs: number;
  readonly #intervalMs: number;
  readonly #log?: LeaseKeeperOptions["log"];
  readonly #routingReady?: LeaseKeeperOptions["routingReady"];
  readonly #onHeld?: LeaseKeeperOptions["onHeld"];
  readonly #onSchemaReady?: LeaseKeeperOptions["onSchemaReady"];
  #lease: ManagerLease | null = null;
  #schemaReady = false;
  #startupFailure:
    | "startup-lease-failed"
    | "startup-migration-failed"
    | "buildkite-configuration-required"
    | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;
  #running: Promise<void> | null = null;
  #releasing: Promise<void> | null = null;

  constructor({
    store,
    holderId,
    ttlMs = 30_000,
    intervalMs = 10_000,
    log,
    onSchemaReady,
    onHeld,
    routingReady,
  }: LeaseKeeperOptions) {
    if (!holderId.trim() || !(intervalMs > 0 && intervalMs * 2 < ttlMs)) {
      throw new RangeError("The lease must outlive two renewal intervals");
    }
    this.#store = store;
    this.#holderId = holderId;
    this.#ttlMs = ttlMs;
    this.#intervalMs = intervalMs;
    this.#log = log;
    this.#onSchemaReady = onSchemaReady;
    this.#onHeld = onHeld;
    this.#routingReady = routingReady;
  }

  get schemaReady(): boolean {
    return this.#schemaReady;
  }

  get startupReason() {
    return (
      this.#startupFailure ??
      (this.#lease ? "startup-migrating" : "startup-waiting-for-lease")
    );
  }

  /** The current lease, if this manager still holds it. */
  get lease(): ManagerLease | null {
    return this.#lease;
  }

  start(onIncompatibleHistory: () => void): void {
    if (this.#stopped || this.#timer || this.#running) return;
    this.#schedule(0, onIncompatibleHistory);
  }

  /** One claim or renewal attempt. Exposed for tests; start() repeats it. */
  async step(): Promise<void> {
    if (this.#stopped) return;
    const current = this.#lease;
    if (current) {
      const renewed = await this.#store.renewLease(current, this.#ttlMs);
      if (renewed) {
        this.#lease = renewed;
        if (!(await this.#checkRouting(renewed))) return;
        if (!this.#stopped && this.#schemaReady) this.#onHeld?.(renewed, false);
        return;
      }
      this.#log?.("lease-lost", { fence: current.fence });
      if (this.#lease === current) {
        this.#lease = null;
        if (this.#routingReady) this.#schemaReady = false;
      }
      if (this.#stopped) return;
    }
    const claimed = await this.#store.claimLease(this.#holderId, this.#ttlMs);
    this.#startupFailure = null;
    if (!claimed) return;
    if (this.#routingReady) this.#schemaReady = false;
    this.#lease = claimed;
    this.#log?.("lease-claimed", { fence: claimed.fence });
    if (this.#stopped) return;
    if (!this.#schemaReady) {
      if (!(await this.#store.applyMigrations(claimed))) {
        if (this.#lease === claimed) this.#lease = null;
        this.#log?.("lease-lost", { fence: claimed.fence });
        return;
      }
      if (!(await this.#checkRouting(claimed))) return;
      this.#schemaReady = true;
      this.#log?.("schema-ready", { fence: claimed.fence });
      await this.#onSchemaReady?.(claimed);
    }
    if (!this.#stopped && this.#lease === claimed && this.#schemaReady)
      this.#onHeld?.(claimed, true);
  }

  async #checkRouting(lease: ManagerLease): Promise<boolean> {
    // Another manager can add a pool while this manager holds the lease.
    if (!this.#routingReady) return true;
    const ready = await this.#routingReady();
    if (this.#lease !== lease || this.#stopped) return false;
    if (ready) return true;
    this.#schemaReady = false;
    this.#startupFailure = "buildkite-configuration-required";
    this.#log?.(this.#startupFailure, { level: "error" });
    await this.#release();
    return false;
  }

  #schedule(delay: number, onIncompatibleHistory: () => void): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#stopped) return;
      const run = this.step()
        .catch(async (error: unknown) => {
          // Startup checks the schema and any deployment-specific routing requirements.
          // Keep the failure visible until a claim request succeeds.
          if (!this.#schemaReady)
            this.#startupFailure = this.#lease
              ? "startup-migration-failed"
              : "startup-lease-failed";
          if (error instanceof IncompatibleMigrationHistoryError) {
            this.#stopped = true;
            await this.#release().catch(() =>
              this.#log?.("lease-release-failed"),
            );
            onIncompatibleHistory();
            return;
          }
          // A failed renewal can't prove the lease is still held.
          if (this.#routingReady) this.#schemaReady = false;
          this.#lease = null;
          this.#log?.("lease-error", {
            error: error instanceof Error ? error.name : "unknown",
          });
        })
        .finally(() => {
          if (this.#running === run) this.#running = null;
          if (!this.#stopped)
            this.#schedule(this.#intervalMs, onIncompatibleHistory);
        });
      this.#running = run;
    }, delay);
  }

  /** Stop renewing and hand the lease over immediately. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    await this.#running;
    await this.#release();
  }

  async #release(): Promise<void> {
    const lease = this.#lease;
    this.#lease = null;
    if (!lease) {
      await this.#releasing;
      return;
    }
    const release = Promise.resolve(this.#store.releaseLease(lease)).then(
      () => {},
    );
    this.#releasing = release;
    try {
      await release;
    } finally {
      if (this.#releasing === release) this.#releasing = null;
    }
  }
}
