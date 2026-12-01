export type Role = "read-only" | "manager" | "admin";

const roleRank: Record<Role, number> = {
  "read-only": 0,
  manager: 1,
  admin: 2,
};

export type AuthorizationScope =
  | { kind: "pool"; poolId: string }
  | { kind: "installation" };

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
} as const satisfies Record<string, readonly [Role, CapabilityScope]>;

export type Capability = keyof typeof capabilityPolicy;

const capabilities = Object.keys(capabilityPolicy) as Capability[];

export interface GrantSummary {
  role: Role;
  pools: "*" | string[];
  capabilities: { pool: Capability[]; installation: Capability[] };
}

interface Grant {
  role: Role;
  allPools: boolean;
  poolIds: Set<string>;
}

function fitsRoleAndScope(role: Role, capability: Capability, kind: AuthorizationScope["kind"]): boolean {
  const [minimumRole, scope] = capabilityPolicy[capability];
  return roleRank[role] >= roleRank[minimumRole] && (scope === "either" || scope === kind);
}

function isRole(value: string | undefined): value is Role {
  return value !== undefined && Object.hasOwn(roleRank, value);
}

function isPoolId(value: unknown): value is string {
  return typeof value === "string" && /^[^,*:\s\x00-\x1f\x7f]+$/.test(value);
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

  constructor(config: string | undefined) {
    if (!config?.trim()) return;

    for (const [index, entry] of config.split(",").entries()) {
      const [rawId, role, poolId, extra] = entry.trim().split(":");
      const id = Number(rawId);
      if (
        rawId === undefined ||
        !/^[1-9]\d*$/.test(rawId) ||
        !Number.isSafeInteger(id) ||
        !isRole(role) ||
        (poolId !== "*" && !isPoolId(poolId)) ||
        extra !== undefined
      ) {
        throw new Error(`Invalid BK_BUNNY_GRANTS entry ${index + 1}`);
      }

      let grant = this.#accounts.get(id);
      if (grant && grant.role !== role) {
        throw new Error(`Conflicting role in BK_BUNNY_GRANTS entry ${index + 1}`);
      }
      if (!grant) {
        grant = { role, allPools: false, poolIds: new Set() };
        this.#accounts.set(id, grant);
      }

      if (poolId === "*") grant.allPools = true;
      else grant.poolIds.add(poolId);
    }
  }

  hasInstallationAdmin(): boolean {
    return this.#accounts.values().some(({ role, allPools }) => role === "admin" && allPools);
  }

  roleFor(accountId: number): Role | null {
    return this.#accounts.get(accountId)?.role ?? null;
  }

  /**
   * This checks the role and grant boundary. The command still has to satisfy
   * policy, provider availability, and any write or pilot gates.
   */
  allows(accountId: number, capability: Capability, scope: AuthorizationScope): boolean {
    const grant = this.#accounts.get(accountId);
    if (!grant || !Object.hasOwn(capabilityPolicy, capability) ||
        !fitsRoleAndScope(grant.role, capability, scope.kind)) return false;

    switch (scope.kind) {
      case "installation":
        return grant.allPools;
      case "pool":
        return isPoolId(scope.poolId) && (grant.allPools || grant.poolIds.has(scope.poolId));
      default:
        return false;
    }
  }

  summarize(accountId: number): GrantSummary | null {
    const grant = this.#accounts.get(accountId);
    if (!grant) return null;
    return {
      role: grant.role,
      pools: grant.allPools ? "*" : [...grant.poolIds],
      capabilities: {
        pool: capabilities.filter((capability) => fitsRoleAndScope(grant.role, capability, "pool")),
        installation: this.capabilitiesFor(accountId, { kind: "installation" }),
      },
    };
  }

  capabilitiesFor(accountId: number, scope: AuthorizationScope): Capability[] {
    return capabilities.filter((capability) => this.allows(accountId, capability, scope));
  }
}
