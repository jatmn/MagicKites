import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { describeOperationCode } from "./activity-model.ts";
import { maintenanceLabels, shellLabels } from "./dashboard-labels.ts";
import { fetchJson, queries } from "./queries.ts";
import {
  rolloutStatus,
  type ReleasesView,
  type RolloutView,
} from "./releases-model.ts";
import { poolCapabilities, send, type EditorSession } from "./settings.ts";
import {
  ActionButton,
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  StatusBadge,
  StatusMessage,
  TooltipHint,
} from "./ui/index.ts";

/** The rollout's state as a badge whose tip says what it waits for and since when. */
export function RolloutState({ rollout }: { rollout: RolloutView }) {
  const { label, tone, detail } = rolloutStatus(rollout);
  return (
    <TooltipHint text={detail}>
      <StatusBadge tone={tone} size="compact">
        {label}
      </StatusBadge>
    </TooltipHint>
  );
}

function replacementRefusal(
  verb: string,
  status: number,
  error: string | undefined,
) {
  if (error === "writes-disabled") return `${shellLabels.writesOff}.`;
  if (error === "retirement-not-verified")
    return maintenanceLabels.safetyChecksPending;
  if (status === 409)
    return "The pool changed or another action is running. Check the update again.";
  const reason = describeOperationCode(error);
  return reason
    ? `The ${verb} was refused: ${reason}.`
    : `The ${verb} was refused.`;
}

/** What the retry confirmation says before anything is sent. */
export function retryConfirmation(poolId: string, runnerId: string) {
  return {
    title: `Retry the update for pool ${poolId}?`,
    description: `Replaces idle runner ${runnerId} now with the pool’s current version and runner setup. If the pool has no room for another runner, ${runnerId} is removed before its replacement starts.`,
  };
}

/** Why a retry can't start now, or undefined when it can. */
export function retryUnavailable(rollout: RolloutView) {
  return rollout.state === "replacing"
    ? "A runner is already being replaced."
    : !rollout.candidates.length
      ? "No outdated runner is idle. The update continues when one is."
      : undefined;
}

/** The replacement whose failed smoke check can run again on the runner it created, if any. */
export function smokeRetryTarget(rollout: RolloutView) {
  return rollout.state === "smoke-failed" &&
    rollout.reason === "upgrade-smoke-failed"
    ? rollout.smokeRetry
    : undefined;
}

/** What the smoke check retry confirmation says before anything is sent. */
export function smokeRetryConfirmation(poolId: string) {
  return {
    title: `Run the smoke check again for pool ${poolId}?`,
    description:
      "Starts a new smoke build on the replacement runner the update already created. If it passes, the runner becomes ready and the update continues.",
  };
}

/**
 * Ask the manager to run a release update's failed smoke check again under a new Buildkite build. Returns the
 * line to show beside the button.
 */
export async function submitSmokeRetry(
  operationId: string,
  session: EditorSession,
): Promise<string> {
  try {
    const response = await send(
      `/v1/operations/${encodeURIComponent(operationId)}/retry-smoke`,
      session,
      "POST",
      {},
    );
    if (response.status === 202) return "Running the smoke check again.";
    const data = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    if (data.error === "smoke-retry-unavailable")
      return "The smoke check is no longer waiting for a retry. Check the update again.";
    if (data.error === "smoke-retry-initiator-unauthorized")
      return "The person who started this update no longer has access to the pool, so its smoke check can’t run again.";
    return replacementRefusal("smoke check retry", response.status, data.error);
  } catch {
    return "The smoke check retry wasn’t confirmed. Check the update again.";
  }
}

/** The runner holding the rollout up that Force update replaces: a busy or paused one, not a stopped pool. */
export function forceTarget(rollout: RolloutView) {
  const blocking =
    rollout.state === "waiting-for-busy" ||
    (rollout.state === "waiting-for-paused" && rollout.reason !== "pool-off");
  return blocking ? rollout.runnerIds[0] : undefined;
}

/** What the Force update confirmation says, naming the runner and the job it ends. */
export function forceConfirmation(
  poolId: string,
  rollout: RolloutView,
  runnerId: string,
) {
  const job = rollout.jobs?.find((entry) => entry.runnerId === runnerId);
  return {
    title: `Force the update for pool ${poolId}?`,
    description:
      rollout.state === "waiting-for-busy"
        ? `Replaces busy runner ${runnerId} now. ${job ? `Its running job ${job.jobId} is ${job.canceled ? "canceled" : "interrupted"}` : "The job it runs is interrupted"} and must be run again.`
        : `Replaces paused runner ${runnerId} now, ignoring its pause. Any job it still runs is interrupted.`,
  };
}

/**
 * Ask the manager to replace one outdated runner now, through the same authorized, audited operation a person
 * starts from a runner's page. A forced replacement takes a busy or paused runner and ends its job. Returns
 * the line to show beside the button.
 */
export async function submitRolloutRetry(
  poolId: string,
  revision: number,
  runnerId: string,
  session: EditorSession,
  force = false,
): Promise<string> {
  try {
    const response = await send(
      `/v1/pools/${encodeURIComponent(poolId)}/operations`,
      session,
      "POST",
      {
        action: "replace-runner",
        runnerId,
        revision,
        ...(force ? { force: true } : {}),
      },
      { "Idempotency-Key": crypto.randomUUID() },
    );
    if (response.status === 202) return `Replacing ${runnerId}.`;
    const data = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    return replacementRefusal(
      force ? "forced update" : "retry",
      response.status,
      data.error,
    );
  } catch {
    return `The ${force ? "forced update" : "retry"} wasn’t confirmed. Check the update again.`;
  }
}

