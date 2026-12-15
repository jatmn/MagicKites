# Provider capability record

Managed mode relies on preview provider behavior. Recheck the affected capabilities before each managed release. The November 2026 observations below come from the [original implementation plan](https://github.com/jatmn/MagicKites/blob/ffcd21f0a363e6ee37d7de4368c5d440554a5df7/buildkite-magic-containers-plan.md#one-management-app) and used disposable apps and keys with one Magic Containers permission each and no other products. The exact day and response fixtures were not recorded in the plan. Pending rows require an operator-run pilot. A published schema establishes request and response shapes only.

## Bunny Magic Containers

The API base is `https://api.bunny.net/mc`. Send the scoped key in the `AccessKey` header. Bunny's scoped-key API guide lists Core Platform and Scripting support. The Magic Containers results below are project observations. [Public OpenAPI schema](https://api-mc.opsbunny.net/docs/public/swagger.json) · [Scoped-key authentication](https://bunny.net/docs/api-reference/scoped-api-keys)

| Date | Permission and resource scope | Endpoint or capability | Result and fallback |
| --- | --- | --- | --- |
| November 2026 | `MagicContainers.Read`, pinned to one app | `GET /apps/{appId}` and per-app reads for overview, summary, statistics and charts, logs, autoscaling, regions, endpoints and volumes | Reads succeeded. App configuration exposes environment variable values in plain text. Extract only required fields and discard the environment. |
| November 2026 | `MagicContainers.Read`, pinned to one app | `GET /apps` | Returned 403. A read-only observation can use a known app ID. Disable account-wide reconciliation until all-apps listing is verified. |
| November 2026 | `MagicContainers.Update`, app scope supported | Per-app reads and writes, including restart, pod recreate, undeploy and volume deletion | Allowed. App deletion was denied. Leave Update out of the v1 manager key because it grants destructive writes beyond pod recreation. |
| November 2026 | `MagicContainers.Delete`, app scope supported | `DELETE /apps/{appId}` | App deletion succeeded. Reads were denied. The manager needs a separate Read grant to verify ownership and deletion. |
| November 2026 | `MagicContainers.Statistics`, app scope supported | `GET /apps/{appId}/summary`, `/statistics` and `/statistics/charts` | Required for statistics charts and monthly cost summaries. Without `MagicContainers.Statistics`, Bunny returns HTTP 403 `scopedApiKey.forbidden` on `/statistics/charts` and `/summary`, disabling CPU, RAM, and cost readings. |
| November 2026 | `MagicContainers.Logs`, app scope supported | `GET /apps/{appId}/logs` and `/logs/labels` | Only log reads succeeded. This permission is unnecessary when the manager already has Read. |
| November 2026 | Magic Containers-only key | `GET /limits`, `/regions` and `/registries` | Returned 401. An Admin supplies the application quota, region and registry ID from the dashboard. Any permission from another product that grants access is still unverified. |
| November 2026 | Magic Containers-only key, including one pinned to an unrelated app | `GET /nodes` and `GET /log/forwarding` | Readable despite the app restriction. The manager has no dependency on these endpoints. |
| Pending | `MagicContainers.Create`, all apps only | `POST /apps` | The dashboard offers this grant. Test creation with environment variables, registration latency, and the quota rejection. Keep managed creation disabled until confirmed. |
| November 2026 pilot report | `MagicContainers.Read`, `{"MagicContainers":["*"]}` | `GET /apps` and `GET /apps/{appId}` | Both reads returned 200. An omitted or empty resource list refused inventory access. Creation recovery and quota admission require complete pagination. |

The intended manager key grants Create, Read, Delete, and Statistics for all apps (`{"MagicContainers":["*"]}`, with `GlobalAllow` set to `false`). Its Read grant can expose every app's environment and its Delete grant can remove any app in the account. Use a CI-only account where possible. Before any deletion, verify the app ID against the database, the pool name prefix and the expected runner image. Treat a 401 or a 403 `scopedApiKey.forbidden` as loss of the affected capability. Return a safe diagnostic and suspend writes that depend on it. Bunny scoped API key permissions cannot be edited after creation; rotate the key when changing permissions ([Rotating a Bunny scoped API key](managed-deployment.md#rotating-a-bunny-scoped-api-key)). [Scoped-key setup](https://bunny.net/docs/account/scoped-api-keys)

### Read contracts to verify

| Endpoint | Schema or recorded observation | Pending check and fallback |
| --- | --- | --- |
| `GET /apps` | The OpenAPI response has `items`, `meta` and nullable `cursor`. The next request sends the response cursor as `nextCursor`. | Confirm with multiple pages in a disposable account. An incomplete inventory cannot authorize capacity increases. |
| `GET /apps/{appId}/overview` | The schema describes per-region pods with resource quantities, heartbeat and container state. It names the pod identifier field `name`. | Compare that identifier with `BUNNYNET_MC_PODID` and the Buildkite registration tag after restart and replacement. Treat an unmatched registration as unknown. Test the intended ten-second polling cadence. |
| `GET /apps/{appId}/statistics/charts` | Queries require `fromDate` and `granularity` (`Minute`, `Hourly` or `Daily`), and accept `toDate`; omitting `fromDate` or `granularity` returns HTTP 400. November observations showed CPU percent of the allocation on an 8-CPU pod, RAM in bytes as a sample-weighted mean, daily traffic matching summed hourly traffic, UTC bucket starts and a partial latest bucket. | Check CPU conversion on a different allocation, retention, rate limits at one minute per app and whether deleted apps retain history. Keep gaps visible and collect final samples before deletion. |
| `GET /apps/{appId}/logs` | The schema accepts time bounds, pod and container filters, search, offset and up to 1,000 entries per request. | Exercise the manager's intended key and confirm pod and container filtering. Proxy on demand for authorized roles and keep log lines out of durable records. |
| `GET /apps/{appId}/summary` | The schema supplies numeric `monthlyCost`. | Confirm currency, meaning, inclusions, period and lag during build, idle and shutdown. Display it separately from estimated usage and exclude it from budget enforcement until validated. |

The [Magic Containers OpenAPI schema](https://api-mc.opsbunny.net/docs/public/swagger.json) describes these contracts. The [original plan's metric observations](https://github.com/jatmn/MagicKites/blob/ffcd21f0a363e6ee37d7de4368c5d440554a5df7/buildkite-magic-containers-plan.md#fleet-dashboard-and-command-center) supply the recorded chart behavior.

### Container runtime and job limit enforcement

Bunny Magic Containers runs workloads under gVisor with read-only cgroup v1 mounts rather than delegated writable cgroup v2 controllers. Because runner pods cannot create writable child cgroups on Bunny, the runner entrypoint keeps the cgroup v2 path first for runtimes that support it and automatically falls back to the 50 ms in-container supervisor (`bunny-limit-job`) when writable cgroup v2 controllers are unavailable:

- **Process-tree tracking:** Uses `PR_SET_CHILD_SUBREAPER` and walks `/proc` every 50 ms to account for all descendant processes (excluding the supervisor and Buildkite agent).
- **CPU enforcement:** Pins CPU affinity to `ceil(BK_BUNNY_JOB_CPU_MILLIS / 1000)` cores and enforces the configured millicore rate with a 0.2 CPU-second burst token bucket using `SIGSTOP` and `SIGCONT`. Termination signals (`SIGTERM`, `SIGINT`, `SIGHUP`) resume paused processes before forwarding the signal so Buildkite job cancellation completes cleanly.
- **Memory enforcement:** Emulates the Linux kernel OOM killer rather than killing the whole tree. To avoid double-counting shared executable and library pages across worker processes, the supervisor reads Proportional Set Size (`Pss`) from `/proc/<pid>/smaps_rollup` when readable and falls back to anonymous RSS (`RssAnon` from `/proc/<pid>/status`) where `smaps_rollup` is unavailable (such as gVisor or older kernels). When total job memory exceeds `BK_BUNNY_JOB_MEMORY_MIB`, it `SIGKILL`s only the single highest-scoring victim process (accounted memory adjusted by `oom_score_adj`), logs `Out of memory: Killed process <pid> (<comm>) total-vm:<kB>kB, anon-rss:<kB>kB, limit:<MiB>MiB`, triggers a best-effort Buildkite warning annotation, and keeps polling every 50 ms while remaining processes continue.
- **Toolchain hints and telemetry:** Sets unset sizing variables (`MAGICKITES_MEMORY_LIMIT_MIB`, `CARGO_BUILD_JOBS`, `MAKEFLAGS`, `CMAKE_BUILD_PARALLEL_LEVEL`, `DOTNET_PROCESSOR_COUNT`, `DOTNET_GCHeapHardLimit`, `JAVA_TOOL_OPTIONS`, `GOMEMLIMIT`, `NODE_OPTIONS`) while keeping `RLIMIT_AS` off and letting pipeline overrides win. Per-job peak accounted memory, OOM kills, CPU throttling, and enforcement mode (`supervisor`) are written to the runner telemetry state file so `bunny-telemetry-reporter` reports live and finished job metrics even without cgroup v2 files.
- **Observed boundaries:** `/proc/meminfo` continues to show Bunny's pod maximum (8 cores / 32 GiB standard, 1 core / 4 GiB trial), container filesystem writes remain bounded by Bunny's pod ephemeral storage limit, and under the userspace supervisor fallback (unlike cgroups), processes daemonized out of a job after its bootstrap exits are no longer tracked once the supervisor returns (though idle leftover executable names still appear in runner telemetry).

## Buildkite agent state

| Capability | Published contract | Pending check and fallback |
| --- | --- | --- |
| List and identify agents | `GET /v2/organizations/{org}/agents?cluster_queue_id={queueUUID}` requires `read_agents`. Follow REST pagination. It returns connected and stopping agents. `GET /v2/organizations/{org}/agents/{id}` can retrieve a known registration in other states. Match the intended queue and exact app and pod tags in `meta_data`. | Confirm registration tag matching across two runners and after replacement. Do not infer idle or offline from a poll error or list absence. |
| Observe paused and busy agents | The GraphQL Agent exposes `paused`, `pausedNote`, `pausedAt`, `pausedTimeoutInMinutes` and `isRunningJob`. An inaccessible job can be null while `isRunningJob` is true. | Verify visibility under the manager token while an agent runs a restricted job, is paused and resumes. Missing or inconclusive activity or pause data blocks retirement. |
| Pause and resume | Per-registration REST `PUT /agents/{id}/pause` and `PUT /agents/{id}/resume` require `write_agents` and applicable organization permissions. A pause uses a note and finite timeout. Success is 204. A 422 requires readback to distinguish existing pause state from other failures. | Exercise a job arriving as a drain starts, one operator-owned pause and timeout renewal. Confirm running work and artifact upload finish. Keep automatic retirement disabled unless the pilot establishes that per-agent pause prevents another dispatch before deletion. |

[REST agent reference](https://buildkite.com/docs/apis/rest-api/agents) · [REST pagination](https://buildkite.com/docs/apis/rest-api#pagination) · [GraphQL Agent fields](https://buildkite.com/docs/apis/graphql/schemas/object/agent) · [Pause behavior](https://buildkite.com/docs/agent/self-hosted/pausing-and-resuming)

Registrations can move between REST pages as agents connect or disconnect during a scan. Use `reconcileAgents(queueId, knownAgentIds)` to check known UUIDs missing from the list. The result keeps queue observations and direct registration checks separate. A direct lookup can report a registration in any connection state, and a 404 is recorded as null. When a rate-limited read returns a `ProviderError` with `retryAfterMs`, the polling caller can use that delay before its next read. [REST rate limits](https://buildkite.com/docs/apis/rest-api/rate-limits) · [GraphQL rate limits](https://buildkite.com/docs/apis/graphql/graphql-resource-limits)

### Queue scaling

The optional Queue policy uses the existing manager token. Each eligible pass reads the
[REST queue](https://buildkite.com/docs/apis/rest-api/clusters/queues#get-a-queue)
with `read_clusters`, then queries the matching [ClusterQueue](https://buildkite.com/docs/apis/graphql/schemas/object/clusterqueue)
node using its GraphQL ID. Verify that the ID, UUID, key, self-hosted status and dispatch
state match. Advanced queue metrics must be enabled. Check that
[ClusterQueueMetrics](https://buildkite.com/docs/apis/graphql/schemas/object/clusterqueuemetrics)
returns a fresh UTC timestamp and nonnegative running and waiting (scheduled) counts
even when no agents are connected. Confirm an idle bucket, a queued job and a paused
queue on a disposable pilot. A failed read, paused queue or sample older than three
minutes holds queue demand and raises an Activity warning. The loop requires advancing
empty samples before scale-in. [Bunny autoscaling](https://bunny.net/docs/magic-containers/autoscaling)
responds to CPU, so runner apps retain one replica each and the manager controls app count.

## Write adapters

`BunnyWriteClient` and `BuildkiteWriteClient` in `packages/providers` send runner mutations. They are separate from the read clients so a component that only observes can't mutate. Each call sends exactly one request on a fresh connection, because Bun resends a request when a reused connection closes before replying. It has a 10-second deadline and never retries. A failed write is a `ProviderWriteError`. Input that fails local validation is rejected before anything is sent, as an `invalid-request` write error. Its `details.uncertain` is true when the request may have taken effect: the connection failed, timed out or was redirected, the provider returned a server error or `408`, an error body names a saved app, a JSON error body that could name one can't be read within 16 KiB, or a success response couldn't be read within 64 KiB. After an uncertain failure, read the resource back before sending the write again. Error bodies are read only to keep validation field names and an app ID, never messages, which can echo submitted values.

| Call | Request | Outcome handling | Pending check |
| --- | --- | --- | --- |
| `createRunnerApp` | `POST /apps` with the planned name, `runtimeType: "shared"`, `autoScaling` `{"min":1,"max":1}`, the pool's region as the only required and allowed region, the termination grace period, `deploy: true`, the primary `runner` container (with image namespace, name, tag, digest, registry ID, and environment), plus optional extra sidecar containers (with pinned digests, env vars, optional TCP/HTTP readiness probes, and volume mounts) and up to 2 optional persistent volumes (1–100 GB each, 10 MB/s read/write throughput, $0.10/GB-month). Single-container pools send no extra containers or volumes. The schema's `201` body is `{ "id" }`. | `409`, the documented application count limit, is `quota`. `400` and `422` are `invalid-request` with field names. A non-null error `id` indicates a possible partial save. A string ID of 1–128 letters, digits, underscores or hyphens is also kept as `details.appId`. A digest is required on every container, so floating tags cannot be submitted. Image namespaces and names use the schema's separators and are lowercase. Tags use the schema's pattern with a 128-character limit. The grace period is at most the schema's 300 seconds. Every container gets a fixed 10 GiB temporary disk (wiped on replacement). | Exercise with the manager's Create key. Record the quota response, registration latency, multi-container readiness behavior, and whether the namespace and name split matches the dashboard's registry image. |
| `deleteApp` | `DELETE /apps/{appId}`. The schema answers `200` and deletes asynchronously. | `404` is `not-found`: the app is already gone. Read the app until it returns `404` before treating the deletion as complete. | Exercise with the Delete grant. Measure how long the app stays readable and whether statistics remain available afterwards. |
| `pauseAgent` | `PUT /v2/organizations/{org}/agents/{id}/pause` with `note` and `timeout_in_minutes` between 1 and 10,080. | `204` succeeds. `422` is `conflict`: read the agent's pause and connection state and classify it before acting again. | Use the pause and resume pilot under Buildkite agent state to verify that a pause prevents another dispatch. |
| `resumeAgent` | `PUT /v2/organizations/{org}/agents/{id}/resume`. | `204` succeeds. `422` is `conflict` (not paused). | Confirm that only operation-owned pauses are resumed. |

## Independent deployment checks

| Capability | Published contract | Pending check and fallback |
| --- | --- | --- |
| Manager CDN endpoint | Bunny documents HTTP(S) routing and streaming on CDN endpoints. | On the intended endpoint, warm a private response with an allowed user and confirm a second and an anonymous client cannot read it. Include the default Bunny hostname, redirects, and errors. Keep the manager unavailable to operators if authenticated data crosses callers. Verify stream latency separately and fall back to polling if needed. [Bunny CDN endpoints](https://bunny.net/docs/magic-containers/endpoints) |
| Bunny Database access | Tokens grant database-wide full access or read-only access. The auth guide warns that dashboard regeneration can invalidate tokens across databases, even though the UI starts from one database. | On a disposable account, test token scope, read-only write denial, rotation and invalidation with two databases. Avoid routine dashboard regeneration until its blast radius is confirmed. [Bunny Database authorization](https://bunny.net/docs/database/connect/authorization) |
| Bunny Database store | The client supports an atomic batch and immediate write mode. Bunny documents that failover can lose writes that were acknowledged but whose WAL batch had yet to upload. | Run the same store contract suite against a disposable Bunny Database, including rollback and lease fencing under contention. Keep writes staged off until store and provider recovery checks pass. [Bunny Database client](https://bunny.net/docs/database/tools/database-client) · [Durability and consistency](https://bunny.net/docs/database/durability-and-consistency) |

## Recording a pilot

Use disposable apps, an isolated Buildkite queue and a disposable agent token. Re-run the permission matrix with single-permission keys and the intended manager key. For denied writes, use a valid no-op on a disposable target so request validation cannot mask the permission check. Verify that the managed operation leaves an unrelated app untouched. Operator-run checks do not require a shared account key.

Append one result per check. Record the date, region, provider schema or client version, dashboard permission and resource scope, method and endpoint, status or observed behavior, and fallback. Use sanitized app or job identifiers when useful. Keep credentials, environment values, authorization headers, raw provider bodies and log lines out of the record. Remove the disposable resources when the pilot finishes.

## Local contract checks

Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from `packages/providers` with the Bun version pinned in that package. The tests run against local HTTP fixtures. The adapters use fixed provider origins and return projections of the fields needed by the manager.
