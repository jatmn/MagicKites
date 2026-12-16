import { expect, test } from "bun:test";
import { ConfigError, readConfig } from "./config.ts";

const key = (byte: number) => Buffer.alloc(32, byte).toString("base64url");
const environment = {
  PUBLIC_URL: "https://ci-admin.example.test",
  GITHUB_CLIENT_ID: "fixture-client",
  GITHUB_CLIENT_SECRET: "fixture-private-client-secret",
  SESSION_KEY: key(1),
  SECRETS_KEY: key(2),
  BK_BUNNY_GRANTS: "1234:admin:*",
  BUNNY_API_KEY: "fixture-private-bunny-key",
  BUILDKITE_API_TOKEN: "fixture-private-buildkite-token",
  BUILDKITE_ORG: "example-org",
  BUNNY_DATABASE_URL: "libsql://example.test",
  BUNNY_DATABASE_AUTH_TOKEN: "fixture-private-database-token",
  BK_BUNNY_WRITES: "off",
};

function failure(overrides: Record<string, string | undefined>): ConfigError {
  try {
    readConfig({ ...environment, ...overrides });
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("Expected a configuration error");
}

test("reads the manager template's environment with the default port and asset directory", () => {
  const config = readConfig(environment);
  expect(config).toMatchObject({
    publicUrl: environment.PUBLIC_URL,
    port: 3000,
    assetsDirectory: "/app/web",
    sessionIdleTimeoutSeconds: 604_800,
    sessionMaxLifetimeSeconds: 2_592_000,
  });
  expect(config.grants.roleFor(1234)).toBe("admin");
  expect(
    readConfig({
      ...environment,
      SESSION_IDLE_TIMEOUT_SECONDS: "900",
      SESSION_MAX_LIFETIME_SECONDS: "900",
    }),
  ).toMatchObject({
    sessionIdleTimeoutSeconds: 900,
    sessionMaxLifetimeSeconds: 900,
  });
  expect(
    readConfig({
      ...environment,
      SESSION_IDLE_TIMEOUT_SECONDS: "2592000",
      SESSION_MAX_LIFETIME_SECONDS: "7776000",
    }),
  ).toMatchObject({
    sessionIdleTimeoutSeconds: 2_592_000,
    sessionMaxLifetimeSeconds: 7_776_000,
  });
  expect(
    readConfig({ ...environment, PORT: "8080", MANAGER_ASSETS_DIR: "/srv/ui" }),
  ).toMatchObject({
    port: 8080,
    assetsDirectory: "/srv/ui",
    writesEnabled: false,
  });
  expect(
    readConfig({ ...environment, BK_BUNNY_WRITES: "on" }).writesEnabled,
  ).toBe(true);
  expect(config).toMatchObject({ trimIdleRunners: true, parallelStarts: 3 });
  expect(
    readConfig({
      ...environment,
      BK_BUNNY_TRIM_IDLE: "off",
      BK_BUNNY_PARALLEL_STARTS: "8",
    }),
  ).toMatchObject({ trimIdleRunners: false, parallelStarts: 8 });
  expect(readConfig(environment).poolArchiveEnabled).toBe(false);
  expect(
    readConfig({ ...environment, BK_BUNNY_POOL_ARCHIVE: "on" })
      .poolArchiveEnabled,
  ).toBe(true);
  expect([
    ...readConfig({
      ...environment,
      BK_BUNNY_VERIFIED: " resume, scoped-delete ",
    }).verified,
  ]).toEqual(["resume", "scoped-delete"]);
  expect(readConfig(environment).verified.size).toBe(0);
});

test("only a deployment without Buildkite settings can omit both credentials", () => {
  const direct = {
    ...environment,
    BUILDKITE_ORG: undefined,
    BUILDKITE_API_TOKEN: undefined,
  };
  expect(readConfig(direct).buildkiteOrg).toBeFalsy();
  expect(failure({ BUILDKITE_ORG: " " }).missing).toEqual(["BUILDKITE_ORG"]);
  expect(failure({ BUILDKITE_API_TOKEN: undefined }).missing).toEqual([
    "BUILDKITE_API_TOKEN",
  ]);
  for (const settings of [
    { BK_BUNNY_WEBHOOK_SECRET: "3d29bf7182ce406af195e2da847cb563" },
    { BK_BUNNY_UPGRADE_SMOKE_PIPELINE: "smoke" },
  ]) {
    expect(failure({ ...direct, ...settings }).missing).toEqual([
      "BUILDKITE_API_TOKEN",
      "BUILDKITE_ORG",
    ]);
  }
});

test("the optional webhook token rejects short and repetitive values without echoing them", () => {
  expect(readConfig(environment).webhookSecret).toBeUndefined();
  const token = "3d29bf7182ce406af195e2da847cb563";
  expect(
    readConfig({ ...environment, BK_BUNNY_WEBHOOK_SECRET: token })
      .webhookSecret,
  ).toBe(token);
  for (const secret of [
    token.slice(1),
    "a".repeat(32),
    "abcdefgh".repeat(4),
    token + " two",
  ]) {
    const error = failure({ BK_BUNNY_WEBHOOK_SECRET: secret });
    expect(error.invalid).toEqual(["BK_BUNNY_WEBHOOK_SECRET"]);
    expect(error.message).not.toContain(secret);
  }
});

test("an explicitly empty allowlist denies every account", () => {
  const config = readConfig({ ...environment, BK_BUNNY_GRANTS: "" });
  expect(config.grants.roleFor(1234)).toBeNull();
  expect(failure({ BK_BUNNY_GRANTS: undefined }).missing).toEqual([
    "BK_BUNNY_GRANTS",
  ]);
});

test("names missing and invalid variables without printing any value", () => {
  const error = failure({
    GITHUB_CLIENT_SECRET: undefined,
    BUNNY_DATABASE_AUTH_TOKEN: " ",
    PUBLIC_URL: "http://ci-admin.example.test",
    SESSION_KEY: "short",
    BK_BUNNY_GRANTS: "1234:owner:*",
    PORT: "70000",
  });
  expect(error.missing).toEqual([
    "GITHUB_CLIENT_SECRET",
    "BUNNY_DATABASE_AUTH_TOKEN",
  ]);
  expect(error.invalid).toEqual([
    "PUBLIC_URL",
    "SESSION_KEY",
    "PORT",
    "BK_BUNNY_GRANTS",
  ]);
  for (const value of Object.values(environment)) {
    if (value.length > 4) expect(error.message).not.toContain(value);
  }
});

test.each([
  ["PUBLIC_URL", "https://ci-admin.example.test/manager"],
  ["PUBLIC_URL", "https://user@ci-admin.example.test"],
  ["SECRETS_KEY", key(1)],
  ["BUNNY_DATABASE_URL", "http://database.example.test"],
  ["BUNNY_DATABASE_URL", "libsql:foo"],
  ["BUILDKITE_ORG", "org/other"],
  ["BK_BUNNY_WRITES", "yes"],
  ["BK_BUNNY_POOL_ARCHIVE", "yes"],
  ["BK_BUNNY_TRIM_IDLE", "yes"],
  ["BK_BUNNY_TRIM_IDLE", "false"],
  ["BK_BUNNY_TRIM_IDLE", "0"],
  ["BK_BUNNY_PARALLEL_STARTS", "0"],
  ["BK_BUNNY_PARALLEL_STARTS", "9"],
  ["BK_BUNNY_MAX_REPLICAS_PER_APP", "0"],
  ["BK_BUNNY_MAX_REPLICAS_PER_APP", "101"],
  ["BK_BUNNY_MAX_REPLICAS_PER_APP", "ten"],
  ["BK_BUNNY_VERIFIED", "resume,everything"],
  ["SESSION_IDLE_TIMEOUT_SECONDS", "899"],
  ["SESSION_IDLE_TIMEOUT_SECONDS", "2592001"],
  ["SESSION_IDLE_TIMEOUT_SECONDS", "1200.5"],
  ["SESSION_IDLE_TIMEOUT_SECONDS", "-900"],
  ["SESSION_IDLE_TIMEOUT_SECONDS", "one-week"],
  ["SESSION_MAX_LIFETIME_SECONDS", "604799"],
  ["SESSION_MAX_LIFETIME_SECONDS", "7776001"],
  ["SESSION_MAX_LIFETIME_SECONDS", "not-a-number"],
])("rejects %s=%s", (name, value) => {
  expect(failure({ [name]: value }).invalid).toEqual([name]);
});

test("rejects SESSION_MAX_LIFETIME_SECONDS below a custom SESSION_IDLE_TIMEOUT_SECONDS", () => {
  const error = failure({
    SESSION_IDLE_TIMEOUT_SECONDS: "86400",
    SESSION_MAX_LIFETIME_SECONDS: "43200",
  });
  expect(error.invalid).toEqual(["SESSION_MAX_LIFETIME_SECONDS"]);
  expect(error.message).toContain("SESSION_MAX_LIFETIME_SECONDS");
  expect(error.message).not.toContain("43200");
});

test("accepts a loopback reference database over plain HTTP", () => {
  expect(
    readConfig({ ...environment, BUNNY_DATABASE_URL: "http://127.0.0.1:8080" })
      .databaseUrl,
  ).toBe("http://127.0.0.1:8080");
});

test("reads BK_BUNNY_MAX_REPLICAS_PER_APP with default 10", () => {
  expect(readConfig(environment).maxReplicasPerAppPerRegion).toBe(10);
  expect(
    readConfig({ ...environment, BK_BUNNY_MAX_REPLICAS_PER_APP: "25" })
      .maxReplicasPerAppPerRegion,
  ).toBe(25);
});

test("parses optional BK_BUNNY_VARIANT_IMAGES_JSON and rejects invalid variant maps without echoing values", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  expect(readConfig(environment).runnerImageVariants).toBeUndefined();
  const parsed = readConfig({
    ...environment,
    BK_BUNNY_VARIANT_IMAGES_JSON: JSON.stringify({
      rust: { name: "runner-rust", tag: "0.2.0-rust", digest },
      bun: { tag: "0.2.0-bun" },
    }),
  });
  expect(parsed.runnerImageVariants).toEqual({
    rust: { name: "runner-rust", tag: "0.2.0-rust", digest },
    bun: { tag: "0.2.0-bun" },
  });
  for (const bad of [
    "not-json",
    JSON.stringify({ python: { tag: "0.2.0-python" } }),
    JSON.stringify({ rust: { digest: "sha256:short" } }),
    JSON.stringify({ rust: {} }),
  ]) {
    const error = failure({ BK_BUNNY_VARIANT_IMAGES_JSON: bad });
    expect(error.invalid).toEqual(["BK_BUNNY_VARIANT_IMAGES_JSON"]);
    expect(error.message).not.toContain(bad);
  }
});

