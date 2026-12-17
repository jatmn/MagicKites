import type { AuthenticatedPrincipal } from "../auth/github.ts";
import { allowedPools, type GitHubGrants } from "../auth/grants.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import {
  applyPoolRelease,
  readPoolReleases,
  readPoolReleaseWithReplacement,
  type PoolRelease,
} from "../../../packages/control/store/releases.ts";
import type { BunnyClient } from "../../../packages/providers/bunny.ts";
import { providerFailure } from "../../../packages/providers/http.ts";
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
  log?: (event: string, detail: Record<string, string | number>) => void;
  /**
   * The Bunny registry ID that pulls the project's published images. Only pools using this
   * registry are offered a published release.
   */
  releaseRegistryId?: string;
  registry?: Partial<Pick<BunnyClient, "listImageTags" | "resolveImageDigest">>;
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
    release.manifest.repository.slice(
      release.manifest.repository.indexOf("/") + 1,
    ) === `${pool.image.namespace}/${pool.image.name}`
  );
}

function presentPool(
  pool: PoolRelease,
  latest: PublishedRelease | null,
  registryId: string | undefined,
) {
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
      latest !== null &&
      sameImage(pool, latest, registryId) &&
      latest.manifest.digest !== pool.digest &&
      !latest.manifest.version.includes("+") &&
      (!versionPattern.test(pool.version) ||
        compareVersions(latest.manifest.version, pool.version) >= 0),
  };
}

type Pin = { version: string; digest: string };
type Catalog = {
  versions: Pin[];
  discoveryError: "registry-unavailable" | "no-versions" | "partial" | null;
};

function repositoryKey(pool: PoolRelease) {
  return JSON.stringify([pool.registryId, pool.image]);
}

// Only the Releases page asks for discovery. Share work within this authorized
// snapshot, never across accounts or registry credentials. A slow repository
// must not hide other pools or stop the operator from rolling back.
async function discover(
  options: ReleaseRoutesOptions,
  pools: PoolRelease[],
  latest: PublishedRelease | null,
  request: Request,
) {
  const { registry, upgradeSmoke, releaseRegistryId } = options;
  const listTags = registry?.listImageTags?.bind(registry);
  const resolveDigest = registry?.resolveImageDigest?.bind(registry);
  const catalogs = new Map<string, Catalog>();
  const smoke = new Map<string, string | null>();
  const work: (() => Promise<void>)[] = [];
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6500)]);
  for (const pool of pools) {
    const { image, registryId, clusterId } = pool;
    if (!image) continue;
    if (pool.runners && upgradeSmoke && !smoke.has(clusterId)) {
      smoke.set(clusterId, "upgrade-smoke-pipeline-unavailable");
      work.push(async () => {
        const matches = await upgradeSmoke.matchesCluster(clusterId);
        smoke.set(clusterId, matches ? null : "upgrade-smoke-cluster-mismatch");
      });
    }
    const key = repositoryKey(pool);
    if (!listTags || !resolveDigest || catalogs.has(key)) continue;
    const catalog: Catalog = {
      versions: [],
      discoveryError: "registry-unavailable",
    };
    catalogs.set(key, catalog);
    work.push(async () => {
      let incomplete = false;
      const tags = await listTags(registryId, image, signal, () => {
        incomplete = true;
      });
      const versions = [...new Set(tags)]
        .filter(
          (tag) =>
            tag.length <= 128 && versionPattern.test(tag) && !tag.includes("+"),
        )
        .toSorted((a, b) => compareVersions(b, a));
      if (!versions.length) {
        catalog.discoveryError = incomplete ? "partial" : "no-versions";
        return;
      }
      let unresolved = versions.length;
      for (const version of versions) {
        work.push(async () => {
          const digest = await resolveDigest(
            registryId,
            { ...image, tag: version },
            signal,
          );
          if (!digestPattern.test(digest)) return;
          // A verified digest that PUT excludes still completed its lookup.
          unresolved--;
          if (
            digest !== latest?.manifest.digest ||
            sameImage(pool, latest, releaseRegistryId)
          )
            catalog.versions.push({ version, digest });
          if (incomplete || unresolved > 0) catalog.discoveryError = "partial";
          else
            catalog.discoveryError = catalog.versions.length
              ? null
              : "no-versions";
        });
      }
    });
  }

  // Listing a repository adds its tag lookups to the same bounded queue.
  if (work.length && !signal.aborted) {
    const expired = new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    const pending = new Set<Promise<void>>();
    async function run(): Promise<void> {
      if (signal.aborted) return;
      while (pending.size < 4) {
        const next = work.shift();
        if (!next) break;
        // Failed checks retain their safe, scoped error code.
        const task = next()
          .catch(() => {})
          .finally(() => pending.delete(task));
        pending.add(task);
      }
      if (pending.size) {
        await Promise.race([...pending, expired]);
        return run();
      }
    }
    await run();
  }
  for (const catalog of catalogs.values()) {
    catalog.versions.sort((a, b) => compareVersions(b.version, a.version));
  }
  return pools.map((pool) => {
    const row = presentPool(pool, latest, releaseRegistryId);
    const catalog = catalogs.get(repositoryKey(pool));
    const versions = catalog?.versions ?? [];
    const newest = versions[0];
    return {
      ...row,
      powerOff: pool.powerOff,
      liveDigest: pool.liveDigest,
      versions,
      discoveryError: !pool.image
        ? null
        : catalog
          ? catalog.discoveryError
          : "registry-unavailable",
      smokeError:
        !pool.image || !pool.runners
          ? null
          : !upgradeSmoke
            ? "upgrade-smoke-not-configured"
            : smoke.get(pool.clusterId),
      upgradeAvailable:
        !!newest &&
        (newest.digest !== pool.digest || newest.version !== pool.version) &&
        (!versionPattern.test(pool.version) ||
          compareVersions(newest.version, pool.version) >= 0),
    };
  });
}

