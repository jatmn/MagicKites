import {
  headRepository,
  linkedPull,
  login,
  triggerEvidence,
  type TriggerRun,
} from "./github-trigger.ts";
import { createPrivateKey, sign } from "node:crypto";
import {
  ProviderError,
  readProviderJson,
  readProviderResponse,
  sendProviderWrite,
  type ProviderFetch,
} from "./http.ts";

export interface AppConfig {
  appId: string;
  privateKey: string;
  webhookSecret: string;
}
export interface Installation {
  id: number;
  login: string;
  type: "User" | "Organization";
  suspendedAt: number | null;
}
export interface Repository {
  id: number;
  fullName: string;
  private: boolean;
  installationId: number;
}
export type AppPurpose = "pulls" | "jobs" | "repo-jit" | "org-jit";

function check(ok: unknown): asserts ok {
  if (!ok) throw new ProviderError("invalid-response");
}

function positive(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function jwt(config: AppConfig, now: number) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const seconds = Math.floor(now / 1000);
  const payload =
    encode({ alg: "RS256", typ: "JWT" }) +
    "." +
    encode({ iss: config.appId, iat: seconds - 60, exp: seconds + 540 });
  const key = createPrivateKey(config.privateKey);
  check(key.asymmetricKeyType === "rsa");
  return (
    payload +
    "." +
    sign("RSA-SHA256", Buffer.from(payload), key).toString("base64url")
  );
}

const api = "https://api.github.com";
function headers(token: string) {
  return {
    "User-Agent": "MagicKites",
    Authorization: "Bearer " + token,
    "X-GitHub-Api-Version": "2026-03-10",
  };
}

