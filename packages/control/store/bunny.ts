import { AsyncLocalStorage } from "node:async_hooks";
import {
  Database,
  DatabaseError,
  ENV_DATABASE_AUTH_TOKEN,
  ENV_DATABASE_URL,
  type BatchResults,
  type Config,
  type Statement,
} from "@bunny.net/database-client";
import {
  advanceRevisionSql,
  alreadyDecided,
  assemblePools,
  bootstrap,
  ControlStoreBusyError,
  databaseTime,
  findSessionSql,
  IncompatibleMigrationHistoryError,
  insertOperationArgs,
  insertOperationSql,
  insertSessionArgs,
  insertSessionSql,
  listPoolsArgs,
  listPoolsSql,
  listRunnersSql,
  migrations,
  pruneExpiredSessionsSql,
  readSession,
  revokeSessionArgs,
  revokeSessionSql,
  sessionDigest,
  submissionStateArgs,
  submissionStateSql,
  touchSessionArgs,
  touchSessionSql,
  type LeaseIdentity,
  type ManagerLease,
  type OperationSubmission,
  type OperationSubmissionResult,
  type PoolRecord,
  type PoolRecordRow,
  type PoolSelection,
  type RunnerRecordRow,
  type SessionRecord,
  type SessionRow,
  type SessionStore,
  type SubmissionState,
} from "./contracts";
import {
  GuardFailedError,
  type BatchRow,
  type BatchRunner,
  type BatchStatement,
} from "./batch";

const activeLease = "id = 1 AND holder_id = $holderId AND fence = $fence";
const unexpired = `lease_until > ${databaseTime}`;
const safeExpiry = `CASE WHEN ${databaseTime} <= ${Number.MAX_SAFE_INTEGER} - $ttl
                        THEN ${databaseTime} + $ttl END`;
const leaseColumns = "holder_id AS holderId, fence, lease_until AS leaseUntil";

const requestSignal = new AsyncLocalStorage<AbortSignal>();
const safeClientErrorCodes = new Set([
  "TIMEOUT",
  "ABORTED",
  "NETWORK",
  "UNAUTHORIZED",
]);

function safeErrorCode(code: string | undefined): string | undefined {
  return code && safeClientErrorCodes.has(code) ? code : undefined;
}

export class BunnyControlStoreError extends Error {
  constructor(
    readonly kind: "foreign_keys" | "constraint" | "database",
    readonly statement?: number,
    /** Allowlisted transport/client code (e.g., TIMEOUT). Never raw database text. */
    readonly code?: string,
  ) {
    super(`Bunny Database control batch failed (${kind})`);
    this.name = "BunnyControlStoreError";
  }
}

function validateLease(lease: LeaseIdentity): void {
  if (
    !lease.holderId.trim() ||
    !Number.isSafeInteger(lease.fence) ||
    lease.fence < 1
  ) {
    throw new RangeError("Invalid lease holder or fence");
  }
}

function validateTtl(holderId: string, ttlMs: number): void {
  if (!holderId.trim() || !Number.isSafeInteger(ttlMs) || ttlMs < 1) {
    throw new RangeError("Invalid lease holder or TTL");
  }
}

function leaseArgs(lease: LeaseIdentity) {
  return { $holderId: lease.holderId, $fence: lease.fence };
}

// The bootstrap and initial DDL are versioned scripts with one statement per
// block. Keep their own line breaks when constructing the Hrana statements.
export function ddlStatements(sql: string): string[] {
  return sql
    .trim()
    .split(/;\r?\n/)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

const writeSqlPattern =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA|VACUUM|REINDEX|ATTACH|DETACH)\b/i;

function isReadOnlyBatch(statements: readonly BatchStatement[]): boolean {
  return statements.every(
    (statement) => !statement.guard && !writeSqlPattern.test(statement.sql),
  );
}

async function immediateRead<T extends readonly Statement<unknown>[]>(
  database: Database,
  ...statements: T
): Promise<BatchResults<T>> {
  try {
    // Primary snapshot read without a foreign-key check (pure SELECTs cannot violate FKs).
    const results = await database.batch([...statements], {
      mode: "immediate",
    });
    return results as BatchResults<T>;
  } catch (error) {
    if (error instanceof DatabaseError) {
      if (error.code?.startsWith("SQLITE_BUSY"))
        throw new ControlStoreBusyError();
      if (error.code?.startsWith("SQLITE_CONSTRAINT")) {
        throw new BunnyControlStoreError("constraint", error.batchIndex);
      }
      throw new BunnyControlStoreError(
        "database",
        error.batchIndex,
        safeErrorCode(error.code),
      );
    }
    throw new BunnyControlStoreError("database");
  }
}

