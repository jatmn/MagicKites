import { expect, test } from "bun:test";
import {
  canonicalRunnerSize,
  computePodHeadroom,
  deriveSizeLabel,
  groupRunnerSizeCounts,
  defaultMaxReplicasPerAppPerRegion,
  defaultMultiRunnerHeadroomMiB,
  defaultPodResourceCeiling,
  ephemeralStorageLimitGiB,
  estimatePersistentVolumeMonthlyMicrodollars,
  estimatePersistentVolumeMonthlyUsd,
  invalidRunnerLimit,
  isImageDigestPin,
  isPodIdle,
  maxPersistentVolumeSizeGb,
  maxPersistentVolumesPerApp,
  minimumPodResourceCeiling,
  parseRunnerSizeLabel,
  parseRunnerSizeSettings,
  parseStoredRunnerResources,
  planPodScaling,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
  redactExtraContainers,
  redactRemoteBuilder,
  resolvePoolRunnerImage,
  runnerSizeKey,
  selectableRunnerSizeCount,
  selectPodsToScaleDown,
  selectPodsToScaleUp,
  summarizeRunnerSizes,
  validatePodLayout,
  validatePoolResources,
  validateRemoteBuilder,
  type PoolExtraContainer,
  type RunningPodState,
} from "./runner-resources.ts";

const digest = `sha256:${"a".repeat(64)}`;

function postgresSidecar(
  overrides: Partial<PoolExtraContainer> = {},
): PoolExtraContainer {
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

const smallRunner = { cpuMillis: 2_000, memoryMiB: 4_096 };
const summedRunner = { cpuMillis: 6_000, memoryMiB: 24_576 };

test.each<
  [
    string,
    Parameters<typeof validatePodLayout>[0],
    { code: string; field?: string }[],
  ]
>([
  [
    "allows the exact standard pod maximum (8 vCPU / 32 GiB / 10 GiB ephemeral / 2 volumes × 100 GB)",
    {
      runnerLimits: { cpuMillis: 8_000, memoryMiB: 32_768 },
      runnerEphemeralGiB: ephemeralStorageLimitGiB,
      volumes: [
        {
          name: "cache",
          sizeGb: maxPersistentVolumeSizeGb,
          runnerMountPath: "/var/lib/ci-cache",
        },
        {
          name: "data",
          sizeGb: maxPersistentVolumeSizeGb,
          runnerMountPath: "/var/lib/ci-data",
        },
      ],
    },
    [],
  ],
  [
    "rejects 1 millicore over the CPU maximum",
    { runnerLimits: { cpuMillis: 8_001, memoryMiB: 32_768 } },
    [
      {
        code: "runner-cpu-exceeds-maximum",
        field: "runnerResources.limits.cpuMillis",
      },
    ],
  ],
  [
    "rejects 1 MiB over the memory maximum",
    { runnerLimits: { cpuMillis: 8_000, memoryMiB: 32_769 } },
    [
      {
        code: "runner-memory-exceeds-maximum",
        field: "runnerResources.limits.memoryMiB",
      },
    ],
  ],
  [
    "rejects 1 GiB over the fixed 10 GiB ephemeral disk",
    { runnerLimits: smallRunner, runnerEphemeralGiB: 11 },
    [{ code: "ephemeral-disk-exceeds-maximum" }],
  ],
  [
    "rejects 1 volume over the maximum of 2",
    {
      runnerLimits: smallRunner,
      volumes: [
        { name: "v1", sizeGb: 10 },
        { name: "v2", sizeGb: 10 },
        { name: "v3", sizeGb: 10 },
      ],
    },
    [{ code: "too-many-volumes", field: "volumes" }],
  ],
  [
    "rejects a volume 1 GB over 100 GB",
    { runnerLimits: smallRunner, volumes: [{ name: "v1", sizeGb: 101 }] },
    [{ code: "invalid-volume-size", field: "volumes[0].sizeGb" }],
  ],
  [
    "allows a runner and extra container summing to exactly 8 vCPU and 32 GiB",
    {
      runnerLimits: summedRunner,
      extraContainers: [
        postgresSidecar({ cpuMillis: 2_000, memoryMiB: 8_192 }),
      ],
    },
    [],
  ],
  [
    "rejects 1 millicore over the summed CPU",
    {
      runnerLimits: summedRunner,
      extraContainers: [
        postgresSidecar({ cpuMillis: 2_001, memoryMiB: 8_192 }),
      ],
    },
    [{ code: "pod-cpu-exceeds-maximum", field: "extraContainers" }],
  ],
  [
    "rejects 1 MiB over the summed memory",
    {
      runnerLimits: summedRunner,
      extraContainers: [
        postgresSidecar({ cpuMillis: 2_000, memoryMiB: 8_193 }),
      ],
    },
    [{ code: "pod-memory-exceeds-maximum", field: "extraContainers" }],
  ],
])("validatePodLayout %s", (_case, layout, issues) => {
  expect(validatePodLayout(layout, defaultPodResourceCeiling)).toEqual(
    issues.map((issue) => expect.objectContaining(issue)),
  );
});

const invalidOnTrialPod = (cpuMillis: number, memoryMiB: number) =>
  invalidRunnerLimit({ cpuMillis, memoryMiB }, minimumPodResourceCeiling);

test("caps volumes, slot overrides beside a sidecar, and closes the grandfather gap", () => {
  expect(maxPersistentVolumesPerApp).toBe(2);

  // Slot override combined with sidecar exceeding pod maximum is rejected.
  const poolIssues = validatePoolResources(
    {
      runnerResources: {
        limits: { cpuMillis: 4_000, memoryMiB: 16_384 },
        overrides: [{ slot: 2, cpuMillis: 7_000 }],
      },
      extraContainers: [
        postgresSidecar({ cpuMillis: 2_000, memoryMiB: 4_096 }),
      ],
    },
    defaultPodResourceCeiling,
  );
  expect(poolIssues).toEqual([
    expect.objectContaining({
      code: "pod-cpu-exceeds-maximum",
      field: "runnerResources.overrides.cpuMillis",
    }),
  ]);

  // Closed grandfather gap: invalidRunnerLimit never allows over-limit values.
  expect(invalidOnTrialPod(2_000, 4_096)).toBe("cpuMillis");
  expect(invalidOnTrialPod(1_000, 4_097)).toBe("memoryMiB");
  expect(invalidOnTrialPod(1_000, 4_096)).toBeUndefined();
});

test("computes pod headroom and persistent volume monthly cost ($0.10/GB-month)", () => {
  const volumes = [
    { name: "cache", sizeGb: 25, runnerMountPath: "/var/lib/ci-cache" },
    { name: "pgdata", sizeGb: 15 },
  ];
  expect(estimatePersistentVolumeMonthlyUsd(volumes)).toBe(4);
  expect(estimatePersistentVolumeMonthlyMicrodollars(volumes)).toBe(4_000_000);

  const headroom = computePodHeadroom(
    {
      runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
      extraContainers: [
        postgresSidecar({
          cpuMillis: 1_000,
          memoryMiB: 2_048,
          volumeMounts: [
            { volumeName: "pgdata", mountPath: "/var/lib/postgresql/data" },
          ],
        }),
      ],
      volumes,
    },
    defaultPodResourceCeiling,
  );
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
      environment: {
        POSTGRES_USER: "ci",
        POSTGRES_PASSWORD: "super-secret-value",
      },
      sealedEnvironment: "v1:ciphertext",
      keepEnvironmentKeys: ["POSTGRES_DB"],
    }),
  ]);
  expect(redacted).toHaveLength(1);
  expect(redacted![0]).not.toHaveProperty("environment");
  expect(redacted![0]).not.toHaveProperty("sealedEnvironment");
  expect(redacted![0]).not.toHaveProperty("keepEnvironmentKeys");
  expect(redacted![0]!.environmentKeys).toEqual([
    "POSTGRES_DB",
    "POSTGRES_PASSWORD",
    "POSTGRES_USER",
  ]);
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

