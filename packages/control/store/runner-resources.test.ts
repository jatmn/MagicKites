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
  validatePodLayout,
  validatePoolResources,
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
