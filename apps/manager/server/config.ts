import { isIP } from "node:net";
import { Buffer } from "node:buffer";
import type { BunnyZoneKeys } from "../../../packages/providers/bunny.ts";
import { GitHubGrants } from "../auth/grants.ts";
import {
  pilotGates,
  type PilotGate,
} from "../../../packages/control/engine/engine.ts";
import {
  parseRunnerImageVariantMap,
  type RunnerImageVariantMap,
} from "../../../packages/control/store/runner-resources.ts";

export interface ManagerConfig {
  publicUrl: string;
  extraHosts: readonly string[];
  runnerHttpsProxyIps?: readonly string[];
  bunnyCnameTarget?: string;
  port: number;
  githubClientId: string;
  githubClientSecret: string;
  sessionKey: string;
  sessionIdleTimeoutSeconds: number;
  sessionMaxLifetimeSeconds: number;
  secretsKey: string;
  grants: GitHubGrants;
  bunnyApiKey: string;
  bunnyZones?: BunnyZoneKeys;
  buildkiteApiToken: string;
  buildkiteOrg: string;
  webhookSecret?: string;
  databaseUrl: string;
  databaseAuthToken: string;
  /** BK_BUNNY_WRITES=on. Provider mutations are rejected while it is off. */
  writesEnabled: boolean;
  /** Enable new pool archives once the supported rollback images understand archival. */
  poolArchiveEnabled: boolean;
  parallelStarts?: number;
  trimIdleRunners?: boolean;
  /** BK_BUNNY_MAX_REPLICAS_PER_APP: maximum pod replicas per Bunny app in one region (default 10). */
  maxReplicasPerAppPerRegion?: number;
  /** BK_BUNNY_VERIFIED: the pilot checks the operator has recorded. Runner retirement needs the retirement checks. */
  verified: ReadonlySet<PilotGate>;
  assetsDirectory: string;
  /** BK_BUNNY_RELEASE_REPOSITORY: the GitHub `owner/repo` whose releases the update check reads. */
  releaseRepository: string;
  /** BK_BUNNY_RELEASE_CHANNEL: `stable` (default) skips prereleases; `prerelease` offers them too. */
  releaseChannel: "stable" | "prerelease";
  /** The manager image's own release, baked in at build time. */
  managerRelease: string;
  /** BK_BUNNY_RELEASE_REGISTRY_ID: the Bunny registry that pulls the project's published images, if any. */
  releaseRegistryId?: string;
  /** BK_BUNNY_VARIANT_IMAGES_JSON: optional per-variant runner image overrides. */
  runnerImageVariants?: RunnerImageVariantMap;
  upgradeSmokePipeline?: string;
}

const required = [
  "PUBLIC_URL",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "SESSION_KEY",
  "SECRETS_KEY",
  "BK_BUNNY_GRANTS",
  "BUNNY_API_KEY",
  "BUNNY_DATABASE_URL",
  "BUNNY_DATABASE_AUTH_TOKEN",
  "BK_BUNNY_WRITES",
] as const;

/** Names the variables at fault. Messages never include their values. */
export class ConfigError extends Error {
  constructor(
    readonly missing: readonly string[],
    readonly invalid: readonly string[],
  ) {
    const parts = [
      missing.length
        ? `missing required environment variables: ${missing.join(" ")}`
        : "",
      invalid.length
        ? `invalid environment variables: ${invalid.join(" ")}`
        : "",
      invalid.includes("PUBLIC_URL")
        ? "PUBLIC_URL must be an HTTPS origin without credentials, path, query or fragment"
        : "",
      invalid.includes("PUBLIC_EXTRA_HOSTS")
        ? "PUBLIC_EXTRA_HOSTS must list distinct DNS names separated by commas, excluding the PUBLIC_URL hostname"
        : "",
      invalid.includes("BUNNY_CNAME_TARGET")
        ? "BUNNY_CNAME_TARGET must be the pull zone DNS name"
        : "",
    ].filter(Boolean);
    super(parts.join("; "));
    this.name = "ConfigError";
  }
}

