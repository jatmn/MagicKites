import {
  IncompatibleMigrationHistoryError, type LeaseIdentity, type ManagerLease,
} from "../../../packages/control/store/contracts.ts";

type MaybePromise<T> = T | Promise<T>;

export interface LeaseStore {
  claimLease(holderId: string, ttlMs: number): MaybePromise<ManagerLease | null>;
  renewLease(lease: LeaseIdentity, ttlMs: number): MaybePromise<ManagerLease | null>;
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
}

/**
 * Claims the manager lease, applies pending migrations while holding it and
 * keeps renewing it. Only the holder will run the control loop. Requests that
 * need the schema wait until this manager has applied it once.
 */
export class LeaseKeeper {
  readonly #store: LeaseStore;
  readonly #holderId: string;
  readonly #ttlMs: number;
  readonly #intervalMs: number;
  readonly #log: NonNullable<LeaseKeeperOptions["log"]>;
  #lease: ManagerLease | null = null;
  #schemaReady = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;
  #running: Promise<void> | null = null;

  constructor({ store, holderId, ttlMs = 30_000, intervalMs = 10_000, log = () => {} }: LeaseKeeperOptions) {
    if (!holderId.trim() || !(intervalMs > 0 && intervalMs * 2 < ttlMs)) {
      throw new RangeError("The lease must outlive two renewal intervals");
    }
    this.#store = store;
    this.#holderId = holderId;
    this.#ttlMs = ttlMs;
    this.#intervalMs = intervalMs;
    this.#log = log;
  }

  get schemaReady(): boolean {
    return this.#schemaReady;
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
    if (this.#lease) {
      const renewed = await this.#store.renewLease(this.#lease, this.#ttlMs);
      if (renewed) {
        this.#lease = renewed;
        return;
      }
      this.#log("lease-lost", { fence: this.#lease.fence });
      this.#lease = null;
    }
    const claimed = await this.#store.claimLease(this.#holderId, this.#ttlMs);
    if (!claimed) return;
    this.#lease = claimed;
    this.#log("lease-claimed", { fence: claimed.fence });
    if (!this.#schemaReady) {
      if (await this.#store.applyMigrations(claimed)) {
        this.#schemaReady = true;
        this.#log("schema-ready", { fence: claimed.fence });
      } else {
        this.#lease = null;
        this.#log("lease-lost", { fence: claimed.fence });
      }
    }
  }

  #schedule(delay: number, onIncompatibleHistory: () => void): void {
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.step().catch(async (error: unknown) => {
        if (error instanceof IncompatibleMigrationHistoryError) {
          this.#stopped = true;
          await this.#release().catch(() => this.#log("lease-release-failed"));
          onIncompatibleHistory();
          return;
        }
        // A failed renewal can't prove the lease is still held.
        this.#lease = null;
        this.#log("lease-error", { error: error instanceof Error ? error.name : "unknown" });
      }).finally(() => {
        this.#running = null;
        if (!this.#stopped) this.#schedule(this.#intervalMs, onIncompatibleHistory);
      });
    }, delay);
  }

  /** Stop renewing and hand the lease over immediately. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
    await this.#release();
  }

  async #release(): Promise<void> {
    const lease = this.#lease;
    this.#lease = null;
    if (lease) await this.#store.releaseLease(lease);
  }
}