const sidecarIssues = (environment: Record<string, string>) =>
  validatePodLayout({ extraContainers: [postgresSidecar({ environment })] });

test("validatePodLayout rejects multi-agent Buildkite spawn env vars on extra containers", () => {
  const invalidSpawn = expect.objectContaining({
    field: "extraContainers[0].environment",
    code: "invalid-container-spawn",
  });
  expect(sidecarIssues({ BUILDKITE_AGENT_SPAWN: "2" })).toContainEqual(
    invalidSpawn,
  );
  expect(sidecarIssues({ BUILDKITE_AGENT_SPAWN_PER_CPU: "1" })).toContainEqual(
    invalidSpawn,
  );
  expect(sidecarIssues({ BUILDKITE_AGENT_SPAWN: "1" })).toEqual([]);
});

test("validateRemoteBuilder accepts valid endpoints and allowlisted credentials", () => {
  expect(validateRemoteBuilder(undefined)).toEqual([]);
  expect(validateRemoteBuilder(null)).toEqual([]);
  expect(
    validateRemoteBuilder({
      dockerHost: "tcp://builder.internal:2376",
      buildkitHost: "tls://buildkit.internal:1234",
      credentials: {
        BUILDKIT_TLS_CA:
          "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----",
        BUILDKIT_TLS_CERT:
          "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----",
        BUILDKIT_TLS_KEY:
          "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----",
        DOCKER_TLS_VERIFY: "1",
      },
    }),
  ).toEqual([]);
  for (const dockerHost of [
    "tcp://10.0.0.5:2376",
    "tcp://[::1]:2376",
    "ssh://builder@builder.internal:22",
    "ssh://builder.internal",
  ])
    expect(validateRemoteBuilder({ dockerHost }), dockerHost).toEqual([]);
});

