import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubGrants } from "../manager/auth/grants.ts";
import { createOperationRoutes } from "../manager/server/operations.ts";
import { SecretBox } from "../../packages/control/engine/secrets.ts";
import {
  defaultPodResourceCeiling,
  minimumPodResourceCeiling,
  RUNNER_IMAGE_VARIANTS,
} from "../../packages/control/store/runner-resources.ts";
import { readPoolPolicy } from "../../packages/control/store/policy.ts";
import { SqliteControlStore } from "../../packages/control/store/sqlite.ts";
import {
  describeBunnyRegionCode,
  formatBunnyRegion,
  groupBunnyRegions,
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
  summarizePoolCreate,
  validatePoolCreateField,
} from "./pool-create-model.ts";
import {
  CreatePool,
  SearchablePicker,
  type SetupOptions,
} from "./pool-create.tsx";
import { RunnerPackingPreview } from "./runner-packing-preview.tsx";
import { runnerSizePresets } from "./runner-presets.ts";
import { ResourceLimitFields } from "./runner-resource-fields.tsx";
import { policyFromFields } from "./settings-model.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const admin = { githubUserId: 1234, login: "admin", role: "admin" } as const;
const grants = new GitHubGrants("1234:admin:*");
const session = {
  csrfToken: "tok",
  capabilities: { installation: ["create-pool"], pool: [] },
};
const fakeDialog = {
  open: true,
  setAttribute() {},
  removeAttribute() {},
  addEventListener() {},
  removeEventListener() {},
} as unknown as HTMLDialogElement;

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