/**
 * `GET /v1/releases` shows the latest published release with its notes, the
 * manager's own release and each granted pool's release. `PUT
 * /v1/pools/{id}/release` lets an Admin move a pool to another release: the
 * control loop then replaces its runners one at a time.
 */
export function createReleaseRoutes(options: ReleaseRoutesOptions) {
  const now = options.now ?? Date.now;

  function reject(
    poolId: string | undefined,
    status: number,
    error: string,
    details: {
      field?: string;
      pool?: ReturnType<typeof presentPool> | undefined;
    } = {},
    providerStatus?: number,
  ) {
    // Never log the request, response payload, provider body or thrown exception.
    if (poolId)
      options.log?.("pool-release-rejected", {
        poolId,
        status,
        error,
        ...(providerStatus === undefined ? {} : { providerStatus }),
      });
    return reply({ error, ...details }, status);
  }

  async function list(
    user: AuthenticatedPrincipal,
    request: Request,
  ): Promise<Response> {
    const grant = options.grants.summarize(user);
    if (!grant) throw new RequestError(401, "authentication-required");
    const pools = (
      await readPoolReleases(options.store, allowedPools(grant, "view-policy"))
    ).filter((pool) =>
      options.grants.allows(user, "view-policy", {
        kind: "pool",
        poolId: pool.poolId,
      }),
    );
    const { release, checkedAt, error } = options.watcher.state;
    const manager = options.managerRelease;
    const params = new URL(request.url).searchParams;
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
      pools:
        params.get("discover") === "1"
          ? await discover(options, pools, release, request)
          : pools.map((pool) => {
              const row = presentPool(pool, release, options.releaseRegistryId);
              return params.get("progress") === "1"
                ? Object.assign(row, {
                    powerOff: pool.powerOff,
                    liveDigest: pool.liveDigest,
                  })
                : row;
            }),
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
      return reject(poolId, 409, "release-not-pullable", {
        pool: presentPool(current, published, options.releaseRegistryId),
      });
    }
    if (current.digest === digest && current.version === version) {
      return reject(poolId, 409, "unchanged", {
        pool: presentPool(current, published, options.releaseRegistryId),
      });
    }
    if (needsReplacement) {
      if (!options.upgradeSmoke)
        return reject(poolId, 409, "upgrade-smoke-not-configured");
      try {
        if (!(await options.upgradeSmoke.matchesCluster(current.clusterId)))
          return reject(poolId, 409, "upgrade-smoke-cluster-mismatch");
      } catch (error) {
        return reject(
          poolId,
          503,
          "upgrade-smoke-pipeline-unavailable",
          {},
          providerFailure(error).status,
        );
      }
    }
    const applied = await applyPoolRelease(options.store, {
      poolId,
      expectedRevision: revision,
      version,
      digest,
      reducedCapacity: reducedCapacity === true,
      actorId: String(user.githubUserId),
      now: now(),
      requireNoReplacement: !needsReplacement,
    });
    if (applied.status !== "saved") {
      const [latest] = await readPoolReleases(options.store, [poolId]);
      return reject(poolId, 409, applied.status, {
        pool:
          latest &&
          presentPool(
            latest,
            options.watcher.state.release,
            options.releaseRegistryId,
          ),
      });
    }
    options.onChanged?.();
    return reply({
      pool: presentPool(
        applied.pool,
        options.watcher.state.release,
        options.releaseRegistryId,
      ),
    });
  }

  return async function route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const poolId = poolReleasePath.exec(path)?.[1];
    try {
      const user = await options.readPrincipal(request);
      if (path === "/v1/releases") {
        if (request.method !== "GET")
          throw new RequestError(405, "method-not-allowed");
        if (!user) throw new RequestError(401, "authentication-required");
        return await list(user, request);
      }
      if (!poolId) throw new RequestError(404, "not-found");
      if (request.method !== "PUT")
        throw new RequestError(405, "method-not-allowed");
      if (!user) throw new RequestError(401, "authentication-required");
      return await change(request, user, poolId);
    } catch (error) {
      const target = request.method === "PUT" ? poolId : undefined;
      if (error instanceof RequestError)
        return reject(
          target,
          error.status,
          error.code,
          error.field ? { field: error.field } : {},
        );
      return reject(target, 503, "releases-unavailable");
    }
  };
}
