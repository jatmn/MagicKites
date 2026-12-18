import { useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  runnerSetDigest,
  summarizeMaintenanceImpact,
  type MaintenanceImpactSummary,
} from "../manager/fleet/maintenance-preview.ts";
import { maintenanceLabels, shellLabels } from "./dashboard-labels.ts";
import {
  DialogHeading,
  openDialog,
  type OpenDialogOptions,
} from "./dialog-view.tsx";
import type { FleetResponse, ContainerRow } from "./fleet-model.ts";
import { send, type EditorSession } from "./settings.ts";
import {
  Alert,
  DataTable,
  EmptyState,
  FormSection,
  StatCard,
  StatCardGrid,
  StatusBadge,
  StatusMessage,
} from "./ui/index.ts";
import { ActionButton } from "./ui/icon-button.tsx";

const actions = {
  pause: {
    capability: "pause-fleet",
    label: maintenanceLabels.pauseAll,
    variant: "default",
    explanation: maintenanceLabels.pauseAllExplanation,
  },
  stop: {
    capability: "stop-fleet",
    label: maintenanceLabels.stopAll,
    variant: "destructive",
    explanation: maintenanceLabels.stopAllExplanation,
  },
  "force-stop": {
    capability: "stop-fleet",
    label: maintenanceLabels.forceStopAll,
    variant: "destructive",
    explanation: maintenanceLabels.forceStopAllExplanation,
  },
} as const;
type Action = keyof typeof actions;
const actionNames: Action[] = ["pause", "stop", "force-stop"];
const heading = "fleet-maintenance-heading";

interface Snapshot {
  session: EditorSession;
  pools: FleetResponse["pools"];
  rows: readonly ContainerRow[];
}

export function MaintenanceImpactPanel({
  impact,
  action,
}: {
  impact: MaintenanceImpactSummary;
  action: Action;
}) {
  const extraParts = [
    impact.drainingRunners > 0
      ? `${impact.drainingRunners} shutting down`
      : null,
    impact.pausedRunners > 0 ? `${impact.pausedRunners} paused` : null,
    impact.otherRunners > 0 ? `${impact.otherRunners} starting or other` : null,
  ].filter(Boolean);

  return (
    <div className="grid gap-3" aria-label="Maintenance impact preview">
      <StatCardGrid>
        <StatCard
          label="Pools affected"
          value={impact.poolsCount}
          detail={impact.poolsWithRunners + " with active runners"}
        />
        <StatCard
          label="Total runners"
          value={impact.totalRunners}
          detail={
            impact.busyRunners + " busy · " + impact.idleRunners + " idle"
          }
        />
        <StatCard
          label={
            action === "force-stop"
              ? maintenanceLabels.jobsCanceled
              : "Jobs allowed to finish"
          }
          value={impact.runningJobs}
        />
      </StatCardGrid>
      {!!extraParts.length && <Alert>{extraParts.join(" · ")}</Alert>}
      <Alert tone={action === "force-stop" ? "critical" : "attention"}>
        {action === "force-stop"
          ? impact.runningJobs === 0
            ? maintenanceLabels.noJobsForceStopNow
            : maintenanceLabels.jobsCanceledByForceStop
          : impact.runningJobs === 0
            ? action === "stop"
              ? maintenanceLabels.noJobsStopNow
              : maintenanceLabels.noJobsPauseNow
            : action === "stop"
              ? maintenanceLabels.jobsFinishBeforeStop
              : maintenanceLabels.jobsFinishBeforePause}
      </Alert>
    </div>
  );
}

function runnerStatus(row: { state: string }) {
  return <StatusBadge tone="inactive">{row.state}</StatusBadge>;
}

/**
 * Send a confirmed maintenance action bound to the previewed pools and runners, and describe the result.
 * Returns null when the dialog closed before the request was sent or answered.
 */
