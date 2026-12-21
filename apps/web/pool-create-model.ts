import { regionCodePattern } from "./bunny-regions.ts";
import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";
import type { BunnyImageRepository } from "../../packages/providers/bunny.ts";
import {
  bytesPerMiB,
  invalidRunnerLimit,
  maxRunnerSlot,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolRemoteBuilder,
  type PoolVolume,
  type RunnerResourceLimits,
  type RunnerSizeSettings,
} from "../../packages/control/store/runner-resources.ts";
import {
  defaultMemoryMiBForCpu,
  firstAvailablePreset,
  runnerSizePresets,
  type ResourcePreset,
  type RunnerPresetId,
  type RunnerSizeId,
} from "./runner-presets.ts";
import { formatMemoryMiB } from "./format.ts";

export type RunnerSizeChoice = RunnerSizeId | "custom";
export const defaultRunnerSize: RunnerPresetId = "slim";

export const imagePartPattern = /^[a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*$/;
export const imagePrefixPattern = /^[a-z0-9][a-z0-9./_-]*$/;
export const imageTagPattern = /^[a-zA-Z0-9]+(?:[._-]{1,2}[a-zA-Z0-9]+)*$/;
export const digestPattern = /^sha256:[0-9a-f]{64}$/;
export const poolIdPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
export { regionCodePattern };
export const tagLookupLimit = 100;

const namePatternShape = /^([a-z0-9][a-z0-9-]*)?%(0[1-9])?d([a-z0-9-]*)$/;
const appNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isPublicRegistry(registryId: string): boolean {
  const trimmed = registryId.trim();
  return trimmed === "github" || trimmed === "dockerhub";
}

export function parseRepository(value: string): BunnyImageRepository | null {
  const match =
    /^([a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*)\/([a-z0-9]+(?:[._-]{1,2}[a-z0-9]+)*)$/.exec(
      value,
    );
  if (
    !match ||
    !match[1] ||
    !match[2] ||
    match[1].length > 100 ||
    match[2].length > 100
  )
    return null;
  const [, namespace, name] = match;
  if (namespace.split("/")[0]!.includes(".") && namespace.includes("/"))
    return null;
  return { namespace, name };
}

export function queueDefaults(queueKey: string) {
  const slug = queueKey
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const id = slug.slice(0, 63).replace(/-+$/, "");
  const runner = slug.slice(0, 59).replace(/-+$/, "");
  // Leave space for the placeholder in the form and for a three-digit Bunny slot.
  return { id, namePattern: runner ? `${runner}-%02d` : "" };
}

export function isValidRunnerNamePattern(pattern: string): boolean {
  if (!pattern || pattern.length > 64) return false;
  const match = namePatternShape.exec(pattern);
  if (!match || !match[1]) return false;
  const width = match[2] ? Number(match[2].slice(1)) : 0;
  const render = (slot: number) =>
    `${match[1]}${String(slot).padStart(width, "0")}${match[3]}`;
  return appNamePattern.test(render(1)) && appNamePattern.test(render(999));
}

/** Filter picker choices by case-insensitive substring match; blank query returns all choices. */
export function filterPickerChoices(
  choices: readonly string[],
  query: string,
): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...choices];
  return choices.filter((choice) => choice.toLowerCase().includes(needle));
}

export function defaultRunnerSizeForCeiling(
  ceiling: PodResourceCeiling,
  settings?: RunnerSizeSettings,
): RunnerSizeChoice {
  return firstAvailablePreset(ceiling, undefined, settings)?.id ?? "custom";
}

/** The size choice for an ID, or undefined once Settings no longer offers it. */
export function presetForSize(
  size: RunnerSizeId,
  ceiling: PodResourceCeiling,
  settings?: RunnerSizeSettings,
): ResourcePreset | undefined {
  return runnerSizePresets(ceiling, undefined, settings).find(
    (entry) => entry.id === size,
  );
}

