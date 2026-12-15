import type { FormEvent, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { FleetResponse } from "./fleet-model.ts";
import { NumberField, wholeNumber } from "./pool-settings.tsx";
import { fetchJson, queries } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import { Button } from "./ui/button.tsx";
import { CardTitle } from "./ui/card.tsx";

export type BunnyPermissionName = "Read" | "Statistics";
export type BunnyPermissionCheckId = "listApps" | "getApp" | "getCharts" | "getSummary";
export type BunnyPermissionCheckStatus = "ok" | "missing-permission" | "unavailable" | "skipped";

export interface BunnyPermissionCheckView {
  id: BunnyPermissionCheckId;
  label: string;
  permission: BunnyPermissionName;
  status: BunnyPermissionCheckStatus;
  failure?: { kind: string; status?: number; providerCode?: string };
  detail?: string;
}

export interface BunnyPermissionsReportView {
  checkedAt: number;
  probedAppId: string | null;
  checks: readonly BunnyPermissionCheckView[];
  missingPermissions: readonly BunnyPermissionName[];
}

export const bunnyKeyRotationRunbookUrl =
  "https://github.com/jatmn/MagicKites/blob/main/docs/managed-deployment.md#rotating-a-bunny-scoped-api-key";

interface Policy {
  revision: number;
  applicationQuota: number | null;
  fleetCeiling: number | null;
  actorId: string | null;
  bunnyPermissions?: BunnyPermissionsReportView | null;
}

export interface FleetCapacitySnapshot {
  inFlightRunners: number;
  observedRunners: number | null;
}

export interface FleetCeilingUtilization {
  activeRunners: number;
  observedRunners: number | null;
  inFlightRunners: number;
  fleetCeiling: number | null;
  /** Integer percentage of fleet ceiling allocated, or null when no ceiling is set. */
  percent: number | null;
  /** Remaining runner slots before reaching the ceiling, or null when no ceiling is set. */
  headroom: number | null;
  /** True when >= 85% of the fleet ceiling is in use. */
  nearCeiling: boolean;
  /** True when active runners meet or exceed the fleet ceiling. */
  atCeiling: boolean;
}

/** Compute live utilization and headroom against the configured fleet ceiling. */
export function fleetCeilingUtilization(
  snapshot: FleetCapacitySnapshot,
  fleetCeiling: number | null,
): FleetCeilingUtilization {
  const inFlightRunners = Math.max(0, snapshot.inFlightRunners);
  const observedRunners = snapshot.observedRunners === null ? null : Math.max(0, snapshot.observedRunners);
  const activeRunners = Math.max(inFlightRunners, observedRunners ?? 0);
  if (fleetCeiling === null) {
    return {
      activeRunners, observedRunners, inFlightRunners, fleetCeiling: null,
      percent: null, headroom: null, nearCeiling: false, atCeiling: false,
    };
  }
  const ceiling = Math.max(0, fleetCeiling);
  if (ceiling === 0) {
    return {
      activeRunners, observedRunners, inFlightRunners, fleetCeiling: 0,
      percent: activeRunners > 0 ? 100 : 0,
      headroom: 0,
      nearCeiling: true,
      atCeiling: true,
    };
  }
  const percent = Math.round((activeRunners / ceiling) * 100);
  const headroom = Math.max(0, ceiling - activeRunners);
  const atCeiling = activeRunners >= ceiling;
  const nearCeiling = activeRunners * 100 >= ceiling * 85;
  return {
    activeRunners, observedRunners, inFlightRunners, fleetCeiling: ceiling,
    percent, headroom, nearCeiling, atCeiling,
  };
}

export function FleetCeilingMeter({ snapshot, fleetCeiling, applicationQuota }: {
  snapshot: FleetCapacitySnapshot;
  fleetCeiling: number | null;
  applicationQuota: number | null;
}) {
  const usage = fleetCeilingUtilization(snapshot, fleetCeiling);
  const badge = usage.fleetCeiling === null ? { tone: "inactive", label: "Maximum not set" }
    : usage.fleetCeiling === 0 ? { tone: "critical", label: "Maximum set to 0" }
    : usage.atCeiling ? { tone: "critical", label: "At fleet maximum" }
    : usage.nearCeiling ? { tone: "attention", label: "Near maximum (≥85%)" }
    : { tone: "good", label: "Headroom available" };
  const meterMax = usage.fleetCeiling !== null && usage.fleetCeiling > 0 ? usage.fleetCeiling : 1;
  const meterValue = usage.fleetCeiling !== null ? Math.min(usage.activeRunners, meterMax) : 0;

  return <section className="grid gap-2.5 mb-3" aria-label="Fleet maximum runners utilization">
    <div className="panel-section-heading">
      <h3>Fleet maximum runners utilization</h3>
      <span className={`badge ${badge.tone}`}>{badge.label}</span>
    </div>
    <dl className="stat-tiles">
      <div>
        <dt>Runners vs fleet maximum</dt>
        <dd>
          {usage.activeRunners} / {usage.fleetCeiling ?? "—"}
          {usage.fleetCeiling !== null && <meter className="metric-track mt-1.5" min={0} max={meterMax} value={meterValue}
            aria-label={`Fleet maximum runners utilization: ${usage.activeRunners} of ${usage.fleetCeiling} runners (${usage.percent}%)`} />}
          <small>{usage.observedRunners !== null && usage.observedRunners !== usage.inFlightRunners
            ? `${usage.inFlightRunners} in flight · ${usage.observedRunners} observed running`
            : `${usage.inFlightRunners} running / in-flight`}</small>
        </dd>
      </div>
      <div>
        <dt>Allocated</dt>
        <dd>
          {usage.percent === null ? "—" : `${usage.percent}%`}
          <small>{usage.fleetCeiling === null ? "Set a fleet maximum below" : `of ${usage.fleetCeiling}-runner maximum`}</small>
        </dd>
      </div>
      <div>
        <dt>Remaining headroom</dt>
        <dd>
          {usage.headroom === null ? "—" : usage.headroom}
          <small>{usage.headroom === null ? "Unbounded"
            : usage.headroom === 1 ? "1 runner slot remaining"
            : `${usage.headroom} runner slots remaining`}</small>
        </dd>
      </div>
    </dl>
    {usage.nearCeiling && usage.fleetCeiling !== null && <p className="notice !mb-0" data-tone="warning">
      {usage.fleetCeiling === 0
        ? "Fleet maximum runners is set to 0. No new runners can start until the maximum is raised."
        : usage.atCeiling
        ? `Fleet is at its ${usage.fleetCeiling}-runner maximum. Raise the maximum or wait for idle runners to retire before new builds start.`
        : `Fleet is using ${usage.percent}% of its ${usage.fleetCeiling}-runner maximum (${usage.headroom} ${usage.headroom === 1 ? "slot" : "slots"} remaining).`}
    </p>}
    {applicationQuota !== null && usage.fleetCeiling !== null && usage.fleetCeiling > applicationQuota && <p className="muted text-xs">
      Fleet maximum runners ({usage.fleetCeiling}) exceeds the Bunny application quota ({applicationQuota}); Bunny quota will cap scale-out first.
    </p>}
  </section>;
}

function permissionCheckBadge(check: BunnyPermissionCheckView): { tone: string; label: string } {
  switch (check.status) {
    case "ok":
      return { tone: "good", label: "OK" };
    case "missing-permission":
      return { tone: "critical", label: `Missing ${check.permission}` };
    case "unavailable":
      return { tone: "attention", label: "Unavailable" };
    case "skipped":
      return { tone: "inactive", label: "Skipped" };
  }
}

function permissionCheckDetail(check: BunnyPermissionCheckView): string | null {
  if (check.detail) return check.detail;
  if (!check.failure) return null;
  const parts = [
    check.failure.status === undefined ? undefined : `HTTP ${check.failure.status}`,
    check.failure.providerCode ?? check.failure.kind,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function BunnyPermissionsHealth({ report, checking = false, error = "", onRecheck }: {
  report: BunnyPermissionsReportView;
  checking?: boolean;
  error?: string;
  onRecheck?: () => void;
}) {
  const missing = report.missingPermissions;
  const hasUnavailable = report.checks.some((check) => check.status === "unavailable");
  const hasSkipped = report.checks.some((check) => check.status === "skipped");
  const overall = missing.length > 0
    ? { tone: "critical", label: `Missing ${missing.join(", ")}` }
    : hasUnavailable
      ? { tone: "attention", label: "Check unavailable" }
      : hasSkipped
        ? { tone: "inactive", label: "Partially verified" }
        : { tone: "good", label: "All checked permissions OK" };

  return <section className="grid gap-2.5 mt-4" aria-label="Bunny API key permissions">
    <div className="panel-section-heading">
      <h3>Bunny API key permissions</h3>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`badge ${overall.tone}`}>{overall.label}</span>
        {onRecheck && <Button type="button" variant="outline" disabled={checking} onClick={onRecheck}>
          {checking ? "Checking…" : "Re-check permissions"}
        </Button>}
      </div>
    </div>
    {missing.length > 0 && <p className="notice !mb-0" data-tone="warning" role="alert">
      Bunny API key is missing required Magic Containers permission{missing.length === 1 ? "" : "s"}:{" "}
      <strong>{missing.join(", ")}</strong>.
      {missing.includes("Statistics")
        ? " CPU, RAM and cost readings are disabled until the key is rotated."
        : " App inventory reads require Read access."}
      {" "}Bunny scoped key permissions cannot be edited after creation.{" "}
      <a href={bunnyKeyRotationRunbookUrl} target="_blank" rel="noreferrer">Rotate the Bunny scoped API key →</a>
    </p>}
    {error && <p className="notice !mb-0" data-tone="error" role="status">{error}</p>}
    <dl className="stat-tiles">
      {report.checks.map((check) => {
        const badge = permissionCheckBadge(check);
        const detail = permissionCheckDetail(check);
        return <div key={check.id}>
          <dt>{check.label} ({check.permission})</dt>
          <dd>
            <span className={`badge ${badge.tone}`}>{badge.label}</span>
            {detail && <small>{detail}</small>}
          </dd>
        </div>;
      })}
    </dl>
    <p className="muted text-xs">
      Required scoped permissions: Create, Read, Delete, Statistics on {"{\"MagicContainers\":[\"*\"]}"} with Global Allow off.{" "}
      <a href={bunnyKeyRotationRunbookUrl} target="_blank" rel="noreferrer">Key rotation runbook →</a>
    </p>
  </section>;
}

const path = "/v1/policies/fleet";

export interface FleetCapacityOptions {
  createContainerRoot?: (container: HTMLElement) => { render(node: ReactNode): void };
}

export function createFleetCapacity(container: HTMLElement, options?: FleetCapacityOptions) {
  const root = (options?.createContainerRoot ?? createRoot)(container);
  let session: EditorSession | null = null;
  let policy: Policy | null = null;
  let fleetSnapshot: FleetCapacitySnapshot | null = null;
  let request = 0;
  let lifetime = 0;
  let formKey = 0;
  let saving = false;
  let reloading = false;
  let recheckingPermissions = false;
  let permissionsError = "";
  let obsolete = false;
  let dirty = false;
  let retry = false;
  let retryMessage = "";
  let status = "";

  const canEditCapacity = () => session?.capabilities.installation.includes("set-application-quota") ?? false;
  const editing = () => dirty || container.querySelector("form:focus-within") !== null;

  function render() {
    const current = policy;
    const editable = canEditCapacity();
    const permissions = current?.bunnyPermissions ?? null;
    if (!editable) {
      if (!permissions) {
        container.hidden = true;
        root.render(null);
        return;
      }
      root.render(<BunnyPermissionsHealth report={permissions} checking={recheckingPermissions}
        error={permissionsError} onRecheck={() => void recheckPermissions()} />);
      container.hidden = false;
      return;
    }
    root.render(<>
      <CardTitle>Fleet capacity</CardTitle>
      {current && fleetSnapshot && <FleetCeilingMeter snapshot={fleetSnapshot}
        fleetCeiling={current.fleetCeiling} applicationQuota={current.applicationQuota} />}
      {current && <form key={formKey} className="settings-form" inert={saving || obsolete}
        onInput={() => { dirty = true; }} onSubmit={(event) => void save(event, current.revision)}>
        <div className="form-grid">
          <NumberField label="Bunny application quota" name="quota" defaultValue={current.applicationQuota ?? ""}
            hint="From the Bunny dashboard. Counts every app in the account." />
          <NumberField label="Fleet maximum runners" name="ceiling" defaultValue={current.fleetCeiling ?? ""}
            hint="The most runners all pools together can run." />
        </div>
        <Button type="submit" variant="default">Save fleet capacity</Button>
      </form>}
      {/* Outside the form, which is inert while saving, so the result stays announced. */}
      <p className="notice fleet-capacity-status" role="status"
        data-tone={saving ? "loading" : status === "Saved." ? undefined : "error"}>{status}</p>
      {retry && <Button disabled={reloading} onClick={() => void retryLoad()}>Retry</Button>}
      {permissions && <BunnyPermissionsHealth report={permissions} checking={recheckingPermissions}
        error={permissionsError} onRecheck={() => void recheckPermissions()} />}
    </>);
    container.hidden = false;
  }

  async function recheckPermissions() {
    const generation = lifetime;
    if (recheckingPermissions) return;
    recheckingPermissions = true;
    permissionsError = "";
    render();
    try {
      const next = await fetchJson<Policy>(`${path}?checkPermissions=1`).catch(() => null);
      if (lifetime !== generation) return;
      if (!next?.bunnyPermissions) {
        permissionsError = "Could not re-check Bunny API key permissions right now.";
        return;
      }
      if (policy && !obsolete && editing()) {
        policy = { ...policy, bunnyPermissions: next.bunnyPermissions };
      } else {
        policy = next;
        formKey++;
      }
      queries.setQueryData(["manager-capacity"], policy);
    } finally {
      if (lifetime === generation) {
        recheckingPermissions = false;
        render();
      }
    }
  }

  async function load(message = "", preserveDraft = false, force = false): Promise<boolean> {
    const current = ++request;
    const queryKey = ["manager-capacity"] as const;
    const fleetKey = ["manager-capacity-fleet"] as const;
    if (force) {
      await queries.cancelQueries({ queryKey, exact: true });
      if (current !== request) return true;
      queries.removeQueries({ queryKey, exact: true });
      queries.removeQueries({ queryKey: fleetKey, exact: true });
    }
    const [next, fleet] = await Promise.all([
      queries.fetchQuery({
        queryKey,
        staleTime: force ? 0 : 30_000,
        queryFn: ({ signal }) => fetchJson<Policy>(path, signal),
      }).catch(() => null),
      queries.fetchQuery({
        queryKey: fleetKey,
        staleTime: force ? 0 : 15_000,
        queryFn: ({ signal }) => fetchJson<FleetResponse>("/v1/fleet", signal),
      }).catch(() => null),
    ]);
    if (current !== request) return true;
    const prevSnapshot = fleetSnapshot;
    if (fleet?.totals) {
      fleetSnapshot = {
        inFlightRunners: fleet.totals.inFlightRunners,
        observedRunners: fleet.totals.observedRunners,
      };
    } else {
      fleetSnapshot = null;
    }
    if (!next || !Number.isSafeInteger(next.revision) ||
        (next.applicationQuota !== null && !Number.isSafeInteger(next.applicationQuota)) ||
        (next.fleetCeiling !== null && !Number.isSafeInteger(next.fleetCeiling))) {
      retry = true;
      retryMessage = message;
      status = message ? `${message} Fleet capacity could not be loaded.` : "Fleet capacity could not be loaded.";
      render();
      return false;
    }
    if (preserveDraft && policy && !obsolete && editing()) {
      const permissionsChanged = JSON.stringify(policy.bunnyPermissions ?? null) !== JSON.stringify(next.bunnyPermissions ?? null);
      if (permissionsChanged) policy = { ...policy, bunnyPermissions: next.bunnyPermissions };
      const snapshotChanged = prevSnapshot?.inFlightRunners !== fleetSnapshot?.inFlightRunners
        || prevSnapshot?.observedRunners !== fleetSnapshot?.observedRunners
        || (prevSnapshot === null) !== (fleetSnapshot === null);
      if (retry) {
        retry = false;
        status = message;
        render();
      } else if (snapshotChanged || permissionsChanged) {
        render();
      }
      return true;
    }
    policy = next;
    formKey++;
    retry = false;
    obsolete = false;
    dirty = false;
    status = message || (next.actorId === "bunny-quota-error"
      ? "Bunny refused a runner at its application limit. Enter the quota to admit runners again." : "");
    render();
    return true;
  }

  async function retryLoad() {
    const generation = lifetime;
    if (reloading || saving) return;
    reloading = true;
    render();
    try {
      await load(retryMessage, !obsolete, true);
    } finally {
      if (lifetime === generation) {
        reloading = false;
        render();
      }
    }
  }

  async function save(event: FormEvent<HTMLFormElement>, revision: number) {
    event.preventDefault();
    if (!session || saving || obsolete) return;
    const generation = lifetime;
    const fields = new FormData(event.currentTarget);
    const quota = wholeNumber(String(fields.get("quota") ?? ""));
    const ceiling = wholeNumber(String(fields.get("ceiling") ?? ""));
    if (quota === null || ceiling === null) {
      status = "Enter both the quota and the fleet maximum runners as whole numbers.";
      render();
      return;
    }
    request++;
    saving = true;
    status = "Saving…";
    render();
    try {
      const response = await send(path, session, "PUT", {
        applicationQuota: quota, fleetCeiling: ceiling, revision,
      }).catch(() => null);
      if (lifetime !== generation) return;
      if (response?.ok || response?.status === 409) {
        obsolete = true;
        dirty = false;
        await load(response.ok ? "Saved." : "Fleet capacity changed before this save.", false, true);
      } else {
        const message = response ? await failure(response) : "The manager didn't answer.";
        if (lifetime === generation) status = message;
      }
    } finally {
      if (lifetime === generation) {
        saving = false;
        render();
      }
    }
  }

  function hide() {
    request++;
    lifetime++;
    policy = null;
    fleetSnapshot = null;
    session = null;
    saving = false;
    reloading = false;
    recheckingPermissions = false;
    permissionsError = "";
    obsolete = false;
    dirty = false;
    retry = false;
    retryMessage = "";
    status = "";
    container.hidden = true;
    queries.removeQueries({ queryKey: ["manager-capacity"] });
    queries.removeQueries({ queryKey: ["manager-capacity-fleet"] });
    root.render(null);
  }

  return {
    hide,
    async update(next: EditorSession) {
      const allowed = next.capabilities.installation.includes("set-application-quota") ||
        next.capabilities.installation.includes("view-policy");
      if (!allowed) {
        hide();
        return true;
      }
      session = next;
      return saving || reloading || !!policy && !obsolete && editing() ? true : await load("", true);
    },
  };
}