test("groups Bunny regions by geography with city, country and code and avoids bare repeated codes", () => {
  expect(
    formatBunnyRegion({ id: "LA", name: "LA", hasCapacity: true }),
  ).toEqual({
    value: "LA",
    code: "LA",
    shortLabel: "Los Angeles, US (LA)",
    label: "Los Angeles, US (LA)",
    hasCapacity: true,
    group: "North America",
  });
  expect(
    formatBunnyRegion({ id: "DE", name: "DE", hasCapacity: true }).label,
  ).toBe("Frankfurt, DE (DE)");
  expect(
    formatBunnyRegion({ id: "SG", name: "SG", hasCapacity: false }).label,
  ).toBe("Singapore, SG (SG) — capacity unavailable");
  // Unknown codes never produce repeated "ZZ (ZZ)" labels.
  expect(
    formatBunnyRegion({ id: "ZZ", name: "ZZ", hasCapacity: true }),
  ).toMatchObject({
    shortLabel: "ZZ",
    label: "ZZ",
    group: "Other",
  });
  expect(
    formatBunnyRegion({ id: "XX", name: "New Region", hasCapacity: true }),
  ).toMatchObject({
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
  expect(grouped.map((g) => g.group)).toEqual([
    "North America",
    "Europe",
    "Asia-Pacific",
    "Other",
  ]);
  expect(grouped[0]!.options.map((o) => o.label)).toEqual([
    "Los Angeles, US (LA)",
    "New York, US (NY)",
  ]);
  expect(grouped[1]!.options.map((o) => o.label)).toEqual([
    "Frankfurt, DE (DE)",
  ]);
  expect(grouped[2]!.options.map((o) => o.label)).toEqual(["Sydney, AU (SYD)"]);
  expect(describeBunnyRegionCode("LA", sampleChoices.regions)).toBe(
    "Los Angeles, US (LA)",
  );
});

test("CreatePool selects GitHub Actions without queue fields when Buildkite is not configured", () => {
  const html = renderToStaticMarkup(
    <CreatePool
      dialog={fakeDialog}
      session={session}
      refresh={() => {}}
      active={() => true}
      dismiss={() => {}}
      initialChoices={{
        ...sampleChoices,
        buildkiteConfigured: false,
        clusters: null,
        canGenerateAgentToken: false,
      }}
    />,
  );
  expect(html).toContain(
    '<option value="github" selected="">GitHub Actions</option>',
  );
  expect(html).not.toContain('name="clusterId"');
  expect(html).not.toContain('name="agentToken"');
});

test("CreatePool renders picker-driven dropdowns, grouped regions, Slim GitHub-matched default size, disabled unavailable presets, summary, and zero ceiling wording", () => {
  const html = renderToStaticMarkup(
    <CreatePool
      dialog={fakeDialog}
      session={session}
      refresh={() => {}}
      active={() => true}
      dismiss={() => {}}
      initialChoices={sampleChoices}
    />,
  );

  expect(html).toContain('name="routingBackend"');
  expect(html).toContain(
    '<option value="buildkite" selected="">Buildkite</option>',
  );
  expect(html).toContain('<option value="github">GitHub Actions</option>');
  expect(html).toContain('<option value="shared">');

  // Picker-driven searchable image repository & tag comboboxes with manual toggle, no helper buttons.
  expect(html).toContain('role="combobox"');
  expect(html).toContain('name="repository"');
  expect(html).toContain('name="tag"');
  expect(html).toContain("Enter image manually");
  expect(html).not.toContain("Find repositories");
  expect(html).not.toContain("Load tags");
  expect(html).not.toContain("Resolve Linux AMD64 digest");

  // Geographically grouped Bunny region dropdown with city, country and code (never "LA (LA)").
  expect(html).toContain('<optgroup label="North America">');
  expect(html).toContain('<optgroup label="Europe">');
  expect(html).toContain('<optgroup label="Asia-Pacific">');
  expect(html).toContain("Los Angeles, US (LA)");
  expect(html).toContain("Frankfurt, DE (DE)");
  expect(html).toContain("Singapore, SG (SG) — capacity unavailable");
  expect(html).not.toContain("LA (LA)");

  // Runner size dropdown uses shared GitHub-matched presets and defaults to Slim.
  expect(html).toContain('name="runnerSize"');
  expect(html).toMatch(
    /<option value="slim" selected="">Slim · 1 core \/ 5 GB \(like ubuntu-slim\) \(default\)<\/option>/,
  );
  expect(html).toContain(
    '<option value="standard">Standard · 2 cores / 8 GB (like ubuntu-latest (private))</option>',
  );
  expect(html).toContain(
    '<option value="large">Large · 4 cores / 16 GB (like ubuntu-latest (public) / 4-core)</option>',
  );
  expect(html).toContain(
    '<option value="xl">XL · 8 cores / 32 GB (like 8-core larger)</option>',
  );
  expect(html).toContain(
    '<option value="custom">Custom CPU and memory…</option>',
  );
  expect(html).toContain("1 core · 5 GB per runner · like ubuntu-slim");
  expect(html).toContain("Pool total (2 runners): 2 cores · 10 GB");
  expect(html).toContain(
    "10 GB per runner (fixed, wiped when the runner stops; smaller than GitHub&#x27;s 14 GB default)",
  );
  expect(html).toContain("10 MB/s read/write");
  expect(html).toContain("$0.10/GB-month");
  // Custom CPU/memory inputs stay hidden until Custom is selected.
  expect(html).not.toContain('name="poolLimitCpu"');
  expect(html).not.toContain('name="poolLimitMemory"');

  // Consistent naming: Maximum runners, no visible "ceiling" anywhere in rendered UI (API field name stays adminCeiling).
  expect(html).toContain("Maximum runners");
  expect(html).toContain('name="adminCeiling"');
  expect(html).not.toContain("Pool runner ceiling");
  const visibleText = html.replace(/<[^>]+>/g, " ");
  expect(visibleText.toLowerCase()).not.toContain("ceiling");

  // Pre-create summary card appears before the submit footer.
  const summaryIdx = html.indexOf("Summary before create");
  const submitIdx = html.indexOf("<span>Create pool</span></button>");
  expect(summaryIdx).toBeGreaterThan(-1);
  expect(submitIdx).toBeGreaterThan(summaryIdx);
  expect(html).toContain('aria-label="Pool summary"');

  // When pod maximum is below Slim (1 vCPU / 4 GiB trial), all 5 presets disable with reasons and Custom is selected with 4 GiB/vCPU default.
  const trialHtml = renderToStaticMarkup(
    <CreatePool
      dialog={fakeDialog}
      session={session}
      refresh={() => {}}
      active={() => true}
      dismiss={() => {}}
      initialChoices={{
        ...sampleChoices,
        podCeiling: minimumPodResourceCeiling,
      }}
    />,
  );
  for (const preset of runnerSizePresets(minimumPodResourceCeiling)) {
    expect(trialHtml).toContain(`<option value="${preset.id}" disabled="">`);
  }
  expect(trialHtml).toMatch(
    /<option value="custom" selected="">Custom CPU and memory…<\/option>/,
  );
  expect(trialHtml).toContain('name="poolLimitCpu"');
  expect(trialHtml).toContain('name="poolLimitMemory"');
  expect(trialHtml).toContain('placeholder="4096 (4 GB/core default)"');
  expect(trialHtml).toContain("1 core · 4 GB per runner · default 4 GB/core");

  // On a 4 core / 32 GB account, XL is disabled while Slim..Large stay selectable.
  const fourCoreHtml = renderToStaticMarkup(
    <CreatePool
      dialog={fakeDialog}
      session={session}
      refresh={() => {}}
      active={() => true}
      dismiss={() => {}}
      initialChoices={{
        ...sampleChoices,
        podCeiling: { cpuMillis: 4_000, memoryBytes: 32 * 2 ** 30 },
      }}
    />,
  );
  expect(fourCoreHtml).toContain(
    '<option value="xl" disabled="">XL · 8 cores / 32 GB (like 8-core larger) — Above Bunny&#x27;s maximum CPU (4 cores)</option>',
  );
});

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

  const pickerHtml = renderToStaticMarkup(
    <SearchablePicker
      name="repository"
      label="Image repository"
      value="jatmn/magickites-runner"
      choices={choices}
      placeholder="Choose image repository"
      loadingPlaceholder="Loading repositories…"
      emptyMessage="No matching repositories."
      onSelect={() => {}}
    />,
  );
  expect(pickerHtml).toContain('role="combobox"');
  expect(pickerHtml).toContain('aria-autocomplete="list"');
  expect(pickerHtml).toContain('value="jatmn/magickites-runner"');
  expect(pickerHtml).toContain('aria-label="Show image repository options"');
});

