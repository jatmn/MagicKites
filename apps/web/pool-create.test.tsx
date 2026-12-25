import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SecretBox } from "../../packages/control/engine/secrets.ts";
import {
  defaultPodResourceCeiling,
  minimumPodResourceCeiling,
} from "../../packages/control/store/runner-resources.ts";
import { readPoolPolicy } from "../../packages/control/store/policy.ts";
import {
  describeBunnyRegionCode,
  formatBunnyRegion,
  groupBunnyRegions,
  parseAdditionalRegions,
} from "./bunny-regions.ts";
import {
  buildCreatePoolPayload,
  defaultRunnerSize,
  defaultRunnerSizeForCeiling,
  filterPickerChoices,
  imageDigestPath,
  imageRepositoriesPath,
  imageTagsPath,
  queueDefaults,
  resolveCreateResourceLimits,
  validatePoolCreateField,
} from "./pool-create-model.ts";
import {
  CreatePool,
  SearchablePicker,
  type SetupOptions,
} from "./pool-create.tsx";
import { PoolLayoutFields, layoutInputName } from "./pool-layout-fields.tsx";
import {
  RemoteBuilderFields,
  emptyRemoteBuilderDraft,
} from "./remote-builder-fields.tsx";
import { RunnerPackingPreview } from "./runner-packing-preview.tsx";
import { runnerSizePresets } from "./runner-presets.ts";
import { ResourceLimitFields } from "./runner-resource-fields.tsx";
import { policyFromFields } from "./settings-model.ts";
import { hides, shows } from "./tests/markup.ts";
import { jsonRequest, openStore, operationRoutes } from "./tests/pool-store.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const session = {
  csrfToken: "tok",
  capabilities: {
    installation: ["create-pool"],
    pool: ["view-status", "view-policy"],
  },
};
const sampleChoices: SetupOptions = {
  clusters: [
    { id: "11111111-1111-4111-8111-111111111111", name: "Primary CI" },
  ],
  registries: [{ id: "42", name: "Org Container Registry" }],
  regions: [
    { id: "LA", name: "LA", hasCapacity: true },
    { id: "NY", name: "New York", hasCapacity: true },
    { id: "DE", name: "DE", hasCapacity: true },
    { id: "SG", name: "SG", hasCapacity: false },
    { id: "SYD", name: "SYD", hasCapacity: true },
  ],
  releaseRegistryId: "42",
  canGenerateAgentToken: true,
  podCeiling: defaultPodResourceCeiling,
};

const renderCreate = (choices: Partial<SetupOptions> = {}) =>
  renderToStaticMarkup(
    <CreatePool
      session={session}
      onCreated={() => {}}
      initialChoices={{ ...sampleChoices, ...choices }}
    />,
  );

const renderSettings = (ceiling = defaultPodResourceCeiling) =>
  renderToStaticMarkup(
    <ResourceLimitFields ceiling={ceiling} prefix="poolLimit" />,
  );

const formatRegion = (id: string, name = id, hasCapacity = true) =>
  formatBunnyRegion({ id, name, hasCapacity });

test("groups Bunny regions by geography with city, country and code and avoids bare repeated codes", () => {
  expect(formatRegion("LA")).toEqual({
    value: "LA",
    code: "LA",
    shortLabel: "Los Angeles, US (LA)",
    label: "Los Angeles, US (LA)",
    hasCapacity: true,
    group: "North America",
  });
  expect(formatRegion("DE").label).toBe("Frankfurt, DE (DE)");
  expect(formatRegion("SG", "SG", false).label).toBe(
    "Singapore, SG (SG) — capacity unavailable",
  );
  // Unknown codes never produce repeated "ZZ (ZZ)" labels.
  expect(formatRegion("ZZ")).toMatchObject({
    shortLabel: "ZZ",
    label: "ZZ",
    group: "Other",
  });
  expect(formatRegion("XX", "New Region")).toMatchObject({
    shortLabel: "New Region (XX)",
    label: "New Region (XX)",
    group: "Other",
  });

  const grouped = groupBunnyRegions([
    { id: "SYD", name: "SYD", hasCapacity: true },
    { id: "DE", name: "Frankfurt", hasCapacity: true },
    { id: "LA", name: "LA", hasCapacity: true },
    { id: "NY", name: "NY", hasCapacity: true },
    { id: "ZZ", name: "ZZ", hasCapacity: true },
  ]);
  expect(
    grouped.map(({ group, options }) => [group, options.map((o) => o.label)]),
  ).toEqual([
    ["North America", ["Los Angeles, US (LA)", "New York, US (NY)"]],
    ["Europe", ["Frankfurt, DE (DE)"]],
    ["Asia-Pacific", ["Sydney, AU (SYD)"]],
    ["Other", ["ZZ"]],
  ]);
  expect(describeBunnyRegionCode("LA", sampleChoices.regions)).toBe(
    "Los Angeles, US (LA)",
  );
});

