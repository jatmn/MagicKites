import { expect, test } from "bun:test";
import {
  computePodHeadroom,
  defaultPodResourceCeiling,
  ephemeralStorageLimitGiB,
  estimatePersistentVolumeMonthlyMicrodollars,
  estimatePersistentVolumeMonthlyUsd,
  invalidRunnerLimit,
  maxPersistentVolumeSizeGb,
  maxPersistentVolumesPerApp,
  minimumPodResourceCeiling,
  parseStoredRunnerResources,
  redactExtraContainers,
  redactRemoteBuilder,
  validatePodLayout,
  validatePoolResources,
  validateRemoteBuilder,
  type PoolExtraContainer,
} from "./runner-resources.ts";

const digest = `sha256:${"a".repeat(64)}`;

function postgresSidecar(overrides: Partial<PoolExtraContainer> = {}): PoolExtraContainer {
  return {
    name: "postgres",
    registryId: "dockerhub",
    image: { namespace: "library", name: "postgres", tag: "16-alpine", digest },
    environment: { POSTGRES_PASSWORD: "ci" },
    cpuMillis: 2_000,
    memoryMiB: 8_192,
    readinessProbe: { type: "tcp", port: 5432 },
    ...overrides,
  };
}

test("enforces exact-limit vs 1-unit-over boundaries for CPU, memory, ephemeral disk, and persistent volumes", () => {
  // Exact standard pod maximum (8 vCPU / 32 GiB / 10 GiB ephemeral / 2 volumes × 100 GB) passes.
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 8_000, memoryMiB: 32_768 },
    runnerEphemeralGiB: ephemeralStorageLimitGiB,
    volumes: [
      { name: "cache", sizeGb: maxPersistentVolumeSizeGb, runnerMountPath: "/var/lib/ci-cache" },
      { name: "data", sizeGb: maxPersistentVolumeSizeGb, runnerMountPath: "/var/lib/ci-data" },
    ],
  }, defaultPodResourceCeiling)).toEqual([]);

  // 1 millicore over CPU maximum rejected.
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 8_001, memoryMiB: 32_768 },
  }, defaultPodResourceCeiling)).toEqual([
    expect.objectContaining({ code: "runner-cpu-exceeds-maximum", field: "runnerResources.limits.cpuMillis" }),
  ]);

  // 1 MiB over memory maximum rejected.
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 8_000, memoryMiB: 32_769 },
  }, defaultPodResourceCeiling)).toEqual([
    expect.objectContaining({ code: "runner-memory-exceeds-maximum", field: "runnerResources.limits.memoryMiB" }),
  ]);

  // 1 GiB over fixed 10 GiB ephemeral disk rejected on runner.
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
    runnerEphemeralGiB: 11,
  }, defaultPodResourceCeiling)).toEqual([
    expect.objectContaining({ code: "ephemeral-disk-exceeds-maximum" }),
  ]);

  // 1 volume over max 2 volumes rejected; 1 GB over 100 GB volume rejected.
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
    volumes: [
      { name: "v1", sizeGb: 10 },
      { name: "v2", sizeGb: 10 },
      { name: "v3", sizeGb: 10 },
    ],
  }, defaultPodResourceCeiling)).toEqual([
    expect.objectContaining({ code: "too-many-volumes", field: "volumes" }),
  ]);
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 4_096 },
    volumes: [{ name: "v1", sizeGb: 101 }],
  }, defaultPodResourceCeiling)).toEqual([
    expect.objectContaining({ code: "invalid-volume-size", field: "volumes[0].sizeGb" }),
  ]);
  expect(maxPersistentVolumesPerApp).toBe(2);
});

test("validates summed CPU and memory across runner + extra containers and closes grandfather gap", () => {
  // Exact sum: 6 vCPU + 2 vCPU = 8 vCPU, 24 GiB + 8 GiB = 32 GiB -> allowed.
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 6_000, memoryMiB: 24_576 },
    extraContainers: [postgresSidecar({ cpuMillis: 2_000, memoryMiB: 8_192 })],
  }, defaultPodResourceCeiling)).toEqual([]);

  // 1 millicore over summed CPU -> rejected.
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 6_000, memoryMiB: 24_576 },
    extraContainers: [postgresSidecar({ cpuMillis: 2_001, memoryMiB: 8_192 })],
  }, defaultPodResourceCeiling)).toEqual([
    expect.objectContaining({ code: "pod-cpu-exceeds-maximum", field: "extraContainers" }),
  ]);

  // 1 MiB over summed memory -> rejected.
  expect(validatePodLayout({
    runnerLimits: { cpuMillis: 6_000, memoryMiB: 24_576 },
    extraContainers: [postgresSidecar({ cpuMillis: 2_000, memoryMiB: 8_193 })],
  }, defaultPodResourceCeiling)).toEqual([
    expect.objectContaining({ code: "pod-memory-exceeds-maximum", field: "extraContainers" }),
  ]);

  // Slot override combined with sidecar exceeding pod maximum is rejected.
  const poolIssues = validatePoolResources({
    runnerResources: {
      limits: { cpuMillis: 4_000, memoryMiB: 16_384 },
      overrides: [{ slot: 2, cpuMillis: 7_000 }],
    },
    extraContainers: [postgresSidecar({ cpuMillis: 2_000, memoryMiB: 4_096 })],
  }, defaultPodResourceCeiling);
  expect(poolIssues).toEqual([
    expect.objectContaining({ code: "pod-cpu-exceeds-maximum", field: "runnerResources.overrides.cpuMillis" }),
  ]);

  // Closed grandfather gap: invalidRunnerLimit never allows over-limit values.
  expect(invalidRunnerLimit({ cpuMillis: 2_000, memoryMiB: 4_096 }, minimumPodResourceCeiling)).toBe("cpuMillis");
  expect(invalidRunnerLimit({ cpuMillis: 1_000, memoryMiB: 4_097 }, minimumPodResourceCeiling)).toBe("memoryMiB");
  expect(invalidRunnerLimit({ cpuMillis: 1_000, memoryMiB: 4_096 }, minimumPodResourceCeiling)).toBeUndefined();
});

