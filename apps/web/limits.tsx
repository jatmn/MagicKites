import { useEffect, useRef } from "react";
import {
  bytesPerMiB,
  ephemeralStorageCriticalRatio,
  ephemeralStorageLimitBytes,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
} from "../../packages/control/store/runner-resources.ts";
import { type FleetResponse, type Pool } from "./fleet-model.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import {
  AttentionList,
  DataTable,
  FormSection,
  StatCard,
  StatCardGrid,
  StatusBadge,
  TechnicalDetails,
  UnavailableState,
  usageReading,
  type AttentionListItem,
} from "./ui/index.ts";
import { bytes, cores, count, numericDateTime } from "./format.ts";

type Limits = NonNullable<FleetResponse["limits"]>;
type Reading = number | null | undefined;

function reading(used: Reading, maximum: Reading, format = count) {
  if (used == null) return null;
  return maximum == null
    ? format(used)
    : format(used) + " of " + format(maximum);
}

function PoolLink({
  selected,
  pool,
  href,
}: {
  selected: boolean;
  pool: Pool;
  href: string;
}) {
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (selected) link.current?.focus();
  }, [selected]);
  return (
    <a ref={link} href={href} className="break-words">
      {pool.name}
    </a>
  );
}

function peak(values: Reading[]) {
  return values.reduce<number | null>(
    (max, value) => (value == null ? max : Math.max(max ?? 0, value)),
    null,
  );
}

