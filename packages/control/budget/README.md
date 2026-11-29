# Monthly budget policy

`evaluatePoolBudgets` takes one clock reading, the current fleet and target-pool budget states, and an estimated reservation for an operation that adds capacity. Pass `null` for evaluation without an increase. Both scopes must use the same admission snapshot. Use integer USD microdollars. Supply certified, complete coverage from the start of the current UTC month, and use a conservative maximum age measured from the coverage timestamp.

Pending reservations reduce admission headroom. Exhaustion uses verified spend plus the configured safety reserve. A zero limit or a safety reserve covering the entire limit establishes exhaustion even without a usage sample. A missing or stale measurement prevents growth under an enforcing budget and leaves reductions available. The returned hold records the trigger separately from the current policy and usage so re-evaluation can preserve it across a policy edit or a month boundary.

Persist each scope's evaluated hold and `holdGeneration` in the admission transaction. Start the generation at zero for a new scope and retain it after clearing a hold. A shutdown decision requests one pending stop per affected pool. Use the store's idempotent operation path and wait for verified job drain before retiring a runner.

Reserve growth against both budgets atomically. Immediately before the provider call, verify the operation still owns its reservation, include it in both outstanding reservation totals, and call `evaluatePoolBudgets` with an incremental amount of `0`. The recheck denies the increase if updated usage leaves too little headroom to cover the outstanding reservations in either scope.

Resolve the release scope and load its current state on the server. Pass the authenticated principal's `release-hold` capability check for that scope as the `releaseBudgetHold` authorization callback. The request supplies the confirmation, expected scope, hold generation and policy revision. In the same transaction, confirm fresh usage for the current month, clear the matching hold, and record the acknowledgement. Re-evaluate both budget scopes before admitting growth.

## Usage estimate

`estimateUsage` in `usage.ts` estimates runner cost over one period from per-pod metric buckets. Each pod hour uses its hourly bucket when there is one and its five-minute buckets otherwise, so nothing is counted twice. It prices consumed core-hours, memory from each pod bucket's stored 64 MB block-minutes (each minute rounded up, so an hour costs the same before and after it rolls up; older buckets without them round their average up), and egress per decimal GB, each with the rate card in effect at the bucket's start, in integer microdollars. Missing minutes are reported as coverage and never priced as zero. A minute counts as measured only when CPU, memory and egress all were; buckets don't say which minutes each missed, so the count is the fewest the three can share. Given the pods' lifetimes, a span of a pod's life with no bucket at all, such as a manager outage longer than the roll-up can rebuild, counts as missing too, including a live runner's pod that no successful read has confirmed gone. Minutes without a rate card are reported as unpriced. Totals are broken down by pool, region and UTC day.

The month-end forecast averages the last complete UTC days of the period, up to seven. It is suppressed until a full day is measured, when the month so far or a recent day measured less than 95% of its expected pod-minutes, or when any of the month's usage has no rate card.

The estimate counts as `validated-estimate` only once the operator records the `usage-estimate` pilot check in `BK_BUNNY_VERIFIED`, after comparing it with Bunny's accrued charges. Until then it is `unverified`, which an enforcing budget treats as no usage.

## Enforcement

`admission.ts` connects the policy above to the stored budgets.

- `budgetUsageOf` turns an estimate's totals into the usage a budget reads. Measured spend is scaled up by the share of expected pod-minutes missing. Usage is complete when at least 95% of them were measured and all were priced. It is a `validated-estimate` only once the `usage-estimate` pilot check is recorded.
- The control loop evaluates every scope each pass with that usage and persists latched holds through `recordBudgetEvaluations`, which refuses a write if the scope changed since it was read, such as by a release or a policy edit. If budgets can't be read at all, the pass submits and supersedes nothing, so a shutdown drain carries on.
- `admitRunner` judges one more runner against the fleet and pool budgets as stored: holds, the last evaluated usage (stale after 20 minutes) and outstanding reservations. The engine calls it before each create. The create commit re-checks both scopes' versions and the headroom after reservations, and reserves the fleet's per-runner allowance against both for 15 minutes, by when the five-minute roll-up has measured the runner. With no allowance set, nothing is reserved, and the dashboard says so for enforcing budgets.
- `describeBudget` reports a scope's standing for display without latching anything.
