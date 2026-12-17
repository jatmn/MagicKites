import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { GitHubAuth } from "../auth/github.ts";
import type { SecretBox } from "../../../packages/control/engine/secrets.ts";
import type { LeaseIdentity } from "../../../packages/control/store/contracts.ts";
import {
  guard,
  leaseGuard,
  GuardFailedError,
  type BatchRunner,
  type BatchStatement,
} from "../../../packages/control/store/batch.ts";
import {
  appDirectory,
  changeApp,
  inventoryGuard,
  readApp,
  revisionGuard,
  syncInventory,
} from "../../../packages/control/store/github-app.ts";
import {
  routeChanges,
  unroutedJobs,
  validForkPolicy,
} from "../../../packages/control/store/github-routes.ts";
import {
  completeRun,
  issueTarget,
  maxAttempts,
  nextJob,
  nextRefresh,
  pendingWork,
  receipt,
  recordJob,
  refreshPending,
  schedulePolicy,
} from "../../../packages/control/store/github-jobs.ts";
import {
  githubAppProvider,
  workflowIdentity,
  type AppConfig,
  type AppPurpose,
} from "../../../packages/providers/github-app.ts";
import { ProviderError } from "../../../packages/providers/http.ts";
import { createGitHubReconciler } from "./github-reconcile.ts";
import { RateLimiter } from "./app.ts";