/** Resolve explicit runner resource limits for Create pool. Never silently defaults to pod maximum. */
export function resolveCreateResourceLimits(
  input: { size: RunnerSizeChoice; customCpu: string; customMemory: string },
  ceiling: PodResourceCeiling,
  settings?: RunnerSizeSettings,
):
  | { value: Required<RunnerResourceLimits>; label: string }
  | {
      error: string;
      field: "runnerSize" | "poolLimitCpu" | "poolLimitMemory";
    } {
  const maxCpuCores = ceiling.cpuMillis / 1_000;
  const maxMemoryMiB = Math.floor(ceiling.memoryBytes / bytesPerMiB);

  if (input.size !== "custom") {
    const preset = presetForSize(input.size, ceiling, settings);
    if (!preset) {
      return {
        field: "runnerSize",
        error: "This size is no longer offered. Choose another size.",
      };
    }
    if (!preset.available) {
      return {
        field: "runnerSize",
        error: `${preset.name} (${preset.specLabel}) is unavailable: ${preset.unavailableReason}.`,
      };
    }
    return {
      value: { cpuMillis: preset.cpuMillis, memoryMiB: preset.memoryMiB },
      label: preset.label,
    };
  }

  const cpuText = input.customCpu.trim();
  if (!cpuText) {
    return {
      field: "poolLimitCpu",
      error: `Enter CPU limit in cores (up to ${maxCpuCores}) or choose a preset size.`,
    };
  }
  const cpuCores = Number(cpuText);
  const cpuMillis = Math.round(cpuCores * 1_000);
  const parsedCpuMillis =
    Number.isFinite(cpuCores) && cpuMillis / 1_000 === cpuCores
      ? cpuMillis
      : NaN;
  if (
    invalidRunnerLimit({ cpuMillis: parsedCpuMillis }, ceiling) === "cpuMillis"
  ) {
    return {
      field: "poolLimitCpu",
      error: `Enter CPU limit in increments of 0.001 cores, up to ${maxCpuCores} cores.`,
    };
  }

  const memText = input.customMemory.trim();
  const roundedCpu = Math.round((parsedCpuMillis / 1_000) * 1_000) / 1_000;
  const cpuWord = roundedCpu === 1 ? "core" : "cores";
  if (!memText) {
    const defaulted = defaultMemoryMiBForCpu(parsedCpuMillis / 1_000, ceiling);
    if (!defaulted) {
      return {
        field: "poolLimitMemory",
        error: `Enter memory limit in MB (up to ${maxMemoryMiB} MB) or choose a preset size.`,
      };
    }
    return {
      value: { cpuMillis: parsedCpuMillis, memoryMiB: defaulted.memoryMiB },
      label: defaulted.capped
        ? `Custom (${roundedCpu} ${cpuWord} / ${formatMemoryMiB(defaulted.memoryMiB)}, limited to Bunny's maximum)`
        : `Custom (${roundedCpu} ${cpuWord} / ${formatMemoryMiB(defaulted.memoryMiB)}, 4 GB/core default)`,
    };
  }
  const memoryMiB = Number(memText);
  if (invalidRunnerLimit({ memoryMiB }, ceiling) === "memoryMiB") {
    return {
      field: "poolLimitMemory",
      error: `Enter memory limit as whole MB, up to ${maxMemoryMiB} MB.`,
    };
  }

  return {
    value: { cpuMillis: parsedCpuMillis, memoryMiB },
    label: `Custom (${roundedCpu} ${cpuWord} / ${formatMemoryMiB(memoryMiB)})`,
  };
}