test("runner size defaults to Slim, rejects unavailable presets, and defaults Custom memory to 4 GiB/vCPU when only CPU is entered", () => {
  expect(defaultRunnerSize).toBe("slim");
  expect(defaultRunnerSizeForCeiling(defaultPodResourceCeiling)).toBe("slim");
  expect(defaultRunnerSizeForCeiling(minimumPodResourceCeiling)).toBe("custom");

  // Default Slim, Large (16 GB), and XL (32 GB) presets resolve exact GitHub-matched limits.
  expect(
    resolveCreateResourceLimits(
      { size: defaultRunnerSize, customCpu: "", customMemory: "" },
      defaultPodResourceCeiling,
    ),
  ).toEqual({
    value: { cpuMillis: 1_000, memoryMiB: 5_120 },
    label: "Slim · 1 core / 5 GB (like ubuntu-slim)",
  });
  expect(
    resolveCreateResourceLimits(
      { size: "large", customCpu: "", customMemory: "" },
      defaultPodResourceCeiling,
    ),
  ).toEqual({
    value: { cpuMillis: 4_000, memoryMiB: 16_384 },
    label: "Large · 4 cores / 16 GB (like ubuntu-latest (public) / 4-core)",
  });
  expect(
    resolveCreateResourceLimits(
      { size: "xl", customCpu: "", customMemory: "" },
      defaultPodResourceCeiling,
    ),
  ).toEqual({
    value: { cpuMillis: 8_000, memoryMiB: 32_768 },
    label: "XL · 8 cores / 32 GB (like 8-core larger)",
  });

  // Unavailable presets are refused with a clear reason instead of silently clamping.
  expect(
    resolveCreateResourceLimits(
      { size: "xl", customCpu: "", customMemory: "" },
      { cpuMillis: 4_000, memoryBytes: 32 * 2 ** 30 },
    ),
  ).toEqual({
    field: "runnerSize",
    error:
      "XL (8 cores / 32 GB) is unavailable: Above Bunny's maximum CPU (4 cores).",
  });
  expect(
    resolveCreateResourceLimits(
      { size: "slim", customCpu: "", customMemory: "" },
      minimumPodResourceCeiling,
    ),
  ).toMatchObject({ field: "runnerSize" });

  // Custom mode requires CPU; blank memory defaults to 4 GB per core (capped to Bunny's maximum memory if needed).
  expect(
    resolveCreateResourceLimits(
      { size: "custom", customCpu: "", customMemory: "2048" },
      defaultPodResourceCeiling,
    ),
  ).toMatchObject({ field: "poolLimitCpu" });
  expect(
    resolveCreateResourceLimits(
      { size: "custom", customCpu: "2", customMemory: "" },
      defaultPodResourceCeiling,
    ),
  ).toEqual({
    value: { cpuMillis: 2_000, memoryMiB: 8_192 },
    label: "Custom (2 cores / 8 GB, 4 GB/core default)",
  });
  expect(
    resolveCreateResourceLimits(
      { size: "custom", customCpu: "4", customMemory: "" },
      { cpuMillis: 4_000, memoryBytes: 8 * 2 ** 30 },
    ),
  ).toEqual({
    value: { cpuMillis: 4_000, memoryMiB: 8_192 },
    label: "Custom (4 cores / 8 GB, limited to Bunny's maximum)",
  });
  expect(
    resolveCreateResourceLimits(
      { size: "custom", customCpu: "16", customMemory: "2048" },
      defaultPodResourceCeiling,
    ),
  ).toMatchObject({ field: "poolLimitCpu" });
  expect(
    resolveCreateResourceLimits(
      { size: "custom", customCpu: "1.5", customMemory: "2048" },
      defaultPodResourceCeiling,
    ),
  ).toEqual({
    value: { cpuMillis: 1_500, memoryMiB: 2_048 },
    label: "Custom (1.5 cores / 2 GB)",
  });
  expect(
    validatePoolCreateField("poolLimitMemory", "", {
      ceiling: defaultPodResourceCeiling,
      maxRunners: 2,
    }),
  ).toBeUndefined();
  expect(
    validatePoolCreateField("poolLimitMemory", "   ", {
      ceiling: defaultPodResourceCeiling,
      maxRunners: 2,
    }),
  ).toBeUndefined();
  expect(
    validatePoolCreateField("poolLimitMemory", "1.5", {
      ceiling: defaultPodResourceCeiling,
      maxRunners: 2,
    }),
  ).toContain("whole MB");
});

