import { expect, test } from "bun:test";
import { GitHubGrants } from "../auth/grants.ts";
import type { BudgetMode } from "../../../packages/control/budget/budget.ts";
import {
  setBudgetPolicy,
  type BudgetScopeKey,
} from "../../../packages/control/store/budget.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import { createBudgetRoutes } from "./budgets.ts";

const pool = (id: string) => ({ kind: "pool", id }) as const;

/** A hold latched one second into a period. */
const exhausted = (
  mode: string,
  periodStartMs: number,
  spendMicrodollars: number,
) => ({
  mode,
  latchedAtMs: periodStartMs + 1_000,
  periodStartMs,
  policyRevision: 1,
  reason: "exhausted",
  spendMicrodollars,
  coveredThroughMs: periodStartMs + 1_000,
});

test("GET /v1/budgets derives utilizationRatio, remainingMicrodollars, and holdFromPriorPeriod safely", async () => {
  const now = Date.UTC(2027, 1, 15, 12, 0, 0);
  const febStart = Date.UTC(2027, 1, 1);
  const janStart = Date.UTC(2027, 0, 1);

  const store = new SqliteControlStore(":memory:", () => now);
  try {
    const lease = store.claimLease("leader", 60_000)!;
    expect(store.applyMigrations(lease)).toBe(true);

    const pools = [
      "pool-ok",
      "pool-reserve",
      "pool-incomplete",
      "pool-wrong-period",
      "pool-over",
      "pool-zero",
      "pool-nolimit",
    ];
    await store.runBatch(
      pools.map((poolId) => ({
        sql: `INSERT INTO pools (pool_id, org_slug, cluster_id, queue_id, queue_key, region, registry_id,
              name_pattern, encrypted_agent_token, desired_version)
            VALUES ($poolId, 'org', 'cluster', 'queue', $poolId, 'DE', 'registry', 'ci-%02d', x'CAFE', '1.0.0')`,
        args: { $poolId: poolId },
      })),
    );

    const setPolicy = (
      scope: BudgetScopeKey,
      mode: BudgetMode,
      limitMicrodollars: number,
      reserveMicrodollars = 0,
      runnerAllowanceMicrodollars = 0,
    ) =>
      setBudgetPolicy(store, {
        scope,
        expectedRevision: 0,
        mode,
        limitMicrodollars,
        reserveMicrodollars,
        warningMicrodollars: null,
        runnerAllowanceMicrodollars,
        actorId: "1234",
        now,
      });
    await setPolicy(
      { kind: "fleet", id: "*" },
      "block",
      1_000_000,
      100_000,
      50_000,
    );
    await setPolicy(pool("pool-ok"), "warn", 500_000);
    await setPolicy(pool("pool-reserve"), "warn", 500_000, 150_000);
    await setPolicy(pool("pool-incomplete"), "block", 500_000);
    await setPolicy(pool("pool-wrong-period"), "block", 100_000);
    await setPolicy(pool("pool-over"), "shutdown", 200_000);
    await setPolicy(pool("pool-zero"), "block", 0);

    const stateStatement = (
      kind: string,
      id: string,
      hold: unknown,
      usage: unknown,
    ) => ({
      sql: `INSERT INTO budget_state (scope_kind, scope_id, hold_json, hold_generation, usage_json, evaluated_at, version)
            VALUES ($kind, $id, $hold, $gen, $usage, $now, 1)
            ON CONFLICT (scope_kind, scope_id) DO UPDATE SET
              hold_json = excluded.hold_json, hold_generation = excluded.hold_generation, usage_json = excluded.usage_json`,
      args: {
        $kind: kind,
        $id: id,
        $hold: hold ? JSON.stringify(hold) : null,
        $gen: hold ? 1 : 0,
        $usage: JSON.stringify(usage),
        $now: now,
      },
    });

    // Complete current-period usage, unless the case says otherwise.
    const spent = (spendMicrodollars: number, changes: object = {}) => ({
      periodStartMs: febStart,
      coveredThroughMs: now - 60_000,
      spendMicrodollars,
      complete: true,
      source: "validated-estimate",
      ...changes,
    });
    await store.runBatch([
      // Fleet: complete current-period spend (250k) + active reservation (50k) against 1M limit, with a prior-period hold.
      stateStatement(
        "fleet",
        "*",
        exhausted("block", janStart, 1_000_000),
        spent(250_000),
      ),
      // pool-ok: complete current-period spend (100k) + active reservation (50k) against 500k limit, no hold.
      stateStatement("pool", "pool-ok", null, spent(100_000)),
      // pool-reserve: warn-mode pool with 150k reserve and 100k spend against 500k limit -> 400k remaining
      // (warn mode applies no reserve headroom during admission).
      stateStatement("pool", "pool-reserve", null, spent(100_000)),
      // pool-incomplete: incomplete usage (complete: false) must not report 0% used / 100% remaining.
      stateStatement(
        "pool",
        "pool-incomplete",
        null,
        spent(0, { complete: false }),
      ),
      // pool-wrong-period: prior-month usage must not report current-month utilization.
      stateStatement(
        "pool",
        "pool-wrong-period",
        null,
        spent(90_000, {
          periodStartMs: janStart,
          coveredThroughMs: janStart + 60_000,
        }),
      ),
      // pool-over: overspent (250k on 200k limit) with a current-period hold.
      stateStatement(
        "pool",
        "pool-over",
        exhausted("shutdown", febStart, 250_000),
        spent(250_000),
      ),
      // pool-zero: zero limit leaves utilizationRatio null and remainingMicrodollars 0.
      stateStatement("pool", "pool-zero", null, spent(0)),
      // pool-nolimit: no limit configured leaves utilizationRatio and remainingMicrodollars null.
      stateStatement("pool", "pool-nolimit", null, spent(50_000)),
      {
        sql: `INSERT INTO operations (id, pool_id, request_key, request_hash, expected_revision, kind, affects_capacity,
                target_json, initiator_type, initiator_id, reason, policy_revision, phase, next_at, deadline)
              VALUES ('op-1', 'pool-ok', 'req-1', 'hash', 0, 'scale', 1, '{}', 'system', 'control-loop', 'queue', 0, 'apply', $now, $until)`,
        args: { $now: now, $until: now + 600_000 },
      },
      {
        sql: `INSERT INTO capacity_reservations (operation_id, scope_kind, scope_id, instances, allowance_microdollars, reserved_at, covered_until)
              VALUES ('op-1', 'fleet', '*', 1, 50000, $now, $until), ('op-1', 'pool', 'pool-ok', 1, 50000, $now, $until)`,
        args: { $now: now, $until: now + 600_000 },
      },
    ]);

    const route = createBudgetRoutes({
      readPrincipal: async () => ({
        githubUserId: 1234,
        login: "admin",
        role: "admin",
      }),
      grants: new GitHubGrants("1234:admin:*"),
      store,
      now: () => now,
    });

    const response = await route(
      new Request("https://example.test/v1/budgets"),
    );
    expect(response.status).toBe(200);
    const data = (await response.json()) as {
      budgets: Array<{
        scope: { kind: "fleet" } | { kind: "pool"; poolId: string };
        utilizationRatio: number | null;
        remainingMicrodollars: number | null;
        holdFromPriorPeriod: boolean;
      }>;
    };
    const byKey = new Map(
      data.budgets.map((budget) => [
        budget.scope.kind === "fleet" ? "fleet" : budget.scope.poolId,
        budget,
      ]),
    );

    for (const [key, ratio, remaining, prior] of [
      // Fleet: 1_000_000 limit - 100_000 reserve - 250_000 spend - 50_000 reserved = 600_000 spendable remaining.
      ["fleet", 0.3, 600_000, true],
      ["pool-ok", 0.3, 350_000, false],
      ["pool-reserve", 0.2, 400_000, false],
      ["pool-incomplete", null, null, false],
      ["pool-wrong-period", null, null, false],
      ["pool-over", 1.25, 0, false],
      ["pool-zero", null, 0, false],
      ["pool-nolimit", null, null, false],
    ] as const)
      expect(byKey.get(key), key).toMatchObject({
        utilizationRatio: ratio,
        remainingMicrodollars: remaining,
        holdFromPriorPeriod: prior,
      });
  } finally {
    store.close();
  }
});
