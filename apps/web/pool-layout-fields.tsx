import { useRef, useState } from "react";
import {
  computePodHeadroom,
  ephemeralStorageLimitGiB,
  maxExtraContainersPerApp,
  maxPersistentVolumeSizeGb,
  maxPersistentVolumesPerApp,
  minPersistentVolumeSizeGb,
  persistentVolumeThroughputMBps,
  persistentVolumeUsdPerGbMonth,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolVolume,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import { resourceFieldLabels } from "./dashboard-labels.ts";
import { imageDigestPath, digestPattern } from "./pool-create-model.ts";
import { read } from "./queries.ts";
import {
  formatCores,
  formatMemoryMiB,
  RUNNER_LAYOUT_TEMPLATES,
} from "./runner-presets.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import { InfoTip } from "./ui/info-tip.tsx";

function parseEnvLines(text: string): Record<string, string> | undefined {
  const entries: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    entries[line.slice(0, eq).trim()] = line.slice(eq + 1);
  }
  return Object.keys(entries).length ? entries : undefined;
}

function formatEnvLines(env: Record<string, string> | undefined): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

function defaultExtraContainer(index: number): PoolExtraContainer {
  return {
    name: index === 0 ? "sidecar" : `sidecar-${index + 1}`,
    registryId: "dockerhub",
    image: {
      namespace: "library",
      name: "postgres",
      tag: "16-alpine",
      digest: "",
    },
    cpuMillis: 1_000,
    memoryMiB: 2_048,
  };
}

function defaultVolume(index: number): PoolVolume {
  return {
    name: index === 0 ? "cache" : `data-${index + 1}`,
    sizeGb: 10,
    runnerMountPath:
      index === 0 ? "/var/lib/ci-cache" : `/var/lib/ci-data-${index + 1}`,
  };
}

type LookupStatus = { state: "loading" | "ok" | "error"; message?: string };

function applyPatch<T extends object>(
  item: T,
  patch: { [K in keyof T]?: T[K] | undefined },
): T {
  const next = { ...item } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as T;
}