function poolLimits(pool: Pool, limits: Limits) {
  const { maxReplicasPerAppPerRegion: replicaLimit, podCeiling } = limits;
  const { cpuMillis, memoryBytes } = podCeiling;
  const current = pool.status === "observed" && !pool.observationStale;
  const runners = current ? pool.runners : null;
  const pods = runners?.flatMap((runner) => runner.pods) ?? [];
  const packing =
    cpuMillis && memoryBytes
      ? podPackingLimitsFromCeiling({ cpuMillis, memoryBytes }, replicaLimit)
      : null;
  const supervised =
    pool.routingBackend === "github" || pool.routingBackend === "shared";
  const size = (resources: Pool["resourceLimits"]) =>
    packing &&
    planRunnerPacking({
      runnerCount: 1,
      ...(resources?.cpuMillis !== undefined
        ? { cpuMillis: resources.cpuMillis }
        : {}),
      ...(resources?.memoryMiB !== undefined
        ? { memoryMiB: resources.memoryMiB }
        : {}),
      ...(supervised
        ? { maxRunnersPerPod: 1 }
        : pool.maxRunnersPerPod !== undefined
          ? { maxRunnersPerPod: pool.maxRunnersPerPod }
          : {}),
      ...(pool.extraContainers !== undefined
        ? { extraContainers: pool.extraContainers }
        : {}),
      limits: packing,
    });
  const plan = size(pool.resourceLimits);
  // Stored sizes can differ from the current defaults. Replicas are separate
  // pods, while sidecars and the planner's multi-runner reserve apply once.
  let reservedCpu: number | null = null;
  let reservedMemory: number | null = null;
  for (const runner of runners ?? []) {
    const stored = runner.resourceLimits;
    const layout =
      stored?.cpuMillis !== undefined || stored?.memoryMiB !== undefined
        ? size(stored)
        : plan;
    if (!layout?.ok) {
      reservedCpu = reservedMemory = null;
      break;
    }
    const containers = stored?.containersPerPod ?? 1;
    const cpu = layout.runnerCpuMillis * containers + layout.sidecarCpuMillis;
    const memory =
      layout.runnerMemoryMiB * containers + layout.sidecarMemoryMiB;
    reservedCpu = Math.max(
      reservedCpu ?? 0,
      cpu + (containers > 1 ? layout.headroomUsed.cpuMillis : 0),
    );
    reservedMemory = Math.max(
      reservedMemory ?? 0,
      memory + (containers > 1 ? layout.headroomUsed.memoryMiB : 0),
    );
  }
  // Use a runner's own report for its pod, including a real zero, and
  // compare utilization across pods even when their limits differ.
  const disks = pods.flatMap((pod) => {
    const report = pod.reported?.ephemeralUsedBytes;
    const used = report ?? pod.ephemeralBytes;
    if (used == null) return [];
    const limit =
      report != null
        ? ephemeralStorageLimitBytes
        : pod.ephemeralLimitBytes || ephemeralStorageLimitBytes;
    return [{ used, limit }];
  });
  const disk = disks.reduce<(typeof disks)[number] | undefined>(
    (max, next) =>
      !max || next.used / next.limit > max.used / max.limit ? next : max,
    undefined,
  );
  const maximum =
    pool.capped?.maximum ??
    (pool.limitingPolicy === null ? null : pool.effectiveOperatingMaximum);
  const replicas =
    runners?.flatMap(
      (runner) =>
        runner.replicasByRegion?.map((region) => region.count) ?? [null],
    ) ?? [];
  const mostReplicas = peak(replicas);
  const href = dashboardHref({
    section: "pools",
    poolId: pool.id,
    subpage: "settings",
    settingsSection: "capacity",
  });
  const warnings: AttentionListItem[] = [];
  function warn(id: string, detail: string, critical = true) {
    warnings.push({
      id: pool.id + "/" + id,
      label: pool.name,
      detail,
      severity: critical ? "critical" : "attention",
      href,
    });
  }
  if (pool.capped)
    warn(
      "capped",
      pool.capped.requested +
        " runners requested, maximum " +
        pool.capped.maximum,
    );
  else if (
    maximum != null &&
    pool.occupiedRunners != null &&
    pool.occupiedRunners >= maximum * 0.8
  )
    warn(
      "runners",
      pool.occupiedRunners >= maximum
        ? "Runner limit reached"
        : "Near runner limit",
      pool.occupiedRunners >= maximum,
    );
  if (pool.podLimitsExceeded?.[0]) warn("blocked", pool.podLimitsExceeded[0]);
  else if (plan && !plan.ok) warn("packing", plan.message);
  if (disk && disk.used >= disk.limit * ephemeralStorageCriticalRatio)
    warn("disk", "Disk use at 90% or higher");
  if (mostReplicas != null && mostReplicas >= replicaLimit)
    warn("replicas", "Regional replica limit reached", false);
  return {
    pool,
    href,
    warnings,
    values: {
      runners: reading(pool.occupiedRunners, maximum),
      replicas: reading(mostReplicas, replicaLimit),
      perPod: reading(
        peak(
          runners?.map((r) => r.resourceLimits?.containersPerPod ?? 1) ?? [],
        ),
        plan?.ok ? plan.effectiveMaxRunnersPerPod : null,
      ),
      cpu: reading(
        reservedCpu === null ? null : reservedCpu / 1000,
        cpuMillis && cpuMillis / 1000,
        cores,
      ),
      memory: reading(
        reservedMemory === null ? null : reservedMemory * bytesPerMiB,
        memoryBytes,
        bytes,
      ),
      disk: reading(disk?.used, disk?.limit, bytes),
    },
  };
}

function fleetStat(label: string, used: Reading, max: Reading, help: string) {
  const tone =
    used == null || max == null
      ? "default"
      : used >= max
        ? "critical"
        : used >= max * 0.8
          ? "attention"
          : "default";
  return (
    <StatCard
      label={label}
      value={reading(used, max) ?? "—"}
      utilization={usageReading(label + " use", used, max, count)}
      help={help}
      detail={
        max == null
          ? "Maximum not set"
          : used == null
            ? "Maximum " + max + " · usage missing"
            : Math.max(max - used, 0) + " slots remaining"
      }
      tone={tone}
    />
  );
}

const metrics = [
  ["runners", "Runners"],
  ["replicas", "Replicas"],
  ["perPod", "Runners per pod"],
  ["cpu", "Pod CPU"],
  ["memory", "Pod memory"],
  ["disk", "Disk"],
] as const;

function poolLink(
  row: ReturnType<typeof poolLimits>,
  selected: string | undefined,
) {
  return (
    <PoolLink
      href={row.href}
      pool={row.pool}
      selected={selected === row.pool.id}
    />
  );
}

