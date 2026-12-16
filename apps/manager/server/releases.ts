import type { AuthenticatedPrincipal } from "../auth/github.ts";
import { allowedPools, type GitHubGrants } from "../auth/grants.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import {
  applyPoolRelease,
  readPoolReleases,
  readPoolReleaseWithReplacement,
  type PoolRelease,
} from "../../../packages/control/store/releases.ts";
import {
  variantPinOverrides,
  type RunnerImageVariantMap,
  type VariantPinOverrides,
} from "../../../packages/control/store/runner-resources.ts";
import {
  digestPattern,
  versionPattern,
} from "../../../packages/providers/release-manifest.ts";
import {
  ReleaseCheckError,
  type PublishedRelease,
  type ReleaseChannel,
} from "../../../packages/providers/releases.ts";

/** How often the manager looks for a new release. */
const checkIntervalMs = 6 * 60 * 60_000;
const numericIdentifier = /^\d+$/;
const poolReleasePath = /^\/v1\/pools\/([a-z0-9][a-z0-9-]{0,62})\/release$/;

export interface ReleaseSource {
  latest(channel: ReleaseChannel): Promise<PublishedRelease>;
}

export interface ReleaseCheck {
  release: PublishedRelease | null;
  /** When the last check finished, successful or not. */
  checkedAt: number | null;
  /** Why the last check failed; the last good release stays shown. */
  error: ReleaseCheckError["kind"] | null;
}

/**
 * Looks for the newest published release on start and every six hours, and
 * keeps the answer for the Releases view. A failed check keeps the release
 * it last found. The check reads public release data only.
 */
export class ReleaseWatcher {
  readonly #source: ReleaseSource;
  readonly #channel: ReleaseChannel;
  readonly #now: () => number;
  readonly #intervalMs: number;
  readonly #log?:
    | ((event: string, detail?: Record<string, string | number>) => void)
    | undefined;
  #state: ReleaseCheck = { release: null, checkedAt: null, error: null };
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: Promise<void> | null = null;
  #started = false;
  #runId = 0;

  constructor(options: {
    source: ReleaseSource;
    channel: ReleaseChannel;
    now?: () => number;
    intervalMs?: number;
    log?: (event: string, detail?: Record<string, string | number>) => void;
  }) {
    this.#source = options.source;
    this.#channel = options.channel;
    this.#now = options.now ?? Date.now;
    this.#intervalMs = options.intervalMs ?? checkIntervalMs;
    this.#log = options.log;
  }

  get state(): ReleaseCheck {
    return this.#state;
  }

  /** One check now. Concurrent callers share it. */
  check(): Promise<void> {
    this.#running ??= (async () => {
      try {
        const release = await this.#source.latest(this.#channel);
        this.#state = { release, checkedAt: this.#now(), error: null };
      } catch (error) {
        const kind =
          error instanceof ReleaseCheckError ? error.kind : "unavailable";
        this.#state = { ...this.#state, checkedAt: this.#now(), error: kind };
        this.#log?.("release-check-failed", { reason: kind });
      } finally {
        this.#running = null;
      }
    })();
    return this.#running;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    const runId = ++this.#runId;
    const tick = () => {
      void this.check().finally(() => {
        if (this.#started && this.#runId === runId) {
          this.#timer = setTimeout(tick, this.#intervalMs);
        }
      });
    };
    tick();
  }

  /** Stops further checks. A check in flight is left to finish on its own; nothing waits on it. */
  stop(): void {
    this.#started = false;
    this.#runId++;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}

function identifiers(version: string): { core: number[]; pre: string[] } {
  const buildIdx = version.indexOf("+");
  const withoutBuild = buildIdx === -1 ? version : version.slice(0, buildIdx);
  const dashIdx = withoutBuild.indexOf("-");
  const main = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx);
  const pre = dashIdx === -1 ? "" : withoutBuild.slice(dashIdx + 1);
  return { core: main.split(".").map(Number), pre: pre ? pre.split(".") : [] };
}

