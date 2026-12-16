import { setTimeout as delay } from "node:timers/promises";
import {
  GuardFailedError,
  leaseGuard,
  type BatchRunner,
  type BatchRow,
  type BatchStatement,
} from "../../../packages/control/store/batch.ts";
import type { LeaseIdentity } from "../../../packages/control/store/contracts.ts";
import { revisionGuard } from "../../../packages/control/store/github-app.ts";
import {
  recordJob,
  type WorkflowJob,
} from "../../../packages/control/store/github-jobs.ts";
import {
  workflowReader,
  type RunCache,
} from "../../../packages/providers/github-app.ts";
import {
  ProviderError,
  type ProviderFetch,
} from "../../../packages/providers/http.ts";

const minute = 60_000;
const expire: BatchStatement = {
  sql: `UPDATE github_jobs SET status = 'completed', conclusion = 'expired'
        WHERE status = 'queued' AND coalesce(created_at, received_at) < {{now}} - 86400000
          AND EXISTS (SELECT 1 FROM github_repositories r JOIN github_installations USING (installation_id)
            WHERE r.repository_id = github_jobs.repository_id AND r.installation_id = github_jobs.installation_id
              AND enabled = 1 AND suspended_at IS NULL)`,
};

class Throttled extends Error {}

/** The poller shares one durable budget per installation, including its token requests. */
function pacedFetch(
  fetch: ProviderFetch,
  installation: number,
  batch: (statements: BatchStatement[]) => Promise<BatchRow[][]>,
) {
  const args = { $installation: installation };
  let limited = false;
  async function request(url: URL, init: RequestInit) {
    if (limited) throw new Throttled();
    // One request per second with an initial burst of 60 leaves headroom for webhook enrichment.
    const [budget] = await batch([
      {
        sql: `INSERT INTO github_poll_budget (installation_id, next_at) VALUES ($installation, {{now}} - 59000)
            ON CONFLICT(installation_id) DO UPDATE SET next_at = max(next_at, {{now}} - 60000) + 1000
            RETURNING next_at - {{now}} AS wait, strikes`,
        args,
      },
    ]);
    const wait = Number(budget![0]!.wait);
    if (wait > 0) {
      await delay(wait, undefined, { signal: init.signal ?? undefined });
      await batch([]); // Check the lease and repository revision after waiting.
    }
    const response = await fetch(url, init);
    const retry = Number(response.headers.get("Retry-After")) * 1000;
    const exhausted = response.headers.get("X-RateLimit-Remaining") === "0";
    // GitHub also uses 403 for ordinary permission failures. Only a throttle should stop sibling repositories.
    if (response.status === 403 && !exhausted && !(retry > 0)) {
      const body = (await response.json().catch(() => null)) as {
        message?: string;
      } | null;
      if (body?.message && !/rate limit|abuse detection/i.test(body.message))
        throw new ProviderError("forbidden", 403);
    }
    const denied = response.status === 429 || response.status === 403;
    limited = denied || exhausted || retry > 0;
    if (limited) {
      const reset = exhausted
        ? Number(response.headers.get("X-RateLimit-Reset")) * 1000
        : 0;
      const fallback = minute * 2 ** Math.min(6, Number(budget![0]!.strikes));
      await batch([
        {
          sql: `UPDATE github_repositories SET rate_limited_until =
                max($reset, {{now}} + CASE WHEN $retry > 0 THEN $retry WHEN $reset > {{now}} THEN 0 ELSE $fallback END)
              WHERE installation_id = $installation`,
          args: {
            ...args,
            $reset: Number.isSafeInteger(reset) ? reset : 0,
            $retry: Number.isSafeInteger(retry) ? retry : 0,
            $fallback: fallback,
          },
        },
        {
          sql: "UPDATE github_poll_budget SET strikes = strikes + 1 WHERE installation_id = $installation",
          args,
        },
      ]);
      if (denied || (!response.ok && response.status !== 304)) {
        if (!response.bodyUsed) await response.body?.cancel();
        throw new Throttled();
      }
    }
    // Authorized conditional 304s use no primary quota. Retain a quarter
    // charge to pace even an installation with only unchanged run lists.
    if (
      !limited &&
      response.status === 304 &&
      new Headers(init.headers).has("If-None-Match")
    ) {
      await batch([
        {
          sql: "UPDATE github_poll_budget SET next_at = next_at - 750 WHERE installation_id = $installation",
          args,
        },
      ]);
    }
    return response;
  }
  return { request, limited: () => limited };
}

