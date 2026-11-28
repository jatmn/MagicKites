# Monthly budget policy

`evaluatePoolBudgets` takes one clock reading, the current fleet and target-pool budget states, and an estimated reservation for an operation that adds capacity. Pass `null` for evaluation without an increase. Both scopes must use the same admission snapshot. Use integer USD microdollars. Supply certified, complete coverage from the start of the current UTC month, and use a conservative maximum age measured from the coverage timestamp.

Pending reservations reduce admission headroom. Exhaustion uses verified spend plus the configured safety reserve. A missing or stale measurement prevents growth under an enforcing budget and leaves reductions available. A zero limit applies even without metering evidence. The returned hold records the trigger separately from the current policy and usage so re-evaluation can preserve it across a policy edit or a month boundary.

Persist the evaluated hold in the same transaction that makes admission decisions. A shutdown decision requests one pending stop per affected pool. Use the store's idempotent operation path and wait for verified job drain before retiring a runner. Reserve growth against both budgets atomically and re-evaluate it immediately before any provider operation.

`releaseBudgetHold` requires an authenticated, scope-authorized Admin's confirmation tied to the selected hold and current policy revision. Confirm with fresh usage for the current month, record the acknowledgement, and re-evaluate both budget scopes before admitting growth.