test("CreatePool selects GitHub Actions without queue fields when Buildkite is not configured", () => {
  const html = renderCreate({
    buildkiteConfigured: false,
    clusters: null,
    canGenerateAgentToken: false,
  });
  shows(html, '<option value="github" selected="">GitHub Actions</option>');
  shows(html, "2 apps");
  hides(html, 'name="maxRunnersPerPod"');
  const routing = html.match(/<select[^>]+name="routingBackend"[^>]*>/)?.[0];
  const id = routing?.match(/ id="([^"]+)"/)?.[1];
  expect(id).toBeDefined();
  expect(routing).toContain(`aria-describedby="${id}-help"`);
  shows(html, `id="${id}-help"`);
  hides(html, 'name="clusterId"', 'name="agentToken"');
});

test("manual Buildkite token help covers the first runner when verification is unavailable", () => {
  const html = renderCreate({ canGenerateAgentToken: false });
  shows(html, 'name="agentToken"');
  shows(html, 'aria-describedby="create-pool-agentToken-help"');
  shows(html, 'id="create-pool-agentToken-help"');
  shows(html, "Restrict this token to the selected queue and,");
  shows(html, "confirm the first runner connects before scaling up.");
});

test("additional placement codes are ordered, trimmed, unique and bounded", () => {
  expect(parseAdditionalRegions(" DE ", "  ").regions).toEqual([]);
  expect(parseAdditionalRegions(" DE ", " SG, LA, eu-2 ").regions).toEqual([
    "SG",
    "LA",
    "eu-2",
  ]);
  const codes = Array.from({ length: 15 }, (_, i) => `r-${i}`).join(",");
  expect(parseAdditionalRegions(" DE ", codes).error).toBeUndefined();
  for (const value of [
    "de",
    "LA, la",
    "SG,,NY",
    "bad/code",
    "x".repeat(33),
    codes + ",LA",
  ])
    expect(parseAdditionalRegions(" DE ", value).error).toBeDefined();
});

test("CreatePool groups regions and compares preset costs, selecting Slim or a custom size that fits", () => {
  const html = renderCreate();

  shows(html, 'data-slot="page-shell"', 'data-slot="form-section"');
  shows(html, 'name="routingBackend"');
  expect(
    html.match(/<select[^>]+name="routingBackend"[^>]*>/)?.[0],
  ).not.toContain("aria-describedby");
  shows(html, '<option value="buildkite" selected="">Buildkite</option>');
  shows(html, '<option value="github">GitHub Actions</option>');
  shows(html, '<option value="shared">');

  // Picker-driven searchable image repository & tag comboboxes with manual toggle, no helper buttons.
  shows(html, 'role="combobox"', 'name="repository"', 'name="tag"');
  shows(html, "Enter image manually");
  hides(html, "Find repositories", "Load tags", "Resolve Linux AMD64 digest");

  // Geographically grouped Bunny region dropdown with city, country and code (never "LA (LA)").
  shows(html, '<optgroup label="North America">', '<optgroup label="Europe">');
  shows(html, '<optgroup label="Asia-Pacific">', "Los Angeles, US (LA)");
  shows(html, "Frankfurt, DE (DE)");
  shows(html, "Singapore, SG (SG) — capacity unavailable");
  hides(html, "LA (LA)");
  shows(html, 'name="additionalRegions"', 'aria-label="Add a Bunny region"');

  expect(html.match(/data-slot="choice-card"/g)).toHaveLength(
    runnerSizePresets(defaultPodResourceCeiling).length + 1,
  );
  expect(html).toMatch(
    /<input(?=[^>]*name="runnerSize")(?=[^>]*value="slim")(?=[^>]*checked="")[^>]*>/,
  );
  shows(html, "1 core · 5 GB", "≈ $0.045 per hour");
  hides(html, 'name="poolLimitCpu"', 'name="poolLimitMemory"');
  shows(html, "Maximum runners", 'name="adminCeiling"');
  hides(html, 'name="scalingMode"');
  expect(html.match(/type="submit"/g)).toHaveLength(1);

  // When pod maximum is below Slim (1 vCPU / 4 GiB trial), all 5 presets disable with reasons and Custom is selected with 4 GiB/vCPU default.
  const trialHtml = renderCreate({ podCeiling: minimumPodResourceCeiling });
  for (const preset of runnerSizePresets(minimumPodResourceCeiling)) {
    expect(trialHtml).toMatch(
      new RegExp(
        `<input(?=[^>]*value="${preset.id}")(?=[^>]*disabled="")[^>]*>`,
      ),
    );
  }
  expect(trialHtml).toMatch(
    /<input(?=[^>]*value="custom")(?=[^>]*checked="")[^>]*>/,
  );
  shows(trialHtml, 'name="poolLimitCpu"', 'name="poolLimitMemory"');
  shows(trialHtml, 'placeholder="4096 (4 GB/core default)"', "1 core · 4 GB");
  shows(trialHtml, "≈ $0.04 per hour");

  // On a 4 core / 32 GB account, XL is disabled while Slim..Large stay selectable.
  const fourCoreHtml = renderCreate({
    podCeiling: { cpuMillis: 4_000, memoryBytes: 32 * 2 ** 30 },
  });
  expect(fourCoreHtml).toContain("Above Bunny&#x27;s maximum CPU (4 cores)");
});