export function createGitHubReconciler(options: {
  store: BatchRunner;
  fetch: ProviderFetch;
  now: () => number;
  token: (repository: number, fetch: ProviderFetch) => Promise<string>;
  wake?: () => void;
  onJobs(): void;
  log?: (event: string) => void;
}) {
  async function scan(row: BatchRow, lease: LeaseIdentity) {
    const repository = Number(row.repository_id);
    const installation = Number(row.installation_id);
    const batch = async (statements: BatchStatement[]) =>
      (
        await options.store.runBatch([
          leaseGuard(lease),
          revisionGuard(Number(row.revision)),
          ...statements,
        ])
      ).slice(2);
    const pace = pacedFetch(options.fetch, installation, batch);
    const bearer = await options
      .token(repository, pace.request)
      .catch((error) => {
        // The token writer deliberately normalizes transport errors.
        if (pace.limited()) throw new Throttled();
        throw error;
      });
    const reader = workflowReader(pace.request, String(row.full_name), bearer);
    const cache: Partial<Record<"queued" | "in_progress", RunCache>> =
      JSON.parse(String(row.reconcile_etag ?? "{}"));
    const seen = new Set<number>();
    const runs = new Set<string>();
    const save = (
      job: Omit<WorkflowJob, "repository" | "installation" | "metadata"> & {
        metadata?: WorkflowJob["metadata"] | undefined;
      },
    ) => {
      const { metadata, ...rest } = job;
      return recordJob({
        ...rest,
        ...(metadata !== undefined ? { metadata } : {}),
        repository,
        installation,
      });
    };
    for (const status of ["queued", "in_progress"] as const) {
      const result = await reader.runs(status, cache[status]);
      if (result.cache !== undefined) cache[status] = result.cache;
      else delete cache[status];
      for (const run of result.rows) {
        const key = run.id + "/" + run.attempt;
        if (runs.has(key)) continue;
        runs.add(key);
        for await (const jobs of reader.jobs(run)) {
          if (
            jobs.length &&
            (await batch(jobs.map(save))).some((rows) => rows.length)
          )
            options.wake?.();
          for (const job of jobs) seen.add(job.id);
        }
      }
    }

    // A finished run drops off both lists. Absence alone never proves completion.
    const args = { $repo: repository, $installation: installation };
    const [open] = await batch([
      {
        sql: `SELECT job_id, status, received_at FROM github_jobs WHERE repository_id = $repo AND installation_id = $installation
            AND status <> 'completed' AND (direct_after IS NULL OR direct_after <= {{now}})`,
        args,
      },
    ]);
    for (const job of open!) {
      const id = Number(job.job_id);
      if (seen.has(id)) continue;
      // Keep a delayed lookup from postponing a newer webhook transition.
      const defer = (delay: number): BatchStatement => ({
        sql: `UPDATE github_jobs SET direct_after = {{now}} + $delay
              WHERE job_id = $id AND repository_id = $repo AND installation_id = $installation
                AND status = $status AND received_at = $received`,
        args: {
          ...args,
          $id: id,
          $status: String(job.status),
          $received: Number(job.received_at),
          $delay: delay,
        },
      });
      try {
        const current = await reader.job(id);
        const [changes] = await batch(
          current.status === "waiting" && job.status === "waiting"
            ? [save(current), defer(5 * minute)]
            : [save(current)],
        );
        if (changes!.length) options.wake?.();
      } catch (error) {
        if (!(error instanceof ProviderError) || error.kind !== "not-found")
          throw error;
        // Both run lists succeeded. A deleted job should not fail the entire repository.
        await batch([defer(15 * minute)]);
      }
    }
    await batch([
      {
        sql: `UPDATE github_repositories SET last_reconciled_at = {{now}}, reconcile_etag = $cache,
              reconcile_after = {{now}} + $interval,
              rate_limited_until = CASE WHEN rate_limited_until > {{now}} THEN rate_limited_until END
            WHERE repository_id = $repo`,
        args: {
          $repo: repository,
          $cache: JSON.stringify(cache),
          $interval: runs.size ? minute : 5 * minute,
        },
      },
      {
        sql: `UPDATE github_poll_budget SET strikes = 0 WHERE installation_id = $installation AND NOT EXISTS
            (SELECT 1 FROM github_repositories WHERE installation_id = $installation AND rate_limited_until > {{now}})`,
        args: { $installation: installation },
      },
    ]);
    return pace.limited();
  }

  async function poll(lease: LeaseIdentity, force: boolean) {
    const [, , rows] = await options.store.runBatch([
      leaseGuard(lease),
      {
        sql: `UPDATE github_repositories SET reconcile_started_at = {{now}} WHERE enabled = 1 AND reconcile_started_at IS NULL`,
      },
      {
        sql: `SELECT r.repository_id, r.installation_id, full_name, reconcile_etag, revision
            FROM github_app_config CROSS JOIN github_repositories r JOIN github_installations USING (installation_id)
            WHERE encrypted_config IS NOT NULL AND enabled = 1 AND suspended_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM github_repositories other WHERE other.installation_id = r.installation_id
                AND other.rate_limited_until > {{now}})
              AND ($force OR reconcile_after IS NULL OR reconcile_after <= {{now}} OR EXISTS (
                SELECT 1 FROM github_jobs j WHERE j.repository_id = r.repository_id AND j.installation_id = r.installation_id
                AND j.status <> 'completed' AND j.status <> 'waiting'
                AND (j.direct_after IS NULL OR j.direct_after <= {{now}})))
            ORDER BY last_reconciled_at, r.repository_id`,
        args: { $force: Number(force) },
      },
    ]);
    const groups = new Map<number, BatchRow[]>();
    for (const row of rows!) {
      const installation = Number(row.installation_id);
      if (!groups.has(installation)) groups.set(installation, []);
      groups.get(installation)!.push(row);
    }
    const remaining = groups.values();
    async function work() {
      for (const group of remaining) {
        for (const row of group) {
          try {
            if (await scan(row, lease)) break;
          } catch (error) {
            if (error instanceof GuardFailedError) return;
            if (error instanceof Throttled) break;
            options.log?.("github-reconcile-error");
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, groups.size) }, work));
    // Give outstanding jobs a final direct lookup before local expiry removes
    // them from the open set. A throttled installation must still age out.
    await options.store.runBatch([leaseGuard(lease), expire]);
    if (groups.size) options.onJobs();
  }

  let next = 0;
  let active: { fence: number; task: Promise<void> } | undefined;
  return function reconcile(
    lease: LeaseIdentity,
    acquired: boolean,
  ): Promise<void> {
    if (active?.fence === lease.fence) return active.task;
    if (!acquired && options.now() < next) return Promise.resolve();
    next = options.now() + minute;
    const task = poll(lease, acquired)
      .catch((error) => {
        if (!(error instanceof GuardFailedError))
          options.log?.("github-reconcile-error");
      })
      .finally(() => {
        if (active?.task === task) active = undefined;
      });
    active = { fence: lease.fence, task };
    return task;
  };
}