/** Validate a Create pool field inline, returning an error message or undefined when valid. */
export function validatePoolCreateField(
  name: string,
  rawValue: string,
  context: {
    ceiling: PodResourceCeiling;
    maxRunners: number | null;
    idleMin?: string | undefined;
  } = {
    ceiling: { cpuMillis: 8_000, memoryBytes: 32 * 2 ** 30 },
    maxRunners: null,
  },
): string | undefined {
  const value = rawValue.trim();
  switch (name) {
    case "id":
      if (!value) return "Enter a pool ID.";
      if (!poolIdPattern.test(value))
        return "Use lowercase letters, digits and hyphens, starting with a letter or digit.";
      return undefined;
    case "namePattern":
      if (!value) return "Enter a runner name template such as ci-%02d.";
      if (!isValidRunnerNamePattern(value))
        return "Use lowercase letters, digits, hyphens and a number placeholder such as %02d.";
      return undefined;
    case "region":
      if (!value) return "Choose a region.";
      if (!regionCodePattern.test(value)) return "Enter a valid region code.";
      return undefined;
    case "adminCeiling": {
      const n = Number(value);
      if (!value || !Number.isSafeInteger(n) || n < 1 || n > 1_000) {
        return "Enter a whole number between 1 and 1000.";
      }
      return undefined;
    }
    case "registryId":
      return value ? undefined : "Choose an image registry.";
    case "repository":
      if (!value) return "Choose or enter an image repository.";
      return parseRepository(value)
        ? undefined
        : "Use owner/name format (for example owner/runner).";
    case "namespace":
      if (!value) return "Enter an image owner.";
      return imagePartPattern.test(value)
        ? undefined
        : "Use lowercase letters, digits and separators (., _, -, /).";
    case "imageName":
      if (!value) return "Enter an image name.";
      return imagePartPattern.test(value)
        ? undefined
        : "Use lowercase letters, digits and separators (., _, -).";
    case "tag":
      if (!value) return "Choose or enter an image version name.";
      return imageTagPattern.test(value)
        ? undefined
        : "Enter a valid image version name.";
    case "digest":
      if (!value) return undefined;
      return digestPattern.test(value)
        ? undefined
        : "Enter a Linux AMD64 image ID starting with sha256: and 64 hex characters.";
    case "poolLimitCpu": {
      const res = resolveCreateResourceLimits(
        { size: "custom", customCpu: value, customMemory: "" },
        context.ceiling,
      );
      return "error" in res && res.field === "poolLimitCpu"
        ? res.error
        : undefined;
    }
    case "poolLimitMemory": {
      if (!value) return undefined;
      const memoryMiB = Number(value);
      const maxMemoryMiB = Math.floor(
        context.ceiling.memoryBytes / bytesPerMiB,
      );
      return invalidRunnerLimit({ memoryMiB }, context.ceiling) === "memoryMiB"
        ? `Enter memory limit as whole MB, up to ${maxMemoryMiB} MB.`
        : undefined;
    }
    case "fixedCount":
    case "idleMin":
    case "busyTarget": {
      const n = Number(value);
      if (!value || !Number.isSafeInteger(n) || n < 1)
        return "Enter a whole number of at least 1.";
      if (context.maxRunners !== null && n > context.maxRunners) {
        return `Can't be above maximum runners (${context.maxRunners}).`;
      }
      if (name === "busyTarget" && context.idleMin !== undefined) {
        const min = Number(context.idleMin.trim());
        if (Number.isSafeInteger(min) && min >= 1 && n < min) {
          return `Must be at least runners kept ready when idle (${min}).`;
        }
      }
      return undefined;
    }
    case "poolIdleMinutes": {
      const n = Number(value);
      if (!value || !Number.isSafeInteger(n) || n < 1)
        return "Enter a whole number of at least 1 minute.";
      return undefined;
    }
    case "maxRunnersPerPod": {
      if (!value) return undefined;
      const n = Number(value);
      if (
        !/^\d+$/.test(value) ||
        !Number.isSafeInteger(n) ||
        n < 1 ||
        n > maxRunnerSlot
      ) {
        return `Enter a whole number from 1 to ${maxRunnerSlot}, or leave blank.`;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

export function imageRepositoriesPath(registryId: string, prefix = ""): string {
  const params = new URLSearchParams({ registryId: registryId.trim() });
  if (prefix.trim()) params.set("prefix", prefix.trim());
  return `/v1/setup/image-repositories?${params}`;
}

export function imageTagsPath(
  registryId: string,
  repository: BunnyImageRepository,
): string {
  const params = new URLSearchParams({
    registryId: registryId.trim(),
    namespace: repository.namespace,
    name: repository.name,
  });
  return `/v1/setup/image-tags?${params}`;
}

export function imageDigestPath(
  registryId: string,
  repository: BunnyImageRepository,
  tag: string,
): string {
  const params = new URLSearchParams({
    registryId: registryId.trim(),
    namespace: repository.namespace,
    name: repository.name,
    tag: tag.trim(),
  });
  return `/v1/setup/image-digest?${params}`;
}

export function buildCreatePoolPayload(input: {
  routingBackend?: RoutingBackendId | undefined;
  githubRouting?: object | undefined;
  id: string;
  clusterId: string;
  queueId: string;
  queueKey: string;
  generateAgentToken: boolean;
  agentToken: string;
  namePattern: string;
  region: string;
  additionalRegions?: readonly string[];
  registryId: string;
  image: BunnyImageRepository & { tag: string; digest: string };
  adminCeiling: number;
  limits: RunnerResourceLimits;
  maxRunnersPerPod?: number | undefined;
  extraContainers?: readonly PoolExtraContainer[] | undefined;
  volumes?: readonly PoolVolume[] | undefined;
  remoteBuilder?: PoolRemoteBuilder | null | undefined;
  scalingPolicy?: Record<string, unknown> | undefined;
}): Record<string, unknown> {
  return {
    id: input.id.trim(),
    ...(input.routingBackend ? { routingBackend: input.routingBackend } : {}),
    ...(input.githubRouting &&
    input.routingBackend &&
    input.routingBackend !== "buildkite"
      ? { githubRouting: input.githubRouting }
      : {}),
    ...(input.routingBackend === "github"
      ? {}
      : {
          clusterId: input.clusterId,
          queueId: input.queueId,
          queueKey: input.queueKey,
          ...(input.generateAgentToken
            ? { generateAgentToken: true }
            : { agentToken: input.agentToken.trim() }),
        }),
    namePattern: input.namePattern.trim(),
    region: input.region.trim(),
    ...(input.additionalRegions?.length
      ? {
          additionalRegions: input.additionalRegions.map((code) => code.trim()),
        }
      : {}),
    registryId: input.registryId.trim(),
    image: {
      namespace: input.image.namespace,
      name: input.image.name,
      tag: input.image.tag.trim(),
      digest: input.image.digest.trim(),
    },
    adminCeiling: input.adminCeiling,
    runnerResources: {
      limits: input.limits,
      overrides: [],
      ...(input.maxRunnersPerPod !== undefined
        ? { maxRunnersPerPod: input.maxRunnersPerPod }
        : {}),
    },
    ...(input.extraContainers?.length
      ? { extraContainers: input.extraContainers }
      : {}),
    ...(input.volumes?.length ? { volumes: input.volumes } : {}),
    ...(input.remoteBuilder ? { remoteBuilder: input.remoteBuilder } : {}),
    ...(input.scalingPolicy ? { scalingPolicy: input.scalingPolicy } : {}),
  };
}