test("New pool asks for a registry before Advanced when discovery needs a choice", () => {
  const html = renderCreate({
    releaseRegistryId: null,
    registries: [
      { id: "42", name: "First" },
      { id: "43", name: "Second" },
    ],
  });
  const advanced = html.indexOf('data-slot="technical-details-trigger"');
  for (const name of ["registryId", "repository", "tag"]) {
    expect(html.split(`name="${name}"`)).toHaveLength(2);
    expect(html.indexOf(`name="${name}"`)).toBeLessThan(advanced);
  }
});

const renderPicker = (
  props: Partial<Parameters<typeof SearchablePicker>[0]> = {},
) =>
  renderToStaticMarkup(
    <SearchablePicker
      name="repository"
      label="Image repository"
      value=""
      choices={[]}
      placeholder="Choose image repository"
      loadingPlaceholder="Loading repositories…"
      emptyMessage="No matching repositories."
      onSelect={() => {}}
      {...props}
    />,
  );

test("SearchablePicker supports filtering without requiring typing to see options", () => {
  const choices = [
    "jatmn/magickites-runner",
    "jatmn/linux-arm64",
    "ops/base-image",
  ];
  expect(filterPickerChoices(choices, "")).toEqual(choices);
  expect(filterPickerChoices(choices, "RUNNER")).toEqual([
    "jatmn/magickites-runner",
  ]);
  expect(filterPickerChoices(choices, "jatmn/")).toEqual([
    "jatmn/magickites-runner",
    "jatmn/linux-arm64",
  ]);
  expect(filterPickerChoices(choices, "missing")).toEqual([]);

  const pickerHtml = renderPicker({
    value: "jatmn/magickites-runner",
    choices,
  });
  shows(pickerHtml, 'role="combobox"', 'aria-autocomplete="list"');
  shows(pickerHtml, 'value="jatmn/magickites-runner"');
  shows(pickerHtml, 'aria-label="Show image repository options"');
  hides(pickerHtml, "aria-describedby");
  const hint = "No repositories found. Enter the image in Advanced.";
  expect(renderPicker({ hint, error: undefined })).toContain(
    'aria-describedby="create-pool-repository-hint"',
  );
  const invalid = renderPicker({ hint, error: "Select a repository." });
  expect(invalid).toContain(
    'aria-describedby="create-pool-repository-error create-pool-repository-hint"',
  );
  shows(invalid, 'id="create-pool-repository-hint"');
  shows(invalid, 'id="create-pool-repository-error"', "Select a repository.");
});

const resolveLimits = (
  size: Parameters<typeof resolveCreateResourceLimits>[0]["size"],
  customCpu: string,
  customMemory: string,
  ceiling = defaultPodResourceCeiling,
) => resolveCreateResourceLimits({ size, customCpu, customMemory }, ceiling);

