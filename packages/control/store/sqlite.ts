import { Database, SQLiteError } from "bun:sqlite";
import {
  advanceRevisionSql,
  alreadyDecided,
  assemblePools,
  bootstrap,
  ControlStoreBusyError,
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

export {
  ControlStoreBusyError,
  type ManagerLease,
  type PoolRecord,
  type PoolSelection,
  type OperationSubmission,
  type OperationSubmissionResult,
} from "./contracts";

function immediate<Result>(database: Database, work: () => Result): Result {
  try {
    return database.transaction(work).immediate();
  } catch (error) {
    if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY")) {
      throw new ControlStoreBusyError();
    }
    throw error;
  }
}

function deferred<Result>(database: Database, work: () => Result): Result {
  try {
    return database.transaction(work).deferred();
  } catch (error) {
    if (error instanceof SQLiteError && error.code?.startsWith("SQLITE_BUSY")) {
      throw new ControlStoreBusyError();
    }
    throw error;
  }
}

const writeSqlPattern =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA|VACUUM|REINDEX|ATTACH|DETACH)\b/i;

function isReadOnlyBatch(statements: readonly BatchStatement[]): boolean {
  return statements.every(
    (statement) => !statement.guard && !writeSqlPattern.test(statement.sql),
  );
}

function validateHolder(holderId: string): void {
  if (!holderId.trim())
    throw new RangeError("The lease holder ID must be nonempty");
}

function validateIdentity(lease: LeaseIdentity): void {
  validateHolder(lease.holderId);
  if (!Number.isSafeInteger(lease.fence) || lease.fence < 1) {
    throw new RangeError("The lease fence must be a positive safe integer");
  }
}

function expiry(now: number, ttlMs: number): number {
  const until = now + ttlMs;
  if (
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    !Number.isSafeInteger(until)
  ) {
    throw new RangeError("The lease TTL must produce a valid future timestamp");
  }
  return until;
}

const parameterNamesCache = new Map<string, Set<string>>();

/**
 * The named parameters a statement binds, ignoring text inside string
 * literals, quoted identifiers and comments. Names follow SQLite's syntax,
 * including `::` segments and a parenthesised suffix.
 */
export function parameterNames(sql: string): Set<string> {
  let cached = parameterNamesCache.get(sql);
  if (cached) return cached;
  const code = sql.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g,
    " ",
  );
  cached = new Set(
    code.match(/[$:@][A-Za-z0-9_]+(?:::[A-Za-z0-9_]+)*(?:\([^)]*\))?/g) ?? [],
  );
  if (parameterNamesCache.size >= 512) {
    const first = parameterNamesCache.keys().next().value;
    if (first !== undefined) parameterNamesCache.delete(first);
  }
  parameterNamesCache.set(sql, cached);
  return cached;
}

export interface SqliteControlStoreOptions {
  busyTimeoutMs?: number;
  /** Optional SQLite synchronous mode override. Omit to keep SQLite's rollback-journal default (FULL); tests may pass OFF to avoid per-commit fsync barriers. */
  synchronous?: "OFF" | "NORMAL" | "FULL";
  /** Optional SQLite journal mode override. Omit to keep SQLite's default (DELETE); tests may pass MEMORY to avoid journal file churn. */
  journalMode?: "DELETE" | "WAL" | "MEMORY";
}

export class SqliteControlStore implements SessionStore, BatchRunner {
  readonly #db: Database;
  readonly #clock: () => number;

  constructor(
    filename: string,
    clock: () => number = Date.now,
    options: SqliteControlStoreOptions = {},
  ) {
    this.#clock = clock;
    this.#db = new Database(filename);
    const busyTimeoutMs = options.busyTimeoutMs ?? 250;
    try {
      this.#db.run("PRAGMA foreign_keys = ON");
      this.#db.run(
        `PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`,
      );
      if (options.journalMode)
        this.#db.run(`PRAGMA journal_mode = ${options.journalMode}`);
      if (options.synchronous)
        this.#db.run(`PRAGMA synchronous = ${options.synchronous}`);
      this.#db.run("PRAGMA temp_store = MEMORY");
      immediate(this.#db, () => this.#db.exec(bootstrap));
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  #now(): number {
    const time = this.#clock();
    if (!Number.isSafeInteger(time) || time < 0) {
      throw new RangeError("The clock must return UTC Unix milliseconds");
    }
    return time;
  }

  claimLease(holderId: string, ttlMs: number): ManagerLease | null {
    validateHolder(holderId);
    return immediate(this.#db, () => {
      const now = this.#now();
      return this.#db
        .query<ManagerLease, [string, number, number]>(
          `
        UPDATE manager_lease
        SET holder_id = ?, lease_until = ?, fence = fence + 1, last_heartbeat_at = NULL
        WHERE id = 1 AND (lease_until IS NULL OR lease_until <= ?)
        RETURNING holder_id AS holderId, fence, lease_until AS leaseUntil
      `,
        )
        .get(holderId, expiry(now, ttlMs), now);
    });
  }

