export type Role = "read-only" | "manager" | "admin";

const roleRank: Record<Role, number> = {
  "read-only": 0,
  manager: 1,
  admin: 2,
};

export type AuthorizationScope =
  { kind: "pool"; poolId: string } | { kind: "installation" };

type CapabilityScope = AuthorizationScope["kind"] | "either";

const capabilityPolicy = {
  "view-status": ["read-only", "pool"],
  "view-usage": ["read-only", "either"],
  "view-policy": ["read-only", "either"],

  "edit-schedule": ["manager", "pool"],
  "edit-scaling-policy": ["manager", "pool"],
  "set-manual-override": ["manager", "pool"],
  "pause-agent": ["manager", "pool"],
  "resume-agent": ["manager", "pool"],
  "replace-runner": ["manager", "pool"],
  "retire-runner": ["manager", "pool"],
  "view-logs": ["manager", "pool"],
  "start-pool": ["manager", "pool"],
  "stop-pool": ["manager", "pool"],
  "set-operating-limit": ["manager", "pool"],
  scale: ["manager", "pool"],
  "set-runner-name-pattern": ["manager", "pool"],
  "set-runner-resources": ["manager", "pool"],
  "approve-github-job": ["manager", "pool"],

  "create-pool": ["admin", "installation"],
  "pause-fleet": ["manager", "installation"],
  "stop-fleet": ["admin", "installation"],
  "delete-pool": ["admin", "pool"],
  "change-pool-queue": ["admin", "pool"],
  "change-agent-token": ["admin", "pool"],
  "set-pool-region": ["admin", "pool"],
  "change-pool-release": ["admin", "pool"],
  upgrade: ["admin", "pool"],
  rollback: ["admin", "pool"],
  "set-capacity-ceiling": ["admin", "either"],
  "set-application-quota": ["admin", "installation"],
  "edit-budget-policy": ["admin", "either"],
  "raise-budget": ["admin", "either"],
  "release-hold": ["admin", "either"],
  "manage-alerts": ["admin", "either"],
  "manage-users": ["admin", "installation"],
} as const satisfies Record<string, readonly [Role, CapabilityScope]>;

export type Capability = keyof typeof capabilityPolicy;

export const capabilities = Object.keys(capabilityPolicy) as Capability[];
const accountIdPattern = /^[1-9]\d*$/;
const poolIdPattern = /^[^,*:\s\x00-\x1f\x7f]+$/;

export interface GrantSummary {
  readonly role: Role;
  /** For mixed grants, the exact pools that allow each action. pools covers view-status. */
  readonly scopes?: Partial<Record<Capability, "*" | readonly string[]>>;
  readonly pools: "*" | readonly string[];
  readonly capabilities: {
    readonly pool: readonly Capability[];
    readonly installation: readonly Capability[];
  };
}

interface Grant {
  role: Role;
  allPools: boolean;
  poolIds: Set<string>;
}

function fitsRoleAndScope(
  role: Role,
  capability: Capability,
  kind: AuthorizationScope["kind"],
): boolean {
  const [minimumRole, scope] = capabilityPolicy[capability];
  return (
    roleRank[role] >= roleRank[minimumRole] &&
    (scope === "either" || scope === kind)
  );
}

const emptyCapabilities: readonly Capability[] = Object.freeze([]);
const poolCapabilitiesByRole: Record<Role, readonly Capability[]> = {
  "read-only": Object.freeze(
    capabilities.filter((c) => fitsRoleAndScope("read-only", c, "pool")),
  ),
  manager: Object.freeze(
    capabilities.filter((c) => fitsRoleAndScope("manager", c, "pool")),
  ),
  admin: Object.freeze(
    capabilities.filter((c) => fitsRoleAndScope("admin", c, "pool")),
  ),
};
const installationCapabilitiesByRole: Record<Role, readonly Capability[]> = {
  "read-only": Object.freeze(
    capabilities.filter((c) =>
      fitsRoleAndScope("read-only", c, "installation"),
    ),
  ),
  manager: Object.freeze(
    capabilities.filter((c) => fitsRoleAndScope("manager", c, "installation")),
  ),
  admin: Object.freeze(
    capabilities.filter((c) => fitsRoleAndScope("admin", c, "installation")),
  ),
};

export function isRole(value: string | undefined): value is Role {
  return value !== undefined && Object.hasOwn(roleRank, value);
}

export function isPoolId(value: unknown): value is string {
  return typeof value === "string" && poolIdPattern.test(value);
}

/**
 * Environment-backed GitHub account grants. BK_BUNNY_GRANTS is a comma-separated
 * list of accountId:role:poolId entries. Use * for every pool and installation
 * scope, or repeat an account with its same role to grant additional pools.
 *
 * Pass the authenticated account ID to each check. Session state only needs the
 * ID. Resolve resource ownership in the caller before supplying the pool scope.
 */
export class GitHubGrants {
  readonly #accounts = new Map<number, Grant>();
  readonly #summaries = new Map<number, GrantSummary>();
  readonly #hasInstallationAdmin: boolean;