const invalidBuilder = (field: string) =>
  expect.objectContaining({
    code: "invalid-remote-builder",
    field: `remoteBuilder.${field}`,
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
    expect(
      validateRemoteBuilder({ buildkitHost: endpoint }),
      `should reject buildkitHost=${JSON.stringify(endpoint)}`,
    ).toContainEqual(invalidBuilder("buildkitHost"));
  }
  expect(
    validateRemoteBuilder({ dockerHost: "kube-pod://buildkit-0" }),
  ).toContainEqual(invalidBuilder("dockerHost"));

  for (const disallowedKey of [
    "BUILDKITE_AGENT_TOKEN",
    "PATH",
    "LD_PRELOAD",
    "DOCKER_HOST",
    "BUILDKIT_HOST",
    "BK_BUNNY_TELEMETRY_TOKEN",
    "UNKNOWN_KEY",
  ]) {
    expect(
      validateRemoteBuilder({
        buildkitHost: "tls://buildkit.internal:1234",
        credentials: { [disallowedKey]: "value" },
      }),
      `should reject credential key ${disallowedKey}`,
    ).toContainEqual(invalidBuilder("credentials"));
  }

  // Credentials without any endpoint are rejected.
  expect(
    validateRemoteBuilder({
      credentials: { BUILDKIT_AUTH_TOKEN: "secret-token" },
    }),
  ).toContainEqual(invalidBuilder("buildkitHost"));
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

  expect(
    redactRemoteBuilder({ buildkitHost: "tls://buildkit.internal:1234" }),
  ).toEqual({
    buildkitHost: "tls://buildkit.internal:1234",
    credentialsConfigured: false,
  });
  expect(redactRemoteBuilder({})).toBeUndefined();
});

function validPlan(input: Parameters<typeof planRunnerPacking>[0]) {
  const plan = planRunnerPacking(input);
  expect(plan.ok).toBe(true);
  if (!plan.ok) throw new Error("expected valid plan");
  return plan;
}

test("planRunnerPacking packs 10 × 8 GiB runners into 3×3 primary + 1×1 remainder with default headroom", () => {
  const plan = validPlan({
    runnerCount: 10,
    presetId: "standard",
    region: "DE",
    limits: podPackingLimitsFromCeiling(
      defaultPodResourceCeiling,
      defaultMaxReplicasPerAppPerRegion,
    ),
  });
  expect(plan.headroomUsed).toEqual({
    cpuMillis: 0,
    memoryMiB: defaultMultiRunnerHeadroomMiB,
  });
  expect(plan).toMatchObject({
    region: "DE",
    maxFitPerPod: 3,
    runnersPerPod: 3,
    remainderRunners: 1,
    totalApps: 2,
    totalPods: 4,
    totalRunners: 10,
    totalCpuCores: 20,
    totalMemoryMiB: 81_920,
  });
  expect(plan.apps).toEqual([
    {
      index: 1,
      role: "primary",
      containersPerPod: 3,
      sidecarContainersPerPod: 0,
      totalContainersPerPod: 3,
      replicas: 3,
      runners: 9,
      scaleStep: 3,
      podCpuCores: 6,
      podMemoryMiB: 24_576,
      totalCpuCores: 18,
      totalMemoryMiB: 73_728,
      diskGiBPerContainer: 10,
    },
    {
      index: 2,
      role: "remainder",
      containersPerPod: 1,
      sidecarContainersPerPod: 0,
      totalContainersPerPod: 1,
      replicas: 1,
      runners: 1,
      scaleStep: 1,
      podCpuCores: 2,
      podMemoryMiB: 8_192,
      totalCpuCores: 2,
      totalMemoryMiB: 8_192,
      diskGiBPerContainer: 10,
    },
  ]);
});

