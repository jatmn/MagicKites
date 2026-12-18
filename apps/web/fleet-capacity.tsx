import type { FormEvent, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { capacityLabels } from "./dashboard-labels.ts";
import type { FleetResponse } from "./fleet-model.ts";
import { count } from "./format.ts";
import { NumberField, wholeNumber } from "./pool-settings.tsx";
import { fetchJson, queries } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import {
  Alert,
  Button,
  CopyButton,
  DataTable,
  EmptyState,
  FormField,
  FormSection,
  Input,
  StatCard,
  StatCardGrid,
  StatusBadge,
  TechnicalDetails,
  UnavailableState,
  usageReading,
  type StatusTone,
} from "./ui/index.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import { formGridClasses } from "./ui/form-section.tsx";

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
  const used = usageReading(
    "Fleet maximum runners utilization",
    usage.activeRunners,
    usage.fleetCeiling,
    count,
  );
  const warning =
    usage.fleetCeiling === 0
      ? capacityLabels.maxZero
      : usage.atCeiling
        ? capacityLabels.atMaximum
        : usage.nearCeiling
          ? capacityLabels.closeToMaximum
          : null;
  return (
    <section
      aria-label="Fleet maximum runners utilization"
      className="grid min-w-0 gap-3"
    >
      <StatCardGrid>
        <StatCard
          label="Active runners"
          value={usage.activeRunners}
          detail={
            usage.fleetCeiling === null
              ? capacityLabels.maxNotSet
              : "Maximum " + usage.fleetCeiling
          }
          help={
            usage.inFlightRunners +
            " " +
            capacityLabels.startingOrRunning +
            (usage.observedRunners === null
              ? ""
              : " · " + usage.observedRunners + " reported by Bunny") +
            "."
          }
        />
        <StatCard
          label={capacityLabels.used}
          value={usage.percent === null ? "—" : usage.percent + "%"}
          utilization={used}
          detail={used?.valueText}
        />
        <StatCard
          label={capacityLabels.runnersYouCanAdd}
          value={usage.headroom ?? "—"}
          detail={usage.headroom === null ? capacityLabels.noLimit : undefined}
        />
      </StatCardGrid>
      {warning && (
        <Alert
          tone={usage.atCeiling ? "critical" : "attention"}
          badge={warning}
        >
          {usage.atCeiling
            ? "Raise the maximum to start more runners."
            : usage.headroom + " more runners allowed"}
        </Alert>
      )}
      {applicationQuota !== null &&
        usage.fleetCeiling !== null &&
        usage.fleetCeiling > applicationQuota && (
          <Alert>
            Maximum runners ({usage.fleetCeiling}) is above the Bunny app limit
            ({applicationQuota}). Apps can hold multiple runners.
          </Alert>
        )}
    </section>
  );
}

function permissionCheckBadge(check: BunnyPermissionCheckView): {
  tone: StatusTone;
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
      return { tone: "attention", label: "Check failed" };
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

/** Bunny's CDN dashboard, where a pull zone's General → Hostnames lists its CNAME target. */
export const bunnyHostnamesUrl = "https://dash.bunny.net/cdn";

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
    <FormSection
      title="Manager domain"
      help="Redeploy to change PUBLIC_URL, PUBLIC_EXTRA_HOSTS or BUNNY_CNAME_TARGET and keep the old host active until runners move."
      headerAction={
        secureOrigin === domains.publicUrl ? (
          <StatusBadge tone="good">HTTPS active in this browser</StatusBadge>
        ) : (
          <StatusBadge tone="attention">Unverified HTTPS</StatusBadge>
        )
      }
    >
      <Alert tone="muted" badge="Read-only">
        These values come from the manager’s deployment configuration.
      </Alert>
      <div className={formGridClasses}>
        <FormField
          label="Public URL"
          htmlFor="manager-public-url"
          help="Check certificate issuance and Force SSL in Bunny."
        >
          <Input id="manager-public-url" value={domains.publicUrl} readOnly />
        </FormField>
        <FormField label="Extra hosts" htmlFor="manager-extra-hosts">
          <Input
            id="manager-extra-hosts"
            value={domains.extraHosts.join(", ")}
            placeholder="None"
            readOnly
          />
        </FormField>
        <FormField
          label="CNAME target"
          htmlFor={domains.cnameTarget ? "manager-cname" : undefined}
          help={
            "Add " +
            hostname +
            " to the endpoint pull zone and point its CNAME here, using flattening at the apex."
          }
        >
          {domains.cnameTarget ? (
            <Input id="manager-cname" value={domains.cnameTarget} readOnly />
          ) : (
            <div>
              <ActionButton
                icon="external"
                variant="outline"
                href={bunnyHostnamesUrl}
                external
                tooltip="Open the endpoint pull zone, then General → Hostnames."
              >
                See Hostnames in Bunny
              </ActionButton>
            </div>
          )}
        </FormField>
      </div>
      <FormField
        label="GitHub OAuth callback"
        htmlFor="manager-callback"
        help="Register this callback URL in GitHub."
      >
        <div className="flex min-w-0 items-center gap-2">
          <Input id="manager-callback" value={domains.callbackUrl} readOnly />
          <CopyButton
            value={domains.callbackUrl}
            label="Copy GitHub OAuth callback URL"
          />
        </div>
      </FormField>
    </FormSection>
  );
}

