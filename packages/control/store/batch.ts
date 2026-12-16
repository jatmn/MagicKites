/**
 * Adapter-neutral transactions. Each adapter runs a list of statements as
 * one immediate transaction: all of them commit or none do. A guard
 * statement aborts the transaction when its condition is false, which is how
 * a batch enforces a precondition such as the current lease fence.
 */
export interface BatchStatement {
  readonly sql: string;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  /** Set on guard statements so a failure names the precondition. */
  readonly guard?: string | undefined;
}

export type BatchRow = Record<string, unknown>;

export interface BatchRunner {
  /** `{{now}}` in a statement is the adapter's clock in UTC Unix milliseconds. */
  runBatch(statements: readonly BatchStatement[]): Promise<BatchRow[][]>;
}

export class GuardFailedError extends Error {
  constructor(readonly guard: string) {
    super(`Store precondition failed (${guard})`);
    this.name = "GuardFailedError";
  }
}

/** A statement that fails the batch unless the SQL condition holds. */
export function guard(
  name: string,
  condition: string,
  args: Readonly<Record<string, unknown>> = {},
): BatchStatement {
  // json('') is malformed and raises an error that rolls the batch back.
  return {
    sql: `SELECT json(CASE WHEN ${condition} THEN 'true' ELSE '' END) AS ok`,
    args,
    guard: name,
  };
}

/** The lease guard every fenced write starts with. */
export function leaseGuard(lease: {
  holderId: string;
  fence: number;
}): BatchStatement {
  return guard(
    "lease",
    `EXISTS (
    SELECT 1 FROM manager_lease
    WHERE id = 1 AND holder_id = $leaseHolder AND fence = $leaseFence AND lease_until > {{now}}
  )`,
    { $leaseHolder: lease.holderId, $leaseFence: lease.fence },
  );
}