/** SemVer precedence: negative when a is older than b, zero when equal, positive when newer. Build metadata is ignored. */
export function compareVersions(a: string, b: string): number {
  const x = identifiers(a);
  const y = identifiers(b);
  for (let index = 0; index < 3; index++) {
    if (x.core[index] !== y.core[index]) return x.core[index]! - y.core[index]!;
  }
  // A release outranks its prereleases.
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let index = 0; index < Math.max(x.pre.length, y.pre.length); index++) {
    const p = x.pre[index];
    const q = y.pre[index];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = numericIdentifier.test(p);
    const qn = numericIdentifier.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export interface ReleaseRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  watcher: Pick<ReleaseWatcher, "state">;
  /** The manager image's own release. */
  managerRelease: string;
  /**
   * The Bunny registry ID that pulls the project's published images. Only pools using this
   * registry are offered a published release.
   */
  releaseRegistryId?: string;
  runnerImageVariants?: RunnerImageVariantMap;
  upgradeSmoke?: { matchesCluster(clusterId: string): Promise<boolean> };
  now?: () => number;
  /** Called after an accepted change, so the control loop starts replacing runners at once. */
  onChanged?: () => void;
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly field?: string,
  ) {
    super(code);
  }
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json")
  )
    throw new RequestError(415, "json-required");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new RequestError(400, "invalid-body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new RequestError(400, "invalid-body");
  return body as Record<string, unknown>;
}

/**
 * A release's runner image can replace a pool's only when the pool pulls that same repository: through the
 * registry the operator named for the project's images, with the same repository path.
 */
function sameImage(
  pool: PoolRelease,
  release: PublishedRelease,
  registryId: string | undefined,
): boolean {
  return (
    registryId !== undefined &&
    pool.registryId === registryId &&
    pool.image !== null &&
    release.manifest.repository.endsWith(`/${pool.image}`)
  );
}

function presentPool(
  pool: PoolRelease,
  latest: PublishedRelease | null,
  registryId: string | undefined,
  variantPins?: VariantPinOverrides,
) {
  // Pools pinned via a per-variant digest or explicit tag in BK_BUNNY_VARIANT_IMAGES_JSON stay
  // on that override until the env var is updated, so automatic base-image upgrades are not offered.
  const variantOverride =
    pool.imageVariant && pool.imageVariant !== "base"
      ? variantPins?.[pool.imageVariant]
      : undefined;
  const pinnedByVariantOverride = Boolean(
    variantOverride && variantOverride !== "bare",
  );
  return {
    poolId: pool.poolId,
    revision: pool.revision,
    version: pool.version,
    digest: pool.digest,
    previous: pool.previous,
    reducedCapacity: pool.reducedCapacity,
    changedBy: pool.changedBy,
    changedAt: pool.changedAt,
    runners: pool.runners,
    outdated: pool.outdated,
    upgradeAvailable:
      !pinnedByVariantOverride &&
      latest !== null &&
      sameImage(pool, latest, registryId) &&
      latest.manifest.digest !== pool.digest &&
      !latest.manifest.version.includes("+") &&
      (!versionPattern.test(pool.version) ||
        compareVersions(latest.manifest.version, pool.version) >= 0),
  };
}

/**
 * `GET /v1/releases` shows the latest published release with its notes, the
 * manager's own release and each granted pool's release. `PUT
 * /v1/pools/{id}/release` lets an Admin move a pool to another release: the
 * control loop then replaces its runners one at a time.
 */
