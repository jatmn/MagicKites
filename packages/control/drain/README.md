# Runner retirement

`beginRetirement` and `advanceRetirement` decide one bounded step of an elective retirement, including the drain used for idle scale-down and replacement. They use supplied UTC Unix milliseconds, recorded identities, provider observations, current authority, and a final usage receipt. Run the package's focused tests with Bun 1.4.4.

```sh
bun install --frozen-lockfile
bun run check
bun test
```

## Decision and dispatch contract

- Bind the attempt to an immutable operation and runner ID, pool, exact planned app name and prefix, image repository and digest, pod, registration and Buildkite queue. Supply complete queue and app membership. For absence, use a confirmed missing Bunny app and verified disconnection of that same registration. Provider errors belong in unknown observations.
- Record the generation for the idle timer's scope. The caller updates it when a job arrives or finishes between polls and supplies a new attempt after a fresh quiet interval. Include assigned, running, and cleaning-up work through the end of agent cleanup.
- Supply the oldest provider timestamp in each observation. The model accepts evidence less than 30 seconds old and limits the send window to five seconds with a ten-second request deadline. The dispatcher must persist the proposed readback phase using the current operation and database lease fence before sending a command. Recheck current authority, fence, activity when retiring, any independent stop that retains the pause, and the exact pause preconditions immediately before dispatch. A discarded or interrupted proposal remains subject to readback. Every command targets one recorded app or registration.
- Before delete, collect final usage for the exact app, pod and registration behind the attributed pause. Include its generation and collection time. Supply a newer observation of identity, idleness and pause after the receipt. A receipt older than 30 seconds must be collected again before deletion.
- Read back mutations using observations taken after their send and request windows. An unverified effect reaches `needs-attention` with the unresolved effect and its timestamps or pause ownership still recorded. Keep the write fence and continue bounded readback so delayed provider reconciliation can settle the operation. For an operator pause or a shutdown that still needs the pause, preserve it. When abandoning elective work, resume only the surviving registration with verified activity, the attributed note and the exact finite expiry. Resuming allows dispatch without interrupting a running job.

## Pilot gates

Keep mutation gates disabled until the operator verifies scoped Bunny read and delete on disposable apps, exact app and pod tags on Buildkite registrations, and that an observed per-agent pause prevents new dispatch while existing work finishes. Confirm pause note and expiry can be read reliably, that externally paused agents stay paused, and that ownership can be rechecked before resume. The provider calls span two services and the pause preflight and delete cannot be atomic. A failed or ambiguous pilot leaves automatic retirement disabled.

The manager supplies durable storage, the fenced dispatcher, authorization, provider readbacks and usage collection. Persistent shutdown intent, pause transfer or renewal, and replacement creation use separate control-loop behavior.
