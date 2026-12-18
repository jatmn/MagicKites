import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  defaultPodResourceCeiling,
  deriveRunnerSize,
  deriveSizeLabel,
  ephemeralStorageLimitGiB,
  minimumPodResourceCeiling,
  shortSizeName,
  summarizeRunnerSizes,
  validatePodLayout,
  type PodResourceCeiling,
} from "../../packages/control/store/runner-resources.ts";
import {
  computeResourceEnvelope,
  defaultMemoryMiBForCpu,
  firstAvailablePreset,
  RUNNER_LAYOUT_TEMPLATES,
  RUNNER_SIZE_PRESETS,
  runnerSizePresets,
} from "./runner-presets.ts";

const fourCore32GiBCeiling: PodResourceCeiling = {
  cpuMillis: 4_000,
  memoryBytes: 32 * 2 ** 30,
};
const fourCore8GiBCeiling: PodResourceCeiling = {
  cpuMillis: 4_000,
  memoryBytes: 8 * 2 ** 30,
};

test("defines the GitHub-matched runner size presets plus the Pullfrog-recommended Compact size within Bunny's standard per-pod maximum", () => {
  expect(RUNNER_SIZE_PRESETS).toEqual([
    {
      id: "slim",
      name: "Slim",
      cpuMillis: 1_000,
      memoryMiB: 5_120,
      ephemeralGiB: ephemeralStorageLimitGiB,
      githubLabel: "like ubuntu-slim",
    },
    {
      id: "compact",
      name: "Compact",
      cpuMillis: 2_000,
      memoryMiB: 2_048,
      ephemeralGiB: ephemeralStorageLimitGiB,
      githubLabel: "lightweight / Pullfrog",
      tooltip: "Recommended for Pullfrog",
    },
    {
      id: "standard",
      name: "Standard",
      cpuMillis: 2_000,
      memoryMiB: 8_192,
      ephemeralGiB: ephemeralStorageLimitGiB,
      githubLabel: "like ubuntu-latest (private)",
    },
    {
      id: "large",
      name: "Large",
      cpuMillis: 4_000,
      memoryMiB: 16_384,
      ephemeralGiB: ephemeralStorageLimitGiB,
      githubLabel: "like ubuntu-latest (public) / 4-core",
    },
    {
      id: "xl",
      name: "XL",
      cpuMillis: 8_000,
      memoryMiB: 32_768,
      ephemeralGiB: ephemeralStorageLimitGiB,
      githubLabel: "like 8-core larger",
    },
  ]);
});

test("CI guard: every built-in runner-size preset and layout template fits within defaultPodResourceCeiling and ships zero placeholder digests", () => {
  expect(RUNNER_SIZE_PRESETS.length).toBeGreaterThan(0);
  for (const preset of RUNNER_SIZE_PRESETS) {
    const issues = validatePodLayout(
      {
        runnerLimits: {
          cpuMillis: preset.cpuMillis,
          memoryMiB: preset.memoryMiB,
        },
        runnerEphemeralGiB: preset.ephemeralGiB,
      },
      defaultPodResourceCeiling,
    );
    expect(
      issues,
      `Preset "${preset.id}" must fit defaultPodResourceCeiling`,
    ).toEqual([]);
  }

  expect(RUNNER_LAYOUT_TEMPLATES.length).toBeGreaterThan(0);
  const resolvedTestDigest = `sha256:${"a".repeat(64)}`;
  const syntheticHexPattern =
    /(?:01234567|0b0c0d0e|9a8b7c6d|deadbeef|cafebabe|12345678)/i;
  for (const template of RUNNER_LAYOUT_TEMPLATES) {
    for (const extra of template.extraContainers) {
      // Built-in sidecar templates must never ship synthetic/hardcoded placeholder digests.
      expect(
        extra.image.digest,
        `Template "${template.id}" container "${extra.name}" must require live digest resolution`,
      ).toBe("");
      expect(extra.image.digest).not.toMatch(syntheticHexPattern);
    }
    if (template.extraContainers.length > 0) {
      // Saving an unresolved template directly must fail validation until a digest is looked up or pasted.
      const unresolvedIssues = validatePodLayout(
        {
          runnerLimits: template.runnerLimits,
          runnerEphemeralGiB: template.runnerEphemeralGiB,
          extraContainers: template.extraContainers,
          volumes: template.volumes,
        },
        defaultPodResourceCeiling,
      );
      expect(unresolvedIssues).toContainEqual(
        expect.objectContaining({ code: "invalid-container-digest" }),
      );
    }
    // Once a digest is resolved, every template's CPU, memory, ephemeral disk, and volumes fit defaultPodResourceCeiling.
    const issues = validatePodLayout(
      {
        runnerLimits: template.runnerLimits,
        runnerEphemeralGiB: template.runnerEphemeralGiB,
        extraContainers: template.extraContainers.map((extra) => ({
          ...extra,
          image: { ...extra.image, digest: resolvedTestDigest },
        })),
        volumes: template.volumes,
      },
      defaultPodResourceCeiling,
    );
    expect(
      issues,
      `Layout template "${template.id}" must fit defaultPodResourceCeiling once digest is resolved`,
    ).toEqual([]);
  }
});

