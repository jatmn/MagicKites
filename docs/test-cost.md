# Test cost

MagicKites aims for about **30 nonblank test and fixture lines per 100 production
lines**. This estimates maintenance cost. It cannot tell which lines executed or
whether a regression would fail. Follow [the review rules](../AGENTS.md#test-cost-and-review)
and track existing debt in [#385](https://github.com/jatmn/MagicKites/issues/385).

## Check a change

Run `bun scripts/test-cost.ts` for the same calculation as `bun run lint`.
Locally the diff includes nonignored new files and uses lint's merge base
(`LINT_BASE_REF`, then `origin/main`, `main` or `HEAD`). Use
`bun scripts/test-cost.ts --inventory` for the committed HEAD totals.

- **100 additions plus deletions** in tests and fixtures trigger a warning,
  even if the rewrite is neutral or shrinks the suite.
- **At least 30 net new test lines** exceeding 30% of net production growth
  require a nonempty `Test cost:` line in the PR description. This includes
  test-only additions. The required `verify` check compares the PR merge with
  its first parent and runs again on PR edits. Local lint warns. Reviewers
  assess the reason. Keep it on one line, for example
  `Test cost: the in-memory store cannot test upgrades of live databases.`
- Package and control-store verification report the slowest passing Bun
  case per invocation if it takes at least two seconds. Compare like-for-like
  timings before attributing a regression. Timing alone never fails a build.

Test and fixture directories, snapshots under `__snapshots__`, JS/TS
`.test` and `.spec` files, runner smoke and OOM checks count as tests. Production
covers JS/TS, HTML, CSS, SQL, Python, shell, Dockerfiles and runner hooks in
`apps/`, `packages/`, `tools/` and `runner/`. General CI tooling, manifests
and documentation outside test directories are excluded. Moves count on both
sides. The estimate uses paths, so keep shared test helpers in a test directory.

## Read or refresh a report

On PRs to `main`, GitHub Actions updates one comment on open, reopen, new commits,
edits and readiness for review. It skips an empty diff unless a report already
exists or the PR includes a `Test cost:` explanation. Anyone who can edit the bot
comment can tick **🔄 Re-run test cost** to recompute it, reset the checkbox and
reconcile the bot review without running the suites. After a failed refresh,
uncheck it and tick it again.

**Added** compares additions. **Net** uses net growth and shows `n/a` when
production did not grow. **Base** and **After merge** use independent inventories.
The gap is the number of test lines above 30% of production, floored at zero.
A cleanup gets credit for net test lines removed, capped at the gap reduction.
Removing ten test lines and ten production lines closes seven lines of the gap.
Overall progress since [#385](https://github.com/jatmn/MagicKites/issues/385)
includes production changes.

For automation, read the latest `github-actions[bot]` comment beginning with
`<!-- magickites-test-cost -->`. Match the full SHA in the next line, for example
`<!-- test-cost state=CHANGES_REQUESTED head=FULL_SHA -->`. Recheck after a
description edit even when the SHA stays the same. A stale or missing report
cannot establish a pass.

- 🚫 **CHANGES_REQUESTED** blocks the PR. Consolidate duplicate tests or explain
  the unique failure and why a cheaper check cannot catch it.
- 🔎 **ADVISORY** asks for a review of cleanup, churn, explained growth or
  production additions without test edits.
- ✅ **PASS** means this policy has no finding. ℹ️ **NO_CHANGES** means no
  counted lines changed. Check other CI and reviews separately.

The report workflow runs trusted default-branch code on `pull_request_target`
and edits to the bot checkbox. It reads Git objects without checking out or
executing the PR. If GitHub is still preparing the merge, or if the merge,
head or explanation status changes during measurement, the reporter retries
with increasing delays for about two minutes. If no stable result is available,
the job fails and leaves the previous report untouched.
The bot requests changes once per unresolved violation and dismisses only its
own marked requests on resolution. It never approves. On its own PRs, or if
GitHub denies review writes, rely on the comment and required check. Investigate
any failed report workflow and stale review before merging.

## Review bot configuration

For Pullfrog custom review instructions and other hosted reviewers, use the
following prompt. Check that CodeRabbit includes the root `AGENTS.md` in its
code guidelines. Copilot also has repository instructions in `.github/`.

> Apply the Test cost and review section of AGENTS.md. Flag duplicate fixtures,
> avoidable rewrites, repeated startup, waits and weakened coverage. Cite the
> changed line and a smaller fix. Treat a current CHANGES_REQUESTED as blocking.
> Check explanations against the diff and verify the surviving regression case
> for removals. Distinguish measured slowdowns from suspected cost.