export async function sendFleetMaintenance(
  snapshot: Pick<Snapshot, "session" | "pools">,
  action: Action,
  active: () => boolean,
): Promise<{ saved: boolean; message: string } | null> {
  try {
    const pools = await Promise.all(
      snapshot.pools.map(async ({ id, revision, runners }) => ({
        id,
        revision,
        runnerDigest: await runnerSetDigest(
          (runners ?? []).map(({ id: runnerId }) => runnerId),
        ),
      })),
    );
    if (!active()) return null;
    const response = await send(
      "/v1/fleet/operations",
      snapshot.session,
      "POST",
      { action, pools },
    );
    if (!active()) return null;
    if (response.status === 202) {
      return {
        saved: true,
        message:
          action === "pause"
            ? "Runners are being paused."
            : action === "stop"
              ? "All pools are stopping."
              : maintenanceLabels.forceStopSent,
      };
    }
    const data = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    return {
      saved: false,
      message:
        data?.error === "writes-disabled"
          ? `${shellLabels.writesOff}.`
          : data?.error === "retirement-not-verified"
            ? maintenanceLabels.safetyChecksPending
            : response.status === 409
              ? "The fleet changed or another action is running. Refresh and review the fleet again."
              : "Couldn't save that action.",
    };
  } catch {
    return {
      saved: false,
      message: "MagicKites didn't respond. Refresh and check Activity.",
    };
  }
}

export function FleetPreview({
  snapshot,
  action,
  dialog,
  onChanged,
  active,
}: {
  snapshot: Snapshot;
  action: Action;
  dialog: HTMLDialogElement;
  onChanged: () => void;
  active: () => boolean;
}) {
  const { label, explanation, variant } = actions[action];
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  const sent = useRef(false);
  const impact = summarizeMaintenanceImpact(snapshot.pools, snapshot.rows);
  const byRunner = new Map<string, ContainerRow[]>();
  for (const row of snapshot.rows) {
    const rows = byRunner.get(row.runner.id) ?? [];
    rows.push(row);
    byRunner.set(row.runner.id, rows);
  }

  async function submit() {
    if (sent.current) return;
    sent.current = true;
    setPending(true);
    setStatus(maintenanceLabels.sending);
    const result = await sendFleetMaintenance(snapshot, action, active);
    if (!result || !active()) return;
    setStatus(result.message);
    if (result.saved) onChanged();
  }

  return (
    <>
      <DialogHeading id={heading} close={() => dialog.close()} cancel>
        {label}
      </DialogHeading>
      <div className="grid min-w-0 gap-[var(--gap)] p-[var(--panel-space)]">
        <Alert tone="attention">{explanation}</Alert>
        <MaintenanceImpactPanel impact={impact} action={action} />
        <DataTable
          caption="Affected pools and runners"
          rows={snapshot.pools.flatMap((pool) =>
            pool.runners?.length
              ? pool.runners.flatMap((runner) => {
                  const containers = byRunner.get(runner.id);
                  return containers?.length
                    ? containers.map((row) => ({
                        key: row.key,
                        pool: pool.name,
                        runner: runner.name,
                        state: row.state,
                        worker: row.worker,
                        container: row.container.name,
                        job: row.agent?.job?.label ?? "—",
                      }))
                    : [
                        {
                          key: runner.id,
                          pool: pool.name,
                          runner: runner.name,
                          state: runner.state,
                          worker: "—",
                          container: "—",
                          job: "—",
                        },
                      ];
                })
              : [
                  {
                    key: pool.id,
                    pool: pool.name,
                    runner: "—",
                    state: "Empty",
                    worker: "—",
                    container: "—",
                    job: "—",
                  },
                ],
          )}
          rowKey={(row) => row.key}
          columns={[
            { id: "pool", header: "Pool", cell: (r) => r.pool },
            { id: "runner", header: "Runner", cell: (r) => r.runner },
            { id: "worker", header: "Worker", cell: (r) => r.worker },
            { id: "container", header: "Container", cell: (r) => r.container },
            {
              id: "status",
              header: "Status",
              cell: runnerStatus,
            },
            { id: "job", header: "Job", cell: (r) => r.job },
          ]}
        />
      </div>
      <div className="sticky bottom-0 z-[1] flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-[var(--border)] bg-[var(--paper)] px-[var(--panel-space)] py-3">
        <ActionButton
          icon={action === "pause" ? "pause" : "stop"}
          variant={variant}
          disabled={pending}
          onClick={() => void submit()}
        >
          {label}
        </ActionButton>
        <StatusMessage>{status}</StatusMessage>
      </div>
    </>
  );
}