test("planRunnerPacking handles exact fits, zero headroom, XL single-runner pods, and zero runners", () => {
  // Exact fit: 6 Standard runners -> 1 primary app of 3/pod × 2 replicas (no remainder).
  const exact = validPlan({ runnerCount: 6, presetId: "standard" });
  expect(exact).toMatchObject({
    totalApps: 1,
    totalPods: 2,
    remainderRunners: 0,
  });
  expect(exact.apps[0]).toMatchObject({
    role: "primary",
    containersPerPod: 3,
    replicas: 2,
    runners: 6,
    scaleStep: 3,
  });

  // Explicit 0 headroom packs 4 × 8 GiB = 32 GiB into one pod.
  const zeroHeadroom = validPlan({
    runnerCount: 8,
    cpuCores: 2,
    memoryMiB: 8_192,
    podHeadroom: { cpuMillis: 0, memoryMiB: 0 },
  });
  expect(zeroHeadroom).toMatchObject({
    maxFitPerPod: 4,
    totalApps: 1,
    totalPods: 2,
  });
  expect(zeroHeadroom.apps[0]).toMatchObject({
    containersPerPod: 4,
    replicas: 2,
    runners: 8,
  });

  // XL preset (8 vCPU / 32 GiB) still fits 1 runner per pod with default headroom.
  const xl = validPlan({ runnerCount: 3, presetId: "xl" });
  expect(xl.maxFitPerPod).toBe(1);
  expect(xl.headroomUsed).toEqual({ cpuMillis: 0, memoryMiB: 0 });
  expect(xl.apps).toHaveLength(1);
  expect(xl.apps[0]).toMatchObject({
    containersPerPod: 1,
    replicas: 3,
    runners: 3,
  });

  // Compact preset (2 vCPU / 2 GiB) is CPU-bound at 4 runners per pod.
  const compact = validPlan({ runnerCount: 5, presetId: "compact" });
  expect(compact).toMatchObject({
    runnerCpuMillis: 2_000,
    runnerMemoryMiB: 2_048,
    maxFitPerPod: 4,
  });
  expect(compact.apps.map((app) => [app.role, app.containersPerPod])).toEqual([
    ["primary", 4],
    ["remainder", 1],
  ]);

  // Empty plan for 0 runners.
  const empty = validPlan({ runnerCount: 0, presetId: "standard" });
  expect(empty.apps).toEqual([]);
  expect(empty).toMatchObject({
    totalApps: 0,
    totalPods: 0,
    totalRunners: 0,
  });

  // Memory-only sizing derives proportional CPU (4 GiB/vCPU): 10 × 8192 MiB -> 2 vCPU -> 3/pod × 3 + 1/pod × 1.
  const memoryOnly = validPlan({ runnerCount: 10, memoryMiB: 8_192 });
  expect(memoryOnly).toMatchObject({
    runnerCpuMillis: 2_000,
    runnersPerPod: 3,
    remainderRunners: 1,
  });
  expect(
    memoryOnly.apps.map((a) => ({
      role: a.role,
      c: a.containersPerPod,
      r: a.replicas,
    })),
  ).toEqual([
    { role: "primary", c: 3, r: 3 },
    { role: "remainder", c: 1, r: 1 },
  ]);

  // CPU-only sizing similarly derives proportional memory (4 GiB/vCPU).
  expect(validPlan({ runnerCount: 10, cpuCores: 2 })).toMatchObject({
    runnerMemoryMiB: 8_192,
    runnersPerPod: 3,
    remainderRunners: 1,
  });
});

test("planRunnerPacking accounts for sidecars, maxRunnersPerPod cap, replica-limit splits, and custom provider limits", () => {
  // Sidecar (2 vCPU / 8 GiB) reduces available pod capacity to 6 vCPU / 24 GiB (22 GiB with 2 GiB headroom) -> 2/pod.
  const withSidecar = validPlan({
    runnerCount: 10,
    presetId: "standard",
    extraContainers: [{ name: "postgres", cpuMillis: 2_000, memoryMiB: 8_192 }],
  });

  expect(withSidecar.maxFitPerPod).toBe(2);
  expect(withSidecar.totalApps).toBe(1);
  expect(withSidecar.apps[0]).toMatchObject({
    containersPerPod: 2,
    sidecarContainersPerPod: 1,
    totalContainersPerPod: 3,
    replicas: 5,
    runners: 10,
    podCpuCores: 6,
    podMemoryMiB: 24_576,
    totalCpuCores: 30,
    totalMemoryMiB: 122_880,
  });

  // maxRunnersPerPod cap forces 1 runner per pod (finer idle scale step).
  const capped = validPlan({
    runnerCount: 10,
    presetId: "standard",
    maxRunnersPerPod: 1,
  });
  expect(capped).toMatchObject({
    maxFitPerPod: 3,
    effectiveMaxRunnersPerPod: 1,
    totalApps: 1,
    totalPods: 10,
  });
  expect(capped.apps[0]).toMatchObject({
    containersPerPod: 1,
    replicas: 10,
    runners: 10,
    scaleStep: 1,
  });

  // Replica limit split (>10 replicas splits across multiple primary apps + remainder).
  const split = validPlan({
    runnerCount: 35,
    presetId: "standard",
    limits: podPackingLimitsFromCeiling(defaultPodResourceCeiling, 10),
  });
  expect(split).toMatchObject({
    totalApps: 3,
    totalPods: 12,
    totalRunners: 35,
  });
  expect(
    split.apps.map((a) => ({
      index: a.index,
      role: a.role,
      c: a.containersPerPod,
      r: a.replicas,
      n: a.runners,
    })),
  ).toEqual([
    { index: 1, role: "primary", c: 3, r: 10, n: 30 },
    { index: 2, role: "primary", c: 3, r: 1, n: 3 },
    { index: 3, role: "remainder", c: 2, r: 1, n: 2 },
  ]);

  // Custom provider/config limits (e.g. 4 replicas/app, 4 vCPU / 16 GiB pod) are honored without hard-coding.
  const limits = {
    maxPodCpuCores: 4,
    maxPodMemoryMiB: 16_384,
    maxReplicasPerAppPerRegion: 2,
  };
  const customLimits = validPlan({
    runnerCount: 11,
    cpuCores: 1,
    memoryMiB: 4_096,
    podHeadroom: { cpuMillis: 0, memoryMiB: 0 },
    limits: { ...limits },
  });
  expect(customLimits.limitsUsed).toEqual(limits);
  expect(customLimits.maxFitPerPod).toBe(4);
  expect(
    customLimits.apps.map((a) => ({
      role: a.role,
      c: a.containersPerPod,
      r: a.replicas,
    })),
  ).toEqual([
    { role: "primary", c: 4, r: 2 },
    { role: "remainder", c: 3, r: 1 },
  ]);
});

