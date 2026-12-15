import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  defaultPodResourceCeiling,
  minimumPodResourceCeiling,
  type PodResourceCeiling,
} from "../../packages/control/store/runner-resources.ts";
import {
  computeResourceEnvelope,
  defaultMemoryMiBForCpu,
  firstAvailablePreset,
  RUNNER_SIZE_PRESETS,
  runnerSizePresets,
} from "./runner-presets.ts";

const sixteenCoreCeiling: PodResourceCeiling = { cpuMillis: 16_000, memoryBytes: 64 * 2 ** 30 };
const fourCore32GiBCeiling: PodResourceCeiling = { cpuMillis: 4_000, memoryBytes: 32 * 2 ** 30 };
const fourCore8GiBCeiling: PodResourceCeiling = { cpuMillis: 4_000, memoryBytes: 8 * 2 ** 30 };

test("defines the 5 GitHub-matched runner size presets including 16 GiB and 32 GiB sizes", () => {
  expect(RUNNER_SIZE_PRESETS).toEqual([
    { id: "slim", name: "Slim", cpuMillis: 1_000, memoryMiB: 5_120, githubLabel: "like ubuntu-slim" },
    { id: "standard", name: "Standard", cpuMillis: 2_000, memoryMiB: 8_192, githubLabel: "like ubuntu-latest (private)" },
    { id: "large", name: "Large", cpuMillis: 4_000, memoryMiB: 16_384, githubLabel: "like ubuntu-latest (public) / 4-core" },
    { id: "xl", name: "XL", cpuMillis: 8_000, memoryMiB: 32_768, githubLabel: "like 8-core larger" },
    { id: "2xl", name: "2XL", cpuMillis: 16_000, memoryMiB: 65_536, githubLabel: "like 16-core larger" },
  ]);
});

test("evaluates preset availability and operator-facing reasons against the live Bunny pod maximum", () => {
  // Default Bunny pod maximum (8 vCPU / 32 GiB): Slim..XL available, 2XL unavailable.
  const standardAccount = runnerSizePresets(defaultPodResourceCeiling);
  expect(standardAccount.map((p) => [p.id, p.specLabel, p.available, p.unavailableReason])).toEqual([
    ["slim", "1 vCPU / 5 GiB", true, null],
    ["standard", "2 vCPU / 8 GiB", true, null],
    ["large", "4 vCPU / 16 GiB", true, null],
    ["xl", "8 vCPU / 32 GiB", true, null],
    ["2xl", "16 vCPU / 64 GiB", false, "Exceeds pod maximum (8 vCPU / 32 GiB)"],
  ]);
  expect(firstAvailablePreset(defaultPodResourceCeiling)?.id).toBe("slim");

  // 16 vCPU / 64 GiB pod maximum enables all 5 presets including 2XL.
  const largeAccount = runnerSizePresets(sixteenCoreCeiling);
  expect(largeAccount.every((p) => p.available && p.unavailableReason === null)).toBe(true);

  // Trial account (1 vCPU / 4 GiB): Slim exceeds memory only; Standard..2XL exceed both CPU and memory.
  const trialAccount = runnerSizePresets(minimumPodResourceCeiling);
  expect(trialAccount.map((p) => [p.id, p.available, p.unavailableReason])).toEqual([
    ["slim", false, "Exceeds pod maximum memory (4 GiB)"],
    ["standard", false, "Exceeds pod maximum (1 vCPU / 4 GiB)"],
    ["large", false, "Exceeds pod maximum (1 vCPU / 4 GiB)"],
    ["xl", false, "Exceeds pod maximum (1 vCPU / 4 GiB)"],
    ["2xl", false, "Exceeds pod maximum (1 vCPU / 4 GiB)"],
  ]);
  expect(firstAvailablePreset(minimumPodResourceCeiling)).toBeNull();

  // CPU-only limit exceeded (4 vCPU / 32 GiB): XL exceeds CPU only; 2XL exceeds both.
  const cpuConstrained = runnerSizePresets(fourCore32GiBCeiling);
  expect(cpuConstrained.map((p) => [p.id, p.available, p.unavailableReason])).toEqual([
    ["slim", true, null],
    ["standard", true, null],
    ["large", true, null],
    ["xl", false, "Exceeds pod maximum CPU (4 vCPU)"],
    ["2xl", false, "Exceeds pod maximum (4 vCPU / 32 GiB)"],
  ]);

  // Operator-facing labels and reasons never use "ceiling" wording.
  for (const list of [standardAccount, largeAccount, trialAccount, cpuConstrained]) {
    for (const preset of list) {
      expect(preset.label.toLowerCase()).not.toContain("ceiling");
      expect((preset.unavailableReason ?? "").toLowerCase()).not.toContain("ceiling");
    }
  }
});

test("defaults custom memory to 4 GiB per vCPU and caps cleanly to pod maximum memory when needed", () => {
  expect(defaultMemoryMiBForCpu(1, defaultPodResourceCeiling)).toEqual({ memoryMiB: 4_096, capped: false });
  expect(defaultMemoryMiBForCpu(2, defaultPodResourceCeiling)).toEqual({ memoryMiB: 8_192, capped: false });
  expect(defaultMemoryMiBForCpu(4, defaultPodResourceCeiling)).toEqual({ memoryMiB: 16_384, capped: false });
  expect(defaultMemoryMiBForCpu(8, defaultPodResourceCeiling)).toEqual({ memoryMiB: 32_768, capped: false });
  expect(defaultMemoryMiBForCpu(1.5, defaultPodResourceCeiling)).toEqual({ memoryMiB: 6_144, capped: false });
  expect(defaultMemoryMiBForCpu(4, fourCore8GiBCeiling)).toEqual({ memoryMiB: 8_192, capped: true });
  expect(defaultMemoryMiBForCpu(0, defaultPodResourceCeiling)).toBeNull();
  expect(defaultMemoryMiBForCpu(-2, defaultPodResourceCeiling)).toBeNull();

  // Envelope uses 4 GiB/vCPU default for pool-level CPU-only input, capped when needed.
  expect(computeResourceEnvelope({ cpuText: "4", memoryText: "" }, defaultPodResourceCeiling, 2)).toMatchObject({
    effectiveCpuCores: 4,
    effectiveMemoryMiB: 16_384,
    cpuSource: "explicit",
    memorySource: "cpu-default",
    memoryDefaultCapped: false,
    sizing: "right-sized",
    poolMaxCpuCores: 8,
    poolMaxMemoryMiB: 32_768,
  });
  expect(computeResourceEnvelope({ cpuText: "4", memoryText: "" }, fourCore8GiBCeiling)).toMatchObject({
    effectiveCpuCores: 4,
    effectiveMemoryMiB: 8_192,
    memorySource: "cpu-default",
    memoryDefaultCapped: true,
    sizing: "near-ceiling",
  });
});

test("runner-presets.ts stays pure with no React imports", () => {
  const source = readFileSync(resolve(import.meta.dir, "runner-presets.ts"), "utf8");
  expect(source).not.toMatch(/from\s+["']react["']/);
  expect(source).not.toMatch(/from\s+["']\.\/.*\.tsx["']/);
});