async function deferredRead<T extends readonly Statement<unknown>[]>(
  database: Database,
  ...statements: T
): Promise<BatchResults<T>> {
  try {
    // Snapshot read using BEGIN DEFERRED so pure reads never queue behind write locks.
    const results = await database.batch([...statements], { mode: "deferred" });
    return results as BatchResults<T>;
  } catch (error) {
    if (error instanceof DatabaseError) {
      if (error.code?.startsWith("SQLITE_BUSY"))
        throw new ControlStoreBusyError();
      if (error.code?.startsWith("SQLITE_CONSTRAINT")) {
        throw new BunnyControlStoreError("constraint", error.batchIndex);
      }
      throw new BunnyControlStoreError(
        "database",
        error.batchIndex,
        safeErrorCode(error.code),
      );
    }
    throw new BunnyControlStoreError("database");
  }
}

async function immediate<T extends readonly Statement<unknown>[]>(
  database: Database,
  ...statements: T
): Promise<BatchResults<T>> {
  try {
    // The SDK opens a new stream per batch. Check enforcement on that exact
    // stream and intentionally abort the batch if it is not available.
    const [, ...results] = await database.batch(
      [
        database.prepare(`
        SELECT json(CASE WHEN (SELECT foreign_keys FROM pragma_foreign_keys) = 1
                         THEN 'true' ELSE '' END)
      `),
        ...statements,
      ],
      { mode: "immediate" },
    );
    return results as BatchResults<T>;
  } catch (error) {
    if (error instanceof DatabaseError) {
      if (error.code?.startsWith("SQLITE_BUSY"))
        throw new ControlStoreBusyError();
      if (error.batchIndex === 0)
        throw new BunnyControlStoreError("foreign_keys");
      if (error.code?.startsWith("SQLITE_CONSTRAINT")) {
        throw new BunnyControlStoreError("constraint", error.batchIndex);
      }
      throw new BunnyControlStoreError(
        "database",
        error.batchIndex,
        safeErrorCode(error.code),
      );
    }
    throw new BunnyControlStoreError("database");
  }
}

/** Check the configured database transport without bootstrapping or applying migrations. */
export async function checkBunnyDatabase(config: Config): Promise<void> {
  const result = await new Database({
    ...config,
    timeout: config.timeout ?? 5_000,
  })
    .prepare<{ ready: number }>("SELECT 1 AS ready")
    .first("ready");
  if (result !== 1) throw new BunnyControlStoreError("database");
}

export class BunnyControlStore implements SessionStore, BatchRunner {
  private constructor(private readonly database: Database) {}