test("inline validation and pre-create summary track readiness accurately", () => {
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

  const incomplete = summarizePoolCreate({
    poolId: "",
    namePattern: "",
    queueKey: "",
    hasQueue: false,
    generateToken: true,
    hasAgentToken: false,
    registryLabel: "Org Container Registry",
    imageRepository: null,
    tag: "",
    digest: "",
    digestLoading: false,
    region: "",
    regions: sampleChoices.regions,
    size: "slim",
    customCpu: "",
    customMemory: "",
    podCeiling: defaultPodResourceCeiling,
    maxRunners: 2,
    initialPolicy: true,
    scalingMode: "queue",
    fixedCount: "1",
    idleMin: "1",
    busyTarget: "1",
    poolIdleMinutes: "2",
  });
  expect(incomplete.ready).toBe(false);
  expect(incomplete.missing).toContain("Buildkite queue");
  expect(incomplete.missing).toContain("image repository");
  expect(incomplete.missing).toContain("region");

  const digest = `sha256:${"a".repeat(64)}`;
  const settings: Parameters<typeof summarizePoolCreate>[0] = {
    poolId: "ci-linux",
    namePattern: "ci-linux-%02d",
    queueKey: "ci-linux",
    hasQueue: true,
    generateToken: true,
    hasAgentToken: false,
    registryLabel: "Org Container Registry",
    imageRepository: { namespace: "jatmn", name: "runner" },
    tag: "0.4.0",
    digest,
    digestLoading: false,
    region: "LA",
    regions: sampleChoices.regions,
    size: "slim",
    customCpu: "",
    customMemory: "",
    podCeiling: defaultPodResourceCeiling,
    maxRunners: 2,
    initialPolicy: true,
    scalingMode: "queue",
    fixedCount: "1",
    idleMin: "1",
    busyTarget: "1",
    poolIdleMinutes: "2",
  };
  const ready = summarizePoolCreate(settings);
  const github = summarizePoolCreate({
    ...settings,
    routingBackend: "github",
    hasQueue: false,
    generateToken: false,
  });
  expect(github.ready).toBe(true);
  expect(github.queueText).toBe("GitHub Actions");
  expect(ready.ready).toBe(true);
  expect(ready.missing).toEqual([]);
  expect(ready.regionText).toBe("Los Angeles, US (LA)");
  expect(ready.sizeText).toBe("Slim · 1 core / 5 GB (like ubuntu-slim)");
  expect(ready.capacityText).toBe("Up to 2 runners (2 cores / 10 GB max)");
  expect(ready.imageText).toBe("jatmn/runner:0.4.0 · Org Container Registry");
  expect(ready.digestText).toContain("Verified");
});