  constructor(config: string | undefined) {
    if (!config?.trim()) {
      this.#hasInstallationAdmin = false;
      return;
    }

    for (const [index, entry] of config.split(",").entries()) {
      const [rawId, role, poolId, extra] = entry.trim().split(":");
      const id = Number(rawId);
      if (
        rawId === undefined ||
        !accountIdPattern.test(rawId) ||
        !Number.isSafeInteger(id) ||
        !isRole(role) ||
        (poolId !== "*" && !isPoolId(poolId)) ||
        extra !== undefined
      ) {
        throw new Error(`Invalid BK_BUNNY_GRANTS entry ${index + 1}`);
      }

      let grant = this.#accounts.get(id);
      if (grant && grant.role !== role) {
        throw new Error(
          `Conflicting role in BK_BUNNY_GRANTS entry ${index + 1}`,
        );
      }
      if (!grant) {
        grant = { role, allPools: false, poolIds: new Set() };
        this.#accounts.set(id, grant);
      }

      if (poolId === "*") grant.allPools = true;
      else grant.poolIds.add(poolId);
    }

    let hasAdmin = false;
    for (const [id, grant] of this.#accounts) {
      if (grant.role === "admin" && grant.allPools) hasAdmin = true;
      const pools: "*" | readonly string[] = grant.allPools
        ? "*"
        : Object.freeze([...grant.poolIds]);
      const summaryCapabilities = Object.freeze({
        pool: poolCapabilitiesByRole[grant.role],
        installation: grant.allPools
          ? installationCapabilitiesByRole[grant.role]
          : emptyCapabilities,
      });
      this.#summaries.set(
        id,
        Object.freeze({
          role: grant.role,
          pools,
          capabilities: summaryCapabilities,
        }),
      );
    }
    this.#hasInstallationAdmin = hasAdmin;
  }

  hasInstallationAdmin(): boolean {
    return this.#hasInstallationAdmin;
  }

  roleFor(accountId: number): Role | null {
    return this.#accounts.get(accountId)?.role ?? null;
  }

  entries() {
    return this.#summaries.entries();
  }

  allows(
    subject: GrantSubject,
    capability: Capability,
    scope: AuthorizationScope,
  ): boolean {
    const grant = this.summarize(subject);
    if (!grant || !Object.hasOwn(capabilityPolicy, capability)) return false;
    if (scope.kind === "installation")
      return grant.capabilities.installation.includes(capability);
    if (scope.kind !== "pool" || !isPoolId(scope.poolId)) return false;
    const pools = allowedPools(grant, capability);
    return pools === "*" || pools.includes(scope.poolId);
  }

  summarize(subject: GrantSubject): GrantSummary | null {
    if (typeof subject === "number")
      return this.#summaries.get(subject) ?? null;
    return subject.grant ?? this.#summaries.get(subject.githubUserId) ?? null;
  }

  capabilitiesFor(accountId: number, scope: AuthorizationScope): Capability[] {
    const grant = this.#accounts.get(accountId);
    if (!grant) return [];
    switch (scope.kind) {
      case "installation":
        return grant.allPools
          ? [...installationCapabilitiesByRole[grant.role]]
          : [];
      case "pool":
        return isPoolId(scope.poolId) &&
          (grant.allPools || grant.poolIds.has(scope.poolId))
          ? [...poolCapabilitiesByRole[grant.role]]
          : [];
      default:
        return [];
    }
  }
}

type GrantSubject = number | { githubUserId: number; grant?: GrantSummary };

export function allowedPools(grant: GrantSummary, capability: Capability) {
  return (
    grant.scopes?.[capability] ??
    (grant.capabilities.pool.includes(capability) ? grant.pools : [])
  );
}

export interface Binding {
  role: string;
  pool: string;
}
export interface PermissionSet {
  name: string;
  capabilities: Capability[];
}

/** Build a request-local summary. Never apply the highest role to the union of pool IDs. */
export function combineGrants(
  base: GrantSummary | null,
  bindings: Binding[],
  permissions: PermissionSet[],
): GrantSummary | null {
  if (!bindings.length) return base;
  const installation = new Set(base?.capabilities.installation);
  const scopes = new Map<Capability, "*" | Set<string>>();
  let role = base?.role ?? "read-only";
  for (const action of base?.capabilities.pool ?? []) {
    scopes.set(action, base!.pools === "*" ? "*" : new Set(base!.pools));
  }
  for (const binding of bindings) {
    const named = binding.role;
    const builtin = isRole(named);
    if (builtin && roleRank[named] > roleRank[role]) role = named;
    const chosen = builtin
      ? capabilities
      : (permissions.find((p) => p.name === named)?.capabilities ?? []);
    for (const action of chosen) {
      const [minimum, scope] = capabilityPolicy[action];
      if (builtin && roleRank[named] < roleRank[minimum]) continue;
      if (scope !== "pool" && binding.pool === "*") installation.add(action);
      if (scope === "installation") continue;
      const current = scopes.get(action);
      if (binding.pool === "*") scopes.set(action, "*");
      else if (current !== "*")
        scopes.set(action, (current ?? new Set()).add(binding.pool));
    }
  }
  if (!scopes.size && !installation.size) return null;
  // Only use a built-in label when every action covers exactly the role's pools.
  const status = scopes.get("view-status");
  const pool = poolCapabilitiesByRole[role];
  const global =
    status === "*" ? installationCapabilitiesByRole[role] : emptyCapabilities;
  if (
    status &&
    scopes.size === pool.length &&
    installation.size === global.length &&
    global.every((action) => installation.has(action)) &&
    pool.every((action) => {
      const ids = scopes.get(action);
      if (ids === "*" || status === "*") return ids === status;
      return ids?.size === status.size && status.isSubsetOf(ids);
    })
  ) {
    return {
      role,
      pools: status === "*" ? "*" : [...status],
      capabilities: { pool, installation: global },
    };
  }
  const resolved: GrantSummary["scopes"] = {};
  for (const [key, value] of scopes)
    resolved[key] = value === "*" ? "*" : [...value];
  return {
    role,
    pools: resolved["view-status"] ?? [],
    scopes: resolved,
    capabilities: { pool: [...scopes.keys()], installation: [...installation] },
  };
}
