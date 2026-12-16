import { useEffect, useRef } from "react";
import {
  bytesPerMiB,
  ephemeralStorageCriticalRatio,
  ephemeralStorageLimitBytes,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
} from "../../packages/control/store/runner-resources.ts";
import {
  bytes,
  cores,
  count,
  type FleetResponse,
  type Pool,
} from "./fleet-model.ts";
import { Badge, LocalTime } from "./fleet-view.tsx";
import { Card, CardTitle } from "./ui/card.tsx";
import { ActionButton } from "./ui/icon-button.tsx";

type Limits = NonNullable<FleetResponse["limits"]>;
type Reading = number | null | undefined;

function Limit({
  label,
  used,
  maximum,
  format = count,
  effect,
  reason,
  note,
}: {
  label: string;
  used: Reading;
  maximum: Reading;
  format?: ((n: number) => string) | undefined;
  effect: string;
  reason?: string | undefined;
  note?: string | undefined;
}) {
  const remaining =
    used == null || maximum == null ? null : Math.max(0, maximum - used);
  const reached = remaining === 0;
  const close = used != null && maximum != null && used >= maximum * 0.8;
  return (
    <tr>
      <th scope="row">
        {label}
        {note && <small className="muted block">{note}</small>}
      </th>
      <td>
        {used == null ? "Unavailable" : format(used)} /{" "}
        {maximum == null ? "Unavailable" : format(maximum)}
      </td>
      <td>{remaining === null ? "Unavailable" : format(remaining)}</td>
      <td>
        {remaining === null ? (
          <Badge tone="inactive" label="Unavailable" />
        ) : reached ? (
          <Badge tone="critical" label="Reached" />
        ) : close ? (
          <Badge tone="attention" label="Close" />
        ) : (
          <Badge tone="good" label="Room available" />
        )}
      </td>
      <td className="whitespace-normal">
        {remaining === null ? (reason ?? "No current reading.") : effect}
      </td>
    </tr>
  );
}

function peak(values: Reading[]) {
  return values.reduce<number | null>(
    (max, value) => (value == null ? max : Math.max(max ?? 0, value)),
    null,
  );
}