test("end-to-end picker-driven Create pool flow discovers options, picks dropdowns without typing, and creates a pool with Slim preset limits", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pool-create-e2e-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(
    join(directory, "store.sqlite"),
    undefined,
    { synchronous: "OFF" },
  );
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("pool-create-e2e", 60_000)!);

  const clusterId = "11111111-1111-4111-8111-111111111111";
  const queueId = "22222222-2222-4222-8222-222222222222";
  const digest = `sha256:${"c".repeat(64)}`;
  const routes = createOperationRoutes({
    readPrincipal: async () => admin,
    grants,
    store,
    writesEnabled: true,
    verified: new Set(),
    organization: "org",
    secrets: new SecretBox(Buffer.alloc(32, 7).toString("base64url")),
    listApps: async () => [],
    preflightAgentToken: async () => ({
      status: "verified",
      warnings: [],
      warningDetails: [],
    }),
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
  const options = (await (
    await routes(new Request("https://example.invalid/v1/setup/pool-options"))
  ).json()) as SetupOptions;
  const chosenCluster = options.clusters![0]!;
  const chosenRegistry = options.releaseRegistryId!;
  const groupedRegions = groupBunnyRegions(options.regions);
  const chosenRegion = groupedRegions[0]!.options[0]!;
  expect(chosenRegion.label).toBe("Los Angeles, US (LA)");

  // 2. Automatically discovers queues for the selected cluster.
  const { queues } = (await (
    await routes(
      new Request(
        `https://example.invalid/v1/setup/queues?clusterId=${encodeURIComponent(chosenCluster.id)}`,
      ),
    )
  ).json()) as { queues: Array<{ id: string; key: string }> };
  const chosenQueue = queues[0]!;
  const identity = queueDefaults(chosenQueue.key);

  // 3. Automatically discovers repositories for the selected registry (no prefix needed for Bunny registry).
  const { repositories } = (await (
    await routes(
      new Request(
        `https://example.invalid${imageRepositoriesPath(chosenRegistry)}`,
      ),
    )
  ).json()) as { repositories: Array<{ namespace: string; name: string }> };
  const chosenRepo = repositories[0]!;

  // 4. Automatically discovers tags for the picked repository.
  const { tags } = (await (
    await routes(
      new Request(
        `https://example.invalid${imageTagsPath(chosenRegistry, chosenRepo)}`,
      ),
    )
  ).json()) as { tags: string[] };
  const chosenTag = tags[0]!;

  // 5. Automatically resolves the Linux AMD64 digest for the picked tag.
  const digestPreview = (await (
    await routes(
      new Request(
        `https://example.invalid${imageDigestPath(chosenRegistry, chosenRepo, chosenTag)}`,
      ),
    )
  ).json()) as { digest: string; platform: string };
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

  const payload = buildCreatePoolPayload({
    id: identity.id,
    clusterId: chosenCluster.id,
    queueId: chosenQueue.id,
    queueKey: chosenQueue.key,
    generateAgentToken: options.canGenerateAgentToken,
    agentToken: "",
    namePattern: identity.namePattern,
    region: chosenRegion.value,
    registryId: chosenRegistry,
    image: { ...chosenRepo, tag: chosenTag, digest: digestPreview.digest },
    adminCeiling: 2,
    limits: limits.value,
    scalingPolicy: scaling.value,
  });

  // A switch to GitHub after selecting a queue must strip even a pending token generation request.
  const githubScaling = policyFromFields({
    mode: "queue",
    fixedCount: "1",
    idleMin: "1",
    busyTarget: "1",
    poolIdleMinutes: "2",
    shutdownQuietMinutes: "10",
    runnerRefreshMinutes: "",
  });
  if ("error" in githubScaling) throw new Error(githubScaling.error);
  const github = buildCreatePoolPayload({
    scalingPolicy: githubScaling.value,
    routingBackend: "github",
    id: "actions",
    namePattern: "actions-%02d",
    clusterId,
    queueId,
    queueKey: chosenQueue.key,
    agentToken: "unused",
    generateAgentToken: true,
    region: chosenRegion.value,
    registryId: chosenRegistry,
    image: { ...chosenRepo, tag: chosenTag, digest: digestPreview.digest },
    adminCeiling: 2,
    limits: limits.value,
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
  const createdGithub = await routes(
    new Request("https://example.invalid/v1/pools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(github),
    }),
  );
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
  const created = await routes(
    new Request("https://example.invalid/v1/pools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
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
  const directory = mkdtempSync(join(tmpdir(), "pool-create-xl-e2e-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(
    join(directory, "store.sqlite"),
    undefined,
    { synchronous: "OFF" },
  );
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("pool-create-xl-e2e", 60_000)!);

  const clusterId = "11111111-1111-4111-8111-111111111111";
  const digest = `sha256:${"d".repeat(64)}`;
  const queueKeys = new Map([
    ["22222222-2222-4222-8222-222222222222", "ci-xl"],
    ["33333333-3333-4333-8333-333333333333", "ci-custom"],
  ]);
  const routes = createOperationRoutes({
    readPrincipal: async () => admin,
    grants,
    store,
    writesEnabled: true,
    verified: new Set(),
    organization: "org",
    secrets: new SecretBox(Buffer.alloc(32, 8).toString("base64url")),
    listApps: async () => [],
    preflightAgentToken: async () => ({
      status: "verified",
      warnings: [],
      warningDetails: [],
    }),
    queueKey: async (_clusterId, queueId) =>
      queueKeys.get(queueId) ?? "ci-unknown",
    readPodCeiling: async () => defaultPodResourceCeiling,
  });

  const xlLimits = resolveCreateResourceLimits(
    { size: "xl", customCpu: "", customMemory: "" },
    defaultPodResourceCeiling,
  );
  if ("error" in xlLimits) throw new Error(xlLimits.error);
  const xlRes = await routes(
    new Request("https://example.invalid/v1/pools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildCreatePoolPayload({
          id: "ci-xl",
          clusterId,
          queueId: "22222222-2222-4222-8222-222222222222",
          queueKey: "ci-xl",
          generateAgentToken: false,
          agentToken: "bkua_xl_token",
          namePattern: "ci-xl-%02d",
          region: "LA",
          registryId: "42",
          image: { namespace: "jatmn", name: "runner", tag: "0.4.0", digest },
          adminCeiling: 2,
          limits: xlLimits.value,
        }),
      ),
    }),
  );
  expect(xlRes.status).toBe(201);
  expect(
    store.listPools("*").find((pool) => pool.poolId === "ci-xl")
      ?.runnerResources,
  ).toEqual({
    limits: { cpuMillis: 8_000, memoryMiB: 32_768 },
    overrides: [],
  });

  const customLimits = resolveCreateResourceLimits(
    { size: "custom", customCpu: "4", customMemory: "" },
    defaultPodResourceCeiling,
  );
  if ("error" in customLimits) throw new Error(customLimits.error);
  const customRes = await routes(
    new Request("https://example.invalid/v1/pools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        buildCreatePoolPayload({
          id: "ci-custom",
          clusterId,
          queueId: "33333333-3333-4333-8333-333333333333",
          queueKey: "ci-custom",
          generateAgentToken: false,
          agentToken: "bkua_custom_token",
          namePattern: "ci-custom-%02d",
          region: "DE",
          registryId: "42",
          image: { namespace: "jatmn", name: "runner", tag: "0.4.0", digest },
          adminCeiling: 2,
          limits: customLimits.value,
        }),
      ),
    }),
  );
  expect(customRes.status).toBe(201);
  expect(
    store.listPools("*").find((pool) => pool.poolId === "ci-custom")
      ?.runnerResources,
  ).toEqual({
    limits: { cpuMillis: 4_000, memoryMiB: 16_384 },
    overrides: [],
  });
});

