import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import type { BunnyRegionChoice } from "../../packages/providers/bunny.ts";
import { describeBunnyRegionCode, formatBunnyRegion } from "./bunny-regions.ts";
import {
  dashboardHref,
  settingsPages,
  type SettingsPage,
} from "./dashboard-navigation.ts";
import type { FleetResponse } from "./fleet-model.ts";
import type { JobsResponse } from "./jobs-model.ts";
import { CapacityLimits } from "./limits.tsx";
import { fetchJson, queries } from "./queries.ts";
import { managerNotice, type ReleasesView } from "./releases-model.ts";
import {
  isInstallationAdmin,
  poolCapabilities,
  type EditorSession,
} from "./settings.ts";
import {
  Alert,
  Button,
  DataTable,
  Disclosure,
  EmptyState,
  FormSection,
  SideMenu,
  StatCard,
  StatCardGrid,
  StatusBadge,
  UnavailableState,
} from "./ui/index.ts";

const ApiUsage = lazy(() => import("./api-usage.tsx"));
const GitHubApp = lazy(() => import("./github-app.tsx"));
const BunnyPrices = lazy(() => import("./bunny-prices.tsx"));
const RunnerSizes = lazy(() => import("./runner-sizes.tsx"));

export function SettingsMenu({ page }: { page: SettingsPage }) {
  return (
    <SideMenu
      ariaLabel="Settings"
      activeId={page}
      items={settingsPages.map(({ id, label }) => ({
        id,
        label,
        href:
          id === "general"
            ? "#/settings"
            : dashboardHref({ section: "settings", page: id }),
      }))}
    />
  );
}

function General({ data }: Pick<SettingsProps, "data">) {
  const version = useQuery(
    {
      queryKey: ["settings", "version"],
      queryFn: async ({ signal }) => {
        const result = await fetchJson<ReleasesView>("/v1/releases", signal);
        return {
          version: result.manager.version,
          notice: managerNotice(result),
        };
      },
      gcTime: 0,
    },
    queries,
  );
  return (
    <div className="grid gap-3 [overflow-wrap:anywhere]">
      <StatCardGrid>
        <StatCard
          label="Installation name"
          value={globalThis.location?.hostname || "MagicKites"}
          help="The dashboard hostname identifies this installation."
        />
        <StatCard
          label="Manager version"
          value={version.isError ? "—" : (version.data?.version ?? "…")}
          href="#/releases"
        />
      </StatCardGrid>
      {data?.runnerActions?.writesEnabled === false && (
        <Alert tone="attention">
          Ask an administrator to enable Bunny writes to manage runners.
        </Alert>
      )}
      {!version.isError && version.data?.notice && (
        <Alert tone="attention" badge="Update available">
          {version.data.notice}
        </Alert>
      )}
      {version.isError && (
        <UnavailableState
          message="Couldn’t read the manager version."
          actionLabel="Retry"
          onAction={() => void version.refetch()}
        />
      )}
    </div>
  );
}

function useSetup(canCreate: boolean) {
  return useQuery(
    {
      queryKey: ["settings", "setup"],
      enabled: canCreate,
      queryFn: ({ signal }) =>
        fetchJson<{
          regions: BunnyRegionChoice[] | null;
          buildkiteConfigured?: boolean;
          clusters: unknown[] | null;
        }>("/v1/setup/pool-options", signal),
      gcTime: 0,
    },
    queries,
  );
}

interface SettingsProps {
  page: SettingsPage;
  session: EditorSession;
  data: FleetResponse | null;
  jobs: JobsResponse | undefined;
  jobsError: string | undefined;
  selected: string | undefined;
  refresh: () => void;
  onPricesSaved?: () => void;
}

const denied = (
  <UnavailableState message="Your role lacks access. Ask an administrator." />
);

function Buildkite({ data, session, jobs, jobsError, refresh }: SettingsProps) {
  const canCreate = session.capabilities.installation.includes("create-pool");
  const setup = useSetup(canCreate);
  const pools = data?.pools.filter(
    (pool) =>
      pool.routingBackend !== "github" &&
      poolCapabilities(session, pool.id).includes("view-status"),
  );
  const rejection = pools
    ?.flatMap((pool) => pool.providerAuthErrors ?? [])
    .find((issue) => issue.provider === "buildkite");
  const queues = pools?.filter((pool) => pool.queue);
  const failure =
    !setup.isError && setup.data?.buildkiteConfigured === false
      ? "Set BUILDKITE_ORG and BUILDKITE_API_TOKEN on the manager."
      : rejection?.status === 401
        ? "Buildkite rejected the API token. Replace it."
        : rejection
          ? "Buildkite denied agent access. Grant read_agents on the manager token."
          : jobsError;
  const readable =
    queues?.length &&
    jobs?.queueReadable === true &&
    queues.every((pool) =>
      jobs.pools.some(
        (row) => row.poolId === pool.id && !row.sharedQueueIncomplete,
      ),
    );
  return (
    <FormSection
      title="API token"
      help="This checks live queue reads for visible pools only."
      headerAction={
        <Button variant="outline" onClick={refresh}>
          Check access
        </Button>
      }
    >
      {failure ? (
        <Alert tone="critical" badge="Connection failed">
          {failure}
        </Alert>
      ) : !pools ? (
        <UnavailableState message="Waiting for fleet data. Refresh to retry." />
      ) : !queues?.length ? (
        <EmptyState message="No visible Buildkite queues to test." />
      ) : !jobs ? (
        <EmptyState message="Checking Buildkite queue access…" />
      ) : readable ? (
        <StatusBadge tone="good">Queues connected</StatusBadge>
      ) : (
        <Alert tone="attention" badge="Queue read failed">
          Check GraphQL and organization access on the manager token.
        </Alert>
      )}
      {canCreate && setup.isError && (
        <UnavailableState
          message="Couldn’t check Buildkite clusters."
          actionLabel="Retry"
          onAction={() => void setup.refetch()}
        />
      )}
      {canCreate &&
        !setup.isError &&
        setup.data?.buildkiteConfigured !== false &&
        setup.data?.clusters === null && (
          <Alert tone="attention">
            Cluster lookup failed. Check read_clusters on the manager token.
          </Alert>
        )}
      <div>
        <Button asChild variant="outline">
          <a
            href="https://github.com/jatmn/MagicKites/blob/main/docs/managed-deployment.md"
            target="_blank"
            rel="noreferrer"
          >
            Token permissions guide
          </a>
        </Button>
      </div>
    </FormSection>
  );
}