test.each<[string, Parameters<typeof planRunnerPacking>[0]]>([
  [
    "a runner over the pod CPU",
    { runnerCount: 2, cpuCores: 9, memoryMiB: 8_192 },
  ],
  [
    "a runner and sidecar over the pod memory",
    {
      runnerCount: 2,
      presetId: "large",
      extraContainers: [
        { name: "postgres", cpuMillis: 2_000, memoryMiB: 20_480 },
      ],
    },
  ],
  [
    "a standard runner on a trial pod (1 vCPU / 4 GiB)",
    {
      runnerCount: 1,
      presetId: "standard",
      limits: podPackingLimitsFromCeiling(minimumPodResourceCeiling),
    },
  ],
  [
    "an XL runner beside explicit headroom",
    {
      runnerCount: 1,
      presetId: "xl",
      podHeadroom: { cpuMillis: 0, memoryMiB: 2_048 },
    },
  ],
])("planRunnerPacking rejects %s", (_case, input) => {
  expect(planRunnerPacking(input)).toMatchObject({
    ok: false,
    code: "size-exceeds-pod-limit",
  });
});

test("parseStoredRunnerResources and validatePoolResources persist and validate maxRunnersPerPod", () => {
  const runnerResources = {
    limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    overrides: [],
    maxRunnersPerPod: 2,
  };
  expect(parseStoredRunnerResources(JSON.stringify(runnerResources))).toEqual(
    runnerResources,
  );
  expect(validatePoolResources({ runnerResources })).toEqual([]);
  expect(
    validatePoolResources({
      runnerResources: { ...runnerResources, maxRunnersPerPod: 0 },
    }),
  ).toContainEqual(
    expect.objectContaining({
      field: "runnerResources.maxRunnersPerPod",
      code: "invalid-max-runners-per-pod",
    }),
  );
});

const runningPod = (
  podId: string,
  appIndex: number,
  role: RunningPodState["role"],
  ...containers: [runnerId: string, busy: boolean, idleSince?: number][]
): RunningPodState => ({
  podId,
  appIndex,
  role,
  containers: containers.map(([runnerId, busy, idleSince]) =>
    idleSince === undefined
      ? { runnerId, busy }
      : { runnerId, busy, idleSince },
  ),
});

