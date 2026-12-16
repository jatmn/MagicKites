import type { BunnyClient } from "../../providers/bunny.ts";
import { providerErrorKind } from "../../providers/http.ts";
import type { BatchRunner } from "../store/batch.ts";
import type { LeaseIdentity } from "../store/contracts.ts";
import { markRunnerAppMissing } from "../store/operations.ts";

/** A subresource 404 alone does not prove that the runner's app is gone. */
export async function reconcileMissingApp(
  deps: {
    store: BatchRunner;
    bunny: Pick<BunnyClient, "getApp">;
    now(): number;
  },
  lease: LeaseIdentity,
  runner: { runnerId: string; appId: string | null; state: string },
): Promise<boolean> {
  // A drain owns its runner until it settles the app and the Buildkite registration.
  if (
    !runner.appId ||
    runner.state === "draining" ||
    runner.state === "deleting"
  )
    return false;
  const missing = await deps.bunny.getApp(runner.appId).then(
    () => false,
    (error: unknown) => providerErrorKind(error) === "not-found",
  );
  if (!missing) return false;
  await markRunnerAppMissing(
    deps.store,
    lease,
    runner.runnerId,
    runner.appId,
    deps.now(),
  );
  return true;
}