test("runner size defaults to Slim, rejects unavailable presets, and defaults Custom memory to 4 GiB/vCPU when only CPU is entered", () => {
  expect(defaultRunnerSize).toBe("slim");
  expect(defaultRunnerSizeForCeiling(defaultPodResourceCeiling)).toBe("slim");
  expect(defaultRunnerSizeForCeiling(minimumPodResourceCeiling)).toBe("custom");

  const fourCores = { cpuMillis: 4_000, memoryBytes: 32 * 2 ** 30 };
  // Default Slim, Large (16 GB), and XL (32 GB) presets resolve exact GitHub-matched limits.
  for (const [size, cpuMillis, memoryMiB, label] of [
    [
      defaultRunnerSize,
      1_000,
      5_120,
      "Slim · 1 core / 5 GB (like ubuntu-slim)",
    ],
    [
      "large",
      4_000,
      16_384,
      "Large · 4 cores / 16 GB (like ubuntu-latest (public) / 4-core)",
    ],
    ["xl", 8_000, 32_768, "XL · 8 cores / 32 GB (like 8-core larger)"],
    [
      "compact",
      2_000,
      2_048,
      "Compact · 2 cores / 2 GB (lightweight / Pullfrog)",
    ],
  ] as const)
    expect(resolveLimits(size, "", "")).toEqual({
      value: { cpuMillis, memoryMiB },
      label,
    });

  // Unavailable presets are refused with a clear reason instead of silently clamping.
  expect(resolveLimits("xl", "", "", fourCores)).toEqual({
    field: "runnerSize",
    error:
      "XL (8 cores / 32 GB) is unavailable: Above Bunny's maximum CPU (4 cores).",
  });
  expect(
    resolveLimits("slim", "", "", minimumPodResourceCeiling),
  ).toMatchObject({
    field: "runnerSize",
  });

  // Custom mode requires CPU; blank memory defaults to 4 GB per core (capped to Bunny's maximum memory if needed).
  for (const cpu of ["", "16"])
    expect(resolveLimits("custom", cpu, "2048")).toMatchObject({
      field: "poolLimitCpu",
    });
  expect(resolveLimits("custom", "2", "")).toEqual({
    value: { cpuMillis: 2_000, memoryMiB: 8_192 },
    label: "Custom (2 cores / 8 GB, 4 GB/core default)",
  });
  expect(
    resolveLimits("custom", "4", "", {
      ...fourCores,
      memoryBytes: 8 * 2 ** 30,
    }),
  ).toEqual({
    value: { cpuMillis: 4_000, memoryMiB: 8_192 },
    label: "Custom (4 cores / 8 GB, limited to Bunny's maximum)",
  });
  expect(resolveLimits("custom", "1.5", "2048")).toEqual({
    value: { cpuMillis: 1_500, memoryMiB: 2_048 },
    label: "Custom (1.5 cores / 2 GB)",
  });
  const ctx = { ceiling: defaultPodResourceCeiling, maxRunners: 2 };
  for (const blank of ["", "   "])
    expect(
      validatePoolCreateField("poolLimitMemory", blank, ctx),
    ).toBeUndefined();
  expect(validatePoolCreateField("poolLimitMemory", "1.5", ctx)).toContain(
    "whole MB",
  );
});

test("inline validation checks names, maximum runners and scaling bounds", () => {
  const ctx = {
    ceiling: defaultPodResourceCeiling,
    maxRunners: 2,
    idleMin: "1",
  };
  expect(validatePoolCreateField("id", "Bad_ID", ctx)).toContain("lowercase");
  expect(validatePoolCreateField("id", "ci-linux", ctx)).toBeUndefined();
  expect(validatePoolCreateField("namePattern", "ci-linux", ctx)).toContain(
    "%02d",
  );
  expect(
    validatePoolCreateField("namePattern", "ci-linux-%02d", ctx),
  ).toBeUndefined();
  expect(validatePoolCreateField("adminCeiling", "0", ctx)).toContain(
    "1 and 1000",
  );
  expect(validatePoolCreateField("busyTarget", "3", ctx)).toContain(
    "maximum runners (2)",
  );
  expect(validatePoolCreateField("busyTarget", "2", ctx)).toBeUndefined();
});

const verifyToken = async () => ({
  status: "verified" as const,
  warnings: [],
  warningDetails: [],
});

