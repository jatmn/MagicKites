import { parseArgs } from "node:util";
import { ConfigError, readConfig } from "../apps/manager/server/config.ts";
import { checkBunnyDatabase } from "../packages/control/store/bunny.ts";
import { BuildkiteReadClient } from "../packages/providers/buildkite.ts";
import { BunnyClient, type BunnyImageReference } from "../packages/providers/bunny.ts";
import { ProviderError, providerErrorKind } from "../packages/providers/http.ts";

const usage = `Usage:
  bun --no-env-file --env-file=<private-env-file> tools/managed-preflight.ts
      --cluster <uuid> --queue <key> --region <code> --registry <id>
      --manager-image <namespace/name:tag> --runner-image <namespace/name:tag>
      [--private-github <owner/repo>] [--generate-agent-token]

Use the planned manager environment. For private GitHub.com App checkout, an
optional BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN can read repository connections
without granting that scope to the deployed manager. Use --generate-agent-token
to check write_clusters for dashboard token generation. See docs/managed-deployment.md.`;

type Check = { status: "PASS" | "FAIL" | "MANUAL"; detail: string };
const pass = (detail: string): Check => ({ status: "PASS", detail });
const fail = (detail: string): Check => ({ status: "FAIL", detail });
const manual = (detail: string): Check => ({ status: "MANUAL", detail });

function imageReference(value: string | undefined): BunnyImageReference | undefined {
  const match = /^([a-z0-9][a-z0-9./_-]{0,99})\/([a-z0-9][a-z0-9._-]{0,99}):([a-zA-Z0-9][a-zA-Z0-9._-]{0,99})$/.exec(value ?? "");
  return match ? { namespace: match[1]!, name: match[2]!, tag: match[3]! } : undefined;
}

function readOptions(args: string[]) {
  const { values } = parseArgs({ args, options: {
    cluster: { type: "string" }, queue: { type: "string" },
    region: { type: "string" }, registry: { type: "string" },
    "manager-image": { type: "string" }, "runner-image": { type: "string" }, "private-github": { type: "string" },
    "generate-agent-token": { type: "boolean", default: false },
  } });
  const { cluster, queue, region, registry, "private-github": repository, "generate-agent-token": generateAgentToken } = values;
  const manager = imageReference(values["manager-image"]);
  const runner = imageReference(values["runner-image"]);
  if (!cluster || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cluster) ||
      !queue || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(queue) ||
      !region || !/^[A-Za-z0-9-]{1,32}$/.test(region) ||
      !registry || !/^(?:[0-9]{1,20}|dockerhub|github)$/.test(registry) || !manager || !runner ||
      (repository !== undefined && !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repository))) {
    throw new Error("Invalid preflight options");
  }
  return { cluster, queue, region, registry, manager, runner, repository, generateAgentToken };
}

async function runCheck(check: () => Promise<Check>, recovery: string, manualOnPermission?: string): Promise<Check> {
  try {
    return await check();
  } catch (error) {
    if (manualOnPermission && error instanceof ProviderError && (error.status === 401 || error.status === 403)) {
      return manual(manualOnPermission);
    }
    return fail(`${providerErrorKind(error)}. ${recovery}`);
  }
}

async function checkImages(bunny: BunnyClient, options: ReturnType<typeof readOptions>, signal: AbortSignal) {
  const { registry, manager, runner } = options;
  const registryManual = "The scoped key cannot read registry details. In Bunny Magic Containers, select the registry and compare the Linux AMD64 image digests with your published images.";
  const images = ([["Manager", manager], ["Runner", runner]] as const).map(([role, image]) => runCheck(async () => {
    const digest = await bunny.resolveImageDigest(registry, image, signal);
    return pass(`${role} image resolves to ${digest}. Compare it with the published Linux AMD64 digest.`);
  }, `${role} image lookup failed. Check the Bunny registry ID, pull credentials, repository and version tag.`, `${role} image. ${registryManual}`));
  return Promise.all(images);
}

async function checkGitHubRepository(reader: BuildkiteReadClient, repository: string, signal: AbortSignal): Promise<Check> {
  const settings = "In Buildkite organization Settings → Repository Providers, select GitHub with full access and grant the Buildkite app access to the pilot repository.";
  return runCheck(async () => {
    switch (await reader.checkGitHubCodeAccess(repository, signal)) {
      case "available":
        return pass("A full-access Buildkite GitHub connection can see the pilot repository.");
      case "missing-provider":
        return fail(`Buildkite has no confirmed full-access GitHub connection. ${settings} GitHub (Limited Access) cannot supply checkout credentials.`);
      case "missing-repository":
        return fail(`The full-access connections did not list the pilot repository. ${settings}`);
      case "unverified":
        return manual(`Buildkite did not expose the installation's code access. ${settings}`);
    }
  }, `Buildkite repository lookup failed. Confirm repository permissions or retry the read after Buildkite recovers. ${settings}`,
  `The token cannot read Buildkite repository connections. Use an organization-admin preflight token with read_organization_repository_connections or verify directly. ${settings}`);
}

