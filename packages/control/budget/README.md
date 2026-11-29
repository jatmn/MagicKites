# Monthly budget policy

`evaluatePoolBudgets` takes one clock reading, the current fleet and target-pool budget states, and an estimated reservation for an operation that adds capacity. Pass `null` for evaluation without an increase. Both scopes must use the same admission snapshot. Use integer USD microdollars. Supply certified, complete coverage from the start of the current UTC month, and use a conservative maximum age measured from the coverage timestamp.

Pending reservations reduce admission headroom. Exhaustion uses verified spend plus the configured safety reserve. A zero limit or a safety reserve covering the entire limit establishes exhaustion even without a usage sample. A missing or stale measurement prevents growth under an enforcing budget and leaves reductions available. The returned hold records the trigger separately from the current policy and usage so re-evaluation can preserve it across a policy edit or a month boundary.

Persist each scope's evaluated hold and `holdGeneration` in the admission transaction. Start the generation at zero for a new scope and retain it after clearing a hold. A shutdown decision requests one pending stop per affected pool. Use the store's idempotent operation path and wait for verified job drain before retiring a runner.

Reserve growth against both budgets atomically. Immediately before the provider call, verify the operation still owns its reservation, include it in both outstanding reservation totals, and call `evaluatePoolBudgets` with an incremental amount of `0`. The recheck denies the increase if updated usage leaves too little headroom to cover the outstanding reservations in either scope.

Resolve the release scope and load its current state on the server. Pass the authenticated principal's `release-hold` capability check for that scope as the `releaseBudgetHold` authorization callback. The request supplies the confirmation, expected scope, hold generation and policy revision. In the same transaction, confirm fresh usage for the current month, clear the matching hold, and record the acknowledgement. Re-evaluate both budget scopes before admitting growth.

## Usage estimate

`estimateUsage` in `usage.ts` estimates runner cost over one period from per-pod metric buckets. Each pod hour uses its hourly bucket when there is one and its five-minute buckets otherwise, so nothing is counted twice. It prices consumed core-hours, memory in 64 MB blocks rounded up per bucket, and egress per decimal GB, each with the rate card in effect at the bucket's start, in integer microdollars. Missing minutes are reported as coverage and never priced as zero. Given the pods' lifetimes, a span of a pod's life with no bucket at all, such as a manager outage longer than the roll-up can rebuild, counts as missing too. Minutes without a rate card are reported as unpriced. Totals are broken down by pool, region and UTC day.

The month-end forecast averages the last complete UTC days of the period, up to seven. It is suppressed until a full day is measured, when the month so far or a recent day measured less than 95% of its expected pod-minutes, or when any of the month's usage has no rate card.

The estimate counts as `validated-estimate` only once the operator records the `usage-estimate` pilot check in `BK_BUNNY_VERIFIED`, after comparing it with Bunny's accrued charges. Until then it is `unverified`, which an enforcing budget treats as no usage.