test("computes pod headroom and persistent volume monthly cost ($0.10/GB-month)", () => {
  const volumes = [
    { name: "cache", sizeGb: 25, runnerMountPath: "/var/lib/ci-cache" },
    { name: "pgdata", sizeGb: 15 },
  ];
  expect(estimatePersistentVolumeMonthlyUsd(volumes)).toBe(4);
  expect(estimatePersistentVolumeMonthlyMicrodollars(volumes)).toBe(4_000_000);

  const headroom = computePodHeadroom({
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    extraContainers: [postgresSidecar({
      cpuMillis: 1_000,
      memoryMiB: 2_048,
      volumeMounts: [{ volumeName: "pgdata", mountPath: "/var/lib/postgresql/data" }],
    })],
    volumes,
  }, defaultPodResourceCeiling);
  expect(headroom).toMatchObject({
    totalCpuMillis: 3_000,
    remainingCpuMillis: 5_000,
    totalMemoryMiB: 10_240,
    remainingMemoryMiB: 22_528,
    containerCount: 2,
    ephemeralPerContainerGiB: 10,
    volumeCount: 2,
    maxVolumes: 2,
    totalVolumeGb: 40,
    volumeMonthlyUsd: 4,
    overLimit: false,
    issues: [],
  });
});

test("redactExtraContainers strips plaintext env and sealed ciphertexts while keeping sorted keys", () => {
  const redacted = redactExtraContainers([
    postgresSidecar({
      environment: { POSTGRES_USER: "ci", POSTGRES_PASSWORD: "super-secret-value" },
      sealedEnvironment: "v1:ciphertext",
      keepEnvironmentKeys: ["POSTGRES_DB"],
    }),
  ]);
  expect(redacted).toHaveLength(1);
  expect(redacted![0]).not.toHaveProperty("environment");
  expect(redacted![0]).not.toHaveProperty("sealedEnvironment");
  expect(redacted![0]).not.toHaveProperty("keepEnvironmentKeys");
  expect(redacted![0]!.environmentKeys).toEqual(["POSTGRES_DB", "POSTGRES_PASSWORD", "POSTGRES_USER"]);
  expect(JSON.stringify(redacted)).not.toContain("super-secret-value");
  expect(JSON.stringify(redacted)).not.toContain("v1:ciphertext");
});

test("parseStoredRunnerResources strips legacy spawn fields while preserving valid limits and overrides", () => {
  const legacyJson = JSON.stringify({
    spawn: 4,
    agentSpawn: 3,
    limits: { cpuMillis: 2_000, memoryMiB: 8_192, spawn: 4 },
    overrides: [{ slot: 1, cpuMillis: 4_000, spawnCount: 2 }],
  });
  expect(parseStoredRunnerResources(legacyJson)).toEqual({
    limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    overrides: [{ slot: 1, cpuMillis: 4_000 }],
  });
});

test("validatePodLayout rejects multi-agent Buildkite spawn env vars on extra containers", () => {
  expect(validatePodLayout({
    extraContainers: [postgresSidecar({ environment: { BUILDKITE_AGENT_SPAWN: "2" } })],
  })).toContainEqual(expect.objectContaining({
    field: "extraContainers[0].environment",
    code: "invalid-container-spawn",
  }));
  expect(validatePodLayout({
    extraContainers: [postgresSidecar({ environment: { BUILDKITE_AGENT_SPAWN_PER_CPU: "1" } })],
  })).toContainEqual(expect.objectContaining({
    field: "extraContainers[0].environment",
    code: "invalid-container-spawn",
  }));
  expect(validatePodLayout({
    extraContainers: [postgresSidecar({ environment: { BUILDKITE_AGENT_SPAWN: "1" } })],
  })).toEqual([]);
});