test("Create pool and Pool settings share identical preset lists, GitHub labels, and unavailable reasons", () => {
  const cpuConstrained = { cpuMillis: 4_000, memoryBytes: 32 * 2 ** 30 };
  const presets = runnerSizePresets(cpuConstrained);
  const createHtml = renderToStaticMarkup(
    <CreatePool
      dialog={fakeDialog}
      session={session}
      refresh={() => {}}
      active={() => true}
      dismiss={() => {}}
      initialChoices={{ ...sampleChoices, podCeiling: cpuConstrained }}
    />,
  );
  const settingsHtml = renderToStaticMarkup(
    <ResourceLimitFields ceiling={cpuConstrained} prefix="poolLimit" />,
  );

  for (const preset of presets) {
    expect(createHtml).toContain(preset.name);
    expect(createHtml).toContain(preset.specLabel);
    expect(createHtml).toContain(preset.githubLabel);
    expect(settingsHtml).toContain(preset.name);
    expect(settingsHtml).toContain(preset.specLabel);
    expect(settingsHtml).toContain(preset.githubLabel);
    if (!preset.available) {
      expect(preset.unavailableReason).toBeTruthy();
      const escapedReason = preset.unavailableReason!.replaceAll("'", "&#x27;");
      const escapedLabel = preset.label.replaceAll("'", "&#x27;");
      expect(createHtml).toContain(`<option value="${preset.id}" disabled="">`);
      expect(createHtml).toContain(escapedReason);
      expect(settingsHtml).toContain(escapedReason);
      expect(settingsHtml).toContain(`aria-label="${escapedLabel}"`);
    } else {
      expect(createHtml).toContain(`<option value="${preset.id}"`);
      expect(createHtml).not.toContain(
        `<option value="${preset.id}" disabled="">`,
      );
    }
  }
});

