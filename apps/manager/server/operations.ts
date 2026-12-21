import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { Capability, GitHubGrants } from "../auth/grants.ts";
import { runnerSetDigest } from "../fleet/maintenance-preview.ts";
import {
  parseScalingPolicy,
  parseStoredScalingPolicy,
  PolicyFieldError,
} from "../../../packages/control/activity/policy.ts";
import {
  missingPilotGates,
  type PilotGate,
} from "../../../packages/control/engine/engine.ts";
import {
  matchesRunnerName,
  namePrefix,
  validNamePattern,
} from "../../../packages/control/engine/names.ts";
import type { SecretBox } from "../../../packages/control/engine/secrets.ts";
import {
  ProviderError,
  ProviderWriteError,
} from "../../../packages/providers/http.ts";
import type {
  AgentTokenPreflight,
  QueueTokenPurpose,
  BuildkitePoolQueue,
  BuildkiteReadClient,
  BuildkiteWriteClient,
} from "../../../packages/providers/buildkite.ts";
import type {
  BunnyClient,
  BunnyPermissionsReport,
} from "../../../packages/providers/bunny.ts";
import {
  defaultMaxReplicasPerAppPerRegion,
  isRemoteBuilderEmpty,
  minimumPodResourceCeiling,
  invalidRunnerLimit,
  maxRunnerSlot,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
  validatePoolResources,
  validateRemoteBuilder,
  type ContainerReadinessProbe,
  type PodPackingHeadroom,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolRemoteBuilder,
  type PoolRunnerResources,
  type PoolVolume,
  type PoolVolumeMount,
  type RunnerPackingSidecar,
  type RunnerPresetId,
  type RunnerResourceLimits,
} from "../../../packages/control/store/runner-resources.ts";
import { revisionGuard } from "../../../packages/control/store/github-app.ts";
import { routeChanges } from "../../../packages/control/store/github-routes.ts";
import {
  GuardFailedError,
  type BatchRunner,
  type BatchStatement,
} from "../../../packages/control/store/batch.ts";
import type {
  OperationSubmission,
  OperationSubmissionResult,
  PoolRecord,
  PoolSelection,
  RoutingBackendId,
} from "../../../packages/control/store/contracts.ts";
import { applyFleetMaintenance } from "../../../packages/control/store/fleet-maintenance.ts";
import { readPoolReleaseRollouts } from "../../../packages/control/store/releases.ts";
import { setPoolPower } from "../../../packages/control/store/policy.ts";
import {
  archivePool,
  createPool,
  findOperationByKey,
  readConfigurationRollout,
  readFleetCapacity,
  readPoolCapacity,
  readPoolConfiguration,
  readStoredExtraContainers,
  readStoredRemoteBuilder,
  readOperationRecord,
  readOperationView,
  retryUpgradeSmoke,
  type EngineOperation,
  setPoolConfiguration,
  setFleetCapacity,
  UnconfirmedPoolTokenWrite,
} from "../../../packages/control/store/operations.ts";

type MaybePromise<T> = T | Promise<T>;

export interface OperationRoutesOptions {
  /** Rejects when the session store is unavailable; null means not signed in. */
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  adminGuard?(user: number): Promise<BatchStatement | null>;
  store: BatchRunner & {
    submitOperation(
      command: OperationSubmission,
    ): MaybePromise<OperationSubmissionResult>;
    listPools(scope: PoolSelection): MaybePromise<PoolRecord[]>;
  };
  secrets: SecretBox;
  writesEnabled: boolean;
  /** Whether the engine may still advance this operation for its initiator, as each engine step checks. */
  operationAuthorized(operation: EngineOperation): Promise<boolean>;
  poolArchiveEnabled?: boolean;
  /** Pilot checks recorded in BK_BUNNY_VERIFIED. Retirement needs the retirement checks. */
  verified: ReadonlySet<PilotGate>;
  organization: string;
  setup?: Partial<
    Pick<BuildkiteReadClient, "listClusters" | "listQueues"> &
      Pick<
        BunnyClient,
        | "listRegistries"
        | "listRegions"
        | "listImageRepositories"
        | "listImageTags"
        | "resolveImageDigest"
      > &
      Pick<BuildkiteWriteClient, "createQueueAgentToken">
  > & { releaseRegistryId?: string };
  readPodCeiling?(): Promise<PodResourceCeiling>;
  maxReplicasPerAppPerRegion?: number;
  domains?: {
    publicUrl: string;
    extraHosts: readonly string[];
    cnameTarget?: string;
    callbackUrl: string;
  };
  readBunnyPermissions?(options: {
    refresh: boolean;
    signal: AbortSignal;
  }): Promise<BunnyPermissionsReport | null>;
  listApps(signal?: AbortSignal): Promise<readonly { name: string }[]>;
  poolSaveBudgetMs?: number;
  preflightAgentToken: BuildkiteReadClient["preflightAgentToken"];
  queueKey(
    clusterId: string,
    queueId: string,
    signal?: AbortSignal,
  ): Promise<string>;
  now?: () => number;
  /** Called after an operation is accepted, so the engine can start at once. */
  onSubmitted?: () => void;
  /** Called after a fleet capacity revision is committed. */
  onFleetCapacityChanged?: () => void;
  onFleetStopped?: () => void;
  onPoolPowerChanged?: () => void;
  log?: (event: string, detail: Record<string, string | number>) => void;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const poolIdPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
const idempotencyKeyPattern = /^[A-Za-z0-9_.:-]{8,128}$/;
const imagePart = /^[a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*$/;
const imageTag = /^[a-zA-Z0-9]+(?:[._-]{1,2}[a-zA-Z0-9]+)*$/;
const queueKeyPattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const setupRegistryId = /^(?:[0-9]{1,20}|dockerhub|github)$/;
const imageDigestPattern = /^sha256:[0-9a-f]{64}$/;
const printable = /^[\x21-\x7e]+$/;
const runnerIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const imagePrefixPattern = /^[a-z0-9][a-z0-9./_-]*$/;
const namePatternChars = /^[a-z0-9%-]+$/;
const regionPattern = /^[A-Za-z0-9-]+$/;
const runnerDigestPattern = /^[0-9a-f]{64}$/;
const poolConfigurationPath =
  /^\/v1\/pools\/([a-z0-9][a-z0-9-]{0,62})\/configuration$/;
const poolPowerPath = /^\/v1\/pools\/([a-z0-9][a-z0-9-]{0,62})\/power$/;
const poolPath = /^\/v1\/pools\/([a-z0-9][a-z0-9-]{0,62})$/;
const poolOperationsPath =
  /^\/v1\/pools\/([a-z0-9][a-z0-9-]{0,62})\/operations$/;
const operationPath = /^\/v1\/operations\/([A-Za-z0-9-]{1,64})$/;
const smokeRetryPath = /^\/v1\/operations\/([A-Za-z0-9-]{1,64})\/retry-smoke$/;
const hour = 3_600_000;

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly field?: string,
    readonly detail?: string,
  ) {
    super(code);
  }
}

function routingBackend(value: unknown): RoutingBackendId {
  if (value === "buildkite" || value === "github" || value === "shared")
    return value;
  throw new RequestError(400, "invalid-field", "routingBackend");
}

function buildkiteQueue(input: Record<string, unknown>): BuildkitePoolQueue {
  return {
    clusterId: textField(input, "clusterId", uuid),
    queueId: textField(input, "queueId", uuid),
    queueKey: textField(input, "queueKey", queueKeyPattern, 100),
  };
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function scalingPolicyState(
  json: string | null,
): "saved" | "missing" | "invalid" {
  if (json === null) return "missing";
  try {
    parseStoredScalingPolicy(json);
    return "saved";
  } catch {
    return "invalid";
  }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new RequestError(400, "invalid-body");
  return value as Record<string, unknown>;
}

function textField(
  input: Record<string, unknown>,
  field: string,
  pattern: RegExp,
  max = 128,
): string {
  const value = input[field];
  if (typeof value !== "string" || value.length > max || !pattern.test(value))
    throw new RequestError(400, "invalid-field", field);
  return value;
}

function poolRegions(
  body: Record<string, unknown>,
  saved?: { region: string; additionalRegions?: string[] },
) {
  function code(value: unknown, field: string) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed.length > 32 || !regionPattern.test(trimmed))
      throw new RequestError(400, "invalid-field", field);
    return trimmed;
  }
  const region = code(
    body.region === undefined ? saved?.region : body.region,
    "region",
  );
  const extra =
    body.additionalRegions === undefined
      ? (saved?.additionalRegions ?? [])
      : body.additionalRegions;
  if (!Array.isArray(extra) || extra.length > 15)
    throw new RequestError(400, "invalid-field", "additionalRegions");
  const seen = new Set([region.toUpperCase()]);
  const additionalRegions = extra.map((value) => {
    const next = code(value, "additionalRegions");
    const key = next.toUpperCase();
    if (seen.has(key))
      throw new RequestError(400, "invalid-field", "additionalRegions");
    seen.add(key);
    return next;
  });
  return { region, additionalRegions };
}

function count(
  input: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  fallback?: number,
): number {
  const value = input[field] ?? fallback;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new RequestError(400, "invalid-field", field);
  }
  return value;
}

const unsupportedSpawnFields = ["spawn", "agentSpawn", "spawnCount"] as const;

function rejectMultiAgentSpawn(
  input: Record<string, unknown>,
  prefix = "",
): void {
  for (const key of unsupportedSpawnFields) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (value !== undefined && value !== 1) {
      throw new RequestError(
        400,
        "invalid-field",
        prefix ? `${prefix}.${key}` : key,
        "Each runner runs one Buildkite agent; multiple agents per runner are not supported.",
      );
    }
  }
}