function permissionStatus(row: BunnyPermissionCheckView) {
  const badge = permissionCheckBadge(row);
  return <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>;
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
  const overall: { tone: StatusTone; label: string } = overBroad
    ? { tone: "critical", label: "Too broad" }
    : missing.length > 0
      ? { tone: "critical", label: missing.length + " missing" }
      : hasUnavailable
        ? { tone: "attention", label: "Check failed" }
        : hasSkipped
          ? { tone: "inactive", label: "Some checks skipped" }
          : !report.checks.length
            ? { tone: "inactive", label: "No checks reported" }
            : { tone: "good", label: "All checked permissions OK" };
  const details = report.checks.filter(
    (check) => check.detail || check.failure,
  );
  return (
    <FormSection
      title="Bunny API key permissions"
      help="Allow Create, Read, Delete and Statistics on all apps with Global Allow off, noting Create and Delete are never tested."
      headerAction={
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={overall.tone}>{overall.label}</StatusBadge>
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
      }
    >
      <div className="contents [overflow-wrap:anywhere]">
        {overBroad && (
          <Alert
            tone="critical"
            actions={
              <Button variant="outline" asChild>
                <a href={bunnyKeyGuideUrl}>Restrict access</a>
              </Button>
            }
          >
            Bunny key is broader than MagicKites needs. {[...keys].join(", ")}
          </Alert>
        )}
        {!!managerMissing.length && (
          <Alert tone="critical">
            Replace BUNNY_API_KEY with a key granting{" "}
            {managerMissing.join(" and ")} to restore{" "}
            {managerMissing
              .map((permission) =>
                permission === "Read"
                  ? "runner listings"
                  : "CPU, memory and cost readings",
              )
              .join(" and ")}
            .
          </Alert>
        )}
        {(["DnsZone.Read", "PullZone.Read"] as const).map(
          (permission) =>
            missing.includes(permission) && (
              <Alert
                key={permission}
                tone="critical"
                actions={
                  <Button variant="outline" asChild>
                    <a href={bunnyKeyGuideUrl + "#optional-custom-domain-keys"}>
                      Check zone key
                    </a>
                  </Button>
                }
              >
                {permission === "DnsZone.Read"
                  ? "BUNNY_DNS_API_KEY"
                  : "BUNNY_PULLZONE_API_KEY"}{" "}
                needs {permission} for the selected zone.
              </Alert>
            ),
        )}
        {error && <Alert tone="critical">{error}</Alert>}
      </div>
      <DataTable
        rows={report.checks}
        rowKey={(row) => row.id}
        caption="Bunny access"
        columns={[
          {
            id: "permission",
            header: "Permission",
            cell: (row) => row.label + " (" + row.permission + ")",
          },
          {
            id: "status",
            header: "Status",
            cell: permissionStatus,
          },
        ]}
        empty={{ message: "Bunny returned no checks. Re-check permissions." }}
        unavailableNote={
          hasUnavailable
            ? {
                message: "Bunny couldn’t confirm access. Re-check permissions.",
              }
            : undefined
        }
      />
      {!!details.length && (
        <TechnicalDetails
          label="Check details"
          items={details.map((check) => ({
            label: check.label,
            value: [check.detail, permissionCheckTooltip(check)]
              .filter(Boolean)
              .join(" · "),
          }))}
        />
      )}
      <div>
        <Button variant="outline" asChild>
          <a href={bunnyKeyRotationRunbookUrl} target="_blank" rel="noreferrer">
            Manager key replacement guide
          </a>
        </Button>
      </div>
    </FormSection>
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

  let page: "limits" | "domain" | "bunny" | null = null;
  let draft: { quota: string; ceiling: string } | null = null;
  function render() {
    const current = policy;
    container.hidden = !page;
    if (!page) {
      root.render(null);
      return;
    }
    const retryButton = retry && (
      <Button
        variant="outline"
        disabled={reloading}
        onClick={() => void retryLoad()}
      >
        Retry loading fleet capacity
      </Button>
    );
    if (!current) {
      root.render(
        retry ? (
          <UnavailableState message={status} action={retryButton} />
        ) : (
          <EmptyState message="Loading fleet policy…" />
        ),
      );
      return;
    }
    if (page !== "limits") {
      root.render(
        retry ? (
          <UnavailableState message={status} action={retryButton} />
        ) : page === "domain" ? (
          current.domains ? (
            <DomainSettings domains={current.domains} />
          ) : (
            <UnavailableState message="Manager domain wasn’t reported. Refresh to retry." />
          )
        ) : current.bunnyPermissions ? (
          <BunnyPermissionsHealth
            report={current.bunnyPermissions}
            checking={recheckingPermissions}
            error={permissionsError}
            onRecheck={() => void recheckPermissions()}
          />
        ) : (
          <UnavailableState
            message={
              permissionsError || "No Bunny key report. Re-check permissions."
            }
            action={
              <Button
                variant="outline"
                disabled={recheckingPermissions}
                onClick={() => void recheckPermissions()}
              >
                Re-check permissions
              </Button>
            }
          />
        ),
      );
      return;
    }
    if (!canEditCapacity()) {
      root.render(null);
      container.hidden = true;
      return;
    }
    root.render(
      <div className="grid min-w-0 gap-3">
        {fleetSnapshot && (
          <FleetCeilingMeter
            snapshot={fleetSnapshot}
            fleetCeiling={current.fleetCeiling}
            applicationQuota={current.applicationQuota}
          />
        )}
        <form
          key={formKey}
          inert={saving || obsolete}
          onInput={(e) => {
            dirty = true;
            const fields = new FormData(e.currentTarget);
            draft = {
              quota: String(fields.get("quota") ?? ""),
              ceiling: String(fields.get("ceiling") ?? ""),
            };
          }}
          onSubmit={(event) => void save(event, current.revision)}
        >
          <FormSection
            title="Fleet capacity"
            footer={
              <ActionButton icon="save" type="submit" variant="default">
                Save fleet capacity
              </ActionButton>
            }
          >
            <div className="grid min-w-0 gap-3 lg:grid-cols-2">
              <NumberField
                label={capacityLabels.bunnyAppLimit}
                name="quota"
                max={100000}
                defaultValue={draft?.quota ?? current.applicationQuota ?? ""}
                hint="Bunny limits the number of apps, each of which can run multiple runners."
              />
              <NumberField
                label={capacityLabels.maxAllPools}
                name="ceiling"
                max={100000}
                defaultValue={draft?.ceiling ?? current.fleetCeiling ?? ""}
                hint="The most runners all pools together can run."
              />
            </div>
          </FormSection>
        </form>
        <Alert
          tone={
            saving || !status
              ? "info"
              : status === "Saved."
                ? "good"
                : "critical"
          }
          actions={retryButton}
        >
          {status}
        </Alert>
      </div>,
    );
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
    draft = null;
    formKey++;
    retry = false;
    obsolete = false;
    dirty = false;
    status =
      message ||
      (next.actorId === "bunny-quota-error"
        ? "Bunny blocked runner starts at your account limit, so enter the Bunny app limit."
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
    page = null;
    draft = null;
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
    setPage(next: typeof page) {
      if (page === next) return;
      page = next;
      render();
    },
    async update(next: EditorSession) {
      const allowed =
        next.capabilities.installation.includes("set-application-quota") ||
        next.capabilities.installation.includes("view-policy");
      if (!allowed) {
        hide();
        return true;
      }
      session = next;
      return saving || reloading ? true : await load("", true);
    },
  };
}
