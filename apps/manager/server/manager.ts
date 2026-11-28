import { GitHubAuth, type SessionStore } from "../auth/github.ts";
import { createFleetRoutes } from "../fleet/routes.ts";
import { createManagerApp, RateLimiter, type StaticAsset } from "./app.ts";
import type { ManagerConfig } from "./config.ts";
import { LeaseKeeper, type LeaseStore } from "./lease.ts";
import { createFleetReader, withFleetDeadline, type FleetSources } from "./observe.ts";

export interface ManagerParts {
  config: Pick<ManagerConfig, "publicUrl" | "githubClientId" | "githubClientSecret" | "sessionKey" | "grants">;
  store: SessionStore & LeaseStore & FleetSources["store"];
  bunny: FleetSources["bunny"];
  buildkite: FleetSources["buildkite"];
  assets: ReadonlyMap<string, StaticAsset>;
  holderId: string;
  log?: (event: string, detail?: Record<string, string | number>) => void;
  /** Test seams for GitHub and the clock. */
  githubFetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  fleetResponseBudgetMs?: number;
}

/** Compose sign-in, the read-only fleet routes, the UI and the lease on one origin. */
export function createManager(parts: ManagerParts) {
  const { config } = parts;
  const auth = new GitHubAuth({
    publicUrl: config.publicUrl,
    clientId: config.githubClientId,
    clientSecret: config.githubClientSecret,
    sessionKey: config.sessionKey,
    grants: config.grants,
    sessions: parts.store,
    fetch: parts.githubFetch,
    now: parts.now,
  });
  const now = parts.now ?? Date.now;
  const fleetRoutes = createFleetRoutes({
    async authorize(request) {
      // A store failure rejects here, and the fleet route answers 503.
      const principal = await auth.readPrincipal(request);
      // Grants come from the environment on every request, not from the session.
      const grant = principal && config.grants.summarize(principal.githubUserId);
      return principal && grant ? { githubUserId: principal.githubUserId, pools: grant.pools } : null;
    },
    readPools: createFleetReader({
      store: parts.store, bunny: parts.bunny, buildkite: parts.buildkite, now: parts.now,
      responseBudgetMs: parts.fleetResponseBudgetMs,
    }),
  });
  // The dashboard gives each request nine seconds. Answer within seven,
  // however long the session lookup took.
  const fleet = (request: Request) => withFleetDeadline(now() + 7_000, () => fleetRoutes(request));
  const lease = new LeaseKeeper({ store: parts.store, holderId: parts.holderId, log: parts.log });
  const app = createManagerApp({
    publicUrl: config.publicUrl,
    auth: (request) => auth.handle(request),
    fleet,
    assets: parts.assets,
    ready: () => lease.schemaReady,
    limits: {
      login: new RateLimiter(30, 60_000, parts.now),
      denied: new RateLimiter(120, 60_000, parts.now),
    },
  });
  return { app, lease };
}