test("optional Bunny zone keys require distinct secrets and matching zone IDs", () => {
  const dns = { BUNNY_DNS_API_KEY: "fixture-dns", BUNNY_DNS_ZONE_ID: "1" };
  const pull = {
    BUNNY_PULLZONE_API_KEY: "fixture-pull",
    BUNNY_PULLZONE_ID: "2",
  };
  expect(readConfig({ ...environment, ...dns, ...pull }).bunnyZones).toEqual({
    dns: { accessKey: "fixture-dns", zoneId: "1" },
    pull: { accessKey: "fixture-pull", zoneId: "2" },
  });
  for (const overrides of [
    { BUNNY_DNS_API_KEY: dns.BUNNY_DNS_API_KEY },
    { BUNNY_PULLZONE_ID: pull.BUNNY_PULLZONE_ID },
    { ...dns, BUNNY_DNS_ZONE_ID: "../mc/apps" },
    { ...pull, BUNNY_PULLZONE_API_KEY: environment.BUNNY_API_KEY },
    { ...pull, ...dns, BUNNY_PULLZONE_API_KEY: dns.BUNNY_DNS_API_KEY },
  ]) {
    expect(failure(overrides).message).not.toContain("fixture");
  }
});

test("validates bare, distinct DNS names and an HTTPS origin before listening", () => {
  expect(
    readConfig({
      ...environment,
      PUBLIC_URL: "https://CI.example.org/",
      PUBLIC_EXTRA_HOSTS: "old.example.org, Endpoint.example.org",
      BUNNY_CNAME_TARGET: "ZONE.example.org",
    }),
  ).toMatchObject({
    publicUrl: "https://ci.example.org",
    extraHosts: ["old.example.org", "endpoint.example.org"],
    bunnyCnameTarget: "zone.example.org",
  });
  for (const value of [
    "https://*.example.org",
    "https://ci..example.org",
    "https://ci.example.org/a/..",
    "https://ci.example.org/?",
    "https://ci.example.org/#",
  ]) {
    expect(failure({ PUBLIC_URL: value }).message).toContain("HTTPS origin");
  }
  for (const value of [
    "CI-ADMIN.example.test",
    "a.org,A.org",
    "a.org,",
    "https://a.org",
    "a.org:443",
    "*.org",
    "a..org",
    "-a.org",
  ]) {
    expect(failure({ PUBLIC_EXTRA_HOSTS: value }).invalid).toEqual([
      "PUBLIC_EXTRA_HOSTS",
    ]);
  }
  expect(failure({ BUNNY_CNAME_TARGET: "bad.org/path" }).invalid).toEqual([
    "BUNNY_CNAME_TARGET",
  ]);
});

test("runner HTTPS proxy trust requires explicitly configured IPs", () => {
  expect(readConfig(environment).runnerHttpsProxyIps).toBeUndefined();
  expect(
    readConfig({ ...environment, RUNNER_HTTPS_PROXY_IPS: "203.0.113.1, ::1" })
      .runnerHttpsProxyIps,
  ).toEqual(["203.0.113.1", "::1"]);
  expect(failure({ RUNNER_HTTPS_PROXY_IPS: "*" }).invalid).toEqual([
    "RUNNER_HTTPS_PROXY_IPS",
  ]);
});