export function MaintenanceSummaryStrip({
  pools,
  rows,
}: {
  pools: FleetResponse["pools"];
  rows: readonly ContainerRow[];
}) {
  if (pools.length === 0) return null;
  const allObserved = !pools.some(({ status }) => status !== "observed");
  const impact = summarizeMaintenanceImpact(pools, rows);
  return (
    <div className="grid gap-2">
      {allObserved ? (
        <StatCardGrid>
          <StatCard label="Pools" value={impact.poolsCount} />
          <StatCard
            label="Runners"
            value={impact.totalRunners}
            detail={
              impact.busyRunners + " busy · " + impact.idleRunners + " idle"
            }
          />
          <StatCard label="Running jobs" value={impact.runningJobs} />
        </StatCardGrid>
      ) : (
        <Alert
          tone="attention"
          badge={
            impact.poolsCount + (impact.poolsCount === 1 ? " pool" : " pools")
          }
        >
          {maintenanceLabels.somePoolsCantCheck}. Refresh to retry.
        </Alert>
      )}
    </div>
  );
}

export function createFleetMaintenance(
  section: HTMLElement,
  dialog: HTMLDialogElement,
  onChanged: () => void,
  options?: {
    createContainerRoot?: (container: HTMLElement) => {
      render(node: ReactNode): void;
    };
    dialog?: OpenDialogOptions;
  },
) {
  const root = (options?.createContainerRoot ?? createRoot)(section);
  let snapshot: Snapshot | null = null;

  return {
    clear() {
      snapshot = null;
      section.hidden = true;
      root.render(null);
      if (dialog.open) dialog.close();
    },
    update(
      session: EditorSession,
      pools: FleetResponse["pools"],
      rows: readonly ContainerRow[],
    ) {
      snapshot = { session, pools, rows };
      const visible = actionNames.filter((action) =>
        session.capabilities.installation.includes(actions[action].capability),
      );
      section.hidden = visible.length === 0;
      if (section.hidden && dialog.open) dialog.close();
      const disabled =
        pools.length === 0 ||
        pools.some(
          ({ revision, status }) => revision === null || status !== "observed",
        );
      const button = (action: Action) => (
        <ActionButton
          key={action}
          icon={action === "pause" ? "pause" : "stop"}
          disabled={disabled}
          variant={actions[action].variant}
          tooltip={actions[action].explanation}
          onClick={() => {
            const confirmed = snapshot;
            if (!confirmed || dialog.open) return;
            openDialog(
              dialog,
              heading,
              (active) => (
                <FleetPreview
                  snapshot={confirmed}
                  action={action}
                  dialog={dialog}
                  onChanged={onChanged}
                  active={active}
                />
              ),
              undefined,
              options?.dialog,
            );
          }}
        >
          {actions[action].label}
        </ActionButton>
      );
      root.render(
        <FormSection
          title="Fleet maintenance"
          help="Review the affected pools, runners and jobs before confirming."
        >
          <MaintenanceSummaryStrip pools={pools} rows={rows} />
          {!pools.length && <EmptyState message="No pools to maintain." />}
          {/* Force stop sits apart on the right, away from the actions that let jobs finish. */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2">
              {visible.filter((action) => action !== "force-stop").map(button)}
            </div>
            {visible.includes("force-stop") && button("force-stop")}
          </div>
        </FormSection>,
      );
    },
  };
}
