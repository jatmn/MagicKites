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
      <StatusBadge tone={tone} size="compact" wrap>
        {label}
      </StatusBadge>
    </TooltipHint>
  );
}

function retryRefusal(status: number, error: string | undefined) {
  if (error === "writes-disabled") return `${shellLabels.writesOff}.`;
  if (error === "retirement-not-verified")
    return maintenanceLabels.safetyChecksPending;
  if (status === 409)
    return "The pool changed or another action is running. Check the update again.";
  const reason = describeOperationCode(error);
  return reason
    ? `The retry was refused: ${reason}.`
    : "The retry was refused.";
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

/**
 * Ask the manager to replace one idle outdated runner now, through the same authorized, audited operation a
 * person starts from a runner's page. Returns the line to show beside the button.
 */
export async function submitRolloutRetry(
  poolId: string,
  revision: number,
  runnerId: string,
  session: EditorSession,
): Promise<string> {
  try {
    const response = await send(
      `/v1/pools/${encodeURIComponent(poolId)}/operations`,
      session,
      "POST",
      { action: "replace-runner", runnerId, revision },
      { "Idempotency-Key": crypto.randomUUID() },
    );
    if (response.status === 202) return `Replacing ${runnerId}.`;
    const data = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    return retryRefusal(response.status, data.error);
  } catch {
    return "The retry wasn’t confirmed. Check the update again.";
  }
}

/**
 * Retry a rollout by replacing the next idle outdated runner now. It is offered while nothing is being
 * replaced and an outdated runner is idle, and asks for confirmation first.
 */
export function RetryUpdate({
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
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  if (!session || !poolCapabilities(session, poolId).includes("replace-runner"))
    return null;
  const runnerId = rollout.candidates[0];
  const unavailable = retryUnavailable(rollout);
  const confirmation = runnerId && retryConfirmation(poolId, runnerId);

  async function retry(runner: string, editor: EditorSession) {
    setPending(true);
    setMessage(maintenanceLabels.sending);
    setMessage(await submitRolloutRetry(poolId, revision, runner, editor));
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
          onClick={() => setConfirming(true)}
        >
          Retry update
        </ActionButton>
      </TooltipHint>
      <StatusMessage>{message}</StatusMessage>
      {confirming && runnerId && confirmation && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(false);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{confirmation.title}</DialogTitle>
              <DialogDescription>{confirmation.description}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
              <Button
                variant="default"
                onClick={() => {
                  setConfirming(false);
                  void retry(runnerId, session);
                }}
              >
                Retry update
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
        <RetryUpdate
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