  renewLease(lease: LeaseIdentity, ttlMs: number): ManagerLease | null {
    validateIdentity(lease);
    return immediate(this.#db, () => {
      const now = this.#now();
      return this.#db
        .query<ManagerLease, [number, string, number, number]>(
          `
        UPDATE manager_lease
        SET lease_until = max(lease_until, ?)
        WHERE id = 1 AND holder_id = ? AND fence = ? AND lease_until > ?
        RETURNING holder_id AS holderId, fence, lease_until AS leaseUntil
      `,
        )
        .get(expiry(now, ttlMs), lease.holderId, lease.fence, now);
    });
  }

  releaseLease(lease: LeaseIdentity): boolean {
    validateIdentity(lease);
    return immediate(
      this.#db,
      () =>
        this.#db
          .query<unknown, [string, number, number]>(
            `
      UPDATE manager_lease
      SET holder_id = NULL, lease_until = NULL
      WHERE id = 1 AND holder_id = ? AND fence = ? AND lease_until > ?
    `,
          )
          .run(lease.holderId, lease.fence, this.#now()).changes === 1,
    );
  }

  #hasLeaseAt(lease: LeaseIdentity, now: number): boolean {
    return (
      this.#db
        .query<unknown, [string, number, number]>(
          `
      SELECT id FROM manager_lease
      WHERE id = 1 AND holder_id = ? AND fence = ? AND lease_until > ?
    `,
        )
        .get(lease.holderId, lease.fence, now) !== null
    );
  }

  applyMigrations(lease: LeaseIdentity): boolean {
    validateIdentity(lease);
    return immediate(this.#db, () => {
      const now = this.#now();
      if (!this.#hasLeaseAt(lease, now)) return false;

      const applied = this.#db
        .query<{ version: number }, []>(
          `
        SELECT version FROM schema_migrations ORDER BY version
      `,
        )
        .all();
      // Versions past this binary's list come from a newer manager. Migrations
      // are additive, so an older image can roll back onto that schema.
      if (
        applied.some(
          ({ version }, index) =>
            index < migrations.length && migrations[index]!.version !== version,
        )
      ) {
        throw new IncompatibleMigrationHistoryError();
      }

      const record = this.#db.query<unknown, [number, number]>(`
        INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)
      `);
      for (const migration of migrations.slice(applied.length)) {
        this.#db.exec(migration.sql);
        record.run(migration.version, now);
      }
      return true;
    });
  }

  async create(record: SessionRecord): Promise<void> {
    const args = insertSessionArgs(record);
    immediate(this.#db, () => {
      this.#db.query(pruneExpiredSessionsSql).run();
      this.#db.query(insertSessionSql).run(...args);
    });
  }

  async find(tokenHash: string): Promise<SessionRecord | null> {
    const row = this.#db
      .query<SessionRow, [Uint8Array]>(findSessionSql)
      .get(sessionDigest(tokenHash));
    return readSession(row);
  }

  async touch(tokenHash: string, expiresAt: number): Promise<void> {
    const args = touchSessionArgs(tokenHash, expiresAt);
    immediate(this.#db, () => this.#db.query(touchSessionSql).run(...args));
  }

  async revoke(tokenHash: string, revokedAt: number): Promise<void> {
    const args = revokeSessionArgs(tokenHash, revokedAt);
    immediate(this.#db, () => this.#db.query(revokeSessionSql).run(...args));
  }

  async runBatch(statements: readonly BatchStatement[]): Promise<BatchRow[][]> {
    const run = isReadOnlyBatch(statements) ? deferred : immediate;
    return run(this.#db, () => {
      const now = this.#now();
      return statements.map((statement) => {
        const sql = statement.sql.replaceAll("{{now}}", "$__now");
        const args = {
          ...statement.args,
          ...(sql.includes("$__now") ? { $__now: now } : {}),
        };
        // Bunny Database refuses a parameter its statement doesn't use, so refuse it here too.
        const bound = parameterNames(sql);
        const unused = Object.keys(args).find((name) => !bound.has(name));
        if (unused)
          throw new RangeError(`Statement has no parameter ${unused}`);
        try {
          return this.#db.query<BatchRow, [typeof args]>(sql).all(args);
        } catch (error) {
          if (statement.guard) throw new GuardFailedError(statement.guard);
          throw error;
        }
      });
    });
  }

  listPools(selection: PoolSelection): PoolRecord[] {
    const args = listPoolsArgs(selection);
    return deferred(this.#db, () =>
      assemblePools(
        this.#db.query<PoolRecordRow, [typeof args]>(listPoolsSql).all(args),
        this.#db
          .query<RunnerRecordRow, [typeof args]>(listRunnersSql)
          .all(args),
      ),
    );
  }

  // The caller authorizes every request, including replays, and hashes the validated action.
  submitOperation(command: OperationSubmission): OperationSubmissionResult {
    return immediate(this.#db, () => {
      // A fenced submission commits only while its lease is held, in the same transaction.
      if (command.fence && !this.#hasLeaseAt(command.fence, this.#now()))
        return { status: "lease_lost" };
      const state = this.#db
        .query<SubmissionState, [ReturnType<typeof submissionStateArgs>]>(
          submissionStateSql,
        )
        .get(submissionStateArgs(command));
      const existing = alreadyDecided(command, state ?? undefined);
      if (existing) return existing;

      const operationId = crypto.randomUUID();
      const insert = this.#db
        .query(insertOperationSql)
        .run(insertOperationArgs(command, operationId, this.#now()));
      if (insert.changes !== 1)
        throw new Error("The operation was not inserted");

      const advance = this.#db.query(advanceRevisionSql).run({
        $poolId: command.poolId,
        $expectedRevision: command.expectedRevision,
      });
      if (advance.changes !== 1)
        throw new Error("The pool revision did not advance");
      return { status: "accepted", operationId, replayed: false };
    });
  }
}
