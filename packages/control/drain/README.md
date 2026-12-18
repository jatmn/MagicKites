# Runner retirement

`beginRetirement` and `advanceRetirement` decide one bounded step of an elective retirement, including the drain used for idle scale-down and replacement. They use supplied UTC Unix milliseconds, recorded identities, provider observations, current authority, and a final usage receipt. Run the package's focused tests with Bun 1.5.0.

```sh
bun install --frozen-lockfile
bun run check
bun test
```

## Decision and dispatch contract

- Bind the attempt to an immutable operation and runner ID, pool, exact planned app name and prefix, image repository and digest, pod, registration and Buildkite queue. Supply complete queue and app membership. For absence, use a confirmed missing Bunny app and verified disconnection of that same registration. Provider errors belong in unknown observations.
- Record the generation for the idle timer's scope. The caller updates it when a job arrives or finishes between polls and supplies a new attempt after a fresh quiet interval. Include assigned, running, and cleaning-up work through the end of agent cleanup.
- Supply the oldest provider timestamp in each observation. The model accepts evidence less than 30 seconds old and limits the send window to five seconds with a ten-second request deadline. The dispatcher must persist the proposed readback phase using the current operation and database lease fence before sending a command. Recheck the send window, current authority, fence, activity when retiring, any independent stop that retains the pause, and the exact pause preconditions immediately before dispatch. Every command targets one recorded app or registration.
- Before delete, collect final usage for the exact app, pod and registration behind the attributed pause. Include its generation and collection time. Supply a newer observation of identity, idleness and pause after the receipt. A receipt older than 30 seconds must be collected again before deletion. Immediately before sending DELETE, also recheck the recorded Bunny app ID, name, repository and digest, that its only pod is the recorded pod, and that complete Buildkite membership identifies only the recorded registration on the expected queue with the matching app, pod and release tags. Skip DELETE if any precondition changes or cannot be verified.
- If the dispatcher can prove it never sent a persisted proposal, use `recordUnsentDispatch` to commit the returned state under the current lease fence, conditional on the exact operation and persisted proposal version. Serialize this update with dispatch and prevent any later send of the skipped proposal. Continue readback if dispatch may have started, if proof was lost during a restart, or if the update cannot be confirmed. A timeout, lost response or unchanged provider state alone gives no proof of a skip.
- A skipped resume keeps the original cleanup deadline and requires a new observation after the skip. At the deadline, an unresolved owned pause reaches `needs-attention` and keeps its fence. If a resume may have been sent, continue its command readback before attempting cleanup again. The dispatcher can still record a proven skip of that exact proposal.
- Read back mutations using observations taken after their send and request windows. An unverified effect reaches `needs-attention` with the unresolved effect and its timestamps or pause ownership still recorded. Keep the write fence and continue bounded readback so delayed provider reconciliation can settle the operation. For an operator pause or a shutdown that still needs the pause, preserve it. When abandoning elective work, verify the exact surviving registration's app, pod, queue and release even if additional pods or registrations exist. Resume only with known activity, the attributed note and the exact finite expiry. Resuming allows dispatch without interrupting a running job.

## Pilot gates

Keep mutation gates disabled until the operator verifies scoped Bunny read and delete on disposable apps, exact app and pod tags on Buildkite registrations, and that an observed per-agent pause prevents new dispatch while existing work finishes. Confirm pause note and expiry can be read reliably, that externally paused agents stay paused, and that ownership can be rechecked before resume. The provider calls span two services and the pause preflight and delete cannot be atomic. A failed or ambiguous pilot leaves automatic retirement disabled.

A plan with `shutdown: true` is a shutdown drain: it pauses the runner even while a job runs, so the agent takes no new work, keeps that pause while the job finishes (`wait`, reason `job-running`), and deletes the runner once it is idle. At its deadline it releases its pause like any drain; the control loop's next attempt pauses again. An elective drain still takes only an idle runner and gives up when work arrives.

A person's forced replacement (`replace-runner` with `force: true`, from **Force update**) deliberately bypasses these decisions. The engine removes that one runner even while it is paused by someone else or runs a job, after the person confirms that the job ends. It is never used by the control loop, a retry or any other retirement. See the [engine](../engine/README.md).

The manager supplies durable storage, the fenced dispatcher, authorization, provider readbacks and usage collection. Persistent shutdown intent and replacement creation use separate control-loop behavior.
