import {
  ProviderError,
  providerHttp,
  type ApiMeter,
  type ProviderFetch,
} from "./http.ts";

export interface UpgradeSmokeTarget {
  requestId: string;
  appId: string;
  podId: string;
  queue: string;
  /** The registration seen at dispatch. A packed pod's sibling agents share its queue, app and pod tags. */
  agentId: string;
}

/**
 * A passed smoke job names the agent that ran it. Any agent in the target pod can take the job, so the caller
 * proves that this agent's registration belongs to the target app, pod and queue.
 */
export type UpgradeSmokeResult = "pending" | "failed" | { agentId: string };

export interface UpgradeSmoke {
  matchesCluster(clusterId: string): Promise<boolean>;
  start(target: UpgradeSmokeTarget): Promise<void>;
  read(target: UpgradeSmokeTarget): Promise<UpgradeSmokeResult>;
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const stepKey = "magickites-upgrade-smoke";
const receipt = "magickites-upgrade";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Trigger one trusted Buildkite pipeline and find its exact build after a lost response or redeploy. */
export class BuildkiteUpgradeSmoke implements UpgradeSmoke {
  readonly #url: URL;
  readonly #pipelineUrl: URL;
  readonly #headers: HeadersInit;
  readonly #fetch: ProviderFetch;
  readonly #http: ReturnType<typeof providerHttp>;

  constructor(options: {
    organization: string;
    pipeline: string;
    token: string;
    fetch?: ProviderFetch;
    meter?: ApiMeter;
  }) {
    if (
      !identifier.test(options.organization) ||
      !identifier.test(options.pipeline)
    )
      throw new ProviderError("invalid-request");
    this.#pipelineUrl = new URL(
      `/v2/organizations/${options.organization}/pipelines/${options.pipeline}`,
      "https://api.buildkite.com",
    );
    this.#url = new URL(`${this.#pipelineUrl.href}/builds`);
    this.#headers = {
      Accept: "application/json",
      Authorization: `Bearer ${options.token}`,
    };
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#http = providerHttp(options.meter);
  }

  async matchesCluster(clusterId: string): Promise<boolean> {
    const pipeline = record(
      await this.#http.readJson({
        url: this.#pipelineUrl,
        headers: this.#headers,
        purpose: "releases",
        fetch: this.#fetch,
      }),
    );
    return (
      typeof pipeline?.cluster_id === "string" &&
      pipeline.cluster_id.toLowerCase() === clusterId.toLowerCase()
    );
  }

  async start(target: UpgradeSmokeTarget): Promise<void> {
    if (
      ![target.appId, target.podId, target.queue, target.requestId].every(
        (value) => identifier.test(value),
      )
    ) {
      throw new ProviderError("invalid-request");
    }
    await this.#http.write({
      url: this.#url,
      method: "POST",
      purpose: "releases",
      fetch: this.#fetch,
      headers: this.#headers,
      body: {
        branch: "main",
        commit: "HEAD",
        clean_checkout: true,
        message: "MagicKites upgrade smoke check",
        meta_data: { [receipt]: target.requestId },
        env: {
          MAGICKITES_SMOKE_APP: target.appId,
          MAGICKITES_SMOKE_POD: target.podId,
          MAGICKITES_SMOKE_QUEUE: target.queue,
        },
      },
    });
  }

  async read(target: UpgradeSmokeTarget): Promise<UpgradeSmokeResult> {
    const url = new URL(this.#url);
    url.searchParams.set(`meta_data[${receipt}]`, target.requestId);
    url.searchParams.set("per_page", "2");
    const data = await this.#http.readJson({
      url,
      headers: this.#headers,
      purpose: "releases",
      fetch: this.#fetch,
    });
    if (!Array.isArray(data)) throw new ProviderError("invalid-response");
    const builds = data
      .map(record)
      .filter(
        (build) => record(build?.meta_data)?.[receipt] === target.requestId,
      );
    if (builds.length === 0) return "pending";
    if (builds.length !== 1) return "failed";
    const build = builds[0]!;
    if (
      ["failed", "canceled", "skipped", "not_run"].includes(String(build.state))
    )
      return "failed";
    if (build.state !== "passed") return "pending";
    if (!Array.isArray(build.jobs)) throw new ProviderError("invalid-response");
    const jobs = build.jobs
      .map(record)
      .filter((job) => job?.type === "script" && job.step_key === stepKey);
    if (jobs.length !== 1) return "failed";
    const job = jobs[0]!;
    const rules = job.agent_query_rules;
    const expectedRules = [
      `queue=${target.queue}`,
      `bunny-app-id=${target.appId}`,
      `bunny-pod-id=${target.podId}`,
    ];
    const agentId = record(job.agent)?.id;
    return job.state === "passed" &&
      job.exit_status === 0 &&
      typeof agentId === "string" &&
      Array.isArray(rules) &&
      expectedRules.every((rule) => rules.includes(rule))
      ? { agentId }
      : "failed";
  }
}
