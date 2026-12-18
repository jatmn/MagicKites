import { useState } from "react";
import type { Pool } from "./fleet-model.ts";
import {
  ActionButton,
  Button,
  Card,
  CardHeader,
  CardTitle,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  InfoTip,
  TooltipHint,
} from "./ui/index.ts";

const runnerColumns = [
  {
    id: "runner",
    header: "Runner to remove",
    cell: (name: string) => name,
    cellClassName: "font-mono",
  },
] as const;

const historyKept =
  "Its costs, jobs, alerts and activity stay in history under its name.";

/** The runners a deletion stops and removes, by name, or only their count while unobserved. */
export function poolDeletionRunners(pool: Pool): {
  names: string[];
  count: number;
} {
  const names = (pool.runners ?? []).map((runner) => runner.name);
  return {
    names,
    count: Math.max(names.length, pool.power?.remaining ?? 0),
  };
}

export function poolDeletionSummary(pool: Pool): string {
  const { count } = poolDeletionRunners(pool);
  if (count === 0) return `This pool has no runners. ${historyKept}`;
  const runners = count === 1 ? "its runner" : `its ${count} runners`;
  return `MagicKites turns the pool off, lets running jobs finish, then removes ${runners} and their Bunny apps. ${historyKept}`;
}

/**
 * The pool settings danger zone. Delete pool opens a confirmation first, and
 * only the confirmation's own Delete pool button calls `onDelete`.
 */
export function PoolDangerZone({
  pool,
  busy,
  onDelete,
}: {
  pool: Pool;
  busy: boolean;
  onDelete: (pool: Pool) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const blocked = pool.deleting
    ? "This pool is being deleted. It leaves the pool list once its runners are gone."
    : undefined;
  return (
    <>
      <Card tone="danger" aria-labelledby="pool-danger-heading">
        <CardHeader>
          <CardTitle id="pool-danger-heading">
            Danger zone{" "}
            <InfoTip text="Deleting a pool removes its runners and their Bunny apps. Its history is kept." />
          </CardTitle>
          <TooltipHint text={blocked}>
            <ActionButton
              icon="delete"
              variant="destructive"
              disabled={busy || !!pool.deleting}
              onClick={() => setConfirming(true)}
            >
              Delete pool
            </ActionButton>
          </TooltipHint>
        </CardHeader>
      </Card>
      {confirming && (
        <PoolDeleteConfirmation
          pool={pool}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            onDelete(pool);
          }}
        />
      )}
    </>
  );
}

/** The destructive confirmation: it names the pool and every runner the deletion removes. */
export function PoolDeleteConfirmation({
  pool,
  onCancel,
  onConfirm,
}: {
  pool: Pool;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { names } = poolDeletionRunners(pool);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{`Delete pool ${pool.name}?`}</DialogTitle>
          <DialogDescription>{poolDeletionSummary(pool)}</DialogDescription>
        </DialogHeader>
        {names.length > 0 && (
          <div className="max-h-48 min-w-0 overflow-y-auto">
            <DataTable
              caption="Runners to remove"
              columns={runnerColumns}
              rows={names}
              rowKey={(name) => name}
            />
          </div>
        )}
        <DialogFooter>
          <Button onClick={onCancel}>Keep pool</Button>
          <Button variant="destructive" onClick={onConfirm}>
            Delete pool
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