function id(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function failure(status: number, message: string) {
  return Response.json({ message }, { status });
}

export function createGitHubApp(options: {
  store: BatchRunner;
  secrets: SecretBox;
  auth: GitHubAuth;
  now: () => number;
  adminGuard(user: number): Promise<BatchStatement | null>;
  wake?: () => void;
  log?: (event: string) => void;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}) {
  const { store, secrets, now } = options;
  const send = (url: URL, init: RequestInit) =>
    (options.fetch ?? fetch)(url.href, init);
  const provider = githubAppProvider(send, now);
  const reconcile = createGitHubReconciler({
    store,
    now,
    fetch: send,
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.wake !== undefined ? { wake: options.wake } : {}),
    onJobs: () => {
      void processPending();
    },
    token: (repository, fetch) =>
      repositoryToken(repository, "jobs", githubAppProvider(fetch, now)),
  });
  const failures = new RateLimiter(30, 60_000, now);
  const open = async (sealed: Uint8Array): Promise<AppConfig> =>
    JSON.parse(await secrets.openGitHubApp(sealed));
  const tokens = new Map<
    string,
    Promise<{ token: string; expiresAt: number }>
  >();

  /** Manager only. Check current eligibility before cache use and fence in-flight requests against revocation. */
  async function repositoryToken(
    repository: number,
    purpose: AppPurpose,
    issuer = provider,
  ) {
    const app = await readApp(store, repository);
    if (!app || (app.personal && purpose === "org-jit"))
      throw new Error("GitHub repository unavailable");
    const key = [app.revision, repository, purpose].join(":");
    const existing = tokens.get(key);
    if (existing) {
      const cached = await existing;
      if (cached.expiresAt > now() + 60_000) return cached.token;
    }
    const request = open(app.sealed)
      .then((config) =>
        issuer.repositoryToken(config, app.installationId, repository, purpose),
      )
      .then(async (result) => {
        await store.runBatch([revisionGuard(app.revision)]);
        return result;
      });
    if (tokens.size >= 512) tokens.delete(tokens.keys().next().value!);
    tokens.set(key, request);
    try {
      return (await request).token;
    } catch (error) {
      tokens.delete(key);
      // The policy lookup distinguishes a refused optional permission from a temporary outage.
      if (purpose === "pulls" && error instanceof ProviderError) throw error;
      throw new Error("GitHub repository unavailable");
    }
  }

  async function settings(request: Request): Promise<Response> {
    try {
      const user = await options.auth.readPrincipal(request);
      if (!user) return failure(401, "Sign in again.");
      const admin = await options.adminGuard(user.githubUserId);
      if (!admin) return failure(403, "An installation Admin is required.");
      if (request.method === "GET") {
        const query = new URL(request.url).searchParams;
        if (!query.has("unrouted"))
          return Response.json(await appDirectory(store, admin));
        const before = query.has("before") ? Number(query.get("before")) : null;
        if (before !== null && !id(before))
          return failure(400, "Check the job cursor.");
        return Response.json(
          await unroutedJobs(
            store,
            admin,
            before,
            query.get("includeHosted") === "1",
          ),
        );
      }
      if (request.method !== "POST") return failure(405, "Method not allowed.");
      if (!request.headers.get("Content-Type")?.startsWith("application/json"))
        return failure(415, "Use JSON.");
      const body = await request.json().catch(() => null);
      if (!Number.isSafeInteger(body?.revision))
        return failure(400, "Missing settings revision.");
      const changes: BatchStatement[] = [admin];
      if (body.action === "routing") {
        const routing = routeChanges(body);
        if (!routing)
          return failure(
            400,
            "Check pool order, label sets, priority and allowed repositories.",
          );
        changes.push(...routing);
      } else if (body.action === "repository") {
        if (
          !id(body.id) ||
          typeof body.enabled !== "boolean" ||
          (body.forkPolicyOverride !== undefined &&
            !validForkPolicy(body.forkPolicyOverride))
        ) {
          return failure(400, "Check the repository and fork policy.");
        }
        changes.push(
          {
            sql: `UPDATE github_repositories SET enabled = $enabled,
                fork_policy_override = CASE WHEN $change THEN $policy ELSE fork_policy_override END, reconcile_etag = NULL, last_reconciled_at = NULL,
                reconcile_started_at = CASE WHEN $enabled THEN {{now}} END, reconcile_after = NULL
                WHERE repository_id = $id
                AND installation_id IN (SELECT installation_id FROM github_installations WHERE suspended_at IS NULL)`,
            args: {
              $id: body.id,
              $enabled: Number(body.enabled),
              $change: Number(body.forkPolicyOverride !== undefined),
              $policy: body.forkPolicyOverride ?? null,
            },
          },
          guard("github-repository", "changes() = 1"),
        );
      } else if (body.action === "configure" || body.action === "refresh") {
        let config: AppConfig;
        if (body.action === "configure") {
          const { appId, privateKey, webhookSecret } = body;
          if (
            typeof appId !== "string" ||
            !/^[1-9]\d{0,15}$/.test(appId) ||
            !id(Number(appId)) ||
            typeof privateKey !== "string" ||
            !privateKey.trim() ||
            typeof webhookSecret !== "string" ||
            !webhookSecret.trim()
          ) {
            return failure(
              400,
              "Provide the App ID, private key and webhook secret.",
            );
          }
          config = { appId, privateKey, webhookSecret };
          // Changing the trust root requires a fresh opt-in, even if the new App can see the same repos.
          changes.push(
            {
              sql: "UPDATE github_webhook_deliveries SET refresh_at = NULL WHERE refresh_at IS NOT NULL",
            },
            { sql: "DELETE FROM github_installations" },
            {
              sql: "UPDATE github_app_config SET encrypted_config = $sealed WHERE id = 1",
              args: {
                $sealed: await secrets.sealGitHubApp(JSON.stringify(config)),
              },
            },
          );
        } else {
          const app = await readApp(store);
          if (!app) return failure(404, "Configure a GitHub App first.");
          config = await open(app.sealed);
        }
        const signal = AbortSignal.any([
          request.signal,
          AbortSignal.timeout(8000),
        ]);
        const { installations, repositories } = await provider.inventory(
          config,
          signal,
        );
        signal.throwIfAborted();
        changes.push(...syncInventory(installations, repositories));
      } else return failure(400, "Unknown GitHub App change.");
      await changeApp(
        store,
        revisionGuard(body.revision),
        changes,
        body.action === "repository" || body.action === "routing"
          ? "selection"
          : "inventory",
      );
      tokens.clear();
      if (
        body.action === "routing" ||
        (body.action === "repository" && body.enabled)
      )
        void processPending();
      options.wake?.();
      return Response.json(await appDirectory(store, admin));
    } catch (error) {
      if (
        error instanceof GuardFailedError &&
        error.guard === "github-route-repositories"
      ) {
        return failure(400, "Select known repositories for this pool.");
      }
      if (error instanceof GuardFailedError)
        return failure(409, "Settings changed. Reload and try again.");
      return failure(
        503,
        "Couldn’t update GitHub App settings. Check the App credentials and availability.",
      );
    }
  }

  // A pass after restart picks up unfinished work. Coalesce simultaneous deliveries while draining it.
  let running: Promise<void> | undefined;
  let again = false;
  let resumeAt = 0;
  function processPending(): Promise<void> {
    again = true;
    return (running ??= drain());
  }

  async function drain() {
    try {
      while (again) {
        again = false;
        const [, refreshes, jobs, outstanding] = await store.runBatch([
          schedulePolicy,
          nextRefresh,
          nextJob,
          pendingWork,
        ]);
        const wait = outstanding![0]!.delay;
        resumeAt = wait === null ? Infinity : now() + Number(wait);
        const refresh = refreshes![0],
          job = jobs![0];
        if (refresh?.refresh_at === null) {
          options.log?.("github-inventory-exhausted");
        } else if (refresh) {
          const delivery = String(refresh.delivery_id),
            attempt = Number(refresh.refresh_attempts);
          try {
            await refreshInstallation(
              delivery,
              Number(refresh.installation_id),
              attempt,
            );
          } catch {
            if (
              !(await store.runBatch([refreshPending(delivery, attempt)]))[0]!
                .length
            ) {
              options.log?.("github-inventory-superseded");
            } else if (attempt < maxAttempts)
              options.log?.("github-inventory-retry");
          }
        }
        if (job?.lookup_at === null) {
          options.log?.("github-job-exhausted");
        } else if (job) {
          try {
            const repo = Number(job.repository_id);
            const bearer = await repositoryToken(repo, "jobs");
            const details = await provider.jobRun(
              bearer,
              String(job.repository),
              Number(job.job_id),
              Number(job.run_id),
              job.run_attempt === null ? null : Number(job.run_attempt),
              job.created_at === null ? null : Number(job.created_at),
              job.check_policy
                ? {
                    repository: repo,
                    issue: issueTarget(job.issue_key),
                    pullToken: () => repositoryToken(repo, "pulls"),
                  }
                : undefined,
            );
            const { evidence, ...detailsBase } = details;
            await store.runBatch([
              completeRun(
                repo,
                Number(job.installation_id),
                Number(job.job_id),
                Number(job.run_id),
                {
                  ...detailsBase,
                  issueKey:
                    job.issue_key == null ? null : String(job.issue_key),
                  ...(evidence !== undefined ? { evidence } : {}),
                },
              ),
            ]);
            options.wake?.();
          } catch {
            if (Number(job.lookup_attempts) < maxAttempts)
              options.log?.("github-job-retry");
          }
        }
        if (job || refresh) again = true;
      }
    } catch {
      resumeAt = 0;
      options.log?.("github-processing-retry");
    } finally {
      running = undefined;
    }
  }

  // Check once after startup, then only while there is durable retry work.
  function resumePending() {
    if (now() >= resumeAt) void processPending();
  }

  async function refreshInstallation(
    delivery: string,
    installation: number,
    attempt: number,
  ) {
    const app = await readApp(store);
    if (!app) return;
    const config = await open(app.sealed);
    const signal = AbortSignal.timeout(8000);
    let backoff = 100;
    let refreshAt = app.inventoryRevision;
    for (;;) {
      const { installations, repositories } = await provider.inventory(
        config,
        signal,
        installation,
      );
      signal.throwIfAborted();
      try {
        await changeApp(store, inventoryGuard(refreshAt), [
          {
            sql: `UPDATE github_webhook_deliveries SET refresh_at = NULL
                  WHERE delivery_id = $id AND refresh_attempts = $attempt AND refresh_at IS NOT NULL`,
            args: { $id: delivery, $attempt: attempt },
          },
          guard("github-refresh", "changes() = 1"),
          ...syncInventory(installations, repositories, installation),
        ]);
        tokens.clear();
        return;
      } catch (error) {
        if (
          !(error instanceof GuardFailedError) ||
          error.guard !== "github-inventory"
        )
          throw error;
        // Competing membership writes require a fresh snapshot. Share one deadline across all attempts.
        await delay(backoff, undefined, { signal });
        backoff = Math.min(backoff * 2, 2000);
        if (
          !(await store.runBatch([refreshPending(delivery, attempt)]))[0]!
            .length
        )
          throw error;
        const current = await readApp(store);
        if (!current || !Buffer.from(current.sealed).equals(app.sealed))
          throw error;
        refreshAt = current.inventoryRevision;
      }
    }
  }

  async function events(request: Request, peer: string): Promise<Response> {
    // Two control-store requests can otherwise consume GitHub's full ten-second deadline.
    // A late commit is safe to redeliver because it includes the delivery receipt.
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<Response>((resolve) => {
      timer = setTimeout(
        () => resolve(new Response(null, { status: 503 })),
        8000,
      );
    });
    try {
      return await Promise.race([accept(request, peer), deadline]);
    } finally {
      clearTimeout(timer!);
    }
  }

  async function accept(request: Request, peer: string): Promise<Response> {
    const reply = (status: number) => new Response(null, { status });
    try {
      const limited = () => {
        const wait = failures.blockedFor(peer);
        return wait
          ? new Response(null, {
              status: 429,
              headers: { "Retry-After": String(wait) },
            })
          : null;
      };
      const blocked = limited();
      if (blocked) return blocked;
      const app = await readApp(store);
      if (!app) return reply(404);
      if (request.method !== "POST") return reply(405);
      const config = await open(app.sealed);
      const signature = /^sha256=([a-f0-9]{64})$/.exec(
        request.headers.get("X-Hub-Signature-256") ?? "",
      );
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > 65536) return reply(413);
      const remaining = limited();
      if (remaining) return remaining;
      if (
        !signature ||
        !timingSafeEqual(
          Buffer.from(signature[1]!, "hex"),
          createHmac("sha256", config.webhookSecret).update(bytes).digest(),
        )
      ) {
        failures.hit(peer);
        return reply(401);
      }
      const event = request.headers.get("X-GitHub-Event");
      const delivery = request.headers.get("X-GitHub-Delivery") ?? "";
      if (
        !/^[a-zA-Z0-9_-]{1,128}$/.test(delivery) ||
        !event ||
        ![
          "workflow_job",
          "installation",
          "installation_repositories",
          "ping",
        ].includes(event)
      )
        return reply(400);
      const payload = JSON.parse(new TextDecoder().decode(bytes));
      const sameApp = guard(
        "github-app",
        "(SELECT encrypted_config FROM github_app_config WHERE id = 1) = $sealed",
        { $sealed: app.sealed },
      );
      if (event === "ping") {
        await store.runBatch([sameApp, ...receipt(delivery, event)]);
        return reply(204);
      }
      const installation = payload?.installation?.id;
      if (!id(installation)) return reply(400);
      const action = payload.action;
      if (event === "workflow_job") {
        const job = payload.workflow_job;
        const repository = payload.repository?.id;
        const createdAt =
          job?.created_at == null ? null : Date.parse(job.created_at);
        const timestamp =
          action === "completed"
            ? job?.completed_at
            : action === "in_progress"
              ? job?.started_at
              : job?.created_at;
        const statusAt = timestamp == null ? null : Date.parse(timestamp);
        if (
          (payload.installation.app_id != null &&
            String(payload.installation.app_id) !== config.appId) ||
          !id(repository) ||
          !id(job?.id) ||
          !id(job.run_id) ||
          (job.run_attempt != null && !id(job.run_attempt)) ||
          !["waiting", "queued", "in_progress", "completed"].includes(action) ||
          (createdAt !== null &&
            (typeof job.created_at !== "string" ||
              !Number.isFinite(createdAt))) ||
          (statusAt !== null &&
            (typeof timestamp !== "string" || !Number.isFinite(statusAt))) ||
          !Array.isArray(job.labels) ||
          !job.labels.every((label: unknown) => typeof label === "string") ||
          (job.conclusion != null && typeof job.conclusion !== "string") ||
          (job.runner_name != null && typeof job.runner_name !== "string")
        )
          return reply(400);
        const result = await store.runBatch([
          sameApp,
          ...receipt(delivery, event),
          recordJob({
            ...workflowIdentity(job),
            id: job.id,
            repository,
            installation,
            run: job.run_id,
            attempt: job.run_attempt ?? null,
            createdAt,
            statusAt,
            labels: job.labels,
            status: action,
            conclusion: job.conclusion ?? null,
            runnerName: job.runner_name ?? null,
          }),
        ]);
        if (result.at(-1)!.length) options.wake?.();
        const saved = result.at(-1)![0];
        if (
          saved &&
          (saved.lookup_at != null ||
            (saved.evidence_event == null &&
              ["waiting", "queued"].includes(action)))
        ) {
          void processPending();
        }
        return reply(204);
      }
      if (String(payload.installation.app_id) !== config.appId)
        return reply(400);
      // Revoke before acknowledgement. A later cancellation also fences an older discovery in flight.
      const args = { $id: installation };
      const changes: BatchStatement[] = [];
      let refresh = false;
      if (event === "installation" && action === "deleted") {
        changes.push({
          sql: "DELETE FROM github_installations WHERE installation_id = $id",
          args,
        });
      } else if (event === "installation" && action === "suspend") {
        changes.push(
          {
            sql: "UPDATE github_installations SET suspended_at = {{now}} WHERE installation_id = $id",
            args,
          },
          {
            sql: "UPDATE github_repositories SET enabled = 0 WHERE installation_id = $id",
            args,
          },
        );
      } else if (
        event === "installation_repositories" &&
        action === "removed"
      ) {
        // GitHub sends an empty list when an installation switches from all repositories to selected.
        if (!Array.isArray(payload.repositories_removed)) return reply(400);
        const removed = payload.repositories_removed.map(
          (repo: { id: number }) => repo?.id,
        );
        if (!removed.every(id)) return reply(400);
        changes.push({
          sql: `DELETE FROM github_repositories WHERE installation_id = $id
                AND ($removed = '[]' OR repository_id IN (SELECT value FROM json_each($removed)))`,
          args: { ...args, $removed: JSON.stringify(removed) },
        });
        refresh = !removed.length;
      } else refresh = true;
      const deliveryChanges = receipt(
        delivery,
        event,
        refresh ? installation : undefined,
      );
      if (changes.length) {
        await changeApp(store, sameApp, [
          ...deliveryChanges,
          ...(event === "installation"
            ? [
                {
                  sql: "UPDATE github_webhook_deliveries SET refresh_at = NULL WHERE installation_id = $id AND refresh_at IS NOT NULL",
                  args,
                },
              ]
            : []),
          ...changes,
        ]);
        tokens.clear();
      } else await store.runBatch([sameApp, ...deliveryChanges]);
      options.wake?.();
      if (refresh) void processPending();
      return reply(204);
    } catch (error) {
      if (
        error instanceof GuardFailedError &&
        error.guard === "github-duplicate"
      )
        return reply(204);
      return reply(error instanceof SyntaxError ? 400 : 503);
    }
  }
  async function jit(
    repositoryId: number,
    repository: string,
    name: string,
    labels: string[],
  ) {
    return provider.jit(
      await repositoryToken(repositoryId, "repo-jit"),
      repository,
      name,
      labels,
    );
  }
  // Only an ID returned for the exact, locally generated claim name can
  // enter cleanup. Never look up a registration by a user-provided name.
  async function cleanupJit(lease: LeaseIdentity) {
    const [, rows] = await store.runBatch([
      leaseGuard(lease),
      {
        sql: `SELECT c.claim_id, c.repository_id, c.jit_runner_id, repo.full_name, a.revision
            FROM runner_claims c JOIN runners r USING (runner_id)
            JOIN github_repositories repo ON repo.repository_id = c.repository_id
            JOIN github_installations i USING (installation_id) CROSS JOIN github_app_config a
            WHERE c.jit_runner_id IS NOT NULL AND c.jit_runner_name = 'mk-' || c.claim_id
              AND c.released = 1 AND (c.jit_cleanup_after IS NULL OR c.jit_cleanup_after <= {{now}})
              AND (c.dispatched_at IS NULL OR r.app_missing = 1 OR r.deleted_at IS NOT NULL
                   OR (c.wrapper_started_at IS NULL AND c.actual_github_id IS NULL AND c.expires_at <= {{now}}))
              AND repo.enabled = 1 AND i.suspended_at IS NULL AND a.encrypted_config IS NOT NULL
            ORDER BY c.jit_cleanup_after, c.claimed_at LIMIT 4`,
      },
    ]);
    await Promise.all(
      rows!.map(async (row) => {
        const args = { $claim: row.claim_id, $id: row.jit_runner_id };
        const fence = [leaseGuard(lease), revisionGuard(Number(row.revision))];
        const [, , claimed] = await store.runBatch([
          ...fence,
          {
            sql: `UPDATE runner_claims SET jit_cleanup_after = {{now}} + 60000
              WHERE claim_id = $claim AND jit_runner_id = $id
                AND (jit_cleanup_after IS NULL OR jit_cleanup_after <= {{now}}) RETURNING claim_id`,
            args,
          },
        ]);
        if (!claimed!.length) return;
        const token = await repositoryToken(
          Number(row.repository_id),
          "repo-jit",
        );
        await store.runBatch(fence);
        await provider.removeJit(
          token,
          String(row.full_name),
          Number(row.jit_runner_id),
        );
        await store.runBatch([
          leaseGuard(lease),
          {
            sql: "UPDATE runner_claims SET jit_runner_id = NULL WHERE claim_id = $claim AND jit_runner_id = $id",
            args,
          },
        ]);
      }),
    );
  }

  return {
    settings,
    events,
    repositoryToken,
    processPending,
    resumePending,
    reconcile,
    jit,
    cleanupJit,
  };
}