test("end-to-end picker-driven Create pool flow discovers options, picks dropdowns without typing, and creates a pool with Slim preset limits", async () => {
  const { store } = openStore("pool-create-e2e", cleanup);
  const clusterId = "11111111-1111-4111-8111-111111111111";
  const queueId = "22222222-2222-4222-8222-222222222222";
  const digest = `sha256:${"c".repeat(64)}`;
  const routes = operationRoutes(store, {
    secrets: new SecretBox(Buffer.alloc(32, 7).toString("base64url")),
    preflightAgentToken: verifyToken,
    queueKey: async () => "ci-linux",
    readPodCeiling: async () => defaultPodResourceCeiling,
    setup: {
      releaseRegistryId: "42",
      listClusters: async () => [{ id: clusterId, name: "Primary CI" }],
      listQueues: async () => [{ id: queueId, key: "ci-linux" }],
      listRegistries: async () => [{ id: "42", name: "Org Registry" }],
      listRegions: async () => [
        { id: "LA", name: "LA", hasCapacity: true },
        { id: "DE", name: "DE", hasCapacity: true },
      ],
      listImageRepositories: async () => [
        { namespace: "jatmn", name: "runner" },
      ],
      listImageTags: async () => ["0.4.0", "0.3.9"],
      resolveImageDigest: async () => digest,
      createQueueAgentToken: async () => "bkua_generated_token",
    },
  });

  // 1. Form opens: discovers clusters, registries, regions, podCeiling.
  const read = async <T,>(path: string): Promise<T> =>
    (await routes(new Request(`https://example.invalid${path}`))).json();
  const options = await read<SetupOptions>("/v1/setup/pool-options");
  const chosenCluster = options.clusters![0]!;
  const chosenRegistry = options.releaseRegistryId!;
  const groupedRegions = groupBunnyRegions(options.regions);
  const chosenRegion = groupedRegions[0]!.options[0]!;
  expect(chosenRegion.label).toBe("Los Angeles, US (LA)");

  // 2. Automatically discovers queues for the selected cluster.
  const { queues } = await read<{ queues: Array<{ id: string; key: string }> }>(
    `/v1/setup/queues?clusterId=${encodeURIComponent(chosenCluster.id)}`,
  );
  const chosenQueue = queues[0]!;
  const identity = queueDefaults(chosenQueue.key);

  // 3. Automatically discovers repositories for the selected registry (no prefix needed for Bunny registry).
  const { repositories } = await read<{
    repositories: Array<{ namespace: string; name: string }>;
  }>(imageRepositoriesPath(chosenRegistry));
  const chosenRepo = repositories[0]!;

  // 4. Automatically discovers tags for the picked repository.
  const { tags } = await read<{ tags: string[] }>(
    imageTagsPath(chosenRegistry, chosenRepo),
  );
  const chosenTag = tags[0]!;

  // 5. Automatically resolves the Linux AMD64 digest for the picked tag.
  const digestPreview = await read<{ digest: string; platform: string }>(
    imageDigestPath(chosenRegistry, chosenRepo, chosenTag),
  );
  expect(digestPreview).toEqual({ digest, platform: "linux/amd64" });

  // 6. Default runner size resolves to Slim (1 vCPU / 5 GiB), never blank / full pod ceiling.
  const limits = resolveCreateResourceLimits(
    { size: defaultRunnerSize, customCpu: "", customMemory: "" },
    options.podCeiling,
  );
  if ("error" in limits) throw new Error(limits.error);
  const scaling = policyFromFields({
    mode: "queue",
    fixedCount: "1",
    idleMin: "1",
    busyTarget: "1",
    poolIdleMinutes: "2",
    shutdownQuietMinutes: "10",
    runnerRefreshMinutes: "",
  });
  if ("error" in scaling) throw new Error(scaling.error);

  const placement = {
    region: chosenRegion.value,
    registryId: chosenRegistry,
    image: { ...chosenRepo, tag: chosenTag, digest: digestPreview.digest },
    adminCeiling: 2,
    limits: limits.value,
    scalingPolicy: scaling.value,
  };
  const payload = buildCreatePoolPayload({
    ...placement,
    id: identity.id,
    clusterId: chosenCluster.id,
    queueId: chosenQueue.id,
    queueKey: chosenQueue.key,
    generateAgentToken: options.canGenerateAgentToken,
    agentToken: "",
    namePattern: identity.namePattern,
  });

  // A switch to GitHub after selecting a queue must strip even a pending token generation request.
  const github = buildCreatePoolPayload({
    ...placement,
    routingBackend: "github",
    id: "actions",
    namePattern: "actions-%02d",
    clusterId,
    queueId,
    queueKey: chosenQueue.key,
    agentToken: "unused",
    generateAgentToken: true,
  });
  for (const field of [
    "clusterId",
    "queueId",
    "queueKey",
    "agentToken",
    "generateAgentToken",
  ]) {
    expect(github).not.toHaveProperty(field);
  }
  const createdGithub = await routes(jsonRequest("POST", "/v1/pools", github));
  expect(createdGithub.status).toBe(201);
  const savedGithub = await readPoolPolicy(store, "actions");
  expect(JSON.parse(savedGithub!.scalingJson!)).toMatchObject({
    mode: "queue",
    busyTarget: 1,
  });
  expect(store.listPools(["actions"])[0]).toMatchObject({
    routingBackend: "github",
    queueId: null,
    queueKey: null,
  });

  // 7. Submit POST /v1/pools and verify the created pool in SQLite has explicit Slim limits and region LA.
  const created = await routes(jsonRequest("POST", "/v1/pools", payload));
  expect(created.status).toBe(201);
  const body = (await created.json()) as {
    poolId: string;
    revision: number;
    scalingPolicy: string;
  };
  expect(body.poolId).toBe("ci-linux");
  expect(body.scalingPolicy).toBe("saved");

  const stored = store
    .listPools("*")
    .find((pool) => pool.poolId === "ci-linux")!;
  expect(stored.region).toBe("LA");
  expect(stored.queueKey).toBe("ci-linux");
  expect(stored.namePattern).toBe("ci-linux-%02d");
  expect(stored.desiredVersion).toBe("0.4.0");
  expect(stored.runnerResources).toEqual({
    limits: { cpuMillis: 1_000, memoryMiB: 5_120 },
    overrides: [],
  });
});