function isKey(value: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.byteLength === 32 && bytes.toString("base64url") === value;
}

function isHostname(value: string): boolean {
  return (
    value.length <= 253 &&
    value
      .split(".")
      .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
  );
}

function isOrigin(value: string): boolean {
  // Reject even paths the URL parser would normalize away, such as /a/..
  if (!/^https:\/\/[^/?#\\@\s]+\/?$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      (url.hostname.startsWith("[") || isHostname(url.hostname))
    );
  } catch {
    return false;
  }
}

function isDatabaseUrl(value: string): boolean {
  if (!/^(?:https?|libsql):\/\/[^/?#\\]/i.test(value)) return false;
  try {
    // The database client parses libSQL hosts as HTTPS hosts.
    const url = new URL(value.replace(/^libsql:/i, "https:"));
    if (!url.hostname || url.username || url.password) return false;
    // Plain HTTP is only for a local reference server.
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    );
  } catch {
    return false;
  }
}

const printable = /^[\x21-\x7e]+$/;

export function readConfig(
  environment: Record<string, string | undefined>,
): ManagerConfig {
  const value = (name: string) => environment[name]?.trim() ?? "";
  const missing: string[] = required.filter((name) =>
    name === "BK_BUNNY_GRANTS"
      ? environment[name] === undefined
      : value(name) === "",
  );
  if (
    value("BUILDKITE_API_TOKEN") ||
    value("BUILDKITE_ORG") ||
    value("BK_BUNNY_WEBHOOK_SECRET") ||
    value("BK_BUNNY_UPGRADE_SMOKE_PIPELINE")
  ) {
    if (!value("BUILDKITE_API_TOKEN")) missing.push("BUILDKITE_API_TOKEN");
    if (!value("BUILDKITE_ORG")) missing.push("BUILDKITE_ORG");
  }
  const invalid: string[] = [];
  const check = (name: string, valid: (value: string) => boolean) => {
    if (value(name) !== "" && !valid(value(name))) invalid.push(name);
  };

  check("PUBLIC_URL", isOrigin);
  const extraHosts = value("PUBLIC_EXTRA_HOSTS")
    ? value("PUBLIC_EXTRA_HOSTS")
        .split(",")
        .map((host) => host.trim().toLowerCase())
    : [];
  if (
    !extraHosts.every(isHostname) ||
    new Set(extraHosts).size !== extraHosts.length ||
    (isOrigin(value("PUBLIC_URL")) &&
      extraHosts.includes(new URL(value("PUBLIC_URL")).hostname))
  ) {
    invalid.push("PUBLIC_EXTRA_HOSTS");
  }
  const runnerHttpsProxyIps = value("RUNNER_HTTPS_PROXY_IPS")
    .split(",")
    .map((ip) => ip.trim())
    .filter(Boolean);
  if (runnerHttpsProxyIps.some((ip) => !isIP(ip)))
    invalid.push("RUNNER_HTTPS_PROXY_IPS");
  check("BUNNY_CNAME_TARGET", isHostname);
  check("GITHUB_CLIENT_ID", (id) => printable.test(id));
  check("GITHUB_CLIENT_SECRET", (secret) => printable.test(secret));
  check("SESSION_KEY", isKey);
  check("SECRETS_KEY", isKey);
  check("BUNNY_API_KEY", (key) => printable.test(key));
  const zoneKey = (keyName: string, idName: string) => {
    const accessKey = value(keyName);
    const zoneId = value(idName);
    if (!accessKey && !zoneId) return undefined;
    if (!printable.test(accessKey) || accessKey === value("BUNNY_API_KEY"))
      invalid.push(keyName);
    if (!/^[1-9]\d*$/.test(zoneId)) invalid.push(idName);
    return { accessKey, zoneId };
  };
  const dns = zoneKey("BUNNY_DNS_API_KEY", "BUNNY_DNS_ZONE_ID");
  const pull = zoneKey("BUNNY_PULLZONE_API_KEY", "BUNNY_PULLZONE_ID");
  if (dns?.accessKey && dns.accessKey === pull?.accessKey)
    invalid.push("BUNNY_PULLZONE_API_KEY");
  // Reject short or obviously repetitive keys. Randomness must come from the token generator.
  check(
    "BK_BUNNY_WEBHOOK_SECRET",
    (secret) =>
      secret.length >= 32 &&
      printable.test(secret) &&
      new Set(secret).size >= 8 &&
      !(secret + secret).slice(1, -1).includes(secret),
  );
  check("BUILDKITE_API_TOKEN", (token) => printable.test(token));
  check("BUILDKITE_ORG", (slug) => /^[a-z0-9][a-z0-9_-]*$/i.test(slug));
  check("BUNNY_DATABASE_URL", isDatabaseUrl);
  check("BUNNY_DATABASE_AUTH_TOKEN", (token) => printable.test(token));
  check("BK_BUNNY_WRITES", (writes) => writes === "off" || writes === "on");
  check("BK_BUNNY_PARALLEL_STARTS", (value) => /^[1-8]$/.test(value));
  check(
    "BK_BUNNY_MAX_REPLICAS_PER_APP",
    (value) =>
      /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100,
  );
  check("BK_BUNNY_TRIM_IDLE", (value) => value === "on" || value === "off");
  check(
    "BK_BUNNY_POOL_ARCHIVE",
    (archive) => archive === "off" || archive === "on",
  );
  check("BK_BUNNY_UPGRADE_SMOKE_PIPELINE", (slug) =>
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(slug),
  );
  if (
    value("SESSION_KEY") !== "" &&
    value("SESSION_KEY") === value("SECRETS_KEY")
  ) {
    invalid.push("SECRETS_KEY");
  }

  const verified = (environment.BK_BUNNY_VERIFIED ?? "")
    .split(",")
    .map((gate) => gate.trim())
    .filter(Boolean);
  if (
    verified.some((gate) => !(pilotGates as readonly string[]).includes(gate))
  )
    invalid.push("BK_BUNNY_VERIFIED");

  const releaseRepository =
    environment.BK_BUNNY_RELEASE_REPOSITORY?.trim() || "jatmn/MagicKites";
  if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(releaseRepository))
    invalid.push("BK_BUNNY_RELEASE_REPOSITORY");
  const releaseChannel =
    environment.BK_BUNNY_RELEASE_CHANNEL?.trim() || "stable";
  if (releaseChannel !== "stable" && releaseChannel !== "prerelease")
    invalid.push("BK_BUNNY_RELEASE_CHANNEL");

  const releaseRegistryId =
    environment.BK_BUNNY_RELEASE_REGISTRY_ID?.trim() || undefined;
  if (
    releaseRegistryId !== undefined &&
    !/^[\x21-\x7e]{1,128}$/.test(releaseRegistryId)
  )
    invalid.push("BK_BUNNY_RELEASE_REGISTRY_ID");

  const rawVariantImages =
    environment.BK_BUNNY_VARIANT_IMAGES_JSON?.trim() || "";
  let runnerImageVariants: RunnerImageVariantMap | undefined;
  if (rawVariantImages !== "") {
    const parsed = parseRunnerImageVariantMap(rawVariantImages);
    if (!parsed) invalid.push("BK_BUNNY_VARIANT_IMAGES_JSON");
    else if (Object.keys(parsed).length > 0) runnerImageVariants = parsed;
  }

  const rawPort = environment.PORT?.trim() || "3000";
  const port = Number(rawPort);
  if (
    !/^\d+$/.test(rawPort) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65_535
  )
    invalid.push("PORT");

  const rawSessionIdle =
    environment.SESSION_IDLE_TIMEOUT_SECONDS?.trim() || "604800";
  const sessionIdleTimeoutSeconds = Number(rawSessionIdle);
  const validSessionIdle =
    /^\d+$/.test(rawSessionIdle) &&
    Number.isSafeInteger(sessionIdleTimeoutSeconds) &&
    sessionIdleTimeoutSeconds >= 900 &&
    sessionIdleTimeoutSeconds <= 2_592_000;
  if (!validSessionIdle) invalid.push("SESSION_IDLE_TIMEOUT_SECONDS");

  const rawSessionMax =
    environment.SESSION_MAX_LIFETIME_SECONDS?.trim() || "2592000";
  const sessionMaxLifetimeSeconds = Number(rawSessionMax);
  const minSessionMax = validSessionIdle ? sessionIdleTimeoutSeconds : 900;
  if (
    !/^\d+$/.test(rawSessionMax) ||
    !Number.isSafeInteger(sessionMaxLifetimeSeconds) ||
    sessionMaxLifetimeSeconds < minSessionMax ||
    sessionMaxLifetimeSeconds > 7_776_000
  ) {
    invalid.push("SESSION_MAX_LIFETIME_SECONDS");
  }

  let grants: GitHubGrants | undefined;
  if (environment.BK_BUNNY_GRANTS !== undefined) {
    try {
      grants = new GitHubGrants(value("BK_BUNNY_GRANTS"));
    } catch {
      invalid.push("BK_BUNNY_GRANTS");
    }
  }

  if (missing.length || invalid.length || !grants)
    throw new ConfigError(missing, invalid);
  const bunnyCnameTarget = value("BUNNY_CNAME_TARGET").toLowerCase();
  const webhookSecret = value("BK_BUNNY_WEBHOOK_SECRET");
  const upgradeSmokePipeline = value("BK_BUNNY_UPGRADE_SMOKE_PIPELINE");
  return {
    publicUrl: new URL(value("PUBLIC_URL")).origin,
    extraHosts,
    ...(runnerHttpsProxyIps.length ? { runnerHttpsProxyIps } : {}),
    ...(bunnyCnameTarget ? { bunnyCnameTarget } : {}),
    port,
    githubClientId: value("GITHUB_CLIENT_ID"),
    githubClientSecret: value("GITHUB_CLIENT_SECRET"),
    sessionKey: value("SESSION_KEY"),
    sessionIdleTimeoutSeconds,
    sessionMaxLifetimeSeconds,
    secretsKey: value("SECRETS_KEY"),
    grants,
    bunnyApiKey: value("BUNNY_API_KEY"),
    ...(dns || pull
      ? { bunnyZones: { ...(dns ? { dns } : {}), ...(pull ? { pull } : {}) } }
      : {}),
    buildkiteApiToken: value("BUILDKITE_API_TOKEN"),
    buildkiteOrg: value("BUILDKITE_ORG"),
    ...(webhookSecret ? { webhookSecret } : {}),
    databaseUrl: value("BUNNY_DATABASE_URL"),
    databaseAuthToken: value("BUNNY_DATABASE_AUTH_TOKEN"),
    writesEnabled: value("BK_BUNNY_WRITES") === "on",
    parallelStarts: Number(value("BK_BUNNY_PARALLEL_STARTS") || 3),
    maxReplicasPerAppPerRegion: Number(
      value("BK_BUNNY_MAX_REPLICAS_PER_APP") || 10,
    ),
    trimIdleRunners: value("BK_BUNNY_TRIM_IDLE") !== "off",
    poolArchiveEnabled: value("BK_BUNNY_POOL_ARCHIVE") === "on",
    verified: new Set(verified as PilotGate[]),
    assetsDirectory: environment.MANAGER_ASSETS_DIR?.trim() || "/app/web",
    releaseRepository,
    releaseChannel: releaseChannel as "stable" | "prerelease",
    managerRelease: environment.BK_BUNNY_MANAGER_RELEASE?.trim() || "dev",
    ...(releaseRegistryId ? { releaseRegistryId } : {}),
    ...(runnerImageVariants ? { runnerImageVariants } : {}),
    ...(upgradeSmokePipeline ? { upgradeSmokePipeline } : {}),
  };
}
