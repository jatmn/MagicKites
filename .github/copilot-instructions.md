# Review guidance

Apply [the repository rules](../AGENTS.md#test-cost-and-review) when reviewing
changes. Flag redundant tests, repeated fixtures, unrelated rewrites, expensive
setup or waits, and lost regression checks. Point to a changed line and a smaller
fix. Treat a current test cost `CHANGES_REQUESTED` as blocking. Inspect the
reason for excess growth and the retained coverage on cleanup PRs.