test("end-to-end Create pool persists XL (32 GiB) preset and CPU-only Custom (4 GiB/vCPU default) limits in SQLite", async () => {
  const { store } = openStore("pool-create-xl-e2e", cleanup);
  const clusterId = "11111111-1111-4111-8111-111111111111";
  const digest = `sha256:${"d".repeat(64)}`;
  const queueKeys = new Map([
    ["22222222-2222-4222-8222-222222222222", "ci-xl"],
    ["33333333-3333-4333-8333-333333333333", "ci-custom"],
  ]);
  const routes = operationRoutes(store, {
    secrets: new SecretBox(Buffer.alloc(32, 8).toString("base64url")),
    preflightAgentToken: verifyToken,
    queueKey: async (_clusterId, queueId) =>
      queueKeys.get(queueId) ?? "ci-unknown",
    readPodCeiling: async () => defaultPodResourceCeiling,
  });

  const createSized = async (
    size: "xl" | "custom",
    customCpu: string,
    queueId: string,
    region: string,
  ) => {
    const id = `ci-${size}`;
    const resolved = resolveLimits(size, customCpu, "");
    if ("error" in resolved) throw new Error(resolved.error);
    const payload = buildCreatePoolPayload({
      id,
      clusterId,
      queueId,
      queueKey: id,
      generateAgentToken: false,
      agentToken: `bkua_${size}_token`,
      namePattern: `${id}-%02d`,
      region,
      registryId: "42",
      image: { namespace: "jatmn", name: "runner", tag: "0.4.0", digest },
      adminCeiling: 2,
      limits: resolved.value,
    });
    const response = await routes(jsonRequest("POST", "/v1/pools", payload));
    expect(response.status).toBe(201);
    return store.listPools("*").find((pool) => pool.poolId === id)
      ?.runnerResources;
  };

  expect(
    await createSized("xl", "", "22222222-2222-4222-8222-222222222222", "LA"),
  ).toEqual({
    limits: { cpuMillis: 8_000, memoryMiB: 32_768 },
    overrides: [],
  });
  expect(
    await createSized(
      "custom",
      "4",
      "33333333-3333-4333-8333-333333333333",
      "DE",
    ),
  ).toEqual({
    limits: { cpuMillis: 4_000, memoryMiB: 16_384 },
    overrides: [],
  });
});

test("Create pool and Pool settings share identical preset lists, GitHub labels, and unavailable reasons", () => {
  const cpuConstrained = { cpuMillis: 4_000, memoryBytes: 32 * 2 ** 30 };
  const presets = runnerSizePresets(cpuConstrained);
  const createHtml = renderCreate({ podCeiling: cpuConstrained });
  const settingsHtml = renderSettings(cpuConstrained);

  for (const preset of presets) {
    shows(createHtml, preset.name, preset.specLabel.replace(" / ", " · "));
    shows(createHtml, preset.githubLabel);
    shows(settingsHtml, preset.name, preset.specLabel, preset.githubLabel);
    const card = createHtml.match(
      new RegExp(`<input[^>]*value="${preset.id}"[^>]*>`),
    )?.[0];
    expect(card).toBeDefined();
    expect(card?.includes("disabled")).toBe(!preset.available);
    if (!preset.available) {
      expect(preset.unavailableReason).toBeTruthy();
      const escapedReason = preset.unavailableReason!.replaceAll("'", "&#x27;");
      const escapedLabel = preset.label.replaceAll("'", "&#x27;");
      expect(createHtml).toContain(escapedReason);
      shows(settingsHtml, escapedReason, `aria-label="${escapedLabel}"`);
    }
  }
});

test("Compact preset recommends Pullfrog in Create pool and Pool settings without hiding unavailable reasons", () => {
  const tip = "Recommended for Pullfrog";
  const createHtml = renderCreate();
  const settingsHtml = renderSettings();
  expect(createHtml).toMatch(
    /<input(?=[^>]*value="compact")(?![^>]*disabled="")[^>]*>Compact/,
  );
  expect(createHtml).toContain("2 cores · 2 GB");
  expect(
    createHtml.match(new RegExp(`aria-label="${tip}" title="${tip}"`, "g")),
  ).toHaveLength(1);
  // The tip button sits beside the card's <label>, not inside it, so it stays out of the radio's name.
  expect(createHtml).toMatch(
    new RegExp(
      `value="compact"(?:(?!<label)[\\s\\S])*?</label><span[^>]*><button[^>]*aria-label="${tip}"`,
    ),
  );
  // Runner setup shows the recommendation in the preset's tooltip, not on the button.
  expect(settingsHtml).toMatch(
    new RegExp(
      `data-hint="${tip}"[^>]*><button(?=[^>]*aria-label="Compact · 2 cores / 2 GB \\(lightweight / Pullfrog\\)")(?![^>]*disabled="")[^>]*><span>Compact</span><span[^>]*>2 cores / 2 GB</span></button>`,
    ),
  );

  // On a 1-core trial account Compact is disabled and keeps its CPU reason instead of the tip.
  const reason = "Above Bunny&#x27;s maximum CPU (1 core)";
  const trialCreateHtml = renderCreate({
    podCeiling: minimumPodResourceCeiling,
  });
  const trialSettingsHtml = renderSettings(minimumPodResourceCeiling);
  expect(trialCreateHtml).toMatch(
    /<input(?=[^>]*value="compact")(?=[^>]*disabled="")[^>]*>/,
  );
  expect(trialCreateHtml).toContain(reason);
  expect(trialCreateHtml).not.toContain(`aria-label="${tip}"`);
  expect(trialSettingsHtml).toMatch(
    /data-hint="Above Bunny&#x27;s maximum CPU \(1 core\)"[^>]*><button(?=[^>]*disabled="")(?=[^>]*aria-label="Compact[^"]*")[^>]*>/,
  );
  expect(trialSettingsHtml).not.toContain(`data-hint="${tip}"`);
});

