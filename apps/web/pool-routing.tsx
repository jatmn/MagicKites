import { useEffect, useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchJson, queries } from "./queries.ts";
import type { RunnerSetupSnapshot } from "./pool-configuration.tsx";
import { FormField, NativeSelect } from "./ui/index.ts";
import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";

export interface QueueTarget {
  clusterId: string;
  queueId: string;
  queueKey: string;
}

interface SavedRoute {
  routingBackend?: RoutingBackendId;
  clusterId: string | null;
  queueId: string | null;
  queueKey: string | null;
}

export function sameQueue(current: SavedRoute, target: QueueTarget) {
  return (
    target.clusterId === current.clusterId &&
    target.queueId === current.queueId &&
    target.queueKey === current.queueKey
  );
}

export function queueChangeMode(
  current: SavedRoute,
  backend: RoutingBackendId,
  target: QueueTarget,
  runners: number,
) {
  if (!runners) return "none";
  if (backend !== (current.routingBackend ?? "buildkite")) return "stop";
  if (backend === "github" || sameQueue(current, target)) return "none";
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  return backend === "buildkite" &&
    uuid.test(target.clusterId) &&
    target.clusterId.toLowerCase() === current.clusterId?.toLowerCase() &&
    current.queueId &&
    current.queueKey &&
    uuid.test(target.queueId) &&
    target.queueId.toLowerCase() !== current.queueId.toLowerCase() &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(target.queueKey) &&
    target.queueKey.toLowerCase() !== current.queueKey.toLowerCase()
    ? "roll"
    : "stop";
}

export function useQueueProgress(
  path: string,
  enabled: boolean,
  fleetRevision?: number | null,
) {
  // An operator in another tab can start a move while this editor is idle.
  const behindFleet = (data?: RunnerSetupSnapshot) =>
    fleetRevision != null &&
    !!data &&
    data.configuration.revision < fleetRevision;
  const progress = useQuery(
    {
      queryKey: ["manager-json", path],
      queryFn: ({ signal }) => fetchJson<RunnerSetupSnapshot>(path, signal),
      enabled,
      staleTime: 15_000,
      refetchInterval: (query) =>
        query.state.data?.configuration.previousQueue ||
        behindFleet(query.state.data)
          ? 15_000
          : false,
    },
    queries,
  );
  const { refetch } = progress;
  const newerRevision = behindFleet(progress.data) ? fleetRevision : null;
  useEffect(() => {
    if (enabled && newerRevision != null) void refetch();
  }, [enabled, newerRevision, refetch]);
  return progress;
}

export function PoolRouting({
  value,
  onChange,
  disabled,
}: {
  value: RoutingBackendId;
  onChange: (next: RoutingBackendId) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <FormField
      label="Job routing"
      htmlFor={id}
      help={
        value === "buildkite"
          ? undefined
          : "Pin an image built with the github-actions-runner target and configure the HTTPS manager URL so queue scaling can count eligible and running jobs."
      }
    >
      <NativeSelect
        className="min-w-0"
        id={id}
        name="routingBackend"
        aria-describedby={value === "buildkite" ? undefined : `${id}-help`}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as RoutingBackendId)}
      >
        <option value="buildkite">Buildkite</option>
        <option value="github">GitHub Actions</option>
        <option value="shared">Shared (Buildkite and GitHub Actions)</option>
      </NativeSelect>
    </FormField>
  );
}
