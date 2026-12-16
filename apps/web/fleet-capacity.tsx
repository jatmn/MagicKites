import type { FormEvent, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { capacityLabels } from "./dashboard-labels.ts";
import type { FleetResponse } from "./fleet-model.ts";
import { NumberField, wholeNumber } from "./pool-settings.tsx";
import { fetchJson, queries } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import { CardTitle } from "./ui/card.tsx";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";

import type {
  BunnyPermissionCheck as BunnyPermissionCheckView,
  BunnyPermissionsReport as BunnyPermissionsReportView,
} from "../../packages/providers/bunny.ts";
export type { BunnyPermissionCheckView, BunnyPermissionsReportView };
export type {
  BunnyPermissionName,
  BunnyPermissionCheckId,
  BunnyPermissionCheckStatus,
} from "../../packages/providers/bunny.ts";

const bunnyKeyGuideUrl =
  "https://github.com/jatmn/MagicKites/blob/main/docs/bunny-api-key.md";

export const bunnyKeyRotationRunbookUrl =
  "https://github.com/jatmn/MagicKites/blob/main/docs/managed-deployment.md#rotating-a-bunny-scoped-api-key";

interface Policy {
  revision: number;
  applicationQuota: number | null;
  fleetCeiling: number | null;
  actorId: string | null;
  bunnyPermissions?: BunnyPermissionsReportView | null;
  domains?: {
    publicUrl: string;
    extraHosts: readonly string[];
    cnameTarget?: string;
    callbackUrl: string;
  };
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
  const observedRunners =
    snapshot.observedRunners === null
      ? null
      : Math.max(0, snapshot.observedRunners);
  const activeRunners = Math.max(inFlightRunners, observedRunners ?? 0);
  if (fleetCeiling === null) {
    return {
      activeRunners,
      observedRunners,
      inFlightRunners,
      fleetCeiling: null,
      percent: null,
      headroom: null,
      nearCeiling: false,
      atCeiling: false,
    };
  }
  const ceiling = Math.max(0, fleetCeiling);
  if (ceiling === 0) {
    return {
      activeRunners,
      observedRunners,
      inFlightRunners,
      fleetCeiling: 0,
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
    activeRunners,
    observedRunners,
    inFlightRunners,
    fleetCeiling: ceiling,
    percent,
    headroom,
    nearCeiling,
    atCeiling,
  };
}

export function FleetCeilingMeter({
  snapshot,
  fleetCeiling,
  applicationQuota,
}: {
  snapshot: FleetCapacitySnapshot;
  fleetCeiling: number | null;
  applicationQuota: number | null;
}) {
  const usage = fleetCeilingUtilization(snapshot, fleetCeiling);
  const badge =
    usage.fleetCeiling === null
      ? { tone: "inactive", label: capacityLabels.maxNotSet }
      : usage.fleetCeiling === 0
        ? { tone: "critical", label: capacityLabels.maxZero }
        : usage.atCeiling
          ? { tone: "critical", label: capacityLabels.atMaximum }
          : usage.nearCeiling
            ? { tone: "attention", label: capacityLabels.closeToMaximum }
            : { tone: "good", label: capacityLabels.roomToAdd };
  const meterMax =
    usage.fleetCeiling !== null && usage.fleetCeiling > 0
      ? usage.fleetCeiling
      : 1;
  const meterValue =
    usage.fleetCeiling !== null ? Math.min(usage.activeRunners, meterMax) : 0;

  return (
    <section
      className="mb-3 grid gap-2.5"
      aria-label={capacityLabels.maxAllPools}
    >
      <div className="panel-section-heading">
        <h3>{capacityLabels.maxAllPools}</h3>
        <span className={`badge ${badge.tone}`}>{badge.label}</span>
      </div>
      <dl className="stat-tiles">
        <div>
          <dt>Runners vs maximum</dt>
          <dd>
            {usage.activeRunners} / {usage.fleetCeiling ?? "—"}
            {usage.fleetCeiling !== null && (
              <meter
                className="metric-track mt-1.5"
                min={0}
                max={meterMax}
                value={meterValue}
                aria-label={`Maximum runners (all pools): ${usage.activeRunners} of ${usage.fleetCeiling} runners (${usage.percent}%)`}
              />
            )}
            <small>
              {usage.observedRunners !== null &&
              usage.observedRunners !== usage.inFlightRunners
                ? `${usage.inFlightRunners} ${capacityLabels.startingOrRunning} · ${usage.observedRunners} reported by Bunny`
                : `${usage.inFlightRunners} ${capacityLabels.startingOrRunning}`}
            </small>
          </dd>
        </div>
        <div>
          <dt>{capacityLabels.used}</dt>
          <dd>
            {usage.percent === null ? "—" : `${usage.percent}%`}
            <small>
              {usage.fleetCeiling === null
                ? "Set a maximum below"
                : `of ${usage.fleetCeiling}-runner maximum`}
            </small>
          </dd>
        </div>
        <div>
          <dt>{capacityLabels.runnersYouCanAdd}</dt>
          <dd>
            {usage.headroom === null ? "—" : usage.headroom}
            <small>
              {usage.headroom === null
                ? capacityLabels.noLimit
                : `${usage.headroom} more ${usage.headroom === 1 ? "runner" : "runners"} allowed`}
            </small>
          </dd>
        </div>
      </dl>
      {usage.nearCeiling && usage.fleetCeiling !== null && (
        <p className="notice !mb-0" data-tone="warning">
          {usage.fleetCeiling === 0
            ? "Maximum runners (all pools) is set to 0. No new runners can start until the maximum is raised."
            : usage.atCeiling
              ? `Your fleet is at its ${usage.fleetCeiling}-runner maximum. Raise the maximum or wait for idle runners to shut down before new builds start.`
              : `Your fleet is using ${usage.percent}% of its ${usage.fleetCeiling}-runner maximum (${usage.headroom} more ${usage.headroom === 1 ? "runner" : "runners"} allowed).`}
        </p>
      )}
      {applicationQuota !== null &&
        usage.fleetCeiling !== null &&
        usage.fleetCeiling > applicationQuota && (
          <p className="muted text-xs">
            Maximum runners ({usage.fleetCeiling}) is above the Bunny app limit
            ({applicationQuota}). An app can hold multiple runners. See Limits
            for actual app usage.
          </p>
        )}
    </section>
  );
}

function permissionCheckBadge(check: BunnyPermissionCheckView): {
  tone: string;
  label: string;
} {
  switch (check.status) {
    case "ok":
      return { tone: "good", label: "OK" };
    case "over-broad":
      return { tone: "critical", label: "Too broad" };
    case "missing-permission":
      return { tone: "critical", label: `Missing ${check.permission}` };
    case "unavailable":
      return { tone: "attention", label: "Unavailable" };
    case "skipped":
      return { tone: "inactive", label: "Skipped" };
  }
}

function permissionCheckTooltip(
  check: BunnyPermissionCheckView,
): string | undefined {
  if (!check.failure) return undefined;
  const parts = [
    check.failure.status === undefined
      ? undefined
      : `HTTP ${check.failure.status}`,
    check.failure.providerCode ?? check.failure.kind,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function DomainSettings({
  domains,
  secureOrigin = globalThis.isSecureContext
    ? globalThis.location?.origin
    : undefined,
}: {
  domains: NonNullable<Policy["domains"]>;
  secureOrigin?: string;
}) {
  const hostname = new URL(domains.publicUrl).hostname;
  return (
    <section
      className="mt-4 grid gap-2.5 [overflow-wrap:anywhere]"
      aria-label="Manager domain"
    >
      <h3>Manager domain</h3>
      <p>
        Public URL <a href={domains.publicUrl}>{domains.publicUrl}</a>
      </p>
      <p>
        Extra hosts <code>{domains.extraHosts.join(", ") || "None"}</code>
      </p>
      <ol className="grid list-decimal gap-2 pl-5">
        <li>
          Add <code>{hostname}</code> to the endpoint’s pull zone. Point its
          CNAME to{" "}
          <code>
            {domains.cnameTarget ?? "the target shown under Hostnames in Bunny"}
          </code>
          . Use flattening at the apex.
        </li>
        <li>
          Certificate status —{" "}
          {secureOrigin === domains.publicUrl
            ? "HTTPS active in this browser"
            : "Unverified from this page"}
          . Check issuance and Force SSL in Bunny.
        </li>
        <li>
          Register the GitHub OAuth callback <code>{domains.callbackUrl}</code>
        </li>
      </ol>
      <p>
        Redeploy the manager to change <code>PUBLIC_URL</code>,{" "}
        <code>PUBLIC_EXTRA_HOSTS</code> or <code>BUNNY_CNAME_TARGET</code>. Keep
        the old host active until all runners have moved.
      </p>
    </section>
  );
}

export function BunnyPermissionsHealth({
  report,
  checking = false,
  error = "",
  onRecheck,
}: {
  report: BunnyPermissionsReportView;
  checking?: boolean;
  error?: string;
  onRecheck?: () => void;
}) {
  const missing = report.missingPermissions;
  const managerMissing = missing.filter(
    (p) => p === "Read" || p === "Statistics",
  );
  const excessive = report.checks.filter(
    (check) => check.status === "over-broad",
  );
  const overBroad = excessive.length > 0;
  const keys = new Set(
    excessive.flatMap((check) => (check.keyName ? [check.keyName] : [])),
  );
  const hasUnavailable = report.checks.some(
    (check) => check.status === "unavailable",
  );
  const hasSkipped = report.checks.some((check) => check.status === "skipped");
  const overall = overBroad
    ? { tone: "critical", label: "Too broad" }
    : missing.length > 0
      ? { tone: "critical", label: `Missing ${missing.join(", ")}` }
      : hasUnavailable
        ? { tone: "attention", label: "Check unavailable" }
        : hasSkipped
          ? { tone: "inactive", label: "Some checks skipped" }
          : { tone: "good", label: "All checked permissions OK" };

  return (
    <section
      className="mt-4 grid gap-2.5"
      aria-label="Bunny API key permissions"
    >
      <div className="panel-section-heading">
        <h3>Bunny API key permissions</h3>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`badge ${overall.tone}`}>{overall.label}</span>
          {onRecheck && (
            <IconButton
              icon="refresh"
              size="card"
              label="Re-check Bunny permissions"
              tooltip={
                checking ? "Checking permissions…" : "Re-check permissions"
              }
              disabled={checking}
              busy={checking}
              onClick={onRecheck}
            />
          )}
        </div>
      </div>
      {overBroad && (
        <p className="notice !mb-0" data-tone="warning" role="alert">
          Bunny key is broader than MagicKites needs.{" "}
          {keys.size > 0 && (
            <>
              Check <code>{[...keys].join(", ")}</code>.{" "}
            </>
          )}
          <a href={bunnyKeyGuideUrl} target="_blank" rel="noreferrer">
            Review the required scopes and replace the affected key →
          </a>
        </p>
      )}
      {managerMissing.length > 0 && (
        <p className="notice !mb-0" data-tone="warning" role="alert">
          Manager key <code>BUNNY_API_KEY</code> is missing{" "}
          <strong>{managerMissing.join(", ")}</strong>.
          {missing.includes("Statistics") &&
            " CPU, memory, and cost readings are turned off until the key is replaced."}
          {missing.includes("Read") && " Listing runners requires Read access."}{" "}
          <a href={bunnyKeyRotationRunbookUrl} target="_blank" rel="noreferrer">
            Replace this key →
          </a>
        </p>
      )}
      {(["DnsZone.Read", "PullZone.Read"] as const).map(
        (permission) =>
          missing.includes(permission) && (
            <p
              key={permission}
              className="notice !mb-0"
              data-tone="warning"
              role="alert"
            >
              <code>
                {permission === "DnsZone.Read"
                  ? "BUNNY_DNS_API_KEY"
                  : "BUNNY_PULLZONE_API_KEY"}
              </code>{" "}
              is missing <strong>{permission}</strong> for the selected zone.{" "}
              <a
                href={bunnyKeyGuideUrl + "#optional-custom-domain-keys"}
                target="_blank"
                rel="noreferrer"
              >
                Check the zone and its key →
              </a>
            </p>
          ),
      )}
      {error && (
        <p className="notice !mb-0" data-tone="error" role="status">
          {error}
        </p>
      )}
      <dl className="stat-tiles">
        {report.checks.map((check) => {
          const badge = permissionCheckBadge(check);
          const detail =
            check.detail ??
            (check.status === "missing-permission"
              ? "Permission denied by Bunny"
              : check.status === "unavailable"
                ? "Bunny could not confirm access"
                : null);
          const techTooltip = permissionCheckTooltip(check);
          return (
            <div key={check.id}>
              <dt>
                {check.label} ({check.permission})
              </dt>
              <dd>
                <span className={`badge ${badge.tone}`} title={techTooltip}>
                  {badge.label}
                </span>
                {detail && <small title={techTooltip}>{detail}</small>}
              </dd>
            </div>
          );
        })}
      </dl>
      <p className="muted text-xs">
        Manager key requires Create, Read, Delete and Statistics for all Bunny
        apps with Global Allow off. Create and Delete are never tested.{" "}
        <a href={bunnyKeyRotationRunbookUrl} target="_blank" rel="noreferrer">
          Manager key replacement guide →
        </a>
      </p>
    </section>
  );
}

const path = "/v1/policies/fleet";

export interface FleetCapacityOptions {
  createContainerRoot?: (container: HTMLElement) => {
    render(node: ReactNode): void;
  };
}

export function createFleetCapacity(
  container: HTMLElement,
  options?: FleetCapacityOptions,
) {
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

  const canEditCapacity = () =>
    session?.capabilities.installation.includes("set-application-quota") ??
    false;
  const editing = () =>
    dirty || container.querySelector("form:focus-within") !== null;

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
      root.render(
        <BunnyPermissionsHealth
          report={permissions}
          checking={recheckingPermissions}
          error={permissionsError}
          onRecheck={() => void recheckPermissions()}
        />,
      );
      container.hidden = false;
      return;
    }
    root.render(
      <>
        <CardTitle>Fleet capacity</CardTitle>
        {current && fleetSnapshot && (
          <FleetCeilingMeter
            snapshot={fleetSnapshot}
            fleetCeiling={current.fleetCeiling}
            applicationQuota={current.applicationQuota}
          />
        )}
        {current && (
          <form
            key={formKey}
            className="settings-form"
            inert={saving || obsolete}
            onInput={() => {
              dirty = true;
            }}
            onSubmit={(event) => void save(event, current.revision)}
          >
            <div className="form-grid">
              <NumberField
                label={capacityLabels.bunnyAppLimit}
                name="quota"
                defaultValue={current.applicationQuota ?? ""}
                hint={capacityLabels.bunnyAppLimitTooltip}
              />
              <NumberField
                label={capacityLabels.maxAllPools}
                name="ceiling"
                defaultValue={current.fleetCeiling ?? ""}
                hint="The most runners all pools together can run."
              />
            </div>
            <ActionButton icon="save" type="submit" variant="default">
              Save fleet capacity
            </ActionButton>
          </form>
        )}
        {/* Outside the form, which is inert while saving, so the result stays announced. */}
        <p
          className="notice fleet-capacity-status"
          role="status"
          data-tone={
            saving ? "loading" : status === "Saved." ? undefined : "error"
          }
        >
          {status}
        </p>
        {retry && (
          <IconButton
            icon="retry"
            size="card"
            label="Retry loading fleet capacity"
            tooltip="Retry"
            disabled={reloading}
            onClick={() => void retryLoad()}
          />
        )}
        {current?.domains && <DomainSettings domains={current.domains} />}
        {permissions && (
          <BunnyPermissionsHealth
            report={permissions}
            checking={recheckingPermissions}
            error={permissionsError}
            onRecheck={() => void recheckPermissions()}
          />
        )}
      </>,
    );
    container.hidden = false;
  }

  async function recheckPermissions() {
    const generation = lifetime;
    if (recheckingPermissions) return;
    recheckingPermissions = true;
    permissionsError = "";
    render();
    try {
      const next = await fetchJson<Policy>(`${path}?checkPermissions=1`).catch(
        () => null,
      );
      if (lifetime !== generation) return;
      if (!next?.bunnyPermissions) {
        permissionsError =
          "Could not re-check Bunny API key permissions right now.";
        return;
      }
      if (policy && !obsolete && editing()) {
        const { domains: _previousDomains, ...rest } = policy;
        policy = {
          ...rest,
          bunnyPermissions: next.bunnyPermissions,
          ...(next.domains !== undefined ? { domains: next.domains } : {}),
        };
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

  async function load(
    message = "",
    preserveDraft = false,
    force = false,
  ): Promise<boolean> {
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
      queries
        .fetchQuery({
          queryKey,
          staleTime: force ? 0 : 30_000,
          queryFn: ({ signal }) => fetchJson<Policy>(path, signal),
        })
        .catch(() => null),
      queries
        .fetchQuery({
          queryKey: fleetKey,
          staleTime: force ? 0 : 15_000,
          queryFn: ({ signal }) =>
            fetchJson<FleetResponse>("/v1/fleet", signal),
        })
        .catch(() => null),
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
    if (
      !next ||
      !Number.isSafeInteger(next.revision) ||
      (next.applicationQuota !== null &&
        !Number.isSafeInteger(next.applicationQuota)) ||
      (next.fleetCeiling !== null && !Number.isSafeInteger(next.fleetCeiling))
    ) {
      retry = true;
      retryMessage = message;
      status = message
        ? `${message} Fleet capacity could not be loaded.`
        : "Fleet capacity could not be loaded.";
      render();
      return false;
    }
    if (preserveDraft && policy && !obsolete && editing()) {
      const permissionsChanged =
        JSON.stringify(policy.bunnyPermissions ?? null) !==
        JSON.stringify(next.bunnyPermissions ?? null);
      const domainsChanged =
        JSON.stringify(policy.domains) !== JSON.stringify(next.domains);
      if (permissionsChanged || domainsChanged) {
        const { bunnyPermissions: _bp, domains: _d, ...rest } = policy;
        policy = {
          ...rest,
          ...(next.bunnyPermissions !== undefined
            ? { bunnyPermissions: next.bunnyPermissions }
            : {}),
          ...(next.domains !== undefined ? { domains: next.domains } : {}),
        };
      }
      const snapshotChanged =
        prevSnapshot?.inFlightRunners !== fleetSnapshot?.inFlightRunners ||
        prevSnapshot?.observedRunners !== fleetSnapshot?.observedRunners ||
        (prevSnapshot === null) !== (fleetSnapshot === null);
      if (retry) {
        retry = false;
        status = message;
        render();
      } else if (snapshotChanged || permissionsChanged || domainsChanged) {
        render();
      }
      return true;
    }
    policy = next;
    formKey++;
    retry = false;
    obsolete = false;
    dirty = false;
    status =
      message ||
      (next.actorId === "bunny-quota-error"
        ? "Bunny refused to start a runner because your account's app limit is reached. Enter the Bunny app limit to start runners again."
        : "");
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
      status =
        "Enter both the Bunny app limit and the maximum runners as whole numbers.";
      render();
      return;
    }
    request++;
    saving = true;
    status = "Saving…";
    render();
    try {
      const response = await send(path, session, "PUT", {
        applicationQuota: quota,
        fleetCeiling: ceiling,
        revision,
      }).catch(() => null);
      if (lifetime !== generation) return;
      if (response?.ok || response?.status === 409) {
        obsolete = true;
        dirty = false;
        await load(
          response.ok ? "Saved." : "Fleet capacity changed before this save.",
          false,
          true,
        );
      } else {
        const message = response
          ? await failure(response)
          : "MagicKites didn't respond.";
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
      const allowed =
        next.capabilities.installation.includes("set-application-quota") ||
        next.capabilities.installation.includes("view-policy");
      if (!allowed) {
        hide();
        return true;
      }
      session = next;
      return saving || reloading || (!!policy && !obsolete && editing())
        ? true
        : await load("", true);
    },
  };
}