function parseRunnerResources(
  input: unknown,
  ceiling: PodResourceCeiling,
): PoolRunnerResources {
  function limits(
    input: Record<string, unknown>,
    prefix: string,
  ): RunnerResourceLimits {
    rejectMultiAgentSpawn(input, prefix);
    const result: RunnerResourceLimits = {};
    for (const field of ["cpuMillis", "memoryMiB"] as const) {
      if (!Object.hasOwn(input, field)) continue;
      const value = input[field];
      if (typeof value !== "number")
        throw new RequestError(400, "invalid-field", `${prefix}.${field}`);
      result[field] = value;
    }
    const invalid = invalidRunnerLimit(result, ceiling);
    if (invalid)
      throw new RequestError(400, "invalid-field", `${prefix}.${invalid}`);
    return result;
  }

  const field = "runnerResources";
  const config = object(input);
  rejectMultiAgentSpawn(config, field);
  const defaults = limits(object(config.limits), `${field}.limits`);
  if (
    !Array.isArray(config.overrides) ||
    config.overrides.length > maxRunnerSlot
  ) {
    throw new RequestError(400, "invalid-field", `${field}.overrides`);
  }
  const slots = new Set<number>();
  const overrides = config.overrides.map((raw: unknown) => {
    const override = object(raw);
    const slot = override.slot;
    if (
      typeof slot !== "number" ||
      !Number.isInteger(slot) ||
      slot < 1 ||
      slot > maxRunnerSlot ||
      slots.has(slot)
    ) {
      throw new RequestError(400, "invalid-field", `${field}.overrides.slot`);
    }
    slots.add(slot);
    const values = limits(override, `${field}.overrides`);
    if (Object.keys(values).length === 0)
      throw new RequestError(400, "invalid-field", `${field}.overrides`);
    return { slot, ...values };
  });
  let maxRunnersPerPod: number | undefined;
  if (
    Object.hasOwn(config, "maxRunnersPerPod") &&
    config.maxRunnersPerPod !== undefined &&
    config.maxRunnersPerPod !== null
  ) {
    const value = config.maxRunnersPerPod;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > maxRunnerSlot
    ) {
      throw new RequestError(400, "invalid-field", `${field}.maxRunnersPerPod`);
    }
    maxRunnersPerPod = value;
  }
  return {
    limits: defaults,
    overrides: overrides.sort((a, b) => a.slot - b.slot),
    ...(maxRunnersPerPod !== undefined ? { maxRunnersPerPod } : {}),
  };
}

function parseVolumes(input: unknown): PoolVolume[] {
  if (!Array.isArray(input))
    throw new RequestError(400, "invalid-field", "volumes");
  return input.map((raw, index) => {
    const item = object(raw);
    const name = item.name;
    const sizeGb = item.sizeGb;
    if (typeof name !== "string")
      throw new RequestError(400, "invalid-field", `volumes[${index}].name`);
    if (typeof sizeGb !== "number")
      throw new RequestError(400, "invalid-field", `volumes[${index}].sizeGb`);
    const runnerMountPath = item.runnerMountPath;
    if (runnerMountPath !== undefined && typeof runnerMountPath !== "string") {
      throw new RequestError(
        400,
        "invalid-field",
        `volumes[${index}].runnerMountPath`,
      );
    }
    return {
      name: name.trim(),
      sizeGb,
      ...(runnerMountPath && runnerMountPath.trim()
        ? { runnerMountPath: runnerMountPath.trim() }
        : {}),
    };
  });
}

function parseExtraContainers(input: unknown): PoolExtraContainer[] {
  if (!Array.isArray(input))
    throw new RequestError(400, "invalid-field", "extraContainers");
  return input.map((raw, index) => {
    const item = object(raw);
    const prefix = `extraContainers[${index}]`;
    const name = item.name;
    const registryId = item.registryId;
    const cpuMillis = item.cpuMillis;
    const memoryMiB = item.memoryMiB;
    if (typeof name !== "string")
      throw new RequestError(400, "invalid-field", `${prefix}.name`);
    if (typeof registryId !== "string")
      throw new RequestError(400, "invalid-field", `${prefix}.registryId`);
    if (typeof cpuMillis !== "number")
      throw new RequestError(400, "invalid-field", `${prefix}.cpuMillis`);
    if (typeof memoryMiB !== "number")
      throw new RequestError(400, "invalid-field", `${prefix}.memoryMiB`);
    const image = object(item.image);
    if (
      typeof image.namespace !== "string" ||
      typeof image.name !== "string" ||
      typeof image.tag !== "string" ||
      typeof image.digest !== "string"
    ) {
      throw new RequestError(400, "invalid-field", `${prefix}.image`);
    }
    let environment: Record<string, string> | undefined;
    if (item.environment !== undefined) {
      const envObj = object(item.environment);
      environment = {};
      for (const [key, value] of Object.entries(envObj)) {
        if (typeof value !== "string")
          throw new RequestError(400, "invalid-field", `${prefix}.environment`);
        environment[key] = value;
      }
    }
    let keepEnvironmentKeys: string[] | undefined;
    if (item.keepEnvironmentKeys !== undefined) {
      if (
        !Array.isArray(item.keepEnvironmentKeys) ||
        item.keepEnvironmentKeys.some((entry) => typeof entry !== "string")
      ) {
        throw new RequestError(
          400,
          "invalid-field",
          `${prefix}.keepEnvironmentKeys`,
        );
      }
      keepEnvironmentKeys = [
        ...new Set(
          item.keepEnvironmentKeys.map((entry) => entry.trim()).filter(Boolean),
        ),
      ];
    }
    let readinessProbe: ContainerReadinessProbe | undefined;
    if (item.readinessProbe !== undefined) {
      const probe = object(item.readinessProbe);
      if (
        (probe.type !== "tcp" && probe.type !== "http") ||
        typeof probe.port !== "number"
      ) {
        throw new RequestError(
          400,
          "invalid-field",
          `${prefix}.readinessProbe`,
        );
      }
      readinessProbe = {
        type: probe.type,
        port: probe.port,
        ...(typeof probe.path === "string" ? { path: probe.path } : {}),
        ...(typeof probe.initialDelaySeconds === "number"
          ? { initialDelaySeconds: probe.initialDelaySeconds }
          : {}),
        ...(typeof probe.periodSeconds === "number"
          ? { periodSeconds: probe.periodSeconds }
          : {}),
        ...(typeof probe.timeoutSeconds === "number"
          ? { timeoutSeconds: probe.timeoutSeconds }
          : {}),
        ...(typeof probe.failureThreshold === "number"
          ? { failureThreshold: probe.failureThreshold }
          : {}),
      };
    }
    let volumeMounts: PoolVolumeMount[] | undefined;
    if (item.volumeMounts !== undefined) {
      if (!Array.isArray(item.volumeMounts))
        throw new RequestError(400, "invalid-field", `${prefix}.volumeMounts`);
      volumeMounts = item.volumeMounts.map((mountRaw) => {
        const mount = object(mountRaw);
        if (
          typeof mount.volumeName !== "string" ||
          typeof mount.mountPath !== "string"
        ) {
          throw new RequestError(
            400,
            "invalid-field",
            `${prefix}.volumeMounts`,
          );
        }
        return {
          volumeName: mount.volumeName.trim(),
          mountPath: mount.mountPath.trim(),
        };
      });
    }
    return {
      name: name.trim(),
      registryId: registryId.trim(),
      image: {
        namespace: image.namespace.trim(),
        name: image.name.trim(),
        tag: image.tag.trim(),
        digest: image.digest.trim(),
      },
      ...(environment && Object.keys(environment).length
        ? { environment }
        : {}),
      ...(keepEnvironmentKeys?.length ? { keepEnvironmentKeys } : {}),
      cpuMillis,
      memoryMiB,
      ...(readinessProbe ? { readinessProbe } : {}),
      ...(volumeMounts?.length ? { volumeMounts } : {}),
    };
  });
}

function parseRemoteBuilder(input: unknown): PoolRemoteBuilder | null {
  if (input === null) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new RequestError(
      400,
      "invalid-remote-builder",
      "remoteBuilder",
      "Remote image builder settings must be an object or null.",
    );
  }
  const raw = input as Record<string, unknown>;
  const parsed: PoolRemoteBuilder = {};
  if (Object.hasOwn(raw, "dockerHost") && raw.dockerHost !== undefined) {
    if (typeof raw.dockerHost !== "string") {
      throw new RequestError(
        400,
        "invalid-remote-builder",
        "remoteBuilder.dockerHost",
        "DOCKER_HOST must be a string.",
      );
    }
    parsed.dockerHost = raw.dockerHost;
  }
  if (Object.hasOwn(raw, "buildkitHost") && raw.buildkitHost !== undefined) {
    if (typeof raw.buildkitHost !== "string") {
      throw new RequestError(
        400,
        "invalid-remote-builder",
        "remoteBuilder.buildkitHost",
        "BUILDKIT_HOST must be a string.",
      );
    }
    parsed.buildkitHost = raw.buildkitHost;
  }
  if (Object.hasOwn(raw, "credentials") && raw.credentials !== undefined) {
    if (
      typeof raw.credentials !== "object" ||
      raw.credentials === null ||
      Array.isArray(raw.credentials)
    ) {
      throw new RequestError(
        400,
        "invalid-remote-builder",
        "remoteBuilder.credentials",
        "Builder credentials must be a map of variable names to string values.",
      );
    }
    const creds: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      raw.credentials as Record<string, unknown>,
    )) {
      if (typeof value !== "string") {
        throw new RequestError(
          400,
          "invalid-remote-builder",
          "remoteBuilder.credentials",
          `Credential "${key}" must be a string.`,
        );
      }
      creds[key] = value;
    }
    if (Object.keys(creds).length > 0) parsed.credentials = creds;
  }
  if (
    Object.hasOwn(raw, "keepCredentialKeys") &&
    raw.keepCredentialKeys !== undefined
  ) {
    if (
      !Array.isArray(raw.keepCredentialKeys) ||
      raw.keepCredentialKeys.some((entry) => typeof entry !== "string")
    ) {
      throw new RequestError(
        400,
        "invalid-remote-builder",
        "remoteBuilder.keepCredentialKeys",
        "keepCredentialKeys must be a list of credential variable names.",
      );
    }
    const kept = [...new Set(raw.keepCredentialKeys)];
    if (kept.length > 0) parsed.keepCredentialKeys = kept;
  }
  const issues = validateRemoteBuilder(parsed);
  if (issues.length > 0) {
    throw new RequestError(
      400,
      "invalid-remote-builder",
      issues[0]!.field,
      issues[0]!.message,
    );
  }
  return isRemoteBuilderEmpty(parsed) ? null : parsed;
}