function regionStatus(capacity: boolean | null) {
  return capacity === null ? (
    <StatusBadge tone="active">In use</StatusBadge>
  ) : capacity ? (
    <StatusBadge tone="good">Capacity available</StatusBadge>
  ) : (
    <StatusBadge tone="attention">Full</StatusBadge>
  );
}

function Regions({ session, data }: SettingsProps) {
  const canCreate = session.capabilities.installation.includes("create-pool");
  const lookup = useSetup(canCreate);
  const regions = lookup.isError ? null : lookup.data?.regions;
  const visible = [
    ...new Set(
      data?.pools
        .filter((pool) =>
          poolCapabilities(session, pool.id).includes("view-status"),
        )
        .map((pool) => pool.region),
    ),
  ];
  const rows: { name: string; capacity: boolean | null }[] =
    regions?.map((region) => ({
      name: formatBunnyRegion(region).shortLabel,
      capacity: region.hasCapacity,
    })) ??
    visible.map((code) => ({
      name: describeBunnyRegionCode(code),
      capacity: null,
    }));
  return (
    <FormSection title={regions ? "Regions" : "Pool regions"}>
      {canCreate && !lookup.isPending && !regions && (
        <UnavailableState
          message="Bunny didn’t return region capacity."
          actionLabel="Retry"
          onAction={() => void lookup.refetch()}
        />
      )}
      {!!rows.length && (
        <Disclosure label={"Region capacity (" + rows.length + ")"}>
          <DataTable
            rows={rows}
            rowKey={(row) => row.name}
            caption="Bunny regions"
            columns={[
              { id: "region", header: "Region", cell: (row) => row.name },
              {
                id: "status",
                header: "Status",
                cell: (row) => regionStatus(row.capacity),
              },
            ]}
          />
        </Disclosure>
      )}
      {!rows.length && (!canCreate || regions || lookup.isPending) && (
        <EmptyState
          message={
            canCreate && lookup.isPending
              ? "Loading regions…"
              : "No visible regions."
          }
        />
      )}
    </FormSection>
  );
}

/**
 * Sections rendered below the manager-owned panels (`#fleet-capacity`), so the
 * Bunny page reads prices, then API key permissions, then regions.
 */
export function SettingsTrailingContent(props: SettingsProps) {
  const { installation, pool } = props.session.capabilities;
  return props.page === "bunny" &&
    (installation.includes("create-pool") || pool.includes("view-status")) ? (
    <Regions {...props} />
  ) : null;
}

export function SettingsContent(props: SettingsProps) {
  const { page, session, data, selected } = props;
  const { installation, pool } = session.capabilities;
  const canSeeUsage =
    installation.includes("view-usage") || pool.includes("view-usage");
  const canViewPolicy = pool.includes("view-policy");
  const canEdit = installation.includes("set-application-quota");
  const canSetup = installation.includes("create-pool");
  const loading = <EmptyState message="Loading settings…" />;
  switch (page) {
    case "general":
      return <General data={data} />;
    case "github":
      return isInstallationAdmin(session) ? (
        <Suspense fallback={loading}>
          <GitHubApp session={session} />
        </Suspense>
      ) : (
        denied
      );
    case "api-usage":
      return isInstallationAdmin(session) ? (
        <Suspense fallback={loading}>
          <ApiUsage />
        </Suspense>
      ) : (
        denied
      );
    case "buildkite":
      return canSetup || pool.includes("view-status") ? (
        <Buildkite {...props} />
      ) : (
        denied
      );
    case "bunny":
      return (
        <div className="grid min-w-0 gap-4">
          {canSeeUsage && (
            <Suspense fallback={loading}>
              <BunnyPrices
                session={session}
                onPricesSaved={props.onPricesSaved}
              />
            </Suspense>
          )}
          {!canSetup &&
            !pool.includes("view-status") &&
            !canSeeUsage &&
            !canEdit &&
            !installation.includes("view-policy") &&
            denied}
        </div>
      );
    case "domain":
      return canEdit ? null : denied;
    case "limits":
      if (!canViewPolicy && !canEdit && !installation.includes("view-policy"))
        return denied;
      return data ? (
        <CapacityLimits
          data={data}
          selected={selected}
          editable={canEdit}
          pools={data.pools.filter((p) =>
            poolCapabilities(session, p.id).includes("view-policy"),
          )}
        />
      ) : (
        <UnavailableState message="Waiting for fleet limits. Refresh to retry." />
      );
    case "runner-sizes":
      return canSetup ? (
        <Suspense fallback={loading}>
          <RunnerSizes session={session} />
        </Suspense>
      ) : (
        denied
      );
    case "maintenance":
      if (
        !installation.includes("pause-fleet") &&
        !installation.includes("stop-fleet")
      )
        return denied;
      return data ? null : (
        <UnavailableState message="Waiting for fleet status. Refresh to retry." />
      );
  }
}