test("RunnerPackingPreview shows apps, scale step, remainder, maxRunnersPerPod cap, and overflow warnings before creation", () => {
  // 10 Standard runners (2 cores / 8 GB) on 8 cores / 32 GB -> 2 apps (3×3 primary + 1×1 remainder).
  const remainderHtml = renderToStaticMarkup(
    <RunnerPackingPreview
      runnerCount={10}
      runnerLimits={{ cpuMillis: 2_000, memoryMiB: 8_192 }}
      ceiling={defaultPodResourceCeiling}
      maxRunnersPerPodText=""
      maxRunnersPerPodInputName="maxRunnersPerPod"
      onMaxRunnersPerPodChange={() => {}}
    />,
  );
  expect(remainderHtml).toContain("Planned layout");
  expect(remainderHtml).toContain("Max runners per group (optional)");
  expect(remainderHtml).toContain("2 apps");
  expect(remainderHtml).toContain("3 runners per unit");
  expect(remainderHtml).toContain("1 runner in remainder unit");
  expect(remainderHtml).toContain("App 1:");
  expect(remainderHtml).toContain("App 2 (remainder):");
  expect(remainderHtml).toContain("4 units");
  expect(remainderHtml).toContain("20 cores · 80 GB");

  // maxRunnersPerPod = 1 lowers the scale step to 1 runner per unit (10 replicas).
  const cappedHtml = renderToStaticMarkup(
    <RunnerPackingPreview
      runnerCount={10}
      runnerLimits={{ cpuMillis: 2_000, memoryMiB: 8_192 }}
      ceiling={defaultPodResourceCeiling}
      maxRunnersPerPod={1}
    />,
  );
  expect(cappedHtml).toContain("1 app");
  expect(cappedHtml).toContain("1 runner per unit");
  expect(cappedHtml).toContain("10 replicas");

  // Size + sidecar exceeding per-unit limit renders a clear alert warning.
  const overflowHtml = renderToStaticMarkup(
    <RunnerPackingPreview
      runnerCount={4}
      runnerLimits={{ cpuMillis: 6_000, memoryMiB: 24_576 }}
      extraContainers={[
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
      ]}
      ceiling={defaultPodResourceCeiling}
    />,
  );
  expect(overflowHtml).toContain("Won&#x27;t fit in one unit");
  expect(overflowHtml).toContain('role="alert"');
  expect(overflowHtml).toContain("exceeds the per-unit limit");

  // CreatePool renders the live packing preview and buildCreatePoolPayload persists maxRunnersPerPod.
  const createHtml = renderToStaticMarkup(
    <CreatePool
      dialog={fakeDialog}
      session={session}
      refresh={() => {}}
      active={() => true}
      dismiss={() => {}}
      initialChoices={sampleChoices}
    />,
  );
  expect(createHtml).toContain("Planned layout");
  expect(createHtml).toContain('name="maxRunnersPerPod"');
  const payload = buildCreatePoolPayload({
    id: "packed-pool",
    clusterId: "11111111-1111-4111-8111-111111111111",
    queueId: "22222222-2222-4222-8222-222222222222",
    queueKey: "ci-packed",
    generateAgentToken: true,
    agentToken: "",
    namePattern: "ci-packed-%02d",
    region: "DE",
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
  expect(payload.runnerResources).toEqual({
    limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
    overrides: [],
    maxRunnersPerPod: 2,
  });
});

test("CreatePool renders the runner image variant picker with Base default, workload summaries, and submits variant selections", async () => {
  const html = renderToStaticMarkup(
    <CreatePool
      dialog={fakeDialog}
      session={session}
      refresh={() => {}}
      active={() => true}
      dismiss={() => {}}
      initialChoices={sampleChoices}
    />,
  );

  expect(html).toContain('name="imageVariant"');
  expect(html).toMatch(
    /<option value="base" selected="">Base \(default\) — Standard Linux runner image<\/option>/,
  );
  for (const variant of RUNNER_IMAGE_VARIANTS) {
    expect(html).toContain(`<option value="${variant.id}"`);
    expect(html).toContain(variant.workload);
  }
  expect(html).toContain("<dt>Image variant</dt><dd>Base (default)</dd>");

  // buildCreatePoolPayload omits default base variant and sends non-default variants.
  const digest = `sha256:${"a".repeat(64)}`;
  const clusterId = "11111111-1111-4111-8111-111111111111";
  const basePayload = buildCreatePoolPayload({
    id: "ci-base",
    clusterId,
    queueId: "44444444-4444-4444-8444-444444444444",
    queueKey: "ci-base",
    generateAgentToken: false,
    agentToken: "bkua_base",
    namePattern: "base-%02d",
    region: "DE",
    registryId: "42",
    image: { namespace: "jatmn", name: "runner", tag: "0.4.0", digest },
    imageVariant: "base",
    adminCeiling: 2,
    limits: { cpuMillis: 1_000, memoryMiB: 5_120 },
  });
  expect(basePayload).not.toHaveProperty("imageVariant");

  const rustPayload = buildCreatePoolPayload({
    id: "ci-rust",
    clusterId,
    queueId: "55555555-5555-4555-8555-555555555555",
    queueKey: "ci-rust",
    generateAgentToken: false,
    agentToken: "bkua_rust",
    namePattern: "rust-%02d",
    region: "DE",
    registryId: "42",
    image: { namespace: "jatmn", name: "runner", tag: "0.4.0", digest },
    imageVariant: "rust",
    adminCeiling: 2,
    limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
  });
  expect(rustPayload.imageVariant).toBe("rust");

  // Submitting through createOperationRoutes persists the chosen variant.
  const directory = mkdtempSync(join(tmpdir(), "pool-create-variant-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(
    join(directory, "store.sqlite"),
    undefined,
    { synchronous: "OFF" },
  );
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("pool-create-variant-test", 60_000)!);
  const routes = createOperationRoutes({
    readPrincipal: async () => admin,
    grants,
    store,
    writesEnabled: true,
    verified: new Set(),
    organization: "org",
    secrets: new SecretBox(Buffer.alloc(32, 8).toString("base64url")),
    listApps: async () => [],
    preflightAgentToken: async () => ({
      status: "verified",
      warnings: [],
      warningDetails: [],
    }),
    queueKey: async () => "ci-rust",
    readPodCeiling: async () => defaultPodResourceCeiling,
  });

  const res = await routes(
    new Request("https://example.invalid/v1/pools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rustPayload),
    }),
  );
  expect(res.status).toBe(201);
  expect(store.listPools(["ci-rust"])[0]!.imageVariant).toBe("rust");

  // Pre-create summary reflects the selected variant name.
  const summary = summarizePoolCreate({
    poolId: "ci-rust",
    namePattern: "rust-%02d",
    queueKey: "ci-rust",
    hasQueue: true,
    generateToken: false,
    hasAgentToken: true,
    registryLabel: "Registry",
    imageRepository: { namespace: "jatmn", name: "runner" },
    imageVariant: "rust",
    tag: "0.4.0",
    digest,
    digestLoading: false,
    region: "DE",
    regions: sampleChoices.regions,
    size: "standard",
    customCpu: "",
    customMemory: "",
    podCeiling: defaultPodResourceCeiling,
    maxRunners: 2,
    initialPolicy: true,
    scalingMode: "queue",
    fixedCount: "1",
    idleMin: "1",
    busyTarget: "1",
    poolIdleMinutes: "2",
  });
  expect(summary.variantText).toBe("Rust");
});