function assertValidPoolLayout(
  input: {
    runnerResources?: PoolRunnerResources;
    extraContainers?: readonly PoolExtraContainer[];
    volumes?: readonly PoolVolume[];
  },
  ceiling: PodResourceCeiling,
): void {
  const issues = validatePoolResources(input, ceiling);
  if (issues.length > 0) {
    throw new RequestError(
      400,
      "invalid-field",
      issues[0]!.field,
      issues[0]!.message,
    );
  }
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    throw new RequestError(415, "json-required");
  }
  try {
    return object(await request.json());
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "invalid-body");
  }
}

function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

type Action =
  | { action: "scale"; runners: number }
  | {
      action: "retire-runner";
      runnerId: string;
      removeFailedQueueSuccessor?: true;
    }
  | { action: "replace-runner"; runnerId: string; force?: true }
  | { action: "pause-agent"; runnerId: string; timeoutMinutes: number }
  | { action: "resume-agent"; runnerId: string };

function parseAction(body: Record<string, unknown>): Action {
  if (
    body.removeFailedQueueSuccessor !== undefined &&
    (body.action !== "retire-runner" ||
      body.removeFailedQueueSuccessor !== true)
  )
    throw new RequestError(400, "invalid-field", "removeFailedQueueSuccessor");
  // Force update replaces a paused or busy runner at once, ending its job. Nothing else takes `force`.
  if (
    body.force !== undefined &&
    (body.action !== "replace-runner" || typeof body.force !== "boolean")
  )
    throw new RequestError(400, "invalid-field", "force");
  switch (body.action) {
    case "scale":
      return { action: "scale", runners: count(body, "runners", 0, 1_000) };
    case "pause-agent":
      return {
        action: "pause-agent",
        runnerId: textField(body, "runnerId", runnerIdPattern),
        timeoutMinutes: count(body, "timeoutMinutes", 1, 10_080, 60),
      };
    case "replace-runner":
      return {
        action: body.action,
        runnerId: textField(body, "runnerId", runnerIdPattern),
        ...(body.force === true ? { force: true as const } : {}),
      };
    case "retire-runner":
      return {
        action: body.action,
        runnerId: textField(body, "runnerId", runnerIdPattern),
        ...(body.removeFailedQueueSuccessor === true
          ? { removeFailedQueueSuccessor: true }
          : {}),
      };
    case "resume-agent":
      return {
        action: body.action,
        runnerId: textField(body, "runnerId", runnerIdPattern),
      };
    default:
      throw new RequestError(400, "invalid-field", "action");
  }
}

/**
 * Management writes: pool creation, the fleet capacity policy, operation
 * submission and operation status. Each route authorizes the current grant
 * for its server-resolved scope before reading or writing anything else.
 */
