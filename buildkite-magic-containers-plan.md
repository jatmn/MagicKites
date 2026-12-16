# MagicKites roadmap

MagicKites is preparing for private operator pilots. See the [README](README.md)
for features on `main`, the [manual runner guide](docs/quickstart.md) and
[manager deployment guide](docs/managed-deployment.md) for setup, and the
[original implementation plan](https://github.com/jatmn/MagicKites/blob/ffcd21f0a363e6ee37d7de4368c5d440554a5df7/buildkite-magic-containers-plan.md)
for the design and earlier acceptance criteria.

## Validate private pilots

| Pilot                        | Remaining acceptance work                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manual runner                | Deploy a pinned image on Bunny. Verify private checkout, artifact retrieval, intentional failure, cancellation, restart, and two parallel jobs on separate runners. Have a second operator follow the quickstart from a fresh account setup. [Runner pilot checks](docs/quickstart.md#run-the-pilot-checks)                                                                                                            |
| Manager ingress and database | Verify GitHub sign-in and grant changes, host forwarding, cross-user cache isolation, and CDN stream latency. Exercise Bunny Database token scope and rotation, atomic batches, lease takeover and failover on a disposable database. Have a second operator install the manager. [Manager preflight](docs/managed-deployment.md#validate-before-enabling-writes)                                                      |
| Scoped provider access       | Verify all-app inventory and pagination, app creation and quota rejection, registration tags, paused and busy state, pause expiry and renewal, resume, scoped deletion, and metrics and log responses with the intended keys. Record results and applicable fallbacks in the [provider capability record](docs/provider-capabilities.md).                                                                              |
| Managed lifecycle            | Scale a disposable pool from one runner to three, down to one, drain to zero, then start again. Exercise schedule and activity timer boundaries, a missed registration, a lost create response with stale inventory, and an overlapping manager redeploy. Verify that long jobs finish and upload artifacts, operator-owned pauses remain, and unrelated apps stay untouched.                                          |
| Upgrade and rollback         | Test two private image versions by registry digest. Confirm pinned installs stay pinned, create-first replacement waits for the targeted smoke job, and the controller can resume or roll back an interrupted upgrade after the browser closes and the manager restarts. Verify the successor handles a representative workload. [Private upgrade procedure](docs/managed-deployment.md#pilot-an-upgrade-and-rollback) |
| Metering and budget          | Compare usage estimates with Bunny's charges during work, idle time, and shutdown. Verify warnings, blocked growth, and a drained cutoff with a running job. Measure one representative week against the same pipeline on the current runner. Include queue wait, time to registration, checkout and job duration, successful builds, resource charges, and the manager and database's own costs.                      |

Keep provider writes off on the target installation during preflight. Set
`BK_BUNNY_VERIFIED` only for checks an operator has passed on disposable
resources. Record sanitized results under [Pilot results](#pilot-results) and
provider-specific observations in the capability record.

## Publish a release

- After pilot acceptance and launch approval, build both images from the same
  version tag. Resolve and test their Linux AMD64 registry digests. Publish the
  images, matching templates, `release.json`, checksums, and release notes.
- Verify that a fresh installation can fetch and deploy the assets, and that
  the manager discovers the release through its configured channel. Use the
  [release tooling](tools/README.md) for the asset format and validation.
- Confirm Bunny's third-party gallery submission process separately. The
  project-owned templates can ship independently.

## Deferred feature ideas

- **Rolling pool configuration changes.** Apply eligible name, region, queue,
  or credential changes by replacing runners. The current editor requires a
  drained pool and applies changes to future runners.
- **Queue-driven wake and per-job runners.** Evaluate Buildkite Stacks only if
  pilot measurements justify it. Measure cold starts and check reservation
  expiry, cancellation, quota limits, and orphan cleanup.
  [Buildkite Stacks API](https://buildkite.com/docs/apis/agent-api/stacks)
- **Additional runner layouts.** Explore spreading a pool across regions, a
  database sidecar recipe, and in-place pod recreation. Revisit scoped
  permissions before considering pod recreation.
- **Additional reporting.** Explore queue backlog once a reliable source is
  verified, richer per-runner history and live charts, CSV exports for audit
  and usage, and metering for allocated volumes or IPs if those resources are
  added.

## Pilot results

Record each run's date, source commit, image digests, agent version, region,
scenario results, and any remaining gates. Use redacted job or build IDs and
keep credentials and raw provider responses out of the record. For the measured
week, record the comparison baseline and distinguish provider charges from
modeled estimates.