export function createReleaseRoutes(options: ReleaseRoutesOptions) {
  const now = options.now ?? Date.now;
  const variantPins = variantPinOverrides(options.runnerImageVariants);

  async function list(user: AuthenticatedPrincipal): Promise<Response> {
    const grant = options.grants.summarize(user);
    if (!grant) throw new RequestError(401, "authentication-required");
    const pools = (
      await readPoolReleases(
        options.store,
        allowedPools(grant, "view-policy"),
        variantPins,
      )
    ).filter((pool) =>
      options.grants.allows(user, "view-policy", {
        kind: "pool",
        poolId: pool.poolId,
      }),
    );
    const { release, checkedAt, error } = options.watcher.state;
    const manager = options.managerRelease;
    return reply({
      latest: release && {
        version: release.manifest.version,
        tag: release.tag,
        prerelease: release.prerelease,
        publishedAt: release.publishedAt,
        url: release.url,
        notes: release.notes,
        digest: release.manifest.digest,
        agentVersion: release.manifest.agentVersion,
      },
      checkedAt,
      error,
      manager: {
        version: manager,
        updateAvailable:
          release !== null &&
          versionPattern.test(manager) &&
          compareVersions(release.manifest.version, manager) > 0,
      },
      // Whether published releases can be offered to pools at all.
      registryConfigured: options.releaseRegistryId !== undefined,
      upgradeSmokeConfigured: options.upgradeSmoke !== undefined,
      pools: pools.map((pool) =>
        presentPool(pool, release, options.releaseRegistryId, variantPins),
      ),
    });
  }

  async function change(
    request: Request,
    user: AuthenticatedPrincipal,
    poolId: string,
  ): Promise<Response> {
    const where = { kind: "pool", poolId } as const;
    if (!options.grants.allows(user, "view-policy", where))
      throw new RequestError(404, "not-found");
    if (!options.grants.allows(user, "change-pool-release", where))
      throw new RequestError(403, "forbidden");
    const body = await readJson(request);
    const { revision, version, digest, reducedCapacity } = body;
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 0
    )
      throw new RequestError(400, "invalid-field", "revision");
    if (typeof version !== "string" || version.length > 128)
      throw new RequestError(400, "invalid-field", "version");
    if (typeof digest !== "string" || !digestPattern.test(digest))
      throw new RequestError(400, "invalid-field", "digest");
    if (reducedCapacity !== undefined && typeof reducedCapacity !== "boolean")
      throw new RequestError(400, "invalid-field", "reducedCapacity");
    const currentState = await readPoolReleaseWithReplacement(
      options.store,
      poolId,
      digest,
      version,
      variantPins,
    );
    if (!currentState) throw new RequestError(404, "not-found");
    const { pool: current, needsReplacement } = currentState;
    // Going back to the release the last change replaced is a rollback; anything else is an upgrade.
    const rollingBack =
      current.previous !== null &&
      current.previous.digest === digest &&
      current.previous.version === version;
    // A new release is SemVer without build metadata, since the version is also the image tag. A rollback
    // names the recorded release exactly, which may be a tag such as `v0.1.0` the pool was created with.
    if (
      !rollingBack &&
      (!versionPattern.test(version) || version.includes("+"))
    )
      throw new RequestError(400, "invalid-field", "version");
    if (
      !options.grants.allows(user, rollingBack ? "rollback" : "upgrade", where)
    )
      throw new RequestError(403, "forbidden");
    // Changing a release requires an existing image pin. Published releases also require a matching registry and repository.
    const published = options.watcher.state.release;
    if (
      current.image === null ||
      (!rollingBack &&
        published !== null &&
        digest === published.manifest.digest &&
        !sameImage(current, published, options.releaseRegistryId))
    ) {
      return reply(
        {
          error: "release-not-pullable",
          pool: presentPool(
            current,
            published,
            options.releaseRegistryId,
            variantPins,
          ),
        },
        409,
      );
    }
    if (current.digest === digest && current.version === version) {
      return reply(
        {
          error: "unchanged",
          pool: presentPool(
            current,
            options.watcher.state.release,
            options.releaseRegistryId,
            variantPins,
          ),
        },
        409,
      );
    }
    if (needsReplacement) {
      if (!options.upgradeSmoke)
        return reply({ error: "upgrade-smoke-not-configured" }, 409);
      const compatible = await options.upgradeSmoke
        .matchesCluster(current.clusterId)
        .catch(() => null);
      if (compatible === null)
        return reply({ error: "upgrade-smoke-pipeline-unavailable" }, 503);
      if (!compatible)
        return reply({ error: "upgrade-smoke-cluster-mismatch" }, 409);
    }
    const applied = await applyPoolRelease(
      options.store,
      {
        poolId,
        expectedRevision: revision,
        version,
        digest,
        reducedCapacity: reducedCapacity === true,
        actorId: String(user.githubUserId),
        now: now(),
        requireNoReplacement: !needsReplacement,
      },
      variantPins,
    );
    if (applied.status !== "saved") {
      const [latest] = await readPoolReleases(
        options.store,
        [poolId],
        variantPins,
      );
      return reply(
        {
          error: applied.status,
          pool:
            latest &&
            presentPool(
              latest,
              options.watcher.state.release,
              options.releaseRegistryId,
              variantPins,
            ),
        },
        409,
      );
    }
    options.onChanged?.();
    return reply({
      pool: presentPool(
        applied.pool,
        options.watcher.state.release,
        options.releaseRegistryId,
        variantPins,
      ),
    });
  }

  return async function route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      const user = await options.readPrincipal(request);
      if (path === "/v1/releases") {
        if (request.method !== "GET")
          throw new RequestError(405, "method-not-allowed");
        if (!user) throw new RequestError(401, "authentication-required");
        return await list(user);
      }
      const match = poolReleasePath.exec(path);
      if (!match) throw new RequestError(404, "not-found");
      if (request.method !== "PUT")
        throw new RequestError(405, "method-not-allowed");
      if (!user) throw new RequestError(401, "authentication-required");
      return await change(request, user, match[1]!);
    } catch (error) {
      if (error instanceof RequestError)
        return reply(
          { error: error.code, ...(error.field ? { field: error.field } : {}) },
          error.status,
        );
      return reply({ error: "releases-unavailable" }, 503);
    }
  };
}