export function githubAppProvider(fetch: ProviderFetch, now: () => number) {
  async function token(
    config: AppConfig,
    installation: number,
    permissions: Record<string, string>,
    signal: AbortSignal,
    repositoryId?: number,
  ) {
    const { data } = await sendProviderWrite({
      fetch,
      signal,
      url: new URL(
        api + "/app/installations/" + installation + "/access_tokens",
      ),
      method: "POST",
      headers: headers(jwt(config, now())),
      body: {
        permissions,
        ...(repositoryId === undefined
          ? {}
          : { repository_ids: [repositoryId] }),
      },
    });
    const result = data as { token: string; expires_at: string };
    const expiresAt = Date.parse(result?.expires_at);
    check(
      typeof result?.token === "string" &&
        result.token &&
        expiresAt > now() + 60_000,
    );
    return { token: result.token, expiresAt };
  }

  async function pages(
    path: string,
    bearer: string,
    signal: AbortSignal,
    visit: (row: unknown) => void,
  ) {
    // Only advance the page on the original GitHub resource. Never forward credentials to a Link URL.
    for (let page = 1; ; page++) {
      const result = await readProviderResponse({
        fetch,
        signal,
        url: new URL(api + path + "?per_page=100&page=" + page),
        headers: headers(bearer),
        retry: false,
      });
      const rows =
        path === "/app/installations"
          ? result.data
          : (result.data as { repositories: unknown[] })?.repositories;
      check(Array.isArray(rows));
      for (const row of rows) visit(row);
      if (!result.headers.get("Link")?.includes('rel="next"')) return;
    }
  }

  async function inventory(
    config: AppConfig,
    signal: AbortSignal,
    single?: number,
  ) {
    const installations: Installation[] = [];
    const repositories: Repository[] = [];
    function add(row: unknown) {
      const item = row as {
        id: number;
        account: { type: string; login: string };
        suspended_at: string | null;
      };
      if (single === undefined && item?.account?.type === "Enterprise") return;
      check(single === undefined || item?.id === single);
      check(
        positive(item?.id) &&
          (item.account?.type === "User" ||
            item.account?.type === "Organization") &&
          typeof item.account.login === "string" &&
          item.account.login.length > 0,
      );
      const suspendedAt =
        item.suspended_at == null ? null : Date.parse(item.suspended_at);
      check(suspendedAt === null || Number.isFinite(suspendedAt));
      installations.push({
        id: item.id,
        login: item.account.login,
        type: item.account.type,
        suspendedAt,
      });
    }
    const bearer = jwt(config, now());
    if (single === undefined)
      await pages("/app/installations", bearer, signal, add);
    else
      add(
        await readProviderJson({
          fetch,
          signal,
          url: new URL(api + "/app/installations/" + single),
          headers: headers(bearer),
          retry: false,
        }),
      );
    // Discovery needs the installation's selected repository list. This transient token
    // can read metadata only and never enters the job or runner token cache.
    let index = 0;
    async function collect() {
      while (index < installations.length) {
        const installation = installations[index++]!;
        if (installation.suspendedAt !== null) continue;
        const metadata = await token(
          config,
          installation.id,
          { metadata: "read" },
          signal,
        );
        await pages(
          "/installation/repositories",
          metadata.token,
          signal,
          (row) => {
            const repo = row as {
              id: number;
              full_name: string;
              private: boolean;
            };
            check(
              positive(repo?.id) &&
                typeof repo.full_name === "string" &&
                typeof repo.private === "boolean",
            );
            repositories.push({
              id: repo.id,
              installationId: installation.id,
              fullName: repo.full_name,
              private: repo.private,
            });
          },
        );
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(4, installations.length) }, collect),
    );
    return { installations, repositories };
  }

  function repositoryToken(
    config: AppConfig,
    installation: number,
    repository: number,
    purpose: AppPurpose,
  ) {
    const permissions: Record<AppPurpose, Record<string, string>> = {
      pulls: { pull_requests: "read" },
      jobs: { actions: "read", metadata: "read" },
      "repo-jit": { administration: "write" },
      "org-jit": { organization_self_hosted_runners: "write" },
    };
    return token(
      config,
      installation,
      permissions[purpose],
      AbortSignal.timeout(5000),
      repository,
    );
  }
  /** A workflow_job delivery omits the run's trigger and actors. Never use the sender as the run actor. */
  async function jobRun(
    bearer: string,
    repository: string,
    job: number,
    run: number,
    attempt: number | null,
    createdAt: number | null,
    policy?: {
      repository: number;
      issue: number | null;
      pullToken(): Promise<string>;
    },
  ) {
    check(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository));
    const signal = AbortSignal.timeout(8000);
    const get = (path: string) =>
      readProviderJson({
        fetch,
        signal,
        url: new URL(api + "/repos/" + repository + "/actions/" + path),
        headers: headers(bearer),
        retry: false,
      });
    if (attempt === null || createdAt === null) {
      const row = (await get("jobs/" + job)) as {
        id: number;
        run_id: number;
        run_attempt: number;
        created_at: string;
      };
      check(row?.id === job && row.run_id === run);
      attempt ??= row.run_attempt;
      createdAt ??= Date.parse(row.created_at);
      check(positive(attempt) && Number.isFinite(createdAt));
    }
    const data = (await get(
      "runs/" + run + "/attempts/" + attempt,
    )) as TriggerRun;
    check(
      data?.id === run &&
        data.run_attempt === attempt &&
        typeof data.event === "string" &&
        data.event,
    );
    const evidence = policy
      ? await triggerEvidence(
          data,
          policy.repository,
          api + "/repos/" + repository,
          fetch,
          headers(bearer),
          async () => headers(await policy.pullToken()),
          signal,
          policy.issue,
        )
      : undefined;
    return {
      attempt,
      createdAt,
      event: data.event,
      actor: login(data.actor),
      triggeringActor: login(data.triggering_actor),
      // A fork PR run omits the link. Use the PR the evidence lookup verified.
      pullNumber: evidence?.pull ?? linkedPull(data),
      headRepository: headRepository(data),
      evidence,
    };
  }

  async function jit(
    bearer: string,
    repository: string,
    name: string,
    labels: string[],
  ) {
    check(
      /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(repository) &&
        !/\/\.{1,2}$/.test(repository),
    );
    const { status, data } = await sendProviderWrite({
      fetch,
      signal: AbortSignal.timeout(8000),
      method: "POST",
      headers: headers(bearer),
      url: new URL(
        api + "/repos/" + repository + "/actions/runners/generate-jitconfig",
      ),
      body: {
        name,
        runner_group_id: 1,
        labels,
        work_folder: "/var/lib/buildkite-agent/builds",
      },
    });
    const result = data as {
      runner: { id: number; name: string };
      encoded_jit_config: string;
    };
    check(
      status === 201 &&
        result?.runner?.name === name &&
        positive(result.runner.id) &&
        typeof result.encoded_jit_config === "string" &&
        /^[a-zA-Z0-9_+/-]+=*$/.test(result.encoded_jit_config),
    );
    return { id: result.runner.id, config: result.encoded_jit_config };
  }

  async function removeJit(bearer: string, repository: string, runner: number) {
    check(
      /^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(repository) &&
        !/\/\.{1,2}$/.test(repository) &&
        positive(runner),
    );
    try {
      const { status } = await sendProviderWrite({
        fetch,
        signal: AbortSignal.timeout(8000),
        method: "DELETE",
        headers: headers(bearer),
        url: new URL(
          api + "/repos/" + repository + "/actions/runners/" + runner,
        ),
      });
      check(status === 204);
    } catch (error) {
      // A one-job registration may already have been removed by GitHub.
      if (!(error instanceof ProviderError && error.kind === "not-found"))
        throw error;
    }
  }

  return { inventory, repositoryToken, jobRun, jit, removeJit };
}

/** Keep a small, typed subset of the job identity shared by deliveries and polling. */
export function workflowIdentity(row: Record<string, unknown>) {
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const start = Date.parse(text(row.started_at) ?? "");
  return {
    startedAt: Number.isFinite(start) ? start : null,
    workflow: text(row.workflow_name),
    branch: text(row.head_branch),
    label: text(row.name),
    failedStep: failedStep(row.steps, text(row.conclusion)),
  };
}

