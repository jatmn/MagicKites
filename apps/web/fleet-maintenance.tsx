import { useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { runnerSetDigest, summarizeMaintenanceImpact, type MaintenanceImpactSummary } from "../manager/fleet/maintenance-preview.ts";
import { DialogHeading, openDialog } from "./dialog-view.tsx";
import type { FleetResponse, ContainerRow } from "./fleet-model.ts";
import { send, type EditorSession } from "./settings.ts";
import { Button } from "./ui/button.tsx";
import { CardTitle } from "./ui/card.tsx";

const actions = {
  pause: { capability: "pause-fleet", label: "Pause all agents", variant: "default",
    explanation: "Queue a one-hour pause for each managed agent. Running jobs can finish." },
  stop: { capability: "stop-fleet", label: "Drain and stop fleet", variant: "destructive",
    explanation: "Keep all pools stopped until their overrides are cleared. The manager retires runners as they become idle." },
} as const;
type Action = keyof typeof actions;
const actionNames: Action[] = ["pause", "stop"];
const heading = "fleet-maintenance-heading";

interface Snapshot {
  session: EditorSession;
  pools: FleetResponse["pools"];
  rows: readonly ContainerRow[];
}

export function MaintenanceImpactPanel({ impact, action }: { impact: MaintenanceImpactSummary; action: Action }) {
  const extraParts = [
    impact.drainingRunners > 0 ? `${impact.drainingRunners} draining` : null,
    impact.pausedRunners > 0 ? `${impact.pausedRunners} paused` : null,
    impact.otherRunners > 0 ? `${impact.otherRunners} starting/other` : null,
  ].filter(Boolean);

  return <section className="dialog-section" aria-label="Maintenance impact preview">
    <dl className="stat-tiles">
      <div>
        <dt>Pools affected</dt>
        <dd>
          {impact.poolsCount}
          <small>{impact.poolsWithRunners} with active runners</small>
        </dd>
      </div>
      <div>
        <dt>Total runners</dt>
        <dd>
          {impact.totalRunners}
          <small>{impact.busyRunners} busy · {impact.idleRunners} idle{extraParts.length ? ` · ${extraParts.join(" · ")}` : ""}</small>
        </dd>
      </div>
      <div>
        <dt>Busy vs idle</dt>
        <dd>
          {impact.busyRunners} / {impact.idleRunners}
          <small>{impact.busyRunners === 1 ? "1 busy runner" : `${impact.busyRunners} busy runners`} · {impact.idleRunners === 1 ? "1 idle runner" : `${impact.idleRunners} idle runners`}</small>
        </dd>
      </div>
      <div>
        <dt>Jobs allowed to finish</dt>
        <dd>
          {impact.runningJobs}
          <small>{impact.runningJobs === 0
            ? action === "stop" ? "No running jobs; idle runners retire immediately" : "No running jobs; agents pause right away"
            : action === "stop" ? "Estimated running jobs finish before drain retirement" : "Estimated running jobs finish before pause"}</small>
        </dd>
      </div>
    </dl>
  </section>;
}

export function FleetPreview({ snapshot, action, dialog, onChanged, active }: {
  snapshot: Snapshot; action: Action; dialog: HTMLDialogElement; onChanged: () => void; active: () => boolean;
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
    setStatus("Submitting fleet operation…");
    try {
      const pools = await Promise.all(snapshot.pools.map(async ({ id, revision, runners }) => ({
        id, revision, runnerDigest: await runnerSetDigest((runners ?? []).map(({ id: runnerId }) => runnerId)),
      })));
      if (!active()) return;
      const response = await send("/v1/fleet/operations", snapshot.session, "POST", { action, pools });
      if (!active()) return;
      if (response.status === 202) {
        setStatus(action === "pause" ? "Fleet pauses were queued." : "Fleet stop was saved.");
        onChanged();
        return;
      }
      const data = await response.json().catch(() => null) as { error?: string } | null;
      if (active()) setStatus(data?.error === "writes-disabled" ? "Provider writes are disabled."
        : data?.error === "retirement-not-verified" ? "Retirement checks are still pending."
        : response.status === 409 ? "The fleet changed or an operation is active. Refresh and review the fleet again."
        : "The fleet operation could not be saved.");
    } catch {
      if (active()) setStatus("The manager did not answer. Refresh and check Activity.");
    }
  }

  return <>
    <DialogHeading id={heading} close={() => dialog.close()} cancel>{label}</DialogHeading>
    <p>{explanation}</p>
    <MaintenanceImpactPanel impact={impact} action={action} />
    <p className="form-help">This applies to:</p>
    <ul className="maintenance-preview">{snapshot.pools.map((pool) => <li key={pool.id}>{pool.name}
      {!!pool.runners?.length && <ul>{pool.runners.map((runner) => {
        const containers = byRunner.get(runner.id) ?? [];
        return <li key={runner.id}>{runner.name} · {runner.state}
          {containers.length > 0 && <ul>{containers.map((row) => <li key={row.key}>
            {row.worker} · {row.container.name} · {row.agent?.job?.label ?? (row.state === "Running job" ? "Job details unavailable" : row.state)}
          </li>)}</ul>}
        </li>;
      })}</ul>}
    </li>)}</ul>
    <div className="form-footer dialog-footer">
      <Button variant={variant} disabled={pending} onClick={() => void submit()}>{label}</Button>
      <p role="status" className="notice">{status}</p>
    </div>
  </>;
}

export function MaintenanceSummaryStrip({ pools, rows }: {
  pools: FleetResponse["pools"];
  rows: readonly ContainerRow[];
}) {
  if (pools.length === 0) return null;
  const allObserved = !pools.some(({ status }) => status !== "observed");
  const impact = summarizeMaintenanceImpact(pools, rows);
  return <div className="flex flex-wrap items-center gap-2 mt-2">
    <span className="badge inactive">{impact.poolsCount} {impact.poolsCount === 1 ? "pool" : "pools"}</span>
    {allObserved ? <>
      <span className="badge inactive">{impact.totalRunners} {impact.totalRunners === 1 ? "runner" : "runners"}</span>
      <span className={`badge ${impact.busyRunners > 0 ? "active" : "inactive"}`}>{impact.busyRunners} busy</span>
      <span className="badge good">{impact.idleRunners} idle</span>
      {impact.runningJobs > 0 && <span className="badge attention">{impact.runningJobs} {impact.runningJobs === 1 ? "job" : "jobs"} running</span>}
    </> : <span className="badge attention">Unobserved pools</span>}
  </div>;
}

export function createFleetMaintenance(
  section: HTMLElement,
  dialog: HTMLDialogElement,
  onChanged: () => void,
  options?: { createContainerRoot?: (container: HTMLElement) => { render(node: ReactNode): void } },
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
    update(session: EditorSession, pools: FleetResponse["pools"], rows: readonly ContainerRow[]) {
      snapshot = { session, pools, rows };
      const visible = actionNames.filter((action) => session.capabilities.installation.includes(actions[action].capability));
      section.hidden = visible.length === 0;
      if (section.hidden && dialog.open) dialog.close();
      const disabled = pools.length === 0 || pools.some(({ revision, status }) => revision === null || status !== "observed");
      root.render(<>
        <CardTitle>Fleet maintenance</CardTitle>
        <p className="form-help">Each action shows the pools, runners, and running jobs it affects before you confirm it.</p>
        <MaintenanceSummaryStrip pools={pools} rows={rows} />
        <div className="settings-actions">{visible.map((action) => <Button key={action} disabled={disabled}
          variant={action === "stop" ? "destructive" : "outline"} onClick={() => {
          const confirmed = snapshot;
          if (!confirmed || dialog.open) return;
          openDialog(dialog, heading, (active) =>
            <FleetPreview snapshot={confirmed} action={action} dialog={dialog} onChanged={onChanged} active={active} />);
        }}>{actions[action].label}</Button>)}</div>
      </>);
    },
  };
}