export function createOperationRoutes(options: OperationRoutesOptions) {
  function requireProvider(route: RoutingBackendId) {
    if (route !== "github" && !options.organization) {
      throw new RequestError(
        409,
        "buildkite-not-configured",
        "routingBackend",
        "Configure BUILDKITE_ORG and BUILDKITE_API_TOKEN before using Buildkite or shared routing.",
      );
    }
  }
  const now = options.now ?? Date.now;
  const readPodCeiling =
    options.readPodCeiling ?? (async () => minimumPodResourceCeiling);
  const maxReplicasPerAppPerRegion =
    options.maxReplicasPerAppPerRegion ?? defaultMaxReplicasPerAppPerRegion;
  // The editor gives the request nine seconds. Leave time for the guarded save and response.
  const poolSaveBudgetMs = options.poolSaveBudgetMs ?? 7_000;

  async function principal(request: Request): Promise<AuthenticatedPrincipal> {
    const found = await options.readPrincipal(request);
    if (!found) throw new RequestError(401, "authentication-required");
    return found;
  }

  async function deletePoolRoute(
    request: Request,
    poolId: string,
  ): Promise<Response> {
    const user = await principal(request);
    const scope = { kind: "pool", poolId } as const;
    if (!options.grants.allows(user, "view-status", scope))
      throw new RequestError(404, "not-found");
    require(user, "delete-pool", poolId);
    if (!options.poolArchiveEnabled)
      throw new RequestError(403, "pool-archive-disabled");
    const body = await readJson(request);
    const revision = count(body, "revision", 0, Number.MAX_SAFE_INTEGER - 1);
    const result = await archivePool(
      options.store,
      poolId,
      revision,
      String(user.githubUserId),
      now(),
    );
    if (result === "archived")
      return new Response(null, {
        status: 204,
        headers: { "Cache-Control": "private, no-store" },
      });
    if (result === "deleting") {
      // Start the Off drain now. The control loop archives the pool once it is drained.
      options.onPoolPowerChanged?.();
      return reply({ deleting: true }, 202);
    }
    return reply({ error: result }, result === "not-found" ? 404 : 409);
  }

  async function poolPowerRoute(
    request: Request,
    poolId: string,
  ): Promise<Response> {
    if (request.method !== "PUT")
      throw new RequestError(405, "method-not-allowed");
    const user = await principal(request);
    if (!options.grants.allows(user, "view-status", { kind: "pool", poolId }))
      throw new RequestError(404, "not-found");
    const body = await readJson(request);
    if (typeof body.off !== "boolean")
      throw new RequestError(400, "invalid-field", "off");
    require(user, body.off ? "stop-pool" : "start-pool", poolId);
    const revision = count(body, "revision", 0, Number.MAX_SAFE_INTEGER - 1);
    try {
      const result = await setPoolPower(
        options.store,
        poolId,
        revision,
        body.off,
        String(user.githubUserId),
        now(),
      );
      if (typeof result === "string")
        return reply({ error: result }, result === "not-found" ? 404 : 409);
      options.onPoolPowerChanged?.();
      // The fleet's controller facts can lag a policy save, so report the policy stored with the change.
      return reply(
        {
          off: body.off,
          scalingPolicy: scalingPolicyState(result.scalingJson),
        },
        202,
      );
    } catch (error) {
      options.log?.("pool-power-save-failed", {
        poolId,
        error: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  function require(
    user: AuthenticatedPrincipal,
    capability: Capability,
    poolId?: string,
  ): void {
    const scope =
      poolId === undefined
        ? { kind: "installation" as const }
        : { kind: "pool" as const, poolId };
    if (!options.grants.allows(user, capability, scope))
      throw new RequestError(403, "forbidden");
  }

  async function sealExtraContainersForPool(
    poolId: string,
    containers: readonly PoolExtraContainer[],
    existingStored?: readonly PoolExtraContainer[],
  ): Promise<PoolExtraContainer[]> {
    const existingByName = new Map(
      (existingStored ?? []).map((entry) => [entry.name, entry]),
    );
    return Promise.all(
      containers.map(async (container, index) => {
        const {
          environment,
          keepEnvironmentKeys,
          environmentKeys: _ignoredKeys,
          sealedEnvironment: _ignoredSealed,
          ...base
        } = container;
        const merged: Record<string, string> = {};
        if (keepEnvironmentKeys?.length) {
          const prior = existingByName.get(container.name);
          if (!prior) {
            throw new RequestError(
              400,
              "invalid-field",
              `extraContainers[${index}].keepEnvironmentKeys`,
              `Container "${container.name}" has no saved environment variables to keep.`,
            );
          }
          let priorEnv: Record<string, string> = {};
          if (prior.sealedEnvironment) {
            try {
              priorEnv = await options.secrets.openContainerEnv(
                poolId,
                container.name,
                prior.sealedEnvironment,
              );
            } catch {
              throw new RequestError(500, "container-env-unreadable");
            }
          } else if (prior.environment) {
            priorEnv = prior.environment;
          }
          for (const key of keepEnvironmentKeys) {
            if (!Object.hasOwn(priorEnv, key)) {
              throw new RequestError(
                400,
                "invalid-field",
                `extraContainers[${index}].keepEnvironmentKeys`,
                `Saved environment variable "${key}" was not found on container "${container.name}".`,
              );
            }
            merged[key] = priorEnv[key]!;
          }
        }
        if (environment) {
          for (const [key, value] of Object.entries(environment)) {
            merged[key] = value;
          }
        }
        const keys = Object.keys(merged).sort();
        if (keys.length === 0) return base;
        const sealedEnvironment = await options.secrets.sealContainerEnv(
          poolId,
          container.name,
          merged,
        );
        return {
          ...base,
          sealedEnvironment,
          environmentKeys: keys,
        };
      }),
    );
  }

  async function sealRemoteBuilderForPool(
    poolId: string,
    builder: PoolRemoteBuilder | null,
    existingStored?: PoolRemoteBuilder,
  ): Promise<PoolRemoteBuilder | null> {
    if (builder === null) return null;
    const {
      credentials,
      keepCredentialKeys,
      credentialKeys: _ignoredKeys,
      credentialsConfigured: _ignoredConfigured,
      sealedCredentials: _ignoredSealed,
      ...endpoints
    } = builder;
    const merged: Record<string, string> = {};
    if (keepCredentialKeys?.length) {
      if (!existingStored) {
        throw new RequestError(
          400,
          "invalid-remote-builder",
          "remoteBuilder.keepCredentialKeys",
          "No saved builder credentials exist to keep.",
        );
      }
      let priorCredentials: Record<string, string> = {};
      if (existingStored.sealedCredentials) {
        try {
          priorCredentials = await options.secrets.openRemoteBuilderCredentials(
            poolId,
            existingStored.sealedCredentials,
          );
        } catch {
          throw new RequestError(500, "remote-builder-credentials-unreadable");
        }
      } else if (existingStored.credentials) {
        priorCredentials = existingStored.credentials;
      }
      for (const key of keepCredentialKeys) {
        if (!Object.hasOwn(priorCredentials, key)) {
          throw new RequestError(
            400,
            "invalid-remote-builder",
            "remoteBuilder.keepCredentialKeys",
            `Saved builder credential "${key}" was not found.`,
          );
        }
        merged[key] = priorCredentials[key]!;
      }
    }
    if (credentials) {
      for (const [key, value] of Object.entries(credentials)) {
        merged[key] = value;
      }
    }
    const keys = Object.keys(merged).sort();
    const base: PoolRemoteBuilder = {
      ...(endpoints.dockerHost ? { dockerHost: endpoints.dockerHost } : {}),
      ...(endpoints.buildkitHost
        ? { buildkitHost: endpoints.buildkitHost }
        : {}),
    };
    if (keys.length === 0) {
      return base.dockerHost || base.buildkitHost ? base : null;
    }
    const sealedCredentials =
      await options.secrets.sealRemoteBuilderCredentials(poolId, merged);
    return {
      ...base,
      sealedCredentials,
      credentialKeys: keys,
    };
  }

  async function verifyNamePattern(
    pattern: string,
    deadline: number,
    signal: AbortSignal,
  ): Promise<void> {
    const unavailable = new RequestError(
      503,
      "app-inventory-unavailable",
      "namePattern",
    );
    const remaining = deadline - performance.now();
    if (remaining <= 0 || signal.aborted) throw unavailable;
    const timeout = new AbortController();
    const readSignal = AbortSignal.any([signal, timeout.signal]);
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(unavailable);
    readSignal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => timeout.abort(), remaining);
    let collides: boolean;
    try {
      const apps = await Promise.race([
        options.listApps(readSignal),
        cancelled.promise,
      ]);
      collides = apps.some(({ name }) => matchesRunnerName(pattern, name));
    } catch {
      throw unavailable;
    } finally {
      clearTimeout(timer);
      readSignal.removeEventListener("abort", onAbort);
    }
    // If a provider read completes late, the transaction must never start.
    if (performance.now() >= deadline || signal.aborted) throw unavailable;
    if (collides) {
      throw new RequestError(409, "name-pattern-app-conflict", "namePattern");
    }
  }

  async function verifyQueueKey(
    queue: BuildkitePoolQueue,
    deadline: number,
    requestSignal: AbortSignal,
    original = false,
  ) {
    const unavailable = new RequestError(
      503,
      "queue-verification-unavailable",
      original ? undefined : "queueId",
      original
        ? "Could not verify the original Buildkite queue. Check access to the cluster and try again."
        : undefined,
    );
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0 || requestSignal.aborted) throw unavailable;
    const signal = AbortSignal.any([
      requestSignal,
      AbortSignal.timeout(remaining),
    ]);
    const key = await options
      .queueKey(queue.clusterId, queue.queueId, signal)
      .catch(() => null);
    if (key === null || signal.aborted || performance.now() >= deadline)
      throw unavailable;
    if (key !== queue.queueKey)
      throw new RequestError(
        409,
        "queue-key-mismatch",
        original ? undefined : "queueKey",
        original
          ? "The original Buildkite queue key changed. Restore it before moving live runners."
          : undefined,
      );
    return signal;
  }

  async function verifyPastedAgentToken(
    token: string,
    queue: BuildkitePoolQueue,
    deadline: number,
    requestSignal: AbortSignal,
    purpose?: QueueTokenPurpose,
  ): Promise<AgentTokenPreflight> {
    const remaining = Math.floor(deadline - performance.now());
    const timeoutMessage =
      "The pool save expired before the Buildkite agent token preflight completed. Try again.";
    const timeout = () => {
      options.log?.("agent-token-preflight", {
        status: "rejected",
        message: timeoutMessage,
      });
      return new RequestError(
        503,
        "agent-token-preflight-timeout",
        "agentToken",
        timeoutMessage,
      );
    };
    if (remaining <= 0 || requestSignal.aborted) throw timeout();
    const signal = AbortSignal.any([
      requestSignal,
      AbortSignal.timeout(remaining),
    ]);
    const result = await options.preflightAgentToken(
      token,
      queue,
      signal,
      now,
      purpose,
    );
    if (requestSignal.aborted) throw timeout();
    if (result.status === "rejected") {
      options.log?.("agent-token-preflight", {
        status: result.status,
        message: result.message,
      });
      throw new RequestError(
        result.code === "agent-token-queue-unavailable" ? 503 : 422,
        result.code,
        result.field,
        result.message,
      );
    }
    if (signal.aborted || performance.now() >= deadline) throw timeout();
    if (
      purpose &&
      (result.status !== "verified" ||
        !(purpose === "queue-move"
          ? result.queueMoveReady
          : result.queueRepairReady))
    ) {
      throw new RequestError(
        422,
        "agent-token-queue-scope-required",
        "agentToken",
        "Verify a new token with run_jobs permission for the destination queue only.",
      );
    }
    options.log?.("agent-token-preflight", {
      status: result.status,
      message: result.warnings.join(" "),
    });
    return result;
  }

  async function setupRoute(request: Request, url: URL): Promise<Response> {
    const user = await principal(request);
    require(user, "create-pool");
    if (request.method !== "GET")
      return reply({ error: "method-not-allowed" }, 405);

    const setup = options.setup;
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(poolSaveBudgetMs),
    ]);
    switch (url.pathname) {
      case "/v1/setup/pool-options": {
        const [clusters, registries, regions, podCeiling] = await Promise.all([
          setup?.listClusters?.(signal).catch(() => null) ?? null,
          setup?.listRegistries?.(signal).catch(() => null) ?? null,
          setup?.listRegions?.(signal).catch(() => null) ?? null,
          readPodCeiling(),
        ]);
        return reply({
          ...(!options.organization ? { buildkiteConfigured: false } : {}),
          clusters,
          registries,
          regions,
          podCeiling,
          maxReplicasPerAppPerRegion,
          releaseRegistryId: setup?.releaseRegistryId ?? null,
          canGenerateAgentToken:
            options.writesEnabled && setup?.createQueueAgentToken !== undefined,
        });
      }
      case "/v1/setup/queues": {
        const clusterId = textField(
          Object.fromEntries(url.searchParams),
          "clusterId",
          uuid,
        );
        const queues = await setup
          ?.listQueues?.(clusterId, signal)
          .catch(() => null);
        return queues
          ? reply({ queues })
          : reply({ error: "queue-discovery-unavailable" }, 503);
      }
      case "/v1/setup/image-repositories": {
        const params = Object.fromEntries(url.searchParams);
        const registryId = textField(params, "registryId", setupRegistryId);
        const prefix = params.prefix
          ? textField(params, "prefix", imagePrefixPattern, 100)
          : "";
        const repositories = await setup
          ?.listImageRepositories?.(registryId, prefix, signal)
          .catch(() => null);
        return repositories
          ? reply({ repositories })
          : reply({ error: "image-repositories-unavailable" }, 503);
      }
      case "/v1/setup/image-tags":
      case "/v1/setup/image-digest": {
        const params = Object.fromEntries(url.searchParams);
        const registryId = textField(params, "registryId", setupRegistryId);
        const repository = {
          namespace: textField(params, "namespace", imagePart, 100),
          name: textField(params, "name", imagePart, 100),
        };
        if (url.pathname === "/v1/setup/image-tags") {
          const tags = await setup
            ?.listImageTags?.(registryId, repository, signal)
            .catch(() => null);
          return tags
            ? reply({ tags })
            : reply({ error: "image-tags-unavailable" }, 503);
        }
        const tag = textField(params, "tag", imageTag, 100);
        try {
          const digest = await setup?.resolveImageDigest?.(
            registryId,
            { ...repository, tag },
            signal,
          );
          if (digest && imageDigestPattern.test(digest))
            return reply({ digest, platform: "linux/amd64" });
        } catch (error) {
          if (
            error instanceof ProviderError &&
            (error.kind === "not-found" || error.status === 422)
          ) {
            return reply({ error: "image-digest-unavailable" }, 422);
          }
        }
        return reply({ error: "image-digest-unavailable" }, 503);
      }
      default:
        return reply({ error: "not-found" }, 404);
    }
  }

  // Manual entry remains possible for scoped credentials without region reads.
  // A listed region can be full temporarily. Only reject an unknown ID.
  async function checkRegionChoices(
    regions: ReturnType<typeof poolRegions>,
    request: Request,
    deadline: number,
    saved?: { region: string; additionalRegions?: string[] },
  ) {
    const previous = new Set(
      saved
        ? [saved.region, ...(saved.additionalRegions ?? [])].map((code) =>
            code.toUpperCase(),
          )
        : [],
    );
    const next = [regions.region, ...regions.additionalRegions].filter(
      (code) => !previous.has(code.toUpperCase()),
    );
    if (!next.length || !options.setup?.listRegions) return;
    const remaining = Math.floor(deadline - performance.now());
    if (request.signal.aborted || remaining <= 0)
      throw new RequestError(503, "region-check-timeout");
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(Math.min(remaining, 1500)),
    ]);
    const inventory = await options.setup.listRegions(signal).catch(() => null);
    if (request.signal.aborted || performance.now() >= deadline)
      throw new RequestError(503, "region-check-timeout");
    if (!inventory) return;
    const known = new Set(inventory.map(({ id }) => id.toUpperCase()));
    for (const code of next)
      if (!known.has(code.toUpperCase()))
        throw new RequestError(
          400,
          "invalid-field",
          code === regions.region ? "region" : "additionalRegions",
          "Choose a region listed by Bunny.",
        );
  }

  async function createPoolRoute(request: Request): Promise<Response> {
    const deadline = performance.now() + poolSaveBudgetMs;
    const user = await principal(request);
    require(user, "create-pool");
    const body = await readJson(request);
    rejectMultiAgentSpawn(body);
    const image = object(body.image);
    const poolId = textField(body, "id", poolIdPattern, 63);
    const regions = poolRegions(body);
    const namePattern = textField(body, "namePattern", namePatternChars, 64);
    if (!validNamePattern(namePattern))
      throw new RequestError(400, "invalid-field", "namePattern");
    const route =
      body.routingBackend === undefined
        ? "buildkite"
        : routingBackend(body.routingBackend);
    requireProvider(route);
    let githubRouting;
    if (body.githubRouting !== undefined) {
      const admin = await options.adminGuard?.(user.githubUserId);
      if (!admin) throw new RequestError(403, "forbidden");
      const fields = object(body.githubRouting);
      const changes = routeChanges({ ...fields, poolId, poolRevision: 0 });
      if (
        route === "buildkite" ||
        !changes ||
        typeof fields.revision !== "number" ||
        !Number.isSafeInteger(fields.revision)
      ) {
        throw new RequestError(
          400,
          "invalid-field",
          "githubRouting",
          "Check label sets, priority, allowed repositories and fork policy.",
        );
      }
      githubRouting = {
        guards: [admin, revisionGuard(fields.revision)],
        changes,
      };
    }
    const generate = body.generateAgentToken === true;
    if (route === "github") {
      for (const key of ["clusterId", "queueId", "queueKey", "agentToken"]) {
        if (body[key] != null)
          throw new RequestError(400, "invalid-field", key);
      }
      if (generate)
        throw new RequestError(400, "invalid-field", "generateAgentToken");
    }
    if (
      (body.generateAgentToken !== undefined &&
        typeof body.generateAgentToken !== "boolean") ||
      (generate && body.agentToken !== undefined)
    )
      throw new RequestError(400, "invalid-field", "agentToken");
    const generateToken = options.setup?.createQueueAgentToken;
    if (generate && (!options.writesEnabled || !generateToken))
      throw new RequestError(403, "agent-token-generation-disabled");
    const queue = route === "github" ? null : buildkiteQueue(body);
    const podCeiling =
      Object.hasOwn(body, "runnerResources") ||
      Object.hasOwn(body, "extraContainers") ||
      Object.hasOwn(body, "volumes")
        ? await readPodCeiling()
        : undefined;
    const runnerResources = Object.hasOwn(body, "runnerResources")
      ? parseRunnerResources(body.runnerResources, podCeiling!)
      : undefined;
    const extraContainers = Object.hasOwn(body, "extraContainers")
      ? parseExtraContainers(body.extraContainers)
      : undefined;
    const volumes = Object.hasOwn(body, "volumes")
      ? parseVolumes(body.volumes)
      : undefined;
    if (podCeiling) {
      assertValidPoolLayout(
        {
          ...(runnerResources !== undefined ? { runnerResources } : {}),
          ...(extraContainers !== undefined ? { extraContainers } : {}),
          ...(volumes !== undefined ? { volumes } : {}),
        },
        podCeiling,
      );
    }
    const sealedExtraContainers = extraContainers?.length
      ? await sealExtraContainersForPool(poolId, extraContainers)
      : extraContainers;
    const parsedRemoteBuilder = Object.hasOwn(body, "remoteBuilder")
      ? parseRemoteBuilder(body.remoteBuilder)
      : undefined;
    const sealedRemoteBuilder =
      parsedRemoteBuilder !== undefined
        ? await sealRemoteBuilderForPool(poolId, parsedRemoteBuilder)
        : undefined;
    const adminCeiling = count(body, "adminCeiling", 1, 1_000);
    let scalingJson: string | undefined;
    if (Object.hasOwn(body, "scalingPolicy")) {
      // A new pool's operating maximum starts at its ceiling.
      try {
        scalingJson = JSON.stringify(
          parseScalingPolicy(body.scalingPolicy, adminCeiling),
        );
      } catch (error) {
        if (error instanceof PolicyFieldError)
          throw new RequestError(
            400,
            "invalid-field",
            `scalingPolicy.${error.field}`,
            error.message,
          );
        throw error;
      }
    }
    await checkRegionChoices(regions, request, deadline);
    const agentToken =
      !queue || generate
        ? undefined
        : textField(body, "agentToken", printable, 512);
    let agentTokenPreflight: AgentTokenPreflight | undefined;
    const encryptedAgentToken = !queue
      ? null
      : agentToken === undefined
        ? async () => {
            const { clusterId, queueId } = queue;
            const signal = await verifyQueueKey(
              queue,
              deadline,
              request.signal,
            );

            try {
              const token = await generateToken!(
                clusterId,
                queueId,
                `MagicKites pool ${poolId}`,
                signal,
              );
              const encrypted = await options.secrets.seal(poolId, token);
              if (signal.aborted || performance.now() >= deadline)
                throw new UnconfirmedPoolTokenWrite();
              return encrypted;
            } catch (error) {
              if (
                error instanceof ProviderWriteError &&
                !error.details.uncertain
              ) {
                throw new RequestError(422, "agent-token-creation-refused");
              }
              throw new UnconfirmedPoolTokenWrite();
            }
          }
        : await options.secrets.seal(poolId, agentToken);

    const desiredVersion = textField(image, "tag", imageTag);

    let created: Awaited<ReturnType<typeof createPool>>;
    try {
      created = await createPool(
        options.store,
        {
          poolId,
          routingBackend: route,
          encryptedAgentToken,
          ...(githubRouting !== undefined ? { githubRouting } : {}),
          orgSlug: queue ? options.organization : null,
          clusterId: queue?.clusterId ?? null,
          queueId: queue?.queueId ?? null,
          queueKey: queue?.queueKey ?? null,
          ...regions,
          registryId: textField(body, "registryId", printable),
          namePattern,
          desiredVersion,
          image: {
            namespace: textField(image, "namespace", imagePart),
            name: textField(image, "name", imagePart),
            digest: textField(image, "digest", imageDigestPattern, 71),
          },
          adminCeiling,
          ...(runnerResources !== undefined ? { runnerResources } : {}),
          ...(sealedExtraContainers !== undefined
            ? { extraContainers: sealedExtraContainers }
            : {}),
          ...(volumes !== undefined ? { volumes } : {}),
          ...(sealedRemoteBuilder
            ? { remoteBuilder: sealedRemoteBuilder }
            : {}),
          ...(scalingJson !== undefined ? { scalingJson } : {}),
          actorId: String(user.githubUserId),
          now: now(),
          namePrefix: namePrefix(namePattern),
        },
        async () => {
          await Promise.all([
            verifyNamePattern(namePattern, deadline, request.signal),
            !queue || agentToken === undefined
              ? undefined
              : verifyPastedAgentToken(
                  agentToken,
                  queue,
                  deadline,
                  request.signal,
                ).then((result) => {
                  agentTokenPreflight = result;
                }),
          ]);
        },
      );
    } catch (error) {
      if (githubRouting && error instanceof GuardFailedError) {
        if (error.guard === "github-route-repositories")
          throw new RequestError(
            400,
            "invalid-field",
            "githubRouting",
            "Select known repositories.",
          );
        if (error.guard === "access-revision") {
          throw new RequestError(
            409,
            "revision-conflict",
            undefined,
            "Access changed. Refresh and try again.",
          );
        }
        if (error.guard === "github-revision") {
          throw new RequestError(
            409,
            "revision-conflict",
            "githubRouting",
            "GitHub settings changed. Reopen New pool and try again.",
          );
        }
      }
      if (error instanceof UnconfirmedPoolTokenWrite)
        throw new RequestError(503, "agent-token-creation-unconfirmed");
      throw error;
    }
    switch (created) {
      case "created":
        return reply(
          {
            poolId,
            revision: 0,
            scalingPolicy: scalingJson === undefined ? "missing" : "saved",
            agentTokenPreflight,
          },
          201,
        );
      case "exists":
        return reply({ error: "pool-exists" }, 409);
      case "pool-creation-in-progress":
        return reply({ error: created }, 409);
      case "queue-in-use":
        throw new RequestError(
          422,
          created,
          "queueId",
          "Queue scaling requires a dedicated queue. Choose a different queue.",
        );
      case "prefix-overlap":
        // Two pools whose name prefixes overlap could plan the same app name.
        return reply(
          { error: "name-pattern-overlaps", field: "namePattern" },
          409,
        );
    }
  }

  async function fleetPolicyRoute(request: Request): Promise<Response> {
    const user = await principal(request);
    if (request.method === "GET") {
      require(user, "view-policy");
      const refresh =
        new URL(request.url).searchParams.get("checkPermissions") === "1";
      const [capacity, bunnyPermissions] = await Promise.all([
        readFleetCapacity(options.store),
        options.readBunnyPermissions
          ? options
              .readBunnyPermissions({
                refresh,
                signal: AbortSignal.any([
                  request.signal,
                  AbortSignal.timeout(poolSaveBudgetMs),
                ]),
              })
              .catch(() => null)
          : Promise.resolve(undefined),
      ]);
      const domains = options.grants.allows(user, "set-application-quota", {
        kind: "installation",
      })
        ? options.domains
        : undefined;
      return reply({ ...capacity, bunnyPermissions, domains });
    }
    require(user, "set-application-quota");
    require(user, "set-capacity-ceiling");
    const body = await readJson(request);
    const revision = await setFleetCapacity(options.store, {
      applicationQuota: count(body, "applicationQuota", 0, 100_000),
      fleetCeiling: count(body, "fleetCeiling", 0, 100_000),
      expectedRevision: count(body, "revision", 0, Number.MAX_SAFE_INTEGER - 1),
      actorId: String(user.githubUserId),
      now: now(),
    });
    if (revision === null)
      return reply(
        {
          error: "revision-conflict",
          ...(await readFleetCapacity(options.store)),
        },
        409,
      );
    options.onFleetCapacityChanged?.();
    return reply({ revision });
  }

  async function poolConfigurationRoute(
    request: Request,
    poolId: string,
  ): Promise<Response> {
    const deadline = performance.now() + poolSaveBudgetMs;
    const user = await principal(request);
    if (!options.grants.allows(user, "view-status", { kind: "pool", poolId }))
      throw new RequestError(404, "not-found");
    if (request.method === "GET") {
      const configuration = await readPoolConfiguration(options.store, poolId);
      return configuration
        ? reply({
            configuration,
            podCeiling: await readPodCeiling(),
            maxReplicasPerAppPerRegion,
            rollout: await readConfigurationRollout(options.store, poolId),
          })
        : reply({ error: "not-found" }, 404);
    }
    if (request.method !== "PUT")
      throw new RequestError(405, "method-not-allowed");
    const body = await readJson(request);
    rejectMultiAgentSpawn(body);
    const revision = count(body, "revision", 0, Number.MAX_SAFE_INTEGER - 1);
    const change: Parameters<typeof setPoolConfiguration>[1] = {
      poolId,
      revision,
      actor: String(user.githubUserId),
      now: now(),
    };
    if (Object.hasOwn(body, "namePattern")) {
      require(user, "set-runner-name-pattern", poolId);
      const pattern = textField(body, "namePattern", namePatternChars, 64);
      if (!validNamePattern(pattern))
        throw new RequestError(400, "invalid-field", "namePattern");
      change.name = { pattern, prefix: namePrefix(pattern) };
    }
    let loadedConfiguration:
      Awaited<ReturnType<typeof readPoolConfiguration>> | undefined;
    if (
      Object.hasOwn(body, "region") ||
      Object.hasOwn(body, "additionalRegions")
    ) {
      require(user, "set-pool-region", poolId);
      loadedConfiguration = await readPoolConfiguration(options.store, poolId);
      if (!loadedConfiguration) throw new RequestError(404, "not-found");
      if (loadedConfiguration.revision !== revision)
        throw new RequestError(409, "revision-conflict");
      const regions = poolRegions(body, loadedConfiguration);
      await checkRegionChoices(regions, request, deadline, loadedConfiguration);
      if (Object.hasOwn(body, "region")) change.region = regions.region;
      if (Object.hasOwn(body, "additionalRegions"))
        change.additionalRegions = regions.additionalRegions;
    }
    if (Object.hasOwn(body, "routingBackend")) {
      require(user, "change-pool-queue", poolId);
      require(user, "change-agent-token", poolId);
      change.routingBackend = routingBackend(body.routingBackend);
    }
    if (Object.hasOwn(body, "queue")) {
      require(user, "change-pool-queue", poolId);
      change.queue = buildkiteQueue(object(body.queue));
    }
    if (Object.hasOwn(body, "rollQueue") && typeof body.rollQueue !== "boolean")
      throw new RequestError(400, "invalid-field", "rollQueue");
    if (body.rollQueue === true) {
      require(user, "change-pool-queue", poolId);
      require(user, "change-agent-token", poolId);
      if (!change.queue)
        throw new RequestError(
          400,
          "invalid-field",
          "queue",
          "Select a different Buildkite queue.",
        );
      change.rollQueue = true;
    }
    const editsLayout =
      Object.hasOwn(body, "runnerResources") ||
      Object.hasOwn(body, "extraContainers") ||
      Object.hasOwn(body, "volumes");
    if (editsLayout) {
      require(user, "set-runner-resources", poolId);
      const saved =
        loadedConfiguration ??
        (await readPoolConfiguration(options.store, poolId));
      if (!saved) throw new RequestError(404, "not-found");
      if (saved.revision !== revision)
        throw new RequestError(409, "revision-conflict");
      loadedConfiguration = saved;
      const podCeiling = await readPodCeiling();
      // Never skip validation for unchanged saved values: close the grandfather gap.
      if (Object.hasOwn(body, "runnerResources")) {
        change.runnerResources = parseRunnerResources(
          body.runnerResources,
          podCeiling,
        );
      }
      if (Object.hasOwn(body, "extraContainers")) {
        change.extraContainers = parseExtraContainers(body.extraContainers);
      }
      if (Object.hasOwn(body, "volumes")) {
        change.volumes = parseVolumes(body.volumes);
      }
      const layoutRunnerResources =
        change.runnerResources ?? saved.runnerResources;
      const layoutExtraContainers =
        change.extraContainers ?? saved.extraContainers;
      const layoutVolumes = change.volumes ?? saved.volumes;
      assertValidPoolLayout(
        {
          ...(layoutRunnerResources !== undefined
            ? { runnerResources: layoutRunnerResources }
            : {}),
          ...(layoutExtraContainers !== undefined
            ? { extraContainers: layoutExtraContainers }
            : {}),
          ...(layoutVolumes !== undefined ? { volumes: layoutVolumes } : {}),
        },
        podCeiling,
      );
      if (change.extraContainers !== undefined) {
        const existingStored = await readStoredExtraContainers(
          options.store,
          poolId,
        );
        change.extraContainers = await sealExtraContainersForPool(
          poolId,
          change.extraContainers,
          existingStored,
        );
      }
    }
    if (Object.hasOwn(body, "remoteBuilder")) {
      require(user, "set-runner-resources", poolId);
      const parsed = parseRemoteBuilder(body.remoteBuilder);
      const current =
        loadedConfiguration ??
        (await readPoolConfiguration(options.store, poolId));
      if (!current) throw new RequestError(404, "not-found");
      if (current.revision !== revision)
        throw new RequestError(409, "revision-conflict");
      loadedConfiguration = current;
      if (parsed === null) {
        change.remoteBuilder = null;
      } else {
        const existingStored = await readStoredRemoteBuilder(
          options.store,
          poolId,
        );
        change.remoteBuilder = await sealRemoteBuilderForPool(
          poolId,
          parsed,
          existingStored,
        );
      }
    }
    let agentTokenPreflight: AgentTokenPreflight | undefined;
    const updatesToken = change.queue || Object.hasOwn(body, "agentToken");
    if (change.routingBackend || updatesToken) {
      require(user, "change-agent-token", poolId);
      const current =
        loadedConfiguration ??
        (await readPoolConfiguration(options.store, poolId));
      if (!current) throw new RequestError(404, "not-found");
      if (current.revision !== revision)
        throw new RequestError(409, "revision-conflict");
      const route = change.routingBackend ?? current.routingBackend;
      requireProvider(route);
      if (
        current.previousQueue &&
        (change.rollQueue || change.queue || change.routingBackend)
      ) {
        throw new RequestError(
          409,
          "queue-change-active",
          undefined,
          "Wait for the previous queue change to finish before changing routing again.",
        );
      }
      if (change.rollQueue) {
        const next = change.queue;
        if (
          !next ||
          current.routingBackend !== "buildkite" ||
          route !== "buildkite" ||
          !current.clusterId ||
          !current.queueId ||
          !current.queueKey ||
          current.clusterId.toLowerCase() !== next.clusterId.toLowerCase() ||
          current.queueId.toLowerCase() === next.queueId.toLowerCase() ||
          current.queueKey.toLowerCase() === next.queueKey.toLowerCase()
        ) {
          throw new RequestError(
            400,
            "invalid-field",
            "queue",
            "A live move needs a different Buildkite queue ID and key in the same cluster. For other changes, stop the pool and let current actions finish.",
          );
        }
        if (!options.writesEnabled)
          throw new RequestError(
            403,
            "writes-disabled",
            undefined,
            "Enable provider writes before moving live runners.",
          );
        const missing = missingPilotGates(options.verified);
        if (missing.length)
          return reply(
            {
              error: "retirement-not-verified",
              missing,
              message:
                "Complete the runner retirement checks before moving live runners.",
            },
            409,
          );
      }
      if (route === "github") {
        if (updatesToken)
          throw new RequestError(
            400,
            "invalid-field",
            change.queue ? "queue" : "agentToken",
          );
      } else if (updatesToken || current.routingBackend === "github") {
        if (current.routingBackend === "github") {
          if (!change.queue)
            throw new RequestError(400, "invalid-field", "queue");
          change.orgSlug = options.organization;
        }
        if (body.confirmedQueueToken !== true)
          throw new RequestError(
            400,
            "confirm-token-scope",
            "confirmedQueueToken",
          );
        const token = textField(body, "agentToken", printable, 512);
        const queue = change.queue ?? {
          clusterId: current.clusterId!,
          queueId: current.queueId!,
          queueKey: current.queueKey!,
        };
        // Preflight reads the destination by ID and checks its key. The original route
        // must still resolve as saved, too, before the old runners can be drained.
        if (change.rollQueue)
          await verifyQueueKey(
            buildkiteQueue(current),
            deadline,
            request.signal,
            true,
          );
        agentTokenPreflight = await verifyPastedAgentToken(
          token,
          queue,
          deadline,
          request.signal,
          change.rollQueue
            ? "queue-move"
            : current.previousQueue
              ? "queue-repair"
              : undefined,
        );
        change.token = await options.secrets.seal(poolId, token);
        if (performance.now() >= deadline || request.signal.aborted) {
          const message =
            "The pool save expired after the Buildkite agent token preflight. Try again.";
          options.log?.("agent-token-preflight", {
            status: "rejected",
            message,
          });
          throw new RequestError(
            503,
            "agent-token-preflight-timeout",
            "agentToken",
            message,
          );
        }
      }
    }
    if (
      !change.name &&
      !change.region &&
      change.additionalRegions === undefined &&
      !change.token &&
      !change.routingBackend &&
      !change.runnerResources &&
      change.extraContainers === undefined &&
      change.volumes === undefined &&
      change.remoteBuilder === undefined
    ) {
      throw new RequestError(400, "empty-configuration-change");
    }
    const result = await setPoolConfiguration(
      options.store,
      change,
      (pattern) => verifyNamePattern(pattern, deadline, request.signal),
    );
    if (result === "saved") {
      const [configuration, podCeiling, rollout] = await Promise.all([
        readPoolConfiguration(options.store, poolId),
        readPodCeiling(),
        readConfigurationRollout(options.store, poolId),
      ]);
      return reply({
        configuration,
        podCeiling,
        maxReplicasPerAppPerRegion,
        rollout,
        agentTokenPreflight,
      });
    }
    if (result === "queue-change-capacity")
      throw new RequestError(
        409,
        result,
        undefined,
        "Leave room for one more Bunny app and all runners in the largest app. Check Maximum runners, Maximum runners right now, Fleet maximum runners and the Bunny application quota.",
      );
    if (change.rollQueue && result === "pool-not-empty")
      throw new RequestError(
        409,
        result,
        undefined,
        "A live move needs a running pool with a pinned image, capacity, a scaling policy and all runners ready on the current setup. Reload setup or wait for updates to finish.",
      );
    if (change.rollQueue && result === "operation-active")
      throw new RequestError(
        409,
        result,
        undefined,
        "Finish pending pool actions before moving live runners.",
      );
    if (result === "queue-in-use") {
      throw new RequestError(
        422,
        result,
        "queueId",
        change.rollQueue
          ? "A live move needs exclusive use of both Buildkite queues. Check the original and destination queues."
          : "Queue scaling requires a dedicated queue. Choose a different queue.",
      );
    }
    return reply({ error: result }, result === "not-found" ? 404 : 409);
  }

  async function fleetOperationsRoute(request: Request): Promise<Response> {
    if (request.method !== "POST")
      throw new RequestError(405, "method-not-allowed");
    const user = await principal(request);
    const body = await readJson(request);
    const action = body.action;
    if (action !== "pause" && action !== "stop" && action !== "force-stop")
      throw new RequestError(400, "invalid-field", "action");
    // Force stop all runners is a fleet stop that ends running jobs, so it needs the same Admin grant.
    require(user, action === "pause" ? "pause-fleet" : "stop-fleet");
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    if (action !== "pause") {
      const missing = missingPilotGates(options.verified);
      if (missing.length)
        return reply({ error: "retirement-not-verified", missing }, 409);
    }
    if (
      !Array.isArray(body.pools) ||
      body.pools.length < 1 ||
      body.pools.length > 50
    ) {
      throw new RequestError(400, "invalid-field", "pools");
    }
    const expected = new Map<
      string,
      { revision: number; runnerDigest: string }
    >();
    for (const entry of body.pools) {
      const item = object(entry);
      const id = textField(item, "id", poolIdPattern, 63);
      if (expected.has(id))
        throw new RequestError(400, "invalid-field", "pools");
      expected.set(id, {
        revision: count(item, "revision", 0, Number.MAX_SAFE_INTEGER - 1),
        runnerDigest: textField(item, "runnerDigest", runnerDigestPattern, 64),
      });
    }
    const pools = await options.store.listPools("*");
    if (pools.length !== expected.size)
      return reply({ error: "fleet-changed" }, 409);
    const matches = await Promise.all(
      pools.map(async ({ poolId, revision, runners }) => {
        const preview = expected.get(poolId);
        return (
          preview?.revision === revision &&
          preview.runnerDigest ===
            (await runnerSetDigest(runners.map(({ runnerId }) => runnerId)))
        );
      }),
    );
    if (matches.some((match) => !match)) {
      return reply({ error: "fleet-changed" }, 409);
    }
    if (
      action === "pause" &&
      pools.reduce((total, pool) => total + pool.runners.length, 0) > 100
    ) {
      throw new RequestError(422, "fleet-too-large");
    }
    const result = await applyFleetMaintenance(
      options.store,
      action,
      pools,
      String(user.githubUserId),
      now(),
    );
    if (result !== "saved") return reply({ error: result }, 409);
    if (action === "pause") options.onSubmitted?.();
    else options.onFleetStopped?.();
    return reply({ action, pools: pools.length }, 202);
  }

  async function submitRoute(
    request: Request,
    poolId: string,
  ): Promise<Response> {
    const user = await principal(request);
    const key = request.headers.get("Idempotency-Key");
    if (!key || !idempotencyKeyPattern.test(key))
      throw new RequestError(400, "invalid-idempotency-key");
    const body = await readJson(request);
    const action = parseAction(body);
    const expectedRevision = count(
      body,
      "revision",
      0,
      Number.MAX_SAFE_INTEGER - 1,
    );
    require(user, action.action, poolId);
    // Staged writes reject every mutation, an Admin's included.
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    const { action: kind, ...target } = action;
    const requestHash = sha256(
      JSON.stringify([kind, target, user.githubUserId]),
    );
    // An authorized replay returns its original operation before today's limits apply.
    const prior = await findOperationByKey(options.store, poolId, key);
    if (prior) {
      return prior.requestHash === requestHash
        ? reply({ operationId: prior.id, replayed: true }, 202)
        : reply(
            {
              error: "conflict-request_key",
              status: "conflict",
              reason: "request_key",
            },
            409,
          );
    }
    let retires =
      action.action === "retire-runner" || action.action === "replace-runner";
    if (action.action === "scale") {
      const capacity = await readPoolCapacity(options.store, poolId);
      const maximum = Math.min(
        capacity.ceiling ?? 0,
        capacity.operatingMaximum ?? capacity.ceiling ?? 0,
      );
      // A request above the pool's limits is refused, never clamped.
      if (action.runners > maximum)
        throw new RequestError(422, "exceeds-operating-maximum", "runners");
      retires = action.runners < capacity.occupied;
    }
    // Retirement deletes apps, so it stays unavailable until the operator records every retirement pilot check.
    const missing = retires ? missingPilotGates(options.verified) : [];
    if (missing.length)
      return reply({ error: "retirement-not-verified", missing }, 409);

    const runnerId = "runnerId" in action ? action.runnerId : undefined;
    if (
      action.action === "retire-runner" &&
      action.removeFailedQueueSuccessor
    ) {
      const [pool] = await options.store.listPools([poolId]);
      if (
        pool?.routingBackend !== "buildkite" ||
        !pool.runners.some(
          (runner) =>
            runner.runnerId === runnerId && runner.failedQueueSuccessor,
        )
      )
        return reply({ error: "runner-not-ready" }, 409);
    }
    // Retry update is a confirmed replacement. A stale release still requires upgrade verification.
    if (action.action === "replace-runner" && !action.force) {
      const { rollouts } = await readPoolReleaseRollouts(options.store, [
        poolId,
      ]);
      if (
        rollouts
          .get(poolId)
          ?.runners.some(
            (runner) => runner.runnerId === runnerId && runner.release,
          )
      )
        Object.assign(target, { upgrade: true, retireFirst: true });
    }
    const result = await options.store.submitOperation({
      poolId,
      ...(runnerId !== undefined ? { runnerId } : {}),
      requestKey: key,
      requestHash,
      expectedRevision,
      kind,
      affectsCapacity:
        kind === "scale" ||
        kind === "replace-runner" ||
        kind === "retire-runner",
      targetJson: JSON.stringify(target),
      initiatorType: "github",
      initiatorId: String(user.githubUserId),
      reason: "api",
      policyRevision: expectedRevision,
      deadline:
        now() +
        (kind === "pause-agent" || kind === "resume-agent"
          ? hour / 4
          : 6 * hour),
    });
    switch (result.status) {
      case "accepted":
        options.onSubmitted?.();
        return reply(
          { operationId: result.operationId, replayed: result.replayed },
          202,
        );
      case "conflict":
        return reply({ error: `conflict-${result.reason}`, ...result }, 409);
      case "not_found":
        return reply({ error: "not-found", resource: result.resource }, 404);
      case "lease_lost":
        // Only fenced control-loop submissions report this; a route never passes a fence.
        return reply({ error: "operations-unavailable" }, 503);
    }
  }

  async function operationRoute(
    request: Request,
    operationId: string,
  ): Promise<Response> {
    const user = await principal(request);
    const view = await readOperationView(options.store, operationId);
    // Resolve the owning pool first; an operation outside the grant is not found.
    if (
      !view ||
      !options.grants.allows(user, "view-status", {
        kind: "pool",
        poolId: view.poolId,
      })
    ) {
      return reply({ error: "not-found" }, 404);
    }
    return reply({ operation: view });
  }

  /** Run a release upgrade's failed smoke check again on the successor it already created. */
  async function retrySmokeRoute(
    request: Request,
    operationId: string,
  ): Promise<Response> {
    const user = await principal(request);
    const operation = await readOperationRecord(options.store, operationId);
    if (
      !operation ||
      !options.grants.allows(user, "view-status", {
        kind: "pool",
        poolId: operation.poolId,
      })
    ) {
      return reply({ error: "not-found" }, 404);
    }
    require(user, "replace-runner", operation.poolId);
    if (!options.writesEnabled) throw new RequestError(403, "writes-disabled");
    // The engine sends the new build for the upgrade's initiator, so never accept a retry it would withhold.
    if (!(await options.operationAuthorized(operation)))
      return reply({ error: "smoke-retry-initiator-unauthorized" }, 409);
    if (
      !(await retryUpgradeSmoke(
        options.store,
        operationId,
        String(user.githubUserId),
        now(),
      ))
    )
      return reply({ error: "smoke-retry-unavailable" }, 409);
    options.onSubmitted?.();
    return reply({ operationId }, 202);
  }

  async function planPoolRoute(request: Request): Promise<Response> {
    if (request.method !== "POST")
      throw new RequestError(405, "method-not-allowed");
    const user = await principal(request);
    if (!options.grants.summarize(user))
      throw new RequestError(403, "forbidden");
    const body = await readJson(request);
    const runnerCount = count(body, "runnerCount", 0, maxRunnerSlot);
    const route =
      body.routingBackend === undefined
        ? "buildkite"
        : routingBackend(body.routingBackend);
    let presetId: RunnerPresetId | undefined;
    if (
      Object.hasOwn(body, "presetId") &&
      body.presetId !== undefined &&
      body.presetId !== null
    ) {
      if (typeof body.presetId !== "string")
        throw new RequestError(400, "invalid-field", "presetId");
      presetId = body.presetId as RunnerPresetId;
    }
    let cpuMillis: number | undefined;
    if (
      Object.hasOwn(body, "cpuMillis") &&
      body.cpuMillis !== undefined &&
      body.cpuMillis !== null
    ) {
      if (typeof body.cpuMillis !== "number")
        throw new RequestError(400, "invalid-field", "cpuMillis");
      cpuMillis = body.cpuMillis;
    }
    let cpuCores: number | undefined;
    if (
      Object.hasOwn(body, "cpuCores") &&
      body.cpuCores !== undefined &&
      body.cpuCores !== null
    ) {
      if (typeof body.cpuCores !== "number")
        throw new RequestError(400, "invalid-field", "cpuCores");
      cpuCores = body.cpuCores;
    }
    let memoryMiB: number | undefined;
    if (
      Object.hasOwn(body, "memoryMiB") &&
      body.memoryMiB !== undefined &&
      body.memoryMiB !== null
    ) {
      if (typeof body.memoryMiB !== "number")
        throw new RequestError(400, "invalid-field", "memoryMiB");
      memoryMiB = body.memoryMiB;
    }
    let maxRunnersPerPod: number | undefined;
    if (
      Object.hasOwn(body, "maxRunnersPerPod") &&
      body.maxRunnersPerPod !== undefined &&
      body.maxRunnersPerPod !== null
    ) {
      maxRunnersPerPod = count(body, "maxRunnersPerPod", 1, maxRunnerSlot);
    }
    let region: string | undefined;
    if (
      Object.hasOwn(body, "region") &&
      body.region !== undefined &&
      body.region !== null &&
      body.region !== ""
    ) {
      region = textField(body, "region", regionPattern, 32);
    }
    let extraContainers: RunnerPackingSidecar[] | undefined;
    if (
      Object.hasOwn(body, "extraContainers") &&
      body.extraContainers !== undefined &&
      body.extraContainers !== null
    ) {
      if (!Array.isArray(body.extraContainers))
        throw new RequestError(400, "invalid-field", "extraContainers");
      extraContainers = body.extraContainers.map((raw, index) => {
        const item = object(raw);
        if (typeof item.cpuMillis !== "number")
          throw new RequestError(
            400,
            "invalid-field",
            `extraContainers[${index}].cpuMillis`,
          );
        if (typeof item.memoryMiB !== "number")
          throw new RequestError(
            400,
            "invalid-field",
            `extraContainers[${index}].memoryMiB`,
          );
        const name =
          typeof item.name === "string" ? item.name.trim() : undefined;
        return {
          ...(name ? { name } : {}),
          cpuMillis: item.cpuMillis,
          memoryMiB: item.memoryMiB,
        };
      });
    }
    let podHeadroom: PodPackingHeadroom | undefined;
    if (
      Object.hasOwn(body, "podHeadroom") &&
      body.podHeadroom !== undefined &&
      body.podHeadroom !== null
    ) {
      const hr = object(body.podHeadroom);
      if (hr.cpuMillis !== undefined && typeof hr.cpuMillis !== "number") {
        throw new RequestError(400, "invalid-field", "podHeadroom.cpuMillis");
      }
      if (hr.memoryMiB !== undefined && typeof hr.memoryMiB !== "number") {
        throw new RequestError(400, "invalid-field", "podHeadroom.memoryMiB");
      }
      podHeadroom = {
        ...(hr.cpuMillis !== undefined ? { cpuMillis: hr.cpuMillis } : {}),
        ...(hr.memoryMiB !== undefined ? { memoryMiB: hr.memoryMiB } : {}),
      };
    }

    const podCeiling = await readPodCeiling();
    const limits = podPackingLimitsFromCeiling(
      podCeiling,
      maxReplicasPerAppPerRegion,
    );
    const plan = planRunnerPacking({
      routingBackend: route,
      runnerCount,
      ...(presetId !== undefined ? { presetId } : {}),
      ...(cpuMillis !== undefined ? { cpuMillis } : {}),
      ...(cpuCores !== undefined ? { cpuCores } : {}),
      ...(memoryMiB !== undefined ? { memoryMiB } : {}),
      ...(extraContainers !== undefined ? { extraContainers } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(maxRunnersPerPod !== undefined ? { maxRunnersPerPod } : {}),
      ...(podHeadroom !== undefined ? { podHeadroom } : {}),
      limits,
    });
    if (!plan.ok) {
      const status = plan.code === "size-exceeds-pod-limit" ? 422 : 400;
      return reply(
        {
          error: plan.code,
          message: plan.message,
          ...(plan.detail ? { detail: plan.detail } : {}),
        },
        status,
      );
    }
    return reply({ plan, podCeiling });
  }

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    try {
      if (pathname.startsWith("/v1/setup/"))
        return await setupRoute(request, url);
      if (pathname === "/v1/pools/plan") return await planPoolRoute(request);
      if (pathname === "/v1/pools") {
        if (request.method === "POST") return await createPoolRoute(request);
        return reply({ error: "not-found" }, 404);
      }
      if (pathname === "/v1/fleet/operations")
        return await fleetOperationsRoute(request);
      if (pathname === "/v1/policies/fleet") {
        if (request.method === "GET" || request.method === "PUT")
          return await fleetPolicyRoute(request);
        return reply({ error: "method-not-allowed" }, 405);
      }
      if (pathname.startsWith("/v1/pools/")) {
        const configuration = poolConfigurationPath.exec(pathname);
        if (configuration)
          return await poolConfigurationRoute(request, configuration[1]!);
        const power = poolPowerPath.exec(pathname);
        if (power) return await poolPowerRoute(request, power[1]!);
        const submit = poolOperationsPath.exec(pathname);
        if (submit) {
          if (request.method === "POST")
            return await submitRoute(request, submit[1]!);
          return reply({ error: "method-not-allowed" }, 405);
        }
        const pool = poolPath.exec(pathname);
        if (pool && request.method === "DELETE")
          return await deletePoolRoute(request, pool[1]!);
        return reply({ error: "not-found" }, 404);
      }
      if (pathname.startsWith("/v1/operations/")) {
        const operation = operationPath.exec(pathname);
        if (operation) {
          if (request.method === "GET")
            return await operationRoute(request, operation[1]!);
          return reply({ error: "method-not-allowed" }, 405);
        }
        const [, retryId] = smokeRetryPath.exec(pathname) ?? [];
        if (retryId) {
          if (request.method === "POST")
            return await retrySmokeRoute(request, retryId);
          return reply({ error: "method-not-allowed" }, 405);
        }
      }
      return reply({ error: "not-found" }, 404);
    } catch (error) {
      if (error instanceof RequestError) {
        return reply(
          { error: error.code, field: error.field, message: error.detail },
          error.status,
        );
      }
      return reply({ error: "operations-unavailable" }, 503);
    }
  };
}