function replicaStatus(r: { count: number | null }, limits: Limits) {
  return r.count === null ? (
    "—"
  ) : r.count >= limits.maxReplicasPerAppPerRegion ? (
    <StatusBadge tone="attention">Full</StatusBadge>
  ) : (
    <StatusBadge tone="good">Room available</StatusBadge>
  );
}

export function CapacityLimits({
  data,
  pools,
  selected,
  editable,
}: {
  data: FleetResponse;
  pools: Pool[];
  selected?: string | undefined;
  editable: boolean;
}) {
  const { limits } = data;
  if (!limits)
    return (
      <UnavailableState message="Fleet limits weren’t reported. Refresh to retry." />
    );
  const account = limits.account;
  const inventory = account?.inventory;
  const rows = pools.map((pool) => poolLimits(pool, limits));
  const incomplete = rows.some((row) =>
    Object.values(row.values).includes(null),
  );
  const denied = pools.some((pool) =>
    pool.providerAuthErrors?.some((error) => error.provider === "bunny"),
  );
  const replicas = pools.flatMap((pool) =>
    pool.status === "observed" && !pool.observationStale
      ? (pool.runners?.flatMap(
          (r) =>
            r.replicasByRegion?.map((region) => ({
              runner: r.name,
              region: region.region,
              count: region.count,
              id: r.id + "/" + region.region,
            })) ?? [],
        ) ?? [])
      : [],
  );
  return (
    <section
      aria-label="Limits"
      className="grid min-w-0 gap-4 [overflow-wrap:anywhere]"
    >
      {account && (
        <StatCardGrid>
          {fleetStat(
            "Maximum runners (all pools)",
            account.occupiedRunners,
            account.fleetCeiling,
            editable
              ? "Set the fleet maximum in Fleet capacity."
              : "Scaling waits for runners to shut down at the maximum.",
          )}
          {fleetStat(
            "Bunny apps",
            inventory && inventory.count + account.pendingCreates,
            account.applicationQuota,
            inventory
              ? inventory.count +
                  " in use and " +
                  account.pendingCreates +
                  " pending at " +
                  numericDateTime.format(inventory.at) +
                  "."
              : "No current Bunny inventory, check app read permissions.",
          )}
        </StatCardGrid>
      )}
      <AttentionList items={rows.flatMap((row) => row.warnings)} />
      <FormSection
        title="Pool limits"
        help="Peaks show replicas per app and region, per-pod reservations including sidecars, and reported container disk or pod fallback."
      >
        <DataTable
          caption="Capacity by pool"
          rows={rows}
          rowKey={(row) => row.pool.id}
          empty={{ message: "No visible pools. Ask an admin for access." }}
          unavailableNote={
            incomplete
              ? {
                  message: denied
                    ? "Bunny denied app access. Check key permissions."
                    : "Dashes mark missing pod or app readings. Refresh to retry.",
                }
              : undefined
          }
          columns={[
            {
              id: "pool",
              header: "Pool",
              cell: (row) => poolLink(row, selected),
            },
            ...metrics.map(([key, header]) => ({
              id: key,
              header,
              align: "right" as const,
              cell: (row: (typeof rows)[number]) => row.values[key] ?? "—",
            })),
          ]}
        />
        {!!replicas.length && (
          <TechnicalDetails label="Replicas by app and region">
            <DataTable
              rows={replicas}
              rowKey={(r) => r.id}
              caption="App replicas"
              columns={[
                { id: "app", header: "App", cell: (r) => r.runner },
                { id: "region", header: "Region", cell: (r) => r.region },
                {
                  id: "replicas",
                  header: "Replicas",
                  align: "right",
                  cell: (r) =>
                    reading(r.count, limits.maxReplicasPerAppPerRegion) ?? "—",
                },
                {
                  id: "status",
                  header: "Status",
                  cell: (r) => replicaStatus(r, limits),
                },
              ]}
            />
          </TechnicalDetails>
        )}
      </FormSection>
    </section>
  );
}