test("planPodScaling enforces pod-unit busy-sibling safety, remainder-first-up, remainder-last-down, and scale-to-zero", () => {
  const plan = validPlan({ runnerCount: 10, presetId: "standard" });
  // Plan: App 1 (primary: 3/pod × 3 replicas = 9), App 2 (remainder: 1/pod × 1 replica = 1).

  // 1. Scale up from 0 for a small queue (1 job): picks remainder app FIRST (1 runner, not 3).
  const fromZeroOne = planPodScaling(plan, [], 1);
  expect(fromZeroOne).toEqual({
    direction: "up",
    desiredRunners: 1,
    currentRunners: 0,
    targetRunners: 1,
    scaleUp: [
      { appIndex: 2, role: "remainder", addReplicas: 1, runnersAdded: 1 },
    ],
    scaleDown: [],
    blockedByBusySibling: 0,
  });

  // 2. Scale up further when remainder is already running (1 -> 4): adds 1 primary pod (+3).
  const busyRemainder = runningPod("rem-1", 2, "remainder", ["r-rem", true]);
  const growToFour = planPodScaling(plan, [busyRemainder], 4);
  expect(growToFour).toEqual({
    direction: "up",
    desiredRunners: 4,
    currentRunners: 1,
    targetRunners: 4,
    scaleUp: [
      { appIndex: 1, role: "primary", addReplicas: 1, runnersAdded: 3 },
    ],
    scaleDown: [],
    blockedByBusySibling: 0,
  });

  // 3. Scale up to planned maximum (cap above 10 clamped to 10): adds remaining 2 primary pods (+6 -> 10).
  const runningFour = [
    busyRemainder,
    runningPod(
      "pri-1",
      1,
      "primary",
      ["r-1", true],
      ["r-2", true],
      ["r-3", false],
    ),
  ];
  const growToMax = planPodScaling(plan, runningFour, 15);
  expect(growToMax).toEqual({
    direction: "up",
    desiredRunners: 10,
    currentRunners: 4,
    targetRunners: 10,
    scaleUp: [
      { appIndex: 1, role: "primary", addReplicas: 2, runnersAdded: 6 },
    ],
    scaleDown: [],
    blockedByBusySibling: 0,
  });

  // 4. Spin-down safety: NEVER removes a pod that has ANY busy sibling runner!
  const mixedPod = runningPod(
    "pri-busy",
    1,
    "primary",
    ["r-1", true],
    ["r-2", false, 1_000],
    ["r-3", false, 1_000],
  );
  expect(isPodIdle(mixedPod)).toBe(false);
  const blockedDown = planPodScaling(plan, [mixedPod], 0);
  expect(blockedDown).toEqual({
    direction: "steady",
    desiredRunners: 0,
    currentRunners: 3,
    targetRunners: 3,
    scaleUp: [],
    scaleDown: [],
    blockedByBusySibling: 1,
  });

  // 5. Remainder-last-down: with primary (idle) + remainder (idle) running, scaling to 1 removes primary and keeps remainder!
  const idlePrimaryOlder = runningPod(
    "pri-old",
    1,
    "primary",
    ["r-a1", false, 1_000],
    ["r-a2", false, 2_000],
    ["r-a3", false, 2_000],
  );
  const idlePods = [
    runningPod("rem-1", 2, "remainder", ["r-rem", false, 500]),
    runningPod(
      "pri-new",
      1,
      "primary",
      ["r-b1", false, 5_000],
      ["r-b2", false, 5_000],
      ["r-b3", false, 5_000],
    ),
    idlePrimaryOlder,
  ];
  const downToOne = planPodScaling(plan, idlePods, 1);
  expect(downToOne.direction).toBe("down");
  expect(downToOne.targetRunners).toBe(1);
  expect(downToOne.scaleDown.map((a) => a.podId)).toEqual([
    "pri-old",
    "pri-new",
  ]);

  // 6. Scale-to-zero removes primary pods FIRST and remainder pod LAST, then scales cleanly back up from 0.
  const downToZero = planPodScaling(plan, idlePods, 0);
  expect(downToZero.direction).toBe("down");
  expect(downToZero.targetRunners).toBe(0);
  expect(
    downToZero.scaleDown.map((a) => ({ podId: a.podId, role: a.role })),
  ).toEqual([
    { podId: "pri-old", role: "primary" },
    { podId: "pri-new", role: "primary" },
    { podId: "rem-1", role: "remainder" },
  ]);

  // Helper direct checks: selectPodsToScaleUp & selectPodsToScaleDown.
  expect(selectPodsToScaleUp(plan, [], 4)).toEqual([
    { appIndex: 1, role: "primary", addReplicas: 1, runnersAdded: 3 },
    { appIndex: 2, role: "remainder", addReplicas: 1, runnersAdded: 1 },
  ]);
  expect(selectPodsToScaleDown(plan, [mixedPod, idlePrimaryOlder], 0)).toEqual({
    scaleDown: [
      { podId: "pri-old", appIndex: 1, role: "primary", runnersRemoved: 3 },
    ],
    blockedByBusySibling: 1,
  });
});

test("resolvePoolRunnerImage resolves every pool to its pinned release of the shared image", () => {
  const pool = {
    registryId: "4821",
    desiredVersion: "0.2.0",
    image: { namespace: "jatmn", name: "runner", digest },
  };
  expect(resolvePoolRunnerImage(pool)).toEqual({
    registryId: "4821",
    namespace: "jatmn",
    name: "runner",
    tag: "0.2.0",
    digest,
  });
  expect(resolvePoolRunnerImage({ ...pool, image: null })).toBeNull();
  // Runners started from a removed toolchain variant may carry a tag pin.
  expect(isImageDigestPin(digest)).toBe(true);
  expect(isImageDigestPin("tag:0.2.0-rust")).toBe(false);
  expect(isImageDigestPin("")).toBe(false);
  expect(isImageDigestPin(null)).toBe(false);
});

