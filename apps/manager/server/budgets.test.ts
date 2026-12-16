import { expect, test } from "bun:test";
import { GitHubGrants } from "../auth/grants.ts";
import { setBudgetPolicy } from "../../../packages/control/store/budget.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import { createBudgetRoutes } from "./budgets.ts";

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

    await setBudgetPolicy(store, {
      scope: { kind: "fleet", id: "*" },
      expectedRevision: 0,
      mode: "block",
      limitMicrodollars: 1_000_000,
      reserveMicrodollars: 100_000,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 50_000,
      actorId: "1234",
      now,
    });
    await setBudgetPolicy(store, {
      scope: { kind: "pool", id: "pool-ok" },
      expectedRevision: 0,
      mode: "warn",
      limitMicrodollars: 500_000,
      reserveMicrodollars: 0,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
      actorId: "1234",
      now,
    });
    await setBudgetPolicy(store, {
      scope: { kind: "pool", id: "pool-reserve" },
      expectedRevision: 0,
      mode: "warn",
      limitMicrodollars: 500_000,
      reserveMicrodollars: 150_000,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
      actorId: "1234",
      now,
    });
    await setBudgetPolicy(store, {
      scope: { kind: "pool", id: "pool-incomplete" },
      expectedRevision: 0,
      mode: "block",
      limitMicrodollars: 500_000,
      reserveMicrodollars: 0,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
      actorId: "1234",
      now,
    });
    await setBudgetPolicy(store, {
      scope: { kind: "pool", id: "pool-wrong-period" },
      expectedRevision: 0,
      mode: "block",
      limitMicrodollars: 100_000,
      reserveMicrodollars: 0,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
      actorId: "1234",
      now,
    });
    await setBudgetPolicy(store, {
      scope: { kind: "pool", id: "pool-over" },
      expectedRevision: 0,
      mode: "shutdown",
      limitMicrodollars: 200_000,
      reserveMicrodollars: 0,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
      actorId: "1234",
      now,
    });
    await setBudgetPolicy(store, {
      scope: { kind: "pool", id: "pool-zero" },
      expectedRevision: 0,
      mode: "block",
      limitMicrodollars: 0,
      reserveMicrodollars: 0,
      warningMicrodollars: null,
      runnerAllowanceMicrodollars: 0,
      actorId: "1234",
      now,
    });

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

    await store.runBatch([
      // Fleet: complete current-period spend (250k) + active reservation (50k) against 1M limit, with a prior-period hold.
      stateStatement(
        "fleet",
        "*",
        {
          mode: "block",
          latchedAtMs: janStart + 1_000,
          periodStartMs: janStart,
          policyRevision: 1,
          reason: "exhausted",
          spendMicrodollars: 1_000_000,
          coveredThroughMs: janStart + 1_000,
        },
        {
          periodStartMs: febStart,
          coveredThroughMs: now - 60_000,
          spendMicrodollars: 250_000,
          complete: true,
          source: "validated-estimate",
        },
      ),
      // pool-ok: complete current-period spend (100k) + active reservation (50k) against 500k limit, no hold.
      stateStatement("pool", "pool-ok", null, {
        periodStartMs: febStart,
        coveredThroughMs: now - 60_000,
        spendMicrodollars: 100_000,
        complete: true,
        source: "validated-estimate",
      }),
      // pool-reserve: warn-mode pool with 150k reserve and 100k spend against 500k limit -> 400k remaining
      // (warn mode applies no reserve headroom during admission).
      stateStatement("pool", "pool-reserve", null, {
        periodStartMs: febStart,
        coveredThroughMs: now - 60_000,
        spendMicrodollars: 100_000,
        complete: true,
        source: "validated-estimate",
      }),
      // pool-incomplete: incomplete usage (complete: false) must not report 0% used / 100% remaining.
      stateStatement("pool", "pool-incomplete", null, {
        periodStartMs: febStart,
        coveredThroughMs: now - 60_000,
        spendMicrodollars: 0,
        complete: false,
        source: "validated-estimate",
      }),
      // pool-wrong-period: prior-month usage must not report current-month utilization.
      stateStatement("pool", "pool-wrong-period", null, {
        periodStartMs: janStart,
        coveredThroughMs: janStart + 60_000,
        spendMicrodollars: 90_000,
        complete: true,
        source: "validated-estimate",
      }),
      // pool-over: overspent (250k on 200k limit) with a current-period hold.
      stateStatement(
        "pool",
        "pool-over",
        {
          mode: "shutdown",
          latchedAtMs: febStart + 1_000,
          periodStartMs: febStart,
          policyRevision: 1,
          reason: "exhausted",
          spendMicrodollars: 250_000,
          coveredThroughMs: febStart + 1_000,
        },
        {
          periodStartMs: febStart,
          coveredThroughMs: now - 60_000,
          spendMicrodollars: 250_000,
          complete: true,
          source: "validated-estimate",
        },
      ),
      // pool-zero: zero limit leaves utilizationRatio null and remainingMicrodollars 0.
      stateStatement("pool", "pool-zero", null, {
        periodStartMs: febStart,
        coveredThroughMs: now - 60_000,
        spendMicrodollars: 0,
        complete: true,
        source: "validated-estimate",
      }),
      // pool-nolimit: no limit configured leaves utilizationRatio and remainingMicrodollars null.
      stateStatement("pool", "pool-nolimit", null, {
        periodStartMs: febStart,
        coveredThroughMs: now - 60_000,
        spendMicrodollars: 50_000,
        complete: true,
        source: "validated-estimate",
      }),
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

    // Fleet: 1_000_000 limit - 100_000 reserve - 250_000 spend - 50_000 reserved = 600_000 spendable remaining.
    expect(byKey.get("fleet")).toMatchObject({
      utilizationRatio: 0.3,
      remainingMicrodollars: 600_000,
      holdFromPriorPeriod: true,
    });
    expect(byKey.get("pool-ok")).toMatchObject({
      utilizationRatio: 0.3,
      remainingMicrodollars: 350_000,
      holdFromPriorPeriod: false,
    });
    expect(byKey.get("pool-reserve")).toMatchObject({
      utilizationRatio: 0.2,
      remainingMicrodollars: 400_000,
      holdFromPriorPeriod: false,
    });
    expect(byKey.get("pool-incomplete")).toMatchObject({
      utilizationRatio: null,
      remainingMicrodollars: null,
      holdFromPriorPeriod: false,
    });
    expect(byKey.get("pool-wrong-period")).toMatchObject({
      utilizationRatio: null,
      remainingMicrodollars: null,
      holdFromPriorPeriod: false,
    });
    expect(byKey.get("pool-over")).toMatchObject({
      utilizationRatio: 1.25,
      remainingMicrodollars: 0,
      holdFromPriorPeriod: false,
    });
    expect(byKey.get("pool-zero")).toMatchObject({
      utilizationRatio: null,
      remainingMicrodollars: 0,
      holdFromPriorPeriod: false,
    });
    expect(byKey.get("pool-nolimit")).toMatchObject({
      utilizationRatio: null,
      remainingMicrodollars: null,
      holdFromPriorPeriod: false,
    });
  } finally {
    store.close();
  }
});