function PoolLimits({
  pool,
  limits,
  selected,
}: {
  pool: Pool;
  limits: Limits;
  selected: boolean;
}) {
  const heading = useRef<HTMLTableCellElement>(null);
  useEffect(() => {
    if (selected) heading.current?.focus();
  }, [selected]);

  const { maxReplicasPerAppPerRegion: replicaLimit, podCeiling } = limits;
  const { cpuMillis, memoryBytes } = podCeiling;
  const current = pool.status === "observed" && !pool.observationStale;
  const runners = current ? pool.runners : null;
  const pods = runners?.flatMap((runner) => runner.pods) ?? [];
  const unavailable = pool.providerAuthErrors?.some(
    (error) => error.provider === "bunny",
  )
    ? "Bunny denied access to the app overview."
    : !current
      ? "Waiting for a current Bunny observation."
      : pods.length
        ? "Bunny did not report this reading."
        : "No pods to measure.";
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
  const missingLimit =
    "Bunny did not report the pod maximum. The planner uses a safe minimum.";
  // Stored sizes can differ from the current defaults. Replicas are separate
  // pods, while sidecars and the planner's multi-runner reserve apply once.
  let reservedCpu: number | null = null;
  let reservedMemory: number | null = null;
  let reservationReason = !packing
    ? missingLimit
    : !runners
      ? unavailable
      : "No runner apps to measure.";
  for (const runner of runners ?? []) {
    const stored = runner.resourceLimits;
    const layout =
      stored?.cpuMillis !== undefined || stored?.memoryMiB !== undefined
        ? size(stored)
        : plan;
    if (!layout?.ok) {
      reservationReason = layout?.message ?? missingLimit;
      reservedCpu = reservedMemory = null;
      break;
    }
    const count = stored?.containersPerPod ?? 1;
    const cpu = layout.runnerCpuMillis * count + layout.sidecarCpuMillis;
    const memory = layout.runnerMemoryMiB * count + layout.sidecarMemoryMiB;
    reservedCpu = Math.max(
      reservedCpu ?? 0,
      cpu + (count > 1 ? layout.headroomUsed.cpuMillis : 0),
    );
    reservedMemory = Math.max(
      reservedMemory ?? 0,
      memory + (count > 1 ? layout.headroomUsed.memoryMiB : 0),
    );
  }
  const disk = peak(pods.map((pod) => pod.reported?.ephemeralUsedBytes));
  const podDisk = pods.reduce<(typeof pods)[number] | undefined>(
    (max, pod) =>
      (pod.ephemeralBytes ?? -1) > (max?.ephemeralBytes ?? -1) ? pod : max,
    undefined,
  );
  const replicaEffect = "Additional replicas in this region need another app.";
  const maximum =
    pool.capped?.maximum ??
    (pool.limitingPolicy === null ? null : pool.effectiveOperatingMaximum);
  const policy =
    pool.limitingPolicy === "adminCeiling"
      ? "Maximum runners"
      : pool.limitingPolicy === "operatingMaximum"
        ? "Maximum runners right now"
        : pool.limitingPolicy === "both"
          ? "Maximum runners and Maximum runners right now"
          : "Pool maximum";
  return (
    <tbody>
      <tr>
        <th ref={heading} tabIndex={-1} scope="rowgroup" colSpan={5}>
          {pool.name} · {pool.region}
          {pool.capped && (
            <p className="notice" data-tone="warning">
              Scaling requested {pool.capped.requested} runners. The pool is
              limited to {pool.capped.maximum} by {policy}.
            </p>
          )}
        </th>
      </tr>
      <Limit
        label={policy}
        used={pool.occupiedRunners}
        maximum={maximum}
        effect="New runners wait for room in this pool."
        reason="The pool maximum is not set."
      />
      {runners?.length ? (
        runners.flatMap((runner) =>
          (
            runner.replicasByRegion ?? [{ region: pool.region, count: null }]
          ).map((region) => (
            <Limit
              key={runner.id + "/" + region.region}
              label={`Replicas · ${runner.name} · ${region.region}`}
              used={region.count}
              maximum={replicaLimit}
              effect={replicaEffect}
              reason={
                runner.replicasByRegion
                  ? "Regional counts do not match the active instance total."
                  : "No Bunny app overview yet."
              }
            />
          )),
        )
      ) : (
        <Limit
          label={`Replicas per app · ${pool.region}`}
          used={runners ? 0 : null}
          maximum={replicaLimit}
          note={runners ? "No apps" : undefined}
          effect={replicaEffect}
          reason={unavailable}
        />
      )}
      <Limit
        label="Runners per pod"
        used={
          runners
            ? (peak(
                runners.map((r) => r.resourceLimits?.containersPerPod ?? 1),
              ) ?? 0)
            : null
        }
        maximum={plan?.ok ? plan.effectiveMaxRunnersPerPod : null}
        reason={!plan ? missingLimit : !plan.ok ? plan.message : unavailable}
        effect="More runners require another pod."
      />
      <Limit
        label="Pod CPU"
        used={reservedCpu === null ? null : reservedCpu / 1_000}
        maximum={cpuMillis && cpuMillis / 1_000}
        format={cores}
        effect="New runners cannot fit on a full pod."
        reason={reservationReason}
      />
      <Limit
        label="Pod memory"
        used={reservedMemory === null ? null : reservedMemory * bytesPerMiB}
        maximum={memoryBytes}
        format={bytes}
        effect="New runners cannot fit on a full pod."
        reason={reservationReason}
      />
      <Limit
        label="Temporary disk per container"
        used={disk ?? podDisk?.ephemeralBytes}
        maximum={
          disk !== null
            ? ephemeralStorageLimitBytes
            : podDisk?.ephemeralLimitBytes || ephemeralStorageLimitBytes
        }
        format={bytes}
        note={
          disk !== null
            ? "Runner report"
            : podDisk
              ? "Bunny pod reading only. Container breakdown unavailable."
              : undefined
        }
        reason={current ? "No runner or pod disk reading." : unavailable}
        effect={`The disk guard blocks new jobs at ${ephemeralStorageCriticalRatio * 100}%.`}
      />
      {pool.podLimitsExceeded?.length ? (
        <tr>
          <td colSpan={5}>
            New runners are blocked. {pool.podLimitsExceeded[0]}
          </td>
        </tr>
      ) : null}
    </tbody>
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
  const account = limits?.account;
  const inventory = account?.inventory;
  return (
    <Card aria-label="Limits">
      <div className="panel-section-heading">
        <CardTitle>Limits</CardTitle>
        {editable && (
          <ActionButton
            icon="settings"
            onClick={() =>
              document.getElementById("fleet-capacity")?.scrollIntoView()
            }
          >
            Fleet capacity
          </ActionButton>
        )}
      </div>
      {!limits ? (
        <p>Limits are unavailable. Refresh the fleet snapshot.</p>
      ) : (
        <>
          <p className="muted">
            Close starts at 80%. Pod CPU and memory show the largest reservation
            per pool, including sidecars and packing overhead.
          </p>
          {inventory && (
            <p>
              Last Bunny app inventory <LocalTime value={inventory.at} />
            </p>
          )}
          <div
            className="table-wrap"
            role="region"
            aria-label="Capacity by pool and region"
            tabIndex={0}
          >
            <table className="data-table">
              <thead>
                <tr>
                  <th>Resource</th>
                  <th>Use / limit</th>
                  <th>Headroom</th>
                  <th>Status</th>
                  <th>At the limit</th>
                </tr>
              </thead>
              {account && (
                <tbody>
                  <Limit
                    label="Maximum runners (all pools)"
                    used={account.occupiedRunners}
                    maximum={account.fleetCeiling}
                    reason="Set the fleet maximum in Fleet capacity."
                    effect="Scale-out waits for runners to shut down."
                  />
                  <Limit
                    label="Bunny apps"
                    used={inventory && inventory.count + account.pendingCreates}
                    maximum={account.applicationQuota}
                    note={
                      inventory
                        ? `${inventory.count} in use + ${account.pendingCreates} pending`
                        : undefined
                    }
                    effect="Scale-out waits for a free app slot."
                    reason={
                      account.applicationQuota === null
                        ? "Set the Bunny app limit in Fleet capacity."
                        : "No current Bunny inventory. Re-check Bunny permissions."
                    }
                  />
                </tbody>
              )}
              {pools.map((pool) => (
                <PoolLimits
                  key={pool.id}
                  pool={pool}
                  limits={limits}
                  selected={selected === pool.id}
                />
              ))}
            </table>
          </div>
        </>
      )}
    </Card>
  );
}