const renderPacking = (
  props: Omit<Parameters<typeof RunnerPackingPreview>[0], "ceiling">,
) =>
  renderToStaticMarkup(
    <RunnerPackingPreview ceiling={defaultPodResourceCeiling} {...props} />,
  );

test("RunnerPackingPreview shows apps, scale step, remainder, maxRunnersPerPod cap, and overflow warnings before creation", () => {
  // 10 Standard runners (2 cores / 8 GB) on 8 cores / 32 GB -> 2 apps (3×3 primary + 1×1 remainder).
  const remainderHtml = renderPacking({
    runnerCount: 10,
    region: "DE",
    additionalRegions: ["LA", "SG"],
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    maxRunnersPerPodText: "",
    maxRunnersPerPodInputName: "maxRunnersPerPod",
    onMaxRunnersPerPodChange: () => {},
  });
  shows(remainderHtml, "Planned layout", "Max runners per group (optional)");
  shows(remainderHtml, "2 apps", "DE, LA, SG", "replicas stay together");
  shows(remainderHtml, "3 runners per unit", "1 runner in remainder unit");
  shows(remainderHtml, "4 units", "20 cores · 80 GB");
  // Planned layout is a shared Panel of short labelled details, one per app.
  expect(remainderHtml).toMatch(
    /^<div data-slot="panel"[^>]*data-panel="planned-layout"[^>]*>[\s\S]*?Planned layout/,
  );
  hides(remainderHtml, "<ul");
  shows(remainderHtml, "<dt>App 1</dt><dd>9 runners<span");
  shows(remainderHtml, ">3 replicas × 3 runners per unit</span>");
  shows(remainderHtml, ">6 cores · 24 GB per unit</span>");
  shows(remainderHtml, "<dt>App 2 (remainder)</dt><dd>1 runner<span");
  // Each help tip sits inside the label it explains.
  expect(remainderHtml).toMatch(
    /<strong[^>]*>Planned layout<button[^>]*data-slot="tooltip-trigger"/,
  );
  expect(remainderHtml).toMatch(
    /<dt[^>]*>Scale step<button[^>]*data-slot="tooltip-trigger"/,
  );

  // maxRunnersPerPod = 1 lowers the scale step to 1 runner per unit (10 replicas).
  const cappedHtml = renderPacking({
    runnerCount: 10,
    runnerLimits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    maxRunnersPerPod: 1,
  });
  shows(cappedHtml, "1 app", "1 runner per unit", "10 replicas");

  // Size + sidecar exceeding per-unit limit renders a clear alert warning.
  const overflowHtml = renderPacking({
    runnerCount: 4,
    runnerLimits: { cpuMillis: 6_000, memoryMiB: 24_576 },
    extraContainers: [
      {
        name: "postgres",
        registryId: "dockerhub",
        image: {
          namespace: "library",
          name: "postgres",
          tag: "16-alpine",
          digest: `sha256:${"a".repeat(64)}`,
        },
        cpuMillis: 4_000,
        memoryMiB: 12_288,
      },
    ],
  });
  shows(overflowHtml, "Won&#x27;t fit in one unit", 'role="alert"');
  shows(overflowHtml, "exceeds the per-unit limit");

  // CreatePool renders the live packing preview and buildCreatePoolPayload persists maxRunnersPerPod.
  const createHtml = renderCreate();
  expect(createHtml).toContain("Planned layout");
  const groupSize = createHtml.match(
    /<input[^>]+name="maxRunnersPerPod"[^>]*>/,
  )?.[0];
  const groupId = groupSize?.match(/ id="([^"]+)"/)?.[1];
  expect(groupId).toBeDefined();
  expect(groupSize).toContain(`aria-describedby="${groupId}-help"`);
  expect(createHtml).toContain(`id="${groupId}-help"`);
  const invalid = renderPacking({
    runnerCount: 1,
    runnerLimits: { cpuMillis: 1_000, memoryMiB: 4096 },
    maxRunnersPerPodText: "0",
    maxRunnersPerPodInputName: "maxRunnersPerPod",
    onMaxRunnersPerPodChange: () => {},
  });
  const invalidId = invalid.match(
    /<input[^>]* id="([^"]+)"[^>]*name="maxRunnersPerPod"/,
  )?.[1];
  expect(invalidId).toBeDefined();
  shows(invalid, `aria-describedby="${invalidId}-error ${invalidId}-help"`);
  shows(invalid, `id="${invalidId}-error"`, `id="${invalidId}-help"`);
  const payload = buildCreatePoolPayload({
    id: "packed-pool",
    clusterId: "11111111-1111-4111-8111-111111111111",
    queueId: "22222222-2222-4222-8222-222222222222",
    queueKey: "ci-packed",
    generateAgentToken: true,
    agentToken: "",
    namePattern: "ci-packed-%02d",
    region: "DE",
    additionalRegions: [" LA ", "SG"],
    registryId: "42",
    image: {
      namespace: "jatmn",
      name: "runner",
      tag: "0.4.0",
      digest: `sha256:${"d".repeat(64)}`,
    },
    adminCeiling: 10,
    limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    maxRunnersPerPod: 2,
  });
  expect(payload.additionalRegions).toEqual(["LA", "SG"]);
  expect(payload.runnerResources).toEqual({
    limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    overrides: [],
    maxRunnersPerPod: 2,
  });
});