  static async open(config: Partial<Config> = {}): Promise<BunnyControlStore> {
    const baseFetch = config.fetch ?? globalThis.fetch;
    // Reuse one shared Database client across every operation while honoring
    // per-call AbortSignals on the underlying HTTP transport.
    const signalAwareFetch: typeof fetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const callerSignal = requestSignal.getStore();
        if (!callerSignal) return baseFetch(input, init);
        const signal = init?.signal
          ? AbortSignal.any([init.signal, callerSignal])
          : callerSignal;
        return baseFetch(input, { ...init, signal });
      },
      { preconnect: baseFetch.preconnect },
    );
    const authToken = config.authToken ?? process.env[ENV_DATABASE_AUTH_TOKEN];
    const options: Config = {
      ...config,
      fetch: signalAwareFetch,
      url: config.url || process.env[ENV_DATABASE_URL] || "",
      ...(authToken !== undefined ? { authToken } : {}),
      ...(config.headers ? { headers: { ...config.headers } } : {}),
      timeout: config.timeout ?? 5_000,
    };
    const database = new Database(options);
    await immediate(
      database,
      ...ddlStatements(bootstrap).map((sql) => database.prepare(sql)),
    );
    return new BunnyControlStore(database);
  }

  #withSignal<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!signal) return run();
    signal.throwIfAborted();
    return requestSignal.run(signal, run);
  }

  async claimLease(
    holderId: string,
    ttlMs: number,
  ): Promise<ManagerLease | null> {
    validateTtl(holderId, ttlMs);
    const [result] = await immediate(
      this.database,
      this.database
        .prepare<ManagerLease>(
          `
      UPDATE manager_lease
      SET holder_id = $holderId, lease_until = ${safeExpiry},
        fence = fence + 1, last_heartbeat_at = NULL
      WHERE id = 1 AND (lease_until IS NULL OR lease_until <= ${databaseTime})
      RETURNING ${leaseColumns}
    `,
        )
        .bind({ $holderId: holderId, $ttl: ttlMs }),
    );
    return result.rows[0] ?? null;
  }

  async renewLease(
    lease: LeaseIdentity,
    ttlMs: number,
  ): Promise<ManagerLease | null> {
    validateLease(lease);
    validateTtl(lease.holderId, ttlMs);
    const [result] = await immediate(
      this.database,
      this.database
        .prepare<ManagerLease>(
          `
      UPDATE manager_lease SET lease_until = max(lease_until, ${safeExpiry})
      WHERE ${activeLease} AND ${unexpired}
      RETURNING ${leaseColumns}
    `,
        )
        .bind({ ...leaseArgs(lease), $ttl: ttlMs }),
    );
    return result.rows[0] ?? null;
  }

  async releaseLease(lease: LeaseIdentity): Promise<boolean> {
    validateLease(lease);
    const [result] = await immediate(
      this.database,
      this.database
        .prepare(
          `
      UPDATE manager_lease SET holder_id = NULL, lease_until = NULL
      WHERE ${activeLease} AND ${unexpired}
    `,
        )
        .bind(leaseArgs(lease)),
    );
    return result.rowsAffected === 1;
  }

  async #migrationCount(lease: LeaseIdentity): Promise<number | null> {
    const [holder, applied] = await immediate(
      this.database,
      this.database
        .prepare(
          `SELECT id FROM manager_lease WHERE ${activeLease} AND ${unexpired}`,
        )
        .bind(leaseArgs(lease)),
      this.database.prepare<{ version: number }>(
        "SELECT version FROM schema_migrations ORDER BY version",
      ),
    );
    if (!holder.rows.length) return null;
    // Versions past this binary's list come from a newer manager. Migrations
    // are additive, so an older image can roll back onto that schema.
    if (
      applied.rows.some(
        ({ version }, index) =>
          index < migrations.length && migrations[index]!.version !== version,
      )
    ) {
      throw new IncompatibleMigrationHistoryError();
    }
    return applied.rows.length;
  }

  async applyMigrations(lease: LeaseIdentity): Promise<boolean> {
    validateLease(lease);
    const count = await this.#migrationCount(lease);
    if (count === null) return false;

    for (const migration of migrations.slice(count)) {
      try {
        await immediate(
          this.database,
          // A failed lease predicate violates applied_at's NOT NULL constraint
          // before any DDL runs. The same batch rolls it back if the DDL fails.
          this.database
            .prepare(
              `
            INSERT INTO schema_migrations (version, applied_at)
            VALUES ($version, CASE WHEN EXISTS (
              SELECT 1 FROM manager_lease WHERE ${activeLease} AND ${unexpired}
            ) THEN ${databaseTime} END)
          `,
            )
            .bind({ $version: migration.version, ...leaseArgs(lease) }),
          ...ddlStatements(migration.sql).map((sql) =>
            this.database.prepare(sql),
          ),
        );
      } catch (error) {
        if (
          !(error instanceof BunnyControlStoreError) ||
          error.kind !== "constraint" ||
          error.statement !== 1
        )
          throw error;

        // An overlapping startup can apply the same version. Read the fence
        // and history together on the primary before interpreting the error.
        const current = await this.#migrationCount(lease);
        if (current === null) return false;
        if (current < migration.version) throw error;
      }
    }

    return true;
  }

  async create(record: SessionRecord, signal?: AbortSignal): Promise<void> {
    await this.#withSignal(signal, () =>
      immediate(
        this.database,
        this.database.prepare(pruneExpiredSessionsSql),
        this.database
          .prepare(insertSessionSql)
          .bind(...insertSessionArgs(record)),
      ),
    );
  }

  async find(
    tokenHash: string,
    signal?: AbortSignal,
  ): Promise<SessionRecord | null> {
    // BEGIN IMMEDIATE reads the primary, where a completed revocation is immediately visible.
    const [result] = await this.#withSignal(signal, () =>
      immediateRead(
        this.database,
        this.database
          .prepare<SessionRow>(findSessionSql)
          .bind(sessionDigest(tokenHash)),
      ),
    );
    return readSession(result.rows[0]);
  }

  async touch(
    tokenHash: string,
    expiresAt: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#withSignal(signal, () =>
      immediate(
        this.database,
        this.database
          .prepare(touchSessionSql)
          .bind(...touchSessionArgs(tokenHash, expiresAt)),
      ),
    );
  }

  async revoke(
    tokenHash: string,
    revokedAt: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#withSignal(signal, () =>
      immediate(
        this.database,
        this.database
          .prepare(revokeSessionSql)
          .bind(...revokeSessionArgs(tokenHash, revokedAt)),
      ),
    );
  }

  async runBatch(statements: readonly BatchStatement[]): Promise<BatchRow[][]> {
    const prepared = statements.map(({ sql, args }) => {
      const statement = this.database.prepare<BatchRow>(
        sql.replaceAll("{{now}}", databaseTime),
      );
      return args && Object.keys(args).length
        ? statement.bind({ ...args })
        : statement;
    });
    const readOnly = isReadOnlyBatch(statements);
    try {
      const results = readOnly
        ? await deferredRead(this.database, ...prepared)
        : await immediate(this.database, ...prepared);
      return results.map((result) => result.rows as BatchRow[]);
    } catch (error) {
      // Statement indexes count the foreign-key check that precedes write batches.
      const offset = readOnly ? 0 : 1;
      const failed =
        error instanceof BunnyControlStoreError && error.statement !== undefined
          ? statements[error.statement - offset]
          : undefined;
      if (failed?.guard) throw new GuardFailedError(failed.guard);
      throw error;
    }
  }

  async listPools(selection: PoolSelection): Promise<PoolRecord[]> {
    const args = listPoolsArgs(selection);
    // One batch reads pools and runners from the same snapshot without taking a write lock.
    const [pools, runners] = await deferredRead(
      this.database,
      this.database.prepare<PoolRecordRow>(listPoolsSql).bind(args),
      this.database.prepare<RunnerRecordRow>(listRunnersSql).bind(args),
    );
    return assemblePools(pools.rows, runners.rows);
  }

  // The caller authorizes every request, including replays, and hashes the validated action.
  async submitOperation(
    command: OperationSubmission,
  ): Promise<OperationSubmissionResult> {
    const operationId = crypto.randomUUID();
    if (command.fence) {
      // A fenced submission commits only while its lease is held: the guard aborts the whole batch otherwise.
      const fence = command.fence;
      try {
        return await this.#submit(
          command,
          operationId,
          this.database
            .prepare(
              `
          SELECT json(CASE WHEN EXISTS (SELECT 1 FROM manager_lease WHERE ${activeLease} AND ${unexpired})
            THEN 'true' ELSE '' END)
        `,
            )
            .bind(leaseArgs(fence)),
        );
      } catch (error) {
        if (error instanceof BunnyControlStoreError && error.statement === 1)
          return { status: "lease_lost" };
        throw error;
      }
    }
    return this.#submit(command, operationId);
  }

  async #submit(
    command: OperationSubmission,
    operationId: string,
    ...prefix: Statement<unknown>[]
  ): Promise<OperationSubmissionResult> {
    const results = await immediate(
      this.database,
      ...prefix,
      this.database
        .prepare<SubmissionState>(submissionStateSql)
        .bind(submissionStateArgs(command)),
      this.database
        .prepare(insertOperationSql)
        .bind(insertOperationArgs(command, operationId, null)),
      this.database.prepare(advanceRevisionSql).bind({
        $poolId: command.poolId,
        $expectedRevision: command.expectedRevision,
      }),
      // A zero-row revision update is successful SQL. Abort before committing
      // if an inserted operation does not have its matching revision change.
      this.database
        .prepare(
          `
        SELECT json(CASE WHEN changes() = 1
          OR NOT EXISTS (SELECT 1 FROM operations WHERE id = $id)
          THEN 'true' ELSE '' END)
      `,
        )
        .bind({ $id: operationId }),
    );
    const [state, insert, advance] = results.slice(
      prefix.length,
    ) as typeof results;
    const existing = alreadyDecided(
      command,
      (state as { rows: SubmissionState[] }).rows[0],
    );
    if (existing) return existing;
    if (insert!.rowsAffected !== 1 || advance!.rowsAffected !== 1) {
      throw new BunnyControlStoreError("database");
    }
    return { status: "accepted", operationId, replayed: false };
  }
}