export async function runManagedPreflight(
  args: string[],
  environment: Record<string, string | undefined>,
  report: (message: string) => void = console.log,
  request: typeof fetch = fetch,
): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    report(usage);
    return 0;
  }
  let options: ReturnType<typeof readOptions>;
  try {
    options = readOptions(args);
  } catch {
    report("FAIL Provide the cluster UUID, queue key, region, registry, and both image references. Use owner/repo for an optional private GitHub checkout.");
    report(usage);
    return 64;
  }
  let config: ReturnType<typeof readConfig>;
  try {
    config = readConfig(environment);
  } catch (error) {
    report(`FAIL Manager environment. ${error instanceof ConfigError ? error.message : "Could not validate variables."} Update the planned manager environment and rerun.`);
    return 64;
  }
  if (!config.grants.hasInstallationAdmin()) {
    report("FAIL Manager grants. Add the initial numeric GitHub account ID as <id>:admin:* in BK_BUNNY_GRANTS.");
    return 64;
  }
  const repositoryToken = environment.BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN?.trim() || config.buildkiteApiToken;
  if (options.repository && !/^[\x21-\x7e]+$/.test(repositoryToken)) {
    report("FAIL BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN. Use a valid token or leave it unset for the manual check.");
    return 64;
  }

  report("PASS Manager environment and installation Admin grant are valid.");
  const signal = AbortSignal.timeout(25_000);
  const bunny = new BunnyClient({ accessKey: config.bunnyApiKey, fetch: request });
  const buildkite = new BuildkiteReadClient({ organization: config.buildkiteOrg, token: config.buildkiteApiToken, fetch: request });
  const queue = runCheck(async () => {
    const choice = (await buildkite.listQueues(options.cluster, signal)).find(({ key }) => key === options.queue);
    if (!choice) return fail("Buildkite queue is not visible. Create a self-hosted queue with that key in the selected cluster and check read_clusters access.");
    const settings = await buildkite.getQueueSetup(options.cluster, choice.id, signal);
    if (settings.key !== options.queue || settings.hosted) return fail("Buildkite queue changed or is hosted. Select the intended self-hosted queue and rerun.");
    if (settings.dispatchPaused) return fail("Buildkite queue dispatch is paused. Resume dispatch in the queue settings for the pilot.");
    if (options.repository && !settings.useGithubAppToken) return fail("Buildkite queue has GitHub App checkout off. Enable Use GitHub App token for checkout in the queue settings.");
    return pass("Buildkite self-hosted queue is visible and dispatch is on." +
      (options.repository ? " GitHub App token checkout is enabled." : ""));
  }, "Could not verify the Buildkite queue. Check BUILDKITE_ORG, the cluster UUID, read_clusters, and GraphQL access for the token.");
  const results = await Promise.all([
    runCheck(async () => {
      const scopes = await buildkite.getAccessTokenScopes(signal);
      const required = ["read_agents", "read_clusters", "graphql"];
      if (options.generateAgentToken) required.push("write_clusters");
      const missing = required.filter(scope => !scopes.includes(scope));
      if (missing.length) {
        const fallback = missing.includes("write_clusters")
          ? " To skip dashboard generation, supply a manually created queue-scoped agent token and rerun without --generate-agent-token."
          : "";
        return fail(`Buildkite API token lacks ${missing.join(", ")}. Enable the listed scopes for the manager token.${fallback}`);
      }
      return pass(options.generateAgentToken
        ? "Buildkite API token has write_clusters for generation and the required read scopes."
        : "Buildkite API token has agent read, cluster read, and GraphQL access.");
    }, "Could not read Buildkite token scopes. Check BUILDKITE_API_TOKEN and its network restrictions."),
    queue,
    options.repository ? checkGitHubRepository(
      new BuildkiteReadClient({ organization: config.buildkiteOrg, token: repositoryToken, fetch: request }),
      options.repository, signal,
    ) : Promise.resolve(manual("For GitHub.com private checkout with Buildkite App tokens, rerun with --private-github owner/repo. For other checkout methods, verify your pipeline's credentials.")),
    runCheck(async () => {
      await bunny.listApps(signal);
      return pass("Bunny key can read the complete app inventory.");
    }, 'Bunny app inventory is unreadable. Check BUNNY_API_KEY and grant MagicContainers.Read with {"MagicContainers":["*"]}.'),
    runCheck(async () => {
      const regions = await bunny.listRegions(signal);
      const region = regions.find(({ id }) => id.toLowerCase() === options.region.toLowerCase());
      if (!region || !region.hasCapacity) return fail("Bunny region is missing or has no capacity. Select an available region in Magic Containers.");
      return pass("Bunny region has capacity.");
    }, "Bunny region lookup failed. Confirm the region code in Magic Containers and retry.",
    "The scoped Bunny key cannot list regions. Verify the selected region has capacity in Magic Containers."),
    checkImages(bunny, options, signal),
    runCheck(async () => {
      await checkBunnyDatabase({
        url: config.databaseUrl, authToken: config.databaseAuthToken, signal,
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => request(input, { ...init, redirect: "error" }),
          { preconnect: request.preconnect }),
      });
      return pass("Bunny Database accepted a read with the planned credentials.");
    }, "Bunny Database did not return the probe row. Check its URL, token, and network access."),
  ]);
  const checks = results.flat();
  for (const { status, detail } of checks) report(`${status} ${detail}`);
  const callback = new URL("/auth/github/callback", config.publicUrl);
  report(`MANUAL Confirm the database token is Full Access and the GitHub OAuth App Redirect URI is ${callback.href}.`);
  if (config.writesEnabled) report("MANUAL Start the deployment with BK_BUNNY_WRITES=off until CDN and read-only access checks pass.");
  if (options.generateAgentToken) {
    report("MANUAL Confirm the token owner can manage agent tokens in the cluster and that Buildkite queue restrictions are enabled.");
  }
  if (options.repository) report("MANUAL Confirm the pilot pipeline uses the full-access GitHub connection for its repository.");
  report("MANUAL Confirm the pipeline uses the intended repository, cluster and queue. If pasting an agent token, confirm it permits checkout and jobs.");
  if (checks.some(({ status }) => status === "FAIL")) {
    report("Resolve failed checks and rerun before deployment.");
    return 1;
  }
  report("Automated checks complete. Finish each manual check, then continue with private deployment in the managed guide.");
  return 0;
}

if (import.meta.main) process.exitCode = await runManagedPreflight(process.argv.slice(2), process.env);