test("CreatePool has no runner image variant and keeps extra services, volumes and the remote builder in one collapsed Advanced section after the basics", () => {
  const html = renderCreate();

  hides(html, 'data-dirty="true"', 'data-busy="true"', 'name="imageVariant"');
  hides(html, "Image variant", "Compare runner image variants");

  const advanced = html.indexOf('data-slot="technical-details-trigger"');
  const name = html.indexOf(">Name and region<");
  const size = html.indexOf(">Runner size<");
  const routing = html.indexOf(">Job routing<");
  expect(name).toBeGreaterThan(0);
  expect(size).toBeGreaterThan(name);
  expect(routing).toBeGreaterThan(size);
  expect(advanced).toBeGreaterThan(routing);
  expect(html.match(/data-slot="technical-details-trigger"/g)).toHaveLength(1);
  expect(html).toContain('aria-expanded="false"');
  for (const field of [
    "adminCeiling",
    "namePattern",
    "registryId",
    "repository",
    "tag",
    "digest",
    "maxRunnersPerPod",
  ])
    expect(html.indexOf(`name="${field}"`)).toBeGreaterThan(advanced);
  for (const text of [
    "Add service",
    "Add persistent volume",
    'id="create-pool-remote-builder-buildkit-host"',
  ])
    expect(html.indexOf(text)).toBeGreaterThan(advanced);
  shows(html, ">Advanced<");
  hides(html, "field-hint", "<summary>Extra services");
});

test("Advanced associates local and rejected nested values with exactly one inline message", () => {
  const size = layoutInputName("volumes[1].sizeGb");
  expect(size).toBe("volumeSize1");
  expect(layoutInputName("extraContainers[3].image.digest")).toBe(
    "extraDigest3",
  );
  expect(layoutInputName("extraContainers")).toBeUndefined();
  if (!size) throw new Error("Missing size control");
  const html = renderToStaticMarkup(
    <>
      <PoolLayoutFields
        ceiling={defaultPodResourceCeiling}
        runnerLimits={{ cpuMillis: 1000, memoryMiB: 4096 }}
        extraContainers={[]}
        volumes={[
          { name: "cache", sizeGb: 10, runnerMountPath: "relative" },
          { name: "data", sizeGb: 20 },
        ]}
        rejected={{ name: size, message: "Check this volume size." }}
        onExtraContainersChange={() => {}}
        onVolumesChange={() => {}}
      />
      <RemoteBuilderFields
        draft={{ ...emptyRemoteBuilderDraft(), dockerHost: "bad" }}
        onChange={() => {}}
      />
    </>,
  );
  for (const [field, message] of [
    ["volumeMount0", "mount path must be"],
    ["volumeSize1", "Check this volume size."],
    ["remoteBuilderDockerHost", "DOCKER_HOST must be"],
  ] as const) {
    const input = html.match(
      new RegExp(`<input[^>]+name="${field}"[^>]*>`),
    )?.[0];
    expect(input).toContain('aria-invalid="true"');
    const descriptions = input
      ?.match(/aria-describedby="([^"]+)"/)?.[1]
      ?.split(" ");
    const id = descriptions?.find((name) => name.endsWith("-error"));
    if (field === "remoteBuilderDockerHost") {
      expect(descriptions).toContain("remote-builder-docker-host-help");
      expect(html).toContain('id="remote-builder-docker-host-help"');
    }
    expect(id).toBeDefined();
    expect(html.split(message)).toHaveLength(2);
    expect(html.split(`id="${id}"`)[1]?.split("</")[0]).toContain(message);
  }
});
