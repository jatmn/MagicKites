import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  defaultPodResourceCeiling,
  type RunnerSizeSettings,
} from "../../packages/control/store/runner-resources.ts";
import { parseDashboardRoute } from "./dashboard-navigation.ts";
import { summarizeFleetSizes, type Pool } from "./fleet-model.ts";
import { formatDisplaySizeLabel } from "./format.ts";
import { SettingsContent } from "./installation-settings.tsx";
import {
  defaultRunnerSizeForCeiling,
  resolveCreateResourceLimits,
} from "./pool-create-model.ts";
import { CreatePool, type SetupOptions } from "./pool-create.tsx";
import { runnerSizePresets } from "./runner-presets.ts";
import { ResourceLimitFields } from "./runner-resource-fields.tsx";
import { setRunnerSizeCatalog } from "./runner-size-catalog.ts";
import { RunnerSizeEditor } from "./runner-sizes.tsx";

afterEach(() => setRunnerSizeCatalog({ namedSizes: [], hiddenPresets: [] }));

const builder = { name: "Builder", cpuMillis: 3_000, memoryMiB: 6_144 };
const settings: RunnerSizeSettings = {
  namedSizes: [builder],
  hiddenPresets: ["slim", "xl"],
};
const session = {
  csrfToken: "tok",
  capabilities: { installation: ["create-pool"], pool: ["view-status"] },
};
const choices: SetupOptions = {
  clusters: [],
  registries: [],
  regions: [{ id: "DE", name: "DE", hasCapacity: true }],
  releaseRegistryId: "42",
  canGenerateAgentToken: false,
  podCeiling: defaultPodResourceCeiling,
};

test("size choices drop hidden presets and add named sizes checked against the remaining limit", () => {
  expect(
    runnerSizePresets(defaultPodResourceCeiling, undefined, settings).map(
      ({ id, name, available }) => [id, name, available],
    ),
  ).toEqual([
    ["compact", "Compact", true],
    ["standard", "Standard", true],
    ["large", "Large", true],
    ["named:Builder", "Builder", true],
  ]);
  // A sidecar taking 6 cores leaves 2 for the runner.
  const reserved = runnerSizePresets(
    defaultPodResourceCeiling,
    { cpuMillis: 6_000 },
    settings,
  ).find(({ id }) => id === "named:Builder");
  expect(reserved).toMatchObject({
    available: false,
    unavailableReason: "Above remaining Bunny maximum CPU (2 cores)",
    label:
      "Builder · 3 cores / 6 GB (added in Settings) — Above remaining Bunny maximum CPU (2 cores)",
  });

  expect(defaultRunnerSizeForCeiling(defaultPodResourceCeiling, settings)).toBe(
    "compact",
  );
  expect(
    resolveCreateResourceLimits(
      { size: "named:Builder", customCpu: "", customMemory: "" },
      defaultPodResourceCeiling,
      settings,
    ),
  ).toEqual({
    value: { cpuMillis: 3_000, memoryMiB: 6_144 },
    label: "Builder · 3 cores / 6 GB (added in Settings)",
  });
  expect(
    resolveCreateResourceLimits(
      { size: "named:Gone", customCpu: "", customMemory: "" },
      defaultPodResourceCeiling,
      settings,
    ),
  ).toEqual({
    field: "runnerSize",
    error: "This size is no longer offered. Choose another size.",
  });
});

test("Create pool and Runner setup offer named sizes and leave hidden presets out", () => {
  setRunnerSizeCatalog(settings);
  const create = renderToStaticMarkup(
    <CreatePool
      session={session}
      onCreated={() => {}}
      initialChoices={choices}
    />,
  );
  const values = [
    ...create.matchAll(/<input(?=[^>]*name="runnerSize")[^>]*value="([^"]+)"/g),
  ].map((match) => match[1]);
  expect(values).toEqual([
    "compact",
    "standard",
    "large",
    "named:Builder",
    "custom",
  ]);
  expect(create).toContain("3 cores · 6 GB");

  const setup = renderToStaticMarkup(
    <ResourceLimitFields
      ceiling={defaultPodResourceCeiling}
      limits={{ cpuMillis: 3_000, memoryMiB: 6_144 }}
      prefix="limit"
    />,
  );
  expect(setup).toContain(
    'aria-label="Builder · 3 cores / 6 GB (added in Settings)"',
  );
  expect(setup).not.toContain('aria-label="Slim');
  expect(setup).not.toContain('aria-label="XL');
  // The saved spec matches Builder, so its quick size shows as selected.
  const active = [
    ...setup.matchAll(/<button[^>]*button primary[^>]*aria-label="([^"]+)"/g),
  ].map((match) => match[1]);
  expect(active).toEqual(["Builder · 3 cores / 6 GB (added in Settings)"]);
});

function runner(sizeLabel: string) {
  return { sizeLabel } as NonNullable<Pool["runners"]>[number];
}

test("size displays name specs after Settings sizes and group other custom specs", () => {
  expect(formatDisplaySizeLabel("Custom · 3 cores / 6 GB")).toBe(
    "Custom · 3 cores / 6 GB",
  );
  setRunnerSizeCatalog(settings);
  expect(formatDisplaySizeLabel("Custom · 3 vCPU / 6 GiB")).toBe(
    "Builder · 3 cores / 6 GB",
  );
  // A hidden preset keeps its name in displays.
  expect(formatDisplaySizeLabel("Custom · 1 core / 5 GB")).toBe(
    "Slim · 1 core / 5 GB",
  );
  expect(
    summarizeFleetSizes([
      {
        runners: [
          runner("Custom · 3 cores / 6 GB"),
          runner("Custom · 1 core / 1 GB"),
          runner("Custom · 1.5 cores / 3 GB"),
          runner("Standard · 2 cores / 8 GB"),
        ],
      } as Pool,
    ]).summary,
  ).toBe("1 × Standard, 1 × Builder, 2 × Custom");
});

test("Admin → Settings → Runner sizes lists built-in visibility and named sizes for create-pool holders", () => {
  expect(parseDashboardRoute("#/settings/runner-sizes")).toEqual({
    section: "settings",
    page: "runner-sizes",
  });
  const html = renderToStaticMarkup(
    <RunnerSizeEditor
      session={session}
      view={{ revision: 3, podCeiling: defaultPodResourceCeiling, ...settings }}
    />,
  );
  const switches = [
    ...html.matchAll(
      /<button[^>]*role="switch"[^>]*aria-checked="(true|false)"[^>]*aria-label="Show ([^"]+)"/g,
    ),
  ].map((match) => [match[2], match[1]]);
  expect(switches).toEqual([
    ["Slim", "false"],
    ["Compact", "true"],
    ["Standard", "true"],
    ["Large", "true"],
    ["XL", "false"],
  ]);
  expect(html).toContain("Builder");
  expect(html).toContain("3 cores / 6 GB");
  expect(html).toContain('aria-label="Edit Builder"');
  expect(html).toContain('aria-label="Remove Builder"');
  expect(html).toContain("Add size");

  const viewer = renderToStaticMarkup(
    <SettingsContent
      page="runner-sizes"
      session={{
        csrfToken: "tok",
        capabilities: { installation: [], pool: ["view-status"] },
      }}
      data={null}
      jobs={undefined}
      jobsError={undefined}
      selected={undefined}
      refresh={() => {}}
    />,
  );
  expect(viewer).toContain("Your role lacks access");
});