test("evaluates preset availability and operator-facing reasons against the active Bunny maximum and sidecar reservation", () => {
  // Default Bunny maximum (8 cores / 32 GB): every preset is available.
  const standardAccount = runnerSizePresets(defaultPodResourceCeiling);
  expect(
    standardAccount.map((p) => [
      p.id,
      p.specLabel,
      p.available,
      p.unavailableReason,
    ]),
  ).toEqual([
    ["slim", "1 core / 5 GB", true, null],
    ["compact", "2 cores / 2 GB", true, null],
    ["standard", "2 cores / 8 GB", true, null],
    ["large", "4 cores / 16 GB", true, null],
    ["xl", "8 cores / 32 GB", true, null],
  ]);
  expect(firstAvailablePreset(defaultPodResourceCeiling)?.id).toBe("slim");

  // Trial account (1 core / 4 GB): Slim exceeds memory only; Compact exceeds CPU only; Standard..XL exceed both.
  const trialAccount = runnerSizePresets(minimumPodResourceCeiling);
  expect(
    trialAccount.map((p) => [p.id, p.available, p.unavailableReason]),
  ).toEqual([
    ["slim", false, "Above Bunny's maximum memory (4 GB)"],
    ["compact", false, "Above Bunny's maximum CPU (1 core)"],
    ["standard", false, "Above Bunny's maximum (1 core / 4 GB)"],
    ["large", false, "Above Bunny's maximum (1 core / 4 GB)"],
    ["xl", false, "Above Bunny's maximum (1 core / 4 GB)"],
  ]);
  expect(firstAvailablePreset(minimumPodResourceCeiling)).toBeNull();

  // CPU-only limit exceeded (4 cores / 32 GB): XL exceeds CPU only.
  const cpuConstrained = runnerSizePresets(fourCore32GiBCeiling);
  expect(
    cpuConstrained.map((p) => [p.id, p.available, p.unavailableReason]),
  ).toEqual([
    ["slim", true, null],
    ["compact", true, null],
    ["standard", true, null],
    ["large", true, null],
    ["xl", false, "Above Bunny's maximum CPU (4 cores)"],
  ]);

  // Multi-container sidecar reservation (e.g. 2 cores / 4 GB): XL exceeds remaining Bunny maximum (6 cores / 28 GB).
  const withSidecar = runnerSizePresets(defaultPodResourceCeiling, {
    cpuMillis: 2_000,
    memoryMiB: 4_096,
  });
  expect(
    withSidecar.map((p) => [p.id, p.available, p.unavailableReason]),
  ).toEqual([
    ["slim", true, null],
    ["compact", true, null],
    ["standard", true, null],
    ["large", true, null],
    ["xl", false, "Above remaining Bunny maximum (6 cores / 28 GB)"],
  ]);

  // A sidecar leaving 2 cores / 4 GB: Compact is the only preset that still fits.
  const tightSidecar = runnerSizePresets(fourCore8GiBCeiling, {
    cpuMillis: 2_000,
    memoryMiB: 4_096,
  });
  expect(
    tightSidecar.map((p) => [p.id, p.available, p.unavailableReason]),
  ).toEqual([
    ["slim", false, "Above remaining Bunny maximum memory (4 GB)"],
    ["compact", true, null],
    ["standard", false, "Above remaining Bunny maximum memory (4 GB)"],
    ["large", false, "Above remaining Bunny maximum (2 cores / 4 GB)"],
    ["xl", false, "Above remaining Bunny maximum (2 cores / 4 GB)"],
  ]);
  expect(
    firstAvailablePreset(fourCore8GiBCeiling, {
      cpuMillis: 2_000,
      memoryMiB: 4_096,
    })?.id,
  ).toBe("compact");

  // Operator-facing labels and reasons never use "ceiling" wording.
  for (const list of [
    standardAccount,
    trialAccount,
    cpuConstrained,
    withSidecar,
    tightSidecar,
  ]) {
    for (const preset of list) {
      expect(preset.label.toLowerCase()).not.toContain("ceiling");
      expect((preset.unavailableReason ?? "").toLowerCase()).not.toContain(
        "ceiling",
      );
    }
  }
});