/**
 * Retry a rollout by replacing the next idle outdated runner now, force it by replacing the busy or paused
 * runner holding it up, or run a failed smoke check again. Each asks for confirmation first and needs the
 * replace-runner grant.
 */
export function RolloutActions({
  poolId,
  revision,
  rollout,
  session,
  onSubmitted,
}: {
  poolId: string;
  revision: number;
  rollout: RolloutView;
  session: EditorSession | undefined;
  onSubmitted?: (() => void) | undefined;
}) {
  const [confirming, setConfirming] = useState<
    "retry" | "force" | "smoke" | null
  >(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  if (!session || !poolCapabilities(session, poolId).includes("replace-runner"))
    return null;
  const idle = rollout.candidates[0];
  const blocking = forceTarget(rollout);
  const smokeRetry = smokeRetryTarget(rollout);
  const smokeOperation = smokeRetry?.queued
    ? undefined
    : smokeRetry?.operationId;
  const unavailable = retryUnavailable(rollout);
  const runnerId = confirming === "force" ? blocking : idle;
  const confirmation =
    confirming === "smoke"
      ? smokeOperation && smokeRetryConfirmation(poolId)
      : runnerId &&
        (confirming === "force"
          ? forceConfirmation(poolId, rollout, runnerId)
          : retryConfirmation(poolId, runnerId));

  async function replace(
    runner: string,
    editor: EditorSession,
    force: boolean,
  ) {
    setPending(true);
    setMessage(maintenanceLabels.sending);
    setMessage(
      await submitRolloutRetry(poolId, revision, runner, editor, force),
    );
    setPending(false);
    onSubmitted?.();
  }

  async function retrySmoke(operationId: string, editor: EditorSession) {
    setPending(true);
    setMessage(maintenanceLabels.sending);
    setMessage(await submitSmokeRetry(operationId, editor));
    setPending(false);
    onSubmitted?.();
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <TooltipHint text={unavailable}>
        <ActionButton
          icon="retry"
          size="sm"
          variant="outline"
          aria-label={`Retry update for pool ${poolId}`}
          disabled={pending || !!unavailable}
          onClick={() => setConfirming("retry")}
        >
          Retry update
        </ActionButton>
      </TooltipHint>
      {smokeRetry && (
        <TooltipHint
          text={
            smokeRetry.queued ? "A new smoke check is starting." : undefined
          }
        >
          <ActionButton
            icon="retry"
            size="sm"
            variant="outline"
            aria-label={`Retry smoke check for pool ${poolId}`}
            disabled={pending || !smokeOperation}
            onClick={() => setConfirming("smoke")}
          >
            Retry smoke check
          </ActionButton>
        </TooltipHint>
      )}
      {blocking && (
        <ActionButton
          icon="replace"
          size="sm"
          variant="destructive"
          aria-label={`Force update for pool ${poolId}`}
          disabled={pending}
          onClick={() => setConfirming("force")}
        >
          Force update
        </ActionButton>
      )}
      <StatusMessage>{message}</StatusMessage>
      {confirming && confirmation && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{confirmation.title}</DialogTitle>
              <DialogDescription>{confirmation.description}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={() => setConfirming(null)}>Cancel</Button>
              <Button
                variant={confirming === "force" ? "destructive" : "default"}
                onClick={() => {
                  const force = confirming === "force";
                  setConfirming(null);
                  if (confirming === "smoke") {
                    if (smokeOperation)
                      void retrySmoke(smokeOperation, session);
                  } else if (runnerId) void replace(runnerId, session, force);
                }}
              >
                {confirming === "force"
                  ? "Force update"
                  : confirming === "smoke"
                    ? "Retry smoke check"
                    : "Retry update"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </span>
  );
}

/** The pool's rollout as a notice on its runner and runner setup pages, while one is under way. */
export function PoolRolloutNotice({
  poolId,
  session,
}: {
  poolId: string;
  session: EditorSession | undefined;
}) {
  const canView =
    !!session && poolCapabilities(session, poolId).includes("view-policy");
  const releases = useQuery(
    {
      queryKey: ["manager-releases", "pools"],
      queryFn: ({ signal }) => fetchJson<ReleasesView>("/v1/releases", signal),
      enabled: canView,
      refetchInterval: 30_000,
    },
    queries,
  );
  const pool = canView
    ? releases.data?.pools.find((entry) => entry.poolId === poolId)
    : undefined;
  if (!pool?.rollout) return null;
  return (
    <PoolRolloutAlert
      poolId={poolId}
      revision={pool.revision}
      rollout={pool.rollout}
      session={session}
      onSubmitted={() =>
        void queries.invalidateQueries({
          queryKey: ["manager-releases", "pools"],
        })
      }
    />
  );
}

export function PoolRolloutAlert({
  poolId,
  revision,
  rollout,
  session,
  onSubmitted,
}: {
  poolId: string;
  revision: number;
  rollout: RolloutView;
  session: EditorSession | undefined;
  onSubmitted?: () => void;
}) {
  const { label, tone, detail } = rolloutStatus(rollout);
  return (
    <Alert
      tone={tone === "attention" ? "attention" : "info"}
      badge={`Updating · ${rollout.runners - rollout.remaining} of ${rollout.runners} runners`}
      actions={
        <RolloutActions
          poolId={poolId}
          revision={revision}
          rollout={rollout}
          session={session}
          onSubmitted={onSubmitted}
        />
      }
    >
      <strong>{label}</strong> {detail}
    </Alert>
  );
}