test("size labels resolve to one canonical key and label per CPU and memory spec", () => {
  expect(runnerSizeKey({ cpuMillis: 2_000, memoryMiB: 8_192 })).toBe(
    "2000m/8192Mi",
  );
  expect(runnerSizeKey({ cpuMillis: 1_500 })).toBe("1500m/-Mi");
  expect(parseRunnerSizeLabel("Custom · 1 vCPU / 1 GiB")).toEqual({
    cpuMillis: 1_000,
    memoryMiB: 1_024,
  });
  expect(parseRunnerSizeLabel("Custom · 1.5 cores / 1536 MB (1.5 GB)")).toEqual(
    { cpuMillis: 1_500, memoryMiB: 1_536 },
  );
  expect(parseRunnerSizeLabel("Custom · 512 MiB")).toEqual({ memoryMiB: 512 });
  expect(parseRunnerSizeLabel("Unknown")).toBeNull();

  const legacy = canonicalRunnerSize("Custom · 1 vCPU / 1 GiB");
  const current = canonicalRunnerSize("Custom · 1 core / 1 GB");
  expect(legacy).toEqual({
    key: "1000m/1024Mi",
    label: "Custom · 1 core / 1 GB",
  });
  expect(current).toEqual(legacy);
  // A spec stored as custom before its preset existed takes the preset name.
  expect(canonicalRunnerSize("Custom · 2 cores / 2 GB")).toEqual({
    key: "2000m/2048Mi",
    label: "Compact · 2 cores / 2 GB",
  });
  expect(canonicalRunnerSize(" Unknown ")).toEqual({
    key: "Unknown",
    label: "Unknown",
  });

  expect(
    summarizeRunnerSizes([
      "Custom · 1 vCPU / 1 GiB",
      "Custom · 1 core / 1 GB",
      "Standard · 2 vCPU / 8 GiB",
      "Standard · 2 cores / 8 GB",
      "Custom · 3 cores / 6 GB",
      null,
    ]),
  ).toEqual({
    counts: [
      { label: "Standard · 2 cores / 8 GB", shortName: "Standard", count: 2 },
      { label: "Custom", shortName: "Custom", count: 3 },
      { label: "No limit", shortName: "No limit", count: 1 },
    ],
    summary: "2 × Standard, 3 × Custom, 1 × No limit",
  });
});

const builder = { name: "Builder", cpuMillis: 3_000, memoryMiB: 6_144 };

test("a spec matching a named size shows that name; presets keep theirs", () => {
  expect(deriveSizeLabel({ cpuMillis: 3_000, memoryMiB: 6_144 })).toBe(
    "Custom · 3 cores / 6 GB",
  );
  expect(
    deriveSizeLabel({ cpuMillis: 3_000, memoryMiB: 6_144 }, undefined, [
      builder,
    ]),
  ).toBe("Builder · 3 cores / 6 GB");
  // Labels stored before the size was named take its name by spec.
  expect(canonicalRunnerSize("Custom · 3 vCPU / 6 GiB", [builder])).toEqual({
    key: "3000m/6144Mi",
    label: "Builder · 3 cores / 6 GB",
  });
  expect(canonicalRunnerSize("Standard · 2 cores / 8 GB", [builder])).toEqual({
    key: "2000m/8192Mi",
    label: "Standard · 2 cores / 8 GB",
  });
});

test("runner size counts group unnamed custom specs as one Custom entry after presets and named sizes", () => {
  expect(
    groupRunnerSizeCounts(
      [
        { label: "Custom · 1 core / 1 GB", count: 1 },
        { label: "Custom · 3 cores / 6 GB", count: 2 },
        { label: "Custom · 1.5 cores / 3 GB", count: 1 },
        { label: "Standard · 2 cores / 8 GB", count: 2 },
        { label: "Bunny maximum", count: 1 },
      ],
      [builder],
    ).map(({ key, displayName, count }) => ({ key, displayName, count })),
  ).toEqual([
    { key: "2000m/8192Mi", displayName: "Standard", count: 2 },
    { key: "3000m/6144Mi", displayName: "Builder", count: 2 },
    { key: "custom", displayName: "Custom", count: 2 },
    { key: "Bunny maximum", displayName: "Bunny maximum", count: 1 },
  ]);
  expect(
    summarizeRunnerSizes(
      ["Custom · 3 cores / 6 GB", "Custom · 1 core / 1 GB"],
      [builder],
    ).summary,
  ).toBe("1 × Builder, 1 × Custom");
});