test("defaults custom memory to 4 GiB per vCPU and caps cleanly to pod maximum memory when needed", () => {
  expect(defaultMemoryMiBForCpu(1, defaultPodResourceCeiling)).toEqual({
    memoryMiB: 4_096,
    capped: false,
  });
  expect(defaultMemoryMiBForCpu(2, defaultPodResourceCeiling)).toEqual({
    memoryMiB: 8_192,
    capped: false,
  });
  expect(defaultMemoryMiBForCpu(4, defaultPodResourceCeiling)).toEqual({
    memoryMiB: 16_384,
    capped: false,
  });
  expect(defaultMemoryMiBForCpu(8, defaultPodResourceCeiling)).toEqual({
    memoryMiB: 32_768,
    capped: false,
  });
  expect(defaultMemoryMiBForCpu(1.5, defaultPodResourceCeiling)).toEqual({
    memoryMiB: 6_144,
    capped: false,
  });
  expect(defaultMemoryMiBForCpu(4, fourCore8GiBCeiling)).toEqual({
    memoryMiB: 8_192,
    capped: true,
  });
  expect(defaultMemoryMiBForCpu(0, defaultPodResourceCeiling)).toBeNull();
  expect(defaultMemoryMiBForCpu(-2, defaultPodResourceCeiling)).toBeNull();

  // Envelope uses 4 GiB/vCPU default for pool-level CPU-only input, capped when needed.
  expect(
    computeResourceEnvelope(
      { cpuText: "4", memoryText: "" },
      defaultPodResourceCeiling,
      2,
    ),
  ).toMatchObject({
    effectiveCpuCores: 4,
    effectiveMemoryMiB: 16_384,
    cpuSource: "explicit",
    memorySource: "cpu-default",
    memoryDefaultCapped: false,
    sizing: "right-sized",
    poolMaxCpuCores: 8,
    poolMaxMemoryMiB: 32_768,
  });
  expect(
    computeResourceEnvelope(
      { cpuText: "4", memoryText: "" },
      fourCore8GiBCeiling,
    ),
  ).toMatchObject({
    effectiveCpuCores: 4,
    effectiveMemoryMiB: 8_192,
    memorySource: "cpu-default",
    memoryDefaultCapped: true,
    sizing: "near-ceiling",
  });
});

test("runner-presets.ts stays pure with no React imports", () => {
  const source = readFileSync(
    resolve(import.meta.dir, "runner-presets.ts"),
    "utf8",
  );
  expect(source).not.toMatch(/from\s+["']react["']/);
  expect(source).not.toMatch(/from\s+["']\.\/.*\.tsx["']/);
});

test("derives canonical size labels for presets, custom shapes, partial limits, and runner size summaries", () => {
  expect(deriveSizeLabel({ cpuMillis: 1_000, memoryMiB: 5_120 })).toBe(
    "Slim · 1 core / 5 GB",
  );
  expect(deriveSizeLabel({ cpuMillis: 2_000, memoryMiB: 2_048 })).toBe(
    "Compact · 2 cores / 2 GB",
  );
  expect(deriveSizeLabel({ cpuMillis: 2_000, memoryMiB: 8_192 })).toBe(
    "Standard · 2 cores / 8 GB",
  );
  expect(deriveSizeLabel({ cpuMillis: 4_000, memoryMiB: 16_384 })).toBe(
    "Large · 4 cores / 16 GB",
  );
  expect(deriveSizeLabel({ cpuMillis: 8_000, memoryMiB: 32_768 })).toBe(
    "XL · 8 cores / 32 GB",
  );
  expect(deriveSizeLabel({ cpuMillis: 16_000, memoryMiB: 65_536 })).toBe(
    "Custom · 16 cores / 64 GB",
  );
  expect(deriveSizeLabel({ cpuMillis: 3_000, memoryMiB: 6_144 })).toBe(
    "Custom · 3 cores / 6 GB",
  );
  expect(deriveSizeLabel({ cpuMillis: 1_500 })).toBe("Custom · 1.5 cores");
  expect(deriveSizeLabel({ memoryMiB: 512 })).toBe("Custom · 512 MB");
  expect(deriveSizeLabel({})).toBeNull();
  expect(deriveSizeLabel(undefined)).toBeNull();
  expect(deriveRunnerSize({ cpuMillis: 2_000, memoryMiB: 8_192 })).toEqual({
    presetId: "standard",
    name: "Standard",
    specLabel: "2 cores / 8 GB",
    label: "Standard · 2 cores / 8 GB",
  });
  expect(deriveRunnerSize({ cpuMillis: 2_000, memoryMiB: 2_048 })).toEqual({
    presetId: "compact",
    name: "Compact",
    specLabel: "2 cores / 2 GB",
    label: "Compact · 2 cores / 2 GB",
  });
  expect(shortSizeName("Standard · 2 cores / 8 GB")).toBe("Standard");
  expect(shortSizeName(null)).toBe("No limit");
  expect(
    summarizeRunnerSizes([
      "Standard · 2 cores / 8 GB",
      "Compact · 2 cores / 2 GB",
      "Slim · 1 core / 5 GB",
      "Slim · 1 core / 5 GB",
      "Slim · 1 core / 5 GB",
    ]),
  ).toEqual({
    counts: [
      { label: "Slim · 1 core / 5 GB", shortName: "Slim", count: 3 },
      { label: "Compact · 2 cores / 2 GB", shortName: "Compact", count: 1 },
      { label: "Standard · 2 cores / 8 GB", shortName: "Standard", count: 1 },
    ],
    summary: "3 × Slim, 1 × Compact, 1 × Standard",
  });
});