/** The first step that ended the job the way the job itself ended. */
function failedStep(steps: unknown, conclusion: string | null) {
  if (!Array.isArray(steps) || !conclusion || conclusion === "success")
    return null;
  const ending =
    conclusion === "cancelled"
      ? ["cancelled"]
      : conclusion === "timed_out"
        ? ["timed_out", "cancelled", "failure"]
        : ["failure", "timed_out"];
  for (const step of steps) {
    const { name, conclusion: ended } = (step ?? {}) as Record<string, unknown>;
    if (typeof ended === "string" && ending.includes(ended))
      return typeof name === "string" && name.trim()
        ? name.trim().slice(0, 200)
        : null;
  }
  return null;
}

interface Run {
  id: number;
  attempt: number;
  metadata?: {
    event: string;
    actor: string | null;
    triggeringActor: string | null;
  };
}
export interface RunCache {
  tag: string;
  runs: Run[];
}

function parseRun(value: unknown): Run {
  const row = value as {
    id: number;
    run_attempt: number;
    event?: string;
    actor?: { login: string };
    triggering_actor?: { login: string };
  };
  check(positive(row?.id) && positive(row.run_attempt));
  const login = (user?: { login: string }) =>
    typeof user?.login === "string" ? user.login : null;
  const metadata =
    typeof row.event === "string" && row.event
      ? {
          event: row.event,
          actor: login(row.actor),
          triggeringActor: login(row.triggering_actor),
        }
      : undefined;
  return {
    id: row.id,
    attempt: row.run_attempt,
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function parseJob(value: unknown, run?: Run) {
  const row = value as {
    id: number;
    run_id: number;
    run_attempt: number;
    labels: string[];
    status: string;
    conclusion?: string;
    runner_name?: string;
    created_at: string;
    started_at?: string;
    completed_at?: string;
  };
  check(positive(row?.id) && positive(row.run_id) && positive(row.run_attempt));
  check(!run || (row.run_id === run.id && row.run_attempt === run.attempt));
  check(
    Array.isArray(row.labels) &&
      row.labels.every((label) => typeof label === "string"),
  );
  check(row.conclusion == null || typeof row.conclusion === "string");
  check(row.runner_name == null || typeof row.runner_name === "string");
  const status = ["pending", "requested"].includes(row.status)
    ? "waiting"
    : row.status;
  check(["waiting", "queued", "in_progress", "completed"].includes(status));
  const timestamp =
    status === "completed"
      ? row.completed_at
      : status === "in_progress"
        ? row.started_at
        : row.created_at;
  const statusAt = timestamp == null ? null : Date.parse(timestamp);
  const createdAt = Date.parse(row.created_at);
  check(typeof row.created_at === "string" && Number.isFinite(createdAt));
  check(
    statusAt === null ||
      (typeof timestamp === "string" && Number.isFinite(statusAt)),
  );
  return {
    ...workflowIdentity(row),
    id: row.id,
    run: row.run_id,
    attempt: row.run_attempt,
    labels: row.labels,
    status,
    statusAt,
    createdAt,
    conclusion: row.conclusion ?? null,
    runnerName: row.runner_name ?? null,
    metadata: run?.metadata,
  };
}

/** A run can gain jobs without changing its own representation. Revalidate only the run lists. */
export function workflowReader(
  fetch: ProviderFetch,
  repository: string,
  bearer: string,
) {
  check(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository));
  async function get(path: string, tag?: string) {
    const response = await fetch(
      new URL(api + "/repos/" + repository + "/actions/" + path),
      {
        headers: {
          ...headers(bearer),
          ...(tag ? { "If-None-Match": tag } : {}),
        },
        signal: AbortSignal.timeout(8000),
        redirect: "error",
      },
    );
    if (!response.ok && !(response.status === 304 && tag)) {
      await response.body?.cancel();
      throw new ProviderError(
        response.status === 404 ? "not-found" : "unavailable",
        response.status,
      );
    }
    return response;
  }

  async function runs(status: "queued" | "in_progress", cache?: RunCache) {
    const rows: Run[] = [];
    for (let page = 1; ; page++) {
      const response = await get(
        `runs?status=${status}&per_page=100&page=${page}`,
        page === 1 ? cache?.tag : undefined,
      );
      if (response.status === 304) return { rows: cache!.runs, cache };
      const data = (await response.json()) as { workflow_runs: unknown[] };
      check(Array.isArray(data?.workflow_runs));
      rows.push(...data.workflow_runs.map(parseRun));
      if (!response.headers.get("Link")?.includes('rel="next"')) {
        // A first-page validator says nothing about changes on subsequent pages.
        const tag = page === 1 && response.headers.get("ETag");
        return { rows, cache: tag ? { tag, runs: rows } : undefined };
      }
    }
  }

  async function* jobs(run: Run) {
    for (let page = 1; ; page++) {
      const response = await get(
        `runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100&page=${page}`,
      );
      const data = (await response.json()) as { jobs: unknown[] };
      check(Array.isArray(data?.jobs));
      yield data.jobs.map((row) => parseJob(row, run));
      if (!response.headers.get("Link")?.includes('rel="next"')) return;
    }
  }

  async function job(id: number) {
    const row = parseJob(await (await get("jobs/" + id)).json());
    check(row.id === id);
    return row;
  }

  return { runs, jobs, job };
}