export function PoolLayoutFields({
  ceiling,
  runnerLimits,
  extraContainers,
  volumes,
  disabled = false,
  onExtraContainersChange,
  onVolumesChange,
}: {
  ceiling: PodResourceCeiling;
  runnerLimits: RunnerResourceLimits;
  extraContainers: readonly PoolExtraContainer[];
  volumes: readonly PoolVolume[];
  disabled?: boolean;
  onExtraContainersChange: (next: PoolExtraContainer[]) => void;
  onVolumesChange: (next: PoolVolume[]) => void;
}) {
  const headroom = computePodHeadroom(
    { runnerLimits, extraContainers, volumes },
    ceiling,
  );
  const postgresTemplate = RUNNER_LAYOUT_TEMPLATES.find(
    (template) => template.id === "runner-postgres",
  )?.extraContainers[0];
  const redisTemplate = RUNNER_LAYOUT_TEMPLATES.find(
    (template) => template.id === "runner-redis",
  )?.extraContainers[0];
  const [digestStatus, setDigestStatus] = useState<
    Record<number, LookupStatus>
  >({});
  const latestContainers = useRef(extraContainers);
  latestContainers.current = extraContainers;

  function updateContainer(
    index: number,
    patch: {
      [K in keyof PoolExtraContainer]?: PoolExtraContainer[K] | undefined;
    },
  ) {
    onExtraContainersChange(
      latestContainers.current.map((item, idx) =>
        idx === index ? applyPatch(item, patch) : item,
      ),
    );
  }

  function updateVolume(
    index: number,
    patch: { [K in keyof PoolVolume]?: PoolVolume[K] | undefined },
  ) {
    onVolumesChange(
      volumes.map((item, idx) =>
        idx === index ? applyPatch(item, patch) : item,
      ),
    );
  }

  async function resolveDigestFor(index: number, target?: PoolExtraContainer) {
    const container = target ?? latestContainers.current[index];
    if (!container) return;
    const registryId = container.registryId.trim();
    const namespace = container.image.namespace.trim();
    const name = container.image.name.trim();
    const tag = container.image.tag.trim();
    if (!registryId || !namespace || !name || !tag) {
      setDigestStatus((prev) => ({
        ...prev,
        [index]: {
          state: "error",
          message:
            "Enter image registry, image owner, image name, and version name first.",
        },
      }));
      return;
    }
    setDigestStatus((prev) => ({
      ...prev,
      [index]: {
        state: "loading",
        message: "Looking up exact Linux AMD64 image version…",
      },
    }));
    try {
      const response = await read(
        imageDigestPath(registryId, { namespace, name }, tag),
      );
      if (!response.ok) throw new Error("lookup-failed");
      const preview = (await response.json()) as {
        digest?: string;
        platform?: string;
      };
      if (
        !preview.digest ||
        !digestPattern.test(preview.digest) ||
        preview.platform !== "linux/amd64"
      ) {
        throw new Error("invalid-digest");
      }
      const current = latestContainers.current[index];
      if (
        current &&
        current.registryId.trim() === registryId &&
        current.image.namespace.trim() === namespace &&
        current.image.name.trim() === name &&
        current.image.tag.trim() === tag
      ) {
        updateContainer(index, {
          image: { ...current.image, digest: preview.digest },
        });
      }
      setDigestStatus((prev) => ({
        ...prev,
        [index]: { state: "ok", message: "Found Linux AMD64 image version." },
      }));
    } catch {
      setDigestStatus((prev) => ({
        ...prev,
        [index]: {
          state: "error",
          message:
            "Couldn't look up the exact image version automatically. Paste a Linux AMD64 sha256 image ID.",
        },
      }));
    }
  }

  function addTemplate(template: PoolExtraContainer) {
    const clone: PoolExtraContainer = {
      ...template,
      image: { ...template.image, digest: "" },
      ...(template.environment
        ? { environment: { ...template.environment } }
        : {}),
      ...(template.readinessProbe
        ? { readinessProbe: { ...template.readinessProbe } }
        : {}),
    };
    const nextIndex = extraContainers.length;
    const next = [...extraContainers, clone];
    latestContainers.current = next;
    onExtraContainersChange(next);
    void resolveDigestFor(nextIndex, clone);
  }

  const remainingCpuLabel =
    headroom.remainingCpuMillis >= 0
      ? `${formatCores(headroom.remainingCpuMillis / 1_000)} remaining`
      : `${formatCores(Math.abs(headroom.remainingCpuMillis) / 1_000)} above Bunny's maximum`;
  const remainingMemLabel =
    headroom.remainingMemoryMiB >= 0
      ? `${formatMemoryMiB(headroom.remainingMemoryMiB)} remaining`
      : `${formatMemoryMiB(Math.abs(headroom.remainingMemoryMiB))} above Bunny's maximum`;

  return (
    <div className="grid gap-3">
      <div className="grid gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>
            Total runner resources ({headroom.containerCount}{" "}
            {headroom.containerCount === 1 ? "service" : "services"})
          </strong>
          <span className={`badge ${headroom.overLimit ? "critical" : "good"}`}>
            {headroom.overLimit
              ? "Above Bunny's maximum"
              : "Within Bunny's maximum"}
          </span>
        </div>
        <dl className="price-list">
          <div>
            <dt>Total CPU</dt>
            <dd>
              {formatCores(headroom.totalCpuMillis / 1_000)} /{" "}
              {formatCores(headroom.maxCpuMillis / 1_000)}
              <span className="muted font-normal"> · {remainingCpuLabel}</span>
            </dd>
          </div>
          <div>
            <dt>Total memory</dt>
            <dd>
              {formatMemoryMiB(headroom.totalMemoryMiB)} /{" "}
              {formatMemoryMiB(headroom.maxMemoryMiB)}
              <span className="muted font-normal"> · {remainingMemLabel}</span>
            </dd>
          </div>
          <div>
            <dt>
              Temporary disk{" "}
              <InfoTip text={resourceFieldLabels.tempDiskTooltip} />
            </dt>
            <dd>
              {headroom.ephemeralPerContainerGiB} GB per service (fixed, wiped
              when the runner stops; sidecars do not use the runner&apos;s 10
              GB)
            </dd>
          </div>
          <div>
            <dt>Persistent volumes</dt>
            <dd>
              {headroom.volumeCount} / {headroom.maxVolumes} configured
              {headroom.volumeCount > 0 &&
                ` · ${headroom.totalVolumeGb} GB ($${headroom.volumeMonthlyUsd.toFixed(2)}/mo per runner)`}
              <span className="muted font-normal">
                {" "}
                · {persistentVolumeThroughputMBps} MB/s read/write · $
                {persistentVolumeUsdPerGbMonth.toFixed(2)}/GB-month
              </span>
            </dd>
          </div>
        </dl>
        {headroom.issues.length > 0 && (
          <ul className="field-error" role="alert">
            {headroom.issues.map((issue) => (
              <li key={`${issue.field}:${issue.code}`}>{issue.message}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>Optional extra services (sidecars)</strong>
          <div className="flex flex-wrap gap-1.5">
            {postgresTemplate &&
              !extraContainers.some((entry) => entry.name === "postgres") && (
                <ActionButton
                  icon="plus"
                  variant="outline"
                  disabled={
                    disabled ||
                    extraContainers.length >= maxExtraContainersPerApp
                  }
                  className="!min-h-7 !px-2.5 !py-1 !text-xs"
                  onClick={() => addTemplate(postgresTemplate)}
                >
                  Postgres (localhost:5432)
                </ActionButton>
              )}
            {redisTemplate &&
              !extraContainers.some((entry) => entry.name === "redis") && (
                <ActionButton
                  icon="plus"
                  variant="outline"
                  disabled={
                    disabled ||
                    extraContainers.length >= maxExtraContainersPerApp
                  }
                  className="!min-h-7 !px-2.5 !py-1 !text-xs"
                  onClick={() => addTemplate(redisTemplate)}
                >
                  Redis (localhost:6379)
                </ActionButton>
              )}
            <ActionButton
              icon="plus"
              variant="outline"
              disabled={
                disabled || extraContainers.length >= maxExtraContainersPerApp
              }
              className="!min-h-7 !px-2.5 !py-1 !text-xs"
              onClick={() =>
                onExtraContainersChange([
                  ...extraContainers,
                  defaultExtraContainer(extraContainers.length),
                ])
              }
            >
              Add service
            </ActionButton>
          </div>
        </div>
        <p className="muted field-hint">
          Leave empty for a runner on its own (default). Sidecars share the
          network on <code>localhost</code> and share the runner&apos;s CPU and
          memory maximum. Sidecar environment values are encrypted at rest and
          never shown again after saving. Every service must be ready for the
          runner to be healthy.
        </p>
        {extraContainers.map((container, index) => {
          const keptKeys = container.keepEnvironmentKeys ?? [];
          const lookup = digestStatus[index];
          return (
            <fieldset
              className="form-group"
              key={`${container.name}-${index}`}
              disabled={disabled}
            >
              <legend>
                Extra service {index + 1}: {container.name || "unnamed"}
              </legend>
              <div className="form-grid">
                <label className="field">
                  Service name
                  <input
                    name={`extraName${index}`}
                    value={container.name}
                    required
                    onChange={(event) =>
                      updateContainer(index, { name: event.target.value })
                    }
                  />
                </label>
                <label className="field">
                  Image registry
                  <input
                    name={`extraRegistry${index}`}
                    value={container.registryId}
                    required
                    onChange={(event) =>
                      updateContainer(index, { registryId: event.target.value })
                    }
                  />
                </label>
                <label className="field">
                  Image owner
                  <input
                    name={`extraNamespace${index}`}
                    value={container.image.namespace}
                    required
                    onChange={(event) =>
                      updateContainer(index, {
                        image: {
                          ...container.image,
                          namespace: event.target.value,
                        },
                      })
                    }
                  />
                </label>
                <label className="field">
                  Image name
                  <input
                    name={`extraImageName${index}`}
                    value={container.image.name}
                    required
                    onChange={(event) =>
                      updateContainer(index, {
                        image: { ...container.image, name: event.target.value },
                      })
                    }
                  />
                </label>
                <label className="field">
                  Image version name
                  <input
                    name={`extraTag${index}`}
                    value={container.image.tag}
                    required
                    onChange={(event) =>
                      updateContainer(index, {
                        image: { ...container.image, tag: event.target.value },
                      })
                    }
                  />
                </label>
                <label className="field">
                  Exact image version (Linux AMD64)
                  <div className="flex flex-wrap gap-1.5">
                    <input
                      name={`extraDigest${index}`}
                      value={container.image.digest}
                      placeholder="sha256:..."
                      required
                      onChange={(event) =>
                        updateContainer(index, {
                          image: {
                            ...container.image,
                            digest: event.target.value,
                          },
                        })
                      }
                    />
                    <ActionButton
                      icon="search"
                      variant="outline"
                      className="!min-h-7 !px-2.5 !py-1 !text-xs"
                      disabled={disabled || lookup?.state === "loading"}
                      onClick={() => void resolveDigestFor(index)}
                    >
                      {lookup?.state === "loading"
                        ? "Looking up…"
                        : "Look up exact version"}
                    </ActionButton>
                  </div>
                  {lookup?.message && (
                    <span
                      className={
                        lookup.state === "error"
                          ? "field-error"
                          : "muted field-hint"
                      }
                    >
                      {lookup.message}
                    </span>
                  )}
                </label>
                <label className="field">
                  CPU share (cores)
                  <input
                    name={`extraCpu${index}`}
                    type="number"
                    min={0.001}
                    max={ceiling.cpuMillis / 1_000}
                    step={0.001}
                    value={container.cpuMillis / 1_000}
                    onChange={(event) => {
                      const parsed = Number(event.target.value);
                      updateContainer(index, {
                        cpuMillis:
                          Number.isFinite(parsed) && parsed > 0
                            ? Math.round(parsed * 1_000)
                            : 0,
                      });
                    }}
                  />
                </label>
                <label className="field">
                  Memory share (MB)
                  <input
                    name={`extraMemory${index}`}
                    type="number"
                    min={1}
                    max={Math.floor(ceiling.memoryBytes / 2 ** 20)}
                    step={1}
                    value={container.memoryMiB}
                    onChange={(event) =>
                      updateContainer(index, {
                        memoryMiB: Number(event.target.value),
                      })
                    }
                  />
                </label>
                <div className="field">
                  <span>Temporary disk</span>
                  <span className="muted field-hint">
                    {ephemeralStorageLimitGiB} GB (fixed per service)
                  </span>
                </div>
                <label className="field">
                  Readiness probe port (optional)
                  <input
                    name={`extraProbePort${index}`}
                    type="number"
                    min={1}
                    max={65_535}
                    step={1}
                    value={container.readinessProbe?.port ?? ""}
                    placeholder="e.g. 5432"
                    onChange={(event) => {
                      const text = event.target.value.trim();
                      if (!text) {
                        updateContainer(index, { readinessProbe: undefined });
                      } else {
                        updateContainer(index, {
                          readinessProbe: {
                            type: container.readinessProbe?.type ?? "tcp",
                            port: Number(text),
                            ...(container.readinessProbe?.path
                              ? { path: container.readinessProbe.path }
                              : {}),
                          },
                        });
                      }
                    }}
                  />
                </label>
                <div className="field">
                  <label htmlFor={`extraEnv${index}`}>
                    {keptKeys.length > 0
                      ? "Add or overwrite environment variables (KEY=VALUE per line)"
                      : "Environment variables (KEY=VALUE per line, encrypted at rest)"}
                  </label>
                  {keptKeys.length > 0 && (
                    <div className="grid gap-1">
                      <span className="muted field-hint">
                        Saved variables (values hidden; kept unless removed or
                        overwritten):
                      </span>
                      <div className="flex flex-wrap gap-1">
                        {keptKeys.map((key) => (
                          <span key={key} className="badge">
                            <code>{key}</code>{" "}
                            <IconButton
                              icon="close"
                              size="row"
                              tone="ghost"
                              className="!h-5 !w-5"
                              label={`Remove ${key}`}
                              tooltip={`Remove ${key}`}
                              onClick={() =>
                                updateContainer(index, {
                                  keepEnvironmentKeys: keptKeys.filter(
                                    (entry) => entry !== key,
                                  ),
                                })
                              }
                            />
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  <textarea
                    id={`extraEnv${index}`}
                    name={`extraEnv${index}`}
                    rows={2}
                    value={formatEnvLines(container.environment)}
                    placeholder={
                      keptKeys.length > 0
                        ? "KEY=new-value"
                        : "POSTGRES_PASSWORD=..."
                    }
                    onChange={(event) =>
                      updateContainer(index, {
                        environment: parseEnvLines(event.target.value),
                      })
                    }
                  />
                </div>
              </div>
              <IconButton
                icon="delete"
                size="card"
                tone="danger"
                label={`Remove service ${container.name || index + 1}`}
                tooltip="Remove service"
                onClick={() =>
                  onExtraContainersChange(
                    extraContainers.filter((_, idx) => idx !== index),
                  )
                }
              />
            </fieldset>
          );
        })}
      </div>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>Optional persistent volumes</strong>
          <ActionButton
            icon="plus"
            variant="outline"
            disabled={disabled || volumes.length >= maxPersistentVolumesPerApp}
            className="!min-h-7 !px-2.5 !py-1 !text-xs"
            onClick={() =>
              onVolumesChange([...volumes, defaultVolume(volumes.length)])
            }
          >
            Add persistent volume
          </ActionButton>
        </div>
        <p className="muted field-hint">
          Up to {maxPersistentVolumesPerApp} persistent volumes per app,{" "}
          {minPersistentVolumeSizeGb}–{maxPersistentVolumeSizeGb} GB each.
          Persistent volumes provide {persistentVolumeThroughputMBps} MB/s
          read/write throughput and cost $
          {persistentVolumeUsdPerGbMonth.toFixed(2)}/GB-month per runner app.
        </p>
        {volumes.map((volume, index) => (
          <fieldset
            className="form-group"
            key={`${volume.name}-${index}`}
            disabled={disabled}
          >
            <legend>
              Volume {index + 1}: {volume.name || "unnamed"} ($
              {(volume.sizeGb * persistentVolumeUsdPerGbMonth).toFixed(2)}/mo)
            </legend>
            <div className="form-grid">
              <label className="field">
                Volume name
                <input
                  name={`volumeName${index}`}
                  value={volume.name}
                  required
                  onChange={(event) =>
                    updateVolume(index, { name: event.target.value })
                  }
                />
              </label>
              <label className="field">
                Size (GB, {minPersistentVolumeSizeGb}–
                {maxPersistentVolumeSizeGb})
                <input
                  name={`volumeSize${index}`}
                  type="number"
                  min={minPersistentVolumeSizeGb}
                  max={maxPersistentVolumeSizeGb}
                  step={1}
                  value={volume.sizeGb}
                  onChange={(event) =>
                    updateVolume(index, { sizeGb: Number(event.target.value) })
                  }
                />
              </label>
              <label className="field">
                Runner mount path (optional)
                <input
                  name={`volumeMount${index}`}
                  value={volume.runnerMountPath ?? ""}
                  placeholder="/var/lib/ci-cache"
                  onChange={(event) =>
                    updateVolume(index, {
                      runnerMountPath: event.target.value || undefined,
                    })
                  }
                />
              </label>
            </div>
            <IconButton
              icon="delete"
              size="card"
              tone="danger"
              label={`Remove volume ${volume.name || index + 1}`}
              tooltip="Remove volume"
              onClick={() =>
                onVolumesChange(volumes.filter((_, idx) => idx !== index))
              }
            />
          </fieldset>
        ))}
      </div>
    </div>
  );
}
