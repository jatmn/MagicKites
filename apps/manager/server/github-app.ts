import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { GitHubAuth } from "../auth/github.ts";
import type { SecretBox } from "../../../packages/control/engine/secrets.ts";
import { guard, GuardFailedError, type BatchRunner, type BatchStatement } from "../../../packages/control/store/batch.ts";
import { appDirectory, changeApp, inventoryGuard, readApp, revisionGuard, syncInventory } from "../../../packages/control/store/github-app.ts";
import { githubAppProvider, type AppConfig, type AppPurpose } from "../../../packages/providers/github-app.ts";
import { RateLimiter } from "./app.ts";

function id(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function failure(status: number, message: string) {
  return Response.json({ message }, { status });
}

export function createGitHubApp(options: {
  store: BatchRunner; secrets: SecretBox; auth: GitHubAuth; now: () => number;
  adminGuard(user: number): Promise<BatchStatement | null>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}) {
  const { store, secrets, now } = options;
  const provider = githubAppProvider((url, init) => (options.fetch ?? fetch)(url.href, init), now);
  const failures = new RateLimiter(30, 60_000, now);
  const open = async (sealed: Uint8Array): Promise<AppConfig> => JSON.parse(await secrets.openGitHubApp(sealed));
  const tokens = new Map<string, Promise<{ token: string; expiresAt: number }>>();

  /** Manager only. Check current eligibility before cache use and fence in-flight requests against revocation. */
  async function repositoryToken(repository: number, purpose: AppPurpose) {
    const app = await readApp(store, repository);
    if (!app || (app.personal && purpose === "org-jit")) throw new Error("GitHub repository unavailable");
    const key = [app.revision, repository, purpose].join(":");
    const existing = tokens.get(key);
    if (existing) {
      const cached = await existing;
      if (cached.expiresAt > now() + 60_000) return cached.token;
    }
    const request = open(app.sealed).then(config => provider.repositoryToken(config, app.installationId, repository, purpose))
      .then(async result => {
        await store.runBatch([revisionGuard(app.revision)]);
        return result;
      });
    if (tokens.size >= 512) tokens.delete(tokens.keys().next().value!);
    tokens.set(key, request);
    try {
      return (await request).token;
    } catch {
      tokens.delete(key);
      throw new Error("GitHub repository unavailable");
    }
  }

  async function settings(request: Request): Promise<Response> {
    try {
      const user = await options.auth.readPrincipal(request);
      if (!user) return failure(401, "Sign in again.");
      const admin = await options.adminGuard(user.githubUserId);
      if (!admin) return failure(403, "An installation Admin is required.");
      if (request.method === "GET") return Response.json(await appDirectory(store));
      if (request.method !== "POST") return failure(405, "Method not allowed.");
      if (!request.headers.get("Content-Type")?.startsWith("application/json")) return failure(415, "Use JSON.");
      const body = await request.json().catch(() => null);
      if (!Number.isSafeInteger(body?.revision)) return failure(400, "Missing settings revision.");
      const changes: BatchStatement[] = [admin];
      if (body.action === "repository") {
        if (!id(body.id) || typeof body.enabled !== "boolean") return failure(400, "Check the repository.");
        changes.push({
          sql: `UPDATE github_repositories SET enabled = $enabled WHERE repository_id = $id
                AND installation_id IN (SELECT installation_id FROM github_installations WHERE suspended_at IS NULL)`,
          args: { $id: body.id, $enabled: Number(body.enabled) },
        }, guard("github-repository", "changes() = 1"));
      } else if (body.action === "configure" || body.action === "refresh") {
        let config: AppConfig;
        if (body.action === "configure") {
          const { appId, privateKey, webhookSecret } = body;
          if (typeof appId !== "string" || !/^[1-9]\d{0,15}$/.test(appId) || !id(Number(appId)) ||
            typeof privateKey !== "string" || !privateKey.trim() || typeof webhookSecret !== "string" || !webhookSecret.trim()) {
            return failure(400, "Provide the App ID, private key and webhook secret.");
          }
          config = { appId, privateKey, webhookSecret };
          // Changing the trust root requires a fresh opt-in, even if the new App can see the same repos.
          changes.push({ sql: "DELETE FROM github_installations" }, {
            sql: "UPDATE github_app_config SET encrypted_config = $sealed WHERE id = 1",
            args: { $sealed: await secrets.sealGitHubApp(JSON.stringify(config)) },
          });
        } else {
          const app = await readApp(store);
          if (!app) return failure(404, "Configure a GitHub App first.");
          config = await open(app.sealed);
        }
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
        const { installations, repositories } = await provider.inventory(config, signal);
        signal.throwIfAborted();
        changes.push(...syncInventory(installations, repositories));
      } else return failure(400, "Unknown GitHub App change.");
      await changeApp(store, revisionGuard(body.revision), changes, body.action === "repository" ? "selection" : "inventory");
      tokens.clear();
      return Response.json(await appDirectory(store));
    } catch (error) {
      if (error instanceof GuardFailedError) return failure(409, "Settings changed. Reload and try again.");
      return failure(503, "Couldn’t update GitHub App settings. Check the App credentials and availability.");
    }
  }

  async function events(request: Request, peer: string): Promise<Response> {
    const reply = (status: number) => new Response(null, { status });
    try {
      if (failures.blockedFor(peer)) return reply(429);
      const app = await readApp(store);
      if (!app) return reply(404);
      if (request.method !== "POST") return reply(405);
      const config = await open(app.sealed);
      const signature = /^sha256=([a-f0-9]{64})$/.exec(request.headers.get("X-Hub-Signature-256") ?? "");
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > 65536) return reply(413);
      if (!signature || !timingSafeEqual(Buffer.from(signature[1]!, "hex"),
        createHmac("sha256", config.webhookSecret).update(bytes).digest())) {
        failures.hit(peer);
        return reply(401);
      }
      const event = request.headers.get("X-GitHub-Event");
      if (event !== "installation" && event !== "installation_repositories") return reply(204);
      const payload = JSON.parse(new TextDecoder().decode(bytes));
      const installation = payload?.installation?.id;
      if (!id(installation) || String(payload.installation.app_id) !== config.appId) return reply(400);
      const action = payload.action;
      // Revocation must commit even when GitHub is offline or a concurrent inventory refresh was in flight.
      const sameApp = guard("github-app", "(SELECT encrypted_config FROM github_app_config WHERE id = 1) = $sealed",
        { $sealed: app.sealed });
      const args = { $id: installation };
      let refreshAt: number | undefined;

      if (event === "installation" && action === "deleted") {
        await changeApp(store, sameApp, [{ sql: "DELETE FROM github_installations WHERE installation_id = $id", args }]);
      } else if (event === "installation" && action === "suspend") {
        await changeApp(store, sameApp, [
          { sql: "UPDATE github_installations SET suspended_at = {{now}} WHERE installation_id = $id", args },
          { sql: "UPDATE github_repositories SET enabled = 0 WHERE installation_id = $id", args },
        ]);
      } else if (event === "installation_repositories" && action === "removed") {
        // GitHub sends an empty list when an installation switches from all repositories to selected.
        const removed = payload.repositories_removed?.map((repo: { id: number }) => repo.id);
        if (!Array.isArray(removed) || !removed.every(id)) return reply(400);
        const revision = await changeApp(store, sameApp, [{
          sql: `DELETE FROM github_repositories WHERE installation_id = $id
                AND ($removed = '[]' OR repository_id IN (SELECT value FROM json_each($removed)))`,
          args: { ...args, $removed: JSON.stringify(removed) },
        }]);
        // Re-discover just the selected repositories as disabled after the revocation commits.
        if (!removed.length) refreshAt = revision;
      } else {
        // Fetch current membership instead of trusting additions or unsuspension in a delayed delivery.
        refreshAt = app.inventoryRevision;
      }
      tokens.clear();
      if (refreshAt !== undefined) {
        const signal = AbortSignal.timeout(8000);
        let backoff = 100;
        for (;;) {
          const { installations, repositories } = await provider.inventory(config, signal, installation);
          signal.throwIfAborted();
          try {
            await changeApp(store, inventoryGuard(refreshAt), syncInventory(installations, repositories, installation));
            break;
          } catch (error) {
            if (!(error instanceof GuardFailedError) || error.guard !== "github-inventory") throw error;
            // Competing membership writes require a fresh snapshot. Share one deadline across all attempts.
            await delay(backoff, undefined, { signal });
            backoff = Math.min(backoff * 2, 2000);
            const current = await readApp(store);
            if (!current || !Buffer.from(current.sealed).equals(app.sealed)) throw error;
            refreshAt = current.inventoryRevision;
          }
        }
      }
      return reply(204);
    } catch (error) {
      return reply(error instanceof SyntaxError ? 400 : 503);
    }
  }
  return { settings, events, repositoryToken };
}
