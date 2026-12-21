import {
  GuardFailedError,
  type BatchRunner,
} from "../../../packages/control/store/batch.ts";
import type { LeaseIdentity } from "../../../packages/control/store/contracts.ts";
import type { RunnerProof } from "../../../packages/control/store/runner-credentials.ts";
import {
  dispatchOrder,
  releaseOrder,
  reportOrder,
  reserveOrder,
  syncBuildkiteJobs,
} from "../../../packages/control/store/work-orders.ts";
import type {
  BuildkiteLiveJobsSnapshot,
  BuildkiteWriteClient,
} from "../../../packages/providers/buildkite.ts";
import { ProviderWriteError } from "../../../packages/providers/http.ts";

const buildkiteTokenLifetimeMs = 11 * 60_000;

export type WorkOrders = (
  proof: RunnerProof,
  runner: { backend: string; state: string },
  claim: boolean,
  body: Record<string, unknown>,
) => Promise<Response>;

export function createWorkOrders(options: {
  store: BatchRunner;
  lease(): LeaseIdentity | null;
  writesEnabled: boolean;
  now(): number;
  log?: (event: string, detail: Record<string, string | number>) => void;
  wake(): void;
  readLiveJobs(): Promise<BuildkiteLiveJobsSnapshot | null>;
  buildkite: Partial<Pick<BuildkiteWriteClient, "createQueueAgentToken">>;
  jit(
    repositoryId: number,
    repository: string,
    name: string,
    labels: string[],
  ): Promise<{ id: number; config: string }>;
}) {
  const { store } = options;
  // Coalesce concurrent polls. Only apply each shared Jobs cache entry once.
  let synced:
    | {
        snapshot: BuildkiteLiveJobsSnapshot;
        fence: number;
        done: Promise<void>;
      }
    | undefined;
  async function refresh(
    lease: LeaseIdentity,
    live?: BuildkiteLiveJobsSnapshot,
  ) {
    const snapshot = live ?? (await options.readLiveJobs());
    if (!snapshot) throw new Error("Buildkite unavailable");
    if (synced?.snapshot === snapshot && synced.fence === lease.fence)
      return synced.done;
    const done = syncBuildkiteJobs(store, lease, snapshot).catch((error) => {
      if (synced?.done === done) synced = undefined;
      throw error;
    });
    synced = { snapshot, fence: lease.fence, done };
    return done;
  }

  const empty = (status = 204) => new Response(null, { status });
  const drain = () => Response.json({ action: "drain" });
  const handle: WorkOrders = async (proof, runner, claim, body) => {
    const lease = options.lease();
    if (!lease) return empty(503);
    try {
      if (!claim) {
        const { claimId, event, cleanupOk, exitStatus, cancelled } = body;
        const finished = event === "finished";
        if (
          typeof claimId !== "string" ||
          !/^[a-zA-Z0-9._-]{1,128}$/.test(claimId) ||
          (!finished && event !== "started" && event !== "heartbeat") ||
          (finished &&
            (typeof cleanupOk !== "boolean" ||
              typeof cancelled !== "boolean" ||
              !Number.isSafeInteger(exitStatus)))
        )
          return empty(400);
        if (!(await reportOrder(store, lease, proof, claimId, event)))
          return empty(409);
        if (event !== "heartbeat") options.wake();
        return !options.writesEnabled || (finished && !cleanupOk)
          ? drain()
          : empty();
      }
      const { waitSeconds, podId } = body;
      if (
        (podId !== undefined &&
          (typeof podId !== "string" ||
            !/^[A-Za-z0-9._-]{1,128}$/.test(podId))) ||
        typeof waitSeconds !== "number" ||
        !Number.isInteger(waitSeconds) ||
        waitSeconds < 0 ||
        waitSeconds > 20
      )
        return empty(400);
      // Keep the bound pod alive while the engine confirms the idle barrier
      // and collects final usage. Exiting here can restart the app on a new pod.
      if (runner.state === "draining") return empty();
      if (!options.writesEnabled) return empty();
      if (runner.backend === "shared") await refresh(lease);
      const reservation = await reserveOrder(
        store,
        lease,
        proof,
        runner.backend,
      );
      if (!reservation) return empty();
      const claimId = String(reservation.claim_id);
      let sent = false;
      let provisioned = false;
      let jitId: number | null = null;
      try {
        let order;
        if (reservation.repository_id !== null) {
          const runnerName = String(reservation.jit_runner_name);
          const jit = await options.jit(
            Number(reservation.repository_id),
            String(reservation.full_name),
            runnerName,
            JSON.parse(String(reservation.labels_json)),
          );
          jitId = jit.id;
          order = { source: "github", runnerName, jitConfig: jit.config };
        } else {
          if (!options.buildkite.createQueueAgentToken) return empty(503);
          // Buildkite requires ten full minutes at creation. Leave room for
          // whole-second truncation, request latency, and clock skew.
          const expires = new Date(
            Math.floor(options.now() / 1000) * 1000 + buildkiteTokenLifetimeMs,
          ).toISOString();
          const agentToken = await options.buildkite
            .createQueueAgentToken(
              String(reservation.cluster_id),
              String(reservation.queue_id),
              "MagicKites " + claimId,
              AbortSignal.timeout(5000),
              expires,
              "jobs",
            )
            .catch((error: unknown) => {
              if (
                error instanceof ProviderWriteError &&
                error.status !== undefined &&
                (error.status < 200 || error.status >= 300)
              ) {
                const { message, fields } = error.details;
                options.log?.("work-order-provider-write-failed", {
                  provider: "buildkite",
                  api: "REST",
                  purpose: "jobs",
                  status: error.status,
                  kind: error.kind,
                  ...(message ? { message } : {}),
                  ...(fields?.length ? { fields: fields.join(", ") } : {}),
                });
              }
              throw error;
            });
          order = {
            source: "buildkite",
            jobId: reservation.external_id,
            agentToken,
          };
        }
        const payload = JSON.stringify({ action: "run", claimId, ...order });
        if (Buffer.byteLength(payload) > 96 * 1024) return empty(503);
        provisioned = true;
        sent = await dispatchOrder(
          store,
          lease,
          proof,
          reservation,
          jitId,
          podId ?? null,
        );
        return sent
          ? new Response(payload, {
              headers: { "Content-Type": "application/json" },
            })
          : empty();
      } finally {
        if (!sent)
          await releaseOrder(store, lease, claimId, jitId, !provisioned);
      }
    } catch (error) {
      return empty(
        error instanceof GuardFailedError && error.guard === "runner"
          ? 401
          : 503,
      );
    }
  };
  return Object.assign(handle, { refresh });
}