test("validateRemoteBuilder accepts valid endpoints and allowlisted credentials", () => {
  expect(validateRemoteBuilder(undefined)).toEqual([]);
  expect(validateRemoteBuilder(null)).toEqual([]);
  expect(validateRemoteBuilder({
    dockerHost: "tcp://builder.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
    credentials: {
      BUILDKIT_TLS_CA: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----",
      BUILDKIT_TLS_CERT: "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----",
      BUILDKIT_TLS_KEY: "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----",
      DOCKER_TLS_VERIFY: "1",
    },
  })).toEqual([]);
  expect(validateRemoteBuilder({ dockerHost: "tcp://10.0.0.5:2376" })).toEqual([]);
  expect(validateRemoteBuilder({ dockerHost: "tcp://[::1]:2376" })).toEqual([]);
  expect(validateRemoteBuilder({ dockerHost: "ssh://builder@builder.internal:22" })).toEqual([]);
  expect(validateRemoteBuilder({ dockerHost: "ssh://builder.internal" })).toEqual([]);
});

test("validateRemoteBuilder rejects malformed endpoints, embedded credentials, control chars, shell metachars, and disallowed credential keys", () => {
  const badEndpoints = [
    "",
    "   ",
    "tcp://builder.internal:2376 ",
    " tcp://builder.internal:2376",
    "unix:///var/run/docker.sock",
    "kube-pod://buildkit-0",
    "kube-pod://buildkit-0?namespace=ci&context=prod",
    "http://builder.internal:1234",
    "https://builder.internal:1234",
    "tcp://builder.internal",
    "tls://builder.internal:0",
    "tls://builder.internal:70000",
    "tcp://user:pass@builder.internal:1234",
    "tls://user@builder.internal:1234",
    "ssh://user:pass@builder.internal:22",
    "ssh://:pass@builder.internal:22",
    "ssh://user:@builder.internal:22",
    "tcp://builder.internal:1234/path",
    "tcp://builder.internal:1234?foo=bar",
    "tcp://builder.internal:1234#frag",
    "tcp://builder.internal:1234\nINJECT=1",
    "tcp://builder.internal:1234;whoami",
    "tcp://$(whoami):1234",
    "tcp://`id`:1234",
    "tcp://1.2.3.999:1234",
  ];
  for (const endpoint of badEndpoints) {
    expect(validateRemoteBuilder({ buildkitHost: endpoint }), `should reject buildkitHost=${JSON.stringify(endpoint)}`).toContainEqual(
      expect.objectContaining({ code: "invalid-remote-builder", field: "remoteBuilder.buildkitHost" }),
    );
  }
  expect(validateRemoteBuilder({ dockerHost: "kube-pod://buildkit-0" })).toContainEqual(
    expect.objectContaining({ code: "invalid-remote-builder", field: "remoteBuilder.dockerHost" }),
  );

  for (const disallowedKey of ["BUILDKITE_AGENT_TOKEN", "PATH", "LD_PRELOAD", "DOCKER_HOST", "BUILDKIT_HOST", "BK_BUNNY_TELEMETRY_TOKEN", "UNKNOWN_KEY"]) {
    expect(validateRemoteBuilder({
      buildkitHost: "tls://buildkit.internal:1234",
      credentials: { [disallowedKey]: "value" },
    }), `should reject credential key ${disallowedKey}`).toContainEqual(
      expect.objectContaining({ code: "invalid-remote-builder", field: "remoteBuilder.credentials" }),
    );
  }

  // Credentials without any endpoint are rejected.
  expect(validateRemoteBuilder({
    credentials: { BUILDKIT_AUTH_TOKEN: "secret-token" },
  })).toContainEqual(
    expect.objectContaining({ code: "invalid-remote-builder", field: "remoteBuilder.buildkitHost" }),
  );
});

test("redactRemoteBuilder strips plaintext credentials and ciphertexts while exposing keys and credentialsConfigured", () => {
  const redacted = redactRemoteBuilder({
    dockerHost: "tcp://builder.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
    credentials: { BUILDKIT_TLS_KEY: "super-secret-private-key" },
    keepCredentialKeys: ["BUILDKIT_TLS_CA"],
    sealedCredentials: "v1:ciphertext-data",
  });
  expect(redacted).toEqual({
    dockerHost: "tcp://builder.internal:2376",
    buildkitHost: "tls://buildkit.internal:1234",
    credentialsConfigured: true,
    credentialKeys: ["BUILDKIT_TLS_CA", "BUILDKIT_TLS_KEY"],
  });
  expect(JSON.stringify(redacted)).not.toContain("super-secret-private-key");
  expect(JSON.stringify(redacted)).not.toContain("v1:ciphertext-data");

  expect(redactRemoteBuilder({ buildkitHost: "tls://buildkit.internal:1234" })).toEqual({
    buildkitHost: "tls://buildkit.internal:1234",
    credentialsConfigured: false,
  });
  expect(redactRemoteBuilder({})).toBeUndefined();
});