test("runner size settings accept named sizes within the per-runner limit", () => {
  expect(
    parseRunnerSizeSettings(
      {
        namedSizes: [{ ...builder, name: "  Builder  " }],
        hiddenPresets: ["xl", "slim", "xl"],
      },
      defaultPodResourceCeiling,
    ),
  ).toEqual({
    value: { namedSizes: [builder], hiddenPresets: ["slim", "xl"] },
  });
  expect(parseRunnerSizeSettings({}, defaultPodResourceCeiling)).toEqual({
    value: { namedSizes: [], hiddenPresets: [] },
  });
});

function sizeSettingsIssue(
  input: unknown,
  ceiling = defaultPodResourceCeiling,
) {
  const result = parseRunnerSizeSettings(input, ceiling);
  return "issue" in result ? result.issue : null;
}

const nameRule =
  "Enter a name of up to 32 letters, numbers, spaces or . _ ( ) + -";
const cpuRule = "Enter CPU in increments of 0.001 cores, up to 8 cores.";
const memoryRule = "Enter memory as whole MB, up to 32 GB.";
test.each<[string, object[], string, string]>([
  ["an empty name", [{ ...builder, name: "" }], "0.name", nameRule],
  ["a separator", [{ ...builder, name: "Big · 4" }], "0.name", nameRule],
  ["a long name", [{ ...builder, name: "x".repeat(33) }], "0.name", nameRule],
  [
    "the built-in name custom",
    [{ ...builder, name: "custom" }],
    "0.name",
    "custom is a built-in size name.",
  ],
  [
    "a preset's name",
    [{ ...builder, name: "standard" }],
    "0.name",
    "standard is a built-in size name.",
  ],
  [
    "a name another size has",
    [builder, { ...builder, name: "BUILDER", cpuMillis: 4_000 }],
    "1.name",
    "Another size is already named BUILDER.",
  ],
  [
    "CPU above the 8-core per-runner limit",
    [{ ...builder, cpuMillis: 9_000 }],
    "0.cpuMillis",
    cpuRule,
  ],
  [
    "a fraction of a millicore",
    [{ ...builder, cpuMillis: 1_000.5 }],
    "0.cpuMillis",
    cpuRule,
  ],
  [
    "memory above the 32 GB per-runner limit",
    [{ ...builder, memoryMiB: 40_000 }],
    "0.memoryMiB",
    memoryRule,
  ],
  [
    "a missing memory limit",
    [{ name: "Builder", cpuMillis: 2_000 }],
    "0.memoryMiB",
    memoryRule,
  ],
  // A spec another size already uses would show under two names.
  [
    "a preset's spec",
    [{ name: "Default", cpuMillis: 2_000, memoryMiB: 8_192 }],
    "0.memoryMiB",
    "Standard already uses this CPU and memory.",
  ],
  [
    "a spec another named size has",
    [builder, { ...builder, name: "Other" }],
    "1.memoryMiB",
    "Builder already uses this CPU and memory.",
  ],
])("runner size settings refuse %s", (_case, namedSizes, field, message) => {
  expect(sizeSettingsIssue({ namedSizes })).toEqual({
    field: `namedSizes.${field}`,
    message,
  });
});

test("runner size settings refuse unknown presets, too many sizes and an empty choice list", () => {
  expect(sizeSettingsIssue({ hiddenPresets: ["huge"] })?.field).toBe(
    "hiddenPresets",
  );
  expect(
    sizeSettingsIssue({ namedSizes: Array.from({ length: 21 }, () => builder) })
      ?.field,
  ).toBe("namedSizes");

  const allPresets = ["slim", "compact", "standard", "large", "xl"];
  expect(sizeSettingsIssue({ hiddenPresets: allPresets })).toEqual({
    field: "hiddenPresets",
    message: "Keep at least one size that fits the per-runner limit.",
  });
  expect(
    sizeSettingsIssue({ hiddenPresets: allPresets, namedSizes: [builder] }),
  ).toBeNull();
  // XL alone fits the standard limit, but no built-in size fits a 1-core / 4 GB
  // account, so there a named size has to stay.
  const onlyXl = ["slim", "compact", "standard", "large"];
  expect(sizeSettingsIssue({ hiddenPresets: onlyXl })).toBeNull();
  expect(
    sizeSettingsIssue({ hiddenPresets: onlyXl }, minimumPodResourceCeiling)
      ?.field,
  ).toBe("hiddenPresets");
  const small = { name: "Small", cpuMillis: 1_000, memoryMiB: 4_096 };
  expect(
    selectableRunnerSizeCount(
      { namedSizes: [], hiddenPresets: [] },
      minimumPodResourceCeiling,
    ),
  ).toBe(0);
  expect(
    sizeSettingsIssue(
      { hiddenPresets: onlyXl, namedSizes: [small] },
      minimumPodResourceCeiling,
    ),
  ).toBeNull();
});
